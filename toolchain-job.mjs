// One job of prism-code's model verbs (check, build, verify) or inspect, run by prism-code's own functions, from its npm
// release (toolchain.mjs): the gate model-cli.mjs runs, from its parts that read no disk (contract-rules.mjs, the
// design gate, lexlean-core.mjs, prove-core.mjs, relock.mjs, model-eval.mjs), then build-core.mjs's buildFromFiles.
// In a page it is a worker of its own, started for the job and ended after it; in Node it runs in the process. It is
// given everything as bytes, already held to their labels by the page, and fetches nothing; prism-code holds LexLean,
// the evaluator guest and Lean's kernel to their own pins again here. What it would write (a holo, CONFORMANCE.md, a
// lock written again) it gives back; the page writes it.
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

// ── the model verbs, as prism-code's model-cli.mjs runs them, from its pure parts ─────────────────────────────────

export const REPORT_SCHEMA = "prism/report/1";
export const EXIT = Object.freeze({ OK: 0, FAILED: 1, REFUSED: 2, USAGE: 64 });
/** Folders no gate reads (contract-rules.mjs SKIPPED_FOLDERS): the page leaves them out of what it gives a job. */
export const SKIPPED_FOLDERS = Object.freeze(["node_modules", "target", ".git", ".prism", ".lake", ".lexlean", ".claude", ".agents", "dist", "build", "vendor"]);

const utf8 = new TextDecoder("utf-8", { fatal: true });
const textOf = (bytes) => { try { return utf8.decode(bytes); } catch { return null; } };
const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const under = (dir, path) => (dir === "" ? path : path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : null);

/**
 * The model's files as LexLean reads them, `/`-rooted, as the shell has always given them (toolchain.mjs
 * projectFiles): no name starting with a dot, no prism.project, no notes, logs or JSON but lake-manifest.json, and no
 * target/ or node_modules/.
 */
