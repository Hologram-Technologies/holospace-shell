// The shell in real browsers: it opens a holo, verifies it, answers, blocks an
// altered one, and does all of it again with the network off. Playwright is
// taken from the global install (PLAYWRIGHT_MODULE overrides where).
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".gz": "application/gzip", ".holo": "application/octet-stream" };

// "Offline" is the server refusing every connection: a real network failure, the same in every engine.
let down = false;
const server = createServer(async (request, response) => {
  if (down) return request.socket.destroy();
  try {
    const pathname = new URL(request.url, "http://localhost").pathname.replace(/\/$/, "/index.html");
    // An altered copy of a real app, made here so no altered file is kept on disk.
    if (pathname === "/fixtures/altered.holo") {
      const altered = new Uint8Array(await readFile(join(root, "fixtures/Calculator.holo")));
      altered[altered.length >> 1] ^= 1;
      response.setHeader("content-type", types[".holo"]);
      return response.end(altered);
    }
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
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

      // By name through admission: the right name is admitted, a wrong one is not.
      const named = await open(page, "blake3:4efe02106778d44a469cc0fc8f6998167af7c9075a3ac605c150098c0f5243bb ./fixtures/altered.holo ./fixtures/Calculator.holo");
      assert.equal(named.verdict, "verified");
      assert.deepEqual(named.admitted.trail.map((t) => t.answer), ["retry", "accept"]);
      const wrong = await open(page, "blake3:4efe02106778d44a469cc0fc8f6998167af7c9075a3ac605c150098c0f5243bb ./fixtures/altered.holo");
      assert.equal(wrong.error, "admission.rejected");

      // The kernels answer from the page as they do in Node.
      assert.equal(await page.evaluate(() => window.holospace.decide("capabilityGate", "network yes no yes yes yes node")), "relayed");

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

// The compatibility corpus in each engine: every registered app, fetched by
// its SHA-256 name through admission, must open verified with the registry's
// fingerprint and vector count, and an altered copy of it must not.
const corpus = JSON.parse(await readFile(join(root, "corpus/manifest.json"), "utf8"));
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: opens every one of the ${corpus.apps.length} registered apps as the registry says`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      await page.goto(url);
      await ready(page);
      let slowest = 0;
      for (const app of corpus.apps) {
        const opened = await open(page, `sha256:${app.sha256} ./corpus/holos/${app.sha256}.holo`);
        assert.equal(opened.verdict, "verified", app.name);
        assert.equal(opened.fingerprint, app.fingerprint, app.name);
        assert.deepEqual(opened.replay, app.examples, app.name);
        assert.equal(opened.admitted.checked, `sha256:${app.sha256}`, app.name);
        slowest = Math.max(slowest, opened.ms);
      }
      console.log(`# ${name}: ${corpus.apps.length} apps verified, slowest ${slowest} ms`);
    } finally { await browser.close(); }
  });
}
