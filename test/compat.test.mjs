// The compatibility suite: every app in the Prism registry's index, as
// collected by collect.mjs into corpus/. For each one the shell must reach
// the registry's own conclusion from the bytes alone: the same fingerprint,
// the same number of acceptance vectors, all passing, and a verified verdict.
// The registry's indexer is the outside witness: it shares no code with this.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fetchByName, openApp } from "../open.mjs";
import { bytes, json, kernels } from "./helpers.mjs";

const manifest = await json("../corpus/manifest.json");
const dec = new TextDecoder();
const seen = { formats: new Set(), worlds: new Set(), vectors: 0 };

test("the corpus is every app the index lists", () => {
  assert.ok(manifest.apps.length >= 16);
  assert.deepEqual(manifest.apps.filter((app) => !app.collected).map((app) => `${app.name}: ${app.reason}`), []);
});

for (const app of manifest.apps.filter((a) => a.collected)) {
  test(`${app.name}: opens verified, as the registry says`, async () => {
    const holo = await bytes(`../corpus/holos/${app.sha256}.holo`);
    assert.equal(createHash("sha256").update(holo).digest("hex"), app.sha256, "the corpus file is the one the index names");

    // By name through admission, as the shell would fetch it.
    const admitted = await fetchByName(`sha256:${app.sha256}`, ["corpus"], kernels, { fetchBytes: async () => holo });
    assert.equal(admitted.checked, `sha256:${app.sha256}`);
    assert.match(admitted.key, /^blake3:[0-9a-f]{64}$/);

    const opened = await openApp(admitted.bytes, kernels);
    assert.equal(opened.verdict, "verified");
    assert.equal(opened.fingerprint, app.fingerprint, "the fingerprint the registry recorded");
    assert.deepEqual(opened.replay, app.examples, "the vector count the registry's indexer replayed");
    for (const vector of opened.vectors.slice(0, 3)) {
      assert.equal(dec.decode(await opened.dispatch(vector.request)), dec.decode(vector.response));
    }
    seen.formats.add(opened.format);
    seen.worlds.add(opened.world);
    seen.vectors += opened.replay.total;

    // The same bytes with one changed, at three places: never run.
    for (const place of [64, holo.length >> 1, holo.length - 33]) {
      const altered = holo.slice();
      altered[place] ^= 1;
      const blocked = await openApp(altered, kernels);
      assert.equal(blocked.verdict, "blocked", `byte ${place}`);
      assert.equal(blocked.dispatch, null, `byte ${place}`);
    }
  });
}

test("what the corpus covers is stated, so a gap is not mistaken for a pass", () => {
  console.log(`# corpus: ${manifest.apps.length} apps, ${seen.vectors} vectors, formats ${[...seen.formats].join(",")}, worlds ${[...seen.worlds].join(",")}, index ${manifest.index.slice(0, 12)}`);
  // Today every registered app is a stateless holo v4. A v5 or stateful app in the index will fail here
  // until the shell is shown to open it: widen this only together with a test that does.
  assert.deepEqual([...seen.formats], [4]);
  assert.deepEqual([...seen.worlds], ["hologram:guest/core-wasm@1"]);
});
