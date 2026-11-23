// A holospace as a container by Hologram's space contract: its canonical bytes held to vectors
// Hologram's own code produced, its attenuation rule, a Prism v6's Hologram identity, the six
// lifecycle cases of hologram-runtime that apply to a Prism holospace (HOLOGRAM-RUNTIME-CASES.md,
// from crates/hologram-runtime/tests/runtime.rs at b3f70f8), and the engine for a Prism guest.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { labelOf, memoryBacking, openStore } from "../store.mjs";
import { kappaStore } from "../kappa.mjs";
import { HOLOSPACE_LIMITS, admits, appKappa, appManifestBytes, bounded, capMemory, capabilities, capabilitySetBytes, capabilitySetOf, containerManifestBytes, containerManifestOf, containerRuntime, journalBytes, journalFrom, journalOf, prismEngine, snapshotBytes, snapshotOf } from "../hologram.mjs";
import { readObjects } from "../vendor/prism-code/src/uorc.mjs";
import { loadArchive } from "../vendor/prism-code/src/index.mjs";
import { bytes, json, kernels } from "./helpers.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const text = (value) => enc.encode(value);
const hex = (data) => Array.from(data, (byte) => byte.toString(16).padStart(2, "0")).join("");
const refuses = (code) => (error) => error.code === code;
const freshStore = (map = new Map()) => kappaStore(openStore(memoryBacking(map), kernels));
const root1 = labelOf(text("root-1"));
const root2 = labelOf(text("root-2"));

test("capability sets, a container manifest and snapshots are Hologram's bytes, byte for byte", async () => {
  const vectors = await json("./vectors/hologram-runtime-vectors.json");
  const container = { code: labelOf(text("<wasm>")), initialState: labelOf(text("INIT")), parameters: labelOf(text("params")) };
  const containerId = labelOf(containerManifestBytes(container));
  const first = snapshotBytes({ containerId, storageUsed: 0, state: text("INIT-EVENT") });
  const base = { memoryMaxBytes: 1 << 20, cpuTimePerEventMs: 100 };
  const made = [
    capabilitySetBytes(base),
    capabilitySetBytes({ ...base, storageQuotaBytes: 1000 }),
    capabilitySetBytes({ ...base, storageRoots: [root1], storageQuotaBytes: 1000 }),
    capabilitySetBytes({ ...base, storageRoots: [root1], storageQuotaBytes: 500 }),
    capabilitySetBytes({ ...base, storageRoots: [root1, root2], storageQuotaBytes: 500 }),
    capabilitySetBytes({ ...base, storageRoots: [root1], storageQuotaBytes: 500, fetchEndpoints: ["https://example.com:443/"] }),
    containerManifestBytes(container),
    first,
    snapshotBytes({ containerId, previous: labelOf(first), storageUsed: 7, state: text("INIT-EVENT-EVENT") }),
    capabilitySetBytes({}),
  ];
  assert.equal(vectors.cases.length, made.length);
  for (const [i, vector] of vectors.cases.entries()) {
    assert.equal(hex(made[i]), vector.hex, vector.name);
    assert.equal(made[i].length, vector.bytes, vector.name);
    assert.equal(labelOf(made[i]), vector.kappa, vector.name);
  }
  // And back: what was written is read as what was meant.
  assert.deepEqual(capabilitySetOf(made[5]), capabilities({ ...base, storageRoots: [root1], storageQuotaBytes: 500, fetchEndpoints: ["https://example.com:443/"] }));
  assert.deepEqual(containerManifestOf(made[6]), container);
  assert.deepEqual({ ...snapshotOf(made[8]), state: dec.decode(snapshotOf(made[8]).state) }, { containerId, previous: labelOf(first), storageUsed: 7n, state: "INIT-EVENT-EVENT" });
  // Planted: bytes of another kind, cut short, or with a count that is not its references, are refused.
  assert.throws(() => capabilitySetOf(made[6]), refuses("hologram.iri"));
  assert.throws(() => snapshotOf(made[8].slice(0, -3)), refuses("hologram.truncated"));
  const lying = made[2].slice(); lying[made[2].length - 41] = 2;
  assert.throws(() => capabilitySetOf(lying), refuses("hologram.malformed"));
});

