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
//   Store         holospace.store                      putBlob, getBlob, putObject, getObject, tags; κ-labels are BLAKE3
//                                                      writable in one tab at a time; persist() and persisted()
//                 holospace.storage(space)             a holospace's own storage: read and written with no grant
//   Permission    holospace.permission(line)           one request line to the gate kernel, one word back
//                 holospace.extensionGate(facts)       the same for an editor extension, from the editor's own facts
//
// The page that imports this owns the storage: the store is the importing origin's, not this site's.
// Proved: the kernel's rules. Tested, not proved: that this code does what an answer says.
import { openKernels, sha256 } from "./kernel.mjs";
import { buildOf, fetchByName, kindOf, nameOf, openApp } from "./open.mjs";
import { ARCHITECTURES, createHost, identityOf, lifeOf, ownStorageOf } from "./host.mjs";
import { bestBacking, labelOf, memoryBacking, openStore } from "./store.mjs";
import { STEPS_MAXIMUM, asBytes, asText, roomIn, sessionAt, stepOf } from "./session.mjs";
import { FILE_RESOURCE, changesBetween, checkPath, gatedProvider, quotaProvider, snapshotOf, walk, workspaceProvider } from "./workspace.mjs";
import { HOLOSPACE_LIMITS, bounded, containerRuntime, journalFrom, prismEngine } from "./hologram.mjs";
import { readObjects } from "./vendor/prism-code/src/uorc.mjs";
import { storeFolder } from "./workspace-store.mjs";
import { workbenchProvider } from "./workbench.mjs";
import { kappaStore } from "./kappa.mjs";
import { viewDocument, viewFiles, serveIntents, VIEW_POLICY } from "./view.mjs";

export {
  ARCHITECTURES, FILE_RESOURCE, HOLOSPACE_LIMITS, STEPS_MAXIMUM, VIEW_POLICY,
  asBytes, asText, buildOf, kappaStore, changesBetween, checkPath, createHost, fetchByName, gatedProvider, identityOf, kindOf, labelOf, memoryBacking, nameOf,
  openApp, openKernels, openStore, ownStorageOf, serveIntents, sessionAt, snapshotOf, stepOf, storeFolder, viewDocument, viewFiles, walk,
  workbenchProvider, workspaceProvider,
};

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const HERE = new URL("./", import.meta.url);
// The one lock of the store, per origin: locks are the origin's own, as its storage is.
const LOCK_NAME = "holospace-store";
// Marks a file provider whose folder is kept in the store.
const STORED = Symbol.for("holospace.stored");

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

/**
 * Open the runtime.
 *   base        where this release is published; the kernel holo and its pin are read from there
 *   fetchBytes  how bytes are fetched (url -> Uint8Array); the default is fetch
 *   backing     where the store keeps its bytes; the default is the best the browser has
 *   grants      { granted(id, resource, target), denied(id, resource, target) } for the gate; default: nothing granted
 *   locks       a LockManager (navigator.locks by default): the store is writable in one tab at a time
 *   reprove     (holoBytes) => { passed, theorems, reason }: re-checks the proof record a holo carries, with
 *               Lean's kernel, as prism-code's verify does; without it nothing is said about proofs
 *   requireProof  with reprove: an app whose proofs do not re-check is not handed out as verified
 * The kernel is opened by its fixed rule: its bytes are the pinned ones, verify as a holo and pass their own vectors.
 */
