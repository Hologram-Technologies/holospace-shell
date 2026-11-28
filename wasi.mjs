// The WASI 0.2 component host: runs a component that exports wasi:cli/run, in a worker of its own that is
// ended when the program exits, linked to exactly the imports the kernel allows.
//
// It decides nothing. Each WASI interface the component imports is put to `decide(line)`, the kernel's
// program-imports word (HK-10, route `imports`): `<iface> <declared> <granted> <scope>`, iface one of
// cli io clocks random filesystem httpout sockets, answered `link` or `refuse`. Any answer but `link` refuses
// the program before it is instantiated (wasi.refused, naming the interface); nothing is stubbed. An import
// that is not WASI's, or a linked interface this host does not provide (wasi:http), is wasi.unsupported.
//
// How a component runs (no per-program glue is shipped):
//   1. jco (wasi-jco.mjs, loaded on first use in a worker of its own, ended after) reads the component's bytes
//      and gives its core modules and the JavaScript that lifts and lowers between them and the host. The
//      result is kept in this page's memory by the component's BLAKE3 label, so a second run starts at 2.
//   2. The kernel is asked about each interface the component imports.
//   3. The workspace, when there is one, is read whole through its provider (paths held by checkPath).
//   4. A worker (wasi-worker.mjs) runs the program on the host's WASI (wasi-host.mjs) with only the linked
//      interfaces. Output streams back as it is written; each change to the files streams back too and is
//      applied to the workspace when the program has ended, however it ended. The worker is then ended.
// A program that does not exit within `timeoutMs` (time on the clock from when it starts) has its worker
// ended and is refused (engine.time).
import { blake3Hex } from "./hash.mjs";
import { applyOp, contentOf, FILES_MAXIMUM, ifaceOf, treeOf } from "./wasi-host.mjs";
import { checkPath, walk } from "./workspace.mjs";
import { scriptURL } from "./trusted-types.mjs";

export { ifaceOf, PREOPEN, FILES_MAXIMUM } from "./wasi-host.mjs";
export const IFACES = Object.freeze(["cli", "io", "clocks", "random", "filesystem", "httpout", "sockets"]);
export const TIMEOUT_MS = 10000;
const SETUP_MS = 60000;
const CACHE_ENTRIES = 16;

const refuse = (code, message, more = {}) => { throw Object.assign(new Error(message), { code, ...more }); };

/** Whether this engine can suspend a program (WebAssembly JSPI), which a blocking call needs. */
export const jspiAvailable = () => typeof WebAssembly.Suspending === "function" && typeof WebAssembly.promising === "function";

// ---- Workers: one per job, counted while they live. ----
// A worker is never given a second job. In a browser one more is started ahead, holding nothing (no program, no
// files, no instance), so the next job does not wait for a worker's module to load: the spare. It is a job's worker,
// and counted, only once a job takes it; one no job takes within SPARE_MS is ended.
let live = 0;
/** How many WASI workers are running now (a job's; the spare, holding no job, is not one). */
export const wasiWorkers = () => live;
/** Whether a worker is started ahead, waiting for a job. */
export const wasiSpare = () => spare !== null;
const ENTRY = () => new URL(typeof window === "object" || typeof WorkerGlobalScope !== "undefined" ? "./wasi-worker.bundle.mjs" : "./wasi-worker.mjs", import.meta.url);
const SPARE_MS = 30000;
const inBrowser = () => typeof Worker === "function" && (typeof window === "object" || typeof WorkerGlobalScope !== "undefined");

