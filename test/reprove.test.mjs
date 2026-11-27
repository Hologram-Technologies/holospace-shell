// The proof record proved again here, by Lean's kernel opened from the package's own pins (lean-kernel/).
import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { kernelPins, labelOf, memoryBacking, openHolospace, pinnedReprover } from "../holospace.mjs";

const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
// Node has no blob: modules and no fetch of file: addresses; a page has both. These stand in for them.
const scratch = await mkdtemp(join(tmpdir(), "lean-kernel-"));
const load = async (bytes) => { const file = join(scratch, `loader-${Date.now()}.mjs`); await writeFile(file, bytes); return (await import(pathToFileURL(file).href)).default; };
const fetched = [];
const fetch = async (url) => { fetched.push(url.slice(url.lastIndexOf("/") + 1)); return new Response(await readFile(fileURLToPath(url))); };
const holo = (name) => fromDisk(new URL(`fixtures/${name}`, root));

test("the kernel's pins are the package's own, and the files beside the library are those bytes", () => {
  const pins = kernelPins(new URL("lean-kernel/", root));
  assert.deepEqual(Object.keys(pins), ["loader", "kernel", "library"]);
  assert.equal(pins.kernel.kappa, "blake3:2f254140590074724ca1a8033080e0ae0834a018e06481ad7ccf7de9b80f175a");
  assert.equal(pins.library.kappa, "blake3:f5502e3d8e4fd563f8bd352b427883149abd5dca0e6c47002fe686a5ddeae995");
  assert.deepEqual([pins.loader.encoding, pins.kernel.encoding, pins.library.encoding], ["identity", "gzip", "gzip"]);
});

test("a holo's proof record is proved again here: every theorem, by the kernel the record names; a changed byte is refused", { timeout: 120_000 }, async () => {
  const kept = new Map();
  const store = { get: async (label) => kept.get(label) ?? null, put: async (bytes) => { kept.set(labelOf(bytes), bytes); } };
  const prove = pinnedReprover({ base: new URL("lean-kernel/", root), store, fetch, load });
  const template = await holo("template.proof.holo");
  const result = await prove(template);
  assert.equal(result.passed, true, result.reason);
  assert.deepEqual(result.theorems.map((theorem) => [theorem.name, theorem.status]), [["PrismTemplateContract.Contract.accepts_exactly_a_request", "proved"], ["PrismTemplateContract.Contract.conformant_decides", "proved"]]);
  assert.equal(result.kernel, "blake3:2f254140590074724ca1a8033080e0ae0834a018e06481ad7ccf7de9b80f175a");
  // The kernel's files were fetched once and kept by label: a second proof fetches nothing.
  assert.equal(fetched.length, 3);
  assert.equal(kept.size, 3);
  // The same holo asked again, by other bytes of the same label, is answered as it was, without the kernel.
  assert.equal(await prove(template.slice()), result);
  assert.equal(fetched.length, 3);
  // One byte changed: not proved, and the reason says so.
  const altered = template.slice();
  altered[template.length >> 1] ^= 1;
  const refused = await prove(altered);
  assert.equal(refused.passed, false);
  assert.match(refused.reason, /./);
  // A holo with no proof record is not proved, and is not an error.
  const older = await prove(await holo("loan.v6.holo"));
  assert.deepEqual([older.passed, /proof|snapshot|statement/i.test(older.reason)], [false, true]);
});

test("a kernel whose bytes are not its pin is not opened, and nothing is proved", { timeout: 60_000 }, async () => {
  const wrong = async (url) => new Response(url.endsWith("lean-kernel.mjs") ? new TextEncoder().encode("export default null;") : await readFile(fileURLToPath(url)));
  const prove = pinnedReprover({ base: new URL("lean-kernel/", root), fetch: wrong, load });
  const result = await prove(await holo("template.proof.holo"));
  assert.equal(result.passed, false);
  assert.match(result.reason, /pinned|not the/);
});

test("with the pinned re-prover, a project's first proved build starts and runs", { timeout: 120_000 }, async () => {
  const h = await openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(new Map()), locks: null, reprove: pinnedReprover({ base: new URL("lean-kernel/", root), fetch, load }) });
  const enc = new TextEncoder();
  const project = await h.project({ files: { "prism.project": enc.encode(`id = "${"12".repeat(32)}"\n`) } });
  const template = await holo("template.proof.holo");
  const started = await project.replace(template);
  assert.deepEqual([started.replaced, started.started, started.label, started.judged.reproved.passed], [true, true, labelOf(template), true]);
  const opened = await h.open(template, { prove: false });
  assert.equal(opened.proved, false);
  const vector = opened.vectors[0];
  const { asText } = await import("../holospace.mjs");
  assert.deepEqual(await project.step(asText(vector.request)), [asText(vector.response)]);
});
