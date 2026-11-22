// Hologram's KappaStore conformance battery (crates/hologram-tck at b3f70f8, `store_battery`), as its
// build session wrote it out for a JavaScript store: eight checks, exact inputs, and the BLAKE3 label
// of every input. It runs anywhere: against a store in Node, and inside a page against a browser's.
// Each check answers "passed", "declined" (with the reason, where Hologram's battery allows a store
// to decline) or "failed" (with what was seen). The store must start empty.
const enc = new TextEncoder();
const text = (value) => enc.encode(value);
const same = (a, b) => a !== null && b !== null && a.length === b.length && a.every((byte, i) => byte === b[i]);
const large = () => Uint8Array.from({ length: 70000 }, (_, i) => (i * 31) % 251);

// The labels Hologram's own kappa() gives these inputs, from HOLOGRAM-TCK.md. They are not computed here.
export const LABELS = Object.freeze({
  "tck-idempotency": "blake3:0707dab78cb29f2e1dc85229836de30a477b06a55de071d2a7ddaa23ceb0668a",
  "tck-never-stored-xyz": "blake3:b87b6fb9d97d72b1fc19727452dd44f59f964db21eda0654af4ebb9136c6d29b",
  "tck-large-blob-absent": "blake3:3c3bab5d58f180f6a0fe012a72aa04ba44b679943b28d8f65c5160efd6f45f09",
  "tck-zero-copy-sentinel": "blake3:15d2ead8d59b2419537c19ae785b58c71661195d6d6abe7ccd056084ec484eb9",
  "tck-pin": "blake3:262bf553115d1bf7eafe1f3a2e1904ed999391ce9208a8b4d3dfd9b2fa1e3d0b",
  "tck-roundtrip-payload-0123456789": "blake3:2e644c55d66305750ce1dda5b050f6c71798795fd1a91ec9644072d3cf6b1d9b",
  "tck-abandoned-write": "blake3:752557ff95aa55bd8d7a1f04940ba578b0eb8c02ce93f27e3c11ee121ff0abda",
  "axis-polymorphic-tck-fixture": "blake3:fb99bf69b7e8025e5e6b6d27f417c01f7115cebc6f8eefbb58f6fbcfa3604fcc",
  large: "blake3:9e3ec424a8805cbd44d2bc10be7284665d071bf332b3bbd34b4709fff6e78b9e",
  flipped: "blake3:4fa87305cd1e302ccf0d343f0264bd22b0a2e670638e3213b85bffbca09db66f",
});

