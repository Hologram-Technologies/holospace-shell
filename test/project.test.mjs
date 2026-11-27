// A project's own holospace, for an app being written: named by the ID init wrote into prism.project,
// read here from the project's own files, never from a holo.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PROJECT_FILE, labelOf, memoryBacking, openHolospace, projectIdOf } from "../holospace.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
const open = (map = new Map()) => openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(map), locks: null });
const refuses = (code) => (error) => error.code === code;
const ID = "ab".repeat(32);
// prism.project as init writes it: comment lines, then one id line.
const marker = (id) => enc.encode(`# Written by prism-code init. A copied folder is the same project to a holospace.\n${id === undefined ? "" : `id = "${id}"\n`}`);
const MODEL = "\\begin{lexlean}{Contract}";
const folder = (id, extra = {}) => ({ [PROJECT_FILE]: marker(id), "prism.toml": enc.encode('[application]\nname = "contract"\n'), "src/Contract.lex.tex": enc.encode(MODEL), "lexlean.toml": enc.encode("x = 1"), ...extra });

test("a project's holospace is named by its ID: the same ID is the same holospace, another is another, and its files are the project's", async () => {
  const map = new Map();
  const first = await (await open(map)).project({ files: folder(ID) });
  assert.match(first.id, /^blake3:[0-9a-f]{64}$/);
  assert.equal(first.project, ID);
  assert.equal(dec.decode(await first.workspace.readFile("src/Contract.lex.tex")), MODEL);
  // A later visit, the folder brought in again: the same holospace, and what it kept is there.
  await first.storage.writeFile("notes", enc.encode("kept"));
  const again = await (await open(map)).project({ files: folder(ID) });
  assert.equal(again.id, first.id);
  assert.equal(dec.decode(await again.storage.readFile("notes")), "kept");
  // Two apps started from one template, each with its own ID: two holospaces, sharing nothing.
  const other = await (await open(map)).project({ files: folder("cd".repeat(32)) });
  assert.notEqual(other.id, first.id);
  assert.deepEqual(await other.storage.readDirectory(""), []);
  // A project's holospace is never an app's, even one whose address has the same hex.
  const app = await (await open(map)).app({ address: `blake3:${ID}` });
  assert.notEqual(app.id, first.id);
  // A Map of files is taken as well, and a leading slash is the root.
  const byMap = await (await open(map)).project({ files: new Map([[`/${PROJECT_FILE}`, marker(ID)]]) });
  assert.equal(byMap.id, first.id);
});

test("a folder with no ID, or an ID that is not well formed, gets no holospace", async () => {
  const h = await open();
  await assert.rejects(h.project({ files: { "src/Contract.lex.tex": enc.encode("x") } }), (error) => error.code === "project.id" && /init/.test(error.message));
  await assert.rejects(h.project({ files: folder(undefined) }), refuses("project.id"));
  for (const bad of ["AB".repeat(32), "ab".repeat(31), "ab".repeat(33), `blake3:${ID}`]) await assert.rejects(h.project({ files: folder(bad) }), refuses("project.id"), bad);
  // An ID in prism.toml is not the project's: init writes it to prism.project, which no build reads.
  await assert.rejects(h.project({ files: { "prism.toml": enc.encode(`[application]\nid = "${ID}"\n`) } }), refuses("project.id"));
  await assert.rejects(h.project({ files: { [PROJECT_FILE]: "not bytes" } }), refuses("project.id"));
  await assert.rejects(h.project({ files: { [PROJECT_FILE]: new Uint8Array([0xff, 0xfe]) } }), refuses("project.id"));
});

test("planted: a holo is opened by its address, never by a project's ID", async () => {
  // The rule is structural: app() takes an address, and nothing reads an ID from a holo.
  const h = await open();
  const bytes = await fromDisk(new URL("fixtures/loan.v6.holo", root));
  const space = await h.app({ address: labelOf(bytes) });
  const project = await h.project({ files: folder(ID) });
  assert.notEqual(space.id, project.id);
  assert.equal("project" in space, false);
});

