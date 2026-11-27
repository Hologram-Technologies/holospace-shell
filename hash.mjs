// BLAKE3 and SHA-256 for the hot path: every label the store, the open path and a holo's reader take.
// The digests are the same functions as vendor/prism-code's own blake3.mjs and sha256.mjs, with the
// same exports; the bytes are hashed by a small WebAssembly module (hash/, built from BLAKE3's own
// crate with its wasm32 SIMD path and RustCrypto's sha2), several times faster than JavaScript.
//
// The module is held to its pin (hash/wasm.mjs names its BLAKE3 label) and to a known answer before it
// is used. Where it cannot be used, because WebAssembly or its SIMD is missing, the bytes are not
// the pinned ones, or the known answer differs, every digest is the JavaScript one, as before. Until it
// is ready (`ready`, a promise that never fails), the JavaScript one is used too: the answers are the
// same either way, only the time differs.
//
// Which is faster depends on the engine: in Firefox the JavaScript BLAKE3 is faster than the module's.
// So the engine is chosen by its family at once, and a second later BLAKE3 is timed both ways on the module's
// probe and the faster takes the digests from then on (`engines()`; `engine()` names BLAKE3's).
//
// The library's bundles take this module in place of the vendored blake3.mjs and sha256.mjs (bundle.mjs),
// so a holo's reader hashes here too; the vendored files themselves are unchanged.
import { Blake3, blake3 as blake3Js, blake3Extended as blake3ExtendedJs, toHex } from "./vendor/prism-code/src/blake3.mjs";
import { sha256Hex, sha256HexSync as sha256HexSyncJs } from "./vendor/prism-code/src/sha256.mjs";
import { BASE64, LABEL, PROBE_BLAKE3, PROBE_LENGTH, PROBE_SHA256, SIZE } from "./hash/wasm.mjs";

export { Blake3, toHex, sha256Hex };

// Below this many bytes JavaScript answers as fast as a call into the module would.
const SMALL = 1024;
let wasm = null;
// The engine each digest takes once the module is ready: "wasm" or "js".
const chosen = { blake3: "js", sha256: "js" };
// The first choice, by the engine's family (below): SpiderMonkey, the one with InternalError, takes JavaScript's.
const FIRST = typeof globalThis.InternalError === "function" ? "js" : "wasm";
// Set by chooseEngines: the timing does not change a choice made by hand.
let pinned = false;

const bytesOf = (base64) => { const text = atob(base64); const out = new Uint8Array(text.length); for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i); return out; };
const isBytes = (value) => value instanceof Uint8Array;

/** One digest of `bytes` by the module: `prefix` is "b3" or "sha256". The input goes through its window in parts. */
function digestIn(prefix, bytes) {
  wasm[`${prefix}_reset`]();
  return feed(prefix, bytes);
}

/** `bytes` read on into the module's digest under way, and the digest of all read so far. BLAKE3's may read on after it. */
function feed(prefix, bytes) {
  const e = wasm;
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
    // Which engine is faster: first by the engine's family, at once, so nothing waits for a timing. SpiderMonkey
    // (Firefox, the one with InternalError) runs JavaScript's BLAKE3 faster than the module's, and its SHA-256 no
    // slower; elsewhere the module is several times faster. A second later, once the page has started, both ways
    // are timed on the probe and the faster is kept from then on (timed). The digests are the same either way.
    chosen.blake3 = chosen.sha256 = FIRST;
    const later = typeof setTimeout === "function" && typeof performance === "object" ? setTimeout(() => timed(probe), 1000) : null;
    later?.unref?.();
    return "wasm";
  } catch {
    wasm = null;
    return "js";
  }
})();

/**
 * BLAKE3 both ways on `probe`, the faster kept for both digests: each warmed once, then timed in turn for 2 ms (timers
 * may be as coarse as 1 ms), twice unless one is at least twice as fast, its best time counted. Where the module's
 * BLAKE3 is the slower (Firefox), its SHA-256 has been no faster than JavaScript's either, so SHA-256 follows.
 */
function timed(probe) {
  if (wasm === null) return;
  const rate = (digest) => {
    const start = performance.now();
    let bytes = 0;
    do { digest(probe); bytes += probe.length; } while (performance.now() - start < 2);
    return bytes / (performance.now() - start);
  };
  const byModule = (bytes) => digestIn("b3", bytes);
  blake3Js(probe);
  const best = { wasm: 0, js: 0 };
  for (let round = 0; round < 2; round++) {
    best.wasm = Math.max(best.wasm, rate(byModule));
    best.js = Math.max(best.js, rate(blake3Js));
    // A difference of twice or more is not the timer's: no second round is needed.
    if (best.wasm >= 2 * best.js || best.js >= 2 * best.wasm) break;
  }
  if (!pinned) chosen.blake3 = chosen.sha256 = best.wasm >= best.js ? "wasm" : "js";
}

const usesWasm = (digest) => wasm !== null && chosen[digest] === "wasm";

/**
 * Settles once the module is ready to take the digests, or after `ms`, whichever is first; at once where
 * JavaScript's digests are the first choice anyway. For a caller about to hash much that would rather wait a
 * little for the faster engine than hash without it; the digests are the same either way.
 */
export const readyWithin = (ms) => (FIRST === "js" ? Promise.resolve() : Promise.race([ready, new Promise((settle) => setTimeout(settle, ms))]));

/** The engine BLAKE3 takes: "wasm" once the module is in use and the faster here, else "js". */
export const engine = () => (usesWasm("blake3") ? "wasm" : "js");

/** The engine each digest takes. */
export const engines = () => ({ blake3: usesWasm("blake3") ? "wasm" : "js", sha256: usesWasm("sha256") ? "wasm" : "js" });

/** Sets the engine a digest takes, for a test or a measurement: the digests are the same either way. */
export function chooseEngines(engines) {
  pinned = true;
  for (const digest of ["blake3", "sha256"]) if (engines[digest] === "wasm" || engines[digest] === "js") chosen[digest] = engines[digest];
}

/** BLAKE3 of `bytes`, `length` bytes (32 by default), as the vendored blake3() gives it. */
export function blake3(bytes, length = 32) {
  if (!usesWasm("blake3") || length !== 32 || !isBytes(bytes) || bytes.length < SMALL) return blake3Js(bytes, length);
  return digestIn("b3", bytes);
}

/** BLAKE3 of `bytes`, and of `bytes` followed by `tail`, reading `bytes` once, as the vendored blake3Extended() gives them. */
export function blake3Extended(bytes, tail, length = 32) {
  if (!usesWasm("blake3") || length !== 32 || !isBytes(bytes) || !isBytes(tail) || bytes.length < SMALL) return blake3ExtendedJs(bytes, tail, length);
  const first = digestIn("b3", bytes);
  return [first, feed("b3", tail)];
}

/** BLAKE3 of `bytes` as lowercase hex. */
export const blake3Hex = (bytes) => toHex(blake3(bytes));

/** A κ-label: `blake3:` and 64 lowercase hex digits. */
export const kappa = (bytes) => `blake3:${blake3Hex(bytes)}`;

/** SHA-256 of `bytes` as lowercase hex, synchronously, as the vendored sha256HexSync() gives it. */
export function sha256HexSync(bytes) {
  if (!usesWasm("sha256") || !isBytes(bytes) || bytes.length < SMALL) return sha256HexSyncJs(bytes);
  return toHex(digestIn("sha256", bytes));
}
