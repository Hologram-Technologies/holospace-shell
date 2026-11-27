// A holospace as a container, by Hologram's space contract
// (https://github.com/Hologram-Technologies/hologram, specs/refactor/02-space-contract.md).
//
// Three things here are Hologram's, written byte for byte so that what a tab makes a native
// Hologram host reads, and the reverse: the canonical form of a capability set, of a container
// manifest and of a snapshot ("realizations": an IRI, the κ-labels it refers to, a payload), and
// the rule by which authority only narrows (`admits`). A fourth is the κ a Prism holo v6 has as a
// Hologram application. They are held to vectors Hologram's own code produced (test/hologram.test.mjs).
//
// The runtime is Hologram's lifecycle, in JavaScript: provision, spawn, event, suspend to a κ,
// resume from a κ, terminate, a child that can hold no more than its parent, and revocation that
// follows delegation. It keeps nothing but content: a snapshot is a κ in the store, so a container
// suspended here resumes anywhere that store's content reaches.
//
// The engine is what runs a guest. For a Prism guest it is the browser's own WebAssembly: a fresh
// instance for each request, `holo_alloc` and `holo_run`, no imports. Such a guest keeps no memory
// between requests, so its state is its journal, and the journal is what a snapshot carries.
import { labelOf } from "./store.mjs";
import { scriptURL } from "./trusted-types.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const LABEL = /^blake3:[0-9a-f]{64}$/;
const KAPPA = 71;
export const IRI = Object.freeze({
  capabilitySet: "https://hologram.foundation/realization/capability-set",
  containerManifest: "https://hologram.foundation/realization/container-manifest",
  snapshot: "https://hologram.foundation/realization/snapshot",
  appManifest: "https://hologram.foundation/realization/app-manifest",
  // Not one of Hologram's, and not in its namespace: the journal of a Prism guest, a Prism format (README, "The journal object").
  journal: "https://uor.foundation/prism/journal/v1",
});

// ── bytes ────────────────────────────────────────────────────────────────────────────────────────
const u32 = (value) => { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value, true); return out; };
const u64 = (value) => { const out = new Uint8Array(8); new DataView(out.buffer).setBigUint64(0, BigInt(value), true); return out; };
const join = (parts) => { const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { out.set(part, at); at += part.length; } return out; };
const str = (text) => { const bytes = enc.encode(text); return join([u32(bytes.length), bytes]); };
const label = (value) => (LABEL.test(value ?? "") ? enc.encode(value) : refuse("hologram.label", `${JSON.stringify(value)} is not a blake3 κ-label`));

