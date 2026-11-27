// Programs offline on a returning visit, in Chromium, Firefox and WebKit: space.html as bundle.mjs and precache.mjs
// make it (run them first), behind its service worker. A first visit opens the app and nothing of the WASI host, jco
// or the terminal; the Terminal opened then runs a program from the app's command table. With the network gone, a
// returning visit opens the Terminal and runs that program again, and one the table names that was never run.
// Playwright is taken from the global install (PLAYWRIGHT_MODULE overrides where).
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { labelOf } from "../store.mjs";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".css": "text/css", ".holo": "application/octet-stream" };
// "Offline" is the server refusing every connection: a real network failure, the same in every engine.
let down = false;
const server = createServer(async (request, response) => {
  if (down) return request.socket.destroy();
  try {
    const pathname = new URL(request.url, "http://localhost").pathname.replace(/\/$/, "/index.html");
    const path = resolve(root, "." + decodeURIComponent(pathname));
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
test.after(() => server.close());

const offline = (error) => /^(FetchEvent\.respondWith received an error: TypeError: Load failed|Fetch API cannot load http:)/.test(error);
// The host, jco and the terminal: what a first visit must not load.
const LATER = /\/(wasi-worker|wasi-jco)\.bundle\.mjs$|\/wasi\/jco\/|\/terminal(\.mjs$|\/)/;
const app = `${url}space.html#app=${labelOf(new Uint8Array(await readFile(join(root, "fixtures/Calculator.v6.holo"))))}&holo=${encodeURIComponent(`${url}fixtures/Calculator.v6.holo`)}`;

for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a program runs offline on a returning visit, and a first visit loads none of what runs it`, { timeout: 5 * 60 * 1000 }, async (t) => {
    const browser = await playwright[name].launch();
    try {
      const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const asked = [];
      context.on("request", (request) => asked.push(new URL(request.url()).pathname));
      const opened = async () => {
        await page.waitForFunction(() => window.holospace?.terminal !== undefined, null, { timeout: 60_000 });
        assert.equal(await page.evaluate(() => window.holospace.verdict), "verified");
      };
      const terminal = async () => {
        await page.click("#terminal-open");
        await page.waitForFunction(() => window.holospace.terminal.status?.shell || window.holospace.terminal.status?.error, null, { timeout: 60_000 });
        assert.equal(await page.evaluate(() => window.holospace.terminal.status.error), undefined);
      };
      const rows = (screen) => screen.map((row) => row.trimEnd()).filter((row) => row !== "");
      const run = async (line) => {
        const before = rows(await page.evaluate(() => window.holospace.terminal.screen())).length;
        await page.evaluate((text) => window.holospace.terminal.type(text), `${line}\r`);
        await page.evaluate(() => window.holospace.terminal.idle());
        return rows(await page.evaluate(() => window.holospace.terminal.screen())).slice(Math.max(0, before - 1));
      };

      // The first visit: the app, its service worker, and nothing of what runs a program.
      await page.goto(app);
      await opened();
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 60_000 }).catch(() => {});
      if (!(await page.evaluate(() => navigator.serviceWorker.controller !== null))) { await page.reload(); await opened(); }
      assert.deepEqual(asked.filter((path) => LATER.test(path)), [], "a first visit loads nothing of the WASI host, jco or the terminal");

      // The Terminal, opened when it is wanted, runs a program from the app's command table.
      await terminal();
      await page.evaluate(async () => {
        const bytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
        await window.holospace.terminal.commands.add("probe", await bytes("./fixtures/wasi/probe.wasm"));
        await window.holospace.terminal.commands.add("tty", await bytes("./fixtures/wasi/tty.wasm"));
      });
      assert.deepEqual(await run("probe hello"), ["/$ probe hello", "hello from a component", "/$"]);

      // A returning visit with no network: the Terminal opens, the program runs again, and so does one never run.
      down = true;
      await page.reload();
      await opened();
      await terminal();
      const started = Date.now();
      assert.deepEqual(await run("probe hello"), ["/$ probe hello", "hello from a component", "/$"]);
      t.diagnostic(`${name}: offline, a program from the prompt to its exit, jco run again: ${Date.now() - started} ms`);
      assert.deepEqual((await run("tty draw")).slice(-2), ["end", "/$"]);
      assert.equal(await page.evaluate(() => window.holospace.terminal.processes()), 0, "no process's worker is left");
      // WebKit reports each request the network refused while offline (what the page asks fresh first, and keeps a copy
      // of) as an error of the page; they are the network's, and nothing else may be.
      assert.deepEqual(errors.filter((error) => !(offline(error) && name === "webkit")), []);
    } finally { down = false; await browser.close(); }
  });
}
