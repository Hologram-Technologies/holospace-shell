// Where a refusal applies in the model's source (Phase 1, row 1.5): diagnostics.mjs, and the events that carry them.
// The refused proof is real: fixtures/template.refused.holo (test/broken-proof/build.mjs) states a theorem that is
// false of its model, and Lean's kernel, opened here from its pins, refuses it.
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { PROJECT_FILE, diagnostic, labelOf, memoryBacking, openApp, openHolospace, pinnedReprover, proofDiagnostics, theoremSource, vectorSource, verdictDiagnostics } from "../holospace.mjs";
import { carried as carriedOf, fromLexlean, spanOf } from "../diagnostics.mjs";

const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
const holo = (name) => fromDisk(new URL(`fixtures/${name}`, root));
const scratch = await mkdtemp(join(tmpdir(), "lean-kernel-"));
const load = async (bytes) => { const file = join(scratch, `loader-${Date.now()}-${Math.random()}.mjs`); await writeFile(file, bytes); return (await import(pathToFileURL(file).href)).default; };
const fetch = async (url) => new Response(await readFile(fileURLToPath(url)));
const prover = () => pinnedReprover({ base: new URL("lean-kernel/", root), fetch, load });

const THEOREM = "PrismTemplateContract.Contract.accepts_exactly_a_request";
const MODEL = "src/Contract.lex.tex";

/** The text a span covers in the holo's own copy of the file it names: lines and columns counted as LexLean counts them. */
function textAt(parts, span) {
  const lines = new TextDecoder().decode(parts.files.get(span.path)).split("\n").map((line) => [...line]);
  if (span.start.line === span.end.line) return lines[span.start.line - 1].slice(span.start.column - 1, span.end.column - 1).join("");
  return [lines[span.start.line - 1].slice(span.start.column - 1).join(""), ...lines.slice(span.start.line, span.end.line - 1).map((l) => l.join("")), lines[span.end.line - 1].slice(0, span.end.column - 1).join("")].join("\n");
}

/**
 * The check a diagnostic for the refused theorem must pass: in the model's file, on the line that states the theorem,
 * exactly its statement. The line is found here independently: the `statement:` member after the theorem's `name:`.
 */
function atStatement(parts, d) {
  const lines = new TextDecoder().decode(parts.files.get(MODEL)).split("\n");
  const named = lines.findIndex((line) => /^\s*name:\s*accepts_exactly_a_request\s*,\s*$/.test(line));
  const stated = lines.findIndex((line, i) => i > named && /^\s*statement:/.test(line)) + 1;
  assert.ok(named >= 0 && stated > 0, "the model states the theorem");
  assert.equal(d.source.path, MODEL);
  assert.deepEqual([d.source.start.line, d.source.end.line], [stated, stated], `the theorem's statement is on line ${stated}`);
  assert.equal(textAt(parts, d.source), "(((accepts length) = true) <-> (length = 193))");
}

test("a diagnostic has one shape: code, message, severity and a checked span or null, as LexLean's primary is", () => {
  const span = { path: MODEL, start: { line: 3, column: 5 }, end: { line: 3, column: 14 } };
  assert.deepEqual(diagnostic({ code: "x.y", message: "m", source: span }), { code: "x.y", message: "m", severity: "error", source: span });
  assert.ok(Object.isFrozen(diagnostic({ code: "x", message: "m" })));
  // A span that is not one is no place: never kept as a guess.
  for (const bad of [{ path: "", start: span.start, end: span.end }, { path: MODEL, start: { line: 0, column: 1 }, end: span.end }, { path: MODEL, start: { line: 4, column: 1 }, end: { line: 3, column: 1 } }, { path: MODEL, start: { line: 3, column: 9 }, end: { line: 3, column: 2 } }, "src/a:1:1"]) {
    assert.equal(spanOf(bad), null, JSON.stringify(bad));
    assert.equal(diagnostic({ code: "x", message: "m", source: bad }).source, null);
  }
  assert.equal(diagnostic({ code: "x", message: "m", severity: "fatal" }).severity, "error");
  // LexLean's own diagnostic (SPEC §20.1) reads into the same shape, and one with no primary has no place.
  assert.deepEqual(fromLexlean({ spec: "lexlean/diagnostic/1", code: "LLL1004", severity: "error", message: "unknown source atom", primary: { path: "src/Main.lex.tex", byte_start: 120, byte_end: 129, line_start: 7, column_start: 5, line_end: 7, column_end: 14 } }),
    { code: "LLL1004", message: "unknown source atom", severity: "error", source: { path: "src/Main.lex.tex", start: { line: 7, column: 5 }, end: { line: 7, column: 14 } } });
  assert.equal(fromLexlean({ code: "LLC0101", severity: "error", message: "no project" }).source, null);
});

