// The host against the kernel: identity, lifecycle, isolation and the
// capability gate. Each kernel is first compared with a second, separately
// written reading of its rules.
import assert from "node:assert/strict";
import test from "node:test";
import { ARCHITECTURES, canonical, createHost, identityOf, lifeOf, preimageOf } from "../host.mjs";
import { json, kernels, reference } from "./helpers.mjs";

const definition = { image: "sha256:" + "ab".repeat(32), features: ["git", "node"], memory: 512, env: { LANG: "C", TERM: "xterm" } };
const always = { granted: () => true, denied: () => false };
const everything = { capabilities: ["show", "read", "write", "network", "secrets", "exec"], scopes: { read: [""], write: [""], network: ["https://"] }, trusted: true };

test("every kernel runs on the one proved holo", () => {
  const sources = Object.entries(kernels).filter(([, k]) => k?.source).map(([key, k]) => [key, k.source]);
  assert.deepEqual(Object.fromEntries(sources), { launchVerdict: "holo", admission: "holo", isolation: "holo", capabilityGate: "holo", lifecycle: "holo" });
});

// Guarantees 21 and 22, on the body.
test("identity: the same definition gives the same identity, whatever the key order", () => {
  const reordered = { env: { TERM: "xterm", LANG: "C" }, memory: 512, features: ["git", "node"], image: definition.image };
  for (const arch of ARCHITECTURES) assert.equal(identityOf(reordered, arch), identityOf(definition, arch));
  assert.equal(identityOf(JSON.parse(JSON.stringify(definition)), "riscv64"), identityOf(definition, "riscv64"));
  assert.match(identityOf(definition, "riscv64"), /^blake3:[0-9a-f]{64}$/);
  assert.equal(canonical({ b: [1, { d: null, c: true }], a: "x" }), '{"a":"x","b":[1,{"c":true,"d":null}]}');
});

test("identity: the architecture is part of it, and any change to the definition changes it", () => {
  const ids = ARCHITECTURES.map((arch) => identityOf(definition, arch));
  assert.equal(new Set(ids).size, ARCHITECTURES.length);
  const changes = [{ ...definition, memory: 513 }, { ...definition, features: ["node", "git"] }, { ...definition, env: { LANG: "C" } }, { ...definition, arch: "aarch64" }, {}];
  const all = new Set(ids);
  for (const changed of changes) for (const arch of ARCHITECTURES) all.add(identityOf(changed, arch));
  assert.equal(all.size, ARCHITECTURES.length * (changes.length + 1));
  // A definition cannot smuggle an architecture in: its own "arch" key is not the architecture.
  assert.notEqual(identityOf({ arch: "aarch64" }, "riscv64"), identityOf({ arch: "riscv64" }, "aarch64"));
  assert.throws(() => identityOf(definition, "mips"), { code: "identity.arch" });
  assert.throws(() => identityOf({ n: 1.5 }, "riscv64"), { code: "identity.number" });
  assert.throws(() => identityOf([], "riscv64"), { code: "identity.definition" });
});

// Lifecycle: a second reading of the spec, written here by hand.
const life = () => {
  let phase = "provisioned", saved = 0;
  return {
    step(action, chosen = saved) {
      if (action === "start" && phase === "provisioned") { phase = "running"; return "started"; }
      if (action === "suspend" && phase === "running" && saved < 1000000) { phase = "suspended"; saved += 1; return "paused"; }
      if (action === "resume" && phase === "suspended" && saved > 0 && chosen === saved) { phase = "running"; return "resumed"; }
      if (action === "terminate" && phase !== "terminated") { phase = "terminated"; return "ended"; }
      return ["start", "suspend", "resume", "terminate"].includes(action) ? "refused" : "invalid";
    },
    get state() { return { phase, saved }; },
  };
};

