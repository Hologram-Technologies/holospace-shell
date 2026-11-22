# Holospace shell

The body of Holospace: one page and one service worker that open any Prism `.holo`, verify it, and run it only when the Holospace kernel says it is verified.

Status: early. This is Phase 2 of three. Nothing here is a product yet.

Live: https://hologram-technologies.github.io/holospace-shell/

## How it relates to the kernel

Every decision is made by the Holospace kernel, a proved Prism app published from https://github.com/Hologram-Technologies/holospace. This repository holds no rules of its own. `kernels/kernel.json` pins the kernel holo by SHA-256; the shell refuses to start on any other bytes, and replays the kernel's own acceptance vectors before asking it anything.

What the kernel proves is about its rules. That this code does what an answer says is tested here, not proved.

## What is here

- `kernel.mjs` opens the pinned kernel holo and exposes one `decide` per kernel: launch verdict, admission, isolation, capability gate, lifecycle.
- `open.mjs` reads five facts from an app's bytes (seal, members, provenance, acceptance vectors, signature), asks the launch verdict, and hands out the app only on "verified". No reader can judge a holo's signed statements yet, so the signature fact is only ever "absent" or "unjudged", and an app that carries statements is blocked. None of the 16 registered apps carries any. Fetching by name asks admission what to do with each response.
- `host.mjs` is the decision path for holospaces: identity, lifecycle, storage and connections. The page runs every verified app in a holospace: its identity comes from the app and an architecture, the lifecycle kernel decides each start, suspend, resume and terminate, and each answer goes into a journal kept under that identity. What is durable is the last suspend: a holospace that was running when the page went away comes back at its last suspend, or fresh if it never had one.
- `session.mjs` runs a stateful app, one of the session world `hologram:guest/core-wasm@2`. A step is one request and zero or more responses, and a failed step ends the session. No guest memory is saved: the holospace's journal is kept, and after a suspend, a resume or a reload the session is rebuilt by giving a fresh instance the same requests in order. Each rebuilt answer is compared with the journaled one, and a difference refuses the session. A stateful app has no View here. No stateful app is published yet, so this is tested with `fixtures/SessionProbe.holo`, a test input that `test/session-probe/build.mjs` makes from prism-code's session probe; it is not a published app and no proof covers it.
- `pin.mjs` and the `pin` workflow propose the kernel pin. Once a day the workflow fetches the published kernel; when its bytes are not the pinned ones it checks that they verify and pass their own vectors, runs the shell's tests on them, and opens a pull request that says what passed, as a draft when anything failed. It never merges. `npm run pin` does the same on a developer machine. This repository does not let workflows open pull requests, so the workflow pushes the branch and opens an issue with the link that opens one by hand.
- The editor is Prism IDE; this repository ships none. It supplies what the IDE's workbench mounts:
  - `workspace.mjs` is a file system provider (stat, readDirectory, readFile, writeFile, createDirectory, delete, rename) over a folder, with one path rule: anything that could name a place outside the folder is refused before it reaches the folder.
  - `machine-worker.mjs` answers it for a running machine's `/workspace`, shared with the guest over virtio-9p: a file saved by the editor is the file the guest reads, and the reverse, for a whole tree. The files are the machine's state and come back with its snapshot. On the page it is `window.holospace.linux.fs`.
  - `workspace-store.mjs` answers it from the durable store, for editing with no machine: a workspace is a tag naming an OCI manifest whose layers are the files, each a blob under its κ-label. A save moves the tag only if no other tab moved it first.
  - `workbench.mjs` turns either into the provider Prism IDE's workbench takes (`registerFileSystemOverlay` of monaco-vscode-api, files at `file:///workspace/…`), with the workbench's own numbers, error names and change events, and without importing the workbench. A file's time is when the provider last saw its content change, and while the workbench watches, the folder is compared with what it was once a second, so a change made behind it (a program in the machine, another tab) is announced. It has been run under the workbench's own file service, as monaco-vscode-api 39.0.5 ships it, the version Prism IDE pins (`node test/workbench-mount.mjs <node_modules/@codingame>`): create, read, save, a save refused because another tab changed the file, folders, move, copy, delete, the refusals and a watched change, 20 of 20. It has not been mounted in the IDE's page yet.
  - `writeFiles({ path: bytes })` puts many files in as one change. In a stored workspace that is one manifest and one move of the tag, all of the files or none; in a machine's folder they are written one after another.
  - `storage(space)` is a holospace's own storage: a folder kept under its identity, which the gate kernel lets it read and write with no grant, when it declares read and write and the user has not refused it. Nothing else is reached through it, and another holospace's storage is another folder. This is the rule Prism IDE's own gate has, so the IDE can ask this one instead.
  - `extensionGate(facts)` answers for an editor extension from the editor's own facts (the resource, what its manifest declares, the user's standing yes or no, trusted, the target's path with the workspace's root and the extension's own storage roots). It says where the target is (its own storage, the workspace, outside) and hands back the kernel's word unchanged, `ask` included. For every request Prism IDE's own gate can be asked on the tab route, 288 of them, it gives that gate's answer; a path that could name another place than it says is outside.
  - The capability gate is asked on every file request made for a holospace (`workspace(name, { space })`, `gated(provider, space)`): "read" for stat, list and read, "write" for the rest, both ends of a rename. Only "allow" reaches the folder; "ask" and "deny" are a refusal that carries the word. A path outside the folder is refused before the gate is asked.
