// The relay a person's devices meet on, as a setting of this browser (Phase 1.7, A4).
//
// The relay is stitch's relay protocol (ntfy's publish, poll and WebSocket API with stitch's framing), as the frame's
// Prism ID speaks it: it carries the id's sealed sync messages, link answers, its public log, and what a page sends on
// the id's sealed channel (frame.appChannel), including the signalling for a direct path between the id's devices
// (device-sync.mjs). It never sees plaintext or keys. The person may keep the default (the frame's PRISM_RELAY,
// ntfy.sh), name another relay that speaks the same protocol, or turn relaying off: the id then stays on this device
// and its tabs, and nothing goes to any relay.
//
// The choice is kept in this browser's holospace store (a JSON blob, tagged holospace/settings:relay) and sent
// nowhere; only the relay it names is ever contacted. A page's Content-Security-Policy is fixed when the page loads,
// and a <meta> policy can only be narrowed at run time, never widened, so a relay chosen at run time must already be
// admitted by the page's policy: space.html admits the default relay and this machine's loopback, nothing else. A
// relay the policy does not admit is refused here, when it is chosen, and again by the frame before it is used.
import { labelOf } from "./store.mjs";

/** The frame's PRISM_RELAY: the relay used until the person chooses another (test/relay.test.mjs holds them equal). */
export const RELAY_DEFAULT = "https://ntfy.sh";
export const RELAY_SETTING = "holospace/relay-setting/1";
export const SETTINGS = "holospace/settings";
const TAG = "relay";
/** The relays space.html's policy admits beside the default: one on this machine, by loopback, on any port. */
export const RELAY_LOOPBACK = Object.freeze(["http://127.0.0.1:*", "ws://127.0.0.1:*", "http://localhost:*", "ws://localhost:*"]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ICE = /^(stun|stuns|turn|turns):[^\s]{1,250}$/;

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** A relay's address as it is kept: https, or http on this machine's loopback; no credentials, query or fragment. */
export function relayUrl(text) {
  let url;
  try { url = new URL(String(text ?? "").trim()); } catch { refuse("relay.url", `${String(text).slice(0, 200)} is not an address`); }
  const local = LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) refuse("relay.url", `a relay is an https address, or http on this machine's loopback; ${url.href.slice(0, 200)} is neither`);
  if (url.username || url.password || url.search || url.hash) refuse("relay.url", "a relay's address carries no credentials, query or fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * The STUN and TURN servers a direct path may use: none unless the person names them. Each is
 * `{ urls, username?, credential? }` with one stun:, stuns:, turn: or turns: address.
 */
export function iceServers(list = []) {
  if (!Array.isArray(list) || list.length > 4) refuse("relay.ice", "name at most four STUN or TURN servers");
  return list.map((entry) => {
    const server = typeof entry === "string" ? { urls: entry } : entry;
    if (typeof server?.urls !== "string" || !ICE.test(server.urls)) refuse("relay.ice", `${String(server?.urls).slice(0, 200)} is not a stun:, stuns:, turn: or turns: address`);
    const kept = { urls: server.urls };
    for (const name of ["username", "credential"]) {
      if (server[name] === undefined) continue;
      if (typeof server[name] !== "string" || server[name].length > 256) refuse("relay.ice", `a server's ${name} is a short string`);
      kept[name] = server[name];
    }
    return Object.freeze(kept);
  });
}

/** The setting: `{ kind, relay, ice }`, relay a kept address or null (off). */
export function relaySetting({ relay = RELAY_DEFAULT, ice = [] } = {}) {
  return Object.freeze({ kind: RELAY_SETTING, relay: relay === null ? null : relayUrl(relay), ice: Object.freeze(iceServers(ice)) });
}

// One CSP source admits an address: its scheme (https:), its origin, or its host on any port (http://127.0.0.1:*).
// 'self', '*' and host wildcards are not read as admitting a relay: the relay must be named.
const sourceAdmits = (source, url) =>
  source === url.protocol || source === url.origin || (source.endsWith(":*") && source.slice(0, -2) === `${url.protocol}//${url.hostname}`);

/** Whether a policy's connect-src (or default-src) admits the relay: both its address and its WebSocket's. */
export function policyAdmits(policy, relay) {
  const directive = (name) => policy.split(";").map((part) => part.trim().split(/\s+/)).find(([key]) => key?.toLowerCase() === name)?.slice(1);
  const sources = directive("connect-src") ?? directive("default-src");
  if (sources === undefined) return true;
  const url = new URL(relay);
  const socket = new URL(relay.replace(/^http/, "ws"));
  return [url, socket].every((u) => sources.some((source) => sourceAdmits(source, u)));
}

/** The page's own policy: every <meta> Content-Security-Policy, joined. */
export const pagePolicy = (doc = globalThis.document) =>
  [...(doc?.querySelectorAll?.('meta[http-equiv="Content-Security-Policy" i]') ?? [])].map((meta) => meta.content).join(";");

/**
 * The setting this browser keeps, with how it was found: `kept` is "default" (none chosen), "chosen", or "unreadable"
 * (what was kept is not a setting this page reads, or the store did not give it). An unreadable setting is no relay,
 * never the default: a person who turned relaying off is not turned back on by a store that lost the choice.
 */
export async function readRelay(store) {
  try {
    const label = await store.getTag(SETTINGS, TAG);
    if (label === null) return { ...relaySetting(), kept: "default" };
    const bytes = await store.getBlob(label);
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value?.kind !== RELAY_SETTING) throw new Error("not a relay setting");
    return { ...relaySetting(value), kept: "chosen" };
  } catch {
    return { kind: RELAY_SETTING, relay: null, ice: Object.freeze([]), kept: "unreadable" };
  }
}

/**
 * Keep the person's choice in the store: `{ relay, ice }`, relay null to turn relaying off. A relay the page's policy
 * does not admit is refused (relay.policy) and nothing is kept. Answers the setting kept.
 */
export async function keepRelay(store, choice, { policy = pagePolicy() } = {}) {
  const setting = relaySetting(choice);
  if (setting.relay !== null && !policyAdmits(policy, setting.relay)) {
    refuse("relay.policy", `this page's policy does not admit ${setting.relay}: a page's policy is fixed when it loads, so a relay is the default or one on this machine's loopback`);
  }
  const bytes = new TextEncoder().encode(JSON.stringify(setting));
  const { label } = await store.putBlob(bytes);
  if (label !== labelOf(bytes)) refuse("relay.store", "the store kept the setting under another label");
  await store.setTag(SETTINGS, TAG, label);
  return setting;
}

/** The label the setting is kept under, or null: device sync never sends it to another device. */
export const relayLabel = (store) => store.getTag(SETTINGS, TAG).catch(() => null);
