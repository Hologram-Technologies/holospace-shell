// Judging the signed statements a holo carries (security item A3). A holo's attestation section holds Sigstore
// bundles: each a DSSE envelope over an in-toto statement whose subjects name objects of the holo by digest. This
// module says, for each bundle, whether it holds, in the browser, with WebCrypto and nothing fetched:
//
//   subject     every subject names an object of this holo, and every digest it gives is that object's
//   signature   the DSSE signature verifies over the envelope's pre-authentication encoding (PAE), under
//                 a key the caller gave (a bundle that names a public key), or
//                 the leaf certificate's key (a keyless bundle)
//   keyless     the leaf certificate chains to a certificate authority of the pinned Sigstore trust root and
//               every certificate of the chain was valid at the signed time; the signed time is an RFC 3161
//               timestamp by a pinned timestamp authority, or a Rekor entry's integrated time under its signed
//               entry timestamp (SET) by a pinned log key; and at least one Rekor entry is carried
//   log         every Rekor entry carried records this signature, and its inclusion proof recomputes to a
//               checkpoint signed by the pinned log key; every SET carried verifies; every timestamp carried
//               verifies
//
// The log, checkpoint and timestamp checks are @prism-code/verify's `verifyTransparency`, which the vendored
// prism-code already carries (vendor/prism-code/src/vendor/verify.mjs); the rest is here. Who signed is recorded
// as data (a key's hint, or the certificate's SAN and OIDC issuer); no identity is required of anyone: that would
// be a policy, and this is not one. Not checked: the certificate's CT log timestamps (SCTs), revocation, and
// checkpoint witnesses.
//
// Each bundle's outcome is "valid", "invalid" (a refusal, with a code) or "unjudged" (the verifier cannot run
// here: no WebCrypto, an algorithm this engine lacks, or a trust root that is not the pinned one).
import { verifyTransparency } from "./vendor/prism-code/src/vendor/verify.mjs";
import { blake3Hex, sha256HexSync } from "./hash.mjs";
import { PIN, ROOT } from "./trust/sigstore.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

/** Every refusal, by code. The last two are not refusals: a bundle they stop is unjudged, not invalid. */
export const CODES = Object.freeze({
  "signature.bundle": "the bundle is not one this verifier reads: one DSSE signature over an in-toto statement, and a key or certificate",
  "signature.subject": "a subject of the statement is not an object of this holo, or a digest it gives is not that object's",
  "signature.key.unknown": "the bundle names a public key that was not given to the verifier",
  "signature.dsse": "the DSSE signature does not verify over the envelope",
  "signature.chain": "the signing certificate does not chain to a pinned certificate authority, valid at the signed time",
  "signature.time": "a keyless bundle carries no verified signed time (an RFC 3161 timestamp or a Rekor entry's signed time)",
  "signature.tlog.missing": "a keyless bundle carries no Rekor entry",
  "signature.tlog": "a Rekor entry does not verify: its record, its inclusion proof, its checkpoint or its signed entry timestamp",
  "signature.timestamp": "an RFC 3161 timestamp does not verify",
  "signature.trust": "the trust root is not the pinned one, or not a Sigstore trust root",
  "signature.unavailable": "WebCrypto, or an algorithm the bundle needs, is not available here",
});
const UNJUDGED = new Set(["signature.trust", "signature.unavailable"]);

class Unavailable extends Error {
  constructor(message) { super(message); this.code = "signature.unavailable"; }
}

// ------------------------------------------------------------------------------------------------ bytes

function fromBase64(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(text)) throw new Error("not base64");
  let normal = text.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
  if (normal.length % 4 === 1) throw new Error("not base64");
  normal += "=".repeat((4 - (normal.length % 4)) % 4);
  const binary = atob(normal);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const equal = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};

/** The DSSE pre-authentication encoding: what the signature covers. */
export function pae(payloadType, payload) {
  const type = enc.encode(payloadType);
  return concat(enc.encode(`DSSEv1 ${type.length} `), type, enc.encode(` ${payload.length} `), payload);
}

