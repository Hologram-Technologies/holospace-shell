// The backings the store keeps its files in (store.mjs): the browser's own file system, its Cache API, a
// worker that holds one for a page, or memory. They hold bytes under paths and decide nothing; the store
// hashes every read again. A module of its own, needing nothing of the store or of hashing, so the shell's
// worker can open its backing (worker-start.mjs) before the rest of its code has loaded.
import { scriptURL } from "./trusted-types.mjs";

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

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
