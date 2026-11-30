// Fetches the pinned jco files (wasi/jco-pin.mjs) into wasi/jco/: the package's tarball from the npm registry,
// held to the registry's SHA-512 integrity, and from it the five files the host uses, each held to its BLAKE3
// label. Files already there with their labels are kept, so a second run fetches nothing.
// Usage: node wasi/fetch-jco.mjs
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { blake3Hex } from "../hash.mjs";
import { JCO } from "./jco-pin.mjs";

const here = new URL("./jco/", import.meta.url);
const labelOf = (bytes) => `blake3:${blake3Hex(bytes)}`;
const held = async (name) => { try { return labelOf(new Uint8Array(await readFile(new URL(name, here)))) === JCO.files[name].blake3; } catch { return false; } };

/** The files of a tar archive, as Map(path -> bytes). Regular files only. */
export function untar(bytes) {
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

export async function fetchJco() {
  const names = Object.keys(JCO.files);
  if ((await Promise.all(names.map(held))).every(Boolean)) return fileURLToPath(here);
  const response = await fetch(JCO.tarball);
  if (!response.ok) throw new Error(`${JCO.tarball} answered ${response.status}`);
  const tarball = new Uint8Array(await response.arrayBuffer());
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  if (integrity !== JCO.integrity) throw new Error(`${JCO.tarball} is ${integrity}, not the pinned ${JCO.integrity}`);
  const files = untar(gunzipSync(tarball));
  await mkdir(here, { recursive: true });
  for (const name of names) {
    const bytes = files.get(`package/vendor/${name}`);
    if (!bytes) throw new Error(`${JCO.package}@${JCO.version} has no vendor/${name}`);
    if (labelOf(bytes) !== JCO.files[name].blake3) throw new Error(`vendor/${name} is ${labelOf(bytes)}, not the pinned ${JCO.files[name].blake3}`);
    // Written whole under another name, then renamed into place: test files run in parallel processes, and one may
    // read a file while another is writing it.
    const part = new URL(`${name}.${process.pid}.part`, here);
    await writeFile(part, bytes);
    await rename(part, new URL(name, here));
  }
  return fileURLToPath(here);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(`jco ${JCO.version} in ${await fetchJco()}`);