test("a Prism holo v6 has one Hologram identity, from its manifest alone", async () => {
  const vectors = await json("./vectors/prism-v6-app-manifest-vectors.json");
  for (const [file, vector] of [["../fixtures/Calculator.v6.holo", vectors.cases[0]], ["../fixtures/loan.v6.holo", vectors.cases[1]]]) {
    const holo = await bytes(file);
    assert.equal(labelOf(holo), vector.holo.kappa, vector.name);
    const read = readObjects(holo);
    const manifest = (read.objects ?? read).map((object) => object.bytes ?? object.content ?? object).filter((data) => data[0] === 0x7b).map((data) => JSON.parse(dec.decode(data))).find((document) => Array.isArray(document.layers));
    assert.equal(hex(appManifestBytes(manifest)), vector.appManifest.hex, vector.name);
    assert.equal(appKappa(manifest), vector.appManifest.kappa, vector.name);
    // The shell opens the same file verified: one holo, the shell's verdict and Hologram's identity.
    const opened = await loadArchive(holo, { capabilities: null, capabilitySet: undefined, allowUnverified: false });
    assert.equal(opened.identities.verified, true, vector.name);
    // Planted: another guest, the same everything else, is another application.
    const other = structuredClone(manifest);
    other.layers[0].kappa = labelOf(text("another guest"));
    assert.notEqual(appKappa(other), vector.appManifest.kappa);
    assert.throws(() => appManifestBytes({ ...manifest, requires: "sha256:" + "0".repeat(64) }), refuses("hologram.manifest"));
    assert.throws(() => appManifestBytes({ ...manifest, layers: [{ ...manifest.layers[0], kind: "rootfs" }] }), refuses("hologram.manifest"));
  }
});

test("authority only narrows, and an unbounded child is never under a bounded parent", () => {
  const parent = { storageRoots: [root1], storageQuotaBytes: 1000, memoryMaxBytes: 1 << 20, cpuTimePerEventMs: 100, fetchEndpoints: ["https://example.com/api"] };
  assert.equal(admits(parent, { ...parent, storageQuotaBytes: 500 }), true);
  assert.equal(admits(parent, { ...parent, storageRoots: [] }), true);
  assert.equal(admits(parent, { ...parent, storageRoots: [root1, root2] }), false);
  assert.equal(admits(parent, { ...parent, storageQuotaBytes: 1001 }), false);
  assert.equal(admits(parent, { ...parent, storageQuotaBytes: 0 }), false, "0 is unbounded, not less");
  assert.equal(admits(parent, { ...parent, memoryMaxBytes: 0 }), false);
  assert.equal(admits({ ...parent, storageQuotaBytes: 0 }, { ...parent, storageQuotaBytes: 10 ** 12 }), true, "an unbounded parent admits any bound");
  assert.equal(admits(parent, { ...parent, fetchEndpoints: ["https://example.com/api/v1"] }), true);
  assert.equal(admits(parent, { ...parent, fetchEndpoints: ["https://example.com/apiary"] }), false, "a path is narrowed at a segment");
  assert.equal(admits(parent, { ...parent, fetchEndpoints: ["https://example.org/api"] }), false);
  assert.equal(admits(parent, { ...parent, fetchEndpoints: [] }), true);
  assert.equal(admits({ ...parent, fetchEndpoints: [] }, parent), false);
  assert.equal(admits(parent, { ...parent, priorityWeight: 2 }), false);
  assert.equal(admits(parent, { ...parent, publishChannels: [root2] }), false);
});

// Hologram's own tests run the lifecycle over a mock engine whose state is bytes and whose event appends.
const mockEngine = () => ({
  instantiate: async () => ({ state: new Uint8Array() }),
  init: async (instance, state) => { instance.state = state.slice(); },
  event: async (instance, event) => { instance.state = Uint8Array.from([...instance.state, ...event]); return instance.state.length; },
  state: async (instance) => instance.state.slice(),
  restore: async (instance, state) => { instance.state = state.slice(); },
});
const open = { memoryMaxBytes: 1 << 20, cpuTimePerEventMs: 100 };

