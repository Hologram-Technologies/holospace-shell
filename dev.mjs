// A holospace served by `npx prism-code` on this machine (`dev`, `edit`, `run --watch`): the project on disk is the
// source of the app, so the IDE edits it. The page asks for this with `&dev` in its link, and it is taken only when
// the page itself is served from this machine's loopback, by the server that serves the project: a published page
// never reads or writes a disk. The disk is read once, when the IDE opens, into the holospace's workspace; and each
// write the IDE makes there, once the IDE boundary and the capability gate have allowed it and it has landed in the
// workspace, is written to the disk by the same server, from this page's own origin (POST /_hologram/workspace.json
// with { path, text }). The server judges each write again: it writes only a text file the project already carries,
// never a policy file the template binds. Nothing else of the page reaches the server this way.
import { entryOf } from "./source.mjs";

/** Where the server serves the project's files, and takes a write of one. */
export const DEV_WORKSPACE = "/_hologram/workspace.json";
export const DEV_SCHEMA = "prism/template-workspace/1";

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** Whether `hostname` is this machine's own loopback: localhost, *.localhost, 127.0.0.0/8 or [::1]. */
export function loopback(hostname) {
  return hostname === "localhost" || hostname.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(hostname) || hostname === "[::1]";
}

/** Whether this page is a holospace served on this machine for editing its project: `&dev` asked, on loopback. */
export function devMode(asked, place = globalThis.location) {
  return asked.has("dev") && (place.protocol === "http:" || place.protocol === "https:") && loopback(place.hostname);
}

/**
 * The project as it is on disk now: { files: Map(path → bytes), entry, model }, paths relative to the project, as the
 * server lists them. `entry` is the model the IDE opens first, found in the model's folder as source.mjs finds it.
 */
export async function readProject({ fetch: get = globalThis.fetch } = {}) {
  const response = await get(DEV_WORKSPACE, { cache: "no-store" });
  if (!response.ok) refuse("dev.unavailable", `the server serves no project at ${DEV_WORKSPACE} (${response.status})`);
  const listing = await response.json();
  if (listing?.schema !== DEV_SCHEMA || !Array.isArray(listing.files)) refuse("dev.listing", `${DEV_WORKSPACE} is not a ${DEV_SCHEMA} listing`);
  const encoder = new TextEncoder();
  const files = new Map();
  for (const file of listing.files) {
    if (typeof file?.path !== "string" || typeof file.text !== "string") refuse("dev.listing", `${DEV_WORKSPACE} lists a file that is not { path, text }`);
    files.set(file.path, encoder.encode(file.text));
  }
  const model = typeof listing.model === "string" && listing.model !== "" ? listing.model : null;
  // The model's folder holds its lexlean.toml, and its entrypoints are named from there.
  const inModel = model === null ? files : new Map([...files].filter(([path]) => path.startsWith(`${model}/`)).map(([path, bytes]) => [path.slice(model.length + 1), bytes]));
  const found = entryOf(inModel);
  return { files, model, entry: found === null ? null : model === null ? found : `${model}/${found}` };
}

/** Where the server tells each change it served (`event: holo`): the project on disk may have changed. */
export const DEV_LIVE = "/_hologram/live";

/**
 * Bring the workspace to the project as it is on disk now: each file whose bytes differ is written to the workspace
 * itself (not to the disk again). Gives the paths written. Files gone from disk stay: the server tells no deletes.
 */
export async function refreshFromDisk(workspace, { fetch: get = globalThis.fetch } = {}) {
  const project = await readProject({ fetch: get });
  const same = (a, b) => a !== null && a.length === b.length && a.every((byte, i) => byte === b[i]);
  const changed = [];
  for (const [path, bytes] of project.files) {
    const held = await workspace.readFile(path).then((value) => new Uint8Array(value), () => null);
    if (!same(held, bytes)) changed.push([path, bytes]);
  }
  if (changed.length > 0) await workspace.writeFiles(changed);
  return changed.map(([path]) => path);
}

/**
 * Keep the workspace following the project on disk while the IDE is open: on each change the server serves, the
 * workspace is refreshed and `told` the paths that changed. One refresh at a time; returns the stopper.
 */
export function followDisk(workspace, told, { events = (path) => new EventSource(path), fetch: get = globalThis.fetch } = {}) {
  const source = events(DEV_LIVE);
  let queue = Promise.resolve();
  const refresh = () => { queue = queue.then(() => refreshFromDisk(workspace, { fetch: get })).then((paths) => { if (paths.length > 0) told(paths); }, () => {}); };
  source.addEventListener("holo", refresh);
  return () => { source.removeEventListener("holo", refresh); source.close(); };
}

/** Write one file of the project to the disk, as the server judges it; throws its refusal, typed. */
export async function writeToDisk(path, bytes, { fetch: get = globalThis.fetch } = {}) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { refuse("dev.binary", `${path} is not UTF-8 text, and only text is written to the project`); }
  const response = await get(DEV_WORKSPACE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, text }) });
  if (response.ok) return;
  const said = await response.json().catch(() => null);
  refuse("dev.refused", `the project's server did not write ${path}: ${said?.message ?? response.status}${said?.code ? ` (${said.code})` : ""}`);
}

/**
 * The workspace the IDE is handed, in dev mode: the holospace's own (gated) workspace, with each file written to it
 * also written to the disk. A write the workspace refuses never reaches the disk. A write the disk refuses has still
 * landed in the workspace, and the IDE is told the disk did not take it (dev.refused). Deleting and renaming stay in
 * the workspace: the server takes no other change.
 */
export function mirroredWorkspace(workspace, { fetch: get = globalThis.fetch } = {}) {
  const toDisk = (path, bytes) => writeToDisk(path, bytes, { fetch: get });
  return new Proxy(workspace, {
    get(target, name) {
      if (name === "writeFile") return async (path, bytes, ...rest) => { const value = await target.writeFile(path, bytes, ...rest); await toDisk(path, bytes); return value; };
      if (name === "writeFiles") return async (files, ...rest) => { const list = files instanceof Map || Array.isArray(files) ? [...files] : Object.entries(files ?? {}); const value = await target.writeFiles(list, ...rest); for (const [path, bytes] of list) await toDisk(path, bytes); return value; };
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
