// This repository is retired. The shell lives in Hologram-Technologies/holospace, under shell/, and is published at
// https://hologram-technologies.github.io/holospace/. Run on the assembled site (node retire.mjs _site), it turns this
// site's pages into forwards there, with their query and hash, so a link an app printed (space.html#app=...) opens the
// one Holospace. Every other file stays, so a module or frame an app already pins here still loads. The service worker
// is replaced by one that removes itself and its caches, so a returning visitor is not held on this copy.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const site = process.argv[2] ?? "_site";
const HOME = "https://hologram-technologies.github.io/holospace/";
for (const page of ["index.html", "space.html", "view.html"]) {
  const to = HOME + page;
  writeFileSync(join(site, page), `<!doctype html><meta charset="utf-8"><title>Holospace has moved</title><script>location.replace(${JSON.stringify(to)} + location.search + location.hash)</script><p>Holospace is now at <a href="${to}">${to}</a>.</p>\n`);
}
writeFileSync(join(site, "sw.js"), `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  for (const key of await caches.keys()) await caches.delete(key);
  await self.registration.unregister();
  for (const client of await self.clients.matchAll({ type: "window" })) client.navigate(client.url);
})()));
`);
console.log(`retire: ${site} forwards to ${HOME}`);
