// prism-code's commands in space.html's Terminal, in Chromium, Firefox and WebKit, under the page's own
// Content-Security-Policy and Trusted Types: `check && build && run` on the template app, then `test` and `verify`.
// The toolchain is the one the page pins, asked of its published source by label; the test answers those requests
// from test/.toolchain/ (filled here first, each file held to its label), so the browsers need no network. Nothing of
// the toolchain is fetched before a command needs it. Run `npm run precache` first, as for test/terminal.browser.test.mjs.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { TOOLCHAIN, labelOf, memoryBacking, openHolospace } from "../holospace.mjs";
import { inProcessHost } from "../toolchain.mjs";
import { MIRROR, fillMirror, mirrored, templateProject } from "./toolchain-mirror.mjs";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".css": "text/css" };

// Every file a job takes, in the mirror, from Node first.
const scratch = await mkdtemp(join(tmpdir(), "toolchain-"));
test.after(() => rm(scratch, { recursive: true, force: true }));
const h = await openHolospace({ base: new URL("../", import.meta.url), fetchBytes: async (url) => new Uint8Array(await readFile(fileURLToPath(url))), backing: memoryBacking(), locks: null });
const toolchain = await h.toolchain({ fetchBytes: mirrored, kernelFetch: async (url) => new Response(await readFile(fileURLToPath(url))), host: inProcessHost({ dir: scratch }) }).opened();
await fillMirror(toolchain);
const listing = await toolchain.listing();
const template = Object.entries(await templateProject(listing)).map(([path, bytes]) => [path, [...bytes]]);
const expected = listing["edit/app/app.holo"].kappa;
const app = labelOf(new Uint8Array(await readFile(join(root, "fixtures/template.proof.holo"))));

const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname;
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
test.after(() => server.close());
const BROWSERS = (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",");
const SOURCE = `${TOOLCHAIN.source}${TOOLCHAIN.store}`;

for (const name of BROWSERS) {
  test(`${name}: space.html's Terminal runs check && build && run on the template app, then test and verify, under the page's CSP`, { timeout: 600_000 }, async (t) => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      // The page's policy is its own; what it refuses is recorded.
      await page.addInitScript(() => { window.violations = []; document.addEventListener("securitypolicyviolation", (event) => window.violations.push(`${event.violatedDirective} ${event.blockedURI}`)); });
      // The pinned source, answered from the mirror by label; anything else there is not found.
      const routed = [];
      await page.route(`${SOURCE}*`, async (route) => {
        const hex = /([0-9a-f]{64})$/.exec(route.request().url())?.[1];
        routed.push(hex);
        try { await route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "content-type": "application/octet-stream" }, body: await readFile(new URL(`kappa/${hex}`, MIRROR)) }); }
        catch { await route.fulfill({ status: 404, body: "" }); }
      });
      await page.goto(`${url}space.html#app=${app}&holo=${encodeURIComponent(`${url}fixtures/template.proof.holo`)}`);
      await page.waitForFunction(() => window.holospace?.terminal !== undefined, null, { timeout: 120_000 });
      assert.equal(await page.evaluate(() => window.holospace.verdict), "verified");
      assert.deepEqual(routed, [], "nothing of the toolchain is fetched before a command needs it");
      await page.evaluate(async (files) => {
        await window.holospace.terminal.open();
        await window.holospace.terminal.workspace.writeFiles(files.map(([path, bytes]) => [path, new Uint8Array(bytes)]));
      }, template);
      const run = (line) => page.evaluate(async (text) => {
        const started = performance.now();
        window.holospace.terminal.type(`${text}\r`);
        await window.holospace.terminal.idle();
        return { status: window.holospace.terminal.shell.status, ms: Math.round(performance.now() - started), screen: window.holospace.terminal.screen().join("\n") };
      }, line);
      const first = await run("check && build && run");
      t.diagnostic(`${name}: check && build && run, the toolchain fetched (from the mirror): ${first.ms} ms`);
      assert.equal(first.status, 0, first.screen);
      const replaced = await page.evaluate(() => window.holospace.replaced.map((r) => ({ replaced: r.replaced, label: r.label })));
      assert.deepEqual(replaced.at(-1), { replaced: true, label: expected }, "the build replaced the running app, judged by the page's replace()");
      assert.match(first.screen, /runs now, judged and proved here/);
      const built = await page.evaluate(async () => [...await window.holospace.terminal.workspace.readFile(".prism/build/app.holo")]);
      assert.equal(labelOf(new Uint8Array(built)), expected, "the holo the pinned IDE publishes, made in this browser");
      // A second build: everything is held in the store by label now, and nothing is fetched again.
      const before = routed.length;
      const again = await run("build");
      t.diagnostic(`${name}: a second build, its toolchain from the store: ${again.ms} ms`);
      assert.equal(again.status, 0, again.screen);
      assert.equal(routed.length, before, "the second build fetched nothing");
      const tested = await run("test");
      assert.equal(tested.status, 0, tested.screen);
      assert.match(tested.screen, /1 of 1 acceptance vectors pass/);
      const verified = await run("verify");
      assert.equal(verified.status, 0, verified.screen);
      assert.match(verified.screen, /reproved proved, 1 theorems/);
      // A model that does not check stops the line at check, and nothing is handed to replace().
      await page.evaluate(async () => {
        const ws = window.holospace.terminal.workspace;
        const text = new TextDecoder().decode(await ws.readFile("src/App.lex.tex"));
        await ws.writeFile("src/App.lex.tex", new TextEncoder().encode(text.replace("\\begin{lexlean}", "\\begin{lexlean}\nthis is not LexLean\n")));
      });
      const count = await page.evaluate(() => window.holospace.replaced.length);
      const broken = await run("check && build && run");
      assert.equal(broken.status, 2, broken.screen);
      assert.equal(await page.evaluate(() => window.holospace.replaced.length), count);
      assert.deepEqual(await page.evaluate(() => window.violations), [], "nothing the page's policy refuses was asked for");
      assert.equal(await page.evaluate(() => window.holospace.terminal.processes()), 0);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}
