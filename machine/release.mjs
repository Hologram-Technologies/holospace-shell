// The release: every object the current catalog reaches, copied into one folder under its BLAKE3 hex, as an
// IPFS folder holds it. Left out: each machine's whole packed snapshot (snapshot.packed), which a page fetches
// only when it cannot resume a machine by name.
//   node machine/release.mjs <folder>                     stage the release
//   npx ipfs-car@3.1.0 pack <folder> --no-wrap --output release.car   its root CID is the release's
//   BUCKET=<bucket> sh machine/filebase-upload.sh release.car <name>   pin it (multipart), and print Filebase's CID
// Then the gateway URL with that CID goes first in machine/sources.json.
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const K = fileURLToPath(new URL("./dist/kappa/", import.meta.url));
const out = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./dist/machine.json", import.meta.url)), "utf8"));
const take = new Set();
const skip = new Set();
const read = (label) => (fs.existsSync(K + label.slice(7)) ? fs.readFileSync(K + label.slice(7)) : null);
const labels = (value, out = []) => {
  if (typeof value === "string" && /^blake3:[0-9a-f]{64}$/.test(value)) out.push(value);
  else if (value && typeof value === "object") for (const v of Object.values(value)) labels(v, out);
  return out;
};
take.add(manifest.catalog);
for (const m of JSON.parse(read(manifest.catalog)).machines) {
  take.add(m.machine);
  const record = JSON.parse(read(m.machine));
  if (record.snapshot?.packed) skip.add(record.snapshot.packed);
  for (const l of labels(record)) {
    take.add(l);
    if (l === record.mirror) for (const p of labels(JSON.parse(read(l)))) take.add(p);
  }
}
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
let bytes = 0, files = 0;
for (const l of take) {
  if (skip.has(l) || !fs.existsSync(K + l.slice(7))) continue;
  fs.copyFileSync(K + l.slice(7), join(out, l.slice(7)));
  bytes += fs.statSync(join(out, l.slice(7))).size;
  files++;
}
console.log(JSON.stringify({ files, MB: Math.round(bytes / 1e6), catalog: manifest.catalog }));