test("lifecycle: the kernel, applied step by step, agrees with a second reading on every sequence of up to 5 actions", async () => {
  const actions = ["start", "suspend", "resume", "terminate"];
  let sequences = 0;
  const walk = async (prefix) => {
    const machine = lifeOf(kernels);
    const second = life();
    for (const action of prefix) {
      const before = machine.state.phase;
      const answer = await machine.step(action);
      assert.equal(answer, second.step(action), prefix.join(" "));
      assert.deepEqual(machine.state, second.state, prefix.join(" "));
      // The proved properties, on what the interpreter did.
      assert.ok(!(machine.state.phase === "suspended" && machine.state.saved === 0), "suspended always has a snapshot");
      if (before === "terminated") assert.equal(answer, "refused", "nothing follows terminate");
      if (answer === "started") assert.equal(before, "provisioned");
      if (answer === "paused") assert.equal(before, "running");
      if (answer === "resumed") assert.equal(before, "suspended");
    }
    sequences++;
    if (prefix.length < 5) for (const action of actions) await walk([...prefix, action]);
  };
  await walk([]);
  console.log(`# lifecycle: ${sequences} sequences`);
  assert.equal(await lifeOf(kernels).step("reboot"), "invalid");
  assert.equal(await lifeOf(kernels).step("start now"), "invalid");
});

// Guarantees 21 and 22: the bytes hashed are the ones the kernel's identity theorems are about.
test("identity: the preimage is one architecture byte then a 32-byte digest, the number the model encodes", () => {
  const big = (bytes) => bytes.reduce((n, b) => (n << 8n) | BigInt(b), 0n);
  for (const [index, arch] of ARCHITECTURES.entries()) {
    const preimage = preimageOf(definition, arch);
    assert.equal(preimage.length, 33);
    assert.equal(preimage[0], index);
    const digest = big(preimage.subarray(1));
    assert.ok(digest < 2n ** 256n);
    assert.equal(big(preimage), BigInt(index) * 2n ** 256n + digest, "HolospaceIdentity::encode");
    // The digest does not depend on the architecture.
    assert.deepEqual(preimage.subarray(1), preimageOf(definition, ARCHITECTURES[0]).subarray(1));
  }
});

// Guarantee 5: a resume offered any snapshot but the latest is refused.
test("lifecycle: resume is refused for any snapshot other than the latest", async () => {
  const machine = lifeOf(kernels);
  await machine.step("start");
  await machine.step("suspend");
  await machine.step("resume");
  await machine.step("suspend");
  assert.deepEqual(machine.state, { phase: "suspended", saved: 2 });
  for (const older of [0, 1, 3, 1000000]) assert.equal(await machine.step("resume", older), "refused", `snapshot ${older}`);
  assert.equal(machine.state.phase, "suspended");
  assert.equal(await machine.step("resume", 2), "resumed");

  const host = createHost(kernels, { grants: always });
  const space = host.provision({ resume: true }, "riscv64", everything);
  await host.lifecycle(space, "start");
  await host.write(space, "a", "first");
  await host.lifecycle(space, "suspend");
  await host.lifecycle(space, "resume");
  await host.write(space, "a", "second");
  await host.lifecycle(space, "suspend");
  assert.equal(await host.lifecycle(space, "resume", 1), "refused", "the first snapshot is never restored once a second exists");
  assert.equal(await host.lifecycle(space, "resume"), "resumed");
  assert.equal(await host.read(space, "a"), "second");
});

