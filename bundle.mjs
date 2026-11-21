// Writes worker.bundle.mjs: the shell worker and everything it imports, as one file.
// A returning visit loads one module instead of about thirty, which is most of what a start costs.
// The bundle is made from the files in this repository and is not kept in it; what it leaves out are
// the parts of prism-code that only run under Node, which the worker never reaches.
// Usage: node bundle.mjs   (needs npx; esbuild is pinned below)
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ESBUILD = "esbuild@0.25.10";
const NODE_ONLY = ["node:*", "./node.mjs", "./images-namespace.mjs", "./check.mjs", "./attest.mjs", "./verify-closure.mjs"];
const root = fileURLToPath(new URL("./", import.meta.url));
execFileSync("npx", ["--yes", ESBUILD, "worker.mjs", "--bundle", "--format=esm", "--target=es2022", "--outfile=worker.bundle.mjs", "--log-level=warning", ...NODE_ONLY.map((name) => `--external:${name}`)], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
console.log("worker.bundle.mjs written");
