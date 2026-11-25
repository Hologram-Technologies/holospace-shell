// The machine's apk mirror: Alpine's signed indexes and the packages a chosen set needs (apk-closure.mjs),
// each published under its BLAKE3 label, and a list naming them by the path apk asks for
// ("alpine/v3.24/main/x86_64/htop-3.4.1-r0.apk"). A page serves the guest's apk from it (machine-net.mjs);
// apk checks every package against Alpine's own signature, as from any mirror.
//
// base.json's x64.mirror: { base, repos, arch, packages, index: { <repo>: sha256 } }. The indexes are pinned
// by SHA-256, so the build is the same build as long as Alpine's index is the one pinned; --pin takes the
// current one.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { closure } from "./apk-closure.mjs";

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
