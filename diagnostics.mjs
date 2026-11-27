// Where in a model's source a judgement failed. A diagnostic is typed data, the shape Prism IDE marks in its editor:
//
//   { code, message, severity, source: { path, start: { line, column }, end: { line, column } } | null }
//
// `path` is the file's path in the holo's sources object (as LexLean names it: src/Contract.lex.tex). Lines and
// columns count from 1, and columns count Unicode scalar values, as LexLean's own spans do (SPEC §20.1); `end` is
// just past the last character, so a span on one line covers end.column - start.column characters. That is LexLean's
// `primary` (line_start, column_start, line_end, column_end) and Monaco's marker range, renamed.
//
// Every location is read from what the holo carries, and from nothing else: its semantic snapshot says which module
// states a theorem and which file of its sources that module is (with the file's SHA-256), and its sources hold the
// text. A file that is not those bytes, a theorem stated in no file or in more than one place, a vector whose bytes
// are written in no file: each is `source: null`. A span is never made up.
//
// Nothing here decides anything: a diagnostic says where a judgement already made applies.
import { parseArchive, readSources, resolveArchive } from "./vendor/prism-code/src/archive.mjs";
import { sha256HexSync } from "./vendor/prism-code/src/sha256.mjs";

export const SEVERITIES = Object.freeze(["error", "warning", "info"]);

const dec = new TextDecoder("utf-8", { fatal: true });
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const pointOk = (p) => p !== null && typeof p === "object" && positive(p.line) && positive(p.column);

/** A span, checked: `{ path, start, end }` with `end` not before `start`; anything else is null. */
export function spanOf(source) {
  if (source === null || typeof source !== "object" || typeof source.path !== "string" || source.path === "") return null;
  const { start, end } = source;
  if (!pointOk(start) || !pointOk(end)) return null;
  if (end.line < start.line || (end.line === start.line && end.column < start.column)) return null;
  return Object.freeze({ path: source.path, start: Object.freeze({ line: start.line, column: start.column }), end: Object.freeze({ line: end.line, column: end.column }) });
}

/** One diagnostic, frozen. `source` that is not a span is null: an unplaced diagnostic, never a guessed place. */
export function diagnostic({ code, message, severity = "error", source = null }) {
  return Object.freeze({
    code: typeof code === "string" && code !== "" ? code : "error",
    message: String(message ?? ""),
    severity: SEVERITIES.includes(severity) ? severity : "error",
    source: spanOf(source),
  });
}

/** A diagnostic as LexLean writes one (its `primary`), in this shape: what the IDE already shows, read back. */
export function fromLexlean(d) {
  const p = d?.primary;
  return diagnostic({
    code: d?.code, message: d?.message, severity: d?.severity,
    source: p ? { path: p.path, start: { line: p.line_start, column: p.column_start }, end: { line: p.line_end, column: p.column_end } } : null,
  });
}

// ── positions ───────────────────────────────────────────────────────────────────────────────────────────────────

/** The 1-based line and column of a UTF-16 index of `text`, the column in Unicode scalar values. */
function pointAt(text, index) {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line += 1;
  return { line, column: [...text.slice(lineStart, index)].length + 1 };
}

const spanIn = (path, text, from, to) => ({ path, start: pointAt(text, from), end: pointAt(text, to) });

/** A half-open UTF-8 byte range of `bytes` as a span, or null when it is not a range of whole characters of them. */
function byteSpan(path, bytes, start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > bytes.length) return null;
  try {
    const text = dec.decode(bytes);
    const from = dec.decode(bytes.subarray(0, start)).length;
    const to = from + dec.decode(bytes.subarray(start, end)).length;
    return spanIn(path, text, from, to);
  } catch {
    return null; // the range cuts a character: it is not a place in this text
  }
}

// ── what the holo carries ───────────────────────────────────────────────────────────────────────────────────────

/** The parts of a holo a location is read from: `{ snapshot, files, model }`, each null when it is not there. */
export function carried(holoBytes) {
  let parsed;
  try { parsed = parseArchive(holoBytes); } catch { return { snapshot: null, files: null, model: null }; }
  const body = (role) => parsed.sections?.find((section) => section.kind === role)?.body ?? null;
  let snapshot = null;
  let files = null;
  let model = null;
  try { const bytes = body("snapshot"); snapshot = bytes ? JSON.parse(dec.decode(bytes)) : null; } catch { snapshot = null; }
  try { const bytes = body("sources"); files = bytes ? new Map(readSources(bytes).map((file) => [file.path, file.bytes])) : null; } catch { files = null; }
  try { model = resolveArchive(parsed).modelDocument ?? null; } catch { model = null; }
  return { snapshot, files, model };
}

/**
 * The model's source files, in module order: `[{ path, bytes }]`, only those whose bytes are the SHA-256 the snapshot
 * gives them. A file the snapshot names with other bytes is left out: a place in it would be a place in other text.
 */