/** A realization's canonical form: the IRI, a zero byte, the labels it refers to, then its payload. */
export function encode(iri, refs, payload) {
  return join([enc.encode(iri), Uint8Array.of(0), u32(refs.length), ...refs.map(label), u32(payload.length), payload]);
}
/** The inverse: { refs, payload }. Bytes of another IRI, or cut short, are refused. */
export function decode(iri, bytes) {
  const head = enc.encode(iri);
  if (bytes.length < head.length + 9 || bytes[head.length] !== 0 || !head.every((byte, i) => bytes[i] === byte)) refuse("hologram.iri", `these bytes are not a ${iri.slice(iri.lastIndexOf("/") + 1)}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = head.length + 1;
  const count = view.getUint32(at, true);
  at += 4;
  if (at + count * KAPPA + 4 > bytes.length) refuse("hologram.truncated", "the realization is cut short");
  const refs = [];
  for (let i = 0; i < count; i++) { const ref = dec.decode(bytes.subarray(at, at + KAPPA)); if (!LABEL.test(ref)) refuse("hologram.label", "a reference is not a κ-label"); refs.push(ref); at += KAPPA; }
  const length = view.getUint32(at, true);
  at += 4;
  if (at + length !== bytes.length) refuse("hologram.truncated", "the realization's payload is not the length it states");
  return { refs, payload: bytes.slice(at, at + length) };
}

// ── the capability set ───────────────────────────────────────────────────────────────────────────
const NEP1 = enc.encode("NEP1");
const ordered = (scopes) => [...new Set(scopes)].sort((a, b) => { const [x, y] = [enc.encode(a), enc.encode(b)]; for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i]; return x.length - y.length; });
const scopes = (list) => join([u32(list.length), ...list.map(str)]);
/** Capabilities with every field present. A budget of 0 is Hologram's "unbounded". */
export function capabilities({ storageRoots = [], storageQuotaBytes = 0, fetchEndpoints = [], announceEndpoints = [], publishChannels = [], subscribeChannels = [], memoryMaxBytes = 0, cpuTimePerEventMs = 0, priorityWeight = 0 } = {}) {
  return Object.freeze({ storageRoots: Object.freeze([...storageRoots]), storageQuotaBytes: BigInt(storageQuotaBytes), fetchEndpoints: Object.freeze([...fetchEndpoints]), announceEndpoints: Object.freeze([...announceEndpoints]), publishChannels: Object.freeze([...publishChannels]), subscribeChannels: Object.freeze([...subscribeChannels]), memoryMaxBytes: BigInt(memoryMaxBytes), cpuTimePerEventMs: BigInt(cpuTimePerEventMs), priorityWeight: Number(priorityWeight) });
}
export function capabilitySetBytes(given) {
  const c = capabilities(given);
  const [fetch, announce] = [ordered(c.fetchEndpoints), ordered(c.announceEndpoints)];
  const payload = [u32(c.storageRoots.length), u32(c.publishChannels.length), u32(c.subscribeChannels.length), u64(c.storageQuotaBytes), u64(c.memoryMaxBytes), u64(c.cpuTimePerEventMs), u32(c.priorityWeight), Uint8Array.of(0)];
  if (fetch.length > 0 || announce.length > 0) payload.push(NEP1, scopes(fetch), scopes(announce));
  return encode(IRI.capabilitySet, [...c.storageRoots, ...c.publishChannels, ...c.subscribeChannels], join(payload));
}
export function capabilitySetOf(bytes) {
  const { refs, payload } = decode(IRI.capabilitySet, bytes);
  if (payload.length < 41) refuse("hologram.truncated", "the capability set's payload is cut short");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const [roots, publish, subscribe] = [view.getUint32(0, true), view.getUint32(4, true), view.getUint32(8, true)];
  if (roots + publish + subscribe !== refs.length) refuse("hologram.malformed", "the capability set's counts are not its references");
  if (payload[40] !== 0) refuse("hologram.malformed", "the capability set carries the legacy ambient-network flag");
  const lists = [[], []];
  if (payload.length > 41) {
    if (!NEP1.every((byte, i) => payload[41 + i] === byte)) refuse("hologram.malformed", "the capability set's extension is not known");
    let at = 45;
    for (const list of lists) {
      const count = view.getUint32(at, true); at += 4;
      for (let i = 0; i < count; i++) { const length = view.getUint32(at, true); at += 4; list.push(dec.decode(payload.subarray(at, at + length))); at += length; }
    }
    if (at !== payload.length) refuse("hologram.malformed", "the capability set's extension is not the length it states");
  }
  return capabilities({ storageRoots: refs.slice(0, roots), publishChannels: refs.slice(roots, roots + publish), subscribeChannels: refs.slice(roots + publish), storageQuotaBytes: view.getBigUint64(12, true), memoryMaxBytes: view.getBigUint64(20, true), cpuTimePerEventMs: view.getBigUint64(28, true), priorityWeight: view.getUint32(36, true), fetchEndpoints: lists[0], announceEndpoints: lists[1] });
}

/**
 * Authority only narrows. `admits(parent, child)` is true exactly when the child grants nothing the
 * parent does not and every budget is the same or tighter. A budget of 0 is unbounded: a bounded
 * parent never admits an unbounded child, though 0 is the smaller number.
 */
export function admits(parentGiven, childGiven) {
  const [parent, child] = [capabilities(parentGiven), capabilities(childGiven)];
  const subset = (a, b) => a.every((item) => b.includes(item));
  const budget = (p, c) => p === 0n || (c !== 0n && c <= p);
  const split = (scope) => { const rest = scope.slice("https://".length); const slash = rest.indexOf("/"); return [rest.slice(0, slash), rest.slice(slash)]; };
  const within = (p, c) => { const [pa, pp] = split(p); const [ca, cp] = split(c); return pa === ca && (pp === "/" || cp === pp || (cp.startsWith(pp) && (pp.endsWith("/") || cp[pp.length] === "/"))); };
  const endpoints = (c, p) => c.every((candidate) => p.some((scope) => within(scope, candidate)));
  return subset(child.storageRoots, parent.storageRoots) && subset(child.publishChannels, parent.publishChannels) && subset(child.subscribeChannels, parent.subscribeChannels)
    && budget(parent.storageQuotaBytes, child.storageQuotaBytes) && budget(parent.memoryMaxBytes, child.memoryMaxBytes) && budget(parent.cpuTimePerEventMs, child.cpuTimePerEventMs)
    && child.priorityWeight <= Math.max(parent.priorityWeight, 1)
    && endpoints(child.fetchEndpoints, parent.fetchEndpoints) && endpoints(child.announceEndpoints, parent.announceEndpoints);
}

// ── the container manifest and the snapshot ──────────────────────────────────────────────────────
export const containerManifestBytes = ({ code, initialState, parameters }) => encode(IRI.containerManifest, [code, initialState, parameters], new Uint8Array());
export function containerManifestOf(bytes) {
  const { refs, payload } = decode(IRI.containerManifest, bytes);
  if (refs.length !== 3 || payload.length !== 0) refuse("hologram.malformed", "a container manifest is three references and no payload");
  return { code: refs[0], initialState: refs[1], parameters: refs[2] };
}
export const snapshotBytes = ({ containerId, previous = null, storageUsed = 0, state }) => encode(IRI.snapshot, previous === null ? [containerId] : [containerId, previous], join([u64(storageUsed), state]));
export function snapshotOf(bytes) {
  const { refs, payload } = decode(IRI.snapshot, bytes);
  if (refs.length < 1 || refs.length > 2 || payload.length < 8) refuse("hologram.malformed", "a snapshot is a container, an optional previous snapshot, and a ledger");
  return { containerId: refs[0], previous: refs[1] ?? null, storageUsed: new DataView(payload.buffer, payload.byteOffset, 8).getBigUint64(0, true), state: payload.slice(8) };
}

// ── a Prism holo v6 as a Hologram application ────────────────────────────────────────────────────
const LAYER_KIND = Object.freeze({ wasm: 0, view: 3 });
/**
 * The canonical form of the Hologram AppManifest a Prism holo v6 has, from its manifest alone: what
 * it requires (its capability set's κ) and its layers, each a kind, an entry and the kind's own tag
 * (a guest's contract, a View's surface). Its κ is the app's identity in Hologram. A pure function
 * of the manifest: no store, no clock, no choice.
 */
export function appManifestBytes(manifest) {
  if (!LABEL.test(manifest?.requires ?? "") || !Array.isArray(manifest.layers) || manifest.layers.length === 0) refuse("hologram.manifest", "a v6 manifest names what it requires and its layers");
  const layers = manifest.layers.map((layer) => {
    const kind = LAYER_KIND[layer.kind] ?? refuse("hologram.manifest", `a ${JSON.stringify(layer.kind)} layer has no place in a Hologram application`);
    const tag = layer.kind === "wasm" ? layer.contract : layer.surface;
    if (typeof layer.entry !== "string" || typeof tag !== "string") refuse("hologram.manifest", `the ${layer.kind} layer has no entry or no ${layer.kind === "wasm" ? "contract" : "surface"}`);
    return { kind, kappa: layer.kappa, entry: layer.entry, tag };
  });
  const payload = join([u32(0), u32(layers.length), ...layers.flatMap((layer) => [Uint8Array.of(layer.kind), str(layer.entry), str(layer.tag)]), u32(0)]);
  return encode(IRI.appManifest, [manifest.requires, ...layers.map((layer) => layer.kappa)], payload);
}
export const appKappa = (manifest) => labelOf(appManifestBytes(manifest));

// ── the limits a holospace grants ────────────────────────────────────────────────────────────────
/**
 * What a holospace grants at most. A Prism app's own capability set leaves every budget at 0, which
 * Hologram reads as unbounded; a holospace bounds them, and an app may ask for less, never more.
 *   memory    64 MiB of linear memory per request: a text application's guest starts at 2 to 17
 *             pages (128 KiB to 1.1 MiB), so this is room to spare and far from the tab's own limit
 *   cpu       2 s for one request: a request to a built app takes well under a millisecond
 *   storage   64 MiB of its own storage per app
 */
export const HOLOSPACE_LIMITS = Object.freeze({ memoryMaxBytes: 64n * 1024n * 1024n, cpuTimePerEventMs: 2000n, storageQuotaBytes: 64n * 1024n * 1024n });
/** An app's capability set, bounded: its own grants, with each budget the smaller of its own and the holospace's. */
export function bounded(given, limits = HOLOSPACE_LIMITS) {
  const c = capabilities(given);
  const least = (own, limit) => (own === 0n || own > limit ? limit : own);
  return capabilities({ ...c, memoryMaxBytes: least(c.memoryMaxBytes, limits.memoryMaxBytes), cpuTimePerEventMs: least(c.cpuTimePerEventMs, limits.cpuTimePerEventMs), storageQuotaBytes: least(c.storageQuotaBytes, limits.storageQuotaBytes) });
}

// ── the runtime ──────────────────────────────────────────────────────────────────────────────────
/**
 * Hologram's container lifecycle over a store (kappa.mjs) and an engine.
 *
 * An engine is { instantiate(code, context) -> instance, init(instance, state), event(instance, bytes)
 * -> answer, state(instance) -> bytes, restore(instance, bytes) }. `state` is what a snapshot carries
 * and `restore` puts it back: for a guest with linear memory that is its memory; for a Prism guest
 * it is the journal.
 */
export function containerRuntime({ store, engine, names = null }) {
  const put = (bytes) => store.put("blake3", bytes);
  const need = async (kappa, what) => (await store.get(kappa)) ?? refuse("runtime.absent", `${what} ${kappa} is not in the store`);
  const instances = new Map(); // handle -> { id, caps, instance, phase, previous, used, storage }
  const revoked = new Set(); // capability-set κ
  const delegatedFrom = new Map(); // child capability-set κ -> parent's
  let next = 1;
  const isRevoked = (caps) => { for (let at = caps, hops = 0; at !== undefined && hops < 1024; at = delegatedFrom.get(at), hops++) if (revoked.has(at)) return true; return false; };
  const live = (handle) => instances.get(handle) ?? refuse("runtime.handle", `no container has the handle ${handle}`);
  const allowed = (caps) => { if (isRevoked(caps)) refuse("runtime.revoked", `the capability set ${caps} is revoked, itself or through the one it was delegated from`); };
  const capsOf = async (kappa) => capabilitySetOf(await need(kappa, "the capability set"));

  async function start(id, caps, snapshot = null, storage = null, name = null) {
    allowed(caps);
    const grant = await capsOf(caps);
    const manifest = containerManifestOf(await need(id, "the container"));
    // What the engine has made durable is remembered under the container's name, if it has one: a tab
    // that is gone before any suspend is then recovered from there (recover).
    const onSaved = name === null || names === null ? null : ({ state }) => names.set(name, dec.decode(state));
    const instance = await engine.instantiate(await need(manifest.code, "the container's code"), { capabilities: grant, store, onSaved, containerId: id });
    let used = 0n;
    if (snapshot === null) await engine.init(instance, await need(manifest.initialState, "the container's initial state"));
    else { await engine.restore(instance, snapshot.state); used = snapshot.storageUsed; }
    const handle = next++;
    instances.set(handle, { id, caps, instance, phase: "running", previous: snapshot?.kappa ?? null, used, storage, name });
    return handle;
  }

  return Object.freeze({
    /**
     * Store the code, the initial state and the parameters, then the manifest. Its κ is the container's id.
     * `code` may be the κ of code the store already holds, which is then neither read nor written again: the
     * id is a function of the labels alone. Code the store does not hold is refused (runtime.absent).
     */
    async provision({ code, initialState = new Uint8Array(), parameters = new Uint8Array() }) {
      const codeKappa = typeof code === "string" ? ((await store.contains(code)) ? code : refuse("runtime.absent", `the code ${code} is not in the store`)) : await put(code);
      return put(containerManifestBytes({ code: codeKappa, initialState: await put(initialState), parameters: await put(parameters) }));
    },
    /** Store a capability set. Its κ is the authority a container is spawned under. */
    grant: (caps) => put(capabilitySetBytes(caps)),
    /**
     * Spawn a container. `storage` is the container's own storage, if it has one: anything with used(),
     * as holospace.mjs's storage(space) has. A snapshot then carries what it holds at the suspend.
     * `name` is the caller's name for it (a holospace's id, say): with `names` given to the runtime, what the
     * engine saves as the container runs is remembered under it.
     */
    spawn: (id, caps, { storage = null, name = null } = {}) => start(id, caps, null, storage, name),
    /**
     * A container whose tab was gone before it was suspended: started again from what its engine had saved
     * under `name`. What it has is every step that was saved, each whole; a step that was answered and not
     * yet saved is not there. Nothing saved under the name is refused (runtime.absent), and so is a journal
     * that is another container's (engine.container): a name never carries one app's steps into another.
     */
    async recover(name, id, caps, { storage = null } = {}) {
      const saved = names === null ? null : await names.get(name);
      if (typeof saved !== "string" || saved === "") refuse("runtime.absent", `nothing is saved under the name ${name}`);
      return start(id, caps, { state: enc.encode(saved), storageUsed: 0n, kappa: null }, storage, name);
    },
    /** How far a container's steps are saved: { steps, saved }. A step counts as saved only once the store has answered. */
    saved(handle) { const held = live(handle); return engine.savedOf?.(held.instance) ?? null; },
    /** Wait until everything answered so far is saved. A page calls this when it is hidden; suspend does it itself. */
    flush: async (handle) => { for (const held of handle === undefined ? instances.values() : [live(handle)]) await engine.flush?.(held.instance); },
    /** A child under a running parent. Its capability set must be one the parent's admits. */
    async spawnChild(parent, id, caps, { storage = null } = {}) {
      const holder = live(parent);
      allowed(holder.caps);
      if (!admits(await capsOf(holder.caps), await capsOf(caps))) refuse("runtime.containment", "a child cannot hold more than its parent");
      delegatedFrom.set(caps, holder.caps);
      return start(id, caps, null, storage);
    },
    /** Deliver one event. The runtime writes nothing for it: what an engine keeps of an event, and when it saves it, is the engine's. */
    async event(handle, bytes) {
      const held = live(handle);
      if (held.phase !== "running") refuse("runtime.phase", `the container is ${held.phase}`);
      allowed(held.caps);
      return engine.event(held.instance, bytes);
    },
    /** Suspend: the state goes into the store as a snapshot, and the snapshot's κ is the answer. */
    async suspend(handle) {
      const held = live(handle);
      if (held.phase !== "running") refuse("runtime.phase", `the container is ${held.phase}`);
      if (held.storage) held.used = BigInt(await held.storage.used());
      const kappa = await put(snapshotBytes({ containerId: held.id, previous: held.previous, storageUsed: held.used, state: await engine.state(held.instance) }));
      held.phase = "suspended";
      held.previous = kappa;
      await engine.dispose?.(held.instance);
      return kappa;
    },
    /** Resume from a snapshot's κ, into a new handle. Nothing but content is needed: any store that holds it will do. */
    async resume(snapshotKappa, caps, { storage = null, name = null } = {}) {
      const snapshot = snapshotOf(await need(snapshotKappa, "the snapshot"));
      return start(snapshot.containerId, caps, { ...snapshot, kappa: snapshotKappa }, storage, name);
    },
    /** Remove the instance. A handle that is not held is refused at once; what is answered is the engine's release of it. */
    terminate(handle) { const held = live(handle); instances.delete(handle); return Promise.resolve(engine.dispose?.(held.instance)).then(() => {}); },
    info(handle) { const held = instances.get(handle); return held ? { id: held.id, capabilities: held.caps, phase: held.phase, storageUsed: held.used } : null; },
    list: () => [...instances.keys()],
    /** Revoke a capability set. Everything spawned under it, or under one delegated from it, is refused from now on. */
    revoke(caps) { revoked.add(caps); },
    /** What the engine holds for a container now: for a test, and for a caller that shows it. */
    stateOf: (handle) => engine.state(live(handle).instance),
  });
}

// ── the engine for a Prism guest ─────────────────────────────────────────────────────────────────
const PAGE = 65536;
const leb = (value) => { const out = []; let rest = value >>> 0; do { let byte = rest & 0x7f; rest >>>= 7; if (rest !== 0) byte |= 0x80; out.push(byte); } while (rest !== 0); return out; };
const readLeb = (bytes, at) => { let value = 0, shift = 0, byte; do { byte = bytes[at++]; value |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80); return [value >>> 0, at]; };

/**
 * The same module with its memory unable to grow past `maximumBytes`. A WebAssembly memory states its
 * own limits; a guest that states none may grow until the engine itself gives out. The limit is
 * written into the module's memory section before it is compiled, so the engine enforces it and a
 * guest that passes it traps. Nothing else of the module is touched; its label is still that of the
 * bytes as published, which is what was checked.
 */
export function capMemory(wasm, maximumBytes) {
  const pages = Number(BigInt(maximumBytes) / BigInt(PAGE));
  if (wasm.length < 8 || wasm[0] !== 0 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) refuse("engine.module", "the guest is not a WebAssembly module");
  const parts = [wasm.subarray(0, 8)];
  let found = false;
  for (let at = 8; at < wasm.length;) {
    const id = wasm[at];
    const [size, body] = readLeb(wasm, at + 1);
    const end = body + size;
    if (id !== 5) { parts.push(wasm.subarray(at, end)); at = end; continue; }
    const [count, first] = readLeb(wasm, body);
    if (count !== 1) refuse("engine.memory", "a guest has exactly one memory");
    const flags = wasm[first];
    if (flags & ~1) refuse("engine.memory", "a guest's memory is plain: not shared, not 64-bit");
    const [minimum, afterMinimum] = readLeb(wasm, first + 1);
    const [stated, afterLimits] = flags & 1 ? readLeb(wasm, afterMinimum) : [null, afterMinimum];
    if (minimum > pages) refuse("engine.memory", `the guest starts with ${minimum * PAGE} bytes of memory; this holospace grants ${pages * PAGE}`);
    const limited = [...leb(1), 1, ...leb(minimum), ...leb(stated === null ? pages : Math.min(stated, pages)), ...wasm.subarray(afterLimits, end)];
    parts.push(Uint8Array.from([5, ...leb(limited.length), ...limited]));
    found = true;
    at = end;
  }
  if (!found) refuse("engine.memory", "the guest defines no memory");
  return join(parts);
}

// ── the journal object ───────────────────────────────────────────────────────────────────────────
export const JOURNAL_VERSION = 1;
/**
 * The steps of one suspend, as one object. A realization like the others: the journal's IRI, a zero
 * byte, the labels it refers to, a payload. It refers first to its container (the container
 * manifest's κ), as a snapshot does, and then to the one journal object before it, if there is one:
 * a container's whole history is a chain read back from the newest, and every object in it says whose
 * it is, so one app's steps are never taken for another's. The payload is
 *   u32 version (1), u32 steps, then for each step in order: u32 length, the request; u32 length, the answer
 * with every number little-endian. A step's bytes are in the object itself, so a suspend is one write.
 */
export function journalBytes({ containerId, previous = null, steps }) {
  if (steps.length === 0) refuse("hologram.journal", "a journal object holds at least one step");
  return encode(IRI.journal, previous === null ? [containerId] : [containerId, previous], join([u32(JOURNAL_VERSION), u32(steps.length), ...steps.flatMap(({ request, answer }) => [u32(request.length), request, u32(answer.length), answer])]));
}
/** The inverse: { containerId, previous, steps: [{ request, answer }] }. Another version, or bytes that do not end where they say, are refused. */
export function journalOf(bytes) {
  const { refs, payload } = decode(IRI.journal, bytes);
  if (refs.length < 1 || refs.length > 2) refuse("hologram.journal", "a journal object refers to its container, and then to the one before it or to nothing more");
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (payload.length < 8) refuse("hologram.truncated", "the journal object is cut short");
  if (view.getUint32(0, true) !== JOURNAL_VERSION) refuse("hologram.journal", `this is journal version ${view.getUint32(0, true)}; version ${JOURNAL_VERSION} is read here`);
  const count = view.getUint32(4, true);
  if (count === 0) refuse("hologram.journal", "a journal object holds at least one step");
  let at = 8;
  const take = () => {
    if (at + 4 > payload.length) refuse("hologram.truncated", "the journal object is cut short");
    const length = view.getUint32(at, true);
    at += 4;
    if (at + length > payload.length) refuse("hologram.truncated", "the journal object is cut short");
    const part = payload.slice(at, at + length);
    at += length;
    return part;
  };
  const steps = [];
  for (let i = 0; i < count; i++) steps.push({ request: take(), answer: take() });
  if (at !== payload.length) refuse("hologram.truncated", "the journal object holds more than its steps");
  return { containerId: refs[0], previous: refs[1] ?? null, steps };
}
const CHAIN_MAXIMUM = 100000;
/**
 * A Prism container's history, read from a store: `state` is a snapshot's state, which is empty for
 * a container that has answered nothing, or else the κ of its newest journal object. The answer is
 * every step in order, oldest first, with the labels of its request and its answer. With
 * `containerId` given, every object of the chain must name that container: a journal that is another
 * container's, anywhere in its chain, is refused (engine.container) and nothing of it is answered.
 */
export async function journalFrom(store, state, { containerId = null } = {}) {
  if (state.length === 0) return [];
  let at = dec.decode(state);
  if (state.length !== KAPPA || !LABEL.test(at)) refuse("engine.state", "a Prism guest's state is the κ of its newest journal object, or nothing");
  const segments = [];
  for (let hops = 0; at !== null; hops++) {
    if (hops >= CHAIN_MAXIMUM) refuse("engine.state", "the journal's chain does not end");
    const { containerId: owner, previous, steps } = journalOf((await store.get(at)) ?? refuse("runtime.absent", `the journal object ${at} is not in the store`));
    if (containerId !== null && owner !== containerId) refuse("engine.container", `the journal object ${at} is the journal of the container ${owner}, not of ${containerId}`);
    segments.push(steps);
    at = previous;
  }
  return segments.reverse().flat().map(({ request, answer }) => ({ request, answer, labels: [labelOf(request), labelOf(answer)] }));
}

/**
 * The engine for a Prism guest: `memory`, `holo_alloc`, `holo_run`, no imports, on the host's own
 * WebAssembly. Each request runs on a fresh instance, so a guest keeps nothing between requests. Its
 * state is therefore its journal: each request and the answer it was given, in order. A suspend
 * writes the steps since the last one as one journal object (journalBytes) that names the object
 * before it, and the snapshot carries the κ of the newest: a container resumed from it reads the
 * chain back and has the same history.
 *
 * When the journal is saved is `journal`, by the owner's choice:
 *   "step"     (the default) the answer is given at once and the step is written right after, in
 *              order, without the caller waiting. Steps answered while a write is under way go in
 *              the next object together. A step is saved only once the store has answered (savedOf);
 *              a tab that is gone loses at most the steps answered and not yet saved.
 *   "suspend"  nothing is written until the container is suspended: a tab that is gone loses the
 *              steps since the last suspend.
 * Either way no state is lost, only history: an app that answers each request alone carries its
 * state in the request.
 *
 * Enforced from the capability set:
 *   memory  by the module's own stated maximum (capMemory): the engine's limit, not a request.
 *   time    by running the guest in a worker of its own. A request that has not answered when the
 *           limit passes has its worker ended and is refused (engine.time); it leaves no step in the
 *           journal, and the next request starts a new worker. The limit is time on the clock from
 *           the moment the request is handed to an idle, ready worker: a thread cannot be timed from
 *           outside by the processor time it used, so a machine that is busy elsewhere counts against
 *           the guest. A grant of 0 is no limit.
 * A caller releases a container's worker with dispose(); the runtime does it on suspend and terminate.
 */
const GUEST = `
let compiled = null;
// A new instance reserves its memory's address space, about 10 GiB, from the whole browser process. When the process has
// none left, the engine refuses with "Out of memory: Cannot allocate Wasm memory". It collects this thread's own spent
// instances before it refuses, but not other threads': a replay's worker holds one per vector until it is ended a few
// seconds later. Space comes back as those end, so the instance is asked for again, a few times and later each time,
// before the request fails. Any other error fails at once. (What held the most, the page's kernel answering the same
// requests on a fresh instance each time, now answers each distinct request once: kernel.mjs.)
const OUT_OF_SPACE = /Out of memory|Cannot allocate Wasm memory/;
const RETRY_MS = [25, 100, 400, 1000]; // 1.5 s in all, inside the 2 s a request is granted
async function instantiate() {
  for (let attempt = 0; ; attempt += 1) {
    try { return new WebAssembly.Instance(compiled, {}); }
    catch (error) {
      if (!(error instanceof RangeError) || !OUT_OF_SPACE.test(String(error.message)) || attempt >= RETRY_MS.length) throw error;
      await new Promise((done) => setTimeout(done, RETRY_MS[attempt]));
    }
  }
}
on(async (message) => {
  if (message.code) {
    try { compiled = await WebAssembly.compile(message.code); post({ ready: true }); }
    catch (error) { post({ ready: false, message: String(error && error.message || error) }); }
    return;
  }
  try {
    const exports = (await instantiate()).exports;
    const request = message.request;
    const at = exports.holo_alloc(request.length) >>> 0;
    new Uint8Array(exports.memory.buffer).set(request, at);
    const packed = BigInt.asUintN(64, exports.holo_run(at, request.length));
    const from = Number(packed >> 32n), length = Number(packed & 0xffffffffn);
    if (from + length > exports.memory.buffer.byteLength) { post({ id: message.id, code: "engine.answer", message: "the guest's answer lies outside its memory" }); return; }
    const answer = new Uint8Array(exports.memory.buffer, from, length).slice();
    post({ id: message.id, answer }, [answer.buffer]);
  } catch (error) { post({ id: message.id, code: "engine.trap", message: "the guest stopped: " + (error && error.message || error) }); }
});
`;
const NODE_PORT = `const port = require("node:worker_threads").parentPort; const on = (take) => port.on("message", take); const post = (message, transfer) => port.postMessage(message, transfer);`;
const PAGE_PORT = `const on = (take) => { self.onmessage = (event) => take(event.data); }; const post = (message, transfer) => self.postMessage(message, transfer || []);`;
const SETUP_MS = 10000;
/** A worker running `source` (GUEST by default), as { post, end, onmessage, onerror }: a page's Worker, or Node's. */
async function guestWorker(source = GUEST, { module = false } = {}) {
  if (typeof Worker === "function" && typeof Blob === "function" && typeof URL?.createObjectURL === "function") {
    const address = URL.createObjectURL(new Blob([PAGE_PORT, source], { type: "text/javascript" }));
    const worker = module ? new Worker(scriptURL(address), { type: "module" }) : new Worker(scriptURL(address));
    const port = { post: (message, transfer = []) => worker.postMessage(message, transfer), end: () => { worker.terminate(); URL.revokeObjectURL(address); }, hold() {}, release() {}, onmessage: null, onerror: null };
    worker.onmessage = (event) => port.onmessage?.(event.data);
    worker.onerror = (event) => { event.preventDefault?.(); port.onerror?.(new Error(event.message ?? "the guest's worker failed")); };
    return port;
  }
  const threads = "node:worker_threads";
  const { Worker: NodeWorker } = await import(/* @vite-ignore */ threads);
  const worker = new NodeWorker(NODE_PORT + source, { eval: true });
  const port = { post: (message, transfer = []) => worker.postMessage(message, transfer), end: () => { worker.terminate(); }, hold: () => worker.ref(), release: () => worker.unref(), onmessage: null, onerror: null };
  worker.on("message", (message) => port.onmessage?.(message));
  worker.on("error", (error) => port.onerror?.(error));
  // An idle guest's worker never keeps Node alive; one that owes an answer does (hold, release).
  // After the listeners: adding one holds the process open again.
  worker.unref();
  return port;
}

export function prismEngine({ now = () => performance.now(), journal = "step" } = {}) {
  if (journal !== "step" && journal !== "suspend") refuse("engine.journal", `the journal is saved after each "step" or at "suspend", not ${JSON.stringify(journal)}`);
  // Write what is answered and not yet saved, as one object after the one before. One write at a time,
  // in order. A write that fails leaves its steps waiting, first in line, and is tried again by the next.
  const save = (instance) => (instance.writing = instance.writing.then(async () => {
    if (instance.pending.length === 0) return;
    const steps = instance.pending;
    instance.pending = [];
    try {
      const head = await instance.store.put("blake3", journalBytes({ containerId: instance.containerId, previous: instance.head, steps }));
      instance.head = head;
      instance.saved += steps.length;
      instance.failed = null;
      await instance.onSaved?.({ state: enc.encode(head), saved: instance.saved });
    } catch (error) {
      if (instance.saved + instance.pending.length < instance.journal.length) instance.pending = [...steps, ...instance.pending];
      instance.failed = error;
    }
  }));
  // The instance's worker, started and holding the compiled guest. One is made when there is none.
  const ready = (instance) => (instance.worker ??= (async () => {
    const port = await guestWorker();
    port.hold();
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Object.assign(new Error(`the guest was not ready to run in ${SETUP_MS} ms`), { code: "engine.time" })), SETUP_MS);
        port.onmessage = (message) => { clearTimeout(timer); message.ready ? resolve() : reject(Object.assign(new Error(`the guest did not compile: ${message.message}`), { code: "engine.module" })); };
        port.onerror = (error) => { clearTimeout(timer); reject(Object.assign(new Error(`the guest's worker failed: ${error?.message ?? error}`), { code: "engine.trap" })); };
        port.post({ code: instance.code });
      });
    } catch (error) { port.end(); instance.worker = null; throw error; }
    port.release();
    return port;
  })());
  const drop = async (instance) => { const worker = instance.worker; instance.worker = null; if (worker) try { (await worker).end(); } catch { /* it never started */ } };
  // One request on the instance's worker, ended at the limit.
  const run = async (instance, request) => {
    const port = await ready(instance);
    const id = ++instance.asked;
    const started = now();
    port.hold();
    try {
      return await new Promise((resolve, reject) => {
        const timer = instance.cpuLimitMs > 0 ? setTimeout(() => reject(Object.assign(new Error(`the guest did not answer in the ${instance.cpuLimitMs} ms this holospace grants one request; it was stopped`), { code: "engine.time", limitMs: instance.cpuLimitMs })), instance.cpuLimitMs) : null;
        const settle = (work) => { if (timer !== null) clearTimeout(timer); work(); };
        port.onmessage = (message) => { if (message.id !== id) return; settle(() => (message.answer ? resolve(message.answer) : reject(Object.assign(new Error(message.message), { code: message.code })))); };
        port.onerror = (error) => settle(() => reject(Object.assign(new Error(`the guest stopped: ${error?.message ?? error}`), { code: "engine.trap", lost: true })));
        const copy = request.slice();
        port.post({ id, request: copy }, [copy.buffer]);
      });
    } catch (error) {
      // A guest that ran out of time, or took its worker down with it, does not keep the worker.
      if (error?.code === "engine.time" || error?.lost) await drop(instance);
      throw error;
    } finally { if (instance.worker !== null) port.release(); instance.last = { ms: now() - started }; }
  };
  return Object.freeze({
    async instantiate(code, { capabilities: grant, store, onSaved = null, containerId }) {
      const limit = grant.memoryMaxBytes === 0n ? null : grant.memoryMaxBytes;
      const capped = limit === null ? code.slice() : capMemory(code, limit);
      const module = await WebAssembly.compile(capped);
      const exported = WebAssembly.Module.exports(module).map((entry) => entry.name);
      if (WebAssembly.Module.imports(module).length > 0 || !["memory", "holo_alloc", "holo_run"].every((name) => exported.includes(name))) refuse("engine.contract", "the guest is not a Prism guest: it exports memory, holo_alloc and holo_run and imports nothing");
      const instance = { code: capped, store, containerId, journal: [], pending: [], head: null, saved: 0, failed: null, writing: Promise.resolve(), onSaved, cpuLimitMs: Number(grant.cpuTimePerEventMs), last: null, worker: null, asked: 0, queue: Promise.resolve() };
      await ready(instance);
      return instance;
    },
    async init(instance, state) { if (state.length !== 0) refuse("engine.state", "a Prism guest starts with no state"); },
    /** One request in, its answer out. The step goes into the journal, by the labels of both, and is saved after the answer or at suspend (`journal`). Requests to one container run one at a time, in the order they came. */
    event(instance, request) {
      const turn = instance.queue.then(async () => {
        const answer = await run(instance, request);
        const step = [labelOf(request), labelOf(answer)];
        instance.pending.push({ request: request.slice(), answer: answer.slice() });
        instance.journal.push(step);
        if (journal === "step") save(instance);
        return answer;
      });
      instance.queue = turn.catch(() => {});
      return turn;
    },
    /** End the instance's worker. Its journal stays; a later request would start a new worker. */
    dispose: (instance) => drop(instance),
    /** The κ of the newest journal object, after writing the steps since the last one as one object. Nothing, for a container that has answered nothing. */
    async state(instance) {
      await save(instance);
      if (instance.pending.length > 0) throw instance.failed ?? Object.assign(new Error("the journal could not be saved"), { code: "engine.state" });
      return instance.head === null ? new Uint8Array() : enc.encode(instance.head);
    },
    async restore(instance, bytes) {
      instance.journal = (await journalFrom(instance.store, bytes, { containerId: instance.containerId })).map((step) => step.labels);
      instance.pending = [];
      instance.saved = instance.journal.length;
      instance.head = bytes.length === 0 ? null : dec.decode(bytes);
    },
    /** How far the journal is saved: { steps, saved, failed }. `failed` is the last write's error while steps still wait on it. */
    savedOf: (instance) => ({ steps: instance.journal.length, saved: instance.saved, failed: instance.saved < instance.journal.length ? instance.failed : null }),
    /** Wait for everything answered so far to be saved; refused with the store's own error if it cannot be. */
    async flush(instance) { await save(instance); if (instance.pending.length > 0) throw instance.failed ?? Object.assign(new Error("the journal could not be saved"), { code: "engine.state" }); },
    /** The journal as it stands: [[request κ, answer κ]]. */
    journalOf: (instance) => instance.journal.map((step) => [...step]),
  });
}

