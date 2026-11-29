// A holospace with no app named, in Chromium, Firefox and WebKit: it opens on a start page, one screen that is never
// scrolled, with no bar above it; "New project" opens the starter app this release carries, verified like any other,
// still with no bar. Playwright is taken from the global install (PLAYWRIGHT_MODULE overrides where).
// Run `npm run precache` first, as for test/browser.test.mjs.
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
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".holo": "application/octet-stream", ".wasm": "application/wasm" };
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname.replace(/\/$/, "/index.html");
    // No IDE is pinned here and no domain set: the page under test is the shell's own.
    if (pathname === "/ide.json" || pathname === "/origin.json") { response.statusCode = 404; return response.end("none"); }
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
test.after(() => server.close());
const starter = labelOf(new Uint8Array(await readFile(join(root, "fixtures/template.proof.holo"))));

// Whether the start page is all on the screen: nothing of it past any edge, and nothing to scroll to.
const fitted = () => {
  const page = document.documentElement;
  const shown = [...document.querySelectorAll("#welcome > *")].filter((part) => getComputedStyle(part).display !== "none" && part.offsetHeight > 0);
  const box = (part) => part.getBoundingClientRect();
  return {
    window: [innerWidth, innerHeight],
    top: Math.round(Math.min(...shown.map((part) => box(part).top))),
    bottom: Math.round(Math.max(...shown.map((part) => box(part).bottom))),
    left: Math.round(Math.min(...shown.map((part) => box(part).left))),
    right: Math.round(Math.max(...shown.map((part) => box(part).right))),
    scrolls: page.scrollWidth > innerWidth || page.scrollHeight > innerHeight || getComputedStyle(document.body).overflow !== "hidden",
  };
};

for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a holospace with no app named opens on a start page that fits the window and is never scrolled`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${url}space.html`);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      assert.deepEqual(await page.evaluate(() => [window.holospace.welcome, window.holospace.error, document.getElementById("welcome").hidden]), [true, null, false]);
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains("studio")), true);
      assert.equal(await page.locator("prism-frame").isVisible().catch(() => false), false, "no bar is drawn above the start page");
      // The three choices and the four steps, in the words a person reads.
      assert.deepEqual(await page.locator("#welcome .start b").allTextContents(), ["New project", "Open file", "Open link"]);
      assert.deepEqual(await page.locator("#welcome ol b").allTextContents(), ["Edit", "Check", "Run", "Share"]);
      for (const [width, height] of [[1920, 1080], [1280, 800], [1024, 480], [768, 1024], [375, 667], [320, 480]]) {
        await page.setViewportSize({ width, height });
        const at = await page.evaluate(fitted);
        assert.ok(at.top >= 0 && at.left >= 0 && at.bottom <= height && at.right <= width && !at.scrolls, `at ${width} by ${height}: ${JSON.stringify(at)}`);
      }
      await page.setViewportSize({ width: 1280, height: 800 });
      // "Open link" shows where a link is pasted, and the page still fits.
      assert.equal(await page.locator("#welcome-open").isVisible(), false);
      await page.click("#welcome-link");
      assert.equal(await page.locator("#welcome-name").isVisible(), true);
      const linking = await page.evaluate(fitted);
      assert.ok(linking.bottom <= 800 && !linking.scrolls, JSON.stringify(linking));
      await page.click("#welcome-open button");
      assert.match(await page.locator("#welcome-said").textContent(), /Paste a link/);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });

  test(`${name}: New project opens the starter app this release carries, verified, with no bar above it`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(`${url}space.html`);
      await page.waitForFunction(() => window.holospace?.ready === true && window.holospace.welcome === true, null, { timeout: 60_000 });
      await page.click("#welcome-new");
      await page.waitForFunction(() => window.holospace.verdict !== null || window.holospace.error !== null, null, { timeout: 120_000 });
      assert.deepEqual(await page.evaluate(() => [window.holospace.verdict, window.holospace.error]), ["verified", null]);
      const asked = new URLSearchParams(new URL(page.url()).hash.slice(1));
      assert.deepEqual([asked.get("app"), asked.get("holo"), asked.has("edit"), asked.has("new")], [starter, "./fixtures/template.proof.holo", true, true], "the link names the project, so a reload opens it again");
      assert.deepEqual(await page.evaluate(() => [document.getElementById("welcome").hidden, document.documentElement.classList.contains("welcome"), document.documentElement.classList.contains("studio")]), [true, false, true]);
      assert.equal(await page.locator("prism-frame").isVisible().catch(() => false), false, "no bar is drawn above a project begun from the start page");
      await page.waitForFunction(() => parseInt(document.getElementById("view").style.height, 10) > 0 || document.getElementById("view").offsetHeight > 0, null, { timeout: 30_000 });
      // The link opens the same project again, with no start page.
      await page.reload();
      await page.waitForFunction(() => window.holospace?.verdict !== null && window.holospace?.verdict !== undefined, null, { timeout: 120_000 });
      assert.deepEqual(await page.evaluate(() => [window.holospace.verdict, window.holospace.welcome ?? false, document.documentElement.classList.contains("studio")]), ["verified", false, true]);
    } finally { await browser.close(); }
  });
}
