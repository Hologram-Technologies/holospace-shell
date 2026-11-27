// The terminal's xterm.js: pinned by version, by the registry's integrity and by each file's BLAKE3 label, and kept out
// of a first visit: no page's bundle and no precache list holds it or terminal.mjs, which load it on first open.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { labelOf } from "../store.mjs";
import { listed } from "../precache.mjs";
import { fetchXterm } from "../terminal/fetch-xterm.mjs";
import { XTERM } from "../terminal/xterm-pin.mjs";

test("xterm's files are the pinned ones: an exact version, each file held to its label", async (t) => {
  assert.deepEqual(XTERM.packages.map((pin) => `${pin.package}@${pin.version}`), ["@xterm/xterm@6.0.0", "@xterm/addon-fit@0.11.0"]);
  for (const pin of XTERM.packages) assert.match(pin.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  await fetchXterm();
  let raw = 0;
  let gzip = 0;
  for (const [name, { blake3, size }] of Object.entries(XTERM.files)) {
    const bytes = new Uint8Array(await readFile(new URL(`../terminal/xterm/${name}`, import.meta.url)));
    assert.deepEqual([labelOf(bytes), bytes.length], [blake3, size], name);
    if (!name.startsWith("LICENSE")) { raw += bytes.length; gzip += gzipSync(bytes, { level: 9 }).length; }
  }
  t.diagnostic(`xterm ${XTERM.packages[0].version} with its fit addon and stylesheet: ${raw} bytes, ${gzip} gzipped`);
});

test("neither xterm nor the terminal's module is in what a first visit loads or the release keeps ahead", async () => {
  const kept = await listed();
  assert.deepEqual(kept.filter((path) => path.startsWith("terminal")), []);
  for (const bundle of ["space.bundle.mjs", "holospace.bundle.mjs"]) {
    const at = new URL(`../${bundle}`, import.meta.url);
    if (!existsSync(at)) continue; // made by bundle.mjs, which npm test does not run
    const text = await readFile(at, "utf8");
    assert.equal(/xterm|FitAddon/.test(text), false, `${bundle} holds none of xterm`);
  }
  // The pages import the terminal by an address they compute, so no bundler or precache list follows it.
  for (const page of ["space.mjs", "shell.mjs"]) assert.match(await readFile(new URL(`../${page}`, import.meta.url), "utf8"), /import\(\/\* @vite-ignore \*\/ new URL\("\.\/terminal\.mjs", import\.meta\.url\)\.href\)/, page);
});
