// The body against the kernels: what the shell does with an app, and with
// bytes fetched by name, is what the launch verdict and admission kernels say.
import assert from "node:assert/strict";
import test from "node:test";
import { fetchByName, inspect, nameOf, openApp } from "../open.mjs";
import { SPECS, bytes, everyRequest, json, kernels, reference } from "./helpers.mjs";

const FIXTURES = ["../fixtures/Calculator.holo", "../fixtures/capability-gate.holo"];
const enc = new TextEncoder();
const dec = new TextDecoder();

test("for every combination of facts, the shell hands out an app exactly when the kernel says verified", async () => {
  const spec = await json(SPECS.launchVerdict);
  const expect = reference(spec);
  const stub = { name: "stub", vectors: [], dispatch: async () => enc.encode("ran") };
  for (const facts of everyRequest(spec)) {
    const opened = await openApp(new Uint8Array(), kernels, { inspector: async () => ({ facts, app: stub, replay: null, error: null }) });
    assert.equal(opened.verdict, expect(facts), JSON.stringify(facts));
    assert.equal(opened.dispatch !== null, opened.verdict === "verified", JSON.stringify(facts));
    assert.equal(opened.verdict === "verified", /^intact match consistent passed (absent|valid)$/.test(Object.values(facts).join(" ")));
  }
});

for (const fixture of FIXTURES) {
  test(`${fixture}: opens verified, answers its own vectors, and is blocked after any single-byte change`, async () => {
    const good = await bytes(fixture);
    const opened = await openApp(good, kernels);
    assert.equal(opened.verdict, "verified");
    assert.deepEqual(opened.facts, { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "absent" });
    assert.ok(opened.replay.total > 0 && opened.replay.passed === opened.replay.total);
    for (const vector of opened.vectors.slice(0, 5)) {
      assert.equal(dec.decode(await opened.dispatch(vector.request)), dec.decode(vector.response));
    }
    // One byte flipped, at 64 places spread over the file, and at both ends.
    const places = [0, 1, good.length - 1, good.length - 2, ...Array.from({ length: 60 }, (_, i) => Math.floor(((i + 1) * good.length) / 61))];
    for (const place of places) {
      const altered = good.slice();
      altered[place] ^= 1;
      const blocked = await openApp(altered, kernels);
      assert.equal(blocked.verdict, "blocked", `byte ${place}`);
      assert.equal(blocked.dispatch, null, `byte ${place}`);
      assert.equal(blocked.facts.vectors, "skipped", `byte ${place}: an altered app must not be run, even to replay it`);
    }
  });
}

test("bytes that are not a holo are blocked and never run", async () => {
  for (const junk of [new Uint8Array(), enc.encode("not an archive"), new Uint8Array(4096)]) {
    const opened = await openApp(junk, kernels);
    assert.equal(opened.verdict, "blocked");
    assert.equal(opened.dispatch, null);
  }
});

test("a holo with no acceptance vectors is not shown as verified", async () => {
  const real = await inspect(await bytes(FIXTURES[0]));
  const noVectors = async () => ({ ...real, facts: { ...real.facts, vectors: "skipped" } });
  const opened = await openApp(new Uint8Array(), kernels, { inspector: noVectors });
  assert.equal(opened.verdict, "blocked");
  assert.equal(opened.dispatch, null);
});

