// A holo's proof record, proved again here by Lean's kernel (prism-code's reprove, prismpm#853).
//
// The kernel is the one a holo's kernel-proof statement names: the package's own MODEL_KERNEL_FILES,
// three files each held to the BLAKE3 label of its decoded bytes (model-kernel-pins.mjs). Where the
// bytes come from changes nothing: they are taken only if they are that label. By default they come
// from lean-kernel/ beside this module, copied from the commit the package names; a site that carries
// the library and serves the kernel elsewhere says where (`base`). Admitted bytes are kept in `store`
// by their label, so the kernel is fetched once and opens with no network after that.
//
// The kernel is opened once, on the first holo to prove, and reset before each; holos are proved one
// at a time, in order. A holo that cannot be judged is answered { passed: false, reason }, never thrown.
import { reprove } from "./vendor/prism-code/src/journey/proof-record.mjs";
import { loaderFromBlob, openKernelFrom } from "./vendor/prism-code/src/journey/prove-core.mjs";
import { MODEL_KERNEL_FILES } from "./vendor/prism-code/src/journey/model-kernel-pins.mjs";

/** The pins openKernelFrom takes, from the package's own, at `base`. */
export function kernelPins(base = new URL("./lean-kernel/", import.meta.url)) {
  const at = typeof base === "string" ? new URL(base, globalThis.location?.href) : base;
  const pin = (name) => Object.freeze({ kappa: MODEL_KERNEL_FILES[name].kappa, url: new URL(name, at).href, encoding: MODEL_KERNEL_FILES[name].encoding });
  return Object.freeze({ loader: pin("lean-kernel.mjs"), kernel: pin("lean-kernel.wasm.gz"), library: pin("base.ndjson.gz") });
}

/**
 * reprove(holoBytes) -> { passed, theorems, semantic_id, kernel, library, reason }, with Lean's kernel opened
 * from its pins. `store` keeps admitted bytes ({ get(label), put(bytes) }); `fetch` and `load` are the page's
 * by default (a page imports the kernel's loader from a blob: address).
 */
export function pinnedReprover({ base, store = null, fetch = (url) => globalThis.fetch(url), load = loaderFromBlob } = {}) {
  const pins = kernelPins(base);
  let kernel = null;
  let queue = Promise.resolve();
  const prove = (holoBytes) => {
    const turn = queue.then(async () => {
      try {
        kernel ??= openKernelFrom(pins, { store, fetch, load, resettable: true });
        const opened = await kernel;
        opened.reset?.();
        return await reprove(holoBytes, { kernel: opened });
      } catch (error) {
        kernel = null; // a kernel that did not open is opened afresh next time
        return { passed: false, theorems: [], semantic_id: null, kernel: null, library: null, reason: `Lean's kernel could not be opened here: ${error?.message ?? error}` };
      }
    });
    queue = turn.catch(() => {});
    return turn;
  };
  return Object.assign(prove, { pins });
}
