// What the service worker keeps at install is what a page needs with no network. A navigation is
// answered only from that list, so a page missing from it does not open offline at all.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { listed } from "../precache.mjs";

const root = new URL("../", import.meta.url);
const text = (path) => readFile(new URL(path, root), "utf8");

test("the release kept at install holds both pages and every module the host page can reach", async () => {
  // The list alone: the version is a hash over the files and needs the bundles, which a test run may not have built.
  const files = ["./", ...(await listed()).filter((name) => name !== "index.html").map((name) => `./${name}`)];
  for (const needed of ["./", "./space.html", "./space.mjs", "./ide.mjs", "./holospace.mjs", "./store.mjs", "./store-worker.bundle.mjs", "./kernels/kernel.json", "./kernels/holospace-kernel.holo", "./vendor/prism-code/src/index.mjs", "./vendor/prism-code/src/browser.mjs", "./vendor/prism-code/src/blake3.mjs"]) assert.ok(files.includes(needed), `${needed} is not kept`);
  // Every relative import written in a kept module is itself kept, or is a file the site does not have.
  for (const file of files.filter((name) => name.endsWith(".mjs") && !name.includes(".bundle."))) {
    const source = await text(file);
    for (const match of source.matchAll(/\bfrom\s*['"](\.[^'"]+)['"]/g)) {
      const target = new URL(match[1], new URL(file, root));
      if (!existsSync(target)) continue;
      const name = `./${target.href.slice(root.href.length)}`;
      // The shell page's own modules are listed by hand and load its worker as one bundle.
      if (["./shell.mjs", "./machine-worker.mjs", "./view.mjs", "./workspace.mjs"].includes(file)) continue;
      assert.ok(files.includes(name), `${file} imports ${name}, which is not kept`);
    }
  }
});

test("every file the release lists is one the site build publishes: a listed file that is not there would stop the worker installing", async () => {
  // The list alone: the version is a hash over the files and needs the bundles, which a test run may not have built.
  const files = ["./", ...(await listed()).filter((name) => name !== "index.html").map((name) => `./${name}`)];
  const lines = (await text(".github/workflows/pages.yml")).split("\n");
  const line = lines.find((entry) => entry.includes("cp -r index.html"));
  // The frame is copied on a line of its own, into _site/frame/, so its paths keep their place.
  const frame = lines.find((entry) => entry.includes("cp -r frame/") && entry.trim().endsWith("_site/frame/"));
  // The page's settings are each copied by a line of their own when the repository has them: `cp ide.json _site/`.
  const settings = lines.map((entry) => /\bcp (\S+\.json) _site\/;/.exec(entry)?.[1]).filter(Boolean);
  const copied = [...line.split("cp -r ")[1].trim().split(/\s+/).slice(0, -1), ...(frame ? frame.split("cp -r ")[1].trim().split(/\s+/).slice(0, -1) : []), ...settings];
  for (const file of files.filter((name) => name !== "./").map((name) => name.slice(2))) assert.ok(copied.some((entry) => file === entry || file.startsWith(`${entry}/`)), `${file} is listed and not published`);
});
