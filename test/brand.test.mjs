// The shell's colours are the brand kit's tokens: every token shell.css sets has the value the kit's
// generated file gives it, in paper (the kit's :root) and in warm dark (the kit's .dark).
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const text = (path) => readFile(new URL(path, new URL("../", import.meta.url)), "utf8");
const tokens = (block) => new Map([...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
// Tokens that are colours in the kit. Fonts are the kit's names with system fallbacks added; the terminal's two are the kit's dark ground and text.
const COLOURS = ["--background", "--foreground", "--card", "--muted", "--muted-foreground", "--brand", "--destructive", "--destructive-subtle", "--destructive-border", "--success", "--border", "--input", "--ring", "--accent-pressed",
  "--popover", "--popover-foreground", "--primary", "--primary-foreground", "--primary-hover", "--secondary", "--secondary-foreground", "--accent", "--accent-foreground", "--sidebar", "--border-strong", "--shadow-overlay"];

test("shell.css sets the brand kit's colours, in light and in dark", async () => {
  const kit = await text("brand/hologram-warm.css");
  const [paper, dark] = [tokens(kit.slice(kit.indexOf(":root {"), kit.indexOf(".dark {"))), tokens(kit.slice(kit.indexOf(".dark {")))];
  const css = await text("shell.css");
  const at = css.indexOf("@media (prefers-color-scheme: dark)");
  const [light, night] = [tokens(css.slice(css.indexOf(":root {"), at)), tokens(css.slice(at, css.indexOf("* { box-sizing")))];
  for (const name of COLOURS) {
    assert.equal(light.get(name), paper.get(name), `${name} in light`);
    assert.equal(night.get(name), dark.get(name), `${name} in dark`);
  }
  assert.equal(light.get("--radius"), paper.get("--radius"));
  assert.equal(light.get("--tracking-display"), paper.get("--tracking-display"));
  assert.deepEqual([light.get("--term-background"), light.get("--term-foreground")], [dark.get("--background"), dark.get("--foreground")]);
  // The kit's font names come first; a system font follows each, since no font file is shipped.
  assert.match(light.get("--font-sans"), /^Geist, Inter, .*sans-serif$/);
  assert.match(light.get("--font-display"), /^Archivo, Geist, .*sans-serif$/);
  assert.match(light.get("--font-mono"), /^"Geist Mono", "JetBrains Mono", .*monospace$/);
});

test("under the frame the same tokens follow the frame's mark, not the system", async () => {
  const kit = await text("brand/hologram-warm.css");
  const [paper, dark] = [tokens(kit.slice(kit.indexOf(":root {"), kit.indexOf(".dark {"))), tokens(kit.slice(kit.indexOf(".dark {")))];
  const css = await text("shell.css");
  const block = (selector) => { const at = css.indexOf(`${selector} {`); assert.ok(at > 0, selector); return css.slice(at, css.indexOf("}", at)); };
  const [light, night] = [block("html.framed:not(.dark)"), block("html.framed.dark")];
  assert.match(light, /color-scheme: light;/);
  assert.match(night, /color-scheme: dark;/);
  for (const name of COLOURS) {
    assert.equal(tokens(light).get(name), paper.get(name), `${name} in light, framed`);
    assert.equal(tokens(night).get(name), dark.get(name), `${name} in dark, framed`);
  }
});

// The frame draws its bar, panels and the address bar's suggestions with the kit's tokens and expects the page to set
// them: a token it uses with no fallback that nothing sets leaves that surface without a background, and the app
// shows through it. A token the frame's script sets is always used with a fallback, so it is not asked for here.
test("every token the frame uses without a fallback is set, by the frame or by shell.css, in light and in dark", async () => {
  const frame = (await text("frame/source/frame/frame.css")) + (await text("frame/source/frame/panels.css"));
  const needed = new Set([...frame.matchAll(/var\((--[a-z0-9-]+)\s*\)/g)].map(([, name]) => name));
  const ownTokens = new Set([...frame.matchAll(/(--[a-z0-9-]+)\s*:/g)].map(([, name]) => name));
  const css = await text("shell.css");
  const at = css.indexOf("@media (prefers-color-scheme: dark)");
  const light = tokens(css.slice(css.indexOf(":root {"), at));
  const block = (selector) => { const start = css.indexOf(`${selector} {`); return tokens(css.slice(start, css.indexOf("}", start))); };
  const modes = { dark: tokens(css.slice(at, css.indexOf("html.framed"))), "framed light": block("html.framed:not(.dark)"), "framed dark": block("html.framed.dark") };
  const unset = [...needed].filter((name) => !ownTokens.has(name) && !light.has(name)).sort();
  assert.deepEqual(unset, [], "tokens the frame uses that the page never sets");
  // A colour the light root sets is set again in every mode, so no mode falls back to the light value.
  for (const name of COLOURS) for (const [mode, set] of Object.entries(modes)) assert.ok(set.has(name), `${name} in ${mode}`);
});

test("no colour is written outside the tokens, and nothing is fetched for the look", async () => {
  const css = await text("shell.css");
  const rules = css.slice(css.indexOf("* { box-sizing"));
  assert.deepEqual(rules.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], [], "a colour written in a rule, not as a token");
  assert.equal(/url\(|@import|@font-face/.test(css), false);
  for (const page of ["index.html", "space.html"]) assert.equal(/currentColor|#[0-9a-fA-F]{6}/.test((await text(page)).match(/<style>[\s\S]*?<\/style>/)?.[0] ?? ""), false, `${page} writes a colour of its own`);
});

test("the kit's red is never the colour of text: on paper it is 4.29 to 1, under what body text needs", async () => {
  const css = await text("shell.css");
  const rules = css.slice(css.indexOf("* { box-sizing"));
  assert.equal(/[^-]color:\s*var\(--destructive\)/.test(rules), false);
  // WCAG contrast of the pairs the pages do use for a failure, in both modes.
  const channel = (value) => { const c = value / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const luminance = (hex) => { const n = parseInt(hex.slice(1, 7), 16); return 0.2126 * channel(n >> 16) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255); };
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  assert.ok(contrast("#302b28", "#fcdbdd") >= 7, "foreground on destructive-subtle, light");
  assert.ok(contrast("#f6f5f4", "#3e2626") >= 7, "foreground on destructive-subtle, dark");
  assert.ok(contrast("#e7000b", "#f3f3ee") < 4.5, "the reason: the kit's red on paper");
  assert.ok(contrast("#1f7a4d", "#f3f3ee") >= 4.5 && contrast("#6b6660", "#f3f3ee") >= 4.5, "success and muted text on paper");
});
