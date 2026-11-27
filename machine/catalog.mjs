// The machines one app offers, as one record (holospace/machines/1): each operating system by name, a line
// on what it is, and the BLAKE3 label of its machine record (holospace/machine/2). An app names this record
// the way it names one machine, so its own label pins every machine it offers; the holospace lists them
// and runs the one the visitor picks.
//
//   node machine/catalog.mjs     write the record into machine/dist/kappa/ and its label into machine.json
//
// base.json's `catalog` lists the entries in the order they are offered: { id, name, line, from }, `from`
// naming the part of machine/dist/machine.json that holds the machine's label (x64, x64desktop, ...), or
// `machine` giving a label outright (a machine built elsewhere, such as a legacy PC's).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { blake3Hex } from "../vendor/prism-code/src/blake3.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const LABEL = /^blake3:[0-9a-f]{64}$/;
const canonical = (value) => (Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value));

/** The catalog record's bytes and label, from base.json's `catalog` and the machines built so far. */
export async function buildCatalog(base, built) {
  // Each entry says where its system's source is (`source`, an https URL) and under what license (`license`):
  // what it runs is others' software, and a GPL system's binary comes with its source.
  const machines = base.catalog.map(({ id, name, line, from, machine, source, license }) => {
    const label = machine ?? built[from]?.machine;
    if (!LABEL.test(label ?? "")) throw new Error(`${id}: no machine is built for ${from ?? "it"}`);
    // One URL or several (a Linux image: its kernel's and its BusyBox's), each https.
    const sources = Array.isArray(source) ? source : [source];
    if (sources.length === 0 || !sources.every((s) => /^https:\/\//.test(s ?? "")) || typeof license !== "string" || !license) throw new Error(`${id}: no source URL or no license`);
    return { id, license, line, machine: label, name, source: sources };
  });
  const bytes = Buffer.from(canonical({ machines, schema: "holospace/machines/1" }), "utf8");
  return { bytes, label: `blake3:${blake3Hex(new Uint8Array(bytes))}`, machines };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const base = JSON.parse(await readFile(at("./base.json"), "utf8"));
  const manifest = JSON.parse(await readFile(at("./dist/machine.json"), "utf8"));
  const { bytes, label, machines } = await buildCatalog(base, manifest);
  await mkdir(at("./dist/kappa"), { recursive: true });
  await writeFile(at(`./dist/kappa/${label.slice(7)}`), bytes);
  manifest.catalog = label;
  await writeFile(at("./dist/machine.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const m of machines) console.log(`${m.id}: ${m.machine}`);
  console.log(`machine/dist/kappa: the catalog is ${label}`);
}
