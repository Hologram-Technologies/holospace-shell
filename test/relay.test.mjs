// The device-sync relay as a setting, and the signals two of a person's devices exchange to find a direct path
// (relay.mjs, device-sync.mjs; Phase 1.7, A4). The setting is kept in the holospace store and admitted only where the
// page's policy admits it. A signal is taken only when it verifies as a device of this device's own Prism ID, for this
// page's origin, sent by the device it names, recently and once: the Prism ID's keys decide who is the person's. With no
// direct path, an object goes over the relay, and either way it is kept only when the admission kernel accepts it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { kernels } from "./helpers.mjs";
import { labelOf, memoryBacking, openStore } from "../store.mjs";
import { RELAY_DEFAULT, RELAY_LOOPBACK, keepRelay, iceServers, policyAdmits, readRelay, relaySetting, relayUrl } from "../relay.mjs";
import { SIGNAL, SIGNAL_LIMITS, SYNC, checkSignal, deviceSync, signSignal, signalText, syncParts } from "../device-sync.mjs";
import { verifySession } from "../frame/source/frame/panels.mjs";
import * as Prism from "../frame/source/identity/prism-id.mjs";

const text = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const spacePolicy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(await text("space.html"))[1];
const ORIGIN = "https://hologram-technologies.github.io";
const code = (expected) => (error) => error?.code === expected;
const DAY = 864e5;

test("the default relay is the frame's PRISM_RELAY, and space.html admits it and this machine's loopback, nothing wider", async () => {
  const frame = await text("frame/source/frame/frame.mjs");
  assert.equal(/export const PRISM_RELAY = "([^"]+)"/.exec(frame)[1], RELAY_DEFAULT);
  assert.equal(policyAdmits(spacePolicy, RELAY_DEFAULT), true);
  for (const relay of ["http://127.0.0.1:2586", "http://localhost:8080/ntfy"]) assert.equal(policyAdmits(spacePolicy, relay), true, relay);
  // connect-src has https: for the app's stores, but not wss:, so a relay on another host would fetch and never listen.
  assert.equal(policyAdmits(spacePolicy, "https://relay.example"), false);
  const connect = /connect-src([^;]*)/.exec(spacePolicy)[1].trim().split(/\s+/);
  for (const source of RELAY_LOOPBACK) assert.ok(connect.includes(source), source);
  assert.ok(!connect.some((source) => source === "wss:" || source === "ws:" || source === "*" || source === "http:"), "no scheme-wide socket or http source");
});

test("a relay is an https address, or http on loopback, kept without credentials, query or fragment", () => {
  assert.equal(relayUrl("https://ntfy.sh/"), "https://ntfy.sh");
  assert.equal(relayUrl(" https://relay.example/ntfy/ "), "https://relay.example/ntfy");
  assert.equal(relayUrl("http://127.0.0.1:2586"), "http://127.0.0.1:2586");
  for (const bad of ["http://relay.example", "ftp://ntfy.sh", "https://user:pw@ntfy.sh", "https://ntfy.sh/?x=1", "https://ntfy.sh/#x", "not an address", "wss://ntfy.sh"]) {
    assert.throws(() => relayUrl(bad), code("relay.url"), bad);
  }
});

test("no STUN or TURN server unless the setting names one", () => {
  assert.deepEqual(relaySetting().ice, []);
  assert.deepEqual(relaySetting({ relay: null }), { kind: "holospace/relay-setting/1", relay: null, ice: [] });
  assert.deepEqual(iceServers(["stun:stun.example:3478", { urls: "turns:turn.example", username: "u", credential: "c" }]), [{ urls: "stun:stun.example:3478" }, { urls: "turns:turn.example", username: "u", credential: "c" }]);
  for (const bad of [["https://stun.example"], [{ urls: "stun:a", credential: 7 }], Array(5).fill("stun:a"), "stun:a"]) assert.throws(() => iceServers(bad), code("relay.ice"));
});

