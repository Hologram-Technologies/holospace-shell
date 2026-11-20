// The durable store: its labels, layout and manifests are the kappa-registry's; nothing read from it is trusted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CHUNK, MANIFEST_TYPE, blobPath, labelOf, memoryBacking, openStore } from "../store.mjs";
import { kernels } from "./helpers.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const fresh = () => { const map = new Map(); return { map, store: openStore(memoryBacking(map), kernels) }; };

test("a κ-label is blake3 and 64 lowercase hex digits, and a blob lives where a kappa-registry would put it", () => {
  // BLAKE3's own test vector for the empty input.
  assert.equal(labelOf(new Uint8Array()), "blake3:af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262");
  const label = labelOf(enc.encode("hello from kappa"));
  assert.match(label, /^blake3:[0-9a-f]{64}$/);
  assert.ok(label.length >= 45 && label.length <= 135, "within the registry's label bounds");
  const hex = label.slice(7);
  // kappa-core's blob_path_for: {root}/{algo}/{hex[0..2]}/{hex[2..4]}/{hex}
  assert.equal(blobPath(label), `blobs/blake3/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`);
  for (const bad of ["sha256:" + "a".repeat(64), "blake3:" + "A".repeat(64), "blake3:" + "a".repeat(63), "blake3:../../etc", ""]) assert.throws(() => blobPath(bad), { code: "store.label" });
});

test("a blob comes back only while its bytes still hash to its label", async () => {
  const { map, store } = fresh();
  const bytes = enc.encode("kept by content");
  const { label, stored } = await store.putBlob(bytes);
  assert.equal(stored, true);
  assert.equal((await store.putBlob(bytes)).stored, false, "the same content is stored once");
  assert.deepEqual(await store.getBlob(label), bytes);
  assert.equal(await store.getBlob(labelOf(enc.encode("never stored"))), null);
  // Someone edits the browser's storage.
  map.set(blobPath(label), enc.encode("kept by c0ntent"));
  await assert.rejects(store.getBlob(label), { code: "store.corrupt" });
  assert.equal(await store.getBlob(label), null, "the bad bytes were discarded, not kept");
});

test("a large object is chunks and an OCI manifest; empty and repeated chunks are stored once", async () => {
  const { map, store } = fresh();
  const object = new Uint8Array(CHUNK * 40 + 1000); // 40 chunks and a short tail, almost all empty
  object.set(enc.encode("page three"), CHUNK * 3 + 17);
  object.set(enc.encode("page nine"), CHUNK * 9);
  object.set(enc.encode("page nine"), CHUNK * 20); // the same content as chunk 9
  object.set(enc.encode("tail"), CHUNK * 40 + 500);
  const put = await store.putObject(object, { artifactType: "application/vnd.holospace.test.v1", config: { note: "a test" } });
  assert.equal(put.chunks, 41);
  assert.equal(put.stored, 4, "one empty chunk, chunk three, chunk nine (once), and the tail");
  const manifest = JSON.parse(dec.decode(await store.getBlob(put.manifest)));
  assert.deepEqual([manifest.schemaVersion, manifest.mediaType, manifest.artifactType], [2, MANIFEST_TYPE, "application/vnd.holospace.test.v1"]);
  assert.equal(manifest.layers.length, 41);
  assert.ok(manifest.layers.every((layer) => /^blake3:[0-9a-f]{64}$/.test(layer.digest) && Number.isInteger(layer.size)));
  assert.equal(manifest.layers[9].digest, manifest.layers[20].digest);
  assert.equal(new Set(manifest.layers.map((layer) => layer.digest)).size, 4);

  const back = await store.getObject(put.manifest);
  assert.deepEqual(back.config, { note: "a test" });
  assert.equal(createHash("sha256").update(back.bytes).digest("hex"), createHash("sha256").update(object).digest("hex"));

  // A second version that differs in one chunk stores one chunk more, plus its manifest and nothing else.
  const blobsBefore = [...map.keys()].filter((key) => key.startsWith("blobs/")).length;
  object.set(enc.encode("changed"), CHUNK * 30);
  const again = await store.putObject(object, { artifactType: "application/vnd.holospace.test.v1", config: { note: "a test" } });
  assert.equal(again.stored, 1);
  assert.notEqual(again.manifest, put.manifest);
  assert.equal([...map.keys()].filter((key) => key.startsWith("blobs/")).length, blobsBefore + 2);
});

test("an object with a damaged or missing chunk is refused whole", async () => {
  const { map, store } = fresh();
  const object = new Uint8Array(CHUNK * 3);
  object.set(enc.encode("first"), 0);
  object.set(enc.encode("third"), CHUNK * 2);
  const put = await store.putObject(object, { artifactType: "application/vnd.holospace.test.v1" });
  const manifest = JSON.parse(dec.decode(await store.getBlob(put.manifest)));
  const third = blobPath(manifest.layers[2].digest);
  const good = map.get(third);
  const damaged = good.slice(); damaged[1] ^= 1; map.set(third, damaged);
  await assert.rejects(store.getObject(put.manifest), { code: "store.corrupt" });
  await assert.rejects(store.getObject(put.manifest), { code: "store.missing" }, "the damaged chunk is gone, so the object is incomplete");
  map.set(third, good);
  assert.ok(await store.getObject(put.manifest));
  // A manifest that is not one.
  const { label } = await store.putBlob(enc.encode("not json"));
  await assert.rejects(store.getObject(label), { code: "store.manifest" });
  assert.equal(await store.getObject(labelOf(enc.encode("absent"))), null);
});

test("a tag points at a manifest and can be set conditionally", async () => {
  const { store } = fresh();
  const a = (await store.putObject(enc.encode("a"), { artifactType: "application/vnd.holospace.test.v1" })).manifest;
  const b = (await store.putObject(enc.encode("b"), { artifactType: "application/vnd.holospace.test.v1" })).manifest;
  assert.equal(await store.getTag("holospace/abc", "state"), null);
  await store.setTag("holospace/abc", "state", a, { expect: null });
  await assert.rejects(store.setTag("holospace/abc", "state", b, { expect: null }), { code: "store.conflict" });
  await store.setTag("holospace/abc", "state", b, { expect: a });
  assert.equal(await store.getTag("holospace/abc", "state"), b);
  await assert.rejects(store.setTag("Holospace/ABC", "state", a), { code: "store.tag" });
  await assert.rejects(store.setTag("holospace/abc", "state", "sha256:" + "0".repeat(64)), { code: "store.label" });
  await store.deleteTag("holospace/abc", "state");
  assert.equal(await store.getTag("holospace/abc", "state"), null);
});
