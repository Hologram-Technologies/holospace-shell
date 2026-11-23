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

for (const fixture of ["loan.v6.holo", "Calculator.v5.holo", "template.v6.holo"]) {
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

test("only a verified app that answers each request alone is contained, and only its own guest", async () => {
  const h = await open();
  const bytes = await holo("loan.v6.holo");
  const opened = await h.open(bytes);
  const app = await h.app({ address: labelOf(bytes) });
  const altered = bytes.slice();
  altered[altered.length >> 1] ^= 1;
  await assert.rejects(h.contain({ bytes: altered, opened: await h.open(altered), space: app.space }), refuses("shell.not-verified"));
  // The record names the guest; bytes whose module is not that one are not run, whatever was said of them.
  await assert.rejects(h.contain({ bytes: await holo("Calculator.v5.holo"), opened, space: app.space }), refuses("container.guest"));
  await assert.rejects(h.contain({ bytes, opened: { ...opened, stateful: true }, space: app.space }), refuses("container.stateful"));
});