async function startWorker(entry, { counted = true } = {}) {
  let ended = false;
  if (inBrowser()) {
    const worker = new Worker(scriptURL(entry), { type: "module" });
    if (counted) live += 1;
    const port = { post: (message, transfer = []) => worker.postMessage(message, transfer), end: () => { if (!ended) { ended = true; worker.terminate(); if (counted) live -= 1; } }, claim: () => { if (!counted && !ended) { counted = true; live += 1; } return !ended; }, onmessage: null, onerror: null };
    worker.onmessage = (event) => port.onmessage?.(event.data);
    worker.onerror = (event) => { event.preventDefault?.(); port.onerror?.(new Error(event.message ?? "the WASI worker failed")); };
    return port;
  }
  const { Worker: NodeWorker } = await import(/* @vite-ignore */ "node:worker_threads");
  const worker = new NodeWorker(entry, { execArgv: process.execArgv.filter((flag) => !flag.startsWith("--input-type")) });
  live += 1;
  // Ended is gone: end() settles when the thread has exited.
  const gone = new Promise((resolve) => worker.once("exit", () => { live -= 1; resolve(); }));
  const port = { post: (message, transfer = []) => worker.postMessage(message, transfer), end: () => { if (!ended) { ended = true; worker.terminate(); } return gone; }, onmessage: null, onerror: null };
  worker.on("message", (message) => port.onmessage?.(message));
  worker.on("error", (error) => port.onerror?.(error));
  return port;
}

/** A started worker that has said it is ready, or a refusal. */
async function startReady(entry, options) {
  const port = await startWorker(entry, options);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error(`the WASI worker did not start in ${SETUP_MS} ms`), { code: "engine.setup" })), SETUP_MS);
      port.onmessage = (message) => { if (message.ready) { clearTimeout(timer); resolve(); } };
      port.onerror = (error) => { clearTimeout(timer); reject(Object.assign(new Error(`the WASI worker failed to start: ${error?.message ?? error}`), { code: "engine.setup" })); };
    });
  } catch (error) { await port.end(); throw error; }
  return port;
}

let spare = null; // { href, ready: a promise of its port, timer }
/** Start the spare for `entry`, unless one is there. */
function startSpare(entry) {
  if (!inBrowser() || spare !== null) return;
  const made = { href: String(entry), ready: startReady(entry, { counted: false }), timer: null };
  // A spare that fails while it waits is ended and dropped; the next job starts its own.
  made.ready.then((port) => { port.onerror = () => { if (spare === made) spare = null; port.end(); }; }, () => { if (spare === made) spare = null; });
  made.timer = setTimeout(() => { if (spare === made) { spare = null; made.ready.then((port) => port.end(), () => {}); } }, SPARE_MS);
  spare = made;
}
/** A ready worker for one job: the spare when it is for `entry`, else one started now. Another spare is started. */
async function readyWorker(entry) {
  const href = String(entry);
  let port = null;
  if (spare !== null && spare.href === href) {
    const taken = spare;
    spare = null;
    clearTimeout(taken.timer);
    port = await taken.ready.catch(() => null);
    // Ended by the engine while it waited: a worker that is no longer there is not used.
    if (port !== null && port.claim()) { port.onmessage = null; port.onerror = null; } else port = null;
  }
  port ??= await startReady(entry);
  startSpare(entry);
  return port;
}

// ---- 1. Transpile, once per component and mode. ----
const transpiled = new Map();
// An engine's own words for a trap inside jco: V8's and SpiderMonkey's "unreachable", JavaScriptCore's "Unreachable code".
const TRAPPED = /unreachable/i;
let transpileRetries = 0;
/** How many transpiles were asked a second time because the first ended in a trap. */
export const wasiTranspileRetries = () => transpileRetries;
/** A component's bytes to { js, modules, imports, exports }, from this page's memory or a worker that runs jco. */
export async function transpileComponent(bytes, { jspi = jspiAvailable(), worker = ENTRY() } = {}) {
  const key = `blake3:${blake3Hex(bytes)}${jspi ? ":jspi" : ""}`;
  if (transpiled.has(key)) {
    const kept = transpiled.get(key);
    transpiled.delete(key);
    transpiled.set(key, kept);
    return kept;
  }
  // jco is WebAssembly, and an engine can end it in a trap of its own that the same bytes do not meet again:
  // WebKit's does, now and then ("Unreachable code should not be executed"), on components that transpile every
  // other time. A component jco truly cannot read traps or throws the same way each time. So a transpile that
  // ends in a trap is asked once more, of a new worker, and the second answer is the one given, whatever it is.
  const once = async () => {
  const port = await readyWorker(worker);
  try {
    const out = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error(`jco did not answer in ${SETUP_MS} ms`), { code: "engine.time" })), SETUP_MS);
      port.onmessage = (message) => {
        if (message.transpiled) { clearTimeout(timer); resolve(message.transpiled); }
        else if (message.failed) { clearTimeout(timer); reject(Object.assign(new Error(message.failed.message), { code: message.failed.code })); }
      };
      port.onerror = (error) => { clearTimeout(timer); reject(Object.assign(new Error(`jco's worker failed: ${error?.message ?? error}`), { code: "wasi.jco" })); };
      const copy = bytes.slice();
      port.post({ job: "transpile", bytes: copy, jspi }, [copy.buffer]);
    });
    return out;
  } finally { await port.end(); }
  };
  const out = await once().catch((error) => {
    if (error?.code !== "wasi.component" || !TRAPPED.test(String(error.message))) throw error;
    transpileRetries += 1;
    return once();
  });
  const kept = Object.freeze({ js: out.js, modules: out.modules, imports: Object.freeze(out.imports), exports: Object.freeze(out.exports), address: key.split(":jspi")[0] });
  transpiled.set(key, kept);
  while (transpiled.size > CACHE_ENTRIES) transpiled.delete(transpiled.keys().next().value);
  return kept;
}

