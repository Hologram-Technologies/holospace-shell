// The IDE loaded by one label (interface 6): nothing is taken on the word of where it came from.
import assert from "node:assert/strict";
import test from "node:test";
import { labelOf } from "../store.mjs";
import { chooseIde, openIde } from "../ide.mjs";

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

test("a link's IDE is taken as it is; a link with none gets the page's default, and a default that is not a label is none", () => {
  const label = `blake3:${"ab".repeat(32)}`;
  const other = `blake3:${"cd".repeat(32)}`;
  const published = { label, source: "https://uor-foundation.github.io/prismpm/", commit: "e4d0" };
  assert.deepEqual(chooseIde({ label: other, source: "https://example.org/ide/" }, published), { label: other, source: "https://example.org/ide/", byLabel: null, from: "link" });
  assert.deepEqual(chooseIde({ label: null, source: null }, published), { label, source: "https://uor-foundation.github.io/prismpm/", byLabel: null, from: "ide.json", commit: "e4d0" });
  // A link's source alone does not move the default's: the label and where it is fetched go together.
  assert.equal(chooseIde({ label: null, source: "https://example.org/ide/" }, published).source, "https://uor-foundation.github.io/prismpm/");
  // A link that names an IDE badly gets none, not the default: what was asked for is not swapped for something else.
  assert.equal(chooseIde({ label: "latest" }, published), null);
  for (const bad of [null, undefined, "x", {}, { label: "latest", source: published.source }, { label }, { label, source: "not an address" }, { label, source: "http://example.org/" }, { label, source: "javascript:alert(1)" }]) assert.equal(chooseIde({}, bad), null, JSON.stringify(bad));
  assert.equal(chooseIde({}, { label, source: "http://localhost:4179/ide/" }).source, "http://localhost:4179/ide/");
});

test("a site that serves by label is asked by label alone: an older build is still found, and a wrong byte is still refused", async () => {
  // Two builds on one site. By path the site serves only the newer; by label it serves the files of both.
  const older = site();
  const newer = site({ "edit/ide/main.mjs": enc.encode("export const ide = 2;") });
  assert.notEqual(older.label, newer.label);
  const byHex = new Map();
  for (const build of [older, newer]) { byHex.set(build.label.slice(7), build.listingBytes); for (const bytes of Object.values(build.files)) byHex.set(labelOf(bytes).slice(7), bytes); }
  const fetched = [];
  const fetchBytes = async (url) => {
    const path = url.slice("https://ide.example/site/".length);
    fetched.push(path);
    const bytes = path.startsWith("kappa/") ? byHex.get(path.slice(6)) : newer.served.get(path);
    if (bytes === undefined) throw Object.assign(new Error(`${url} answered 404`), { code: "ide.fetch" });
    return bytes;
  };
  const open = (label, extra = {}) => openIde({ label, source: "https://ide.example/site/", root: new URL("https://shell.example/"), cache: fakeCache(), fetchBytes, ...extra });
  // By path the older build is gone: the listing there is the newer one's.
  await assert.rejects(open(older.label), refuses("ide.listing"));
  // By label it opens, every file its own, and nothing was asked for by path.
  fetched.length = 0;
  const ide = await open(older.label, { byLabel: "kappa/" });
  assert.deepEqual(await ide.admitPart("workbench"), { files: 2, bytes: older.files["edit/ide/index.html"].length + older.files["edit/ide/main.mjs"].length, fetched: 2 });
  assert.ok(fetched.length === 3 && fetched.every((path) => /^kappa\/[0-9a-f]{64}$/.test(path)), JSON.stringify(fetched));
  assert.equal(fetched[0], `kappa/${older.label.slice(7)}`);
  // It is served where it always is, by path under its own label.
  assert.equal(ide.entry, `https://shell.example/ide/${older.label.slice(7)}/edit/ide/index.html`);
  // Planted: the store answers a label with other bytes. Refused, for the listing and for a file.
  byHex.set(labelOf(older.files["edit/ide/worker.js"]).slice(7), enc.encode("something else"));
  await assert.rejects(ide.admit("edit/ide/worker.js"), refuses("ide.altered"));
  byHex.set(older.label.slice(7), newer.listingBytes);
  await assert.rejects(open(older.label, { byLabel: "kappa/" }), refuses("ide.listing"));
  // A folder that could name a place outside the source is not one.
  for (const bad of ["kappa", "../kappa/", "/kappa/", "https://elsewhere.example/kappa/", "kappa/?x/", 7]) await assert.rejects(open(newer.label, { byLabel: bad }), refuses("ide.source"), JSON.stringify(bad));
  // The choice carries the folder, from the link or from the page's default.
  assert.equal(chooseIde({ label: older.label, source: "https://ide.example/site/", store: "kappa/" }, null).byLabel, "kappa/");
  assert.equal(chooseIde({}, { label: older.label, source: "https://ide.example/site/", store: "kappa/" }).byLabel, "kappa/");
});
