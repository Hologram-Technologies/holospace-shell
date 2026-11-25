// The frame every holospace shows is the template's, byte for byte, except the one file this repository changes
// (frame.mjs, two attributes for a page that hosts apps). frame/source.json names each file by its template blob.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { opensAt } from "../frame/mount.mjs";

const at = (path) => new URL(`../frame/${path}`, import.meta.url);
const source = JSON.parse(await readFile(at("source.json"), "utf8"));
const blob = (bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

test("every frame source is the template's file at the commit named, or a change this repository records", async () => {
  assert.equal(source.repository, "UOR-Foundation/template");
  assert.match(source.commit, /^[0-9a-f]{40}$/);
  for (const [path, id] of Object.entries(source.files)) {
    const bytes = await readFile(at(`source/${path}`));
    if (path in source.changed) assert.equal(createHash("sha256").update(bytes).digest("hex"), source.changed[path], `${path} is not the change recorded`);
    else assert.equal(blob(bytes), id, `${path} is not the template's`);
  }
  assert.deepEqual(Object.keys(source.changed), ["frame/frame.css", "frame/frame.mjs"], "frame.css and frame.mjs are the only files changed");
});

test("the change to frame.mjs adds the host's two attributes and keeps the frame's own behaviour without them", async () => {
  const text = await readFile(at("source/frame/frame.mjs"), "utf8");
  assert.match(text, /"ide", "open", "verdict"/, "open is observed");
  assert.match(text, /get\("ide"\) === "here" \? "#"/, 'ide="here" shows the control');
  assert.match(text, /new CustomEvent\("prism-ide"/, 'ide="here" fires prism-ide instead of following a link');
  assert.match(text, /if \(!open \|\| [^\n]*\) return app\.live;/, "without open, an app opens at its live page, as before");
  assert.match(text, /\/\^https:\\\/\\\/\/\.test\(get\("ide"\) \?\? ""\) \? get\("ide"\) : ""/, "any other ide is still an https address or nothing");
  // Home is Prism Foundry's mark: a prism of three faces, drawn as vectors in the bar's colour, sharp at any size.
  assert.match(text, /<a id="home"[^>]*aria-label="Prism: home"[^>]*><svg class="mark fill" viewBox="0 0 100 100"[^>]*><path d="M50 8 L50 60 L8 86 Z"\/><path d="M50 8 L92 86 L50 60 Z" fill-opacity="0\.6"\/><path d="M8 86 L50 60 L92 86 Z" fill-opacity="0\.3"\/><\/svg><\/a>/);
  // The mark always leads to Prism Foundry; no attribute changes it. The address bar still resolves at home.
  assert.match(text, /<a id="home"[^>]*href="\$\{FOUNDRY\}"/, "the mark leads to Prism Foundry");
  assert.match(text, /const FOUNDRY = "https:\/\/uor-foundation\.github\.io\/foundry\/";/, "Foundry is the mark's one address");
  assert.doesNotMatch(text, /get\("store"\)/, "no page can point the mark elsewhere");
  assert.match(text, /<form id="address"[^>]*action="\$\{e\.home\}"/, "the address bar resolves at home");
});

test("a suggestion's mark is drawn for the app it names, never the host's icon a live page serves", async () => {
  const text = await readFile(at("source/frame/frame.mjs"), "utf8");
  const css = await readFile(at("source/frame/frame.css"), "utf8");
  assert.doesNotMatch(text, /icons\/icon-192\.png"/, "a live page's icons/icon-192.png is never guessed");
  const template = new RegExp(/const TEMPLATE_ICON = \/(.+)\/;/.exec(text)?.[1] ?? "$^");
  assert.ok(template.test(new URL("https://humuhumu33.github.io/prism-luhn/icons/icon-192.png").pathname), "an entry naming the template's icon gets its mark");
  assert.ok(!template.test(new URL("https://example.org/app/brand/mark.svg").pathname), "an entry naming a picture of its own keeps it");
  assert.match(text, /const selfIcon = "";/, "the page's favicon is the holospace's, not this app's");
  const rules = [...text.matchAll(/\[\/([^/]+)\/, '/g)].map(([, words]) => new RegExp(words));
  const glyphOf = (name) => rules.findIndex((words) => words.test(name.toLowerCase()));
  // The apps the index lists today each get a glyph of their own, and two apps of different kinds never share one.
  const named = ["Chess", "Legal chess", "Leap year", "Luhn check", "UOR Foundation community decision", "Calculator"].map(glyphOf);
  assert.ok(named.every((at) => at >= 0), "every listed app is drawn");
  assert.equal(named[0], named[1], "both chess apps are chess");
  assert.equal(new Set(named.slice(1)).size, 5, "each other kind of app has its own glyph");
  assert.equal(glyphOf("Zq"), -1, "an app no rule names gets its initials");
  assert.match(css, /\.opt-icon \.opt-mark \{/, "the mark is styled where the frame's own sheet can outrank the panels'");
});

test("another app opens at the shell's own origin, by SHA-256 and where it is published", () => {
  assert.equal(opensAt("https://shell.example/space.html?open=11#app=blake3:00", null), "https://shell.example/space.html?open={sha256}#app=sha256:{sha256}&holo={holo}");
  const base32 = "a".repeat(52);
  assert.equal(opensAt(`https://${base32}.holo.example/space.html#app=blake3:00`, "holo.example"), "https://holo.example/space.html?open={sha256}#app=sha256:{sha256}&holo={holo}", "never this holospace's origin");
});

test("the IDE control is shown at every width: on a phone, full screen gives up its place instead", async () => {
  const css = await readFile(at("source/frame/frame.css"), "utf8");
  const phone = /@media \(max-width: 599px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  assert.match(phone, /#github, #fullscreen, \.address \.sep \{ display: none; \}/);
  assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /#ide[^{]*\{[^}]*display:\s*none/, "nothing hides the IDE control");
});
