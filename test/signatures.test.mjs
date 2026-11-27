// A3: a holo's signed statements are judged here (signatures.mjs), and the launch verdict kernel decides from the
// fact. Signed with a key: prism-code's own key-signed holos, and holos signed here with P-256 and Ed25519 keys.
// Keyless: real bundles from Sigstore's public-good instance (fixtures/sigstore, recorded; see
// fixtures/sources.signatures.json), and holos signed here under a test authority and log (test/signing-kit.mjs),
// because no holo signed keyless against the public instance is published. Every refusal has its code and a test.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { openApp } from "../open.mjs";
import { CODES, TRUST_PIN as PIN, pinnedTrustRoot, readTrustRoot, verifyBundle, judgeSignatures, pae } from "../signatures.mjs";
import { ROOT } from "../trust/sigstore.mjs";
import { blake3Hex } from "../hash.mjs";
import { readAttestations } from "../vendor/prism-code/src/attestations.mjs";
import { bytes, kernels } from "./helpers.mjs";
import * as kit from "./signing-kit.mjs";

const text = async (path) => readFile(new URL(path, import.meta.url), "utf8");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const sources = JSON.parse(await text("../fixtures/sources.signatures.json"));
const signerPem = await text("../fixtures/signed/signer.pub.pem");
const strangerPem = await text("../fixtures/signed/stranger.pub.pem");
const keyedHolo = await bytes("../fixtures/signed/Calculator.signed.holo");
const v6 = await bytes("../fixtures/Calculator.v6.holo");
const v5 = await bytes("../fixtures/Calculator.v5.holo");

// The real keyless bundles, and what they are statements about.
const real = {
  provenance: JSON.parse(await text("../fixtures/sigstore/adapter-compose-provenance.sigstore.json")),
  sbom: JSON.parse(await text("../fixtures/sigstore/adapter-compose-linux-amd64.sbom.sigstore.json")),
  subjects: [await bytes("../fixtures/sigstore/adapter-compose-image-index.json"), await bytes("../fixtures/sigstore/adapter-compose-linux-amd64.sbom-manifest.json")],
};
const realContent = (subject) => real.subjects.find((b) => sha256(b) === subject.digest?.sha256) ?? null;
const RELEASE = "https://github.com/UOR-Foundation/PrismPM/.github/workflows/release.yml@refs/heads/release/v0.4";
const GITHUB = "https://token.actions.githubusercontent.com";

// A test authority and log, the root that pins them, and a v6 holo signed keyless under them.
const ca = kit.authority();
const tlog = kit.log();
const testRoot = kit.trustRoot({ authorities: [ca], logs: [tlog] });
const signer = kit.leaf(ca);
const keyless = kit.withBundles(v6, [kit.keylessBundle(kit.statementOf(v6), signer, tlog)]);
const withRoot = { signing: { trustedRoot: testRoot } };

const codes = (judged) => judged.problems.map((p) => p.code);
const blockedFor = async (holo, code, options = {}) => {
  const opened = await openApp(holo, kernels, options);
  assert.deepEqual(opened.facts, { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "invalid" }, code);
  assert.deepEqual([opened.verdict, opened.error, opened.dispatch], ["blocked", code, null]);
  return opened;
};

test("every recorded input is the one its source names", async () => {
  for (const [group, folder] of [["sigstore", "sigstore"], ["signed", "signed"], ["conformance", "sigstore"]]) {
    for (const [name, { sha256: want }] of Object.entries(sources[group].files)) {
      assert.equal(sha256(await bytes(`../fixtures/${folder}/${name}`)), want, name);
    }
  }
});

