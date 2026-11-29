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
  "terminal.open": "terminal", "terminal.input": "terminal", "terminal.resize": "terminal", "terminal.close": "terminal",
});

/**
 * What a call's resource is put to the kernel as. HK-09 knows files, settings and a build. A terminal is the
 * holospace's own shell, which reads and writes the files and builds: it is answered only when the kernel allows this
 * frame both, and it reaches nothing the two do not.
 */
const ASKED = Object.freeze({ files: ["files"], settings: ["settings"], build: ["build"], terminal: ["files", "build"] });

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const settingsPath = (path) => (typeof path === "string" && path.startsWith(SETTINGS) && !path.split("/").includes("..") ? path : refuse("ide.refused", `${JSON.stringify(path)} is not under the IDE's settings, ${SETTINGS}`));

/**
 * Answer one call from the IDE. `walled` is whether the frame cannot reach this page (another origin). `space` is
 * the holospace the IDE was opened on, `{ workspace, storage }`; `build` is `{ replace, open, dispatch, close }`.
 * Gives the call's value, or throws its typed error.
 */
export async function answer({ kernels, walled, space, build, terminal = null }, call, args = []) {
  const resource = typeof call === "string" && Object.hasOwn(RESOURCE, call) ? RESOURCE[call] : refuse("ide.refused", `${JSON.stringify(call)} is not a call of ${PROTOCOL}`);
  for (const each of ASKED[resource]) {
    const decided = await kernels.ideBoundary.decide(`own ${walled ? "sandboxed" : "shared"} ${each} allow`);
    if (decided !== "allow") refuse("ide.refused", `the IDE boundary answered ${decided} for ${each} from a ${walled ? "walled" : "shared"} frame`);
  }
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
  if (resource === "terminal") {
    if (!terminal) refuse("ide.refused", "this holospace offers its IDE no terminal");
    if (call === "terminal.open") return terminal.open(first, rest[0]);
    if (call === "terminal.input") return terminal.input(first, rest[0]);
    if (call === "terminal.resize") return terminal.resize(first, rest[0], rest[1]);
    return terminal.close(first);
  }
  if (call === "run.open") return build.open(first);
  if (call === "run.dispatch") return build.dispatch(first, rest[0]);
  return build.close(first);
}

/** The handle of the app the holospace itself is running. No build opened to be tried is given it. */
export const RUNNING = 0;

/**
 * The builds an IDE may open, try and close: what `answer` is handed as `build`.
 * A holo that is, byte for byte, the app this holospace is already running is not started a second time: the IDE is
 * handed RUNNING, and what it asks of that handle is asked of the running app itself, so the app runs once and the
 * IDE's preview and the holospace show the same one. Any other holo is judged here and, when verified, run for the
 * IDE alone until it closes it. `running()` is `{ label, app }` for the app that runs now; `ask(request)` asks it.
 */
export function builds({ replace, open, run, labelOf, view, running, ask }) {
  const tried = new Map();
  let next = RUNNING;
  return {
    replace,
    open: async (holoBytes) => {
      const now = running();
      if (now && labelOf(new Uint8Array(holoBytes)) === now.label) {
        return { handle: RUNNING, live: true, verdict: "verified", address: now.app.address ?? now.label, name: now.app.name ?? null, view: now.app.view ? view(now.app.view) : null };
      }
      const judged = await open(holoBytes);
      const handle = ++next;
      if (judged.verdict === "verified") tried.set(handle, run(judged));
      return { handle, live: false, verdict: judged.verdict, address: judged.address ?? null, name: judged.name ?? null, view: judged.verdict === "verified" && judged.view ? view(judged.view) : null };
    },
    dispatch: async (handle, request) => {
      if (handle === RUNNING) return ask(request);
      return (await (tried.get(handle) ?? refuse("ide.refused", `no build ${handle} is open for the IDE`)).step(request)).at(-1) ?? "";
    },
    close: async (handle) => { tried.delete(handle); return null; },
    /** How many builds are run for the IDE alone now. */
    tried: () => tried.size,
  };
}

/**
 * The holospace's shell, for an IDE's terminal panel: what `answer` is handed as `terminal`.
 * The IDE draws; the shell, its prompt and its line editing are the holospace's own, the same session a person gets
 * in the holospace's own terminal (`session(term, shell)` is terminal.mjs's shellSession, `shell()` a new shell of
 * this holospace). What is typed crosses as text; what the shell writes goes back through `out(id, text)`, with each
 * line feed made a new line as a terminal's line discipline would, and `out(id, null)` once the shell has ended.
 * At most `most` are open at a time.
 */
export function terminals({ shell, session, out, most = 4 }) {
  const open = new Map();
  let next = 0;
  const size = (value, otherwise, limit) => (Number.isInteger(value) && value > 0 && value <= limit ? value : otherwise);
  const of = (id) => open.get(id) ?? refuse("ide.refused", `no terminal ${id} is open for the IDE`);
  const end = (id) => { const held = open.get(id); if (!held) return; open.delete(id); held.shell.interrupt?.().catch?.(() => {}); };
  return {
    open: async (cols, rows) => {
      if (open.size >= most) refuse("ide.refused", `the IDE has ${most} terminals open, the most it may`);
      const id = ++next;
      const typed = new Set();
      const sized = new Set();
      const decoder = new TextDecoder();
      const listen = (set) => (listener) => { set.add(listener); return { dispose: () => set.delete(listener) }; };
      const term = {
        cols: size(cols, 80, 1000), rows: size(rows, 24, 1000),
        write: (data, done) => {
          const text = (typeof data === "string" ? data : decoder.decode(data, { stream: true })).replace(/\r?\n/g, "\r\n");
          if (text && open.has(id)) out(id, text);
          done?.();
        },
        onData: listen(typed), onResize: listen(sized),
      };
      const made = await shell();
      const held = { term, typed, sized, shell: made, session: null };
      open.set(id, held);
      held.session = await session(term, made);
      held.session.ended.then(() => { if (open.delete(id)) out(id, null); });
      return { id, name: "holospace" };
    },
    input: async (id, text) => { const held = of(id); if (typeof text !== "string" || text.length > 65536) refuse("ide.refused", "what is typed is text, 65536 characters at most"); for (const listener of [...held.typed]) listener(text); return null; },
    resize: async (id, cols, rows) => { const held = of(id); held.term.cols = size(cols, held.term.cols, 1000); held.term.rows = size(rows, held.term.rows, 1000); for (const listener of [...held.sized]) listener({ cols: held.term.cols, rows: held.term.rows }); return null; },
    close: async (id) => { end(id); return null; },
    /** Every terminal ended: the IDE has gone, or has connected anew. */
    closeAll: () => { for (const id of [...open.keys()]) end(id); },
    count: () => open.size,
  };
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
export function serveIde({ frame, ideOrigin, kernels, space, build, terminal: terminalFor = null, connect, onWritable = null, onChanged = null, onShows = null, onDrawn = null, window: view = globalThis }) {
  let port = null;
  // What the shell writes is sent as an event on the channel the IDE holds now: { event: "terminal", value: { id, text } }.
  const terminal = terminalFor ? terminalFor((id, text) => port?.postMessage({ event: "terminal", value: { id, text } })) : null;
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
    terminal?.closeAll();
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = async ({ data }) => {
      const { id, call, args } = data ?? {};
      try {
        const value = await answer({ kernels, walled, space, build, terminal }, call, Array.isArray(args) ? args : []);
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
  return () => { view.removeEventListener("message", onMessage); stopWritable(); stopChanged(); terminal?.closeAll(); port?.close(); port = null; };
}
