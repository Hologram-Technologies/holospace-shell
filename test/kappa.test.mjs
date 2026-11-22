// The shell's store held to Hologram's KappaStore contract: its conformance battery, as data
// (HOLOGRAM-TCK.md, from crates/hologram-tck at b3f70f8), over the memory backing here and over each
// browser's own storage in test/browser.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { labelOf, memoryBacking, openStore } from "../store.mjs";
import { AXES, kappaStore } from "../kappa.mjs";
import { LABELS, battery } from "./kappa-battery.mjs";
import { kernels } from "./helpers.mjs";

const enc = new TextEncoder();

test("the battery's labels are the labels this store gives the same inputs", () => {
  for (const [input, label] of Object.entries(LABELS)) if (input !== "large" && input !== "flipped") assert.equal(labelOf(enc.encode(input)), label, input);
});

test("Hologram's KappaStore battery over the memory backing: seven pass, four axes and the shared buffer are declined and say why", async () => {
  const results = await battery(kappaStore(openStore(memoryBacking(), kernels)), { labelOf });
  for (const row of results) console.log(`# ${row.check} ${row.name}: ${row.result}${row.detail ? ` (${row.detail})` : ""}`);
  assert.deepEqual(results.map((row) => [row.check, row.result]), [[1, "passed"], [2, "passed"], [3, "passed"], [4, "passed"], [5, "passed"], [6, "passed"], [7, "declined"], [8, "passed"]]);
  // Check 6 passes on blake3 and names the four axes it declines; check 7 is declined outright.
  assert.match(results[5].detail, /declined as UnknownAxis.*sha256, sha3-256, keccak256, sha512/);
  assert.match(results[6].detail, /two copies, by choice/);
  assert.deepEqual(AXES, ["blake3"]);
});

test("planted: a store that answers otherwise fails the battery by name", async () => {
  const good = kappaStore(openStore(memoryBacking(), kernels));
  const failing = async (change) => (await battery({ ...good, ...change(kappaStore(openStore(memoryBacking(), kernels))) }, { labelOf })).filter((row) => row.result === "failed").map((row) => row.check);
  // A put that silently hashes another way when the axis is unknown.
  assert.deepEqual(await failing((k) => ({ ...k, put: (axis, bytes) => k.put("blake3", bytes), putAxis: (axis, bytes) => k.put("blake3", bytes) })), [3]);
  // A range that is cut short where it should be refused.
  assert.deepEqual(await failing((k) => ({ ...k, getRange: async (label, offset, length) => { const bytes = await k.get(label); return bytes === null ? null : bytes.slice(Number(BigInt.asUintN(53, BigInt(offset))), Number(BigInt.asUintN(53, BigInt(offset))) + Number(length)); } })), [8]);
  // A streaming write that stores whatever it was given.
  assert.deepEqual(await failing((k) => ({ ...k, putWriter: () => { const parts = []; return { write: (part) => parts.push(...part), finish: () => k.put("blake3", Uint8Array.from(parts)), abandon() {} }; } })), [8]);
  // An unpin that never refuses.
  assert.deepEqual(await failing((k) => ({ ...k, unpin: async (label) => { try { await k.unpin(label); } catch { /* swallowed */ } } })), [4]);
});
