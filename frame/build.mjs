// Builds the frame every holospace shows: the template's own <prism-frame>, published by the template's
// own publish.mjs (frame/source/frame/publish.mjs), unchanged, from the sources in frame/source/.
//
//   node frame/build.mjs        writes frame/published/: current.json, <sha256>/prism-frame.mjs,
//                               <sha256>/prism-panels.mjs, <sha256>/prism-id.mjs and backdrops/
//
// The sources are UOR-Foundation/template's frame at the commit SOURCE.md names, byte for byte, except
// frame.mjs, which adds two attributes for a page that hosts apps (ide="here" and open) and draws each
// suggestion's mark from what the app is called, and frame.css, which styles that mark. Terser is the
// version the template pins, so the same sources always give the same bytes. The frame fetches its
// panels from where it is published: this site's frame/published/, or PRISM_FRAME_HOST for a test.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TERSER = "terser@5.51.2";
const source = fileURLToPath(new URL("./source/", import.meta.url));
const out = fileURLToPath(new URL("./published/", import.meta.url));
const host = process.env.PRISM_FRAME_HOST ?? "https://hologram-technologies.github.io/holospace-shell/frame/published/";

if (!existsSync(new URL("./source/node_modules/terser/package.json", import.meta.url))) {
  execFileSync("npm", ["install", "--no-save", "--no-package-lock", "--prefix", source, TERSER], { stdio: "inherit", shell: process.platform === "win32" });
}
// Only this build is published: an earlier one's modules are not left beside it.
rmSync(out, { recursive: true, force: true });
execFileSync(process.execPath, [fileURLToPath(new URL("./source/frame/publish.mjs", import.meta.url)), out, "cb45b67eb352879e914d54704f6b16ab0c317c98"], {
  stdio: "inherit",
  env: { ...process.env, PRISM_FRAME_HOST: host },
});