// ── the engine for an app that keeps a session ─────────────────────────────────────────────────
/**
 * The guest of a session-world app runs in a worker of its own as well, but a session is the package's
 * to run (prism-code's loadArchive(...).open()), so the worker loads the package's reader and the holo
 * itself. Before the holo is read there, the worker's WebAssembly.compile is bound to capMemory, so
 * every module the package compiles in it is held to the holospace's memory limit.
 */
const SESSION_GUEST = `
let session = null;
on(async (message) => {
  if (message.holo) {
    try {
      const { capMemory, loadArchive } = await import(message.entry);
      if (message.memory) {
        const compile = WebAssembly.compile.bind(WebAssembly);
        WebAssembly.compile = (bytes) => compile(capMemory(new Uint8Array(bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes), BigInt(message.memory)));
      }
      const app = await loadArchive(message.holo, { capabilities: null, capabilitySet: undefined, allowUnverified: true });
      session = await app.open();
      post({ ready: true });
    } catch (error) { post({ ready: false, code: error && error.code, message: String(error && error.message || error) }); }
    return;
  }
  try {
    const answers = (await session.dispatch(message.request)).map((answer) => answer.slice());
    post({ id: message.id, answers }, answers.map((answer) => answer.buffer));
  } catch (error) { post({ id: message.id, ended: (error && error.code) || "session.failed", message: String(error && error.message || error) }); }
});
`;
/** The most steps a session keeps: past it, it takes no more (session.full), as run() does. */
export const SESSION_STEPS_MAXIMUM = 10_000;
// A session step's answer, as one value: 0, then the answers, each with its length; or 1, then the code of what ended it.
const answersBytes = (answers) => join([Uint8Array.of(0), u32(answers.length), ...answers.flatMap((answer) => [u32(answer.length), answer])]);
const endedBytes = (code) => join([Uint8Array.of(1), enc.encode(String(code))]);
function answersOf(bytes) {
  if (bytes[0] === 1) return { ended: dec.decode(bytes.subarray(1)) };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const answers = [];
  let at = 5;
  for (let i = 0, count = view.getUint32(1, true); i < count; i++) { const length = view.getUint32(at, true); answers.push(bytes.slice(at + 4, at + 4 + length)); at += 4 + length; }
  return { answers };
}
const sameBytes = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * The engine for an app that keeps a session (hologram:guest/core-wasm@2). Its code is the whole holo:
 * the package opens the session from it. Its state is its journal, as for prismEngine, with each step's
 * answers (or the code of what ended the session) as the answer. No guest memory is ever saved: a
 * session is rebuilt by giving a fresh one the same requests in the same order, and each rebuilt answer
 * must be the journaled one, or the session is refused (session.diverged). So after a reload, after a
 * suspend, and after a request that ran out of time and took its worker with it, the session is where
 * the journal says it was. A step that fails ends the session, and that end is journaled.
 *
 * `entry` is the address of what the worker imports (session-worker.mjs: the package's reader and
 * capMemory). By default, in a page, session-worker.bundle.mjs beside this module or the bundle that
 * holds it; in Node, session-worker.mjs, which needs no build.
 */
