// Phase 3, Holospace's part: one holospace per app (its identity, files, storage and the user's answers),
// storage written by one tab at a time, and a proof record re-checked when an app is opened.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { labelOf, memoryBacking, openHolospace, ownStorageOf } from "../holospace.mjs";
import { READONLY } from "../workbench.mjs";
import { bytes } from "./helpers.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
const open = (map = new Map(), extra = {}) => openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(map), locks: null, ...extra });
const refuses = (code, answer) => (error) => error.code === code && (answer === undefined || error.answer === answer);
const uri = (path) => ({ scheme: "file", path, with(change) { return uri(change.path); } });
const A = labelOf(enc.encode("the published app A"));
const B = labelOf(enc.encode("the published app B"));

test("an app's holospace is named by the app as published: the same on every visit, another for another app", async () => {
  const map = new Map();
  const first = await open(map);
  const a = await first.app({ address: A });
  const b = await first.app({ address: B });
  assert.match(a.id, /^blake3:[0-9a-f]{64}$/);
  assert.notEqual(a.id, b.id);
  assert.equal((await first.app({ address: A })).id, a.id);
  await a.workspace.writeFiles({ "src/Model.lex.tex": enc.encode("model of A"), "lexlean.toml": enc.encode("a") });
  // B's files are B's: it sees none of A's, under the same path.
  assert.deepEqual(await b.workspace.readDirectory(""), []);
  await b.workspace.writeFile("src/Model.lex.tex", enc.encode("model of B"));
  assert.equal(dec.decode(await a.workspace.readFile("src/Model.lex.tex")), "model of A");
  // A later visit: a new library over the same storage. The address alone finds the files again.
  const again = await (await open(map)).app({ address: A });
  assert.equal(again.id, a.id);
  assert.equal(dec.decode(await again.workspace.readFile("src/Model.lex.tex")), "model of A");
  assert.equal(await again.workspace.label(), await a.workspace.label());
  // The architecture is part of the identity, as the identity kernel has it.
  assert.notEqual((await first.app({ address: A, arch: "aarch64" })).id, a.id);
  for (const bad of [undefined, "", "sha256:" + "0".repeat(64), "blake3:xyz", A.toUpperCase(), 7]) await assert.rejects(first.app({ address: bad }), refuses("app.address"), JSON.stringify(bad));
});

test("an app's own storage is its own, with no grant, and is not its workspace", async () => {
  const h = await open();
  const a = await h.app({ address: A });
  const b = await h.app({ address: B });
  await a.storage.writeFile("state.json", enc.encode("{}"));
  assert.equal(dec.decode(await a.storage.readFile("state.json")), "{}");
  assert.deepEqual(await b.storage.readDirectory(""), []);
  await assert.rejects(a.workspace.readFile("state.json"), refuses("fs.absent"));
  assert.equal(await h.host.gate(a.space, "write", `${ownStorageOf(b.space)}x`), "deny");
  // An app that does not declare write does not write its own storage either.
  const reader = await h.app({ address: labelOf(enc.encode("reader")), capabilities: ["read"] });
  await assert.rejects(reader.storage.writeFile("x", enc.encode("x")), refuses("fs.denied", "deny"));
});

