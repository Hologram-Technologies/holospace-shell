// The Holospace kernel as running code: published, proved Prism holos
// (https://github.com/Hologram-Technologies/holospace) that answer every
// decision. A request is a kernel word and that kernel's fields; nothing in
// this file decides anything.
//
// The kernel is split. The Holospace kernel, which every visit needs before an
// app runs (launch verdict, admission, isolation, gate, lifecycle), is opened
// with the shell. Each on-demand kernel (the work kernel: IDE boundary, program
// imports, processes, commands, request routing) is its own holo, pinned beside
// it, and opened only when one of its words is first asked.
//
// A kernel cannot be judged by its own launch verdict before it is open, so
// each is opened by a fixed rule instead: its bytes must be the pinned ones,
// verify as a holo, and pass every one of their own acceptance vectors.
import { loadArchive, parseArchiveAsync } from "./vendor/prism-code/src/index.mjs";
import { blake3Hex, readyWithin } from "./hash.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
export const sha256 = async (bytes) =>
  "sha256:" + [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

// How many of a kernel holo's answers are kept, by request (opened's ask).
const KEPT_ANSWERS = 512;

// The shell's name for each kernel, and the word the holos route on.
const WORDS = Object.freeze({ launchVerdict: "verdict", admission: "admission", isolation: "isolation", capabilityGate: "gate", lifecycle: "lifecycle", ideBoundary: "ide", programImports: "imports", process: "process", command: "command", commandLine: "line", routing: "route", start: "start" });

/** The κ-label of bytes: BLAKE3, as everywhere in the store. */
export const kappa = (bytes) => `blake3:${blake3Hex(bytes)}`;

/**
 * Open the kernels. `pin` is the BLAKE3 label the shell was released with: the kernel is named as
 * everything else here is. `sha256`, when the pin file carries it, is a second name for the same
 * bytes, kept because the kernel's publisher signs and lists by SHA-256; it is checked too, and
 * never stands in for the label. `onDemand` lists the kernels opened when first asked (onDemandOf).
 * Returns one object per kernel, each with decide(line): the fields as words separated by single
 * spaces in, one answer word out, "invalid" for a request the kernel does not admit.
 */
export async function openKernels({ holoBytes, pin, sha256: second = null, vectors = null, onDemand = [] }) {
  const loaded = await loadKernels({ holoBytes, pin, sha256: second, onDemand });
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
 * The on-demand kernels a pin file names (kernel.json's `onDemand`), each with `bytes()`, which gets its holo's
 * bytes by `get(path)` when it is first asked. Each is `{ name, holo, words, blake3, sha256, vectors, bytes }`.
 */
export const onDemandOf = (pinned, get) => (Array.isArray(pinned?.onDemand) ? pinned.onDemand : []).map((kernel) => Object.freeze({ ...kernel, bytes: () => get(kernel.holo) }));

/**
 * One kernel holo, opened by the fixed rule: its bytes are the pinned ones (both names) and verify as a holo.
 * Gives { address, sha256, fingerprint, ask(word, line), replay() }.
 */
async function openHolo({ holoBytes, pin, sha256: second = null }) {
  if (!/^blake3:[0-9a-f]{64}$/.test(pin ?? "")) refuse("kernel.pin", `the kernel's pin is ${JSON.stringify(pin)}, not a BLAKE3 label`);
  // Each byte is hashed once by each rule that names it. The SHA-256 (WebCrypto, off this thread where the engine
  // can) begins first and runs beside the parse. The parse takes the whole-file BLAKE3 label in the same pass as the
  // holo's seal, and each object's label once; its label is held to the pin before anything parsed is used.
  const second256 = sha256(holoBytes);
  second256.catch(() => {});
  // The hashing module is waited for a little, up to 30 ms, if it is the first choice here and not ready yet: where it
  // is (Chromium, WebKit) it hashes the kernel four to five times faster than JavaScript, and once the parse has
  // begun nothing else runs on this thread, the module's own start included. The digests are the same either way.
  await readyWithin(30);
  let parsed;
  try {
    parsed = await parseArchiveAsync(holoBytes);
  } catch (error) {
    // Bytes that do not parse: refused as not the pinned ones when they are not (they are hashed again only here).
    const address = kappa(holoBytes);
    if (address !== pin) refuse("kernel.pin", `the kernel is ${address}, not the pinned ${pin}`);
    throw error;
  }
  const address = parsed.format === 6 ? parsed.kappa : kappa(holoBytes);
  if (address !== pin) refuse("kernel.pin", `the kernel is ${address}, not the pinned ${pin}`);
  const also = await second256;
  if (second !== null && also !== second) refuse("kernel.pin", `the kernel is ${also}, not the ${second} its pin also names`);
  const holo = await loadArchive(parsed, { capabilities: null, capabilitySet: undefined, allowUnverified: false });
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
  return {
    address, sha256: also, fingerprint: holo.identities.archiveFingerprint ?? null, ask,
    async replay() {
      const replay = await holo.acceptance();
      if (replay.total === 0 || replay.failed.length !== 0) refuse("kernel.vectors", `${replay.failed.length} of the kernel's ${replay.total} vectors fail`);
      return replay.total;
    },
  };
}

/**
 * An on-demand kernel: nothing is fetched or opened until its first ask, which opens it by the same fixed rule as the
 * Holospace kernel, its vectors settled by its pin's count or a replay. Every ask waits on that one opening; one that
 * failed is tried again at the next ask, and until it succeeds nothing is answered.
 */
function onDemandKernel(kernel) {
  let opening = null;
  const open = () => {
    opening ??= (async () => {
      const opened = await openHolo({ holoBytes: await kernel.bytes(), pin: kernel.blake3, sha256: kernel.sha256 ?? null });
      if (pinnedCount(kernel.vectors) === null) await opened.replay();
      return opened;
    })();
    opening.catch(() => { opening = null; });
    return opening;
  };
  return { ask: (word, line) => open().then((opened) => opened.ask(word, line)) };
}

/**
 * The first part of opening the kernels, for a caller that may hold a verdict receipt for the Holospace kernel
 * (receipt.mjs): its bytes are the pinned ones (both names) and verify as a holo, as openKernels requires, and its
 * vectors are not replayed yet. Gives { address, sha256, replay(), withVectors(total) }: replay() replays the
 * kernel's own vectors and gives how many there are, or refuses (kernel.vectors); withVectors(total) is the kernels
 * object openKernels gives, saying `total` vectors passed. Nothing may be handed out before one of the two settles
 * that number. A word an on-demand kernel lists is asked of that kernel; every other word of the Holospace kernel.
 */
export async function loadKernels({ holoBytes, pin, sha256: second = null, onDemand = [] }) {
  const opened = await openHolo({ holoBytes, pin, sha256: second });
  const byWord = new Map();
  for (const kernel of onDemand) {
    const later = onDemandKernel(kernel);
    for (const word of kernel.words ?? []) byWord.set(word, later);
  }
  const kernels = {};
  for (const [name, word] of Object.entries(WORDS)) {
    const holo = byWord.get(word) ?? opened;
    kernels[name] = Object.freeze({ name: word, source: holo === opened ? "holo" : "holo, opened when first asked", decide: (line) => holo.ask(word, String(line)) });
  }
  return Object.freeze({
    address: opened.address, sha256: opened.sha256,
    replay: opened.replay,
    withVectors: (vectors) => Object.freeze({ address: opened.address, sha256: opened.sha256, fingerprint: opened.fingerprint, vectors, ...kernels }),
  });
}
