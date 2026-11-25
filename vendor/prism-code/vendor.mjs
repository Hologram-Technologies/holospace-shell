// Re-vendors prism-code's reader: copies, byte for byte, the files a browser build of the published
// package keeps, starting from index.mjs, blake3.mjs and browser.mjs and following their imports.
// Usage: node vendor/prism-code/vendor.mjs <unpacked package directory>
//   npm pack prism-code@<version> && tar xzf prism-code-<version>.tgz   gives ./package
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const from = resolve(process.argv[2] ?? "package");
const source = join(from, "src");
const here = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
// What the package itself leaves out of a browser build.
const left = new Set(Object.entries(manifest.browser ?? {}).filter(([, kept]) => kept === false).map(([file]) => resolve(from, file)));
const seen = new Set();
function visit(file) {
  if (seen.has(file) || left.has(file)) return;
  if (!existsSync(file)) throw new Error(`${relative(source, file)} is imported and is not in the package`);
  seen.add(file);
  const text = readFileSync(file, "utf8");
  const named = [...text.matchAll(/\bfrom\s*['"](\.[^'"]+)['"]/g), ...text.matchAll(/(?:^|\n)\s*import\s*['"](\.[^'"]+)['"]/g)];
  for (const match of named) visit(resolve(dirname(file), match[1]));
}
// journey/: the proof record re-proved in a page (reprove), Lean's kernel opened from its pins (openKernelFrom, MODEL_KERNEL_FILES).
for (const entry of ["index.mjs", "blake3.mjs", "browser.mjs", "journey/proof-record.mjs", "journey/prove-core.mjs", "journey/model-kernel-pins.mjs"]) visit(join(source, entry));

rmSync(join(here, "src"), { recursive: true, force: true });
for (const file of [...seen].sort()) {
  const to = join(here, "src", relative(source, file));
  mkdirSync(dirname(to), { recursive: true });
  cpSync(file, to);
}
cpSync(join(from, "LICENSE"), join(here, "LICENSE"));
console.log(`prism-code@${manifest.version}: ${seen.size} files copied; left out: ${[...left].map((file) => relative(source, file)).join(", ")}`);
