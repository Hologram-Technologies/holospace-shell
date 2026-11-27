// Formats beyond the registry's: what the shell does with each kind of archive.
import assert from "node:assert/strict";
import test from "node:test";
import { buildOf, kindOf, openApp } from "../open.mjs";
import { bytes, kernels } from "./helpers.mjs";
import { readObjects, writeObjects } from "../vendor/prism-code/src/uorc.mjs";
import { upgradeToV6 } from "../vendor/prism-code/src/archive.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();

for (const [fixture, name] of [["../fixtures/Calculator.v5.holo", "Calculator"], ["../fixtures/PaymentApproval.v5.holo", "Payment approval"]]) {
  test(`${fixture}: a holo v5 opens verified, answers, carries a View, and is blocked after any single-byte change`, async () => {
    const good = await bytes(fixture);
    assert.equal(kindOf(good), "prism-v5");
    const opened = await openApp(good, kernels);
    assert.equal(opened.verdict, "verified");
    assert.equal(opened.format, 5);
    assert.equal(opened.error, null);
    assert.ok(opened.replay.total > 0 && opened.replay.passed === opened.replay.total);
    assert.ok(opened.view && opened.view.files.has(opened.view.entry));
    for (const vector of opened.vectors.slice(0, 5)) assert.equal(dec.decode(await opened.dispatch(vector.request)), dec.decode(vector.response));
    const places = [0, 5, 6, good.length - 1, ...Array.from({ length: 40 }, (_, i) => Math.floor(((i + 1) * good.length) / 41))];
    for (const place of places) {
      const altered = good.slice();
      altered[place] ^= 1;
      const blocked = await openApp(altered, kernels);
      assert.equal(blocked.verdict, "blocked", `byte ${place}`);
      assert.equal(blocked.dispatch, null, `byte ${place}`);
    }
  });
}

test("the same app as v4 and as v5 gives the same answers", async () => {
  const v4 = await openApp(await bytes("../fixtures/Calculator.holo"), kernels);
  const v5 = await openApp(await bytes("../fixtures/Calculator.v5.holo"), kernels);
  assert.equal(kindOf(await bytes("../fixtures/Calculator.holo")), "prism-v4");
  assert.deepEqual([v4.format, v5.format], [4, 5]);
  for (const vector of v4.vectors) assert.equal(dec.decode(await v5.dispatch(vector.request)), dec.decode(vector.response));
});

test("a Hologram archive is named as one and never opened", async () => {
  // The shape of a published "holo-game": a JSON record that carries a ROM. Made here; none is kept in this repository.
  const game = enc.encode(JSON.stringify({ format: "holo-game", v: 1, title: "A test ROM", system: "gb", rom: "AAAA" }));
  assert.equal(kindOf(game), "hologram");
  const opened = await openApp(game, kernels);
  assert.equal(opened.verdict, "blocked");
  assert.equal(opened.error, "format.hologram");
  assert.equal(opened.dispatch, null);
  assert.equal(opened.view, null);
});

test("a stateful app is handed out as a session and never as a single dispatch", async () => {
  const stub = { name: "stateful", vectors: [], sessions: [], world: { session: true, contract: "hologram:guest/core-wasm@2" }, dispatch: async () => enc.encode("ran"), open: async () => ({}), view: { files: [] } };
  const facts = { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "absent" };
  const opened = await openApp(enc.encode("HOLO"), kernels, { inspector: async () => ({ facts, app: stub, replay: { total: 1, passed: 1 }, error: null }) });
  assert.deepEqual([opened.verdict, opened.stateful, opened.error, opened.dispatch, opened.view], ["verified", true, null, null, null]);
  assert.equal(typeof opened.open, "function");
  const blocked = await openApp(enc.encode("HOLO"), kernels, { inspector: async () => ({ facts: { ...facts, vectors: "failed" }, app: stub, replay: null, error: null }) });
  assert.deepEqual([blocked.verdict, blocked.open, blocked.dispatch], ["blocked", null, null]);
});

test("bytes of no known kind are unknown, and blocked", async () => {
  for (const junk of [new Uint8Array(), enc.encode("PK\u0003\u0004"), enc.encode('{"format":"other"}')]) {
    assert.equal(kindOf(junk), "unknown");
    assert.equal((await openApp(junk, kernels)).verdict, "blocked");
  }
});

