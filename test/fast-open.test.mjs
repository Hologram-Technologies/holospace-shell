// Opening an app this browser has seen before, fast, with "verified" meaning what it meant: the hashing
// (hash.mjs) gives the vendored digests exactly; a verdict receipt (receipt.mjs) stands in only for the
// replay of the vectors, only for the labels it was sealed for and only under the key that sealed it;
// and a container starts from the guest the store already holds, by its label.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { blake3 as blake3Js, blake3Hex as blake3HexJs } from "../vendor/prism-code/src/blake3.mjs";
import { sha256HexSync as sha256Js } from "../vendor/prism-code/src/sha256.mjs";
import { blake3, blake3Extended, blake3Hex, chooseEngines, engine, engines, kappa, ready, sha256HexSync } from "../hash.mjs";
import { BASE64, LABEL, SIZE } from "../hash/wasm.mjs";
import { labelOf, memoryBacking, openHolospace } from "../holospace.mjs";
import { RECEIPTS, newReceiptKey, receiptBook } from "../receipt.mjs";
import { containerRuntime } from "../hologram.mjs";
import { kappaStore } from "../kappa.mjs";
import { openStore } from "../store.mjs";
import { kernels } from "./helpers.mjs";

const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
const holo = (name) => fromDisk(new URL(`fixtures/${name}`, root));
const enc = new TextEncoder();
const dec = new TextDecoder();
const BUILD = `blake3:${"b".repeat(64)}`;
const OTHER_BUILD = `blake3:${"c".repeat(64)}`;
const open = (map, receipt, extra = {}) => openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(map), locks: null, receipt, ...extra });
const pathOf = (label) => `blobs/blake3/${label.slice(7, 9)}/${label.slice(9, 11)}/${label.slice(7)}`;
const receiptTags = (map) => [...map.keys()].filter((path) => path.startsWith(`tags/${RECEIPTS}/`));

// ── hashing ───────────────────────────────────────────────────────────────────────────────────────
test("the hashing module is the pinned one, and runs here", async () => {
  const wasm = Uint8Array.from(atob(BASE64), (c) => c.charCodeAt(0));
  assert.equal(wasm.length, SIZE);
  assert.deepEqual(wasm, await fromDisk(new URL("hash/hash.wasm", root)));
  assert.equal(`blake3:${blake3HexJs(wasm)}`, LABEL);
  assert.equal(await ready, "wasm");
  // Each digest takes whichever engine was faster here on the probe; both give the same digests (below).
  assert.ok(["wasm", "js"].includes(engine()));
  assert.equal(engines().blake3, engine());
});

test("a sealed file's seal and label in one pass are the two digests, by either engine", async () => {
  await ready;
  const before = engines();
  try {
    for (const which of ["wasm", "js"]) {
      chooseEngines({ blake3: which, sha256: which });
      assert.equal(engine(), which);
      for (const length of [0, 1, 1023, 1024, 1025, 4096, 1048576, 1048577, 1757817]) {
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = (i * 2654435761) >>> 24;
        const tail = Uint8Array.from({ length: 32 }, (_, i) => i * 7);
        const whole = new Uint8Array(length + 32); whole.set(bytes); whole.set(tail, length);
        const [first, second] = blake3Extended(bytes, tail);
        assert.equal(Buffer.from(first).toString("hex"), blake3HexJs(bytes), `${which}: ${length} bytes`);
        assert.equal(Buffer.from(second).toString("hex"), blake3HexJs(whole), `${which}: ${length} + 32 bytes`);
        if (length >= 1024) assert.equal(sha256HexSync(bytes), sha256Js(bytes), `${which}: SHA-256 of ${length} bytes`);
      }
    }
  } finally { chooseEngines(before); }
});

