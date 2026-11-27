// Embedded holospace (space.html#embed=1): a host page such as Prism Foundry draws the bar, so the holospace draws
// none, fills the page, takes the host's theme and tells the host the app's name and verdict. Read from the sources.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("embedded only when the link asks for it and the page is framed", async () => {
  const space = await source("space.mjs");
  assert.match(space, /const embedded = new URLSearchParams\(location\.hash\.slice\(1\)\)\.get\("embed"\) === "1" && window\.parent !== window;/);
  // Embedded, the frame is never loaded or drawn; otherwise it is, as before.
  assert.match(space, /const framed = embedded \? embed\(\) : loadFrame\(new URL\("\.\/frame\/published\/", location\.href\)\)\.then\(/);
});

test("the host's theme is taken from the framing window alone, and only a known theme", async () => {
  const space = await source("space.mjs");
  const body = space.slice(space.indexOf("function embed()"), space.indexOf("function report()"));
  assert.match(body, /if \(event\.source !== window\.parent\) return;/);
  assert.match(body, /\["light", "dark", "immersive"\]\.includes\(theme\)/);
  assert.match(body, /root\.classList\.add\("framed", "embedded", "dark"\)/, "dark until the host says otherwise");
});

test("the host is told the app's name, address, verdict, whether its page has drawn and its IDE's state, and nothing else", async () => {
  const space = await source("space.mjs");
  const body = space.slice(space.indexOf("function report()"), space.indexOf("new MutationObserver(report)"));
  assert.match(body, /if \(!embedded\) return;/);
  const sent = /postMessage\(\{ holospace: \{ ([^}]*) \} \}/.exec(body)?.[1] ?? "";
  assert.deepEqual(sent.split(",").map((part) => part.trim().split(":")[0]), ["name", "address", "verdict", "label", "shown", "ide"]);
  assert.match(space, /new MutationObserver\(report\)\.observe\(frame, \{ attributes: true, attributeFilter: \["verdict", "name"\] \}\)/);
});

test("embedded, the app fills the page and the host's window shows through in every theme", async () => {
  const page = await source("space.html");
  assert.match(page, /html\.embedded #mount:not\(\[hidden\]\) \{ inset: 0; border-radius: 0; background: transparent; \}/);
  assert.match(page, /html\.embedded, html\.embedded body \{ background: transparent; \}/);
  // A scheme that differs from the host frame's makes the browser paint an opaque ground: normal, in every theme.
  assert.match(page, /html\.framed\.embedded, html\.framed\.embedded\.dark \{ color-scheme: normal; \}/);
  // One frame down, the app's frame takes the theme's scheme, as the app's page declares it, so immersive shows through.
  assert.match(page, /html\.embedded\.dark #view \{ color-scheme: dark; \}/);
  assert.match(page, /html\.embedded:not\(\.dark\) #view \{ color-scheme: light; \}/);
});

test("embedded, the host's IDE control opens or warms the IDE, asked from the framing window only", async () => {
  const space = await source("space.mjs");
  assert.match(space, /if \(embedded\) addEventListener\("message", \(event\) => \{\s*if \(event\.source !== window\.parent\) return;\s*if \(event\.data\?\.holospaceHostIde === "toggle"\) toggleIde\(\);/);
  // Reached for before it is pressed, the IDE boots out of sight, from the framing window's word too.
  assert.match(space, /if \(event\.data\?\.holospaceHostIde === "warm"\) window\.holospace\.edit\(\{ show: false \}\);/);
  assert.match(space, /frame\.addEventListener\("prism-ide", toggleIde\);/, "the same toggle as the frame's own control");
});

test("embedded, the app's Prism ID requests go to the host with the app's name, and answers come from the host alone", async () => {
  const space = await source("space.mjs");
  assert.match(space, /if \(prism\) servePrism\(view, await hostedName\(owner\), embedded \? \(op, fields\) => askHost\(op, \{ \.\.\.fields, title: state\.app\?\.name \?\? "" \}\) : askOwnFrame\)/);
  assert.match(space, /if \(op === "details"\) return frame\.detailsFor\(app, state\.app\?\.name \?\? "", keys, why\);/, "the app's name is the holospace's to say");
  assert.match(space, /const prism = embedded \|\| \(await framed, !!state\.frame\?\.shown\);/, "not embedded, the page's own frame offers it once shown");
  assert.match(space, /viewDocument\(.*\{ local, prism, errors: viewErrors \}\)/);
  assert.match(space, /event\.source !== window\.parent[^\n]*!\("ok" in event\.data\)/, "a reply is taken from the framing window only");
});

test("the page is one module, and opening an app waits for no service worker", async () => {
  const html = await source("space.html");
  assert.match(html, /<script type="module" src="\.\/space-start\.mjs"><\/script>/, "space.html starts from space-start.mjs, a file: its policy runs no inline script");
  const start = await source("space-start.mjs");
  assert.match(start, /import\("\.\/space\.bundle\.mjs"\)\.catch\(/, "which loads the page's bundle");
  assert.match(start, /import\("\.\/space\.mjs"\)/, "and a checkout without it the page's modules");
  const space = await source("space.mjs");
  assert.doesNotMatch(space, /await navigator\.serviceWorker/, "nothing before the app waits for the worker");
  // Nor does the IDE: it is framed from its own site, whose worker serves it, and is handed nothing of this page.
  assert.doesNotMatch(space, /await worker;/, "the IDE waits for no worker of this page");
  assert.doesNotMatch(space, /holospaceHost\s*=/, "nothing of this page is handed to the IDE's frame");
  assert.match(space, /serveIde\(\{/, "the IDE is served over its channel");
  assert.match(await source("bundle.mjs"), /\["space\.mjs", "space\.bundle\.mjs"\]/);
});