function moduleFiles({ snapshot, files }) {
  if (!snapshot || !files || !Array.isArray(snapshot.modules)) return [];
  const out = [];
  for (const module of snapshot.modules) {
    const path = module?.source?.path;
    const bytes = typeof path === "string" ? files.get(path) : undefined;
    if (!bytes || out.some((file) => file.path === path)) continue;
    if (typeof module.source.sha256 === "string" && sha256HexSync(bytes) !== module.source.sha256) continue;
    out.push({ path, bytes, module });
  }
  return out;
}

// ── a theorem's statement ───────────────────────────────────────────────────────────────────────────────────────

/**
 * The members of the `{ … }` that opens at `open` in a LexLean semantic module: `{ end, members: [{ key, from, to }] }`,
 * `from`..`to` the member's value with the space around it trimmed, `end` the index of the closing brace. Strings
 * are skipped whole. Null when the braces do not close.
 */
function block(text, open) {
  const members = [];
  let depth = 0;
  let start = open + 1;
  const member = (from, to) => {
    const piece = text.slice(from, to);
    const head = /^\s*([A-Za-z_][\w]*)\s*:/.exec(piece);
    if (!head) return;
    let a = from + head[0].length;
    let b = to;
    while (a < b && /\s/.test(text[a])) a += 1;
    while (b > a && /\s/.test(text[b - 1])) b -= 1;
    members.push({ key: head[1], from: a, to: b });
  };
  for (let i = open + 1; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) if (text[i] === "\\") i += 1;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") depth += 1;
    else if (c === "]" || c === ")") depth -= 1;
    else if (c === "}") {
      if (depth === 0) { member(start, i); return { end: i, members }; }
      depth -= 1;
    } else if (c === "," && depth === 0) { member(start, i); start = i + 1; }
  }
  return null;
}

/**
 * Where `text` states the theorem `name` as a semantic module does (`theorem{ name: …, statement: …, … }`): its
 * statement's value, or the whole declaration when it has no `statement` member. Null unless exactly one theorem of
 * that name is found.
 */
function coreTheorem(text, name) {
  const found = [];
  const pattern = /(^|[^\w.])theorem\s*\{/g;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const at = match.index + match[1].length;
    const opened = block(text, match.index + match[0].length - 1);
    if (!opened) continue;
    const named = opened.members.find((m) => m.key === "name");
    if (!named || text.slice(named.from, named.to) !== name) continue;
    const statement = opened.members.find((m) => m.key === "statement");
    found.push(statement ? { from: statement.from, to: statement.to } : { from: at, to: opened.end + 1 });
  }
  return found.length === 1 ? found[0] : null;
}

/**
 * The theorems a snapshot states, by the name Lean's kernel answers with (the module's Lean module, then the
 * declaration's Lean name): `Map(name → { module, declaration })`.
 */
function theoremsOf(snapshot) {
  const named = new Map();
  for (const module of snapshot?.modules ?? []) {
    for (const declaration of module?.declarations ?? []) {
      if (declaration?.kind !== "theorem" || typeof declaration.lean_name !== "string" || typeof module.lean_module !== "string") continue;
      named.set(`${module.lean_module}.${declaration.lean_name}`, { module, declaration });
    }
  }
  return named;
}

/**
 * Where the model states the theorem Lean's kernel calls `name`, from the holo's own parts (`carried`), or null.
 * A declaration the snapshot gives an origin (LexLean's byte ranges into its module's file) is placed at its
 * statement sentence; one written in a semantic module, which LexLean gives none, is found in the file the snapshot
 * names for its module, at its `statement`.
 */
export function theoremSource(parts, name) {
  const stated = theoremsOf(parts.snapshot).get(name);
  if (!stated) return null;
  const file = moduleFiles(parts).find((f) => f.module === stated.module);
  if (!file) return null;
  const origin = stated.declaration.origin;
  const range = origin?.sentence ?? origin?.whole ?? null;
  if (range) return byteSpan(file.path, file.bytes, range.start, range.end);
  let text;
  try { text = dec.decode(file.bytes); } catch { return null; }
  const found = coreTheorem(text, stated.declaration.lean_name);
  return found ? spanIn(file.path, text, found.from, found.to) : null;
}

// ── an acceptance vector's row ──────────────────────────────────────────────────────────────────────────────────

const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const vectorBytes = (v) => (Array.isArray(v) && v.every((b) => Number.isInteger(b) && b >= 0 && b < 256) ? Uint8Array.from(v) : null);

/**
 * Where the model writes its acceptance vector `index` (of the model document's `application.acceptance_vectors`):
 * the row `request := 0x…, response := 0x…` whose bytes are that vector's, in a file of the model. Vectors with the
 * same bytes are matched to their rows in order, and only when the files write exactly as many such rows as the
 * model has such vectors. Null otherwise: a model that writes its vectors another way is not placed.
 */