// ---- 2. Link: the kernel's word for each interface the program imports. ----
/**
 * The interfaces to link, from the program's imports, or a refusal. `grants` are the interface words the
 * person has granted this program (only `httpout` needs one); scope is `inside`: the one preopen is the
 * holospace's workspace, and a path outside it is refused on every call.
 */
export async function link(imports, { decide, grants = [], serving = false }) {
  if (typeof decide !== "function") refuse("wasi.decide", "linking needs the kernel's decide(line)");
  const answers = new Map();
  for (const name of imports) {
    const iface = ifaceOf(name, { serving });
    if (iface === null) refuse("wasi.unsupported", `${name} is not a WASI interface; this host links only WASI's`, { import: name });
    if (!answers.has(iface)) {
      const line = `${iface} yes ${grants.includes(iface) ? "yes" : "no"} inside`;
      answers.set(iface, { line, answer: String(await decide(line)).trim() });
    }
    const { line, answer } = answers.get(iface);
    if (answer !== "link") refuse("wasi.refused", `${name} is refused: the kernel answered ${answer} to "${line}"`, { iface, import: name, answer });
  }
  return [...answers.keys()];
}

// ---- 3. The workspace, read whole. ----
async function readWorkspace(workspace) {
  if (!workspace) return null;
  const LIMIT = 100000;
  const entries = await walk(workspace, { limit: LIMIT });
  if (entries.length >= LIMIT) refuse("wasi.workspace", `the workspace has more than ${LIMIT} entries; a program here is given at most that many`);
  const files = [];
  let held = 0;
  for (const entry of entries) {
    if (entry.dir) { files.push([entry.path, null]); continue; }
    const bytes = await workspace.readFile(entry.path);
    held += bytes.length;
    if (held > FILES_MAXIMUM) refuse("wasi.workspace", `the workspace holds more than ${FILES_MAXIMUM} bytes, the most a program here is given`);
    files.push([entry.path, bytes]);
  }
  return files;
}

// What the program changed, applied to the workspace: removed things first, then new folders, then every new or changed file as one change.
async function writeBack(workspace, before, after) {
  const gone = [...before.keys()].filter((path) => path !== "" && (!after.has(path) || Boolean(after.get(path).dir) !== Boolean(before.get(path).dir))).sort();
  const removed = [];
  for (const path of gone) {
    if (removed.some((folder) => path.startsWith(`${folder}/`))) continue;
    await workspace.delete(path);
    removed.push(path);
  }
  const folders = [...after].filter(([path, node]) => path !== "" && node.dir && !(before.get(path)?.dir)).map(([path]) => path).sort();
  for (const path of folders) await workspace.createDirectory(path);
  const changed = [];
  for (const [path, node] of after) {
    if (node.dir) continue;
    const old = before.get(path);
    const now = contentOf(node);
    if (!old || old.dir || old.size !== node.size || !contentOf(old).every((byte, i) => byte === now[i])) changed.push([path, now.slice()]);
  }
  if (changed.length > 0) await workspace.writeFiles(changed);
}