test("the trust root is Sigstore's public-good root, pinned by its BLAKE3 label, and other bytes are no root", async () => {
  const file = await bytes("../trust/trusted_root.json");
  assert.equal(new TextDecoder().decode(file), ROOT, "trust/sigstore.mjs carries trust/trusted_root.json byte for byte");
  assert.equal(`blake3:${blake3Hex(file)}`, PIN.label);
  assert.equal(`sha256:${sha256(file)}`, PIN.sha256);
  assert.match(PIN.source, /^https:\/\/tuf-repo-cdn\.sigstore\.dev/);
  const root = pinnedTrustRoot();
  assert.ok(root.authorities.length > 0 && root.tlogs.length > 0);
  assert.ok(root.json.tlogs.some((log) => log.baseUrl === "https://rekor.sigstore.dev"));
  // signature.trust: one byte more, or a root that is not a Sigstore root.
  assert.throws(() => pinnedTrustRoot({ text: `${ROOT} ` }), { code: "signature.trust" });
  assert.throws(() => readTrustRoot({ mediaType: "application/json" }), { code: "signature.trust" });
});

test("the DSSE pre-authentication encoding is the one the specification gives", () => {
  assert.equal(new TextDecoder().decode(pae("http://example.com/HelloWorld", new TextEncoder().encode("hello world"))), "DSSEv1 29 http://example.com/HelloWorld 11 hello world");
});

test("a holo signed with a key verifies valid and opens verified; who signed is recorded", async () => {
  for (const name of ["Calculator.signed.holo", "PaymentApproval.signed.holo"]) {
    const opened = await openApp(await bytes(`../fixtures/signed/${name}`), kernels, { signing: { keys: [signerPem] } });
    assert.deepEqual([opened.verdict, opened.facts.signature, opened.error], ["verified", "valid", null], name);
    assert.equal(typeof opened.dispatch, "function");
    assert.deepEqual(opened.signatures.map((s) => [s.outcome, s.signer.kind, s.signer.keyId]), Array(2).fill(["valid", "key", "976acb5956ded30ee787ea0bf994f12cddbbff7b794ce141a54af859ec52cc31"]));
  }
  // Signed here, with P-256 and with Ed25519, over a holo v6: subjects by BLAKE3 and SHA-256.
  for (const type of ["ec", "ed25519"]) {
    const { privateKey, publicKey } = type === "ec" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
    const holo = kit.withBundles(v6, [kit.keyedBundle(kit.statementOf(v6), privateKey, publicKey)]);
    const opened = await openApp(holo, kernels, { signing: { keys: [publicKey.export({ type: "spki", format: "der" })] } });
    assert.deepEqual([opened.verdict, opened.facts.signature], ["verified", "valid"], type);
  }
});

test("a holo signed keyless verifies valid and opens verified against the root that pins its authority and log", async () => {
  const opened = await openApp(keyless, kernels, withRoot);
  assert.deepEqual([opened.verdict, opened.facts.signature, opened.error], ["verified", "valid", null]);
  const [judged] = opened.signatures;
  assert.deepEqual(judged.signer, { kind: "certificate", identity: signer.identity, issuer: signer.issuer, serial: judged.signer.serial });
  assert.match(judged.time, /^\d{4}-\d\d-\d\dT/);
  // The same holo under the pinned public-good root: its authority and log are not Sigstore's.
  const pinned = await openApp(keyless, kernels);
  assert.deepEqual([pinned.verdict, pinned.facts.signature], ["blocked", "invalid"]);
});

test("real keyless bundles from the public-good instance verify against the pinned root, by SET and by RFC 3161 time", async () => {
  const provenance = await verifyBundle(real.provenance, { content: realContent });
  assert.deepEqual([provenance.outcome, provenance.problems], ["valid", []]);
  assert.deepEqual([provenance.signer.identity, provenance.signer.issuer, provenance.time], [RELEASE, GITHUB, "2026-11-10T18:51:07.000Z"]);
  assert.equal(real.provenance.verificationMaterial.timestampVerificationData.rfc3161Timestamps.length, 0, "placed in time by its SET alone");
  const sbom = await verifyBundle(real.sbom, { content: realContent });
  assert.deepEqual([sbom.outcome, sbom.signer.identity, sbom.time], ["valid", RELEASE, "2026-11-10T18:51:25.000Z"]);
  assert.equal(real.sbom.verificationMaterial.timestampVerificationData.rfc3161Timestamps.length, 1);
});