export function vectorSource(parts, index) {
  const vectors = parts.model?.application?.acceptance_vectors;
  if (!Array.isArray(vectors) || !Number.isSafeInteger(index) || index < 0 || index >= vectors.length) return null;
  const key = (v) => { const request = vectorBytes(v?.request); const response = vectorBytes(v?.response); return request && response ? `${hexOf(request)} ${hexOf(response)}` : null; };
  const wanted = key(vectors[index]);
  if (wanted === null) return null;
  const same = vectors.map(key).filter((k) => k === wanted).length;
  const before = vectors.slice(0, index).map(key).filter((k) => k === wanted).length;
  const [request, response] = wanted.split(" ");
  const row = new RegExp(`request\\s*:=\\s*0x${request}(?![0-9a-fA-F])\\s*,\\s*response\\s*:=\\s*0x${response}(?![0-9a-fA-F])`, "gi");
  const rows = [];
  for (const file of moduleFiles(parts)) {
    let text;
    try { text = dec.decode(file.bytes); } catch { continue; }
    for (const match of text.matchAll(row)) rows.push(spanIn(file.path, text, match.index, match.index + match[0].length));
  }
  return rows.length === same ? rows[before] : null;
}

// ── a judgement's diagnostics ───────────────────────────────────────────────────────────────────────────────────

/**
 * Why a re-proof refused a holo (reprove.mjs): one `proof.theorem` diagnostic for each theorem Lean's kernel did
 * not accept, at its statement; or, when no theorem was refused (no record, another holo's record, a kernel that
 * did not open), one `proof.refused` with the reason and no place. Nothing for a re-proof that passed.
 */
export function proofDiagnostics(holoBytes, reproved) {
  if (!reproved || reproved.passed === true) return [];
  const refused = (Array.isArray(reproved.theorems) ? reproved.theorems : []).filter((t) => typeof t?.name === "string" && t.status !== "proved");
  if (refused.length === 0) return [diagnostic({ code: "proof.refused", message: reproved.reason ?? "the proof record was not proved again here" })];
  const parts = carried(holoBytes);
  return refused.map((t) => diagnostic({
    code: "proof.theorem",
    message: `Lean's kernel did not accept a proof of ${t.name} (${t.status}).`,
    source: theoremSource(parts, t.name),
  }));
}

/**
 * Why the launch verdict did not say "verified", fact by fact (open.mjs): a failed acceptance vector at the row the
 * model writes it on, when the replay said which (`failedVectors`); every other fact, and a replay that did not say
 * which vectors failed, with no place. `error` is the opened app's own code (a signature's).
 */
export function verdictDiagnostics(holoBytes, { facts, verdict, failedVectors = null, error = null } = {}) {
  if (verdict === "verified" || !facts) return [];
  const out = [];
  if (facts.seal !== "intact") out.push(diagnostic({ code: "holo.seal", message: "The holo's seal does not hold over its bytes." }));
  if (facts.members !== "match") out.push(diagnostic({ code: "holo.members", message: "The holo's members are not the bytes its manifest names." }));
  if (facts.provenance !== "consistent") out.push(diagnostic({ code: "holo.provenance", message: "The holo's provenance does not agree with its manifest." }));
  if (facts.vectors === "failed") {
    const failed = Array.isArray(failedVectors) ? failedVectors.filter((i) => Number.isSafeInteger(i) && i >= 0) : [];
    if (failed.length === 0) out.push(diagnostic({ code: "holo.vectors", message: "The holo's acceptance vectors were not all answered as recorded." }));
    else {
      const parts = carried(holoBytes);
      for (const index of failed) out.push(diagnostic({ code: "holo.vector", message: `Acceptance vector ${index + 1} is not answered as the model records it.`, source: vectorSource(parts, index) }));
    }
  } else if (facts.vectors === "skipped" && facts.seal === "intact" && facts.members === "match" && facts.provenance === "consistent") {
    out.push(diagnostic({ code: "holo.vectors", message: "The holo carries no acceptance vectors, so nothing shows it answers as its model does." }));
  }
  if (facts.signature !== "absent" && facts.signature !== "valid") out.push(diagnostic({ code: typeof error === "string" && error.startsWith("signature.") ? error : `signature.${facts.signature}`, message: `The holo's signed statements are ${facts.signature}.` }));
  if (out.length === 0) out.push(diagnostic({ code: typeof error === "string" ? error : `holo.${verdict}`, message: `The launch verdict is ${verdict}.` }));
  return out;
}

/** A failure that is not a decision, as one diagnostic: its own when it carries them, else its code with no place. */
export function errorDiagnostics(code, message, given = null) {
  const own = Array.isArray(given) ? given.map(diagnostic) : [];
  return Object.freeze(own.length ? own : [diagnostic({ code, message })]);
}
