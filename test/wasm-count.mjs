// Counts the WebAssembly memories alive in each thread of a page (its window and every worker it starts), for
// finding what holds the renderer's wasm address space. Added to a context as an init script when WASM_COUNT is set.
function instrument(where) {
  if (self.__wasmCounted) return;
  self.__wasmCounted = true;
  const W = WebAssembly;
  const id = self.__wasmId ?? `${where}:${Math.random().toString(36).slice(2, 7)}`;
  let created = 0, freed = 0;
  const byTag = {}, madeTag = {};
  let channel = null;
  try { channel = new BroadcastChannel("wasm-count"); } catch { /* an opaque origin */ }
  let queued = false;
  // A worker reports each change at once: one ended soon after its last instance would otherwise never say it held it.
  const report = () => {
    if (where !== "window") { const m = { id, live: created - freed, created, byTag: { ...byTag }, madeTag: { ...madeTag } }; channel?.postMessage(m); self.__wasmLocal?.(m); return; }
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; const m = { id, live: created - freed, created, byTag: { ...byTag }, madeTag: { ...madeTag } }; channel?.postMessage(m); self.__wasmLocal?.(m); }, 20);
  };
  const registry = new FinalizationRegistry((tag) => { freed += 1; byTag[tag] -= 1; report(); });
  const own = (module) => W.Module.exports(module).some((e) => e.kind === "memory") && !W.Module.imports(module).some((e) => e.kind === "memory");
  const tagOf = (module) => {
    const names = W.Module.exports(module).map((e) => e.name);
    if (names.includes("holo_run")) return `guest${names.length}`;
    if (names.includes("b3_update")) return "hash";
    return `other${names.length}`;
  };
  const track = (instance, module) => {
    try {
      if (!module || !own(module)) return;
      const memory = Object.values(instance.exports).find((x) => x instanceof W.Memory);
      if (!memory) return;
      const tag = tagOf(module);
      created += 1;
      byTag[tag] = (byTag[tag] ?? 0) + 1;
      madeTag[tag] = (madeTag[tag] ?? 0) + 1;
      registry.register(memory, tag);
      report();
    } catch { /* not counted */ }
  };
  const Instance = W.Instance;
  W.Instance = new Proxy(Instance, { construct(target, args, nt) { const i = Reflect.construct(target, args, nt === W.Instance ? target : nt); track(i, args[0]); return i; } });
  const Memory = W.Memory;
  W.Memory = new Proxy(Memory, { construct(target, args, nt) { const m = Reflect.construct(target, args, nt === W.Memory ? target : nt); created += 1; byTag.js = (byTag.js ?? 0) + 1; madeTag.js = (madeTag.js ?? 0) + 1; registry.register(m, "js"); report(); return m; } });
  const instantiate = W.instantiate;
  W.instantiate = async function (source, imports) {
    const result = await instantiate.call(W, source, imports);
    if (result instanceof Instance) track(result, source);
    else track(result.instance, result.module);
    return result;
  };
  if (W.instantiateStreaming) {
    const streaming = W.instantiateStreaming;
    W.instantiateStreaming = async function (source, imports) { const result = await streaming.call(W, source, imports); track(result.instance, result.module); return result; };
  }
  // Workers this thread starts are counted too: each is started from a small script that counts first.
  const source = `(${instrument.toString()})`;
  if (typeof self.Worker === "function") {
    let n = 0;
    const Worker = self.Worker;
    self.Worker = new Proxy(Worker, {
      construct(target, [url, options = {}]) {
        const callers = (new Error().stack ?? "").split("\n").slice(2, 6).map((l) => (/at (?:async )?([\w.$]+) /.exec(l) ?? [])[1]).filter((f) => f && f !== "Object.construct" && f !== "guestWorker");
        const child = `${id}/w${++n}(${callers.slice(0, 2).join("<") || String(url).split("/").pop().slice(0, 24)})`;
        const abs = new URL(url, self.location.href).href;
        // A worker started from an address resolves its relative addresses against it, not against the blob it now starts from.
        const rebase = abs.startsWith("blob:") ? "" : `{ const base = ${JSON.stringify(abs)}; Object.defineProperty(self, "location", { value: new URL(base), configurable: true }); const f = self.fetch.bind(self); self.fetch = (input, init) => f(typeof input === "string" || input instanceof URL ? new URL(input, base).href : input, init); }`;
        const lead = URL.createObjectURL(new Blob([`self.__wasmId = ${JSON.stringify(child)}; ${rebase} ${source}("worker");`], { type: "text/javascript" }));
        const body = options.type === "module" ? `import ${JSON.stringify(lead)};\nimport ${JSON.stringify(abs)};` : `{ const k = Symbol.for("holospace.trusted-types"); if (!Object.hasOwn(self, k)) { let p = null; try { p = self.trustedTypes?.createPolicy?.("holospace", { createScriptURL: (u) => u }) ?? null; } catch { /* none */ } Object.defineProperty(self, k, { value: p }); } const tt = (u) => (self[k] ? self[k].createScriptURL(u) : u); importScripts(tt(${JSON.stringify(lead)})); importScripts(tt(${JSON.stringify(abs)})); }`;
        // A page that requires Trusted Types takes a worker's address only through its own policy, which the shell keeps
        // under this symbol (trusted-types.mjs); a plain string would be refused and the worker never started.
        const address = URL.createObjectURL(new Blob([body], { type: "text/javascript" }));
        const held = self[Symbol.for("holospace.trusted-types")];
        const worker = Reflect.construct(target, [held ? held.createScriptURL(address) : address, options]);
        const terminate = worker.terminate.bind(worker);
        worker.terminate = () => { channel?.postMessage({ id: child, gone: true }); self.__wasmLocal?.({ id: child, gone: true }); terminate(); };
        return worker;
      },
    });
  }
  // The window gathers every thread's count and logs the total, its peak, and who holds what.
  // A frame of another origin (the IDE's) cannot hear this page's channel, so it gathers and logs its own.
  const crossOrigin = () => { try { return window.top.location.origin !== location.origin; } catch { return true; } };
  if (typeof window === "object" && (window === window.top || (location.origin !== "null" && crossOrigin()))) {
    const threads = new Map();
    let peak = 0, last = "";
    const log = () => {
      let total = 0;
      for (const m of threads.values()) total += m.live;
      peak = Math.max(peak, total);
      const line = `WASM COUNT ${location.origin} total=${total} peak=${peak} threads=${threads.size}`;
      if (line === last) return;
      last = line;
      console.log(line);
      console.log(`WASM BY ${[...threads.values()].filter((m) => m.live > 0 || m.created > 0).map((m) => `${m.id.replace(/^window:\w+/, "win")}=${m.live}/${m.created}${JSON.stringify(m.byTag)}`).join(" ")}`);
    };
    // A thread's last count can arrive after it was ended; an ended thread holds nothing.
    const ended = new Set();
    self.__wasmLocal = (m) => { if (m.gone) { ended.add(m.id); threads.delete(m.id); } else if (!ended.has(m.id)) threads.set(m.id, m); log(); };
    if (channel) channel.onmessage = (event) => self.__wasmLocal(event.data);
    self.__wasmPeak = () => peak;
  }
  report();
}
export const wasmCountScript = `(${instrument.toString()})("window");`;
