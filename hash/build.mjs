// Builds hash/hash.wasm from hash/src/lib.rs (BLAKE3's own crate with its wasm32 SIMD path, and
// RustCrypto's sha2), and writes hash/wasm.mjs, the same bytes as base64 with their BLAKE3 label, which
// hash.mjs imports so the library stays one file. The crates are pinned in Cargo.toml and Cargo.lock.
// Usage: node hash/build.mjs   (needs cargo and the wasm32-unknown-unknown target)
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { blake3Hex } from "../vendor/prism-code/src/blake3.mjs";
import { sha256HexSync } from "../vendor/prism-code/src/sha256.mjs";

const here = fileURLToPath(new URL("./", import.meta.url));
const run = (command, args, env = {}) => execFileSync(command, args, { cwd: here, encoding: "utf8", env: { ...process.env, ...env } }).trim();
run("cargo", ["build", "--release", "--locked", "--target", "wasm32-unknown-unknown"], { RUSTFLAGS: "-C target-feature=+simd128" });
const wasm = new Uint8Array(await readFile(new URL("./target/wasm32-unknown-unknown/release/holospace_hash.wasm", import.meta.url)));
const label = `blake3:${blake3Hex(wasm)}`;
await writeFile(new URL("./hash.wasm", import.meta.url), wasm);
const rustc = run("rustc", ["--version"]);
// The known answer hash.mjs checks the module against before using it, from the JavaScript digests: a
// pattern of 64 KiB and an odd tail. Hashing it also warms the module (enough for the engine to optimize it), so the code
// that hashes an app is the engine's optimized code, not its first, quick compilation.
const PROBE_LENGTH = (1 << 16) + 1031;
const probe = new Uint8Array(PROBE_LENGTH);
for (let i = 0; i < probe.length; i++) probe[i] = (i * 151 + 7) & 255;
await writeFile(new URL("./wasm.mjs", import.meta.url), [
  "// Written by hash/build.mjs from hash/src/lib.rs; do not edit. The bytes of hash/hash.wasm, as base64.",
  `// Built with ${rustc}, RUSTFLAGS="-C target-feature=+simd128", cargo build --release --locked --target wasm32-unknown-unknown.`,
  `export const LABEL = ${JSON.stringify(label)};`,
  `export const SIZE = ${wasm.length};`,
  "// The known answer: the BLAKE3 and SHA-256 of PROBE_LENGTH bytes, byte i being (i * 151 + 7) & 255.",
  `export const PROBE_LENGTH = ${PROBE_LENGTH};`,
  `export const PROBE_BLAKE3 = ${JSON.stringify(blake3Hex(probe))};`,
  `export const PROBE_SHA256 = ${JSON.stringify(sha256HexSync(probe))};`,
  `export const BASE64 = ${JSON.stringify(Buffer.from(wasm).toString("base64"))};`,
  "",
].join("\n"));
console.log(`hash/hash.wasm and hash/wasm.mjs written: ${wasm.length} bytes, ${label}`);
