// The durable store: serverless, in the browser, and laid out as a kappa-registry lays out its own
// (https://github.com/UOR-Foundation/kappa-registry), so content can move between the two unchanged.
//
//   blobs     bytes under their κ-label, `blake3:` and 64 lowercase hex digits: the plain BLAKE3 of the
//             bytes. A blob lives at blobs/blake3/<hex[0..2]>/<hex[2..4]>/<hex>, the registry's own path.
//   objects   anything large is cut into fixed chunks, each a blob, listed in an OCI image manifest
//             whose digests are κ-labels. The manifest is itself a blob, so its label names the whole
//             object. Chunks that repeat, empty pages above all, are stored once; a second snapshot of
//             the same machine stores only the chunks that changed.
//   tags      the one mutable thing: a name that points at a manifest, as a registry tag does.
//
// The browser's storage is durable but not trusted: it can be cleared, evicted or edited. Every blob
// read is hashed again and the admission kernel is asked what to do with it; bytes that no longer
// match their label are discarded, never returned. A missing item is an ordinary answer.
import { blake3Hex } from "./hash.mjs";
import { scriptURL } from "./trusted-types.mjs";

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const enc = new TextEncoder();
const dec = new TextDecoder();
const LABEL = /^blake3:[0-9a-f]{64}$/;
export const CHUNK = 262144;
export const MANIFEST_TYPE = "application/vnd.oci.image.manifest.v1+json";
export const CHUNK_TYPE = "application/vnd.holospace.chunk.v1";
export const CONFIG_TYPE = "application/vnd.holospace.config.v1+json";

/** The κ-label of bytes on the BLAKE3 axis. */
export const labelOf = (bytes) => `blake3:${blake3Hex(bytes)}`;
/** Where a blob lives, exactly as kappa-registry's blob_path_for places it under its store root. */
export function blobPath(label) {
  if (!LABEL.test(label)) refuse("store.label", `${label} is not a BLAKE3 κ-label`);
  const hex = label.slice(7);
  return `blobs/blake3/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}`;
}
const tagPath = (repository, tag) => {
  if (!/^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(repository) || !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(tag)) refuse("store.tag", `${repository}:${tag} is not a repository and tag`);
  return `tags/${repository}/${tag}`;
};
function isEmpty(bytes) {
  if (bytes.byteOffset % 8 === 0 && bytes.length % 8 === 0) {
    const words = new BigUint64Array(bytes.buffer, bytes.byteOffset, bytes.length / 8);
    for (let i = 0; i < words.length; i++) if (words[i] !== 0n) return false;
    return true;
  }
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false;
  return true;
}

/** A backing held in memory: for tests, and for a browser with no usable storage. Nothing survives a reload. */
export function memoryBacking(map = new Map()) {
  return {
    kind: "memory", durable: false,
    get: async (path) => (map.has(path) ? map.get(path).slice() : null),
    has: async (path) => map.has(path),
    put: async (path, bytes) => { map.set(path, bytes.slice()); },
    delete: async (path) => { map.delete(path); },
    keys: async (prefix = "") => [...map.keys()].filter((path) => path.startsWith(prefix)).sort(),
  };
}

/**
 * The Origin Private File System: the browser's own file system, the same files from a worker and from
 * a page of one origin. A worker reads and writes through synchronous handles, which are the fast way
 * and exist only there; a page reads a file as a blob and writes through a writable stream. An engine
 * whose pages cannot write this way is refused here, and `bestBacking` takes the next backing.
 */
