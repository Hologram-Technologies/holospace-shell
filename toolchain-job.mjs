// One `check` or `build` of a Prism app, run by prism-code's own functions: the ones `prism-code check` and
// `prism-code build` run in Node and Prism IDE runs in its workers (build-core.mjs, lexlean-core.mjs, prove-core.mjs).
// In a page it is a worker of its own, started for the job and ended after it (toolchain.mjs); in Node it runs in the
// process. It is given everything as bytes, already held to their labels by the page (toolchain.mjs), and fetches
// nothing; prism-code holds LexLean, the evaluator guest and Lean's kernel to their own pins again here.
//
// Nothing is carried from one job to the next: the kernel is opened fresh, no verdict is kept or given, and the
// worker is ended. A build's holo is only bytes to the shell: it runs once the holospace has judged it (run).
//
// prism-code's modules are imported from addresses made here (`mount`). In a worker each is a blob: address of its
// bytes, in which each relative import of another module of the set is written as that module's blob: address,
// and nothing else is changed; in Node, a folder of the files as they are.
//
// Messages in:  { job }   as runJob takes it
// Messages out: { say: { fd, text } } as the job goes; then { done: result } or { failed: { code, message } }.

const dec = new TextDecoder();
const SPECIFIER = /(\bfrom\s*|(?:^|[\n;])\s*import\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/g;
const STATIC = /(\bfrom\s*|(?:^|[\n;])\s*import\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/g;

/** Where `spec` points from the module at `from`, both paths in the set: "a/b.mjs" + "../c.mjs" -> "c.mjs". */
export function resolveIn(from, spec) {
  const parts = from.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (parts.length === 0) return null; parts.pop(); continue; }
    parts.push(part);
  }
  return parts.join("/");
}

/**
 * The modules a module's text imports as it loads, as paths in the set: static imports and re-exports. A dynamic
 * import is not followed (prism-code's are of its Node-only parts, never reached by a job); where its target is in
 * the set anyway, blobMount still writes its address.
 */
export function staticImportsOf(path, bytes) {
  return [...dec.decode(bytes).matchAll(STATIC)].map((match) => resolveIn(path, match[3])).filter((target) => target !== null);
}

/**
 * Each module of `modules` (Map path -> bytes) at a blob: address, its relative imports of the set written as their
 * addresses. Gives urlOf(path). A module that imports itself round about cannot be made this way (toolchain.cycle).
 */
export function blobMount(modules) {
  const urls = new Map();
  const making = new Set();
  const urlOf = (path) => {
    if (urls.has(path)) return urls.get(path);
    if (!modules.has(path)) throw Object.assign(new Error(`${path} is not a module of the toolchain`), { code: "toolchain.module" });
    if (making.has(path)) throw Object.assign(new Error(`${path} imports itself round about`), { code: "toolchain.cycle" });
    making.add(path);
    const text = dec.decode(modules.get(path)).replace(SPECIFIER, (all, lead, quote, spec) => {
      const target = resolveIn(path, spec);
      return target !== null && modules.has(target) ? `${lead}${quote}${urlOf(target)}${quote}` : all;
    });
    const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
    making.delete(path);
    urls.set(path, url);
    return url;
  };
  return urlOf;
}

/** A diagnostic as a line: where, then what. */
const placed = (d) => `${d.file ? `${d.file}:${d.line ?? "?"}:${d.column ?? "?"}: ` : ""}${d.severity ?? "error"} ${d.code ?? ""}: ${d.message}`.replace(/ : /, ": ");

/**
 * Run one job. `job` is
 *   { command: "check" | "build", files: [[path, bytes]] (the project's, from its root), entries, modules: [[path, bytes]],
 *     lexlean: { bytes, kappa, encoding }, evaluator: bytes, kernel: { pins, files: [bytes] } }
 * `mount(modules)` gives urlOf(path); `load(bytes)` the kernel loader's factory (prove-core's loaderFromBlob in a
 * worker); `say(fd, text)` is told what the job says as it goes.
 * Resolves { code, stage, ms, holo? } — code 0 passed, 1 a theorem is not proved or the build failed after the check,
 * 2 the model does not check (prism-code's model verbs' exit codes); holo { bytes, label, name } for a build.
 */