// Calculator.v5.signed.holo is prism-code's own test input: two statements whose "signatures" are placeholder bytes,
// naming a key "placeholder". They are judged now (signatures.mjs, test/signatures.test.mjs), and refused.
test("a holo whose signed statements do not verify is blocked; the same app unsigned runs", async () => {
  const signed = await openApp(await bytes("../fixtures/Calculator.v5.signed.holo"), kernels);
  assert.ok(signed.attestations > 0);
  // Everything else about it holds: only the signature keeps it from running.
  assert.deepEqual(signed.facts, { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "invalid" });
  assert.deepEqual([signed.verdict, signed.error, signed.dispatch, signed.view], ["blocked", "signature.key.unknown", null, null]);
  assert.deepEqual(signed.signatures.map((s) => [s.outcome, s.code]), [["invalid", "signature.key.unknown"], ["invalid", "signature.key.unknown"]]);
  const plain = await openApp(await bytes("../fixtures/Calculator.v5.holo"), kernels);
  assert.deepEqual([plain.attestations, plain.facts.signature, plain.verdict], [0, "absent", "verified"]);
});

test("a holo with no signed statement has no signature to judge, and one whose statements do not verify is not valid", async () => {
  for (const fixture of ["../fixtures/Calculator.holo", "../fixtures/capability-gate.holo", "../fixtures/Calculator.v5.holo", "../fixtures/PaymentApproval.v5.holo"]) {
    assert.equal((await openApp(await bytes(fixture), kernels)).facts.signature, "absent", fixture);
  }
  assert.equal((await openApp(await bytes("../fixtures/Calculator.v5.signed.holo"), kernels)).facts.signature, "invalid");
  // Bytes that are no holo say nothing about any signature.
  assert.equal((await openApp(enc.encode("not a holo"), kernels)).facts.signature, "unjudged");
});

test("how a holo says it was built is read from its record, and an unreadable record says nothing", async () => {
  const sdk = (await openApp(await bytes("../fixtures/Calculator.holo"), kernels)).build;
  assert.deepEqual([sdk.route, sdk.builder, sdk.lean], ["sdk", "prismpm", true]);
  assert.match(sdk.lexlean, /^[0-9a-f]{40}$/);
  assert.equal((await openApp(await bytes("../fixtures/Calculator.v5.holo"), kernels)).build.route, "sdk");
  // The record prism-code writes when it builds without the SDK image.
  const evaluator = buildOf({ schema: "prismpm/model-provenance/2", builder: { name: "prism-code/evaluator-guest/1", model: "blake3:" + "ab".repeat(32) } });
  assert.deepEqual([evaluator.route, evaluator.builder, evaluator.lean, evaluator.model], ["evaluator", "prism-code/evaluator-guest/1", false, "blake3:" + "ab".repeat(32)]);
  assert.equal(buildOf({}).route, "unknown");
  assert.equal(buildOf({ builder: { name: 7 }, cargo_crate_sha256: {} }).route, "unknown");
  assert.equal(buildOf({ builder: { name: "x".repeat(201) } }).builder, null);
  assert.equal(buildOf(null), null);
  assert.equal((await openApp(enc.encode("not a holo"), kernels)).build, null);
});

// Holos built with nothing compiled: prism-code's evaluator guest with the model's program as data
// (UOR-Foundation/prismpm main at 705a5c3, from the sample snapshots it carries). Test inputs.
for (const [fixture, name, total] of [["../fixtures/evaluator-loan.holo", "Loan approval", 27], ["../fixtures/evaluator-seat.holo", "Seat booking", 37]]) {
  test(`${fixture}: a holo built with nothing compiled opens verified, answers its vectors, and says how it was built`, async () => {
    const good = await bytes(fixture);
    const opened = await openApp(good, kernels);
    assert.deepEqual(opened.facts, { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "absent" });
    assert.deepEqual([opened.verdict, opened.name, opened.kind, opened.format, opened.stateful, opened.error], ["verified", name, "prism-v5", 5, false, null]);
    assert.deepEqual(opened.replay, { total, passed: total });
    assert.deepEqual([opened.build.route, opened.build.builder, opened.build.lean], ["evaluator", "prism-code/evaluator-guest/1", false]);
    for (const vector of opened.vectors) assert.deepEqual([...(await opened.dispatch(vector.request))], [...vector.response]);
    assert.ok(opened.view, "it hands out its View");
    // One changed byte anywhere blocks it.
    for (const at of [9, 300, good.length >> 2, good.length >> 1, good.length - 40, good.length - 1]) {
      const altered = good.slice();
      altered[at] ^= 1;
      const blocked = await openApp(altered, kernels);
      assert.deepEqual([blocked.verdict, blocked.dispatch, blocked.view], ["blocked", null, null], `byte ${at}`);
    }
  });
}