test("its digests are the vendored ones: every fixture, the kernel, and inputs of every awkward length", async (t) => {
  await ready;
  // The module's digests, whichever engine was faster here.
  const before = engines();
  chooseEngines({ blake3: "wasm", sha256: "wasm" });
  t.after(() => chooseEngines(before));
  const inputs = [];
  // Every holo, also one kept in a folder beside its model (fixtures/old-toolchain).
  const names = (await readdir(new URL("fixtures/", root), { recursive: true })).map((name) => name.replaceAll("\\", "/"));
  for (const name of names.filter((name) => name.endsWith(".holo")).sort()) inputs.push(await holo(name));
  inputs.push(await fromDisk(new URL("kernels/holospace-kernel.holo", root)));
  // Around the small-input cut, BLAKE3's chunks and blocks, and the module's 1 MiB window.
  for (const length of [0, 1, 63, 64, 65, 1023, 1024, 1025, 2048, 4097, 65536, 1048575, 1048576, 1048577, 3 * 1048576 + 7]) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes.subarray(0, Math.min(length, 65536)));
    for (let i = 65536; i < length; i++) bytes[i] = (i * 2654435761) >>> 24;
    inputs.push(bytes);
  }
  for (let i = 0; i < 40; i++) { const bytes = new Uint8Array(1 + Math.floor(Math.random() * 300_000)); crypto.getRandomValues(bytes.subarray(0, Math.min(bytes.length, 65536))); inputs.push(bytes); }
  // A view into a larger buffer, at an odd offset.
  const backing = new Uint8Array(200_003); crypto.getRandomValues(backing.subarray(0, 65536));
  inputs.push(backing.subarray(17, 150_017));
  for (const bytes of inputs) {
    assert.equal(blake3Hex(bytes), blake3HexJs(bytes), `BLAKE3 of ${bytes.length} bytes`);
    assert.deepEqual(blake3(bytes), blake3Js(bytes));
    assert.equal(kappa(bytes), `blake3:${blake3HexJs(bytes)}`);
    assert.equal(sha256HexSync(bytes), sha256Js(bytes), `SHA-256 of ${bytes.length} bytes`);
    assert.equal(labelOf(bytes), `blake3:${blake3HexJs(bytes)}`);
  }
  // Longer outputs are the JavaScript ones, as before.
  assert.deepEqual(blake3(inputs[0], 64), blake3Js(inputs[0], 64));
});

// ── verdict receipts ──────────────────────────────────────────────────────────────────────────────
test("a verified app's receipt is written once and then stands in for its vectors, and only for them", async () => {
  const map = new Map();
  const key = await newReceiptKey();
  const bytes = await holo("loan.v6.holo");
  const h = await open(map, { key, build: BUILD });
  assert.equal(h.build, BUILD);
  const first = await h.open(bytes, { receipt: true });
  assert.deepEqual([first.verdict, first.receipt, first.replayedFrom], ["verified", "written", "vectors"]);
  const again = await (await open(map, { key, build: BUILD })).open(bytes, { receipt: true });
  assert.deepEqual([again.verdict, again.receipt, again.replayedFrom], ["verified", "used", "receipt"]);
  // Everything but the replay is what a full judgement gives.
  assert.deepEqual(again.facts, first.facts);
  assert.deepEqual(again.replay, first.replay);
  assert.deepEqual([again.name, again.guest, again.vectors.length], [first.name, first.guest, first.vectors.length]);
  const dispatched = await again.dispatch(again.vectors[0].request);
  assert.deepEqual(dispatched, again.vectors[0].response);
  // Not asked for: judged in full, as before.
  assert.deepEqual([(await h.open(bytes)).receipt, (await h.open(bytes)).replayedFrom], [null, "vectors"]);
});

test("the bytes are checked on every open: one changed byte is judged in full, and blocked", async () => {
  const map = new Map();
  const key = await newReceiptKey();
  const bytes = await holo("loan.v6.holo");
  const h = await open(map, { key, build: BUILD });
  await h.open(bytes, { receipt: true });
  const altered = bytes.slice();
  altered[altered.length >> 1] ^= 1;
  const opened = await h.open(altered, { receipt: true });
  assert.notEqual(opened.verdict, "verified");
  assert.notEqual(opened.replayedFrom, "receipt");
  assert.equal(opened.receipt, "absent");
});

