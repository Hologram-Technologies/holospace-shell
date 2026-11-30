// Holospace as a library: what another page, Prism IDE first, imports to stand on this runtime.
//
//   import { openHolospace } from "https://hologram-technologies.github.io/holospace-shell/holospace.mjs";
//   const holospace = await openHolospace();
//
// It is the same code the shell's own page runs, behind one door, and it decides nothing itself: every
// answer comes from the Holospace kernel, a proved Prism app this release pins by its BLAKE3 label. It gives the
// interfaces the build, the IDE and the shell agreed on:
//
//   Files         holospace.workspace(name)            a workspace kept in the store, as a file system provider
//                 holospace.workspace(name, { space }) the same for a holospace: the gate is asked on every request
//                 holospace.workbench(provider)        that provider in the shape the IDE's workbench mounts
//   Open and run  holospace.open(bytes)                the launch verdict and, only when verified, dispatch, view or a session
//                 holospace.run(opened)                a runner: one request in, its answers out, sessions kept by a journal
//                 holospace.app({ address })           an app's own holospace: its identity, files, storage and grants
//   Events        project.on(type, listener)           what each replace() decided, told once, in order: ready, replace,
//                                                      kept, error (events.mjs)
//                                                      kept and error carry diagnostics: { code, message, severity,
//                                                      source: { path, start, end } | null } (diagnostics.mjs)
//                 space.on("server-ready", listener)   { space, url } once, when the first serve() starts its server
//                 serveViewErrors(frame, onError)      a mounted View's own exceptions, rejections and console errors, typed
//   Store         holospace.store                      putBlob, getBlob, putObject, getObject, tags; κ-labels are BLAKE3
//                                                      writable in one tab at a time; persist() and persisted()
//                 holospace.storage(space)             a holospace's own storage: read and written with no grant
//   Permission    holospace.permission(line)           one request line to the gate kernel, one word back
//                 holospace.extensionGate(facts)       the same for an editor extension, from the editor's own facts
//   Processes     space.commands                       an app's command table: name -> κ of a WASI 0.2 program
//                 space.spawn(name, args, options)     that program as a process, every event the process kernel's
//                 space.shell(options)                 the Prism shell on the app's workspace, each command the kernel's;
//                                                      with { toolchain }, prism-code's check and build (toolchain.mjs),
//                                                      and test, verify and run on the holospace's own open path
//                 holospace.toolchain(options)         the pinned toolchain the shell's check and build run, loaded on first use
//   Serve         space.serve(componentBytes)          a holospace's HTTP server at /~/<space κ>/: a component that exports
//                                                      wasi:http/incoming-handler, started or replaced (http.mjs)
//                 holospace.request(url, init)         one request to /~/<space κ>/<path>, routed by the kernel (HK-13)
//                 holospace.preview(space, frame)      a holospace's server shown in a View frame, its fetches bridged
//
// The page that imports this owns the storage: the store is the importing origin's, not this site's.
// Proved: the kernel's rules. Tested, not proved: that this code does what an answer says.
import { loadKernels, onDemandOf, openKernels, pinnedCount, sha256 } from "./kernel.mjs";
import { buildOf, fetchByName, kindOf, nameOf, openApp } from "./open.mjs";
import { ARCHITECTURES, createHost, identityOf, lifeOf, ownStorageOf } from "./host.mjs";
import { bestBacking, labelOf, memoryBacking, openStore } from "./store.mjs";
import { STEPS_MAXIMUM, asBytes, asText, roomIn, sessionAt, stepOf } from "./session.mjs";
import { FILE_RESOURCE, changesBetween, checkPath, gatedProvider, isBytes, quotaProvider, snapshotOf, walk, workspaceProvider } from "./workspace.mjs";
import { HOLOSPACE_LIMITS, bounded, containerRuntime, journalFrom, prismEngine, sessionEngine } from "./hologram.mjs";
import { layout } from "./vendor/prism-code/src/uorc.mjs";
import { kernelPins, pinnedReprover } from "./reprove.mjs";
import { SEVERITIES, diagnostic, errorDiagnostics, proofDiagnostics, theoremSource, vectorSource, verdictDiagnostics } from "./diagnostics.mjs";
import { storeProofs } from "./stores.mjs";
import { storeFolder } from "./workspace-store.mjs";
import { workbenchProvider } from "./workbench.mjs";
import { kappaStore } from "./kappa.mjs";
import { engine as hashEngine, ready as hashReady } from "./hash.mjs";
import { LIBRARY_BUILD, RECEIPTS, receiptBook, receiptKey } from "./receipt.mjs";
import { appStore, mountView, viewDocument, viewErrorOf, viewFiles, serveHeight, serveHttp, serveIntents, serveOpens, serveStore, serveTheme, servePrism, serveViewErrors, hostedName, VIEW_ERROR_KINDS, VIEW_ERROR_LIMITS, VIEW_POLICY } from "./view.mjs";
import { SPACE_EVENTS, emitter } from "./events.mjs";
import { liveProcesses, spawnProcess } from "./process.mjs";
import { BUILTINS, PRISM_COMMANDS, TOOLCHAIN_COMMANDS, createShell, parse as parseCommandLine } from "./prism-shell.mjs";
import { TOOLCHAIN } from "./toolchain-pin.mjs";
import { jspiAvailable } from "./wasi.mjs";
import { HTTP_LIMITS, SERVED, httpServers, previewDocument, servedAt, servedPath } from "./http.mjs";

export {
  HTTP_LIMITS, SERVED, serveHttp, servedAt, servedPath,
  ARCHITECTURES, FILE_RESOURCE, HOLOSPACE_LIMITS, appStore, serveStore, servePrism, hostedName, LOCK_NAME as STORE_LOCK, STEPS_MAXIMUM, VIEW_POLICY,
  SPACE_EVENTS, VIEW_ERROR_KINDS, VIEW_ERROR_LIMITS, emitter, serveViewErrors, viewErrorOf,
  SEVERITIES, diagnostic, errorDiagnostics, proofDiagnostics, theoremSource, vectorSource, verdictDiagnostics,
  BUILTINS, LIBRARY_BUILD, RECEIPTS, asBytes, createShell, jspiAvailable, liveProcesses, parseCommandLine, spawnProcess, asText, buildOf, hashEngine, kappaStore, changesBetween, checkPath, createHost, fetchByName, gatedProvider, identityOf, kindOf, labelOf, memoryBacking, nameOf, PRISM_COMMANDS, TOOLCHAIN, TOOLCHAIN_COMMANDS,
  kernelPins, onDemandOf, openApp, openKernels, openStore, ownStorageOf, pinnedReprover, serveHeight, serveIntents, serveOpens, serveTheme, sessionAt, snapshotOf, stepOf, storeFolder, viewDocument, viewFiles, walk,
  workbenchProvider, workspaceProvider,
};

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const HERE = new URL("./", import.meta.url);
// The one lock of the store, per origin: locks are the origin's own, as its storage is.
const LOCK_NAME = "holospace-store";
// Marks a file provider whose folder is kept in the store.
const STORED = Symbol.for("holospace.stored");
// A name in a holospace's command table.
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The gate's fields, in the order its request line takes them, each with the words it admits. */
export const PERMISSION_FIELDS = Object.freeze({
  resource: ["show", "read", "write", "network", "secrets", "exec"],
  declared: ["no", "yes"],
  denied: ["no", "yes"],
  trusted: ["no", "yes"],
  inscope: ["no", "yes"],
  granted: ["no", "yes"],
  route: ["tab", "extension", "node"],
  own: ["no", "yes"],
});

