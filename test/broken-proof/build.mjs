// Builds fixtures/template.refused.holo: a test input whose proof record Lean's kernel refuses. It is not a
// published app and not evidence of anything.
//
// The model is the one fixtures/template.proof.holo carries (its sources object, every file as carried), with one
// change in src/Contract.lex.tex: the theorem accepts_exactly_a_request states `length = 193` where the model says
// `length = 192`. That is false of the model (accepts is `length =? 192`), so Lean's kernel finds no proof of it;
// the change keeps every line where it was. The program, its acceptance vectors and its View are unchanged.
//
// It is built by prism-code's own browser build (journey/build-core.mjs, buildFromFiles), the one a page calls, at
// UOR-Foundation/prismpm 2ecd2cd3 (the commit the vendored proof-record.mjs and prove-core.mjs come from), with
// LexLean's pinned WebAssembly front end and the pinned evaluator guest. A build stops at a theorem that is not
// proved, so the prover handed to it here writes the kernel's own verdict into the record as it is (`refused`)
// and lets the build go on: the record is honest, and a re-proof refuses the holo, as it refuses a holo whose
// model states a theorem that is not proved.
//
// Usage: node test/broken-proof/build.mjs <prism-code at 2ecd2cd3> [--check]
//   the package's folder as `git archive 2ecd2cd3 sdk/npm/prism-code` gives it; --check builds and compares with the
//   fixture instead of writing it. Two builds on one Windows machine gave the same bytes,
//   blake3:46d6988be2facc7ce0a733510e2521a213cd705df8e95b1bdb912e5d0bdc7584 (179857 bytes).
// LexLean's front end is taken from where prism-code keeps it ($PRISM_HOME/kappa/pinned) or fetched by its pin.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const packageDir = process.argv[2];
if (!packageDir) { console.error("usage: node test/broken-proof/build.mjs <prism-code directory at prismpm 2ecd2cd3>"); process.exit(2); }
const from = (path) => import(pathToFileURL(join(packageDir, path)).href);
const { parseArchive, readSources } = await from("src/archive.mjs");
const { buildFromFiles } = await from("src/journey/build-core.mjs");
const { ensureLexleanWasm, lexleanModule } = await from("src/journey/lexlean-wasm.mjs");
const { EVALUATOR_GUEST, admitEvaluator } = await from("src/journey/model-guest.mjs");
const { openModelKernel } = await from("src/journey/model-prove.mjs");
const { kernelRecord } = await from("src/journey/prove-core.mjs");

const here = (path) => new URL(path, import.meta.url);
const BROKEN = Object.freeze({ path: "src/Contract.lex.tex", find: "statement: (((accepts length) = true) <-> (length = 192)),", replace: "statement: (((accepts length) = true) <-> (length = 193)),", theorem: "PrismTemplateContract.Contract.accepts_exactly_a_request" });

const template = new Uint8Array(readFileSync(here("../../fixtures/template.proof.holo")));
const parsed = parseArchive(template);
const files = new Map(readSources(parsed.sections.find((s) => s.kind === "sources").body).map((file) => [`/${file.path}`, file.bytes]));
const enc = new TextEncoder();
const dec = new TextDecoder();
const original = dec.decode(files.get(`/${BROKEN.path}`));
if (original.split(BROKEN.find).length !== 2) throw new Error(`the text to change is not in ${BROKEN.path} exactly once`);
files.set(`/${BROKEN.path}`, enc.encode(original.replace(BROKEN.find, BROKEN.replace)));

await ensureLexleanWasm({ log: (line) => console.error(line) });
const lexlean = (await lexleanModule()).module;
const evaluator = admitEvaluator(readFileSync(new URL(EVALUATOR_GUEST.file, pathToFileURL(join(packageDir, "src/journey/")))));
const kernel = await openModelKernel();
// The kernel's verdict, recorded as it is: a theorem it does not prove is written `refused`.
const prove = async ({ snapshot }) => {
  const record = await kernelRecord(snapshot, kernel);
  return { ok: true, theorems: record.theorems.map((t) => ({ theorem: t.name, status: t.status })), record };
};
const built = await buildFromFiles({ files, lexlean, evaluator, prove, log: (line) => console.error(line) });
if (!built.holo) { console.error(JSON.stringify({ ...built, holo: undefined }, null, 2)); process.exit(1); }
console.log(JSON.stringify({ label: built.holo.label, bytes: built.holo.bytes.length, theorems: built.theorems, vectors: built.vectors }, null, 2));
const fixture = here("../../fixtures/template.refused.holo");
if (process.argv.includes("--check")) {
  const same = Buffer.compare(Buffer.from(readFileSync(fixture)), Buffer.from(built.holo.bytes)) === 0;
  console.log(same ? "the same bytes as fixtures/template.refused.holo" : "OTHER bytes than fixtures/template.refused.holo");
  process.exit(same ? 0 : 1);
}
writeFileSync(fixture, built.holo.bytes);