// ---- 4. Run. ----
/**
 * Start a component. Gives, once it is linked and its worker has started:
 *   stdout, stderr   ReadableStreams of bytes, as the program writes them
 *   write(bytes), end()   its standard input; input given as `stdin` comes first. Input written after the start
 *                    reaches a program only where it can be suspended (JSPI); elsewhere a read that would wait
 *                    for it refuses the run (wasi.blocking)
 *   kill()           ends it (engine.killed)
 *   exit             a promise of { code }, or a refusal: engine.time, engine.trap, engine.killed, wasi.blocking,
 *                    or the workspace's own refusal of what the program wrote. Settles after the workspace has
 *                    taken the program's changes.
 * Options: args (after the program's name), env ({ name: value } or [[name, value]]), stdin (bytes, and the
 * input ends there unless `open` is true), workspace (a provider, workspace.mjs), decide (the kernel's imports
 * word), grants, timeoutMs, name (the program's own name, its first argument), jspi (default: if the engine has it),
 * cwd (a workspace path: the program's initial directory as wasi:cli gives it; a C library that does not ask for it
 * starts at the workspace's root), output(fd, bytes) (each write as it comes, in the order written, instead of the
 * two streams, which then stay empty).
 */
export async function spawnComponent(bytes, { args = [], env = [], stdin = null, open = false, workspace = null, decide, grants = [], timeoutMs = TIMEOUT_MS, name = "program", jspi = jspiAvailable(), worker = ENTRY(), cwd = "", output = null } = {}) {
  const directory = checkPath(cwd);
  const program = await transpileComponent(bytes, { jspi, worker });
  const linked = await link(program.imports, { decide, grants });
  const files = linked.includes("filesystem") ? await readWorkspace(workspace) : null;
  const before = files === null ? null : treeOf(files);
  const mirror = files === null ? null : treeOf(files);
  const refused = [];

  let out, err;
  const stdout = new ReadableStream({ start: (controller) => { out = controller; } });
  const stderr = new ReadableStream({ start: (controller) => { err = controller; } });
  const closeStreams = () => { for (const controller of [out, err]) try { controller.close(); } catch { /* closed */ } };

  const port = await readyWorker(worker);
  let settled = false;
  let timer = null;
  let resolveExit, rejectExit;
  const exit = new Promise((resolve, reject) => { resolveExit = resolve; rejectExit = reject; });
  exit.catch(() => {});
  const finish = async (outcome) => {
    if (settled) return;
    settled = true;
    if (timer !== null) clearTimeout(timer);
    await port.end();
    closeStreams();
    let writeError = null;
    if (workspace && before !== null) try { await writeBack(workspace, before, mirror); } catch (error) { writeError = error; }
    if (outcome.error) rejectExit(Object.assign(outcome.error, { refused }));
    else if (writeError) rejectExit(Object.assign(writeError, { exitCode: outcome.code, refused }));
    else resolveExit({ code: outcome.code, refused });
  };
  const typed = (code, message) => Object.assign(new Error(message), { code });

  port.onmessage = (message) => {
    if (settled) return;
    if (message.output !== undefined) { if (output) output(message.output, new Uint8Array(message.bytes)); else (message.output === 2 ? err : out).enqueue(new Uint8Array(message.bytes)); }
    else if (message.change) { if (mirror) applyOp(mirror, message.change); }
    else if (message.refused !== undefined) refused.push(message.refused);
    else if (message.started) { if (timeoutMs > 0) timer = setTimeout(() => finish({ error: typed("engine.time", `the program did not exit in ${timeoutMs} ms; it was ended`) }), timeoutMs); }
    else if (message.exit !== undefined) finish({ code: message.exit });
    else if (message.failed) finish({ error: typed(message.failed.code, message.failed.message) });
  };
  port.onerror = (error) => finish({ error: typed("engine.trap", `the program's worker failed: ${error?.message ?? error}`) });

  const environment = Array.isArray(env) ? env.map(([key, value]) => [String(key), String(value)]) : Object.entries(env).map(([key, value]) => [key, String(value)]);
  port.post({ job: "run", program: { js: program.js, modules: program.modules.map(([moduleName, moduleBytes]) => [moduleName, moduleBytes.slice()]), imports: [...program.imports] }, linked, args: [name, ...args.map(String)], env: environment, stdin: { chunks: stdin ? [stdin.slice()] : [], closed: !open }, files, jspi, cwd: directory });

  return Object.freeze({
    stdout, stderr, exit, linked,
    write(chunk) { if (!settled) { const copy = chunk.slice(); port.post({ input: copy }, [copy.buffer]); } },
    end() { if (!settled) port.post({ end: true }); },
    kill() { finish({ error: typed("engine.killed", "the program was killed") }); },
  });
}

