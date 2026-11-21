// The View mount, without a browser: the one document a View is assembled into.
import assert from "node:assert/strict";
import test from "node:test";
import { openApp } from "../open.mjs";
import { VIEW_MAXIMUM, VIEW_POLICY, viewDocument, viewFiles } from "../view.mjs";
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
    assert.ok(html.indexOf("a View has no network") < html.indexOf(view.files["app.js"].slice(0, 40)), "the shim runs before the View's script");
    assert.doesNotMatch(html, /<script\b[^>]*\bsrc=/i);
    assert.doesNotMatch(html, /<link\b/i);
    assert.ok(html.includes(view.files["app.css"].slice(0, 60)), "the stylesheet is inlined");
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
  // What the View does not carry keeps its name; the policy allows images from data: only, so none of these loads.
  for (const left of ['src="https://example.com/track.png"', 'src="../outside.png"', 'src="missing.png"', "url(https://example.com/x.png)", "url(nope.png)"]) assert.ok(html.includes(left), left);
  assert.match(VIEW_POLICY, /img-src data:;/);
});

test("a View larger than the bound is refused, and names that are object keys are not files", () => {
  assert.throws(() => viewFiles({ entry: "index.html", files: new Map([["index.html", new Uint8Array(VIEW_MAXIMUM + 1)]]) }), (e) => e.code === "view.size");
  assert.equal(viewFiles(null), null);
  const html = viewDocument({ entry: "index.html", files: { "index.html": '<img src="constructor"><img src="__proto__"><link rel="stylesheet" href="toString">' } });
  assert.ok(html.includes('<img src="constructor"><img src="__proto__">'));
  assert.doesNotMatch(html, /<style>/);
});