// Holo v6 (ADR-018, UOR-Foundation/prismpm#788 and #798): the same seven objects, named and sealed by BLAKE3.
// No builder writes one yet, so these are made here from the v5 samples by the reader's own upgrade, which
// keeps every content object's bytes and relabels the manifest and provenance.
for (const [fixture, name] of [["../fixtures/Calculator.v5.holo", "Calculator"], ["../fixtures/evaluator-loan.holo", "a holo built with nothing compiled"]]) {
  test(`a holo v6 opens, verifies and answers as its v5 does: ${name}`, async () => {
    const v5 = await bytes(fixture);
    const v6 = upgradeToV6(v5);
    assert.equal(kindOf(v5), "prism-v5");
    assert.equal(kindOf(v6), "prism-v6");
    const [before, opened] = [await openApp(v5, kernels), await openApp(v6, kernels)];
    assert.deepEqual(opened.facts, { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "absent" });
    assert.deepEqual([opened.verdict, opened.kind, opened.error], ["verified", "prism-v6", null]);
    assert.deepEqual(opened.replay, before.replay);
    assert.ok(opened.replay.total > 0);
    // The same guest, so the same answers.
    for (const vector of opened.vectors.slice(0, 8)) assert.deepEqual(await opened.dispatch(vector.request), await before.dispatch(vector.request));
    assert.equal(typeof opened.view, typeof before.view);
    // Planted: one changed byte anywhere, here in the middle and near each end, and nothing runs.
    for (const at of [v6.length >> 1, 40, v6.length - 40]) {
      const altered = v6.slice();
      altered[at] ^= 1;
      const refused = await openApp(altered, kernels);
      assert.notEqual(refused.verdict, "verified", `byte ${at}`);
      assert.equal(refused.dispatch, null);
    }
  });
}

test("a v5 container relabelled by hand, its manifest not a v6 manifest, is not taken for a holo v6 that verifies", async () => {
  const read = readObjects(await bytes("../fixtures/Calculator.v5.holo"));
  const objects = (read.objects ?? read).map((object) => (object instanceof Uint8Array ? object : object.bytes ?? object.content));
  const made = writeObjects(objects, 6);
  assert.equal(kindOf(made), "prism-v6");
  const opened = await openApp(made, kernels);
  assert.notEqual(opened.verdict, "verified");
  assert.equal(opened.dispatch, null);
});

// A holo with its proof record (prismpm#853): the canonical template as the IDE's site published it at
// prismpm cfdfac22. It carries its snapshot, its sources and one unsigned kernel-proof statement.
test("a holo carrying its proof record opens verified: three more objects, and an unsigned record that is not a signature", async () => {
  const holo = await bytes("../fixtures/template.proof.holo");
  const { labelOf } = await import("../store.mjs");
  assert.equal(labelOf(holo), "blake3:e775ec187a948708664edf88202264b014ff747bf42d6c53dc003a225910c595");
  const opened = await openApp(holo, kernels);
  assert.deepEqual([opened.verdict, opened.kind, opened.error, opened.attestations], ["verified", "prism-v6", null, 1]);
  assert.deepEqual(opened.facts, { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "absent" });
  assert.deepEqual(opened.replay, { total: 9, passed: 9 });
  // A statement that carries signature bytes is judged, and these placeholder bytes block.
  const signed = await openApp(await bytes("../fixtures/Calculator.v5.signed.holo"), kernels);
  assert.deepEqual([signed.verdict, signed.facts.signature], ["blocked", "invalid"]);
  // One changed byte and it is not that app.
  const altered = holo.slice();
  altered[holo.length >> 1] ^= 1;
  assert.notEqual((await openApp(altered, kernels)).verdict, "verified");
});
