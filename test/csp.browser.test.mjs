// The pages' Content-Security-Policy and Trusted Types in Chromium, Firefox and WebKit (test/csp.test.mjs reads the
// policies; this shows the browsers hold the pages to them). Markup injected into a page, as a page that echoed
// what it was given would carry it, never runs, and the browser says so (securitypolicyviolation); the pages still
// do all they did, the View included, now from view.html; and a plain string at a script sink is refused where the
// browser has Trusted Types. Playwright is taken from the global install (PLAYWRIGHT_MODULE overrides where).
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

// What an injection would put in a page: an inline script, an inline handler, a javascript: address and a srcdoc
// frame (which takes the page's policy). Each would record that it ran.
const INJECTED = `<script>window.injected = (window.injected || []).concat("inline script");</script>`
  + `<img src="./shell.css#x" onerror="window.injected = (window.injected || []).concat('handler')">`
  + `<iframe id="injected-frame" srcdoc="<script>parent.injected = (parent.injected || []).concat('srcdoc');</script>"></iframe>`;

let down = false;
const server = createServer(async (request, response) => {
  if (down) return request.socket.destroy();
  try {
    const url = new URL(request.url, "http://localhost");
    const pathname = url.pathname.replace(/\/$/, "/index.html");
    if (pathname === "/ide.json" || pathname === "/origin.json") { response.statusCode = 404; return response.end("none"); }
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    let body = await readFile(path);
    // ?inject: the page as a site that echoed what it was asked would serve it, the injection right after <body>.
    if (url.searchParams.has("inject") && extname(path) === ".html") body = Buffer.from(body.toString("utf8").replace("<body>", `<body>${INJECTED}`));
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(body);
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
// Another site, to frame view.html as a stranger would: unsandboxed.
const stranger = createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(`<!doctype html><meta charset="utf-8"><iframe id="view" src="${url}view.html?view=token"></iframe>`);
});
await new Promise((done) => stranger.listen(0, "127.0.0.2", done));
const strangerUrl = `http://127.0.0.2:${stranger.address().port}/`;
test.after(() => { server.close(); stranger.close(); });

const loan = labelOf(new Uint8Array(await readFile(join(root, "fixtures/evaluator-loan.holo"))));

// Every violation the browser reports, in the page and its same-origin frames, kept on the top window.
const RECORD = () => {
  const record = (event) => {
    let into;
    try { into = window.top.__violations ??= []; } catch { into = window.__violations ??= []; }
    into.push({ directive: event.effectiveDirective || event.violatedDirective, blocked: String(event.blockedURI), sample: String(event.sample ?? ""), where: location.pathname });
  };
  document.addEventListener("securitypolicyviolation", record);
};
async function browse(name) {
  const browser = await playwright[name].launch();
  const context = await browser.newContext();
  await context.addInitScript(RECORD);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  return { browser, context, page, errors };
}
// A View's own frame: the sandboxed one view.html makes inside the page's #view (view.mjs, mountView).
const viewFrame = (page) => page.frames().find((f) => /\/view\.html\?view=/.test(f.parentFrame()?.url() ?? ""));
// Waits for the View's own frame: view.html makes it once its page has loaded.
const viewFrameOf = async (page) => { for (let i = 0; i < 200; i += 1) { const found = viewFrame(page); if (found) return found; await page.waitForTimeout(100); } return null; };
// A violation the injection caused: one of its scripts or handlers, or the frame it carried.
const fromInjection = (v) => /^script-src/.test(v.directive) && (v.blocked === "inline" || /injected/.test(v.sample) || v.where === "srcdoc");

for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: an inline script injected into the shell page never runs, the browser reports it, and the page works`, async () => {
    const { browser, page, errors } = await browse(name);
    try {
      await page.goto(`${url}?inject`);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      assert.notEqual(await page.evaluate(() => window.holospace.kernels), null, "the page's own scripts and worker run: the kernels open");
      await page.waitForTimeout(500);
      assert.equal(await page.evaluate(() => window.injected ?? null), null, "nothing injected ran");
      const violations = await page.evaluate(() => window.__violations ?? []);
      assert.ok(violations.some((v) => /^script-src/.test(v.directive) && v.blocked === "inline"), `the inline script was refused and reported: ${JSON.stringify(violations)}`);
      assert.deepEqual(violations.filter((v) => !fromInjection(v)), [], "the page's own work broke no rule");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });

  test(`${name}: on an app's holospace page an injection never runs, while the frame, the app and its View (view.html) do`, async () => {
    const { browser, page, errors } = await browse(name);
    try {
      await page.goto(`${url}space.html?inject#app=${loan}&holo=./fixtures/evaluator-loan.holo`);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      const state = await page.evaluate(() => ({ verdict: window.holospace.verdict, error: window.holospace.error, frame: window.holospace.frame, injected: window.injected ?? null }));
      assert.equal(state.verdict, "verified");
      assert.equal(state.error, null);
      assert.equal(state.frame?.shown, true, `the frame was loaded from its blob: and drew itself: ${JSON.stringify(state.frame)}`);
      // The View: its page is view.html under the View's policy, its inline scripts ran (the shim, then the app's own).
      const view = await viewFrameOf(page);
      assert.ok(view, "the View is mounted in view.html's sandboxed frame");
      await page.waitForFunction(() => parseInt(document.getElementById("view").style.height, 10) > 0, null, { timeout: 20_000 });
      const inside = await view.evaluate(() => ({ origin: self.origin, shim: typeof holospace?.store?.get, text: document.body.innerText.trim().length > 0 }));
      assert.deepEqual(inside, { origin: "null", shim: "function", text: true });
      await page.waitForTimeout(500);
      assert.equal(await page.evaluate(() => window.injected ?? null), null, "nothing injected ran");
      const violations = await page.evaluate(() => window.__violations ?? []);
      assert.ok(violations.some((v) => /^script-src/.test(v.directive) && v.blocked === "inline"), `the inline script was refused and reported: ${JSON.stringify(violations)}`);
      assert.deepEqual(violations.filter((v) => !fromInjection(v)), [], "the page's own work broke no rule");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });

  test(`${name}: view.html holds a View only for a page of its own origin, and nothing when opened or framed by another site`, async () => {
    const { browser, page } = await browse(name);
    try {
      // Opened as a page: it has no parent, so it takes nothing.
      await page.goto(`${url}view.html?view=token`);
      await page.evaluate(() => window.postMessage({ holospaceView: "token", html: "<p id=written>written</p>" }, "*"));
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => document.querySelectorAll("iframe, #written").length), 0);
      // Framed by another site: it has no frameElement there, so it takes nothing from that site either.
      await page.goto(strangerUrl);
      const framed = page.frames().find((frame) => frame.url().startsWith(`${url}view.html`));
      await framed.waitForLoadState();
      await page.evaluate(() => document.getElementById("view").contentWindow.postMessage({ holospaceView: "token", html: "<p id=written>written</p>" }, "*"));
      await page.waitForTimeout(300);
      assert.equal(await framed.evaluate(() => document.querySelectorAll("iframe, #written").length), 0);
    } finally { await browser.close(); }
  });

  test(`${name}: a plain string at a script sink is refused by Trusted Types where the browser has them, and the shell's policy makes only its own script addresses`, async (t) => {
    const { browser, page, errors } = await browse(name);
    try {
      await page.goto(url);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      const tried = await page.evaluate(async () => {
        const attempt = (run) => { try { run(); return "accepted"; } catch (error) { return error.name; } };
        const { scriptURL } = await import("./trusted-types.mjs");
        const box = document.createElement("div");
        return {
          enforced: typeof window.trustedTypes?.createPolicy === "function",
          html: attempt(() => { box.innerHTML = "<img src=x>"; }),
          worker: attempt(() => new Worker("./worker.bundle.mjs", { type: "module" }).terminate()),
          own: attempt(() => new Worker(scriptURL("./worker.bundle.mjs"), { type: "module" }).terminate()),
          elsewhere: attempt(() => scriptURL("https://elsewhere.example/x.js")),
          data: attempt(() => scriptURL("data:text/javascript,1")),
          another: attempt(() => trustedTypes.createPolicy("another", { createHTML: (s) => s })),
        };
      });
      // Every engine: the shell's policy starts only this origin's own scripts.
      assert.equal(tried.own, "accepted");
      assert.equal(tried.elsewhere, "TypeError");
      assert.equal(tried.data, "TypeError");
      if (!tried.enforced) {
        t.diagnostic(`${name}: no Trusted Types in this engine; the plain string goes to the sink, and the policy's own check stands`);
        assert.equal(tried.html, "accepted");
        return;
      }
      t.diagnostic(`${name}: Trusted Types enforced`);
      assert.equal(tried.html, "TypeError", "a plain string assigned to innerHTML is refused");
      assert.equal(tried.worker, "TypeError", "and a plain string as a worker's address");
      assert.equal(tried.another, "TypeError", "and no policy the page does not name can be made");
      // A report is an event the browser queues: waited for, not read at once.
      await page.waitForFunction(() => (window.__violations ?? []).some((v) => /trusted-types/.test(v.directive)), null, { timeout: 10_000 }).catch(() => {});
      const violations = await page.evaluate(() => window.__violations ?? []);
      assert.ok(violations.some((v) => /trusted-types/.test(v.directive)), `the refusals were reported: ${JSON.stringify(violations)}`);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });

  test(`${name}: with no network, a holospace opens its app and its View from what the service worker kept`, async (t) => {
    const { browser, page, errors } = await browse(name);
    try {
      const at = `${url}space.html#app=${loan}&holo=./fixtures/evaluator-loan.holo`;
      await page.goto(at);
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 30_000 });
      down = true;
      // Playwright's WebKit on Linux sometimes ends a reload asked with the network gone with "WebKit encountered an
      // internal error" before the service worker is asked (about half of CI's runs on main, 2026-11-27 and 28; never
      // Chromium or Firefox). That is the navigation failing in the engine, not an answer from this shell, so the
      // reload is asked again, twice at most, still with no network, and each time is said in the test's output.
      // Everything below is then held as before: verified, and the View written from what the worker kept.
      for (let again = 0; ; again += 1) {
        try { await page.reload(); break; } catch (error) {
          if (name !== "webkit" || again === 2 || !/WebKit encountered an internal error/.test(String(error?.message))) throw error;
          t.diagnostic(`${name}: a reload with no network ended in WebKit's internal error (${again + 1}); asked again`);
        }
      }
      await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 60_000 });
      assert.equal(await page.evaluate(() => window.holospace.verdict), "verified");
      await page.waitForFunction(() => parseInt(document.getElementById("view").style.height, 10) > 0, null, { timeout: 20_000 });
      const view = await viewFrameOf(page);
      assert.equal(await view.evaluate(() => typeof holospace?.store?.get), "function", "the View's page came from the worker and wrote the View");
      // WebKit also reports, as the page's error, each fetch that found no network (ide.json, the holo's address, the
      // publisher's card): the page catches every one of them.
      assert.deepEqual(errors.filter((error) => !/^(FetchEvent\.respondWith received an error: TypeError: Load failed|Fetch API cannot load .+)$/.test(error)), []);
    } finally { down = false; await browser.close(); }
  });
}