test("the setting is kept in the store: default, chosen, off; a relay the policy does not admit is not kept; an unreadable one is no relay", async () => {
  const store = openStore(memoryBacking(), kernels);
  assert.deepEqual(await readRelay(store), { kind: "holospace/relay-setting/1", relay: RELAY_DEFAULT, ice: [], kept: "default" });
  await keepRelay(store, { relay: "http://127.0.0.1:2586", ice: ["stun:127.0.0.1:3478"] }, { policy: spacePolicy });
  assert.deepEqual(await readRelay(store), { kind: "holospace/relay-setting/1", relay: "http://127.0.0.1:2586", ice: [{ urls: "stun:127.0.0.1:3478" }], kept: "chosen" });
  await assert.rejects(keepRelay(store, { relay: "https://relay.example" }, { policy: spacePolicy }), code("relay.policy"));
  assert.equal((await readRelay(store)).relay, "http://127.0.0.1:2586", "the refused choice changed nothing");
  await keepRelay(store, { relay: null }, { policy: spacePolicy });
  assert.deepEqual(await readRelay(store), { kind: "holospace/relay-setting/1", relay: null, ice: [], kept: "chosen" });
  // What the tag names is not a setting: no relay, never the default.
  const { label } = await store.putBlob(new TextEncoder().encode(JSON.stringify({ kind: "something else", relay: RELAY_DEFAULT })));
  await store.setTag("holospace/settings", "relay", label);
  assert.deepEqual(await readRelay(store), { kind: "holospace/relay-setting/1", relay: null, ice: [], kept: "unreadable" });
});

// ---- Signals, signed by real Prism ID devices, as the frame signs: a session key the device's key delegated.

async function sessionOf(device, app = ORIGIN) {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const sessionKey = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64url");
  const envelope = await Prism.signAction(device, "prism/session/1", { sessionKey, expires: Date.now() + 7 * DAY }, { now: Date.now(), audience: app });
  const delegation = { app, envelope, records: [...device.log.values()] };
  return {
    account: () => ({ id: device.prism, key: device.device.id }),
    sign: async (bytes) => ({ signature: Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, bytes)).toString("base64url"), delegation }),
    verify: verifySession,
  };
}
// Two devices of one id, linked as the panel links them.
async function linkedPair() {
  const id = await Prism.createPrism();
  const { uri, pending } = await Prism.createLinkOffer(id, { now: Date.now() });
  const offer = Prism.parseLinkUri(uri);
  const device = await Prism.createDevice();
  const request = await Prism.requestLink(device, offer);
  const accepted = await Prism.acceptLinkRequest(id, pending, request, { now: Date.now(), confirmCode: await Prism.linkCode(offer.secret, device.record) });
  return [accepted.session, await Prism.completeLink(device, offer, accepted.response)];
}
const [first, second] = await linkedPair();
const one = await sessionOf(first);
const two = await sessionOf(second);
const hello = (fields = {}) => ({ type: "hello", from: second.device.id, to: "*", session: "a".repeat(32), at: Date.now(), ...fields });
const checkOn = (message, extra = {}) => checkSignal(message, { verify: verifySession, account: first.prism, origin: ORIGIN, ...extra });

test("a signal has one signed form: its kind, type, devices, session, time and session description", async () => {
  const message = await signSignal(two, hello());
  assert.deepEqual(Object.keys(message), ["kind", "signal", "signature", "delegation"]);
  assert.equal(message.kind, SIGNAL);
  assert.deepEqual(Object.keys(JSON.parse(message.signal)), ["kind", "type", "from", "to", "session", "at", "sdp"]);
  assert.equal(message.delegation.app, ORIGIN);
  const offer = await signSignal(two, hello({ type: "offer", to: first.device.id, sdp: "v=0\r\n" }));
  assert.equal(JSON.parse(offer.signal).sdp, "v=0\r\n");
});

test("a signal from another device of the same Prism ID verifies", async () => {
  const s = await checkOn(await signSignal(two, hello()));
  assert.equal(s.from, second.device.id);
  assert.equal(s.type, "hello");
  const offer = await checkOn(await signSignal(two, hello({ type: "offer", to: first.device.id, sdp: "v=0\r\na=fingerprint:sha-256 AB:CD\r\n" })));
  assert.match(offer.sdp, /fingerprint/);
});