/** A request line for the gate from named fields. A field left out or misspelt is refused here, not guessed. */
export function permissionLine(fields) {
  return Object.entries(PERMISSION_FIELDS).map(([name, words]) => {
    const word = typeof fields?.[name] === "boolean" ? (fields[name] ? "yes" : "no") : fields?.[name];
    if (!words.includes(word)) refuse("permission.field", `${name} is ${JSON.stringify(fields?.[name])}; it is one of ${words.join(", ")}`);
    return word;
  }).join(" ");
}

// An absolute path as segments, or null for one that could name another place than it says.
const segmentsOf = (path) => {
  if (typeof path !== "string" || !path.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(path)) return null;
  const parts = path.replace(/\/+$/, "").split("/").slice(1);
  return parts.some((part) => part === "" || part === "." || part === "..") ? (path === "/" ? [] : null) : parts;
};

/**
 * Where an editor extension's target is: "storage" (its own storage or log folder), "workspace", or
 * "outside". `workspace` is the workspace's root and `storage` the extension's own roots, all
 * absolute paths. A target that is not a plain absolute path (a "..", a backslash) is outside. A
 * root must be a folder below "/", or it would claim everything.
 */
export function placeOf(target, { workspace, storage = [] } = {}) {
  const rootOf = (name, value) => {
    const parts = segmentsOf(value);
    if (parts === null || parts.length === 0) refuse("permission.field", `${name} is ${JSON.stringify(value)}; it is an absolute path of a folder`);
    return parts;
  };
  const own = (Array.isArray(storage) ? storage : [storage]).map((value) => rootOf("a storage root", value));
  const shared = workspace === undefined || workspace === null ? null : rootOf("the workspace root", workspace);
  const at = segmentsOf(target);
  if (at === null) return "outside";
  const under = (parts) => parts.length <= at.length && parts.every((part, i) => part === at[i]);
  if (own.some(under)) return "storage";
  return shared !== null && under(shared) ? "workspace" : "outside";
}

/**
 * An editor extension's request as a line for the gate. The facts are the editor's: `declared` is
 * the resources the extension's manifest declares (or yes/no for this one), `denied` and `granted`
 * the user's standing answers for this extension and resource, `trusted` the editor's own word.
 * Its own storage is in scope and its own; the workspace is in scope; anything else is not.
 */
export function extensionLine({ resource, declared, denied, trusted, granted, target, workspace, storage, route = "tab" } = {}) {
  const place = placeOf(target, { workspace, storage });
  const has = Array.isArray(declared) ? declared.includes(resource) : declared;
  return { place, line: permissionLine({ resource, declared: has, denied, trusted, inscope: place !== "outside", granted, route, own: place === "storage" }) };
}

// ── a project's ID ─────────────────────────────────────────────────────────────────────────────
/** The file `prism-code init` writes the project's ID into, at the project's root. */
export const PROJECT_FILE = "prism.project";
/**
 * The ID in a prism.project's text, or null: prism-code's own rule (journey/project-id.mjs projectIdOf), so a file
 * prism-code reads an ID from is read the same here. Line endings as LF, then the first line `id = "<value>"`, whose
 * value is the ID when it is 64 lowercase hex. Other lines (comments, `prism-code = "<version>"`, which init writes
 * since 0.11) are not read.
 */
export function projectIdOf(text) {
  if (typeof text !== "string") return null;
  const stated = /^id = "([^"\n]*)"$/m.exec(text.replace(/\r\n/g, "\n"))?.[1];
  return stated && /^[0-9a-f]{64}$/.test(stated) ? stated : null;
}

/**
 * Open the runtime.
 *   base        where this release is published; the kernel holo and its pin are read from there
 *   fetchBytes  how bytes are fetched (url -> Uint8Array); the default is fetch
 *   backing     where the store keeps its bytes; the default is the best the browser has
 *   grants      { granted(id, resource, target), denied(id, resource, target) } for the gate; default: nothing granted
 *   locks       a LockManager (navigator.locks by default): the store is writable in one tab at a time
 *   lock        the lock's name (LOCK_NAME by default). Every changing record the store keeps is one holospace's own
 *               (its grants, journals, workspace head and receipts) and every other object is named by its content,
 *               so a page that opens one app may take a lock named for that app: pages running different apps then
 *               each write, and two pages of the same app still take turns.
 *   reprove     (holoBytes) => { passed, theorems, reason }: re-checks the proof record a holo carries, with
 *               Lean's kernel, as prism-code's verify does; without it nothing is said about proofs
 *   requireProof  with reprove: an app whose proofs do not re-check is not handed out as verified
 *   stores      () => [store addresses] (stores.mjs): with reprove "pinned", where a model's published proofs are asked
 *               for by its key; the kernel judges what they give. Default: none, so every proof is found here
 *   receipt     verdict receipts (receipt.mjs): false (the default) for none; true for receipts sealed with
 *               this origin's key, kept in IndexedDB; or { key, build, kernel } with a CryptoKey for HMAC and a
 *               build label, where there is no IndexedDB or the sources are not bundled. With receipts,
 *               open(bytes, { receipt: true }) may skip an app's vectors. `kernel: true` does the same for the
 *               kernel's own vectors; it is off by default, because reading the receipt from the store costs
 *               more than replaying the kernel's vectors (measured: about 14 ms against 2 to 4 ms in Chromium).
 *               `build` defaults to this bundle's own label; unbundled there is none, and then there are no
 *               receipts unless one is given.
 *   signing     what judges the signed statements a holo carries (signatures.mjs): { keys, trustedRoot }. `keys`
 *               are the public keys (PEM or SPKI bytes) trusted for a bundle that names a key; without one, such a
 *               bundle is refused (signature.key.unknown). `trustedRoot` replaces the pinned Sigstore root.
 *               open(bytes, { signing }) gives them for one open. Who signed is reported, never required.
 * The kernel is opened by its fixed rule: its bytes are the pinned ones, verify as a holo and pass their own vectors.
 */