// ------------------------------------------------------------------------------------------------ DER

// The least DER this needs: definite lengths, low tag numbers. Anything else throws, so a malformed input fails.
function tlv(bytes, offset = 0) {
  if (offset + 2 > bytes.length) throw new Error("truncated element");
  const tag = bytes[offset];
  if ((tag & 0x1f) === 0x1f) throw new Error("high tag number");
  let length = bytes[offset + 1];
  let at = offset + 2;
  if (length === 0x80) throw new Error("indefinite length");
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count > 4 || at + count > bytes.length) throw new Error("bad length");
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + bytes[at++];
  }
  const end = at + length;
  if (end > bytes.length) throw new Error("element runs past its container");
  return { tag, all: bytes.subarray(offset, end), body: bytes.subarray(at, end), end };
}
function children(node) {
  if ((node.tag & 0x20) === 0) throw new Error("not constructed");
  const out = [];
  for (let at = 0; at < node.body.length; ) { const child = tlv(node.body, at); out.push(child); at = child.end; }
  return out;
}
function oid(node) {
  if (node?.tag !== 0x06 || node.body.length === 0) throw new Error("not an object identifier");
  const parts = [Math.floor(node.body[0] / 40), node.body[0] % 40];
  let value = 0;
  for (const byte of node.body.subarray(1)) { value = value * 128 + (byte & 0x7f); if (!(byte & 0x80)) { parts.push(value); value = 0; } }
  return parts.join(".");
}
function time(node) {
  const text = String.fromCharCode(...node.body);
  const m = node.tag === 0x17 ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(text) : node.tag === 0x18 ? /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(text) : null;
  if (!m) throw new Error("not a time");
  const year = node.tag === 0x17 ? (Number(m[1]) >= 50 ? 1900 : 2000) + Number(m[1]) : Number(m[1]);
  return Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}
const OID = {
  ecdsaSha256: "1.2.840.10045.4.3.2", ecdsaSha384: "1.2.840.10045.4.3.3", ecdsaSha512: "1.2.840.10045.4.3.4",
  ecKey: "1.2.840.10045.2.1", p256: "1.2.840.10045.3.1.7", p384: "1.3.132.0.34", ed25519: "1.3.101.112",
  subjectAltName: "2.5.29.17", fulcioIssuer: "1.3.6.1.4.1.57264.1.1", fulcioIssuerV2: "1.3.6.1.4.1.57264.1.8",
};

/** An X.509 certificate, reduced to what a chain check and the signer's identity read. Names stay DER. */
export function parseCertificate(der) {
  const outer = tlv(der);
  if (outer.tag !== 0x30 || outer.end !== der.length) throw new Error("not a certificate");
  const [tbs, algorithm, signature] = children(outer);
  const fields = children(tbs);
  let at = fields[0].tag === 0xa0 ? 1 : 0;
  const serial = toHex(fields[at++].body);
  at++; // the signature algorithm, again
  const issuer = fields[at++].all;
  const [notBefore, notAfter] = children(fields[at++]);
  const subject = fields[at++].all;
  const spki = fields[at++].all;
  const extensions = new Map();
  for (const field of fields.slice(at)) {
    if (field.tag !== 0xa3) continue;
    for (const extension of children(children(field)[0])) {
      const parts = children(extension);
      extensions.set(oid(parts[0]), parts[parts.length - 1].body);
    }
  }
  if (signature.tag !== 0x03 || signature.body[0] !== 0) throw new Error("the signature is not a whole bit string");
  return { der: outer.all, tbs: tbs.all, serial, issuer, subject, notBefore: time(notBefore), notAfter: time(notAfter), spki, algorithm: oid(children(algorithm)[0]), signature: signature.body.subarray(1), extensions };
}