export async function openHolospace({ base = HERE, fetchBytes, backing, grants, locks = globalThis.navigator?.locks ?? null, reprove = null, requireProof = false } = {}) {
  const at = (path) => new URL(path, base).href;
  const get = fetchBytes ?? (async (url) => {
    const response = await fetch(url);
    if (!response.ok) refuse("load.fetch", `${url} answered ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  });
  const pinned = JSON.parse(new TextDecoder().decode(await get(at("./kernels/kernel.json"))));
  const kernels = await openKernels({ holoBytes: await get(at(`./${pinned.holo}`)), pin: pinned.blake3, sha256: pinned.sha256 ?? null });
  const inner = openStore(backing ?? (await bestBacking()), kernels, { discards: () => lock.writable !== false });

  // Storage is a cache, and it is written by one tab at a time. The first tab to open the store holds
  // its lock until it goes away; another tab reads everything and writes nothing (store.locked) until
  // then. Where the browser has no locks every tab writes, as before, and `writable` says "unknown".
  const lock = { writable: locks ? false : "unknown", listeners: new Set() };
  if (locks) {
    const hold = () => new Promise(() => {}); // held for as long as this page lives
    const taken = () => { lock.writable = true; for (const listener of [...lock.listeners]) listener(true); return hold(); };
    await new Promise((settled) => {
      locks.request(LOCK_NAME, { mode: "exclusive", ifAvailable: true }, (held) => {
        settled();
        if (held) return taken();
        // Another tab has it: wait in line, and write when it is this tab's turn.
        locks.request(LOCK_NAME, { mode: "exclusive" }, taken).catch(() => {});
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

  /**
   * The launch verdict for a holo's bytes. `dispatch`, `view` and `open` are there only when it is "verified".
   * With `reprove`, `reproved` is what Lean's kernel said of the holo's own proof record just now, and
   * `proved` is true only if it accepted every theorem; with `requireProof`, an app that is not proved
   * is blocked here, by this code (the launch verdict kernel has no word for it yet: tested, not proved).
   * Without `reprove`, `reproved` is null and nothing is said about proofs.
   */
  const open = async (bytes) => {
    const opened = await openApp(bytes, kernels);
    if (!reprove) return Object.freeze({ ...opened, reproved: null, proved: false });
    let reproved;
    try { reproved = await reprove(bytes.slice()); } catch (error) { reproved = { passed: false, theorems: [], reason: error?.code ?? error?.message ?? "the proof could not be re-checked" }; }
    const proved = opened.verdict === "verified" && reproved?.passed === true;
    if (requireProof && opened.verdict === "verified" && !proved) return Object.freeze({ ...opened, verdict: "blocked", error: "proof.refused", dispatch: null, view: null, open: null, name: null, vectors: [], reproved, proved: false });
    return Object.freeze({ ...opened, reproved, proved });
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
  // The guest of an opened app: the one WebAssembly object of the archive whose label is the one the
  // archive's own record names as its guest. Any other module in the bytes is not it.
  const guestOf = async (bytes, label) => {
    const read = readObjects(bytes);
    for (const object of read.objects ?? read) {
      const data = object.bytes ?? object.content ?? object;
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
   * Gives { id, limits, recovered, lost, phase, step(request), saved(), flush(), suspend(), resume(), terminate(), journal() }.
   * An app that keeps a session across requests is not run this way yet (container.stateful): use run().
   */
  async function contain({ bytes, opened, space } = {}) {
    if (opened?.verdict !== "verified") refuse("shell.not-verified", "only a verified app runs");
    if (opened.stateful || !opened.dispatch) refuse("container.stateful", "an app that keeps a session across requests does not run as a container yet; run() carries its session");
    if (typeof opened.guest !== "string") refuse("container.guest", "the archive does not name its guest");
    const name = space.id.slice(space.id.indexOf(":") + 1);
    const grant = bounded({});
    const storage = ownStorage(space, { quota: grant.storageQuotaBytes });
    const id = await runtime.provision({ code: await guestOf(bytes, opened.guest) });
    const caps = await runtime.grant(grant);
    const life = lifeOf(kernels);
    // The kernel's word for a move, or the move is not made.
    const decide = async (action, wanted) => {
      const answer = await life.step(action);
      if (answer !== wanted) refuse("lifecycle.refused", `the lifecycle kernel answered ${JSON.stringify(answer)} to ${action} while ${life.state.phase}`);
    };
    await decide("start", "started");
    // A history saved on an earlier visit is taken up; one that cannot be read is said, and the container starts clean.
    let handle = null;
    let lost = null;
    if ((await names.get(name)) !== null) {
      try { handle = await runtime.recover(name, id, caps, { storage }); } catch (error) { lost = error?.code ?? "container.history"; }
    }
    const recovered = handle !== null;
    handle ??= await runtime.spawn(id, caps, { name, storage });
    let snapshot = null;
    const running = () => { if (life.state.phase !== "running") refuse("runtime.phase", `the container is ${life.state.phase}`); };
    return Object.freeze({
      id,
      limits: Object.freeze({ memoryMaxBytes: Number(grant.memoryMaxBytes), cpuTimePerEventMs: Number(grant.cpuTimePerEventMs), storageQuotaBytes: Number(grant.storageQuotaBytes) }),
      recovered, lost,
      get phase() { return life.state.phase; },
      /** One request in, its answer out, as run() gives it: text, or "hex:…" for bytes that are not text. */
      async step(request) { running(); return [asText(await runtime.event(handle, asBytes(request)))]; },
      /** How far the steps are saved: { steps, saved, failed }. */
      saved: () => runtime.saved(handle),
      /** Wait until every answered step is saved. A page calls this when it is hidden. */
      flush: () => runtime.flush(handle),
      /** Suspend to a snapshot's κ, on the kernel's word. */
      async suspend() { running(); await runtime.flush(handle); await decide("suspend", "paused"); snapshot = await runtime.suspend(handle); return snapshot; },
      /** Resume from the snapshot the last suspend made, on the kernel's word. */
      async resume() {
        if (snapshot === null) refuse("runtime.phase", "nothing was suspended here");
        await decide("resume", "resumed");
        handle = await runtime.resume(snapshot, caps, { storage, name });
      },
      async terminate() { await decide("terminate", "ended"); await runtime.terminate(handle); },
      /** The steps so far, oldest first: [[request κ, answer κ]]. */
      journal: async () => (await journalFrom(kappa, await runtime.stateOf(handle), { containerId: id })).map((step) => step.labels),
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
    kernel: Object.freeze({ address: kernels.address, sha256: kernels.sha256, fingerprint: kernels.fingerprint, vectors: kernels.vectors, commit: pinned.commit ?? null, repository: pinned.repository ?? null }),
    kernels, store, host, open, run,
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
      const space = await host.provision({ app: address }, arch, { capabilities, scopes: {}, trusted });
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
      const folder = storeFolder(store, `app-${hex.slice(0, 58)}`);
      const workspace = Object.assign(Object.create(null), workspaceProvider(folder), { label: folder.label, [STORED]: true });
      return Object.freeze({
        id: space.id, arch: space.arch, address, space, workspace,
        storage: ownStorage(space),
        grants: Object.freeze({
          list: () => ({ granted: page.granted.map((row) => [...row]), denied: page.denied.map((row) => [...row]) }),
          allow: answer("granted", "denied"),
          refuse: answer("denied", "granted"),
          async forget(resource, prefix = "") { const before = { granted: page.granted, denied: page.denied }; page.granted = without(page.granted, resource, prefix); page.denied = without(page.denied, resource, prefix); try { await save(); } catch (error) { Object.assign(page, before); throw error; } },
        }),
      });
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
    /** Fetch bytes by `blake3:` or `sha256:` name from sources; admission decides what happens to each response. */
    fetchByName: (name, sources, { stage = "import" } = {}) => fetchByName(name, sources, kernels, { stage, fetchBytes: get }),
    sha256,
  });
}
