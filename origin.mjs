// One origin per holospace (the owner's decision, 2026-11-22): a holospace's page runs at its own origin,
// so the browser itself keeps one holospace's storage, IDE and app from another's.
//
// The origin is the app's BLAKE3 label as a DNS name: its 32 bytes in lowercase base32 (RFC 4648, no
// padding), 52 characters, which fits a DNS label (at most 63; the hex form is 64), under the domain the
// shell is published at. The domain must not be on the Public Suffix List and must serve every subdomain
// the same files. It is a setting (origin.json at the shell's root, { domain }); with none, every holospace
// shares the shell's origin, as before.
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** Lowercase base32 of bytes, unpadded. */
export function base32(bytes) {
  let out = "", bits = 0, value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
/** The bytes of a lowercase, unpadded base32 string, or null when it is not one. */
export function fromBase32(text) {
  if (typeof text !== "string" || !/^[a-z2-7]*$/.test(text)) return null;
  const out = [];
  let bits = 0, value = 0;
  for (const char of text) {
    value = (value << 5) | ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  // The bits left over must be zero, or two names would give one label.
  if ((value & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(out);
}

const LABEL = /^blake3:([0-9a-f]{64})$/;
/** The host name of an app's holospace under `domain`: base32 of the label's bytes, then the domain. */
export function hostOf(label, domain) {
  const hex = LABEL.exec(label ?? "")?.[1] ?? refuse("origin.label", `${JSON.stringify(label)} is not a BLAKE3 label`);
  const bytes = Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
  return `${base32(bytes)}.${domainOf(domain)}`;
}
/** The label a host name names under `domain`, or null when it names none (the domain itself, or another name). */
export function labelOfHost(hostname, domain) {
  const suffix = `.${domainOf(domain)}`;
  const host = String(hostname).toLowerCase();
  if (!host.endsWith(suffix)) return null;
  const name = host.slice(0, -suffix.length);
  if (name.length !== 52) return null;
  const bytes = fromBase32(name);
  if (bytes === null || bytes.length !== 32) return null;
  return `blake3:${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
/** A domain as a host name takes it: lowercase letters, digits, hyphens and dots, at least one label. */
export function domainOf(domain) {
  const name = String(domain ?? "").toLowerCase();
  if (!/^(?=.{1,190}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(name)) refuse("origin.domain", `${JSON.stringify(domain)} is not a domain`);
  return name;
}

/**
 * Where this page should be, given the shell's setting: null when it is already at the app's own origin
 * (or no domain is set), else the address to go to. `here` is the page's URL; `label` the app's.
 */
export function placeOf(here, label, domain) {
  if (!domain) return null;
  const url = new URL(here);
  const host = hostOf(label, domain);
  if (url.hostname === host) return null;
  url.hostname = host;
  return url.href;
}
