// The View mount, without a browser: the one document a View is assembled into.
import assert from "node:assert/strict";
import test from "node:test";
import { openApp } from "../open.mjs";
import { VIEW_MAXIMUM, VIEW_POLICY, serveHeight, serveIntents, serveOpens, viewDocument, viewFiles } from "../view.mjs";
import { bytes, kernels, pinned } from "./helpers.mjs";

const textOf = (view) => ({ entry: view.entry, files: Object.fromEntries([...view.files].map(([name, b]) => [name, new TextDecoder().decode(b?.content ?? b)])) });

for (const holo of ["../fixtures/Calculator.holo", `../${pinned.holo}`]) {
  test(`${holo}: its View becomes one document with nothing left to fetch`, async () => {
    const opened = await openApp(await bytes(holo), kernels);
    assert.equal(opened.verdict, "verified");
    assert.ok(opened.view, "a verified app hands out its View");
    const view = textOf(opened.view);
    const html = viewDocument(view);
    assert.ok(html.includes(`content="${VIEW_POLICY}"`));
    assert.ok(html.indexOf("Content-Security-Policy") < html.indexOf("<script"), "the policy comes before any script");
    // The View's own files, whatever it names them: the Calculator's text view carries app.js and app.css, and a
    // template 2 view carries app.js beside the design system's prism.js and prism.css.
    const script = view.files["app.js"];
    const style = Object.entries(view.files).find(([name]) => name.endsWith(".css"))?.[1];
    assert.ok(script && style, `the View carries a script and a stylesheet: ${Object.keys(view.files).join(", ")}`);
    assert.ok(html.indexOf("const network = globalThis.fetch") < html.indexOf(script.slice(0, 40)), "the shim runs before the View's script");
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc=/i);
    assert.doesNotMatch(html, /<link\b/i);
    assert.ok(html.includes(style.slice(0, 60)), "the stylesheet is inlined");
  });
}

test("an altered app hands out no View", async () => {
  const altered = await bytes("../fixtures/Calculator.holo");
  altered[altered.length >> 1] ^= 1;
  const opened = await openApp(altered, kernels);
  assert.equal(opened.verdict, "blocked");
  assert.equal(opened.view, null);
});

test("a View cannot break out of its script or style element, and files it does not carry are dropped", () => {
  const html = viewDocument({
    entry: "index.html",
    files: {
      "index.html": '<html><head><link rel="stylesheet" href="a.css"><link rel="icon" href="https://example.org/i.png"></head><body><script src="a.js"></script><script src="https://example.org/x.js"></script><script src="missing.js"></script></body></html>',
      "a.css": "p{}</style><script>alert(1)</script>",
      "a.js": 'const s = "</script><script>alert(2)</script>";',
    },
  });
  assert.doesNotMatch(html, /example\.org/);
  assert.doesNotMatch(html, /missing\.js/);
  // Exactly two script elements close (the shim, a.js) and one style element: the text inside cannot end them early.
  assert.equal(html.match(/<\/style>/gi).length, 1);
  assert.equal(html.replace(/<style>[\s\S]*?<\/style>/i, "").match(/<\/script>/gi).length, 2);
  assert.ok(html.includes("<\\/style>") && html.includes("<\\/script>"));
  assert.throws(() => viewDocument({ entry: "index.html", files: {} }), { code: "view.entry" });
});

test("images a View carries are shown from the document itself, and nothing else gains a way out", () => {
  const enc = new TextEncoder();
  const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00);
  const svg = enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const view = viewFiles({ entry: "index.html", files: new Map([
    ["index.html", enc.encode('<html><head><link rel="stylesheet" href="./app.css"><style>.b{background:url(art/bg.png)}</style></head><body><img alt="logo" src="./logo.png"><img src="mark.svg"><img src="https://example.com/track.png"><img src="../outside.png"><img src="missing.png"></body></html>')],
    ["app.css", enc.encode('.a{background:url("logo.png")} .c{background:url(https://example.com/x.png)} .d{background:url(nope.png)}')],
    ["logo.png", png], ["art/bg.png", png], ["mark.svg", svg], ["data.bin", Uint8Array.of(0xff, 0xfe)],
  ]) });
  const data = "data:image/png;base64," + Buffer.from(png).toString("base64");
  assert.deepEqual(view.files["logo.png"], { image: data });
  assert.equal(view.files["data.bin"], undefined);
  const html = viewDocument(view);
  assert.ok(html.includes(`<img alt="logo" src="${data}">`));
  assert.ok(html.includes(`.a{background:url("${data}")}`));
  assert.ok(html.includes(`.b{background:url("${data}")}`));
  // An SVG is placed as an image, where a script inside it does not run; it is never put into the document as markup.
  assert.ok(html.includes('<img src="data:image/svg+xml;base64,'));
  assert.ok(!html.includes("alert(1)"));
  // What the View does not carry keeps its name: an https image loads as on the web, a name of the shell's own site does not.
  for (const left of ['src="https://example.com/track.png"', 'src="../outside.png"', 'src="missing.png"', "url(https://example.com/x.png)", "url(nope.png)"]) assert.ok(html.includes(left), left);
  assert.match(VIEW_POLICY, /img-src data: blob: https:;/);
});