export async function opfsBacking(rootName = "holospace-store") {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName, { create: true });
  const inWorker = typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope;
  const sync = inWorker && typeof globalThis.FileSystemFileHandle?.prototype?.createSyncAccessHandle === "function";
  if (!sync && typeof globalThis.FileSystemFileHandle?.prototype?.createWritable !== "function") refuse("store.backing", "this context cannot write to the file system");
  const fileAt = async (path, create) => {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create });
    return [dir, parts.at(-1)];
  };
  const missing = (error) => error?.name === "NotFoundError" || error?.name === "TypeMismatchError";
  // A synchronous handle is exclusive: while another tab's worker writes a file, this one cannot open
  // it. That is "busy for a moment", never "absent" and never "damaged", so it is tried again, and if
  // it stays busy the read is refused as store.busy. Nothing is concluded from a file that could not be opened.
  const busy = (error) => error?.name === "NoModificationAllowedError" || error?.name === "InvalidStateError";
  const opened = async (file) => {
    for (let attempt = 0; ; attempt++) {
      try { return await file.createSyncAccessHandle(); }
      catch (error) {
        if (!busy(error)) throw error;
        if (attempt >= 40) refuse("store.busy", "the store is being written by another tab and did not come free");
        await new Promise((wait) => setTimeout(wait, 25));
      }
    }
  };
  return {
    kind: "opfs", durable: true,
    async get(path) {
      let file;
      try { const [dir, name] = await fileAt(path, false); file = await dir.getFileHandle(name); }
      catch (error) { if (missing(error)) return null; throw error; }
      if (!sync) return new Uint8Array(await (await file.getFile()).arrayBuffer());
      const handle = await opened(file);
      try { const bytes = new Uint8Array(handle.getSize()); handle.read(bytes, { at: 0 }); return bytes; } finally { handle.close(); }
    },
    async has(path) {
      try { const [dir, name] = await fileAt(path, false); await dir.getFileHandle(name); return true; }
      catch (error) { if (missing(error)) return false; throw error; }
    },
    async put(path, bytes) {
      const [dir, name] = await fileAt(path, true);
      const file = await dir.getFileHandle(name, { create: true });
      if (!sync) {
        // A writable stream replaces the file only when it is closed, so a write that fails leaves what was there.
        const stream = await file.createWritable();
        try { await stream.write(bytes); await stream.close(); } catch (error) { await stream.abort().catch(() => {}); throw error; }
        return;
      }
      const handle = await opened(file);
      try { handle.truncate(0); handle.write(bytes, { at: 0 }); handle.flush(); } finally { handle.close(); }
    },
    async delete(path) {
      try { const [dir, name] = await fileAt(path, false); await dir.removeEntry(name); } catch (error) { if (!missing(error)) throw error; }
    },
    /** Every path held under a prefix, in order. A folder that is not there holds nothing. */
    async keys(prefix = "") {
      const out = [];
      const walk = async (dir, at) => {
        for await (const [name, handle] of dir.entries()) {
          const path = at === "" ? name : `${at}/${name}`;
          if (handle.kind === "directory") { if (prefix.startsWith(`${path}/`) || path.startsWith(prefix) || `${path}/`.startsWith(prefix)) await walk(handle, path); }
          else if (path.startsWith(prefix)) out.push(path);
        }
      };
      await walk(root, "");
      return out.sort();
    },
  };
}

/** The Cache API, for an engine with no file system for workers. The same paths, as URLs under this origin. */
export async function cacheBacking(name = "holospace-store") {
  const cache = await caches.open(name);
  // Entries are addressed from the origin's root, so every page and worker of the origin reaches the same ones.
  const url = (path) => new URL(`/_holospace-store/${path}`, self.location.origin).href;
  return {
    kind: "cache", durable: true,
    get: async (path) => { const hit = await cache.match(url(path)); return hit ? new Uint8Array(await hit.arrayBuffer()) : null; },
    has: async (path) => Boolean(await cache.match(url(path))),
    put: async (path, bytes) => { await cache.put(url(path), new Response(bytes, { headers: { "content-type": "application/octet-stream" } })); },
    delete: async (path) => { await cache.delete(url(path)); },
    keys: async (prefix = "") => (await cache.keys()).map((request) => new URL(request.url).pathname.slice("/_holospace-store/".length)).filter((path) => path.startsWith(prefix)).sort(),
  };
}

// A page keeps its bytes through a worker. The fast, dependable way into the file system is a worker's
// synchronous handles, and not every engine gives a page another way in at all. So on a page the
// backing is a small worker (store-worker.mjs) that holds the real one, and these two functions are
// the two ends of the line between them. The files are the same ones the shell's own worker uses, so
// every page and worker of one origin shares one store.

