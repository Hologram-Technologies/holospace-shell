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
import { checkPath } from "./workspace.mjs";

export const FileType = Object.freeze({ Unknown: 0, File: 1, Directory: 2 });
export const FileChangeType = Object.freeze({ UPDATED: 0, ADDED: 1, DELETED: 2 });
// FileReadWrite | PathCaseSensitive: whole-file reads and writes, and names that differ by case differ.
export const CAPABILITIES = 2 | 1024;

// What Holospace's refusals are called in the workbench, which reads the name of the error.
const NAMES = Object.freeze({ "fs.absent": "EntryNotFound", "fs.exists": "EntryExists", "fs.is-folder": "EntryIsADirectory", "fs.path": "NoPermissions", "fs.conflict": "Unavailable", "machine.not-running": "Unavailable" });
function asWorkbenchError(error) {
  const code = NAMES[error?.code] ?? "Unknown";
  const out = new Error(error?.message ?? String(error));
  out.name = `${code} (FileSystemError)`;
  out.code = code;
  out.cause = error;
  return out;
}

/**
 * The workbench provider over a workspace provider. `root` is where the workbench sees the folder;
 * anything outside it does not exist here. A resource is a URI: only its `path` is read.
 */
export function workbenchProvider(provider, { root = "/workspace", clock = () => Date.now() } = {}) {
  const listeners = new Set();
  const born = clock();
  // The workbench shows a file as changed by its modification time; the folders keep none, so the
  // time of the last write made through this provider stands in for it.
  const touched = new Map();
  const inside = (resource) => {
    const path = String(resource?.path ?? "");
    if (path !== root && !path.startsWith(`${root}/`)) throw asWorkbenchError(Object.assign(new Error(`${path} is outside ${root}`), { code: "fs.absent" }));
    return checkPath(path.slice(root.length));
  };
  const uriOf = (resource, path) => (typeof resource?.with === "function" ? resource.with({ path: path === "" ? root : `${root}/${path}` }) : { ...resource, path: path === "" ? root : `${root}/${path}` });
  const emit = (changes) => { for (const listener of [...listeners]) listener(changes); };
  const guard = (work) => async (...args) => { try { return await work(...args); } catch (error) { throw error?.name?.endsWith("(FileSystemError)") ? error : asWorkbenchError(error); } };

  return {
    capabilities: CAPABILITIES,
    onDidChangeCapabilities: () => ({ dispose() {} }),
    onDidChangeFile(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    // Changes made in the machine are not announced by it; `refresh` below is how they are noticed.
    watch: () => ({ dispose() {} }),
    stat: guard(async (resource) => {
      const path = inside(resource);
      const found = await provider.stat(path);
      return { type: found.dir ? FileType.Directory : FileType.File, ctime: born, mtime: touched.get(path) ?? born, size: found.size };
    }),
    readdir: guard(async (resource) => (await provider.readDirectory(inside(resource))).map((entry) => [entry.name, entry.dir ? FileType.Directory : FileType.File])),
    readFile: guard(async (resource) => provider.readFile(inside(resource))),
    writeFile: guard(async (resource, content, options = {}) => {
      const path = inside(resource);
      const existed = await provider.stat(path).then(() => true, () => false);
      await provider.writeFile(path, content, { create: options.create !== false, overwrite: options.overwrite !== false });
      touched.set(path, clock());
      emit([{ type: existed ? FileChangeType.UPDATED : FileChangeType.ADDED, resource }]);
    }),
    mkdir: guard(async (resource) => {
      await provider.createDirectory(inside(resource));
      emit([{ type: FileChangeType.ADDED, resource }]);
    }),
    delete: guard(async (resource) => {
      await provider.delete(inside(resource));
      emit([{ type: FileChangeType.DELETED, resource }]);
    }),
    rename: guard(async (from, to, options = {}) => {
      const target = inside(to);
      await provider.rename(inside(from), target, { overwrite: options.overwrite === true });
      touched.set(target, clock());
      emit([{ type: FileChangeType.DELETED, resource: from }, { type: FileChangeType.ADDED, resource: to }]);
    }),
    /**
     * Tell the workbench that a file changed underneath it: a program in the machine wrote it, or
     * another tab saved it. `resource` is any URI of the workbench's, used as the pattern for the new one.
     */
    refresh(resource, path, type = FileChangeType.UPDATED) {
      const at = checkPath(path);
      touched.set(at, clock());
      emit([{ type, resource: uriOf(resource, at) }]);
    },
  };
}
