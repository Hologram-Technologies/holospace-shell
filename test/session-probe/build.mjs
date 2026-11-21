// Builds fixtures/SessionProbe.holo: a stateful test app. It is a test input, not a published app and
// not evidence of anything: no Prism SDK built it and no proof covers it.
//
// It is prism-code's reference Calculator holo with two members replaced and every label recomputed,
// the way prism-code's own session tests make theirs (UOR-Foundation/PrismPM, sdk/npm/prism-code/test/session.test.mjs):
//   the guest   probe.wasm, prism-code's session ABI probe: a counter and an accumulating buffer
//   the model   the same document, with the session bounds and three acceptance sessions added
// and the world contract changed to the session world, hologram:guest/core-wasm@2.
// Usage: node test/session-probe/build.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { blake3Hex } from "../../vendor/prism-code/src/blake3.mjs";

const here = (path) => new URL(path, import.meta.url);
const enc = new TextEncoder();
const dec = new TextDecoder();
const latin = { enc: (s) => Uint8Array.from(s, (c) => c.charCodeAt(0)), dec: (b) => Array.from(b, (x) => String.fromCharCode(x)).join("") };
const concat = (parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
const labelOf = (bytes) => `blake3:${blake3Hex(bytes)}`;
const u32 = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const text = (s) => [...enc.encode(s)];

const bytes = new Uint8Array(readFileSync(here("../../fixtures/Calculator.holo")));
const probe = new Uint8Array(readFileSync(here("./probe.wasm")));
const view = new DataView(bytes.buffer);
const count = view.getUint16(8, true);
const rows = Array.from({ length: count }, (_, i) => ({ kind: Number(view.getBigUint64(10 + i * 24, true)), offset: Number(view.getBigUint64(18 + i * 24, true)), length: Number(view.getBigUint64(26 + i * 24, true)) }));
const bodies = rows.map((r) => bytes.slice(r.offset, r.offset + r.length));
const SESSION = "hologram:guest/core-wasm@2";

// The extension sections: a little-endian name length, the name, then JSON.
const extension = (body) => { const n = body[0] | (body[1] << 8); return { head: body.subarray(0, 2 + n), json: JSON.parse(dec.decode(body.subarray(2 + n))) }; };
const provenance = extension(bodies[3]);
const oldGuest = provenance.json.guest_content_kappa;
const oldModel = provenance.json.model_content_kappa;
const at = (label) => bodies.findIndex((b, i) => rows[i].kind === 16 && dec.decode(b.subarray(0, 71)) === label);

// The model: the probe's bounds, and what three sessions must answer, step by step.
const model = JSON.parse(dec.decode(bodies[at(oldModel)].subarray(71)));
const step = (request, n, buffer) => ({ request: text(request), responses: [u32(n), text(buffer)] });
model.application.name = "Session probe";
model.application.core_contract &&= SESSION;
model.application.request_maximum = 64;
model.application.guest_allocation_maximum = 64;
model.application.session = { response_maximum: 256, response_count_maximum: 4, state_maximum: 256 };
model.application.acceptance_vectors = [];
model.application.acceptance_sessions = [
  [step("ab", 1, "ab"), step("c", 2, "abc"), step("d", 3, "abcd")],
  [step("x", 1, "x")],
  [step("hello", 1, "hello"), step(" world", 2, "hello world")],
];
const newModelBytes = enc.encode(JSON.stringify(model));
const newModel = labelOf(newModelBytes);
const newGuest = labelOf(probe);
const sizes = { [newGuest]: probe.length, [newModel]: newModelBytes.length };
bodies[at(oldGuest)] = concat([enc.encode(newGuest), probe]);
bodies[at(oldModel)] = concat([enc.encode(newModel), newModelBytes]);

// Every place a label is written: the manifest (binary, labels as text), the directory and the provenance.
const relabel = (s) => s.replaceAll(oldGuest, newGuest).replaceAll(oldModel, newModel);
bodies[0] = latin.enc(relabel(latin.dec(bodies[0])));
const directory = extension(bodies[2]);
const directoryJson = JSON.parse(relabel(JSON.stringify(directory.json)).replaceAll("hologram:guest/core-wasm@1", SESSION));
for (const blob of directoryJson.blobs ?? []) if (sizes[blob.kappa] !== undefined) blob.byte_length = sizes[blob.kappa];
bodies[2] = concat([directory.head, enc.encode(JSON.stringify(directoryJson))]);
const provenanceJson = JSON.parse(relabel(JSON.stringify(provenance.json)).replaceAll("hologram:guest/core-wasm@1", SESSION));
provenanceJson.application_kappa = labelOf(bodies[0]);
bodies[3] = concat([provenance.head, enc.encode(JSON.stringify(provenanceJson))]);

// Content blobs stay in ascending label order; then the table and the footer are written again.
const first = rows.findIndex((r) => r.kind === 16);
const blobs = bodies.slice(first).sort((a, b) => (latin.dec(a.subarray(0, 71)) < latin.dec(b.subarray(0, 71)) ? -1 : 1));
bodies.splice(first, blobs.length, ...blobs);
const head = new Uint8Array(10 + count * 24);
head.set(bytes.subarray(0, 10));
const table = new DataView(head.buffer);
let offset = head.length;
bodies.forEach((body, i) => {
  table.setBigUint64(10 + i * 24, BigInt(rows[i].kind), true);
  table.setBigUint64(18 + i * 24, BigInt(offset), true);
  table.setBigUint64(26 + i * 24, BigInt(body.length), true);
  offset += body.length;
});
const body = concat([head, ...bodies]);
const out = concat([body, hexToBytes(blake3Hex(body))]);
writeFileSync(here("../../fixtures/SessionProbe.holo"), out);
console.log(`fixtures/SessionProbe.holo: ${out.length} bytes, ${labelOf(out)}`);