test("a real Rekor v2 bundle (staging) verifies against the staging root it was made for, and not against the pinned one", async () => {
  const dir = "../fixtures/sigstore/rekor2-dsse-happy-path/";
  const bundle = JSON.parse(await text(dir + "bundle.sigstore.json"));
  const staging = readTrustRoot(await text(dir + "trusted_root.json"));
  const subject = await bytes(dir + "a.txt");
  const content = (s) => (s.digest?.sha256 === sha256(subject) ? subject : null);
  assert.equal(bundle.verificationMaterial.tlogEntries[0].kindVersion.kind, "hashedrekord");
  const judged = await verifyBundle(bundle, { content, root: staging });
  assert.deepEqual([judged.outcome, judged.problems, judged.signer.identity, judged.signer.issuer], ["valid", [], "https://github.com/sigstore-conformance/extremely-dangerous-public-oidc-beacon/.github/workflows/extremely-dangerous-oidc-beacon.yml@refs/heads/main", GITHUB]);
  const flipped = structuredClone(bundle);
  flipped.verificationMaterial.tlogEntries[0].inclusionProof.hashes[0] = kit.flipped(flipped.verificationMaterial.tlogEntries[0].inclusionProof.hashes[0], 5);
  assert.deepEqual((await verifyBundle(flipped, { content, root: staging })).code, "signature.tlog");
  const pinned = await verifyBundle(bundle, { content });
  assert.equal(pinned.outcome, "invalid", "staging is not the public-good instance");
});

// The planted defects: each turns a valid signature into a refusal, and the holo is blocked.

test("defect: one flipped byte in the signature is invalid, and blocked", async () => {
  const flip = (bundle) => { bundle.dsseEnvelope.signatures[0].sig = kit.flipped(bundle.dsseEnvelope.signatures[0].sig, 20); };
  await blockedFor(kit.rewritten(keyedHolo, flip), "signature.dsse", { signing: { keys: [signerPem] } });
  await blockedFor(kit.rewritten(keyless, flip), "signature.dsse", withRoot);
  for (const bundle of [real.provenance, real.sbom]) {
    const changed = structuredClone(bundle);
    flip(changed);
    const judged = await verifyBundle(changed, { content: realContent });
    assert.deepEqual([judged.outcome, judged.code], ["invalid", "signature.dsse"]);
  }
});

test("defect: a subject digest that is not this holo's is invalid, and blocked", async () => {
  // prism-code's own: a statement about an object PaymentApproval does not hold.
  const mismatch = await openApp(await bytes("../fixtures/signed/PaymentApproval.mismatch.holo"), kernels, { signing: { keys: [signerPem] } });
  assert.deepEqual([mismatch.verdict, mismatch.facts.signature, mismatch.error], ["blocked", "invalid", "signature.subject"]);
  // A real keyless bundle carried by a holo it is not about.
  const carried = kit.withBundles(v5, [real.provenance]);
  const opened = await blockedFor(carried, "signature.subject");
  assert.deepEqual(codes(opened.signatures[0]), ["signature.subject"], "every other check of the real bundle holds");
  // A statement whose SHA-256 is not the object's, though its BLAKE3 names it.
  const statement = kit.statementOf(v6);
  statement.subject[0].digest.sha256 = "0".repeat(64);
  await blockedFor(kit.withBundles(v6, [kit.keylessBundle(statement, signer, tlog)]), "signature.subject", withRoot);
  const judged = await verifyBundle(real.provenance, { content: () => null });
  assert.deepEqual([judged.outcome, judged.code], ["invalid", "signature.subject"]);
});

test("defect: a certificate that does not chain to the pinned root is invalid, and blocked", async () => {
  // The same bundle, its log pinned, under a root whose certificate authority is another.
  const other = kit.trustRoot({ authorities: [kit.authority("another authority")], logs: [tlog] });
  const opened = await blockedFor(keyless, "signature.chain", { signing: { trustedRoot: other } });
  assert.deepEqual(codes(opened.signatures[0]), ["signature.chain"]);
  // A real bundle under the public-good root with Fulcio's authorities taken out and a test one put in.
  const root = structuredClone(pinnedTrustRoot().json);
  root.certificateAuthorities = kit.trustRoot({ authorities: [ca] }).certificateAuthorities;
  const judged = await verifyBundle(real.provenance, { content: realContent, root: readTrustRoot(root) });
  assert.deepEqual([judged.outcome, codes(judged)], ["invalid", ["signature.chain"]]);
  // A certificate that was not valid at the signed time: signed an hour after it expired.
  const late = kit.withBundles(v6, [kit.keylessBundle(kit.statementOf(v6), signer, tlog, { at: Date.now() + 3600_000 })]);
  await blockedFor(late, "signature.chain", withRoot);
});