test("case 1: spawn, suspend and resume keep state, and a snapshot names its container", async () => {
  const runtime = containerRuntime({ store: freshStore(), engine: mockEngine() });
  const id = await runtime.provision({ code: text("<wasm>"), initialState: text("INIT"), parameters: text("params") });
  const caps = await runtime.grant(open);
  const handle = await runtime.spawn(id, caps);
  assert.equal(runtime.info(handle).phase, "running");
  await runtime.event(handle, text("-EVENT"));
  const snapshot = await runtime.suspend(handle);
  assert.equal(runtime.info(handle).phase, "suspended");
  // The bytes are Hologram's: this is its own vector for exactly this container and state.
  assert.equal(id, "blake3:09b99a1afad41ddf14d75ada3e27eebb8cfafc4dd8c2030d6bdd667e0bc2e7e5");
  assert.equal(snapshot, "blake3:f90ea603112ed5c139f1a1b0c0f08121fa3b9d44a37584488e71caf8b43e7bb5");
  const resumed = await runtime.resume(snapshot, caps);
  assert.notEqual(resumed, handle);
  assert.equal(runtime.info(resumed).phase, "running");
  assert.equal(dec.decode(await runtime.stateOf(resumed)), "INIT-EVENT");
  await assert.rejects(runtime.event(handle, text("x")), refuses("runtime.phase"));
});

test("case 2: terminate removes the instance", async () => {
  const runtime = containerRuntime({ store: freshStore(), engine: mockEngine() });
  const handle = await runtime.spawn(await runtime.provision({ code: text("<wasm>") }), await runtime.grant(open));
  assert.deepEqual(runtime.list(), [handle]);
  runtime.terminate(handle);
  assert.deepEqual(runtime.list(), []);
  assert.equal(runtime.info(handle), null);
  assert.throws(() => runtime.terminate(handle), refuses("runtime.handle"));
});

test("case 3: a child cannot hold more than its parent", async () => {
  const runtime = containerRuntime({ store: freshStore(), engine: mockEngine() });
  const id = await runtime.provision({ code: text("<wasm>") });
  const parent = await runtime.spawn(id, await runtime.grant({ ...open, storageRoots: [root1], storageQuotaBytes: 1000 }));
  const child = await runtime.spawnChild(parent, id, await runtime.grant({ ...open, storageRoots: [root1], storageQuotaBytes: 500 }));
  assert.equal(runtime.info(child).phase, "running");
  await assert.rejects(runtime.spawnChild(parent, id, await runtime.grant({ ...open, storageRoots: [root1, root2], storageQuotaBytes: 500 })), refuses("runtime.containment"));
  await assert.rejects(runtime.spawnChild(parent, id, await runtime.grant({ ...open, storageRoots: [root1], storageQuotaBytes: 500, fetchEndpoints: ["https://example.com:443/"] })), refuses("runtime.containment"));
  assert.equal(runtime.list().length, 2);
});

test("case 4: revocation refuses what follows", async () => {
  const runtime = containerRuntime({ store: freshStore(), engine: mockEngine() });
  const id = await runtime.provision({ code: text("<wasm>") });
  const caps = await runtime.grant(open);
  const handle = await runtime.spawn(id, caps);
  await runtime.event(handle, text("accepted"));
  runtime.revoke(caps);
  await assert.rejects(runtime.event(handle, text("refused")), refuses("runtime.revoked"));
  await assert.rejects(runtime.spawn(id, caps), refuses("runtime.revoked"));
  assert.equal(dec.decode(await runtime.stateOf(handle)), "accepted");
});

test("case 5: revocation cascades through delegation, two hops", async () => {
  const runtime = containerRuntime({ store: freshStore(), engine: mockEngine() });
  const id = await runtime.provision({ code: text("<wasm>") });
  const shared = labelOf(text("shared-root"));
  const [a, b, c] = [await runtime.grant({ ...open, storageRoots: [shared], storageQuotaBytes: 1000 }), await runtime.grant({ ...open, storageRoots: [shared], storageQuotaBytes: 500 }), await runtime.grant({ ...open, storageRoots: [shared], storageQuotaBytes: 100 })];
  const first = await runtime.spawn(id, a);
  const second = await runtime.spawnChild(first, id, b);
  await runtime.spawnChild(second, id, c);
  runtime.revoke(a);
  await assert.rejects(runtime.event(first, text("x")), refuses("runtime.revoked"));
  await assert.rejects(runtime.spawn(id, b), refuses("runtime.revoked"));
  await assert.rejects(runtime.spawn(id, c), refuses("runtime.revoked"));
});