/** Who a Fulcio certificate names: its first subject alternative name, and the OIDC issuer Fulcio recorded. */
export function identityOf(cert) {
  let identity = null;
  const san = cert.extensions.get(OID.subjectAltName);
  if (san) {
    for (const name of children(tlv(san))) {
      if (name.tag === 0x86 || name.tag === 0x81) { identity = dec.decode(name.body); break; }
      if (name.tag === 0xa0) { const [, value] = children(name); identity = dec.decode(tlv(children(value)[0].all).body); break; }
    }
  }
  const v2 = cert.extensions.get(OID.fulcioIssuerV2);
  const v1 = cert.extensions.get(OID.fulcioIssuer);
  const issuer = v2 ? dec.decode(tlv(v2).body) : v1 ? dec.decode(v1) : null;
  return { identity, issuer };
}

// ------------------------------------------------------------------------------------------------ signatures

/** The key a SubjectPublicKeyInfo holds, as WebCrypto names it; null for one this does not verify with. */
function keyKind(spki) {
  const [algorithm] = children(tlv(spki));
  const [type, params] = children(algorithm);
  const id = oid(type);
  if (id === OID.ed25519) return { name: "Ed25519" };
  if (id !== OID.ecKey || !params) return null;
  const curve = oid(params);
  if (curve === OID.p256) return { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256", size: 32 };
  if (curve === OID.p384) return { name: "ECDSA", namedCurve: "P-384", hash: "SHA-384", size: 48 };
  return null;
}

/** An ECDSA signature `SEQUENCE { r, s }` as the fixed-width `r || s` WebCrypto takes. */
function ecdsaRaw(der, size) {
  const [r, s] = children(tlv(der));
  const out = new Uint8Array(size * 2);
  [r, s].forEach((integer, i) => {
    let body = integer.body;
    while (body.length > size && body[0] === 0) body = body.subarray(1);
    if (integer.tag !== 0x02 || body.length > size) throw new Error("not an ECDSA signature");
    out.set(body, i * size + size - body.length);
  });
  return out;
}

/**
 * Whether `signature` over `data` verifies under the key `spki` holds. `hash` overrides the curve's own (a
 * certificate's algorithm names it). False for a key or signature that cannot be read; Unavailable when this
 * engine has no WebCrypto, or none for the key's algorithm.
 */
async function verifies(spki, data, signature, hash = null) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Unavailable("WebCrypto is not available here");
  let kind;
  try { kind = keyKind(spki); } catch { return false; }
  if (kind === null) return false;
  let key;
  try {
    key = await subtle.importKey("spki", spki, kind.name === "Ed25519" ? { name: "Ed25519" } : { name: "ECDSA", namedCurve: kind.namedCurve }, false, ["verify"]);
  } catch (error) {
    if (error?.name === "NotSupportedError") throw new Unavailable(`${kind.name} ${kind.namedCurve ?? ""} is not available in this engine`.trim());
    return false;
  }
  try {
    if (kind.name === "Ed25519") return await subtle.verify({ name: "Ed25519" }, key, signature, data);
    return await subtle.verify({ name: "ECDSA", hash: hash ?? kind.hash }, key, ecdsaRaw(signature, kind.size), data);
  } catch (error) {
    if (error?.name === "NotSupportedError") throw new Unavailable(`${kind.name} is not available in this engine`);
    return false;
  }
}

// RFC 8032's first test key, as an SPKI: importing it says whether this engine has Ed25519 at all.
const ED25519_PROBE = Uint8Array.from("302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a".match(/../g), (h) => parseInt(h, 16));
let ed25519 = null;
const hasEd25519 = () => (ed25519 ??= (async () => {
  try { await globalThis.crypto.subtle.importKey("spki", ED25519_PROBE, { name: "Ed25519" }, false, ["verify"]); return true; } catch (error) { return error?.name !== "NotSupportedError"; }
})());

/**
 * Throws Unavailable when a log the entries name signs with Ed25519 (as a Rekor v2 log does) and this engine has no
 * Ed25519. Its checkpoint could not be checked here, which says nothing of the entry: the bundle is unjudged.
 */
