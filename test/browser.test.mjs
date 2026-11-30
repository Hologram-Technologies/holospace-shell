// The shell in real browsers: it opens a holo, verifies it, answers, blocks an
// altered one, and does all of it again with the network off. Playwright is
// taken from the global install (PLAYWRIGHT_MODULE overrides where).
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { reloadOffline } from "./offline-reload.mjs";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
// WASM_COUNT=1: each Chromium page logs how many WebAssembly memories its threads hold ("WASM COUNT", "WASM BY";
// wasm-count.mjs). Each reserves about 10 GiB of the renderer's address space, which runs out at about a hundred.
if (process.env.WASM_COUNT) {
  const { wasmCountScript } = await import("./wasm-count.mjs");
  const watch = async (context) => { await context.addInitScript(wasmCountScript); context.on("page", (p) => {
      p.on("console", (m) => { if (m.text().startsWith("WASM")) console.log(m.text()); });
      // Whether a frame of another origin has a renderer process of its own: only such a frame takes a session of its own.
      p.on("framenavigated", async (f) => { if (f === p.mainFrame()) return; const own = await context.newCDPSession(f).then((s) => (s.detach().catch(() => {}), true), () => false); console.log(`WASM FRAME ${new URL(f.url()).origin} ${own ? "own process" : "the page's process"}`); });
    }); return context; };
  for (const name of ["chromium"]) {
    const launch = playwright[name].launch.bind(playwright[name]);
    playwright[name].launch = async (...args) => {
      const browser = await launch(...args);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (...a) => watch(await newContext(...a));
      browser.newPage = async (...a) => (await browser.newContext(...a)).newPage();
      return browser;
    };
  }
}
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".gz": "application/gzip", ".holo": "application/octet-stream" };

// A stand-in for Prism IDE as it is published: a listing of its files by BLAKE3 label, its own label the label of that
// listing. It is served from another origin (ideSite, below), as the IDE's own site serves it, and does what an IDE
// inside a holospace does: it asks over holospace-ide/1 and records what it was answered.
// The project on disk of a holospace served for editing (dev.mjs), as prism-code's serve() lists it at
// /_hologram/workspace.json and takes a write of one file of it there: what was written, and from which site.
// The server's live event for a change it served (prism-code serve(), /_hologram/live), as an event stream carries it.
const LIVE_EVENT = 'event: holo\ndata: {"page":false}\n\n';
const disk = { live: new Set(), connected: 0, files: [{ path: "README.md", text: "# a project" }, { path: "app/lexlean.toml", text: 'entrypoints = ["src/App.lex.tex"]' }, { path: "app/src/App.lex.tex", text: "on disk" }], posted: [] };
const standIn = await (async () => {
  const { labelOf } = await import("../store.mjs");
  const enc = new TextEncoder();
  const main = `
    const out = (window.result = {});
    const reach = (get) => { try { get(); return "reached"; } catch { return "walled"; } };
    try {
      // Walled: nothing of the page that frames it is reachable from here.
      out.parent = { document: reach(() => window.parent.document.title), host: reach(() => window.parent.holospaceHost.space) };
      parent.postMessage({ holospaceIde: "hello", protocol: "holospace-ide/1" }, "*");
      const connect = await new Promise((done) => addEventListener("message", (event) => { if (event.source === parent && event.data?.holospaceIde === "connect") done(event); }));
      const port = connect.ports[0];
      const given = connect.data;
      out.connect = { protocol: given.protocol, app: { address: given.app.address, name: given.app.name, from: given.app.from, bytes: given.app.holo?.length ?? null }, space: given.space, limits: given.limits, writable: given.store?.writable };
      let next = 0;
      const waiting = new Map();
      port.onmessage = ({ data }) => { if (data?.event) { (out.events ??= []).push(data); return; } const waiter = waiting.get(data.id); if (!waiter) return; waiting.delete(data.id); if (data.ok) waiter.resolve(data.value); else waiter.reject(Object.assign(new Error(data.error.message), { code: data.error.code })); };
      const call = (name, ...args) => new Promise((resolve, reject) => { const id = ++next; waiting.set(id, { resolve, reject }); port.postMessage({ id, call: name, args }); });
      const codeOf = (promise) => promise.then(() => "answered", (error) => error.code);
      const enc = new TextEncoder();
      const dec = new TextDecoder();
      await call("workspace.writeFiles", [["src/App.lex.tex", enc.encode("edited in the IDE")]]);
      out.read = dec.decode(await call("workspace.readFile", "src/App.lex.tex"));
      out.listed = await call("workspace.readDirectory", "");
      out.root = (await call("workspace.stat", "")).type;
      await call("storage.writeFile", "/prism-ide/settings.json", enc.encode("{}"));
      out.settings = dec.decode(await call("storage.readFile", "/prism-ide/settings.json"));
      out.refused = { grants: await codeOf(call("storage.readFile", "/grants")), store: await codeOf(call("store.getBlob", "x")), key: await codeOf(call("keys.sign", "x")) };
      out.replace = await call("replace", given.app.holo);
      const altered = given.app.holo.slice();
      altered[altered.length >> 1] ^= 1;
      out.altered = await call("replace", altered);
      const tried = await call("run.open", given.app.holo);
      out.tried = { verdict: tried.verdict, handle: typeof tried.handle };
    } catch (error) { out.error = String(error?.code ?? error?.message ?? error); }
    out.done = true;
`;
  const files = new Map([
    ["edit/ide/index.html", enc.encode('<!doctype html><meta charset="utf-8"><title>A stand-in IDE</title><script type="module" src="./main.mjs"></script>')],
    ["edit/ide/main.mjs", enc.encode(main)],
  ]);
  const listing = enc.encode(JSON.stringify({ schema: "prism-ide/offline-site/1", commit: "0".repeat(40), files: Object.fromEntries([...files].map(([path, bytes]) => [path, { kappa: labelOf(bytes), bytes: bytes.length }])), parts: { workbench: ["edit/ide/index.html", "edit/ide/main.mjs"] } }));
  files.set("offline.json", listing);
  return { files, label: labelOf(listing), asked: [], labelOf };
})();

// Prism IDE itself, for the test of the whole edit loop. HOLOSPACE_IDE_SITE names a folder PrismPM's IDE tools wrote
// (ide/tools/build-offline-site.mjs: its ide.json names its label), served here by path: an IDE before it is published.
// Without it, it is the IDE this repository pins (ide.json), taken by its label from the store it is published in,
// through this server, and kept on disk between runs: every file is still held to its label by the page.
const realIde = await (async () => {
  const site = process.env.HOLOSPACE_IDE_SITE;
  // The site's own store (its ide.json names it, "kappa/"): the listing and every file are read from it by label,
  // as from the published store, so a local build is served exactly as the pinned one is.
  if (site) { const named = JSON.parse(await readFile(join(site, "ide.json"), "utf8")); return { label: named.kappa, site, store: named.store ?? "kappa/" }; }
  const pinned = JSON.parse(await readFile(join(root, "ide.json"), "utf8"));
  return { label: pinned.label, upstream: new URL(pinned.store, pinned.source).href, store: pinned.store, kept: join(tmpdir(), "holospace-real-ide") };
})();
async function realIdeFile(path) {
  if (realIde.site) return readFile(resolve(realIde.site, path));
  const hex = /^[0-9a-f]{64}$/.exec(path.slice(realIde.store.length))?.[0];
  if (!path.startsWith(realIde.store) || !hex) throw new Error("not a file of the store");
  const kept = join(realIde.kept, hex);
  try { return await readFile(kept); } catch { /* not kept yet */ }
  if (!realIdeFetches.has(hex)) realIdeFetches.set(hex, fetchRealIdeFile(hex, kept).finally(() => realIdeFetches.delete(hex)));
  return realIdeFetches.get(hex);
}
// One fetch per file at a time. The store is GitHub Pages, which now and then answers a file it holds with an error (a
// CI run saw a 404 for a file that answered 200 minutes later), so an answer that is not the file is asked again, a
// few times, before the test is told. What is kept is still held to its label by the page, never trusted here.
const realIdeFetches = new Map();
async function fetchRealIdeFile(hex, kept) {
  let last;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt > 0) await new Promise((done) => setTimeout(done, 500 * 2 ** attempt));
    try {
      const response = await fetch(realIde.upstream + hex);
      if (!response.ok) { last = `answered ${response.status}`; continue; }
      const bytes = new Uint8Array(await response.arrayBuffer());
      await mkdir(realIde.kept, { recursive: true });
      await writeFile(kept, bytes);
      return bytes;
    } catch (error) { last = String(error?.message ?? error); }
  }
  console.log(`# ${realIde.upstream}${hex}: ${last} after 5 tries`);
  throw new Error(`${realIde.upstream}${hex} ${last}`);
}

// "Offline" is the server refusing every connection: a real network failure, the same in every engine.
let down = false;
// A later release, as precache.json would say after a deploy: the same files under another version, but for the page, which is marked.
let later = false;
// What /ide.json answers: null is "no default", as a site with no ide.json.
let ideDefault = null;
// What /origin.json answers: null is "no domain", every holospace at the shell's one origin.
let originSetting = null;
// A Prism store as prism-code push writes one: objects at /store/<64 hex of their label>.
const storeObjects = new Map();
const server = createServer(async (request, response) => {
  if (down) return request.socket.destroy();
  try {
    const pathname = new URL(request.url, "http://localhost").pathname.replace(/\/$/, "/index.html");
    // An altered copy of a real app, made here so no altered file is kept on disk.
    // The shape of a published Hologram "holo-game": a JSON record that carries a ROM.
    if (pathname === "/fixtures/game.holo") {
      response.setHeader("content-type", types[".holo"]);
      return response.end(JSON.stringify({ format: "holo-game", v: 1, title: "A test ROM", system: "gb", rom: "AAAA" }));
    }
    if (pathname === "/fixtures/altered.holo") {
      const altered = new Uint8Array(await readFile(join(root, "fixtures/Calculator.holo")));
      altered[altered.length >> 1] ^= 1;
      response.setHeader("content-type", types[".holo"]);
      return response.end(altered);
    }
    // The page's default IDE is answered from here, never from the repository's own ide.json: a test
    // neither depends on the label the repository pins nor writes or removes that file.
    if (pathname === "/_hologram/live") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.write(LIVE_EVENT);
      disk.live.add(response);
      disk.connected += 1;
      request.on("close", () => disk.live.delete(response));
      return;
    }
    if (pathname === "/_hologram/workspace.json") {
      response.setHeader("content-type", "application/json");
      if (request.method !== "POST") return response.end(JSON.stringify({ schema: "prism/template-workspace/1", model: "app", files: disk.files, skipped: [] }));
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      disk.posted.push({ ...JSON.parse(Buffer.concat(chunks).toString("utf8")), type: request.headers["content-type"], site: request.headers["sec-fetch-site"] ?? null });
      return response.end(JSON.stringify({ written: true }));
    }
    if (pathname.startsWith("/store/")) {
      const bytes = storeObjects.get(pathname.slice("/store/".length));
      if (!bytes) { response.statusCode = 404; return response.end("not in the store"); }
      response.setHeader("content-type", "application/octet-stream");
      return response.end(bytes);
    }
    if (pathname === "/origin.json") {
      if (originSetting === null) { response.statusCode = 404; return response.end("no domain"); }
      response.setHeader("content-type", types[".json"]);
      return response.end(JSON.stringify(originSetting));
    }
    if (pathname === "/ide.json") {
      if (ideDefault === null) { response.statusCode = 404; return response.end("no default"); }
      response.setHeader("content-type", types[".json"]);
      return response.end(JSON.stringify(ideDefault));
    }
    if (pathname === "/precache.json" && later) {
      const manifest = JSON.parse(await readFile(join(root, "precache.json"), "utf8"));
      response.setHeader("content-type", types[".json"]);
      const { "./": _page, ...sums } = manifest.sums;
      return response.end(JSON.stringify({ ...manifest, version: `${manifest.version}-later`, sums }));
    }
    if (pathname === "/index.html" && later) {
      response.setHeader("content-type", types[".html"]);
      return response.end(`${await readFile(join(root, "index.html"), "utf8")}<meta name="holospace-release" content="later">`);
    }
    if (pathname.startsWith("/real-ide/")) {
      const path = pathname.slice("/real-ide/".length);
      response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
      return response.end(await realIdeFile(path));
    }
    if (pathname.startsWith("/stand-in-ide/")) {
      const path = pathname.slice("/stand-in-ide/".length);
      standIn.asked.push(path);
      if (!standIn.files.has(path)) { response.statusCode = 404; return response.end("not published"); }
      response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
      return response.end(standIn.files.get(path));
    }
    // A frame that says it is a View (the preview diagnostics test): a page of its own, framed sandboxed by the page.
    if (pathname === "/forger.html") {
      response.setHeader("content-type", types[".html"]);
      return response.end('<!doctype html><meta charset="utf-8"><script>parent.postMessage({ holospaceViewError: { kind: "uncaught-exception", message: "forged by another frame", path: "index.html" } }, "*"); parent.postMessage({ forgedAll: true }, "*");</script>');
    }
    // A page that is not the shell: it has nothing but an import of the library.
    if (pathname === "/other-page.html") {
      response.setHeader("content-type", types[".html"]);
      return response.end('<!doctype html><meta charset="utf-8"><title>Another page</title><script type="module">import * as library from "./holospace.bundle.mjs"; window.library = library;</script>');
    }
    // Another site that carries the library: it serves the files library.json lists, and nothing else of ours.
    if (pathname.startsWith("/carried/")) {
      const wanted = pathname.slice("/carried/".length);
      if (wanted === "page.html") {
        response.setHeader("content-type", types[".html"]);
        return response.end('<!doctype html><meta charset="utf-8"><title>A site that carries the library</title><script type="module">import * as library from "./holospace.bundle.mjs"; window.library = library;</script>');
      }
      const listed = JSON.parse(await readFile(join(root, "library.json"), "utf8")).files.map((file) => file.path);
      if (!listed.includes(wanted)) { response.statusCode = 404; return response.end("not carried"); }
      response.setHeader("content-type", types[extname(wanted)] ?? "application/octet-stream");
      return response.end(await readFile(join(root, wanted)));
    }
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    // An app's published folder answers any origin, as GitHub Pages does (Access-Control-Allow-Origin: *): the IDE, on its
    // own site, reads the app's model from where the app is published.
    if (pathname.startsWith("/fixtures/")) response.setHeader("access-control-allow-origin", "*");
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
// The IDE's own site: another origin (another port), so the browser walls the IDE off from the holospace's page.
// It serves a build as the site's service worker does, at /b/<label hex>/<path>: the stand-in IDE (/stand-in/), and
// Prism IDE itself (/real/), whose listing and files are taken from its store by label (realIdeFile).
const ideSite = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const stand = /^\/stand-in\/b\/([0-9a-f]{64})\/(.+)$/.exec(pathname);
    if (stand && stand[1] === standIn.label.slice(7) && standIn.files.has(stand[2])) {
      standIn.asked.push(stand[2]);
      response.setHeader("content-type", types[extname(stand[2])] ?? "application/octet-stream");
      return response.end(standIn.files.get(stand[2]));
    }
    const real = /^\/real\/b\/([0-9a-f]{64})\/(.+)$/.exec(pathname);
    if (real && realIde.store) {
      // A local site may carry no store (tools/build-kappa-store.mjs is a step of its own): its listing is then its
      // offline.json, and each file is the one at its path. The page holds every file to its label either way.
      const local = (path, fallback) => realIdeFile(realIde.store + path).catch((error) => { if (!realIde.site) throw error; return readFile(resolve(realIde.site, fallback)); });
      const listing = JSON.parse(new TextDecoder().decode(await local(real[1], "offline.json")));
      const file = listing.files?.[real[2]];
      if (file) {
        response.setHeader("content-type", types[extname(real[2])] ?? "application/octet-stream");
        return response.end(await local(file.kappa.slice(7), real[2]));
      }
    }
    response.writeHead(404).end();
  } catch { response.writeHead(404).end(); }
});
// 127.0.0.2, not 127.0.0.1: another site, not only another origin, as the IDE's own site is in production
// (uor-foundation.github.io against hologram-technologies.github.io; github.io is a public suffix). The browser then gives
// the IDE a process of its own, with its own WebAssembly address space: sharing the apps' process, its Lean and LexLean
// workers and an app's guest ran it out ("Cannot allocate Wasm memory for new instance", test 83).
await new Promise((done) => ideSite.listen(0, "127.0.0.2", done));
const ideUrl = `http://127.0.0.2:${ideSite.address().port}/`;
// Read before any test is registered: a test registered after an await can find the server already closed.
const corpus = JSON.parse(await readFile(join(root, "corpus/manifest.json"), "utf8"));
test.after(() => { for (const listener of disk.live) listener.end(); server.close(); ideSite.close(); });

const ready = (page) => page.waitForFunction(() => window.holospace?.ready === true);
// A View's own frame: the sandboxed one view.html makes inside the page's #view (view.mjs, mountView).
const viewFrame = (page) => page.frames().find((f) => /\/view\.html\?view=/.test(f.parentFrame()?.url() ?? ""));
async function open(page, source) {
  await page.fill("#source", source);
  await page.evaluate(() => { window.holospace.opened = null; });
  await page.click("#open button");
  await page.waitForFunction(() => window.holospace.opened !== null);
  return page.evaluate(() => window.holospace.opened);
}

