# Holospace shell

The body of Holospace: one page and one service worker that open any Prism `.holo`, verify it, and run it only when the Holospace kernel says it is verified.

Status: early. This is Phase 2 of three. Nothing here is a product yet.

Live: https://hologram-technologies.github.io/holospace-shell/

## How it relates to the kernel

Every decision is made by the Holospace kernel, a proved Prism app published from https://github.com/Hologram-Technologies/holospace. This repository holds no rules of its own. `kernels/kernel.json` pins the kernel holo by SHA-256; the shell refuses to start on any other bytes, and replays the kernel's own acceptance vectors before asking it anything.

What the kernel proves is about its rules. That this code does what an answer says is tested here, not proved.

## What is here

- `kernel.mjs` opens the pinned kernel holo and exposes one `decide` per kernel: launch verdict, admission, isolation, capability gate, lifecycle.
- `open.mjs` reads four facts from an app's bytes, asks the launch verdict, and hands out the app only on "verified". Fetching by name asks admission what to do with each response.
- `host.mjs` is the decision path for holospaces: identity, lifecycle, storage and connections. The page runs every verified app in a holospace: its identity comes from the app and an architecture, the lifecycle kernel decides each start, suspend, resume and terminate, and each answer goes into a journal kept under that identity. State is in memory only, so it is lost on reload.
- `view.mjs` mounts a verified app's own View in a sandboxed frame with no network and no access to the shell, and answers its one request, `/_hologram/intent`, from the verified app.
- `shell.mjs`, `worker.mjs`, `sw.js` are the page, its worker, and the service worker that makes one visit enough to work offline.
- `spike/machine/` is a measurement spike, not product code: it boots the RISC-V emulator Hologram already publishes in a worker and times boot, suspend and resume (`node spike/machine/run.mjs chromium`). It is not part of the published page. Results are in the kernel repository's `docs/ARCHITECTURE.md`.
- `test/` compares the kernel with a second reading of each rule set on every request, checks the shell against the kernel, and opens every app in the Prism registry.

## Run it

Node 22 or later.

```
npm run collect        # fetch every app in the Prism registry, by hash
npm test               # kernel, open path, host, compatibility
npm run test:browser   # Chromium, Firefox, WebKit, online and offline (needs Playwright installed globally)
npm run precache       # write precache.json, then serve this folder with any static server
```

## Known limits

- Formats. Prism holo v4 and v5 both open, verify and mount their View; v5 is tested with PrismPM's own sample holos, since no registered app uses it yet. A Hologram archive that is not a Prism app, such as a "holo-game" carrying a ROM, is named as one and never opened. A stateful app is refused even when verified; no stateful holo is published anywhere, so that path is tested with a stand-in only.
- Signed statements a holo carries about its build are counted and shown, not checked.
- `fixtures/*.v5*.holo` are sample holos from the PrismPM repository (UOR Foundation, MIT or Apache-2.0).
- A View's images and other files beyond its HTML, stylesheet and script are not carried into the mount.
- In Firefox the View was checked with typed input after focusing the field in the test; a click from the test tool did not reach it. Worth a manual check in a real Firefox.
- WebKit here is Playwright's build, not Safari on a Mac or phone.
- Updating the kernel means replacing `kernels/holospace-kernel.holo` and its pin together.

## Licence

Licensed under either of the Apache License, Version 2.0 (`LICENSE-APACHE`) or the MIT licence (`LICENSE-MIT`), at your option.
`vendor/prism-code` is MIT, from the UOR Foundation; its licence is beside it.
The apps the compatibility suite fetches belong to their publishers and are not part of this repository.
