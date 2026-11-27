// Signs holos for the tests, in Node, with keys made here: a key-signed bundle as prism-code's `attest --key`
// writes it, and a keyless one as Sigstore's public-good instance writes it today (a Fulcio-style leaf
// certificate under a certificate authority, and a Rekor v1 entry with its signed entry timestamp, inclusion
// proof and signed checkpoint), under a certificate authority and a log made here, which the trust root it gives
// pins. Nothing here is a real Sigstore instance: a bundle it makes verifies only against the root it makes.
// It exists because no holo signed keyless against the public instance is published to test with.
import { createHash, generateKeyPairSync, sign as signWith } from "node:crypto";
import { appendAttestations, stripAttestations, readAttestations } from "../vendor/prism-code/src/attestations.mjs";
import { parseArchive } from "../vendor/prism-code/src/archive.mjs";
import { blake3Hex } from "../hash.mjs";

const enc = new TextEncoder();
const sha256 = (bytes) => createHash("sha256").update(bytes).digest();
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const concat = (...parts) => Buffer.concat(parts.map((p) => Buffer.from(p)));

// ------------------------------------------------------------------------------------------------ DER, written

const len = (n) => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
const der = (tag, ...parts) => { const body = concat(...parts); return concat([tag, ...len(body.length)], body); };
const seq = (...parts) => der(0x30, ...parts);
const set = (...parts) => der(0x31, ...parts);
const integer = (bytes) => der(0x02, bytes[0] & 0x80 ? concat([0], bytes) : bytes);
const oid = (text) => {
  const [a, b, ...rest] = text.split(".").map(Number);
  const out = [a * 40 + b];
  for (const n of rest) { const groups = []; let v = n; do { groups.unshift(v & 0x7f); v = Math.floor(v / 128); } while (v > 0); out.push(...groups.map((g, i) => (i < groups.length - 1 ? g | 0x80 : g))); }
  return der(0x06, out);
};
const utf8 = (text) => der(0x0c, enc.encode(text));
const utc = (ms) => der(0x17, enc.encode(new Date(ms).toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z"));
const name = (cn) => seq(set(seq(oid("2.5.4.3"), utf8(cn))));
const extension = (id, value, critical = false) => seq(oid(id), ...(critical ? [der(0x01, [0xff])] : []), der(0x04, value));
const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));

/** A certificate for `subjectKey` named `subject`, signed by `issuer` ({ name, key }); self-signed when issuer is the subject. */
function certificate({ serial, subject, subjectKey, issuer, notBefore, notAfter, extensions }) {
  const spki = subjectKey.export({ type: "spki", format: "der" });
  const tbs = seq(der(0xa0, integer([2])), integer(serial), ECDSA_SHA256, name(issuer.name), seq(utc(notBefore), utc(notAfter)), name(subject), spki, der(0xa3, seq(...extensions)));
  const signature = signWith("sha256", tbs, issuer.key);
  return seq(tbs, ECDSA_SHA256, der(0x03, concat([0], signature)));
}

// ------------------------------------------------------------------------------------------------ parties

const HOUR = 3600_000;
const YEAR = 365 * 24 * HOUR;

/** A certificate authority: a self-signed root, valid for a year around now. */
export function authority(cn = "holospace test authority") {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const now = Date.now();
  const cert = certificate({ serial: [1], subject: cn, subjectKey: publicKey, issuer: { name: cn, key: privateKey }, notBefore: now - YEAR, notAfter: now + YEAR, extensions: [extension("2.5.29.19", seq(der(0x01, [0xff])), true)] });
  return { name: cn, key: privateKey, cert };
}

/** A leaf certificate as Fulcio issues one: ten minutes long, naming the signer by SAN URI and the OIDC issuer. */
export function leaf(ca, { identity = "https://github.com/example/app/.github/workflows/build.yml@refs/heads/main", issuer = "https://token.actions.githubusercontent.com", at = Date.now() } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const san = seq(der(0x86, enc.encode(identity)));
  const cert = certificate({ serial: [...sha256(enc.encode(identity + at)).subarray(0, 16)], subject: "", subjectKey: publicKey, issuer: ca, notBefore: at - 60_000, notAfter: at + 9 * 60_000, extensions: [extension("2.5.29.17", san), extension("1.3.6.1.4.1.57264.1.8", utf8(issuer))] });
  return { key: privateKey, cert, identity, issuer };
}

/** A transparency log in Rekor v1's form: an ECDSA P-256 key, its log ID the SHA-256 of that key. */
export function log(host = "rekor.holospace-test.invalid") {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  return { key: privateKey, spki, keyId: sha256(spki), baseUrl: `https://${host}`, host };
}

/** The trusted_root.json that pins these authorities and logs. */
export function trustRoot({ authorities = [], logs = [] }) {
  const start = new Date(Date.now() - YEAR).toISOString();
  return {
    mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1",
    tlogs: logs.map((l) => ({ baseUrl: l.baseUrl, hashAlgorithm: "SHA2_256", publicKey: { rawBytes: b64(l.spki), keyDetails: "PKIX_ECDSA_P256_SHA_256", validFor: { start } }, logId: { keyId: b64(l.keyId) } })),
    certificateAuthorities: authorities.map((a) => ({ subject: { commonName: a.name }, uri: "https://fulcio.holospace-test.invalid", certChain: { certificates: [{ rawBytes: b64(a.cert) }] }, validFor: { start } })),
    ctlogs: [],
    timestampAuthorities: [],
  };
}

