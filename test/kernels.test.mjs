// Differential tests: each kernel as the shell runs it (the published holo)
// against its original spec applied directly, over every request the spec
// admits. Then each guarantee, checked on the holo's own answers, and the
// refusals the shell must make before the kernel answers at all.
import assert from "node:assert/strict";
import test from "node:test";
import { onDemandOf, openKernels, sha256 } from "../kernel.mjs";
import { SPECS, bytes, everyRequest, json, kernels, line, onDemand, pinned, reference } from "./helpers.mjs";

for (const [key, path] of Object.entries(SPECS)) {
  const spec = await json(path);
  const requests = everyRequest(spec);

  test(`${spec.name}: the holo agrees with the spec on all ${requests.length} requests`, async () => {
    const expect = reference(spec);
    for (const request of requests) {
      assert.equal(await kernels[key].decide(line(spec, request)), expect(request), line(spec, request));
    }
  });

  test(`${spec.name}: every guarantee holds on the holo's answers`, async () => {
    for (const property of spec.properties) {
      for (const request of requests) {
        const applies = property.when.every((c) => (c.op === "is" ? request[c.field] === c.value : c.op === "is not" ? request[c.field] !== c.value : assert.fail(c.op)));
        if (!applies) continue;
        const answer = await kernels[key].decide(line(spec, request));
        if (property.kind === "never") assert.notEqual(answer, property.then, `${property.id}: ${line(spec, request)}`);
        else assert.equal(answer, property.then, `${property.id}: ${line(spec, request)}`);
      }
    }
  });

  test(`${spec.name}: a request outside the fields is invalid, never an outcome`, async () => {
    const good = line(spec, requests[0]);
    for (const bad of ["", good + " extra", good.split(" ").slice(1).join(" "), good.replace(/^\S+/, "nonsense"), good.toUpperCase(), " " + good]) {
      assert.equal(await kernels[key].decide(bad), "invalid", JSON.stringify(bad));
    }
  });
}

test("the kernel is refused unless its bytes are the pinned, verified ones", async () => {
  const good = await bytes(`../${pinned.holo}`);
  await assert.rejects(openKernels({ holoBytes: good, pin: "sha256:" + "0".repeat(64) }), { code: "kernel.pin" });
  const altered = good.slice();
  altered[altered.length >> 1] ^= 1;
  await assert.rejects(openKernels({ holoBytes: altered, pin: pinned.blake3, sha256: pinned.sha256 }), { code: "kernel.pin" });
  // The pin is the BLAKE3 label. A SHA-256 in its place is not a pin, even the right one.
  const whole = await bytes(`../${pinned.holo}`);
  await assert.rejects(openKernels({ holoBytes: whole, pin: pinned.sha256 }), { code: "kernel.pin" });
  await assert.rejects(openKernels({ holoBytes: whole, pin: undefined }), { code: "kernel.pin" });
  // The second name is checked when it is given: the right label with a wrong SHA-256 beside it is refused.
  await assert.rejects(openKernels({ holoBytes: whole, pin: pinned.blake3, sha256: `sha256:${"0".repeat(64)}` }), { code: "kernel.pin" });
  // The label alone is enough.
  const opened = await openKernels({ holoBytes: whole, pin: pinned.blake3 });
  assert.deepEqual([opened.address, opened.sha256], [pinned.blake3, pinned.sha256]);
  // Even with a pin that matches the altered bytes, they do not verify as a holo.
  await assert.rejects(openKernels({ holoBytes: altered, pin: await sha256(altered) }));
});

// The release check a visit relies on: a page that opens the pinned bytes takes kernel.json's vector count
// instead of replaying the vectors (holospace.mjs). This replays them all, under this build, on every run.
test("each pinned kernel passes exactly as many of its own vectors as its pin records", async () => {
  for (const kernel of [pinned, ...(pinned.onDemand ?? [])]) {
    assert.ok(Number.isSafeInteger(kernel.vectors) && kernel.vectors > 0, `kernel.json records ${kernel.vectors} vectors for ${kernel.holo}`);
    const opened = await openKernels({ holoBytes: await bytes(`../${kernel.holo}`), pin: kernel.blake3, sha256: kernel.sha256 });
    assert.equal(opened.vectors, kernel.vectors, kernel.holo);
  }
});

// The split: the Holospace kernel answers what every visit needs before an app runs, and each on-demand kernel is its
// own holo, fetched and opened by the same fixed rule only when one of its words is first asked.
test("an on-demand kernel is fetched only when one of its words is first asked, and once", async () => {
  assert.ok((pinned.onDemand ?? []).length > 0, "the pin names an on-demand kernel");
  const fetched = [];
  const later = onDemandOf(pinned, async (path) => { fetched.push(path); return bytes(`../${path}`); });
  const opened = await openKernels({ holoBytes: await bytes(`../${pinned.holo}`), pin: pinned.blake3, sha256: pinned.sha256, vectors: pinned.vectors, onDemand: later });
  for (const name of ["launchVerdict", "admission", "isolation", "capabilityGate", "lifecycle"]) assert.equal(opened[name].source, "holo", name);
  assert.equal(await opened.launchVerdict.decide("intact match consistent passed absent"), "verified");
  assert.deepEqual(fetched, []);
  const asked = await Promise.all([opened.ideBoundary.decide("own sandboxed files allow"), opened.command.decide("table yes inside"), opened.routing.decide("own present current")]);
  assert.deepEqual(asked, ["allow", "run", "serve"]);
  assert.deepEqual(fetched, [pinned.onDemand[0].holo]);
});

