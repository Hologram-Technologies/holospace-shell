// The service worker (sw.js) run here against a site and a cache store made in memory: what a page
// is answered with across a deploy, with and without the network. The browsers run it for real in
// browser.test.mjs; this is the same worker, every step of a release visible.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import vm from "node:vm";

const SCOPE = "https://space.test/";
const source = await readFile(process.env.SW_UNDER_TEST ?? new URL("../sw.js", import.meta.url), "utf8");
const at = (input) => { const url = new URL(typeof input === "string" ? input : input.url, SCOPE); return url; };
const key = (input, ignoreSearch = false) => { const url = at(input); return ignoreSearch ? url.origin + url.pathname : url.href; };

/** A site: files by path, a precache.json made from them as precache.mjs makes it, and a switch for the network. */
function site(files, later = []) {
  const s = { files: new Map(Object.entries(files)), down: false, asked: [] };
  s.manifest = () => {
    const names = [...s.files.keys()].filter((path) => !["precache.json", "ide.json"].includes(path)).sort();
    const hash = createHash("sha256");
    const sums = {};
    for (const path of names) { hash.update(path).update(s.files.get(path)); sums[path === "index.html" ? "./" : `./${path}`] = createHash("sha256").update(s.files.get(path)).digest("hex"); }
    const kept = names.filter((path) => !later.includes(path));
    return { version: hash.digest("hex").slice(0, 16), files: kept.map((path) => (path === "index.html" ? "./" : `./${path}`)), ...(later.length > 0 ? { later: later.map((path) => `./${path}`) } : {}), sums };
  };
  s.fetch = async (input) => {
    if (s.down) throw new TypeError("Failed to fetch");
    let path = at(input).pathname.slice(1);
    if (path === "") path = "index.html";
    s.asked.push(path);
    if (path === "precache.json") return new Response(JSON.stringify(s.manifest()));
    if (!s.files.has(path)) return new Response("not here", { status: 404 });
    return new Response(s.files.get(path));
  };
  return s;
}

class Cache {
  entries = new Map();
  async match(request, { ignoreSearch = false } = {}) {
    for (const [stored, response] of this.entries) if (key(stored, ignoreSearch) === key(request, ignoreSearch)) return response.clone();
    return undefined;
  }
  async put(request, response) { this.entries.set(key(request), response.clone()); }
  async addAll(requests) {
    const responses = await Promise.all(requests.map((request) => this.fetch(request)));
    if (responses.some((response) => !response.ok)) throw new TypeError("addAll: a response was not ok");
    requests.forEach((request, i) => this.entries.set(key(request), responses[i]));
  }
  async delete(request) { return this.entries.delete(key(request)); }
}
class CacheStorage {
  named = new Map();
  constructor(fetch) { this.fetch = fetch; }
  async open(name) { if (!this.named.has(name)) this.named.set(name, Object.assign(new Cache(), { fetch: this.fetch })); return this.named.get(name); }
  async has(name) { return this.named.has(name); }
  async keys() { return [...this.named.keys()]; }
  async delete(name) { return this.named.delete(name); }
}

