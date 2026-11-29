// The Prism shell's toolchain pin: prism-code's release as npm publishes it, the bytes `npx prism-code@<version>` runs.
//
//   node toolchain/pin.mjs [--version <v>]   pin prism-code@<v> (npm's latest by default): write toolchain/listing.json,
//                                            toolchain/kappa/ and toolchain-pin.mjs
//   node toolchain/pin.mjs --check           exit 1 when npm's prism-code@latest is newer than the pinned version,
//                                            and say how to re-pin; exit 0 when the pin is current
//
// What is pinned: the release tarball, held to the integrity npm states for it; from it, every file the shell's
// init, check, build, verify and inspect run (prism-code's modules, from the entries below with every module they
// import; the evaluator guest; the canonical template and the starter page init writes), each by its BLAKE3 label.
// LexLean is the one prism-code pins (src/journey/lexlean-wasm.mjs LEXLEAN_WASM.kappa), taken gzipped from the IDE
// ide.json pins, whose own pin must name the same module. The listing names each file by label; a file the IDE's κ
// folder (ide.json's source and store) does not serve is kept here, in toolchain/kappa/<hex>, and served beside the
// shell. Nothing is trusted by where it is read from: the shell holds every file to its label again.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { labelOf } from "../store.mjs";
import { staticImportsOf } from "../toolchain-job.mjs";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const REGISTRY = "https://registry.npmjs.org/prism-code";
export const SCHEMA = "holospace/toolchain/2";
/** The modules a job imports, under the package's src/; what they import is taken with them. */
export const ENTRIES = Object.freeze([
  "journey/build-core.mjs", "journey/toolchain.mjs", "journey/prove-core.mjs", "journey/lexlean-core.mjs", "journey/model-guest.mjs",
  "journey/model-eval.mjs", "journey/relock.mjs", "contract-rules.mjs", "design/gate.mjs", "inspect.mjs", "version.mjs",
]);
const EVALUATOR = "src/journey/guest/evaluator.wasm";
const TEMPLATE = "templates/canonical/";
const STARTER_PAGE = "templates/view/";

/** Compare two versions a.b.c: negative when a is older. */
export function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map(Number);
  const pb = String(b).split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i += 1) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** npm's record of prism-code at `version` ("latest" by default): { version, tarball, integrity }. */
