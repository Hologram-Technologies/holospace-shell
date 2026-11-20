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
import { blake3Hex } from "./vendor/prism-code/src/blake3.mjs";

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
  };
}

/** The Origin Private File System, through synchronous handles: the browser's own file system. Workers only. */
export async function opfsBacking(rootName = "holospace-store") {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(rootName, { create: true });
  const fileAt = async (path, create) => {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create });
    return [dir, parts.at(-1)];
  };
  const missing = (error) => error?.name === "NotFoundError" || error?.name === "TypeMismatchError";
  return {
    kind: "opfs", durable: true,
    async get(path) {
      let handle;
      try { const [dir, name] = await fileAt(path, false); handle = await (await dir.getFileHandle(name)).createSyncAccessHandle(); }
      catch (error) { if (missing(error)) return null; throw error; }
      try { const bytes = new Uint8Array(handle.getSize()); handle.read(bytes, { at: 0 }); return bytes; } finally { handle.close(); }
    },
    async has(path) {
      try { const [dir, name] = await fileAt(path, false); await dir.getFileHandle(name); return true; }
      catch (error) { if (missing(error)) return false; throw error; }
    },
    async put(path, bytes) {
      const [dir, name] = await fileAt(path, true);
      const handle = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
      try { handle.truncate(0); handle.write(bytes, { at: 0 }); handle.flush(); } finally { handle.close(); }
    },
    async delete(path) {
      try { const [dir, name] = await fileAt(path, false); await dir.removeEntry(name); } catch (error) { if (!missing(error)) throw error; }
    },
  };
}

/** The Cache API, for an engine with no file system for workers. The same paths, as URLs under this origin. */
export async function cacheBacking(name = "holospace-store") {
  const cache = await caches.open(name);
  const url = (path) => new URL(`./_store/${path}`, self.location.href).href;
  return {
    kind: "cache", durable: true,
    get: async (path) => { const hit = await cache.match(url(path)); return hit ? new Uint8Array(await hit.arrayBuffer()) : null; },
    has: async (path) => Boolean(await cache.match(url(path))),
    put: async (path, bytes) => { await cache.put(url(path), new Response(bytes, { headers: { "content-type": "application/octet-stream" } })); },
    delete: async (path) => { await cache.delete(url(path)); },
  };
}

/** The best backing this context has: the file system, else the Cache API, else memory. */
export async function bestBacking() {
  try { if (globalThis.navigator?.storage?.getDirectory) return await opfsBacking(); } catch { /* try the next */ }
  try { if (globalThis.caches) return await cacheBacking(); } catch { /* try the next */ }
  return memoryBacking();
}

/** The store over a backing. `kernels.admission` decides what a read may return. */
export function openStore(backing, kernels) {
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
    await backing.delete(path);
    present.delete(label);
    refuse("store.corrupt", `what the store held under ${label} was not that content; it was discarded`);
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