test("defect: a tampered Rekor proof is invalid, and blocked", async () => {
  const proof = (bundle) => { const p = bundle.verificationMaterial.tlogEntries[0].inclusionProof; p.hashes[0] = kit.flipped(p.hashes[0], 5); };
  const opened = await blockedFor(kit.rewritten(keyless, proof), "signature.tlog", withRoot);
  assert.ok(codes(opened.signatures[0]).every((code) => code === "signature.tlog"));
  const promise = (bundle) => { const e = bundle.verificationMaterial.tlogEntries[0]; e.inclusionPromise.signedEntryTimestamp = kit.flipped(e.inclusionPromise.signedEntryTimestamp, 30); };
  await blockedFor(kit.rewritten(keyless, promise), "signature.tlog", withRoot);
  for (const plant of [proof, promise, (b) => { const e = b.verificationMaterial.tlogEntries[0]; e.integratedTime = String(Number(e.integratedTime) - 1); }]) {
    const changed = structuredClone(real.provenance);
    plant(changed);
    const judged = await verifyBundle(changed, { content: realContent });
    assert.deepEqual([judged.outcome, judged.code], ["invalid", "signature.tlog"]);
  }
});

// Every other refusal, by its code.

test("signature.key.unknown: a bundle that names a key no one gave", async () => {
  await blockedFor(keyedHolo, "signature.key.unknown");
  await blockedFor(keyedHolo, "signature.key.unknown", { signing: { keys: [strangerPem] } });
  await assert.rejects(verifyBundle(readAttestations(keyedHolo)[0].bundle, { keys: ["not a key"] }), { code: "signature.key" });
});

test("signature.bundle: a bundle that is not one DSSE signature over a statement with a key or certificate", async () => {
  const base = readAttestations(keyedHolo)[0].bundle;
  const blobs = (await import("../vendor/prism-code/src/archive.mjs")).parseArchive(keyedHolo).blobs;
  const keyedContent = (subject) => blobs.find((blob) => blob.label === `sha256:${subject.digest.sha256}`)?.content ?? null;
  assert.equal((await verifyBundle(base, { keys: [signerPem], content: keyedContent })).outcome, "valid");
  const cases = [
    (b) => { b.dsseEnvelope.signatures.push(b.dsseEnvelope.signatures[0]); },
    (b) => { delete b.verificationMaterial; },
    (b) => { delete b.verificationMaterial.publicKey; },
    (b) => { b.dsseEnvelope.payload = "not base64!"; },
    (b) => { b.dsseEnvelope.payload = Buffer.from("[1]").toString("base64"); },
    (b) => { b.verificationMaterial = { certificate: { rawBytes: Buffer.from("not a certificate").toString("base64") } }; },
  ];
  for (const plant of cases) {
    const bundle = structuredClone(base);
    plant(bundle);
    const judged = await verifyBundle(bundle, { keys: [signerPem], content: keyedContent });
    assert.deepEqual([judged.outcome, judged.code], ["invalid", "signature.bundle"], plant.toString());
  }
});

test("signature.time and signature.tlog.missing: a keyless bundle with no signed time, or no log entry", async () => {
  const noPromise = await openApp(kit.rewritten(keyless, (b) => { delete b.verificationMaterial.tlogEntries[0].inclusionPromise; }), kernels, withRoot);
  assert.deepEqual([noPromise.verdict, noPromise.error, codes(noPromise.signatures[0])], ["blocked", "signature.time", ["signature.time"]]);
  const noEntry = await openApp(kit.rewritten(keyless, (b) => { b.verificationMaterial.tlogEntries = []; }), kernels, withRoot);
  assert.deepEqual([noEntry.verdict, noEntry.error, codes(noEntry.signatures[0])], ["blocked", "signature.tlog.missing", ["signature.tlog.missing", "signature.time"]]);
});

