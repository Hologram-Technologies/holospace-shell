// Writes precache.json: every file the shell serves, and a version that is
// the SHA-256 of their paths and bytes. Run after any change: `npm run precache`.
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";

const root = fileURLToPath(new URL("./", import.meta.url));
// What the page loads. The worker and everything it imports are one file, worker.bundle.mjs (bundle.mjs);
// the page's own modules and the machine's worker are few and stay as they are.
const ROOT_FILES = ["index.html", "shell.css", "shell.mjs", "worker.bundle.mjs", "view.mjs", "workspace.mjs", "machine-worker.mjs"];
const TREES = ["kernels"];

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(relative(root, path).split("\\").join("/"));
  }
  return out;
}

export async function precache() {
  const files = [...ROOT_FILES, ...(await Promise.all(TREES.map((tree) => walk(join(root, tree))))).flat()].sort();
  const hash = createHash("sha256");
  for (const file of files) hash.update(file).update("\0").update(await readFile(join(root, file))).update("\0");
  // "./" is the page under the name a visitor navigates to.
  return { version: hash.digest("hex").slice(0, 16), files: ["./", ...files.filter((f) => f !== "index.html").map((f) => `./${f}`)] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const manifest = await precache();
  await writeFile(join(root, "precache.json"), JSON.stringify(manifest, null, 1) + "\n");
  console.log(`precache.json: ${manifest.files.length} files, version ${manifest.version}`);
}
