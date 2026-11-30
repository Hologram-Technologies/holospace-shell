// Opening an app. The body gathers five facts about a holo's bytes; the
// launch verdict kernel decides from them; the app is handed out only when
// the kernel answers "verified" (guarantees 14 to 16). Fetching by hash asks
// the admission kernel what to do with each response (guarantees 10 to 13).
import { loadArchive } from "./vendor/prism-code/src/index.mjs";
import { replayInWorker } from "./hologram.mjs";
import { blake3Hex } from "./hash.mjs";
import { sha256 } from "./kernel.mjs";
import { judgeSignatures } from "./signatures.mjs";

/**
 * What kind of archive the bytes are, from their first bytes alone:
 *   prism-v4   a Prism holo, format 4 ("HOLO"): a BLAKE3 footer over its sections
 *   prism-v5   a Prism holo, format 5 ("UORC"): sealed by a SHA-256 chain
 *   prism-v6   a Prism holo, format 6 ("UORC", profile 2): sealed and named by BLAKE3 (ADR-018)
 *   hologram   a Hologram archive that is not a Prism app, such as a "holo-game":
 *              a JSON record that carries a ROM. It has no guest, vectors or View
 *              for this shell to verify, so it is never opened here.
 *   unknown    anything else
 * The kind decides nothing: the launch verdict is asked for every one of them.
 */