// The planted defect this gate is for: a signal signed by a device of another Prism ID is refused. Were it accepted,
// a stranger's browser could offer itself as one of the person's devices and be sent their objects.
test("a signal signed by another Prism ID is refused (signal.identity)", async () => {
  const stranger = await Prism.createPrism();
  const theirs = await sessionOf(stranger);
  // Naming the person's device does not help: the signature is the stranger's.
  const message = await signSignal(theirs, hello({ from: stranger.device.id }));
  await assert.rejects(checkOn(message), code("signal.identity"));
  const posing = await signSignal(theirs, hello());
  await assert.rejects(checkOn(posing), code("signal.identity"));
});

test("a signal is refused when altered, from another origin, for another device, stale, replayed, or from a removed device", async () => {
  const good = await signSignal(two, hello({ type: "offer", to: first.device.id, sdp: "v=0\r\n" }));
  const altered = { ...good, signal: good.signal.replace("v=0", "v=1") };
  await assert.rejects(checkOn(altered), code("signal.signature"));
  const reordered = { ...good, signal: JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(good.signal)).reverse())) };
  await assert.rejects(checkOn(reordered), code("signal.shape"));
  await assert.rejects(checkOn({ ...good, kind: SYNC }), code("signal.shape"));
  await assert.rejects(checkOn(await signSignal(two, hello({ sdp: "v=0" }))), code("signal.shape"), "a hello carries no description");
  await assert.rejects(checkOn(await signSignal(two, hello({ type: "answer", sdp: "x".repeat(SIGNAL_LIMITS.sdp + 1) }))), code("signal.shape"));
  const elsewhere = await sessionOf(second, "https://other.example");
  await assert.rejects(checkOn(await signSignal(elsewhere, hello())), code("signal.app"));
  await assert.rejects(checkOn(await signSignal(two, hello({ from: first.device.id }))), code("signal.device"));
  await assert.rejects(checkOn(await signSignal(two, hello({ at: Date.now() - SIGNAL_LIMITS.age - 1000 }))), code("signal.stale"));
  const seen = new Set();
  await checkOn(good, { seen });
  await assert.rejects(checkOn(good, { seen }), code("signal.replay"));
  // Removed: the log the signal carries no longer resolves its device as active.
  const removed = await Prism.revokeDevice(first, second.device.id);
  const after = await signSignal(two, hello());
  await assert.rejects(checkOn({ ...after, delegation: { ...after.delegation, records: [...removed.log.values()] } }), code("signal.session"));
});

test("an object is cut into parts the relay and a data channel both carry", () => {
  const bytes = new Uint8Array(120_000).map((_, i) => (i * 31 + (i >> 8)) & 255);
  const parts = syncParts(labelOf(bytes), bytes);
  assert.equal(parts.length, 3);
  assert.deepEqual(Object.keys(parts[0]), ["kind", "op", "label", "part", "parts", "bytes"]);
  assert.throws(() => syncParts(labelOf(bytes), new Uint8Array(4_194_305)), code("sync.size"));
});

// ---- Two devices on a channel in memory, as the frame's sealed appChannel carries them over a relay.
function relayInMemory() {
  const listeners = new Set();
  const sent = [];
  return {
    sent,
    channel: async (listen) => {
      const me = { listen };
      listeners.add(me);
      return {
        send: async (value) => { const copy = JSON.stringify(value); sent.push(JSON.parse(copy)); for (const l of listeners) if (l !== me) setTimeout(() => l.listen(JSON.parse(copy))); },
        seal: async (value) => JSON.stringify(value),
        open: async (sealed) => JSON.parse(sealed),
        stop: () => listeners.delete(me),
      };
    },
  };
}
const admit = async (bytes, label) => (await kernels.admission.decide(`${labelOf(bytes) === label ? "matches" : "differs"} blake3 import none`)) === "accept";
// A browser with WebRTC whose direct path never opens: no route.
class NoRoute {
  constructor() { this.iceGatheringState = "complete"; this.signalingState = "stable"; this.localDescription = null; this.connectionState = "new"; }
  createDataChannel() { return { readyState: "connecting", close() {}, send() { throw new Error("not open"); } }; }
  async createOffer() { return { type: "offer", sdp: "v=0\r\n" }; }
  async createAnswer() { return { type: "answer", sdp: "v=0\r\n" }; }
  async setLocalDescription(d) { this.localDescription = d; if (d.type === "offer") this.signalingState = "have-local-offer"; }
  async setRemoteDescription() {}
  addEventListener() {}
  close() {}
}
const until = async (check, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await check()) return true; return false; };