async function collect(stream) {
  const parts = [];
  for (const reader = stream.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

/**
 * Run a component to its exit: { code, stdout, stderr } (bytes), and `refused`, the paths it was refused as
 * outside the workspace. A run that ends otherwise is refused with its reason (as spawnComponent's exit),
 * carrying the stdout and stderr written before it ended.
 */
export async function runComponent(bytes, options = {}) {
  const spawned = await spawnComponent(bytes, options);
  const [stdout, stderr] = [collect(spawned.stdout), collect(spawned.stderr)];
  try {
    const { code, refused } = await spawned.exit;
    return { code, stdout: await stdout, stderr: await stderr, refused };
  } catch (error) {
    throw Object.assign(error, { stdout: await stdout, stderr: await stderr });
  }
}

// ---- 5. Serve: one request to a component that exports wasi:http/incoming-handler. ----

/**
 * The limits of one request to a served component: the request's body (requestBytes, else http.limit), the
 * response's body (responseBytes, else the body errors with http.limit), the time to the response's status and
 * headers (headMs, else engine.time), and the time to the end of its body (totalMs, else the body errors with
 * engine.time). Each request is a worker of its own, ended when the response is done, however it ends.
 */
export const HTTP_LIMITS = Object.freeze({ requestBytes: 16 * 1024 * 1024, responseBytes: 64 * 1024 * 1024, headMs: 10000, totalMs: 60000 });
const INCOMING_HANDLER = /^wasi:http\/incoming-handler(@|$)/;

/**
 * A component made ready to serve: transpiled (once per component, as for a run) and linked by the kernel's
 * imports word, with wasi:http/types asked as `io` and wasi:http/outgoing-handler as `httpout` (wasi-host.mjs
 * ifaceOf). Refused as http.component when it exports no wasi:http/incoming-handler, and as wasi.refused when
 * the kernel does not link an interface it imports. Gives { program, linked, address, jspi, worker }.
 */
export async function prepareHandler(bytes, { decide, grants = [], jspi = jspiAvailable(), worker = ENTRY() } = {}) {
  const program = await transpileComponent(bytes, { jspi, worker });
  if (!program.exports.some((name) => INCOMING_HANDLER.test(name))) refuse("http.component", "the component exports no wasi:http/incoming-handler");
  const linked = await link(program.imports, { decide, grants, serving: true });
  return Object.freeze({ program, linked, address: program.address, jspi, worker });
}

async function collectAtMost(stream, most) {
  const parts = [];
  let held = 0;
  for (const reader = stream.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    held += value.length;
    if (held > most) { reader.cancel().catch(() => {}); refuse("http.limit", `the request's body is larger than ${most} bytes`); }
    parts.push(value);
  }
  const all = new Uint8Array(held);
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}

/**
 * One request to a prepared handler (prepareHandler), in a worker of its own. `request` is { method, pathWithQuery,
 * scheme, authority, headers: [[name, value]], body: bytes | ReadableStream | null }. The request's body streams
 * into the component where it can be suspended (JSPI); elsewhere it is read whole first, since a read that would
 * wait is refused there. Gives, once the component has set its response, { status, headers, body, done }: `body` a
 * ReadableStream of bytes as the component writes them, `done` a promise settled when the worker has ended.
 * Refuses before a response with http.limit, engine.time, engine.trap, http.error (the component answered an
 * error code), http.no-response (handle() returned without one) or the worker's own refusal (wasi.refused,
 * wasi.unsupported, wasi.blocking). After it, the body errors with those codes, or http.body when the component
 * dropped it unfinished. Cancelling the body ends the worker.
 */
export async function serveRequest(prepared, request, { limits = {}, onOutput = null } = {}) {
  const { jspi, worker } = prepared;
  const limit = { ...HTTP_LIMITS, ...limits };
  let given = { chunks: [], closed: true };
  let streamed = null;
  if (request.body instanceof ReadableStream) {
    if (jspi) { streamed = request.body; given = { chunks: [], closed: false }; }
    else given = { chunks: [await collectAtMost(request.body, limit.requestBytes)], closed: true };
  } else if (request.body) {
    if (request.body.length > limit.requestBytes) refuse("http.limit", `the request's body is larger than ${limit.requestBytes} bytes`);
    given = { chunks: [request.body.slice()], closed: true };
  }

  const port = await readyWorker(worker);
  const typed = (code, message) => Object.assign(new Error(message), { code });
  let resolveHead, rejectHead, resolveDone;
  const head = new Promise((resolve, reject) => { resolveHead = resolve; rejectHead = reject; });
  const done = new Promise((resolve) => { resolveDone = resolve; });
  let controller = null;
  let headed = false;
  let settled = false;
  const timers = [];
  const end = async (error = null) => {
    if (settled) return;
    settled = true;
    for (const timer of timers) clearTimeout(timer);
    await port.end();
    if (!headed) rejectHead(error ?? typed("http.no-response", "the component returned without setting a response"));
    else if (error) { try { controller.error(error); } catch { /* closed */ } }
    else { try { controller.close(); } catch { /* closed */ } }
    resolveDone();
  };
  const body = new ReadableStream({ start: (c) => { controller = c; }, cancel: () => end() });
  timers.push(setTimeout(() => end(typed("engine.time", `the component set no response in ${limit.headMs} ms; it was ended`)), limit.headMs));
  timers.push(setTimeout(() => end(typed("engine.time", `the response did not end in ${limit.totalMs} ms; it was ended`)), limit.totalMs));

  port.onmessage = (message) => {
    if (settled) return;
    if (message.output !== undefined) onOutput?.(message.output, new Uint8Array(message.bytes));
    else if (message.head) {
      if (message.head.error) { end(typed("http.error", `the component answered the error ${message.head.error}`)); return; }
      headed = true;
      clearTimeout(timers[0]);
      resolveHead({ status: message.head.status, headers: message.head.headers, body, done });
    } else if (message.body) controller.enqueue(new Uint8Array(message.body));
    else if (message.finished) end();
    else if (message.aborted) end(typed(message.aborted.code, message.aborted.message));
    else if (message.handled) end(headed ? typed("http.body", "the component returned before finishing the response's body") : null);
    else if (message.failed) end(typed(message.failed.code, message.failed.message));
  };
  port.onerror = (error) => end(typed("engine.trap", `the handler's worker failed: ${error?.message ?? error}`));

  port.post({
    job: "serve",
    program: { js: prepared.program.js, modules: prepared.program.modules.map(([name, bytes]) => [name, bytes.slice()]), imports: [...prepared.program.imports] },
    linked: prepared.linked,
    request: { method: request.method ?? "GET", pathWithQuery: request.pathWithQuery ?? "/", scheme: request.scheme ?? null, authority: request.authority ?? null, headers: request.headers ?? [] },
    body: given, limit: limit.responseBytes, jspi,
  });

  if (streamed) (async () => {
    let held = 0;
    const reader = streamed.getReader();
    try {
      for (;;) {
        const { done: over, value } = await reader.read();
        if (over || settled) break;
        held += value.length;
        if (held > limit.requestBytes) { reader.cancel().catch(() => {}); end(typed("http.limit", `the request's body is larger than ${limit.requestBytes} bytes`)); return; }
        const copy = value.slice();
        port.post({ input: copy }, [copy.buffer]);
      }
      if (!settled) port.post({ end: true });
    } catch (error) { end(typed("http.request", `the request's body failed: ${error?.message ?? error}`)); }
  })();
  return head;
}
