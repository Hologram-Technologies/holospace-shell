// The pieces of a machine resumed by name (holospace/machine/2), for the machine's worker.
//
// The emulator resumes from a manifest and reads nothing of RAM or the disk until the guest reaches it:
// it asks for each 4 KiB RAM page and each 4 KiB disk block by its BLAKE3 name, synchronously, and
// takes it only if it is what the name names. This module answers those asks. A page of the guest's page
// cache and the disk block it was read from are one name, so one piece.
//
// The pieces are published in packs, each named by BLAKE3: the hot pack, the pieces the machine reached
// idling at its prompt when it was built, in the order it reached them, with a list of their digests; the
// warm pack, likewise, the further pieces its first commands reached; and the cold packs, every other piece in the order the emulator lists names (RAM pages by index, then
// disk blocks), a fixed number to a pack. That order is derived here from the emulator's own list, so which
// pack holds a piece, and where, needs no index of its own.
//
// The hot pack is fetched before the machine runs. The warm pack is fetched as soon as it does, and
// then the cold packs that hold RAM, in order, in the background and their pages pushed into the machine ahead of need. A piece the machine
// asks for before its pack has arrived is fetched on the spot: a Range request for its bytes alone, or
// its whole pack where the server ignores ranges. Disk blocks are fetched only when the guest reads
// them. Every pack is kept in the Cache API under its address; being named by its content, it never
// changes, so a later visit, or another version of the machine sharing it, does not fetch it again.

const SIZE = 4096;
// How many pieces a piece asked for early brings with it: the warm pack's, then a cold pack's.
const AHEAD_WARM = 128;
// 64 pieces (256 KiB) a time from a cold pack: a public gateway limits requests, not bytes.
const AHEAD_COLD = 64;
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const CACHE = "holospace-machine-pieces";

/**
 * `named`: the record's `named` part. `from`: the folder serving each object under the 64 hex of its label, or
 * several such folders (IPFS gateways, a site's own copy), tried in turn when one refuses or lacks an object.
 * `fetched`: packs the page fetched already (label → ArrayBuffer), checked against their labels.
 * Gives { piece(label), learn(names), hot(), stream(provide), stats }.
 */