test("the user's answers are kept for the app they were given to, and nowhere else", async () => {
  const map = new Map();
  const h = await open(map);
  const a = await h.app({ address: A, capabilities: ["read", "write", "network"], trusted: true });
  const b = await h.app({ address: B, capabilities: ["read", "write", "network"], trusted: true });
  const files = (app) => h.gated(app.workspace, app.space, (path) => `files/${path}`);
  // Nothing is in scope and nothing was answered: the gate does not allow.
  await assert.rejects(files(a).readFile("x"), refuses("fs.denied"));
  assert.deepEqual(a.grants.list(), { granted: [], denied: [] });
  await a.workspace.writeFile("notes/x", enc.encode("x"));
  // The gate's scope is the host's, given at provisioning; an answer alone does not widen it. So this
  // is asked on the app's own storage, where scope holds and the answer decides what is not read or write.
  assert.equal(await h.host.gate(a.space, "network", `${ownStorageOf(a.space)}relay`), "ask");
  await a.grants.allow("network", ownStorageOf(a.space));
  assert.equal(await h.host.gate(a.space, "network", `${ownStorageOf(a.space)}relay`), "allow");
  // B was given nothing by that.
  assert.equal(await h.host.gate(b.space, "network", `${ownStorageOf(b.space)}relay`), "ask");
  assert.deepEqual(b.grants.list(), { granted: [], denied: [] });
  // A refusal replaces the answer and wins, own storage included.
  await a.grants.refuse("network", ownStorageOf(a.space));
  assert.equal(await h.host.gate(a.space, "network", `${ownStorageOf(a.space)}relay`), "deny");
  await a.grants.refuse("write", ownStorageOf(a.space));
  await assert.rejects(a.storage.writeFile("s", enc.encode("s")), refuses("fs.denied", "deny"));
  assert.deepEqual(a.grants.list(), { granted: [], denied: [["network", ownStorageOf(a.space)], ["write", ownStorageOf(a.space)]] });
  // Kept: a later visit has the same answers before anything is asked again.
  const later = await open(map);
  const again = await later.app({ address: A, capabilities: ["read", "write", "network"], trusted: true });
  assert.deepEqual(again.grants.list(), a.grants.list());
  assert.equal(await later.host.gate(again.space, "network", `${ownStorageOf(again.space)}relay`), "deny");
  await again.grants.forget("write", ownStorageOf(again.space));
  await again.storage.writeFile("s", enc.encode("s"));
  await assert.rejects(a.grants.allow("format-disk", ""), refuses("permission.field"));
  // Planted: answers kept for A, pointed at by B's tag. They are not B's.
  const hexOf = (app) => app.id.slice(app.id.indexOf(":") + 1);
  await later.store.setTag(`holospace/${hexOf(b)}`, "grants", await later.store.getTag(`holospace/${hexOf(again)}`, "grants"));
  const third = await open(map);
  const planted = await third.app({ address: B, capabilities: ["read", "write", "network"], trusted: true });
  assert.deepEqual(planted.grants.list(), { granted: [], denied: [] });
  assert.equal(await third.host.gate(planted.space, "network", `${ownStorageOf(planted.space)}relay`), "ask");
});

// Two tabs of one origin: one lock between them, as navigator.locks gives it.
function twoTabs() {
  const shared = { held: false, waiting: [] };
  const tab = () => ({ request(name, options, callback) {
    assert.equal(name, "holospace-store");
    if (!shared.held) { shared.held = true; callback({ name }); return new Promise(() => {}); }
    if (options.ifAvailable) return Promise.resolve(callback(null));
    shared.waiting.push(callback);
    return new Promise(() => {});
  } });
  // The tab that holds the lock goes away.
  const close = () => { shared.held = false; const next = shared.waiting.shift(); if (next) { shared.held = true; next({ name: "holospace-store" }); } };
  return { tab, close };
}

