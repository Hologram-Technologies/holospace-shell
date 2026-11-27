// Device sync: a stored object, from this browser to the same person's other devices (Phase 1.7, A4).
//
// Who the person's devices are is not decided here. It is the Prism ID's: a device is one of the person's when its
// session verifies under the id's log (the frame's verifySession, where stitch's Stitch.PrismId model decides that the
// signer is an active device of the id and the session is for this page's origin). What may be kept is not decided
// here either: every object that arrives is put to the store's admission kernel (`admit`), and only bytes it accepts
// under the label they were sent for are kept. Which object goes is the person's own act (`share(label)`).
//
// The devices find each other on the id's sealed channel (frame.appChannel): its relay topic is one only the id's
// devices derive, and each message is sealed under the id's private boundary key, so the relay sees an opaque name and
// ciphertext, as it does today. On it they exchange signals (holospace/signal/1): "hello", then an "offer" and an
// "answer" carrying WebRTC session descriptions. Each signal is also signed by the sending device's session key, whose
// delegation the id's device key signed, and the receiver refuses any that does not verify as a device of its own id,
// for its own origin, sent by the device it names, recently and once. A session description carries its DTLS
// certificate's fingerprint, so the signature binds the direct path's encryption to that device.
//
// The object then moves over an RTCDataChannel between the two browsers: DTLS on the path, and inside it each message
// sealed under the id's boundary key, the same sealing the relay path uses. The relay is used only for the signals.
// No STUN or TURN server is used unless the setting names one (relay.mjs), so with none the direct path is found
// between host addresses alone. When no direct path opens in time (no route, or no WebRTC in the browser), the
// object goes over the relay, sealed, as the channel always carried it.
import { labelOf } from "./store.mjs";

export const SIGNAL = "holospace/signal/1";
export const SYNC = "holospace/sync/1";
export const SIGNAL_TYPES = Object.freeze(["hello", "offer", "answer"]);
/** age: how old a signal may be; sdp: the largest session description; seen: how many signals are remembered against replay. */
export const SIGNAL_LIMITS = Object.freeze({ age: 120_000, sdp: 65_536, seen: 2048 });
/** part: bytes of an object per message; blob: the largest object; pending: objects being put together at once. */
export const SYNC_LIMITS = Object.freeze({ part: 49_152, blob: 4_194_304, pending: 16 });
/** How long a direct path is waited for before the relay carries the object (ms). */
export const DIRECT_TIMEOUT = 10_000;

const LABEL = /^blake3:[0-9a-f]{64}$/;
const DEVICE = /^sha256:[0-9a-f]{64}$/;
const SESSION = /^[0-9a-f]{32}$/;
const B64U = /^[A-Za-z0-9_-]*$/;
const enc = new TextEncoder();
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

const toB64u = (bytes) => {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64u = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4)), (c) => c.charCodeAt(0));
const randomHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

/** A signal's signed text: its fields, in this order, and nothing else. */
export function signalText({ type, from, to, session, at, sdp = null }) {
  return JSON.stringify({ kind: SIGNAL, type, from, to, session, at, sdp });
}

/**
 * A signal as it is sent: `{ kind, signal, signature, delegation }`, `signal` the text signed by this device's
 * session key (`identity.sign`, the frame's sign) and `delegation` the id's grant of that key.
 */
export async function signSignal(identity, fields) {
  const signal = signalText(fields);
  const { signature, delegation } = await identity.sign(enc.encode(signal));
  return { kind: SIGNAL, signal, signature, delegation };
}

/**
 * The signal, if it is one this device takes; otherwise a typed refusal:
 *   signal.shape      not a signal, or not in its one signed form
 *   signal.stale      older than SIGNAL_LIMITS.age, or from the future by as much
 *   signal.app        its session is for another origin than this page's
 *   signal.session    its session does not verify under the id's log (the Prism ID's decision)
 *   signal.identity   it verifies, but as a device of another Prism ID
 *   signal.device     it names another device than the one that signed it
 *   signal.signature  the session key did not sign this text
 *   signal.replay     it was taken once already
 * `verify(delegation, options)` is the frame's verifySession; `account` this device's Prism ID; `origin` this page's.
 */
