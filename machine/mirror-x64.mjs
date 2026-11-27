// The machine's apk mirror: Alpine's signed indexes and the packages a chosen set needs (apk-closure.mjs),
// each published under its BLAKE3 label, and a list naming them by the path apk asks for
// ("alpine/v3.24/main/x86_64/htop-3.4.1-r0.apk"). A page serves the guest's apk from it (machine-net.mjs);
// apk checks every package against Alpine's own signature, as from any mirror.
//
// base.json's x64.mirror: { base, repos, arch, packages, index: { <repo>: sha256 } }. The indexes are pinned
// by SHA-256, so the build is the same build as long as Alpine's index is the one pinned; --pin takes the
// current one. With `list` (the BLAKE3 label of the pinned mirror's list) and `from` (a place serving objects by
// their BLAKE3 hex, such as the IPFS release), a build takes the pinned mirror from there, not from Alpine.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { closure } from "./apk-closure.mjs";
import { blake3Hex } from "../vendor/prism-code/src/blake3.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A file from the tar inside an APKINDEX.tar.gz (two gzip members: the signature, then the index). */
function tarFile(gz, wanted) {
  const tar = gunzipSync(gz);
  for (let o = 0; o + 512 <= tar.length; ) {
    const name = tar.subarray(o, o + 100).toString("latin1").replace(/\0.*$/s, "");
    if (!name) { o += 512; continue; }
    const size = parseInt(tar.subarray(o + 124, o + 136).toString("latin1").replace(/\0.*$/s, "").trim() || "0", 8);
    if (name === wanted) return tar.subarray(o + 512, o + 512 + size).toString("utf8");
    o += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`no ${wanted} in the index`);
}

/** The pinned mirror from its list, each object fetched by its BLAKE3 hex from `mirror.from` (or the cache). */
async function pinnedMirror(mirror, { put, cache }) {
  const byLabel = async (label) => {
    const cached = `${cache}/${label.slice(7)}`;
    let bytes = await readFile(cached).catch(() => null);
    if (!bytes || `blake3:${blake3Hex(new Uint8Array(bytes))}` !== label) {
      const url = `${mirror.from.replace(/\/?$/, "/")}${label.slice(7)}`;
      // A public gateway rate-limits (429) and may be slow with an object it has not served in a while: up to
      // eight tries, waiting as long as it asks (Retry-After), else twice as long each time, from 2 s.
      for (let attempt = 1; ; attempt++) {
        let wait = 2000 * 2 ** (attempt - 1);
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
          if (response.ok) { bytes = Buffer.from(await response.arrayBuffer()); break; }
          const after = Number(response.headers.get("retry-after"));
          if (after > 0) wait = Math.min(after * 1000, 120_000);
          if (response.status !== 429 && response.status < 500) throw Object.assign(new Error(`${url} answered ${response.status}`), { final: true });
          if (attempt === 8) throw new Error(`${url} answered ${response.status}`);
        } catch (error) {
          if (error.final || attempt === 8) throw error;
        }
        await new Promise((done) => setTimeout(done, wait));
      }
      if (`blake3:${blake3Hex(new Uint8Array(bytes))}` !== label) throw new Error(`${url} is not ${label}`);
      await writeFile(cached, bytes);
    }
    return bytes;
  };
  const listBytes = await byLabel(mirror.list);
  const { files } = JSON.parse(listBytes.toString("utf8"));
  const prefix = new URL(mirror.base).pathname.replace(/^\/+|\/+$/g, "");
  const index = {};
  let bytes = 0;
  let packages = 0;
  for (const [path, label] of Object.entries(files)) {
    const content = await byLabel(label);
    if ((await put(content)) !== label) throw new Error(`${path} was not published as ${label}`);
    const repo = mirror.repos.find((r) => path === `${prefix}/${r}/${mirror.arch}/APKINDEX.tar.gz`);
    if (repo) {
      index[repo] = sha256(content);
      if (mirror.index?.[repo] && index[repo] !== mirror.index[repo]) throw new Error(`the pinned mirror's ${repo} index is ${index[repo]}, not the pinned ${mirror.index[repo]}`);
    } else { bytes += content.length; packages++; }
  }
  if ((await put(listBytes)) !== mirror.list) throw new Error("the mirror's list was not published as its label");
  return { label: mirror.list, files, packages, bytes, index };
}

async function cachedFetch(url, cached, want = null) {
  let bytes = await readFile(cached).catch(() => null);
  if (bytes && (!want || sha256(bytes) === want)) return bytes;
  const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  bytes = Buffer.from(await response.arrayBuffer());
  await writeFile(cached, bytes);
  return bytes;
}

/**
 * Fetch and publish the mirror. `put(bytes)` publishes one object and resolves to its label; `cache` is a
 * folder for what was fetched. Resolves to { label, files, packages, bytes, index }, `index` the SHA-256
 * of each repository's APKINDEX.tar.gz as fetched (for --pin).
 */
export async function buildMirror(mirror, { put, cache, pinning = false }) {
  await mkdir(cache, { recursive: true });
  // A pinned mirror is rebuilt from its list, every file held to its label: Alpine replaces its indexes and drops
  // superseded packages, so its own servers cannot give the pinned mirror back. --pin takes Alpine's current one.
  if (!pinning && mirror.list && mirror.from) return pinnedMirror(mirror, { put, cache });
  const prefix = new URL(mirror.base).pathname.replace(/^\/+|\/+$/g, "");
  const files = {};
  const indexes = [];
  const index = {};
  for (const repo of mirror.repos) {
    const url = `${mirror.base}/${repo}/${mirror.arch}/APKINDEX.tar.gz`;
    const want = pinning ? null : mirror.index?.[repo] ?? null;
    const gz = await cachedFetch(url, `${cache}/${repo}-APKINDEX.tar.gz`, want);
    index[repo] = sha256(gz);
    if (want && index[repo] !== want) throw new Error(`Alpine's ${repo} index is ${index[repo]}, not the pinned ${want}: run with --pin to take the current one`);
    files[`${prefix}/${repo}/${mirror.arch}/APKINDEX.tar.gz`] = await put(gz);
    indexes.push({ repo, text: tarFile(gz, "APKINDEX") });
  }
  const { packages, missing } = closure(indexes, mirror.packages);
  if (missing.length) throw new Error(`no package provides ${missing.join(", ")}`);
  let bytes = 0;
  for (const p of packages) {
    const apk = await cachedFetch(`${mirror.base}/${p.repo}/${mirror.arch}/${p.file}`, `${cache}/${p.file}`);
    files[`${prefix}/${p.repo}/${mirror.arch}/${p.file}`] = await put(apk);
    bytes += apk.length;
  }
  const list = Buffer.from(JSON.stringify({ files: Object.fromEntries(Object.entries(files).sort()) }));
  return { label: await put(list), files, packages: packages.length, bytes, index };
}
