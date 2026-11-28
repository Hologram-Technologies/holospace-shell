// Proposes the kernel pin. Fetches each kernel holo from where kernels/kernel.json says it is published (the
// Holospace kernel, then each on-demand kernel in `onDemand`) and, when its bytes are not the pinned ones, checks
// them by the same fixed rule the shell opens a kernel with (they verify as a holo and pass every one of their own
// acceptance vectors), then writes the holos and the pin. Nothing else is decided here: whether the shell still
// agrees with the new kernels is what the tests say, and whether to take them is a person's call. Which words an
// on-demand kernel answers (`words`) is part of the pin and is kept as it is; a split that changes is pinned by hand.
//   node pin.mjs           write the new pin, if there is one
//   node pin.mjs --check   only say whether the published kernels are the pinned ones
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { kappa, openKernels, sha256 } from "./kernel.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const checkOnly = process.argv.includes("--check");
const output = async (pairs) => { if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join("")); };

const pinned = JSON.parse(await readFile(at("./kernels/kernel.json"), "utf8"));

/** One kernel as published: its bytes, label and SHA-256, and, when they are not the pinned ones, how many vectors they pass. */
async function published(kernel) {
  const response = await fetch(kernel.source, { cache: "no-store", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${kernel.source} answered ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  // The pin is the BLAKE3 label. The SHA-256 is the name the kernel's publisher lists and signs by: it is
  // written beside the label and checked with it, and is what the branch and the issue are named from.
  const label = kappa(bytes);
  const address = await sha256(bytes);
  if (label === kernel.blake3) {
    console.log(`unchanged: ${kernel.holo} is the pinned ${kernel.blake3}`);
    return { kernel, bytes, label, address, changed: false };
  }
  // The published bytes are judged before anything is written. A kernel that fails is never pinned.
  const opened = await openKernels({ holoBytes: bytes, pin: label, sha256: address });
  console.log(`published: ${kernel.holo} ${label} (${address}), verified, ${opened.vectors} of its ${opened.vectors} vectors pass`);
  console.log(`pinned:    ${kernel.blake3}`);
  return { kernel, bytes, label, address, changed: true, vectors: opened.vectors };
}

const core = await published(pinned);
const onDemand = [];
for (const kernel of pinned.onDemand ?? []) onDemand.push(await published(kernel));
const all = [core, ...onDemand];
const first = all.find((one) => one.changed);
if (!first) {
  await output({ changed: false });
  process.exit(0);
}

// The commit the kernel's page was last deployed from, as GitHub reports it. It is a note for the
// reader, not part of the pin: the pin is the BLAKE3 label.
let commit = null;
try {
  const repo = new URL(pinned.repository).pathname.slice(1);
  const headers = { accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
  const deployments = await (await fetch(`https://api.github.com/repos/${repo}/deployments?environment=github-pages&per_page=1`, { headers, signal: AbortSignal.timeout(30_000) })).json();
  if (/^[0-9a-f]{40}$/.test(deployments?.[0]?.sha ?? "")) commit = deployments[0].sha.slice(0, 7);
} catch { /* the note is left out */ }

const changedList = all.filter((one) => one.changed).map((one) => `${one.kernel.holo} blake3:${one.label.slice(7)} (${one.vectors} vectors)`).join("; ");
await output({ changed: true, blake3: first.label.slice(7), sha256: first.address.slice(7), short: first.address.slice(7, 19), commit: commit ?? "unknown", vectors: first.vectors, previous: (first.kernel.sha256 ?? "").slice(7), previous_blake3: (first.kernel.blake3 ?? "").slice(7), kernels: changedList });
if (checkOnly) process.exit(0);

// `vectors` is how many of its own acceptance vectors each kernel passed here, at release. A page that opens the
// pinned bytes takes that count instead of replaying them on every visit (kernel.mjs, pinnedCount), and
// test/kernels.test.mjs holds each count to a full replay under every build of this repository.
const pinOf = (one) => (one.changed ? { blake3: one.label, sha256: one.address, vectors: one.vectors } : { blake3: one.kernel.blake3, sha256: one.kernel.sha256, vectors: one.kernel.vectors });
for (const one of all) if (one.changed) await writeFile(at(`./${one.kernel.holo}`), one.bytes);
const next = { holo: pinned.holo, ...pinOf(core), source: pinned.source, repository: pinned.repository, commit };
if (pinned.onDemand) next.onDemand = onDemand.map((one) => ({ name: one.kernel.name, holo: one.kernel.holo, words: one.kernel.words, ...pinOf(one), source: one.kernel.source }));
await writeFile(at("./kernels/kernel.json"), JSON.stringify(next, null, 2) + "\n");
console.log(`pinned ${changedList}${commit ? ` (kernel commit ${commit})` : ""}. Run the tests before taking it.`);
