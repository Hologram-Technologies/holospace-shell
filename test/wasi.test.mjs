// The WASI 0.2 component host in Node: the cases of test/wasi-cases.mjs, over a workspace kept in the store.
// The components are fixtures/wasi (built by fixtures/wasi/build.mjs); jco is fetched by its pin first.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { memoryBacking, openStore, storeFolder, workspaceProvider } from "../holospace.mjs";
import * as wasi from "../wasi.mjs";
import { fetchJco } from "../wasi/fetch-jco.mjs";
import { CASES, decideImports } from "./wasi-cases.mjs";
import { kernels } from "./helpers.mjs";

await fetchJco();
const fixture = async (name) => new Uint8Array(await readFile(new URL(`../fixtures/wasi/${name}`, import.meta.url)));
const listing = JSON.parse(await readFile(new URL("../fixtures/wasi/fixtures.json", import.meta.url), "utf8"));
const context = {
  wasi,
  probe: await fixture("probe.wasm"),
  sockets: await fixture("sockets.wasm"),
  decide: decideImports,
  folder: () => workspaceProvider(storeFolder(openStore(memoryBacking(), kernels), "main")),
  jspi: wasi.jspiAvailable(),
};

test("the test components are the ones fixtures.json names", async () => {
  const { labelOf } = await import("../store.mjs");
  for (const [name, { blake3 }] of Object.entries(listing.components)) assert.equal(labelOf(await fixture(name)), blake3, name);
});

test("the reference reading of HK-10 answers as the kernel's rules say", () => {
  assert.equal(decideImports("sockets yes yes inside"), "refuse");
  assert.equal(decideImports("cli no yes inside"), "refuse");
  assert.equal(decideImports("filesystem yes yes outside"), "refuse");
  assert.equal(decideImports("filesystem yes no inside"), "link");
  assert.equal(decideImports("httpout yes no inside"), "refuse");
  assert.equal(decideImports("httpout yes yes inside"), "link");
  assert.equal(decideImports("random yes no outside"), "link");
  assert.equal(decideImports("network yes yes inside"), "invalid");
  assert.equal(decideImports("cli yes yes"), "invalid");
});

test("an interface is named by its kernel word, and what is not WASI's has none", () => {
  assert.equal(wasi.ifaceOf("wasi:cli/environment"), "cli");
  assert.equal(wasi.ifaceOf("wasi:http/outgoing-handler"), "httpout");
  assert.equal(wasi.ifaceOf("wasi:sockets/tcp"), "sockets");
  assert.equal(wasi.ifaceOf("example:thing/api"), null);
});

test("bytes that are not a component are refused as wasi.component", async () => {
  await assert.rejects(wasi.transpileComponent(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])), { code: "wasi.component" });
  assert.equal(wasi.wasiWorkers(), 0);
});

for (const [name, run] of CASES) test(name, async (t) => { const note = await run(context); if (note) t.diagnostic(note); });

test("a first visit keeps none of what runs a program: the host's worker and jco are kept by the release as they are first used", async () => {
  const { listed } = await import("../precache.mjs");
  const kept = await listed();
  assert.deepEqual(kept.filter((path) => /^wasi-(worker|jco)|^wasi\//.test(path)), []);
  // The page starts the worker by an address it computes, so no bundler or precache list follows it.
  assert.match(await readFile(new URL("../wasi.mjs", import.meta.url), "utf8"), /new URL\(typeof window === "object" \|\| typeof WorkerGlobalScope !== "undefined" \? "\.\/wasi-worker\.bundle\.mjs"/);
});
