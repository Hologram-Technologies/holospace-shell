// BLAKE3 and SHA-256 for the hot path: every label the store, the open path and a holo's reader take.
// The digests are the same functions as vendor/prism-code's own blake3.mjs and sha256.mjs, with the
// same exports; the bytes are hashed by a small WebAssembly module (hash/, built from BLAKE3's own
// crate with its wasm32 SIMD path and RustCrypto's sha2), several times faster than JavaScript.
//
// The module is held to its pin (hash/wasm.mjs names its BLAKE3 label) and to a known answer before it
// is used. Where it cannot be used, because WebAssembly or its SIMD is missing, the bytes are not
// the pinned ones, or the known answer differs, every digest is the JavaScript one, as before. Until it
// is ready (`ready`, a promise that never fails), the JavaScript one is used too: the answers are the
// same either way, only the time differs. `engine()` says which is in use.
//
// The library's bundles take this module in place of the vendored blake3.mjs and sha256.mjs (bundle.mjs),
// so a holo's reader hashes here too; the vendored files themselves are unchanged.
import { Blake3, blake3 as blake3Js, toHex } from "./vendor/prism-code/src/blake3.mjs";
import { sha256Hex, sha256HexSync as sha256HexSyncJs } from "./vendor/prism-code/src/sha256.mjs";
import { BASE64, LABEL, PROBE_BLAKE3, PROBE_LENGTH, PROBE_SHA256, SIZE } from "./hash/wasm.mjs";

export { Blake3, toHex, sha256Hex };

// Below this many bytes JavaScript answers as fast as a call into the module would.
const SMALL = 1024;
let wasm = null;

const bytesOf = (base64) => { const text = atob(base64); const out = new Uint8Array(text.length); for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i); return out; };
const isBytes = (value) => value instanceof Uint8Array;

/** One digest of `bytes` by the module: `prefix` is "b3" or "sha256". The input goes through its window in parts. */
function digestIn(prefix, bytes) {
  const e = wasm;
  e[`${prefix}_reset`]();
  for (let at = 0; at < bytes.length; at += e.size) {
    const part = bytes.subarray(at, Math.min(at + e.size, bytes.length));
    new Uint8Array(e.memory.buffer, e.at, part.length).set(part);
    e[`${prefix}_update`](part.length);
  }
  if (bytes.length === 0) e[`${prefix}_update`](0);
  return new Uint8Array(e.memory.buffer, e[`${prefix}_finish`](), 32).slice();
}

/** Starts the module once; settles with the engine in use, "wasm" or "js". */
export const ready = (async () => {
  try {
    if (typeof WebAssembly !== "object" || typeof atob !== "function") return "js";
    const code = bytesOf(BASE64);
    // The module runs only if it is the pinned one: checked with the JavaScript digest, before it compiles.
    if (code.length !== SIZE || `blake3:${toHex(blake3Js(code))}` !== LABEL) return "js";
    const { instance } = await WebAssembly.instantiate(code, {});
    const e = instance.exports;
    const candidate = { memory: e.memory, at: e.window(), size: e.window_size(), b3_reset: e.b3_reset, b3_update: e.b3_update, b3_finish: e.b3_finish, sha256_reset: e.sha256_reset, sha256_update: e.sha256_update, sha256_finish: e.sha256_finish };
    // The known answer (hash/build.mjs took it from the JavaScript digests). It also warms the module, so an
    // app is hashed by the engine's optimized code and not its first, quick compilation of it.
    const probe = new Uint8Array(PROBE_LENGTH);
    for (let i = 0; i < probe.length; i++) probe[i] = (i * 151 + 7) & 255;
    wasm = candidate;
    if (toHex(digestIn("b3", probe)) !== PROBE_BLAKE3 || toHex(digestIn("sha256", probe)) !== PROBE_SHA256) { wasm = null; return "js"; }
    return "wasm";
  } catch {
    wasm = null;
    return "js";
  }
})();

/** "wasm" once the module is in use, else "js". */
export const engine = () => (wasm === null ? "js" : "wasm");

/** BLAKE3 of `bytes`, `length` bytes (32 by default), as the vendored blake3() gives it. */
export function blake3(bytes, length = 32) {
  if (wasm === null || length !== 32 || !isBytes(bytes) || bytes.length < SMALL) return blake3Js(bytes, length);
  return digestIn("b3", bytes);
}

/** BLAKE3 of `bytes` as lowercase hex. */
export const blake3Hex = (bytes) => toHex(blake3(bytes));

/** A κ-label: `blake3:` and 64 lowercase hex digits. */
export const kappa = (bytes) => `blake3:${blake3Hex(bytes)}`;

/** SHA-256 of `bytes` as lowercase hex, synchronously, as the vendored sha256HexSync() gives it. */
export function sha256HexSync(bytes) {
  if (wasm === null || !isBytes(bytes) || bytes.length < SMALL) return sha256HexSyncJs(bytes);
  return toHex(digestIn("sha256", bytes));
}