test("the Holospace kernel answers an on-demand kernel's words invalid, and the work kernel the Holospace kernel's", async () => {
  const alone = await openKernels({ holoBytes: await bytes(`../${pinned.holo}`), pin: pinned.blake3, sha256: pinned.sha256, vectors: pinned.vectors });
  assert.equal(await alone.ideBoundary.decide("own sandboxed files allow"), "invalid");
  const work = pinned.onDemand[0];
  const workAlone = await openKernels({ holoBytes: await bytes(`../${work.holo}`), pin: work.blake3, sha256: work.sha256, vectors: work.vectors });
  assert.equal(await workAlone.launchVerdict.decide("intact match consistent passed absent"), "invalid");
});

test("an on-demand kernel is refused unless its bytes are the pinned, verified ones, and tried again at the next ask", async () => {
  let alter = true;
  const later = onDemandOf(pinned, async (path) => {
    const data = await bytes(`../${path}`);
    if (alter) data[data.length >> 1] ^= 1;
    return data;
  });
  const opened = await openKernels({ holoBytes: await bytes(`../${pinned.holo}`), pin: pinned.blake3, sha256: pinned.sha256, vectors: pinned.vectors, onDemand: later });
  await assert.rejects(opened.ideBoundary.decide("own sandboxed files allow"), { code: "kernel.pin" });
  alter = false;
  assert.equal(await opened.ideBoundary.decide("own sandboxed files allow"), "allow");
  const named = onDemandOf({ onDemand: [{ ...pinned.onDemand[0], sha256: `sha256:${"0".repeat(64)}` }] }, (path) => bytes(`../${path}`));
  const second = await openKernels({ holoBytes: await bytes(`../${pinned.holo}`), pin: pinned.blake3, vectors: pinned.vectors, onDemand: named });
  await assert.rejects(second.process.decide("unverified none none"), { code: "kernel.pin" });
});

// Timed on requests this kernel has not been asked before, so each is the guest's own work, not an answer kept.
test("a kernel decision is within the 1 ms budget", async () => {
  const fresh = await openKernels({ holoBytes: await bytes(`../${pinned.holo}`), pin: pinned.blake3, sha256: pinned.sha256 });
  const spec = await json(SPECS.launchVerdict);
  const asked = everyRequest(spec).map((request) => line(spec, request));
  const started = performance.now();
  for (const request of asked) await fresh.launchVerdict.decide(request);
  const each = (performance.now() - started) / asked.length;
  console.log(`# kernel decision: ${each.toFixed(4)} ms over ${asked.length} requests`);
  assert.ok(each < 1, `${each} ms`);
});

// Every instance of the guest reserves about 10 GiB of address space until it is collected, and a page asks the
// same few questions hundreds of times. A request asked again is answered with the kernel's own answer to it, kept,
// and no instance is made for it; a request not asked before is put to the guest.
test("a request asked again is answered as the kernel answered it, with no new instance of its guest", async () => {
  const fresh = await openKernels({ holoBytes: await bytes(`../${pinned.holo}`), pin: pinned.blake3, sha256: pinned.sha256 });
  const Instance = WebAssembly.Instance;
  let made = 0;
  WebAssembly.Instance = new Proxy(Instance, { construct(target, args) { made += 1; return Reflect.construct(target, args); } });
  try {
    const spec = await json(SPECS.capabilityGate);
    const requests = everyRequest(spec);
    const [one, two] = requests.map((request) => line(spec, request));
    const answers = new Set();
    for (let i = 0; i < 200; i++) answers.add(await fresh.capabilityGate.decide(one));
    assert.equal(made, 1);
    assert.deepEqual([...answers], [reference(spec)(requests[0])]);
    assert.equal(await fresh.capabilityGate.decide(two), reference(spec)(requests[1]));
    assert.equal(made, 2);
    // The same words to another kernel are another request.
    await fresh.lifecycle.decide(one);
    assert.equal(made, 3);
  } finally { WebAssembly.Instance = Instance; }
});

test("loadArchive takes a parse already made only when the reader made it: a forged or copied one is read again from its bytes", async () => {
  const { isParsedArchive, loadArchive, parseArchiveAsync } = await import("../vendor/prism-code/src/index.mjs");
  const holo = await bytes("../kernels/holospace-kernel.holo");
  const parsed = await parseArchiveAsync(holo);
  assert.equal(isParsedArchive(parsed), true);
  assert.equal(isParsedArchive({ ...parsed }), false, "a copy is not a parse the reader made");
  // A copy that claims its checks passed is not taken as one: loadArchive reads it again, and an object is no holo.
  const forged = { ...parsed, verification: { ...(parsed.verification ?? {}), footer: true } };
  await assert.rejects(loadArchive(forged, { capabilities: null, capabilitySet: undefined, allowUnverified: false }));
});
