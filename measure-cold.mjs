// Measures a Prism app's first open and its return, under fixed throttling, against Phase 2's targets:
//   cold open   600 ms   an app under 200 KB, in a browser that has never held this site or the app
//   return       50 ms   the same app opened again in that browser, its worker and store warm
// The site is served here, from this checkout, as GitHub Pages serves it (gzip for text and Wasm, the holo as it is),
// and Chromium is throttled through the DevTools protocol: 50 Mbps down, 10 Mbps up, 40 ms round trip, CPU as stated.
// Firefox and WebKit have no such control in Playwright, so this measures in Chromium only.
//
// It reads the page's own marks when it sets them (holospace:kernel, holospace:holo, holospace:verdict, holospace:view)
// and otherwise the time the page says it is ready (window.holospace.ready) with the verdict given, so it measures the
// same thing before and after the page sets its marks.
//
// It reports and exits 0. With ENFORCE=1 it exits 1 when a median is over its target.
// Usage: node frame/build.mjs && node bundle.mjs && node precache.mjs && node measure-cold.mjs
//        RUNS=5  CPU_THROTTLE=1  HOLO=fixtures/template.proof.holo  ENFORCE=1  SUMMARY=<file to append markdown to>
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const root = fileURLToPath(new URL("./", import.meta.url));
const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const runs = Number(process.env.RUNS ?? 5);
const cpu = Number(process.env.CPU_THROTTLE ?? 1);
const holoPath = process.env.HOLO ?? "fixtures/template.proof.holo";
const TARGETS = { cold: 600, back: 50 };
const NETWORK = { offline: false, latency: 40, downloadThroughput: (50 * 1e6) / 8, uploadThroughput: (10 * 1e6) / 8 };

const types = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".holo": "application/octet-stream", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".woff2": "font/woff2" };
const compressed = new Set([".html", ".mjs", ".js", ".json", ".css", ".svg", ".wasm"]);
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname.replace(/\/$/, "/index.html");
    const path = resolve(root, "." + decodeURIComponent(pathname));
    if (!path.startsWith(root.endsWith(sep) ? root : root + sep)) throw new Error("outside");
    let body = await readFile(path);
    const type = extname(path);
    response.setHeader("content-type", types[type] ?? "application/octet-stream");
    response.setHeader("cache-control", "max-age=600");
    if (compressed.has(type) && /\bgzip\b/.test(request.headers["accept-encoding"] ?? "")) {
      body = gzipSync(body);
      response.setHeader("content-encoding", "gzip");
    }
    response.end(body);
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;

const holo = await readFile(join(root, holoPath));
const sha256 = createHash("sha256").update(holo).digest("hex");
const link = `${url}space.html#app=sha256:${sha256}&holo=./${holoPath}`;

// The time the app was open by the page's own clock: its view mark when it sets one, else when it said it was ready.
const openedAt = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const started = performance.now();
  const check = () => {
    const state = window.holospace;
    if (state?.error) return reject(new Error(String(state.error?.message ?? state.error)));
    if (state?.ready === true && state.verdict) {
      const marks = Object.fromEntries(["kernel", "holo", "verdict", "view"].map((name) => [name, performance.getEntriesByName(`holospace:${name}`)[0]?.startTime ?? null]));
      return resolve({ ms: marks.view ?? performance.now(), verdict: state.verdict, marks, by: marks.view === null ? "ready" : "mark" });
    }
    if (performance.now() - started > 120000) return reject(new Error("not ready in 120 s"));
    setTimeout(check, 2);
  };
  check();
}));
const throttle = async (page) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", NETWORK);
  if (cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  return cdp;
};
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const cold = [];
const back = [];
const seen = [];
const browser = await playwright.chromium.launch();
try {
  for (let i = 0; i < runs; i++) {
    // A context of its own each time: no HTTP cache, no worker, no store. The cold open.
    const context = await browser.newContext();
    const page = await context.newPage();
    await throttle(page);
    await page.goto(link);
    const first = await openedAt(page);
    if (first.verdict !== "verified") throw new Error(`the app was not verified: ${first.verdict}`);
    cold.push(first.ms);
    seen.push(first.by);
    // The worker takes the page, and its store keeps the app: then the same app is opened again.
    await page.evaluate(() => navigator.serviceWorker?.ready);
    await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 60000 }).catch(() => {});
    await page.reload();
    back.push((await openedAt(page)).ms);
    await context.close();
  }
} finally {
  await browser.close();
  server.close();
}

const result = {
  holo: { path: holoPath, bytes: holo.length },
  conditions: { downMbps: 50, upMbps: 10, rttMs: NETWORK.latency, cpuThrottle: cpu, browser: "chromium", runs },
  measuredBy: [...new Set(seen)],
  cold: { median: Math.round(median(cold)), least: Math.round(Math.min(...cold)), most: Math.round(Math.max(...cold)), target: TARGETS.cold },
  back: { median: Math.round(median(back)), least: Math.round(Math.min(...back)), most: Math.round(Math.max(...back)), target: TARGETS.back },
};
const over = ["cold", "back"].filter((name) => result[name].median > result[name].target);
const row = (name, label) => `| ${label} | ${result[name].median} ms | ${result[name].least}–${result[name].most} ms | ${result[name].target} ms | ${result[name].median > result[name].target ? "over" : "within"} |`;
const markdown = [
  `### Cold open and return, Chromium, throttled`,
  "",
  `${holoPath}, ${Math.round(holo.length / 1024)} KB. 50 Mbps down, 10 Mbps up, ${NETWORK.latency} ms round trip, CPU ${cpu}x; ${runs} runs; timed by ${result.measuredBy.join(" and ")}.`,
  "",
  "| Open | Median | Range | Target | |",
  "| --- | --- | --- | --- | --- |",
  row("cold", "First open, nothing held"),
  row("back", "Opened again, worker and store warm"),
  "",
  "Firefox and WebKit are not measured: Playwright throttles the network only through Chromium's DevTools protocol.",
  process.env.ENFORCE === "1" ? "" : "Reported, not enforced (ENFORCE=1 enforces).",
].join("\n");
console.log(JSON.stringify(result, null, 2));
console.log(markdown);
if (process.env.SUMMARY) await appendFile(process.env.SUMMARY, `${markdown}\n`);
if (process.env.ENFORCE === "1" && over.length > 0) {
  console.error(`over target: ${over.join(", ")}`);
  process.exit(1);
}
