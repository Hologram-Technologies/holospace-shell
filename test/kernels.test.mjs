// Differential tests: each kernel as the shell runs it (the published holo)
// against its original spec applied directly, over every request the spec
// admits. Then each guarantee, checked on the holo's own answers, and the
// refusals the shell must make before the kernel answers at all.
import assert from "node:assert/strict";
import test from "node:test";
import { openKernels, sha256 } from "../kernel.mjs";
import { SPECS, bytes, everyRequest, json, kernels, line, pinned, reference } from "./helpers.mjs";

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
  await assert.rejects(openKernels({ holoBytes: altered, pin: pinned.sha256 }), { code: "kernel.pin" });
  // Even with a pin that matches the altered bytes, they do not verify as a holo.
  await assert.rejects(openKernels({ holoBytes: altered, pin: await sha256(altered) }));
});

test("a kernel decision is within the 1 ms budget", async () => {
  const started = performance.now();
  for (let i = 0; i < 500; i++) await kernels.launchVerdict.decide("intact match consistent passed absent");
  const each = (performance.now() - started) / 500;
  console.log(`# kernel decision: ${each.toFixed(4)} ms`);
  assert.ok(each < 1, `${each} ms`);
});
