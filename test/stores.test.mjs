// Prism stores and holo links in a page (stores.mjs): holo://blake3:<hex> opens from the stores it names and those
// this browser knows, taking only bytes that are its label; a model's proofs are asked of the same stores by its key,
// and Lean's kernel judges them instead of finding them again.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { labelOf, pinnedReprover } from "../holospace.mjs";
import { learnStore, learnedStores, parseHoloLink, storeProofs, storeSync, storeUrl } from "../stores.mjs";

const root = new URL("../", import.meta.url);
const holo = new TextEncoder().encode("a holo, for the test");
const label = labelOf(holo);
const hex = label.slice(7);

/** Stores served from maps of path to bytes; every request is recorded. */
function served(files) {
  const asked = [];
  const fetch = async (url) => {
    const at = String(url);
    asked.push(at);
    for (const [base, held] of Object.entries(files)) {
      if (!at.startsWith(base)) continue;
      const bytes = held[at.slice(base.length)];
      return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  };
  return { fetch, asked };
}
/** localStorage, in memory. */
const storage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
/** The holospace store's blob and tag calls, in memory. */
const blobs = () => {
  const held = new Map(), tags = new Map();
  return { held, putBlob: async (bytes) => { held.set(labelOf(bytes), bytes); return { label: labelOf(bytes) }; }, getBlob: async (l) => held.get(l) ?? null, setTag: async (r, t, l) => { tags.set(`${r}:${t}`, l); }, getTag: async (r, t) => tags.get(`${r}:${t}`) ?? null };
};

test("a store is github:<owner>/<repo>[@<branch>], an https address, or one on this machine", () => {
  assert.equal(storeUrl("github:me/apps"), "https://raw.githubusercontent.com/me/apps/HEAD/");
  assert.equal(storeUrl("github:me/apps@pages"), "https://raw.githubusercontent.com/me/apps/pages/");
  assert.equal(storeUrl("https://example.org/s"), "https://example.org/s/");
  assert.equal(storeUrl("http://localhost:8080/s/"), "http://localhost:8080/s/");
  assert.equal(storeUrl("http://example.org/s/"), null);
});

test("a holo link names a label and the stores it is kept in; anything else is refused by name", () => {
  assert.deepEqual(parseHoloLink(`holo://${label}?from=github:me/apps&from=https://example.org/s/`), { label, stores: ["https://raw.githubusercontent.com/me/apps/HEAD/", "https://example.org/s/"] });
  assert.deepEqual(parseHoloLink(`holo://${label}`), { label, stores: [] });
  for (const bad of [`holo://sha256:${hex}`, `holo://${label}?to=x`, `holo://${label}?from=http://example.org/`]) assert.throws(() => parseHoloLink(bad), { code: "holo.link" }, bad);
});

test("the first bytes that are the label are taken: a store that serves other bytes is skipped", async () => {
  const forged = storeUrl("github:forger/apps"), good = storeUrl("github:me/apps");
  const s = served({ [forged]: { [hex]: new TextEncoder().encode("other bytes") }, [good]: { [hex]: holo } });
  const found = await storeSync([forged, good], { fetch: s.fetch }).fetch(label);
  assert.deepEqual([found.store, [...found.bytes]], [good, [...holo]]);
  assert.equal(await storeSync([forged], { fetch: s.fetch }).fetch(label), null);
  const kept = storage();
  learnStore(good, kept);
  learnStore(forged, kept);
  learnStore(good, kept);
  assert.deepEqual(learnedStores(kept), [good, forged]);
});

test("a model's proofs are asked of the stores by its key, kept in the holospace store, and asked for once", async () => {
  const store = storeUrl("github:me/apps");
  const bundle = new TextEncoder().encode('{"schema":"prism/kernel-proofs/1"}');
  const key = labelOf(new TextEncoder().encode("the model key"));
  const s = served({ [store]: { [`derived/${key.slice(7)}`]: new TextEncoder().encode(`${labelOf(bundle)}\n`), [labelOf(bundle).slice(7)]: bundle } });
  const space = blobs();
  const proofs = storeProofs({ store: space, stores: () => [store], fetch: s.fetch });
  assert.deepEqual([...(await proofs.get(key))], [...bundle]);
  assert.equal(proofs.asked, 1);
  assert.deepEqual([...(await proofs.get(key))], [...bundle], "kept here");
  assert.equal(proofs.asked, 1);
  assert.equal(await proofs.get(labelOf(new TextEncoder().encode("another key"))), null);
  assert.equal(await storeProofs({ store: blobs(), stores: () => [] }).get(key), null, "no store, nothing asked");
});

// Node has no blob: modules and no fetch of file: addresses; a page has both. These stand in for them.
const scratch = await mkdtemp(join(tmpdir(), "lean-kernel-"));
const load = async (bytes) => { const file = join(scratch, `loader-${Date.now()}-${Math.random()}.mjs`); await writeFile(file, bytes); return (await import(pathToFileURL(file).href)).default; };
const files = async (url) => new Response(await readFile(fileURLToPath(url)));

test("a holo's proofs published beside it are judged by the kernel instead of found again, with the same answer", { timeout: 180_000 }, async () => {
  const template = new Uint8Array(await readFile(fileURLToPath(new URL("fixtures/template.proof.holo", root))));
  const kept = new Map();
  const blobStore = { get: async (l) => kept.get(l) ?? null, put: async (bytes) => { kept.set(labelOf(bytes), bytes); } };
  // The first holospace finds the proofs and keeps them; they are what a push publishes.
  const published = new Map();
  const first = pinnedReprover({ base: new URL("lean-kernel/", root), store: blobStore, fetch: files, load, proofs: { get: () => null, put: (key, bytes) => { published.set(key, bytes); } } });
  const found = await first(template);
  assert.equal(found.passed, true, found.reason);
  assert.equal(published.size, 1, "one bundle, by the model's key");
  // A second holospace, with nothing of its own, asks the store and is given them.
  const [[key, bundle]] = published;
  let given = 0;
  const second = pinnedReprover({ base: new URL("lean-kernel/", root), store: blobStore, fetch: files, load, proofs: { get: (k) => { if (k !== key) return null; given += 1; return bundle; } } });
  const checked = await second(template);
  assert.equal(given, 1);
  assert.deepEqual(checked, found, "the same verdict, theorem for theorem");
  // A bundle that is not proofs of the model is set aside, and the proofs are found as ever.
  const forged = new TextEncoder().encode(new TextDecoder().decode(bundle).replace('"thm"', '"axiom"'));
  const third = pinnedReprover({ base: new URL("lean-kernel/", root), store: blobStore, fetch: files, load, proofs: { get: () => forged } });
  const refound = await third(template);
  assert.deepEqual(refound, found);
});