test("planted defects each force a full judgement: a tampered receipt, a receipt for other bytes, another key", async () => {
  const bytes = await holo("loan.v6.holo");
  const other = await holo("Calculator.v6.holo");
  const key = await newReceiptKey();
  const setUp = async () => {
    const map = new Map();
    const h = await open(map, { key, build: BUILD });
    await h.open(bytes, { receipt: true });
    await h.open(other, { receipt: true });
    const tagOf = (app) => receiptTags(map).find((path) => {
      const kept = JSON.parse(dec.decode(map.get(pathOf(dec.decode(map.get(path))))));
      return kept.app === app;
    });
    return { map, tagOf };
  };
  const judgedInFull = async (map) => {
    const opened = await (await open(map, { key, build: BUILD })).open(bytes, { receipt: true });
    assert.equal(opened.verdict, "verified");
    assert.equal(opened.replayedFrom, "vectors");
    // A refused receipt is replaced by a sound one after the full judgement.
    assert.equal(opened.receipt, "written");
    return opened;
  };
  const read = async (map) => receiptBook({ store: openStore(memoryBacking(map), kernels), key, kernel: kernels.address, build: BUILD, labelOf }).read(labelOf(bytes));

  // 1. A receipt whose record was edited (more vectors than there are), kept under the same name, its seal unchanged.
  {
    const { map, tagOf } = await setUp();
    const tag = tagOf(labelOf(bytes));
    const kept = JSON.parse(dec.decode(map.get(pathOf(dec.decode(map.get(tag))))));
    const edited = enc.encode(JSON.stringify({ ...kept, replay: { total: kept.replay.total + 1, passed: kept.replay.passed + 1 } }));
    map.set(pathOf(labelOf(edited)), edited);
    map.set(tag, enc.encode(labelOf(edited)));
    assert.equal((await read(map)).status, "refused");
    await judgedInFull(map);
  }
  // 2. The receipt's bytes changed where they lie: the store refuses them for their label.
  {
    const { map, tagOf } = await setUp();
    const path = pathOf(dec.decode(map.get(tagOf(labelOf(bytes)))));
    const damaged = map.get(path).slice(); damaged[damaged.length - 3] ^= 1;
    map.set(path, damaged);
    assert.notEqual((await read(map)).status, "found");
    await judgedInFull(map);
  }
  // 3. A sound receipt, for other bytes, put under this app's name.
  {
    const { map, tagOf } = await setUp();
    map.set(tagOf(labelOf(bytes)), map.get(tagOf(labelOf(other))));
    assert.equal((await read(map)).status, "refused");
    await judgedInFull(map);
  }
  // 4. Receipts sealed with another key (as if the store were carried to another origin, or written by someone else).
  {
    const { map } = await setUp();
    const opened = await (await open(map, { key: await newReceiptKey(), build: BUILD })).open(bytes, { receipt: true });
    assert.deepEqual([opened.verdict, opened.replayedFrom], ["verified", "vectors"]);
  }
  // 5. A receipt this key sealed whose facts are not the ones read from the bytes now is not used.
  {
    const { map } = await setUp();
    const store = openStore(memoryBacking(map), kernels);
    const book = receiptBook({ store, key, kernel: kernels.address, build: BUILD, labelOf });
    const sound = (await book.read(labelOf(bytes))).receipt;
    await book.write(labelOf(bytes), { facts: { ...sound.facts, signature: "unjudged" }, replay: sound.replay });
    await judgedInFull(map);
  }
});

test("a changed library build or kernel finds no receipt, and the app is judged in full", async () => {
  const map = new Map();
  const key = await newReceiptKey();
  const bytes = await holo("loan.v6.holo");
  await (await open(map, { key, build: BUILD })).open(bytes, { receipt: true });
  const rebuilt = await (await open(map, { key, build: OTHER_BUILD })).open(bytes, { receipt: true });
  assert.deepEqual([rebuilt.verdict, rebuilt.receipt, rebuilt.replayedFrom], ["verified", "written", "vectors"]);
  // Another kernel: the book is keyed by its label, so the receipt of this one is not found under it.
  const store = openStore(memoryBacking(map), kernels);
  const otherKernel = receiptBook({ store, key, kernel: `blake3:${"d".repeat(64)}`, build: BUILD, labelOf });
  assert.equal((await otherKernel.read(labelOf(bytes))).status, "absent");
  const sameKernel = receiptBook({ store, key, kernel: kernels.address, build: BUILD, labelOf });
  assert.equal((await sameKernel.read(labelOf(bytes))).status, "found");
});

test("no receipt for what is not verified, none without a key or a build, none written by a tab that only reads", async () => {
  const key = await newReceiptKey();
  const map = new Map();
  const h = await open(map, { key, build: BUILD });
  const altered = await holo("loan.v6.holo");
  altered[altered.length >> 1] ^= 1;
  assert.equal((await h.open(altered, { receipt: true })).receipt, "absent");
  assert.deepEqual(receiptTags(map), []);
  // Unbundled there is no build label of its own; without one given, and without a key (Node has no IndexedDB), no receipts.
  const none = await open(new Map(), true);
  assert.equal(none.build, null);
  assert.equal((await none.open(await holo("loan.v6.holo"), { receipt: true })).receipt, "unavailable");
  assert.equal((await (await open(new Map(), false)).open(await holo("loan.v6.holo"), { receipt: true })).receipt, "unavailable");
  // A tab that does not hold the store's lock writes nothing, and the app is still judged and verified.
  const locks = { request: (name, options, callback) => (options.ifAvailable ? Promise.resolve(callback(null)) : new Promise(() => {})) };
  const reading = await openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(new Map()), locks, receipt: { key, build: BUILD } });
  const opened = await reading.open(await holo("loan.v6.holo"), { receipt: true });
  assert.deepEqual([opened.verdict, opened.receipt], ["verified", "absent"]);
});

