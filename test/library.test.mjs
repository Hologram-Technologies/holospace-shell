// Holospace as a library: the one door another page imports. The interfaces are the ones the build,
// the IDE and the shell agreed on; these tests use them as an importer would, with files in place of a network.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PERMISSION_FIELDS, memoryBacking, openHolospace, permissionLine } from "../holospace.mjs";
import { bytes, json, reference, SPECS } from "./helpers.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
const fresh = (map = new Map(), extra = {}) => openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(map), ...extra });

test("it opens on the pinned kernel and says which", async () => {
  const holospace = await fresh();
  const pinned = await json("../kernels/kernel.json");
  assert.equal(holospace.kernel.address, pinned.blake3);
  assert.equal(holospace.kernel.sha256, pinned.sha256);
  assert.equal(holospace.kernel.commit, pinned.commit);
  assert.ok(holospace.kernel.vectors > 0);
});

test("it refuses to open on any other kernel bytes", async () => {
  const altered = async (url) => {
    const data = await fromDisk(url);
    if (String(url).endsWith(".holo")) data[data.length >> 1] ^= 1;
    return data;
  };
  await assert.rejects(openHolospace({ base: root, fetchBytes: altered, backing: memoryBacking() }), (e) => e.code === "kernel.pin");
});

test("open and run: an app that answers each request alone", async () => {
  const holospace = await fresh();
  const opened = await holospace.open(await bytes("../fixtures/evaluator-loan.holo"));
  assert.equal(opened.verdict, "verified");
  const app = holospace.run(opened);
  assert.equal(app.stateful, false);
  for (const vector of opened.vectors.slice(0, 5)) assert.deepEqual(await app.step(dec.decode(vector.request)), [dec.decode(vector.response)]);
  assert.deepEqual(app.journal(), []);
});

test("open and run: a session keeps state, and its journal continues it in another runtime", async () => {
  const holospace = await fresh();
  const opened = await holospace.open(await bytes("../fixtures/SessionProbe.holo"));
  const first = holospace.run(opened);
  assert.equal(first.stateful, true);
  assert.deepEqual(await first.step("ab"), ["hex:00000001", "ab"]);
  assert.deepEqual(await first.step("c"), ["hex:00000002", "abc"]);
  const journal = JSON.parse(JSON.stringify(first.journal()));
  first.close();
  const again = await fresh();
  const second = again.run(await again.open(await bytes("../fixtures/SessionProbe.holo")), { journal });
  assert.deepEqual(await second.step("d"), ["hex:00000003", "abcd"]);
});

test("what is not verified does not run", async () => {
  const holospace = await fresh();
  const altered = await bytes("../fixtures/Calculator.holo");
  altered[altered.length >> 1] ^= 1;
  const blocked = await holospace.open(altered);
  assert.equal(blocked.verdict, "blocked");
  assert.throws(() => holospace.run(blocked), (e) => e.code === "shell.not-verified");
  assert.throws(() => holospace.run({ verdict: "verified" }), (e) => e.code === "shell.not-verified");
});

test("files and store: a workspace is edited, mounted in the workbench's shape, and is there in another runtime", async () => {
  const map = new Map();
  const holospace = await fresh(map);
  const files = holospace.workspace("main");
  await files.writeFile("src/Model.lex.tex", enc.encode("model"));
  assert.match(await files.label(), /^blake3:[0-9a-f]{64}$/);
  const mounted = holospace.workbench(files);
  assert.deepEqual(await mounted.readdir({ path: "/workspace/src" }), [["Model.lex.tex", 1]]);
  // What a build writes with the store port is what the store hands back, under its BLAKE3 label.
  const put = await holospace.store.putBlob(enc.encode("a built holo"));
  assert.equal(dec.decode(await holospace.store.getBlob(put.label)), "a built holo");
  await holospace.store.setTag("kernel-image", "ab".repeat(32), put.label);
  const again = await fresh(map);
  assert.equal(dec.decode(await again.workspace("main").readFile("src/Model.lex.tex")), "model");
  assert.equal(await again.store.getTag("kernel-image", "ab".repeat(32)), put.label);
});

test("permission: one line to the gate, and the named form writes the same line", async () => {
  const holospace = await fresh();
  const spec = await json(SPECS.capabilityGate);
  const expect = reference(spec);
  const fields = { resource: "read", declared: true, denied: false, trusted: false, inscope: true, granted: true, route: "tab", own: false };
  assert.equal(permissionLine(fields), "read yes no no yes yes tab no");
  assert.equal(await holospace.permission(fields), "allow");
  assert.equal(await holospace.permission("read yes no no yes yes tab no"), "allow");
  // The line of the kernel before this one, seven words, is not a request any more.
  assert.equal(await holospace.permission("read yes no no yes yes tab"), "invalid");
  // Own storage: written with no grant; never more than read and write.
  assert.equal(await holospace.permission({ ...fields, resource: "write", granted: false, own: true }), "allow");
  assert.equal(await holospace.permission({ ...fields, resource: "exec", trusted: true, granted: false, own: true }), "ask");
  // Nothing granted is never allowed; a refusal wins; network through an extension is relayed, not allowed.
  assert.equal(await holospace.permission({ ...fields, granted: false }), expect({ resource: "read", declared: "yes", denied: "no", trusted: "no", inscope: "yes", granted: "no", route: "tab", own: "no" }));
  assert.notEqual(await holospace.permission({ ...fields, granted: false }), "allow");
  assert.equal(await holospace.permission({ ...fields, denied: true }), "deny");
  assert.equal(await holospace.permission({ ...fields, resource: "network", trusted: true, route: "extension" }), "relayed");
  // An undeclared resource is denied whatever else holds: the planted defect of the joint plan's gate.
  assert.equal(await holospace.permission({ ...fields, declared: false, trusted: true }), "deny");
  assert.equal(await holospace.permission("read yes no"), "invalid");
  assert.throws(() => permissionLine({ ...fields, resource: "format-disk" }), (e) => e.code === "permission.field");
  assert.throws(() => permissionLine({ resource: "read" }), (e) => e.code === "permission.field");
  assert.deepEqual(Object.keys(PERMISSION_FIELDS), spec.fields.map((field) => field.name));
  for (const field of spec.fields) assert.deepEqual(PERMISSION_FIELDS[field.name], field.values, field.name);
});

test("fetch by name goes through admission: other bytes under a name are rejected", async () => {
  const holospace = await fresh();
  const good = await bytes("../fixtures/Calculator.holo");
  const name = await holospace.sha256(good);
  const admitted = await holospace.fetchByName(name, [new URL("./fixtures/Calculator.holo", root)]);
  assert.match(admitted.key, /^blake3:[0-9a-f]{64}$/);
  await assert.rejects(holospace.fetchByName(name, [new URL("./fixtures/Calculator.v5.holo", root)]), (e) => e.code === "admission.rejected");
});