test("a theorem Lean's kernel refuses is placed at its statement in the model the holo carries, and nowhere else", { timeout: 180_000 }, async () => {
  const refused = await holo("template.refused.holo");
  const reproved = await prover()(refused);
  assert.equal(reproved.passed, false);
  assert.deepEqual(reproved.theorems.map((t) => [t.name, t.status === "proved"]), [[THEOREM, false], ["PrismTemplateContract.Contract.conformant_decides", true]]);
  const said = proofDiagnostics(refused, reproved);
  assert.equal(said.length, 1);
  assert.deepEqual([said[0].code, said[0].severity], ["proof.theorem", "error"]);
  assert.match(said[0].message, /accepts_exactly_a_request/);
  assert.deepEqual(said[0].source, { path: MODEL, start: { line: 153, column: 14 }, end: { line: 153, column: 60 } });
  const parts = carriedOf(refused);
  atStatement(parts, said[0]);
  // Planted: the same diagnostic a line off, either way, is not at the statement, and the check says so.
  for (const by of [-1, 1]) {
    const off = { ...said[0], source: { path: MODEL, start: { ...said[0].source.start, line: 153 + by }, end: { ...said[0].source.end, line: 153 + by } } };
    assert.throws(() => atStatement(parts, off), `a span ${by > 0 ? "a line below" : "a line above"} the statement is refused`);
  }
  // The holo that proves is placed the same way, at the same statement as it is written there.
  const proved = carriedOf(await holo("template.proof.holo"));
  assert.deepEqual(theoremSource(proved, THEOREM), { path: MODEL, start: { line: 153, column: 14 }, end: { line: 153, column: 60 } });
  assert.equal(textAt(proved, theoremSource(proved, THEOREM)), "(((accepts length) = true) <-> (length = 192))");
});

test("a place is read only from what the holo carries: another file's bytes, an unknown theorem, no sources give none", async () => {
  const parts = carriedOf(await holo("template.refused.holo"));
  assert.equal(theoremSource(parts, "PrismTemplateContract.Contract.no_such_theorem"), null);
  // Planted: the model's file with one line added at its top. Its bytes are not those the snapshot names, so a
  // place in it would be a place in other text: none is given, rather than one a line off.
  const shifted = new Map(parts.files);
  shifted.set(MODEL, new TextEncoder().encode(`% added\n${new TextDecoder().decode(parts.files.get(MODEL))}`));
  assert.equal(theoremSource({ ...parts, files: shifted }, THEOREM), null);
  assert.equal(vectorSource({ ...parts, files: shifted }, 0), null);
  // A holo with no snapshot or sources (an SDK build, v6 with neither) has no place for anything.
  const loan = carriedOf(await holo("loan.v6.holo"));
  assert.equal(theoremSource(loan, THEOREM), null);
  assert.equal(vectorSource(loan, 0), null);
  // A declaration LexLean gives an origin (its byte ranges into the module's file) is placed at its statement
  // sentence, counted in characters: here a snapshot that says the statement of the refused theorem is those bytes.
  const text = new TextDecoder().decode(parts.files.get(MODEL));
  const at = new TextEncoder().encode(text.slice(0, text.indexOf("(((accepts length) = true)"))).length;
  const withOrigin = structuredClone(parts.snapshot);
  const declaration = withOrigin.modules[0].declarations.find((d) => d.lean_name === "accepts_exactly_a_request");
  declaration.origin = { whole: { start: 0, end: 1 }, sentence: { start: at, end: at + "(((accepts length) = true) <-> (length = 193))".length }, proof_steps: [] };
  assert.deepEqual(theoremSource({ ...parts, snapshot: withOrigin }, THEOREM), { path: MODEL, start: { line: 153, column: 14 }, end: { line: 153, column: 60 } });
  // An origin that cuts a character, or runs past the file, is no place.
  declaration.origin.sentence = { start: at, end: parts.files.get(MODEL).length + 1 };
  assert.equal(theoremSource({ ...parts, snapshot: withOrigin }, THEOREM), null);
});