test("the store is written by one tab at a time: a second tab reads, is told it cannot write, and writes when the first closes", async () => {
  const map = new Map();
  const tabs = twoTabs();
  const first = await open(map, { locks: tabs.tab() });
  const second = await open(map, { locks: tabs.tab() });
  assert.equal(first.store.writable, true);
  assert.equal(second.store.writable, false);
  const mine = (await first.app({ address: A })).workspace;
  await mine.writeFile("a.txt", enc.encode("from the first tab"));

  // The second tab reads everything, the first tab's later saves included.
  const theirs = (await second.app({ address: A })).workspace;
  assert.equal(dec.decode(await theirs.readFile("a.txt")), "from the first tab");
  await mine.writeFile("a.txt", enc.encode("saved again"));
  assert.equal(dec.decode(await theirs.readFile("a.txt")), "saved again");
  // It writes nothing: files, blobs, tags, an app's answers.
  await assert.rejects(theirs.writeFile("b.txt", enc.encode("b")), refuses("store.locked"));
  await assert.rejects(theirs.writeFiles({ "c.txt": enc.encode("c") }), refuses("store.locked"));
  await assert.rejects(theirs.delete("a.txt"), refuses("store.locked"));
  await assert.rejects(second.store.putBlob(enc.encode("x")), refuses("store.locked"));
  await assert.rejects(second.store.setTag("workspace/x", "current", labelOf(enc.encode("x"))), refuses("store.locked"));
  await assert.rejects((await second.app({ address: A })).grants.allow("network", ""), refuses("store.locked"));
  assert.deepEqual((await second.app({ address: A })).grants.list(), { granted: [], denied: [] }, "a refused save leaves no answer behind in this tab");
  assert.deepEqual((await mine.readDirectory("")).map((entry) => entry.name), ["a.txt"]);

  // The workbench is told: the folder is read-only there, and a save is refused as unavailable, by name.
  const bench = second.workbench(theirs);
  assert.equal(bench.capabilities & READONLY, READONLY);
  assert.equal(first.workbench(mine).capabilities & READONLY, 0);
  await assert.rejects(bench.writeFile(uri("/workspace/a.txt"), enc.encode("no"), {}), (error) => error.code === "Unavailable" && error.cause.code === "store.locked");
  let changed = 0;
  const heard = [];
  bench.onDidChangeCapabilities(() => { changed += 1; });
  second.store.onWritable((now) => heard.push(now));

  // The first tab closes: the lock passes, with no reload.
  tabs.close();
  assert.equal(second.store.writable, true);
  assert.deepEqual(heard, [true]);
  assert.equal(changed, 1);
  assert.equal(bench.capabilities & READONLY, 0);
  await bench.writeFile(uri("/workspace/b.txt"), enc.encode("from the second tab"), {});
  assert.equal(dec.decode(await theirs.readFile("b.txt")), "from the second tab");
  // A machine's folder is not the store's: the lock says nothing about it.
  assert.equal(second.workbench({ stat: async () => ({ dir: true, size: 0 }) }).capabilities & READONLY, 0);
});

test("where the browser has no locks every tab writes as before, and the store says it does not know", async () => {
  const map = new Map();
  const [one, two] = [await open(map), await open(map)];
  assert.equal(one.store.writable, "unknown");
  await one.workspace("main").writeFile("a", enc.encode("a"));
  await two.workspace("main").writeFile("b", enc.encode("b"));
  assert.deepEqual((await one.workspace("main").readDirectory("")).map((entry) => entry.name), ["a", "b"]);
  // A lock manager that fails is the same as none.
  const broken = await open(map, { locks: { request: () => Promise.reject(new Error("no")) } });
  assert.equal(broken.store.writable, "unknown");
  await broken.workspace("main").writeFile("c", enc.encode("c"));
  // Node has no storage manager: nothing is promised and nothing is claimed.
  assert.equal(await one.store.persisted(), "unknown");
  assert.equal(await one.store.persist(), "unknown");
  assert.equal(await one.store.estimate(), null);
});

test("a proof record is re-checked on open only by the prover it is given, and never assumed", async () => {
  const loan = await bytes("../fixtures/evaluator-loan.holo");
  const altered = loan.slice();
  altered[altered.length >> 1] ^= 1;
  // No prover: nothing is said about proofs.
  const plain = await (await open()).open(loan);
  assert.deepEqual([plain.verdict, plain.reproved, plain.proved], ["verified", null, false]);

  const asked = [];
  const accepts = async (given) => { asked.push(given.length); return { passed: true, theorems: [{ name: "t", status: "proved" }], reason: null }; };
  const proved = await (await open(new Map(), { reprove: accepts })).open(loan);
  assert.deepEqual([proved.verdict, proved.proved, proved.reproved.passed], ["verified", true, true]);
  assert.deepEqual(asked, [loan.length]);
  assert.equal(typeof proved.dispatch, "function");
  // The bytes are not verified: whatever the prover says, the app is not proved and does not run.
  const bad = await (await open(new Map(), { reprove: accepts, requireProof: true })).open(altered);
  assert.notEqual(bad.verdict, "verified");
  assert.deepEqual([bad.proved, bad.dispatch], [false, null]);

  for (const refusal of [async () => ({ passed: false, theorems: [], reason: "proof.absent" }), async () => { throw Object.assign(new Error("the kernel did not open"), { code: "kernel.closed" }); }, async () => null, async () => ({ passed: "yes" })]) {
    // Reported, and the app still runs: it is shown as verified and not proved.
    const told = await (await open(new Map(), { reprove: refusal })).open(loan);
    assert.deepEqual([told.verdict, told.proved, typeof told.dispatch], ["verified", false, "function"]);
    // Required: the app is not handed out.
    const strict = await (await open(new Map(), { reprove: refusal, requireProof: true })).open(loan);
    assert.deepEqual([strict.verdict, strict.error, strict.proved, strict.dispatch, strict.view, strict.name], ["blocked", "proof.refused", false, null, null, null]);
    await assert.rejects(async () => (await open()).run(strict), refuses("shell.not-verified"));
  }
  const thrown = await (await open(new Map(), { reprove: async () => { throw Object.assign(new Error("x"), { code: "kernel.closed" }); } })).open(loan);
  assert.equal(thrown.reproved.reason, "kernel.closed");
});

