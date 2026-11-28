// The pages' Content-Security-Policy and Trusted Types (README, "Content Security Policy"). GitHub Pages sends no
// header of ours, so each published page carries its policy as a <meta http-equiv>, the first element of its head:
// a meta policy covers only what comes after it. What each page holds, and that the code hands every script-loading
// sink a value through a named Trusted Types policy, is read here from the files; test/csp.browser.test.mjs shows the
// browsers enforce it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { listed } from "../precache.mjs";
import { VIEW_POLICY } from "../view.mjs";
import { CATALOGUE_HOSTS, PLAYER_ORIGINS } from "../player.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const text = (path) => readFile(join(root, path), "utf8");
const SHELL_PAGES = ["index.html", "space.html"];

/** The pages the site build publishes: the .html files it copies, and any inside the folders it copies. */
async function publishedPages() {
  const workflow = await text(".github/workflows/pages.yml");
  const copied = [...workflow.matchAll(/^\s*(?:mkdir -p \S+ && )?cp -r (.+) _site\/\S*$/gm)].flatMap(([, list]) => list.trim().split(/\s+/));
  const pages = [];
  const walk = async (path) => {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      const inner = `${path}/${entry.name}`;
      if (entry.isDirectory()) await walk(inner);
      else if (inner.endsWith(".html")) pages.push(inner);
    }
  };
  for (const entry of copied) {
    if (entry.endsWith(".html")) pages.push(entry);
    else if (existsSync(join(root, entry)) && !/\.[a-z]+$/.test(entry)) await walk(entry);
  }
  return [...new Set(pages)].sort();
}

/** The policy a page's head opens with, as { directive: [sources] }, and the text it was written as. */
function policyOf(html) {
  const head = /<head\b[^>]*>\s*(<[^>]+>)/i.exec(html);
  assert.ok(head, "the page has a head with an element in it");
  const meta = /^<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)">$/i.exec(head[1]);
  assert.ok(meta, `the first element of the head is the policy, not ${head[1].slice(0, 80)}`);
  const directives = {};
  for (const part of meta[1].split(";").map((p) => p.trim()).filter(Boolean)) {
    const [name, ...sources] = part.split(/\s+/);
    assert.equal(Object.hasOwn(directives, name), false, `${name} is given once`);
    directives[name] = sources;
  }
  return { text: meta[1], directives };
}


test("every page the site publishes opens its head with its policy", async () => {
  const pages = await publishedPages();
  assert.deepEqual(pages.filter((page) => !page.includes("/")), ["index.html", "space.html", "view.html"]);
  for (const page of pages) {
    const html = await text(page);
    policyOf(html);
    // The charset is still in the first 1024 bytes, where a browser looks for it before it parses.
    const at = Buffer.from(html).indexOf(Buffer.from('<meta charset="utf-8">'));
    assert.ok(at >= 0 && at < 1024, `${page}: its charset is within its first 1024 bytes`);
  }
});

