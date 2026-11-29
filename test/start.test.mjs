// What a holospace opens on (HK-16), on the pinned kernel: every row of the table the kernel's model was written
// from (test/specs/start.json), and a reading of it that is wrong is told apart.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { kernels } from "./helpers.mjs";

const spec = JSON.parse(await readFile(new URL("./specs/start.json", import.meta.url), "utf8"));
const ask = (request) => kernels.start.decide(request.slice("start ".length));

test("the pinned kernel answers every row of the start table as the table says", async () => {
  assert.equal(spec.vectors.length, spec.asked.length * spec.setting.length * spec.choice.length + 3);
  for (const { request, response } of spec.vectors.filter((vector) => vector.request.startsWith("start "))) assert.equal(await ask(request), response, request);
});

test("a named app is always opened as itself, and the start page is hidden only when the person turned it off", async () => {
  for (const setting of spec.setting) for (const choice of spec.choice) assert.equal(await kernels.start.decide(`app ${setting} ${choice}`), "app");
  assert.deepEqual([await kernels.start.decide("nothing shown none"), await kernels.start.decide("nothing hidden none"), await kernels.start.decide("welcome hidden none")], ["welcome", "project", "welcome"]);
  // A planted defect: a reading that shows the start page whatever the setting is not the kernel's.
  const wrong = (asked, setting, choice) => (asked === "nothing" && choice === "none" ? "welcome" : null);
  assert.notEqual(wrong("nothing", "hidden", "none"), await kernels.start.decide("nothing hidden none"));
  assert.equal(await kernels.start.decide("nothing shown later"), "invalid");
});
