// prism-code's verbs in the Prism shell: init, check, build, verify and inspect run the toolchain the shell pins
// (toolchain.mjs, prism-code's npm release), as a process the kernels decide; vectors, run and share judge a holo with
// the holospace's own open path; every other verb answers notsupported. In Node, a job runs in this process from a
// folder of the toolchain's files; in a page, in a worker (toolchain.browser.test.mjs). The toolchain's files are
// fetched once by label into test/.toolchain/ (toolchain-mirror.mjs). parity.test.mjs holds all this to npx itself.
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { resolveObjectURL } from "node:buffer";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { PRISM_COMMANDS, TOOLCHAIN, labelOf, memoryBacking, openHolospace, pinnedReprover, kernelPins } from "../holospace.mjs";
import { NOT_SUPPORTED, STATUS } from "../prism-shell.mjs";
import { BUILD_FOLDER, inProcessHost, openToolchain, projectFiles } from "../toolchain.mjs";
import { blobMount, resolveIn, staticImportsOf } from "../toolchain-job.mjs";
import { compareVersions, npmRelease, REPIN_STEPS } from "../toolchain/pin.mjs";
import { mirrored } from "./toolchain-mirror.mjs";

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
const kernel = kernelPins(new URL("lean-kernel/", root));
/** The holo `npx prism-code@<pinned> init app && build` writes (parity.test.mjs builds it with npx and holds it to this). */
const TEMPLATE_HOLO = "blake3:ae6aa231c3215ba35ea70a6576c8b0dbb23d14e4efd6fea7898f76aa843c8490";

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
const listingText = await readFile(new URL("toolchain/listing.json", root), "utf8");
const listing = JSON.parse(listingText);
/** A project's holospace, and its shell with the toolchain. */
const project = async (files = {}, options = {}) => {
  const p = await (await open()).project({ files: { "prism.project": MARKER, ...files } });
  return { project: p, shell: p.shell({ toolchain: tool, ...options }) };
};

test("the pin is prism-code's npm release, its listing held to its label, LexLean the one the IDE pins", async () => {
  assert.equal(labelOf(enc.encode(listingText)), TOOLCHAIN.label, "toolchain-pin.mjs names the listing's label");
  assert.equal(listing.prismCode.version, TOOLCHAIN.prismCode);
  assert.match(listing.prismCode.integrity, /^sha512-/);
  assert.equal(await toolchain.version(), TOOLCHAIN.prismCode);
  // The IDE ide.json pins serves from the same κ folder, carries the same prism-code version, and pins the same LexLean.
  const ide = JSON.parse(await readFile(new URL("ide.json", root), "utf8"));
  assert.deepEqual([TOOLCHAIN.source, TOOLCHAIN.store], [ide.source, ide.store]);
  const ideListing = JSON.parse(dec.decode(await mirrored(ide.label)));
  assert.equal(/VERSION = '([^']+)'/.exec(dec.decode(await mirrored(ideListing.files["edit/prism-code/version.mjs"].kappa)))?.[1], TOOLCHAIN.prismCode, "ide.json's IDE carries the pinned prism-code: re-pin them together");
  assert.equal(JSON.parse(dec.decode(await mirrored(ideListing.files["edit/pin.json"].kappa))).kappa, listing.lexlean.kappa);
  assert.equal(ideListing.files["edit/lexlean.wasm.gz"].kappa, listing.files[listing.lexlean.file].kappa);
  // What the IDE's κ folder does not serve is kept beside the shell, each file its label.
  for (const [path, file] of Object.entries(listing.files).filter(([, f]) => f.own)) {
    assert.equal(labelOf(await fromDisk(new URL(`${TOOLCHAIN.kept}${file.kappa.slice(7)}`, root))), file.kappa, path);
  }
  assert.ok(["init", "inspect", "share", "vectors"].every((verb) => PRISM_COMMANDS.includes(verb)));
});