test("signature.timestamp: an RFC 3161 timestamp that does not verify", async () => {
  const changed = structuredClone(real.sbom);
  const stamp = changed.verificationMaterial.timestampVerificationData.rfc3161Timestamps[0];
  stamp.signedTimestamp = kit.flipped(stamp.signedTimestamp, 600);
  const judged = await verifyBundle(changed, { content: realContent });
  assert.deepEqual([judged.outcome, judged.code], ["invalid", "signature.timestamp"]);
});

test("unjudged only where the verifier cannot run: no WebCrypto, an algorithm the engine lacks, a root that is no root", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const holo = kit.withBundles(v6, [kit.keyedBundle(kit.statementOf(v6), privateKey, publicKey)]);
  const keys = [publicKey.export({ type: "spki", format: "pem" })];
  const own = globalThis.crypto;
  const swap = (value) => Object.defineProperty(globalThis, "crypto", { value, configurable: true, writable: true });
  // An engine without Ed25519: importKey says NotSupportedError.
  const subtle = new Proxy(own.subtle, { get: (target, name) => (name === "importKey" ? (format, data, algorithm, ...rest) => (algorithm?.name === "Ed25519" ? Promise.reject(new DOMException("no Ed25519", "NotSupportedError")) : target.importKey(format, data, algorithm, ...rest)) : target[name].bind(target)) });
  try {
    swap({ subtle, getRandomValues: own.getRandomValues.bind(own) });
    const opened = await openApp(holo, kernels, { signing: { keys } });
    assert.deepEqual([opened.verdict, opened.facts.signature, opened.error, opened.signatures[0].code], ["blocked", "unjudged", "signature.unjudged", "signature.unavailable"]);
    swap({ getRandomValues: own.getRandomValues.bind(own) });
    const none = await verifyBundle(readAttestations(holo)[0].bundle, { keys, content: (s) => null });
    // A refusal that needs no cryptography still refuses: the subject is checked first, and here names nothing.
    assert.equal(none.outcome, "invalid");
    const judged = await judgeSignatures(readAttestations(holo), { blobs: (await import("../vendor/prism-code/src/archive.mjs")).parseArchive(holo).blobs, keys });
    assert.deepEqual([judged.fact, judged.bundles[0].code], ["unjudged", "signature.unavailable"]);
  } finally {
    swap(own);
  }
  // signature.trust: a trust root that is no Sigstore root judges no keyless bundle.
  const opened = await openApp(keyless, kernels, { signing: { trustedRoot: { mediaType: "text/plain" } } });
  assert.deepEqual([opened.verdict, opened.facts.signature, opened.error, opened.signatures[0].code], ["blocked", "unjudged", "signature.unjudged", "signature.trust"]);
});

test("one bundle refused among good ones makes the fact invalid; unsigned records are not signatures", async () => {
  const good = kit.keylessBundle(kit.statementOf(v6), signer, tlog);
  const bad = structuredClone(good);
  bad.dsseEnvelope.signatures[0].sig = kit.flipped(bad.dsseEnvelope.signatures[0].sig);
  const opened = await openApp(kit.withBundles(v6, [good, bad]), kernels, withRoot);
  assert.deepEqual([opened.facts.signature, opened.signatures.map((s) => s.outcome)], ["invalid", ["valid", "invalid"]]);
  // The proof record's statement carries no signature bytes (prismpm#853): no signature to judge.
  const proof = await openApp(await bytes("../fixtures/template.proof.holo"), kernels);
  assert.deepEqual([proof.attestations, proof.signatures, proof.facts.signature], [1, [], "absent"]);
});

test("every refusal code is named, and each has a test above", () => {
  assert.deepEqual(Object.keys(CODES).sort(), ["signature.bundle", "signature.chain", "signature.dsse", "signature.key.unknown", "signature.subject", "signature.time", "signature.timestamp", "signature.tlog", "signature.tlog.missing", "signature.trust", "signature.unavailable"]);
});