/**
 * The worker's end: answer get, has, put and delete for whoever holds the other end. `opening` is the
 * backing or a promise of it: the listener is set at once, so a request sent while the backing is
 * still opening waits for it and is not lost.
 */
export function serveBacking(scope, opening) {
  scope.onmessage = async ({ data }) => {
    const { id, op, path, bytes } = data;
    try {
      const backing = await opening;
      if (op === "open") return scope.postMessage({ id, ok: true, value: { kind: backing.kind, durable: backing.durable } });
      if (!["get", "has", "put", "delete", "keys"].includes(op)) throw Object.assign(new Error(`unknown request ${op}`), { code: "store.request" });
      const value = (await backing[op](path, bytes)) ?? null;
      scope.postMessage({ id, ok: true, value }, value instanceof Uint8Array ? [value.buffer] : []);
    } catch (error) {
      scope.postMessage({ id, ok: false, error: error?.message ?? String(error), code: error?.code, name: error?.name });
    }
  };
}

/** The page's end: a backing whose bytes are kept by `worker`. */
export async function workerBacking(worker) {
  const waiting = new Map();
  let next = 0;
  worker.onmessage = ({ data }) => {
    const done = waiting.get(data.id);
    waiting.delete(data.id);
    if (!done) return;
    if (data.ok) done.resolve(data.value);
    else done.reject(Object.assign(new Error(data.error), { code: data.code, name: data.name ?? "Error" }));
  };
  const ask = (op, path, bytes) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve, reject });
    worker.onerror = (event) => reject(Object.assign(new Error(event?.message ?? "the store's worker failed"), { code: "store.backing" }));
    // The caller keeps its bytes: what is sent is a copy.
    worker.postMessage({ id, op, path, bytes });
  });
  // A worker that never answers is treated as no worker, not waited on for ever.
  const { kind, durable } = await Promise.race([ask("open"), new Promise((resolve, reject) => setTimeout(() => reject(Object.assign(new Error("the store's worker did not answer"), { code: "store.backing" })), 10_000))]);
  return {
    kind, durable,
    get: (path) => ask("get", path),
    has: (path) => ask("has", path),
    put: async (path, bytes) => { await ask("put", path, bytes); },
    delete: async (path) => { await ask("delete", path); },
    keys: (prefix = "") => ask("keys", prefix),
  };
}

/**
 * The best backing this context has. In a worker: the file system, else the Cache API, else memory.
 * On a page: the same, held by a worker of its own, so a page and the shell's worker share one store.
 */
export async function bestBacking() {
  const onPage = typeof WorkerGlobalScope === "undefined" && typeof Worker === "function" && typeof document !== "undefined";
  if (onPage) {
    try {
      // A worker cannot be started from another origin's URL, so it is started from a line that imports it.
      // One file, beside this one: store-worker.mjs and all it imports (bundle.mjs writes it).
      const source = new URL("./store-worker.bundle.mjs", import.meta.url).href;
      const start = URL.createObjectURL(new Blob([`import ${JSON.stringify(source)};`], { type: "text/javascript" }));
      const worker = new Worker(scriptURL(start), { type: "module" });
      try {
        const backing = await workerBacking(worker);
        // The worker checked its own backing; a worker left with memory alone keeps nothing a page could not.
        if (backing.durable) return backing;
        worker.terminate();
      } catch (error) { worker.terminate(); throw error; } finally { URL.revokeObjectURL(start); }
    } catch { /* no worker: keep the bytes from here */ }
  }
  try { if (globalThis.navigator?.storage?.getDirectory) return await holds(await opfsBacking()); } catch { /* try the next */ }
  try { if (globalThis.caches) return await holds(await cacheBacking()); } catch { /* try the next */ }
  return memoryBacking();
}

/**
 * A backing is taken only if it holds what it is given: a few bytes are written, read back and removed.
 * An engine can offer storage that accepts a write and keeps nothing; a store on that would call itself
 * durable and lose everything, so such a backing is refused and the next one is tried.
 */
