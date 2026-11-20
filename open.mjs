// Opening an app. The body gathers four facts about a holo's bytes; the
// launch verdict kernel decides from them; the app is handed out only when
// the kernel answers "verified" (guarantees 14 to 16). Fetching by hash asks
// the admission kernel what to do with each response (guarantees 10 to 13).
import { loadArchive } from "./vendor/prism-code/src/index.mjs";
import { blake3Hex } from "./vendor/prism-code/src/blake3.mjs";
import { sha256 } from "./kernel.mjs";

/**
 * The four facts, read from the bytes. A holo whose bytes fail any integrity
 * check is never run, so its vectors are "skipped", not replayed.
 */
export async function inspect(bytes) {
  let app = null;
  try {
    app = await loadArchive(bytes, { capabilities: null, capabilitySet: undefined, allowUnverified: true });
  } catch (error) {
    // Bytes that do not even parse as a holo: nothing about them holds.
    return { facts: { seal: "broken", members: "differ", provenance: "inconsistent", vectors: "skipped" }, app: null, replay: null, error: error?.code ?? error?.message ?? String(error) };
  }
  const checked = app.archive.verification;
  const sealed = (checked.seal ?? checked.footer) === true;
  const facts = {
    seal: sealed ? "intact" : "broken",
    members: checked.labels === true ? "match" : "differ",
    provenance: app.identities.consistent === true ? "consistent" : "inconsistent",
    vectors: "skipped",
  };
  let replay = null;
  if (facts.seal === "intact" && facts.members === "match" && facts.provenance === "consistent") {
    try {
      const result = await app.acceptance();
      replay = { total: result.total, passed: result.passed };
      // No vectors is no evidence: an app that shows nothing is not shown as verified.
      facts.vectors = result.total > 0 && result.failed.length === 0 ? "passed" : result.total > 0 ? "failed" : "skipped";
    } catch {
      facts.vectors = "failed";
    }
  }
  return { facts, app, replay, error: null };
}

/**
 * Open a holo from bytes. Returns the facts, the kernel's verdict and, only
 * when the verdict is "verified", a handle that answers requests.
 */
export async function openApp(bytes, kernels, { inspector = inspect } = {}) {
  const { facts, app, replay, error } = await inspector(bytes);
  const verdict = await kernels.launchVerdict.decide(`${facts.seal} ${facts.members} ${facts.provenance} ${facts.vectors}`);
  const run = verdict === "verified" && app !== null;
  return Object.freeze({
    facts, verdict, replay, error,
    // What the bytes are, whether or not they run: the archive's own fingerprint and format.
    fingerprint: app?.identities?.archiveFingerprint ?? null,
    format: app?.archive?.format ?? app?.archive?.version ?? null,
    world: app?.world?.contract ?? null,
    name: run ? app.name : null,
    vectors: run ? app.vectors : [],
    // The app's own View, a small site carried in the holo; handed out only with the app.
    view: run ? app.view ?? null : null,
    dispatch: run ? (request) => app.dispatch(request) : null,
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