test("lifecycle in the host: state survives suspend and resume, resume uses the most recent snapshot, terminate ends it", async () => {
  const host = createHost(kernels, { grants: always });
  const space = host.provision(definition, "riscv64", everything);
  await assert.rejects(host.write(space, "a", 1), { code: "host.not-running" });
  assert.equal(await host.lifecycle(space, "resume"), "refused");
  assert.equal(await host.lifecycle(space, "start"), "started");
  await host.write(space, "a", 1);
  assert.equal(await host.lifecycle(space, "suspend"), "paused");
  await assert.rejects(host.read(space, "a"), { code: "host.not-running" });
  assert.equal(await host.lifecycle(space, "resume"), "resumed");
  assert.equal(await host.read(space, "a"), 1);
  await host.write(space, "a", 2);
  await host.write(space, "b", "new");
  assert.equal(await host.lifecycle(space, "suspend"), "paused");
  assert.equal(await host.lifecycle(space, "resume"), "resumed");
  assert.deepEqual([await host.read(space, "a"), await host.read(space, "b")], [2, "new"], "the second snapshot, not the first");
  assert.equal(await host.lifecycle(space, "terminate"), "ended");
  for (const action of ["start", "suspend", "resume", "terminate"]) assert.equal(await host.lifecycle(space, action), "refused");
  await assert.rejects(host.read(space, "a"), { code: "host.not-running" });
});

test("isolation: the kernel agrees with a second reading of the spec", async () => {
  const spec = await json("./specs/isolation.json");
  const expect = reference(spec);
  for (const requester of [0, 1, 2, 999999, 1000000]) for (const owner of [0, 1, 2, 999999, 1000000]) for (const kind of ["private", "content"]) for (const op of ["read", "write"]) {
    const answer = await kernels.isolation.decide(`${requester} ${owner} ${kind} ${op}`);
    assert.equal(answer, expect({ requester, owner, kind, op }), `${requester} ${owner} ${kind} ${op}`);
    // The proved properties.
    if (kind === "private" && owner !== requester) assert.equal(answer, "deny");
    if (kind === "content" && op === "write") assert.equal(answer, "deny");
    if (kind === "private" && owner === requester) assert.equal(answer, "allow");
  }
  for (const bad of ["1000001 0 private read", "0 0 public read", "0 0 private", "-1 0 private read", "01 0 private read"]) assert.equal(await kernels.isolation.decide(bad), "invalid", bad);
});

test("isolation in the host: no holospace reads or writes another's state, and content enters only through admission", async () => {
  const host = createHost(kernels, { grants: always });
  const spaces = ARCHITECTURES.map((arch) => host.provision(definition, arch, everything));
  assert.equal(host.provision(definition, "riscv64", everything), spaces[0], "the same definition names the same holospace");
  for (const space of spaces) { await host.lifecycle(space, "start"); await host.write(space, "secret", space.arch); }
  for (const reader of spaces) for (const owner of spaces) {
    if (reader === owner) { assert.equal(await host.read(reader, "secret"), reader.arch); continue; }
    await assert.rejects(host.read(reader, "secret", owner), { code: "host.isolated" });
    await assert.rejects(host.write(reader, "secret", "overwritten", owner), { code: "host.isolated" });
  }
  for (const space of spaces) assert.equal(await host.read(space, "secret"), space.arch, "nothing was overwritten");
  await assert.rejects(host.writeContent(spaces[0], "blake3:x", new Uint8Array([1])), { code: "host.isolated" });
  const key = host.admit({ key: "blake3:x", bytes: new Uint8Array([7]) });
  for (const space of spaces) assert.deepEqual(await host.readContent(space, key), new Uint8Array([7]));
});

test("capability gate in the host: for every combination of facts the host asks the judge the right question and obeys it", async () => {
  const spec = await json("./specs/capability-gate.json");
  const expect = reference(spec);
  let cases = 0;
  for (const resource of ["show", "read", "write", "network", "secrets", "exec"]) for (const declared of [false, true]) for (const denied of [false, true]) for (const trusted of [false, true]) for (const inscope of [false, true]) for (const granted of [false, true]) for (const route of ["tab", "extension", "node"]) {
    const host = createHost(kernels, { grants: { granted: () => granted, denied: () => denied } });
    const space = host.provision({ n: cases }, "riscv64", { capabilities: declared ? [resource] : [], scopes: inscope ? { [resource]: ["in/"] } : { [resource]: ["elsewhere/"] }, trusted });
    const want = expect({ resource, declared: declared ? "yes" : "no", denied: denied ? "yes" : "no", trusted: trusted ? "yes" : "no", inscope: inscope ? "yes" : "no", granted: granted ? "yes" : "no", route });
    assert.equal(await host.gate(space, resource, "in/target", route), want);
    cases++;
  }
  assert.equal(cases, 576);
});