async function logsCheckable(entries, root) {
  for (const entry of entries) {
    let keyId;
    try { keyId = toHex(fromBase64(entry.logId.keyId)); } catch { continue; }
    const log = root.tlogs.find((l) => l.keyId === keyId);
    let kind = null;
    try { kind = log ? keyKind(log.spki) : null; } catch { kind = null; }
    if (kind?.name === "Ed25519" && !(await hasEd25519())) throw new Unavailable("the log signs its checkpoints with Ed25519, which this engine does not have");
  }
}

const CERT_HASH = { [OID.ecdsaSha256]: "SHA-256", [OID.ecdsaSha384]: "SHA-384", [OID.ecdsaSha512]: "SHA-512", [OID.ed25519]: null };

/** Null when `cert` chains, through `pool`, to a self-signed certificate in `pool`, every one valid at `at`; else why not. */
async function chainProblem(cert, pool, at, depth = 0) {
  if (at < cert.notBefore || at > cert.notAfter) return "a certificate of the chain was not valid at the signed time";
  if (depth > 6) return "the chain is longer than six certificates";
  const signedBy = async (issuer) => Object.hasOwn(CERT_HASH, cert.algorithm) && (await verifies(issuer.spki, cert.tbs, cert.signature, CERT_HASH[cert.algorithm]));
  if (equal(cert.issuer, cert.subject)) {
    if (!pool.some((c) => equal(c.der, cert.der))) return "the chain ends in a root that is not pinned";
    return (await signedBy(cert)) ? null : "a pinned root is not validly self-signed";
  }
  let reason = "no pinned certificate issued it";
  for (const issuer of pool.filter((c) => equal(c.subject, cert.issuer))) {
    if (!(await signedBy(issuer))) { reason = "its signature does not verify under the pinned issuer"; continue; }
    const above = await chainProblem(issuer, pool, at, depth + 1);
    if (above === null) return null;
    reason = above;
  }
  return reason;
}

// ------------------------------------------------------------------------------------------------ trust root

const inRange = (ms, validFor) => validFor.start <= ms && (validFor.end === null || ms <= validFor.end);
const validFor = (value) => {
  const start = Date.parse(value?.start);
  const end = value?.end === undefined ? null : Date.parse(value.end);
  if (Number.isNaN(start) || Number.isNaN(end)) throw new Error("a validity without a start, or with an end that is not a time");
  return { start, end };
};

/** A Sigstore trusted root (trusted_root.json), read: its logs and certificate authorities, and the JSON itself. */
export function readTrustRoot(source) {
  try {
    const json = typeof source === "string" ? JSON.parse(source) : source;
    if (!String(json?.mediaType).startsWith("application/vnd.dev.sigstore.trustedroot+json")) throw new Error("its mediaType is not a Sigstore trusted root");
    const tlogs = (json.tlogs ?? []).map((log) => ({ keyId: toHex(fromBase64(log.logId.keyId)), spki: fromBase64(log.publicKey.rawBytes), validFor: validFor(log.publicKey.validFor) }));
    const authorities = (json.certificateAuthorities ?? []).map((ca) => ({ certs: ca.certChain.certificates.map((c) => parseCertificate(fromBase64(c.rawBytes))), validFor: validFor(ca.validFor) }));
    return Object.freeze({ json, tlogs, authorities });
  } catch (error) {
    throw Object.assign(new Error(`the trust root cannot be read: ${error.message}`), { code: "signature.trust" });
  }
}

let pinned = null;
/**
 * The pinned public-good root, held to its label first: text that is not the pinned bytes is no root. `text` and
 * `label` are the module's own (trust/sigstore.mjs) unless given.
 */
export function pinnedTrustRoot({ text = ROOT, label: pin = PIN.label } = {}) {
  const own = text === ROOT && pin === PIN.label;
  if (own && pinned !== null) return pinned;
  const label = `blake3:${blake3Hex(enc.encode(text))}`;
  if (label !== pin) throw Object.assign(new Error(`the trust root is ${label}, not the pinned ${pin}`), { code: "signature.trust" });
  const root = readTrustRoot(text);
  if (own) pinned = root;
  return root;
}
export { PIN as TRUST_PIN };