for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: opens, verifies, answers, blocks an altered app, and works offline`, async () => {
    const browser = await playwright[name].launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const kernels = await page.evaluate(() => window.holospace.kernels);
      assert.deepEqual(Object.keys(kernels.kernels).sort(), ["admission", "capabilityGate", "command", "commandLine", "ideBoundary", "isolation", "launchVerdict", "lifecycle", "process", "programImports", "routing"]);

      const good = await open(page, "./fixtures/Calculator.holo");
      assert.equal(good.verdict, "verified");
      assert.equal(good.replay.passed, good.replay.total);
      assert.equal(await page.isVisible("#ask"), true);
      await page.click("#ask button");
      await page.waitForFunction(() => window.holospace.answers.length === 1);
      assert.match(await page.textContent("#answer"), /\S/);

      const altered = await open(page, "./fixtures/altered.holo");
      assert.equal(altered.verdict, "blocked");
      assert.equal(await page.isVisible("#ask"), false, "an unverified app offers nothing to run");
      assert.match(await page.textContent("#verdict-line"), /does not run/);

      // By name. The Calculator was opened above, so it is in this browser's store and no source is asked.
      const named = await open(page, "blake3:4efe02106778d44a469cc0fc8f6998167af7c9075a3ac605c150098c0f5243bb ./fixtures/altered.holo ./fixtures/Calculator.holo");
      assert.equal(named.verdict, "verified");
      assert.deepEqual(named.admitted.trail, [{ source: "store", answer: "accept" }]);
      // A name the store does not hold goes to its sources, through admission: wrong bytes are retried past, then rejected.
      const paymentV5 = "blake3:" + await page.evaluate(async () => {
        const { blake3Hex } = await import("./vendor/prism-code/src/blake3.mjs");
        return blake3Hex(new Uint8Array(await (await fetch("./fixtures/PaymentApproval.v5.holo")).arrayBuffer()));
      });
      const fetched = await open(page, `${paymentV5} ./fixtures/altered.holo ./fixtures/PaymentApproval.v5.holo`);
      assert.equal(fetched.verdict, "verified");
      assert.deepEqual(fetched.admitted.trail.map((t) => t.answer), ["retry", "accept"]);
      const wrong = await open(page, `blake3:${"1".repeat(64)} ./fixtures/altered.holo`);
      assert.equal(wrong.error, "admission.rejected");

      // The kernels answer from the page as they do in Node.
      assert.equal(await page.evaluate(() => window.holospace.decide("capabilityGate", "network yes no yes yes yes node no")), "relayed");

      // Offline: the service worker has kept everything the first visit used.
      // One visit is enough: the worker keeps the whole shell at install, and the app as it passed.
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      await open(page, "./fixtures/Calculator.holo");
      down = true;
      await reloadOffline(page, name, { up: () => { down = false; } });
      await ready(page);
      assert.notEqual(await page.evaluate(() => window.holospace.kernels), null, "the kernels open with no network");
      const offline = await open(page, "./fixtures/Calculator.holo");
      assert.equal(offline.verdict, "verified");
      await page.click("#ask button");
      await page.waitForFunction(() => window.holospace.answers.length === 1);
      console.log(`# ${name}: app verified and interactive offline in ${offline.ms} ms`);
      assert.deepEqual(errors, []);
    } finally { down = false; await browser.close(); }
  });
}

// The View mount: a verified app's own page runs in a sandboxed frame, asks the
// app through the shell, reaches the network as a web page does, keeps its own
// store, and can reach nothing of the shell.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a verified app is used through its own View, which is sealed off from the shell and keeps its own store`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);

      const opened = await open(page, "./kernels/holospace-kernel.holo");
      assert.equal(opened.verdict, "verified");
      await page.waitForFunction(() => window.holospace.mounted === true);
      // view.html, a page of the shell's origin, holds the View's own frame: sandboxed, with no origin of its own.
      assert.match(page.frames().find((f) => f.parentFrame() === page.mainFrame())?.url() ?? "", /\/view\.html\?view=/);
      assert.equal(await page.frameLocator("#view").locator("iframe").getAttribute("sandbox"), "allow-scripts allow-forms");
      const view = page.frameLocator("#view").frameLocator("iframe");
      // The kernel's page is prism-code's template 2 page: a composer (#request, #send) and a thread of answers.
      await view.locator("#send:not([disabled])").waitFor();
      // Typed key by key. The field is focused directly: in Firefox, Playwright's click and fill() do not reach
      // a field of a sandboxed frame that sits below the visible page, though a visitor's own typing does.
      const ask = async (request, answer) => {
        await page.locator("#view").scrollIntoViewIfNeeded();
        await view.locator("#request").focus();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.type(request);
        await view.locator("#send").click();
        await view.locator("#thread li:not([data-pending])", { hasText: new RegExp(`^${answer}$`) }).waitFor();
      };
      await ask("gate network yes no yes yes yes node no", "relayed");
      await ask("lifecycle suspended 2 1 resume", "refused");
      assert.equal(await page.evaluate(() => window.holospace.intents), 2, "both answers came through the shell, from the verified app");

      // From inside the frame: the network a web page has (an https host, answered here by the test), and no way to
      // the shell: not its page, its caches, its service worker or its own site. Its storage is its own.
      await page.route("https://view-network.test/**", (route) => route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: "pong" }));
      const frame = viewFrame(page);
      const inside = await frame.evaluate(async (shellSite) => {
        const attempt = async (run) => { try { await run(); return "reached"; } catch (error) { return "refused"; } };
        localStorage.setItem("kept", "yes");
        const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
        await holospace.store.set("device", key);
        return {
          origin: self.origin,
          https: await fetch("https://view-network.test/ping").then((r) => r.text(), () => "refused"),
          shellSite: await attempt(() => fetch(shellSite)),
          image: await new Promise((done) => { const i = new Image(); i.onload = () => done("reached"); i.onerror = () => done("refused"); i.src = "/shell.css"; }),
          parent: await attempt(() => parent.document.title),
          caches: await attempt(() => caches.keys()),
          worker: await attempt(() => navigator.serviceWorker.register("/sw.js")),
        };
      }, new URL("shell.css", url).href);
      assert.deepEqual(inside, { origin: "null", https: "pong", shellSite: "refused", image: "refused", parent: "refused", caches: "refused", worker: "refused" });
      assert.equal(await page.evaluate(() => localStorage.getItem("kept")), null, "the app's storage is not the shell's");

      // Opened again, the app finds what it kept: its localStorage, and a key that never left the browser's keeping.
      const again = await open(page, "./kernels/holospace-kernel.holo");
      assert.equal(again.verdict, "verified");
      await page.waitForFunction(() => window.holospace.mounted === true);
      const kept = await viewFrame(page).evaluate(async () => {
        const key = await holospace.store.get("device");
        const data = new Uint8Array([1, 2, 3]);
        const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, data);
        return {
          local: localStorage.getItem("kept"), named: localStorage.kept, listed: Object.keys(localStorage),
          extractable: key.privateKey.extractable, signs: await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key.publicKey, signature, data),
          keys: await holospace.store.keys(), entries: (await holospace.store.entries("dev")).map(([name]) => name),
        };
      });
      assert.deepEqual(kept, { local: "yes", named: "yes", listed: ["kept"], extractable: false, signs: true, keys: ["device"], entries: ["device"] });

      // An altered app gets no View at all, and opening another app unmounts the previous one.
      const altered = await open(page, "./fixtures/altered.holo");
      assert.equal(altered.verdict, "blocked");
      assert.equal(await page.isVisible("#mount"), false);
      assert.equal(await page.getAttribute("#view", "srcdoc"), null);

      const calculator = await open(page, "./fixtures/Calculator.holo");
      assert.equal(calculator.verdict, "verified");
      await page.waitForFunction(() => window.holospace.mounted === true);
      assert.equal(await page.frameLocator("#view").frameLocator("iframe").locator("h1").textContent(), "Calculator");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// The host in the page: a verified app runs in a holospace whose identity, life and journal the kernel governs.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a verified app runs in a holospace: identity by architecture, a life the kernel decides, a journal that follows it`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const space = () => page.evaluate(() => window.holospace.space);
      const settle = (check, arg) => page.waitForFunction(check, arg);
      const askRaw = async () => {
        const before = await page.evaluate(() => window.holospace.answers.length);
        await page.click("#ask button");
        await settle((n) => window.holospace.answers.length > n, before);
        return page.textContent("#answer");
      };
      const life = async (action) => {
        await page.evaluate(() => { document.getElementById("life-answer").textContent = ""; });
        await page.click(`#life button[data-action="${action}"]`);
        await settle((a) => document.getElementById("life-answer").textContent.startsWith(a + ":"), action);
        return (await page.textContent("#life-answer")).split(": ")[1];
      };

      await open(page, "./fixtures/Calculator.holo");
      const first = await space();
      assert.match(first.id, /^blake3:[0-9a-f]{64}$/);
      assert.deepEqual([first.arch, first.phase, first.saved, first.journal], ["riscv64", "running", 0, 0]);

      assert.match(await askRaw(), /ok/);
      await settle(() => window.holospace.space.journal === 1);

      // Suspended: the app does not answer, and nothing is journaled.
      assert.equal(await life("suspend"), "paused");
      assert.deepEqual([(await space()).phase, (await space()).saved], ["suspended", 1]);
      assert.match(await askRaw(), /refused: holospace\.not-running/);
      assert.equal(await life("suspend"), "refused");
      assert.equal(await life("resume"), "resumed");
      await settle(() => window.holospace.space.journal === 1);
      assert.match(await askRaw(), /ok/);
      await settle(() => window.holospace.space.journal === 2);

      // Another architecture is another holospace: its own identity, its own empty journal.
      await page.selectOption("#arch", "aarch64");
      await settle(() => window.holospace.space.arch === "aarch64");
      const second = await space();
      assert.notEqual(second.id, first.id);
      assert.deepEqual([second.phase, second.saved, second.journal], ["running", 0, 0]);
      // Back to the first: the same identity, and everything it had.
      await page.selectOption("#arch", "riscv64");
      await settle(() => window.holospace.space.arch === "riscv64");
      const again = await space();
      assert.deepEqual([again.id, again.phase, again.saved, again.journal], [first.id, "running", 1, 2]);

      // Terminated is final: nothing restarts it and the app no longer answers.
      assert.equal(await life("terminate"), "ended");
      for (const action of ["start", "resume", "suspend", "terminate"]) assert.equal(await life(action), "refused");
      assert.match(await askRaw(), /refused: holospace\.not-running/);
      assert.equal((await space()).journal, 0);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Formats beyond the registry's: holo v5 opens like v4; a Hologram archive is named and never opened.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a holo v5 opens verified with its View, and a Hologram archive is refused by name`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);

      for (const fixture of ["./fixtures/Calculator.v5.holo", "./fixtures/PaymentApproval.v5.holo"]) {
        const opened = await open(page, fixture);
        assert.deepEqual([opened.verdict, opened.format, opened.kind, opened.error], ["verified", 5, "prism-v5", null], fixture);
        assert.equal(opened.replay.passed, opened.replay.total, fixture);
        await page.waitForFunction(() => window.holospace.mounted === true);
        assert.equal(await page.isVisible("#ask"), true);
      }
      assert.match(await page.textContent("#verdict-line"), /claims no signer/);

      // A holo whose signed statements do not verify is blocked: these are placeholder bytes naming no key it was given.
      const signed = await open(page, "./fixtures/Calculator.v5.signed.holo");
      assert.deepEqual([signed.verdict, signed.facts.signature, signed.error], ["blocked", "invalid", "signature.key.unknown"]);
      assert.match(await page.textContent("#verdict-line"), /signed statement.*does not verify \(signature\.key\.unknown\)/);
      assert.equal(await page.isVisible("#ask"), false);

      const game = await open(page, "./fixtures/game.holo");
      assert.deepEqual([game.verdict, game.kind, game.error], ["blocked", "hologram", "format.hologram"]);
      assert.match(await page.textContent("#verdict-line"), /Hologram archive, not a Prism app/);
      assert.equal(await page.isVisible("#ask"), false);
      assert.equal(await page.isVisible("#mount"), false);
      assert.equal(await page.isVisible("#space"), false);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// How long one key takes to come back as an echo: 20 keys at random moments, each sent as the terminal
// sends a key. Logged, not asserted: it depends on the machine. Runs in the page.
const echoTimes = async () => {
  const times = [];
  for (let i = 0; i < 20; i++) {
    await new Promise((done) => setTimeout(done, 40 + 40 * Math.random()));
    const before = window.holospace.linux.screen.length;
    const started = performance.now();
    window.holospace.linux.type("k");
    while (window.holospace.linux.screen.length === before) await window.holospace.linux.printed();
    times.push(performance.now() - started);
  }
  // Ctrl-U: the typed keys are taken back off the line.
  await window.holospace.linux.type(String.fromCharCode(21));
  times.sort((x, y) => x - y);
  return { median: times[10], p90: times[18] };
};

