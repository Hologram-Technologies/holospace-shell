// A holospace as a container by Hologram's space contract: its canonical bytes held to vectors
// Hologram's own code produced, its attenuation rule, a Prism v6's Hologram identity, the six
// lifecycle cases of hologram-runtime that apply to a Prism holospace (HOLOGRAM-RUNTIME-CASES.md,
// from crates/hologram-runtime/tests/runtime.rs at b3f70f8), and the engine for a Prism guest.
import assert from "node:assert/strict";
import test from "node:test";
import { labelOf, memoryBacking, openStore } from "../store.mjs";
import { kappaStore } from "../kappa.mjs";
import { HOLOSPACE_LIMITS, admits, appKappa, appManifestBytes, bounded, capMemory, capabilities, capabilitySetBytes, capabilitySetOf, containerManifestBytes, containerManifestOf, containerRuntime, prismEngine, snapshotBytes, snapshotOf } from "../hologram.mjs";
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
  const engine = prismEngine();
  const runtime = containerRuntime({ store: storeA, engine });
  const id = await runtime.provision({ code: guest });
  // The app's own capability set leaves every budget unbounded; the holospace bounds it.
  const caps = await runtime.grant(bounded({}));
  const handle = await runtime.spawn(id, caps);
  for (const vector of vectors) assert.deepEqual(await runtime.event(handle, vector.request), vector.response);
  assert.equal(vectors.length, 27);
  const snapshot = await runtime.suspend(handle);
  // The journal is the state: one request label and one answer label a step, 142 bytes.
  const journal = dec.decode(await runtime.stateOf(handle));
  assert.equal(journal.length, 27 * 142);
  assert.equal(journal.slice(0, 71), labelOf(vectors[0].request));
  assert.equal(journal.slice(71, 142), labelOf(vectors[0].response));
  // It resumes in another runtime from the snapshot's label alone, with the same history, and goes on.
  const storeB = freshStore(mapB);
  for (const held of await storeA.iterate()) await storeB.put("blake3", await storeA.get(held));
  const other = containerRuntime({ store: storeB, engine: prismEngine() });
  const resumed = await other.resume(snapshot, caps);
  assert.equal(dec.decode(await other.stateOf(resumed)), journal);
  assert.deepEqual(await other.event(resumed, vectors[0].request), vectors[0].response);
  assert.equal(dec.decode(await other.stateOf(resumed)).length, 28 * 142);
  // Every request and answer of the journal is content in the store, by its label.
  assert.deepEqual(await storeB.get(labelOf(vectors[3].response)), vectors[3].response);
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

test("a Prism guest's steps reach the store when it is suspended, not before: a request costs no write, and a lost tab loses steps, never a state", async () => {
  const { guest, vectors } = await guestOf("../fixtures/loan.v6.holo");
  const map = new Map();
  const store = freshStore(map);
  const engine = prismEngine();
  const runtime = containerRuntime({ store, engine });
  const id = await runtime.provision({ code: guest });
  const caps = await runtime.grant(bounded({}));
  const handle = await runtime.spawn(id, caps);
  const held = await store.count();
  // Requests are answered and nothing is written.
  for (const vector of vectors.slice(0, 5)) assert.deepEqual(await runtime.event(handle, vector.request), vector.response);
  assert.equal(await store.count(), held);
  assert.equal(await store.contains(labelOf(vectors[0].request)), false);
  // Suspend: every request and answer the journal names is content now, and so is the snapshot.
  const first = await runtime.suspend(handle);
  for (const vector of vectors.slice(0, 5)) { assert.deepEqual(await store.get(labelOf(vector.request)), vector.request); assert.deepEqual(await store.get(labelOf(vector.response)), vector.response); }
  assert.ok((await store.count()) > held);
  // It goes on from the snapshot; three more steps, and then the tab is gone before any suspend.
  const second = await runtime.resume(first, caps);
  for (const vector of vectors.slice(5, 8)) await runtime.event(second, vector.request);
  const afterCrash = containerRuntime({ store: freshStore(map), engine: prismEngine() });
  const back = await afterCrash.resume(first, caps);
  // What is there is the history as of the last suspend: five steps, each of them whole. The three are gone.
  assert.equal(dec.decode(await afterCrash.stateOf(back)).length, 5 * 142);
  assert.equal(await store.contains(labelOf(vectors[7].request)) && !vectors.slice(0, 5).some((vector) => labelOf(vector.request) === labelOf(vectors[7].request)), false);
  // And the app answers as before: its answers never depended on the journal.
  assert.deepEqual(await afterCrash.event(back, vectors[7].request), vectors[7].response);
  // A second suspend names the first as its previous snapshot: the chain of suspends is content too.
  const next = await afterCrash.suspend(back);
  assert.equal(snapshotOf(await store.get(next)).previous, first);
});