// ------------------------------------------------------------------------------------------------ keys

/** A public key the caller trusts, as PEM text or SubjectPublicKeyInfo bytes, with its hint (the SHA-256 of the SPKI). */
function keyOf(given) {
  let spki = given;
  if (typeof given === "string") {
    const match = /-----BEGIN PUBLIC KEY-----([\s\S]+?)-----END PUBLIC KEY-----/.exec(given);
    if (!match) throw Object.assign(new Error("a key is a PEM public key or SPKI bytes"), { code: "signature.key" });
    spki = fromBase64(match[1].replace(/\s+/g, ""));
  }
  if (!(spki instanceof Uint8Array)) throw Object.assign(new Error("a key is a PEM public key or SPKI bytes"), { code: "signature.key" });
  return { spki, hint: sha256HexSync(spki) };
}

// ------------------------------------------------------------------------------------------------ one bundle

/** The canonical JSON a Rekor v1 signed entry timestamp signs. Keys in order; integers as their digits. */
function setPayload(entry) {
  const digits = (value) => { if (!/^(0|[1-9][0-9]{0,18})$/.test(String(value))) throw new Error("not an integer"); return String(value); };
  return enc.encode(`{"body":${JSON.stringify(entry.canonicalizedBody)},"integratedTime":${digits(entry.integratedTime)},"logID":${JSON.stringify(toHex(fromBase64(entry.logId.keyId)))},"logIndex":${digits(entry.logIndex)}}`);
}

