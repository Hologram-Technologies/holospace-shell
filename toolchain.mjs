// The Prism shell's prism-code verbs that need prism-code itself: init, check, build, verify and inspect, run in this
// page with no server, with the names, arguments, exit codes and --json reports `npx prism-code@<version>` gives.
//
// What runs is the release this shell pins (toolchain-pin.mjs): toolchain/listing.json, held to its BLAKE3 label,
// names every file taken from prism-code's npm release by label, and each is held to that label before anything is
// done with it. Where the bytes come from changes nothing: the IDE's κ folder or toolchain/kappa/ beside the shell
// only say where to ask, and the holospace's store keeps what was admitted by its label, so a second job fetches
// nothing. Lean's kernel is the shell's own (lean-kernel/, the pins reprove.mjs opens), admitted the same way.
//
// To the kernels it is a program like any other: each verb is a name that resolves to one κ, the listing's label,
// and the bytes the command word is told of are the listing's (HK-12: verified only when they are that label). It
// runs as a process (process.mjs, HK-11), and the interfaces it uses of the holospace are put to the program imports
// word first (HK-10): it reads and writes the project's files (filesystem, inside the workspace), the clock and
// random numbers, and nothing else; it has no network of its own. Each job is one worker (toolchain-job.mjs).
//
// Nothing is carried between jobs: Lean's kernel is opened afresh in each, no verdict is kept, and what a build makes
// is bytes, which are judged by the holospace's own open path (verify, run), never on the toolchain's word.
import { TOOLCHAIN } from "./toolchain-pin.mjs";
import { labelOf } from "./store.mjs";
import { link } from "./wasi.mjs";
import { walk } from "./workspace.mjs";
import { TOOLCHAIN_COMMANDS, resolvePath } from "./prism-shell.mjs";
import { scriptURL } from "./trusted-types.mjs";
import { admitBytes } from "./vendor/prism-code/src/journey/toolchain.mjs";
import { EXIT, REPORT_SCHEMA, SKIPPED_FOLDERS, modelFilesOf, staticImportsOf } from "./toolchain-job.mjs";
import { runInit } from "./toolchain-init.mjs";

export { TOOLCHAIN };
/** The shell's names that run the toolchain: prism-code's own verbs (prism-shell.mjs). */
export { TOOLCHAIN_COMMANDS };
/** The interfaces a job uses of the holospace, as WASI names them: what the imports word is asked about. */
export const TOOLCHAIN_IMPORTS = Object.freeze(["wasi:cli/environment", "wasi:cli/exit", "wasi:clocks/wall-clock", "wasi:random/random", "wasi:filesystem/preopens"]);
/** How long a job may take, from when it starts: a first build fetches about 6 MB and opens Lean's kernel. */
export const TOOLCHAIN_TIMEOUT_MS = 300000;
/** Where a build is written, under the model's folder, as `prism-code build` writes it. */
export const BUILD_FOLDER = ".prism/build";
/** The holospace page a built holo is opened on (prism-code's holospace-link.mjs HOLOSPACE_PAGE). */
export const HOLOSPACE_PAGE = "https://hologram-technologies.github.io/holospace-shell/space.html";
export const LISTING_SCHEMA = "holospace/toolchain/2";

