// The Holospace kernel as running code: one published, proved Prism holo
// (https://github.com/Hologram-Technologies/holospace) that answers every
// decision. A request is a kernel word and that kernel's fields; nothing in
// this file decides anything.
//
// The kernel cannot be judged by its own launch verdict before it is open, so
// it is opened by a fixed rule instead: its bytes must be the pinned ones,
// verify as a holo, and pass every one of their own acceptance vectors.
import { loadArchive } from "./vendor/prism-code/src/index.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
export const sha256 = async (bytes) =>
  "sha256:" + [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

// The shell's name for each kernel, and the word the holo routes on.
const WORDS = Object.freeze({ launchVerdict: "verdict", admission: "admission", isolation: "isolation", capabilityGate: "gate", lifecycle: "lifecycle" });

/**
 * Open the kernel. `pin` is the SHA-256 the shell was released with. Returns
 * one object per kernel, each with decide(line): the fields as words separated
 * by single spaces in, one answer word out, "invalid" for a request the
 * kernel does not admit.
 */
export async function openKernels({ holoBytes, pin }) {
  const address = await sha256(holoBytes);
  if (address !== pin) refuse("kernel.pin", `the kernel is ${address}, not the pinned ${pin}`);
  const holo = await loadArchive(holoBytes, { capabilities: null, capabilitySet: undefined, allowUnverified: false });
  if (holo.identities?.verified !== true) refuse("kernel.unverified", "the kernel holo does not verify");
  const replay = await holo.acceptance();
  if (replay.total === 0 || replay.failed.length !== 0) refuse("kernel.vectors", `${replay.failed.length} of the kernel's ${replay.total} vectors fail`);
  const ask = async (word, line) => dec.decode(await holo.dispatch(enc.encode(`${word} ${line}`)));
  const kernels = {};
  for (const [name, word] of Object.entries(WORDS)) {
    kernels[name] = Object.freeze({ name: word, source: "holo", decide: (line) => ask(word, String(line)) });
  }
  return Object.freeze({ address, fingerprint: holo.identities.archiveFingerprint ?? null, vectors: replay.total, ...kernels });
}