// The Linux machine: resumed from the published snapshot, never booted here, with a life the kernel decides.
// Needs machine/dist, which `npm run machine` builds.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: Linux resumes from the published snapshot, shares files both ways, and suspends and resumes with its state`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const long = { timeout: 180_000 };
      const screenHas = (text) => page.waitForFunction((t) => window.holospace.linux.screen.includes(t), text, long);
      const type = async (line) => { await page.fill("#term-in", line); await page.press("#term-in", "Enter"); };
      const life = async (action) => {
        await page.evaluate(() => { document.getElementById("linux-answer").textContent = ""; });
        await page.click(`#linux-life button[data-action="${action}"]`);
        await page.waitForFunction((a) => document.getElementById("linux-answer").textContent.startsWith(a + ":") || document.getElementById("linux-answer").textContent.startsWith("refused"), action, long);
        return (await page.textContent("#linux-answer")).split(": ")[1];
      };

      await page.click("#linux-open");
      await page.waitForFunction(() => window.holospace.linux.timings !== null, null, long);
      const linux = await page.evaluate(() => ({ space: window.holospace.linux.space, timings: window.holospace.linux.timings }));
      assert.deepEqual([linux.space.arch, linux.space.phase, linux.space.saved], ["riscv64", "running", 0]);
      assert.deepEqual(linux.timings.trail.map((t) => t.answer), ["accept"], "the snapshot came in by name, through admission");
      console.log(`# ${name}: Linux resumed in ${linux.timings.totalMs} ms (fetch ${linux.timings.fetchMs}, unpack and check ${linux.timings.checkMs}, emulator ${linux.timings.loadMs}, resume ${linux.timings.resumeMs})`);

      // It is a real shell, already at its prompt.
      await type("echo hi-$((2+3)); KEEP=kept-$((4*4))");
      await screenHas("hi-5");
      // Its console is drawn by xterm, loaded when the machine was opened and held to its pinned labels.
      await page.waitForFunction(() => window.holospace.linux.xterm !== null, null, long);
      assert.equal(await page.evaluate(() => window.holospace.linux.xterm), "6.0.0");
      await page.waitForFunction(() => document.querySelector("#term .xterm-rows")?.textContent.includes("hi-5"), null, long);

      // Keys typed at the terminal itself reach the guest's tty one by one: it echoes each and edits the line.
      await page.click("#term");
      await page.keyboard.type("echo raw-$((6*7))x");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Enter");
      await screenHas("raw-42\n");
      assert.ok(!(await page.evaluate(() => window.holospace.linux.screen)).includes("raw-42x"), "the guest took the backspace");
      // How long one key takes to come back as an echo. Logged, not asserted: it depends on the machine.
      const echo = await page.evaluate(echoTimes);
      console.log(`# ${name}: a key comes back as an echo in ${echo.median.toFixed(1)} ms (median), ${echo.p90.toFixed(1)} ms (90th percentile)`);

      // The shared workspace, both ways.
      await page.evaluate(() => window.holospace.linux.write("note.txt", "from the page\n"));
      // The marker is computed by the shell, so it appears only once the command has run, not when it is echoed.
      await type("cat /workspace/note.txt; echo from-the-guest > /workspace/guest.txt; echo wrote-$((1+1))");
      await screenHas("from the page");
      await screenHas("wrote-2");
      assert.equal(await page.evaluate(() => window.holospace.linux.read("guest.txt")), "from-the-guest\n");

      // Suspend and resume are the kernel's to allow; the shell's variable shows the state came back.
      assert.equal(await life("suspend"), "paused");
      assert.equal(await page.isDisabled("#term-in"), true);
      assert.equal(await life("suspend"), "refused");
      assert.equal(await life("resume"), "resumed");
      await type("echo back-$KEEP");
      await screenHas("back-kept-16");

      // Terminated is final for this machine: it is gone, and nothing acts on it.
      const ended = linux.space.id;
      assert.equal(await life("terminate"), "ended");
      for (const action of ["resume", "suspend", "terminate"]) assert.equal(await life(action), "machine.closed");
      // The visitor is not locked out: opening Linux again begins a new machine, with a new identity.
      await page.evaluate(() => { window.holospace.linux.timings = null; });
      await page.click("#linux-open");
      await page.waitForFunction(() => window.holospace.linux.timings !== null, null, long);
      const next = await page.evaluate(() => window.holospace.linux.space);
      assert.notEqual(next.id, ended);
      assert.deepEqual([next.phase, next.saved], ["running", 0]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Durability: what a holospace had at its last suspend is still there after the page is reloaded.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a suspended app holospace and a suspended Linux machine both survive a reload`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const long = { timeout: 180_000 };
      const store = await page.evaluate(() => window.holospace.store);
      assert.equal(store.durable, true);
      console.log(`# ${name}: the store is ${store.kind}`);
      const click = async (selector, answerId, action) => {
        await page.evaluate((id) => { document.getElementById(id).textContent = ""; }, answerId);
        await page.click(`${selector} button[data-action="${action}"]`);
        await page.waitForFunction((id) => document.getElementById(id).textContent !== "", answerId, long);
        return (await page.textContent(`#${answerId}`)).split(": ")[1];
      };
      const askRaw = async () => {
        const before = await page.evaluate(() => window.holospace.answers.length);
        await page.click("#ask button");
        await page.waitForFunction((n) => window.holospace.answers.length > n, before);
      };

      // An app: two answers journaled, then suspended.
      await open(page, "./fixtures/Calculator.holo");
      const appId = (await page.evaluate(() => window.holospace.space)).id;
      await askRaw();
      await askRaw();
      await page.waitForFunction(() => window.holospace.space.journal === 2);
      assert.equal(await click("#life", "life-answer", "suspend"), "paused");

      // Linux: a shell variable set, a file written, then suspended and kept in the store.
      await page.click("#linux-open");
      await page.waitForFunction(() => window.holospace.linux.timings !== null, null, long);
      const linuxId = (await page.evaluate(() => window.holospace.linux.space)).id;
      const type = async (line) => { await page.fill("#term-in", line); await page.press("#term-in", "Enter"); };
      const screenHas = (text) => page.waitForFunction((t) => window.holospace.linux.screen.includes(t), text, long);
      await type("KEEP=across-$((6*7)); echo persisted > /workspace/kept.txt; echo set-$((1+2))");
      await screenHas("set-3");
      assert.equal(await click("#linux-life", "linux-answer", "suspend"), "paused");
      const kept = await page.evaluate(() => window.holospace.linux.kept);
      assert.ok(kept.chunks > 2000 && kept.stored < 400, `${kept.stored} of ${kept.chunks} chunks stored`);
      console.log(`# ${name}: suspend kept ${Math.round(kept.storedBytes / 1e6)} MB of ${Math.round(kept.bytes / 1e6)} MB as ${kept.stored} chunks in ${kept.ms} ms`);

      // Reload: a new page, new workers, nothing in memory.
      await page.reload();
      await ready(page);

      // Linux is still there, suspended, and resumes with what it had.
      await page.waitForFunction(() => window.holospace.linux.space !== null, null, long);
      const linux = await page.evaluate(() => window.holospace.linux.space);
      assert.deepEqual([linux.id, linux.phase, linux.saved, linux.recovered], [linuxId, "suspended", 1, "durable"]);
      const resumeStarted = Date.now();
      assert.equal(await click("#linux-life", "linux-answer", "resume"), "resumed");
      await type("echo back-$KEEP; cat /workspace/kept.txt");
      await screenHas("back-across-42");
      await screenHas("persisted");
      console.log(`# ${name}: Linux resumed after a reload and answered in ${Date.now() - resumeStarted} ms`);

      // A second suspend stores only what changed since the first.
      assert.equal(await click("#linux-life", "linux-answer", "suspend"), "paused");
      const second = await page.evaluate(() => window.holospace.linux.kept);
      assert.ok(second.stored < kept.stored, `the second suspend stored ${second.stored} chunks, the first ${kept.stored}`);
      console.log(`# ${name}: a second suspend stored ${Math.round(second.storedBytes / 1e5) / 10} MB in ${second.ms} ms`);

      // The app's holospace is suspended too, and its journal comes back on resume.
      await open(page, "./fixtures/Calculator.holo");
      const space = await page.evaluate(() => window.holospace.space);
      assert.deepEqual([space.id, space.phase, space.saved], [appId, "suspended", 1]);
      assert.equal(await click("#life", "life-answer", "resume"), "resumed");
      await page.waitForFunction(() => window.holospace.space.journal === 2);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Holo Linux: the same kernel booted here on Holo Linux's Debian root, in a real terminal, kept across a reload.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  // In WebKit on CI's Linux runners this boot sometimes never starts: nothing of the kernel's is printed in the whole
  // seven minutes, in about half the jobs, where a boot that starts is ready in about 24 s (issue #72). It is not
  // known why. It runs in Chromium and Firefox everywhere, and in WebKit off Linux; a person in WebKit may meet it.
  const debianSkip = name === "webkit" && process.platform === "linux" && "Holo Linux's boot to Debian sometimes never starts in WebKit on Linux (issue #72); it is tested in Chromium and Firefox";
  test(`${name}: Holo Linux boots in the tab to Debian's bash, answers in a terminal, and comes back after a reload`, { skip: debianSkip }, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const long = { timeout: 420_000 };
      const screenHas = (text) => page.waitForFunction((t) => window.holospace.linux.screen.includes(t), text, long);
      const type = async (line) => { await page.fill("#term-in", line); await page.press("#term-in", "Enter"); };
      const life = async (action) => {
        await page.evaluate(() => { document.getElementById("linux-answer").textContent = ""; });
        await page.click(`#linux-life button[data-action="${action}"]`);
        await page.waitForFunction(() => /^(\w+: |refused)/.test(document.getElementById("linux-answer").textContent), null, long);
        return (await page.textContent("#linux-answer")).split(": ")[1];
      };

      await page.click("#linux-boot");
      // The kernel's own messages are shown as it boots, then Holo Linux's bash prompt.
      await screenHas("Run /init as init process");
      await page.waitForFunction(() => window.holospace.linux.readyMs !== undefined, null, long);
      const booted = await page.evaluate(() => ({ space: window.holospace.linux.space, timings: window.holospace.linux.timings, readyMs: window.holospace.linux.readyMs }));
      assert.deepEqual([booted.space.arch, booted.space.phase], ["riscv64", "running"]);
      assert.deepEqual(booted.timings.trail.map((t) => t.answer), ["accept", "accept", "accept"], "kernel, root and layer came in by name, through admission");
      console.log(`# ${name}: Holo Linux ready in ${booted.readyMs} ms (fetch ${booted.timings.fetchMs}, check ${booted.timings.checkMs}, emulator ${booted.timings.loadMs}, disk ${booted.timings.assembleMs}, then the boot)`);
      // xterm.js draws on the next frames, so the drawn prompt is waited for.
      await page.waitForFunction(() => document.getElementById("term").textContent.includes("root@holo"), null, { timeout: 30_000 });

      // It is Debian's bash on Linux 6.6.
      await type("echo sh=$0; cat /etc/debian_version; uname -sr; echo done-$((2*21))");
      await screenHas("done-42");
      const screen = await page.evaluate(() => window.holospace.linux.screen);
      assert.match(screen, /sh=-?bash/);
      assert.match(screen, /\n13\.\d+\n/);
      assert.match(screen, /Linux 6\.6\.0/);

      // Keys typed at the terminal reach the guest's tty one by one.
      await page.click("#term");
      await page.keyboard.type("echo key-$((6*7))x");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Enter");
      await screenHas("key-42\n");
      const echo = await page.evaluate(echoTimes);
      console.log(`# ${name}: Holo Linux: a key comes back as an echo in ${echo.median.toFixed(1)} ms (median), ${echo.p90.toFixed(1)} ms (90th percentile)`);

      // Suspended, kept, and back after a reload with what it had.
      await type("KEEP=holo-$((5*5)); echo kept > /root/kept.txt; echo set-$((1+2))");
      await screenHas("set-3");
      assert.equal(await life("suspend"), "paused");
      const kept = await page.evaluate(() => window.holospace.linux.kept);
      console.log(`# ${name}: Holo Linux suspend kept ${Math.round(kept.storedBytes / 1e6)} MB new of ${Math.round(kept.bytes / 1e6)} MB in ${kept.ms} ms`);
      const id = booted.space.id;
      await page.reload();
      await ready(page);
      await page.waitForFunction(() => window.holospace.linux.space !== null, null, long);
      const seen = await page.evaluate(() => window.holospace.linux.space);
      assert.deepEqual([seen.id, seen.phase], [id, "suspended"]);
      const resumed = Date.now();
      assert.equal(await life("resume"), "resumed");
      await type("echo back-$KEEP; cat /root/kept.txt");
      await screenHas("back-holo-25");
      await screenHas("kept\n");
      console.log(`# ${name}: Holo Linux resumed after a reload and answered in ${Date.now() - resumed} ms`);
      assert.equal(await life("terminate"), "ended");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// x86-64 Linux on v64: Alpine from its official ISO, booted here, in the same terminal, kept across a reload.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  // In WebKit on CI's runners, v64 often never reaches Alpine's prompt within twenty minutes, though it boots there in
  // about 90 s when it does (and in Chromium and Firefox every time). v64 is the older engine; Alpine in WebKit is covered
  // by the test after this one, on Hologram's own x86-64 core, which is what the Holo Linux catalog runs.
  const v64Skip = name === "webkit" && "v64's boot to Alpine's prompt does not finish reliably in WebKit on CI's runners; Alpine in WebKit is tested on Hologram's x86-64 core";
  test(`${name}: x86-64 Linux boots on v64 to Alpine's root shell, answers, and comes back after a reload`, { skip: v64Skip }, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      // Firefox boots v64's Alpine in about six minutes on a desktop (measured 353 s), more on CI's runners.
      const long = { timeout: name === "chromium" ? 600_000 : 1_200_000 };
      const screenHas = (text) => page.waitForFunction((t) => window.holospace.linux.screen.includes(t), text, long);
      const type = async (line) => { await page.fill("#term-in", line); await page.press("#term-in", "Enter"); };
      const life = async (action) => {
        await page.evaluate(() => { document.getElementById("linux-answer").textContent = ""; });
        await page.click(`#linux-life button[data-action="${action}"]`);
        await page.waitForFunction(() => /^(\w+: |refused)/.test(document.getElementById("linux-answer").textContent), null, long);
        return (await page.textContent("#linux-answer")).split(": ")[1];
      };

      await page.click("#linux-v64");
      await page.waitForFunction(() => window.holospace.linux.readyMs !== undefined, null, long);
      const booted = await page.evaluate(() => ({ space: window.holospace.linux.space, timings: window.holospace.linux.timings, readyMs: window.holospace.linux.readyMs }));
      assert.deepEqual([booted.space.arch, booted.space.phase], ["x86_64", "running"]);
      assert.deepEqual(booted.timings.trail.map((t) => t.answer), ["accept", "accept", "accept"], "ISO, kernel and initramfs came in by name, through admission");
      console.log(`# ${name}: x86-64 Linux ready in ${booted.readyMs} ms (fetch and check ${booted.timings.fetchMs}, emulator ${booted.timings.loadMs}, then the boot)`);

      // It is Alpine on a 64-bit Linux kernel.
      await type("uname -m; uname -r; cat /etc/alpine-release; echo done-$((2*21))");
      await screenHas("done-42");
      const screen = await page.evaluate(() => window.holospace.linux.screen);
      assert.match(screen, /\nx86_64\n/);
      assert.match(screen, /\n3\.24\.\d+\n/);

      // Keys typed at the terminal reach the guest's tty one by one.
      await page.click("#term");
      await page.keyboard.type("echo key-$((6*7))x");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Enter");
      await screenHas("key-42\n");
      const echo = await page.evaluate(echoTimes);
      console.log(`# ${name}: x86-64 Linux: a key comes back as an echo in ${echo.median.toFixed(1)} ms (median), ${echo.p90.toFixed(1)} ms (90th percentile)`);

      // Suspended, kept, and back after a reload with what it had.
      await type("KEEP=x64-$((5*5)); echo kept > /root/kept.txt; echo set-$((1+2))");
      await screenHas("set-3");
      assert.equal(await life("suspend"), "paused");
      const kept = await page.evaluate(() => window.holospace.linux.kept);
      console.log(`# ${name}: x86-64 Linux suspend kept ${Math.round(kept.storedBytes / 1e6)} MB new of ${Math.round(kept.bytes / 1e6)} MB in ${kept.ms} ms`);
      const id = booted.space.id;
      await page.reload();
      await ready(page);
      await page.waitForFunction(() => window.holospace.linux.space !== null, null, long);
      const seen = await page.evaluate(() => window.holospace.linux.space);
      assert.deepEqual([seen.id, seen.arch, seen.phase], [id, "x86_64", "suspended"]);
      const resumed = Date.now();
      assert.equal(await life("resume"), "resumed");
      await type("echo back-$KEEP; cat /root/kept.txt");
      await screenHas("back-x64-25");
      await screenHas("kept\n");
      console.log(`# ${name}: x86-64 Linux resumed after a reload and answered in ${Date.now() - resumed} ms`);
      assert.equal(await life("terminate"), "ended");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Alpine Linux on Hologram's own x86-64 core: never booted here. It opens at its prompt from the
// published snapshot, in the terminal the other machines use, and is kept across a reload.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: Alpine Linux on Hologram's x86-64 core opens at its prompt from its snapshot, answers, and comes back after a reload`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const long = { timeout: 600_000 };
      const screenHas = (text) => page.waitForFunction((t) => window.holospace.linux.screen.includes(t), text, long);
      const type = async (line) => { await page.fill("#term-in", line); await page.press("#term-in", "Enter"); };
      const life = async (action) => {
        await page.evaluate(() => { document.getElementById("linux-answer").textContent = ""; });
        await page.click(`#linux-life button[data-action="${action}"]`);
        await page.waitForFunction(() => /^(\w+: |refused)/.test(document.getElementById("linux-answer").textContent), null, long);
        return (await page.textContent("#linux-answer")).split(": ")[1];
      };

      const clicked = Date.now();
      await page.click("#linux-x64");
      await page.waitForFunction(() => window.holospace.linux.timings !== null, null, long);
      const linux = await page.evaluate(() => ({ space: window.holospace.linux.space, timings: window.holospace.linux.timings }));
      assert.deepEqual([linux.space.arch, linux.space.phase, linux.space.saved], ["x86_64", "running", 0]);
      assert.deepEqual(linux.timings.trail.map((t) => t.answer), ["accept"], "the snapshot came in by name, through admission");
      console.log(`# ${name}: x86-64 Linux at its prompt in ${linux.timings.totalMs} ms (fetch ${linux.timings.fetchMs}, unpack and check ${linux.timings.checkMs}, emulator ${linux.timings.loadMs}, resume ${linux.timings.resumeMs}); the page saw it ${Date.now() - clicked} ms after the click`);

      // It is a real 64-bit Alpine, already at its prompt, with its own package manager.
      const typed = Date.now();
      await type("uname -m; echo hi-$((2+3)); KEEP=kept-$((4*4))");
      await screenHas("hi-5");
      console.log(`# ${name}: x86-64 Linux answered its first command ${Date.now() - clicked} ms after the click, ${Date.now() - typed} ms after it was typed`);
      assert.match(await page.evaluate(() => window.holospace.linux.screen), /\nx86_64\n/);
      const asked = Date.now();
      await type("echo alpine-$(cat /etc/alpine-release); apk --version");
      await screenHas("alpine-3.24.4");
      await screenHas("apk-tools ");
      console.log(`# ${name}: Alpine ${"3.24.4"} answered with its release and apk's version in ${Date.now() - asked} ms`);
      await type("echo quiet-$((3*3))");
      await screenHas("quiet-9");
      assert.doesNotMatch(await page.evaluate(() => window.holospace.linux.screen), /greatest stack depth/, "the kernel's notes stay off the terminal");

      // Keys typed at the terminal reach the guest's tty one by one.
      await page.click("#term");
      await page.keyboard.type("echo key-$((6*7))x");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Enter");
      await screenHas("key-42\n");
      const echo = await page.evaluate(echoTimes);
      console.log(`# ${name}: x86-64 Linux: a key comes back as an echo in ${echo.median.toFixed(1)} ms (median), ${echo.p90.toFixed(1)} ms (90th percentile)`);

      // The shared workspace: a file the page writes is the file the guest reads.
      await page.evaluate(() => window.holospace.linux.write("note.txt", "written by the page\n"));
      await type("cat /workspace/note.txt");
      await screenHas("written by the page");

      // Suspended, kept, and back after a reload with what it had.
      assert.equal(await life("suspend"), "paused");
      const kept = await page.evaluate(() => window.holospace.linux.kept);
      console.log(`# ${name}: x86-64 Linux suspend kept ${(kept.storedBytes / 1e6).toFixed(1)} MB new of ${Math.round(kept.bytes / 1e6)} MB in ${kept.ms} ms`);
      const id = linux.space.id;
      await page.reload();
      await ready(page);
      await page.waitForFunction(() => window.holospace.linux.space !== null, null, long);
      const seen = await page.evaluate(() => window.holospace.linux.space);
      assert.deepEqual([seen.id, seen.arch, seen.phase], [id, "x86_64", "suspended"]);
      const resumed = Date.now();
      assert.equal(await life("resume"), "resumed");
      await type("echo back-$KEEP; cat /workspace/note.txt");
      await screenHas("back-kept-16");
      console.log(`# ${name}: x86-64 Linux resumed after a reload and answered in ${Date.now() - resumed} ms`);
      assert.equal(await life("terminate"), "ended");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// A stateful app: a session in a holospace, brought back from the journal after a suspend and after a reload.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a stateful app runs as a session that survives a suspend and a reload`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const step = async (request) => {
        const before = await page.evaluate(() => window.holospace.answers.length);
        await page.fill("#request", request);
        await page.click("#ask button");
        await page.waitForFunction((n) => window.holospace.answers.length > n, before);
        return page.evaluate(() => window.holospace.answers.at(-1));
      };
      const life = async (action) => {
        await page.evaluate(() => { document.getElementById("life-answer").textContent = ""; });
        await page.click(`#life button[data-action="${action}"]`);
        await page.waitForFunction(() => document.getElementById("life-answer").textContent !== "");
        return (await page.textContent("#life-answer")).split(": ")[1];
      };

      const opened = await open(page, "./fixtures/SessionProbe.holo");
      assert.deepEqual([opened.verdict, opened.stateful, opened.error, opened.view], ["verified", true, null, null]);
      assert.match(await page.textContent("#verdict-line"), /6 of 6 session steps pass.*runs as a session/);
      assert.equal(await page.isVisible("#mount"), false);
      assert.deepEqual(await step("ab"), ["hex:00000001", "ab"]);
      assert.deepEqual(await step("c"), ["hex:00000002", "abc"]);

      // Suspended, it takes no step; resumed, it is where it was.
      assert.equal(await life("suspend"), "paused");
      assert.equal(await step("zz"), null);
      assert.equal(await life("resume"), "resumed");
      assert.deepEqual(await step("d"), ["hex:00000003", "abcd"]);

      // Suspend, reload the page, open the same app: the same holospace, and the session continues.
      assert.equal(await life("suspend"), "paused");
      await page.reload();
      await ready(page);
      const again = await open(page, "./fixtures/SessionProbe.holo");
      assert.equal(again.holospace.phase, "suspended");
      assert.equal(await life("resume"), "resumed");
      assert.deepEqual(await step("e"), ["hex:00000004", "abcde"]);

      // A step over the app's bound fails and ends the session; a new holospace begins a new one.
      assert.equal(await step("x".repeat(65)), null);
      assert.equal(await step("f"), null);
      assert.match(await page.textContent("#answer"), /session\.closed/);
      assert.equal(await life("terminate"), "ended");
      const fresh = await open(page, "./fixtures/SessionProbe.holo");
      assert.equal(fresh.holospace.phase, "running");
      assert.deepEqual(await step("new"), ["hex:00000001", "new"]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Gate 4's primitive: a tree edited through the provider is read in the guest, and the reverse.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a tree edited through the provider is read in the machine, and the reverse, and survives a suspend and a reload`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const long = { timeout: 180_000 };
      await page.click("#linux-open");
      await page.waitForFunction(() => window.holospace.linux.timings !== null, null, long);
      const type = async (line) => { await page.fill("#term-in", line); await page.press("#term-in", "Enter"); };
      const screenHas = (text) => page.waitForFunction((t) => window.holospace.linux.screen.includes(t), text, long);
      // The provider, driven as a workbench drives it: bytes in, bytes out, refusals by code.
      const fs = (method, ...args) => page.evaluate(async ([method, args]) => {
        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const given = args.map((arg) => (arg && typeof arg === "object" && "text" in arg ? enc.encode(arg.text) : arg));
        try {
          const value = await window.holospace.linux.fs[method](...given);
          return { value: value instanceof Uint8Array ? dec.decode(value) : value ?? null };
        } catch (error) { return { code: error.code ?? error.message }; }
      }, [method, args]);
      const click = async (action) => {
        await page.evaluate(() => { document.getElementById("linux-answer").textContent = ""; });
        await page.click(`#linux-life button[data-action="${action}"]`);
        await page.waitForFunction(() => document.getElementById("linux-answer").textContent !== "", null, long);
        return (await page.textContent("#linux-answer")).split(": ")[1];
      };

      // Edited here, read there: nested folders are made by the write.
      assert.deepEqual(await fs("writeFile", "project/src/main.txt", { text: "from the editor\n" }), { value: null });
      assert.deepEqual(await fs("writeFile", "project/README.md", { text: "# readme\n" }), { value: null });
      await type("cat /workspace/project/src/main.txt; ls /workspace/project | tr '\\n' ' '; echo listed-$((1+1))");
      await screenHas("from the editor");
      await screenHas("README.md src listed-2");

      // Written there, read here: a tree, not one file.
      await type("mkdir -p /workspace/built/deep && echo made-in-guest > /workspace/built/deep/out.txt && echo appended >> /workspace/project/src/main.txt && echo wrote-$((2+2))");
      await screenHas("wrote-4");
      assert.deepEqual(await fs("readFile", "built/deep/out.txt"), { value: "made-in-guest\n" });
      assert.deepEqual(await fs("readFile", "project/src/main.txt"), { value: "from the editor\nappended\n" });
      assert.deepEqual(await fs("stat", "built/deep"), { value: { dir: true, size: 0 } });
      assert.deepEqual((await fs("readDirectory", "project")).value.map((entry) => [entry.name, entry.dir]), [["README.md", false], ["src", true]]);

      // A program in the machine writes while the workbench watches: the change is announced with no call from the page.
      await page.evaluate(async () => {
        const { workbenchProvider } = await import("./workbench.mjs");
        const { labelOf } = await import("./store.mjs");
        const provider = workbenchProvider(window.holospace.linux.fs, { every: 250, digest: labelOf });
        window.announced = [];
        provider.onDidChangeFile((batch) => window.announced.push(...batch.map((change) => `${change.type} ${change.resource.path}`)));
        window.watching = provider.watch({ path: "/workspace" });
        await provider.poll();
      });
      // The same size as before, so only the content tells; and a file that was not there.
      await type("echo MADE-IN-GUEST > /workspace/built/deep/out.txt && echo new > /workspace/built/new.txt && echo told-$((4+4))");
      await screenHas("told-8");
      await page.waitForFunction(() => window.announced.includes("1 /workspace/built/new.txt") && window.announced.includes("0 /workspace/built/deep/out.txt"), null, long);
      assert.deepEqual(await page.evaluate(() => { window.watching.dispose(); return window.announced.filter((line) => !line.includes("/built/")); }), []);
      assert.deepEqual(await fs("readFile", "built/deep/out.txt"), { value: "MADE-IN-GUEST\n" });

      // Rename and delete here are seen there.
      assert.deepEqual(await fs("rename", "project/README.md", "project/NOTES.md"), { value: null });
      assert.deepEqual(await fs("delete", "built"), { value: null });
      await type("ls /workspace/project | tr '\\n' ' '; ls /workspace | tr '\\n' ' '; echo seen-$((3+3))");
      await screenHas("NOTES.md src");
      await screenHas("seen-6");
      assert.equal(await page.evaluate(() => /built[^-]/.test(window.holospace.linux.screen.split("seen-$((3+3))").pop())), false);

      // Refusals: what is absent, what exists, and what would leave the folder.
      assert.deepEqual(await fs("readFile", "nope.txt"), { code: "fs.absent" });
      assert.deepEqual(await fs("rename", "project/NOTES.md", "project/src"), { code: "fs.exists" });
      assert.deepEqual(await fs("readFile", "../etc/passwd"), { code: "fs.path" });
      assert.deepEqual(await fs("writeFile", "project/../../escape.txt", { text: "x" }), { code: "fs.path" });

      // The files are the machine's state: unreachable while it is suspended, and back after a reload.
      assert.equal(await click("suspend"), "paused");
      assert.deepEqual(await fs("readFile", "project/src/main.txt"), { code: "machine.not-running" });
      await page.reload();
      await ready(page);
      await page.waitForFunction(() => window.holospace.linux.space !== null, null, long);
      assert.equal(await click("resume"), "resumed");
      assert.deepEqual(await fs("readFile", "project/src/main.txt"), { value: "from the editor\nappended\n" });
      assert.deepEqual((await fs("readDirectory", "project")).value.map((entry) => entry.name), ["NOTES.md", "src"]);
      assert.equal(await click("terminate"), "ended");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Opening by link, and what the page says about how an app was built.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: an app is opened by a link, from the store or by its SHA-256 name, and a link cannot make anything trusted`, async () => {
    const browser = await playwright[name].launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const first = await open(page, "./fixtures/Calculator.holo");
      assert.match(await page.textContent("#built"), /Prism SDK built it.*not proved/);
      const href = await page.getAttribute("#app-link-a", "href");
      assert.equal(href, `#${first.label}`);
      assert.match(first.label, /^blake3:[0-9a-f]{64}$/);

      // The same browser, a new page, the link alone.
      const linked = await context.newPage();
      linked.on("pageerror", (error) => errors.push(String(error)));
      await linked.goto(`${url}${href}`);
      await linked.waitForFunction(() => window.holospace?.opened?.verdict !== undefined || window.holospace?.opened?.error !== undefined);
      const opened = await linked.evaluate(() => window.holospace.opened);
      assert.deepEqual([opened.verdict, opened.label, opened.admitted.trail[0].source], ["verified", first.label, "store"]);
      await linked.waitForFunction(() => window.holospace.mounted === true);

      // A link to something this browser does not hold opens nothing.
      await linked.evaluate(() => { window.holospace.opened = null; location.hash = "#blake3:" + "0".repeat(64); });
      await linked.waitForFunction(() => window.holospace.opened !== null);
      assert.equal((await linked.evaluate(() => window.holospace.opened)).error, "admission.unavailable");
      assert.equal(await linked.isVisible("#ask"), false);

      // A link by SHA-256 name whose source gives other bytes is rejected by admission: here, the name of
      // one registered app with the source of another.
      const { apps } = await linked.evaluate(() => { document.getElementById("registry-load").click(); return new Promise((resolve) => { const wait = () => (window.holospace.registry ? resolve(window.holospace.registry) : setTimeout(wait, 100)); wait(); }); });
      assert.ok(apps.length >= 2);
      await linked.evaluate(([sha, source]) => { window.holospace.opened = null; location.hash = `#sha256:${sha}@${source}`; }, [apps[0].sha256, apps[1].url]);
      await linked.waitForFunction(() => window.holospace.opened !== null, null, { timeout: 60_000 });
      assert.equal((await linked.evaluate(() => window.holospace.opened)).error, "admission.rejected");

      // The honest link opens it, and the page offers that same link.
      await linked.evaluate(([sha, source]) => { window.holospace.opened = null; location.hash = `#sha256:${sha}@${source}`; }, [apps[0].sha256, apps[0].url]);
      await linked.waitForFunction(() => window.holospace.opened !== null, null, { timeout: 60_000 });
      const byName = await linked.evaluate(() => window.holospace.opened);
      assert.equal(byName.verdict, "verified");
      assert.equal(await linked.getAttribute("#app-link-a", "href"), `#sha256:${apps[0].sha256}@${apps[0].url}`);

      // What is not a link is ignored.
      await linked.evaluate(() => { window.holospace.opened = "untouched"; location.hash = "#javascript:alert(1)"; });
      await linked.waitForTimeout(300);
      assert.equal(await linked.evaluate(() => window.holospace.opened), "untouched");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Releases: a returning visit is answered from the release held, and a deploy is what the next load opens.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a returning visit opens on the release held, and a deploy is what the next load opens, with no hard reload`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await (await browser.newContext()).newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
      const releases = () => page.evaluate(async () => (await caches.keys()).filter((key) => key.startsWith("holospace-shell-")));
      const first = await releases();
      assert.equal(first.length, 1);

      // The same release: nothing is announced.
      await page.reload();
      await ready(page);
      await page.waitForTimeout(500);
      assert.equal(await page.isVisible("#release"), false);

      // A later release is published. The next load opens on it: its page, not the one held before.
      const marked = () => page.evaluate(() => document.querySelector('meta[name="holospace-release"]')?.content ?? null);
      assert.equal(await marked(), null);
      later = true;
      await page.reload();
      await ready(page);
      assert.equal(await marked(), "later", "the load after a deploy opened the earlier release");
      assert.ok((await releases()).includes(`${first[0]}-later`));
      assert.equal(await page.isVisible("#release"), false);
      // Driven from the page's own script: after a reload answered by the service worker, Firefox under
      // this test tool does not always deliver a synthetic click.
      await page.evaluate(() => { window.holospace.opened = null; document.getElementById("source").value = "./fixtures/Calculator.holo"; document.getElementById("open").requestSubmit(); });
      await page.waitForFunction(() => window.holospace.opened !== null);
      assert.equal(await page.evaluate(() => window.holospace.opened.verdict), "verified");

      // Once no page opened on it is left, the earlier release is gone.
      await page.reload();
      await ready(page);
      assert.equal(await marked(), "later");
      await page.waitForFunction(async (expected) => { const held = (await caches.keys()).filter((key) => key.startsWith("holospace-shell-")); return held.length === 1 && held[0] === expected; }, `${first[0]}-later`);
      assert.equal(await page.isVisible("#release"), false);

      // With no network at all, the visit still opens and still verifies an app it holds.
      down = true;
      try {
        await reloadOffline(page, name, { up: () => { down = false; } });
        await ready(page);
        assert.equal(await page.evaluate(() => Boolean(window.holospace.kernels)), true);
        assert.equal(await marked(), "later", "with no network, the release held is the later one");
      } finally { down = false; later = false; }
      assert.deepEqual(errors, []);
    } finally { await browser.close(); later = false; down = false; }
  });
}

// Holos built with nothing compiled open, verify and are used through their own View.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a holo built with nothing compiled is verified, says how it was built, and answers through its View`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      for (const [fixture, title] of [["./fixtures/evaluator-loan.holo", "Loan approval"], ["./fixtures/evaluator-seat.holo", "Seat booking"]]) {
        await page.evaluate(() => { window.holospace.mounted = false; });
        const opened = await open(page, fixture);
        assert.deepEqual([opened.verdict, opened.name, opened.format, opened.error, opened.build.route], ["verified", title, 5, null, "evaluator"], fixture);
        assert.equal(opened.replay.passed, opened.replay.total, fixture);
        assert.match(await page.textContent("#built"), /prism-code\/evaluator-guest\/1 built it.*nothing was compiled.*not proved/);
        await page.waitForFunction(() => window.holospace.mounted === true);
        // The raw request box gives the app's first example the answer its vectors state.
        const before = await page.evaluate(() => window.holospace.answers.length);
        await page.click("#ask button");
        await page.waitForFunction((n) => window.holospace.answers.length > n, before);
        assert.equal(await page.evaluate(() => window.holospace.answers.at(-1)), opened.exampleAnswer, fixture);
      }
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Phase 3, interfaces 6 to 8: an app in its own holospace, and the IDE loaded into it by one label.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: served on this machine for editing (&dev&edit), the holospace opens with the IDE shown on the project from disk, and each save the IDE makes is written back to the disk`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const holo = new Uint8Array(await readFile(join(root, "fixtures/evaluator-loan.holo")));
      const address = standIn.labelOf(holo);
      disk.posted.length = 0;
      disk.connected = 0;
      await page.goto(`${url}space.html#app=${address}&holo=./fixtures/evaluator-loan.holo&ide=${standIn.label}&source=${ideUrl}stand-in/&dev&edit`);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      // &edit: the IDE opens shown, with no press.
      await page.waitForFunction(() => window.holospace.ide?.label || window.holospace.ide?.error, null, { timeout: 60_000 });
      const shown = await page.evaluate(() => ({ ide: window.holospace.ide, open: document.documentElement.classList.contains("ide-open"), source: window.holospace.source ?? null }));
      assert.equal(shown.ide.error, undefined, JSON.stringify(shown.ide));
      assert.equal(shown.open, true);
      let frame = null;
      for (let i = 0; i < 600 && !frame; i++) { frame = page.frames().find((f) => f.url().startsWith(`${ideUrl}stand-in/`)) ?? null; if (!frame) await page.waitForTimeout(100); }
      assert.ok(frame, "the IDE's frame");
      await frame.waitForFunction(() => window.result?.done === true, null, { timeout: 60_000 });
      const result = await frame.evaluate(() => JSON.parse(JSON.stringify(window.result)));
      assert.equal(result.error, undefined, JSON.stringify(result));
      // The project from disk is the workspace the IDE opened: its tree, with the model in its own folder.
      assert.deepEqual(result.listed.map(([n]) => n).sort(), ["README.md", "app", "src"]);
      // The IDE's save went to the disk, from this page's own origin, as { path, text } JSON; its settings did not.
      assert.deepEqual(disk.posted.map(({ path, text, type }) => ({ path, text, type })), [{ path: "src/App.lex.tex", text: "edited in the IDE", type: "application/json" }]);
      assert.ok(disk.posted.every(({ site }) => site === null || site === "same-origin"), JSON.stringify(disk.posted));
      // Edited on disk while the IDE is open: the server tells a change, the workspace follows, and the IDE is told which file.
      for (let i = 0; i < 200 && disk.connected === 0; i++) await page.waitForTimeout(100);
      assert.ok(disk.connected > 0, "the holospace follows the server's live events");
      disk.files = disk.files.map((file) => (file.path === "README.md" ? { ...file, text: `# edited on disk in ${name}` } : file));
      for (const listener of disk.live) listener.write(LIVE_EVENT);
      await frame.waitForFunction(() => window.result.events?.some((e) => e.event === "changed"), null, { timeout: 20_000 });
      const changed = await frame.evaluate(() => window.result.events.filter((e) => e.event === "changed").map((e) => e.value));
      assert.deepEqual(changed, [["README.md"]]);
    } finally { await browser.close(); }
  });

  test(`${name}: an app's holospace opens it verified, and "Edit" frames the IDE from its own site, walled off, answering only what the IDE boundary allows`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const holo = new Uint8Array(await readFile(join(root, "fixtures/evaluator-loan.holo")));
      const address = standIn.labelOf(holo);
      const link = `${url}space.html#app=${address}&holo=./fixtures/evaluator-loan.holo&ide=${standIn.label}&source=${ideUrl}stand-in/`;
      const ready = () => page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      const framed = async () => {
        await page.waitForFunction(() => { try { return document.getElementById("ide").contentWindow.result?.done === true; } catch { return false; } }, null, { timeout: 60_000 });
        return page.evaluate(() => JSON.parse(JSON.stringify(document.getElementById("ide").contentWindow.result)));
      };
      await page.goto(link);
      await ready();
      // The View's own frame, which view.html (a page of this origin, in #view) makes: sandboxed, with no origin of its own.
      await page.waitForFunction(() => document.getElementById("view").contentDocument?.querySelector("iframe") != null, null, { timeout: 20_000 });
      const opened = await page.evaluate(() => ({ error: window.holospace.error, verdict: window.holospace.verdict, app: window.holospace.app, view: !document.getElementById("mount").hidden, sandbox: document.getElementById("view").contentDocument.querySelector("iframe").getAttribute("sandbox") }));
      assert.deepEqual([opened.error, opened.verdict, opened.app.address, opened.view, opened.sandbox], [null, "verified", address, true, "allow-scripts allow-forms"]);
      // An app that answers each request alone runs as a container: its limits are the holospace's, and its own page answers through it.
      const contained = await page.evaluate(async () => ({ container: window.holospace.container, status: document.getElementById("container").textContent, runState: document.getElementById("run-state").textContent, frame: getComputedStyle(document.getElementById("view")).borderTopWidth }));
      assert.deepEqual(contained.container.limits, { memoryMaxBytes: 64 * 1024 * 1024, cpuTimePerEventMs: 2000, storageQuotaBytes: 64 * 1024 * 1024 });
      assert.deepEqual([contained.container.recovered, contained.container.lost], [false, null]);
      // How it runs is said inside "This holospace", not above the app; the app's page has no box of ours around it.
      assert.equal(contained.status, "");
      assert.match(contained.runState, /^It runs as a container/);
      assert.equal(contained.frame, "0px");
      assert.match(opened.app.id, /^blake3:[0-9a-f]{64}$/);

      // The frame every Prism app opens in (frame/): the template's bar over the app, saying its name, its address and
      // the verdict, with the IDE control opening the IDE here, and other apps opening in this shell's holospaces.
      const bar = await page.evaluate(() => {
        const frame = document.querySelector("prism-frame");
        const get = (name) => frame?.getAttribute(name) ?? null;
        return { state: window.holospace.frame, verdict: get("verdict"), examples: get("examples"), fingerprint: get("fingerprint"), ide: get("ide"), open: get("open"), name: get("name"), control: frame ? !frame.shadowRoot.getElementById("ide").hidden : null, omnibox: frame?.shadowRoot.getElementById("omnibox")?.value ?? null };
      });
      assert.deepEqual(bar.state, { shown: true });
      assert.deepEqual([bar.verdict, bar.fingerprint, bar.ide, bar.control, bar.name], ["good", address.slice(7), "here", true, opened.app.name]);
      const [passed, total] = bar.examples.split("/").map(Number);
      assert.ok(total > 0 && passed === total, `examples ${bar.examples}`);
      assert.equal(bar.open, `${url}space.html?open={sha256}#app=sha256:{sha256}&holo={holo}`);
      assert.match(bar.omnibox, /^holo:\/\/[a-z0-9-]+$/);

      // Edit, from the frame's IDE control: the IDE by its label, framed from its own site; the link does not change.
      standIn.asked.length = 0;
      const before = await page.evaluate(() => location.href);
      await page.evaluate(() => document.querySelector("prism-frame").shadowRoot.getElementById("ide").click());
      await page.waitForFunction(() => window.holospace.ide !== null, null, { timeout: 60_000 });
      const first = await page.evaluate(async () => { await new Promise((done) => { const t = setInterval(() => { if (window.holospace.ide?.label || window.holospace.ide?.error) { clearInterval(t); done(); } }, 50); }); return window.holospace.ide; });
      assert.equal(await page.evaluate(() => location.href), before);
      assert.equal(first.error, undefined, JSON.stringify(first));
      assert.deepEqual([first.label, first.walled, first.origin, first.entry], [standIn.label, true, new URL(ideUrl).origin, `${ideUrl}stand-in/b/${standIn.label.slice(7)}/edit/ide/index.html#host=holospace-ide/1`]);
      // The IDE takes the window under the bar, as vscode.dev does, with the running app beside it as its live preview
      // (the window is wider than 900 px): the IDE from the left edge to the divider, the app from there to the right
      // edge; the bar's control goes back to the app and opens it again.
      const filled = await page.evaluate(() => { const b = document.getElementById("ide").getBoundingClientRect(); const m = document.getElementById("mount").getBoundingClientRect(); return { open: document.documentElement.classList.contains("ide-open"), bottom: Math.round(b.bottom), left: Math.round(b.left), right: Math.round(b.right), app: [Math.round(m.left), Math.round(m.right)], view: [innerWidth, innerHeight] }; });
      assert.deepEqual([filled.open, filled.bottom, filled.left], [true, filled.view[1], 0], JSON.stringify(filled));
      // The app keeps the frame window's own right gutter (--prism-window-right), at most 16 px.
      assert.ok(filled.view[0] - filled.app[1] >= 0 && filled.view[0] - filled.app[1] <= 16, JSON.stringify(filled));
      assert.ok(Math.abs(filled.right - filled.app[0]) <= 1 && filled.app[0] > filled.view[0] / 2, `the app is the preview at the right: ${JSON.stringify(filled)}`);
      const toggled = await page.evaluate(() => { const control = document.querySelector("prism-frame").shadowRoot.getElementById("ide"); control.click(); const back = document.documentElement.classList.contains("ide-open"); control.click(); return [back, document.documentElement.classList.contains("ide-open")]; });
      assert.deepEqual(toggled, [false, true]);
      // What the IDE was answered, read from its own frame (another origin: the page cannot read it, the test can).
      let frame = null;
      for (let i = 0; i < 600 && !frame; i++) { frame = page.frames().find((f) => f.url().startsWith(`${ideUrl}stand-in/`)) ?? null; if (!frame) await page.waitForTimeout(100); }
      assert.ok(frame, "the IDE's frame, from its own site");
      await frame.waitForFunction(() => window.result?.done === true, null, { timeout: 60_000 });
      const result = await frame.evaluate(() => JSON.parse(JSON.stringify(window.result)));
      assert.equal(result.error, undefined, JSON.stringify(result));
      // Walled: the page that frames it, and what that page holds, are out of its reach.
      assert.deepEqual(result.parent, { document: "walled", host: "walled" });
      // And the browser's own controls: sandboxed without top navigation (it cannot take this page away), and only the
      // clipboard delegated of the features this page may use.
      const walls = await page.evaluate(() => { const f = document.getElementById("ide"); return { sandbox: [...f.sandbox].sort(), allow: f.allow }; });
      assert.deepEqual(walls, { sandbox: ["allow-downloads", "allow-forms", "allow-modals", "allow-popups", "allow-popups-to-escape-sandbox", "allow-same-origin", "allow-scripts"], allow: "clipboard-read; clipboard-write" });
      // It is told this app and this holospace, with the app's bytes, and nothing else.
      assert.deepEqual(result.connect.app, { address, name: opened.app.name, from: `${url}fixtures/evaluator-loan.holo`, bytes: holo.length });
      assert.deepEqual([result.connect.protocol, result.connect.space], ["holospace-ide/1", { id: opened.app.id, address }]);
      // Interface 8: what it saves is in the app's own workspace, through the channel; its own settings under /prism-ide/.
      assert.equal(result.read, "edited in the IDE");
      assert.deepEqual(result.listed, [["src", 2]], "a folder, as the editor's file-type bits");
      assert.equal(result.root, 2, "the workspace's root is a folder, so the IDE's Explorer opens it");
      assert.equal(result.settings, "{}");
      // The IDE boundary (HK-09): the store, keys, grants and anything the protocol does not name are refused.
      assert.deepEqual(result.refused, { grants: "ide.refused", store: "ide.refused", key: "ide.refused" });
      // Interface 7: nothing replaces the running app on the IDE's word. The holospace judged the bytes itself.
      // The stand-in IDE hands back a holo v5, which carries no proof record: proved again here, it is refused, and nothing is replaced.
      assert.deepEqual([result.replace.replaced, result.replace.reason, result.replace.judged.sealed, result.replace.judged.vectors, result.replace.judged.reproved.passed], [false, "proof.refused", true, { passed: 27, total: 27 }, false]);
      assert.match(result.replace.why, /holo v6/);
      // And why, as diagnostics over the same channel: here nothing the holo carries places it.
      assert.deepEqual(result.replace.diagnostics, [{ code: "proof.refused", message: result.replace.why, severity: "error", source: null }]);
      assert.deepEqual([result.altered.replaced, result.altered.judged.sealed], [false, false]);
      assert.ok(result.altered.diagnostics.length > 0 && result.altered.diagnostics.every((d) => d.code.startsWith("holo.") || d.code.startsWith("signature.")), JSON.stringify(result.altered.diagnostics));
      assert.match(result.altered.reason, /^holo\./);
      assert.deepEqual(result.tried, { verdict: "verified", handle: "number" });
      assert.ok(standIn.asked.includes("edit/ide/main.mjs"), "the IDE's files come from its own site");

      // Planted: an IDE served from this page's own origin. It would share the page's trust, so it is not opened.
      await page.evaluate((hash) => { location.hash = hash; }, `app=${address}&holo=./fixtures/evaluator-loan.holo&ide=${standIn.label}&source=${url}stand-in-ide/`);
      await page.reload();
      await ready();
      const shared = await page.evaluate(() => window.holospace.edit());
      assert.equal(shared.error, "ide.shared", JSON.stringify(shared));
      assert.equal(await page.evaluate(() => document.getElementById("ide-mount").hidden), true);

      // A link that names no IDE gets the page's default, ide.json, and frames the same IDE from its site.
      // Set in the page and reloaded, not goto: the address differs only after the #, and Firefox under Playwright does not
      // report that as a navigation while the IDE's frame is open.
      await page.evaluate((hash) => { location.hash = hash; }, `app=${address}&holo=./fixtures/evaluator-loan.holo`);
      await page.reload();
      await ready();
      assert.deepEqual(await page.evaluate(() => [window.holospace.ideChoice, document.getElementById("edit").hidden]), [null, true], "no ide.json, no IDE offered");
      // The test's server answers /ide.json itself (the service worker fetches it, so a page.route would not reach it).
      try {
      ideDefault = { label: standIn.label, source: `${ideUrl}stand-in/`, commit: "0".repeat(40) };
      await page.reload();
      await ready();
      assert.deepEqual(await page.evaluate(() => [window.holospace.ideChoice?.from, window.holospace.ideChoice?.label, document.getElementById("edit").hidden]), ["ide.json", standIn.label, false]);
      const byDefault = await page.evaluate(() => window.holospace.edit());
      assert.deepEqual([byDefault.error, byDefault.label, byDefault.walled], [undefined, standIn.label, true], JSON.stringify(byDefault));
      // The page asks for ide.json fresh, and the service worker answers it from the site: a new pin is the next load's,
      // within the same release of the shell, and a site that drops it offers none.
      ideDefault = null;
      await page.reload();
      await ready();
      assert.deepEqual(await page.evaluate(() => [window.holospace.ideChoice, document.getElementById("edit").hidden]), [null, true], "the pin the site dropped is still offered");
      // (A default that is not a label is no default: test/ide.test.mjs.)
      } finally { ideDefault = null; }

      // Planted: another app's label in the link. The bytes are not that app, and nothing opens.
      // The address differs only after the #, so it is set in the page and the page reloaded: Firefox under Playwright
      // does not report such a change as a navigation while the IDE's frame is open, and goto would wait for one.
      await page.evaluate((hash) => { location.hash = hash; }, `app=blake3:${"cd".repeat(32)}&holo=./fixtures/evaluator-loan.holo`);
      assert.match(await page.evaluate(() => location.hash), /^#app=blake3:(cd){32}&/);
      await page.reload();
      await ready();
      assert.deepEqual(await page.evaluate(() => [window.holospace.error, window.holospace.app, window.holospace.verdict]), ["app.altered", null, null]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// The frame's address bar opens another app in its own holospace by the name the Prism index gives it, its SHA-256.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: an app named by its SHA-256 opens in its holospace under its BLAKE3 label, and other bytes are refused`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const holo = new Uint8Array(await readFile(join(root, "fixtures/Calculator.v6.holo")));
      const sha = createHash("sha256").update(holo).digest("hex");
      const ready = () => page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      // As the frame's address bar opens it: the link it fills in (frame/mount.mjs).
      await page.goto(`${url}space.html?open=${sha}#app=sha256:${sha}&holo=${encodeURIComponent(`${url}fixtures/Calculator.v6.holo`)}`);
      await ready();
      const opened = await page.evaluate(() => ({ error: window.holospace.error, verdict: window.holospace.verdict, address: window.holospace.app?.address, hash: location.hash, frame: document.querySelector("prism-frame")?.getAttribute("verdict") }));
      const label = standIn.labelOf(holo);
      assert.deepEqual([opened.error, opened.verdict, opened.address, opened.frame], [null, "verified", label, "good"]);
      assert.equal(new URLSearchParams(opened.hash.slice(1)).get("app"), label, "the link names the app by its BLAKE3 label");
      // A SHA-256 name with another app's bytes: refused, nothing runs.
      await page.goto(`${url}space.html?open=${"ab".repeat(32)}#app=sha256:${"ab".repeat(32)}&holo=${encodeURIComponent(`${url}fixtures/Calculator.v6.holo`)}`);
      await ready();
      assert.deepEqual(await page.evaluate(() => [window.holospace.error, window.holospace.app, document.querySelector("prism-frame")?.getAttribute("verdict")]), ["app.altered", null, "bad"]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// A Prism guest as a Hologram container, on this browser's own WebAssembly and storage.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a Prism guest runs as a container here: its vectors answer, it suspends to a label and resumes, and its memory, time and storage are bounded`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${url}other-page.html`);
      await page.waitForFunction(() => window.library !== undefined);
      const run = await page.evaluate(async () => {
        const h = await window.library.openHolospace();
        const { containerRuntime, prismEngine, bounded, journalFrom } = await import("./hologram.mjs");
        const { readObjects } = await import("./vendor/prism-code/src/uorc.mjs");
        const holo = new Uint8Array(await (await fetch("./fixtures/loan.v6.holo")).arrayBuffer());
        const opened = await h.open(holo);
        const read = readObjects(holo);
        const guest = (read.objects ?? read).map((object) => object.bytes ?? object.content ?? object).find((data) => data[0] === 0 && data[1] === 0x61);
        const runtime = containerRuntime({ store: h.kappa, engine: prismEngine() });
        const id = await runtime.provision({ code: guest });
        const caps = await runtime.grant(bounded({}));
        const handle = await runtime.spawn(id, caps);
        const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
        let answered = 0;
        const started = performance.now();
        for (const vector of opened.vectors) if (same(await runtime.event(handle, vector.request), vector.response)) answered += 1;
        const each = (performance.now() - started) / opened.vectors.length;
        // Each step is saved right after its answer, without the request waiting: how far that got, and how long the rest takes.
        const savedAtOnce = runtime.saved(handle).saved;
        await runtime.flush(handle);
        const flushMs = performance.now() - started - each * opened.vectors.length;
        const savedAll = runtime.saved(handle).saved;
        const before = performance.now();
        const snapshot = await runtime.suspend(handle);
        const suspendMs = performance.now() - before;
        const resumed = await runtime.resume(snapshot, caps);
        const journal = (await journalFrom(h.kappa, await runtime.stateOf(resumed))).length;
        // A guest that asks for 100 pages more: given under 64 MiB, refused under 2 MiB.
        const enc = new TextEncoder();
        const greedy = Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 12, 2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e, 3, 3, 2, 0, 1, 5, 3, 1, 0, 1, 7, 34, 3, 6, ...enc.encode("memory"), 2, 0, 10, ...enc.encode("holo_alloc"), 0, 0, 8, ...enc.encode("holo_run"), 0, 1, 10, 25, 2, 4, 0, 0x41, 0, 0x0b, 18, 0, 0x41, 0xe4, 0, 0x40, 0, 0x41, 0x7f, 0x46, 4, 0x7e, 0x42, 1, 5, 0x42, 2, 0x0b, 0x0b]);
        const greedyId = await runtime.provision({ code: greedy });
        const given = (await runtime.event(await runtime.spawn(greedyId, caps), enc.encode("x"))).length;
        const refused = (await runtime.event(await runtime.spawn(greedyId, await runtime.grant(bounded({ memoryMaxBytes: 2 * 1024 * 1024 }))), enc.encode("x"))).length;
        // A guest that never answers, under 300 ms a request: stopped, and the page and the other container go on.
        const str = (value) => [value.length, ...enc.encode(value)];
        const section = (id, body) => [id, body.length, ...body];
        const spin = Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(1, [2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e]), ...section(3, [2, 0, 1]), ...section(5, [1, 0, 1]),
          ...section(7, [3, ...str("memory"), 2, 0, ...str("holo_alloc"), 0, 0, ...str("holo_run"), 0, 1]), ...section(10, [2, 5, 0, 0x41, 0x80, 0x08, 0x0b, 9, 0, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x42, 0x00, 0x0b])]);
        const slow = await runtime.spawn(await runtime.provision({ code: spin }), await runtime.grant(bounded({ cpuTimePerEventMs: 300 })));
        const stopStarted = performance.now();
        const stopped = await runtime.event(slow, enc.encode("x")).then(() => "answered", (error) => error.code);
        const stoppedMs = performance.now() - stopStarted;
        const afterStop = same(await runtime.event(resumed, opened.vectors[0].request), opened.vectors[0].response);
        await runtime.terminate(slow);
        // The app's own storage, held to 100 bytes: 60 are written, 41 more are refused, and the figure reaches a snapshot.
        const app = await h.app({ address: id });
        const small = h.storage(app.space, { quota: 100 });
        await small.writeFile("a", new Uint8Array(60));
        const over = await small.writeFile("b", new Uint8Array(41)).then(() => "written", (error) => error.code);
        const used = Number(await small.used());
        const withStorage = await runtime.spawn(id, caps, { storage: small });
        await runtime.suspend(withStorage);
        const carried = Number(runtime.info(withStorage).storageUsed);
        await small.delete("a");
        return { verdict: opened.verdict, vectors: opened.vectors.length, answered, each, savedAtOnce, flushMs, savedAll, suspendMs, snapshot, journal, given, refused, stopped, stoppedMs, afterStop, over, used, carried, kind: h.store.kind };
      });
      assert.deepEqual([run.verdict, run.vectors, run.answered, run.journal, run.given, run.refused], ["verified", 27, 27, 27, 2, 1]);
      assert.deepEqual([run.stopped, run.afterStop, run.over, run.used, run.carried], ["engine.time", true, "fs.quota", 60, 60]);
      assert.ok(run.stoppedMs >= 290 && run.stoppedMs < 3000, `stopped after ${run.stoppedMs} ms`);
      assert.match(run.snapshot, /^blake3:[0-9a-f]{64}$/);
      assert.equal(run.savedAll, 27);
      console.log(`# ${name}: a Prism guest as a container over the ${run.kind} store: ${run.each.toFixed(3)} ms a request, in a worker of its own, with each step saved after its answer (${run.savedAtOnce} of ${run.vectors} saved when the last was answered, all ${run.savedAll} after ${run.flushMs.toFixed(0)} ms more); a guest that never answers was stopped after ${run.stoppedMs.toFixed(0)} ms of the 300 granted; suspending, with the steps already saved, took ${run.suspendMs.toFixed(0)} ms`);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Hologram's KappaStore battery, over this browser's own storage, through the library.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: the store passes Hologram's KappaStore battery over this browser's storage, and says what it declines`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${url}other-page.html`);
      await page.waitForFunction(() => window.library !== undefined);
      const run = await page.evaluate(async () => {
        const h = await window.library.openHolospace();
        const { battery } = await import("./test/kappa-battery.mjs");
        const before = await h.kappa.count();
        const started = performance.now();
        const results = await battery(h.kappa, { labelOf: window.library.labelOf });
        return { kind: h.store.kind, durable: h.store.durable, before, results, ms: Math.round(performance.now() - started), held: await h.kappa.count() };
      });
      for (const row of run.results) if (row.result !== "passed") console.log(`# ${name}: check ${row.check} ${row.name}: ${row.result} (${row.detail})`);
      console.log(`# ${name}: KappaStore battery over the ${run.kind} backing in ${run.ms} ms; ${run.held} objects held after`);
      assert.equal(run.before, 0, "the battery needs a store that starts empty");
      assert.deepEqual(run.results.map((row) => [row.check, row.result]), [[1, "passed"], [2, "passed"], [3, "passed"], [4, "passed"], [5, "passed"], [6, "passed"], [7, "declined"], [8, "passed"]]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Phase 3: the store is written by one tab at a time, with the browser's own locks.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: two tabs on one store: the second reads and cannot write, and writes when the first closes`, async () => {
    const browser = await playwright[name].launch();
    try {
      const context = await browser.newContext();
      const errors = [];
      const tab = async () => {
        const page = await context.newPage();
        page.on("pageerror", (error) => errors.push(String(error)));
        await page.goto(`${url}other-page.html`);
        await page.waitForFunction(() => window.library !== undefined);
        await page.evaluate(async () => { window.h = await window.library.openHolospace(); window.heard = []; window.h.store.onWritable((now) => window.heard.push(now)); });
        return page;
      };
      const address = "blake3:" + "ab".repeat(32);
      const first = await tab();
      const one = await first.evaluate(async (address) => {
        const app = await window.h.app({ address });
        await app.workspace.writeFile("a.txt", new TextEncoder().encode("from the first tab"));
        return { writable: window.h.store.writable, id: app.id, persisted: await window.h.store.persisted(), estimate: await window.h.store.estimate(), kind: window.h.store.kind };
      }, address);
      assert.equal(one.writable, true);
      const second = await tab();
      const two = await second.evaluate(async (address) => {
        const app = await window.h.app({ address });
        window.app = app;
        const bench = window.h.workbench(app.workspace);
        window.bench = bench;
        window.changed = 0;
        bench.onDidChangeCapabilities(() => { window.changed += 1; });
        let refused = null;
        try { await app.workspace.writeFile("b.txt", new TextEncoder().encode("b")); } catch (error) { refused = error.code; }
        let read = null;
        try { read = new TextDecoder().decode(await app.workspace.readFile("a.txt")); } catch (error) { read = { error: error.code ?? String(error) }; }
        return { writable: window.h.store.writable, id: app.id, refused, read, readonly: (bench.capabilities & 2048) === 2048 };
      }, address);
      assert.equal(two.id, one.id, "the same app is the same holospace in both tabs");
      // Where a page that only imports the library keeps nothing between pages (WebKit under Playwright:
      // a cache with no service worker), the second tab has nothing to read; the lock is the same.
      if (one.kind !== "memory" && two.read?.error === undefined) assert.equal(two.read, "from the first tab");
      assert.deepEqual([two.writable, two.refused, two.readonly], [false, "store.locked", true]);
      // The first tab goes away: the lock passes to the second with no reload.
      await first.close();
      await second.waitForFunction(() => window.h.store.writable === true, null, { timeout: 30_000 });
      const after = await second.evaluate(async () => {
        await window.app.workspace.writeFile("b.txt", new TextEncoder().encode("from the second tab"));
        return { heard: window.heard, changed: window.changed, readonly: (window.bench.capabilities & 2048) === 2048, read: new TextDecoder().decode(await window.app.workspace.readFile("b.txt")) };
      });
      assert.deepEqual(after, { heard: [true], changed: 1, readonly: false, read: "from the second tab" });
      assert.deepEqual(errors, []);
      console.log(`# ${name}: store ${one.kind}; persisted ${one.persisted}; usage ${one.estimate?.usage ?? "?"} of ${one.estimate?.quota ?? "?"} bytes; second tab read: ${JSON.stringify(two.read)}`);
    } finally { await browser.close(); }
  });
}