test("a View larger than the bound is refused, and names that are object keys are not files", () => {
  assert.throws(() => viewFiles({ entry: "index.html", files: new Map([["index.html", new Uint8Array(VIEW_MAXIMUM + 1)]]) }), (e) => e.code === "view.size");
  assert.equal(viewFiles(null), null);
  const html = viewDocument({ entry: "index.html", files: { "index.html": '<img src="constructor"><img src="__proto__"><link rel="stylesheet" href="toString">' } });
  assert.ok(html.includes('<img src="constructor"><img src="__proto__">'));
  assert.doesNotMatch(html, /<style>/);
});

test("a View's modules import one another, as prism-code's pages import prism.js, and only from files the View carries", async () => {
  const files = {
    "index.html": '<!doctype html><html><head><script type="module" src="app.js"></script></head><body></body></html>',
    "app.js": "import { invoke } from './prism.js';\nimport { two } from './lib/two.js';\nimport { gone } from './missing.js';\nexport const app = [invoke, two, gone];",
    "prism.js": "export const invoke = 'invoke';",
    "lib/two.js": "import { invoke } from '../prism.js';\nexport const two = invoke;",
  };
  const html = viewDocument({ entry: "index.html", files });
  const scripts = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  const urls = [...scripts[0].matchAll(/from '(data:text\/javascript;base64,[^']+)'/g)].map((m) => m[1]);
  assert.equal(urls.length, 2, "both carried modules are linked");
  const decode = (url) => Buffer.from(url.slice("data:text/javascript;base64,".length), "base64").toString("utf8");
  assert.equal(decode(urls[0]), files["prism.js"]);
  // A module's own imports are linked too, relative to where it sits, and one file is one module wherever it is imported.
  assert.match(decode(urls[1]), new RegExp(`from '${urls[0].replace(/[+/]/g, "\$&")}'`));
  assert.match(scripts[0], /from '\.\/missing\.js'/, "a module the View does not carry is left to fail");
  // Scripts are the View's own, or code it built from bytes it holds (blob:, WebAssembly); never fetched as script.
  assert.match(VIEW_POLICY, /script-src 'unsafe-inline' data: blob: 'wasm-unsafe-eval';/);
  assert.match(VIEW_POLICY, /^default-src 'none';/);
});

test("a classic script imports the modules the View carries by import(), as a module does", () => {
  const files = {
    "index.html": '<html><head></head><body><script>import("../lib/run.mjs").then((m) => m.go()); import("https://elsewhere.example/x.mjs");</script></body></html>',
    "lib/run.mjs": "import { two } from './two.mjs';\nexport const go = () => two;",
    "lib/two.mjs": "export const two = 2;",
  };
  const html = viewDocument({ entry: "index.html", files });
  const classic = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).at(-1);
  const url = /import\("(data:text\/javascript;base64,[^"]+)"\)/.exec(classic)?.[1];
  assert.ok(url, "the carried module is linked");
  assert.match(Buffer.from(url.slice("data:text/javascript;base64,".length), "base64").toString("utf8"), /from 'data:text\/javascript;base64,/, "and so are its own imports");
  assert.match(classic, /import\("https:\/\/elsewhere\.example\/x\.mjs"\)/, "a module the View does not carry is left as written, for the policy to refuse");
});

test("a View reaches the network as a web page does, over https and wss, and runs no script it did not carry or build", () => {
  const directive = (name) => (new RegExp(`(?:^|; )${name} ([^;]*)`).exec(VIEW_POLICY)?.[1] ?? "").split(" ");
  assert.deepEqual(directive("connect-src"), ["https:", "wss:"]);
  for (const name of ["script-src", "style-src", "worker-src"]) {
    assert.ok(!directive(name).some((source) => /^(https?|wss?):$|\*/.test(source)), `${name} names no host to load code from`);
  }
  assert.match(VIEW_POLICY, /form-action 'none'; base-uri 'none'$/);
});

