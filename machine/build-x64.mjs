// Builds the x86-64 Linux machine's published snapshot: real Alpine Linux, booted once here on
// Hologram's own x86-64 core, the way Alpine boots on a computer. A visitor never boots it; the page
// resumes this snapshot.
//
// The one input besides the emulator is Alpine's official virt ISO, used only with the SHA-256 Alpine
// publishes for it. Its own kernel and initramfs are taken out of it, and it is attached, as it is, as the
// machine's disk. Alpine's init finds it as its boot media, installs Alpine's base packages from it,
// mounts its modules (modloop) and starts OpenRC; this script then logs in as root, mounts the shared
// workspace with Alpine's own mount, and takes the snapshot at the shell prompt.
//
//   node machine/build-x64.mjs          build it into machine/dist/, refusing a snapshot that is not the pinned one
//   node machine/build-x64.mjs --pin    build, and record the snapshot's hash in machine/base.json
//
// machine/build.mjs runs this as its last step. Run on its own, it adds its part to the manifest
// machine/dist/machine.json already holds and leaves the rest as it is.
//
// The emulator is used only with its pinned SHA-256 too. Until Hologram's site publishes an emulator with
// this x86-64 core (its x87 unit and the initramfs boot), HOLOGRAM_PKG names a folder holding a build of it
// (wasm-pack's output), and those files are used only if they have the pinned SHA-256 all the same.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { blake3Hex } from "../vendor/prism-code/src/blake3.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const CHUNK = 2_000_000;

