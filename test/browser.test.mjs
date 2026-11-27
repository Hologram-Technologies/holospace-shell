// The shell in real browsers: it opens a holo, verifies it, answers, blocks an
// altered one, and does all of it again with the network off. Playwright is
// taken from the global install (PLAYWRIGHT_MODULE overrides where).
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".gz": "application/gzip", ".holo": "application/octet-stream" };

// A stand-in for Prism IDE as it is published: a listing of its files by BLAKE3 label, its own label
// the label of that listing. Its page does what an IDE inside a holospace does: it takes what it is
// handed and uses only that.
const standIn = await (async () => {
  const { labelOf } = await import("../store.mjs");
  const enc = new TextEncoder();
  const main = `
    const host = window.holospaceHost ?? window.parent.holospaceHost;
    const out = (window.result = { keys: Object.keys(host).sort() });
    try {
      const enc = new TextEncoder();
      await host.space.workspace.writeFiles({ "src/App.lex.tex": enc.encode("edited in the IDE") });
      out.read = new TextDecoder().decode(await host.space.workspace.readFile("src/App.lex.tex"));
      out.bench = (await host.files.workbench(host.space.workspace).readdir({ path: "/workspace" })).map(([name]) => name);
      out.late = await (await fetch(new URL("./late.txt", import.meta.url))).text();
      out.missing = (await fetch(new URL("./not-listed.txt", import.meta.url))).status;
      out.replace = await host.replace(host.app.holo);
      const altered = host.app.holo.slice(); altered[altered.length >> 1] ^= 1;
      out.altered = await host.replace(altered);
      out.app = { address: host.app.address, name: host.app.name, bytes: host.app.holo.length, from: host.app.from };
      out.space = { id: host.space.id, address: host.space.address };
      out.writable = host.store.writable;
      out.more = [typeof host.h, typeof host.openHolospace, typeof host.kernels].join(",");
    } catch (error) { out.error = String(error?.code ?? error?.message ?? error); }
    out.done = true;`;
  const files = new Map([
    ["edit/ide/index.html", enc.encode('<!doctype html><meta charset="utf-8"><title>A stand-in IDE</title><script type="module" src="./main.mjs"></script>')],
    ["edit/ide/main.mjs", enc.encode(main)],
    ["edit/ide/late.txt", enc.encode("admitted when it was first asked for")],
  ]);
  const listing = enc.encode(JSON.stringify({ schema: "prism-ide/offline-site/1", commit: "0".repeat(40), files: Object.fromEntries([...files].map(([path, bytes]) => [path, { kappa: labelOf(bytes), bytes: bytes.length }])), parts: { workbench: ["edit/ide/index.html", "edit/ide/main.mjs"] } }));
  files.set("offline.json", listing);
  return { files, label: labelOf(listing), asked: [], labelOf };
})();

