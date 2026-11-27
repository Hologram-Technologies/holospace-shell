import { test } from "node:test";
import assert from "node:assert/strict";
import { adoptedView } from "../adopt.mjs";
import { viewDocument, VIEW_POLICY } from "../view.mjs";

const PAGE = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'"><script type="importmap">{}</script></head>
<body><prism-frame id="frame"><a href="x">frame</a></prism-frame><main><div id="board"></div></main>
<script type="application/json" id="app-data">{"card":true}</script><script type="module" src="./app.mjs"></script></body></html>`;
const CARD = "export default function start({ app }) { globalThis.started = app; }";

function serve(files) {
  globalThis.fetch = async (url) => {
    const name = new URL(url).pathname.split("/").pop();
    return name in files ? new Response(files[name]) : new Response("", { status: 404 });
  };
}

test("an older app's card page is adopted as its View, sealed by the holospace's policy alone", async () => {
  serve({ "index.html": PAGE, "card.mjs": CARD });
  const adopted = await adoptedView("https://publisher.example/app/app.holo");
  assert.equal(adopted.adopted.from, "https://publisher.example/app/");
  assert.match(adopted.adopted.card, /^sha256:[0-9a-f]{64}$/);
  const html = adopted.files["index.html"];
  assert.doesNotMatch(html, /default-src 'self'/);
  assert.doesNotMatch(html, /prism-frame|importmap|app\.mjs/);
  const doc = viewDocument(adopted);
  assert.equal(doc.split("Content-Security-Policy").length - 1, 1);
  assert.ok(doc.includes(VIEW_POLICY));
  assert.match(doc, /data:text\/javascript;base64,/);
});

test("a page without a card, or a publisher without card.mjs, is not adopted", async () => {
  serve({ "index.html": PAGE.replace('"card":true', '"card":false'), "card.mjs": CARD });
  assert.equal(await adoptedView("https://publisher.example/app/app.holo"), null);
  serve({ "index.html": PAGE });
  assert.equal(await adoptedView("https://publisher.example/app/app.holo"), null);
  assert.equal(await adoptedView("http://publisher.example/app/app.holo"), null);
});

test("a holo a registry mirrors is adopted from the publisher's page the registry's index names", async () => {
  const base = "https://reg.example/prism-registry/";
  const url = `${base}holo/${"e".repeat(64)}.holo`;
  globalThis.fetch = async (u) => {
    const s = String(u);
    if (s === `${base}index/current.json`) return Response.json({ sha256: "f".repeat(64) });
    if (s === `${base}index/${"f".repeat(64)}.json`) return Response.json({ apps: [{ live: "https://publisher.example/app/", holo: { url } }] });
    if (s === "https://publisher.example/app/index.html") return new Response(PAGE);
    if (s === "https://publisher.example/app/card.mjs") return new Response(CARD);
    return new Response("", { status: 404 });
  };
  const adopted = await adoptedView(url);
  assert.equal(adopted.adopted.from, "https://publisher.example/app/");
});
