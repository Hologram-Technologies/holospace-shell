// The pieces of a machine resumed by name (holospace/machine/2), for the machine's worker.
//
// The emulator resumes from a manifest and reads nothing of RAM or the disk until the guest reaches it:
// it asks for each 4 KiB RAM page and each 512-byte disk sector by its BLAKE3 name, synchronously, and
// takes it only if it is what the name names. This module answers those asks.
//
// The pieces are published in packs, each named by BLAKE3: the hot pack, the pieces a first session
// reached when the machine was built, in the order it reached them, with a list of their digests; and
// the cold packs, every other piece in the order the emulator lists names (RAM pages by index, then
// sectors), a fixed number to a pack. That order is derived here from the emulator's own list, so which
// pack holds a piece, and where, needs no index of its own.
//
// The hot pack is fetched before the machine runs. The cold packs that hold RAM are then fetched in
// order in the background and their pages pushed into the machine ahead of need. A piece the machine
// asks for before its pack has arrived is fetched on the spot: a Range request for its bytes alone, or
// its whole pack where the server ignores ranges. Disk sectors are fetched only when the guest reads
// them. Every pack is kept in the Cache API under its address; being named by its content, it never
// changes, so a later visit, or another version of the machine sharing it, does not fetch it again.

const SIZE = [4096, 512];
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const CACHE = "holospace-machine-pieces";

/**
 * `named`: the record's `named` part. `from`: the folder serving each object under the 64 hex of its label.
 * Gives { piece(label), learn(names), hot(), stream(provide), stats }.
 */
export function machinePieces(named, from) {
  const have = new Map(); // label → bytes, for pieces asked before or while streaming
  const kinds = new Map(); // label → 0 (page) or 1 (sector)
  const pages = new Map(); // label → [page index]
  const where = new Map(); // label → { pack, offset, size }
  const packs = new Map(); // pack label → bytes, a pack held whole
  const stats = { hotBytes: 0, streamedBytes: 0, demanded: 0, demandedBytes: 0, cacheHits: 0 };
  let order = [];
  let hotList = [];
  const url = (label) => new URL(label.slice(7), from).href;

  async function fetchPack(label) {
    if (packs.has(label)) return packs.get(label);
    const cache = typeof caches !== "undefined" ? await caches.open(CACHE).catch(() => null) : null;
    const hit = cache ? await cache.match(url(label)) : null;
    let bytes;
    if (hit) {
      stats.cacheHits++;
      bytes = new Uint8Array(await hit.arrayBuffer());
    } else {
      const response = await fetch(url(label));
      if (!response.ok) throw new Error(`${url(label)} answered ${response.status}`);
      bytes = new Uint8Array(await response.arrayBuffer());
      if (cache) await cache.put(url(label), new Response(bytes)).catch(() => {});
    }
    packs.set(label, bytes);
    return bytes;
  }

  /** The emulator's list of names: 37 bytes each, kind, index (u32), BLAKE3 digest. */
  function learn(names) {
    const seen = new Set();
    for (let o = 0; o < names.length; o += 37) {
      const kind = names[o];
      const index = names[o + 1] | (names[o + 2] << 8) | (names[o + 3] << 16) | (names[o + 4] * 2 ** 24);
      const label = `blake3:${hex(names.subarray(o + 5, o + 37))}`;
      kinds.set(label, kind);
      if (kind === 0) {
        if (!pages.has(label)) pages.set(label, []);
        pages.get(label).push(index);
      }
      if (!seen.has(label)) {
        seen.add(label);
        order.push(label);
      }
    }
  }

  /** The hot pack and its list, before the machine runs; then where every cold piece is. */
  async function hot() {
    const [index, pack] = await Promise.all([fetchPack(named.hot.index), fetchPack(named.hot.pack)]);
    hotList = [];
    for (let o = 0; o < index.length; o += 32) hotList.push(`blake3:${hex(index.subarray(o, o + 32))}`);
    let at = 0;
    for (const label of hotList) {
      const size = SIZE[kinds.get(label) ?? 0];
      have.set(label, pack.subarray(at, at + size));
      at += size;
    }
    stats.hotBytes = pack.length;
    packs.delete(named.hot.pack);
    const hotSet = new Set(hotList);
    const cold = order.filter((l) => !hotSet.has(l));
    for (let p = 0; p * named.perPack < cold.length; p++) {
      let offset = 0;
      for (const label of cold.slice(p * named.perPack, (p + 1) * named.perPack)) {
        const size = SIZE[kinds.get(label)];
        where.set(label, { pack: named.cold[p], offset, size });
        offset += size;
      }
    }
    return hotList.filter((l) => kinds.get(l) === 0);
  }

  /** A piece the machine asks for now. */
  function piece(label) {
    const held = have.get(label);
    if (held) return held;
    const w = where.get(label);
    if (!w) return undefined;
    const whole = packs.get(w.pack);
    if (whole) return whole.subarray(w.offset, w.offset + w.size);
    stats.demanded++;
    const x = new XMLHttpRequest();
    x.open("GET", url(w.pack), false);
    x.responseType = "arraybuffer";
    x.setRequestHeader("Range", `bytes=${w.offset}-${w.offset + w.size - 1}`);
    x.send();
    if (x.status === 206) {
      const bytes = new Uint8Array(x.response);
      stats.demandedBytes += bytes.length;
      if (kinds.get(label) === 1) have.set(label, bytes);
      return bytes;
    }
    if (x.status === 200) {
      const all = new Uint8Array(x.response);
      stats.demandedBytes += all.length;
      packs.set(w.pack, all);
      return all.subarray(w.offset, w.offset + w.size);
    }
    return undefined;
  }

  /**
   * Fetch the cold packs that hold RAM, in order, and push their pages: `provide(index, bytes)`.
   * `between()` is awaited after each pack, so the machine keeps running meanwhile.
   */
  async function stream(provide, between = async () => {}) {
    const ramPacks = [...new Set([...where.entries()].filter(([l]) => kinds.get(l) === 0).map(([, w]) => w.pack))];
    for (const label of ramPacks) {
      const bytes = await fetchPack(label);
      stats.streamedBytes += bytes.length;
      for (const [l, w] of where) {
        if (w.pack !== label || kinds.get(l) !== 0) continue;
        for (const index of pages.get(l) ?? []) provide(index, bytes.subarray(w.offset, w.offset + w.size));
      }
      packs.delete(label);
      await between();
    }
  }

  return { piece, learn, hot, stream, stats, pagesOf: (label) => pages.get(label) ?? [], haveOf: (label) => have.get(label) };
}
