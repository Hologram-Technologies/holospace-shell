// The service worker. precache.json (written by precache.mjs) lists every
// file of the shell, the SHA-256 of each, and a version that is the hash of
// them all. Install keeps the whole list, so one visit is enough to open the
// shell with no network: the page and its modules load before any worker
// controls them, and would otherwise never pass through here. Apps are kept
// as they pass.
//
// A navigation is where a page begins, so it is where a release is chosen.
// It asks the site for precache.json, waiting a moment at most. A version not
// held is kept whole first, copying from a held release every file whose
// bytes it already has, so only what changed is fetched; the page then opens
// on it, so a deploy is seen on the next load. With no network, or no answer
// in time, the page opens on the newest whole release held, and a newer one
// is looked for in the background and the page told. A page never mixes two
// releases: everything it and its workers ask for is answered from the one
// it opened on, and a release is dropped only once no page known to use it
// is open. Nothing here decides anything about an app.
//
// What precache.json lists under `later` (what runs a program, and the terminal) is not kept at install: it is kept
// as it is first asked, like an app. A release being kept takes each such file from a held release that has the same
// bytes (by its sum), and fetches none of them, so what a browser has used stays usable offline across a deploy.
const MANIFEST = "./precache.json";
const PREFIX = "holospace-shell-";
// How long a navigation waits for precache.json before it opens on what is held.
const ASK = 3000;
// A release is whole once this entry is in its cache; one that is still being kept is never used.
// The entry holds the release's manifest, so a later release can tell which files it shares.
const WHOLE = "./__whole";

let current = null;
/** Each page (and worker a page started) by client id, to the release it opened on. */
const releaseOf = new Map();
/** Releases being kept now, by cache name. */
const keeping = new Map();

async function manifest(wait) {
  const response = await fetch(MANIFEST, { cache: "no-store", ...(wait === undefined ? {} : { signal: AbortSignal.timeout(wait) }) });
  if (!response.ok) throw new Error(`precache.json: HTTP ${response.status}`);
  return response.json();
}

/** The manifest a whole release was kept from, or null when it is not whole. A release kept by an earlier worker holds only its version: it lists nothing. */
async function wholeManifest(name) {
  if (!(await caches.has(name))) return null;
  const entry = await (await caches.open(name)).match(WHOLE);
  if (!entry) return null;
  const text = await entry.text();
  try { const kept = JSON.parse(text); if (kept && Array.isArray(kept.files)) return kept; } catch { /* the earlier form */ }
  return { version: text, files: null, sums: {} };
}

const address = (file) => { const url = new URL(file, location.href); return url.origin + url.pathname; };

/** A copy of `file` from a held release whose bytes are `sum`, or null. */
async function copyOf(file, sum) {
  for (const name of await caches.keys()) {
    if (!name.startsWith(PREFIX)) continue;
    const kept = await wholeManifest(name);
    if (kept?.sums?.[file] !== sum) continue;
    const response = await (await caches.open(name)).match(file);
    if (response) return response;
  }
  return null;
}

/** Keep every file of a release beside the others. Returns its cache's name. */
function keep(release) {
  const name = PREFIX + release.version;
  if (!keeping.has(name)) {
    keeping.set(name, (async () => {
      const cache = await caches.open(name);
      if (await cache.match(WHOLE)) return name;
      const sums = release.sums ?? {};
      await Promise.all(release.files.map(async (file) => {
        const copy = typeof sums[file] === "string" ? await copyOf(file, sums[file]) : null;
        if (copy) return cache.put(file, copy);
        const response = await fetch(new Request(file, { cache: "no-store" }));
        if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
        await cache.put(file, response);
      }));
      const later = Array.isArray(release.later) ? release.later : [];
      await Promise.all(later.map(async (file) => {
        const copy = typeof sums[file] === "string" ? await copyOf(file, sums[file]) : null;
        if (copy) await cache.put(file, copy);
      }));
      await cache.put(WHOLE, new Response(JSON.stringify({ version: release.version, files: release.files, later, sums }), { headers: { "content-type": "application/json" } }));
      return name;
    })().finally(() => keeping.delete(name)));
  }
  return keeping.get(name);
}

/** The newest whole release held, or null. */
async function newest() {
  let found = null;
  for (const name of await caches.keys()) if (name.startsWith(PREFIX) && (await wholeManifest(name))) found = name;
  return found;
}

/** Drop every release no open page is known to use, and none being kept. `fresh` is a page just opened, not yet among the clients. */
async function drop(fresh) {
  const open = new Set((await self.clients.matchAll({ type: "all", includeUncontrolled: true })).map((client) => client.id));
  for (const id of [...releaseOf.keys()]) if (id !== fresh && !open.has(id)) releaseOf.delete(id);
  const used = new Set([current, ...releaseOf.values(), ...keeping.keys()]);
  for (const name of await caches.keys()) if (name.startsWith(PREFIX) && !used.has(name)) await caches.delete(name);
}

/** Read precache.json; a release not held is kept whole, and every page is told it is there. */
async function lookForRelease() {
  const latest = await manifest();
  const name = PREFIX + latest.version;
  if (name === current || (await wholeManifest(name))) return;
  await keep(latest);
  for (const client of await self.clients.matchAll({ includeUncontrolled: true })) client.postMessage({ holospaceRelease: latest.version });
}