test("with no direct path, the devices find each other on the relay and the object goes over it, admitted by the kernel", async () => {
  const relay = relayInMemory();
  const stores = [openStore(memoryBacking(), kernels), openStore(memoryBacking(), kernels)];
  const sync = [one, two].map((identity, i) => deviceSync({ identity, channel: relay.channel, store: stores[i], admit, RTC: NoRoute, direct: 300, origin: ORIGIN }));
  const heard = [];
  sync[1].on("received", (event) => heard.push(event));
  await sync[0].start();
  await sync[1].start();
  assert.ok(await until(() => sync[0].peers().some((p) => p.path === "relay") && sync[1].peers().some((p) => p.path === "relay")), "both fell back to the relay");
  const bytes = new TextEncoder().encode("an object kept on the first device");
  const { label } = await stores[0].putBlob(bytes);
  const shared = await sync[0].share(label);
  assert.deepEqual(shared, { label, direct: [], relay: true });
  assert.ok(await until(() => heard.length === 1));
  assert.deepEqual(heard[0], { label, via: "relay", kept: true });
  assert.deepEqual(await stores[1].getBlob(label), bytes);
  // Everything on the relay was a signal or a part of the object: no device id is in the clear but in a signed signal.
  assert.ok(relay.sent.every((value) => value.kind === SIGNAL || value.kind === SYNC));
  for (const s of sync) s.stop();
});

test("an object whose bytes are not its label is refused by the admission kernel and not kept", async () => {
  const relay = relayInMemory();
  const store = openStore(memoryBacking(), kernels);
  const sync = deviceSync({ identity: one, channel: relay.channel, store, admit, RTC: null, origin: ORIGIN });
  const refused = [];
  sync.on("refused", (event) => refused.push(event));
  await sync.start();
  const other = await relay.channel(() => {});
  const claimed = labelOf(new TextEncoder().encode("what was asked for"));
  for (const part of syncParts(claimed, new TextEncoder().encode("something else"))) await other.send(part);
  assert.ok(await until(() => refused.length === 1));
  assert.deepEqual(refused[0], { code: "sync.admission", via: "relay", label: claimed });
  assert.equal(await store.hasBlob(claimed), false);
  sync.stop();
});

test("a signal from a stranger on the channel is refused and starts no path", async () => {
  const relay = relayInMemory();
  const sync = deviceSync({ identity: one, channel: relay.channel, store: openStore(memoryBacking(), kernels), admit, RTC: NoRoute, origin: ORIGIN });
  const refused = [];
  sync.on("refused", (event) => refused.push(event));
  await sync.start();
  const stranger = await Prism.createPrism();
  const other = await relay.channel(() => {});
  await other.send(await signSignal(await sessionOf(stranger), { type: "hello", from: stranger.device.id, to: "*", session: "b".repeat(32), at: Date.now() }));
  assert.ok(await until(() => refused.length === 1));
  assert.deepEqual(refused[0], { code: "signal.identity", via: "signal" });
  assert.deepEqual(sync.peers(), []);
  sync.stop();
});

test("the setting's label is never sent to another device", async () => {
  const relay = relayInMemory();
  const store = openStore(memoryBacking(), kernels);
  await keepRelay(store, { relay: RELAY_DEFAULT }, { policy: spacePolicy });
  const label = await store.getTag("holospace/settings", "relay");
  const sync = deviceSync({ identity: one, channel: relay.channel, store, admit, RTC: null, origin: ORIGIN, skip: async (l) => l === label });
  await sync.start();
  await assert.rejects(sync.share(label), code("sync.setting"));
  sync.stop();
});

test("signalText is the signed form checkSignal holds a signal to", () => {
  const fields = hello();
  assert.equal(signalText(fields), JSON.stringify({ kind: SIGNAL, ...fields, sdp: null }));
});
