// Proposes the kernel pin. Fetches the kernel holo from where kernels/kernel.json says it is published
// and, when its bytes are not the pinned ones, checks them by the same fixed rule the shell opens its
// kernel with (they verify as a holo and pass every one of their own acceptance vectors), then writes
// the holo and the pin. Nothing else is decided here: whether the shell still
// agrees with the new kernel is what the tests say, and whether to take it is a person's call.
//   node pin.mjs           write the new pin, if there is one
//   node pin.mjs --check   only say whether the published kernel is the pinned one
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { kappa, openKernels, sha256 } from "./kernel.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const checkOnly = process.argv.includes("--check");
const output = async (pairs) => { if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join("")); };

const pinned = JSON.parse(await readFile(at("./kernels/kernel.json"), "utf8"));
const response = await fetch(pinned.source, { cache: "no-store", signal: AbortSignal.timeout(60_000) });
if (!response.ok) throw new Error(`${pinned.source} answered ${response.status}`);
const bytes = new Uint8Array(await response.arrayBuffer());
// The pin is the BLAKE3 label. The SHA-256 is the name the kernel's publisher lists and signs by: it is
// written beside the label and checked with it, and is what the branch and the issue are named from.
const label = kappa(bytes);
const address = await sha256(bytes);

if (label === pinned.blake3) {
  console.log(`unchanged: the published kernel is the pinned ${pinned.blake3}`);
  await output({ changed: false });
  process.exit(0);
}

// The published bytes are judged before anything is written. A kernel that fails is never pinned.
const kernels = await openKernels({ holoBytes: bytes, pin: label, sha256: address });
console.log(`published: ${label} (${address}), verified, ${kernels.vectors} of its ${kernels.vectors} vectors pass`);
console.log(`pinned:    ${pinned.blake3}`);

// The commit the kernel's page was last deployed from, as GitHub reports it. It is a note for the
// reader, not part of the pin: the pin is the BLAKE3 label.
let commit = null;
try {
  const repo = new URL(pinned.repository).pathname.slice(1);
  const headers = { accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
  const deployments = await (await fetch(`https://api.github.com/repos/${repo}/deployments?environment=github-pages&per_page=1`, { headers, signal: AbortSignal.timeout(30_000) })).json();
  if (/^[0-9a-f]{40}$/.test(deployments?.[0]?.sha ?? "")) commit = deployments[0].sha.slice(0, 7);
} catch { /* the note is left out */ }

await output({ changed: true, blake3: label.slice(7), sha256: address.slice(7), short: address.slice(7, 19), commit: commit ?? "unknown", vectors: kernels.vectors, previous: (pinned.sha256 ?? "").slice(7), previous_blake3: (pinned.blake3 ?? "").slice(7) });
if (checkOnly) process.exit(0);

await writeFile(at(`./${pinned.holo}`), bytes);
// `vectors` is how many of its own acceptance vectors the kernel passed here, at release. A page that opens the
// pinned bytes takes that count instead of replaying them on every visit (holospace.mjs), and
// test/kernels.test.mjs holds the count to a full replay under every build of this repository.
await writeFile(at("./kernels/kernel.json"), JSON.stringify({ holo: pinned.holo, blake3: label, sha256: address, vectors: kernels.vectors, source: pinned.source, repository: pinned.repository, commit }, null, 2) + "\n");
console.log(`pinned ${label}${commit ? ` (kernel commit ${commit})` : ""}. Run the tests before taking it.`);
