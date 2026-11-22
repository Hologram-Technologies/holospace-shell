// The IDE loaded by one label (interface 6): nothing is taken on the word of where it came from.
import assert from "node:assert/strict";
import test from "node:test";
import { labelOf } from "../store.mjs";
import { openIde } from "../ide.mjs";

const enc = new TextEncoder();
const refuses = (code) => (error) => error.code === code;

// A Cache, as far as ide.mjs uses one.
function fakeCache() {
  const map = new Map();
  return { map, match: async (url) => (map.has(url) ? new Response(map.get(url).slice()) : undefined), put: async (url, response) => { map.set(url, new Uint8Array(await response.arrayBuffer())); }, delete: async (url) => map.delete(url) };
}
// A published IDE: its files, its listing, and the label of that listing.
function site(extra = {}) {
  const files = { "edit/ide/index.html": enc.encode("<!doctype html><script type=module src=./main.mjs></script>"), "edit/ide/main.mjs": enc.encode("export const ide = true;"), "edit/ide/worker.js": enc.encode("// a worker asked for while running"), "edit/kernel/base.bin": new Uint8Array(4096).fill(7), ...extra };
  const listing = { schema: "prism-ide/offline-site/1", commit: "0".repeat(40), files: Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, { kappa: labelOf(bytes), bytes: bytes.length }])), parts: { workbench: ["edit/ide/index.html", "edit/ide/main.mjs"], theorems: ["edit/kernel/base.bin"] } };
  const listingBytes = enc.encode(JSON.stringify(listing));
  const served = new Map([["offline.json", listingBytes], ...Object.entries(files)]);
  const fetched = [];
  const fetchBytes = async (url) => { const path = url.slice("https://ide.example/site/".length); fetched.push(path); if (!served.has(path)) throw Object.assign(new Error(`${url} answered 404`), { code: "ide.fetch" }); return served.get(path).slice(); };
  return { files, listing, listingBytes, label: labelOf(listingBytes), served, fetched, fetchBytes };
}
const at = (published, cache, extra = {}) => openIde({ label: published.label, source: "https://ide.example/site", root: new URL("https://shell.example/app/"), cache, fetchBytes: published.fetchBytes, ...extra });

test("an IDE is its listing's label: the listing and each file are taken only when they are the bytes named", async () => {
  const published = site();
  const cache = fakeCache();
  const ide = await at(published, cache);
  assert.equal(ide.label, published.label);
  assert.equal(ide.base, `https://shell.example/app/ide/${published.label.slice(7)}/`);
  assert.equal(ide.entry, `${ide.base}edit/ide/index.html`);
  assert.deepEqual(ide.parts, { workbench: ["edit/ide/index.html", "edit/ide/main.mjs"], theorems: ["edit/kernel/base.bin"] });
  // Only the listing was fetched to open it.
  assert.deepEqual(published.fetched, ["offline.json"]);
  assert.deepEqual(await ide.admitPart("workbench"), { files: 2, bytes: published.files["edit/ide/index.html"].length + published.files["edit/ide/main.mjs"].length, fetched: 2 });
  assert.deepEqual(new Uint8Array(await (await cache.match(ide.entry)).arrayBuffer()), published.files["edit/ide/index.html"]);
  // A listed file not in a part is taken when asked for; one not listed does not exist.
  assert.deepEqual(await ide.admit("edit/ide/worker.js"), { path: "edit/ide/worker.js", bytes: published.files["edit/ide/worker.js"].length, from: "source" });
  assert.equal(await ide.admit("edit/ide/secret.js"), null);
  assert.equal(await ide.admit("../sw.js"), null);
  assert.equal(await ide.held(), 3);
  // A second open, and a second take, fetch nothing.
  published.fetched.length = 0;
  const again = await at(published, cache);
  assert.deepEqual(await again.admitPart("workbench"), { files: 2, bytes: (await ide.admitPart("workbench")).bytes, fetched: 0 });
  assert.deepEqual(published.fetched, []);
});