test("a View's localStorage starts from what its holospace kept, and kept text cannot end the script", () => {
  const html = viewDocument({ entry: "index.html", files: { "index.html": "<html><head></head><body></body></html>" } }, { local: { theme: "dark", trick: "</script><script>alert(1)</script><!--", number: 3 } });
  const shim = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  assert.ok(shim.includes('new Map(Object.entries({"theme":"dark","trick":"\\u003c/script>\\u003cscript>alert(1)\\u003c/script>\\u003c!--"}))'), "text only, every < escaped");
  assert.ok(!shim.includes("LOCAL"));
  assert.equal(html.match(/<\/script>/gi).length, 1, "only the shim's own script element closes");
  assert.match(viewDocument({ entry: "i.html", files: { "i.html": "x" } }), /new Map\(Object\.entries\(\{\}\)\)/, "nothing kept, nothing seeded");
});

test("a View's store is answered from its frame alone, by area and operation, and a malformed request is refused", async () => {
  const { serveStore } = await import("../view.mjs");
  const scope = new EventTarget();
  const replies = [];
  const view = { postMessage: (message) => replies.push(message) };
  const frame = { ownerDocument: { defaultView: scope }, contentWindow: view };
  const message = (data, source = view) => Object.assign(new Event("message"), { data, source });
  const kept = new Map();
  const store = {
    get: async (area, key) => kept.get(`${area}/${key}`),
    set: async (area, key, value) => { kept.set(`${area}/${key}`, value); },
    delete: async (area, key) => { kept.delete(`${area}/${key}`); },
    keys: async (area, prefix) => [...kept.keys()].filter((k) => k.startsWith(`${area}/${prefix}`)).map((k) => k.slice(area.length + 1)),
    clear: async (area) => { for (const k of [...kept.keys()]) if (k.startsWith(`${area}/`)) kept.delete(k); },
  };
  const stop = serveStore(frame, store);
  const settle = () => new Promise((done) => setTimeout(done, 0));
  scope.dispatchEvent(message({ holospaceStore: 1, area: "store", op: "set", key: "device", value: { k: 1 } }));
  scope.dispatchEvent(message({ holospaceStore: 2, area: "local", op: "set", key: "theme", value: "dark" }));
  await settle();
  scope.dispatchEvent(message({ holospaceStore: 3, area: "store", op: "get", key: "device" }));
  scope.dispatchEvent(message({ holospaceStore: 4, area: "store", op: "keys", prefix: "dev" }));
  scope.dispatchEvent(message({ holospaceStore: 5, area: "store", op: "get", key: "missing" }));
  scope.dispatchEvent(message({ holospaceStore: 6, area: "shell", op: "get", key: "x" }));
  scope.dispatchEvent(message({ holospaceStore: 7, area: "store", op: "eval", key: "x" }));
  scope.dispatchEvent(message({ holospaceStore: 8, area: "store", op: "get", key: 5 }));
  scope.dispatchEvent(message({ holospaceStore: 9, area: "store", op: "get", key: "device" }, {}));
  scope.dispatchEvent(message({ holospaceStore: 10, ok: true, value: "an answer is not a request" }));
  await settle();
  const by = Object.fromEntries(replies.map((r) => [r.holospaceStore, r]));
  assert.deepEqual(by[3], { holospaceStore: 3, ok: true, value: { k: 1 } });
  assert.deepEqual(by[4], { holospaceStore: 4, ok: true, value: ["device"] });
  assert.deepEqual(by[5], { holospaceStore: 5, ok: true, value: null });
  assert.deepEqual([by[6].ok, by[6].error, by[7].error, by[8].error], [false, "store.request", "store.request", "store.key"]);
  assert.equal(by[9], undefined, "another window is not answered");
  assert.equal(by[10], undefined, "an answer is never taken for a request");
  assert.equal(kept.get("local/theme"), "dark");
  stop();
  scope.dispatchEvent(message({ holospaceStore: 11, area: "store", op: "get", key: "device" }));
  await settle();
  assert.equal(replies.some((r) => r.holospaceStore === 11), false, "nothing is answered once stopped");
});

