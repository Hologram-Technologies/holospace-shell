// The Prism shell's `check` and `build`: prism-code's own build, run in this page with no server.
//
// What runs is the toolchain this release pins (toolchain-pin.mjs): the listing of Prism IDE's published files, held
// to its BLAKE3 label, and from it prism-code's modules, LexLean's executable and the evaluator guest, each held to
// the label the listing gives it before anything is done with it. Where the bytes come from changes nothing: the
// source only says where to ask, by label (`store`), and the holospace's store keeps what was admitted by its label,
// so a second job fetches nothing and is held to the same labels when read back. Lean's kernel is the shell's own
// (lean-kernel/, the pins reprove.mjs opens), admitted the same way.
//
// To the kernels it is a program like any other: `check` and `build` are names that resolve to one κ, the listing's
// label, and the bytes the dispatch is told of are the listing's (HK-12: verified only when they are that label).
// It runs as a process (process.mjs, HK-11), and the interfaces it uses of the holospace are put to the program
// imports word first (HK-10): it reads the project's files (filesystem, inside the workspace), the clock and random
// numbers, and nothing else; it has no network of its own. Each job is one worker (toolchain-job.mjs), ended after.
//
// Nothing is carried between jobs: Lean's kernel is opened afresh in each, no verdict is kept, and what a build
// makes is bytes, which run only once the holospace has judged them (the shell's `run`, the holospace's replace()).
import { TOOLCHAIN } from "./toolchain-pin.mjs";
import { labelOf } from "./store.mjs";
import { link } from "./wasi.mjs";
import { walk } from "./workspace.mjs";
import { resolvePath } from "./prism-shell.mjs";
import { scriptURL } from "./trusted-types.mjs";
import { admitBytes } from "./vendor/prism-code/src/journey/toolchain.mjs";
import { staticImportsOf } from "./toolchain-job.mjs";

export { TOOLCHAIN };
/** The shell's names that run the toolchain. */
export const TOOLCHAIN_COMMANDS = Object.freeze(["check", "build"]);
/** The interfaces a job uses of the holospace, as WASI names them: what the imports word is asked about. */
export const TOOLCHAIN_IMPORTS = Object.freeze(["wasi:cli/environment", "wasi:cli/exit", "wasi:clocks/wall-clock", "wasi:random/random", "wasi:filesystem/preopens"]);
/** How long a job may take, from when it starts: a first build fetches about 6 MB and opens Lean's kernel. */
export const TOOLCHAIN_TIMEOUT_MS = 300000;
/** Where a build is written, under the project's folder, as `prism-code build` writes it. */
export const BUILD_FOLDER = ".prism/build";

const LABEL = /^blake3:[0-9a-f]{64}$/;
const enc = new TextEncoder();
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const listed = (path) => typeof path === "string" && path !== "" && !path.startsWith("/") && !/[\u0000-\u001f\u007f\\?#]/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/**
 * The project's files as LexLean reads them, as prism-code's model-files.mjs names them: from `dir`, leaving out any
 * name starting with a dot (.prism/build among them), prism.project at the root (the project's ID, which no build
 * reads), notes, logs and JSON but lake-manifest.json, and target/ and node_modules/. Gives [["/path", bytes]].
 */
export async function projectFiles(workspace, dir = "", { limit = 20000 } = {}) {
  const entries = await walk(workspace, { path: dir, limit });
  if (entries.length >= limit) refuse("toolchain.files", `the project has more than ${limit} entries`);
  const files = [];
  for (const entry of entries) {
    if (entry.dir) continue;
    const rel = dir === "" ? entry.path : entry.path.slice(dir.length + 1);
    const parts = rel.split("/");
    const name = parts.at(-1);
    if (parts.some((part) => part.startsWith("."))) continue;
    if (parts.slice(0, -1).some((part) => part === "target" || part === "node_modules")) continue;
    if (rel === "prism.project") continue;
    if (/\.(md|json|log)$/.test(name) && name !== "lake-manifest.json") continue;
    files.push([`/${rel}`, await workspace.readFile(entry.path)]);
  }
  return files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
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
      const transfer = [job.lexlean.bytes.buffer, job.evaluator.buffer, ...job.kernel.files.map((bytes) => bytes.buffer)];
      worker.postMessage({ job }, transfer);
      return { done, kill: () => end(() => settle.reject(Object.assign(new Error("killed"), { code: "engine.killed" }))) };
    },
  });
}

