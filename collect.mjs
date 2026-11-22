// Collects the compatibility corpus: every app in the Prism registry's index.
// The index names each holo by SHA-256, so each is fetched by name through
// the admission kernel: bytes that do not re-derive to the name are never
// kept. Writes corpus/holos/<sha256>.holo and corpus/manifest.json.
// The corpus is other people's published bytes: it is data, never imported.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { openKernels } from "./kernel.mjs";
import { fetchByName } from "./open.mjs";

const REGISTRY = "https://registry.uor.foundation/index/";
const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const json = async (path) => JSON.parse(await readFile(at(path), "utf8"));
const get = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

const pinned = await json("./kernels/kernel.json");
const kernels = await openKernels({ holoBytes: new Uint8Array(await readFile(at(`./${pinned.holo}`))), pin: pinned.blake3, sha256: pinned.sha256 ?? null });

const pointer = JSON.parse(new TextDecoder().decode(await get(REGISTRY + "current.json")));
const indexBytes = await get(REGISTRY + pointer.path);
if (createHash("sha256").update(indexBytes).digest("hex") !== pointer.sha256) throw new Error("the index is not the one the pointer names");
const index = JSON.parse(new TextDecoder().decode(indexBytes));

await mkdir(at("./corpus/holos"), { recursive: true });
const apps = [];
for (const app of index.apps) {
  const entry = { name: app.name, live: app.live, repository: app.repository, url: app.holo?.url ?? null, sha256: app.holo?.sha256 ?? null, bytes: app.holo?.bytes ?? null, fingerprint: app.fingerprint ?? null, examples: app.examples ?? null, key: null, collected: false, reason: null };
  try {
    if (!/^[0-9a-f]{64}$/.test(entry.sha256 ?? "") || !/^https:\/\//.test(entry.url ?? "")) throw Object.assign(new Error("the index gives no holo URL and SHA-256"), { code: "index.entry" });
    const admitted = await fetchByName(`sha256:${entry.sha256}`, [entry.url], kernels, { stage: "import", fetchBytes: get });
    await writeFile(at(`./corpus/holos/${entry.sha256}.holo`), admitted.bytes);
    Object.assign(entry, { key: admitted.key, collected: true, bytes: admitted.bytes.length });
  } catch (error) {
    entry.reason = error.code ?? error.message;
  }
  console.log(`${entry.collected ? "kept   " : "skipped"} ${entry.name}${entry.reason ? `: ${entry.reason}` : ""}`);
  apps.push(entry);
}
await writeFile(at("./corpus/manifest.json"), JSON.stringify({ registry: REGISTRY, index: pointer.sha256, collected: new Date().toISOString().slice(0, 10), apps }, null, 1) + "\n");
console.log(`${apps.filter((a) => a.collected).length} of ${apps.length} kept, index ${pointer.sha256.slice(0, 12)}`);