export async function openHolospace({ base = HERE, fetchBytes, backing, grants, locks = globalThis.navigator?.locks ?? null, lock: lockName = LOCK_NAME, reprove = null, requireProof = false, kernelBase, receipt = false, stores = () => [], signing = {} } = {}) {
  const at = (path) => new URL(path, base).href;
  const get = fetchBytes ?? (async (url) => {
    const response = await fetch(url);
    if (!response.ok) refuse("load.fetch", `${url} answered ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  });
  // The store's backing (a worker of its own, on a page) starts while the kernel is read and opened.
  const backed = backing ? Promise.resolve(backing) : bestBacking();
  backed.catch(() => {});
  const pinned = JSON.parse(new TextDecoder().decode(await get(at("./kernels/kernel.json"))));
  const kernelBytes = await get(at(`./${pinned.holo}`));
  // The sealing key of receipts, read while the kernel opens. No key, or no build to bind them to, is no receipts.
  const build = receipt === false || receipt === null || receipt === undefined ? null : receipt?.build ?? LIBRARY_BUILD;
  const keyed = build === null ? Promise.resolve(null) : receipt?.key ? Promise.resolve(receipt.key) : receiptKey();
  // Every label from here on is taken with the WebAssembly hasher where the browser runs it (hash.mjs); the answers are the same either way.
  await hashReady;
  // The kernel's bytes are the pinned ones and verify; its own vectors are replayed below, unless a receipt
  // sealed by this origin's key says this build already replayed them for these bytes.
  // The on-demand kernels (kernel.json's `onDemand`) are fetched and opened when one of their words is first asked.
  const loaded = await loadKernels({ holoBytes: kernelBytes, pin: pinned.blake3, sha256: pinned.sha256 ?? null, onDemand: onDemandOf(pinned, (path) => get(at(`./${path}`))) });
  // Until then only the store's admission is asked of it, to read that receipt; nothing is handed out.
  let kernels = loaded.withVectors(null);
  const inner = openStore(await backed, kernels, { discards: () => lock.writable !== false });

  // Storage is a cache, and it is written by one tab at a time. The first tab to open the store holds
  // its lock until it goes away; another tab reads everything and writes nothing (store.locked) until
  // then. Where the browser has no locks every tab writes, as before, and `writable` says "unknown".
  const lock = { writable: locks ? false : "unknown", listeners: new Set() };
  if (locks) {
    const hold = () => new Promise(() => {}); // held for as long as this page lives
    // A listener that throws is its own fault and must not give the lock away.
    const taken = () => { lock.writable = true; for (const listener of [...lock.listeners]) { try { listener(true); } catch { /* the listener's */ } } return hold(); };
    // A request a browser will not take (a document that is being left answers InvalidStateError, at
    // once or later) is no lock and no error: this tab reads, or writes where it cannot tell.
    const ask = (options, callback) => { try { return Promise.resolve(locks.request(lockName, options, callback)); } catch (error) { return Promise.reject(error); } };
    await new Promise((settled) => {
      ask({ mode: "exclusive", ifAvailable: true }, (held) => {
        settled();
        if (held) return taken();
        // Another tab has it: wait in line, and write when it is this tab's turn.
        ask({ mode: "exclusive" }, taken).catch(() => {});
        return undefined;
      }).catch(() => { lock.writable = "unknown"; settled(); });
    });
  }
  const writing = (work) => (...args) => (lock.writable === false ? Promise.reject(Object.assign(new Error("the store is open for writing in another tab; this one reads only until that tab closes"), { code: "store.locked" })) : work(...args));
  const storage = globalThis.navigator?.storage;
  const store = Object.freeze({
    ...inner,
    putBlob: writing(inner.putBlob), putObject: writing(inner.putObject), setTag: writing(inner.setTag), deleteTag: writing(inner.deleteTag),
    /** true, false (another tab writes), or "unknown" where the browser has no locks. */
    get writable() { return lock.writable; },
    /** Told with true when this tab becomes the one that writes. Returns the remover. */
    onWritable(listener) { lock.listeners.add(listener); return () => lock.listeners.delete(listener); },
    /** Whether the browser has promised not to clear this storage on its own: "granted", "refused" or "unknown". */
    async persisted() { try { return storage?.persisted ? ((await storage.persisted()) ? "granted" : "refused") : "unknown"; } catch { return "unknown"; } },
    /** Ask the browser to keep this storage. It may put a question to the user, so call it from the user's own action. */
    async persist() { try { return storage?.persist ? ((await storage.persist()) ? "granted" : "refused") : "unknown"; } catch { return "unknown"; } },
    /** How much this origin's storage holds and may hold, in bytes, or null where the browser does not say. */
    async estimate() { try { const e = await storage?.estimate?.(); return e ? { usage: e.usage ?? null, quota: e.quota ?? null } : null; } catch { return null; } },
  });

  // Verdict receipts, for this kernel and build, and the kernel's own.
  const key = await keyed.catch(() => null);
  const receipts = key === null || build === null ? null : receiptBook({ store, key, kernel: kernels.address, build, labelOf });
  const KERNEL_FACTS = { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "unjudged" };
  let kernelReceipt = null;
  const kernelReceipts = receipts !== null && receipt?.kernel === true ? receipts : null;
  const heldForKernel = kernelReceipts === null ? null : await kernelReceipts.read(kernels.address).catch(() => ({ receipt: null, status: "absent" }));
  const forKernel = heldForKernel?.receipt ?? null;
  // The vectors were replayed at release (kernel.mjs, pinnedCount).
  if (pinnedCount(pinned.vectors) !== null) {
    kernels = loaded.withVectors(pinned.vectors);
    kernelReceipt = "release";
  } else if (forKernel && Object.entries(KERNEL_FACTS).every(([name, word]) => forKernel.facts[name] === word) && forKernel.replay.total > 0 && forKernel.replay.passed === forKernel.replay.total) {
    kernels = loaded.withVectors(forKernel.replay.total);
    kernelReceipt = "used";
  } else {
    const total = await loaded.replay();
    kernels = loaded.withVectors(total);
    if (kernelReceipts !== null) kernelReceipt = (await kernelReceipts.write(kernels.address, { facts: KERNEL_FACTS, replay: { total, passed: total } }).catch(() => false)) ? "written" : heldForKernel?.status === "refused" ? "refused" : "absent";
  }

  // The user's standing answers. The caller's own come first; each app's holospace also keeps its own, in
  // the store under its identity, and they are read into this book when the app's holospace is opened.
  const given = grants ?? { granted: () => false, denied: () => false };
  const book = new Map(); // identity -> { granted: [[resource, prefix]], denied: [[resource, prefix]] }
  const inBook = (id, kind, resource, target) => (book.get(id)?.[kind] ?? []).some(([r, prefix]) => r === resource && String(target).startsWith(prefix));
  const host = createHost(kernels, { store, grants: {
    granted: (id, resource, target) => given.granted(id, resource, target) || inBook(id, "granted", resource, target),
    denied: (id, resource, target) => given.denied(id, resource, target) || inBook(id, "denied", resource, target),
  } });
  const form = { asBytes, asText };
  // The page's HTTP servers, one per holospace that serves: every request is put to the kernel's request routing
  // (HK-13), and every handler is linked by its program-imports word (HK-10). http.mjs.
  const http = httpServers({ route: kernels.routing.decide, imports: kernels.programImports.decide });

  /**
   * The launch verdict for a holo's bytes. `dispatch`, `view` and `open` are there only when it is "verified".
   * `diagnostics` says why a holo is not verified or not proved, each where the model's source says it when the holo
   * carries that (diagnostics.mjs); it is empty for a holo that is verified and, when re-proved, proved.
   * With `reprove`, `reproved` is what Lean's kernel said of the holo's own proof record just now, and
   * `proved` is true only if it accepted every theorem; with `requireProof`, an app that is not proved
   * is blocked here, by this code (the launch verdict kernel has no word for it yet: tested, not proved).
   * Without `reprove`, `reproved` is null and nothing is said about proofs.
   */
  // "pinned": Lean's kernel from the package's own pins (reprove.mjs), its files at kernelBase (lean-kernel/ beside
  // the library by default) and kept in this store by label once admitted.
  // A model's proofs published beside it (stores.mjs) are judged by the kernel instead of found again.
  if (reprove === "pinned") reprove = pinnedReprover({ base: kernelBase ?? new URL("./lean-kernel/", base), store: { get: (label) => store.getBlob(label), put: (bytes) => (store.writable === false ? null : store.putBlob(bytes)) }, proofs: storeProofs({ store, stores }) });
  // `prove: false` judges a holo without re-proving it: for a page that opens an app as published, where the
  // proof matters only when a build is to replace what runs.
  //
  // `receipt: true` asks for a verdict receipt (receipt.mjs): the bytes are hashed to their label, and if this
  // origin holds a receipt for that label under this kernel and build, sealed by its key, the vectors are
  // not replayed; every other fact is read from the bytes again and must be the receipt's. After a full
  // judgement that says "verified", one is written. `receipt` on the answer says what happened: "used",
  // "written", "refused" (one was kept and failed its seal or named other labels; the app was judged in
  // full), "absent" (none, and none written: the app is not verified, or this tab does not write the
  // store), "unavailable" (openHolospace was not given receipts), or null when none was asked for.
  const open = async (bytes, { prove = true, receipt: wanted = false, signing: given = signing } = {}) => {
    let receiptStatus = null;
    let opened;
    if (wanted && receipts !== null) {
      const label = labelOf(bytes);
      // The receipt is read from the store while the reader reads the bytes; it is weighed only after that.
      const reading = receipts.read(label).catch(() => ({ receipt: null, status: "absent" }));
      opened = await openApp(bytes, kernels, { receipt: reading.then((read) => read.receipt), signing: given });
      const held = await reading;
      if (opened.replayedFrom === "receipt") receiptStatus = "used";
      else {
        // The kernel decides what verified is; the receipt keeps only the facts its answer rested on.
        const verified = opened.verdict === "verified" && opened.facts.vectors === "passed" && opened.replay !== null;
        const written = verified && (await receipts.write(label, { facts: opened.facts, replay: opened.replay }).catch(() => false));
        receiptStatus = written ? "written" : held.status === "refused" ? "refused" : "absent";
      }
    } else {
      opened = await openApp(bytes, kernels, { signing: given });
      if (wanted) receiptStatus = "unavailable";
    }
    // Where in the model's source each refusal applies (diagnostics.mjs): read from the holo only when something failed.
    const verdictSaid = opened.verdict === "verified" ? [] : verdictDiagnostics(bytes, opened);
    opened = Object.freeze({ ...opened, receipt: receiptStatus });
    if (!reprove || !prove) return Object.freeze({ ...opened, reproved: null, proved: false, diagnostics: Object.freeze(verdictSaid) });
    let reproved;
    try { reproved = await reprove(bytes.slice()); } catch (error) { reproved = { passed: false, theorems: [], reason: error?.code ?? error?.message ?? "the proof could not be re-checked" }; }
    const proved = opened.verdict === "verified" && reproved?.passed === true;
    const diagnostics = Object.freeze([...verdictSaid, ...(opened.verdict === "verified" ? proofDiagnostics(bytes, reproved) : [])]);
    if (requireProof && opened.verdict === "verified" && !proved) return Object.freeze({ ...opened, verdict: "blocked", error: "proof.refused", dispatch: null, view: null, open: null, name: null, vectors: [], reproved, proved: false, diagnostics });
    return Object.freeze({ ...opened, reproved, proved, diagnostics });
  };

  /**
   * A runner for an opened, verified app: step(request) takes text (or "hex:…") and returns the answers,
   * one for an app that answers each request alone, zero or more for a session. A session's steps are
   * kept in `journal`, which is plain data: give it back to continue after a reload.
   */
  function run(opened, { journal = [] } = {}) {
    if (opened?.verdict !== "verified" || (!opened.dispatch && !opened.open)) refuse("shell.not-verified", "only a verified app runs");
    const kept = [...journal];
    let session = null;
    return Object.freeze({
      stateful: opened.stateful,
      journal: () => [...kept],
      async step(request) {
        if (!opened.open) return [asText(await opened.dispatch(asBytes(request)))];
        roomIn(kept);
        session ??= await sessionAt(opened.open, kept, form);
        const entry = await stepOf(session, request, form);
        kept.push(entry);
        if (entry.error !== undefined) refuse(entry.error, "the step failed, which ended the session");
        return entry.answers;
      },
      close() { if (session) session.close(); session = null; },
    });
  }

  /**
   * A holospace from its definition: provisioned by the kernels, with its files, its own storage and the
   * user's standing answers, all kept under its identity. `kind` names its files' folder; `named` is what
   * the answer says it was named by.
   */
  async function holospaceOf(definition, kind, named, { arch, capabilities, trusted, replaceOf = null }) {
      const space = await host.provision(definition, arch, { capabilities, scopes: {}, trusted });
      const hex = space.id.slice(space.id.indexOf(":") + 1);
      const repository = `holospace/${hex}`;
      const kept = await store.getTag(repository, "grants").then((label) => (label ? store.getObject(label) : null)).catch((error) => { if (error?.code === "store.busy") throw error; return null; });
      // Answers kept for another identity are not this app's, whatever tag points at them.
      const mine = kept?.config?.schema === "holospace/grants/1" && kept.config.identity === space.id ? kept.config : { granted: [], denied: [] };
      const page = { granted: [...(mine.granted ?? [])], denied: [...(mine.denied ?? [])] };
      book.set(space.id, page);
      const save = async () => {
        const put = await store.putObject(new Uint8Array(), { artifactType: "application/vnd.holospace.grants.v1+json", config: { schema: "holospace/grants/1", identity: space.id, granted: page.granted, denied: page.denied } });
        await store.setTag(repository, "grants", put.manifest);
      };
      const without = (list, resource, prefix) => list.filter(([r, p]) => !(r === resource && p === prefix));
      const answer = (kind, other) => async (resource, prefix = "") => {
        if (!PERMISSION_FIELDS.resource.includes(resource) || typeof prefix !== "string") refuse("permission.field", `${JSON.stringify(resource)} of ${JSON.stringify(prefix)} is not a resource and a target`);
        const before = { granted: page.granted, denied: page.denied };
        page[kind] = [...without(page[kind], resource, prefix), [resource, prefix]];
        page[other] = without(page[other], resource, prefix);
        try { await save(); } catch (error) { Object.assign(page, before); throw error; }
      };
      const folder = storeFolder(store, `${kind}-${hex.slice(0, 62 - kind.length)}`);
      const workspace = Object.assign(Object.create(null), workspaceProvider(folder), { label: folder.label, [STORED]: true });
      const commands = await commandTable(repository, space.id);
      const events = eventsOf(space.id);
      let serverTold = false;
      // A program of the table as a process. Its bytes are taken from the store by the κ the table names; they are
      // verified when they hash to that κ (process.mjs), and the process kernel decides each of its events.
      const spawn = async (name, args = [], { cwd = "", env = {}, terminal = null, ...more } = {}) => {
        const label = commands.lookup(name);
        const bytes = label === null ? null : await store.getBlob(label).catch(() => null);
        return spawnProcess(bytes, { ...more, expected: label, name, args, cwd, env, terminal, workspace, decide: kernels.process.decide, imports: kernels.programImports.decide });
      };
      return Object.freeze({
        id: space.id, arch: space.arch, ...named, space, workspace,
        commands, spawn,
        /**
         * The Prism shell on this holospace's workspace: each command the command kernel's, each program run by spawn.
         * `toolchain` (holospace.toolchain()) gives it prism-code's check and build, each run as a process of the
         * toolchain's κ; test and verify judge a holo with this library's open(); run hands one to `replace` (a
         * project's own replace() by default), which judges it again before it runs.
         */
        shell: ({ env = {}, cwd = "/", terminal = null, jspi = jspiAvailable(), toolchain = null, replace = replaceOf?.() ?? null, publish = null, download = null } = {}) => createShell({
          workspace, decide: kernels.command.decide, read: kernels.commandLine.decide, commands, spawn, labelOf, env, cwd, terminal, jspi,
          prism: {
            open: (holoBytes, options) => open(new Uint8Array(holoBytes), options),
            replace,
            version: toolchain?.version ?? TOOLCHAIN.prismCode,
            ...(publish ? { publish } : {}),
            ...(download ? { download } : {}),
            // One request to a holo judged here first: prism-code's `run <app.holo> <input>`.
            answer: async (holoBytes, input) => {
              const opened = await open(new Uint8Array(holoBytes), { prove: false });
              if (opened.verdict !== "verified") return { verdict: opened.verdict, answers: [] };
              const runner = run(opened);
              try { return { verdict: opened.verdict, answers: await runner.step(input) }; } finally { runner.close(); }
            },
            ...(toolchain ? {
              lookup: (name) => (TOOLCHAIN_COMMANDS.includes(name) ? toolchain.label : null),
              bytes: (label) => (label === toolchain.label ? toolchain.listingBytes() : null),
              // check or build as a process: the toolchain's listing is the program the process kernel is told of, held to its κ.
              spawn: async (name, args = [], { cwd: at = "", env: given = {}, terminal: size = null, ...more } = {}) => {
                const label = TOOLCHAIN_COMMANDS.includes(name) ? toolchain.label : null;
                const bytes = label === null ? null : await toolchain.listingBytes().catch(() => null);
                return spawnProcess(bytes, { ...more, stdin: null, open: false, expected: label, name, args, cwd: at, env: given, terminal: size, workspace, decide: kernels.process.decide, imports: kernels.programImports.decide, runner: await toolchain.runner(name, { open: (holoBytes, options) => open(new Uint8Array(holoBytes), options) }), timeoutMs: toolchain.timeoutMs });
              },
            } : {}),
          },
        }),
        storage: ownStorage(space),
        /** Where this holospace's HTTP server is: /~/<its κ>/. */
        url: servedAt(space.id),
        /**
         * Serve a component that exports wasi:http/incoming-handler at url: the first starts the server, each later one
         * replaces the build that answers (http.mjs server().replace). `grants` are the interface words the person
         * granted it (httpout for the network); `name` the app's name, which no request is routed by. Answers
         * { replaced: true, started, label, number, url } or { replaced: false, reason, why, label }.
         */
        serve: async (bytes, options) => {
          const result = await http.server(space.id).replace(bytes, options);
          // Told once, after the server is started: the first serve() whose build became the current one.
          if (result.replaced && result.started && !serverTold) { serverTold = true; events.emit("server-ready", { space: space.id, url: result.url }); }
          return result;
        },
        /** Events of this holospace (events.mjs): "server-ready" { space, url }; a project's also ready, replace, kept, error. */
        on: events.on,
        /** What this holospace's server runs: { current, candidate, stale }. */
        serving: () => http.server(space.id).serving(),
        /** A request from this holospace: a path of its own server, or a /~/ URL (another's is refused). Gives a Response. */
        request: (input, init) => http.server(space.id).request(input, init),
        grants: Object.freeze({
          list: () => ({ granted: page.granted.map((row) => [...row]), denied: page.denied.map((row) => [...row]) }),
          allow: answer("granted", "denied"),
          refuse: answer("denied", "granted"),
          async forget(resource, prefix = "") { const before = { granted: page.granted, denied: page.denied }; page.granted = without(page.granted, resource, prefix); page.denied = without(page.denied, resource, prefix); try { await save(); } catch (error) { Object.assign(page, before); throw error; } },
        }),
      });
  }

  /**
   * A holospace's command table: each name a program runs by, and the κ (BLAKE3 label) of that program's bytes, kept
   * in the store under the holospace's identity; the bytes are kept in the store under their label. A name always runs
   * the bytes it names: they are taken by that label and verified against it when they are run.
   *   lookup(name)        its κ, or null
   *   bytes(κ)            the program's bytes from the store, or null
   *   list()              { name: κ }
   *   add(name, bytes)    keeps the bytes and names them; gives their κ
   *   remove(name)
   */
  async function commandTable(repository, identity) {
    const kept = await store.getTag(repository, "commands").then((label) => (label ? store.getObject(label) : null)).catch((error) => { if (error?.code === "store.busy") throw error; return null; });
    const mine = kept?.config?.schema === "holospace/commands/1" && kept.config.identity === identity ? kept.config.commands : {};
    const table = new Map(Object.entries(mine ?? {}).filter(([name, label]) => COMMAND_NAME.test(name) && /^blake3:[0-9a-f]{64}$/.test(label)));
    const save = async () => {
      const put = await store.putObject(new Uint8Array(), { artifactType: "application/vnd.holospace.commands.v1+json", config: { schema: "holospace/commands/1", identity, commands: Object.fromEntries(table) } });
      await store.setTag(repository, "commands", put.manifest);
    };
    const named = (name) => { if (typeof name !== "string" || !COMMAND_NAME.test(name) || BUILTINS.includes(name) || PRISM_COMMANDS.includes(name)) refuse("commands.name", `${JSON.stringify(name)} is not a name a program can have here: letters, digits, . _ and -, and not a builtin's or prism-code's`); return name; };
    return Object.freeze({
      lookup: (name) => table.get(name) ?? null,
      bytes: (label) => store.getBlob(label),
      list: () => Object.fromEntries(table),
      async add(name, bytes) {
        named(name);
        if (!isBytes(bytes)) refuse("commands.bytes", "a program is bytes");
        const { label } = await store.putBlob(bytes);
        const before = table.get(name);
        table.set(name, label);
        try { await save(); } catch (error) { if (before === undefined) table.delete(name); else table.set(name, before); throw error; }
        return label;
      },
      async remove(name) {
        const before = table.get(name);
        if (before === undefined) return false;
        table.delete(name);
        try { await save(); } catch (error) { table.set(name, before); throw error; }
        return true;
      },
    });
  }

  /**
   * The running build of a holospace that has no published app of its own (a project's), for a page
   * that builds it. replace(holoBytes) judges the bytes here, with this library's own open(): the launch
   * verdict, then the proof record re-proved by Lean's kernel (openHolospace's reprove). Only a build
   * that verifies and is proved here runs: the first is started as a container, each later one replaces
   * the running one, an app's session carried. The answers are those of a holospace page's replace():
   *   { replaced: true, label, carried, judged, started }   (and reason "state.reset", why, when a session could not be carried)
   *   { replaced: false, reason, judged, diagnostics }   reason: holo.<verdict>, proof.unjudged, proof.refused (and why), replace.failed (and why)
   * step(request) asks the running build (container.none when nothing runs); running() says what runs.
   * on(type, listener) tells what each replace() decided, once, after it is decided, in the order they were
   * (events.mjs): "ready" { label } when the first build starts, "replace" { from, to, carried } when a build
   * replaced the running one, "kept" { label, reason, why?, diagnostics } when the judgement refused it (holo.*,
   * proof.*), and "error" { code, message, label, diagnostics } when a build that was taken could not be run, or
   * judging it failed. Each diagnostic says where in the model's source the refusal applies, when the holo says
   * (diagnostics.mjs): a theorem Lean's kernel did not accept at its statement, a failed vector at its row.
   */
  // A holospace's events, one emitter per identity: its server's and, for a project, its builds'.
  const emitters = new Map();
  const eventsOf = (id) => {
    if (!emitters.has(id)) emitters.set(id, emitter(["ready", "replace", "kept", "error", "server-ready"]));
    return emitters.get(id);
  };

  function builds(space) {
    let container = null;
    let queue = Promise.resolve();
    const events = eventsOf(space.id);
    // One event for one decision, made from its answer: nothing is told before the answer is there.
    const told = (result, from, label) => {
      if (result.replaced) return result.started ? events.emit("ready", { label: result.label }) : events.emit("replace", { from, to: result.label, carried: result.carried });
      if (/^(holo|proof)\./.test(result.reason)) return events.emit("kept", { label, reason: result.reason, ...(result.why ? { why: result.why } : {}), diagnostics: result.diagnostics ?? [] });
      return events.emit("error", { code: result.reason, message: result.why ?? result.reason, label, diagnostics: result.diagnostics ?? errorDiagnostics(result.reason, result.why ?? result.reason) });
    };
    const replace = (holoBytes) => {
      const turn = queue.then(async () => {
        const bytes = new Uint8Array(holoBytes); // a copy made here: the bytes may be another page's
        const label = labelOf(bytes);
        const from = container?.label ?? null;
        let result;
        try { result = await decide(bytes); } catch (error) {
          const code = error?.code ?? "replace.failed";
          const message = String(error?.message ?? error);
          events.emit("error", { code, message, label, diagnostics: errorDiagnostics(code, message, error?.diagnostics) });
          throw error;
        }
        told(result, from, label);
        return result;
      });
      queue = turn.catch(() => {});
      return turn;
    };
    const decide = async (bytes) => {
      const judgedApp = await open(bytes);
      const judged = { sealed: judgedApp.facts.seal === "intact" && judgedApp.facts.members === "match", vectors: judgedApp.replay ? { passed: judgedApp.replay.passed, total: judgedApp.replay.total } : null, reproved: judgedApp.reproved, sources: null };
      if (judgedApp.verdict !== "verified") return { replaced: false, reason: `holo.${judgedApp.verdict}`, judged, diagnostics: judgedApp.diagnostics };
      if (judgedApp.proved !== true) return { replaced: false, reason: judgedApp.reproved ? "proof.refused" : "proof.unjudged", judged, ...(judgedApp.reproved?.reason ? { why: judgedApp.reproved.reason } : {}), diagnostics: judgedApp.reproved ? judgedApp.diagnostics : errorDiagnostics("proof.unjudged", "no re-prover was given, so the proof record was not judged") };
      try {
        if (container === null) {
          container = await contain({ bytes, opened: judgedApp, space });
          return { replaced: true, started: true, label: container.label, carried: 0, judged };
        }
        const swapped = await container.replace(bytes, judgedApp);
        return { replaced: true, started: false, label: swapped.label, carried: swapped.carried, judged, ...(swapped.reset ? { reason: "state.reset", why: swapped.reset } : {}) };
      } catch (error) { return { replaced: false, reason: error?.code ?? "replace.failed", judged, why: String(error?.message ?? error), diagnostics: errorDiagnostics(error?.code ?? "replace.failed", String(error?.message ?? error), error?.diagnostics) }; }
    };
    return {
      replace,
      on: events.on,
      async step(request) { if (container === null) refuse("container.none", "no build runs here yet: a build runs once it is proved here"); return container.step(request); },
      running: () => (container === null ? null : { label: container.label, stateful: container.stateful, phase: container.phase, limits: container.limits }),
    };
  }

  // ── an app as a container ────────────────────────────────────────────────────────────────────────
  const kappa = kappaStore(store);
  // Where a container's saved history is found again: the κ of its newest journal object, kept as a tag
  // under the holospace's own identity. A tag is the store's one kind of name; everything else is content.
  const JOURNALS = "holospace/containers";
  const names = Object.freeze({
    get: (name) => store.getTag(JOURNALS, name).catch(() => null),
    set: (name, value) => store.setTag(JOURNALS, name, value),
  });
  const runtime = containerRuntime({ store: kappa, engine: prismEngine(), names });
  // An app that keeps a session runs on an engine of its own; it is made the first time one is contained.
  let sessions = null;
  // The guest of an opened app: the one WebAssembly object of the archive whose label is the one the
  // archive's own record names as its guest. Any other module in the bytes is not it. The guest is held to
  // its own label, so the archive's framing is read once (layout) and not checked against the seal twice.
  const guestOf = async (bytes, label) => {
    for (const object of layout(bytes).objects) {
      const data = object.bytes;
      if (!(data instanceof Uint8Array) || data.length < 8 || data[0] !== 0 || data[1] !== 0x61 || data[2] !== 0x73 || data[3] !== 0x6d) continue;
      const named = String(label).startsWith("sha256:") ? await sha256(data) : labelOf(data);
      if (named === label) return data;
    }
    return refuse("container.guest", `the archive holds no WebAssembly module named ${label}`);
  };
  /**
   * Run an opened, verified app as a container in a holospace: Hologram's lifecycle (hologram.mjs), with
   * the limits a holospace grants, on a guest in a worker of its own. `bytes` are the holo's, `opened`
   * what open() said of them, `space` the holospace (from app()).
   *
   * Every move is asked of the lifecycle kernel first, and happens only on its word: start, suspend,
   * resume, terminate. A request that passes its time is stopped (engine.time), one that passes its
   * memory traps (engine.memory, engine.trap), and each answered step is saved right after its answer,
   * so a tab that goes away loses at most the steps not yet saved. On a later visit the saved history
   * is found under the holospace's identity and the container goes on from it.
   *
   * Gives { id, limits, recovered, lost, stateful, phase, step(request), saved(), flush(), suspend(), resume(), terminate(), journal() }.
   * An app that keeps a session across requests runs on sessionEngine: the whole holo is its code, its
   * session is rebuilt from the journal, and a step that fails ends it; step() then gives all its answers.
   */
  async function contain({ bytes, opened, space } = {}) {
    const grant = bounded({});
    const storage = ownStorage(space, { quota: grant.storageQuotaBytes });
    const base = space.id.slice(space.id.indexOf(":") + 1);
    // One running build of the app: its runtime, container id, capability set, handle and life. The
    // published build's history is kept under the holospace's name; a replacement's under a name of its
    // own, so a reload, which opens the app as published, finds the published build's history intact.
    async function build(holoBytes, judged, suffix) {
      if (judged?.verdict !== "verified") refuse("shell.not-verified", "only a verified app runs");
      const stateful = judged.stateful === true;
      if (stateful ? typeof judged.open !== "function" : !judged.dispatch) refuse("container.kind", "the app neither answers each request alone nor opens a session");
      if (!stateful && typeof judged.guest !== "string") refuse("container.guest", "the archive does not name its guest");
      const name = `${base}${stateful ? "-session" : ""}${suffix}`;
      const at = stateful ? (sessions ??= containerRuntime({ store: kappa, engine: sessionEngine(), names })) : runtime;
      // A guest named by a BLAKE3 label that the store already holds (an earlier visit put it there) is the
      // same bytes, by its label: it is provisioned by that label, not taken out of the holo and written again.
      const held = !stateful && /^blake3:[0-9a-f]{64}$/.test(judged.guest) && (await kappa.contains(judged.guest).catch(() => false));
      const id = await at.provision({ code: stateful ? holoBytes : held ? judged.guest : await guestOf(holoBytes, judged.guest) });
      const caps = await at.grant(grant);
      const life = lifeOf(kernels);
      return { at, id, caps, life, name, stateful, label: labelOf(holoBytes), handle: null, snapshot: null };
    }
    // The kernel's word for a move, or the move is not made.
    const decide = async (run, action, wanted) => {
      const answer = await run.life.step(action);
      if (answer !== wanted) refuse("lifecycle.refused", `the lifecycle kernel answered ${JSON.stringify(answer)} to ${action} while ${run.life.state.phase}`);
    };
    let current = await build(bytes, opened, "");
    await decide(current, "start", "started");
    // A history saved on an earlier visit is taken up; one that cannot be read is said, and the container starts clean.
    let lost = null;
    if ((await names.get(current.name)) !== null) {
      try { current.handle = await current.at.recover(current.name, current.id, current.caps, { storage }); } catch (error) { lost = error?.code ?? "container.history"; }
    }
    const recovered = current.handle !== null;
    current.handle ??= await current.at.spawn(current.id, current.caps, { name: current.name, storage });
    const running = () => { if (current.life.state.phase !== "running") refuse("runtime.phase", `the container is ${current.life.state.phase}`); };
    const stepsOf = async (run) => { await run.at.flush(run.handle); return journalFrom(kappa, await run.at.stateOf(run.handle), { containerId: run.id }); };
    // One replacement at a time; a request waits for it, and is answered by whichever build is running when it is taken.
    let swapping = Promise.resolve();
    return Object.freeze({
      get id() { return current.id; },
      get label() { return current.label; },
      limits: Object.freeze({ memoryMaxBytes: Number(grant.memoryMaxBytes), cpuTimePerEventMs: Number(grant.cpuTimePerEventMs), storageQuotaBytes: Number(grant.storageQuotaBytes) }),
      recovered, lost,
      get stateful() { return current.stateful; },
      get phase() { return current.life.state.phase; },
      /** One request in, its answer out, as run() gives it: text, or "hex:…" for bytes that are not text. */
      async step(request) {
        await swapping;
        running();
        const answer = await current.at.event(current.handle, asBytes(request));
        return current.stateful ? answer.map(asText) : [asText(answer)];
      },
      /** How far the steps are saved: { steps, saved, failed }. */
      saved: () => current.at.saved(current.handle),
      /** Wait until every answered step is saved. A page calls this when it is hidden. */
      flush: () => current.at.flush(current.handle),
      /** Suspend to a snapshot's κ, on the kernel's word. */
      async suspend() { running(); await current.at.flush(current.handle); await decide(current, "suspend", "paused"); current.snapshot = await current.at.suspend(current.handle); return current.snapshot; },
      /** Resume from the snapshot the last suspend made, on the kernel's word. */
      async resume() {
        if (current.snapshot === null) refuse("runtime.phase", "nothing was suspended here");
        await decide(current, "resume", "resumed");
        current.handle = await current.at.resume(current.snapshot, current.caps, { storage, name: current.name });
      },
      async terminate() { await decide(current, "terminate", "ended"); await current.at.terminate(current.handle); },
      /** The steps so far, oldest first: [[request κ, answer κ]]. */
      journal: async () => (await stepsOf(current)).map((step) => step.labels),
      /**
       * Replace the running build with another the caller has judged (`judged` is what open() said of
       * `holoBytes`; the caller decides whether that is enough). The new build starts on the kernel's
       * word in a container of its own. An app that keeps a session has its session carried: every
       * request the old build was given goes to the new one, in order, and its answers are the new
       * build's, since its rules may have changed. If the new build ends the session on one of them, it
       * starts clean instead and says why (state.reset). The old build is ended on the kernel's word.
       * Answers { label, carried, reset }.
       */
      replace(holoBytes, judged) {
        const turn = swapping.then(async () => {
          running();
          const next = await build(holoBytes, judged, `-build-${labelOf(holoBytes).slice(7, 23)}`);
          await decide(next, "start", "started");
          next.handle = await next.at.spawn(next.id, next.caps, { name: next.name, storage });
          let carried = 0;
          let reset = null;
          if (next.stateful && current.stateful) {
            for (const step of await stepsOf(current)) {
              try { await next.at.event(next.handle, step.request); carried += 1; }
              catch (error) {
                reset = `step ${carried + 1} of the session does not run on the new build (${error?.code ?? "error"}); it starts clean`;
                await next.at.terminate(next.handle);
                next.handle = await next.at.spawn(next.id, next.caps, { name: `${next.name}-reset`, storage });
                carried = 0;
                break;
              }
            }
          }
          await decide(current, "terminate", "ended");
          await current.at.terminate(current.handle);
          current = next;
          return { label: next.label, carried, reset };
        });
        swapping = turn.catch(() => {});
        return turn;
      },
    });
  }

  // An app's own storage: behind the gate, and held to the quota a holospace grants. The gate is asked
  // first, so what may not be written is refused as that and is never weighed. `quota` may be less than
  // the holospace's limit, never more.
  const ownStorage = (space, { quota = HOLOSPACE_LIMITS.storageQuotaBytes } = {}) => {
    const prefix = ownStorageOf(space);
    const folder = storeFolder(store, `own-${prefix.slice(4, 62)}`);
    const most = BigInt(quota) === 0n || BigInt(quota) > HOLOSPACE_LIMITS.storageQuotaBytes ? HOLOSPACE_LIMITS.storageQuotaBytes : BigInt(quota);
    const files = workspaceProvider(folder);
    const held = quotaProvider(files, { quota: most });
    const gated = gatedProvider(held, (resource, path) => host.gate(space, resource, `${prefix}${path}`));
    return Object.assign(Object.create(null), gated, { label: folder.label, used: held.used, quota: most, [STORED]: true });
  };

  return Object.freeze({
    // `receipt`: how the kernel's vectors were settled, in open()'s words for an app ("used", "written", ...); null without receipts.
    kernel: Object.freeze({ address: kernels.address, sha256: kernels.sha256, fingerprint: kernels.fingerprint, vectors: kernels.vectors, commit: pinned.commit ?? null, repository: pinned.repository ?? null, receipt: kernelReceipt }),
    /** The build label receipts are bound to (null: no receipts), and how labels are taken: hashing() is "wasm" or "js" (hash.mjs). */
    build: receipts === null ? null : build, hashing: hashEngine,
    kernels, store, host, open, run,
    /**
     * One request to a served holospace: `url` is /~/<space κ>/<path> (a Request too), `init` { method, headers, body,
     * from, build }. Routed by the kernel (HK-13) and always answered with a Response: the handler's, or a typed
     * refusal (http.mjs request). From the page itself, a request names the holospace that answers.
     */
    request: (input, init) => http.request(input, init),
    /**
     * Show a holospace's server in a View frame: the page its handler answers at `path`, in the frame's opaque sandbox
     * under the View policy (the frame is given sandbox="allow-scripts allow-forms" if it has none, and refused if its
     * sandbox would give it an origin), with the page's fetches of its own server bridged to the handler as requests
     * from `space` (view.mjs serveHttp). `space` is a holospace (app(), project()) or its κ. Gives the remover.
     * With `page`, the address of the shell's view.html, the preview is mounted as the shell's pages mount a View
     * (view.mjs, mountView): `frame` is an unsandboxed frame of this origin that holds view.html, and view.html makes
     * the opaque sandbox. A page with a Content-Security-Policy that runs no inline script (the shell's) needs this:
     * a srcdoc takes the policy of the page that holds it, and under Trusted Types a srcdoc of plain text is refused.
     */
    async preview(space, frame, { path = "/", local = {}, page = null } = {}) {
      const id = typeof space === "string" ? space : space?.id;
      if (page === null) {
        if (!frame.hasAttribute("sandbox")) frame.setAttribute("sandbox", "allow-scripts allow-forms");
        if (/allow-same-origin/.test(frame.getAttribute("sandbox"))) refuse("view.sandbox", "a preview runs in an opaque sandbox: its frame may not allow-same-origin");
      } else if (frame.hasAttribute("sandbox")) refuse("view.sandbox", "a preview through view.html is held by a frame of this origin: view.html makes its sandbox");
      const stop = serveHttp(frame, http.request, { from: id, maximum: HTTP_LIMITS.requestBytes });
      try {
        const html = await previewDocument(http.request, id, { path, local });
        if (page === null) frame.srcdoc = html;
        else await mountView(frame, html, { page: new URL(page, globalThis.location?.href) });
      } catch (error) { stop(); throw error; }
      return stop;
    },
    /** The store by Hologram's KappaStore contract (kappa.mjs): put by axis, get, pin, iterate, a range, a streaming write. */
    kappa,
    contain,
    /**
     * A workspace kept in the store, by name, as a file system provider. `label()` names its current version.
     * With `space`, a holospace of this host (an extension, an app), every request first asks the gate
     * kernel for "read" or "write" on `workspace/<name>/<path>`, with that holospace's declared
     * capabilities, scopes, trust and the user's grants; anything but "allow" is refused as fs.denied.
     * Without one the caller is the page itself, which owns the store, and nothing is asked.
     */
    workspace(name, { space = null } = {}) {
      const folder = storeFolder(store, name);
      const files = workspaceProvider(folder);
      const provider = space === null ? files : gatedProvider(files, (resource, path) => host.gate(space, resource, `workspace/${name}/${path}`));
      return Object.assign(Object.create(null), provider, { label: folder.label, [STORED]: true });
    },
    /**
     * An app's own holospace. `address` is the BLAKE3 label of the app as published: the holo the visitor
     * opened. It stays the app's while its model is edited and rebuilt, so the identity, and everything
     * kept under it, is the same on every visit and for every build of that app, and another app's is
     * another. Gives { id, arch, space, workspace, storage, grants }:
     *   workspace   the app's files, kept in the store under its identity, for the page that edits them
     *   storage     the app's own storage, behind the gate
     *   grants      the user's standing answers for this app, kept in the store: list(), allow(resource,
     *               prefix), refuse(resource, prefix), forget(resource, prefix)
     */
    async app({ address, arch = ARCHITECTURES[0], capabilities = ["read", "write"], trusted = false } = {}) {
      if (typeof address !== "string" || !/^blake3:[0-9a-f]{64}$/.test(address)) refuse("app.address", `${JSON.stringify(address)} is not the BLAKE3 label of a published app`);
      return holospaceOf({ app: address }, "app", { address }, { arch, capabilities, trusted });
    },
    /**
     * A project's own holospace, for an app that is being written: named by the project's ID, which
     * `prism-code init` writes into the file prism.project at the project's root (comment lines starting
     * with "#", a line id = "<64 lowercase hex>" from 32 random bytes, read by prism-code's own rule) and never
     * rewrites. No build reads that file, so the ID is in no holo. `files` are the project's files as
     * they were read, path to bytes, prism.project among them. The ID is read here, not by the caller,
     * and only from the project's own file: a holo is opened by its address (app()), never by an ID.
     *
     * The project's files are written into the holospace's workspace, and that workspace is given back
     * for the editor to open. Gives { id, project, arch, space, workspace, storage, grants }. A folder
     * with no prism.project, or one whose ID is not well formed, is refused (project.id): init writes one.
     */
    async project({ files, arch = ARCHITECTURES[0], capabilities = ["read", "write"], trusted = false } = {}) {
      const entries = files instanceof Map ? [...files] : Object.entries(files ?? {});
      const marker = entries.find(([path]) => path.replace(/^\/+/, "") === PROJECT_FILE);
      if (!marker || !isBytes(marker[1])) refuse("project.id", `the folder has no ${PROJECT_FILE}; run \`npx prism-code@latest init\` in it, which writes one with the project's ID and changes nothing else`);
      let text;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(marker[1]); } catch { refuse("project.id", `${PROJECT_FILE} is not text`); }
      const id = projectIdOf(text);
      if (id === null) refuse("project.id", `${PROJECT_FILE} states no ID: its first line id = "..." is not "<64 lowercase hex>"; run \`npx prism-code@latest init\` in the folder to report it`);
      let built = null;
      const held = await holospaceOf({ project: id }, "proj", { project: id }, { arch, capabilities, trusted, replaceOf: () => built.replace });
      await held.workspace.writeFiles(entries.map(([path, bytes]) => [path.replace(/^\/+/, ""), bytes]));
      built = builds(held.space);
      return Object.freeze({ ...held, ...built });
    },
    /**
     * A holospace's own storage: a folder kept in the store under its identity, behind the gate. The
     * kernel allows a holospace to read and write there with no grant, when it declares read and write
     * and the user has not refused it; nothing else of the store is reached through it.
     */
    storage: (space, options) => ownStorage(space, options),
    /** Any provider behind the gate, for a holospace: `target(path)` is what the gate's scope is matched against. */
    gated: (provider, space, target = (path) => path) => gatedProvider(provider, (resource, path) => host.gate(space, resource, target(path))),
    /**
     * A provider in the shape the IDE's workbench mounts with registerFileSystemOverlay. While the
     * workbench watches, changes made behind it are found by comparing the folder, and announced.
     */
    // A folder kept in the store is read-only in a tab that does not hold the store's lock, and the
    // workbench is told so, and told when that changes; a machine's folder is not the store's.
    workbench(provider, options) {
      const bench = workbenchProvider(provider, { digest: labelOf, ...(provider?.[STORED] ? { readonly: () => lock.writable === false, onReadonly: (listener) => store.onWritable(() => listener()) } : {}), ...options });
      // When the lock passes to this tab, the files the workbench has open are told, so they stop being read-only there.
      if (provider?.[STORED]) store.onWritable(() => bench.announceReadonly());
      return bench;
    },
    /**
     * The gate's answer for an editor extension's request (see extensionLine): { answer, place, line }.
     * The answer is the kernel's word and is handed back as it is: on "ask" nothing has been decided,
     * and the editor, which owns the question to the user, asks and comes back with `granted` or `denied`.
     */
    async extensionGate(facts) {
      const { place, line } = extensionLine(facts);
      return { answer: await kernels.capabilityGate.decide(line), place, line };
    },
    /** One request line to the gate kernel: allow, relayed, ask, deny, or invalid for a line it does not admit. */
    permission: (line) => kernels.capabilityGate.decide(typeof line === "string" ? line : permissionLine(line)),
    /**
     * The toolchain the shell's check and build run (toolchain.mjs): the one this release pins (toolchain-pin.mjs),
     * its files admitted by label into this store, Lean's kernel the one at kernelBase. Nothing of it is loaded until
     * a command needs it. `fetchBytes` is how its source is asked, `host` what runs a job (a worker per job here).
     */
    toolchain({ pin = TOOLCHAIN, fetchBytes: fetchToolchain, kernelFetch, host, timeoutMs } = {}) {
      let opened = null;
      const load = () => (opened ??= import(/* @vite-ignore */ new URL("./toolchain.mjs", import.meta.url).href).then(async (module) => module.openToolchain({
        pin, base, store, fetchBytes: fetchToolchain, host: (await host) ?? module.workerHost(),
        kernel: kernelPins(kernelBase ?? new URL("./lean-kernel/", base)),
        ...(kernelFetch ? { kernelFetch } : fetchBytes ? { kernelFetch: async (url) => new Response(await get(url)) } : {}),
      })).catch((error) => { opened = null; throw error; }));
      return Object.freeze({
        label: pin.label,
        version: pin.prismCode,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        listingBytes: async () => (await load()).listingBytes(),
        runner: async (name, options) => (await load()).runner(name, options),
        opened: load,
      });
    },
    /** Fetch bytes by `blake3:` or `sha256:` name from sources; admission decides what happens to each response. */
    fetchByName: (name, sources, { stage = "import" } = {}) => fetchByName(name, sources, kernels, { stage, fetchBytes: get }),
    sha256,
  });
}