test("prism.project's rule is prism-code's: the first line id = \"<64 lowercase hex>\", whatever else the file says", () => {
  const id = "0f".repeat(32);
  assert.equal(projectIdOf(`# a comment\n\nid = "${id}"\n`), id);
  assert.equal(projectIdOf(`id = "${id}"\r\n`), id);
  // As prism-code 0.11 init writes it: the ID, then the version that made the project.
  assert.equal(projectIdOf(`# The identity of this project.\nid = "${id}"\n# The prism-code that made this project.\nprism-code = "0.11.8"\n`), id);
  assert.equal(projectIdOf(`name = "x"\nid = "${id}"`), id);
  assert.equal(projectIdOf(`id = "${id}"\nid = "${"1e".repeat(32)}"`), id);
  for (const bad of ["", "# only a comment", `id="${id}"`, `id = ${id}`, `ID = "${id}"`, `id = "${id.toUpperCase()}"`, ` id = "${id}"`, null]) assert.equal(projectIdOf(bad), null, JSON.stringify(bad));
});

test("entering with prism.project alone writes that one file and nothing else, so a page can look before it writes", async () => {
  const map = new Map();
  const first = await (await open(map)).project({ files: folder(ID) });
  // A later visit enters with the ID alone: what the workspace held is untouched, and only prism.project is (re)written.
  const entered = await (await open(map)).project({ files: { [PROJECT_FILE]: marker(ID) } });
  assert.equal(entered.id, first.id);
  assert.equal(dec.decode(await entered.workspace.readFile("src/Contract.lex.tex")), MODEL);
  // In a fresh browser, entering with the ID alone leaves a workspace holding prism.project and nothing more.
  const fresh = await (await open()).project({ files: { [PROJECT_FILE]: marker("ef".repeat(32)) } });
  assert.deepEqual((await fresh.workspace.readDirectory("")).map((entry) => entry.name), [PROJECT_FILE]);
});

test("a project's builds run only when proved here: the first starts, the next replaces it, and a session is carried", async () => {
  const map = new Map();
  // A stand-in for prism-code's reprove: what it answers is the test's; the library decides from it.
  let proves = false;
  const reprove = async () => (proves ? { passed: true, theorems: [{ name: "t", status: "proved" }], reason: null } : { passed: false, theorems: [], reason: "the kernel refused t" });
  const h = await openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(map), locks: null, reprove });
  const project = await h.project({ files: folder(ID) });
  assert.equal(project.running(), null);
  await assert.rejects(project.step("x"), refuses("container.none"));
  const probe = await fromDisk(new URL("fixtures/SessionProbe.holo", root));
  // Not proved here: nothing runs, and the reason is the re-prover's own.
  assert.deepEqual(await project.replace(probe).then((r) => [r.replaced, r.reason, r.why]), [false, "proof.refused", "the kernel refused t"]);
  assert.equal(project.running(), null);
  // An altered build is refused before any proof.
  const altered = probe.slice();
  altered[altered.length >> 1] ^= 1;
  assert.equal((await project.replace(altered)).reason, "holo.blocked");
  proves = true;
  const first = await project.replace(probe);
  assert.deepEqual([first.replaced, first.started, first.label, first.carried], [true, true, labelOf(probe), 0]);
  assert.deepEqual(await project.step("ab"), ["hex:00000001", "ab"]);
  assert.deepEqual(await project.step("c"), ["hex:00000002", "abc"]);
  // The next proved build replaces it, and the session's two steps are carried.
  const next = await project.replace(probe);
  assert.deepEqual([next.replaced, next.started, next.carried], [true, false, 2]);
  assert.deepEqual(await project.step("d"), ["hex:00000003", "abcd"]);
  assert.deepEqual(project.running(), { label: labelOf(probe), stateful: true, phase: "running", limits: { memoryMaxBytes: 64 * 1024 * 1024, cpuTimePerEventMs: 2000, storageQuotaBytes: 64 * 1024 * 1024 } });
  // With no re-prover at all, a build is unjudged and nothing replaces what runs.
  const unjudged = await (await open(map)).project({ files: folder(ID) });
  assert.equal((await unjudged.replace(probe)).reason, "proof.unjudged");
});
