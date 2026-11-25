// Phase 3: an opened app runs as a container in its own holospace. The lifecycle kernel is asked for
// every move, the holospace's limits apply, each step is saved after its answer, and a later visit
// goes on from what was saved.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { asText, labelOf, memoryBacking, openHolospace } from "../holospace.mjs";
import { journalBytes, snapshotOf } from "../hologram.mjs";

const enc = new TextEncoder();
const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
const open = (map = new Map()) => openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(map), locks: null });
const holo = (name) => fromDisk(new URL(`fixtures/${name}`, root));
const refuses = (code) => (error) => error.code === code;
// An app in its holospace, as a page does it: open the bytes, name the holospace by the app's address, contain.
async function started(h, bytes) {
  const opened = await h.open(bytes);
  assert.equal(opened.verdict, "verified");
  const app = await h.app({ address: labelOf(bytes) });
  return { opened, app, container: await h.contain({ bytes, opened, space: app.space }) };
}

for (const fixture of ["loan.v6.holo", "Calculator.v5.holo", "template.proof.holo"]) {
  test(`${fixture}: a verified app runs as a container and gives every one of its own examples its recorded answer`, async (t) => {
    const bytes = await holo(fixture).catch(() => null);
    if (bytes === null) return t.skip("this fixture is not in the repository at this commit");
    const h = await open();
    const { opened, container } = await started(h, bytes);
    assert.match(container.id, /^blake3:[0-9a-f]{64}$/);
    assert.deepEqual(container.limits, { memoryMaxBytes: 64 * 1024 * 1024, cpuTimePerEventMs: 2000, storageQuotaBytes: 64 * 1024 * 1024 });
    assert.deepEqual([container.phase, container.recovered, container.lost], ["running", false, null]);
    for (const vector of opened.vectors) assert.deepEqual(await container.step(asText(vector.request)), [asText(vector.response)]);
    await container.flush();
    assert.deepEqual(container.saved(), { steps: opened.vectors.length, saved: opened.vectors.length, failed: null });
    const journal = await container.journal();
    assert.equal(journal.length, opened.vectors.length);
    assert.deepEqual(journal[0], [labelOf(opened.vectors[0].request), labelOf(opened.vectors[0].response)]);
    await container.terminate();
  });
}

test("a later visit finds the saved history under the holospace's identity and goes on from it", async () => {
  const bytes = await holo("loan.v6.holo");
  const map = new Map();
  const first = await started(await open(map), bytes);
  for (const vector of first.opened.vectors.slice(0, 4)) await first.container.step(asText(vector.request));
  await first.container.flush();
  // The tab is gone: no suspend, no terminate. Another library over the same storage.
  const again = await started(await open(map), bytes);
  assert.deepEqual([again.container.recovered, again.container.lost, again.container.phase], [true, null, "running"]);
  assert.equal(again.container.id, first.container.id);
  assert.deepEqual(await again.container.journal(), await first.container.journal());
  const next = again.opened.vectors[4];
  assert.deepEqual(await again.container.step(asText(next.request)), [asText(next.response)]);
  assert.equal((await again.container.journal()).length, 5);
  // Another app has another holospace, and none of this history.
  const other = await started(await open(map), await holo("Calculator.v5.holo"));
  assert.deepEqual([other.container.recovered, (await other.container.journal()).length], [false, 0]);
});

test("every move is the lifecycle kernel's word: suspend, resume and terminate happen only when it says so", async () => {
  const bytes = await holo("loan.v6.holo");
  const h = await open();
  const { opened, app, container } = await started(h, bytes);
  const [one, two] = opened.vectors;
  await container.step(asText(one.request));
  // What the app keeps of its own is weighed into the snapshot.
  await app.storage.writeFile("kept.bin", new Uint8Array(1234));
  const snapshot = await container.suspend();
  assert.equal(container.phase, "suspended");
  assert.equal(snapshotOf(await h.kappa.get(snapshot)).storageUsed, 1234n);
  // Suspended: no request is answered, and it is not suspended twice.
  await assert.rejects(container.step(asText(two.request)), refuses("runtime.phase"));
  await assert.rejects(container.suspend(), refuses("runtime.phase"));
  await container.resume();
  assert.equal(container.phase, "running");
  assert.deepEqual(await container.step(asText(two.request)), [asText(two.response)]);
  assert.equal((await container.journal()).length, 2);
  // Running: there is nothing to resume, and the kernel says so.
  await assert.rejects(container.resume(), refuses("lifecycle.refused"));
  await container.terminate();
  assert.equal(container.phase, "terminated");
  // Ended is ended: nothing more is answered, and no move brings it back.
  await assert.rejects(container.step(asText(one.request)), refuses("runtime.phase"));
  await assert.rejects(container.terminate(), refuses("lifecycle.refused"));
  await assert.rejects(container.resume(), refuses("lifecycle.refused"));
});

test("planted: a history that is another container's, left under this holospace's name, is not taken up", async () => {
  const bytes = await holo("loan.v6.holo");
  const h = await open();
  // A journal of some other container, written into the store and named as this holospace's history.
  const foreign = await h.kappa.put("blake3", journalBytes({ containerId: labelOf(enc.encode("another container")), steps: [{ request: enc.encode("x"), answer: enc.encode("y") }] }));
  const app = await h.app({ address: labelOf(bytes) });
  await h.store.setTag("holospace/containers", app.id.slice(app.id.indexOf(":") + 1), foreign);
  const { container } = await started(h, bytes);
  assert.deepEqual([container.recovered, container.lost, container.phase], [false, "engine.container", "running"]);
  assert.equal((await container.journal()).length, 0);
});