test("capability gate in the host: nothing happens without a grant, a deny wins, and a relayed connection is never called serverless", async () => {
  let granted = false, denied = false;
  const host = createHost(kernels, { grants: { granted: () => granted, denied: () => denied } });
  const space = host.provision(definition, "aarch64", everything);
  await host.lifecycle(space, "start");
  await assert.rejects(host.write(space, "a", 1), { code: "host.gate.ask" });
  assert.deepEqual(await host.connect(space, "https://example.org/", "tab"), { answer: "ask", open: false, serverless: false });
  granted = true;
  await host.write(space, "a", 1);
  assert.deepEqual(await host.connect(space, "https://example.org/", "tab"), { answer: "allow", open: true, serverless: true });
  for (const route of ["extension", "node"]) assert.deepEqual(await host.connect(space, "https://example.org/", route), { answer: "relayed", open: true, serverless: false });
  assert.deepEqual(await host.connect(space, "ftp://example.org/", "tab"), { answer: "deny", open: false, serverless: false }, "outside the granted scope");
  denied = true;
  await assert.rejects(host.read(space, "a"), { code: "host.gate.deny" });
  assert.equal((await host.connect(space, "https://example.org/", "node")).open, false);

  // A holospace that declares nothing, as every verified holo does today, gets nothing even when granted.
  denied = false;
  const bare = host.provision({ bare: true }, "aarch64");
  await host.lifecycle(bare, "start");
  await assert.rejects(host.write(bare, "a", 1), { code: "host.gate.deny" });
  assert.equal((await host.connect(bare, "https://example.org/")).open, false);
});

test("the journal is kept under the holospace's identity, follows its snapshots, and ends with it", async () => {
  // No grants at all: the journal is the runtime's record, so isolation is asked and the capability gate is not.
  const host = createHost(kernels);
  const a = host.provision({ app: "blake3:aa" }, "riscv64");
  const b = host.provision({ app: "blake3:aa" }, "aarch64");
  assert.notEqual(a.id, b.id);
  await assert.rejects(host.record(a, { request: "x", answer: "y" }), { code: "host.not-running" });
  for (const space of [a, b]) await host.lifecycle(space, "start");
  assert.equal(await host.record(a, { request: "1", answer: "one" }), 1);
  assert.equal(await host.record(a, { request: "2", answer: "two" }), 2);
  assert.equal(await host.record(b, { request: "other", answer: "b" }), 1);
  assert.deepEqual(host.journalOf(a).map((e) => e.answer), ["one", "two"]);
  assert.deepEqual(host.journalOf(b).map((e) => e.answer), ["b"], "one holospace's journal never holds another's entries");

  await host.lifecycle(a, "suspend");
  assert.deepEqual(host.journalOf(a), [], "a suspended holospace shows nothing");
  await assert.rejects(host.record(a, { request: "3", answer: "three" }), { code: "host.not-running" });
  await host.lifecycle(a, "resume");
  assert.deepEqual(host.journalOf(a).map((e) => e.answer), ["one", "two"], "resume restores what the suspend saved");
  await host.record(a, { request: "3", answer: "three" });
  await host.lifecycle(a, "terminate");
  assert.deepEqual(host.journalOf(a), []);
  await assert.rejects(host.record(a, { request: "4", answer: "four" }), { code: "host.not-running" });
  assert.deepEqual(host.journalOf(b).map((e) => e.answer), ["b"], "ending one holospace leaves the other untouched");
  assert.ok(host.log.every((entry) => entry.kernel !== "capabilityGate"));
});
