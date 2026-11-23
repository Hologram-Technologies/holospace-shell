// The workspace provider: the files of a running Linux machine, as an editor sees them.
//
// The machine shares one folder with the page: /workspace in the guest, over virtio-9p. A file written
// here is the same file the guest reads, and the reverse; there is no copy and no sync. This module
// gives that folder the shape of a workbench file system provider (stat, readDirectory, readFile,
// writeFile, createDirectory, delete, rename), so that an editor, Prism IDE or the small one on the
// shell's page, attaches to it without knowing anything about the machine.
//
// It holds no files and decides nothing. `call(op, payload)` reaches the machine's worker, which
// answers only while the machine runs; the files are part of the machine's state and are kept and
// brought back with its snapshot.
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

export const PATH_MAXIMUM = 1024;

/**
 * Bytes, whichever page made them: an editor framed in this one has its own Uint8Array, which is not
 * this page's, so the check is on what the value is and not on whose constructor built it.
 */
export const isBytes = (value) => Object.prototype.toString.call(value) === "[object Uint8Array]";

/**
 * A path inside the workspace, in one form: segments joined by "/", no leading or trailing slash, ""
 * for the folder itself. A path that could name anything outside the folder is refused, not repaired.
 */
export function checkPath(path) {
  if (typeof path !== "string") refuse("fs.path", "a path is text");
  const trimmed = path.replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return "";
  if (trimmed.length > PATH_MAXIMUM) refuse("fs.path", `a path is at most ${PATH_MAXIMUM} characters`);
  for (const segment of trimmed.split("/")) {
    if (segment === "" || segment === "." || segment === "..") refuse("fs.path", `${JSON.stringify(path)} is not a path inside the workspace`);
    if (/[\u0000-\u001f\u007f\\]/.test(segment)) refuse("fs.path", `${JSON.stringify(path)} has a character a file name here may not have`);
  }
  return trimmed;
}
const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/**
 * The provider over `call`. Every method is async and takes workspace paths.
 *   stat(path)                  { dir, size }, and `label` for a file where the folder names content; or refuses fs.absent
 *   readDirectory(path)         [{ name, dir, size }] in name order
 *   readFile(path)              Uint8Array
 *   writeFile(path, bytes, { create = true, overwrite = true })   parents are made as needed
 *   writeFiles({ path: bytes }) many files as one change
 *   createDirectory(path)
 *   delete(path)                a file, or a folder with everything in it
 *   rename(from, to, { overwrite = false })
 */
export function workspaceProvider(call) {
  const ask = (op, payload) => call("fs", { op, ...payload });
  const statOrNull = async (path) => ask("stat", { path });
  const stat = async (path) => (await statOrNull(checkPath(path))) ?? refuse("fs.absent", `${path} does not exist`);
  return Object.freeze({
    stat,
    async readDirectory(path) {
      const entries = await ask("list", { path: checkPath(path) });
      if (entries === null) refuse("fs.absent", `${path} is not a folder`);
      return entries;
    },
    async readFile(path) {
      const got = await ask("read", { path: checkPath(path) });
      if (got === null) refuse("fs.absent", `${path} is not a file`);
      return new Uint8Array(got.bytes);
    },
    async writeFile(path, bytes, { create = true, overwrite = true } = {}) {
      const at = checkPath(path);
      if (at === "") refuse("fs.path", "the workspace itself is not a file");
      if (!isBytes(bytes)) refuse("fs.content", "a file's content is bytes");
      const existing = await statOrNull(at);
      if (existing?.dir) refuse("fs.is-folder", `${path} is a folder`);
      if (existing === null && !create) refuse("fs.absent", `${path} does not exist`);
      if (existing !== null && !overwrite) refuse("fs.exists", `${path} already exists`);
      if (parentOf(at) !== "") await ask("mkdir", { path: parentOf(at) });
      await ask("write", { path: at, data: bytes });
    },
    /**
     * Many files in one change: { path: bytes }, or [[path, bytes]]. Parents are made and files that
     * exist are replaced. Where the folder can (a stored workspace), it is one saved version, all or
     * nothing; a machine's folder takes them one after another.
     */
    async writeFiles(files) {
      const entries = (files instanceof Map || Array.isArray(files) ? [...files] : Object.entries(files ?? {})).map(([path, bytes]) => {
        const at = checkPath(path);
        if (at === "") refuse("fs.path", "the workspace itself is not a file");
        if (!isBytes(bytes)) refuse("fs.content", "a file's content is bytes");
        return [at, bytes];
      });
      if (entries.length === 0) return;
      try {
        await ask("writeAll", { files: entries });
      } catch (error) {
        if (error?.code !== "fs.request") throw error;
        for (const [at, bytes] of entries) {
          if (parentOf(at) !== "") await ask("mkdir", { path: parentOf(at) });
          await ask("write", { path: at, data: bytes });
        }
      }
    },
    async createDirectory(path) {
      const at = checkPath(path);
      if (at !== "") await ask("mkdir", { path: at });
    },
    async delete(path) {
      const at = checkPath(path);
      if (at === "") refuse("fs.path", "the workspace itself is not deleted");
      if (!(await ask("delete", { path: at }))) refuse("fs.absent", `${path} does not exist`);
    },
    async rename(from, to, { overwrite = false } = {}) {
      const source = checkPath(from);
      const target = checkPath(to);
      if (source === "" || target === "") refuse("fs.path", "the workspace itself is not renamed");
      if (!overwrite && (await statOrNull(target)) !== null) refuse("fs.exists", `${to} already exists`);
      if (!(await ask("rename", { path: source, to: target }))) refuse("fs.absent", `${from} does not exist`);
    },
  });
}