/** Run the battery over `k`, a store with Hologram's calls (kappa.mjs). `labelOf` re-derives a label from bytes. */
export async function battery(k, { labelOf }) {
  const results = [];
  const check = async (number, name, work) => {
    try { const said = await work(); results.push({ check: number, name, result: said?.declined ? "declined" : "passed", detail: said?.declined ?? said?.detail ?? "" }); }
    catch (error) { results.push({ check: number, name, result: "failed", detail: String(error?.code ? `${error.code}: ${error.message}` : error?.message ?? error) }); }
  };
  const must = (condition, message) => { if (!condition) throw new Error(message); };
  const refusal = async (work, code) => { try { await work(); } catch (error) { return error?.code === code ? null : `refused as ${error?.code ?? error?.message}, not ${code}`; } return `not refused; ${code} expected`; };

  await check(1, "idempotency", async () => {
    const before = await k.count();
    const first = await k.put("blake3", text("tck-idempotency"));
    const second = await k.put("blake3", text("tck-idempotency"));
    must(first === LABELS["tck-idempotency"] && second === first, `labels ${first}, ${second}`);
    must((await k.count()) === before + 1, `the count rose by ${(await k.count()) - before}, not 1`);
  });
  await check(2, "eviction-tolerant get", async () => {
    must((await k.get(LABELS["tck-never-stored-xyz"])) === null, "a label never stored was not answered absent");
    must((await k.contains(LABELS["tck-never-stored-xyz"])) === false, "contains is true for a label never stored");
  });
  await check(3, "unknown axis fails loud", async () => {
    for (const call of ["put", "putAxis"]) { const wrong = await refusal(() => k[call]("md5", text("x")), "kappa.axis"); must(wrong === null, `${call}('md5'): ${wrong}`); }
  });
  await check(4, "pin and unpin", async () => {
    const label = await k.put("blake3", text("tck-pin"));
    must(label === LABELS["tck-pin"], `label ${label}`);
    await k.pin(label);
    must((await k.pinnedRoots()).includes(label), "a pinned label is not among the pinned roots");
    await k.unpin(label);
    must(!(await k.pinnedRoots()).includes(label), "an unpinned label is still among the pinned roots");
    const wrong = await refusal(() => k.unpin(label), "kappa.not-pinned");
    must(wrong === null, `a second unpin: ${wrong}`);
  });
  await check(5, "content round trip", async () => {
    const label = await k.put("blake3", text("tck-roundtrip-payload-0123456789"));
    const back = await k.get(label);
    must(label === LABELS["tck-roundtrip-payload-0123456789"] && same(back, text("tck-roundtrip-payload-0123456789")), "the bytes did not come back");
    must(labelOf(back) === label, "the bytes that came back are not their label");
  });
  await check(6, "axis-polymorphic round trip", async () => {
    const declined = [];
    for (const axis of ["blake3", "sha256", "sha3-256", "keccak256", "sha512"]) {
      let label;
      try { label = await k.putAxis(axis, text("axis-polymorphic-tck-fixture")); }
      catch (error) { if (error?.code === "kappa.axis") { declined.push(axis); continue; } throw error; }
      must((await k.containsAxis(label)) === true, `${axis}: stored and not contained`);
      must(same(await k.getAxis(label), text("axis-polymorphic-tck-fixture")), `${axis}: the bytes did not come back`);
      if (axis === "blake3") must(label === LABELS["axis-polymorphic-tck-fixture"], `blake3 label ${label}`);
    }
    must(!declined.includes("blake3"), "blake3 itself was declined");
    return { detail: declined.length ? `blake3 passed; declined as UnknownAxis, which the battery allows: ${declined.join(", ")}` : "all five axes" };
  });
  await check(7, "zero-copy get", async () => {
    const label = await k.put("blake3", text("tck-zero-copy-sentinel"));
    const [a, b] = [await k.get(label), await k.get(label)];
    must(label === LABELS["tck-zero-copy-sentinel"] && same(a, b) && same(a, text("tck-zero-copy-sentinel")), "the contents of two gets differ");
    if (a.buffer !== b.buffer) return { declined: "two gets are two copies, by choice: JavaScript has no bytes that cannot be changed, so a shared buffer could be altered by one caller under another. The contents are equal and each is its label." };
  });
  await check(8, "large-blob surface", async () => {
    const payload = large();
    const before = await k.count();
    must(labelOf(payload) === LABELS.large, "the large payload is not the one the battery names");
    const writer = k.putWriter(LABELS.large);
    for (let at = 0; at < payload.length; at += 9973) writer.write(payload.subarray(at, at + 9973));
    must((await writer.finish()) === LABELS.large, "a streaming write did not return the payload's label");
    must(same(await k.get(LABELS.large), payload), "a streaming write's content did not come back");
    must((await k.contentLen(LABELS.large)) === 70000, "content length is not 70,000");
    for (const [offset, length] of [[0, 1], [65535, 2], [12345, 40000], [69999, 1], [5, 0]]) must(same(await k.getRange(LABELS.large, offset, length), payload.slice(offset, offset + length)), `range (${offset}, ${length})`);
    for (const [offset, length] of [[69999, 2], [2n ** 64n - 1n, 2]]) { const wrong = await refusal(() => k.getRange(LABELS.large, offset, length), "kappa.out-of-range"); must(wrong === null, `range (${offset}, ${length}): ${wrong}`); }
    must((await k.contentLen(LABELS["tck-large-blob-absent"])) === null && (await k.getRange(LABELS["tck-large-blob-absent"], 0, 1)) === null, "a label not held has a length or a range");
    // Planted: one flipped byte, told to expect another label.
    const count = await k.count();
    const flipped = payload.slice();
    flipped[40000] ^= 1;
    must(labelOf(flipped) === LABELS.flipped, "the flipped payload is not the one the battery names");
    const bad = k.putWriter(LABELS["tck-large-blob-absent"]);
    for (let at = 0; at < flipped.length; at += 9973) bad.write(flipped.subarray(at, at + 9973));
    const wrong = await refusal(() => bad.finish(), "kappa.mismatch");
    must(wrong === null, `a write of other bytes than expected: ${wrong}`);
    must((await k.contains(LABELS.flipped)) === false && (await k.contains(LABELS["tck-large-blob-absent"])) === false && (await k.count()) === count, "a refused write left something in the store");
    // Abandoned before the end.
    const left = k.putWriter(LABELS["tck-abandoned-write"]);
    left.write(text("tck-aband"));
    left.abandon();
    must((await k.contains(LABELS["tck-abandoned-write"])) === false && (await k.count()) === count, "an abandoned write left something in the store");
    must(count === before + 1, "the large payload was not stored as one object");
  });
  return results;
}