test("case 6: a snapshot resumes on another runtime, with nothing crossing but content", async () => {
  const [mapA, mapB] = [new Map(), new Map()];
  const storeA = freshStore(mapA);
  const a = containerRuntime({ store: storeA, engine: mockEngine() });
  const id = await a.provision({ code: text("<wasm>"), initialState: text("STATE") });
  const caps = await a.grant(open);
  const handle = await a.spawn(id, caps);
  await a.event(handle, text("+A"));
  const snapshot = await a.suspend(handle);
  // Every object A's store holds goes into a new store, by put. Nothing else is shared.
  const storeB = freshStore(mapB);
  for (const held of await storeA.iterate()) assert.equal(await storeB.put("blake3", await storeA.get(held)), held);
  const b = containerRuntime({ store: storeB, engine: mockEngine() });
  const resumed = await b.resume(snapshot, caps);
  assert.equal(b.info(resumed).id, id);
  assert.equal(dec.decode(await b.stateOf(resumed)), "STATE+A");
  // Planted: a store that does not hold the snapshot cannot resume it.
  await assert.rejects(containerRuntime({ store: freshStore(), engine: mockEngine() }).resume(snapshot, caps), refuses("runtime.absent"));
});

// A Prism guest, taken from a holo as published.
async function guestOf(file) {
  const holo = await bytes(file);
  const read = readObjects(holo);
  const guest = (read.objects ?? read).map((object) => object.bytes ?? object.content ?? object).find((data) => data[0] === 0 && data[1] === 0x61 && data[2] === 0x73 && data[3] === 0x6d);
  const opened = await loadArchive(holo, { capabilities: null, capabilitySet: undefined, allowUnverified: false });
  return { guest, vectors: opened.vectors };
}

test("a Prism guest runs as a container on the host's own engine: its vectors answer, and its state is its journal", async () => {
  const { guest, vectors } = await guestOf("../fixtures/loan.v6.holo");
  const [mapA, mapB] = [new Map(), new Map()];
  const storeA = freshStore(mapA);
  const engine = prismEngine({ journal: "suspend" });
  const runtime = containerRuntime({ store: storeA, engine });
  const id = await runtime.provision({ code: guest });
  // The app's own capability set leaves every budget unbounded; the holospace bounds it.
  const caps = await runtime.grant(bounded({}));
  const handle = await runtime.spawn(id, caps);
  for (const vector of vectors) assert.deepEqual(await runtime.event(handle, vector.request), vector.response);
  assert.equal(vectors.length, 27);
  const snapshot = await runtime.suspend(handle);
  // The state is the κ of one journal object, and that object holds all 27 steps, bytes and all.
  const state = await runtime.stateOf(handle);
  assert.match(dec.decode(state), /^blake3:[0-9a-f]{64}$/);
  const journal = await journalFrom(storeA, state);
  assert.equal(journal.length, 27);
  assert.deepEqual(journal[0].labels, [labelOf(vectors[0].request), labelOf(vectors[0].response)]);
  assert.deepEqual([journal[3].request, journal[3].answer], [vectors[3].request, vectors[3].response]);
  assert.equal(journalOf(await storeA.get(dec.decode(state))).previous, null);
  // It resumes in another runtime from the snapshot's label alone, with the same history, and goes on.
  const storeB = freshStore(mapB);
  for (const held of await storeA.iterate()) await storeB.put("blake3", await storeA.get(held));
  const other = containerRuntime({ store: storeB, engine: prismEngine({ journal: "suspend" }) });
  const resumed = await other.resume(snapshot, caps);
  assert.deepEqual(await other.stateOf(resumed), state);
  assert.deepEqual(await other.event(resumed, vectors[0].request), vectors[0].response);
  // The step since is a second object that names the first: 28 steps, read back through the chain.
  const later = await other.stateOf(resumed);
  assert.equal(journalOf(await storeB.get(dec.decode(later))).previous, dec.decode(state));
  assert.deepEqual((await journalFrom(storeB, later)).map((step) => step.labels), [...journal.map((step) => step.labels), [labelOf(vectors[0].request), labelOf(vectors[0].response)]]);
  // What is not a Prism guest is not run.
  await assert.rejects(runtime.spawn(await runtime.provision({ code: text("not wasm") }), caps), refuses("engine.module"));
});

