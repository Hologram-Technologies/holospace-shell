// Writes precache.json: every file the shell serves, and a version that is
// the SHA-256 of their paths and bytes. Run after any change: `npm run precache`.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";

const root = fileURLToPath(new URL("./", import.meta.url));
// What the page loads. The worker and everything it imports are one file, worker.bundle.mjs (bundle.mjs);
// the page's own modules and the machine's worker are few and stay as they are.
// view.html is the page a View is mounted in (view.mjs, mountView); trusted-types.mjs the pages' Trusted Types policy.
const ROOT_FILES = ["index.html", "shell.css", "shell.mjs", "worker-start.mjs", "backing.mjs", "worker.bundle.mjs", "view.mjs", "view.html", "trusted-types.mjs", "workspace.mjs", "machine-worker.mjs", "machine-pieces.mjs", "machine-net.mjs", "machine-v64-worker.mjs"];
const TREES = ["kernels", "vendor/xterm"];
// The page that opens one app in its own holospace (space.html). It imports the library as its own
// modules, not as the bundle, so every module it can reach is listed: a module the page loads before
// the worker controls it would otherwise never be kept, and the page itself is a navigation, which is
// answered only from a whole release. The store's worker is started by address, so it is named here.
const HOST_PAGE = ["space.html", "space-start.mjs", "space.bundle.mjs", "space.mjs", "view.html", "store-worker.bundle.mjs", "session-worker.bundle.mjs"];
const HOST_ENTRIES = ["space.mjs"];
// What runs a program (the WASI host's worker and jco) and the terminal (terminal.mjs and xterm): loaded only when
// first used, so a first visit keeps none of it. They are listed apart, under `later`, with their sums: a release does
// not fetch them, keeps each as it is first asked, and takes from a held release each whose bytes it already has, so a
// browser that has run a program can run it offline after a deploy too.
const LATER = ["wasi-worker.bundle.mjs", "wasi-jco.bundle.mjs", "wasi/jco", "terminal.mjs", "terminal/xterm"];
// The frame the page shows (frame/build.mjs): its pointer and modules, fetched by address, so named here. Its
// immersive photos are fetched only when that theme is chosen, and are not kept ahead.
const FRAME = "frame/published";

/** Every module reachable from `entries` by an import of a relative address written out as text, static or dynamic. A file the site does not have (prism-code's Node-only parts) is left out. */
async function closure(entries) {
  const seen = new Set();
  const visit = async (file) => {
    if (seen.has(file) || !existsSync(file)) return;
    seen.add(file);
    const text = await readFile(file, "utf8");
    const named = [...text.matchAll(/\bfrom\s*['"](\.[^'"]+)['"]/g), ...text.matchAll(/(?:^|\n)\s*import\s*['"](\.[^'"]+)['"]/g), ...text.matchAll(/\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g)];
    for (const match of named) await visit(resolve(dirname(file), match[1]));
  };
  for (const entry of entries) await visit(join(root, entry));
  return [...seen].map((file) => relative(root, file).split("\\").join("/"));
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(relative(root, path).split("\\").join("/"));
  }
  return out;
}

/** The paths kept, sorted. It reads no generated file, so it answers before the bundles are built. */
export async function listed() {
  const frame = existsSync(join(root, FRAME)) ? (await walk(join(root, FRAME))).filter((file) => !file.startsWith(`${FRAME}/backdrops/`)) : [];
  return [...new Set([...ROOT_FILES, ...HOST_PAGE, ...(await closure(HOST_ENTRIES)), ...frame, ...(await Promise.all(TREES.map((tree) => walk(join(root, tree))))).flat()])].sort();
}

/** The paths kept when first used (LATER), sorted: those the site has (the bundles are made by bundle.mjs). */
export async function later() {
  const out = [];
  for (const path of LATER) {
    const at = join(root, path);
    if (!existsSync(at)) continue;
    if (path.includes(".")) out.push(path);
    else out.push(...(await walk(at)).filter((file) => !/\/LICENSE[^/]*$/.test(file)));
  }
  return [...new Set(out)].sort();
}

export async function precache() {
  const listedFiles = await listed();
  const laterFiles = (await later()).filter((file) => !listedFiles.includes(file));
  const files = [...listedFiles, ...laterFiles];
  const hash = createHash("sha256");
  // The SHA-256 of each file, by the name it is kept under: a later release copies from a held one
  // every file whose bytes have not changed, and fetches only the rest.
  const sums = {};
  // "./" is the page under the name a visitor navigates to.
  const name = (file) => (file === "index.html" ? "./" : `./${file}`);
  for (const file of files) {
    const bytes = await readFile(join(root, file));
    hash.update(file).update("\0").update(bytes).update("\0");
    sums[name(file)] = createHash("sha256").update(bytes).digest("hex");
  }
  return { version: hash.digest("hex").slice(0, 16), files: ["./", ...listedFiles.filter((f) => f !== "index.html").map((f) => `./${f}`)], later: laterFiles.map((f) => `./${f}`), sums };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const manifest = await precache();
  await writeFile(join(root, "precache.json"), JSON.stringify(manifest, null, 1) + "\n");
  console.log(`precache.json: ${manifest.files.length} files, version ${manifest.version}`);
}