- An app is opened by link: `#blake3:<label>` for one this browser holds, `#sha256:<hex>@https://…` for one fetched by name. The bytes are checked against the name and judged by the launch verdict before anything runs, so a link chooses what is opened and never whether it is trusted.
- Starting. The worker and everything it imports are served as one file, `worker.bundle.mjs`, made by `bundle.mjs` with a pinned esbuild and not kept in the repository; the sources beside it are what it is made from. The service worker answers a returning visit from the release this browser holds, with no network, and reads `precache.json` in the background: a newer release is kept whole beside the one in use, the page says so, and the next visit moves to it. So a new release, a new kernel pin included, takes effect one visit later than it is published. `npm run measure` measures the published page against the budgets below.
- `holospace.mjs` is all of this as a library: the one module another page, Prism IDE first, imports. `openHolospace()` opens the pinned kernel and the store and gives the agreed interfaces: files (`workspace(name)`, `workbench(provider)`), open and run (`open(bytes)`, `run(opened)` for one request or a session with its journal), the store, and permission (`permission(line)`, one request line of eight words to the gate kernel: resource, declared, denied, trusted, inscope, granted, route, own). `holospace.bundle.mjs` is the same in one request. Published at https://hologram-technologies.github.io/holospace-shell/holospace.bundle.mjs; the store belongs to the page that imports it. `library.json` beside it names the four files another site needs to carry the library (the bundle, the store's worker as one file, the kernel's pin and the kernel holo), each by its BLAKE3 label and size, with the commit they were built from and the names the store uses in the importing origin's storage. A site copies those files, holds each to its label, and gives their folder to `openHolospace({ base })`; nothing is then fetched from this site. A page that serves only those four files is tested in three browsers. The site serves only its latest build; each build is also a release of this repository tagged `library-<commit>`, with `library.json` and the four files as assets, at addresses that do not change, so a pin by label keeps resolving after the next publish.
- `view.mjs` mounts a verified app's own View in a sandboxed frame with no network and no access to the shell, and answers its one request, `/_hologram/intent`, from the verified app.
- `shell.mjs`, `worker.mjs`, `sw.js` are the page, its worker, and the service worker that makes one visit enough to work offline.
- `machine/` and `machine-worker.mjs` are the Linux machine. `machine/base.json` pins, by SHA-256, the emulator, kernel and root layer (Hologram's, fetched from its published holospaces site) and the snapshot that booting them gives. `npm run machine` rebuilds that snapshot and refuses any other bytes; the boot is deterministic. A visitor never boots: the page asks the lifecycle kernel to start the machine's holospace, fetches the snapshot by name through admission, checks it against the pin and resumes it in its own worker. Suspend and resume are the kernel's to allow. Each suspend is kept in the durable store, so a suspended machine survives a reload.
- `store.mjs` is the durable store. It is serverless and lives in the browser (the Origin Private File System, with the Cache API where a worker has no file system), and it is laid out as a kappa-registry (https://github.com/UOR-Foundation/kappa-registry) lays out its own: a blob under its κ-label, `blake3:` and 64 lowercase hex digits, at `blobs/blake3/<hex 0..2>/<hex 2..4>/<hex>`; anything large as an OCI image manifest whose layers are 256 KiB chunks named by κ-label; and tags that point at manifests. Empty and unchanged chunks are stored once, so a machine's 540 MB snapshot costs about 39 MB the first time and only what changed after. Every blob read is hashed again and the admission kernel decides; damaged storage is discarded, never used. Each holospace has one tag, under a repository named by its identity.
- Opened apps are kept. A verified app is stored under its κ-label, with a SHA-256 name it was asked for by kept as a checked alias, and is reopened from the store by either name with no network. The page lists the apps in the Prism registry, whose index is checked against the SHA-256 its pointer names, and opens each by name through admission.
- Requests are text, with the Prism app page's convention for bytes: text that starts with `hex:` stands for those raw bytes, and an answer that is not UTF-8 is shown the same way.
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

## Latency budgets, measured

`npm run measure` on the published page, 2026-11-21, one Windows desktop, headless, five runs each: the median, with the least and most in brackets. These are measurements on one machine, not benchmarks.

| | Budget | Chromium 141 | Firefox 142 | WebKit 26 (Playwright's) |
|---|---|---|---|---|
| Shell, returning visit | 300 ms | 74 ms (72 to 90) | 217 ms (194 to 232) | 167 ms (152 to 182) |
| Prism app, never held | 1000 ms | 330 ms (189 to 602) | 448 ms (285 to 1478) | 216 ms (86 to 570) |
| Prism app, from the store | 100 ms | 25 ms (16 to 402) | 87 ms (69 to 1277) | 42 ms (36 to 414) |
| Shell, first visit | none set | 4200 ms | 1081 ms | 812 ms |

Every median is within its budget. The worst single run is not: in each engine the first app opened after a start took 0.4 to 1.5 s, the cost of the first guest compiled in a new worker. Before the worker was bundled and the service worker stopped waiting on the network, the returning visit took 237, 378 and 444 ms. Not measured: memory, any phone, Safari itself.

## Known limits

- Storage compatibility with kappa-registry covers labels, the blob path layout, manifests and tags. It has not been exercised against a live registry: nothing here pushes or pulls, and a registry's database, identities and capabilities are not modelled. The live registry at registry.uor.foundation did not serve a blob by its BLAKE3 label when it had been pushed under SHA-256.
- A tag is the one thing not named by its content, so storage that is edited could point a holospace back at an older state of its own. It cannot point it at another holospace's: a state records the identity it was written for.
- BLAKE3 runs in JavaScript at about 40 MB a second, which is most of the cost of a suspend. Firefox takes 9 to 15 s to suspend where the others take 2 to 4.
- The Linux machine downloads about 15 MB the first time and holds a 540 MB snapshot in memory while resuming. The terminal is a plain text view: programs that draw with cursor movement will look wrong. The machine has no network.
- The emulator, kernel and root layer are Hologram's published binaries, redistributed from this page as built files. The kernel and BusyBox are GPL software; their licences and source offers need to be stated before this is more than a preview.
- Holo v6 (BLAKE3 names and seal, ADR-018) opens, verifies and runs, with the reader of prism-code 0.10.5. No builder writes one yet, so it is tested with v6 holos made from the v5 samples by that reader's own upgrade, in Node only; no v6 from a real builder and no browser run of one exists.
- Formats. Prism holo v4, v5 and v6 open, verify and mount their View; v5 is tested with PrismPM's own sample holos, since no registered app uses it yet. A Hologram archive that is not a Prism app, such as a "holo-game" carrying a ROM, is named as one and never opened. A stateful app runs as a session; no stateful holo is published anywhere, so that path is tested with a fixture made here.
- Signed statements a holo carries about its build cannot be judged by any reader yet, so an app that carries them is blocked. No signature is ever reported as valid.
- "Verified" is about the bytes: they are the published ones, they agree with their own record, and they answer their own acceptance vectors. It does not say the guest was proved to follow its model; no build route proves that today. The page says how each holo's record says it was built, which is the holo's own statement.
- A session's journal is replayed in full to rebuild it. It is bounded at 10,000 steps, past which the session takes no more; nothing compacts it.
- The file providers have not been mounted in Prism IDE's page: that is the IDE's step. Under the workbench's file service they were run in Node only.
- The gate is asked for a holospace. The page that imports the library owns the store and is not asked. Which storage is a holospace's own is said by this code, from its identity (`ownStorageOf`); the kernel proves what follows from that word, and that the word is said correctly is tested here, not proved.
- A machine does not announce a change; it is found by comparing the folder once a second while the workbench watches, reading each file of at most 256 KiB to name its content. A larger file there is compared by size, the comparison stops at 500 entries, and what that costs on a large tree is not measured.
- A file's time does not outlast the page: after a reload every file has the time of the load.
- `fixtures/*.v5*.holo` are sample holos from the PrismPM repository (UOR Foundation, MIT or Apache-2.0).
- `fixtures/evaluator-*.holo` are holos built with nothing compiled, by prism-code's evaluator-guest path at UOR-Foundation/prismpm `705a5c3`, from the sample snapshots that repository carries. They open, verify and run here unchanged. That path is not in a published prism-code yet, and PrismPM's own Rust reader refuses their provenance record for its `builder` field; this shell's reader accepts it.
- A View's images are carried into the mount as data: URLs (tested on the assembled document; no published app carries one to test in a browser). Fonts and other files are not. A View over 4 MB is refused.
- In Firefox the View was checked with typed input after focusing the field in the test; a click from the test tool did not reach it. Worth a manual check in a real Firefox.
- WebKit here is Playwright's build, not Safari on a Mac or phone. In that build a worker has no file system, so the store uses the Cache API, and on a page with no service worker (the library imported by another page) what the cache held was gone after a reload. The shell's own page, which has a service worker, keeps its store across reloads there. Whether Safari itself behaves so is not known.
- The store checks a backing before using it, by writing a few bytes and reading them back, and takes the next one if they do not come back; it cannot see storage the browser discards later.
- A new kernel is proposed by the `pin` workflow and taken by opening and merging the pull request its issue links to; that path has not run yet.

## Licence

Licensed under either of the Apache License, Version 2.0 (`LICENSE-APACHE`) or the MIT licence (`LICENSE-MIT`), at your option.
`vendor/prism-code` is MIT, from the UOR Foundation; its licence is beside it.
The apps the compatibility suite fetches belong to their publishers and are not part of this repository.