export function modelFilesOf(files, model) {
  const out = new Map();
  for (const [path, bytes] of files) {
    const rel = under(model, path);
    if (rel === null) continue;
    const parts = rel.split("/");
    const name = parts.at(-1);
    if (parts.some((part) => part.startsWith("."))) continue;
    if (parts.slice(0, -1).some((part) => part === "target" || part === "node_modules")) continue;
    if (rel === "prism.project") continue;
    if (/\.(md|json|log)$/.test(name) && name !== "lake-manifest.json") continue;
    out.set(`/${rel}`, bytes);
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** One diagnostic of a report, as model-cli.mjs writes it. */
const diagnostic = ({ code, message, file = null, line = null, column = null, remediation = null, severity = "error", ...more }) =>
  ({ code: code ?? "report.uncoded", severity, file, line, column, message: String(message ?? ""), remediation, ...more });

/**
 * The gate of `check`, `build` and `verify` (model-cli.mjs gate): the template contract's ratchet when the
 * workspace keeps its register, the design gate, LexLean, Lean's kernel, then R3 and R5 of the contract with what the
 * kernel and the model said. `shown(path)` is a path of the project as the report names it.
 * Resolves { code (null when it passed), summary, diagnostics, checked, proved, snapshot, writes }.
 */
async function gate(job, m, { write, kernel, shown, record = false }) {
  const files = new Map(job.project.files);
  const model = job.project.model;
  const writes = [];
  const modelFiles = modelFilesOf(files, model);
  const inModel = [...modelFiles.keys()].map((path) => path.slice(1));
  const summary = {
    modulesChecked: inModel.filter((path) => /^src\/.+\.lex\.tex$/.test(path)).length,
    lexiconEntriesBound: inModel.filter((path) => /^language\/[^/]+\/entries\/[^/]+\.toml$/.test(path)).length,
    theoremsDeclared: 0, theoremsVerified: 0, contractViolations: 0,
  };
  const diagnostics = [];
  // The contract's root: the project, the model's folder or the folder above it, whichever keeps model/ids.toml.
  const candidates = [...new Set(["", model, parentOf(model)])];
  const root = candidates.find((dir) => files.has(dir === "" ? "model/ids.toml" : `${dir}/model/ids.toml`)) ?? null;
  const treeOf = () => {
    const texts = {};
    const skipped = [];
    for (const [path, bytes] of files) {
      const rel = root === null ? null : under(root, path);
      if (rel === null) continue;
      const text = textOf(bytes);
      if (text === null) skipped.push(rel); else texts[rel] = text;
    }
    return m.contract.textTree(texts, { skipped });
  };
  let tree = root === null ? null : treeOf();
  // build (template/2): CONFORMANCE.md is the register's generation, written before R1 judges it.
  if (write && tree && m.contract.isContract2Of(tree)) {
    try {
      const text = m.contract.conformanceDocumentOf(tree);
      const path = root === "" ? "CONFORMANCE.md" : `${root}/CONFORMANCE.md`;
      const bytes = new TextEncoder().encode(text);
      if (textOf(files.get(path) ?? new Uint8Array()) !== text) { files.set(path, bytes); writes.push([path, bytes]); tree = treeOf(); }
    } catch (error) { if (!error?.code) throw error; }
  }
  const contractDiagnostic = (d) => diagnostic({ code: d.code, message: d.message, file: d.file ? shown(root === "" ? d.file : `${root}/${d.file}`) : null, line: d.line ?? null, remediation: d.remediation ?? null, id: d.id ?? null });
  const ratchet = tree ? m.contract.checkContractOf(tree) : { applies: false, summary: {}, diagnostics: [] };
  if (ratchet.applies) {
    Object.assign(summary, { contractRoot: shown(root) || ".", ...ratchet.summary });
    for (const d of ratchet.diagnostics) diagnostics.push(contractDiagnostic(d));
  }
  const design = m.design.checkDesign(modelFiles).map((d) => diagnostic({ code: d.code, message: d.message, file: shown(model === "" ? d.file : `${model}/${d.file}`), line: d.line ?? null, remediation: d.remediation ?? null }));
  summary.designViolations = design.length;
  diagnostics.push(...design);
  const fromLexLean = (list) => (list ?? []).map(m.build.placed).map((d) => diagnostic({ code: d.code, message: d.message, severity: d.severity === "warning" ? "warning" : "error", file: d.file ? shown(model === "" ? d.file.replace(/^\//, "") : `${model}/${d.file.replace(/^\//, "")}`) : null, line: d.line, column: d.column, remediation: d.code === "LLC0102" ? "Run prism-code lock, or prism-code build, which does it first: either writes lexlean.lock again for the project as it is, and keeps it only when LexLean accepts it. Never edit the lock by hand." : null }));
  const checked = await m.lexlean.lexleanCheck(job.admitted, modelFiles);
  if (!checked.success) return { code: EXIT.REFUSED, summary, diagnostics: [...diagnostics, ...fromLexLean(checked.diagnostics)], writes, modelFiles };
  const taken = await m.lexlean.lexleanSnapshot(job.admitted, modelFiles);
  if (!taken.ok) return { code: EXIT.REFUSED, summary, diagnostics: [...diagnostics, ...fromLexLean(taken.check?.diagnostics), diagnostic({ code: "model.unchecked", message: "LexLean refused the model, so it has no semantic snapshot." })], writes, modelFiles };
  diagnostics.push(...fromLexLean(checked.diagnostics).filter((d) => d.severity === "warning"));
  let proved;
  try {
    proved = await m.prove.kernelProver(await kernel(), { record })({ files: modelFiles, snapshot: taken.snapshot, lexlean: job.admitted });
  } catch (error) {
    return { code: EXIT.FAILED, summary, diagnostics: [...diagnostics, diagnostic({ code: error?.code ?? "kernel.unavailable", message: `Lean's kernel could not run here (${error?.message ?? error}). This says nothing about the app.` })], writes, modelFiles };
  }
  // A theorem as the contract names it: Module.name, the kernel's name without the project's module_prefix.
  const prefix = /^module_prefix\s*=\s*"([^"]+)"/m.exec(textOf(modelFiles.get("/lexlean.toml") ?? new Uint8Array()) ?? "")?.[1] ?? null;
  const theorems = (proved.theorems ?? []).map((t) => ({ ...t, qualified: prefix && t.name?.startsWith(`${prefix}.`) ? t.name.slice(prefix.length + 1) : t.name ?? t.theorem }));
  summary.theoremsDeclared = theorems.length;
  summary.theoremsVerified = proved.ok ? theorems.length : theorems.filter((t) => String(t.status).startsWith("proved")).length;
  if (ratchet.applies) {
    const named = m.contract.checkTheoremsOf(tree, new Map(theorems.map((t) => [t.qualified, t])));
    for (const d of named.diagnostics) diagnostics.push(contractDiagnostic(d));
    summary.contractViolations += named.diagnostics.length;
    const contract2 = m.contract.isContract2Of(tree);
    let stated = [];
    if (contract2 || tree.text("model/brief.toml") !== null) { try { stated = m.eval.modelProgram(taken.snapshot).application.acceptanceVectors; } catch { stated = []; } }
    const refused = contract2 ? m.contract.checkRefusalsOf(tree, stated) : { diagnostics: [] };
    for (const d of refused.diagnostics) diagnostics.push(contractDiagnostic(d));
    summary.contractViolations += refused.diagnostics.length;
    // The brief (brief.mjs) reads the workspace from disk: it is not judged here, and the report says so.
    summary.briefViolations = 0;
    if (tree.text("model/brief.toml") !== null) diagnostics.push(diagnostic({ code: "brief.unjudged", severity: "warning", file: shown(root === "" ? "model/brief.toml" : `${root}/model/brief.toml`), message: "The workspace keeps a brief, and the brief is judged only by prism-code on disk.", remediation: `Run npx prism-code@${job.version} check on the project's folder to judge it.` }));
  }
  const unproved = theorems.filter((t) => !String(t.status).startsWith("proved"));
  if (!proved.ok) return { code: EXIT.FAILED, summary, diagnostics: [...diagnostics, ...(unproved.length ? unproved.map((t) => diagnostic({ code: "proof.rejected", message: `${t.theorem}: ${t.detail ?? t.status}` })) : [diagnostic({ code: "proof.rejected", message: proved.message })])], writes, modelFiles, theorems };
  if (summary.contractViolations > 0 || summary.designViolations > 0) return { code: EXIT.FAILED, summary, diagnostics, writes, modelFiles, theorems };
  return { code: null, summary, diagnostics, writes, modelFiles, theorems, proved, taken };
}

/** Whether the model's lexlean.lock is the one its files call for: { stale, candidate } (relock.mjs). */
function lockOf(m, modelFiles) {
  let candidate;
  try { candidate = m.relock.lockCandidate(new Map([...modelFiles].map(([path, bytes]) => [path.slice(1), bytes]))); } catch { return { stale: false, candidate: null }; }
  const held = modelFiles.get(`/${candidate.lockfile}`);
  return { stale: !held || textOf(held) !== candidate.text, candidate };
}

/**
 * Run one job. `job` is { command, version, modules: [[path, bytes]], ... } and, by command:
 *   check, build, verify   project: { files: [[path, bytes]] from the project's root, model: its LexLean folder },
 *                          lexlean: { bytes, kappa, encoding }, evaluator, kernel: { pins, files }, sources (build),
 *                          holo (verify: what build wrote, to be compared with the build of the model as it is)
 *   inspect                holo: bytes, format: a selector or null
 * `mount(modules)` gives urlOf(path); `load(bytes)` the kernel loader's factory; `say(fd, text)` is told stages.
 * Resolves { code, summary, diagnostics, writes: [[path, bytes]], holo? } for the model verbs (prism/report/1's
 * members, exit 0, 1 or 2 as model-cli.mjs says), or { code, json, text, error } for inspect.
 */
export async function runJob(job, { mount, load = null, say = () => {} }) {
  const started = performance.now();
  const urlOf = await mount(new Map(job.modules));
  const imp = (path) => import(/* @vite-ignore */ urlOf(path));
  if (job.command === "inspect") {
    const [inspection, archive] = await Promise.all([imp("inspect.mjs"), imp("archive.mjs")]);
    let value;
    try { value = await inspection.inspect(new Uint8Array(job.holo)); } catch (error) { return { code: EXIT.REFUSED, error: `${error?.code ?? "inspect.failed"}: ${error?.message ?? error}` }; }
    if (typeof job.format === "string") {
      let picked;
      try { picked = inspection.select(value, job.format); } catch (error) { return { code: EXIT.USAGE, error: String(error?.message ?? error) }; }
      if (!picked.found) return { code: EXIT.REFUSED, error: `inspect.selector: no value at ${job.format}` };
      return { code: EXIT.OK, text: `${typeof picked.value === "string" ? picked.value : archive.canonicalJson(picked.value ?? null)}\n` };
    }
    return { code: EXIT.OK, json: `${archive.canonicalJson(value)}\n`, text: inspection.formatInspection(value) };
  }
  if (!["check", "build", "verify"].includes(job.command)) throw Object.assign(new Error(`${job.command} is not a job of the toolchain`), { code: "toolchain.job" });
  const [build, toolchain, prove, lexlean, guest, evalModule, relock, contract, design] = await Promise.all(
    ["journey/build-core.mjs", "journey/toolchain.mjs", "journey/prove-core.mjs", "journey/lexlean-core.mjs", "journey/model-guest.mjs", "journey/model-eval.mjs", "journey/relock.mjs", "contract-rules.mjs", "design/gate.mjs"].map(imp));
  const m = { build, prove, lexlean, eval: evalModule, relock, contract, design };
  const admitted = await toolchain.compileAdmitted(new Response(job.lexlean.bytes), { label: job.lexlean.kappa, encoding: job.lexlean.encoding, what: "the LexLean executable" });
  job = { ...job, admitted: admitted.module };
  const kernelStore = toolchain.memoryStore();
  for (const bytes of job.kernel.files) await kernelStore.put(bytes);
  // Lean's kernel, opened afresh for this job alone, each of its files held to its pin again: only once LexLean has
  // checked the model, so a model that does not check costs no kernel.
  let opened = null;
  const kernel = () => (opened ??= prove.openKernelFrom(job.kernel.pins, { store: kernelStore, fetch: null, load: load ?? prove.loaderFromBlob, resettable: false }));
  const prefix = job.project.shownAs ?? "";
  const shown = (path) => (path === null ? null : `${prefix}${path}`.replace(/\/$/, "") || (prefix === "" ? "" : prefix.replace(/\/$/, "")));
  const ms = () => Math.round(performance.now() - started);
  const done = (code, summary, diagnostics, more = {}) => ({ code, summary, diagnostics, durationMs: ms(), writes: [], ...more });

  let writes = [];
  // A build writes a stale lock again first, as prism-code build does: proposed here, kept only when LexLean accepts it.
  if (job.command === "build") {
    const files = new Map(job.project.files);
    const { stale, candidate } = lockOf(m, modelFilesOf(files, job.project.model));
    if (stale) {
      const path = job.project.model === "" ? candidate.lockfile : `${job.project.model}/${candidate.lockfile}`;
      const proposed = new Map(modelFilesOf(files, job.project.model));
      proposed.set(`/${candidate.lockfile}`, new TextEncoder().encode(candidate.text));
      const judged = await lexlean.lexleanRun(admitted.module, proposed, ["--diagnostic-format", "json", "lock", "--check"]);
      if (judged.exit !== 0) return done(EXIT.REFUSED, {}, [diagnostic({ code: "lock.refused", file: shown(path), message: `LexLean does not accept the lock this command would write (LexLean exited ${judged.exit}), so nothing was written.`, remediation: "The project needs something this command does not lock; the message says what LexLean found." })]);
      const bytes = new TextEncoder().encode(candidate.text);
      files.set(path, bytes);
      writes.push([path, bytes]);
      job = { ...job, project: { ...job.project, files: [...files] } };
      say(2, `${shown(path)} was not the lock of the project as it is; it is written again, and LexLean accepted it.\n`);
    }
  }
  say(2, `${job.command}: LexLean, then Lean's kernel…\n`);
  const gated = await gate(job, m, { write: job.command === "build", kernel, shown, record: job.command !== "check" });
  writes = [...writes, ...gated.writes];
  if (job.command === "check") {
    const { stale } = lockOf(m, gated.modelFiles);
    const diagnostics = stale && !gated.diagnostics.some((d) => d.code === "LLC0102")
      ? [...gated.diagnostics, diagnostic({ code: "lock.stale", file: shown(job.project.model === "" ? "lexlean.lock" : `${job.project.model}/lexlean.lock`), message: "lexlean.lock is not the lock of the project as it is: lexlean.toml, a workspace file or a lexicon changed since it was written.", remediation: "prism-code build writes it again first, and keeps it only when LexLean accepts it; check writes nothing." })]
      : gated.diagnostics;
    return done(gated.code ?? EXIT.OK, gated.summary, diagnostics, { writes: [] });
  }
  if (gated.code !== null) return done(gated.code, gated.summary, gated.diagnostics, { writes: job.command === "build" ? writes : [] });
  // The build itself, prism-code's buildFromFiles, given the kernel's verdict the gate just reached.
  say(2, `${job.command}: writing the holo…\n`);
  const built = await build.buildFromFiles({
    files: gated.modelFiles, lexlean: admitted.module, evaluator: guest.admitEvaluator(job.evaluator), sources: job.sources !== false,
    // The same files, the same snapshot: the kernel is not asked twice.
    prove: async () => gated.proved,
  });
  const summary = { ...gated.summary, vectorsPassed: built.vectors?.passed ?? 0, vectorsTotal: built.vectors?.total ?? 0, ...(built.holo?.carries ? { carries: built.holo.carries } : {}), ...(built.holo?.page ? { page: built.holo.page } : {}) };
  if (!built.ok) return done(EXIT.FAILED, summary, [...gated.diagnostics, diagnostic({ code: built.code ?? "build.failed", message: built.message })], { writes: job.command === "build" ? writes : [] });
  const holo = { bytes: built.holo.bytes, label: built.holo.label, name: built.holo.name };
  if (job.command === "verify") return done(null, summary, gated.diagnostics, { holo });
  return done(EXIT.OK, summary, gated.diagnostics, { writes, holo });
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