export async function checkSignal(message, { verify, account, origin, now = Date.now(), seen = null }) {
  if (message?.kind !== SIGNAL || typeof message.signal !== "string" || typeof message.signature !== "string" || !B64U.test(message.signature)
    || typeof message.delegation !== "object" || message.delegation === null) refuse("signal.shape", "not a holospace signal");
  let s;
  try { s = JSON.parse(message.signal); } catch { refuse("signal.shape", "the signal is not JSON"); }
  if (s?.kind !== SIGNAL || signalText(s) !== message.signal) refuse("signal.shape", "the signal is not in its signed form");
  if (!SIGNAL_TYPES.includes(s.type) || !DEVICE.test(s.from) || !(s.to === "*" || DEVICE.test(s.to)) || !SESSION.test(s.session) || !Number.isSafeInteger(s.at)) refuse("signal.shape", "the signal's fields are not a signal's");
  if (s.type === "hello" ? s.sdp !== null : typeof s.sdp !== "string" || s.sdp.length > SIGNAL_LIMITS.sdp) refuse("signal.shape", "an offer or answer carries a session description, and a hello none");
  if (Math.abs(now - s.at) > SIGNAL_LIMITS.age) refuse("signal.stale", "the signal is too old to take");
  if (message.delegation.app !== origin) refuse("signal.app", `the signal's session is for ${String(message.delegation.app).slice(0, 200)}, not ${origin}`);
  let who;
  try { who = await verify(message.delegation, { fresh: 0, now }); } catch (error) { refuse("signal.session", `the signal's session does not verify (${error?.code ?? error?.message ?? error})`); }
  if (who?.account !== account) refuse("signal.identity", "the signal was signed by a device of another Prism ID");
  if (who.key !== s.from) refuse("signal.device", "the signal names another device than the one that signed it");
  let valid = false;
  try {
    const key = await crypto.subtle.importKey("raw", fromB64u(who.sessionKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64u(message.signature), enc.encode(message.signal));
  } catch { valid = false; }
  if (!valid) refuse("signal.signature", "the device's session key did not sign this signal");
  if (seen) {
    const once = `${s.from} ${s.type} ${s.session} ${s.at}`;
    if (seen.has(once)) refuse("signal.replay", "the signal was taken once already");
    seen.add(once);
    if (seen.size > SIGNAL_LIMITS.seen) seen.delete(seen.values().next().value);
  }
  return Object.freeze(s);
}

/** The messages that carry an object: `{ kind, op: "put", label, part, parts, bytes }`, its bytes cut in parts. */
export function syncParts(label, bytes) {
  if (!LABEL.test(label)) refuse("sync.label", `${label} is not a BLAKE3 label`);
  if (bytes.length > SYNC_LIMITS.blob) refuse("sync.size", `an object of ${bytes.length} bytes is larger than the ${SYNC_LIMITS.blob} device sync carries`);
  const parts = Math.max(1, Math.ceil(bytes.length / SYNC_LIMITS.part));
  return Array.from({ length: parts }, (_, part) => ({ kind: SYNC, op: "put", label, part, parts, bytes: toB64u(bytes.subarray(part * SYNC_LIMITS.part, (part + 1) * SYNC_LIMITS.part)) }));
}

const syncShape = (value) => value?.kind === SYNC && value.op === "put" && LABEL.test(value.label) && Number.isSafeInteger(value.parts) && value.parts >= 1
  && value.parts <= Math.ceil(SYNC_LIMITS.blob / SYNC_LIMITS.part) && Number.isSafeInteger(value.part) && value.part >= 0 && value.part < value.parts
  && typeof value.bytes === "string" && B64U.test(value.bytes) && value.bytes.length <= Math.ceil((SYNC_LIMITS.part * 4) / 3);

/**
 * Sync with the person's other devices. Given:
 *   identity  { account() -> { id, key } | null, sign(bytes), verify(delegation, options) }: the frame's Prism ID
 *   channel   (listen) -> { send(value), seal(value), open(text), stop() }: the frame's appChannel
 *   store     the holospace store (getBlob, putBlob, hasBlob)
 *   admit     (bytes, label) -> Promise<boolean>: the store's admission kernel, for bytes received for a label
 *   RTC       RTCPeerConnection, or null where there is none; ice: the STUN and TURN servers the setting names
 *   skip      (label) -> Promise<boolean>: labels never sent (the relay setting itself)
 * Gives start(), stop(), share(label), peers(), on(type, listener) and trail. Events: "peer" { device, path },
 * "received" { label, via, kept }, "refused" { code, via, label? }.
 */
export function deviceSync({ identity, channel, store, admit, RTC = globalThis.RTCPeerConnection ?? null, ice = [], direct = DIRECT_TIMEOUT, origin = globalThis.location?.origin, skip = async () => false }) {
  const listeners = new Map();
  const emit = (type, detail) => { for (const fn of listeners.get(type) ?? []) { try { fn(detail); } catch { /* the listener's own */ } } };
  const trail = [];
  const note = (entry) => { trail.push(entry); if (trail.length > 500) trail.shift(); };
  const seen = new Set();
  const peers = new Map(); // device -> { device, path: "connecting" | "direct" | "relay", session, pc, dc, settled }
  const pending = new Map(); // label -> { parts, got: Map }
  const page = randomHex(16); // this page's hello, so a device that reloads is offered again
  let me = null;
  let ch = null;
  let stopped = false;

  const send = async (fields) => { await ch.send(await signSignal(identity, { ...fields, from: me.key, at: Date.now() })); note({ sent: fields.type, to: fields.to }); };
  const setPath = (peer, path) => {
    if (peer.path === path) return;
    peer.path = path;
    note({ peer: peer.device, path });
    emit("peer", { device: peer.device, path });
    if (path !== "connecting") peer.done?.();
  };
  const close = (peer) => { clearTimeout(peer.timer); try { peer.dc?.close(); } catch { /* closed */ } try { peer.pc?.close(); } catch { /* closed */ } };

  // A direct path to one device. Both ends open the same negotiated channel; whoever offers is the one whose device
  // id sorts first, so two devices never offer to each other at once.
  function connect(device, session, hello) {
    const before = peers.get(device);
    if (before) close(before);
    const peer = { device, session, hello, path: null, pc: null, dc: null, timer: null, since: Date.now() };
    peer.settled = new Promise((done) => { peer.done = done; });
    peers.set(device, peer);
    setPath(peer, "connecting");
    if (!RTC) { setPath(peer, "relay"); return peer; }
    try {
      peer.pc = new RTC({ iceServers: [...ice] });
      peer.dc = peer.pc.createDataChannel("holospace-sync", { negotiated: true, id: 0, ordered: true });
    } catch { setPath(peer, "relay"); return peer; }
    peer.dc.onopen = () => { if (peers.get(device) === peer) { clearTimeout(peer.timer); setPath(peer, "direct"); } };
    peer.dc.onclose = () => { if (peers.get(device) === peer && peer.path === "direct") setPath(peer, "relay"); };
    peer.dc.onmessage = (event) => { if (typeof event.data === "string") ch.open(event.data).then((value) => take(value, "direct"), () => emit("refused", { code: "sync.sealed", via: "direct" })).catch((error) => note({ failed: error?.code ?? String(error) })); };
    peer.pc.onconnectionstatechange = () => { if (["failed", "closed"].includes(peer.pc.connectionState) && peers.get(device) === peer && peer.path !== "relay") { close(peer); setPath(peer, "relay"); } };
    peer.timer = setTimeout(() => expire(peer), direct);
    return peer;
  }
  // A path not open in time is no path: the relay carries what goes to that device. Checked by the timer, and again
  // whenever the paths are read, since a browser may hold back a page's timers while it is not in front.
  function expire(peer) {
    if (peers.get(peer.device) === peer && peer.path === "connecting" && Date.now() - peer.since >= direct) { close(peer); setPath(peer, "relay"); }
  }
  // The local description once its candidates are gathered (none from any server unless the setting names one).
  const described = (pc) => new Promise((done) => {
    // A connection closed meanwhile has no description (Firefox throws for asking): nothing is sent for it then.
    const sdp = () => { try { return pc.localDescription?.sdp ?? ""; } catch { return ""; } };
    if (pc.iceGatheringState === "complete") return done(sdp());
    const finish = () => { if (pc.iceGatheringState === "complete") { clearTimeout(timer); done(sdp()); } };
    const timer = setTimeout(() => done(sdp()), 3000);
    pc.addEventListener("icegatheringstatechange", finish);
  });
  async function offer(device, hello) {
    const peer = connect(device, randomHex(16), hello);
    if (!peer.pc) return;
    try {
      await peer.pc.setLocalDescription(await peer.pc.createOffer());
      await send({ type: "offer", to: device, session: peer.session, sdp: await described(peer.pc) });
    } catch { if (peers.get(device) === peer) { close(peer); setPath(peer, "relay"); } }
  }
  async function answer(s) {
    const peer = connect(s.from, s.session, peers.get(s.from)?.hello ?? null);
    if (!peer.pc) return;
    try {
      await peer.pc.setRemoteDescription({ type: "offer", sdp: s.sdp });
      await peer.pc.setLocalDescription(await peer.pc.createAnswer());
      await send({ type: "answer", to: s.from, session: s.session, sdp: await described(peer.pc) });
    } catch { if (peers.get(s.from) === peer) { close(peer); setPath(peer, "relay"); } }
  }

  async function signal(message) {
    let s;
    try {
      s = await checkSignal(message, { verify: identity.verify, account: me.id, origin, seen });
    } catch (error) {
      note({ refused: error.code });
      emit("refused", { code: error.code, via: "signal" });
      return;
    }
    if (s.from === me.key || (s.to !== "*" && s.to !== me.key)) return;
    note({ heard: s.type, from: s.from });
    const peer = peers.get(s.from);
    if (s.type === "hello") {
      // A device already reached from this same page needs nothing new.
      if (peer && peer.hello === s.session && peer.path !== "relay") return;
      // A browser without WebRTC has no direct path to offer or answer: the relay reaches that device, and it is told this page is here.
      if (!RTC) {
        if (peer?.hello !== s.session) connect(s.from, randomHex(16), s.session);
        if (s.to === "*") await send({ type: "hello", to: s.from, session: page });
        return;
      }
      if (me.key < s.from) return offer(s.from, s.session);
      // The device that offers is the other one: it is told this page is here. A path already begun is kept as it is.
      if (peer) peer.hello = s.session;
      else peers.set(s.from, { device: s.from, path: null, hello: s.session });
      if (s.to === "*") await send({ type: "hello", to: s.from, session: page });
      return;
    }
    if (s.type === "offer" && me.key > s.from) return answer(s);
    if (s.type === "answer" && peer?.pc && peer.session === s.session && peer.pc.signalingState === "have-local-offer") {
      await peer.pc.setRemoteDescription({ type: "answer", sdp: s.sdp }).catch(() => { if (peers.get(s.from) === peer) { close(peer); setPath(peer, "relay"); } });
    }
  }

  // An object's part, by either path: put together, put to the admission kernel, kept only if it accepts.
  async function take(value, via) {
    if (!syncShape(value)) { emit("refused", { code: "sync.shape", via }); return; }
    let entry = pending.get(value.label);
    if (!entry || entry.parts !== value.parts) {
      if (pending.size >= SYNC_LIMITS.pending) pending.delete(pending.keys().next().value);
      entry = { parts: value.parts, got: new Map() };
      pending.set(value.label, entry);
    }
    entry.got.set(value.part, fromB64u(value.bytes));
    if (entry.got.size < entry.parts) return;
    pending.delete(value.label);
    const chunks = Array.from({ length: entry.parts }, (_, i) => entry.got.get(i));
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
    if (!(await admit(bytes, value.label).catch(() => false))) {
      note({ refused: "sync.admission", label: value.label, via });
      emit("refused", { code: "sync.admission", via, label: value.label });
      return;
    }
    const had = await store.hasBlob(value.label).catch(() => false);
    if (!had) await store.putBlob(bytes);
    note({ received: value.label, via });
    emit("received", { label: value.label, via, kept: !had });
  }

  // Whatever a message leads to ends here: a path closed under a signal, or a store that would not keep, is noted.
  const heard = (value) => {
    if (stopped) return undefined;
    const work = value?.kind === SIGNAL ? signal(value) : value?.kind === SYNC ? take(value, "relay") : null;
    return work?.catch((error) => note({ failed: error?.code ?? error?.name ?? String(error) }));
  };

  return {
    trail,
    on(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
      return () => listeners.get(type)?.delete(listener);
    },
    peers: () => { for (const p of [...peers.values()]) expire(p); return [...peers.values()].filter((p) => p.path !== null).map(({ device, path }) => ({ device, path })); },
    /** Join the id's channel and say hello. Needs the Prism ID to be ready (identity.account()). */
    async start() {
      me = identity.account();
      if (!me?.id || !me?.key) refuse("sync.identity", "there is no Prism ID on this device yet");
      ch = await channel(heard);
      await send({ type: "hello", to: "*", session: page });
    },
    stop() {
      stopped = true;
      for (const peer of peers.values()) close(peer);
      ch?.stop();
    },
    /**
     * Send an object this store holds to the id's other devices: directly to each device a direct path reaches, and
     * over the relay, sealed, once, when any device is not reached directly or none is known yet (the relay keeps it
     * for the devices that come later). Answers `{ label, direct, relay }`.
     */
    async share(label) {
      if (!ch) refuse("sync.stopped", "device sync has not started");
      if (await skip(label)) refuse("sync.setting", "this browser's settings are not sent to other devices");
      const bytes = await store.getBlob(label);
      if (bytes === null) refuse("sync.missing", `this browser does not hold ${label}`);
      const parts = syncParts(label, bytes);
      const wait = (p) => new Promise((done) => { const tick = () => { expire(p); if (p.path !== "connecting") done(); else setTimeout(tick, 250); }; tick(); });
      await Promise.all([...peers.values()].filter((p) => p.path === "connecting").map((p) => Promise.race([p.settled, wait(p)])));
      const reached = [...peers.values()].filter((p) => p.path === "direct" && p.dc?.readyState === "open");
      for (const peer of reached) for (const part of parts) peer.dc.send(await ch.seal(part));
      const relay = reached.length === 0 || [...peers.values()].some((p) => p.path === "relay");
      if (relay) for (const part of parts) await ch.send(part);
      note({ shared: label, direct: reached.map((p) => p.device), relay });
      return { label, direct: reached.map((p) => p.device), relay };
    },
  };
}