const LABEL = /^blake3:[0-9a-f]{64}$/;
const enc = new TextEncoder();
const dec = new TextDecoder();
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const listed = (path) => typeof path === "string" && path !== "" && !path.startsWith("/") && !/[\u0000-\u001f\u007f\\?#]/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const joined = (dir, path) => (dir === "" ? path : path === "" ? dir : `${dir}/${path}`);

/**
 * The model's files as LexLean reads them, from `dir`, as `[["/path", bytes]]` (toolchain-job.mjs modelFilesOf): no
 * name starting with a dot, no prism.project, no notes, logs or JSON but lake-manifest.json, no target/ or node_modules/.
 */
export async function projectFiles(workspace, dir = "", { limit = 20000 } = {}) {
  const files = await rootFiles(workspace, dir, { limit, skip: false });
  return [...modelFilesOf(files.map(([path, bytes]) => [joined(dir, path), bytes]), dir)];
}

/** Every file of the project at `dir`, as [[path relative to dir, bytes]], leaving out the folders no gate reads. */
async function rootFiles(workspace, dir, { limit = 20000, skip = true } = {}) {
  const entries = await walk(workspace, { path: dir, limit });
  if (entries.length >= limit) refuse("toolchain.files", `the project has more than ${limit} entries`);
  const out = [];
  for (const entry of entries) {
    if (entry.dir) continue;
    const rel = dir === "" ? entry.path : entry.path.slice(dir.length + 1);
    if (skip && rel.split("/").slice(0, -1).some((part) => SKIPPED_FOLDERS.includes(part))) continue;
    out.push([rel, await workspace.readFile(entry.path)]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A job in a worker of its own, ended when it is done, killed or out of time. */
export function workerHost({ entry = new URL("./toolchain-job.mjs", import.meta.url) } = {}) {
  let live = 0;
  return Object.freeze({
    get live() { return live; },
    start(job, { say = () => {}, timeoutMs = TOOLCHAIN_TIMEOUT_MS } = {}) {
      const worker = new Worker(scriptURL(entry), { type: "module" });
      live += 1;
      let settle;
      const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
      let ended = false;
      const end = (fn) => { if (ended) return; ended = true; clearTimeout(timer); worker.terminate(); live -= 1; fn(); };
      const timer = setTimeout(() => end(() => settle.reject(Object.assign(new Error(`the job did not end within ${timeoutMs} ms`), { code: "engine.time" }))), timeoutMs);
      worker.onmessage = ({ data }) => {
        if (data?.say) return say(data.say.fd, data.say.text);
        if (data?.done) return end(() => settle.resolve(data.done));
        if (data?.failed) end(() => settle.reject(Object.assign(new Error(data.failed.message), { code: data.failed.code })));
      };
      worker.onerror = (event) => { event.preventDefault?.(); end(() => settle.reject(Object.assign(new Error(event.message || "the toolchain's worker failed"), { code: "engine.trap" }))); };
      const transfer = [job.lexlean?.bytes.buffer, job.evaluator?.buffer, ...(job.kernel?.files ?? []).map((bytes) => bytes.buffer)].filter(Boolean);
      worker.postMessage({ job }, transfer);
      return { done, kill: () => end(() => settle.reject(Object.assign(new Error("killed"), { code: "engine.killed" }))) };
    },
  });
}

// ── the report, as prism-code prints it ───────────────────────────────────────────────────────────────────────────
/** prism/report/1, as model-cli.mjs answers every model verb. */
export const reportOf = (command, durationMs, code, summary, diagnostics) => ({ schema: REPORT_SCHEMA, ok: code === EXIT.OK, command, durationMs, summary, diagnostics });

/** The report as a person reads it (model-cli.mjs formatReport, line for line where the browser has the member). */
export function formatReport(r) {
  const lines = [`${r.ok ? "ok      " : "failed  "} ${r.command}, in ${r.durationMs} ms`];
  const s = r.summary;
  if (s.modulesChecked !== undefined) lines.push(`  model      ${s.modulesChecked} module${s.modulesChecked === 1 ? "" : "s"}; ${s.theoremsVerified} of ${s.theoremsDeclared} theorems proved by Lean's kernel in this page`);
  if (s.idsRegistered !== undefined) lines.push(`  contract   ${s.idsRegistered} IDs, ${s.scenarios} scenarios, ${s.authorities} authorities, ${s.claims} claims; ${s.contractViolations} violation${s.contractViolations === 1 ? "" : "s"}`);
  if (s.artifact) lines.push(`  artifact   ${s.artifact}${s.address ? ` (${s.address})` : ""}`);
  if (s.vectorsTotal !== undefined) lines.push(`  vectors    ${s.vectorsPassed} of ${s.vectorsTotal} acceptance vectors pass`);
  if (s.holospace) lines.push(`  holospace  ${s.holospace.run}: runs it in this holospace, judged again here`, `             or open ${s.holospace.link}`, `             and choose ${s.holospace.choose}: the app runs there, in its own holospace, in your browser`);
  if (s.identitiesVerified !== undefined) lines.push(`  identities ${s.identitiesVerified ? "verified" : "NOT verified"}${s.verdict ? `; the launch verdict ${s.verdict}` : ""}`);
  if (s.reproved) lines.push(`  reproved   ${s.reproved.passed ? `Lean's kernel accepted a proof of all ${s.reproved.theorems.length} theorems again, from the holo alone` : `NOT proved again: ${s.reproved.reason}`}`);
  if (s.carries) lines.push(`  carries    ${["snapshot", "sources", "proof"].map((member) => `${member === "proof" ? "proof record" : member} ${s.carries[member] ? "yes" : "no"}`).join(", ")}`);
  for (const d of r.diagnostics) {
    lines.push(`  ${d.severity === "warning" ? "warning" : "error  "} ${d.file ? `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ""}` : ""}: ` : ""}${d.code}: ${String(d.message).replace(/\n/g, "\n    ")}`);
    if (d.remediation) lines.push(`          ${d.remediation}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The link that opens a holo in its own holospace, by its label (prism-code's holospace-link.mjs). */
export const holospaceLink = (address) => (LABEL.test(address ?? "") ? `${HOLOSPACE_PAGE}#app=${address}` : null);

/**
 * Arguments as prism-code's CLI parses them: `--name value`, `--name=value`, flags. `values` are the options that
 * take a value. Gives { positional, options } or { error }.
 */
export function parseArgs(argv, { values = [], flags = [] }) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (values.includes(key)) {
        const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
        if (typeof value !== "string" || value === "") return { error: `--${key} takes a value` };
        options[key] = value;
      } else if (flags.includes(key) && eq < 0) options[key] = true;
      else return { error: `unknown option ${a}` };
    } else positional.push(a);
  }
  return { positional, options };
}

/**
 * The toolchain, opened by its pin. Given:
 *   pin         toolchain-pin.mjs's TOOLCHAIN by default
 *   base        where the shell is served: the listing and toolchain/kappa/ are beside it
 *   store       the holospace's store ({ getBlob, putBlob, writable }): admitted bytes are kept and read back by label
 *   fetchBytes  (url) -> Uint8Array, how a source is asked; fetch by default
 *   kernel      Lean's kernel's pins, as reprove.mjs kernelPins() gives them; kernelFetch (url) -> Response for them
 *   host        what runs a job: workerHost() in a page; in Node, an object with the same start()
 * Gives { label, version(), listing(), listingBytes(), admit(path), modules(), template(), job(command, extra), runner(command, options) }.
 */
export function openToolchain({ pin = TOOLCHAIN, base = new URL("./", import.meta.url), store = null, fetchBytes, kernel, kernelFetch = (url) => globalThis.fetch(url), host = workerHost() } = {}) {
  if (!LABEL.test(pin?.label ?? "")) refuse("toolchain.pin", `${JSON.stringify(pin?.label)} is not the BLAKE3 label of a toolchain`);
  if (!kernel?.loader || !kernel?.kernel || !kernel?.library) refuse("toolchain.kernel", "the toolchain proves with Lean's kernel, and was given no pins for it");
  const source = pin.source.endsWith("/") ? pin.source : `${pin.source}/`;
  const hexOf = (kappa) => kappa.slice("blake3:".length);
  const addressOf = (kappa, own) => (own ? new URL(`${pin.kept}${hexOf(kappa)}`, base).href : `${source}${pin.store}${hexOf(kappa)}`);
  const get = fetchBytes ?? (async (url) => { const response = await globalThis.fetch(url); if (!response.ok) refuse("toolchain.fetch", `${url} answered ${response.status}`); return new Uint8Array(await response.arrayBuffer()); });
  const held = new Map();
  /** Bytes by their label: from the store if it holds them as that label, else from where they are asked, once, and kept. */
  const take = (kappa, url) => {
    if (!held.has(kappa)) {
      const taking = (async () => {
        const kept = store ? await store.getBlob(kappa).catch(() => null) : null;
        if (kept && labelOf(kept) === kappa) return kept;
        const bytes = await get(url);
        if (labelOf(bytes) !== kappa) refuse("toolchain.altered", `${url} is ${labelOf(bytes)}, not ${kappa}`);
        if (store && store.writable !== false) await store.putBlob(bytes).catch(() => {});
        return bytes;
      })();
      held.set(kappa, taking);
      taking.catch(() => held.delete(kappa));
    }
    return held.get(kappa);
  };
  let listing = null;
  const read = () => (listing ??= take(pin.label, new URL(pin.listing, base).href).then((bytes) => {
    let parsed;
    try { parsed = JSON.parse(dec.decode(bytes)); } catch { refuse("toolchain.listing", "the toolchain's listing is not JSON"); }
    if (parsed?.schema !== LISTING_SCHEMA || parsed.files === null || typeof parsed.files !== "object") refuse("toolchain.listing", `the toolchain's listing is not ${LISTING_SCHEMA}`);
    for (const [path, file] of Object.entries(parsed.files)) if (!listed(path) || !LABEL.test(file?.kappa ?? "")) refuse("toolchain.listing", `the listing's entry ${JSON.stringify(path)} is not a path and a label`);
    if (parsed.prismCode?.version !== pin.prismCode) refuse("toolchain.listing", `the listing is of prism-code ${parsed.prismCode?.version}, and the pin names ${pin.prismCode}`);
    return Object.freeze({ bytes, ...parsed });
  }).catch((error) => { listing = null; throw error; }));
  const admit = async (path) => {
    const { files } = await read();
    if (!Object.hasOwn(files, path)) refuse("toolchain.listing", `${path} is not a file of the toolchain ${pin.label}`);
    return take(files[path].kappa, addressOf(files[path].kappa, files[path].own === true));
  };
  /** prism-code's modules a job imports, and every module they import, as [[path under the release's src/, bytes]]. */
  let mods = null;
  const modules = () => (mods ??= (async () => {
    const { files, root, entries } = await read();
    const seen = new Map();
    const visit = async (path) => {
      if (seen.has(path)) return;
      if (!Object.hasOwn(files, root + path)) refuse("toolchain.listing", `${root}${path} is imported and is not a file of the toolchain`);
      seen.set(path, null);
      const bytes = await admit(root + path);
      seen.set(path, bytes);
      await Promise.all(staticImportsOf(path, bytes).map(visit));
    };
    await Promise.all(entries.map(visit));
    return [...seen].sort(([a], [b]) => (a < b ? -1 : 1));
  })().catch((error) => { mods = null; throw error; }));
  /**
   * The canonical template and starter page the release's init writes: { index, object(label), page }. index.json is
   * held to its own label (journey/template.mjs canonicalTemplate), and each file to the label the index gives it.
   */
  const template = async () => {
    const { template: indexPath, starterPage, files } = await read();
    const index = JSON.parse(dec.decode(await admit(indexPath)));
    if (index.schema !== "prism/template-bundle/1" || labelOf(enc.encode(JSON.stringify(index.files))) !== index.label) refuse("template.altered", `the template's index is not the one its label ${index.label} names`);
    const folder = indexPath.slice(0, indexPath.lastIndexOf("/") + 1);
    const object = async (label) => {
      const bytes = await admit(`${folder}objects/${hexOf(label)}`);
      if (labelOf(bytes) !== label) refuse("template.altered", `the template's object ${label} is not its bytes`);
      return bytes;
    };
    const page = new Map();
    for (const path of Object.keys(files)) if (path.startsWith(starterPage)) page.set(path.slice(starterPage.length), await admit(path));
    return { index, object, page };
  };
  /** Lean's kernel's three files, decoded and held to their pins, kept in the store by label as reprove keeps them. */
  const kernelStore = store ? { get: (label) => store.getBlob(label).catch(() => null), put: (bytes) => (store.writable === false ? null : store.putBlob(bytes)) } : null;
  const kernelFiles = () => Promise.all(["loader", "kernel", "library"].map((name) => admitBytes(kernel[name], { store: kernelStore, fetch: kernelFetch, what: `Lean's kernel's ${name}`, refuse: (message) => Object.assign(new Error(message), { code: "toolchain.kernel" }) })));

  /** Everything a job is given, each part held to its label. */
  async function job(command, extra = {}) {
    const { prismCode, lexlean, evaluator } = await read();
    if (command === "inspect") return { command, version: prismCode.version, modules: await modules(), ...extra };
    const [mods, gz, guest, kernelBytes] = await Promise.all([modules(), admit(lexlean.file), admit(evaluator), kernelFiles()]);
    const plain = (p) => ({ kappa: p.kappa, url: p.url, encoding: p.encoding });
    return {
      command, version: prismCode.version, modules: mods, ...extra,
      lexlean: { bytes: gz.slice(), kappa: lexlean.kappa, encoding: lexlean.encoding },
      evaluator: guest.slice(),
      kernel: { pins: { loader: plain(kernel.loader), kernel: plain(kernel.kernel), library: plain(kernel.library) }, files: kernelBytes.map((bytes) => bytes.slice()) },
    };
  }

  /**
   * What runs `command` as a process (spawnProcess's runner), with prism-code's arguments and exit codes:
   *   init [<dir>] [--name <name>] [--no-skill] [--force]
   *   check [<dir>] [--project <dir>] [--json]          check <app.holo> [--json]
   *   build [<dir>] [--project <dir>] [--out <dir>] [--no-sources] [--json]
   *   verify [<app.holo | dir>] [--project <dir>] [--json]
   *   inspect <app.holo> [--json] [--format <path>]
   * `open(holoBytes, { prove })` is the holospace's own judgement, which verify and `check <app.holo>` report.
   */
  const runner = (command, { open = null } = {}) => async (bytes, { args = [], cwd = "", workspace = null, decide, output = null, timeoutMs = TOOLCHAIN_TIMEOUT_MS } = {}) => {
    if (!TOOLCHAIN_COMMANDS.includes(command)) refuse("toolchain.job", `${command} is not a command of the toolchain`);
    if (labelOf(bytes) !== pin.label) refuse("toolchain.altered", `${command} was given bytes that are not the toolchain ${pin.label}`);
    // The kernel's word on each interface the toolchain uses, before anything of it runs.
    await link(TOOLCHAIN_IMPORTS, { decide });
    const say = (fd, text) => output?.(fd, enc.encode(text));
    let running = null;
    let killed = false;
    const started = Date.now();
    const usage = (message, line) => { say(2, `${message}\n\nUsage: ${line}\n`); return { code: EXIT.USAGE }; };
    const run = async (given) => {
      if (killed) refuse("engine.killed", "killed");
      running = host.start(given, { say, timeoutMs });
      return running.done;
    };
    const shownFrom = (path) => {
      // A path of the workspace as the report names it: relative to the folder the shell is in, as prism-code's
      // are to the folder it runs in.
      const from = cwd === "" ? [] : cwd.split("/");
      const to = path === "" ? [] : path.split("/");
      let i = 0;
      while (i < from.length && i < to.length && from[i] === to[i]) i += 1;
      return [...from.slice(i).map(() => ".."), ...to.slice(i)].join("/");
    };
    const statOf = (path) => workspace.stat(path).catch(() => null);
    const answer = (code, summary, diagnostics, json) => {
      const report = reportOf(command, Date.now() - started, code, summary, diagnostics);
      say(1, json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
      return { code };
    };
    /** The project at `dir` (model-cli.mjs openProject): its manifest's [model] source, and the LexLean folder (tiers.mjs lexleanProjectDir). */
    const projectAt = async (dir, explicit) => {
      let source = null;
      const manifest = await workspace.readFile(joined(dir, "prism.toml")).catch(() => null);
      if (manifest) {
        const model = /^\[model\]\s*$([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(dec.decode(manifest))?.[1] ?? "";
        source = /^source\s*=\s*"([^"\n]*)"/m.exec(model)?.[1] ?? null;
      }
      const has = async (folder) => Boolean(await statOf(joined(joined(dir, folder), "lexlean.toml")));
      if (explicit) {
        const at = resolvePath(`/${dir}`, explicit);
        if (at === null || !(at === dir || at.startsWith(`${dir}/`) || dir === "")) return { error: { code: "tier.project", message: `--project ${explicit} is outside /${dir}` } };
        const rel = dir === "" ? at : at.slice(dir.length + 1);
        if (!(await has(rel))) return { error: { code: "tier.project", message: `no lexlean.toml in --project ${explicit}` } };
        return { model: rel };
      }
      const candidates = [""];
      if (source) {
        let at = resolvePath(`/${dir}`, source);
        while (at !== null && at !== dir && (dir === "" || at.startsWith(`${dir}/`))) {
          candidates.push(dir === "" ? at : at.slice(dir.length + 1));
          at = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : "";
        }
      }
      for (const candidate of candidates) if (await has(candidate)) return { model: candidate };
      if (!source) {
        const children = [];
        for (const entry of await workspace.readDirectory(dir).catch(() => [])) if (entry.dir && (await has(entry.name))) children.push(entry.name);
        if (children.length === 1) return { model: children[0] };
        if (children.length > 1) return { error: { code: "tier.project", message: `${children.length} LexLean projects here (${children.join(", ")}); name one with --project <dir>` } };
      }
      return { error: { code: "tier.project", message: `no lexlean.toml in /${dir}${source ? ` or under [model] source = ${JSON.stringify(source)}` : " or a directory directly under it"}; name the LexLean project with --project <dir>` } };
    };
    const refusedProject = (error, json) => answer(EXIT.REFUSED, {}, [{ code: error.code, severity: "error", file: null, line: null, column: null, message: error.message, remediation: "Run init <dir> to scaffold a project, or name the model with --project <dir>." }], json);
    /** The holo build wrote for the model at `model`: the one .holo under its .prism/build, or null. */
    const builtIn = async (model) => {
      const folder = joined(model, BUILD_FOLDER);
      const holos = (await workspace.readDirectory(folder).catch(() => [])).filter((entry) => !entry.dir && entry.name.endsWith(".holo"));
      return holos.length === 1 ? joined(folder, holos[0].name) : null;
    };
    /** verify's judgement of a holo (model-cli.mjs replay): the holospace's own open, the proof record re-proved. */
    const judge = async (path, holo) => {
      const summary = { artifact: shownFrom(path), identitiesVerified: false, vectorsPassed: 0, vectorsTotal: 0 };
      const diagnostics = [];
      if (typeof open !== "function") return { code: EXIT.REFUSED, summary, diagnostics: [{ code: "verify.unjudged", severity: "error", file: summary.artifact, line: null, column: null, message: "This shell has no holospace to judge a holo with.", remediation: null }] };
      const opened = await open(holo, { prove: true });
      const facts = opened.facts ?? {};
      summary.identitiesVerified = facts.seal === "intact" && facts.members === "match";
      summary.vectorsPassed = opened.replay?.passed ?? 0;
      summary.vectorsTotal = opened.replay?.total ?? 0;
      summary.sealed = { passed: summary.identitiesVerified };
      summary.vectors = { passed: facts.vectors === "passed", replayed: summary.vectorsPassed, total: summary.vectorsTotal };
      summary.verdict = opened.verdict;
      summary.reproved = opened.reproved ? { passed: opened.reproved.passed === true, theorems: opened.reproved.theorems ?? [], ...(opened.reproved.reason ? { reason: opened.reproved.reason } : {}) } : { passed: false, theorems: [], reason: "this holospace has no Lean kernel to prove with" };
      const d = (code, message, remediation = "Build it again from the model; never edit its bytes.") => diagnostics.push({ code, severity: "error", file: summary.artifact, line: null, column: null, message, remediation });
      if (!summary.identitiesVerified) d("holo.identities", "The identities the holo states are not the identities of its bytes.");
      if (summary.vectorsTotal === 0) d("vectors.none", "The artifact carries no acceptance vector, so nothing was replayed.", "State examples in the model: one for every accepted path and every typed error.");
      for (const index of (Array.isArray(opened.replay?.failed) ? opened.replay.failed : []).slice(0, 12)) d("vectors.failed", `Acceptance vector ${index?.index ?? index} answers otherwise than the model states.`, "Repair the rule or the example in the model, then build again.");
      if (summary.reproved.passed !== true) d("verify.reproved", summary.reproved.reason ?? "The holo was not proved again.");
      if (opened.verdict !== "verified" && diagnostics.length === 0) d(`holo.${opened.verdict}`, `The holospace's launch verdict is ${opened.verdict}.`);
      return { code: diagnostics.length > 0 ? EXIT.FAILED : EXIT.OK, summary, diagnostics };
    };

    const exit = (async () => {
      if (!workspace) { say(2, `${command}: there is no workspace\n`); return { code: EXIT.REFUSED }; }
      if (command === "init") {
        const { prismCode } = await read();
        const code = await runInit(args, { workspace, dir: cwd, resolvePath, template: await template(), version: prismCode.version, say });
        return { code };
      }
      if (command === "inspect") {
        const parsed = parseArgs(args, { values: ["format"], flags: ["json"] });
        if (parsed.error) return usage(parsed.error, "inspect <app.holo> [--json] [--format <path>]");
        if (parsed.positional.length !== 1) return usage("inspect takes one artifact", "inspect <app.holo> [--json] [--format <path>]");
        const path = resolvePath(`/${cwd}`, parsed.positional[0]);
        const holo = path === null ? null : await workspace.readFile(path).catch(() => null);
        if (holo === null) { say(2, `load.path: /${path ?? parsed.positional[0]} does not exist\n`); return { code: EXIT.REFUSED }; }
        const result = await run(await job("inspect", { holo: holo.slice(), format: parsed.options.format ?? null }));
        if (result.error) { say(2, `${result.error}\n`); return { code: result.code }; }
        say(1, typeof parsed.options.format === "string" ? result.text : parsed.options.json ? result.json : result.text);
        return { code: result.code };
      }
      const forms = {
        check: "check [<dir>] [--project <dir>] [--json]",
        build: "build [<dir>] [--project <dir>] [--out <dir>] [--no-sources] [--json]",
        verify: "verify [<app.holo | dir>] [--project <dir>] [--json]",
      };
      const parsed = parseArgs(args, { values: command === "build" ? ["project", "out"] : ["project"], flags: command === "build" ? ["json", "no-sources"] : ["json"] });
      if (parsed.error) return usage(parsed.error, forms[command]);
      const { positional, options } = parsed;
      if (positional.length > 1) return usage(`${command} takes at most one ${command === "verify" ? "holo or project" : "project"}`, forms[command]);
      const target = resolvePath(`/${cwd}`, positional[0] ?? ".");
      if (target === null) { say(2, `${command}: ${positional[0]} is not in the workspace\n`); return { code: EXIT.REFUSED }; }
      const info = await statOf(target);
      if (!info) return answer(EXIT.REFUSED, {}, [{ code: "load.path", severity: "error", file: null, line: null, column: null, message: `/${target} does not exist`, remediation: "Name a holo, or a project directory." }], options.json);
      // A holo: verify judges it (and check, without a policy, says its verdict); build takes a project.
      if (!info.dir) {
        if (command === "build") return usage("build takes a project directory, not a holo", forms.build);
        const holo = await workspace.readFile(target);
        const judged = await judge(target, holo);
        return answer(judged.code, judged.summary, judged.diagnostics, options.json);
      }
      const project = await projectAt(target, options.project);
      if (project.error) return refusedProject(project.error, options.json);
      const files = await rootFiles(workspace, target);
      const model = project.model;
      const shownAs = shownFrom(target);
      const given = { project: { files, model, shownAs: shownAs === "" ? "" : `${shownAs}/` }, sources: options["no-sources"] !== true };
      const result = await run(await job(command, given));
      const modelAt = joined(target, model);
      for (const [path, bytes] of result.writes ?? []) await workspace.writeFile(joined(target, path), new Uint8Array(bytes));
      if (command === "check") return answer(result.code, result.summary, result.diagnostics, options.json);
      if (command === "build") {
        if (result.code !== EXIT.OK) return answer(result.code, result.summary, result.diagnostics, options.json);
        const name = /^[A-Za-z0-9._-]+$/.test(result.holo.name ?? "") ? result.holo.name : "app";
        let path = joined(joined(modelAt, BUILD_FOLDER), `${name}.holo`);
        const holo = new Uint8Array(result.holo.bytes);
        await workspace.writeFile(path, holo);
        if (options.out) {
          const out = resolvePath(`/${cwd}`, options.out);
          if (out === null) return usage(`--out ${options.out} is not in the workspace`, forms.build);
          path = joined(out, `${name}.holo`);
          await workspace.writeFile(path, holo);
        }
        const address = labelOf(holo);
        const artifact = shownFrom(path);
        return answer(EXIT.OK, { ...result.summary, holospace: { run: "run", link: holospaceLink(address), choose: artifact }, artifact, address, bytes: holo.length, site: null }, result.diagnostics, options.json);
      }
      // verify of a project: the gate again, then what build wrote, which must be the build of the model as it is.
      if (result.code !== null) return answer(result.code, result.summary, result.diagnostics, options.json);
      const built = await builtIn(modelAt);
      const unbuilt = (code, message) => answer(EXIT.FAILED, result.summary, [...result.diagnostics, { code, severity: "error", file: null, line: null, column: null, message, remediation: "Run build, then verify again." }], options.json);
      if (built === null) return unbuilt("verify.unbuilt", "The model checks and is proved, and nothing is built from it yet.");
      const holo = await workspace.readFile(built);
      if (labelOf(holo) !== labelOf(new Uint8Array(result.holo.bytes))) return unbuilt("verify.stale", "What is built is the build of an earlier model: the sources or the page changed since.");
      const judged = await judge(built, holo);
      const gateSummary = Object.fromEntries(Object.entries(result.summary).filter(([key]) => !["vectorsPassed", "vectorsTotal", "carries"].includes(key)));
      return answer(judged.code, { ...gateSummary, ...judged.summary, address: labelOf(holo), ...(result.summary.page ? { page: result.summary.page } : {}) }, [...result.diagnostics, ...judged.diagnostics], options.json);
    })();
    return {
      exit,
      write() {},
      end() {},
      kill() { killed = true; running?.kill(); },
    };
  };

  return Object.freeze({
    label: pin.label,
    version: async () => (await read()).prismCode.version,
    listing: async () => (await read()).files,
    listingBytes: async () => (await read()).bytes,
    admit, modules, template, job, runner,
  });
}

/**
 * A job in this process, for Node: prism-code's modules are written as they are to a folder (`dir`) and imported from
 * there, and Lean's kernel's loader beside them. Ends nothing; a kill is told once the job ends.
 */
export async function inProcessHost({ dir }) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { join, dirname } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { runJob } = await import("./toolchain-job.mjs");
  // One folder per set of modules, written once: the same toolchain's jobs import the same files.
  const mounted = new Map();
  const mount = async (modules) => {
    const key = [...modules].map(([path, bytes]) => `${path}:${bytes.length}`).sort().join("|");
    if (!mounted.has(key)) {
      const at = join(dir, `modules-${mounted.size}`);
      for (const [path, bytes] of modules) { await mkdir(dirname(join(at, path)), { recursive: true }); await writeFile(join(at, path), bytes); }
      await writeFile(join(at, "package.json"), '{"type":"module"}\n');
      mounted.set(key, at);
    }
    const at = mounted.get(key);
    return (path) => pathToFileURL(join(at, path)).href;
  };
  let loaders = 0;
  const load = async (bytes) => { const file = join(dir, `lean-kernel-${(loaders += 1)}.mjs`); await mkdir(dir, { recursive: true }); await writeFile(file, bytes); return (await import(pathToFileURL(file).href)).default; };
  return Object.freeze({
    live: 0,
    start(job, { say = () => {} } = {}) {
      let killed = false;
      const done = runJob(job, { mount, load, say }).then((result) => { if (killed) throw Object.assign(new Error("killed"), { code: "engine.killed" }); return result; });
      return { done, kill: () => { killed = true; } };
    },
  });
}