test("planted: a listing or a file that is not its label is refused and nothing of it is kept", async () => {
  const published = site();
  // The source serves another listing under the same address.
  const otherListing = site({ "edit/ide/main.mjs": enc.encode("export const ide = 'altered';") });
  await assert.rejects(openIde({ label: published.label, source: "https://ide.example/site/", cache: fakeCache(), fetchBytes: otherListing.fetchBytes, root: new URL("https://shell.example/") }), refuses("ide.listing"));
  // The source serves one changed byte of one file.
  const cache = fakeCache();
  const ide = await at(published, cache);
  published.served.set("edit/ide/main.mjs", enc.encode("export const ide = trUe;"));
  await assert.rejects(ide.admit("edit/ide/main.mjs"), refuses("ide.altered"));
  await assert.rejects(ide.admitPart("workbench"), refuses("ide.altered"));
  assert.equal(await cache.match(`${ide.base}edit/ide/main.mjs`), undefined);
  // The same size, other bytes: the size alone does not pass.
  published.served.set("edit/kernel/base.bin", new Uint8Array(4096).fill(8));
  await assert.rejects(ide.admitPart("theorems"), refuses("ide.altered"));
});

test("planted: a byte changed in what this browser keeps is found before the IDE opens, and the file is fetched afresh", async () => {
  const published = site();
  const cache = fakeCache();
  const ide = await at(published, cache);
  await ide.admitPart("workbench");
  assert.deepEqual(await ide.check(), { checked: 2, altered: [] });
  const key = `${ide.base}edit/ide/main.mjs`;
  const kept = cache.map.get(key).slice();
  kept[3] ^= 1;
  cache.map.set(key, kept);
  assert.deepEqual(await ide.check(), { checked: 2, altered: ["edit/ide/main.mjs"] });
  assert.equal(await cache.match(key), undefined, "the altered file is discarded, never served");
  // Taking it again brings the true file.
  assert.equal((await ide.admit("edit/ide/main.mjs")).from, "source");
  assert.deepEqual(await ide.check(), { checked: 2, altered: [] });
  // An altered file met by admit, not by check, is replaced the same way.
  cache.map.set(key, kept);
  assert.equal((await ide.admit("edit/ide/main.mjs")).from, "source");
  // A kept listing that is no longer its label is not used: the true one is fetched again.
  cache.map.set(`${ide.base}offline.json`, enc.encode("{}"));
  published.fetched.length = 0;
  await at(published, cache);
  assert.deepEqual(published.fetched, ["offline.json"]);
});

test("a listing that could name a place outside the IDE, or a part or entry it does not list, is refused whole", async () => {
  const good = site();
  const make = (change) => { const listing = structuredClone(good.listing); change(listing); const bytes = enc.encode(JSON.stringify(listing)); return { label: labelOf(bytes), fetchBytes: async () => bytes }; };
  const open = (made, extra = {}) => openIde({ label: made.label, source: "https://ide.example/site/", root: new URL("https://shell.example/"), cache: fakeCache(), fetchBytes: made.fetchBytes, ...extra });
  for (const path of ["../sw.js", "/sw.js", "edit/../../sw.js", "edit//x", "edit/./x", "a\\b", "x?y", ""]) await assert.rejects(open(make((l) => { l.files[path] = { kappa: labelOf(enc.encode("x")), bytes: 1 }; })), refuses("ide.listing"), JSON.stringify(path));
  await assert.rejects(open(make((l) => { l.files["edit/ide/main.mjs"].kappa = "sha256:" + "0".repeat(64); })), refuses("ide.listing"));
  await assert.rejects(open(make((l) => { l.files["edit/ide/main.mjs"].bytes = -1; })), refuses("ide.listing"));
  await assert.rejects(open(make((l) => { l.parts.workbench.push("edit/ide/not-listed.js"); })), refuses("ide.listing"));
  await assert.rejects(open(make((l) => { delete l.files["edit/ide/index.html"]; l.parts.workbench = []; })), refuses("ide.entry"));
  await assert.rejects(open(make(() => {}), { entry: "edit/other.html" }), refuses("ide.entry"));
  for (const label of [undefined, "", "blake3:xyz", "sha256:" + "0".repeat(64)]) await assert.rejects(openIde({ label, source: "https://ide.example/", cache: fakeCache(), fetchBytes: good.fetchBytes }), refuses("ide.label"));
  for (const source of [undefined, "", "ftp://x/", "javascript:alert(1)", "/relative"]) await assert.rejects(openIde({ label: good.label, source, cache: fakeCache(), fetchBytes: good.fetchBytes }), refuses("ide.source"));
});