/**
 * The toolchain, opened by its pin. Given:
 *   pin         toolchain-pin.mjs's TOOLCHAIN by default
 *   store       the holospace's store ({ getBlob, putBlob, writable }): admitted bytes are kept and read back by label
 *   fetchBytes  (url) -> Uint8Array, how the source is asked; fetch by default
 *   kernel      Lean's kernel's pins, as reprove.mjs kernelPins() gives them; kernelFetch (url) -> Response for them
 *   host        what runs a job: workerHost() in a page; in Node, an object with the same start()
 * Gives { label, listing(), listingBytes(), admit(path), modules(), job(command, files), runner(command) }.
 */
export function openToolchain({ pin = TOOLCHAIN, store = null, fetchBytes, kernel, kernelFetch = (url) => globalThis.fetch(url), host = workerHost() } = {}) {
  if (!LABEL.test(pin?.label ?? "")) refuse("toolchain.pin", `${JSON.stringify(pin?.label)} is not the BLAKE3 label of a toolchain`);
  if (!kernel?.loader || !kernel?.kernel || !kernel?.library) refuse("toolchain.kernel", "the toolchain proves with Lean's kernel, and was given no pins for it");
  const source = pin.source.endsWith("/") ? pin.source : `${pin.source}/`;
  const addressOf = (kappa) => `${source}${pin.store}${kappa.slice("blake3:".length)}`;
  const get = fetchBytes ?? (async (url) => { const response = await globalThis.fetch(url); if (!response.ok) refuse("toolchain.fetch", `${url} answered ${response.status}`); return new Uint8Array(await response.arrayBuffer()); });
  const held = new Map();
  /** Bytes by their label: from the store if it holds them as that label, else from the source, once, and kept. */
  const take = (kappa) => {
    if (!held.has(kappa)) {
      const taking = (async () => {
        const kept = store ? await store.getBlob(kappa).catch(() => null) : null;
        if (kept && labelOf(kept) === kappa) return kept;
        const bytes = await get(addressOf(kappa));
        if (labelOf(bytes) !== kappa) refuse("toolchain.altered", `${addressOf(kappa)} is ${labelOf(bytes)}, not ${kappa}`);
        if (store && store.writable !== false) await store.putBlob(bytes).catch(() => {});
        return bytes;
      })();
      held.set(kappa, taking);
      taking.catch(() => held.delete(kappa));
    }
    return held.get(kappa);
  };
  let listing = null;
  const read = () => (listing ??= take(pin.label).then((bytes) => {
    let parsed;
    try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch { refuse("toolchain.listing", "the toolchain's listing is not JSON"); }
    if (parsed === null || typeof parsed !== "object" || parsed.files === null || typeof parsed.files !== "object") refuse("toolchain.listing", "the toolchain's listing names no files");
    for (const [path, file] of Object.entries(parsed.files)) if (!listed(path) || !LABEL.test(file?.kappa ?? "")) refuse("toolchain.listing", `the listing's entry ${JSON.stringify(path)} is not a path and a label`);
    return Object.freeze({ bytes, files: parsed.files });
  }).catch((error) => { listing = null; throw error; }));
  const admit = async (path) => {
    const { files } = await read();
    if (!Object.hasOwn(files, path)) refuse("toolchain.listing", `${path} is not a file of the toolchain ${pin.label}`);
    return take(files[path].kappa);
  };
  /** prism-code's modules a job imports, and every module they import, as [[path under root, bytes]]. */
  const modules = async () => {
    const { files } = await read();
    const seen = new Map();
    const visit = async (path) => {
      if (seen.has(path)) return;
      if (!Object.hasOwn(files, pin.root + path)) refuse("toolchain.listing", `${pin.root}${path} is imported and is not a file of the toolchain`);
      seen.set(path, null);
      const bytes = await admit(pin.root + path);
      seen.set(path, bytes);
      await Promise.all(staticImportsOf(path, bytes).map(visit));
    };
    await Promise.all(pin.entries.map(visit));
    return [...seen].sort(([a], [b]) => (a < b ? -1 : 1));
  };
  /** Lean's kernel's three files, decoded and held to their pins, kept in the store by label as reprove keeps them. */
  const kernelStore = store ? { get: (label) => store.getBlob(label).catch(() => null), put: (bytes) => (store.writable === false ? null : store.putBlob(bytes)) } : null;
  const kernelFiles = () => Promise.all(["loader", "kernel", "library"].map((name) => admitBytes(kernel[name], { store: kernelStore, fetch: kernelFetch, what: `Lean's kernel's ${name}`, refuse: (message) => Object.assign(new Error(message), { code: "toolchain.kernel" }) })));

  /** Everything a job is given, each part held to its label. */
  async function job(command, files) {
    const [mods, pinned, lexlean, evaluator, kernelBytes] = await Promise.all([modules(), admit(pin.lexlean.pin), admit(pin.lexlean.file), admit(pin.evaluator), kernelFiles()]);
    let said;
    try { said = JSON.parse(new TextDecoder().decode(pinned)); } catch { said = null; }
    if (said?.kappa !== pin.lexlean.kappa) refuse("toolchain.pin", `the toolchain's LexLean is ${said?.kappa}, not the pinned ${pin.lexlean.kappa}`);
    const plain = (p) => ({ kappa: p.kappa, url: p.url, encoding: p.encoding });
    return {
      command, files, entries: [...pin.entries], modules: mods,
      lexlean: { bytes: lexlean.slice(), kappa: pin.lexlean.kappa, encoding: pin.lexlean.encoding },
      evaluator: evaluator.slice(),
      kernel: { pins: { loader: plain(kernel.loader), kernel: plain(kernel.kernel), library: plain(kernel.library) }, files: kernelBytes.map((bytes) => bytes.slice()) },
    };
  }

  /**
   * What runs `command` as a process (spawnProcess's runner): `check [<dir>]` checks the model in <dir> (the
   * directory the shell is in by default) and proves every theorem, and writes nothing; `build [<dir>]` does the
   * same and writes the holo to <dir>/.prism/build/<name>.holo. Exit 0 passed, 1 a theorem not proved or a build
   * that failed after the check, 2 a model that does not check or a usage error.
   */
  const runner = (command) => async (bytes, { args = [], cwd = "", workspace = null, decide, output = null, timeoutMs = TOOLCHAIN_TIMEOUT_MS } = {}) => {
    if (!TOOLCHAIN_COMMANDS.includes(command)) refuse("toolchain.job", `${command} is not a command of the toolchain`);
    if (labelOf(bytes) !== pin.label) refuse("toolchain.altered", `${command} was given bytes that are not the toolchain ${pin.label}`);
    // The kernel's word on each interface the toolchain uses, before anything of it runs.
    await link(TOOLCHAIN_IMPORTS, { decide });
    const say = (fd, text) => output?.(fd, enc.encode(text));
    let running = null;
    let killed = false;
    const exit = (async () => {
      const flags = args.filter((arg) => arg.startsWith("-"));
      const rest = args.filter((arg) => !arg.startsWith("-"));
      if (flags.length > 0 || rest.length > 1) { say(2, `${command}: usage: ${command} [<project folder>]\n`); return { code: 2 }; }
      const dir = resolvePath(`/${cwd}`, rest[0] ?? ".");
      if (dir === null) { say(2, `${command}: ${rest[0]} is not in the workspace\n`); return { code: 2 }; }
      if (!workspace) { say(2, `${command}: there is no workspace to read a project from\n`); return { code: 2 }; }
      const files = await projectFiles(workspace, dir).catch((error) => (error?.code === "fs.absent" ? [] : Promise.reject(error)));
      if (!files.some(([path]) => path.endsWith(".lex.tex"))) { say(2, `${command}: /${dir} holds no LexLean model (no .lex.tex file)\n`); return { code: 2 }; }
      say(1, `${command}: the toolchain ${pin.label.slice(0, 19)}… on /${dir} (${files.length} files)\n`);
      const given = await job(command, files);
      if (killed) throw Object.assign(new Error("killed"), { code: "engine.killed" });
      running = host.start(given, { say, timeoutMs });
      const result = await running.done;
      if (result.holo) {
        const name = /^[A-Za-z0-9._-]+$/.test(result.holo.name ?? "") ? result.holo.name : "app";
        const path = `${dir === "" ? "" : `${dir}/`}${BUILD_FOLDER}/${name}.holo`;
        await workspace.writeFile(path, new Uint8Array(result.holo.bytes));
        say(1, `wrote /${path}: ${labelOf(new Uint8Array(result.holo.bytes))}, ${result.holo.bytes.byteLength} bytes. Not judged here yet: \`run\` or \`verify\` judges it.\n`);
      }
      return { code: result.code };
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
    listing: async () => (await read()).files,
    listingBytes: async () => (await read()).bytes,
    admit, modules, job, runner,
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