export async function npmRelease(version = "latest", { fetch = globalThis.fetch } = {}) {
  const response = await fetch(`${REGISTRY}/${version}`, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${REGISTRY}/${version} answered ${response.status}`);
  const record = await response.json();
  return { version: record.version, tarball: record.dist.tarball, integrity: record.dist.integrity };
}

/** The steps that re-pin the toolchain, as a person or an agent runs them. */
export const REPIN_STEPS = (version) => [
  `  1. node toolchain/pin.mjs --version ${version}     pins prism-code@${version}: toolchain/listing.json, toolchain/kappa/, toolchain-pin.mjs`,
  "  2. if ide.json's IDE carries an older prism-code, re-pin it too (its listing's edit/prism-code/version.mjs is checked)",
  "  3. npm test, then npm run test:browser                 the parity test builds `npx prism-code@<version> init` here and there",
  "  4. commit toolchain/, toolchain-pin.mjs and ide.json together",
].join("\n");

/** The files of a .tgz, path -> bytes, the package's own folder ("package/") left off. */
function untar(gz) {
  const tar = gunzipSync(gz);
  const files = new Map();
  let longName = null;
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const text = (from, length) => new TextDecoder().decode(header.subarray(from, from + length)).replace(/\0.*$/s, "");
    const size = parseInt(text(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const body = tar.subarray(at + 512, at + 512 + size);
    let name = longName ?? (text(345, 155) ? `${text(345, 155)}/${text(0, 100)}` : text(0, 100));
    longName = null;
    if (type === "x") {
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(new TextDecoder().decode(body))?.[1];
      if (path) longName = path;
    } else if (type === "0" || type === "\0") {
      files.set(name.replace(/^package\//, ""), new Uint8Array(body));
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** The release's files, its tarball held to npm's integrity. */
export async function releaseFiles(release, { fetch = globalThis.fetch } = {}) {
  const response = await fetch(release.tarball, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`${release.tarball} answered ${response.status}`);
  const gz = new Uint8Array(await response.arrayBuffer());
  const [algorithm, digest] = release.integrity.split("-");
  if (createHash(algorithm).update(gz).digest("base64") !== digest) throw new Error(`${release.tarball} is not the ${release.integrity} npm states`);
  return untar(gz);
}

/** The listing of what the shell takes from the release, and the bytes of each file: { listing, bytes: Map(label -> bytes) }. */
export async function listingOf(release, files, { ide, ideListing, served }) {
  const bytes = new Map();
  const entries = {};
  const add = (path, data) => {
    const label = labelOf(data);
    bytes.set(label, data);
    entries[path] = { kappa: label, bytes: data.length };
  };
  const visit = (path) => {
    const at = `src/${path}`;
    if (entries[at]) return;
    if (!files.has(at)) throw new Error(`${at} is imported and is not a file of prism-code ${release.version}`);
    add(at, files.get(at));
    for (const next of staticImportsOf(path, files.get(at))) visit(next);
  };
  for (const entry of ENTRIES) visit(entry);
  add(EVALUATOR, files.get(EVALUATOR));
  for (const [path, data] of files) if (path.startsWith(TEMPLATE) || path.startsWith(STARTER_PAGE)) add(path, data);
  // LexLean: the module prism-code pins, gzipped as the IDE serves it, and the IDE's own pin of it the same.
  const lexleanText = new TextDecoder().decode(files.get("src/journey/lexlean-wasm.mjs"));
  const kappa = /kappa:\s*'(blake3:[0-9a-f]{64})'/.exec(lexleanText)?.[1];
  const idePin = JSON.parse(new TextDecoder().decode(await served(ideListing.files["edit/pin.json"].kappa)));
  if (!kappa || idePin.kappa !== kappa) throw new Error(`prism-code ${release.version} pins LexLean ${kappa}, and the IDE ${ide.label} serves ${idePin.kappa}`);
  const gz = ideListing.files["edit/lexlean.wasm.gz"];
  entries["lexlean.wasm.gz"] = { kappa: gz.kappa, bytes: gz.bytes };
  const listing = {
    schema: SCHEMA,
    prismCode: { version: release.version, tarball: release.tarball, integrity: release.integrity },
    source: ide.source, store: ide.store,
    root: "src/", entries: [...ENTRIES], evaluator: EVALUATOR, template: `${TEMPLATE}index.json`, starterPage: STARTER_PAGE,
    lexlean: { file: "lexlean.wasm.gz", kappa, encoding: "gzip" },
    files: Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
  return { listing, bytes };
}

async function main() {
  const args = process.argv.slice(2);
  const pinned = (await import("../toolchain-pin.mjs")).TOOLCHAIN;
  if (args.includes("--check")) {
    const latest = await npmRelease("latest");
    const behind = compareVersions(pinned.prismCode, latest.version) < 0;
    console.log(behind
      ? `prism-code ${latest.version} is npm's latest, and the shell's toolchain pins ${pinned.prismCode}. To re-pin:\n${REPIN_STEPS(latest.version)}`
      : `current: the shell's toolchain pins prism-code ${pinned.prismCode}, npm's latest is ${latest.version}`);
    process.exit(behind ? 1 : 0);
  }
  const asked = args.includes("--version") ? args[args.indexOf("--version") + 1] : "latest";
  const release = await npmRelease(asked);
  const files = await releaseFiles(release);
  const ide = JSON.parse(await readFile(here("../ide.json"), "utf8"));
  const kappaUrl = (label) => `${ide.source}${ide.store}${label.slice("blake3:".length)}`;
  const served = async (label) => {
    const response = await fetch(kappaUrl(label), { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`${kappaUrl(label)} answered ${response.status}`);
    const data = new Uint8Array(await response.arrayBuffer());
    if (labelOf(data) !== label) throw new Error(`${kappaUrl(label)} is not ${label}`);
    return data;
  };
  const ideListing = JSON.parse(new TextDecoder().decode(await served(ide.label)));
  const ideVersion = /VERSION = '([^']+)'/.exec(new TextDecoder().decode(await served(ideListing.files["edit/prism-code/version.mjs"].kappa)))?.[1];
  if (ideVersion !== release.version) console.warn(`note: the IDE ide.json pins carries prism-code ${ideVersion}, and this pins ${release.version}`);
  const { listing, bytes } = await listingOf(release, files, { ide, ideListing, served });
  // What the IDE's κ folder does not serve is kept here.
  const own = here("./kappa/");
  await rm(own, { recursive: true, force: true });
  await mkdir(own, { recursive: true });
  for (const [path, file] of Object.entries(listing.files)) {
    if (path === listing.lexlean.file) continue;
    const response = await fetch(kappaUrl(file.kappa), { method: "HEAD", signal: AbortSignal.timeout(60_000) });
    if (response.ok) continue;
    file.own = true;
    await writeFile(`${own}${file.kappa.slice("blake3:".length)}`, bytes.get(file.kappa));
  }
  const text = `${JSON.stringify(listing, null, 1)}\n`;
  await writeFile(here("./listing.json"), text);
  const label = labelOf(new TextEncoder().encode(text));
  const pin = await readFile(here("../toolchain-pin.mjs"), "utf8");
  await writeFile(here("../toolchain-pin.mjs"), pin
    .replace(/label: "blake3:[0-9a-f]{64}"/, `label: "${label}"`)
    .replace(/prismCode: "[^"]+"/, `prismCode: "${release.version}"`));
  const kept = (await readdir(own)).length;
  console.log(`pinned prism-code ${release.version}: toolchain/listing.json ${label}, ${Object.keys(listing.files).length} files, ${kept} kept in toolchain/kappa/`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:path")).resolve(process.argv[1])) await main();
