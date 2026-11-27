// A3 in real browsers: the signatures a holo carries are judged in the page, with WebCrypto, against the pinned
// trust root, and the launch verdict kernel decides. The same inputs as test/signatures.test.mjs: prism-code's
// key-signed holos, a holo signed here with Ed25519, a holo signed keyless under a test authority and log, real
// keyless bundles from Sigstore's public-good instance, and the planted defects. Playwright is taken from the
// global install (PLAYWRIGHT_MODULE overrides where); BROWSERS chooses the engines.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import * as kit from "./signing-kit.mjs";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json", ".wasm": "application/wasm" };
const file = async (path) => new Uint8Array(await readFile(join(root, path)));
const enc = new TextEncoder();

// The inputs, made in Node and served at /kit/<name>.
const v6 = await file("fixtures/Calculator.v6.holo");
const v5 = await file("fixtures/Calculator.v5.holo");
const keyed = await file("fixtures/signed/Calculator.signed.holo");
const provenance = JSON.parse(new TextDecoder().decode(await file("fixtures/sigstore/adapter-compose-provenance.sigstore.json")));
const ca = kit.authority();
const tlog = kit.log();
const signer = kit.leaf(ca);
const keyless = kit.withBundles(v6, [kit.keylessBundle(kit.statementOf(v6), signer, tlog)]);
const ed = generateKeyPairSync("ed25519");
const flipSig = (b) => { b.dsseEnvelope.signatures[0].sig = kit.flipped(b.dsseEnvelope.signatures[0].sig, 20); };
const flipProof = (b) => { const p = b.verificationMaterial.tlogEntries[0].inclusionProof; p.hashes[0] = kit.flipped(p.hashes[0], 5); };
const kitFiles = new Map(Object.entries({
  "keyed.holo": keyed,
  "keyed-flipped.holo": kit.rewritten(keyed, flipSig),
  "mismatch.holo": await file("fixtures/signed/PaymentApproval.mismatch.holo"),
  "ed25519.holo": kit.withBundles(v6, [kit.keyedBundle(kit.statementOf(v6), ed.privateKey, ed.publicKey)]),
  "ed25519.pem": enc.encode(ed.publicKey.export({ type: "spki", format: "pem" })),
  "keyless.holo": keyless,
  "keyless-flipped.holo": kit.rewritten(keyless, flipSig),
  "keyless-proof.holo": kit.rewritten(keyless, flipProof),
  "carried.holo": kit.withBundles(v5, [provenance]),
  "root.json": enc.encode(JSON.stringify(kit.trustRoot({ authorities: [ca], logs: [tlog] }))),
  "other-root.json": enc.encode(JSON.stringify(kit.trustRoot({ authorities: [kit.authority("another authority")], logs: [tlog] }))),
}));