/** The release a request is answered from: its page's, or else the one in use. */
async function releaseFor(clientId) {
  const mine = releaseOf.get(clientId) ?? current;
  if (mine !== null && mine !== undefined && (await wholeManifest(mine))) return mine;
  current = (await newest()) ?? (await keep(await manifest()));
  return current;
}

self.addEventListener("install", (event) => event.waitUntil(manifest().then(keep).then(() => self.skipWaiting())));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// An IDE loaded into a holospace (ide.mjs): its files live under ide/<label>/, each admitted by the
// BLAKE3 label its listing gives it and kept in one cache. They are answered from there and nowhere
// else. A listed file not held yet is asked of the page, which admits it by its label; this worker
// fetches none of them itself, so nothing reaches a page from here that was not checked.
const IDE = /\/ide\/([0-9a-f]{64})\/([^?#]*)/;
const IDE_CACHE = "holospace-ide";
async function askPage(hex, path) {
  // The pages of this origin that are not themselves a framed IDE: one of them holds this IDE.
  const pages = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((page) => !IDE.test(new URL(page.url).pathname));
  if (pages.length === 0) return false;
  // True as soon as one page has admitted the file; false once every page has said no, or said nothing for long.
  return new Promise((settle) => {
    let waiting = pages.length;
    const no = () => { waiting -= 1; if (waiting === 0) settle(false); };
    for (const page of pages) {
      const channel = new MessageChannel();
      let answered = false;
      const once = (ok) => { if (answered) return; answered = true; if (ok) settle(true); else no(); };
      channel.port1.onmessage = ({ data }) => once(data?.ok === true);
      page.postMessage({ holospaceIdeAdmit: { hex, path } }, [channel.port2]);
      setTimeout(() => once(false), 30000);
    }
  });
}
async function ideFile(request, hex, path) {
  const at = path === "" || path.endsWith("/") ? `${path}index.html` : path;
  const key = new URL(`ide/${hex}/${at}`, self.registration.scope).href;
  const cache = await caches.open(IDE_CACHE);
  let kept = await cache.match(key);
  if (!kept && (await askPage(hex, at))) kept = await cache.match(key);
  return kept ?? new Response("not a file of this IDE, or not held and not reachable now", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
}

// A request this worker cannot answer from what it holds is asked of the network. With no network that fails, and the
// page is given a failed fetch (a network error), as it would be with no worker. The failure is not thrown out of
// respondWith: WebKit reports that as an error of the page's own, and ends a navigation answered that way inside the
// engine ("internal error") where a network error is only a page that did not load.
const reach = (request) => fetch(request).catch(() => Response.error());

async function navigate(event) {
  const { request } = event;
  let name = null;
  try {
    name = await keep(await manifest(ASK));
  } catch {
    // No network, no answer in time, or a file of the new release not reachable: what is held stands, and a newer one is looked for.
    name = await newest();
    event.waitUntil(lookForRelease().catch(() => { /* no network: the held release stands */ }));
  }
  if (name === null) return reach(request);
  current = name;
  if (event.resultingClientId) releaseOf.set(event.resultingClientId, name);
  event.waitUntil(drop(event.resultingClientId).catch(() => {}));
  return (await (await caches.open(name)).match(request, { ignoreSearch: true })) ?? reach(request);
}

// A file the release does not list (an app, ide.json, origin.json) is kept as it passes. A setting the page asks to
// revalidate (no-cache, reload: ide.json, origin.json) is fetched fresh, and the kept copy answers only when there is
// no network; a file the release lists never is. Bytes asked for no-store are checked against their label by the page,
// so a kept copy is as good as the site's and is answered first, as it always was.
const FRESH = new Set(["no-cache", "reload"]);
async function answer(event) {
  const { request } = event;
  const name = await releaseFor(event.clientId);
  // A worker a page starts runs on that page's release.
  if (event.resultingClientId) releaseOf.set(event.resultingClientId, name);
  const cache = await caches.open(name);
  const files = (await wholeManifest(name))?.files;
  const later = (await wholeManifest(name))?.later;
  const listed = Array.isArray(files) && [...files, ...(Array.isArray(later) ? later : [])].some((file) => address(file) === address(request.url));
  const kept = await cache.match(request);
  const keepIt = (response) => { if (response.ok && !request.url.endsWith("/precache.json")) return cache.put(request, response.clone()); };
  if (listed || !Array.isArray(files) || !FRESH.has(request.cache)) {
    if (kept) return kept;
    const response = await reach(request);
    if (response.type !== "error") await keepIt(response);
    return response;
  }
  const response = await reach(request);
  if (response.type === "error") return kept ?? response;
  if (response.status === 404) await cache.delete(request);
  else await keepIt(response);
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== location.origin) return;
  // The local prism-code server's own answers (its project listing, its live events: dev.mjs) are its, now, never kept:
  // an event stream kept here would never end.
  if (new URL(request.url).pathname.startsWith("/_hologram/")) return;
  const ide =IDE.exec(new URL(request.url).pathname);
  if (ide) return event.respondWith(ideFile(request, ide[1], ide[2]));
  event.respondWith(request.mode === "navigate" ? navigate(event) : answer(event));
});
