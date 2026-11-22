// The service worker. precache.json (written by precache.mjs) lists every
// file of the shell and a version that is the hash of them all. Install keeps
// the whole list, so one visit is enough to open the shell with no network:
// the page and its modules load before any worker controls them, and would
// otherwise never pass through here. Apps are kept as they pass.
//
// A returning visit is answered from the release this browser holds, with no
// network at all. While the page loads, precache.json is read in the
// background; a version not held is kept whole beside the one in use and the
// page is told, and the next navigation moves to it. A page never mixes two
// releases: the one it started with stays until it is left. Nothing here
// decides anything about an app.
const MANIFEST = "./precache.json";
const PREFIX = "holospace-shell-";
let current = null;

async function manifest() {
  const response = await fetch(MANIFEST, { cache: "no-store" });
  if (!response.ok) throw new Error(`precache.json: HTTP ${response.status}`);
  return response.json();
}

// A release is whole once this entry is in its cache; one that is still being kept is never used.
const WHOLE = "./__whole";

/** Keep every file of a release beside the others. Returns its cache's name. */
async function keep({ version, files }) {
  const name = PREFIX + version;
  const cache = await caches.open(name);
  if (!(await cache.match(WHOLE))) {
    await cache.addAll(files.map((file) => new Request(file, { cache: "no-store" })));
    await cache.put(WHOLE, new Response(version));
  }
  return name;
}

/** The newest whole release held, or null. With `settle`, it becomes the one in use and the others are dropped. */
async function newest({ settle = false } = {}) {
  let found = null;
  for (const name of await caches.keys()) {
    if (name.startsWith(PREFIX) && (await (await caches.open(name)).match(WHOLE))) found = name;
  }
  if (settle && found !== null) {
    current = found;
    for (const other of await caches.keys()) if (other.startsWith(PREFIX) && other !== found) await caches.delete(other);
  }
  return found;
}

async function cacheName() {
  current ??= (await newest()) ?? (await keep(await manifest()));
  return current;
}

/** Read precache.json; a release not held is kept whole, and every page is told it is there. */
async function lookForRelease() {
  const latest = await manifest();
  const name = PREFIX + latest.version;
  if (name === (await newest())) return;
  await keep(latest);
  for (const client of await self.clients.matchAll({ includeUncontrolled: true })) client.postMessage({ holospaceRelease: latest.version });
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

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== location.origin) return;
  const ide = IDE.exec(new URL(request.url).pathname);
  if (ide) return event.respondWith(ideFile(request, ide[1], ide[2]));
  event.respondWith((async () => {
    if (request.mode === "navigate") {
      // A navigation is where a page begins, so it is where the newest whole release is taken up.
      const name = await newest({ settle: true });
      const kept = name === null ? undefined : await (await caches.open(name)).match(request, { ignoreSearch: true });
      event.waitUntil(lookForRelease().catch(() => { /* no network: the held release stands */ }));
      if (kept) return kept;
      return fetch(request);
    }
    const cache = await caches.open(await cacheName());
    const kept = await cache.match(request);
    if (kept) return kept;
    const response = await fetch(request);
    if (response.ok && !request.url.endsWith("/precache.json")) cache.put(request, response.clone());
    return response;
  })());
});