for (const page of SHELL_PAGES) {
  test(`${page}: scripts only from its own files, Trusted Types required, and nothing inline that the policy does not name`, async () => {
    const html = await text(page);
    const { directives: d } = policyOf(html);
    assert.deepEqual(d["default-src"], ["'none'"], "what is not named is refused");
    for (const name of ["script-src", "style-src", "img-src", "connect-src", "frame-src", "worker-src", "form-action", "base-uri", "object-src", "require-trusted-types-for", "trusted-types"]) assert.ok(d[name], `${name} is given`);
    assert.ok(d["script-src"].includes("'self'"));
    for (const loose of ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "'strict-dynamic'", "data:", "*", "https:", "http:"]) assert.ok(!d["script-src"].includes(loose), `script-src has no ${loose}`);
    assert.ok(!d["script-src"].some((source) => /^'(nonce|sha\d+)-/.test(source)), "and no nonce or hash: no script is inline");
    // Styles inline: xterm (terminal.mjs, on both pages) writes <style> elements of its own as it draws, which no hash
    // can name ahead. So style-src has 'unsafe-inline', and therefore no hash or nonce, which would switch it off.
    assert.ok(d["style-src"].includes("'unsafe-inline'"), "style-src lets xterm's own <style> elements apply");
    assert.ok(!d["style-src"].some((source) => /^'(nonce|sha\d+)-/.test(source)), "and names no hash or nonce, which would switch 'unsafe-inline' off");
    assert.match(await text("terminal.mjs"), /document\.createElement\("style"\)/, "the terminal is why");
    for (const [name, sources] of Object.entries(d)) assert.ok(!sources.includes("*"), `${name} has no *`);
    assert.deepEqual(d["object-src"], ["'none'"]);
    assert.deepEqual(d["base-uri"], ["'none'"]);
    assert.deepEqual(d["require-trusted-types-for"], ["'script'"]);
    assert.ok(d["trusted-types"].includes("holospace"), "the shell's own policy is named");
    assert.ok(!d["trusted-types"].some((name) => name === "'allow-duplicates'" || name === "default" || name === "*"), "and only named policies, each once");
    // Nothing inline runs: every script is a file, and no element carries a handler.
    for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(attributes, /\bsrc="\.\/[^"]+"/, `a script of ${page} is a file of the site`);
      assert.equal(body.trim(), "", "and has no text of its own");
    }
    assert.doesNotMatch(html, /<[^>]+\son[a-z]+\s*=/i, "no inline event handler");
    assert.doesNotMatch(html, /javascript:/i, "no javascript: address");
    // Each inline style is named by its hash, so an edit to it that is not named again is refused, and fails here.
    assert.doesNotMatch(html, /\sstyle="/, "no style attribute");
  });
}

test("index.html: the shell page fetches, frames and starts workers from its own origin only, and runs no WebAssembly itself", async () => {
  const { directives: d } = policyOf(await text("index.html"));
  // The shell's worker (worker.bundle.mjs) and the machine's (machine-worker.mjs) are files of the site: started by
  // address, each is under its own response's policy (GitHub Pages sends none), not this page's. They fetch the
  // registry and the snapshot, and run the guests and the emulator's WebAssembly; the page itself does none of it.
  // blob: for the terminal (terminal.mjs): xterm's modules are imported from the bytes held to their pins, the Linux
  // machine's console being drawn by it.
  assert.deepEqual(d["script-src"], ["'self'", "blob:"]);
  for (const name of ["connect-src", "worker-src", "frame-src", "img-src"]) assert.deepEqual(d[name], ["'self'"], name);
  assert.deepEqual(d["style-src"], ["'self'", "'unsafe-inline'"]);
  assert.deepEqual(d["form-action"], ["'none'"]);
  assert.deepEqual(d["trusted-types"], ["holospace"]);
});

test("space.html: the frame, the containers, the IDE and the players, and nothing wider than they need", async () => {
  const { directives: d } = policyOf(await text("space.html"));
  // blob: for the modules it holds to their hashes before it imports them (frame/mount.mjs, the frame's panels and
  // Prism ID) and for the workers it starts from a line (backing.mjs, hologram.mjs's containers); WebAssembly for the
  // hashing and kernels this page runs itself.
  assert.deepEqual(d["script-src"], ["'self'", "blob:", "'wasm-unsafe-eval'"]);
  assert.deepEqual(d["worker-src"], ["'self'", "blob:"]);
  // Prism IDE, framed from its own site: the origin ide.json pins, and this machine's loopback for development.
  const ide = JSON.parse(await text("ide.json"));
  const frames = d["frame-src"];
  assert.ok(frames.includes(new URL(ide.source).origin), "the pinned IDE's origin");
  for (const loopback of ["http://localhost:*", "http://*.localhost:*", "http://127.0.0.1:*"]) assert.ok(frames.includes(loopback), loopback);
  for (const origin of PLAYER_ORIGINS) assert.ok(frames.includes(origin), `the player ${origin} (player.mjs)`);
  assert.ok(frames.includes("'self'"), "the View's page, view.html");
  for (const source of frames) assert.ok(source === "'self'" || source === new URL(ide.source).origin || PLAYER_ORIGINS.includes(source) || /^http:\/\/(localhost|\*\.localhost|127\.0\.0\.\d+):\*$/.test(source), `${source} is framed for no reason`);
  // An app's bytes, its proofs and its source come from wherever its link says it is published (any https address, or
  // a store on GitHub), so https: as a scheme; and the origins the frame checks for by name before it uses them.
  const connect = d["connect-src"];
  assert.deepEqual(connect.slice(0, 2), ["'self'", "https:"]);
  for (const origin of ["https://registry.uor.foundation", "https://prism-unsplash.trinity-03d.workers.dev", "https://ntfy.sh", "wss://ntfy.sh"]) assert.ok(connect.includes(origin), origin);
  for (const host of CATALOGUE_HOSTS) assert.ok(connect.includes("https:") || connect.includes(`https://${host}`), `the catalogue ${host}`);
  const frame = await text("frame/source/frame/frame.mjs");
  for (const [, origin] of frame.matchAll(/^(?:export )?const (?:REGISTRY|UNSPLASH_PROXY|PRISM_RELAY) = "([^"]+)"/gm)) assert.ok(connect.includes(new URL(origin).origin), `the frame's ${origin}`);
  assert.deepEqual(d["trusted-types"], ["holospace", "prism-frame", "prism-panels"]);
  assert.match(frame, /createPolicy\?\.\("prism-frame"/, "the frame makes the policy the page names");
  assert.match(await text("frame/source/frame/panels.mjs"), /createPolicy\?\.\("prism-panels"/, "and so do its panels");
});

test("view.html: the View's page is under the View's policy alone, and makes the View's sandboxed frame only for a page of its origin", async () => {
  const html = await text("view.html");
  assert.equal(policyOf(html).text, VIEW_POLICY);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, body]) => body);
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /^\s*\(\(\) => \{\n\s*if \(parent === self \|\| window\.frameElement === null\) return;/, "it does nothing unless framed by a page of its own origin");
  assert.match(scripts[0], /if \(event\.source !== parent\) return;/, "it takes a View from the window that frames it only");
  assert.match(scripts[0], /data\.holospaceView === token/, "and only for the token its address was given");
  assert.match(scripts[0], /if \(view !== null \|\| typeof data\.html !== "string"\) return;/, "once");
  assert.match(scripts[0], /view\.setAttribute\("sandbox", "allow-scripts allow-forms"\);/, "the View's frame is sandboxed, with no origin of its own");
  assert.match(scripts[0], /view\.srcdoc = data\.html;/, "and the View is its srcdoc, under this page's policy");
  assert.doesNotMatch(scripts[0], /innerHTML|document\.write|insertAdjacentHTML/, "it writes nothing into itself");
});

// The sinks that load or write script, wherever the shell's code (and the frame's) uses one: each hands the sink a
// value from a named policy (trusted-types.mjs's scriptURL, the frame's trusted), or is not a browser's sink at all.
const SINKS = /\.innerHTML\s*\+?=|\.outerHTML\s*=|insertAdjacentHTML\(|\.srcdoc\s*=|setAttribute\(\s*["']srcdoc|document\.write(ln)?\(|parseFromString\(|createContextualFragment\(|setHTMLUnsafe\(|\bnew (Shared)?Worker\(|serviceWorker\.register\(|importScripts\(|\beval\(|new Function\(/;
const HANDLED = /\b(scriptURL|trusted)\(/;
// Sinks left plain on purpose, each with its reason.
const PLAIN = new Map([
  // holospace.preview without `page`: for a page with no policy. Under Trusted Types the plain srcdoc is refused, as it
  // should be: such a page passes `page` and the preview is mounted through view.html.
  ["holospace.mjs", /^\s*if \(page === null\) frame\.srcdoc = html;$/],
]);

test("every sink that loads or writes script is handed its value through a named Trusted Types policy", async () => {
  const files = [...(await listed()).filter((file) => /\.m?js$/.test(file) && !file.includes(".bundle.") && !file.startsWith("frame/published/")), "sw.js", "frame/source/frame/frame.mjs", "frame/source/frame/panels.mjs", "frame/source/identity/prism-id.mjs", "frame/mount.mjs", "space-start.mjs", "wasi.mjs", "wasi-worker.mjs", "wasi-jco.mjs", "wasi-http.mjs", "http.mjs", "process.mjs", "prism-shell.mjs", "terminal.mjs", "dev.mjs", "events.mjs", "signatures.mjs", "holospace.mjs"];
  const seen = [];
  for (const file of [...new Set(files)]) {
    if (!existsSync(join(root, file))) continue;
    const lines = (await text(file)).split("\n");
    lines.forEach((line, i) => {
      if (!SINKS.test(line) || /^\s*(\/\/|\*)/.test(line)) return;
      seen.push(`${file}:${i + 1}`);
      if (PLAIN.get(file)?.test(line)) return;
      assert.match(line, HANDLED, `${file}:${i + 1} hands a sink a plain value: ${line.trim().slice(0, 160)}`);
    });
  }
  // The sinks as they stand: a new one is added here once it is handled.
  for (const where of ["shell.mjs", "space.mjs", "hologram.mjs", "backing.mjs", "wasi.mjs", "frame/source/frame/frame.mjs", "frame/source/frame/panels.mjs"]) assert.ok(seen.some((at) => at.startsWith(`${where}:`)), `${where}'s sinks were found`);
});