test("when the lock passes, the files the workbench has open are told, so they stop being read-only there", async () => {
  const map = new Map();
  const tabs = twoTabs();
  const first = await open(map, { locks: tabs.tab() });
  const second = await open(map, { locks: tabs.tab() });
  await (await first.app({ address: A })).workspace.writeFiles({ "src/a.txt": enc.encode("a"), "b.txt": enc.encode("b") });
  const bench = second.workbench((await second.app({ address: A })).workspace);
  const changes = [];
  bench.onDidChangeFile((batch) => changes.push(...batch.map((change) => [change.type, change.resource.path])));
  // The workbench opens two files while the tab is read-only: each stat carries the read-only mark.
  assert.equal((await bench.stat(uri("/workspace/src/a.txt"))).permissions, 1);
  assert.equal((await bench.stat(uri("/workspace/b.txt"))).permissions, 1);
  assert.equal((await bench.stat(uri("/workspace/src"))).permissions, 1);
  assert.deepEqual(changes, []);
  tabs.close();
  // Both files are announced as changed, with the same content and time, and their stat has no mark now.
  assert.deepEqual(changes.sort(), [[0, "/workspace/b.txt"], [0, "/workspace/src/a.txt"]]);
  const after = await bench.stat(uri("/workspace/src/a.txt"));
  assert.equal(after.permissions, undefined);
  await bench.writeFile(uri("/workspace/src/a.txt"), enc.encode("saved after the lock passed"), {});
  assert.equal(dec.decode(await (await second.app({ address: A })).workspace.readFile("src/a.txt")), "saved after the lock passed");
  // The first tab's own workbench was never read-only and is told nothing.
  assert.equal((await first.workbench((await first.app({ address: A })).workspace).stat(uri("/workspace/b.txt"))).permissions, undefined);
});

test("planted: bytes that fail their label are refused by a tab that only reads, and removed only by the one that writes", async () => {
  const map = new Map();
  const tabs = twoTabs();
  const first = await open(map, { locks: tabs.tab() });
  const second = await open(map, { locks: tabs.tab() });
  const { label } = await first.store.putBlob(enc.encode("content"));
  const path = [...map.keys()].find((key) => key.endsWith(label.slice(7)));
  const altered = map.get(path).slice();
  altered[0] ^= 1;
  map.set(path, altered);
  await assert.rejects(second.store.getBlob(label), refuses("store.corrupt"));
  assert.ok(map.has(path), "the reading tab leaves the store as it found it");
  await assert.rejects(first.store.getBlob(label), refuses("store.corrupt"));
  assert.equal(map.has(path), false, "the writing tab discards what is not its label");
});