test("a View is told the frame's theme: its document asks for it and says which one its page shows", async () => {
  const { THEMES, themeOf } = await import("../view.mjs");
  const marks = (...names) => ({ contains: (name) => names.includes(name) });
  assert.deepEqual(THEMES, ["light", "dark", "immersive"]);
  assert.equal(themeOf(marks("framed")), "light");
  assert.equal(themeOf(marks("framed", "dark")), "dark");
  assert.equal(themeOf(marks("framed", "dark", "immersive")), "immersive");
  const html = viewDocument({ entry: "index.html", files: { "index.html": "<html><head><script>window.mine = 1;</script></head><body></body></html>" } });
  assert.ok(html.includes('parent.postMessage({ holospaceAsks: "theme" }, "*")'), "the document asks for the theme");
  assert.ok(html.includes("holospaceThemed"), "the document says which theme its page shows");
  assert.ok(html.indexOf("holospaceAsks") < html.indexOf("window.mine"), "it asks before the View's own script runs");
});

// A page can hand these functions to a page in another window: the holospace gives its IDE serveIntents, and the IDE's
// preview frame is in the IDE's window. The View posts to its parent, so the listener is on the frame's own window,
// never on the window this module was loaded in; the IDE's preview otherwise waits forever for its first answer.
test("a View's intents and height are heard in the window that holds its frame, not the one that loaded view.mjs", async () => {
  const scope = new EventTarget();
  const replies = [];
  const view = { postMessage: (message) => replies.push(message) };
  const frame = { ownerDocument: { defaultView: scope }, contentWindow: view, style: {} };
  const message = (data, source = view) => Object.assign(new Event("message"), { data, source });
  const heard = [];
  const stop = serveIntents(frame, async (payload) => { heard.push(payload); return `answer to ${payload}`; });
  const stopHeight = serveHeight(frame);
  globalThis.dispatchEvent?.(message({ holospaceIntent: 1, body: JSON.stringify({ version: 1, name: "application.invoke", payload: "elsewhere" }) }));
  scope.dispatchEvent(message({ holospaceIntent: 2, body: JSON.stringify({ version: 1, name: "application.invoke", payload: "new" }) }));
  scope.dispatchEvent(message({ holospaceIntent: 3, body: "{}" }, {}));
  scope.dispatchEvent(message({ holospaceHeight: 512 }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(heard, ["new"], "only the frame's own window, and only its View, is heard");
  assert.deepEqual(replies, [{ holospaceIntent: 2, ok: true, output: "answer to new" }]);
  assert.equal(frame.style.height, "512px");
  stop();
  stopHeight();
  scope.dispatchEvent(message({ holospaceIntent: 4, body: JSON.stringify({ version: 1, name: "application.invoke", payload: "after" }) }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(heard, ["new"], "a stopped channel hears nothing");
});

// The other half: the answer is posted by the code that serves the frame, so its source is that code's window, which
// may be above the View's parent. The View's shim takes answers and the theme from its parent or a window above it,
// and from nothing beside or below it.
test("a View takes answers from the window that holds it or one above, never from a sibling", () => {
  const html = viewDocument({ entry: "index.html", files: { "index.html": "<!doctype html><html><head></head><body></body></html>" } });
  const shim = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.match(shim, /for \(let at = parent; ; at = at\.parent\)/, "the shim walks up from its parent");
  assert.doesNotMatch(shim, /event\.source !== parent/, "no listener of the shim insists on the parent alone");
  assert.equal(shim.match(/!above\(event\.source\)/g)?.length, 2, "both of its listeners use the same rule");
});

// A View can open nothing itself, so a click on an https link it did not handle asks the shell, which hears only the
// frame's own window and only an https address, and decides what to open.
test("a View's links are asked of the shell: https from its own frame, and nothing else", () => {
  const html = viewDocument({ entry: "index.html", files: { "index.html": "<!doctype html><html><head></head><body></body></html>" } });
  const shim = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.match(shim, /closest\("a\[href\]"\)/, "the shim finds the link that was clicked");
  assert.match(shim, /event\.defaultPrevented/, "a link the page handled itself is left to the page");
  assert.match(shim, /parent\.postMessage\(\{ holospaceOpens: link\.href \}, "\*"\)/, "it asks the shell with the link's address");
  const scope = new EventTarget();
  const view = {};
  const frame = { ownerDocument: { defaultView: scope }, contentWindow: view };
  const message = (data, source = view) => Object.assign(new Event("message"), { data, source });
  const opened = [];
  const stop = serveOpens(frame, (url) => opened.push(url.href));
  scope.dispatchEvent(message({ holospaceOpens: "https://example.org/space.html#app=x" }));
  scope.dispatchEvent(message({ holospaceOpens: "javascript:alert(1)" }));
  scope.dispatchEvent(message({ holospaceOpens: "http://example.org/" }));
  scope.dispatchEvent(message({ holospaceOpens: "not a url" }));
  scope.dispatchEvent(message({ holospaceOpens: "https://elsewhere.example/" }, {}));
  assert.deepEqual(opened, ["https://example.org/space.html#app=x"], "only an https address from the frame's own window");
  stop();
  scope.dispatchEvent(message({ holospaceOpens: "https://example.org/after" }));
  assert.equal(opened.length, 1, "a stopped channel hears nothing");
});

test("a View's Prism ID requests go to the host with the app's name set by the shell, from its frame alone", async () => {
  const { servePrism } = await import("../view.mjs");
  const scope = new EventTarget();
  const replies = [];
  const view = { postMessage: (message) => replies.push(message) };
  const frame = { ownerDocument: { defaultView: scope }, contentWindow: view };
  const message = (data, source = view) => Object.assign(new Event("message"), { data, source });
  const asked = [];
  const app = "https://00112233445566778899aabbccddeeff00112233.holospace.invalid";
  const stop = servePrism(frame, app, async (op, fields) => { asked.push({ op, ...fields }); if (op === "verify") throw Object.assign(new Error("signature"), { code: "signature" }); return op === "session" ? { account: { id: "sha256:" + "a".repeat(64) } } : { signature: "sig" }; });
  const settle = () => new Promise((done) => setTimeout(done, 0));
  scope.dispatchEvent(message({ holospacePrism: 1, op: "session", app: "https://uor-foundation.github.io" }));
  scope.dispatchEvent(message({ holospacePrism: 2, op: "sign", data: new Uint8Array([1, 2, 3]) }));
  scope.dispatchEvent(message({ holospacePrism: 3, op: "sign", data: "not bytes" }));
  scope.dispatchEvent(message({ holospacePrism: 4, op: "workspaceKey" }));
  scope.dispatchEvent(message({ holospacePrism: 5, op: "verify", session: { app } }));
  scope.dispatchEvent(message({ holospacePrism: 6, op: "session" }, {}));
  scope.dispatchEvent(message({ holospacePrism: 8, op: "details", keys: ["name", "birthDate"], why: "People see your name." }));
  scope.dispatchEvent(message({ holospacePrism: 9, op: "details", keys: "name" }));
  scope.dispatchEvent(message({ holospacePrism: 10, op: "details", keys: ["name"], why: "x".repeat(201) }));
  scope.dispatchEvent(message({ holospacePrism: 7, ok: true, value: "an answer is not a request" }));
  await settle();
  const by = Object.fromEntries(replies.map((r) => [r.holospacePrism, r]));
  assert.deepEqual(by[1], { holospacePrism: 1, ok: true, value: { account: { id: "sha256:" + "a".repeat(64) } } });
  assert.equal(asked[0].app, app, "the shell names the app; a name the View sends is ignored");
  assert.deepEqual(by[2], { holospacePrism: 2, ok: true, value: { signature: "sig" } });
  assert.deepEqual([by[3].error, by[4].error, by[5].error], ["prism.data", "prism.request", "signature"]);
  assert.equal(asked.every((a) => a.app === app), true);
  assert.equal(by[6], undefined, "another window is not answered");
  assert.equal(by[8].ok, true, "a request for details goes to the host");
  assert.deepEqual(asked.find((a) => a.op === "details"), { op: "details", app, data: undefined, session: undefined, options: undefined, keys: ["name", "birthDate"], why: "People see your name." });
  assert.deepEqual([by[9].error, by[10].error], ["prism.details", "prism.details"], "keys are a short list of names, and the reason is short");
  assert.equal(by[7], undefined, "an answer is never taken for a request");
  stop();
});

test("a hosted app's name: reserved, the same for the same app, another for another", async () => {
  const { hostedName } = await import("../view.mjs");
  const a = await hostedName("https://hologram-technologies.github.io/holo-messenger/");
  assert.match(a, /^https:\/\/[0-9a-f]{40}\.holospace\.invalid$/);
  assert.equal(a, await hostedName("https://hologram-technologies.github.io/holo-messenger/"));
  assert.notEqual(a, await hostedName("https://uor-foundation.github.io/prism-app-store/"));
});

test("a View has holospace.prism only where the holospace offers a Prism ID", () => {
  const view = { entry: "index.html", files: { "index.html": "<!doctype html><head></head><body>hi</body>" } };
  assert.match(viewDocument(view, { prism: true }), /const prism = true \? Object\.freeze/);
  assert.match(viewDocument(view), /const prism = false \? Object\.freeze/);
});
