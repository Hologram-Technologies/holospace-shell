// The service worker. precache.json (written by precache.mjs) lists every
// file of the shell and a version that is the hash of them all. Install keeps
// the whole list, so one visit is enough to open the shell with no network:
// the page and its modules load before any worker controls them, and would
// otherwise never pass through here. Apps are kept as they pass.
//
// This file's bytes do not change between releases, so the browser installs
// no new worker for one. Each navigation that reaches the network therefore
// also reads precache.json, and a version this worker does not hold becomes
// its cache before the page is answered. Nothing here decides anything about
// an app.
const MANIFEST = "./precache.json";
const PREFIX = "holospace-shell-";
let current = null;

async function manifest() {
  const response = await fetch(MANIFEST, { cache: "no-store" });
  if (!response.ok) throw new Error(`precache.json: HTTP ${response.status}`);
  return response.json();
}

/** Keep every file of this release, then drop the earlier releases. */
async function keep({ version, files }) {
  const name = PREFIX + version;
  if (!(await caches.has(name))) {
    const cache = await caches.open(name);
    await cache.addAll(files.map((file) => new Request(file, { cache: "no-store" })));
  }
  current = name;
  for (const other of await caches.keys()) if (other.startsWith(PREFIX) && other !== name) await caches.delete(other);
  return name;
}

async function cacheName() {
  if (current) return current;
  const held = (await caches.keys()).filter((name) => name.startsWith(PREFIX));
  current = held[held.length - 1] ?? null;
  return current ?? keep(await manifest());
}

self.addEventListener("install", (event) => event.waitUntil(manifest().then(keep).then(() => self.skipWaiting())));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== location.origin) return;
  event.respondWith((async () => {
    if (request.mode === "navigate") {
      try {
        const response = await fetch(request);
        // A new release is taken whole before its page is answered.
        try {
          const latest = await manifest();
          if (PREFIX + latest.version !== (await cacheName())) await keep(latest);
        } catch { /* the page still answers; the release is taken on a later visit */ }
        return response;
      } catch (error) {
        const kept = await (await caches.open(await cacheName())).match(request, { ignoreSearch: true });
        if (kept) return kept;
        throw error;
      }
    }
    const cache = await caches.open(await cacheName());
    const kept = await cache.match(request);
    if (kept) return kept;
    const response = await fetch(request);
    if (response.ok && !request.url.endsWith("/precache.json")) cache.put(request, response.clone());
    return response;
  })());
});
