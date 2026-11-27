// The IDE, loaded into a holospace by one label (interface 6).
//
// Prism IDE is one artifact: a listing of its files, each with its BLAKE3 label and size, and the
// IDE's own label is the label of that listing's bytes. Nothing here trusts where the bytes come
// from. The listing is taken only if it is its label; a file is taken only if it is the label the
// listing gives it; and what was kept is checked again before the IDE is opened, so a byte changed
// in this browser's storage stops it loading.
//
// The files are kept in the Cache API under /ide/<64 hex of the label>/<path as listed>, where the
// shell's service worker answers them with no network. Two versions of the IDE never share an
// address. A listed file the first load did not bring (a worker, a theme) is admitted when it is
// first asked for: the service worker asks this module, which fetches it once and checks it.
import { labelOf } from "./store.mjs";

export const IDE_CACHE = "holospace-ide";
export const LISTING = "offline.json";
const LABEL = /^blake3:([0-9a-f]{64})$/;
const TYPES = Object.freeze({ html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", json: "application/json; charset=utf-8", wasm: "application/wasm", svg: "image/svg+xml", png: "image/png", woff2: "font/woff2", ttf: "font/ttf", txt: "text/plain; charset=utf-8", map: "application/json; charset=utf-8" });
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const typeOf = (path) => TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream";

/** A listed path: relative, forward slashes, nothing that could name a place outside the IDE's root. */
function listed(path) {
  return typeof path === "string" && path !== "" && path.length <= 1024 && !path.startsWith("/") && !/[\u0000-\u001f\u007f\\?#]/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Open an IDE by its label.
 *   label    the BLAKE3 label of the listing's bytes
 *   source   where its files are published; used once per file, and for nothing after
 *   byLabel  a folder under the source that serves every file at the 64 hex of its own BLAKE3 label, the
 *            listing included ("kappa/"). With it nothing is fetched by path, so a build that is no longer
 *            the site's newest is still found, for as long as the site keeps its files. Without it the
 *            listing is <source>offline.json and a file is <source><path as listed>: the newest build only.
 *   root     where this origin serves it: the folder that will hold ide/<hex>/…
 *   cache    a Cache (the Cache API's, by default)
 *   fetchBytes (url) -> Uint8Array
 *   entry    the page to open, as listed
 * Gives { label, hex, base, entry, listing, parts, admit(path), admitPart(name), check(), held() }.
 */
export async function openIde({ label, source, byLabel = null, root = new URL("./", globalThis.location?.href ?? "http://localhost/"), cache, fetchBytes, entry = "edit/ide/index.html" } = {}) {
  const hex = LABEL.exec(label ?? "")?.[1] ?? refuse("ide.label", `${JSON.stringify(label)} is not the BLAKE3 label of an IDE`);
  if (typeof source !== "string" || !/^https?:\/\//.test(source)) refuse("ide.source", `${JSON.stringify(source)} is not where an IDE is published`);
  const from = source.endsWith("/") ? source : `${source}/`;
  if (byLabel !== null && (typeof byLabel !== "string" || !byLabel.endsWith("/") || !listed(byLabel.slice(0, -1)))) refuse("ide.source", `${JSON.stringify(byLabel)} is not a folder of the source that serves files by their label`);
  // Where the bytes of a label are asked for: by the label's hex in the folder that serves by label, or else by the path given.
  const addressOf = (kappa, path) => (byLabel === null ? from + path : from + byLabel + kappa.slice(7));
  const base = new URL(`ide/${hex}/`, root).href;
  const store = cache ?? (await caches.open(IDE_CACHE));
  const get = fetchBytes ?? (async (url) => { const response = await fetch(url, { cache: "no-store" }); if (!response.ok) refuse("ide.fetch", `${url} answered ${response.status}`); return new Uint8Array(await response.arrayBuffer()); });
  const kept = async (path) => { const response = await store.match(base + path); return response ? new Uint8Array(await response.arrayBuffer()) : null; };
  const keep = (path, bytes) => store.put(base + path, new Response(bytes, { headers: { "content-type": typeOf(path), "content-length": String(bytes.length) } }));

  // The listing: from this browser if it holds it and it is still its label, else from the source, once.
  let bytes = await kept(LISTING);
  if (bytes !== null && labelOf(bytes) !== label) { await store.delete(base + LISTING); bytes = null; }
  if (bytes === null) {
    bytes = await get(addressOf(label, LISTING));
    if (labelOf(bytes) !== label) refuse("ide.listing", `the listing at ${addressOf(label, LISTING)} is ${labelOf(bytes)}, not ${label}`);
    await keep(LISTING, bytes);
  }
  let listing;
  try { listing = JSON.parse(new TextDecoder().decode(bytes)); } catch { refuse("ide.listing", "the listing is not JSON"); }
  if (listing === null || typeof listing !== "object" || listing.files === null || typeof listing.files !== "object") refuse("ide.listing", "the listing names no files");
  for (const [path, file] of Object.entries(listing.files)) {
    if (!listed(path) || !LABEL.test(file?.kappa ?? "") || !Number.isSafeInteger(file.bytes) || file.bytes < 0) refuse("ide.listing", `the listing's entry ${JSON.stringify(path)} is not a path, a label and a size`);
  }
  if (!listing.files[entry]) refuse("ide.entry", `${entry} is not a file of this IDE`);
  const parts = {};
  for (const [name, paths] of Object.entries(listing.parts ?? {})) {
    if (!Array.isArray(paths) || paths.some((path) => !listing.files[path])) refuse("ide.listing", `the listing's part ${JSON.stringify(name)} names a file it does not list`);
    parts[name] = Object.freeze([...paths]);
  }
  // Where the source is, for the service worker's sake: a file asked for with no page to ask is not fetched.
  await store.put(`${base}.source`, new Response(from));

  /** Is this the file the listing names? */
  const is = (path, data) => data.length === listing.files[path].bytes && labelOf(data) === listing.files[path].kappa;
  /** Take one listed file: from this browser if it is still its label, else from the source, once. null for a path not listed. */
  async function admit(path) {
    if (!Object.hasOwn(listing.files, path)) return null;
    const held = await kept(path);
    if (held !== null && is(path, held)) return { path, bytes: held.length, from: "kept" };
    if (held !== null) await store.delete(base + path);
    const data = await get(addressOf(listing.files[path].kappa, path));
    if (!is(path, data)) refuse("ide.altered", `${path} from ${from} is not the file this IDE lists`);
    await keep(path, data);
    return { path, bytes: data.length, from: "source" };
  }
  /** Take every file of a part, several at a time. */
  async function admitPart(name, { parallel = 8 } = {}) {
    const paths = [...(parts[name] ?? refuse("ide.part", `this IDE has no part ${JSON.stringify(name)}`))];
    const out = { files: paths.length, bytes: 0, fetched: 0 };
    const work = async () => { for (let path = paths.pop(); path !== undefined; path = paths.pop()) { const taken = await admit(path); out.bytes += taken.bytes; out.fetched += taken.from === "source" ? 1 : 0; } };
    await Promise.all(Array.from({ length: parallel }, work));
    return out;
  }
  /**
   * Every file held, checked against the listing again. A file that is no longer its label is
   * discarded and named: it is never served, and the IDE is not opened on it.
   */
  async function check({ parallel = 8 } = {}) {
    const altered = [];
    let checked = 0;
    const paths = Object.keys(listing.files);
    // Several at a time: reading a kept file back is a wait on the browser, not work here.
    const work = async () => {
      for (let path = paths.pop(); path !== undefined; path = paths.pop()) {
        const held = await kept(path);
        if (held === null) continue;
        checked += 1;
        if (!is(path, held)) { altered.push(path); await store.delete(base + path); }
      }
    };
    await Promise.all(Array.from({ length: parallel }, work));
    return { checked, altered: altered.sort() };
  }
  const held = async () => { let count = 0; for (const path of Object.keys(listing.files)) if ((await store.match(base + path)) !== undefined) count += 1; return count; };
  return Object.freeze({ label, hex, base, entry: base + entry, source: from, listing, parts: Object.freeze(parts), admit, admitPart, check, held });
}

/**
 * Answer the service worker when it is asked for a listed file this browser does not hold yet:
 * the file is admitted here, by its label, and the worker then finds it. Returns the remover.
 */
export function serveAdmissions(ide, container = globalThis.navigator?.serviceWorker) {
  if (!container) return () => {};
  const onMessage = async (event) => {
    const asked = event.data?.holospaceIdeAdmit;
    if (!asked || asked.hex !== ide.hex) return;
    let reply;
    try { reply = { ok: (await ide.admit(asked.path)) !== null }; } catch (error) { reply = { ok: false, error: error?.code ?? "ide.fetch" }; }
    event.ports[0]?.postMessage(reply);
  };
  container.addEventListener("message", onMessage);
  container.startMessages?.();
  return () => container.removeEventListener("message", onMessage);
}

/**
 * Which IDE a holospace page opens. A link that names one (`ide`, with its `source`) is taken as it
 * is. A link that names none gets the page's default: `ide.json` at the page's own root,
 * { label, source, store, commit }, published with the page and so trusted as the page's own code is. The
 * label is what is trusted either way: the source only says where to fetch, and every file fetched
 * is held to the listing the label names. The answer is { label, source, from } or null: a default
 * that is not a BLAKE3 label with an https source is no default, and the page then offers no IDE.
 */
export function chooseIde(link, fallback) {
  const LABEL = /^blake3:[0-9a-f]{64}$/;
  const folder = (value) => (typeof value === "string" && value !== "" ? value : null);
  if (typeof link?.label === "string" && link.label !== "") return LABEL.test(link.label) ? { label: link.label, source: link.source ?? "", byLabel: folder(link.store), from: "link" } : null;
  if (fallback === null || typeof fallback !== "object" || !LABEL.test(fallback.label ?? "")) return null;
  let source;
  try { source = new URL(fallback.source); } catch { return null; }
  // https, or this machine's own loopback, which the browser treats as a secure context: localhost, *.localhost,
  // any of 127.0.0.0/8, or [::1].
  const loopback = source.hostname === "localhost" || source.hostname.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(source.hostname) || source.hostname === "[::1]";
  if (source.protocol !== "https:" && !loopback) return null;
  return { label: fallback.label, source: source.href, byLabel: folder(fallback.store), from: "ide.json", commit: typeof fallback.commit === "string" ? fallback.commit : null };
}