test("planted: a store that is busy is not an empty workspace", async () => {
  const map = new Map();
  await (await open(map)).workspace("main").writeFile("a.txt", enc.encode("a"));
  // The same storage, where reading a tag fails because another tab's worker holds the file.
  const inner = memoryBacking(map);
  let held = true;
  const backing = { ...inner, get: async (path) => (held && path.startsWith("tags/") ? Promise.reject(Object.assign(new Error("the store is being written by another tab and did not come free"), { code: "store.busy" })) : inner.get(path)) };
  const h = await openHolospace({ base: root, fetchBytes: fromDisk, backing, locks: null });
  const files = h.workspace("main");
  await assert.rejects(files.readFile("a.txt"), refuses("store.busy"));
  await assert.rejects(files.readDirectory(""), refuses("store.busy"));
  await assert.rejects(h.workbench(files).readFile(uri("/workspace/a.txt")), (error) => error.code === "Unavailable" && error.cause.code === "store.busy");
  await assert.rejects(h.app({ address: A }), refuses("store.busy"));
  held = false;
  assert.equal(dec.decode(await files.readFile("a.txt")), "a");
});

test("an app's own storage is held to a quota: a write past it is refused whole, and reading and removing never are", async () => {
  const h = await open();
  const a = await h.app({ address: A });
  // What a holospace grants, when nothing less is asked; more than that is never given.
  assert.equal(a.storage.quota, 64n * 1024n * 1024n);
  assert.equal(h.storage(a.space, { quota: 2n ** 40n }).quota, 64n * 1024n * 1024n);
  const small = h.storage(a.space, { quota: 100 });
  assert.equal(await small.used(), 0n);
  await small.writeFile("a", new Uint8Array(60));
  assert.equal(await small.used(), 60n);
  // 60 + 41 is past 100: refused, saying what it would have come to, and nothing is written.
  await assert.rejects(small.writeFile("b", new Uint8Array(41)), (error) => error.code === "fs.quota" && error.would === 101n && error.quota === 100n);
  await assert.rejects(small.readFile("b"), refuses("fs.absent"));
  await small.writeFile("b", new Uint8Array(40));
  assert.equal(await small.used(), 100n);
  // A file written again is weighed as what it becomes, not added to what it was.
  await small.writeFile("a", new Uint8Array(10));
  assert.equal(await small.used(), 50n);
  // Several at once are weighed together and written together or not at all.
  await assert.rejects(small.writeFiles({ c: new Uint8Array(30), d: new Uint8Array(30) }), refuses("fs.quota"));
  assert.deepEqual((await small.readDirectory("")).map((entry) => entry.name).sort(), ["a", "b"]);
  // The same storage through the app's own handle shows the same figure: the quota is on the folder, not the handle.
  assert.equal(await a.storage.used(), 50n);
  // A full folder is still read and emptied.
  await small.writeFile("c", new Uint8Array(50));
  assert.equal((await small.readFile("c")).length, 50);
  await small.delete("c");
  assert.equal(await small.used(), 50n);
  // The gate is asked first: what may not be written is refused as that, whatever its size.
  const reader = await h.app({ address: labelOf(enc.encode("reader")), capabilities: ["read"] });
  await assert.rejects(h.storage(reader.space, { quota: 1 }).writeFile("x", new Uint8Array(5)), refuses("fs.denied", "deny"));
});

// Locks by name, as navigator.locks keeps them: one holder per name.
function namedLocks() {
  const held = new Set();
  return { request(name, options, callback) {
    if (!held.has(name)) { held.add(name); callback({ name }); return new Promise(() => {}); }
    return Promise.resolve(options.ifAvailable ? callback(null) : new Promise(() => {}));
  } };
}

test("pages that each open a different app take locks named for it, so each writes; two pages of one app take turns", async () => {
  const map = new Map();
  const locks = namedLocks();
  const chess = await open(map, { locks, lock: "holospace-store:app-a" });
  const game = await open(map, { locks, lock: "holospace-store:app-b" });
  const again = await open(map, { locks, lock: "holospace-store:app-a" });
  assert.equal(chess.store.writable, true);
  assert.equal(game.store.writable, true, "a page running another app is not held up by this one");
  assert.equal(again.store.writable, false, "a second page of the same app still waits its turn");
  // Both write into the one store, each into its own app's space, and each reads the other's bytes.
  await (await chess.app({ address: A })).workspace.writeFile("a.txt", enc.encode("chess"));
  await (await game.app({ address: B })).workspace.writeFile("b.txt", enc.encode("game"));
  assert.equal(dec.decode(await (await game.app({ address: A })).workspace.readFile("a.txt")), "chess");
});
