// Proposes the kernel pin. Fetches the kernel holo from where kernels/kernel.json says it is published
// and, when its bytes are not the pinned ones, checks them by the same fixed rule the shell opens its
// kernel with (they verify as a holo and pass every one of their own acceptance vectors), then writes
// the holo, the pin and the precache list. Nothing else is decided here: whether the shell still
// agrees with the new kernel is what the tests say, and whether to take it is a person's call.
//   node pin.mjs           write the new pin, if there is one
//   node pin.mjs --check   only say whether the published kernel is the pinned one
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { openKernels, sha256 } from "./kernel.mjs";
import { precache } from "./precache.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const checkOnly = process.argv.includes("--check");
const output = async (pairs) => { if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join("")); };

const pinned = JSON.parse(await readFile(at("./kernels/kernel.json"), "utf8"));
const response = await fetch(pinned.source, { cache: "no-store", signal: AbortSignal.timeout(60_000) });
if (!response.ok) throw new Error(`${pinned.source} answered ${response.status}`);
const bytes = new Uint8Array(await response.arrayBuffer());
const address = await sha256(bytes);

if (address === pinned.sha256) {
  console.log(`unchanged: the published kernel is the pinned ${pinned.sha256}`);
  await output({ changed: false });
  process.exit(0);
}

// The published bytes are judged before anything is written. A kernel that fails is never pinned.
const kernels = await openKernels({ holoBytes: bytes, pin: address });
console.log(`published: ${address}, verified, ${kernels.vectors} of its ${kernels.vectors} vectors pass`);
console.log(`pinned:    ${pinned.sha256}`);

// The commit the kernel's page was last deployed from, as GitHub reports it. It is a note for the
// reader, not part of the pin: the pin is the SHA-256.
let commit = null;
try {
  const repo = new URL(pinned.repository).pathname.slice(1);
  const headers = { accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
  const deployments = await (await fetch(`https://api.github.com/repos/${repo}/deployments?environment=github-pages&per_page=1`, { headers, signal: AbortSignal.timeout(30_000) })).json();
  if (/^[0-9a-f]{40}$/.test(deployments?.[0]?.sha ?? "")) commit = deployments[0].sha.slice(0, 7);
} catch { /* the note is left out */ }

await output({ changed: true, sha256: address.slice(7), short: address.slice(7, 19), commit: commit ?? "unknown", vectors: kernels.vectors, previous: pinned.sha256.slice(7) });
if (checkOnly) process.exit(0);

await writeFile(at(`./${pinned.holo}`), bytes);
await writeFile(at("./kernels/kernel.json"), JSON.stringify({ ...pinned, sha256: address, commit }, null, 2) + "\n");
await writeFile(at("./precache.json"), JSON.stringify(await precache(), null, 1) + "\n");
console.log(`pinned ${address}${commit ? ` (kernel commit ${commit})` : ""}. Run the tests before taking it.`);