/** The integrated time of a Rekor entry, in milliseconds, when its SET verifies under a pinned log key valid then; else why not. */
async function promisedTime(entry, root) {
  let keyId;
  try { keyId = toHex(fromBase64(entry.logId.keyId)); } catch { return { problem: "the entry names no log" }; }
  const log = root.tlogs.find((l) => l.keyId === keyId);
  if (!log) return { problem: "the entry's signed entry timestamp is by a log the trust root does not pin" };
  let payload;
  let signature;
  try { payload = setPayload(entry); signature = fromBase64(entry.inclusionPromise.signedEntryTimestamp); } catch { return { problem: "the signed entry timestamp cannot be read" }; }
  const at = Number(entry.integratedTime) * 1000;
  if (!inRange(at, log.validFor)) return { problem: "the log's pinned key was not valid at the integrated time" };
  return (await verifies(log.spki, payload, signature)) ? { time: at } : { problem: "the signed entry timestamp does not verify under the pinned log key" };
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const DIGESTS = { sha256: (bytes) => sha256HexSync(bytes), blake3: (bytes) => blake3Hex(bytes) };

/**
 * Judge one Sigstore bundle. `content(subject)` gives the bytes a statement subject names (or null when it names
 * nothing here); `keys` are the public keys the caller trusts for bundles that name a key; `root` is a read trust
 * root (readTrustRoot), or a function that gives one, the pinned one by default. Resolves to
 *   { outcome: "valid" | "invalid" | "unjudged", code, problems: [{ code, message }], signer, time }
 * where `code` is the first refusal's (or, when nothing was refused, the first reason it went unjudged), `signer` is
 * who the bundle names, whether or not it verified ({ kind: "key", keyId } or { kind: "certificate", identity, issuer,
 * serial }), and `time` the earliest verified signed time (ISO), or null.
 */
export async function verifyBundle(bundle, { content = () => null, keys = [], root: given = null } = {}) {
  // The root is read only when a bundle needs it: a bundle that names a key and carries no log entry does not.
  let root = null;
  const rootOf = () => (root ??= typeof given === "function" ? given() : given ?? pinnedTrustRoot());
  const problems = [];
  const refuse = (code, message) => problems.push({ code, message });
  const done = (signer = null, time = null) => {
    const code = problems[0]?.code ?? null;
    const outcome = code === null ? "valid" : problems.some((p) => !UNJUDGED.has(p.code)) ? "invalid" : "unjudged";
    return { outcome, code: outcome === "invalid" ? problems.find((p) => !UNJUDGED.has(p.code)).code : code, problems, signer, time };
  };
  try {
    // The bundle's shape: one signature, a statement, a key or a certificate.
    const envelope = bundle?.dsseEnvelope;
    const material = bundle?.verificationMaterial;
    if (!isObject(envelope) || !isObject(material) || !Array.isArray(envelope.signatures) || envelope.signatures.length !== 1 || typeof envelope.payloadType !== "string") {
      refuse("signature.bundle", "the bundle does not carry one DSSE envelope with exactly one signature and its verification material");
      return done();
    }
    let payload;
    let signature;
    let statement;
    try {
      payload = fromBase64(envelope.payload);
      signature = fromBase64(envelope.signatures[0].sig);
      statement = JSON.parse(dec.decode(payload));
    } catch {
      refuse("signature.bundle", "the envelope's payload or signature is not base64, or the payload is not JSON");
      return done();
    }
    if (signature.length === 0 || !isObject(statement) || !Array.isArray(statement.subject) || statement.subject.length === 0) {
      refuse("signature.bundle", "the envelope carries no signature bytes, or its statement names no subject");
      return done();
    }

    // What the statement is about: objects of this holo, by every digest it gives.
    for (const [i, subject] of statement.subject.entries()) {
      const digests = isObject(subject?.digest) ? Object.entries(subject.digest) : [];
      const bytes = digests.length === 0 ? null : await content(subject);
      if (!(bytes instanceof Uint8Array)) { refuse("signature.subject", `subject ${i} (${subject?.name ?? "unnamed"}) is not an object of this holo`); continue; }
      for (const [algorithm, value] of digests) {
        if (!Object.hasOwn(DIGESTS, algorithm) || DIGESTS[algorithm](bytes) !== value) refuse("signature.subject", `subject ${i} (${subject.name ?? "unnamed"}) gives a ${algorithm} digest that is not its object's`);
      }
    }

    // The signature, under the key the bundle names or its certificate's.
    const signed = pae(envelope.payloadType, payload);
    let signer = null;
    let leaf = null;
    const certificate = material.certificate?.rawBytes ?? material.x509CertificateChain?.certificates?.[0]?.rawBytes;
    if (isObject(material.publicKey)) {
      const trusted = keys.map(keyOf);
      const hint = typeof material.publicKey.hint === "string" && material.publicKey.hint !== "" ? material.publicKey.hint : null;
      const candidates = hint === null ? trusted : trusted.filter((k) => k.hint === hint);
      signer = { kind: "key", keyId: hint };
      if (candidates.length === 0) refuse("signature.key.unknown", hint === null ? "the bundle names a public key and no key was given" : `the bundle names the key ${hint}, which was not given`);
      else {
        let good = false;
        for (const key of candidates) if (await verifies(key.spki, signed, signature)) { good = true; break; }
        if (!good) refuse("signature.dsse", "the DSSE signature does not verify under the key the bundle names");
      }
    } else if (typeof certificate === "string") {
      try { leaf = parseCertificate(fromBase64(certificate)); } catch (error) { refuse("signature.bundle", `the signing certificate does not parse: ${error.message}`); return done(); }
      const named = (() => { try { return identityOf(leaf); } catch { return { identity: null, issuer: null }; } })();
      signer = { kind: "certificate", identity: named.identity, issuer: named.issuer, serial: leaf.serial };
      if (!(await verifies(leaf.spki, signed, signature))) refuse("signature.dsse", "the DSSE signature does not verify under the signing certificate's key");
    } else {
      refuse("signature.bundle", "the bundle names neither a public key nor a certificate");
      return done();
    }

    // The log and the signed time: required of a keyless bundle, checked in any bundle that carries them.
    const entries = Array.isArray(material.tlogEntries) ? material.tlogEntries : [];
    const stamps = Array.isArray(material.timestampVerificationData?.rfc3161Timestamps) ? material.timestampVerificationData.rfc3161Timestamps : [];
    if (leaf && entries.length === 0) refuse("signature.tlog.missing", "a keyless bundle must carry a Rekor entry");
    const times = [];
    if (entries.length + stamps.length > 0) {
      rootOf();
      // The log checks below take an algorithm this engine lacks for a signature that does not verify; find it first.
      await logsCheckable(entries, root);
      let checked;
      try {
        checked = await verifyTransparency(bundle, root.json, { entries: entries.length, timestamps: stamps.length, crypto: globalThis.crypto });
      } catch (error) {
        checked = { checks: [{ check: "tlog.read", passed: false, message: String(error?.message ?? error) }], time: null };
      }
      // Its chain check is not used: a Rekor v1 entry places the certificate in time by its SET, which it does not read.
      for (const check of checked.checks.filter((c) => !c.passed && c.check !== "certificate.chain")) {
        if (check.check === "crypto.unavailable") throw new Unavailable(check.message);
        refuse(check.check.startsWith("timestamp") ? "signature.timestamp" : check.check === "bundle.shape" ? "signature.bundle" : "signature.tlog", check.message);
      }
      if (checked.time !== null && checked.time !== undefined) times.push(Date.parse(checked.time));
      for (const [i, entry] of entries.entries()) {
        if (!entry?.inclusionPromise) continue;
        const promised = await promisedTime(entry, root);
        if (promised.problem) refuse("signature.tlog", `Entry ${i}: ${promised.problem}.`);
        else times.push(promised.time);
      }
    }
    if (leaf) {
      rootOf();
      if (times.length === 0) refuse("signature.time", "the certificate cannot be placed in time: no timestamp or signed entry timestamp verified");
      for (const at of times) {
        const pool = root.authorities.filter((a) => inRange(at, a.validFor));
        let problem = "no pinned certificate authority was valid at the signed time";
        for (const authority of pool) { problem = await chainProblem(leaf, authority.certs, at); if (problem === null) break; }
        if (problem !== null) { refuse("signature.chain", `The signing certificate: ${problem}.`); break; }
      }
    }
    return done(signer, times.length > 0 ? new Date(Math.min(...times)).toISOString() : null);
  } catch (error) {
    if (error instanceof Unavailable || error?.code === "signature.trust") { refuse(error.code, error.message); return done(); }
    if (error?.code === "signature.key") throw error;
    refuse("signature.bundle", `the bundle cannot be read: ${error?.message ?? error}`);
    return done();
  }
}

// ------------------------------------------------------------------------------------------------ a holo

/**
 * The signature fact of a holo, from its signed statements (readAttestations' records, each with its `bundle`)
 * and its content objects (`blobs`: { label, content }). Every bundle is judged:
 *   valid      every one verifies
 *   invalid    any one is refused
 *   unjudged   none is refused, and one could not be judged here
 * `keys` and `trustedRoot` (a trusted_root.json, as text or parsed) are verifyBundle's; without a root, the pinned
 * one. Gives { fact, bundles: [{ index, predicateType, outcome, code, problems, signer, time }] }.
 */
export async function judgeSignatures(statements, { blobs = [], keys = [], trustedRoot = null } = {}) {
  const byLabel = new Map(blobs.map((blob) => [blob.label, blob.content]));
  const content = (subject) => byLabel.get(`blake3:${subject.digest?.blake3}`) ?? byLabel.get(`sha256:${subject.digest?.sha256}`) ?? null;
  let read = null;
  const root = () => (read ??= trustedRoot === null ? pinnedTrustRoot() : readTrustRoot(trustedRoot));
  const bundles = [];
  for (const statement of statements) {
    const judged = await verifyBundle(statement.bundle, { content, keys, root });
    bundles.push({ index: statement.index ?? bundles.length, predicateType: statement.predicateType ?? null, ...judged });
  }
  const fact = bundles.length === 0 ? "absent" : bundles.some((b) => b.outcome === "invalid") ? "invalid" : bundles.some((b) => b.outcome === "unjudged") ? "unjudged" : "valid";
  return { fact, bundles };
}
