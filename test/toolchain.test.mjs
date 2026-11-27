// prism-code's commands in the Prism shell (row 1.4): check and build run the toolchain the shell pins (toolchain.mjs),
// as a process the kernels decide; test, verify and run judge a holo with the holospace's own open path. In Node, a job
// runs in this process from a folder of the toolchain's files; in a page, in a worker (toolchain.browser.test.mjs).
// The toolchain's files are fetched once by label into test/.toolchain/ (toolchain-mirror.mjs).
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { resolveObjectURL } from "node:buffer";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { PRISM_COMMANDS, TOOLCHAIN, labelOf, memoryBacking, openHolospace, pinnedReprover, kernelPins } from "../holospace.mjs";
import { BUILD_FOLDER, inProcessHost, openToolchain, projectFiles } from "../toolchain.mjs";
import { blobMount, resolveIn, staticImportsOf } from "../toolchain-job.mjs";
import { mirrored, templateProject } from "./toolchain-mirror.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
const scratch = await mkdtemp(join(tmpdir(), "toolchain-"));
test.after(() => rm(scratch, { recursive: true, force: true }));
const load = async (bytes) => { const file = join(scratch, `loader-${Date.now()}-${Math.random()}.mjs`); await (await import("node:fs/promises")).writeFile(file, bytes); return (await import(pathToFileURL(file).href)).default; };
const kernelFetch = async (url) => new Response(await readFile(fileURLToPath(url)));
const host = await inProcessHost({ dir: scratch });
const open = (map = new Map()) => openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(map), locks: null, reprove: pinnedReprover({ base: new URL("lean-kernel/", root), fetch: kernelFetch, load }) });
const ID = "5e".repeat(32);
const MARKER = enc.encode(`# Written by prism-code init.\nid = "${ID}"\n`);

async function line(shell, text) {
  const out = [];
  const err = [];
  const result = await shell.run(text, { out: (bytes) => out.push(dec.decode(bytes)), err: (bytes) => err.push(dec.decode(bytes)) });
  return { ...result, out: out.join(""), err: err.join("") };
}
const said = (result) => result.answers.map((a) => `${a.name}: ${a.line} -> ${a.answer}`);

const h = await open();
const tool = h.toolchain({ fetchBytes: mirrored, kernelFetch, host });
const toolchain = await tool.opened();
const listing = await toolchain.listing();
const template = await templateProject(listing);

test("the toolchain's pin is the IDE this release pins, and its LexLean is the one the IDE's pin names", async () => {
  const ide = JSON.parse(await readFile(new URL("ide.json", root), "utf8"));
  assert.deepEqual([TOOLCHAIN.label, TOOLCHAIN.source, TOOLCHAIN.store, TOOLCHAIN.commit], [ide.label, ide.source, ide.store, ide.commit]);
  const pin = JSON.parse(dec.decode(await toolchain.admit(TOOLCHAIN.lexlean.pin)));
  assert.equal(pin.kappa, TOOLCHAIN.lexlean.kappa);
  assert.deepEqual([...PRISM_COMMANDS], ["check", "build", "test", "verify", "run"]);
});

test("a module's imports are followed by path, and each is mounted with its imports written as their addresses", async () => {
  assert.equal(resolveIn("journey/build-core.mjs", "../errors.mjs"), "errors.mjs");
  assert.equal(resolveIn("journey/a.mjs", "./b.mjs"), "journey/b.mjs");
  assert.equal(resolveIn("a.mjs", "../b.mjs"), null);
  const modules = new Map([
    ["a.mjs", enc.encode(`import { b } from "./sub/b.mjs";\nexport * from './c.mjs';\nconst lazy = () => import("./node.mjs");\nexport const a = b;`)],
    ["sub/b.mjs", enc.encode(`import '../c.mjs';\nexport const b = 1;`)],
    ["c.mjs", enc.encode(`export const c = 2;`)],
  ]);
  assert.deepEqual(staticImportsOf("a.mjs", modules.get("a.mjs")), ["sub/b.mjs", "c.mjs"], "a dynamic import is not followed");
  const urlOf = blobMount(modules);
  const text = async (url) => resolveObjectURL(url).text();
  const a = await text(urlOf("a.mjs"));
  assert.ok(a.includes(`from "${urlOf("sub/b.mjs")}"`) && a.includes(`from '${urlOf("c.mjs")}'`), a);
  assert.ok(a.includes(`import("./node.mjs")`), "a target not in the set is left as it is");
  assert.ok((await text(urlOf("sub/b.mjs"))).includes(`import '${urlOf("c.mjs")}'`));
  assert.equal(await text(urlOf("c.mjs")), "export const c = 2;", "a module that imports nothing is its bytes");
  const round = new Map([["x.mjs", enc.encode(`import "./y.mjs";`)], ["y.mjs", enc.encode(`import "./x.mjs";`)]]);
  assert.throws(() => blobMount(round)("x.mjs"), { code: "toolchain.cycle" });
});