const server = createServer(async (request, response) => {
  try {
    const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    if (path === "/kit/page.html") return response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><meta charset=utf-8><title>signatures</title>");
    if (path.startsWith("/kit/") && kitFiles.has(path.slice(5))) return response.writeHead(200).end(kitFiles.get(path.slice(5)));
    const target = resolve(root, `.${path}`);
    if (!target.startsWith(root.endsWith(sep) ? root : root + sep)) return response.writeHead(404).end();
    const body = await readFile(target);
    response.writeHead(200, { "content-type": types[extname(target)] ?? "application/octet-stream" }).end(body);
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
test.after(() => server.close());

// Everything is judged in the page: the kernel is opened from its pin, each holo is opened by open.mjs.
async function judgeInPage(page) {
  return page.evaluate(async () => {
    const { openKernels } = await import("/kernel.mjs");
    const { openApp } = await import("/open.mjs");
    const { verifyBundle } = await import("/signatures.mjs");
    const bytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
    const text = async (path) => (await fetch(path)).text();
    const pin = await (await fetch("/kernels/kernel.json")).json();
    const kernels = await openKernels({ holoBytes: await bytes(`/${pin.holo}`), pin: pin.blake3, sha256: pin.sha256, vectors: pin.vectors });
    const signerKey = await text("/fixtures/signed/signer.pub.pem");
    const testRoot = await text("/kit/root.json");
    const open = async (path, signing = {}) => {
      // The vectors are replayed on the page's thread: the replay worker is the library bundle's, not built for this test.
      const o = await openApp(await bytes(path), kernels, { signing, replayer: null });
      return { verdict: o.verdict, signature: o.facts.signature, error: o.error, runs: typeof o.dispatch === "function", signers: o.signatures.map((s) => s.signer), codes: o.signatures.map((s) => s.code) };
    };
    const out = {
      crypto: typeof crypto?.subtle?.verify,
      // Whether this engine has Ed25519 at all (Playwright's WebKit on Windows does not).
      ed25519Engine: await crypto.subtle.importKey("raw", new Uint8Array(32).fill(1), { name: "Ed25519" }, false, ["verify"]).then(() => true, (e) => e.name !== "NotSupportedError"),
      keyed: await open("/kit/keyed.holo", { keys: [signerKey] }),
      keyedNoKey: await open("/kit/keyed.holo"),
      keyedFlipped: await open("/kit/keyed-flipped.holo", { keys: [signerKey] }),
      mismatch: await open("/kit/mismatch.holo", { keys: [signerKey] }),
      ed25519: await open("/kit/ed25519.holo", { keys: [await text("/kit/ed25519.pem")] }),
      keyless: await open("/kit/keyless.holo", { trustedRoot: testRoot }),
      keylessPinned: await open("/kit/keyless.holo"),
      keylessOtherCa: await open("/kit/keyless.holo", { trustedRoot: await text("/kit/other-root.json") }),
      keylessFlipped: await open("/kit/keyless-flipped.holo", { trustedRoot: testRoot }),
      keylessProof: await open("/kit/keyless-proof.holo", { trustedRoot: testRoot }),
      carried: await open("/kit/carried.holo"),
      plain: await open("/fixtures/Calculator.v6.holo"),
      real: {},
    };
    // The real public-good bundles, under the pinned root.
    const subjects = [await bytes("/fixtures/sigstore/adapter-compose-image-index.json"), await bytes("/fixtures/sigstore/adapter-compose-linux-amd64.sbom-manifest.json")];
    const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
    const digests = await Promise.all(subjects.map(hex));
    const content = (subject) => subjects[digests.indexOf(subject.digest?.sha256)] ?? null;
    const flip = (t, at) => { const b = Uint8Array.from(atob(t), (c) => c.charCodeAt(0)); b[at] ^= 1; return btoa(String.fromCharCode(...b)); };
    for (const name of ["adapter-compose-provenance", "adapter-compose-linux-amd64.sbom"]) {
      const bundle = await (await fetch(`/fixtures/sigstore/${name}.sigstore.json`)).json();
      const sig = structuredClone(bundle);
      sig.dsseEnvelope.signatures[0].sig = flip(sig.dsseEnvelope.signatures[0].sig, 20);
      const proof = structuredClone(bundle);
      proof.verificationMaterial.tlogEntries[0].inclusionProof.hashes[0] = flip(proof.verificationMaterial.tlogEntries[0].inclusionProof.hashes[0], 5);
      const judge = async (b) => { const j = await verifyBundle(b, { content }); return [j.outcome, j.code, j.signer?.identity ?? null, j.time]; };
      out.real[name] = { good: await judge(bundle), sig: await judge(sig), proof: await judge(proof) };
    }
    // A real Rekor v2 bundle (staging): an Ed25519-signed checkpoint and an RFC 3161 time, under the staging root.
    {
      const dir = "/fixtures/sigstore/rekor2-dsse-happy-path/";
      const { readTrustRoot } = await import("/signatures.mjs");
      const staging = readTrustRoot(await text(dir + "trusted_root.json"));
      const subject = await bytes(dir + "a.txt");
      const want = await hex(subject);
      const bundle = await (await fetch(dir + "bundle.sigstore.json")).json();
      const judged = await verifyBundle(bundle, { content: (s) => (s.digest?.sha256 === want ? subject : null), root: staging });
      out.rekor2 = [judged.outcome, judged.code];
    }
    return out;
  });
}

const RELEASE = "https://github.com/UOR-Foundation/PrismPM/.github/workflows/release.yml@refs/heads/release/v0.4";
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: a holo's signatures are judged in the page, and every planted defect is blocked`, async () => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${url}kit/page.html`);
      const out = await judgeInPage(page);
      const row = (o) => [o.verdict, o.signature, o.error, o.runs];
      assert.equal(out.crypto, "function");
      // Signed with a key, and keyless: verified, and who signed is recorded.
      assert.deepEqual(row(out.keyed), ["verified", "valid", null, true]);
      assert.equal(out.keyed.signers[0].keyId, "976acb5956ded30ee787ea0bf994f12cddbbff7b794ce141a54af859ec52cc31");
      // Ed25519 where the engine has it; where it does not, the signature cannot be judged here, and that blocks too.
      if (out.ed25519Engine) assert.deepEqual(row(out.ed25519), ["verified", "valid", null, true]);
      else assert.deepEqual([...row(out.ed25519), out.ed25519.codes], ["blocked", "unjudged", "signature.unjudged", false, ["signature.unavailable"]]);
      assert.deepEqual(row(out.keyless), ["verified", "valid", null, true]);
      assert.deepEqual([out.keyless.signers[0].identity, out.keyless.signers[0].issuer], [signer.identity, signer.issuer]);
      assert.deepEqual(row(out.plain), ["verified", "absent", null, true]);
      // The planted defects, and a key no one gave.
      assert.deepEqual(row(out.keyedFlipped), ["blocked", "invalid", "signature.dsse", false]);
      assert.deepEqual(row(out.keylessFlipped), ["blocked", "invalid", "signature.dsse", false]);
      assert.deepEqual(row(out.mismatch), ["blocked", "invalid", "signature.subject", false]);
      assert.deepEqual(row(out.carried), ["blocked", "invalid", "signature.subject", false]);
      assert.deepEqual(row(out.keylessOtherCa), ["blocked", "invalid", "signature.chain", false]);
      assert.deepEqual(row(out.keylessProof), ["blocked", "invalid", "signature.tlog", false]);
      assert.deepEqual(row(out.keylessPinned).slice(0, 2), ["blocked", "invalid"]);
      assert.deepEqual(row(out.keyedNoKey), ["blocked", "invalid", "signature.key.unknown", false]);
      // Real keyless bundles from the public-good instance: by SET time, and by RFC 3161 time.
      assert.deepEqual(out.real["adapter-compose-provenance"].good, ["valid", null, RELEASE, "2026-11-10T18:51:07.000Z"]);
      assert.deepEqual(out.real["adapter-compose-linux-amd64.sbom"].good, ["valid", null, RELEASE, "2026-11-10T18:51:25.000Z"]);
      for (const judged of Object.values(out.real)) {
        assert.deepEqual(judged.sig.slice(0, 2), ["invalid", "signature.dsse"]);
        assert.deepEqual(judged.proof.slice(0, 2), ["invalid", "signature.tlog"]);
      }
      // Rekor v2 signs checkpoints with Ed25519: judged where the engine has it, unjudged where it does not.
      assert.deepEqual(out.rekor2, out.ed25519Engine ? ["valid", null] : ["unjudged", "signature.unavailable"]);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
}
