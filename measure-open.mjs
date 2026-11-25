// What opening an app this browser has seen before costs, step by step, in Chromium: the library
// bundle served from this folder, the app from a file, the steps a site that carries the library takes
// on each visit (openHolospace, the store or a fetch, open, app, contain, one step). The first visit
// fills the store; the visits after it are the returning ones, each a fresh page in the same profile.
// These are measurements on one machine, not benchmarks.
//
// Usage: node bundle.mjs && node measure-open.mjs <app.holo> [visits] [request]
//   PLAYWRIGHT_MODULE overrides where Playwright is taken from (the global install by default).
import { execSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [holoPath, visitsArg = "6", request = ""] = process.argv.slice(2);
if (!holoPath) { console.error("usage: node measure-open.mjs <app.holo> [visits] [request]"); process.exit(2); }
const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const { chromium } = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("./", import.meta.url));
const holo = await readFile(holoPath);
const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json", ".holo": "application/octet-stream", ".wasm": "application/wasm" };

const page = `<!doctype html><meta charset="utf-8"><title>measure</title><script type="module">
const t = {};
const time = async (name, work) => { const at = performance.now(); const value = await work(); t[name] = performance.now() - at; return value; };
try {
  const library = await time("import", () => import("./holospace.bundle.mjs"));
  const all = performance.now();
  const options = JSON.parse(new URLSearchParams(location.search).get("o") ?? "{}");
  const h = await time("openHolospace", () => library.openHolospace({ ...(options.receipt || options.kernel ? { receipt: options.kernel ? { kernel: true } : true } : {}) }));
  const label = new URLSearchParams(location.search).get("label");
  let bytes = await time("getBlob", () => h.store.getBlob(label));
  t.held = bytes !== null;
  if (bytes === null) {
    bytes = new Uint8Array(await (await fetch("/app.holo")).arrayBuffer());
    const named = await time("labelOf", () => library.labelOf(bytes));
    if (named !== label) throw new Error("the app is not its label");
    await time("putBlob", () => h.store.putBlob(bytes));
  }
  const opened = await time("open", () => h.open(bytes, { prove: false, ...(options.receipt ? { receipt: true } : {}) }));
  t.verdict = opened.verdict; t.receipt = opened.receipt ?? null; t.hashing = library.hashEngine?.() ?? "js";
  const space = await time("app", () => h.app({ address: label }));
  const container = await time("contain", () => h.contain({ bytes, opened, space: space.space }));
  const answer = await time("step", () => container.step(${JSON.stringify(request)}));
  t.answer = String(answer[0]).slice(0, 40);
  t.total = performance.now() - all;
  const hash = new Uint8Array(4 << 20); crypto.getRandomValues(hash.subarray(0, 65536));
  await time("labelOf4MB", () => library.labelOf(hash));
} catch (error) { t.error = String(error?.code ?? "") + " " + String(error?.message ?? error); }
window.result = t;
</script>`;

const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/" || path === "/index.html") { res.setHeader("content-type", "text/html"); return res.end(page); }
  if (path === "/app.holo") { res.setHeader("content-type", types[".holo"]); return res.end(holo); }
  const file = resolve(root, "." + decodeURIComponent(path));
  if (!file.startsWith(root.replace(/[\\/]$/, "") + sep)) { res.statusCode = 403; return res.end(); }
  try { const body = await readFile(file); res.setHeader("content-type", types[extname(file)] ?? "application/octet-stream"); res.end(body); }
  catch { res.statusCode = 404; res.end(); }
}).listen(0);
const port = server.address().port;
const { labelOf } = await import("./store.mjs");
const label = labelOf(new Uint8Array(holo));
const options = process.env.MEASURE_OPTIONS ?? "{}";
const profile = await mkdtemp(join(tmpdir(), "measure-open-"));
const context = await chromium.launchPersistentContext(profile, { headless: true });
const rows = [];
try {
  for (let visit = 0; visit < Number(visitsArg); visit++) {
    const tab = await context.newPage();
    await tab.goto(`http://localhost:${port}/?label=${label}&o=${encodeURIComponent(options)}`);
    await tab.waitForFunction(() => window.result !== undefined, null, { timeout: 120_000 });
    rows.push(await tab.evaluate(() => window.result));
    await tab.close();
  }
} finally { await context.close(); server.close(); await rm(profile, { recursive: true, force: true }); }
const round = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "number" ? Math.round(v) : v]));
console.log(`${holoPath}: ${holo.length} bytes, ${label}, Chromium ${context.browser()?.version?.() ?? ""}, options ${options}`);
rows.forEach((row, i) => console.log(i === 0 ? "first " : "return", JSON.stringify(round(row))));
const returning = rows.slice(1);
const median = (name) => { const v = returning.map((r) => r[name]).filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? Math.round(v[v.length >> 1]) : null; };
console.log("median of returning visits:", JSON.stringify(Object.fromEntries(["openHolospace", "getBlob", "open", "app", "contain", "step", "total", "labelOf4MB"].map((n) => [n, median(n)]))));