// The library as another site carries it: only the files library.json lists, each held to its label.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a site that carries only the files library.json lists, each under its BLAKE3 label, opens Holospace and keeps a workspace`, async () => {
    const { labelOf } = await import("../store.mjs");
    const library = JSON.parse(await readFile(join(root, "library.json"), "utf8"));
    assert.equal(library.schema, "holospace/library/1");
    assert.deepEqual(library.files.map((file) => file.path), ["holospace.bundle.mjs", "store-worker.bundle.mjs", "session-worker.bundle.mjs", "kernels/kernel.json", "kernels/holospace-kernel.holo", "kernels/holospace-work-kernel.holo"]);
    for (const file of library.files) {
      const bytes = new Uint8Array(await readFile(join(root, file.path)));
      assert.deepEqual([labelOf(bytes), bytes.length], [file.blake3, file.size], file.path);
    }
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      const missing = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("response", (response) => { if (response.status() === 404) missing.push(new URL(response.url()).pathname); });
      await page.goto(`${url}carried/page.html`);
      await page.waitForFunction(() => window.library !== undefined);
      const result = await page.evaluate(async () => {
        const enc = new TextEncoder();
        const holospace = (window.opened = await window.library.openHolospace());
        const files = holospace.workspace("carried");
        await files.writeFiles({ "src/A.lex.tex": enc.encode("a"), "lexlean.toml": enc.encode("t") });
        const provider = holospace.workbench(files);
        return { address: holospace.kernel.address, kind: holospace.store.kind, durable: holospace.store.durable, names: (await provider.readdir({ path: "/workspace" })).map(([entry]) => entry), gate: await holospace.permission("read yes no yes yes yes tab no"), extension: await holospace.extensionGate({ resource: "write", declared: ["read", "write"], denied: false, trusted: false, granted: false, target: "/user/globalStorage/pub.ext/state.json", workspace: "/workspace", storage: ["/user/globalStorage/pub.ext"] }), undeclared: (await holospace.extensionGate({ resource: "network", declared: ["read"], denied: false, trusted: true, granted: true, target: "/workspace/a", workspace: "/workspace", storage: ["/user/globalStorage/pub.ext"] })).answer };
      });
      const pinned = JSON.parse(await readFile(join(root, "kernels/kernel.json"), "utf8"));
      assert.equal(result.address, pinned.blake3);
      assert.deepEqual(result.names, ["lexlean.toml", "src"]);
      assert.equal(result.gate, "allow");
      // An editor extension's own storage, written with no grant and untrusted; and the planted undeclared request.
      assert.deepEqual(result.extension, { answer: "allow", place: "storage", line: "write yes no no yes no tab yes" });
      assert.equal(result.undeclared, "deny");
      // An app that keeps a session runs as a container here too: its worker's one file is among the carried ones.
      const session = await page.evaluate(async () => {
        // The same library: a second one in this tab would only read, the first holding the store's lock.
        const holospace = window.opened;
        const bytes = new Uint8Array(await (await fetch("/fixtures/SessionProbe.holo")).arrayBuffer());
        const opened = await holospace.open(bytes);
        const app = await holospace.app({ address: window.library.labelOf(bytes) });
        const container = await holospace.contain({ bytes, opened, space: app.space });
        return { stateful: container.stateful, a: await container.step("ab"), b: await container.step("c") };
      });
      assert.deepEqual(session, { stateful: true, a: ["hex:00000001", "ab"], b: ["hex:00000002", "abc"] });
      // The store's worker came from the carried files too: nothing the page asked for was missing.
      assert.deepEqual(missing.filter((path) => path !== "/favicon.ico"), []);
      assert.deepEqual(errors, []);
      console.log(`# ${name}: a site that carries the library gets a ${result.kind} store, ${result.durable ? "durable" : "not durable"}`);
    } finally { await browser.close(); }
  });
}