// ------------------------------------------------------------------------------------------------ statements

const PAYLOAD_TYPE = "application/vnd.in-toto+json";
const pae = (payload) => concat(enc.encode(`DSSEv1 ${PAYLOAD_TYPE.length} ${PAYLOAD_TYPE} ${payload.length} `), payload);

/** A statement about every content object of the holo, each by the digest set its format asks for. */
export function statementOf(holo, predicateType = "https://slsa.dev/provenance/v1") {
  const parsed = parseArchive(holo);
  const subject = parsed.blobs.map((blob) => ({
    name: blob.label,
    digest: blob.label.startsWith("blake3:") ? { blake3: blake3Hex(blob.content), sha256: sha256(blob.content).toString("hex") } : { sha256: sha256(blob.content).toString("hex") },
  }));
  return { _type: "https://in-toto.io/Statement/v1", subject, predicateType, predicate: { builder: { id: "holospace-shell test kit" } } };
}

/** A bundle signed by a key, as prism-code's `attest --key` writes it: the key is named by its hint, the SHA-256 of its SPKI. */
export function keyedBundle(statement, privateKey, publicKey) {
  const payload = enc.encode(JSON.stringify(statement));
  const ed = publicKey.asymmetricKeyType === "ed25519";
  const sig = signWith(ed ? null : "sha256", pae(payload), privateKey);
  return {
    mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
    verificationMaterial: { publicKey: { hint: sha256(publicKey.export({ type: "spki", format: "der" })).toString("hex") }, tlogEntries: [], timestampVerificationData: { rfc3161Timestamps: [] } },
    dsseEnvelope: { payload: b64(payload), payloadType: PAYLOAD_TYPE, signatures: [{ sig: b64(sig), keyid: "" }] },
  };
}

/**
 * A keyless bundle: the statement signed by the leaf's key, its certificate carried, and one Rekor v1 dsse/0.0.1
 * entry at index 1 of a two-leaf tree, with its signed entry timestamp, inclusion proof and signed checkpoint.
 */
export function keylessBundle(statement, signer, tlog, { at = Date.now() } = {}) {
  const payload = enc.encode(JSON.stringify(statement));
  const sig = signWith("sha256", pae(payload), signer.key);
  const pem = `-----BEGIN CERTIFICATE-----\n${b64(signer.cert).match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
  const body = enc.encode(JSON.stringify({ apiVersion: "0.0.1", kind: "dsse", spec: { envelopeHash: { algorithm: "sha256", value: sha256(payload).toString("hex") }, payloadHash: { algorithm: "sha256", value: sha256(payload).toString("hex") }, signatures: [{ signature: b64(sig), verifier: b64(enc.encode(pem)) }] } }));
  const leafHash = sha256(concat([0], body));
  const sibling = sha256(concat([0], enc.encode("an earlier entry")));
  const rootHash = sha256(concat([1], sibling, leafHash));
  const integratedTime = String(Math.floor(at / 1000));
  const logID = tlog.keyId.toString("hex");
  const set = signWith("sha256", enc.encode(`{"body":${JSON.stringify(b64(body))},"integratedTime":${integratedTime},"logID":"${logID}","logIndex":1}`), tlog.key);
  const origin = `${tlog.host} - 1`;
  const note = `${origin}\n2\n${b64(rootHash)}\n`;
  const noteSig = signWith("sha256", enc.encode(note), tlog.key);
  const checkpoint = `${note}\n— ${tlog.host} ${b64(concat(tlog.keyId.subarray(0, 4), noteSig))}\n`;
  return {
    mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
    verificationMaterial: {
      certificate: { rawBytes: b64(signer.cert) },
      tlogEntries: [{
        logIndex: "1", logId: { keyId: b64(tlog.keyId) }, kindVersion: { kind: "dsse", version: "0.0.1" }, integratedTime,
        inclusionPromise: { signedEntryTimestamp: b64(set) },
        inclusionProof: { logIndex: "1", rootHash: b64(rootHash), treeSize: "2", hashes: [b64(sibling)], checkpoint: { envelope: checkpoint } },
        canonicalizedBody: b64(body),
      }],
      timestampVerificationData: { rfc3161Timestamps: [] },
    },
    dsseEnvelope: { payload: b64(payload), payloadType: PAYLOAD_TYPE, signatures: [{ sig: b64(sig), keyid: "" }] },
  };
}

/** The holo with these bundles in its attestation section (prism-code's own writer). */
export const withBundles = (holo, bundles) => appendAttestations(holo, bundles);

/** The holo with its bundles changed by `change(bundle, index)`, each rewritten in place. */
export function rewritten(holo, change) {
  const bundles = readAttestations(holo).map((a, i) => { const bundle = structuredClone(a.bundle); change(bundle, i); return bundle; });
  return appendAttestations(stripAttestations(holo), bundles);
}

/** One byte of base64 text flipped, at byte `at` of what it decodes to. */
export function flipped(text, at = 8) {
  const bytes = Buffer.from(text, "base64");
  bytes[at % bytes.length] ^= 1;
  return bytes.toString("base64");
}