test("a failed acceptance vector is placed at the row the model writes it on, and a refusal with nothing to place has none", async () => {
  const bytes = await holo("template.refused.holo");
  const parts = carriedOf(bytes);
  const vectors = parts.model.application.acceptance_vectors;
  assert.equal(vectors.length, 9);
  const hex = (list) => list.map((b) => b.toString(16).padStart(2, "0")).join("");
  for (let i = 0; i < vectors.length; i++) {
    const span = vectorSource(parts, i);
    assert.equal(span.path, MODEL);
    assert.equal(textAt(parts, span), `request := 0x${hex(vectors[i].request)}, response := 0x${hex(vectors[i].response)}`, `vector ${i}`);
  }
  assert.equal(vectorSource(parts, 9), null);
  // The launch verdict's facts, as diagnostics: a vector the replay named, at its row; the others, with no place.
  const said = verdictDiagnostics(bytes, { verdict: "blocked", facts: { seal: "intact", members: "match", provenance: "consistent", vectors: "failed", signature: "absent" }, failedVectors: [3] });
  assert.deepEqual(said.map((d) => [d.code, d.source?.start.line ?? null]), [["holo.vector", 172]]);
  assert.match(said[0].message, /vector 4/);
  const counted = verdictDiagnostics(bytes, { verdict: "blocked", facts: { seal: "broken", members: "differ", provenance: "inconsistent", vectors: "skipped", signature: "unjudged" } });
  assert.deepEqual(counted.map((d) => [d.code, d.source]), [["holo.seal", null], ["holo.members", null], ["holo.provenance", null], ["signature.unjudged", null]]);
  assert.deepEqual(verdictDiagnostics(bytes, { verdict: "verified", facts: {} }), []);
  // A re-proof that refused no theorem (no record at all) says why, with no place.
  assert.deepEqual(proofDiagnostics(bytes, { passed: false, theorems: [], reason: "The holo carries no kernel-proof statement." }).map((d) => [d.code, d.message, d.source]), [["proof.refused", "The holo carries no kernel-proof statement.", null]]);
  assert.deepEqual(proofDiagnostics(bytes, { passed: true, theorems: [] }), []);
});

test("open() says which vectors failed when the replay says, and gives the diagnostics with the verdict", async () => {
  const h = await openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(), locks: null });
  const bytes = await holo("template.refused.holo");
  const opened = await openApp(bytes, h.kernels, { replayer: async () => ({ total: 9, passed: 8, failed: [{ index: 3 }] }) });
  assert.deepEqual([opened.verdict, opened.failedVectors], ["blocked", [3]]);
  const counted = await openApp(bytes, h.kernels, { replayer: async () => ({ total: 9, passed: 8, failed: 1 }) });
  assert.equal(counted.failedVectors, null);
  // Through the library: verified, not re-proved, nothing to say.
  assert.deepEqual((await h.open(bytes, { prove: false })).diagnostics, []);
});

test("a project's kept event carries the refused theorem's diagnostic, and the answer to replace() the same", { timeout: 180_000 }, async () => {
  const h = await openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(new Map()), locks: null, reprove: prover() });
  const project = await h.project({ files: { [PROJECT_FILE]: new TextEncoder().encode(`id = "${"ef".repeat(32)}"\n`) } });
  const heard = [];
  for (const type of ["ready", "replace", "kept", "error"]) project.on(type, (event) => heard.push(event));
  const refused = await holo("template.refused.holo");
  const answer = await project.replace(refused);
  assert.deepEqual([answer.replaced, answer.reason], [false, "proof.refused"]);
  const where = { path: MODEL, start: { line: 153, column: 14 }, end: { line: 153, column: 60 } };
  assert.deepEqual(answer.diagnostics.map((d) => [d.code, d.source]), [["proof.theorem", where]]);
  assert.equal(heard.length, 1);
  assert.deepEqual([heard[0].type, heard[0].label, heard[0].reason], ["kept", labelOf(refused), "proof.refused"]);
  assert.deepEqual(heard[0].diagnostics, answer.diagnostics);
  // A holo with no proof record: refused, and the reason is the one diagnostic, with no place.
  const unproved = await project.replace(await holo("loan.v6.holo"));
  assert.deepEqual(unproved.diagnostics.map((d) => [d.code, d.source]), [["proof.refused", null]]);
  assert.equal(heard[1].diagnostics[0].message, unproved.why);
});