export function machinePieces(named, from, fetched = {}) {
  const have = new Map(); // label → bytes, for pieces asked before or while streaming
  const pages = new Map(); // label → [page index]
  const where = new Map(); // label → { pack, offset, size }
  const inPack = new Map(); // pack label → its pieces' labels, in order
  const packs = new Map(Object.entries(fetched).map(([l, b]) => [l, new Uint8Array(b)])); // pack label → bytes, a pack held whole
  const stats = { hotBytes: 0, streamedBytes: 0, demanded: 0, demandedBytes: 0, cacheHits: 0 };
  let order = [];
  let hotList = [];
  let warmList = [];
  const places = [].concat(from);
  const url = (label, at = 0) => new URL(label.slice(7), places[at % places.length]).href;
  // An answer worth waiting out or taking elsewhere: refused for load (429, 5xx), absent there (404), or no
  // answer the page may read (status 0: a refusal without a CORS header, or the network).
  const retry = (status) => status === 0 || status === 404 || status === 429 || status >= 500;
  const opened = performance.now();

  async function fetchPack(label) {
    if (packs.has(label)) return packs.get(label);
    const cache = typeof caches !== "undefined" ? await caches.open(CACHE).catch(() => null) : null;
    const hit = cache ? await cache.match(url(label)) : null;
    let bytes;
    if (hit) {
      stats.cacheHits++;
      bytes = new Uint8Array(await hit.arrayBuffer());
    } else {
      // A refusal (see `retry`) sends the request to the next place at once; once every place has refused,
      // it waits as long as the last asked (Retry-After), else twice as long each round from 1 s, for six rounds.
      let response = null;
      let failed = null;
      for (let attempt = 0; attempt < 6 * places.length; attempt++) {
        failed = null;
        response = await fetch(url(label, attempt)).catch((error) => { failed = error; return null; });
        if (response?.ok || (response && !retry(response.status))) break;
        if ((attempt + 1) % places.length !== 0) continue;
        const after = Number(response?.headers.get("retry-after"));
        const round = (attempt + 1) / places.length;
        await new Promise((done) => setTimeout(done, after > 0 ? Math.min(after * 1000, 60_000) : 1000 * 2 ** (round - 1)));
      }
      if (!response) throw failed;
      if (!response.ok) throw new Error(`${response.url} answered ${response.status}`);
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

  /** The hot pack and its list, before the machine runs; then where every warm and cold piece is. */
  async function hot() {
    const [index, pack, warmIndex] = await Promise.all([fetchPack(named.hot.index), fetchPack(named.hot.pack), named.warm ? fetchPack(named.warm.index) : new Uint8Array(0)]);
    packs.delete(named.hot.index);
    packs.delete(named.warm?.index);
    warmList = [];
    for (let o = 0; o < warmIndex.length; o += 32) warmList.push(`blake3:${hex(warmIndex.subarray(o, o + 32))}`);
    warmList.forEach((label, i) => where.set(label, { pack: named.warm.pack, offset: i * SIZE, size: SIZE }));
    if (named.warm) inPack.set(named.warm.pack, warmList);
    hotList = [];
    for (let o = 0; o < index.length; o += 32) hotList.push(`blake3:${hex(index.subarray(o, o + 32))}`);
    let at = 0;
    for (const label of hotList) {
      have.set(label, pack.subarray(at, at + SIZE));
      at += SIZE;
    }
    stats.hotBytes = pack.length;
    stats.warmBytes = warmList.length * SIZE;
    packs.delete(named.hot.pack);
    const hotSet = new Set([...hotList, ...warmList]);
    const cold = order.filter((l) => !hotSet.has(l));
    for (let p = 0; p * named.perPack < cold.length; p++) {
      let offset = 0;
      const members = cold.slice(p * named.perPack, (p + 1) * named.perPack);
      inPack.set(named.cold[p], members);
      for (const label of members) {
        where.set(label, { pack: named.cold[p], offset, size: SIZE });
        offset += SIZE;
      }
    }
    return hotList.filter((l) => pages.has(l));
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
    const members = inPack.get(w.pack) ?? [label];
    const first = w.offset / SIZE;
    const ahead = members.slice(first, first + (w.pack === named.warm?.pack ? AHEAD_WARM : AHEAD_COLD));
    // Fetched at once: the machine waits for it. A refusal (see `retry`; a busy gateway's may carry no CORS
    // header, which the browser reports as status 0) sends it to the next place at once; once every place has
    // refused, it pauses, 250 ms doubling, for seven rounds (about 16 s each place). The pause spins: this
    // thread cannot sleep, and the machine it runs is stalled on this page anyway.
    let x;
    for (let attempt = 0; attempt < 7 * places.length; attempt++) {
      x = new XMLHttpRequest();
      x.open("GET", url(w.pack, attempt), false);
      x.responseType = "arraybuffer";
      x.setRequestHeader("Range", `bytes=${w.offset}-${w.offset + ahead.length * SIZE - 1}`);
      try { x.send(); } catch { /* a network error: status 0, tried again */ }
      if (!retry(x.status)) break;
      stats.retries = (stats.retries ?? 0) + 1;
      if ((attempt + 1) % places.length !== 0) continue;
      const until = performance.now() + 250 * 2 ** ((attempt + 1) / places.length - 1);
      while (performance.now() < until) { /* waiting out the gateways */ }
    }
    if (x.status === 206) {
      const bytes = new Uint8Array(x.response);
      stats.demandedBytes += bytes.length;
      ahead.forEach((l, i) => { if (!have.has(l) && (i + 1) * SIZE <= bytes.length) have.set(l, bytes.subarray(i * SIZE, (i + 1) * SIZE)); });
      return have.get(label);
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
   * Fetch the warm pack, then the cold packs that hold RAM, in order, and push their pages:
   * `provide(index, bytes)`. The warm pack's disk blocks are kept for when the guest reads them.
   * `between()` is awaited after each pack, so the machine keeps running meanwhile.
   */
  async function stream(provide, between = async () => {}) {
    const ramPacks = [...new Set([...where.entries()].filter(([l]) => pages.has(l)).map(([, w]) => w.pack))];
    const first = named.warm ? [named.warm.pack, ...ramPacks.filter((p) => p !== named.warm.pack)] : ramPacks;
    for (const label of first) {
      const bytes = await fetchPack(label);
      stats.streamedBytes += bytes.length;
      if (label === named.warm?.pack) stats.warmAt = Math.round(performance.now() - opened);
      for (const [l, w] of where) {
        if (w.pack !== label) continue;
        const piece = bytes.subarray(w.offset, w.offset + w.size);
        if (pages.has(l)) for (const index of pages.get(l)) provide(index, piece);
        else if (label === named.warm?.pack) have.set(l, piece);
      }
      packs.delete(label);
      await between();
    }
  }

  return { piece, learn, hot, stream, stats, pagesOf: (label) => pages.get(label) ?? [], haveOf: (label) => have.get(label) };
}