// A guest that asks for 100 more pages of memory and answers one byte if it was refused, two if it was given.
const GREEDY = Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  1, 12, 2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e,
  3, 3, 2, 0, 1,
  5, 3, 1, 0, 1,
  7, 34, 3, 6, ...enc.encode("memory"), 2, 0, 10, ...enc.encode("holo_alloc"), 0, 0, 8, ...enc.encode("holo_run"), 0, 1,
  10, 25, 2, 4, 0, 0x41, 0, 0x0b, 18, 0, 0x41, 0xe4, 0, 0x40, 0, 0x41, 0x7f, 0x46, 4, 0x7e, 0x42, 1, 5, 0x42, 2, 0x0b, 0x0b]);

test("the memory a holospace grants is the most a guest can have: the limit is the engine's, not a request", async () => {
  const run = async (grant) => {
    const runtime = containerRuntime({ store: freshStore(), engine: prismEngine() });
    return (await runtime.event(await runtime.spawn(await runtime.provision({ code: GREEDY }), await runtime.grant(grant)), text("x"))).length;
  };
  // 101 pages are 6.6 MiB: given under the holospace's 64 MiB, refused under 2 MiB, and given when nothing bounds it.
  assert.equal(await run(bounded({})), 2);
  assert.equal(await run(bounded({ memoryMaxBytes: 2 * 1024 * 1024 })), 1);
  assert.equal(await run({}), 2, "unbounded, as Hologram reads a budget of 0: the guest grows as it likes");
  // The module is the same but for its stated maximum.
  const capped = capMemory(GREEDY, 2 * 1024 * 1024);
  assert.equal(capped.length, GREEDY.length + 1);
  assert.deepEqual([...capped.subarray(27, 33)], [5, 4, 1, 1, 1, 32]);
  // A guest that starts with more than is granted is not started.
  const { guest } = await guestOf("../fixtures/Calculator.v6.holo");
  const runtime = containerRuntime({ store: freshStore(), engine: prismEngine() });
  await assert.rejects(runtime.spawn(await runtime.provision({ code: guest }), await runtime.grant(bounded({ memoryMaxBytes: 16 * 65536 }))), refuses("engine.memory"));
  await runtime.spawn(await runtime.provision({ code: guest }), await runtime.grant(bounded({})));
});

// Two guests written out by hand: holo_alloc answers 1024; holo_run is the body given.
const handGuest = (run) => {
  const str = (value) => [value.length, ...text(value)];
  const section = (id, body) => [id, body.length, ...body];
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, [2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e]), ...section(3, [2, 0, 1]), ...section(5, [1, 0, 1]),
    ...section(7, [3, ...str("memory"), 2, 0, ...str("holo_alloc"), 0, 0, ...str("holo_run"), 0, 1]), ...section(10, [2, 5, 0, 0x41, 0x80, 0x08, 0x0b, run.length + 2, 0, ...run, 0x0b])]);
};
const SPIN = handGuest([0x03, 0x40, 0x0c, 0x00, 0x0b, 0x42, 0x00]); // loop: never answers
const ECHO = handGuest([0x20, 0x00, 0xad, 0x42, 0x20, 0x86, 0x20, 0x01, 0xad, 0x84]); // answers its request

test("the time a holospace grants one request is the most it runs: a guest that does not answer is stopped, and the container goes on", async () => {
  const store = freshStore();
  const runtime = containerRuntime({ store, engine: prismEngine() });
  const caps = await runtime.grant(bounded({ cpuTimePerEventMs: 150 }));
  const spinning = await runtime.spawn(await runtime.provision({ code: SPIN }), caps);
  const started = performance.now();
  await assert.rejects(runtime.event(spinning, text("x")), (error) => error.code === "engine.time" && error.limitMs === 150);
  const took = performance.now() - started;
  assert.ok(took >= 140 && took < 3000, `stopped after ${took} ms`);
  // Nothing of the request is in the journal, and the container is still running: the next request is its own.
  assert.equal((await runtime.stateOf(spinning)).length, 0);
  assert.equal(runtime.info(spinning).phase, "running");
  await assert.rejects(runtime.event(spinning, text("y")), refuses("engine.time"));
  // A guest that answers is not touched by another's limit, and keeps its worker across requests.
  const echo = await runtime.spawn(await runtime.provision({ code: ECHO }), caps);
  for (const word of ["one", "two", "three"]) assert.equal(dec.decode(await runtime.event(echo, text(word))), word);
  assert.equal((await journalFrom(store, await runtime.stateOf(echo))).length, 3);
  // Requests sent together are answered in the order they came, each timed from its own start.
  assert.deepEqual((await Promise.all(["a", "b", "c", "d"].map((word) => runtime.event(echo, text(word))))).map((answer) => dec.decode(answer)), ["a", "b", "c", "d"]);
  // A request behind one that is stopped is still answered: by a new worker.
  const mixed = await runtime.spawn(await runtime.provision({ code: SPIN }), caps);
  const [first, second] = await Promise.allSettled([runtime.event(mixed, text("1")), runtime.event(echo, text("after"))]);
  assert.deepEqual([first.reason?.code, dec.decode(second.value)], ["engine.time", "after"]);
  // The holospace's own limit is what an app that asks for nothing gets.
  assert.equal(bounded({}).cpuTimePerEventMs, 2000n);
  for (const handle of [spinning, echo, mixed]) await runtime.terminate(handle);
});