// The library, imported by a page that is not the shell: the door Prism IDE comes through.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: imported as a library, Holospace opens on the pinned kernel, runs a built app, keeps a workspace and answers the gate`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${url}other-page.html`);
      await page.waitForFunction(() => window.library !== undefined);
      const result = await page.evaluate(async () => {
        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const holospace = await window.library.openHolospace();
        const bytesOf = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
        const out = { kernel: holospace.kernel, store: { kind: holospace.store.kind, durable: holospace.store.durable } };
        // Open and run: a holo built with nothing compiled, then a stateful one.
        const loan = await holospace.open(await bytesOf("./fixtures/evaluator-loan.holo"));
        const app = holospace.run(loan);
        out.loan = [loan.verdict, loan.build.route, await app.step(dec.decode(loan.vectors[0].request)), dec.decode(loan.vectors[0].response)];
        const probe = holospace.run(await holospace.open(await bytesOf("./fixtures/SessionProbe.holo")));
        out.session = [await probe.step("ab"), await probe.step("c")];
        const altered = await bytesOf("./fixtures/Calculator.holo");
        altered[altered.length >> 1] ^= 1;
        out.altered = (await holospace.open(altered)).verdict;
        // Files and store: a workspace in this page's own storage, in the workbench's shape.
        const files = holospace.workspace("library-test");
        await files.writeFile("src/Model.lex.tex", enc.encode("model " + Date.now()));
        out.label = await files.label();
        out.mounted = await holospace.workbench(files).readdir({ path: "/workspace/src" });
        // Permission: one line to the gate.
        out.gate = [await holospace.permission("read yes no no yes yes tab no"), await holospace.permission({ resource: "write", declared: false, denied: false, trusted: true, inscope: true, granted: true, route: "tab", own: false }), await holospace.permission("nonsense")];
        return out;
      });
      const pinned = JSON.parse(await readFile(join(root, "kernels/kernel.json"), "utf8"));
      assert.equal(result.kernel.address, pinned.blake3);
      // A store says whether it keeps anything. Where the engine's storage holds writes, it is durable.
      console.log(`# ${name}: a page that imports the library gets a ${result.store.kind} store, ${result.store.durable ? "durable" : "not durable"}`);
      assert.deepEqual(result.loan, ["verified", "evaluator", [result.loan[3]], result.loan[3]]);
      assert.deepEqual(result.session, [["hex:00000001", "ab"], ["hex:00000002", "abc"]]);
      assert.equal(result.altered, "blocked");
      assert.match(result.label, /^blake3:[0-9a-f]{64}$/);
      assert.deepEqual(result.mounted, [["Model.lex.tex", 1]]);
      assert.deepEqual(result.gate, ["allow", "deny", "invalid"]);

      // The workspace is this page's: after a reload it is still there.
      await page.reload();
      await page.waitForFunction(() => window.library !== undefined);
      const again = await page.evaluate(async () => { const h = await window.library.openHolospace(); const files = h.workspace("library-test"); const label = await files.label(); return { durable: h.store.durable, kind: h.store.kind, label, names: label === null ? [] : (await files.readDirectory("src")).map((entry) => entry.name) }; });
      // The workspace is this page's and is there after a reload. WebKit as built for this test tool, on a
      // page with no service worker, drops what the Cache API held when the page reloads (its workers have no
      // file system here, so the cache is all the store has). That is the engine's storage, not the store: it
      // is reported, not asserted, and wants a check in Safari itself.
      if (name === "webkit" && again.label === null) console.log(`# ${name}: after a reload this engine build no longer held the ${result.store.kind} store's entries`);
      else assert.deepEqual([again.label, again.names], [result.label, ["Model.lex.tex"]]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// The compatibility corpus in each engine: every registered app, fetched by
// its SHA-256 name through admission, must open verified with the registry's
// fingerprint and vector count, and an altered copy of it must not.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: opens every one of the ${corpus.apps.length} registered apps as the registry says`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      await page.goto(url);
      await ready(page);
      let slowest = 0;
      let mounted = 0;
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      for (const app of corpus.apps) {
        const opened = await open(page, `sha256:${app.sha256} ./corpus/holos/${app.sha256}.holo`);
        assert.equal(opened.verdict, "verified", app.name);
        assert.equal(opened.fingerprint, app.fingerprint, app.name);
        assert.deepEqual(opened.replay, app.examples, app.name);
        assert.equal(opened.admitted.checked, `sha256:${app.sha256}`, app.name);
        slowest = Math.max(slowest, opened.ms);
        // Its own View mounts, and what it would ask the app comes back through the shell with the stated answer.
        await page.waitForFunction(() => window.holospace.mounted === true, null, { timeout: 30_000 });
        const frame = viewFrame(page);
        const viaView = await frame.evaluate(async (payload) => {
          const response = await fetch("/_hologram/intent", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: 1, name: "application.invoke", payload }) });
          return (await response.json()).outputs?.[0];
        }, opened.example);
        assert.equal(viaView, opened.exampleAnswer, `${app.name}: its View's request`);
        assert.ok((await frame.title()).length > 0, `${app.name}: its View has a title`);
        mounted++;
      }
      console.log(`# ${name}: ${corpus.apps.length} apps verified, slowest ${slowest} ms; ${mounted} Views mounted and answered`);
      assert.equal(mounted, corpus.apps.length);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Kept apps and the registry's directory: an app opened once is reopened from this browser's store by
