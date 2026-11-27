// The worker of one WASI job, ended by the page when the job is done (wasi.mjs). A job is one of:
//   { job: "transpile", bytes, jspi }   a component to what runs it (wasi-jco.mjs, loaded only here)
//   { job: "run", program, linked, ... } one run of a transpiled program, to its exit
//   { job: "serve", program, linked, request, body, limit, ... } one request to a component that exports
//                                       wasi:http/incoming-handler, to the end of its handle()
// During a run the page may send { input: bytes } and { end: true } for its standard input (for a request, its
// body); they reach the program only while it is suspended (JSPI), since a program that runs without suspending
// holds the thread. The worker reports { output: fd, bytes } and { change: op } as they happen, then { exit: code }
// or { failed: { code, message } }. A request reports { head: { status, headers } | { error } }, { body: bytes },
// { finished } or { aborted: { code, message } } as they happen, then { handled: true } or { failed }.
import { Exit, wasiHost, treeOf, ifaceOf } from "./wasi-host.mjs";
import { httpHost } from "./wasi-http.mjs";

const JCO_ENTRY = typeof WASI_JCO_ENTRY === "string" ? WASI_JCO_ENTRY : "./wasi-jco.mjs";

const port = await (async () => {
  if (typeof self === "object" && typeof self.postMessage === "function" && typeof WorkerGlobalScope !== "undefined") {
    return { on: (take) => { self.onmessage = (event) => take(event.data); }, post: (message, transfer = []) => self.postMessage(message, transfer) };
  }
  const { parentPort } = await import(/* @vite-ignore */ "node:worker_threads");
  return { on: (take) => parentPort.on("message", take), post: (message, transfer = []) => parentPort.postMessage(message, transfer) };
})();

// A failure with no code of its own (a trap, an error in the glue) ended the program as a trap.
// One the engine could not give memory for (a RangeError: a memory it could not reserve or grow) ended it for memory.
const failure = (error) => ({ code: typeof error?.code === "string" ? error.code : error instanceof RangeError ? "engine.memory" : "engine.trap", message: String(error?.message ?? error) });

// The program's own glue is an ES module made from its bytes; it is imported from memory.
async function importText(text) {
  if (typeof Blob === "function" && typeof URL.createObjectURL === "function" && typeof WorkerGlobalScope !== "undefined") {
    const address = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
    try { return await import(/* @vite-ignore */ address); } finally { URL.revokeObjectURL(address); }
  }
  return import(/* @vite-ignore */ `data:text/javascript;base64,${btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(""))}`);
}

let host = null;
async function run({ program, linked, args, env, stdin, files, jspi, cwd = "" }) {
  // Only what the kernel linked is offered; a program that imports anything else is not instantiated.
  const offered = new Set(linked);
  const changes = [];
  host = wasiHost({
    args, env, stdin, jspi, cwd,
    tree: files === null ? null : treeOf(files),
    output: (fd, bytes) => port.post({ output: fd, bytes }, [bytes.buffer]),
    change: (op) => port.post({ change: op }),
    refused: (path) => port.post({ refused: path }),
  });
  const imports = {};
  for (const name of program.imports) {
    const iface = ifaceOf(name);
    if (!offered.has(iface)) throw Object.assign(new Error(`${name} was not linked`), { code: "wasi.refused", iface, import: name });
    if (!(name in host.imports)) throw Object.assign(new Error(`${name} is not provided by this host`), { code: "wasi.unsupported", iface, import: name });
    imports[name] = host.imports[name];
  }
  const modules = new Map(program.modules);
  const glue = await importText(program.js);
  const instance = await glue.instantiate((name) => WebAssembly.compile(modules.get(name)), imports);
  const runner = Object.entries(instance).find(([name]) => /^wasi:cli\/run(@|$)/.test(name) || name === "run")?.[1];
  if (typeof runner?.run !== "function") throw Object.assign(new Error("the component exports no wasi:cli/run"), { code: "wasi.component" });
  port.post({ started: true });
  try {
    const result = await runner.run();
    return result?.tag === "err" ? 1 : 0;
  } catch (error) {
    for (let cause = error; cause; cause = cause.cause) if (cause instanceof Exit) return cause.exitCode;
    if (error && typeof error === "object" && "payload" in error && !(error instanceof WebAssembly.RuntimeError) && error.code === undefined) return 1;
    throw error;
  }
}

// One request to a served component: wasi:http/types for it (wasi-http.mjs) beside the WASI the kernel linked.
let http = null;
async function serve({ program, linked, request, body, limit, jspi }) {
  const offered = new Set(linked);
  host = wasiHost({ args: ["handler"], jspi, tree: null, output: (fd, bytes) => port.post({ output: fd, bytes }, [bytes.buffer]) });
  http = httpHost(host.streams, {
    request, body, limit, jspi,
    respond: (head) => port.post({ head }),
    write: (bytes) => port.post({ body: bytes }, [bytes.buffer]),
    finish: () => port.post({ finished: true }),
    abort: (code, message) => port.post({ aborted: { code, message } }),
  });
  const provided = { ...host.imports, ...http.imports };
  const imports = {};
  for (const name of program.imports) {
    const iface = ifaceOf(name, { serving: true });
    if (!offered.has(iface)) throw Object.assign(new Error(`${name} was not linked`), { code: "wasi.refused", iface, import: name });
    if (!(name in provided)) throw Object.assign(new Error(`${name} is not provided by this host`), { code: "wasi.unsupported", iface, import: name });
    imports[name] = provided[name];
  }
  const modules = new Map(program.modules);
  const glue = await importText(program.js);
  const instance = await glue.instantiate((name) => WebAssembly.compile(modules.get(name)), imports);
  const handler = Object.entries(instance).find(([name]) => /^wasi:http\/incoming-handler(@|$)/.test(name))?.[1];
  if (typeof handler?.handle !== "function") throw Object.assign(new Error("the component exports no wasi:http/incoming-handler"), { code: "http.component" });
  port.post({ started: true });
  try {
    await handler.handle(http.request, http.outparam);
  } catch (error) {
    for (let cause = error; cause; cause = cause.cause) if (cause instanceof Exit) throw Object.assign(new Error(`the handler exited (${cause.exitCode})`), { code: "http.exit" });
    throw error;
  }
}

port.on(async (message) => {
  if (message.input) { (http ?? host)?.input(message.input); return; }
  if (message.end) { (http ?? host)?.end(); return; }
  try {
    if (message.job === "transpile") {
      const { transpile } = await import(/* @vite-ignore */ new URL(JCO_ENTRY, import.meta.url).href);
      const out = await transpile(message.bytes, { jspi: message.jspi });
      port.post({ transpiled: out }, out.modules.map(([, bytes]) => bytes.buffer));
    } else if (message.job === "run") {
      port.post({ exit: await run(message) });
    } else if (message.job === "serve") {
      await serve(message);
      port.post({ handled: true });
    }
  } catch (error) { port.post({ failed: failure(error) }); }
});
port.post({ ready: true });