/** What each request does to the folder, in the gate's words. */
export const FILE_RESOURCE = Object.freeze({ stat: "read", readDirectory: "read", readFile: "read", writeFile: "write", createDirectory: "write", delete: "write", rename: "write" });

/**
 * A provider that asks before every request. `ask(resource, path)` gives the gate kernel's word for
 * "read" or "write" on a workspace path; only "allow" lets the request reach the folder. Any other
 * word, "ask" included, is a refusal (fs.denied) that carries the word, so the caller can put the
 * question to the user and try again. The path is checked first, so a path outside the folder is
 * refused as fs.path and the gate is never asked about it. A rename asks about both paths.
 */
export function gatedProvider(provider, ask) {
  const pass = async (resource, path) => {
    const at = checkPath(path);
    const answer = await ask(resource, at);
    if (answer !== "allow") throw Object.assign(new Error(`${resource} of ${JSON.stringify(at)} is not allowed: the gate answered ${answer}`), { code: "fs.denied", answer, resource });
  };
  const gated = {
    // Every path is asked about before any file is written.
    async writeFiles(files) {
      const entries = files instanceof Map || Array.isArray(files) ? [...files] : Object.entries(files ?? {});
      for (const [path] of entries) await pass("write", path);
      return provider.writeFiles(entries);
    },
  };
  for (const [method, resource] of Object.entries(FILE_RESOURCE)) {
    gated[method] = async (path, ...rest) => {
      await pass(resource, path);
      if (method === "rename") await pass(resource, rest[0]);
      return provider[method](path, ...rest);
    };
  }
  return Object.freeze(gated);
}

/**
 * A provider that holds a folder to a quota. `quota` is the most bytes the folder's files may hold
 * together. A write that would pass it is refused whole (fs.quota) before anything is written, and
 * says what it would have come to. `used()` gives what the folder holds now. Reads, and removing
 * things, are never refused: a full folder can always be read and emptied.
 */
export function quotaProvider(provider, { quota, limit = 100000 } = {}) {
  const most = BigInt(quota);
  const sizes = async () => new Map((await walk(provider, { limit })).filter((entry) => !entry.dir).map((entry) => [entry.path, entry.size]));
  const used = async () => { let sum = 0n; for (const size of (await sizes()).values()) sum += BigInt(size); return sum; };
  const room = async (entries) => {
    const held = await sizes();
    for (const [path, bytes] of entries) held.set(checkPath(path), bytes.length);
    let would = 0n;
    for (const size of held.values()) would += BigInt(size);
    if (would > most) throw Object.assign(new Error(`this would bring the folder to ${would} bytes; it may hold ${most}`), { code: "fs.quota", quota: most, would });
  };
  return Object.freeze({
    ...provider,
    async writeFile(path, bytes, options) { if (isBytes(bytes)) await room([[path, bytes]]); return provider.writeFile(path, bytes, options); },
    async writeFiles(files) {
      const entries = files instanceof Map || Array.isArray(files) ? [...files] : Object.entries(files ?? {});
      if (entries.every(([, bytes]) => isBytes(bytes))) await room(entries);
      return provider.writeFiles(entries);
    },
    used,
    quota: most,
  });
}

/**
 * The state of a folder, to compare with a later one: path -> "dir", or a file's size and version.
 * A version is the label the folder gives for the file (a stored workspace does), or `digest` of its
 * content for a folder that gives none (a machine's), for files of at most `digestMaximum` bytes.
 * A larger file there is compared by size alone, so a change that keeps its size is not seen.
 */
export async function snapshotOf(provider, { digest = null, digestMaximum = 262144, limit = 500 } = {}) {
  const state = new Map();
  for (const entry of await walk(provider, { limit })) {
    if (entry.dir) state.set(entry.path, "dir");
    else if (entry.label) state.set(entry.path, `${entry.size}:${entry.label}`);
    else if (digest && entry.size <= digestMaximum) state.set(entry.path, `${entry.size}:${await digest(await provider.readFile(entry.path))}`);
    else state.set(entry.path, `${entry.size}:`);
  }
  return state;
}

/** What changed between two states: [{ type: "added" | "updated" | "deleted", path }], in path order. */
export function changesBetween(before, after) {
  const changes = [];
  for (const [path, now] of after) {
    if (!before.has(path)) changes.push({ type: "added", path });
    else if (before.get(path) !== now) changes.push({ type: "updated", path });
  }
  for (const path of before.keys()) if (!after.has(path)) changes.push({ type: "deleted", path });
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Every file under a folder, as workspace paths in order, folders first walked; stops at `limit` entries. */
export async function walk(provider, { path = "", limit = 500 } = {}) {
  const out = [];
  const visit = async (folder) => {
    for (const entry of await provider.readDirectory(folder)) {
      if (out.length >= limit) return;
      const at = folder === "" ? entry.name : `${folder}/${entry.name}`;
      out.push(entry.label ? { path: at, dir: entry.dir, size: entry.size, label: entry.label } : { path: at, dir: entry.dir, size: entry.size });
      if (entry.dir) await visit(at);
    }
  };
  await visit(checkPath(path));
  return out;
}
