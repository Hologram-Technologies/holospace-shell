// Virtual HTTP servers in Chromium, Firefox and WebKit, through the library as a page uses it (holospace.bundle.mjs,
// with the WASI worker and jco as bundle.mjs makes them: run it first, `node bundle.mjs`). Two holospaces serve the
// same app (fixtures/http/one.wasm); the first is previewed in a View frame (an opaque sandbox under the View policy),
// whose page asks its own server through the fetch bridge. Checked: the app answers its routes in the preview; a
// request from the preview naming the other holospace's κ is refused; a replace while a response streams leaves that
// response on the old build, and the next request is the new. Playwright is taken from the global install
// (PLAYWRIGHT_MODULE overrides where).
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
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm" };
const policy = /<meta http-equiv="Content-Security-Policy" content="[^"]+">/.exec(await readFile(join(root, "space.html"), "utf8"))[0];
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (pathname === "/http-test.html") { response.setHeader("content-type", types[".html"]); return response.end('<!doctype html><meta charset="utf-8"><title>HTTP servers</title><body></body>'); }
    // The same page under space.html's own policy and Trusted Types, where the preview is mounted through view.html.
    if (pathname === "/http-test-policy.html") { response.setHeader("content-type", types[".html"]); return response.end(`<!doctype html>${policy}<meta charset="utf-8"><title>HTTP servers</title><body></body>`); }
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const site = `http://127.0.0.1:${server.address().port}/`;
// A page with no policy, whose preview is a srcdoc in a sandboxed frame; and a page under the shell's policy, whose
// preview is mounted through view.html, which makes the sandboxed frame.
const MODES = [["srcdoc", "http-test.html", null], ["view.html", "http-test-policy.html", "./view.html"]];
test.after(() => server.close());

const until = async (check, ms = 30000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((done) => setTimeout(done, 50));
  }
};