export function kindOf(bytes) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 64));
  if (head.startsWith("HOLO")) return "prism-v4";
  // UORC, container format 2, then the profile: 1 is holo v5, 2 is holo v6.
  if (head.startsWith("UORC")) return bytes[4] === 2 && bytes[5] === 2 ? "prism-v6" : "prism-v5";
  if (/^\s*\{\s*"format"\s*:\s*"holo-/.test(head)) return "hologram";
  return "unknown";
}

/**
 * The five facts, read from the bytes. A holo whose bytes fail any integrity
 * check is never run, so its vectors are "skipped", not replayed.
 *
 * The signature fact is about the signed statements a holo may carry about its
 * build, each a Sigstore bundle, judged here (signatures.mjs): "absent" when it
 * carries none, "valid" when every one verifies, "invalid" when any one is
 * refused or cannot be read, and "unjudged" only when the verifier cannot run
 * here (no WebCrypto, an algorithm this engine lacks, a trust root that is not
 * the pinned one). The kernel blocks every answer but "absent" and "valid".
 * `signing` is what the verifier is given: `keys`, the public keys trusted for a
 * bundle that names a key, and `trustedRoot`, a Sigstore trust root to use instead
 * of the pinned one. Who signed each bundle is in `signatures`, as data.
 *
 * `replayer(bytes)` runs the vectors and gives { total, passed, failed } (`failed` a count, or a list of the failed
 * vectors or their indices, which `failedVectors` then gives). In a
 * browser it is a worker that is ended afterwards (hologram.mjs, replayInWorker), so the instances every vector
 * makes are given back at once and never pile up on this thread; elsewhere they run here, on the app just read.
 */
export const defaultReplayer = () => (typeof Worker === "function" ? replayInWorker : null);
export async function inspect(bytes, { receipt = null, replayer = defaultReplayer(), signing = {} } = {}) {
  let app = null;
  try {
    app = await loadArchive(bytes, { capabilities: null, capabilitySet: undefined, allowUnverified: true });
  } catch (error) {
    // Bytes that do not even parse as a holo: nothing about them holds.
    return { facts: { seal: "broken", members: "differ", provenance: "inconsistent", vectors: "skipped", signature: "unjudged" }, app: null, replay: null, attestations: 0, signatures: [], error: error?.code ?? error?.message ?? String(error) };
  }
  const checked = app.archive.verification;
  const sealed = (checked.seal ?? checked.footer) === true;
  const facts = {
    seal: sealed ? "intact" : "broken",
    members: checked.labels === true ? "match" : "differ",
    provenance: app.identities.consistent === true ? "consistent" : "inconsistent",
    vectors: "skipped",
    signature: "unjudged",
  };
  let attestations = 0;
  let signatures = [];
  let statements = null;
  try {
    statements = app.attestations ? app.attestations() : [];
    attestations = statements.length;
  } catch (error) {
    // A bundle line that cannot be read is a statement that does not hold.
    facts.signature = "invalid";
    signatures = [{ index: null, predicateType: null, outcome: "invalid", code: "signature.bundle", problems: [{ code: "signature.bundle", message: error?.message ?? String(error) }], signer: null, time: null }];
  }
  if (statements !== null) {
    // A statement with no signature bytes signs nothing. A build since the proof record (prismpm#853)
    // carries one such: its kernel-proof record, whose claim only re-proving judges, never a signature.
    const signed = statements.filter((statement) => (statement.envelope?.signatures ?? []).some((entry) => typeof entry?.sig === "string" && entry.sig !== ""));
    const judged = await judgeSignatures(signed, { blobs: app.archive?.blobs ?? [], keys: signing.keys ?? [], trustedRoot: signing.trustedRoot ?? null });
    facts.signature = judged.fact;
    signatures = judged.bundles;
  }
  let replay = null;
  let failedVectors = null;
  // A verdict receipt (receipt.mjs) stands in for the replay, and only when every fact read from these bytes
  // just now is the one it records: the bytes are the ones it was written for, read the same way. It may be
  // a promise, read while the bytes were being read.
  receipt = await Promise.resolve(receipt).catch(() => null);
  const answered = receipt !== null && receipt !== undefined && receipt.facts?.vectors === "passed" && ["seal", "members", "provenance", "signature"].every((name) => receipt.facts[name] === facts[name]);
  if (answered && facts.seal === "intact" && facts.members === "match" && facts.provenance === "consistent") {
    facts.vectors = "passed";
    replay = { total: receipt.replay.total, passed: receipt.replay.passed };
  } else if (facts.seal === "intact" && facts.members === "match" && facts.provenance === "consistent") {
    try {
      // A worker that cannot be started here (engine.setup) is no verdict on the app: it is replayed on this thread.
      const result = replayer ? await replayer(bytes).catch((error) => (error?.code === "engine.setup" ? app.acceptance() : Promise.reject(error))) : await app.acceptance();
      const failed = Array.isArray(result.failed) ? result.failed.length : result.failed;
      replay = { total: result.total, passed: result.passed };
      // Which vectors failed, by their index in the model, when the replay says (a list); a count says only how many.
      if (Array.isArray(result.failed)) failedVectors = result.failed.map((f) => (typeof f === "object" && f !== null ? f.index : f)).filter((i) => Number.isSafeInteger(i));
      // No vectors is no evidence: an app that shows nothing is not shown as verified.
      facts.vectors = result.total > 0 && failed === 0 ? "passed" : result.total > 0 ? "failed" : "skipped";
    } catch {
      facts.vectors = "failed";
    }
  }
  // Whether the replay was skipped for a receipt: "used", or null when the vectors were replayed (or could not run).
  return { facts, app, replay, failedVectors, attestations, signatures, error: null, receipt: answered && facts.seal === "intact" && facts.members === "match" && facts.provenance === "consistent" ? "used" : null };
}

/**
 * Open a holo from bytes. Returns the facts, the kernel's verdict and, only
 * when the verdict is "verified", a handle that answers requests.
 */
export async function openApp(bytes, kernels, { inspector = inspect, receipt = null, replayer = defaultReplayer(), signing = {} } = {}) {
  const { facts, app, replay, failedVectors = null, attestations = 0, signatures = [], error, receipt: used = null } = await inspector(bytes, { receipt, replayer, signing });
  const kind = kindOf(bytes);
  const verdict = await kernels.launchVerdict.decide(`${facts.seal} ${facts.members} ${facts.provenance} ${facts.vectors} ${facts.signature}`);
  // A stateful app keeps state across steps. It is handed out as `open`, which begins a session, and
  // never as `dispatch`: a lone request has no meaning for it.
  const stateful = app?.world?.session === true;
  const run = verdict === "verified" && app !== null;
  return Object.freeze({
    facts, verdict, replay, kind, stateful,
    // The indices of the acceptance vectors that failed, when the replay said which (diagnostics.mjs places them).
    failedVectors,
    // What the vectors fact rests on: "vectors" replayed just now, "receipt" a verdict receipt for these bytes (receipt.mjs), null when they were not run.
    replayedFrom: used === "used" ? "receipt" : replay === null ? null : "vectors",
    // Why nothing runs, when the verdict alone does not say: a Hologram archive, a signed statement refused (its code,
    // signatures.mjs), or a signature that could not be judged here.
    error: kind === "hologram" ? "format.hologram" : error ?? (verdict !== "verified" && facts.vectors === "passed" ? signatureError(facts.signature, signatures) : null),
    // Statements the holo carries about how it was built, signed or not, and what each signed one was judged:
    // { index, predicateType, outcome, code, problems, signer, time }. The signer is data; nothing here requires one.
    attestations,
    signatures,
    // What the bytes are, whether or not they run: the archive's own fingerprint and format.
    fingerprint: app?.identities?.archiveFingerprint ?? null,
    // The label of the app's guest, as the archive's own record names it: what a container is made of.
    guest: app?.identities?.guestKappa ?? null,
    format: app?.archive?.format ?? app?.archive?.version ?? null,
    world: app?.world?.contract ?? null,
    build: buildOf(app?.provenance?.model ?? null),
    name: run ? app.name : null,
    vectors: run ? app.vectors : [],
    // A stateful app's acceptance: ordered sessions of steps, each a request and its responses.
    sessions: run && stateful ? app.sessions : [],
    // The app's own View, a small site carried in the holo; handed out only with the app. A View asks
    // one request and reads one answer, which is not how a session is used, so a stateful app has none here.
    view: run && !stateful ? app.view ?? null : null,
    dispatch: run && !stateful ? (request) => app.dispatch(request) : null,
    open: run && stateful ? () => app.open() : null,
  });
}

/** The code that says why a signature fact blocks: the first refused bundle's, or signature.unjudged. */
function signatureError(fact, signatures) {
  if (fact === "invalid") return signatures.find((s) => s.outcome === "invalid")?.code ?? "signature.bundle";
  return fact === "unjudged" ? "signature.unjudged" : null;
}

/**
 * How a holo says it was built, from its provenance record. The launch verdict checks that this record
 * agrees with the manifest; nothing here checks that the build happened as stated.
 *   route   "sdk": the Prism SDK image, Lean's export compiled to the guest by Rust
 *           "evaluator": prism-code in a browser or Node, the model's program run by one pinned evaluator guest
 *           "unknown": a record that names neither
 */
export function buildOf(provenance) {
  if (provenance === null || typeof provenance !== "object") return null;
  const text = (value) => (typeof value === "string" && value.length <= 200 ? value : null);
  const builder = text(provenance.builder?.name);
  const route = builder !== null && builder.startsWith("prism-code/evaluator-guest/") ? "evaluator" : text(provenance.cargo_crate_sha256) !== null ? "sdk" : "unknown";
  return Object.freeze({
    route,
    builder: builder ?? (route === "sdk" ? "prismpm" : null),
    schema: text(provenance.schema),
    model: text(provenance.model_id) ?? text(provenance.builder?.model),
    lexlean: text(provenance.lexlean_commit),
    // The record names Lean's own manifest only when Lean elaborated the model during the build.
    lean: text(provenance.lean_manifest_sha256) !== null,
  });
}

/** `blake3:<hex>` or `sha256:<hex>` of the bytes, by the axis the name uses. */
export async function nameOf(bytes, axis) {
  return axis === "blake3" ? `blake3:${blake3Hex(bytes)}` : sha256(bytes);
}

/**
 * Fetch bytes by name from a list of sources. Each response is hashed and the
 * admission kernel says what happens to it: accept, rekey, retry or reject.
 * Returns { bytes, key, checked } or throws; bytes that do not re-derive to
 * the requested name are never returned.
 */
export async function fetchByName(name, sources, kernels, { stage = "import", fetchBytes } = {}) {
  const axis = name.startsWith("blake3:") ? "blake3" : name.startsWith("sha256:") ? "sha256" : null;
  if (axis === null) throw Object.assign(new Error(`${name} is not a blake3: or sha256: name`), { code: "admission.name" });
  const trail = [];
  for (let i = 0; i < sources.length; i++) {
    let bytes;
    try {
      bytes = await fetchBytes(sources[i]);
    } catch (error) {
      trail.push({ source: sources[i], answer: "unreachable" });
      continue;
    }
    const label = (await nameOf(bytes, axis)) === name ? "matches" : "differs";
    const answer = await kernels.admission.decide(`${label} ${axis} ${stage} ${i + 1 < sources.length ? "more" : "none"}`);
    trail.push({ source: sources[i], answer });
    if (answer === "accept") return { bytes, key: name, checked: null, trail };
    if (answer === "rekey") return { bytes, key: await nameOf(bytes, "blake3"), checked: name, trail };
    if (answer === "retry") continue;
    throw Object.assign(new Error(`${name}: the bytes received were rejected`), { code: "admission.rejected", trail });
  }
  throw Object.assign(new Error(`${name}: no source gave it`), { code: "admission.unavailable", trail });
}
