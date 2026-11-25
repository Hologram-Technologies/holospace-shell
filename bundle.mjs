// Writes worker.bundle.mjs, the shell worker and everything it imports as one file;
// holospace.bundle.mjs, the library (holospace.mjs), and store-worker.bundle.mjs, the worker the
// library's store starts on a page, the same way; and library.json, which names every file another
// site needs to carry the library, each by its BLAKE3 label, so that site can hold them to it.
// A returning visit loads one module instead of about thirty, which is most of what a start costs.
// The bundle is made from the files in this repository and is not kept in it; what it leaves out are
// the parts of prism-code that only run under Node, which the worker never reaches.
// Usage: node bundle.mjs   (needs npx; esbuild is pinned below)
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { labelOf } from "./store.mjs";

const ESBUILD = "esbuild@0.25.10";
const NODE_ONLY = ["node:*", "./node.mjs", "./images-namespace.mjs", "./check.mjs", "./attest.mjs", "./verify-closure.mjs"];
const root = fileURLToPath(new URL("./", import.meta.url));
// Two bundles: the shell page's worker, and the library another page imports in one request.
for (const [entry, out] of [["worker.mjs", "worker.bundle.mjs"], ["holospace.mjs", "holospace.bundle.mjs"], ["store-worker.mjs", "store-worker.bundle.mjs"], ["session-worker.mjs", "session-worker.bundle.mjs"]]) {
  execFileSync("npx", ["--yes", ESBUILD, entry, "--bundle", "--format=esm", "--target=es2022", `--outfile=${out}`, "--log-level=warning", ...NODE_ONLY.map((name) => `--external:${name}`)], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
}

/** The files a site copies to carry the library, in the folder it gives openHolospace as `base`. */
export const LIBRARY_FILES = ["holospace.bundle.mjs", "store-worker.bundle.mjs", "session-worker.bundle.mjs", "kernels/kernel.json", "kernels/holospace-kernel.holo"];
const git = (...args) => { try { return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim(); } catch { return null; } };
const files = [];
for (const path of LIBRARY_FILES) {
  const bytes = new Uint8Array(await readFile(new URL(path, import.meta.url)));
  files.push({ path, blake3: labelOf(bytes), size: bytes.length });
}
const library = {
  schema: "holospace/library/1",
  repository: "https://github.com/Hologram-Technologies/holospace-shell",
  // The commit the files were built from; `clean` is false when the tree held changes not in it.
  commit: git("rev-parse", "HEAD"),
  clean: git("status", "--porcelain") === "",
  entry: "holospace.bundle.mjs",
  // Where the library keeps bytes in the importing origin's storage, so another store there can keep clear.
  storage: { opfs: "holospace-store", cache: "holospace-store" },
  files,
};
await writeFile(new URL("library.json", import.meta.url), JSON.stringify(library, null, 1) + "\n");
console.log("worker.bundle.mjs, holospace.bundle.mjs, store-worker.bundle.mjs and library.json written");