test("every file of the toolchain is held to its label: a changed listing or a changed file is refused", async () => {
  const kernel = kernelPins(new URL("lean-kernel/", root));
  const flip = (bytes) => { const copy = bytes.slice(); copy[copy.length >> 1] ^= 1; return copy; };
  const altered = openToolchain({ fetchBytes: async (url) => flip(await mirrored(url)), kernel, host });
  await assert.rejects(altered.listingBytes(), { code: "toolchain.altered" });
  // The listing as it is, one module changed.
  const changed = listing[`${TOOLCHAIN.root}journey/build-core.mjs`].kappa.slice(7);
  const one = openToolchain({ fetchBytes: async (url) => (url.endsWith(changed) ? flip(await mirrored(url)) : mirrored(url)), kernel, host });
  await assert.rejects(one.modules(), { code: "toolchain.altered" });
  // Bytes a store hands back that are not the label asked for are not taken: they are fetched again and held to it.
  const lying = { getBlob: async () => enc.encode("not it"), putBlob: async () => {}, writable: true };
  assert.equal(labelOf(await openToolchain({ store: lying, fetchBytes: mirrored, kernel, host }).listingBytes()), TOOLCHAIN.label);
  // A pin that names another label is not this listing, wherever it is served from.
  await assert.rejects(openToolchain({ pin: { ...TOOLCHAIN, label: `blake3:${"0".repeat(64)}` }, fetchBytes: () => mirrored(TOOLCHAIN.label), kernel, host }).listingBytes(), { code: "toolchain.altered" });
});

test("a project's files are the model's: no dot folders, no build, no prism.project, no notes", async () => {
  const project = await h.project({ files: { "prism.project": MARKER, "src/App.lex.tex": enc.encode("x"), "lexlean.toml": enc.encode("y"), "notes.md": enc.encode("n"), "lake-manifest.json": enc.encode("{}"), "other.json": enc.encode("{}"), [`${BUILD_FOLDER}/app.holo`]: enc.encode("h"), "target/x": enc.encode("t") } });
  assert.deepEqual((await projectFiles(project.workspace, "")).map(([path]) => path), ["/lake-manifest.json", "/lexlean.toml", "/src/App.lex.tex"]);
});

test("check && build && run on the template app: proved, built as the IDE builds it, judged and run here", async () => {
  const project = await (await open()).project({ files: { "prism.project": MARKER, ...template } });
  const shell = project.shell({ toolchain: (await open()).toolchain({ fetchBytes: mirrored, kernelFetch, host }) });
  const result = await line(shell, "check && build && run");
  assert.equal(result.status, 0, result.err + result.out);
  assert.deepEqual(said(result), ["check: table yes inside -> run", "build: table yes inside -> run", "run: builtin yes inside -> builtin"]);
  assert.equal(result.answers[0].label, TOOLCHAIN.label, "check and build are the toolchain's κ");
  assert.match(result.out, /Lean's kernel accepted a proof of every one of the model's 1 theorems/);
  // The holo is the one the pinned IDE publishes as its template app: the same bytes, made here.
  const built = await project.workspace.readFile(`${BUILD_FOLDER}/app.holo`);
  assert.equal(labelOf(built), listing["edit/app/app.holo"].kappa);
  assert.match(result.out, new RegExp(`${labelOf(built)} runs now, judged and proved here, started`));
  assert.deepEqual(project.running().label, labelOf(built));
  // test and verify, on what build wrote: the vectors replayed, the verdict, the proof record re-proved by Lean's kernel.
  const tested = await line(shell, "test");
  assert.deepEqual([tested.status, /1 of 1 acceptance vectors pass/.test(tested.out)], [0, true], tested.out + tested.err);
  const verified = await line(shell, `verify ${BUILD_FOLDER}/app.holo`);
  assert.equal(verified.status, 0, verified.out + verified.err);
  assert.match(verified.out, /verdict verified\n {2}reproved proved, 1 theorems/);
  // A second run of the same build replaces the running one with itself.
  assert.equal((await line(shell, "run")).status, 0);
});