for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) for (const [mode, file, viewPage] of MODES) {
  const url = site + file;
  test(`${name}: an HTTP app is served at /~/<space κ>/ and previewed through the fetch bridge (${mode})`, async (t) => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(url);
      const opened = await page.evaluate(async (viewPage) => {
        const { openHolospace, memoryBacking } = await import("./holospace.bundle.mjs");
        const bytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
        const holospace = await openHolospace({ backing: memoryBacking() });
        const [one, two] = [await bytes("./fixtures/http/one.wasm"), await bytes("./fixtures/http/two.wasm")];
        const [a, b, c] = [await holospace.app({ address: `blake3:${"1".repeat(64)}` }), await holospace.app({ address: `blake3:${"2".repeat(64)}` }), await holospace.app({ address: `blake3:${"3".repeat(64)}` })];
        let started = performance.now();
        const servedA = await a.serve(one, { name: "hello-http" });
        const firstServe = performance.now() - started;
        await b.serve(one, { name: "hello-http" });
        await c.serve(two); // made ready once here, so the replace below is not waiting on jco
        started = performance.now();
        const timed = [];
        for (let i = 0; i < 5; i += 1) { started = performance.now(); await (await holospace.request(`${a.url}`)).text(); timed.push(performance.now() - started); }
        const frame = document.createElement("iframe");
        frame.name = "preview";
        document.body.append(frame);
        await holospace.preview(a, frame, viewPage === null ? {} : { page: viewPage });
        Object.assign(window, { holospace, a, b, two });
        // The preview's own frame: the named one, or the one view.html makes inside it.
        const own = viewPage === null ? frame : frame.contentDocument.querySelector("iframe");
        return { a: a.id, b: b.id, servedA, firstServe, timed, sandbox: own.getAttribute("sandbox"), jspi: typeof WebAssembly.Suspending === "function" };
      }, viewPage);
      assert.equal(opened.servedA.replaced, true);
      assert.equal(opened.sandbox, "allow-scripts allow-forms");
      const median = (values) => [...values].sort((x, y) => x - y)[values.length >> 1];
      t.diagnostic(`${name}: JSPI ${opened.jspi}; first serve (jco loaded and run) ${Math.round(opened.firstServe)} ms; a request to / ${median(opened.timed).toFixed(1)} ms (median of 5)`);

      // The app answers its routes in the preview: its page, and its script's requests to /echo and /stream.
      const named = await until(() => page.frames().find((frame) => frame.name() === "preview" && frame !== page.mainFrame()));
      const preview = viewPage === null ? named : await until(() => named.childFrames()[0]);
      const shown = await until(async () => {
        const seen = await preview.evaluate(() => ({ build: document.getElementById("build")?.textContent, echo: document.getElementById("echo")?.textContent, stream: document.getElementById("stream")?.textContent })).catch(() => null);
        return seen && seen.build && seen.echo && seen.stream && seen.echo !== "waiting" && seen.stream !== "waiting" ? seen : null;
      });
      assert.deepEqual(shown, { build: "one", echo: "POST /echo build one\nping", stream: "3 lines" });
      const origin = await preview.evaluate(() => origin);
      assert.equal(origin, "null", "the preview's origin is opaque");

      // A request from the preview naming the other holospace's κ is refused; its own κ is served.
      const asked = await preview.evaluate(async ([a, b]) => {
        const across = await fetch(`/~/${b}/echo`, { method: "POST", body: "x" });
        const own = await fetch(`/~/${a}/echo`, { method: "POST", body: "x" });
        const root = await fetch("/echo", { method: "POST", body: "y" });
        return { across: [across.status, across.headers.get("x-holospace-route"), await across.json()], own: [own.status, await own.text()], root: await root.text() };
      }, [opened.a, opened.b]);
      assert.deepEqual(asked.across.slice(0, 2), [403, "refuse"]);
      assert.deepEqual([asked.across[2].code, asked.across[2].line], ["route.refuse", "other present current"]);
      assert.deepEqual(asked.own, [200, "POST /echo build one\nx"]);
      assert.equal(asked.root, "POST /echo build one\ny", "a path from the root is the app's own");

      // A replace while a response streams: that response finishes on the old build; the next request is the new.
      const [lines, wait] = opened.jspi ? [20, 50] : [2000, 0];
      // The preview reads the response as it arrives, noting when each piece came; the replace lands after the first.
      const first = await preview.evaluate(async ([n, ms]) => {
        const response = await fetch(`stream?n=${n}&ms=${ms}`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let firstPiece;
        const arrived = new Promise((done) => { firstPiece = done; });
        window.streamed = { text: "", last: 0 };
        window.pumped = (async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            window.streamed.text += decoder.decode(value, { stream: true });
            window.streamed.last = performance.now() + performance.timeOrigin;
            firstPiece();
          }
        })();
        await arrived;
        return { build: response.headers.get("x-build"), seen: window.streamed.text.split("\n").filter(Boolean).length };
      }, [lines, wait]);
      assert.equal(first.build, "one");
      const replaced = await page.evaluate(async () => { const result = await a.serve(two); return { ...result, at: performance.now() + performance.timeOrigin }; });
      assert.equal(replaced.replaced, true);
      const rest = await preview.evaluate(async () => {
        await window.pumped;
        const next = await fetch("echo", { method: "POST", body: "after" });
        return { lines: window.streamed.text.trim().split("\n"), next: [next.headers.get("x-build"), await next.text()], last: window.streamed.last };
      });
      assert.equal(rest.lines.length, lines);
      assert.ok(rest.lines.every((line) => line.startsWith("build one ")), "every line of the stream is the old build's");
      assert.deepEqual(rest.next, ["two", "POST /echo build two\nafter"]);
      const arrivedAfter = rest.last > replaced.at;
      // Under JSPI the old build waits between lines, so it is still writing when the new one replaces it.
      if (opened.jspi) assert.ok(arrivedAfter, "the old build was still writing when the new build replaced it");
      t.diagnostic(`${name}: ${first.seen} of ${lines} lines had arrived when the replace began; the old build's last line arrived ${arrivedAfter ? `${Math.round(rest.last - replaced.at)} ms after the replace landed` : `before the replace landed (no JSPI: the component cannot wait between lines, so it wrote them at once)`}`);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}
