// The View mount, without a browser: the one document a View is assembled into.
import assert from "node:assert/strict";
import test from "node:test";
import { openApp } from "../open.mjs";
import { VIEW_POLICY, viewDocument } from "../view.mjs";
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