test("a model that does not check exits 2, and && runs nothing after it; a project with no model is refused", async () => {
  const broken = { ...template, "src/App.lex.tex": enc.encode(dec.decode(template["src/App.lex.tex"]).replace("\\begin{lexlean}", "\\begin{lexlean}\nthis is not LexLean\n")) };
  const project = await (await open()).project({ files: { "prism.project": MARKER, ...broken } });
  const shell = project.shell({ toolchain: tool });
  const result = await line(shell, "check && build && run");
  assert.equal(result.status, 2, result.out + result.err);
  assert.match(result.err, /LexLean refused the model/);
  await assert.rejects(project.workspace.stat(`${BUILD_FOLDER}/app.holo`), { code: "fs.absent" });
  assert.equal(project.running(), null);
  const empty = await (await open()).project({ files: { "prism.project": MARKER, "README.md": enc.encode("x") } });
  const nothing = await line(empty.shell({ toolchain: tool }), "build");
  assert.deepEqual([nothing.status, /holds no LexLean model/.test(nothing.err)], [2, true]);
  const usage = await line(empty.shell({ toolchain: tool }), "check --all");
  assert.equal(usage.status, 2);
});

test("planted: check resolved to the wrong κ is refused by the kernel, and nothing of the line runs", async () => {
  const project = await (await open()).project({ files: { "prism.project": MARKER, ...template } });
  // The listing's bytes, but the shell told another κ for them: the dispatch's verified is no.
  const wrong = { ...tool, label: `blake3:${"1".repeat(64)}`, listingBytes: tool.listingBytes };
  const result = await line(project.shell({ toolchain: wrong }), "check && echo ran > ran.txt");
  assert.deepEqual([result.status, result.refused, said(result)[0]], [126, true, "check: table no inside -> refuse"]);
  await assert.rejects(project.workspace.stat("ran.txt"), { code: "fs.absent" });
  // And with no toolchain at all, check is not found; a path outside the workspace is refused before anything runs.
  assert.equal((await line(project.shell(), "check")).status, 127);
  const outside = await line(project.shell({ toolchain: tool }), "check ../..");
  assert.deepEqual([outside.status, said(outside)[0]], [126, "check: table yes outside -> refuse"]);
});

test("the process and imports kernels decide a job: its events in order, and a refused import starts nothing", async () => {
  const project = await (await open()).project({ files: { "prism.project": MARKER, ...template } });
  const started = [];
  const watching = { start: (job, options) => { started.push(job.command); return host.start(job, options); } };
  const runner = toolchain.runner("check");
  const listingBytes = await toolchain.listingBytes();
  // Refused by the imports word: nothing is started.
  await assert.rejects(runner(listingBytes, { workspace: project.workspace, decide: async (line) => (line.startsWith("filesystem") ? "refuse" : "link") }), { code: "wasi.refused" });
  // Bytes that are not the toolchain are refused before the kernel is asked.
  await assert.rejects(runner(enc.encode("x"), { workspace: project.workspace, decide: async () => "link" }), { code: "toolchain.altered" });
  assert.deepEqual(started, []);
  // As a process: start, then each chunk of output delivered, then the exit, each the process kernel's answer.
  const shell = project.shell({ toolchain: { ...tool, runner: async () => openToolchain({ fetchBytes: mirrored, kernel: kernelPins(new URL("lean-kernel/", root)), kernelFetch, host: watching }).runner("check") } });
  const result = await line(shell, "check");
  assert.equal(result.status, 0, result.err);
  assert.deepEqual(started, ["check"]);
  // test, verify and run with nothing built say so, and change nothing.
  for (const name of ["test", "verify", "run"]) assert.equal((await line(shell, name)).status, 2, name);
});

test("a holo that is not what it says is not tested, verified or run", async () => {
  const project = await (await open()).project({ files: { "prism.project": MARKER } });
  const holo = await fromDisk(new URL("fixtures/template.proof.holo", root));
  const tampered = holo.slice();
  tampered[tampered.length - 100] ^= 1;
  await project.workspace.writeFile("bad.holo", tampered);
  const shell = project.shell();
  for (const name of ["test", "verify", "run"]) {
    const result = await line(shell, `${name} bad.holo`);
    assert.equal(result.status, 1, `${name}: ${result.out}${result.err}`);
  }
  assert.equal(project.running(), null, "nothing runs");
  // An app's holospace has no build of its own to replace: run says so.
  const app = await (await open()).app({ address: labelOf(holo) });
  await app.workspace.writeFile("app.holo", holo);
  const run = await line(app.shell(), "run app.holo");
  assert.deepEqual([run.status, /runs no builds of its own/.test(run.err)], [2, true]);
  assert.equal((await line(app.shell(), "test app.holo")).status, 0);
});

test("prism-code's names are not a holospace program's", async () => {
  const space = await (await open()).app({ address: `blake3:${"2".repeat(64)}` });
  for (const name of PRISM_COMMANDS) await assert.rejects(space.commands.add(name, enc.encode("x")), { code: "commands.name" }, name);
});
