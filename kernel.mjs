// The Holospace kernel as running code: one published, proved Prism holo
// (https://github.com/Hologram-Technologies/holospace) that answers every
// decision. A request is a kernel word and that kernel's fields; nothing in
// this file decides anything.
//
// The kernel cannot be judged by its own launch verdict before it is open, so
// it is opened by a fixed rule instead: its bytes must be the pinned ones,
// verify as a holo, and pass every one of their own acceptance vectors.
import { loadArchive } from "./vendor/prism-code/src/index.mjs";
import { blake3Hex } from "./hash.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
export const sha256 = async (bytes) =>
  "sha256:" + [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

// How many of the kernel's answers are kept, by request (loadKernels' ask).
const KEPT_ANSWERS = 512;

// The shell's name for each kernel, and the word the holo routes on.
const WORDS = Object.freeze({ launchVerdict: "verdict", admission: "admission", isolation: "isolation", capabilityGate: "gate", lifecycle: "lifecycle", ideBoundary: "ide", programImports: "imports", process: "process", command: "command", routing: "route" });

/** The κ-label of bytes: BLAKE3, as everywhere in the store. */
export const kappa = (bytes) => `blake3:${blake3Hex(bytes)}`;

/**
 * Open the kernel. `pin` is the BLAKE3 label the shell was released with: the kernel is named as
 * everything else here is. `sha256`, when the pin file carries it, is a second name for the same
 * bytes, kept because the kernel's publisher signs and lists by SHA-256; it is checked too, and
 * never stands in for the label. Returns one object per kernel, each with decide(line): the
 * fields as words separated by single spaces in, one answer word out, "invalid" for a request
 * the kernel does not admit.
 */
export async function openKernels({ holoBytes, pin, sha256: second = null, vectors = null }) {
  const loaded = await loadKernels({ holoBytes, pin, sha256: second });
  return loaded.withVectors(pinnedCount(vectors) ?? (await loaded.replay()));
}

/**
 * The vector count a pin records (kernel.json's `vectors`), or null. A pin that records one was replayed at release
 * (pin.mjs), and test/kernels.test.mjs replays it again under every build; the bytes have just been held to the
 * pin's whole-file label, so they are the bytes it was taken from. Taking it saves a visit replaying every vector
 * through the kernel's guest. A pin without one is replayed.
 */
export const pinnedCount = (vectors) => (Number.isSafeInteger(vectors) && vectors > 0 ? vectors : null);

/**
 * The first part of opening the kernel, for a caller that may hold a verdict receipt for it (receipt.mjs):
 * the bytes are the pinned ones (both names) and verify as a holo, as openKernels requires, and the vectors
 * are not replayed yet. Gives { address, sha256, replay(), withVectors(total) }: replay() replays the
 * kernel's own vectors and gives how many there are, or refuses (kernel.vectors); withVectors(total) is the
 * kernels object openKernels gives, saying `total` vectors passed. Nothing may be handed out before one of
 * the two settles that number.
 */
export async function loadKernels({ holoBytes, pin, sha256: second = null }) {
  if (!/^blake3:[0-9a-f]{64}$/.test(pin ?? "")) refuse("kernel.pin", `the kernel's pin is ${JSON.stringify(pin)}, not a BLAKE3 label`);
  const address = kappa(holoBytes);
  if (address !== pin) refuse("kernel.pin", `the kernel is ${address}, not the pinned ${pin}`);
  const also = await sha256(holoBytes);
  if (second !== null && also !== second) refuse("kernel.pin", `the kernel is ${also}, not the ${second} its pin also names`);
  const holo = await loadArchive(holoBytes, { capabilities: null, capabilitySet: undefined, allowUnverified: false });
  if (holo.identities?.verified !== true) refuse("kernel.unverified", "the kernel holo does not verify");
  // The kernel answers each request alone, on a fresh instance of its guest, which imports nothing: its answer is a
  // function of the request's bytes and the pinned holo's alone. So each distinct request is put to it once and its
  // own answer is given again when the same request is asked again, the most recent KEPT_ANSWERS of them. Every
  // instance reserves about 10 GiB of address space until this thread's collector takes it, against about a terabyte
  // for the whole renderer process; a page asking the same few gate and admission questions hundreds of times kept
  // over a hundred of them waiting here, and an app's guest in a worker of the same page could then get no instance
  // ("Out of memory: Cannot allocate Wasm memory for new instance"). Only an answer is kept; a request the kernel
  // could not answer is asked again next time.
  const answered = new Map();
  const ask = (word, line) => {
    const request = `${word} ${line}`;
    const known = answered.get(request);
    if (known) { answered.delete(request); answered.set(request, known); return known; }
    const asking = holo.dispatch(enc.encode(request)).then((bytes) => dec.decode(bytes));
    answered.set(request, asking);
    asking.catch(() => { if (answered.get(request) === asking) answered.delete(request); });
    while (answered.size > KEPT_ANSWERS) answered.delete(answered.keys().next().value);
    return asking;
  };
  const kernels = {};
  for (const [name, word] of Object.entries(WORDS)) {
    kernels[name] = Object.freeze({ name: word, source: "holo", decide: (line) => ask(word, String(line)) });
  }
  return Object.freeze({
    address, sha256: also,
    async replay() {
      const replay = await holo.acceptance();
      if (replay.total === 0 || replay.failed.length !== 0) refuse("kernel.vectors", `${replay.failed.length} of the kernel's ${replay.total} vectors fail`);
      return replay.total;
    },
    withVectors: (vectors) => Object.freeze({ address, sha256: also, fingerprint: holo.identities.archiveFingerprint ?? null, vectors, ...kernels }),
  });
}
