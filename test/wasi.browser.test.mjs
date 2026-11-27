// The WASI 0.2 component host in Chromium, Firefox and WebKit: the cases of test/wasi-cases.mjs, run in a page
// over a workspace in memory, with the host's worker and jco as bundle.mjs makes them (run it first:
// `node bundle.mjs`). Playwright is taken from the global install (PLAYWRIGHT_MODULE overrides where).
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { CASES } from "./wasi-cases.mjs";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm" };
const policy = /<meta http-equiv="Content-Security-Policy" content="[^"]+">/.exec(await readFile(join(root, "index.html"), "utf8"))[0];
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname;
    // Under the shell page's own policy (index.html's, the strictest the site has): the host starts its workers by
    // address, and jco's generated code is imported from blob: inside them, where the page's policy does not reach.
    if (pathname === "/wasi-test.html") { response.setHeader("content-type", types[".html"]); return response.end(`<!doctype html>${policy}<meta charset="utf-8"><title>WASI host</title>`); }
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/wasi-test.html`;
test.after(() => server.close());

for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: the WASI host runs components with only the imports the kernel links`, async (t) => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      const outcome = await page.evaluate(async () => {
        const wasi = await import("./wasi.mjs");
        const { runCases, decideImports, memoryFolder } = await import("./test/wasi-cases.mjs");
        const { workspaceProvider } = await import("./workspace.mjs");
        const bytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
        const probe = await bytes("./fixtures/wasi/probe.wasm");
        const context = { wasi, probe, sockets: await bytes("./fixtures/wasi/sockets.wasm"), decide: decideImports, folder: () => memoryFolder(workspaceProvider), jspi: wasi.jspiAvailable() };
        // What a first run costs (jco loaded and run in its own worker), and a run of a program already transpiled.
        let started = performance.now();
        await wasi.runComponent(probe, { args: ["hello"], decide: decideImports });
        const first = performance.now() - started;
        const cached = [];
        for (let i = 0; i < 5; i += 1) {
          started = performance.now();
          const spawned = await wasi.spawnComponent(probe, { args: ["hello"], decide: decideImports });
          const spawn = performance.now() - started;
          await spawned.exit;
          cached.push({ spawn, run: performance.now() - started });
        }
        return { jspi: context.jspi, first, cached, results: await runCases(context), workers: wasi.wasiWorkers() };
      });
      const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
      t.diagnostic(`${name}: JSPI ${outcome.jspi}; first run ${Math.round(outcome.first)} ms; a transpiled program: spawn ${median(outcome.cached.map((c) => c.spawn)).toFixed(1)} ms, spawn to exit ${median(outcome.cached.map((c) => c.run)).toFixed(1)} ms (median of 5)`);
      for (const result of outcome.results) t.diagnostic(`${result.ok ? "ok" : "FAILED"} ${result.name}${result.note ? ` (${result.note})` : ""}${result.error ? `: ${result.error}` : ""}`);
      // The budget (Phase 1): a cached program's spawn, its worker started and linked, in at most 20 ms.
      assert.ok(median(outcome.cached.map((c) => c.spawn)) <= 20, `a cached program spawns in at most 20 ms (median of 5): ${outcome.cached.map((c) => c.spawn.toFixed(1)).join(" ")}`);
      assert.deepEqual(outcome.results.map((result) => result.name), CASES.map(([caseName]) => caseName));
      assert.deepEqual(outcome.results.filter((result) => !result.ok), [], "every case passes");
      assert.equal(outcome.workers, 0, "no WASI worker is left");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}
