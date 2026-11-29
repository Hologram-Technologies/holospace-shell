// Prism IDE behind a wall (holospace-ide/1, A1). The IDE is framed from its own published origin, so the browser
// keeps it out of this page, its storage, its caches and its service worker. What it needs from the app's holospace
// crosses one MessageChannel, and each call is answered only when the Holospace kernel's IDE boundary (HK-09)
// allows it: a walled frame, this holospace, its files, a build or the IDE's own settings. A call it refuses
// never reaches the files. A call it allows is made through the holospace's gated workspace and storage, which
// ask the capability gate (HK-04) for every path, so a path the gate denies is refused there: together, a call is
// answered only when both kernels allow it. Nothing else of this page is reachable from the frame.
export const PROTOCOL = "holospace-ide/1";

/** The IDE's own settings live under this folder of the holospace's storage, and nothing else of it is offered. */
export const SETTINGS = "/prism-ide/";

/** What each call asks for, in HK-09's words. Every other call is refused before the kernel is asked. */
export const RESOURCE = Object.freeze({
  "workspace.stat": "files", "workspace.readDirectory": "files", "workspace.readFile": "files", "workspace.writeFile": "files",
  "workspace.writeFiles": "files", "workspace.createDirectory": "files", "workspace.delete": "files", "workspace.rename": "files",
  "workspace.label": "files",
  "storage.readFile": "settings", "storage.writeFile": "settings",
  "replace": "build", "run.open": "build", "run.dispatch": "build", "run.close": "build",
});

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const settingsPath = (path) => (typeof path === "string" && path.startsWith(SETTINGS) && !path.split("/").includes("..") ? path : refuse("ide.refused", `${JSON.stringify(path)} is not under the IDE's settings, ${SETTINGS}`));

/**
 * Answer one call from the IDE. `walled` is whether the frame cannot reach this page (another origin). `space` is
 * the holospace the IDE was opened on, `{ workspace, storage }`; `build` is `{ replace, open, dispatch, close }`.
 * Gives the call's value, or throws its typed error.
 */
export async function answer({ kernels, walled, space, build }, call, args = []) {
  const resource = typeof call === "string" && Object.hasOwn(RESOURCE, call) ? RESOURCE[call] : refuse("ide.refused", `${JSON.stringify(call)} is not a call of ${PROTOCOL}`);
  const decided = await kernels.ideBoundary.decide(`own ${walled ? "sandboxed" : "shared"} ${resource} allow`);
  if (decided !== "allow") refuse("ide.refused", `the IDE boundary answered ${decided} for ${resource} from a ${walled ? "walled" : "shared"} frame`);
  const [first, ...rest] = args;
  if (call.startsWith("workspace.")) {
    const method = call.slice("workspace.".length);
    if (method === "label") return space.workspace.label ? space.workspace.label() : null;
    // The protocol's entries are [name, type], with type as the editor's file-type bits (1 a file, 2 a folder).
    if (method === "readDirectory") return (await space.workspace.readDirectory(first)).map((entry) => [entry.name, entry.dir ? 2 : 1]);
    // And a stat as { type, size, mtime, ctime } (the holospace's own is { dir, size, label }). Without `type` the IDE
    // took the workspace's root for a file, and its Explorer showed no folder. The holospace keeps no times; the IDE
    // tells a changed file by its content.
    if (method === "stat") { const found = await space.workspace.stat(first); return { type: found.dir ? 2 : 1, size: found.size ?? 0, mtime: 0, ctime: 0, label: found.label ?? null }; }
    return space.workspace[method](first, ...rest);
  }
  if (call === "storage.readFile") return space.storage.readFile(settingsPath(first));
  if (call === "storage.writeFile") return space.storage.writeFile(settingsPath(first), rest[0]);
  if (call === "replace") return build.replace(first);
  if (call === "run.open") return build.open(first);
  if (call === "run.dispatch") return build.dispatch(first, rest[0]);
  return build.close(first);
}

/** A value the channel can carry: plain data and bytes; anything else (functions, handles) is left out. */
function plain(value) {
  if (value === null || value === undefined || typeof value !== "object" || ArrayBuffer.isView(value)) return value ?? null;
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, plain(v)]));
  if (Array.isArray(value)) return value.map(plain);
  return Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v !== "function").map(([k, v]) => [k, plain(v)]));
}

/**
 * Serve the IDE framed in `frame` from `ideOrigin`. Waits for its hello, then hands it one port and answers its
 * calls on it. `connect` is the rest of the connect message ({ space, app, limits, store }). `writable` and
 * `onWritable` keep the IDE told whether this tab may write; `onChanged` tells it which files of the workspace changed
 * under it (a project on disk edited outside the IDE: dev.mjs), as { event: "changed", value: [path…] }. Returns the remover.
 */
export function serveIde({ frame, ideOrigin, kernels, space, build, connect, onWritable = null, onChanged = null, onShows = null, onDrawn = null, window: view = globalThis }) {
  let port = null;
  const walled = new URL(ideOrigin).origin !== view.location.origin;
  const onMessage = (event) => {
    if (event.source !== frame.contentWindow || event.origin !== new URL(ideOrigin).origin) return;
    // The editor has drawn its window: what the page showed in its place while it loaded can go. Nothing is granted.
    if (event.data?.holospaceIde === "drawn" && event.data?.protocol === PROTOCOL) { onDrawn?.(); return; }
    if (event.data?.holospaceIde !== "hello" || event.data?.protocol !== PROTOCOL) return;
    // What the editor says it draws itself (its preview of the app), so the page need not draw the same beside it.
    // It changes only what this page lays out: nothing is granted by it.
    if (Array.isArray(event.data.shows)) onShows?.(event.data.shows.filter((name) => typeof name === "string").slice(0, 8));
    port?.close();
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = async ({ data }) => {
      const { id, call, args } = data ?? {};
      try {
        const value = await answer({ kernels, walled, space, build }, call, Array.isArray(args) ? args : []);
        port.postMessage({ id, ok: true, value: plain(value) });
      } catch (error) {
        port.postMessage({ id, ok: false, error: { code: error?.code ?? "ide.failed", message: String(error?.message ?? error) } });
      }
    };
    frame.contentWindow.postMessage({ holospaceIde: "connect", protocol: PROTOCOL, ...plain(connect) }, new URL(ideOrigin).origin, [channel.port2]);
  };
  view.addEventListener("message", onMessage);
  const stopWritable = onWritable?.((value) => port?.postMessage({ event: "writable", value })) ?? (() => {});
  const stopChanged = onChanged?.((paths) => port?.postMessage({ event: "changed", value: [...paths] })) ?? (() => {});
  return () => { view.removeEventListener("message", onMessage); stopWritable(); stopChanged(); port?.close(); port = null; };
}
