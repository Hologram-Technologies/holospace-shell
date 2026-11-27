// Runs the v64 spike in a real browser and prints what it measured. Usage: node run.mjs [chromium|firefox|webkit]
// Served without cross-origin isolation headers, as GitHub Pages serves the shell.
import { execSync } from "node:child_process";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = fileURLToPath(new URL("./", import.meta.url));
const pw = await import(pathToFileURL(join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs")).href);
const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm" };
const server = createServer(async (q, r) => { if (process.env.REQUESTS) console.log("GET", q.url); try { const p = resolve(root, "." + new URL(q.url, "http://x").pathname.replace(/\/$/, "/index.html")); r.setHeader("content-type", types[extname(p)] ?? "application/octet-stream"); r.end(await readFile(p)); } catch { r.writeHead(404).end(); } });
await new Promise((d) => server.listen(0, "127.0.0.1", d));
const name = process.argv[2] ?? "chromium";
const browser = await pw[name].launch();
const page = await browser.newPage();
page.on("pageerror", (e) => console.log("pageerror:", String(e).slice(0, 300)));
page.on("console", (m) => { if (process.env.VERBOSE || m.type() === "error" || m.type() === "warning") console.log("console:", m.type(), m.text().slice(0, 300)); });
await page.goto(`http://127.0.0.1:${server.address().port}/`);
console.log(JSON.stringify({ browser: name, version: browser.version() }));
await page.evaluate(() => window.runSpike({ bootSeconds: 600 }));
let shown = 0;
for (;;) {
  const { events, done } = await page.evaluate(() => window.spike);
  for (const e of events.slice(shown)) console.log(JSON.stringify(e, (k, v) => (typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 10) / 10 : v)));
  shown = events.length;
  if (done) break;
  await page.waitForTimeout(2000);
}
await browser.close(); server.close();