test("a snapshot carries what the container's own storage holds when it is suspended", async () => {
  const store = freshStore();
  const runtime = containerRuntime({ store, engine: prismEngine() });
  const caps = await runtime.grant(bounded({}));
  const id = await runtime.provision({ code: ECHO });
  let held = 0n;
  const storage = { used: async () => held };
  const handle = await runtime.spawn(id, caps, { storage });
  held = 4096n;
  const snapshot = await runtime.suspend(handle);
  assert.equal(snapshotOf(await store.get(snapshot)).storageUsed, 4096n);
  // Resumed with no storage named, the figure is the snapshot's; with one, it is read again at the next suspend.
  const plain = await runtime.resume(snapshot, caps);
  assert.equal(runtime.info(plain).storageUsed, 4096n);
  held = 10n;
  const again = await runtime.resume(snapshot, caps, { storage });
  assert.equal(snapshotOf(await store.get(await runtime.suspend(again))).storageUsed, 10n);
  await runtime.terminate(plain);
});

test("a holospace's limits bound what an app asks for: less is kept, more is cut, nothing is unbounded", () => {
  assert.deepEqual(HOLOSPACE_LIMITS, { memoryMaxBytes: 67108864n, cpuTimePerEventMs: 2000n, storageQuotaBytes: 67108864n });
  const all = bounded({});
  assert.deepEqual([all.memoryMaxBytes, all.cpuTimePerEventMs, all.storageQuotaBytes], [67108864n, 2000n, 67108864n]);
  const less = bounded({ memoryMaxBytes: 1 << 20, cpuTimePerEventMs: 50, storageQuotaBytes: 4096 });
  assert.deepEqual([less.memoryMaxBytes, less.cpuTimePerEventMs, less.storageQuotaBytes], [1048576n, 50n, 4096n]);
  const more = bounded({ memoryMaxBytes: 2 ** 32, cpuTimePerEventMs: 60000, storageQuotaBytes: 2 ** 40, storageRoots: [root1] });
  assert.deepEqual([more.memoryMaxBytes, more.cpuTimePerEventMs, more.storageQuotaBytes, more.storageRoots], [67108864n, 2000n, 67108864n, [root1]]);
  // What a holospace grants admits what it bounds, and never the app's own unbounded set.
  assert.equal(admits(bounded({}), less), true);
  assert.equal(admits(bounded({}), {}), false);
  // The bounded set is a capability set like any other: it has its own bytes and label.
  assert.equal(capabilitySetBytes(bounded({})).length, 104);
});

