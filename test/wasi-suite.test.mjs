// The official WASI test suite's cases (fixtures/wasi-suite, made by its build.mjs from the pinned commit) through the
// WASI host in Node, and the planted defect of row 1.1: a preopen that admits ".." fails HK-08's refusal test.
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import * as wasi from "../wasi.mjs";
import { workspaceProvider } from "../workspace.mjs";
import { fetchJco } from "../wasi/fetch-jco.mjs";
import { ensureSuite } from "../fixtures/wasi-suite/build.mjs";
import { CASES, decideImports, memoryFolder } from "./wasi-cases.mjs";
import { EXPECTED_FAIL, lines, problems, runSuiteCase, tally } from "./wasi-suite-cases.mjs";

await fetchJco();
const { dir, pin } = await ensureSuite();
const root = new URL("../", import.meta.url);
const bytesOf = async (path) => new Uint8Array(await readFile(path));
const filesOf = async (lang) => Promise.all((pin.trees[lang] ?? []).map(async ([path, label]) => [path, label === null ? null : await bytesOf(join(dir, "fs", lang, path))]));
const componentOf = (name) => bytesOf(join(dir, `${name.replace("/", "-")}.wasm`));
const context = { wasi, decide: decideImports, jspi: wasi.jspiAvailable(), folder: () => memoryFolder(workspaceProvider) };

test("the suite's cases are pinned: its commit, each module, each component made from it", () => {
  assert.equal(pin.suite.commit, "de056c60895ff589996da758c91200cda41feebe");
  const names = Object.keys(pin.cases);
  assert.equal(names.length, 95);
  for (const name of names) assert.match(pin.cases[name].component.blake3, /^blake3:[0-9a-f]{64}$/, name);
  for (const name of Object.keys(EXPECTED_FAIL)) assert.ok(names.includes(name), `${name} is a case`);
  assert.deepEqual(names.filter((name) => pin.cases[name].refusal).every((name) => pin.cases[name].component.imports.some((iface) => iface === "sockets" || iface === "httpout")), true);
});

test("the WASI test suite: every case passes, or is refused where the kernel must refuse it, in Node", async (t) => {
  const results = [];
  for (const [name, entry] of Object.entries(pin.cases)) {
    const result = await runSuiteCase(entry, { ...context, bytes: await componentOf(name), files: await filesOf(name.split("/")[0]) });
    results.push({ name, ...result });
  }
  for (const line of lines(results)) t.diagnostic(line);
  t.diagnostic(`Node, JSPI ${context.jspi}: ${JSON.stringify(tally(results))}`);
  assert.deepEqual(problems(results, context), []);
  assert.equal(wasi.wasiWorkers(), 0, "no WASI worker is left");
});

// The planted defect: the host's preopen resolves ".." without holding the path to the folder. A worker that runs on
// that host (a copy of wasi-host.mjs with the two refusals taken out) must fail HK-08's refusal case and the suite's.
async function plantedWorker() {
  const at = join(tmpdir(), `holospace-planted-${process.pid}`);
  await mkdir(at, { recursive: true });
  const absolute = (text) => text.replace(/from "\.\/([^"]+)"/g, (whole, file) => (file === "wasi-host.mjs" ? whole : `from "${new URL(file, root).href}"`)).replace('"./wasi-jco.mjs"', JSON.stringify(new URL("wasi-jco.mjs", root).href));
  let host = await readFile(new URL("wasi-host.mjs", root), "utf8");
  const defect = [
    ['if (segments.length === 0) { refused(path); throw "not-permitted"; }', 'if (segments.length === 0) { segments.push(".."); continue; }'],
    ['try { return checkPath(joined); } catch { refused(path); throw "not-permitted"; }', "return joined;"],
  ];
  for (const [held, admitted] of defect) { assert.ok(host.includes(held), `the host still has: ${held}`); host = host.replace(held, admitted); }
  await writeFile(join(at, "wasi-host.mjs"), absolute(host));
  await writeFile(join(at, "wasi-worker.mjs"), absolute(await readFile(new URL("wasi-worker.mjs", root), "utf8")));
  return pathToFileURL(join(at, "wasi-worker.mjs"));
}

test("planted: a preopen that admits \"..\" fails HK-08's refusal test and the suite's own", async () => {
  const worker = await plantedWorker();
  const refusalCase = CASES.find(([name]) => name === "a path outside the workspace is refused")[1];
  const probe = await bytesOf(new URL("fixtures/wasi/probe.wasm", root));
  const planted = { ...wasi, runComponent: (bytes, options) => wasi.runComponent(bytes, { ...options, worker }), spawnComponent: (bytes, options) => wasi.spawnComponent(bytes, { ...options, worker }) };
  // Sound, the case passes; on the planted host, it fails.
  await refusalCase({ wasi, probe, decide: decideImports, folder: context.folder });
  await assert.rejects(refusalCase({ wasi: planted, probe, decide: decideImports, folder: context.folder }));
  const paths = await runSuiteCase(pin.cases["rust/interesting_paths"], { ...context, wasi: planted, bytes: await componentOf("rust/interesting_paths"), files: await filesOf("rust") });
  assert.equal(paths.outcome, "fail", "the suite's interesting_paths (too many \"..\" is refused) fails on the planted host");
  assert.match(paths.detail, /expected errno PERM or NOTCAPABLE; got NOENT/, "too many \"..\" reached a path the folder does not hold, not a refusal");
  assert.equal(wasi.wasiWorkers(), 0);
  await rm(new URL("./", worker), { recursive: true, force: true });
});
