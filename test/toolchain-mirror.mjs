// The pinned toolchain's files for the tests, kept in test/.toolchain/kappa/<hex of each label>: fetched once from the
// IDE's κ folder by label, then read from disk. What the shell keeps itself (toolchain/listing.json, toolchain/kappa/)
// is read where it is. Nothing here is trusted: openToolchain holds every file to its label as it would the site's,
// so a file changed on disk is refused there.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { TOOLCHAIN } from "../toolchain-pin.mjs";
import { labelOf } from "../store.mjs";

export const MIRROR = new URL("./.toolchain/", import.meta.url);
const hexOf = (url) => /([0-9a-f]{64})$/.exec(String(url))?.[1] ?? null;

/** (url) -> bytes: a file beside the shell as it is; a file of the κ folder from the mirror, else from the source, kept once it is its label. */
export async function mirrored(url) {
  if (String(url).startsWith("file:")) return new Uint8Array(await readFile(new URL(String(url))));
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

/** Every file a job takes, in the mirror: for a page that serves the mirror as the source. Gives its folder. */
export async function fillMirror(toolchain) {
  await toolchain.job("check", { project: { files: [], model: "" } });
  await toolchain.template();
  return fileURLToPath(MIRROR);
}
