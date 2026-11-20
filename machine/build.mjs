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
await writeFile(at("./dist/machine.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`machine/dist: snapshot.gz ${packed.length} bytes, ${manifest.snapshot.name}`);
