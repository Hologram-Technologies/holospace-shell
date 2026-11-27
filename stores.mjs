// Prism stores, the holo link that names an app in any of them, and a model's proofs kept in them by its key.
//
//   holo://blake3:<64 hex>[?from=github:<owner>/<repo>[@<branch>]][&from=https://<store>/]
//
// A Prism store is a folder of objects named by the hex of their BLAKE3 label, served as static files: what
// `prism-code push github:<owner>/<repo>` writes, read from raw.githubusercontent.com. A derivation, such as a
// model's proofs by their key, is kept beside them as `derived/<hex of the key>`, a file holding the label it leads to.
//
// A link resolves as Hologram's KappaSync fetches (hologram-space, substrate.rs): the stores are asked in order and
// the first bytes that are the label are taken; bytes that are not are skipped, never trusted. The stores asked are
// those the link names, then those this browser learned (each store an app was opened from), then those the page
// names beside it (stores.json). Where the bytes came from decides nothing; the label in the link does, and the app
// is then judged as every app is. The same module is prism-code's journey/stores.mjs, for a page.
import { labelOf } from "./store.mjs";

const LABEL = /^blake3:[0-9a-f]{64}$/;
const GITHUB = /^github:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:@([A-Za-z0-9._/-]{1,200}))?$/;
const LEARNED = "holospace-stores";
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const local = (host) => host === "localhost" || host === "127.0.0.1";

/**
 * The address of a store, ending in `/`: `github:<owner>/<repo>[@<branch>]` is that repository on
 * raw.githubusercontent.com (its default branch, `HEAD`, with no branch); an https address, or one on this machine,
 * is itself. Null for anything else.
 */
export function storeUrl(reference, base = globalThis.location?.href) {
  const text = String(reference ?? "").trim();
  const g = GITHUB.exec(text);
  if (g) return g[2] === "." || g[2] === ".." ? null : `https://raw.githubusercontent.com/${g[1]}/${g[2]}/${g[3] ?? "HEAD"}/`;
  let u;
  try { u = new URL(text, base); } catch { return null; }
  if ((u.protocol !== "https:" && !local(u.hostname)) || u.username || u.password || u.search || u.hash) return null;
  return u.href.endsWith("/") ? u.href : `${u.href}/`;
}

/** A holo link read: `{ label, stores }`. Throws `holo.link` for one that is not holo://blake3:<64 hex> with `from` stores. */
export function parseHoloLink(text, base) {
  const m = /^holo:\/\/(blake3:[0-9a-f]{64})\/?(?:\?(.*))?$/.exec(String(text ?? ""));
  if (!m) refuse("holo.link", `${text} is not a holo link: holo://blake3:<64 hex digits>, with ?from=<store> to name where it is kept`);
  const stores = [];
  for (const [name, value] of new URLSearchParams(m[2] ?? "")) {
    if (name !== "from") refuse("holo.link", `a holo link takes only from=<store>, not ${name}`);
    const url = storeUrl(value, base);
    if (!url) refuse("holo.link", `${value} is not a store: github:<owner>/<repo>[@<branch>], or an https address`);
    if (!stores.includes(url)) stores.push(url);
  }
  return { label: m[1], stores };
}

/** The stores this browser learned, most recent first. */
export function learnedStores(storage = globalThis.localStorage) {
  try { return (JSON.parse(storage?.getItem(LEARNED) ?? "[]") ?? []).map((s) => storeUrl(s)).filter(Boolean); } catch { return []; }
}

/** Remember `url` as a store this browser knows, most recent first. */
export function learnStore(url, storage = globalThis.localStorage) {
  if (!storeUrl(url)) return;
  try { storage?.setItem(LEARNED, JSON.stringify([url, ...learnedStores(storage).filter((s) => s !== url)].slice(0, 64))); } catch { /* not remembered */ }
}

/** The stores the page names beside it (stores.json: { "stores": [...] }), or none. */
export async function pageStores(base = globalThis.location?.href, f = globalThis.fetch) {
  try {
    const response = await f(new URL("./stores.json", base), { cache: "no-cache" });
    const listed = response.ok ? (await response.json())?.stores : [];
    return Array.isArray(listed) ? listed.map((s) => storeUrl(s, base)).filter(Boolean) : [];
  } catch { return []; }
}

/**
 * KappaSync over Prism stores: `fetch(label)` resolves `{ bytes, store }` for the first bytes a store serves that are
 * `label`, or null; `bound(key)` resolves `{ label, store }` for the first store whose `derived/<hex of key>` names a
 * label, or null. A store that does not answer, or answers with other bytes, is skipped.
 */
export function storeSync(stores, { fetch: f = globalThis.fetch } = {}) {
  const read = async (url) => {
    try {
      const response = await f(url, { cache: "no-store" });
      return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
    } catch { return null; }
  };
  return {
    stores: [...stores],
    async fetch(label) {
      if (!LABEL.test(label)) return null;
      for (const store of stores) {
        const bytes = await read(new URL(label.slice(7), store));
        if (bytes && labelOf(bytes) === label) return { bytes, store };
      }
      return null;
    },
    async bound(key) {
      if (!LABEL.test(key)) return null;
      for (const store of stores) {
        const bytes = await read(new URL(`derived/${key.slice(7)}`, store));
        const label = bytes ? new TextDecoder().decode(bytes).trim() : "";
        if (LABEL.test(label)) return { label, store };
      }
      return null;
    },
  };
}

/**
 * A model's proofs by its key, for prism-code's re-proof (`reprove(holo, { kernel, proofs })`): `{ get(key), put(key,
 * bytes) }`. Kept in this holospace's store, the bundle by its label and the key as a tag; a key this browser has no
 * proofs for is asked of `stores()` (the app's store first). Nothing given is trusted: Lean's kernel judges every
 * proof, each held to its statement, before a theorem is proved by it, and a bundle it does not accept is set aside.
 */
export function storeProofs({ store, stores = () => [], fetch: f = globalThis.fetch }) {
  const TAGS = "kappa/proofs";
  const keep = async (key, bytes) => {
    if (store.writable === false) return;
    const { label } = await store.putBlob(bytes);
    await store.setTag(TAGS, key.slice(7), label);
  };
  const proofs = {
    asked: 0,
    async get(key) {
      if (!LABEL.test(key)) return null;
      const label = await store.getTag(TAGS, key.slice(7)).catch(() => null);
      const kept = label ? await store.getBlob(label).catch(() => null) : null;
      if (kept) return kept;
      const list = await stores();
      if (!list.length) return null;
      proofs.asked += 1;
      const sync = storeSync(list, { fetch: f });
      const bound = await sync.bound(key);
      const found = bound ? await sync.fetch(bound.label) : null;
      if (!found) return null;
      await keep(key, found.bytes).catch(() => {});
      return found.bytes;
    },
    put: (key, bytes) => keep(key, bytes).catch(() => {}),
  };
  return proofs;
}