const SESSION_ENTRY = () => new URL(typeof Worker === "function" ? "./session-worker.bundle.mjs" : "./session-worker.mjs", import.meta.url).href;

/**
 * Replay a holo's acceptance vectors in a worker of their own, which is ended when they are done.
 *
 * Every vector runs on a fresh instance of the guest (the package's acceptance), and the engine keeps each
 * instance's memory reserved until it is collected: about 10 GiB of address space apiece, against roughly a
 * terabyte for the whole browser process. Replayed on a page's own thread, on every open and every proved build,
 * they piled up there (123 in one run of the edit loop) until another thread of the page, an app's guest, could
 * get no instance at all ("Out of memory: Cannot allocate Wasm memory for new instance"). Ending the worker gives
 * all of it back at once, whatever the collector has done. Gives { total, passed, failed }, `failed` the indices of
 * the vectors that were not answered as recorded.
 *
 * The bytes are the ones the caller has just read and judged (seal, members, provenance); the worker reads them
 * again only to run them. `entry` is what the worker imports the package's reader from (session-worker.mjs).
 */
const REPLAY_GUEST = `
on(async (message) => {
  try {
    const { loadArchive } = await import(message.entry);
    const app = await loadArchive(message.holo, { capabilities: null, capabilitySet: undefined, allowUnverified: true });
    const result = await app.acceptance();
    post({ done: true, total: result.total, passed: result.passed, failed: result.failed.map((f) => f.index) });
  } catch (error) { post({ done: false, code: error && error.code, message: String(error && error.message || error) }); }
});
`;
// One worker per replay, started when it is needed. A worker kept warm in advance was faster to reopen an app from
// the store, but WebKit on Linux lost some of those workers' answers, and its tests failed; this way passed in every
// engine there. A replay that does not answer in REPLAY_MS is stopped.
const REPLAY_MS = 60000;
/** Throws `engine.setup` when no worker could be started here; the caller then replays on its own thread. */
export async function replayInWorker(holo, { entry = SESSION_ENTRY() } = {}) {
  let port;
  try { port = await guestWorker(REPLAY_GUEST, { module: true }); } catch (error) { throw Object.assign(new Error(`no worker for the replay: ${error?.message ?? error}`), { code: "engine.setup" }); }
  port.hold();
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error(`the replay's worker did not answer in ${REPLAY_MS} ms`), { code: "engine.time" })), REPLAY_MS);
      port.onmessage = (message) => { clearTimeout(timer); resolve(message); };
      port.onerror = (error) => { clearTimeout(timer); reject(Object.assign(new Error(`the replay's worker failed: ${error?.message ?? error}`), { code: "engine.trap" })); };
      const copy = holo.slice();
      port.post({ holo: copy, entry }, [copy.buffer]);
    });
    if (!reply.done) throw Object.assign(new Error(reply.message), { code: reply.code ?? "engine.trap" });
    return { total: reply.total, passed: reply.passed, failed: reply.failed };
  } finally {
    port.release();
    port.end();
  }
}
export function sessionEngine({ entry = SESSION_ENTRY(), now = () => performance.now() } = {}) {
  const save = (instance) => (instance.writing = instance.writing.then(async () => {
    if (instance.pending.length === 0) return;
    const steps = instance.pending;
    instance.pending = [];
    try {
      const head = await instance.store.put("blake3", journalBytes({ containerId: instance.containerId, previous: instance.head, steps }));
      instance.head = head;
      instance.saved += steps.length;
      instance.failed = null;
      await instance.onSaved?.({ state: enc.encode(head), saved: instance.saved });
    } catch (error) {
      instance.pending = [...steps, ...instance.pending];
      instance.failed = error;
    }
  }));
  const ask = (port, message, ms, code = "engine.time") => new Promise((resolve, reject) => {
    const timer = ms > 0 ? setTimeout(() => reject(Object.assign(new Error(`the guest did not answer in the ${ms} ms this holospace grants one request; it was stopped`), { code, limitMs: ms })), ms) : null;
    const settle = (work) => { if (timer !== null) clearTimeout(timer); work(); };
    port.onmessage = (reply) => { if (message.id !== undefined && reply.id !== message.id) return; settle(() => resolve(reply)); };
    port.onerror = (error) => settle(() => reject(Object.assign(new Error(`the guest stopped: ${error?.message ?? error}`), { code: "engine.trap", lost: true })));
    port.post(message);
  });
  // A worker holding a session at the journal's last step: opened, then given every journaled request again.
  const ready = (instance) => (instance.worker ??= (async () => {
    const port = await guestWorker(SESSION_GUEST, { module: true });
    port.hold();
    try {
      const opened = await ask(port, { holo: instance.code, entry, memory: instance.memory }, SETUP_MS);
      if (!opened.ready) refuse(opened.code === "engine.memory" ? "engine.memory" : "engine.module", `the session did not open: ${opened.message}`);
      for (const [index, step] of instance.history.entries()) {
        const expected = answersOf(step.answer);
        if (expected.ended !== undefined) break;
        const reply = await ask(port, { id: ++instance.asked, request: step.request.slice() }, instance.cpuLimitMs);
        if (reply.ended !== undefined || reply.answers.length !== expected.answers.length || reply.answers.some((answer, i) => !sameBytes(answer, expected.answers[i]))) refuse("session.diverged", `step ${index + 1} does not answer now what the journal says it answered`);
      }
    } catch (error) { port.end(); instance.worker = null; throw error; }
    port.release();
    return port;
  })());
  const drop = async (instance) => { const worker = instance.worker; instance.worker = null; if (worker) try { (await worker).end(); } catch { /* it never started */ } };
  const record = (instance, request, answer) => {
    const step = { request: request.slice(), answer };
    instance.history.push(step);
    instance.journal.push([labelOf(step.request), labelOf(answer)]);
    instance.pending.push(step);
    save(instance);
  };
  return Object.freeze({
    async instantiate(code, { capabilities: grant, store, onSaved = null, containerId }) {
      const instance = { code: code.slice(), store, containerId, memory: grant.memoryMaxBytes === 0n ? null : String(grant.memoryMaxBytes), cpuLimitMs: Number(grant.cpuTimePerEventMs), history: [], journal: [], pending: [], head: null, saved: 0, failed: null, writing: Promise.resolve(), onSaved, ended: null, last: null, worker: null, asked: 0, queue: Promise.resolve() };
      await ready(instance);
      return instance;
    },
    async init(instance, state) { if (state.length !== 0) refuse("engine.state", "a session starts with no state"); },
    /** One request in; its answers out, as an array. A step that fails ends the session, and is journaled as its end. */
    event(instance, request) {
      const turn = instance.queue.then(async () => {
        if (instance.ended !== null) refuse("session.closed", `the session has ended (${instance.ended}); terminate the holospace to begin a new one`);
        if (instance.history.length >= SESSION_STEPS_MAXIMUM) refuse("session.full", `the session has taken ${SESSION_STEPS_MAXIMUM} steps, the most it keeps`);
        const port = await ready(instance);
        const started = now();
        port.hold();
        let reply;
        try { reply = await ask(port, { id: ++instance.asked, request: request.slice() }, instance.cpuLimitMs); }
        catch (error) { if (error?.code === "engine.time" || error?.lost) await drop(instance); throw error; }
        finally { if (instance.worker !== null) port.release(); instance.last = { ms: now() - started }; }
        if (reply.ended !== undefined) {
          instance.ended = reply.ended;
          record(instance, request, endedBytes(reply.ended));
          await drop(instance);
          refuse(reply.ended, `the step failed, which ended the session: ${reply.message}`);
        }
        record(instance, request, answersBytes(reply.answers));
        return reply.answers;
      });
      instance.queue = turn.catch(() => {});
      return turn;
    },
    dispose: (instance) => drop(instance),
    savedOf: (instance) => ({ steps: instance.journal.length, saved: instance.saved, failed: instance.saved < instance.journal.length ? instance.failed : null }),
    async flush(instance) { await save(instance); if (instance.pending.length > 0) throw instance.failed ?? Object.assign(new Error("the journal could not be saved"), { code: "engine.state" }); },
    async state(instance) {
      await save(instance);
      if (instance.pending.length > 0) throw instance.failed ?? Object.assign(new Error("the journal could not be saved"), { code: "engine.state" });
      return instance.head === null ? new Uint8Array() : enc.encode(instance.head);
    },
    async restore(instance, bytes) {
      const steps = await journalFrom(instance.store, bytes, { containerId: instance.containerId });
      instance.history = steps.map(({ request, answer }) => ({ request, answer }));
      instance.journal = steps.map((step) => step.labels);
      instance.pending = [];
      instance.saved = steps.length;
      instance.head = bytes.length === 0 ? null : dec.decode(bytes);
      const last = steps.at(-1);
      instance.ended = last && answersOf(last.answer).ended !== undefined ? answersOf(last.answer).ended : null;
      // The session is rebuilt now, so a history that no longer answers as it did is refused here, before any request.
      await drop(instance);
      if (instance.ended === null) await ready(instance);
    },
    journalOf: (instance) => instance.journal.map((step) => [...step]),
  });
}