async function holds(backing) {
  const path = `probe/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const sent = Uint8Array.of(0x68, 0x6f, 0x6c, 0x64, 0x73);
  await backing.put(path, sent);
  const back = await backing.get(path);
  await backing.delete(path);
  if (back === null || back.length !== sent.length || back.some((byte, i) => byte !== sent[i])) refuse("store.backing", `the ${backing.kind} backing does not hold what it is given`);
  return backing;
}

/** The store over a backing. `kernels.admission` decides what a read may return. */
/**
 * `discards` says whether this store may remove bytes that fail their label: the tab that writes the
 * store does, one that only reads never removes anything.
 */
export function openStore(backing, kernels, { discards = () => true } = {}) {
  const emptyLabels = new Map(); // chunk size -> the label of that many zero bytes
  const present = new Set(); // labels this session has seen in the store, so they are not looked up again
  const emptyLabel = (size) => { if (!emptyLabels.has(size)) emptyLabels.set(size, labelOf(new Uint8Array(size))); return emptyLabels.get(size); };

  /** Keep bytes under their label; return the label and whether they were new to the store. */
  async function putBlob(bytes) {
    const label = labelOf(bytes);
    if (present.has(label)) return { label, stored: false };
    const path = blobPath(label);
    const had = await backing.has(path);
    if (!had) await backing.put(path, bytes);
    present.add(label);
    return { label, stored: !had };
  }
  /**
   * The bytes a label stands for, or null when the store does not hold them. Bytes that no longer hash
   * to the label are refused by the admission kernel, removed, and reported as store.corrupt.
   */
  async function getBlob(label) {
    const path = blobPath(label);
    const bytes = await backing.get(path);
    if (bytes === null) return null;
    const answer = await kernels.admission.decide(`${labelOf(bytes) === label ? "matches" : "differs"} blake3 runtime none`);
    if (answer === "accept") return bytes;
    // Only the tab that writes the store removes anything from it; one that only reads refuses the bytes and leaves them.
    if (discards()) await backing.delete(path);
    present.delete(label);
    refuse("store.corrupt", `what the store held under ${label} was not that content; it was ${discards() ? "discarded" : "refused"}`);
  }

  /**
   * Keep an object as chunks and a manifest. `config` is a small JSON record carried beside the bytes.
   * Returns the manifest's label, which names the object, and how much was new.
   * `align: "end"` cuts the chunks so that they line up with the end of the object, not its start:
   * for an object whose large, fixed part comes last, such as a machine's memory after a header that
   * varies in length, the same memory then falls in the same chunks from one snapshot to the next.
   */
  async function putObject(bytes, { artifactType, config = {}, chunk = CHUNK, align = "start" } = {}) {
    if (!artifactType) refuse("store.type", "an object needs an artifact type");
    const layers = [];
    let stored = 0;
    let storedBytes = 0;
    const first = align === "end" && bytes.length % chunk !== 0 ? bytes.length % chunk : chunk;
    for (let at = 0, size = first; at < bytes.length; at += size, size = chunk) {
      const part = bytes.subarray(at, Math.min(at + size, bytes.length));
      // An empty chunk is never hashed or written again: its label is known, and one copy stands for all.
      let label;
      if (isEmpty(part)) {
        label = emptyLabel(part.length);
        if (!present.has(label)) {
          if (!(await backing.has(blobPath(label)))) { await backing.put(blobPath(label), part); stored++; storedBytes += part.length; }
          present.add(label);
        }
      } else {
        const put = await putBlob(part);
        label = put.label;
        if (put.stored) { stored++; storedBytes += part.length; }
      }
      layers.push({ mediaType: CHUNK_TYPE, digest: label, size: part.length });
    }
    const configBytes = enc.encode(JSON.stringify(config));
    const configPut = await putBlob(configBytes);
    const manifest = enc.encode(JSON.stringify({
      schemaVersion: 2,
      mediaType: MANIFEST_TYPE,
      artifactType,
      config: { mediaType: CONFIG_TYPE, digest: configPut.label, size: configBytes.length },
      layers,
    }));
    const { label } = await putBlob(manifest);
    return { manifest: label, bytes: bytes.length, chunks: layers.length, stored, storedBytes };
  }

  /**
   * An object by its manifest's label, or null. Every blob it is made of is verified on the way.
   * With `lazy`, the chunks are verified and held but the object is not put together: `bytes` is then
   * a function that assembles it when called. A large object can so be checked first and built only
   * once it is certain to be used, holding its real data in between and not its empty pages.
   */
  async function getObject(label, { lazy = false } = {}) {
    const manifestBytes = await getBlob(label);
    if (manifestBytes === null) return null;
    let manifest;
    try { manifest = JSON.parse(dec.decode(manifestBytes)); } catch { refuse("store.manifest", `${label} is not a manifest`); }
    if (manifest?.schemaVersion !== 2 || manifest.mediaType !== MANIFEST_TYPE || !Array.isArray(manifest.layers) || !LABEL.test(manifest.config?.digest ?? "")) refuse("store.manifest", `${label} is not a manifest this store wrote`);
    const configBytes = await getBlob(manifest.config.digest);
    if (configBytes === null) refuse("store.missing", `the config of ${label} is not in the store`);
    const total = manifest.layers.reduce((sum, layer) => sum + layer.size, 0);
    const seen = new Map(); // a label is fetched and verified once, however often it appears
    const placed = []; // [offset, verified chunk] for every chunk that is not empty
    let at = 0;
    for (const layer of manifest.layers) {
      if (!Number.isSafeInteger(layer.size) || layer.size < 0 || at + layer.size > total) refuse("store.manifest", `${label} lists a chunk of a bad size`);
      if (layer.digest !== emptyLabel(layer.size)) {
        if (!seen.has(layer.digest)) {
          const part = await getBlob(layer.digest);
          if (part === null) refuse("store.missing", `a chunk of ${label} is not in the store`);
          if (part.length !== layer.size) refuse("store.manifest", `a chunk of ${label} is not the size its manifest states`);
          seen.set(layer.digest, part);
        }
        placed.push([at, seen.get(layer.digest)]);
      }
      at += layer.size;
    }
    const assemble = () => {
      const bytes = new Uint8Array(total); // starts empty, so an empty chunk needs nothing done
      for (const [offset, part] of placed) bytes.set(part, offset);
      return bytes;
    };
    return { manifest: label, artifactType: manifest.artifactType, config: JSON.parse(dec.decode(configBytes)), size: total, bytes: lazy ? assemble : assemble() };
  }

  return Object.freeze({
    kind: backing.kind, durable: backing.durable,
    putBlob, getBlob, putObject, getObject,
    hasBlob: (label) => backing.has(blobPath(label)),
    /** The label of every blob held, in order. A backing that cannot list what it holds refuses (store.list). */
    async labels() {
      if (typeof backing.keys !== "function") refuse("store.list", "this backing cannot list what it holds");
      return (await backing.keys("blobs/blake3/")).map((path) => `blake3:${path.slice(path.lastIndexOf("/") + 1)}`).filter((label) => LABEL.test(label));
    },
    /** The tags of a repository, in order. */
    async tagsOf(repository) {
      if (typeof backing.keys !== "function") refuse("store.list", "this backing cannot list what it holds");
      const prefix = `${tagPath(repository, "x").slice(0, -1)}`;
      return (await backing.keys(prefix)).map((path) => path.slice(prefix.length)).filter((tag) => !tag.includes("/"));
    },
    /** Point a tag at a manifest. `expect` makes it conditional, as a registry's compare-and-set does: null means "only if absent". */
    async setTag(repository, tag, label, { expect } = {}) {
      if (!LABEL.test(label)) refuse("store.label", `${label} is not a BLAKE3 κ-label`);
      const path = tagPath(repository, tag);
      if (expect !== undefined) {
        const current = await backing.get(path);
        const now = current === null ? null : dec.decode(current);
        if (now !== expect) refuse("store.conflict", `${repository}:${tag} is ${now}, not ${expect}`);
      }
      await backing.put(path, enc.encode(label));
    },
    /** The label a tag points at, or null. A tag that does not hold a label is treated as absent. */
    async getTag(repository, tag) {
      const bytes = await backing.get(tagPath(repository, tag));
      const label = bytes === null ? null : dec.decode(bytes);
      return label !== null && LABEL.test(label) ? label : null;
    },
    deleteTag: (repository, tag) => backing.delete(tagPath(repository, tag)),
  });
}
