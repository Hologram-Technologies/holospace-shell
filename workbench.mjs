// A workspace provider in the shape the Prism IDE's workbench takes.
//
// Holospace ships no editor. The editor is Prism IDE, a VS Code workbench built on monaco-vscode-api,
// which mounts a file system with `registerFileSystemOverlay(priority, provider)` and reaches its
// workspace as file:///workspace/…. This module turns either of Holospace's folders, the store's
// (workspace-store.mjs) or a running machine's (machine-worker.mjs), into that provider: the
// workbench's own interface (stat, readdir, readFile, writeFile, mkdir, delete, rename, watch and the
// change events), with its numbers and its error names, and no import from the workbench, so the
// shell's page stays as light as it is.
//
//   import { registerFileSystemOverlay } from "@codingame/monaco-vscode-files-service-override";
//   registerFileSystemOverlay(1, workbenchProvider(workspaceProvider(storeFolder(store, "main"))));
//
// The numbers below are the workbench's (vs/platform/files/common/files): they are part of its
// interface and are restated here, not imported.
import { changesBetween, checkPath, snapshotOf } from "./workspace.mjs";

export const FileType = Object.freeze({ Unknown: 0, File: 1, Directory: 2 });
export const FileChangeType = Object.freeze({ UPDATED: 0, ADDED: 1, DELETED: 2 });
// FileReadWrite | PathCaseSensitive: whole-file reads and writes, and names that differ by case differ.
export const CAPABILITIES = 2 | 1024;
// Readonly: the workbench shows the files as read-only and offers no save.
export const READONLY = 2048;

// What Holospace's refusals are called in the workbench, which reads the name of the error.
const NAMES = Object.freeze({ "fs.absent": "EntryNotFound", "fs.exists": "EntryExists", "fs.is-folder": "EntryIsADirectory", "fs.path": "NoPermissions", "fs.denied": "NoPermissions", "fs.quota": "EntryExceedsStorageQuota", "fs.conflict": "Unavailable", "store.locked": "Unavailable", "store.busy": "Unavailable", "machine.not-running": "Unavailable" });
function asWorkbenchError(error) {
  const code = NAMES[error?.code] ?? "Unknown";
  const out = new Error(error?.message ?? String(error));
  out.name = `${code} (FileSystemError)`;
  out.code = code;
  out.cause = error;
  return out;
}

const CHANGE = Object.freeze({ added: FileChangeType.ADDED, updated: FileChangeType.UPDATED, deleted: FileChangeType.DELETED });

/**
 * The workbench provider over a workspace provider. `root` is where the workbench sees the folder;
 * anything outside it does not exist here. A resource is a URI: only its `path` is read.
 *   every    how often a watched folder is compared with what it was, in milliseconds
 *   digest   names a file's content (bytes -> text), for a folder that gives no label of its own
 *   timer    { set(work, ms), clear(id) }; the default is setInterval
 *   readonly   () => whether the folder cannot be written now (another tab holds its store)
 *   onReadonly (listener) => told when that may have changed; returns a remover
 */