test("the pinned prism-code is npm's latest, or the test says how to re-pin", async (t) => {
  // Behind npm only warns: a release elsewhere does not fail this repository's tests. PRISM_CODE_CURRENT=strict fails.
  let latest;
  try { latest = await npmRelease("latest"); } catch (error) { t.diagnostic(`npm could not be asked: ${error.message}`); return; }
  const behind = compareVersions(TOOLCHAIN.prismCode, latest.version) < 0;
  if (behind) {
    const message = `prism-code ${latest.version} is npm's latest, and the toolchain pins ${TOOLCHAIN.prismCode}. To re-pin:\n${REPIN_STEPS(latest.version)}`;
    t.diagnostic(message);
    process.emitWarning(message, { code: "PRISM_CODE_BEHIND" });
    if (process.env.PRISM_CODE_CURRENT === "strict") assert.fail(message);
  }
  assert.ok(compareVersions(TOOLCHAIN.prismCode, latest.version) <= 0, "the pin is never ahead of npm");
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

test("every file of the toolchain is held to its label: a changed listing, module or template file is refused", async () => {
  const flip = (bytes) => { const copy = bytes.slice(); copy[copy.length >> 1] ^= 1; return copy; };
  const altered = openToolchain({ base: root, fetchBytes: async (url) => flip(await mirrored(url)), kernel, host });
  await assert.rejects(altered.listingBytes(), { code: "toolchain.altered" });
  const flipping = (hex) => openToolchain({ base: root, fetchBytes: async (url) => (String(url).endsWith(hex) ? flip(await mirrored(url)) : mirrored(url)), kernel, host });
  await assert.rejects(flipping(listing.files["src/journey/build-core.mjs"].kappa.slice(7)).modules(), { code: "toolchain.altered" });
  // A template object kept beside the shell, changed on disk, is refused before init writes anything.
  const own = Object.entries(listing.files).find(([path, f]) => f.own && path.includes("/objects/"))[1].kappa.slice(7);
  await assert.rejects((async () => { const t = await flipping(own).template(); for (const label of Object.values(t.index.files)) await t.object(label); })(), { code: "toolchain.altered" });
  // Bytes a store hands back that are not the label asked for are not taken: they are fetched again and held to it.
  const lying = { getBlob: async () => enc.encode("not it"), putBlob: async () => {}, writable: true };
  assert.equal(labelOf(await openToolchain({ base: root, store: lying, fetchBytes: mirrored, kernel, host }).listingBytes()), TOOLCHAIN.label);
  // A pin that names another label is not this listing, wherever it is served from.
  await assert.rejects(openToolchain({ base: root, pin: { ...TOOLCHAIN, label: `blake3:${"0".repeat(64)}` }, fetchBytes: mirrored, kernel, host }).listingBytes(), { code: "toolchain.altered" });
});

test("a model's files are LexLean's: no dot folders, no build, no prism.project, no notes", async () => {
  const { project: p } = await project({ "src/App.lex.tex": enc.encode("x"), "lexlean.toml": enc.encode("y"), "notes.md": enc.encode("n"), "lake-manifest.json": enc.encode("{}"), "other.json": enc.encode("{}"), [`${BUILD_FOLDER}/app.holo`]: enc.encode("h"), "target/x": enc.encode("t") });
  assert.deepEqual((await projectFiles(p.workspace, "")).map(([path]) => path), ["/lake-manifest.json", "/lexlean.toml", "/src/App.lex.tex"]);
});

test("init && check && build && verify && run: the canonical template, proved, built to the bytes npx builds, judged and run here", async () => {
  const { project: p, shell } = await project();
  const result = await line(shell, "init app && cd app && check && build && verify && run");
  assert.equal(result.status, 0, result.err + result.out);
  assert.deepEqual(said(result), [
    "init: table yes inside -> run", "cd: builtin yes inside -> builtin", "check: table yes inside -> run", "build: table yes inside -> run", "verify: table yes inside -> run", "run: builtin yes inside -> builtin",
  ]);
  assert.ok(result.answers.filter((a) => a.answer === "run").every((a) => a.label === TOOLCHAIN.label), "each verb is the toolchain's κ");
  assert.match(result.out, /Creating app in \/app\n/);
  assert.match(result.out, /the canonical template 58 files of UOR-Foundation\/template, blake3:557130ab/);
  const built = await p.workspace.readFile(`app/app/${BUILD_FOLDER}/app.holo`);
  assert.equal(labelOf(built), TEMPLATE_HOLO, "the holo npx prism-code builds from the same init");
  assert.match(result.out, /ok {7}verify, in \d+ ms\n {2}model {6}3 modules; 1 of 1 theorems proved/);
  assert.match(result.out, /reproved {3}Lean's kernel accepted a proof of all 1 theorems again, from the holo alone/);
  assert.match(result.out, new RegExp(`${TEMPLATE_HOLO} runs now, judged and proved here, started`));
  assert.equal(p.running().label, TEMPLATE_HOLO);
  // One request, answered; the vectors; what the holo says of itself.
  const answered = await line(shell, "run --input hello");
  assert.deepEqual([answered.status, answered.out], [0, "hello\n"]);
  const vectors = await line(shell, "vectors --json");
  assert.deepEqual(JSON.parse(vectors.out).summary, { artifact: `app/${BUILD_FOLDER}/app.holo`, identitiesVerified: true, vectorsPassed: 1, vectorsTotal: 1 });
  assert.equal((await line(shell, "test")).out, "1 of 1 vectors passed (app, identities verified)\n", "test is vectors");
  const inspected = await line(shell, `inspect app/${BUILD_FOLDER}/app.holo --format name`);
  assert.deepEqual([inspected.status, inspected.out], [0, "app\n"]);
  const json = JSON.parse((await line(shell, `inspect app/${BUILD_FOLDER}/app.holo --json`)).out);
  assert.equal(json.schema, "prismpm/holo-inspection/1");
  // A second build of the same model writes the same bytes; a changed page makes the build verify judges stale.
  assert.equal((await line(shell, "build --json")).status, 0);
  await p.workspace.writeFile("app/app/view/app.js", enc.encode(`${dec.decode(await p.workspace.readFile("app/app/view/app.js"))}\n// changed\n`));
  const stale = await line(shell, "verify --json");
  assert.equal(stale.status, 1, stale.out);
  assert.equal(JSON.parse(stale.out).diagnostics.at(-1).code, "verify.stale");
});

test("init writes nothing over a project: a model kept, prism.toml refused, a bad option is a usage error", async () => {
  const { project: p, shell } = await project();
  assert.equal((await line(shell, "init app --no-skill")).status, 0);
  const again = await line(shell, "init app");
  assert.deepEqual([again.status, /a LexLean model is here already; left as it is/.test(again.out), /the project ID, kept/.test(again.out)], [0, true, true]);
  await p.workspace.writeFile("other/prism.toml", enc.encode("[application]\n"));
  const exists = await line(shell, "init other");
  assert.deepEqual([exists.status, exists.err], [2, "init.exists: prism.toml already exists in /other; pass --force to overwrite\n"]);
  for (const bad of ["init --template text-request", "init --bogus", "init a b"]) assert.equal((await line(shell, bad)).status, 64, bad);
  // --name names the app in its five files and the lock, whose hashes are written again.
  assert.equal((await line(shell, "init shop --name my-shop")).status, 0);
  assert.match(dec.decode(await p.workspace.readFile("shop/app/lexlean.toml")), /PrismMyShop/);
  assert.match(dec.decode(await p.workspace.readFile("shop/prism.toml")), /^name = "my-shop"$/m);
});

test("a model that does not check exits 2, and && runs nothing after it; a folder with no model is refused", async () => {
  const { project: p, shell } = await project();
  assert.equal((await line(shell, "init app")).status, 0);
  const path = "app/app/src/App.lex.tex";
  await p.workspace.writeFile(path, enc.encode(dec.decode(await p.workspace.readFile(path)).replace("\\begin{lexlean}", "\\begin{lexlean}\nthis is not LexLean\n")));
  const result = await line(shell, "cd app && check --json && build && run");
  assert.equal(result.status, 2, result.out + result.err);
  const report = JSON.parse(result.out);
  assert.deepEqual([report.schema, report.ok, report.command], ["prism/report/1", false, "check"]);
  assert.ok(report.diagnostics.length > 0);
  await assert.rejects(p.workspace.stat(`app/app/${BUILD_FOLDER}/app.holo`), { code: "fs.absent" });
  assert.equal(p.running(), null);
  const { shell: empty } = await project({ "README.md": enc.encode("x") });
  const nothing = await line(empty, "build --json");
  assert.deepEqual([nothing.status, JSON.parse(nothing.out).diagnostics[0].code], [2, "tier.project"]);
  assert.equal((await line(empty, "check --all")).status, 64);
});

test("planted: a verb resolved to the wrong κ is refused by the kernel, and nothing of the line runs", async () => {
  const { project: p } = await project();
  // The listing's bytes, but the shell told another κ for them: the dispatch's verified is no.
  const wrong = { ...tool, label: `blake3:${"1".repeat(64)}`, listingBytes: tool.listingBytes };
  const result = await line(p.shell({ toolchain: wrong }), "init && echo ran > ran.txt");
  assert.deepEqual([result.status, result.refused, said(result)[0]], [126, true, "init: table no inside -> refuse"]);
  await assert.rejects(p.workspace.stat("ran.txt"), { code: "fs.absent" });
  // With no toolchain at all, prism-code's verbs are not found; a path outside the workspace is refused before anything runs.
  for (const verb of ["init", "check", "build", "inspect x.holo"]) assert.equal((await line(p.shell(), verb)).status, 127, verb);
  const outside = await line(p.shell({ toolchain: tool }), "check ../..");
  assert.deepEqual([outside.status, said(outside)[0]], [126, "check: table yes outside -> refuse"]);
  // An app's name or a request is not a path: --name and --input take text.
  assert.equal(said(await line(p.shell({ toolchain: tool }), "init x --name ../..")).at(0), "init: table yes inside -> run");
});

test("the process and imports kernels decide a job: a refused import starts nothing", async () => {
  const { project: p } = await project();
  const started = [];
  const watching = { start: (job, options) => { started.push(job.command); return host.start(job, options); } };
  const runner = toolchain.runner("check");
  const listingBytes = await toolchain.listingBytes();
  await assert.rejects(runner(listingBytes, { workspace: p.workspace, decide: async (said) => (said.startsWith("filesystem") ? "refuse" : "link") }), { code: "wasi.refused" });
  await assert.rejects(runner(enc.encode("x"), { workspace: p.workspace, decide: async () => "link" }), { code: "toolchain.altered" });
  assert.deepEqual(started, []);
  const shell = p.shell({ toolchain: { ...tool, runner: async (name, options) => openToolchain({ base: root, fetchBytes: mirrored, kernel, kernelFetch, host: watching }).runner(name, options) } });
  const result = await line(shell, "init app && check app");
  assert.equal(result.status, 0, result.err);
  assert.deepEqual(started, ["check"], "init writes files and starts no job");
  // vectors, run and share with nothing built say so, and change nothing; verify of the project says it is unbuilt.
  for (const name of ["vectors app", "run app", "share app"]) assert.equal((await line(shell, name)).status, 2, name);
  assert.equal((await line(shell, "verify app --json")).status, 1);
});

test("a holo that is not what it says is not counted, verified, run or shared", async () => {
  const { project: p } = await project();
  const holo = await fromDisk(new URL("fixtures/template.proof.holo", root));
  const tampered = holo.slice();
  tampered[tampered.length - 100] ^= 1;
  await p.workspace.writeFile("bad.holo", tampered);
  for (const shell of [p.shell(), p.shell({ toolchain: tool })]) {
    for (const command of ["vectors bad.holo", "test bad.holo", "verify bad.holo", "run bad.holo", "share bad.holo", "run bad.holo --input x"]) {
      const result = await line(shell, command);
      assert.equal(result.status, 1, `${command}: ${result.out}${result.err}`);
    }
  }
  assert.equal(p.running(), null, "nothing runs");
  // An app's holospace has no build of its own to replace: run says so.
  const app = await (await open()).app({ address: labelOf(holo) });
  await app.workspace.writeFile("app.holo", holo);
  const run = await line(app.shell(), "run app.holo");
  assert.deepEqual([run.status, /runs no builds of its own/.test(run.err)], [2, true]);
  assert.equal((await line(app.shell(), "vectors app.holo")).status, 0);
});

test("share: into a store the person chose, push's lines; with none, the file handed over and the link to publish", async () => {
  const holo = await fromDisk(new URL("fixtures/template.proof.holo", root));
  const label = labelOf(holo);
  const kept = new Map();
  const downloads = [];
  const store = "https://store.example/kappa/";
  const { project: p, shell } = await project({}, { publish: { store, put: async (bytes) => { kept.set(labelOf(bytes), bytes); return { label: labelOf(bytes) }; } } });
  await p.workspace.writeFile("app.holo", holo);
  const published = await line(shell, "share app.holo");
  assert.equal(published.status, 0, published.err);
  assert.equal(kept.get(label)?.length, holo.length);
  assert.ok(published.out.includes(`holo: holo://${label}?from=${store}\n`), published.out);
  assert.ok(published.out.includes(`run:  npx prism-code@${TOOLCHAIN.prismCode} run "holo://${label}?from=${store}"\n`));
  assert.ok(published.out.includes(`open: https://hologram-technologies.github.io/holospace-shell/space.html#app=${label}&from=${encodeURIComponent(store)}\n`));
  const plain = p.shell({ toolchain: tool, download: async (name, bytes) => { downloads.push([name, bytes.length]); } });
  const handed = await line(plain, "share app.holo --json");
  assert.equal(handed.status, 0, handed.err);
  const result = JSON.parse(handed.out);
  assert.deepEqual([result.published, result.downloaded, result.link], [false, true, `https://hologram-technologies.github.io/holospace-shell/space.html#app=${label}`]);
  assert.equal(result.publish, `npx prism-code@${TOOLCHAIN.prismCode} push app.holo github:<you>/<repo>`);
  assert.deepEqual(downloads, [["app.holo", holo.length]]);
});

test("every verb the browser cannot carry out answers notsupported, naming the command to run instead", async () => {
  const { shell } = await project();
  for (const verb of Object.keys(NOT_SUPPORTED)) {
    const result = await line(shell, `${verb} x`);
    assert.equal(result.status, STATUS.notsupported, verb);
    assert.ok(result.err.includes(`npx prism-code@${TOOLCHAIN.prismCode} ${verb} x (shell.notsupported)`), result.err);
  }
});

test("prism-code's names are not a holospace program's", async () => {
  const space = await (await open()).app({ address: `blake3:${"2".repeat(64)}` });
  for (const name of PRISM_COMMANDS) await assert.rejects(space.commands.add(name, enc.encode("x")), { code: "commands.name" }, name);
});