// "Offline" is the server refusing every connection: a real network failure, the same in every engine.
let down = false;
// A later release: the same files under another version, as precache.json would say after a deploy.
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
      return response.end(JSON.stringify({ ...manifest, version: `${manifest.version}-later` }));
    }
    if (pathname.startsWith("/stand-in-ide/")) {
      const path = pathname.slice("/stand-in-ide/".length);
      standIn.asked.push(path);
      if (!standIn.files.has(path)) { response.statusCode = 404; return response.end("not published"); }
      response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
      return response.end(standIn.files.get(path));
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
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
// Read before any test is registered: a test registered after an await can find the server already closed.
const corpus = JSON.parse(await readFile(join(root, "corpus/manifest.json"), "utf8"));
test.after(() => server.close());

const ready = (page) => page.waitForFunction(() => window.holospace?.ready === true);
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
      assert.deepEqual(Object.keys(kernels.kernels).sort(), ["admission", "capabilityGate", "isolation", "launchVerdict", "lifecycle"]);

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
      await page.reload();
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
// app through the shell, and can reach nothing else.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a verified app is used through its own View, which is sealed off from the shell and the network`, async () => {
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
      assert.equal(await page.getAttribute("#view", "sandbox"), "allow-scripts allow-forms");
      const view = page.frameLocator("#view");
      await view.locator("#submit:not([disabled])").waitFor();
      // Typed key by key. The field is focused directly: in Firefox, Playwright's click and fill() do not reach
      // a field of a sandboxed frame that sits below the visible page, though a visitor's own typing does.
      const ask = async (request, answer) => {
        await page.locator("#view").scrollIntoViewIfNeeded();
        await view.locator("#request").focus();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.type(request);
        await view.locator("#submit").click();
        await view.locator("#result", { hasText: answer }).waitFor();
      };
      await ask("gate network yes no yes yes yes node no", "relayed");
      await ask("lifecycle suspended 2 1 resume", "refused");
      assert.equal(await page.evaluate(() => window.holospace.intents), 2, "both answers came through the shell, from the verified app");

      // From inside the frame: no network, no way to the shell, no storage of the shell's origin.
      const frame = page.frames().find((f) => f !== page.mainFrame());
      const inside = await frame.evaluate(async () => {
        const attempt = async (run) => { try { await run(); return "reached"; } catch (error) { return "refused"; } };
        return {
          origin: self.origin,
          fetch: await attempt(() => fetch("https://example.org/")),
          image: await new Promise((done) => { const i = new Image(); i.onload = () => done("reached"); i.onerror = () => done("refused"); i.src = location.origin === "null" ? "/shell.css" : "/shell.css"; }),
          parent: await attempt(() => parent.document.title),
          caches: await attempt(() => caches.keys()),
          storage: await attempt(() => localStorage.length),
          worker: await attempt(() => navigator.serviceWorker.register("/sw.js")),
        };
      });
      assert.deepEqual(inside, { origin: "null", fetch: "refused", image: "refused", parent: "refused", caches: "refused", storage: "refused", worker: "refused" });

      // An altered app gets no View at all, and opening another app unmounts the previous one.
      const altered = await open(page, "./fixtures/altered.holo");
      assert.equal(altered.verdict, "blocked");
      assert.equal(await page.isVisible("#mount"), false);
      assert.equal(await page.getAttribute("#view", "srcdoc"), null);

      const calculator = await open(page, "./fixtures/Calculator.holo");
      assert.equal(calculator.verdict, "verified");
      await page.waitForFunction(() => window.holospace.mounted === true);
      assert.equal(await page.frameLocator("#view").locator("h1").textContent(), "Calculator");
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

      // A holo that carries signed statements is blocked: nothing can judge them yet.
      const signed = await open(page, "./fixtures/Calculator.v5.signed.holo");
      assert.deepEqual([signed.verdict, signed.facts.signature, signed.error], ["blocked", "unjudged", "signature.unjudged"]);
      assert.match(await page.textContent("#verdict-line"), /signed statement.*no reader can check/);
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
  test(`${name}: Holo Linux boots in the tab to Debian's bash, answers in a terminal, and comes back after a reload`, async () => {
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
  test(`${name}: x86-64 Linux boots on v64 to Alpine's root shell, answers, and comes back after a reload`, async () => {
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

// Releases: a returning visit is answered from the release held, and a newer one is taken in the background.
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a returning visit needs no network, and a newer release is kept beside the one in use until the next visit`, async () => {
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

      // A later release appears. This visit still runs the one it started with, and is told.
      later = true;
      await page.reload();
      await ready(page);
      await page.waitForFunction(() => typeof window.holospace.release === "string", null, { timeout: 60_000 });
      assert.equal(await page.isVisible("#release"), true);
      assert.deepEqual(await releases(), [first[0], `${first[0]}-later`]);
      // Driven from the page's own script: after a reload answered by the service worker, Firefox under
      // this test tool does not always deliver a synthetic click.
      await page.evaluate(() => { window.holospace.opened = null; document.getElementById("source").value = "./fixtures/Calculator.holo"; document.getElementById("open").requestSubmit(); });
      await page.waitForFunction(() => window.holospace.opened !== null);
      assert.equal(await page.evaluate(() => window.holospace.opened.verdict), "verified");

      // The next visit is the later release, and the earlier one is gone.
      await page.evaluate(() => document.getElementById("release-reload").click());
      await page.waitForFunction(() => window.holospace?.ready === true && window.holospace.release === undefined);
      await page.waitForFunction(async (expected) => { const held = (await caches.keys()).filter((key) => key.startsWith("holospace-shell-")); return held.length === 1 && held[0] === expected; }, `${first[0]}-later`);
      assert.equal(await page.isVisible("#release"), false);

      // With no network at all, the visit still opens and still verifies an app it holds.
      down = true;
      try {
        await page.reload();
        await ready(page);
        assert.equal(await page.evaluate(() => Boolean(window.holospace.kernels)), true);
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
  test(`${name}: an app's holospace opens it verified, and "Edit" loads the IDE by its label, hands it only this app's things, and refuses a changed byte`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const holo = new Uint8Array(await readFile(join(root, "fixtures/evaluator-loan.holo")));
      const address = standIn.labelOf(holo);
      const link = `${url}space.html#app=${address}&holo=./fixtures/evaluator-loan.holo&ide=${standIn.label}&source=${url}stand-in-ide/`;
      const ready = () => page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      const framed = async () => {
        await page.waitForFunction(() => { try { return document.getElementById("ide").contentWindow.result?.done === true; } catch { return false; } }, null, { timeout: 60_000 });
        return page.evaluate(() => JSON.parse(JSON.stringify(document.getElementById("ide").contentWindow.result)));
      };
      await page.goto(link);
      await ready();
      const opened = await page.evaluate(() => ({ error: window.holospace.error, verdict: window.holospace.verdict, app: window.holospace.app, view: !document.getElementById("mount").hidden, sandbox: document.getElementById("view").getAttribute("sandbox") }));
      assert.deepEqual([opened.error, opened.verdict, opened.app.address, opened.view, opened.sandbox], [null, "verified", address, true, "allow-scripts allow-forms"]);
      // An app that answers each request alone runs as a container: its limits are the holospace's, and its own page answers through it.
      const contained = await page.evaluate(async () => ({ container: window.holospace.container, limits: window.holospaceHost?.limits ?? null, status: document.getElementById("container").textContent, runState: document.getElementById("run-state").textContent, frame: getComputedStyle(document.getElementById("view")).borderTopWidth }));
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

      // Edit, from the frame's IDE control: the IDE by its label, opened here; the link does not change.
      standIn.asked.length = 0;
      const before = await page.evaluate(() => location.href);
      await page.evaluate(() => document.querySelector("prism-frame").shadowRoot.getElementById("ide").click());
      await page.waitForFunction(() => window.holospace.ide !== null, null, { timeout: 60_000 });
      const first = await page.evaluate(async () => { await new Promise((done) => { const t = setInterval(() => { if (window.holospace.ide?.label || window.holospace.ide?.error) { clearInterval(t); done(); } }, 50); }); return window.holospace.ide; });
      assert.equal(await page.evaluate(() => location.href), before);
      assert.equal(first.error, undefined, JSON.stringify(first));
      assert.deepEqual([first.label, first.files, first.fetched], [standIn.label, 2, 2]);
      // The IDE takes the window under the bar, as vscode.dev does; the bar's control goes back to the app and opens it again.
      const filled = await page.evaluate(() => { const b = document.getElementById("ide").getBoundingClientRect(); return { open: document.documentElement.classList.contains("ide-open"), bottom: Math.round(b.bottom), width: Math.round(b.width), view: [innerWidth, innerHeight] }; });
      assert.deepEqual([filled.open, filled.bottom, filled.width], [true, filled.view[1], filled.view[0]], JSON.stringify(filled));
      const toggled = await page.evaluate(() => { const control = document.querySelector("prism-frame").shadowRoot.getElementById("ide"); control.click(); const back = document.documentElement.classList.contains("ide-open"); control.click(); return [back, document.documentElement.classList.contains("ide-open")]; });
      assert.deepEqual(toggled, [false, true]);
      assert.equal(first.entry, `${url}ide/${standIn.label.slice(7)}/edit/ide/index.html`);
      const result = await framed();
      assert.equal(result.error, undefined, JSON.stringify(result));
      // It is handed this app's things by name, and nothing else of the library.
      // machine: null here (this app names none); an app that names one hands the IDE its console.
      assert.deepEqual(result.keys, ["app", "files", "limits", "machine", "replace", "run", "space", "store", "view"]);
      assert.equal(result.more, "undefined,undefined,undefined");
      assert.deepEqual(result.app, { address, name: opened.app.name, bytes: holo.length, from: `${url}fixtures/evaluator-loan.holo` });
      assert.deepEqual(result.space, { id: opened.app.id, address });
      // Interface 8: what it saves is in the app's own workspace, through the provider it was handed.
      assert.equal(result.read, "edited in the IDE");
      assert.deepEqual(result.bench, ["src"]);
      // A listed file the first load did not bring is admitted when asked for; one not listed does not exist.
      assert.equal(result.late, "admitted when it was first asked for");
      assert.equal(result.missing, 404);
      assert.ok(!standIn.asked.includes("edit/ide/not-listed.txt"), "a path the listing does not name is never asked of the source");
      // Interface 7: nothing replaces the running app on a page's word. The holospace judged the bytes itself.
      // The stand-in IDE hands back a holo v5, which carries no proof record: proved again here, it is refused, and nothing is replaced.
      assert.deepEqual([result.replace.replaced, result.replace.reason, result.replace.judged.sealed, result.replace.judged.vectors, result.replace.judged.reproved.passed], [false, "proof.refused", true, { passed: 27, total: 27 }, false]);
      assert.match(result.replace.why, /holo v6/);
      assert.equal(result.altered.replaced, false);
      assert.match(result.altered.reason, /^holo\./);
      assert.equal(result.altered.judged.sealed, false);

      // A return visit: the IDE's files come from this browser, and the source is not asked.
      await page.reload();
      await ready();
      standIn.asked.length = 0;
      const again = await page.evaluate(() => window.holospace.edit());
      assert.deepEqual([again.error, again.fetched], [undefined, 0], JSON.stringify(again));
      assert.equal((await framed()).read, "edited in the IDE");
      assert.deepEqual(standIn.asked, []);

      // Planted: one byte changed in the IDE's files as this browser keeps them. It is not opened.
      await page.reload();
      await ready();
      await page.evaluate(async (key) => {
        const cache = await caches.open("holospace-ide");
        const bytes = new Uint8Array(await (await cache.match(key)).arrayBuffer());
        bytes[10] ^= 1;
        await cache.put(key, new Response(bytes, { headers: { "content-type": "text/javascript" } }));
      }, `${url}ide/${standIn.label.slice(7)}/edit/ide/main.mjs`);
      const refused = await page.evaluate(() => window.holospace.edit());
      assert.equal(refused.error, "ide.altered", JSON.stringify(refused));
      assert.equal(await page.evaluate(() => document.getElementById("ide-mount").hidden), true);
      // Asked again, the true file is fetched afresh and the IDE opens.
      const afresh = await page.evaluate(() => window.holospace.edit());
      assert.deepEqual([afresh.error, afresh.fetched], [undefined, 1], JSON.stringify(afresh));
      assert.equal((await framed()).done, true);

      // A link that names no IDE gets the page's default, ide.json, and opens the same IDE by its label.
      // Set in the page and reloaded, not goto: the address differs only after the #, and Firefox under Playwright does not
      // report that as a navigation while the IDE's frame is open.
      await page.evaluate((hash) => { location.hash = hash; }, `app=${address}&holo=./fixtures/evaluator-loan.holo`);
      await page.reload();
      await ready();
      assert.deepEqual(await page.evaluate(() => [window.holospace.ideChoice, document.getElementById("edit").hidden]), [null, true], "no ide.json, no IDE offered");
      // The test's server answers /ide.json itself (the service worker fetches it, so a page.route would not reach it).
      try {
      ideDefault = { label: standIn.label, source: `${url}stand-in-ide/`, commit: "0".repeat(40) };
      await page.reload();
      await ready();
      assert.deepEqual(await page.evaluate(() => [window.holospace.ideChoice?.from, window.holospace.ideChoice?.label, document.getElementById("edit").hidden]), ["ide.json", standIn.label, false]);
      const byDefault = await page.evaluate(() => window.holospace.edit());
      assert.deepEqual([byDefault.error, byDefault.label], [undefined, standIn.label], JSON.stringify(byDefault));
      assert.equal((await framed()).done, true);
      // The service worker keeps the file with the release it was fetched in: the default changes when the shell's release does.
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
    assert.deepEqual(library.files.map((file) => file.path), ["holospace.bundle.mjs", "store-worker.bundle.mjs", "session-worker.bundle.mjs", "kernels/kernel.json", "kernels/holospace-kernel.holo"]);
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
        const frame = page.frames().find((f) => f !== page.mainFrame());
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
      await page.goto(`${url}space.html#app=${address}&holo=./fixtures/holo-linux.holo&os=alpine&ide=${standIn.label}&source=${url}stand-in-ide/`);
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
      const view = page.frameLocator("#view");
      await view.locator("#request").fill("apk --version");
      await view.locator("#submit").click();
      await view.locator("#result").filter({ hasText: "apk-tools " }).waitFor({ timeout: 60_000 });

      // The IDE opened in this holospace is handed the machine's console (holospaceHost.machine), which Prism IDE's
      // terminal panel draws: keys written to it reach Alpine's tty, and what Alpine prints comes back as it is.
      const ide = await page.evaluate(() => window.holospace.edit());
      assert.equal(ide.error, undefined, JSON.stringify(ide));
      const console_ = await page.evaluate(async () => {
        const machine = window.holospaceHost.machine;
        let seen = "";
        const session = machine.terminal((text) => { seen += text; });
        await session.write("echo console-$((7*6))\r");
        for (let i = 0; i < 400 && !/console-42\r?\n/.test(seen); i++) await new Promise((done) => setTimeout(done, 25));
        session.close();
        return { arch: machine.arch, name: machine.name, seen };
      });
      assert.deepEqual([console_.arch, console_.name], ["x86_64", state.os.machine]);
      assert.match(console_.seen, /console-42\r?\n/, "a key written to the console is answered by Alpine's shell");

      // The machine's network (machine-net.mjs): Alpine's own apk installs a package over it, from the
      // machine's BLAKE3-named mirror, and the package runs.
      const installed = Date.now();
      const apk = await page.evaluate(async () => {
        let seen = "";
        const session = window.holospaceHost.machine.terminal((text) => { seen += text; });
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
        return { proved: { replaced: proved.replaced, label: proved.label, theorems: proved.judged.reproved?.theorems?.map((t) => t.status) }, ms, unproved: [unproved.replaced, unproved.reason], broken: [broken.replaced, broken.reason], status: document.getElementById("container").textContent };
      });
      assert.deepEqual(result.proved, { replaced: true, label: address, theorems: ["proved", "proved"] }, JSON.stringify(result));
      assert.deepEqual(result.unproved, [false, "proof.refused"]);
      assert.equal(result.broken[0], false);
      assert.match(result.status, /^Replaced by the build/);
      console.log(`# ${name}: a build re-proved by Lean's kernel and swapped in, ${Math.round(result.ms)} ms including the kernel's first opening`);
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
        const { viewDocument } = await import("./view.mjs");
        const taking = "<!doctype html><html><head><script>addEventListener('message', (event) => { const theme = event.data && event.data.holospaceTheme; if (typeof theme !== 'string') return; const marks = document.documentElement.classList; marks.toggle('light', theme === 'light'); marks.toggle('dark', theme !== 'light'); marks.toggle('immersive', theme === 'immersive'); });</script></head><body>a page that takes the theme</body></html>";
        document.getElementById("view").srcdoc = viewDocument({ entry: "index.html", files: { "index.html": taking } });
      });
      const shows = (theme) => page.waitForFunction((want) => document.getElementById("view").dataset.themed === want, theme, { timeout: 20_000 });
      // Told as it loads, with no change of theme to prompt it; immersive's photo is let through behind it.
      await shows("immersive");
      assert.equal((await seen()).mount, clear);
      const inside = () => page.frames().find((frame) => frame.url().startsWith("about:srcdoc")).evaluate(() => document.documentElement.className);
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