/** One browser: the worker's global, its caches and its open pages. */
function browser(web) {
  const listeners = {};
  const clients = new Map();
  const caches = new CacheStorage((input) => web.fetch(input));
  const self = {
    addEventListener: (type, listener) => { listeners[type] = listener; },
    registration: { scope: SCOPE },
    skipWaiting: async () => {},
    clients: { matchAll: async () => [...clients.values()], claim: async () => {} },
  };
  const context = vm.createContext({
    self, caches, location: new URL("sw.js", SCOPE), fetch: (input) => web.fetch(input), console, URL, AbortSignal, MessageChannel, setTimeout,
    Response,
    Request: class extends Request { constructor(input, init) { super(typeof input === "string" ? new URL(input, SCOPE) : input, init); } },
  });
  vm.runInContext(source, context);
  let ids = 0;
  const dispatch = async (type, fields) => {
    const pending = [];
    let answer;
    listeners[type]({ ...fields, waitUntil: (promise) => pending.push(promise), respondWith: (promise) => { answer = promise; } });
    const response = await answer;
    await Promise.allSettled(pending);
    // A late waitUntil (one added while another settled) is waited for too.
    await Promise.allSettled(pending);
    return response;
  };
  return {
    caches, clients,
    async install() { const pending = []; listeners.install({ waitUntil: (promise) => pending.push(promise) }); await Promise.all(pending); },
    /** Open a page: a navigation, then the page is a client. Returns the page. */
    async open(path = "") {
      const id = `page-${++ids}`;
      const response = await dispatch("fetch", { request: { url: SCOPE + path, method: "GET", mode: "navigate", cache: "default" }, clientId: "", resultingClientId: id });
      const page = { id, url: SCOPE + path, postMessage: () => {}, html: await response.text() };
      clients.set(id, page);
      // A network error the worker answers with is, to the page, a fetch that failed: as a browser gives it.
      page.get = async (file, cache = "default") => (await dispatch("fetch", { request: { url: SCOPE + file, method: "GET", mode: "cors", cache }, clientId: id, resultingClientId: "" }).then((response) => { if (response.type === "error") throw new TypeError("Failed to fetch"); return response.text(); });
      page.close = () => clients.delete(id);
      return page;
    },
    releases: async () => (await caches.keys()).filter((name) => name.startsWith("holospace-shell-")),
  };
}

const first = () => site({ "index.html": "page of release 1", "shell.mjs": "shell of release 1", "kernel.holo": "the kernel" });

test("a deploy is what the next load opens, with no hard reload", async () => {
  const web = first();
  const b = browser(web);
  await b.install();
  assert.equal((await b.open()).html, "page of release 1");
  // A deploy: the page and its module change.
  web.files.set("index.html", "page of release 2");
  web.files.set("shell.mjs", "shell of release 2");
  const page = await b.open();
  assert.equal(page.html, "page of release 2", "the load after a deploy opened the earlier release");
  assert.equal(await page.get("shell.mjs"), "shell of release 2");
});

test("a later release fetches only the files that changed", async () => {
  const web = first();
  const b = browser(web);
  await b.install();
  await b.open();
  web.files.set("shell.mjs", "shell of release 2");
  web.asked.length = 0;
  await b.open();
  assert.deepEqual(web.asked.filter((path) => path !== "precache.json"), ["shell.mjs"]);
});

test("a page opened before a deploy is answered from its own release to the end: it never mixes two", async () => {
  const web = first();
  const b = browser(web);
  await b.install();
  const before = await b.open();
  web.files.set("index.html", "page of release 2");
  web.files.set("shell.mjs", "shell of release 2");
  const after = await b.open();
  assert.equal(after.html, "page of release 2");
  assert.equal(await before.get("shell.mjs"), "shell of release 1");
  assert.equal(await after.get("shell.mjs"), "shell of release 2");
  assert.equal((await b.releases()).length, 2);
  // Once the earlier page is gone, so is its release.
  before.close();
  await b.open();
  assert.equal((await b.releases()).length, 1);
});

test("with no network a page opens on the release held, and a newer one is taken when the network is back", async () => {
  const web = first();
  const b = browser(web);
  await b.install();
  await b.open();
  web.files.set("index.html", "page of release 2");
  web.down = true;
  const offline = await b.open();
  assert.equal(offline.html, "page of release 1");
  assert.equal(await offline.get("kernel.holo"), "the kernel");
  web.down = false;
  assert.equal((await b.open()).html, "page of release 2");
  web.down = true;
  assert.equal((await b.open()).html, "page of release 2", "the release taken is the one held offline");
});

test("a setting the page asks for fresh (ide.json) is the site's when online, and the kept one only with no network", async () => {
  const web = first();
  web.files.set("ide.json", '{"label":"old pin"}');
  const b = browser(web);
  await b.install();
  const page = await b.open();
  assert.equal(await page.get("ide.json", "no-cache"), '{"label":"old pin"}');
  web.files.set("ide.json", '{"label":"new pin"}');
  assert.equal(await page.get("ide.json", "no-cache"), '{"label":"new pin"}');
  web.down = true;
  assert.equal(await page.get("ide.json", "no-cache"), '{"label":"new pin"}');
});

test("what runs a program (later) is not kept at install, is kept when first used, and is carried across a deploy by its bytes", async () => {
  const web = site({ "index.html": "page of release 1", "shell.mjs": "shell of release 1", "wasi-worker.bundle.mjs": "the host's worker", "wasi-jco.bundle.mjs": "jco 1" }, ["wasi-worker.bundle.mjs", "wasi-jco.bundle.mjs"]);
  const b = browser(web);
  await b.install();
  assert.deepEqual(web.asked.filter((path) => path.startsWith("wasi-")), [], "a first visit fetches none of it");
  const page = await b.open();
  assert.equal(await page.get("wasi-worker.bundle.mjs"), "the host's worker");
  assert.equal(await page.get("wasi-jco.bundle.mjs"), "jco 1");
  // A deploy that changes the page and jco, not the worker.
  web.files.set("index.html", "page of release 2");
  web.files.set("wasi-jco.bundle.mjs", "jco 2");
  web.asked.length = 0;
  page.close();
  const next = await b.open();
  assert.equal(next.html, "page of release 2");
  assert.deepEqual(web.asked.filter((path) => path.startsWith("wasi-")), [], "keeping the new release fetches none of it");
  web.down = true;
  assert.equal(await next.get("wasi-worker.bundle.mjs"), "the host's worker", "the worker's bytes are the same: carried, usable offline");
  await assert.rejects(next.get("wasi-jco.bundle.mjs"), /Failed to fetch/, "jco's bytes changed: never the old release's, fetched when first asked");
  web.down = false;
  assert.equal(await next.get("wasi-jco.bundle.mjs"), "jco 2");
  web.down = true;
  assert.equal(await next.get("wasi-jco.bundle.mjs"), "jco 2", "and kept from then on");
});