test("with the journal saved at suspend, a Prism guest's steps reach the store when it is suspended, not before: a request costs no write, and a lost tab loses steps, never a state", async () => {
  const { guest, vectors } = await guestOf("../fixtures/loan.v6.holo");
  const map = new Map();
  const store = freshStore(map);
  const engine = prismEngine({ journal: "suspend" });
  const runtime = containerRuntime({ store, engine });
  const id = await runtime.provision({ code: guest });
  const caps = await runtime.grant(bounded({}));
  const handle = await runtime.spawn(id, caps);
  const held = await store.count();
  // Requests are answered and nothing is written.
  for (const vector of vectors.slice(0, 5)) assert.deepEqual(await runtime.event(handle, vector.request), vector.response);
  assert.equal(await store.count(), held);
  assert.equal(await store.contains(labelOf(vectors[0].request)), false);
  // Suspend: two writes whatever the number of steps, the journal object and the snapshot.
  const first = await runtime.suspend(handle);
  assert.equal(await store.count(), held + 2);
  assert.deepEqual((await journalFrom(store, snapshotOf(await store.get(first)).state)).map((step) => [step.request, step.answer]), vectors.slice(0, 5).map((vector) => [vector.request, vector.response]));
  // It goes on from the snapshot; three more steps, and then the tab is gone before any suspend.
  const second = await runtime.resume(first, caps);
  for (const vector of vectors.slice(5, 8)) await runtime.event(second, vector.request);
  const afterCrash = containerRuntime({ store: freshStore(map), engine: prismEngine({ journal: "suspend" }) });
  const back = await afterCrash.resume(first, caps);
  // What is there is the history as of the last suspend: five steps, each of them whole. The three are gone.
  assert.equal((await journalFrom(store, await afterCrash.stateOf(back))).length, 5);
  // And the app answers as before: its answers never depended on the journal.
  assert.deepEqual(await afterCrash.event(back, vectors[7].request), vectors[7].response);
  // A second suspend names the first as its previous snapshot: the chain of suspends is content too.
  const next = await afterCrash.suspend(back);
  assert.equal(snapshotOf(await store.get(next)).previous, first);
});

test("the journal object is canonical bytes: held to a vector, read back, and refused when it is not what it says", async () => {
  const vector = JSON.parse(await readFile(new URL("./vectors/prism-journal-vectors.json", import.meta.url), "utf8"));
  const unhex = (value) => Uint8Array.from(value.match(/../g) ?? [], (pair) => parseInt(pair, 16));
  for (const entry of vector.cases) {
    const steps = entry.steps.map((step) => ({ request: unhex(step.request_hex), answer: unhex(step.answer_hex) }));
    const made = journalBytes({ containerId: entry.container_id, previous: entry.previous, steps });
    assert.equal(hex(made), entry.bytes_hex, entry.name);
    assert.equal(labelOf(made), entry.kappa, entry.name);
    assert.deepEqual(journalOf(made), { containerId: entry.container_id, previous: entry.previous, steps }, entry.name);
  }
  const one = journalBytes({ containerId: root1, steps: [{ request: text("ask"), answer: text("answer") }] });
  assert.throws(() => journalBytes({ containerId: root1, steps: [] }), refuses("hologram.journal"));
  assert.throws(() => journalBytes({ steps: [{ request: text("ask"), answer: text("answer") }] }), refuses("hologram.label"), "a journal with no container is not written");
  assert.throws(() => journalOf(one.slice(0, -1)), refuses("hologram.truncated"));
  const other = one.slice();
  other[one.length - 25] = 2; // the version: the first of the payload's 25 bytes
  assert.throws(() => journalOf(other), refuses("hologram.journal"));
  // A state that is neither nothing nor a label, and a chain whose object the store lacks.
  const store = freshStore();
  assert.deepEqual(await journalFrom(store, new Uint8Array()), []);
  await assert.rejects(journalFrom(store, text("not a label")), refuses("engine.state"));
  await assert.rejects(journalFrom(store, text(labelOf(one))), refuses("runtime.absent"));
});

