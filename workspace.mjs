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
 *   stat(path)                  { dir, size }, or refuses fs.absent
 *   readDirectory(path)         [{ name, dir, size }] in name order
 *   readFile(path)              Uint8Array
 *   writeFile(path, bytes, { create = true, overwrite = true })   parents are made as needed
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
      if (!(bytes instanceof Uint8Array)) refuse("fs.content", "a file's content is bytes");
      const existing = await statOrNull(at);
      if (existing?.dir) refuse("fs.is-folder", `${path} is a folder`);
      if (existing === null && !create) refuse("fs.absent", `${path} does not exist`);
      if (existing !== null && !overwrite) refuse("fs.exists", `${path} already exists`);
      if (parentOf(at) !== "") await ask("mkdir", { path: parentOf(at) });
      await ask("write", { path: at, data: bytes });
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

/** Every file under a folder, as workspace paths in order, folders first walked; stops at `limit` entries. */
export async function walk(provider, { path = "", limit = 500 } = {}) {
  const out = [];
  const visit = async (folder) => {
    for (const entry of await provider.readDirectory(folder)) {
      if (out.length >= limit) return;
      const at = folder === "" ? entry.name : `${folder}/${entry.name}`;
      out.push({ path: at, dir: entry.dir, size: entry.size });
      if (entry.dir) await visit(at);
    }
  };
  await visit(checkPath(path));
  return out;
}