// either of its names, and the registry's list opens apps by name.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: an opened app is kept under its κ-label and reopened from the store; the registry's apps are listed and open`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      await ready(page);
      const app = corpus.apps[3];

      const first = await open(page, `sha256:${app.sha256} ./corpus/holos/${app.sha256}.holo`);
      assert.equal(first.verdict, "verified");
      assert.match(first.label, /^blake3:[0-9a-f]{64}$/);
      assert.deepEqual(first.admitted.trail.map((t) => t.answer), ["rekey"], "a SHA-256 name is re-keyed at import");
      assert.equal(first.admitted.key, first.label);

      // By its κ-label alone, and by its SHA-256 name alone: no source is given, so only the store can answer.
      for (const byName of [first.label, `sha256:${app.sha256}`]) {
        const again = await open(page, byName);
        assert.equal(again.verdict, "verified", byName);
        assert.deepEqual(again.admitted.trail, [{ source: "store", answer: "accept" }], byName);
        assert.equal(again.fingerprint, app.fingerprint);
      }
      // A name the store does not hold, with no source, is not opened.
      const absent = await open(page, "blake3:" + "0".repeat(64));
      assert.equal(absent.error, "admission.unavailable");

      // The registry's directory.
      await page.click("#registry-load");
      await page.waitForFunction(() => window.holospace.registry, null, { timeout: 60_000 });
      const registry = await page.evaluate(() => window.holospace.registry);
      assert.equal(registry.from, "registry");
      // As many as the registry's own index lists today, read here a second time; it has listed 15 and 16.
      const pointer = await (await fetch("https://registry.uor.foundation/index/current.json")).json();
      const index = await (await fetch(`https://registry.uor.foundation/index/${pointer.sha256}.json`)).json();
      const expected = index.apps.filter((entry) => typeof entry?.name === "string" && /^https:\/\//.test(entry.holo?.url ?? "") && /^[0-9a-f]{64}$/.test(entry.holo?.sha256 ?? "")).length;
      assert.ok(expected > 0);
      assert.equal(registry.apps.length, expected);
      const listed = registry.apps.find((entry) => entry.sha256 === app.sha256);
      if (listed) assert.equal(listed.held, true, "the app opened above is marked as held");
      await page.evaluate(() => { window.holospace.opened = null; });
      await page.click(`#registry-list button[data-sha256="${registry.apps[0].sha256}"]`);
      await page.waitForFunction(() => window.holospace.opened !== null, null, { timeout: 60_000 });
      const fromList = await page.evaluate(() => window.holospace.opened);
      assert.equal(fromList.verdict, "verified", registry.apps[0].name);
      assert.equal(fromList.admitted.checked, `sha256:${registry.apps[0].sha256}`);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// A holo built here and at no address a page can fetch: the link names it, the person gives the file.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: with no address in the link, the page takes the app's file from the person, refuses another, and sizes the View to its page`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const file = join(root, "fixtures/evaluator-loan.holo");
      const address = standIn.labelOf(new Uint8Array(await readFile(file)));
      await page.goto(`${url}space.html#app=${address}`);
      await page.waitForFunction(() => !document.getElementById("choose").hidden, null, { timeout: 60_000 });
      // Another app's file is refused by name, and the page goes on waiting.
      await page.setInputFiles("#pick", join(root, "fixtures/Calculator.holo"));
      await page.waitForFunction(() => /not the app this link names/.test(document.getElementById("verdict").textContent), null, { timeout: 20_000 });
      assert.equal(await page.evaluate(() => [window.holospace.ready, document.getElementById("choose").hidden].join()), "false,false");
      // The app's own file opens it, judged as ever.
      await page.setInputFiles("#pick", file);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      const seen = await page.evaluate(() => ({ verdict: window.holospace.verdict, name: document.getElementById("name").textContent, title: document.title, chosen: document.getElementById("choose").hidden, about: document.getElementById("about").hidden, status: document.getElementById("verdict").textContent }));
      assert.deepEqual([seen.verdict, seen.chosen, seen.about], ["verified", true, false]);
      assert.equal(seen.name, seen.title);
      assert.notEqual(seen.name, "A holospace");
      assert.match(seen.status, /^Verified: \d+ of \d+ /);
      // The View's page says its height, and the frame is given it. Waited for as the page says it: framed, the frame
      // fills the window whatever height it is given, so its drawn height says nothing about the page's.
      await page.waitForFunction(() => parseInt(document.getElementById("view").style.height, 10) > 240, null, { timeout: 20_000 });
      const height = await page.evaluate(() => parseInt(document.getElementById("view").style.height, 10));
      assert.ok(height > 240 && height < 4000, `the frame is ${height} px`);
      // Framed, the app is the screen: its frame fills the frame's window, edge to edge under the bar.
      const filled = await page.evaluate(() => ({ framed: document.documentElement.classList.contains("framed"), bottom: Math.round(document.getElementById("view").getBoundingClientRect().bottom), window: Math.round(innerHeight - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--prism-window-bottom")) || 0)) }));
      if (filled.framed) assert.ok(Math.abs(filled.bottom - filled.window) <= 1, JSON.stringify(filled));
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// An app that keeps a session, on the host page: a container on the session engine, its worker loading
// the package's reader, and its state rebuilt from its steps after a reload.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: an app that keeps a session runs as a container on the page, and a reload takes up where it was`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const address = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/SessionProbe.holo"))));
      const n = (count) => "hex:" + count.toString(16).padStart(8, "0");
      await page.goto(`${url}space.html#app=${address}&holo=./fixtures/SessionProbe.holo`);
      const ready = () => page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      await ready();
      const first = await page.evaluate(async () => ({ error: window.holospace.error, container: window.holospace.container, a: await window.holospace.ask("ab"), b: await window.holospace.ask("c") }));
      assert.equal(first.error, null);
      assert.deepEqual([first.container.recovered, first.a, first.b], [false, [n(1), "ab"], [n(2), "abc"]]);
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
      await page.reload();
      await ready();
      const again = await page.evaluate(async () => ({ container: window.holospace.container, c: await window.holospace.ask("d") }));
      assert.deepEqual([again.container.recovered, again.container.lost, again.c], [true, null, [n(3), "abcd"]]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// A machine-backed app: holo-linux's own code names Alpine by the label of its machine record (machine-app.mjs). The
// holospace verifies the app, fetches every part of the machine by its label, resumes it, and answers the app's View
// from it; a part whose bytes are not its label is refused. Needs machine/dist (npm run machine).
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: an app whose code names a machine runs it in its holospace, and its View is answered by Alpine`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const address = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/holo-linux.holo"))));
      const opened = Date.now();
      // holo-linux names a catalog of machines; #os=alpine opens its Alpine Linux without the picker.
      await page.goto(`${url}space.html#app=${address}&holo=./fixtures/holo-linux.holo&os=alpine`);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 120_000 });
      const state = await page.evaluate(() => ({ error: window.holospace.error, verdict: window.holospace.verdict, machine: window.holospace.machine, os: window.holospace.os }));
      assert.equal(state.error, null);
      assert.equal(state.verdict, "verified");
      assert.equal(state.os?.id, "alpine", "the link's #os picked the catalog's Alpine Linux");
      // The machine that runs is the one the catalog names for it (released, so not necessarily this run's build).
      assert.equal(state.machine?.name, state.os.machine, "the machine that runs is the one the catalog names");
      assert.equal(state.machine.arch, "x86_64");
      // By name: only the manifest and the hot pack before it runs; the rest arrives as it is reached.
      assert.equal(state.machine.byName, true, "the machine was resumed by name");
      console.log(`# ${name}: holo-linux verified and its Alpine running ${Date.now() - opened} ms after the page was opened (machine: fetch ${state.machine.fetchMs}, emulator ${state.machine.loadMs}, hot pack and resume ${state.machine.resumeMs}; hot pack ${(state.machine.hotBytes / 1e6).toFixed(1)} MB)`);

      // The View's requests reach the machine: a command line in, what it printed out.
      const asked = Date.now();
      const release = await page.evaluate(() => window.holospace.ask("cat /etc/alpine-release; uname -m; echo sum=$((40+2))"));
      assert.equal(release, "3.24.4\nx86_64\nsum=42");
      console.log(`# ${name}: the app's first command answered by Alpine in ${Date.now() - asked} ms`);
      const kept = await page.evaluate(async () => { await window.holospace.ask("echo kept-$((6*7)) > /root/kept.txt"); return window.holospace.ask("cat /root/kept.txt"); });
      assert.equal(kept, "kept-42", "the machine keeps what an earlier command did");
      const lazy = await page.evaluate(() => window.holospace.machineStatus());
      console.log(`# ${name}: after the session: ${lazy.demanded} pieces fetched on demand (${(lazy.demandedBytes / 1e6).toFixed(1)} MB), ${(lazy.streamedBytes / 1e6).toFixed(1)} MB streamed, ${lazy.absent} RAM pages still absent`);

      // Through the View itself, in its sandboxed frame: the generated form, its Run, its Output.
      // The View is the frame view.html makes inside #view (view.mjs, mountView).
      const view = page.frameLocator("#view").frameLocator("iframe");
      await view.locator("#request").fill("apk --version");
      await view.locator("#submit").click();
      await view.locator("#result").filter({ hasText: "apk-tools " }).waitFor({ timeout: 60_000 });

      // The machine's console (window.holospace.terminal): keys written to it reach Alpine's tty, and what Alpine
      // prints comes back as it is.
      const console_ = await page.evaluate(async () => {
        let seen = "";
        const session = window.holospace.terminal((text) => { seen += text; });
        await session.write("echo console-$((7*6))\r");
        for (let i = 0; i < 400 && !/console-42\r?\n/.test(seen); i++) await new Promise((done) => setTimeout(done, 25));
        session.close();
        return { seen };
      });
      assert.match(console_.seen, /console-42\r?\n/, "a key written to the console is answered by Alpine's shell");

      // The machine's network (machine-net.mjs): Alpine's own apk installs a package over it, from the
      // machine's BLAKE3-named mirror, and the package runs.
      const installed = Date.now();
      const apk = await page.evaluate(async () => {
        let seen = "";
        const session = window.holospace.terminal((text) => { seen += text; });
        await session.write("apk add htop >/dev/null 2>&1; echo apk-$?; htop --version | head -1\r");
        for (let i = 0; i < 7200 && !/apk-\d+[\s\S]*htop[^\n]*\n|apk-[1-9]/.test(seen); i++) await new Promise((done) => setTimeout(done, 50));
        session.close();
        return { seen: seen.slice(-300), net: (await window.holospace.machineStatus()).net };
      });
      assert.match(apk.seen, /apk-0\r?\nhtop 3\.[^\n]*\n/, JSON.stringify(apk));
      assert.ok(apk.net.fromMirror > 0, "the packages came from the mirror");
      console.log(`# ${name}: apk add htop over the machine's network in ${Date.now() - installed} ms (${JSON.stringify(apk.net)})`);

      // A part that is not its label is refused, and nothing runs: here the machine this shell built, from its own dist.
      const built = JSON.parse(await readFile(join(root, "machine/dist/machine.json"), "utf8")).x64.machine;
      const refused = await page.evaluate(async (name) => {
        const { fetchMachine } = await import("./machine-app.mjs");
        const from = new URL("./machine/dist/kappa/", location.href).href;
        const fetchBytes = async (at) => { const bytes = new Uint8Array(await (await fetch(at)).arrayBuffer()); if (bytes.length > 1000) bytes[bytes.length >> 1] ^= 1; return bytes; };
        try { await fetchMachine(name, { from, fetchBytes }); return null; } catch (error) { return error.code; }
      }, built);
      assert.equal(refused, "machine.altered");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// replace(): a build is proved again here, by Lean's kernel from the package's pins, before it replaces what runs.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: once another build replaces the app, the frame names that build, not the first`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const first = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/loan.v6.holo"))));
      const next = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/template.proof.holo"))));
      await page.goto(`${url}space.html#app=${first}&holo=./fixtures/loan.v6.holo`);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      const fingerprint = () => page.evaluate(() => document.querySelector("prism-frame").getAttribute("fingerprint"));
      assert.equal(await fingerprint(), first.slice(7));
      const answer = await page.evaluate(async () => { const r = await window.holospace.replace(new Uint8Array(await (await fetch("./fixtures/template.proof.holo")).arrayBuffer())); return [r.replaced, r.label, r.reason ?? null, r.why ?? null]; });
      assert.deepEqual(answer.slice(0, 2), [true, next], JSON.stringify(answer));
      assert.equal(await fingerprint(), next.slice(7));
    } finally { await browser.close(); }
  });
}

for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a build handed to replace() is proved again here by Lean's kernel, and only then replaces the running app`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const address = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/template.proof.holo"))));
      await page.goto(`${url}space.html#app=${address}&holo=./fixtures/template.proof.holo`);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      const result = await page.evaluate(async () => {
        const bytesOf = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
        const started = performance.now();
        const proved = await window.holospace.replace(await bytesOf("./fixtures/template.proof.holo"));
        const ms = performance.now() - started;
        const unproved = await window.holospace.replace(await bytesOf("./fixtures/loan.v6.holo"));
        const altered = await bytesOf("./fixtures/template.proof.holo");
        altered[altered.length >> 1] ^= 1;
        const broken = await window.holospace.replace(altered);
        // A build whose model states a theorem Lean's kernel refuses: kept, and told where the model states it.
        const refused = await window.holospace.replace(await bytesOf("./fixtures/template.refused.holo"));
        const kept = window.holospace.events.filter((event) => event.type === "kept").at(-1);
        return { proved: { replaced: proved.replaced, label: proved.label, theorems: proved.judged.reproved?.theorems?.map((t) => t.status) }, ms, unproved: [unproved.replaced, unproved.reason, unproved.diagnostics.map((d) => [d.code, d.source])], broken: [broken.replaced, broken.reason], refused: { replaced: refused.replaced, reason: refused.reason, diagnostics: refused.diagnostics }, kept: JSON.parse(JSON.stringify(kept)), status: document.getElementById("container").textContent };
      });
      assert.deepEqual(result.proved, { replaced: true, label: address, theorems: ["proved", "proved"] }, JSON.stringify(result));
      assert.deepEqual(result.unproved, [false, "proof.refused", [["proof.refused", null]]]);
      assert.equal(result.broken[0], false);
      const statement = { path: "src/Contract.lex.tex", start: { line: 153, column: 14 }, end: { line: 153, column: 60 } };
      assert.deepEqual([result.refused.replaced, result.refused.reason, result.refused.diagnostics.map((d) => [d.code, d.severity, d.source])], [false, "proof.refused", [["proof.theorem", "error", statement]]], JSON.stringify(result.refused));
      assert.match(result.refused.diagnostics[0].message, /accepts_exactly_a_request/);
      const refusedLabel = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/template.refused.holo"))));
      assert.deepEqual([result.kept.type, result.kept.label, result.kept.reason, result.kept.diagnostics], ["kept", refusedLabel, "proof.refused", result.refused.diagnostics]);
      assert.match(result.status, /^Replaced by the build/);
      console.log(`# ${name}: a build re-proved by Lean's kernel and swapped in, ${Math.round(result.ms)} ms including the kernel's first opening`);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Preview diagnostics (Phase 1.5): the View's own exceptions, rejections and console errors reach the page as typed
// view-error events, in order, heard from the View's frame alone; with exceptions only, console.error is not told.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: preview diagnostics: a View's exception, rejection and console error reach the page as three view-error events in order, and a forged one is not heard`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const address = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/template.proof.holo"))));
      const viewErrors = (target) => target.evaluate(() => window.holospace.events.filter((event) => event.type === "view-error"));
      // The View's own frame: the sandboxed one view.html makes inside the page's #view (view.mjs, mountView).
      const viewOf = async (target) => { const holder = await (await target.$("#view")).contentFrame(); return (await holder.waitForSelector("iframe", { state: "attached" })).contentFrame(); };
      await page.goto(`${url}space.html#app=${address}&holo=./fixtures/template.proof.holo`);
      await page.waitForFunction(() => window.holospace?.ready === true && window.holospace.shown === true, null, { timeout: 60_000 });
      assert.deepEqual(await page.evaluate(() => window.holospace.events.map((event) => [event.type, event.label])), [["ready", address]]);
      const view = await viewOf(page);
      await view.evaluate(() => {
        setTimeout(() => { throw new Error("thrown by the View"); }, 0);
        setTimeout(() => { Promise.reject(new Error("rejected by the View")); }, 40);
        setTimeout(() => { console.error("logged by the View", 42); }, 80);
      });
      await page.waitForFunction(() => window.holospace.events.filter((event) => event.type === "view-error").length >= 3, null, { timeout: 20_000 });
      const told = await viewErrors(page);
      assert.deepEqual(told.map((event) => event.kind), ["uncaught-exception", "unhandled-rejection", "console-error"], JSON.stringify(told));
      // WebKit mutes every uncaught exception in a frame with an opaque origin to "Script error.", with no error object,
      // whatever script threw it (the View's own inline and module scripts as well): the kind and the order are still
      // told there, the text and stack are not. Rejections and console errors are told in full in every engine.
      const muted = name === "webkit";
      assert.deepEqual(told.map((event) => event.message), [muted ? "Script error." : "Error: thrown by the View", "Error: rejected by the View", "logged by the View 42"]);
      assert.ok(told.every((event) => event.path === "index.html"), JSON.stringify(told.map((event) => event.path)));
      assert.deepEqual(told.map((event) => typeof event.stack), [muted ? "undefined" : "string", "string", "undefined"], "a thrown or rejected error carries its stack");
      // The page itself, another frame on it, and the page through view.html (the frame between the page and the View,
      // which passes on only what its own View says) each say they are the View: none is heard.
      await page.evaluate(() => new Promise((done) => {
        const forged = { kind: "uncaught-exception", message: "forged", path: "index.html" };
        window.postMessage({ holospaceViewError: { ...forged, message: "forged by the page" } }, "*");
        document.getElementById("view").contentWindow.postMessage({ holospaceViewError: { ...forged, message: "forged through view.html" } }, "*");
        const other = document.createElement("iframe");
        other.setAttribute("sandbox", "allow-scripts");
        addEventListener("message", (event) => { if (event.source === other.contentWindow && event.data?.forgedAll === true) done(); });
        other.src = "./forger.html";
        document.body.append(other);
      }));
      // One more from the View itself, after the forgeries: once it is heard, everything sent before it was weighed.
      await view.evaluate(() => console.error("after the forgeries"));
      await page.waitForFunction(() => window.holospace.events.filter((event) => event.type === "view-error").length >= 4, null, { timeout: 20_000 });
      const all = await viewErrors(page);
      assert.deepEqual(all.map((event) => event.message), [...told.map((event) => event.message), "after the forgeries"]);

      // Exceptions only: the View's console.error is not told, its exceptions are.
      const quiet = await browser.newPage();
      await quiet.goto(`${url}space.html#app=${address}&holo=./fixtures/template.proof.holo&view-errors=exceptions-only`);
      await quiet.waitForFunction(() => window.holospace?.ready === true && window.holospace.shown === true, null, { timeout: 60_000 });
      const quietView = await viewOf(quiet);
      for (const round of [1, 2]) {
        await quietView.evaluate((n) => { console.error(`not told ${n}`); setTimeout(() => { throw new Error(`told ${n}`); }, 0); }, round);
        await quiet.waitForFunction((n) => window.holospace.events.filter((event) => event.type === "view-error").length >= n, round, { timeout: 20_000 });
      }
      assert.deepEqual((await viewErrors(quiet)).map((event) => [event.kind, event.message]), [1, 2].map((n) => ["uncaught-exception", muted ? "Script error." : `Error: told ${n}`]));
    } finally { await browser.close(); }
  });
}

