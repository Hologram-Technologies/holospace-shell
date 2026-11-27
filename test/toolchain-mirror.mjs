// The pinned toolchain's files for the tests, kept in test/.toolchain/kappa/<hex of each label>: fetched once from the
// pin's source by label, then read from disk. Nothing here is trusted: openToolchain holds every file to its label
// as it would the site's, so a file changed on disk is refused there. The template app's model (the IDE's starter,
// listed as edit/app/model/) is taken the same way, as a project's files.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { TOOLCHAIN } from "../toolchain-pin.mjs";
import { labelOf } from "../store.mjs";

export const MIRROR = new URL("./.toolchain/", import.meta.url);
const hexOf = (url) => /([0-9a-f]{64})$/.exec(String(url))?.[1] ?? null;

/** (url) -> bytes: a file of the pin's κ folder from the mirror, else from the source, kept in the mirror once it is its label. */
export async function mirrored(url) {
  const hex = hexOf(url);
  if (hex === null) throw Object.assign(new Error(`${url} names no label`), { code: "toolchain.fetch" });
  const file = new URL(`kappa/${hex}`, MIRROR);
  try { return new Uint8Array(await readFile(file)); } catch { /* not kept yet */ }
  const source = `${TOOLCHAIN.source}${TOOLCHAIN.store}${hex}`;
  const response = await fetch(source);
  if (!response.ok) throw Object.assign(new Error(`${source} answered ${response.status}`), { code: "toolchain.fetch" });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (labelOf(bytes) === `blake3:${hex}`) { await mkdir(new URL("kappa/", MIRROR), { recursive: true }); await writeFile(file, bytes); }
  return bytes;
}

/** The template app's model as a project's files, path -> bytes, from the pinned listing. */
export async function templateProject(listing) {
  const files = {};
  for (const [path, file] of Object.entries(listing)) {
    if (!path.startsWith("edit/app/model/")) continue;
    const bytes = await mirrored(file.kappa);
    if (labelOf(bytes) !== file.kappa) throw new Error(`${path} is not its label`);
    files[path.slice("edit/app/model/".length)] = bytes;
  }
  return files;
}

/** Every file a job takes, in the mirror: for a page that serves the mirror as the source. Gives its folder. */
export async function fillMirror(toolchain) {
  const listing = await toolchain.listing();
  await toolchain.job("check", []);
  await templateProject(listing);
  return fileURLToPath(MIRROR);
}