test("fetching by name does what the admission kernel says, for every case", async () => {
  const good = await bytes(FIXTURES[0]);
  const bad = good.slice();
  bad[100] ^= 1;
  const store = { good, bad };
  const fetchBytes = async (source) => store[source] ?? Promise.reject(new Error("unreachable"));
  const blake = await nameOf(good, "blake3");
  const sha = await nameOf(good, "sha256");

  const accepted = await fetchByName(blake, ["good"], kernels, { fetchBytes });
  assert.deepEqual([accepted.key, accepted.checked, accepted.bytes], [blake, null, good]);

  // A SHA-256 name at the import boundary: stored under BLAKE3, the SHA-256 kept as a checked field.
  const rekeyed = await fetchByName(sha, ["good"], kernels, { fetchBytes });
  assert.deepEqual([rekeyed.key, rekeyed.checked], [blake, sha]);
  // The same name during normal running is not re-keyed.
  await assert.rejects(fetchByName(sha, ["good"], kernels, { stage: "runtime", fetchBytes }), { code: "admission.rejected" });

  const retried = await fetchByName(blake, ["bad", "missing", "good"], kernels, { fetchBytes });
  assert.deepEqual(retried.trail.map((t) => t.answer), ["retry", "unreachable", "accept"]);
  assert.deepEqual(retried.bytes, good);

  await assert.rejects(fetchByName(blake, ["bad"], kernels, { fetchBytes }), { code: "admission.rejected" });
  await assert.rejects(fetchByName(blake, ["bad", "bad"], kernels, { fetchBytes }), { code: "admission.rejected" });
  await assert.rejects(fetchByName(blake, ["missing"], kernels, { fetchBytes }), { code: "admission.unavailable" });
  await assert.rejects(fetchByName("md5:abc", ["good"], kernels, { fetchBytes }), { code: "admission.name" });
});

test("bytes that differ from the requested name are never returned, whatever the sources", async () => {
  const good = await bytes(FIXTURES[0]);
  const name = await nameOf(good, "blake3");
  for (const stage of ["import", "runtime"]) {
    for (let n = 1; n <= 3; n++) {
      const sources = Array.from({ length: n }, (_, i) => `bad${i}`);
      const fetchBytes = async (source) => { const b = good.slice(); b[Number(source.slice(3)) + 7] ^= 1; return b; };
      await assert.rejects(fetchByName(name, sources, kernels, { stage, fetchBytes }), { code: "admission.rejected" });
    }
  }
});

// A browser replays an app's vectors in a worker that is ended afterwards (hologram.mjs, replayInWorker), so the
// instance every vector makes is given back at once. The worker's count must be the one a replay here gives.
test("a replay in a worker of its own gives the counts a replay here gives, and a replay that fails blocks the app", async () => {
  const { replayInWorker } = await import("../hologram.mjs");
  for (const holo of ["../fixtures/Calculator.holo", "../fixtures/Calculator.v6.holo", "../fixtures/capability-gate.holo"]) {
    const holoBytes = await bytes(holo);
    const here = await inspect(holoBytes, { replayer: null });
    const there = await inspect(holoBytes, { replayer: replayInWorker });
    assert.deepEqual([there.facts.vectors, there.replay, there.failedVectors], [here.facts.vectors, here.replay, here.failedVectors], holo);
    // Which vectors failed is said by index from either side (diagnostics.mjs places them): none here.
    assert.deepEqual(there.failedVectors, []);
    assert.ok(here.replay.total > 0, `${holo} carries vectors`);
  }
  // A replayer that finds a failing vector, or that cannot run, leaves the vectors fact "failed", and the kernel blocks.
  const calculator = await bytes("../fixtures/Calculator.holo");
  for (const replayer of [async () => ({ total: 22, passed: 21, failed: 1 }), async () => { throw Object.assign(new Error("gone"), { code: "engine.trap" }); }]) {
    const opened = await openApp(calculator, kernels, { replayer });
    assert.deepEqual([opened.facts.vectors, opened.verdict, opened.dispatch], ["failed", "blocked", null]);
  }
});

test("a replay whose worker cannot start is made on this thread, not taken as a failed vector", async () => {
  const calculator = await bytes("../fixtures/Calculator.holo");
  const here = await inspect(calculator, { replayer: null });
  const unstarted = await inspect(calculator, { replayer: async () => { throw Object.assign(new Error("no worker"), { code: "engine.setup" }); } });
  assert.deepEqual([unstarted.facts.vectors, unstarted.replay], [here.facts.vectors, here.replay]);
});