test("by default a step is saved right after its answer: the answer does not wait, saved means the store answered, and a lost tab is recovered from what was saved", async () => {
  const { guest, vectors } = await guestOf("../fixtures/loan.v6.holo");
  const map = new Map();
  const inner = freshStore(map);
  // A store whose writes can be held back, to see what is true while one is under way.
  let gate = Promise.resolve();
  let fail = false;
  const store = { ...inner, put: async (axis, bytes) => { await gate; if (fail) throw Object.assign(new Error("the disk is full"), { code: "store.full" }); return inner.put(axis, bytes); } };
  const remembered = new Map();
  const names = { get: async (name) => remembered.get(name) ?? null, set: async (name, value) => { remembered.set(name, value); } };
  const runtime = containerRuntime({ store, engine: prismEngine(), names });
  const id = await runtime.provision({ code: guest });
  const caps = await runtime.grant(bounded({}));
  const handle = await runtime.spawn(id, caps, { name: "space-1" });
  // Writes are held: three requests are answered all the same, and none is called saved.
  let open;
  gate = new Promise((resolve) => { open = resolve; });
  for (const vector of vectors.slice(0, 3)) assert.deepEqual(await runtime.event(handle, vector.request), vector.response);
  assert.deepEqual(runtime.saved(handle), { steps: 3, saved: 0, failed: null });
  assert.equal(remembered.has("space-1"), false);
  // Released: the first step went alone, the two answered meanwhile went together, in order.
  open();
  await runtime.flush(handle);
  assert.deepEqual(runtime.saved(handle), { steps: 3, saved: 3, failed: null });
  const head = remembered.get("space-1");
  const newest = journalOf(await inner.get(head));
  assert.equal(newest.steps.length, 2);
  assert.equal(journalOf(await inner.get(newest.previous)).steps.length, 1);
  assert.deepEqual((await journalFrom(inner, text(head))).map((step) => step.request), vectors.slice(0, 3).map((vector) => vector.request));
  // A write that fails: the answer is still given, the step is not called saved, and the failure is said.
  fail = true;
  assert.deepEqual(await runtime.event(handle, vectors[3].request), vectors[3].response);
  await assert.rejects(runtime.flush(handle), refuses("store.full"));
  assert.deepEqual([runtime.saved(handle).steps, runtime.saved(handle).saved, runtime.saved(handle).failed?.code], [4, 3, "store.full"]);
  await assert.rejects(runtime.suspend(handle), refuses("store.full"));
  assert.equal(runtime.info(handle).phase, "running", "a container that could not be saved is not called suspended");
  // The store works again: the next write takes the waiting step with it, in order.
  fail = false;
  assert.deepEqual(await runtime.event(handle, vectors[4].request), vectors[4].response);
  await runtime.flush(handle);
  assert.deepEqual(runtime.saved(handle), { steps: 5, saved: 5, failed: null });
  // One more step is answered and the tab is gone before its write: held back and never released.
  gate = new Promise(() => {});
  assert.deepEqual(await runtime.event(handle, vectors[5].request), vectors[5].response);
  // Another tab, the same store: recovered by name with the five saved steps, each whole, and it goes on.
  const after = containerRuntime({ store: freshStore(map), engine: prismEngine(), names });
  const back = await after.recover("space-1", id, caps);
  assert.deepEqual((await journalFrom(inner, await after.stateOf(back))).map((step) => step.request), vectors.slice(0, 5).map((vector) => vector.request));
  assert.deepEqual(after.saved(back), { steps: 5, saved: 5, failed: null });
  assert.deepEqual(await after.event(back, vectors[5].request), vectors[5].response);
  const snapshot = await after.suspend(back);
  assert.equal((await journalFrom(inner, snapshotOf(await inner.get(snapshot)).state)).length, 6);
  // Planted: another app's container asks for this one's saved steps, by name and by snapshot. Both are refused, and nothing starts.
  const otherId = await after.provision({ code: ECHO });
  assert.notEqual(otherId, id);
  const running = after.list().length;
  await assert.rejects(after.recover("space-1", otherId, caps), refuses("engine.container"));
  assert.equal(after.list().length, running);
  // A snapshot names its own container, so resume cannot be pointed at another; a snapshot forged to name B over A's journal is refused the same way.
  const forged = await inner.put("blake3", snapshotBytes({ containerId: otherId, state: snapshotOf(await inner.get(snapshot)).state }));
  await assert.rejects(after.resume(forged, caps), refuses("engine.container"));
  // And a chain with one foreign object in the middle of it: B's own newest object, naming A's as the one before.
  const mixed = await inner.put("blake3", journalBytes({ containerId: otherId, previous: remembered.get("space-1"), steps: [{ request: text("x"), answer: text("x") }] }));
  await assert.rejects(journalFrom(inner, text(mixed), { containerId: otherId }), refuses("engine.container"));
  // Nothing saved under a name is said so, and a runtime with no names recovers nothing.
  await assert.rejects(after.recover("space-2", id, caps), refuses("runtime.absent"));
  await assert.rejects(containerRuntime({ store: freshStore(map), engine: prismEngine() }).recover("space-1", id, caps), refuses("runtime.absent"));
  assert.throws(() => prismEngine({ journal: "sometimes" }), refuses("engine.journal"));
});