test("a pin that records its vectors is taken at its word for the bytes it names; one that does not is replayed", async () => {
  const pinned = await open(new Map(), false);
  assert.equal(pinned.kernel.receipt, "release");
  assert.equal(pinned.kernel.vectors, JSON.parse(dec.decode(await fromDisk(new URL("kernels/kernel.json", root)))).vectors);
  // The count stands only for the pinned bytes: other bytes under the same pin are refused before it is read.
  const altered = async (url) => { const bytes = await fromDisk(url); if (url.endsWith(".holo")) bytes[bytes.length >> 1] ^= 1; return bytes; };
  await assert.rejects(openHolospace({ base: root, fetchBytes: altered, backing: memoryBacking(new Map()), locks: null }), { code: "kernel.pin" });
  const replayed = await openHolospace({ base: root, fetchBytes: withoutCount, backing: memoryBacking(new Map()), locks: null });
  assert.deepEqual([replayed.kernel.receipt, replayed.kernel.vectors], [null, pinned.kernel.vectors]);
});

// A kernel.json from before pins recorded their vectors: the kernel's own receipt, or a replay, settles them.
const withoutCount = async (url) => {
  const bytes = await fromDisk(url);
  if (!url.endsWith("kernels/kernel.json")) return bytes;
  const { vectors: _count, ...pin } = JSON.parse(dec.decode(bytes));
  return enc.encode(JSON.stringify(pin));
};

test("the kernel's own receipt, when asked for: written, then used; tampered, its vectors are replayed", async () => {
  const map = new Map();
  const key = await newReceiptKey();
  const open = (map, receipt) => openHolospace({ base: root, fetchBytes: withoutCount, backing: memoryBacking(map), locks: null, receipt });
  const first = await open(map, { key, build: BUILD, kernel: true });
  assert.equal(first.kernel.receipt, "written");
  const second = await open(map, { key, build: BUILD, kernel: true });
  assert.equal(second.kernel.receipt, "used");
  assert.equal(second.kernel.vectors, first.kernel.vectors);
  // Not asked for: replayed, and nothing read.
  assert.equal((await open(map, { key, build: BUILD })).kernel.receipt, null);
  // Tampered: its record says other vectors; the kernel's own are replayed and a sound one replaces it.
  const tag = receiptTags(map)[0];
  const kept = JSON.parse(dec.decode(map.get(pathOf(dec.decode(map.get(tag))))));
  const edited = enc.encode(JSON.stringify({ ...kept, replay: { total: 1, passed: 1 } }));
  map.set(pathOf(labelOf(edited)), edited);
  map.set(tag, enc.encode(labelOf(edited)));
  const third = await open(map, { key, build: BUILD, kernel: true });
  assert.equal(third.kernel.receipt, "written");
  assert.equal(third.kernel.vectors, first.kernel.vectors);
});

// ── container start ───────────────────────────────────────────────────────────────────────────────
test("a container whose guest the store holds is provisioned by its label: the holo's bytes are not written again", async () => {
  const map = new Map();
  const writes = [];
  const base = memoryBacking(map);
  const backing = { ...base, put: async (path, bytes) => { writes.push(path); return base.put(path, bytes); } };
  const bytes = await holo("loan.v6.holo");
  const visit = async () => {
    const h = await openHolospace({ base: root, fetchBytes: fromDisk, backing, locks: null });
    const opened = await h.open(bytes);
    const app = await h.app({ address: labelOf(bytes) });
    const container = await h.contain({ bytes, opened, space: app.space });
    const answer = await container.step(dec.decode(opened.vectors[0].request));
    assert.deepEqual(answer, [dec.decode(opened.vectors[0].response)]);
    await container.flush();
    return { opened, container };
  };
  const first = await visit();
  assert.ok(writes.includes(pathOf(first.opened.guest)), "the first visit keeps the guest");
  writes.length = 0;
  const second = await visit();
  assert.equal(second.container.id, first.container.id);
  assert.ok(!writes.includes(pathOf(first.opened.guest)), "the second visit does not write the guest again");
  assert.ok(!writes.some((path) => path.startsWith("blobs/") && !path.endsWith(".json") && map.get(path)?.length > 100_000), "nothing large is written again");
});

test("provisioning by a label the store does not hold is refused", async () => {
  const runtime = containerRuntime({ store: kappaStore(openStore(memoryBacking(), kernels)), engine: { instantiate: async () => ({}) } });
  await assert.rejects(runtime.provision({ code: `blake3:${"e".repeat(64)}` }), (error) => error.code === "runtime.absent");
});