test("only a verified app is contained, and only its own guest", async () => {
  const h = await open();
  const bytes = await holo("loan.v6.holo");
  const opened = await h.open(bytes);
  const app = await h.app({ address: labelOf(bytes) });
  const altered = bytes.slice();
  altered[altered.length >> 1] ^= 1;
  await assert.rejects(h.contain({ bytes: altered, opened: await h.open(altered), space: app.space }), refuses("shell.not-verified"));
  // The record names the guest; bytes whose module is not that one are not run, whatever was said of them.
  await assert.rejects(h.contain({ bytes: await holo("Calculator.v5.holo"), opened, space: app.space }), refuses("container.guest"));
  await assert.rejects(h.contain({ bytes, opened: { ...opened, dispatch: null }, space: app.space }), refuses("container.kind"));
});

// An app that keeps a session: fixtures/SessionProbe.holo, a counter and an accumulating buffer.
const n = (count) => "hex:" + count.toString(16).padStart(8, "0");
const u32 = (value) => { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value, true); return out; };
const answersBytes = (answers) => Uint8Array.from([0, ...u32(answers.length), ...answers.flatMap((answer) => [...u32(answer.length), ...answer])]);

test("an app that keeps a session runs as a container: its state carries across requests and across a visit, rebuilt from its steps", async () => {
  const bytes = await holo("SessionProbe.holo");
  const map = new Map();
  const first = await started(await open(map), bytes);
  assert.equal(first.container.stateful, true);
  assert.deepEqual(await first.container.step("ab"), [n(1), "ab"]);
  assert.deepEqual(await first.container.step("c"), [n(2), "abc"]);
  await first.container.flush();
  // A later visit: the session is where its steps left it, though no guest memory was saved.
  const again = await started(await open(map), bytes);
  assert.deepEqual([again.container.recovered, again.container.lost], [true, null]);
  assert.deepEqual(await again.container.step("d"), [n(3), "abcd"]);
  assert.equal((await again.container.journal()).length, 3);
  // Suspend and resume, on the kernel's word: the session goes on.
  await again.container.suspend();
  await again.container.resume();
  assert.deepEqual(await again.container.step("e"), [n(4), "abcde"]);
  // Its holospace's stateless history is not its own, and the other way round: they are kept apart.
  assert.equal(again.container.id, first.container.id);
  await again.container.terminate();
});

test("planted: a session history that does not answer as it says it did is refused, and the session starts clean", async () => {
  const bytes = await holo("SessionProbe.holo");
  const map = new Map();
  const h = await open(map);
  const { app, container } = await started(h, bytes);
  await container.terminate();
  const { journalBytes } = await import("../hologram.mjs");
  const forged = await h.kappa.put("blake3", journalBytes({ containerId: container.id, steps: [{ request: enc.encode("ab"), answer: answersBytes([enc.encode("hex:00000009"), enc.encode("ab")]) }] }));
  await h.store.setTag("holospace/containers", `${app.id.slice(app.id.indexOf(":") + 1)}-session`, forged);
  const again = await started(await open(map), bytes);
  assert.deepEqual([again.container.recovered, again.container.lost], [false, "session.diverged"]);
  assert.deepEqual(await again.container.step("x"), [n(1), "x"]);
});

test("a running build is replaced by another, on the kernel's word, and an app's session is carried to it", async () => {
  const map = new Map();
  const h = await open(map);
  const probe = await holo("SessionProbe.holo");
  const { container } = await started(h, probe);
  assert.deepEqual(await container.step("ab"), [n(1), "ab"]);
  assert.deepEqual(await container.step("c"), [n(2), "abc"]);
  const before = container.id;
  // The same build again stands in for a rebuilt one: the session's two requests are given to it, and it goes on.
  const swapped = await container.replace(probe, await h.open(probe));
  assert.deepEqual([swapped.carried, swapped.reset, swapped.label], [2, null, labelOf(probe)]);
  assert.deepEqual(await container.step("d"), [n(3), "abcd"]);
  assert.equal(container.phase, "running");
  // Only a verified build replaces it.
  const altered = probe.slice();
  altered[altered.length >> 1] ^= 1;
  await assert.rejects(container.replace(altered, await h.open(altered)), refuses("shell.not-verified"));
  assert.deepEqual(await container.step("e"), [n(4), "abcde"]);
  // A reload opens the app as published: the published build's history is there, not the replacement's.
  const again = await started(await open(map), probe);
  assert.deepEqual([again.container.recovered, (await again.container.journal()).length], [true, 2]);
  assert.equal(again.container.id, before);
});

test("an app that answers each request alone is replaced by another build, and answers as that build does", async () => {
  const h = await open();
  const loan = await holo("loan.v6.holo");
  const { opened, container } = await started(h, loan);
  await container.step(asText(opened.vectors[0].request));
  const calculator = await holo("Calculator.v5.holo");
  const judged = await h.open(calculator);
  const swapped = await container.replace(calculator, judged);
  assert.deepEqual([swapped.label, swapped.carried, swapped.reset], [labelOf(calculator), 0, null]);
  assert.equal(container.label, labelOf(calculator));
  for (const vector of judged.vectors.slice(0, 3)) assert.deepEqual(await container.step(asText(vector.request)), [asText(vector.response)]);
});