export function workbenchProvider(provider, { root = "/workspace", clock = () => Date.now(), every = 1000, digest = null, timer = { set: (work, ms) => setInterval(work, ms), clear: (id) => clearInterval(id) }, readonly = null, onReadonly = null } = {}) {
  const listeners = new Set();
  const born = clock();
  // The workbench tells that a file changed by its modification time. A folder here keeps content,
  // not times: a file's time is when this provider last saw it change, by a write made through it,
  // by a stat that found another size or label, or by the watch below. It starts again at each load.
  const touched = new Map();
  const seen = new Map(); // path -> the size and label stat last answered with
  // Watching. Neither folder announces a change made behind this provider (a program in the machine,
  // another tab), so while the workbench watches, the folder is compared with what it was, `every` ms.
  let pattern = null; // a URI of the workbench's, from which the URI of a changed file is made
  let baseline = null;
  let watchers = 0;
  let ticking = null;
  let turn = Promise.resolve();
  const check = (own = []) => {
    const mine = (path) => own.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
    turn = turn.then(async () => {
      if (watchers === 0) return [];
      const now = await snapshotOf(provider, { digest });
      if (baseline === null) { baseline = now; return []; }
      // A change this provider made itself was announced when it was made.
      const changes = changesBetween(baseline, now).filter((change) => !mine(change.path));
      baseline = now;
      for (const change of changes) touched.set(change.path, clock());
      if (changes.length > 0 && pattern) emit(changes.map((change) => ({ type: CHANGE[change.type], resource: uriOf(pattern, change.path) })));
      return changes;
    }).catch(() => []); // a folder that cannot be read now (a machine not running) is compared next time
    return turn;
  };
  const inside = (resource) => {
    pattern ??= resource;
    const path = String(resource?.path ?? "");
    if (path !== root && !path.startsWith(`${root}/`)) throw asWorkbenchError(Object.assign(new Error(`${path} is outside ${root}`), { code: "fs.absent" }));
    return checkPath(path.slice(root.length));
  };
  const uriOf = (resource, path) => (typeof resource?.with === "function" ? resource.with({ path: path === "" ? root : `${root}/${path}` }) : { ...resource, path: path === "" ? root : `${root}/${path}` });
  const emit = (changes) => { for (const listener of [...listeners]) listener(changes); };
  const guard = (work) => async (...args) => { try { return await work(...args); } catch (error) { throw error?.name?.endsWith("(FileSystemError)") ? error : asWorkbenchError(error); } };

  return {
    get capabilities() { return CAPABILITIES | (readonly?.() ? READONLY : 0); },
    onDidChangeCapabilities(listener) {
      const remove = onReadonly ? onReadonly(() => listener()) : () => {};
      return { dispose: () => remove() };
    },
    // The workbench's overlay of providers drops that event, and an open file keeps the read-only mark
    // of the stat it was opened with. So when the folder becomes writable (or stops being), every file
    // the workbench has asked about is also announced as changed: it asks again, finds the same
    // content, and takes the new mark. Unsaved edits in an editor are not touched by that.
    announceReadonly() {
      if (pattern === null) return 0;
      const files = [...seen].filter(([, version]) => version !== "dir").map(([path]) => path);
      if (files.length > 0) emit(files.map((path) => ({ type: FileChangeType.UPDATED, resource: uriOf(pattern, path) })));
      return files.length;
    },
    onDidChangeFile(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    watch(resource) {
      pattern ??= resource;
      watchers += 1;
      if (watchers === 1) { check(); ticking = timer.set(() => { check(); }, every); }
      let live = true;
      return { dispose() {
        if (!live) return;
        live = false;
        watchers -= 1;
        if (watchers === 0) { timer.clear(ticking); ticking = null; baseline = null; }
      } };
    },
    /** Compare the watched folder now, without waiting for the timer. Gives the changes it announced. */
    poll: () => check(),
    stat: guard(async (resource) => {
      const path = inside(resource);
      const found = await provider.stat(path);
      const version = found.dir ? "dir" : `${found.size}:${found.label ?? ""}`;
      if (seen.has(path) && seen.get(path) !== version) touched.set(path, clock());
      seen.set(path, version);
      // FilePermission.Readonly, for a workbench that reads the mark from the stat and not from the provider.
      return { type: found.dir ? FileType.Directory : FileType.File, ctime: born, mtime: touched.get(path) ?? born, size: found.size, ...(readonly?.() ? { permissions: 1 } : {}) };
    }),
    readdir: guard(async (resource) => (await provider.readDirectory(inside(resource))).map((entry) => [entry.name, entry.dir ? FileType.Directory : FileType.File])),
    readFile: guard(async (resource) => provider.readFile(inside(resource))),
    writeFile: guard(async (resource, content, options = {}) => {
      const path = inside(resource);
      const existed = await provider.stat(path).then(() => true, () => false);
      await provider.writeFile(path, content, { create: options.create !== false, overwrite: options.overwrite !== false });
      touched.set(path, clock());
      emit([{ type: existed ? FileChangeType.UPDATED : FileChangeType.ADDED, resource }]);
      check([path]);
    }),
    mkdir: guard(async (resource) => {
      const path = inside(resource);
      await provider.createDirectory(path);
      emit([{ type: FileChangeType.ADDED, resource }]);
      check([path]);
    }),
    delete: guard(async (resource) => {
      const path = inside(resource);
      await provider.delete(path);
      for (const map of [touched, seen]) for (const key of [...map.keys()]) if (key === path || key.startsWith(`${path}/`)) map.delete(key);
      emit([{ type: FileChangeType.DELETED, resource }]);
      check([path]);
    }),
    rename: guard(async (from, to, options = {}) => {
      const source = inside(from);
      const target = inside(to);
      await provider.rename(source, target, { overwrite: options.overwrite === true });
      touched.set(target, clock());
      emit([{ type: FileChangeType.DELETED, resource: from }, { type: FileChangeType.ADDED, resource: to }]);
      check([source, target]);
    }),
    /**
     * Tell the workbench that a file changed underneath it, for a caller that knows without waiting
     * for the watch. `resource` is any URI of the workbench's, used as the pattern for the new one.
     */
    refresh(resource, path, type = FileChangeType.UPDATED) {
      const at = checkPath(path);
      touched.set(at, clock());
      emit([{ type, resource: uriOf(resource, at) }]);
    },
  };
}