export async function runJob(job, { mount, load = null, say = () => {} }) {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const urlOf = await mount(new Map(job.modules));
  const [build, toolchain, prove, lexlean, guest] = await Promise.all(job.entries.map((entry) => import(/* @vite-ignore */ urlOf(entry))));
  const admitted = await toolchain.compileAdmitted(new Response(job.lexlean.bytes), { label: job.lexlean.kappa, encoding: job.lexlean.encoding, what: "the LexLean executable" });
  const files = build.filesOf(job.files);
  const kernelStore = toolchain.memoryStore();
  for (const bytes of job.kernel.files) await kernelStore.put(bytes);
  // Lean's kernel, opened afresh for this job alone, each of its files held to its pin again: only once LexLean has
  // checked the model, so a model that does not check costs no kernel.
  let opened = null;
  const kernel = () => (opened ??= prove.openKernelFrom(job.kernel.pins, { store: kernelStore, fetch: null, load: load ?? prove.loaderFromBlob, resettable: false }));
  const theorems = (list) => { for (const t of list ?? []) say(t.status === "proved" ? 1 : 2, `  ${t.status === "proved" ? "proved" : t.status}  ${t.theorem}${t.status === "proved" ? "" : `: ${t.detail}`}\n`); };

  if (job.command === "check") {
    const checked = await lexlean.lexleanCheck(admitted.module, files);
    for (const d of (checked.diagnostics ?? []).map(build.placed)) say(2, `${placed(d)}\n`);
    if (!checked.success) { say(2, "LexLean refused the model. Fix it at the lines named, then check again.\n"); return { code: 2, stage: "check", ms: ms() }; }
    const taken = await lexlean.lexleanSnapshot(admitted.module, files);
    if (!taken.ok) { say(2, "LexLean refused the model, so it has no semantic snapshot.\n"); return { code: 2, stage: "check", ms: ms() }; }
    say(1, `LexLean checked the model sha256:${taken.snapshot.semantic_id} in ${checked.ms} ms.\n`);
    let judged;
    try {
      judged = await prove.kernelProver(await kernel(), { record: false })({ files, snapshot: taken.snapshot, lexlean: admitted.module });
    } catch (error) {
      say(2, `Lean's kernel could not run here (${error?.message ?? error}). This says nothing about the app.\n`);
      return { code: 1, stage: "prove", ms: ms() };
    }
    theorems(judged.theorems);
    say(judged.ok ? 1 : 2, `${judged.message}\n`);
    return { code: judged.ok ? 0 : 1, stage: "prove", ms: ms() };
  }

  if (job.command === "build") {
    const built = await build.buildFromFiles({
      files, lexlean: admitted.module, evaluator: guest.admitEvaluator(job.evaluator),
      prove: async (asked) => prove.kernelProver(await kernel())(asked),
      onStage: (stage) => say(1, `${stage}…\n`),
    });
    for (const d of built.diagnostics ?? []) say(2, `${placed(d)}\n`);
    theorems(built.theorems);
    say(built.ok ? 1 : 2, `${built.message}\n`);
    if (!built.ok) return { code: built.stage === "check" ? 2 : 1, stage: built.stage, ms: ms() };
    return { code: 0, stage: built.stage, ms: ms(), holo: { bytes: built.holo.bytes, label: built.holo.label, name: built.holo.name } };
  }
  throw Object.assign(new Error(`${job.command} is not a job of the toolchain`), { code: "toolchain.job" });
}

// In a worker: one job, then the page ends the worker.
if (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope) {
  globalThis.onmessage = async ({ data }) => {
    try {
      const result = await runJob(data.job, { mount: blobMount, say: (fd, text) => globalThis.postMessage({ say: { fd, text } }) });
      globalThis.postMessage({ done: result }, result.holo ? [result.holo.bytes.buffer] : []);
    } catch (error) {
      globalThis.postMessage({ failed: { code: error?.code ?? "toolchain.failed", message: String(error?.message ?? error) } });
    }
  };
}
