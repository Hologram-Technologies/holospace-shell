// Fetches the pinned xterm.js files (terminal/xterm-pin.mjs) into terminal/xterm/: each package's tarball from the
// npm registry, held to the registry's SHA-512 integrity, and from it the files the terminal uses, each held to its
// BLAKE3 label. Files already there with their labels are kept, so a second run fetches nothing.
// Usage: node terminal/fetch-xterm.mjs
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { blake3Hex } from "../hash.mjs";
import { XTERM } from "./xterm-pin.mjs";

const here = new URL("./xterm/", import.meta.url);
const labelOf = (bytes) => `blake3:${blake3Hex(bytes)}`;
const held = async (name) => { try { return labelOf(new Uint8Array(await readFile(new URL(name, here)))) === XTERM.files[name].blake3; } catch { return false; } };

/** The regular files of a tar archive, as Map(path -> bytes). */
function untar(bytes) {
  const files = new Map();
  const text = (from, length) => new TextDecoder().decode(bytes.subarray(from, from + length)).replace(/\0.*$/s, "");
  for (let at = 0; at + 512 <= bytes.length;) {
    const name = text(at, 100);
    if (name === "") break;
    const size = parseInt(text(at + 124, 12).trim() || "0", 8);
    const type = text(at + 156, 1);
    const prefix = text(at + 345, 155);
    if (type === "0" || type === "") files.set(prefix ? `${prefix}/${name}` : name, bytes.slice(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

export async function fetchXterm() {
  if ((await Promise.all(Object.keys(XTERM.files).map(held))).every(Boolean)) return fileURLToPath(here);
  await mkdir(here, { recursive: true });
  for (const pin of XTERM.packages) {
    const response = await fetch(pin.tarball);
    if (!response.ok) throw new Error(`${pin.tarball} answered ${response.status}`);
    const tarball = new Uint8Array(await response.arrayBuffer());
    const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
    if (integrity !== pin.integrity) throw new Error(`${pin.tarball} is ${integrity}, not the pinned ${pin.integrity}`);
    const files = untar(gunzipSync(tarball));
    for (const [from, name] of Object.entries(pin.files)) {
      const bytes = files.get(`package/${from}`);
      if (!bytes) throw new Error(`${pin.package}@${pin.version} has no ${from}`);
      if (labelOf(bytes) !== XTERM.files[name].blake3) throw new Error(`${pin.package}'s ${from} is ${labelOf(bytes)}, not the pinned ${XTERM.files[name].blake3}`);
      await writeFile(new URL(name, here), bytes);
    }
  }
  return fileURLToPath(here);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(`xterm ${XTERM.packages[0].version} in ${await fetchXterm()}`);
