// Builds the Linux machine's published snapshot. "Never cold-boot": the base image is booted once,
// here, and what a visitor opens is a resume from the snapshot this writes.
//
//   node machine/build.mjs          build machine/dist/, refusing a snapshot that is not the pinned one
//   node machine/build.mjs --pin    build, and record the snapshot's hash in machine/base.json
//
// The emulator, kernel and root layer are fetched from Hologram's published site and used only when
// each has its pinned SHA-256. The boot is deterministic: the same inputs give the same snapshot bytes.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { blake3Hex } from "../vendor/prism-code/src/blake3.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const base = JSON.parse(await readFile(at("./base.json"), "utf8"));
const pinning = process.argv.includes("--pin");
const CHUNK = 2_000_000;

await mkdir(at("./cache"), { recursive: true });
await mkdir(at("./dist"), { recursive: true });
const files = {};
for (const [name, { path, sha256: want }] of Object.entries(base.files)) {
  let bytes = await readFile(at(`./cache/${name}`)).catch(() => null);
  if (!bytes || sha256(bytes) !== want) {
    const response = await fetch(base.source + path, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`${base.source + path} answered ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== want) throw new Error(`${name} is ${sha256(bytes)}, not the pinned ${want}: upstream changed; review it and update machine/base.json`);
    await writeFile(at(`./cache/${name}`), bytes);
  }
  files[name] = bytes;
}

// Holo Linux's Debian root, pinned the same way.
{
  const { source, rootfs } = base.holoLinux;
  let bytes = await readFile(at("./cache/holo-rootfs.tar.gz")).catch(() => null);
  if (!bytes || sha256(bytes) !== rootfs.sha256) {
    const response = await fetch(source + rootfs.path, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`${source + rootfs.path} answered ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== rootfs.sha256) throw new Error(`the Debian root is ${sha256(bytes)}, not the pinned ${rootfs.sha256}`);
    await writeFile(at("./cache/holo-rootfs.tar.gz"), bytes);
  }
  files["holo-rootfs.tar.gz"] = bytes;
}

// One file from a tar, by name.
function fromTar(tar, want) {
  for (let at = 0; at + 512 <= tar.length; ) {
    const field = (from, to) => tar.subarray(at + from, at + to).toString("latin1").replace(/\0.*$/s, "");
    if (tar[at] === 0) break;
    const size = parseInt(field(124, 136).trim() || "0", 8);
    if (field(0, 100) === want) return tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${want} is not in the layer`);
}
// A tar of one file, owned by root, with no time: the same file always gives the same bytes.
function oneFileTar(name, mode, body) {
  const header = Buffer.alloc(512);
  const put = (text, offset) => header.write(text, offset, "latin1");
  put(name, 0);
  put(mode.toString(8).padStart(7, "0") + "\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(body.length.toString(8).padStart(11, "0") + "\0", 124);
  put("00000000000\0", 136);
  put("        ", 148);
  put("0", 156);
  put("ustar\0" + "00", 257);
  let sum = 0;
  for (const byte of header) sum += byte;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return Buffer.concat([header, body, Buffer.alloc(Math.ceil(body.length / 512) * 512 - body.length), Buffer.alloc(1024)]);
}
const busybox = fromTar(gunzipSync(files["layer.tar.gz"]), "./bin/busybox");
const toolLayer = gzipSync(oneFileTar("usr/bin/busybox", 0o755, busybox), { level: 9 });

const emulator = await import(pathToFileURL(at("./cache/emulator.mjs")).href);
await emulator.default({ module_or_path: files["emulator.wasm"] });
const image = new emulator.DevcontainerImage();
image.add_layer("application/vnd.oci.image.layer.v1.tar+gzip", new Uint8Array(files["layer.tar.gz"]));
const machine = emulator.Workspace.boot_devcontainer(new Uint8Array(gunzipSync(files["kernel.gz"])), image.assemble_bootable(base.disk_bytes));

const dec = new TextDecoder();
const enc = new TextEncoder();
const started = performance.now();
let out = "";
let chunks = 0;
for (;;) {
  if (machine.run(CHUNK)) throw new Error("the machine halted before a prompt:\n" + out.slice(-400));
  chunks++;
  let delta = dec.decode(machine.terminal_delta());
  // The shell asks the terminal where the cursor is and waits for the answer.
  if (delta.includes("\u001b[6n")) { machine.feed_input(enc.encode("\u001b[1;1R")); delta = delta.replaceAll("\u001b[6n", ""); }
  out += delta;
  if (/[#$] $/.test(out.slice(-40))) break;
  if (performance.now() - started > 600_000) throw new Error("no prompt after ten minutes:\n" + out.slice(-400));
}
const snapshot = machine.suspend();
const found = { sha256: sha256(snapshot), bytes: snapshot.length, instructions: chunks * CHUNK };
console.log(`booted to a prompt in ${Math.round((performance.now() - started) / 1000)} s; snapshot ${found.bytes} bytes, sha256 ${found.sha256}`);

if (pinning) {
  base.snapshot = found;
  await writeFile(at("./base.json"), JSON.stringify(base, null, 2) + "\n");
  console.log("pinned in machine/base.json");
} else if (found.sha256 !== base.snapshot.sha256) {
  throw new Error(`the snapshot is ${found.sha256}, not the pinned ${base.snapshot.sha256}: the boot is no longer reproducible, or its inputs changed`);
}

const packed = gzipSync(snapshot, { level: 9 });
await writeFile(at("./dist/snapshot.gz"), packed);
await writeFile(at("./dist/emulator.mjs"), files["emulator.mjs"]);
await writeFile(at("./dist/emulator.wasm"), files["emulator.wasm"]);
// What the page needs: where the files are, the name the packed snapshot is fetched by, and what it must unpack to.
const manifest = {
  arch: base.arch,
  emulator: { module: "emulator.mjs", wasm: "emulator.wasm", sha256: base.files["emulator.wasm"].sha256 },
  snapshot: { file: "snapshot.gz", name: `blake3:${blake3Hex(new Uint8Array(packed))}`, packed: packed.length, sha256: found.sha256, bytes: found.bytes },
  prompt: out.slice(out.lastIndexOf("\n") + 1),
};
// Holo Linux is booted in the browser from these, each fetched by its name and checked by its SHA-256.
const named = async (file, bytes) => {
  await writeFile(at(`./dist/${file}`), bytes);
  return { file, name: `blake3:${blake3Hex(new Uint8Array(bytes))}`, sha256: sha256(bytes), bytes: bytes.length };
};
manifest.holoLinux = {
  kernel: await named("kernel.gz", files["kernel.gz"]),
  rootfs: await named("holo-rootfs.tar.gz", files["holo-rootfs.tar.gz"]),
  tool: await named("busybox-layer.tar.gz", toolLayer),
  disk_bytes: base.holoLinux.disk_bytes,
};
await writeFile(at("./dist/machine.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`machine/dist: snapshot.gz ${packed.length} bytes, ${manifest.snapshot.name}`);