/** Boot the machine, check or pin its snapshot, write its files into machine/dist/, and return its part of the manifest. */
export async function buildX64(base, { pinning = false } = {}) {
  const x64 = base.x64;
  await mkdir(at("./cache"), { recursive: true });
  await mkdir(at("./dist"), { recursive: true });
  const files = {};
  for (const [name, { path, url, sha256: want }] of Object.entries(x64.files)) {
    const cached = at(`./cache/x64-${name}`);
    let bytes = await readFile(cached).catch(() => null);
    if (!bytes || sha256(bytes) !== want) {
      const local = process.env.HOLOGRAM_PKG && name.startsWith("emulator.")
        ? await readFile(join(process.env.HOLOGRAM_PKG, path.slice(path.lastIndexOf("/") + 1))).catch(() => null)
        : null;
      if (local) bytes = local;
      else {
        // A file with a `url` of its own comes from there; the rest from Hologram's site.
        const from = url ?? x64.source + path;
        const response = await fetch(from, { signal: AbortSignal.timeout(300_000) });
        if (!response.ok) throw new Error(`${from} answered ${response.status}`);
        bytes = Buffer.from(await response.arrayBuffer());
      }
      if (sha256(bytes) !== want) {
        throw new Error(`${name} is ${sha256(bytes)}, not the pinned ${want}${name.startsWith("emulator.") ? ": the published emulator is not the pinned build; set HOLOGRAM_PKG to a folder that holds it" : ""}`);
      }
      await writeFile(cached, bytes);
    }
    files[name] = bytes;
  }

  const emulator = await import(pathToFileURL(at("./cache/x64-emulator.mjs")).href);
  await emulator.default({ module_or_path: files["emulator.wasm"] });
  // REUSE_SNAPSHOT: the snapshot this build pinned, resumed instead of booted again, when only what is
  // made from it (the named form) has changed. It is taken only if it is the pinned one.
  const kept = process.env.REUSE_SNAPSHOT && !pinning ? await readFile(at("./dist/x64-snapshot.gz")).then((b) => new Uint8Array(gunzipSync(b))).catch(() => null) : null;
  const reuse = kept && sha256(kept) === x64.snapshot?.sha256 ? kept : null;
  let machine;
  if (reuse) {
    machine = emulator.X64Workspace.resume(reuse);
  } else {
    const iso = new Uint8Array(files["alpine.iso"]);
    const kernel = vmlinuxOf(isoFile(iso, "boot/vmlinuz-virt"));
    const initrd = isoFile(iso, "boot/initramfs-virt");
    machine = emulator.X64Workspace.bootWithInitrd(kernel, initrd, iso, x64.cmdline);
  }

  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const started = performance.now();
  let out = "";
  let chunks = 0;
  const LIMIT = 90 * 60_000;
  // Run until `seen` holds for what was printed since `from`; the shell's cursor question is answered.
  const until = (what, from, seen) => {
    for (;;) {
      if (machine.run(CHUNK)) throw new Error(`the machine halted before ${what}:\n` + out.slice(-600));
      chunks++;
      let delta = dec.decode(machine.terminal_delta());
      if (delta.includes("\u001b[6n")) { machine.feed_input(enc.encode("\u001b[1;1R")); delta = delta.replaceAll("\u001b[6n", ""); }
      out += delta;
      if (seen(out.slice(from))) return;
      if (performance.now() - started > LIMIT) throw new Error(`no ${what} after ${LIMIT / 60_000} minutes:\n` + out.slice(-600));
      if (chunks % 500 === 0) console.log(`x86-64: ${chunks * CHUNK / 1e9} billion instructions, ${Math.round((performance.now() - started) / 1000)} s`);
    }
  };
  if (reuse) {
    const previous = JSON.parse(await readFile(at("./dist/machine.json"), "utf8").catch(() => "{}"));
    out = "\n" + (previous.x64?.prompt ?? "");
    chunks = Math.round((x64.snapshot.instructions ?? 0) / CHUNK);
  } else {
  until("Alpine's login prompt", 0, (o) => /login: $/.test(o));
  let mark = out.length;
  machine.feed_input(enc.encode("root\n"));
  until("root's shell", mark, (o) => /\n[^\n]*# $/.test(o));
  // The shared workspace: Alpine's own 9p modules, from its modloop, and its own mount.
  mark = out.length;
  machine.feed_input(enc.encode("mkdir -p /workspace && mount -t 9p -o trans=virtio,version=9p2000.L hsworkspace /workspace && cd /workspace; echo workspace-$?\n"));
  until("the workspace", mark, (o) => /workspace-0[^]*\n[^\n]*# $/.test(o));
  // The kernel's own notes (a process's stack depth, and the like) would land in the visitor's terminal
  // between their commands: keep only its emergencies on the console. dmesg still has the rest.
  const quiet = out.length;
  machine.feed_input(enc.encode("dmesg -n 1; echo console-quiet-$((6*7))\n"));
  for (;;) {
    if (machine.run(CHUNK)) throw new Error("the x86-64 machine halted quieting its console:\n" + out.slice(-400));
    chunks++;
    let delta = dec.decode(machine.terminal_delta());
    if (delta.includes("\u001b[6n")) { machine.feed_input(enc.encode("\u001b[1;1R")); delta = delta.replaceAll("\u001b[6n", ""); }
    out += delta;
    const after = out.slice(quiet);
    if (after.includes("console-quiet-42") && /console-quiet-42[^]*\n[^\n]*[#$] /.test(after)) break;
    if (performance.now() - started > LIMIT) throw new Error("the console was not quieted:\n" + out.slice(-400));
  }
  // A little longer, so the snapshot is of a shell waiting at its prompt, not one still drawing it.
  for (let i = 0; i < 4; i++) { machine.run(CHUNK); chunks++; out += dec.decode(machine.terminal_delta()); }
  }
  const snapshot = reuse ?? machine.suspend();
  const found = { sha256: sha256(snapshot), bytes: snapshot.length, instructions: chunks * CHUNK };
  console.log(`x86-64: booted to a prompt in ${Math.round((performance.now() - started) / 1000)} s; snapshot ${found.bytes} bytes, sha256 ${found.sha256}`);

  if (pinning) x64.snapshot = found;
  else if (found.sha256 !== x64.snapshot?.sha256) {
    throw new Error(`the x86-64 snapshot is ${found.sha256}, not the pinned ${x64.snapshot?.sha256}: the boot is no longer reproducible, or its inputs changed`);
  }

  const packed = gzipSync(snapshot, { level: 9 });
  await writeFile(at("./dist/x64-snapshot.gz"), packed);
  await writeFile(at("./dist/x64-emulator.mjs"), files["emulator.mjs"]);
  await writeFile(at("./dist/x64-emulator.wasm"), files["emulator.wasm"]);
  console.log(`machine/dist: x64-snapshot.gz ${packed.length} bytes`);
  const prompt = (out.match(/\n([^\n]*?# )$/) ?? [, ""])[1];
  const named = namedForm(emulator, machine, dec, enc);
  const record = await writeMachineRecord({ arch: x64.arch, module: files["emulator.mjs"], wasm: files["emulator.wasm"], packed, sha256: found.sha256, bytes: found.bytes, prompt, named });
  console.log(`machine/dist/kappa: the machine is ${record}`);
  return {
    arch: x64.arch,
    emulator: { module: "x64-emulator.mjs", wasm: "x64-emulator.wasm", sha256: x64.files["emulator.wasm"].sha256 },
    snapshot: { file: "x64-snapshot.gz", name: `blake3:${blake3Hex(new Uint8Array(packed))}`, packed: packed.length, sha256: found.sha256, bytes: found.bytes },
    prompt,
    machine: record,
  };
}

/** A file of an ISO 9660 image, by its path (Rock Ridge names). */
function isoFile(iso, wanted) {
  const S = 2048;
  const view = Buffer.from(iso.buffer, iso.byteOffset, iso.byteLength);
  if (view.toString("ascii", 16 * S + 1, 16 * S + 6) !== "CD001") throw new Error("not an ISO 9660 image");
  const nameOf = (rec) => {
    const len = rec[32];
    let name = rec.toString("ascii", 33, 33 + len).replace(/;1$/, "").replace(/\.$/, "");
    for (let at = 33 + len + ((len & 1) === 0 ? 1 : 0); at + 4 <= rec[0]; ) {
      const l = rec[at + 2];
      if (l < 4) break;
      if (rec.toString("ascii", at, at + 2) === "NM") name = rec.toString("utf8", at + 5, at + l);
      at += l;
    }
    return name;
  };
  const find = (lba, size, path) => {
    const [head, ...rest] = path;
    for (let off = lba * S, end = off + size; off < end; ) {
      const len = view[off];
      if (len === 0) { off = (Math.floor(off / S) + 1) * S; continue; }
      const rec = view.subarray(off, off + len);
      if (!(rec[32] === 1 && rec[33] <= 1) && nameOf(rec) === head) {
        const extent = rec.readUInt32LE(2), length = rec.readUInt32LE(10);
        return rest.length ? find(extent, length, rest) : iso.subarray(extent * S, extent * S + length);
      }
      off += len;
    }
    throw new Error(`${wanted} is not in the ISO`);
  };
  const root = view.subarray(16 * S + 156, 16 * S + 190);
  return find(root.readUInt32LE(2), root.readUInt32LE(10), wanted.split("/"));
}

/** The uncompressed kernel inside a bzImage: its gzip payload, as the x86 boot protocol places it. */
function vmlinuxOf(bz) {
  const b = Buffer.from(bz.buffer, bz.byteOffset, bz.byteLength);
  const setup = (Math.max(b[0x1f1], 4) + 1) * 512;
  const off = b.readUInt32LE(0x248), len = b.readUInt32LE(0x24c);
  return new Uint8Array(gunzipSync(b.subarray(setup + off, setup + off + len)));
}

// The machine as content: every part in machine/dist/kappa/ under the 64 hex of its own BLAKE3 label,
// and one record naming the parts by label. The record's label names the whole machine, so an app that
// names it pins the emulator and the snapshot byte for byte, and a page takes each part only if it is
// its label. Keys are sorted and the JSON has no spacing, so the same machine is always the same label.
const label = (bytes) => `blake3:${blake3Hex(new Uint8Array(bytes))}`;
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const PACK_PIECES = 1024;

/**
 * The machine by name, for a page that fetches only what the machine reaches (holospace/machine/2):
 * the manifest (state, and the BLAKE3 name of every non-zero RAM page and occupied 4 KiB disk block), the hot
 * pack (the pieces the machine reaches idling at its prompt, recorded here by resuming it by name, with
 * the list of their digests in the order they were reached), the warm pack (likewise, the further pieces
 * its first commands reach), and the cold packs (every other
 * piece, in the order the emulator lists names, PACK_PIECES to a pack). The page derives which pack holds
 * a piece from that same order, so no index is published.
 */
function namedForm(emulator, machine, dec, enc) {
  const [manifest, labels, pieces] = machine.suspendNamed();
  const byLabel = new Map(labels.map((l, i) => [l, pieces[i]]));
  const order = [];
  const seen = new Set();
  const take = (l) => { if (!seen.has(l)) { seen.add(l); order.push(l); } return byLabel.get(l); };
  const probe = emulator.X64Workspace.resumeLazy(manifest, (l) => take(l), (_i, l) => take(l));
  const names = probe.names();
  const run = (n) => {
    for (let i = 0; i < n; i++) {
      probe.run(CHUNK);
      if (dec.decode(probe.terminal_delta()).includes("\u001b[6n")) probe.feed_input(enc.encode("\u001b[1;1R"));
    }
  };
  run(25);
  const idle = order.length;
  for (const line of ["ls", "cat /etc/alpine-release; uname -m", "apk --version"]) {
    probe.feed_input(enc.encode(line + "\n"));
    run(150);
  }
  if (probe.missingPage() !== undefined) throw new Error(`the machine resumed by name missed page ${probe.missingPage()}`);
  probe.free();
  const all = [];
  const listed = new Set();
  for (let o = 0; o < names.length; o += 37) {
    const l = `blake3:${hex(names.subarray(o + 5, o + 37))}`;
    if (!listed.has(l)) { listed.add(l); all.push(l); }
  }
  const hot = order.slice(0, idle).filter((l) => listed.has(l));
  const warm = order.slice(idle).filter((l) => listed.has(l));
  const hotSet = new Set([...hot, ...warm]);
  const cold = all.filter((l) => !hotSet.has(l));
  const pack = (list) => Buffer.concat(list.map((l) => Buffer.from(byLabel.get(l))));
  const coldPacks = [];
  for (let i = 0; i < cold.length; i += PACK_PIECES) coldPacks.push(pack(cold.slice(i, i + PACK_PIECES)));
  console.log(`x86-64 by name: ${all.length} distinct pieces; hot ${hot.length} (${Math.round(pack(hot).length / 1e5) / 10} MB), warm ${warm.length} (${Math.round(pack(warm).length / 1e5) / 10} MB), cold ${coldPacks.length} packs; manifest ${manifest.length} bytes`);
  return {
    manifest: Buffer.from(manifest),
    hotIndex: Buffer.concat(hot.map((l) => Buffer.from(l.slice(7), "hex"))),
    hotPack: pack(hot),
    warmIndex: Buffer.concat(warm.map((l) => Buffer.from(l.slice(7), "hex"))),
    warmPack: pack(warm),
    coldPacks,
  };
}

async function writeMachineRecord({ arch, module, wasm, packed, sha256: whole, bytes, prompt, named }) {
  await mkdir(at("./dist/kappa"), { recursive: true });
  const put = async (content) => { const name = label(content); await writeFile(at(`./dist/kappa/${name.slice(7)}`), content); return name; };
  const record = { arch, emulator: { module: await put(module), wasm: await put(wasm) }, prompt, schema: "holospace/machine/2", snapshot: { bytes, packed: await put(packed), sha256: whole } };
  if (named) {
    const cold = [];
    for (const p of named.coldPacks) cold.push(await put(p));
    record.named = { manifest: await put(named.manifest), hot: { index: await put(named.hotIndex), pack: await put(named.hotPack) }, warm: { index: await put(named.warmIndex), pack: await put(named.warmPack) }, cold, piece: 4096, perPack: PACK_PIECES };
  }
  const canonical = (value) => (Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value));
  return put(Buffer.from(canonical(record), "utf8"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const pinning = process.argv.includes("--pin");
  const base = JSON.parse(await readFile(at("./base.json"), "utf8"));
  const part = await buildX64(base, { pinning });
  if (pinning) {
    await writeFile(at("./base.json"), JSON.stringify(base, null, 2) + "\n");
    console.log("pinned in machine/base.json");
  }
  const manifest = JSON.parse(await readFile(at("./dist/machine.json"), "utf8").catch(() => "{}"));
  manifest.x64 = part;
  await writeFile(at("./dist/machine.json"), JSON.stringify(manifest, null, 2) + "\n");
}
