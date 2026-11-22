// A workspace kept in the store: the files an editor works on when no machine is running.
//
// A workspace is a tag that names an OCI manifest. Each file is a blob under its κ-label, and the
// manifest lists the files as layers, each with its path as the layer's title; a folder with nothing
// in it is a layer over the empty blob. So a workspace is content like everything else in the store:
// two workspaces that hold the same file hold one blob, any version is named by one label, and the
// layout is the kappa-registry's own. Saving writes the changed file's blob and a new manifest, then
// moves the tag only if it still names the manifest this change was made from; a second tab that got
// there first is a refused save (fs.conflict), never a lost one.
//
// `storeFolder` answers the same requests the machine's worker answers for /workspace, so the same
// provider (workspace.mjs) and the same rules sit on both.
import { MANIFEST_TYPE, CONFIG_TYPE } from "./store.mjs";

export const WORKSPACE_TYPE = "application/vnd.holospace.workspace.v1";
export const FILE_TYPE = "application/vnd.holospace.file.v1";
export const FOLDER_TYPE = "application/vnd.holospace.folder.v1";
const TITLE = "org.opencontainers.image.title";
const enc = new TextEncoder();
const dec = new TextDecoder();
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const repositoryOf = (name) => {
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) refuse("fs.workspace", `${JSON.stringify(name)} is not a workspace name`);
  return `workspace/${name}`;
};

/**
 * The folder of workspace `name` in `store`, as a `call(kind, payload)` for workspaceProvider.
 * Also: label() gives the manifest the workspace is at now, null for one never saved.
 */
export function storeFolder(store, name) {
  const repository = repositoryOf(name);
  // path -> { label, size } for a file, null for a folder. Loaded once, then kept in step with the tag.
  let nodes = null;
  let at = null;
  // One change at a time: each reads the folder, writes a manifest and moves the tag.
  let queue = Promise.resolve();
  const inTurn = (work) => { const next = queue.then(work, work); queue = next.catch(() => {}); return next; };

  async function load() {
    // A tag that cannot be read now is not "no workspace": the refusal stands, and nothing is taken for empty.
    const label = await store.getTag(repository, "current");
    if (nodes !== null && label === at) return;
    nodes = new Map();
    at = label;
    if (label === null) return;
    const manifest = JSON.parse(dec.decode(await store.getBlob(label)));
    if (manifest?.schemaVersion !== 2 || manifest.artifactType !== WORKSPACE_TYPE || !Array.isArray(manifest.layers)) refuse("fs.workspace", `${repository} does not name a workspace`);
    for (const layer of manifest.layers) {
      const path = layer.annotations?.[TITLE];
      if (typeof path !== "string" || path === "") refuse("fs.workspace", "a workspace entry has no path");
      nodes.set(path, layer.mediaType === FOLDER_TYPE ? null : { label: layer.digest, size: layer.size });
    }
  }
  async function save() {
    const empty = await store.putBlob(new Uint8Array());
    const config = await store.putBlob(enc.encode("{}"));
    const layers = [...nodes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, node]) =>
      node === null ? { mediaType: FOLDER_TYPE, digest: empty.label, size: 0, annotations: { [TITLE]: path } } : { mediaType: FILE_TYPE, digest: node.label, size: node.size, annotations: { [TITLE]: path } });
    const manifest = enc.encode(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST_TYPE, artifactType: WORKSPACE_TYPE, config: { mediaType: CONFIG_TYPE, digest: config.label, size: 2 }, layers }));
    const { label } = await store.putBlob(manifest);
    try {
      await store.setTag(repository, "current", label, { expect: at });
    } catch (error) {
      nodes = null; // what this tab believed is stale; the next request reads the folder again
      if (error?.code === "store.conflict") refuse("fs.conflict", "the workspace was changed elsewhere since it was read; nothing was saved");
      throw error;
    }
    at = label;
  }
  const isFolder = (path) => path === "" || nodes.get(path) === null || [...nodes.keys()].some((key) => key.startsWith(`${path}/`));
  const under = (path) => [...nodes.keys()].filter((key) => key === path || key.startsWith(`${path}/`));
  const parents = (path) => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

  const call = (kind, { op, path, to, data, files }) => inTurn(async () => {
    if (kind !== "fs") refuse("fs.request", `unknown request ${kind}`);
    await load();
    if (op === "stat") return nodes.get(path) ? { dir: false, size: nodes.get(path).size, label: nodes.get(path).label } : isFolder(path) ? { dir: true, size: 0 } : null;
    if (op === "list") {
      if (!isFolder(path)) return null;
      const prefix = path === "" ? "" : `${path}/`;
      const names = new Map();
      for (const [key, node] of nodes) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const name = rest.split("/")[0];
        const nested = rest.includes("/");
        if (nested || node === null) names.set(name, { name, dir: true, size: 0 });
        else names.set(name, { name, dir: false, size: node.size, label: node.label });
      }
      return [...names.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    }
    if (op === "read") {
      const node = nodes.get(path);
      // The store re-derives the label from the bytes it returns; bytes that fail are never handed out.
      return node ? { bytes: (await store.getBlob(node.label)).slice().buffer } : null;
    }
    if (op === "mkdir") {
      if (nodes.get(path)) refuse("fs.exists", `${path} is a file`);
      for (const parent of parents(path)) if (nodes.get(parent)) refuse("fs.exists", `${parent} is a file`);
      if (isFolder(path)) return true;
      nodes.set(path, null);
    } else if (op === "write") {
      for (const parent of parents(path)) if (nodes.get(parent)) refuse("fs.exists", `${parent} is a file`);
      const bytes = new Uint8Array(data);
      const put = await store.putBlob(bytes);
      nodes.set(path, { label: put.label, size: bytes.length });
    } else if (op === "writeAll") {
      // Many files, one manifest and one move of the tag: all of them are saved, or none is.
      const next = new Map(nodes);
      for (const [at, content] of files) {
        for (const parent of parents(at)) if (next.get(parent)) refuse("fs.exists", `${parent} is a file`);
        if ([...next.keys()].some((key) => key.startsWith(`${at}/`))) refuse("fs.is-folder", `${at} is a folder`);
        const bytes = new Uint8Array(content);
        next.set(at, { label: (await store.putBlob(bytes)).label, size: bytes.length });
      }
      nodes = next;
    } else if (op === "delete") {
      const found = under(path);
      if (found.length === 0) return false;
      for (const key of found) nodes.delete(key);
    } else if (op === "rename") {
      const found = under(path);
      if (found.length === 0) return false;
      if (to === path || to.startsWith(`${path}/`)) refuse("fs.path", "a folder is not moved into itself");
      for (const key of under(to)) nodes.delete(key);
      for (const key of found) { nodes.set(to + key.slice(path.length), nodes.get(key)); nodes.delete(key); }
    } else {
      refuse("fs.request", `unknown file request ${op}`);
    }
    // A folder that holds something is implied by its contents and is not listed on its own.
    for (const key of [...nodes.keys()]) if (nodes.get(key) === null && [...nodes.keys()].some((other) => other.startsWith(`${key}/`))) nodes.delete(key);
    await save();
    return true;
  });
  call.label = async () => { await inTurn(load); return at; };
  return call;
}