// Preview events (Phase 1.5), as an embedding host hears them: ready, then one replace after a build proved here and
// one kept, with its reason, for each build refused, in order and only after each is decided; and reload mounts the
// View again from the build that runs.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: preview events: a host is told ready, replace once after a proved build, kept with its reason after a refused one, and reload mounts the View again`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const proved = new Uint8Array(await readFile(join(root, "fixtures/template.proof.holo")));
      const address = standIn.labelOf(proved);
      const unproved = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/loan.v6.holo"))));
      const altered = proved.slice();
      altered[altered.length >> 1] ^= 1;
      // The host: a page of this origin that frames the holospace embedded and keeps what it is told, from that frame only.
      await page.goto(`${url}other-page.html`);
      await page.evaluate((src) => {
        window.told = [];
        const space = document.createElement("iframe");
        space.id = "space";
        space.style.cssText = "width: 900px; height: 700px";
        addEventListener("message", (event) => { if (event.source === space.contentWindow && event.data?.holospaceEvent) window.told.push(event.data.holospaceEvent); });
        space.src = src;
        document.body.append(space);
      }, `${url}space.html#app=${address}&holo=./fixtures/template.proof.holo&embed=1`);
      await page.waitForFunction(() => window.told.some((event) => event.type === "ready"), null, { timeout: 60_000 }).catch(async (error) => {
        // What the host was told and what the holospace says, so a timeout says where it stopped.
        const at = await (await page.$("#space")).contentFrame();
        const seen = await at.evaluate(() => ({ error: window.holospace?.error, verdict: document.getElementById("verdict")?.textContent })).catch(() => null);
        throw Object.assign(error, { message: `${error.message}
told: ${JSON.stringify(await page.evaluate(() => window.told))}
holospace: ${JSON.stringify(seen)}` });
      });
      const space = await (await page.$("#space")).contentFrame();
      await space.waitForFunction(() => window.holospace?.shown === true, null, { timeout: 60_000 });
      const answers = await space.evaluate(async (alteredBytes) => {
        const bytesOf = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
        const one = await window.holospace.replace(await bytesOf("./fixtures/template.proof.holo"));
        const two = await window.holospace.replace(await bytesOf("./fixtures/loan.v6.holo"));
        const three = await window.holospace.replace(new Uint8Array(alteredBytes));
        return [one, two, three].map((answer) => [answer.replaced, answer.reason ?? null]);
      }, [...altered]);
      assert.deepEqual(answers, [[true, null], [false, "proof.refused"], [false, "holo.blocked"]]);
      await page.waitForFunction(() => window.told.filter((event) => event.type !== "view-error").length >= 4, null, { timeout: 20_000 });
      const decisions = (await page.evaluate(() => window.told)).filter((event) => event.type !== "view-error");
      const said = decisions.map((event) => [event.type, event.label ?? null, event.from ?? null, event.to ?? null, event.reason ?? null]);
      assert.deepEqual(said, [
        ["ready", address, null, null, null],
        ["replace", null, address, address, null],
        ["kept", unproved, null, null, "proof.refused"],
        ["kept", standIn.labelOf(altered), null, null, "holo.blocked"],
      ], JSON.stringify(decisions));
      // What the host is told is what the page told itself, in the same order.
      assert.deepEqual(await space.evaluate(() => window.holospace.events.filter((event) => event.type !== "view-error")), decisions);

      // Reload: the View is mounted again, a new page in the same frame, from the build that runs. The View's own frame
      // is the one view.html makes inside #view; each mount is a new view.html, so a new frame of the View's.
      const viewIn = async () => { const holder = await (await space.$("#view")).contentFrame(); return (await holder.waitForSelector("iframe", { state: "attached" })).contentFrame(); };
      const view = await viewIn();
      await view.evaluate(() => { window.marked = true; });
      assert.deepEqual(await space.evaluate(() => window.holospace.reload()), { label: address });
      const again = await viewIn();
      assert.equal(await again.evaluate(() => window.marked === undefined && document.body.childElementCount > 0), true);
      // Asked by the host, from the framing window.
      await again.evaluate(() => { window.marked = true; });
      await page.evaluate(() => document.getElementById("space").contentWindow.postMessage({ holospaceHostReload: true }, "*"));
      let third = null;
      for (let i = 0; i < 200; i += 1) {
        const at = await viewIn().catch(() => null);
        if (at && at !== again && !at.isDetached() && (await at.evaluate(() => window.marked === undefined && document.body?.childElementCount > 0).catch(() => false))) { third = at; break; }
        await page.waitForTimeout(100);
      }
      assert.ok(third, "the host's reload mounted the View again");
      // The remounted View's errors still reach the host.
      await third.evaluate(() => console.error("after the reload"));
      await page.waitForFunction(() => window.told.some((event) => event.type === "view-error" && event.message === "after the reload"), null, { timeout: 20_000 });
      assert.equal((await page.evaluate(() => window.told)).filter((event) => event.type === "replace").length, 1, "replace was told once, for the one build that replaced the app");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Pull: an app bundle from a Prism store, by its label; the holo it names runs, its model goes into the workspace.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: an app bundle pulled from a store by its label opens verified with its model in the workspace, and an altered object is refused`, async () => {
    const enc = new TextEncoder();
    const put = (bytes) => { const label = standIn.labelOf(bytes); storeObjects.set(label.slice(7), bytes); return label; };
    const holo = new Uint8Array(await readFile(join(root, "fixtures/template.proof.holo")));
    const model = { "lexlean.toml": enc.encode('[package]\nname = "pulled"\n'), "src/Contract.lex.tex": enc.encode("\\begin{lexlean}{Contract}") };
    const manifest = { schema: "prism/app-bundle/1", starter: null, entry: "src/Contract.lex.tex", model: Object.fromEntries(Object.entries(model).map(([path, bytes]) => [path, put(bytes)])), built: { kind: "holo", holo: put(holo), address: standIn.labelOf(holo), semanticId: null } };
    const bundle = put(enc.encode(JSON.stringify(manifest)));
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const ready = () => page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      await page.goto(`${url}space.html#bundle=${bundle}&from=${url}store/`);
      await ready();
      const seen = await page.evaluate(async () => ({ error: window.holospace.error, verdict: window.holospace.verdict, app: window.holospace.app?.address, pulled: window.holospace.pulled }));
      assert.deepEqual(seen, { error: null, verdict: "verified", app: standIn.labelOf(holo), pulled: { bundle, files: 2 } });
      // Planted: one model file altered in the store. Nothing of the bundle is taken.
      const fileLabel = manifest.model["src/Contract.lex.tex"].slice(7);
      const kept = storeObjects.get(fileLabel);
      storeObjects.set(fileLabel, enc.encode("something else"));
      const fresh = await browser.newPage();
      await fresh.goto(`${url}space.html#bundle=${bundle}&from=${url}store/`);
      await fresh.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      assert.equal(await fresh.evaluate(() => window.holospace.error), "bundle.altered");
      storeObjects.set(fileLabel, kept);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// A holo link: holo://blake3:<hex>?from=<store>, resolved over the stores it names and, once learned, by the label alone.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a holo link opens its app from the store it names, takes only the label's bytes, and the label alone opens it again`, async () => {
    const holo = new Uint8Array(await readFile(join(root, "fixtures/template.proof.holo")));
    const label = standIn.labelOf(holo);
    storeObjects.set(label.slice(7), holo);
    const browser = await playwright[name].launch();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const seen = (p) => p.evaluate(() => ({ error: window.holospace.error, verdict: window.holospace.verdict, app: window.holospace.app?.address, store: window.holospace.store }));
      await page.goto(`${url}space.html#holo://${label}?from=${url}store/`);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      assert.deepEqual(await seen(page), { error: null, verdict: "verified", app: label, store: `${url}store/` });
      // The store is learned: in this browser the label alone opens the app.
      const again = await context.newPage();
      await again.goto(`${url}space.html#holo://${label}`);
      await again.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      assert.equal((await seen(again)).verdict, "verified");
      // Other bytes under the label are never taken, and a link of another form is refused by name.
      storeObjects.set(label.slice(7), new TextEncoder().encode("other bytes"));
      const forged = await (await browser.newContext()).newPage();
      await forged.goto(`${url}space.html#holo://${label}?from=${url}store/`);
      await forged.waitForFunction(() => !document.getElementById("choose").hidden, null, { timeout: 60_000 });
      assert.match(await forged.evaluate(() => document.getElementById("verdict").textContent), /None of the 1 stores asked holds/);
      const bad = await (await browser.newContext()).newPage();
      await bad.goto(`${url}space.html#holo://sha256:${label.slice(7)}`);
      await bad.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      assert.equal(await bad.evaluate(() => window.holospace.error), "holo.link");
      assert.deepEqual(errors, []);
    } finally {
      storeObjects.set(label.slice(7), holo);
      await browser.close();
    }
  });
}

