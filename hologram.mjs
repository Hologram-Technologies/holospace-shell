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
export function containerRuntime({ store, engine }) {
  const put = (bytes) => store.put("blake3", bytes);
  const need = async (kappa, what) => (await store.get(kappa)) ?? refuse("runtime.absent", `${what} ${kappa} is not in the store`);
  const instances = new Map(); // handle -> { id, caps, instance, phase, previous, used }
  const revoked = new Set(); // capability-set κ
  const delegatedFrom = new Map(); // child capability-set κ -> parent's
  let next = 1;
  const isRevoked = (caps) => { for (let at = caps, hops = 0; at !== undefined && hops < 1024; at = delegatedFrom.get(at), hops++) if (revoked.has(at)) return true; return false; };
  const live = (handle) => instances.get(handle) ?? refuse("runtime.handle", `no container has the handle ${handle}`);
  const allowed = (caps) => { if (isRevoked(caps)) refuse("runtime.revoked", `the capability set ${caps} is revoked, itself or through the one it was delegated from`); };
  const capsOf = async (kappa) => capabilitySetOf(await need(kappa, "the capability set"));

  async function start(id, caps, snapshot = null) {
    allowed(caps);
    const grant = await capsOf(caps);
    const manifest = containerManifestOf(await need(id, "the container"));
    const instance = await engine.instantiate(await need(manifest.code, "the container's code"), { capabilities: grant, store });
    let used = 0n;
    if (snapshot === null) await engine.init(instance, await need(manifest.initialState, "the container's initial state"));
    else { await engine.restore(instance, snapshot.state); used = snapshot.storageUsed; }
    const handle = next++;
    instances.set(handle, { id, caps, instance, phase: "running", previous: snapshot?.kappa ?? null, used });
    return handle;
  }

  return Object.freeze({
    /** Store the code, the initial state and the parameters, then the manifest. Its κ is the container's id. */
    async provision({ code, initialState = new Uint8Array(), parameters = new Uint8Array() }) {
      return put(containerManifestBytes({ code: await put(code), initialState: await put(initialState), parameters: await put(parameters) }));
    },
    /** Store a capability set. Its κ is the authority a container is spawned under. */
    grant: (caps) => put(capabilitySetBytes(caps)),
    spawn: (id, caps) => start(id, caps),
    /** A child under a running parent. Its capability set must be one the parent's admits. */
    async spawnChild(parent, id, caps) {
      const holder = live(parent);
      allowed(holder.caps);
      if (!admits(await capsOf(holder.caps), await capsOf(caps))) refuse("runtime.containment", "a child cannot hold more than its parent");
      delegatedFrom.set(caps, holder.caps);
      return start(id, caps);
    },
    /**
     * Deliver one event. Nothing is written to the store for it: what an engine must keep of an event
     * it keeps itself, and it reaches the store when the container is suspended.
     */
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
      const kappa = await put(snapshotBytes({ containerId: held.id, previous: held.previous, storageUsed: held.used, state: await engine.state(held.instance) }));
      held.phase = "suspended";
      held.previous = kappa;
      return kappa;
    },
    /** Resume from a snapshot's κ, into a new handle. Nothing but content is needed: any store that holds it will do. */
    async resume(snapshotKappa, caps) {
      const snapshot = snapshotOf(await need(snapshotKappa, "the snapshot"));
      return start(snapshot.containerId, caps, { ...snapshot, kappa: snapshotKappa });
    },
    terminate(handle) { live(handle); instances.delete(handle); },
    info(handle) { const held = instances.get(handle); return held ? { id: held.id, capabilities: held.caps, phase: held.phase } : null; },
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

const PAIR = KAPPA * 2;
/**
 * The engine for a Prism guest: `memory`, `holo_alloc`, `holo_run`, no imports, on the host's own
 * WebAssembly. Each request runs on a fresh instance, so a guest keeps nothing between requests. Its
 * state is therefore its journal: the κ of each request and of the answer it was given, in order.
 * A snapshot carries that journal, and a container resumed from it has the same history.
 *
 * The journal is kept in memory while the container runs and is written to the store when it is
 * suspended, by the owner's choice: a request then costs what the guest costs and no write. What a
 * tab loses if it dies before a suspend is the steps since the last one, never a state, because an
 * app that answers each request alone carries its state in the request.
 *
 * Enforced from the capability set: the memory limit, by the module's own stated maximum (capMemory).
 * Not enforced here: the time limit. One request cannot be stopped from the thread it runs on; that
 * needs the guest in a worker of its own, which this engine does not do yet. It reports the time.
 */
export function prismEngine({ now = () => performance.now() } = {}) {
  return Object.freeze({
    async instantiate(code, { capabilities: grant, store }) {
      const limit = grant.memoryMaxBytes === 0n ? null : grant.memoryMaxBytes;
      const module = await WebAssembly.compile(limit === null ? code : capMemory(code, limit));
      const exported = WebAssembly.Module.exports(module).map((entry) => entry.name);
      if (WebAssembly.Module.imports(module).length > 0 || !["memory", "holo_alloc", "holo_run"].every((name) => exported.includes(name))) refuse("engine.contract", "the guest is not a Prism guest: it exports memory, holo_alloc and holo_run and imports nothing");
      return { module, store, journal: [], unwritten: new Map(), cpuLimitMs: Number(grant.cpuTimePerEventMs), last: null };
    },
    async init(instance, state) { if (state.length !== 0) refuse("engine.state", "a Prism guest starts with no state"); },
    /** One request in, its answer out. The step goes into the journal, by the labels of both; their bytes wait for a suspend. */
    async event(instance, request) {
      const started = now();
      let answer;
      try {
        const { exports } = new WebAssembly.Instance(instance.module, {});
        const at = exports.holo_alloc(request.length) >>> 0;
        new Uint8Array(exports.memory.buffer).set(request, at);
        const packed = BigInt.asUintN(64, exports.holo_run(at, request.length));
        const [from, length] = [Number(packed >> 32n), Number(packed & 0xffffffffn)];
        if (from + length > exports.memory.buffer.byteLength) refuse("engine.answer", "the guest's answer lies outside its memory");
        answer = new Uint8Array(exports.memory.buffer, from, length).slice();
      } catch (error) {
        if (error?.code) throw error;
        refuse("engine.trap", `the guest stopped: ${error?.message ?? error}`);
      }
      const ms = now() - started;
      instance.last = { ms, overTime: instance.cpuLimitMs > 0 && ms > instance.cpuLimitMs };
      const step = [labelOf(request), labelOf(answer)];
      instance.unwritten.set(step[0], request.slice());
      instance.unwritten.set(step[1], answer.slice());
      instance.journal.push(step);
      return answer;
    },
    /** The journal, with every request and answer it names written to the store first: a snapshot never names content the store lacks. */
    async state(instance) {
      for (const [kappa, bytes] of instance.unwritten) if ((await instance.store.put("blake3", bytes)) !== kappa) refuse("engine.state", "the store named a step otherwise than the journal does");
      instance.unwritten.clear();
      return enc.encode(instance.journal.map(([request, answer]) => request + answer).join(""));
    },
    async restore(instance, bytes) {
      if (bytes.length % PAIR !== 0) refuse("engine.state", "a Prism guest's state is a journal of request and answer labels");
      const text = dec.decode(bytes);
      instance.journal = [];
      instance.unwritten.clear();
      for (let at = 0; at < text.length; at += PAIR) {
        const [request, answer] = [text.slice(at, at + KAPPA), text.slice(at + KAPPA, at + PAIR)];
        if (!LABEL.test(request) || !LABEL.test(answer)) refuse("engine.state", "a journal entry is not two κ-labels");
        instance.journal.push([request, answer]);
      }
    },
    /** The journal as it stands: [[request κ, answer κ]]. */
    journalOf: (instance) => instance.journal.map((step) => [...step]),
  });
}