// One origin per holospace, on a local stand-in for the owner's domain: every name under "localhost" is this
// machine, as a wildcard domain's subdomains are one host. The browser then keeps each holospace's storage apart.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: with a domain set, a holospace opens at its app's own origin, refuses another app there, and keeps its storage from other holospaces`, async () => {
    const { hostOf } = await import("../origin.mjs");
    const loan = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/loan.v6.holo"))));
    const calculator = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/Calculator.v5.holo"))));
    const port = new URL(url).port;
    originSetting = { domain: "localhost" };
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const ready = (target) => target.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      // From the shell's own origin, the page goes to the app's.
      await page.goto(`http://localhost:${port}/space.html#app=${loan}&holo=./fixtures/loan.v6.holo`);
      await page.waitForURL((at) => at.hostname === hostOf(loan, "localhost"), { timeout: 30_000 });
      await ready(page);
      const opened = await page.evaluate(() => ({ error: window.holospace.error, verdict: window.holospace.verdict, origin: window.holospace.origin }));
      assert.deepEqual(opened, { error: null, verdict: "verified", origin: `http://${hostOf(loan, "localhost")}:${port}` });
      await page.evaluate(() => localStorage.setItem("mine", "the loan app's"));
      // Planted: another app's link at this holospace's origin. Refused; nothing of it opens here.
      const other = await browser.newPage();
      await other.goto(`http://${hostOf(loan, "localhost")}:${port}/space.html#app=${calculator}&holo=./fixtures/Calculator.v5.holo`);
      await ready(other);
      assert.deepEqual(await other.evaluate(() => [window.holospace.error, window.holospace.verdict]), ["app.origin", null]);
      // Another app's holospace is another origin: what the first keeps is not there.
      const second = await browser.newPage();
      await second.goto(`http://localhost:${port}/space.html#app=${calculator}&holo=./fixtures/Calculator.v5.holo`);
      await second.waitForURL((at) => at.hostname === hostOf(calculator, "localhost"), { timeout: 30_000 });
      await ready(second);
      assert.deepEqual(await second.evaluate(() => [window.holospace.verdict, localStorage.getItem("mine"), location.origin === window.holospace.origin]), ["verified", null, true]);
      assert.deepEqual(errors, []);
    } finally { originSetting = null; await browser.close(); }
  });
}

// The frame's theme. The frame marks the page's <html>; an app's page is sealed off and cannot see that, so it is told
// (view.mjs, serveTheme), and it says back which theme it shows.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: an app's page is told the frame's theme, and immersive's photo shows only behind a page that takes it`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await (await browser.newContext({ colorScheme: "light" })).newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const address = standIn.labelOf(new Uint8Array(await readFile(join(root, "fixtures/evaluator-loan.holo"))));
      await page.goto(`${url}space.html#app=${address}&holo=./fixtures/evaluator-loan.holo`);
      await page.waitForFunction(() => window.holospace?.ready === true && document.documentElement.classList.contains("framed"), null, { timeout: 60_000 });
      // The frame's own marks, set as the frame sets them.
      const mark = (theme) => page.evaluate((to) => { const marks = document.documentElement.classList; marks.toggle("dark", to !== "light"); marks.toggle("immersive", to === "immersive"); }, theme);
      const seen = () => page.evaluate(() => ({ themed: document.getElementById("view").dataset.themed ?? null, mount: getComputedStyle(document.getElementById("mount")).backgroundColor, ground: getComputedStyle(document.body).backgroundColor, scheme: getComputedStyle(document.documentElement).colorScheme }));
      const clear = "rgba(0, 0, 0, 0)";
      // The page under the frame follows the frame, whatever the system prefers (here: light).
      await mark("dark");
      assert.deepEqual([(await seen()).ground, (await seen()).scheme], ["rgb(21, 19, 18)", "dark"]);
      await mark("light");
      assert.deepEqual([(await seen()).ground, (await seen()).scheme], ["rgb(243, 243, 238)", "light"]);
      // A page that takes no theme says nothing, and keeps the ground it was given under immersive.
      await mark("immersive");
      await page.waitForTimeout(300);
      const plain = await seen();
      assert.equal(plain.themed, null);
      assert.notEqual(plain.mount, clear);
      // A page that takes the theme marks its own root, as a page of prism-code's design system does.
      await page.evaluate(async () => {
        const { mountView, viewDocument } = await import("./view.mjs");
        const taking = "<!doctype html><html><head><script>addEventListener('message', (event) => { const theme = event.data && event.data.holospaceTheme; if (typeof theme !== 'string') return; const marks = document.documentElement.classList; marks.toggle('light', theme === 'light'); marks.toggle('dark', theme !== 'light'); marks.toggle('immersive', theme === 'immersive'); });</script></head><body>a page that takes the theme</body></html>";
        await mountView(document.getElementById("view"), viewDocument({ entry: "index.html", files: { "index.html": taking } }));
      });
      const shows = (theme) => page.waitForFunction((want) => document.getElementById("view").dataset.themed === want, theme, { timeout: 20_000 });
      // Told as it loads, with no change of theme to prompt it; immersive's photo is let through behind it.
      await shows("immersive");
      assert.equal((await seen()).mount, clear);
      const inside = () => viewFrame(page).evaluate(() => document.documentElement.className);
      assert.equal(await inside(), "dark immersive");
      // And on every change.
      await mark("light");
      await shows("light");
      assert.equal(await inside(), "light");
      assert.notEqual((await seen()).mount, clear);
      await mark("dark");
      await shows("dark");
      assert.equal(await inside(), "dark");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

// Opening an app seen before: labels by the pinned WebAssembly hasher, and a verdict receipt sealed with a key
// this origin keeps in IndexedDB, used on the next page and refused when the store's copy is changed.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: the library hashes with the engine's faster hasher, and a verdict receipt sealed in IndexedDB stands in for an app's vectors on the next page`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const visit = async () => {
        await page.goto(`${url}other-page.html`);
        await page.waitForFunction(() => window.library !== undefined);
        return page.evaluate(async () => {
          const h = await window.library.openHolospace({ receipt: true });
          const bytes = new Uint8Array(await (await fetch("./fixtures/loan.v6.holo")).arrayBuffer());
          const opened = await h.open(bytes, { receipt: true });
          const step = await h.run(opened).step(new TextDecoder().decode(opened.vectors[0].request));
          return { hashing: h.hashing(), build: h.build, verdict: opened.verdict, receipt: opened.receipt, from: opened.replayedFrom, step, want: new TextDecoder().decode(opened.vectors[0].response), durable: h.store.durable };
        });
      };
      const first = await visit();
      // The hasher is the engine's faster one (hash.mjs): JavaScript's in Firefox, the pinned WebAssembly module's
      // elsewhere. The digests are the same either way, which the verdict below holds.
      assert.equal(first.hashing, name === "firefox" ? "js" : "wasm");
      assert.match(first.build, /^blake3:[0-9a-f]{64}$/);
      assert.deepEqual([first.verdict, first.receipt, first.from, first.step], ["verified", "written", "vectors", [first.want]]);
      const second = await visit();
      // A store that keeps nothing across a page (WebKit under this tool, with no service worker) has no receipt to find.
      if (!second.durable || (name === "webkit" && second.receipt === "written")) console.log(`# ${name}: the receipt was not there on the next page: ${second.receipt}`);
      else assert.deepEqual([second.verdict, second.receipt, second.from, second.step], ["verified", "used", "receipt", [first.want]]);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });

  // The whole loop, with Prism IDE itself: an app built before Lean's toolchain moved (fixtures/old-toolchain, the
  // template's own app as published, a v4 holo with its model beside it) is opened, LexLean says its toolchain is not
  // the one it pins, the IDE moves it there, its theorem is proved in the tab, a rule is edited, the build is proved
  // again by the holospace, which starts it as the app's container, and the running app answers by the edited rule.
  //
  // The IDE is framed from another site, so desktop Chrome runs it in a renderer process of its own. Playwright's
  // Chromium (its headless shell) isolates no site unless asked: there the IDE shared this page's process, and the
  // guest instances its own workers leave for their collector (832 made in this test, more than a hundred held at
  // once) took the WebAssembly address space the process has, about a hundred memories, from under the holospace's
  // own requests ("Out of memory: Cannot allocate Wasm memory"). It is asked here, as desktop Chrome does it.
  test(`${name}: an app made before the toolchain moved is edited in Prism IDE, proved, built and run in its holospace`, async () => {
    const browser = await playwright[name].launch(name === "chromium" ? { args: ["--site-per-process"] } : {});
    try {
      const page = await (await browser.newContext()).newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const holo = await readFile(join(root, "fixtures/old-toolchain/app.holo"));
      const sha256 = createHash("sha256").update(holo).digest("hex");
      const ide = `&ide=${realIde.label}&source=${ideUrl}real/`;
      await page.goto(`${url}space.html#app=sha256:${sha256}&holo=./fixtures/old-toolchain/app.holo${ide}`);
      await page.waitForFunction(() => window.holospace?.ready === true || window.holospace?.error, null, { timeout: 120000 });
      assert.equal(await page.evaluate(() => window.holospace.verdict), "verified");
      const ask = () => page.evaluate(async () => (await window.holospace.ask("x")).map((b) => (typeof b === "string" ? b : new TextDecoder().decode(b))).join(""));
      assert.equal(await ask(), "invalid request");

      const opened = await page.evaluate(() => window.holospace.edit());
      assert.equal(opened.label, realIde.label, JSON.stringify(opened));
      let frame = null;
      for (let i = 0; i < 600 && !frame; i++) { frame = page.frames().find((f) => f.url().includes("/edit/ide/")) ?? null; if (!frame) await page.waitForTimeout(100); }
      assert.ok(frame, "the IDE's frame");
      // Only a frame in a process of its own takes a session of its own: the IDE's address space is not the holospace's.
      if (name === "chromium") await page.context().newCDPSession(frame).then((session) => session.detach());
      await frame.waitForFunction(() => window.prismModel?.ready === true, null, { timeout: 240000 });

      // LexLean refuses the old toolchain on lexlean.toml, which the Explorer then lists, and the move is offered.
      const first = await frame.evaluate(() => ({ codes: window.prismModel.last.diagnostics.map((d) => d.code), to: window.prismModel.toolchain?.to ?? null, shown: window.prismModel.shown ?? [], offered: document.getElementById("moveToolchain")?.hidden === false }));
      assert.deepEqual(first, { codes: ["LLC0101"], to: "leanprover/lean4:v4.32.2", shown: ["lexlean.toml"], offered: true });
      assert.deepEqual(await frame.evaluate(() => window.prismModel.moveToolchain()), ["lean-toolchain", "lexlean.lock", "lexlean.toml"]);
      await frame.waitForFunction(() => window.prismModel.last?.success === true && window.prismModel.proof?.total > 0 && window.prismModel.proof.proved === window.prismModel.proof.total, null, { timeout: 300000 });

      // The edit: the answer to a request that is not 384 bytes, and the examples that say it.
      await frame.evaluate(() => {
        const m = window.prismModel;
        m.setText(m.text().replaceAll('(prim utf8_encode "invalid request" : Bytes)', '(prim utf8_encode "bad request" : Bytes)').replaceAll("response := 0x696e76616c69642072657175657374}", "response := 0x6261642072657175657374}"));
      });
      // The app is asked once after each build the holospace takes, not on a timer: every request is a fresh instance
      // of the guest, and asking every half second until the build landed kept hundreds of instances' memory waiting
      // for collection, which ran Chromium out of WebAssembly memory on CI.
      const deadline = Date.now() + 300000;
      for (let seen = 0; ; ) {
        const timeout = deadline - Date.now();
        assert.ok(timeout > 0, `the running app never answered by the edited rule: ${JSON.stringify(await page.evaluate(() => window.holospace.replaced))}`);
        await page.waitForFunction((count) => window.holospace.replaced.length > count, seen, { timeout });
        seen = await page.evaluate(() => window.holospace.replaced.length);
        if ((await ask()) === "bad request") break;
      }
      const replaced = await page.evaluate(() => window.holospace.replaced.map((r) => ({ replaced: r.replaced, started: r.started === true, proved: r.judged?.reproved?.passed === true })));
      assert.ok(replaced.every((r) => r.replaced && r.proved), JSON.stringify(replaced));
      assert.deepEqual(replaced.filter((r) => r.started).length, 1, "one container is started, and later builds replace inside it");
      assert.equal(await page.evaluate(() => window.holospace.container?.started), "replace");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}
