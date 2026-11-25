// Builds the x86-64 Linux machine's published snapshot: Hologram's own x86-64 core, booted once here to
// its prompt. A visitor never boots it; the page resumes this snapshot.
//
//   node machine/build-x64.mjs          build it into machine/dist/, refusing a snapshot that is not the pinned one
//   node machine/build-x64.mjs --pin    build, and record the snapshot's hash in machine/base.json
//
// machine/build.mjs runs this as its last step. Run on its own, it adds its part to the manifest
// machine/dist/machine.json already holds and leaves the rest as it is.
//
// The kernel is fetched from Hologram's published site and the root filesystem from Alpine's (its
// official mini root filesystem, unmodified); each is used only with its pinned SHA-256. So is the emulator, with one exception: until the site publishes an emulator whose x86-64
// machine can suspend and resume, HOLOGRAM_PKG names a folder holding a build of it (wasm-pack's output),
// and those files are used only if they have the pinned SHA-256 all the same.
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
  const image = new emulator.DevcontainerImage();
  image.add_layer("application/vnd.oci.image.layer.v1.tar+gzip", new Uint8Array(files["layer.tar.gz"]));
  const machine = emulator.X64Workspace.boot_devcontainer(new Uint8Array(gunzipSync(files["kernel.gz"])), image.assemble_bootable(x64.disk_bytes));

  const dec = new TextDecoder();
  const enc = new TextEncoder();
  const started = performance.now();
  let out = "";
  let chunks = 0;
  for (;;) {
    if (machine.run(CHUNK)) throw new Error("the x86-64 machine halted before a prompt:\n" + out.slice(-400));
    chunks++;
    let delta = dec.decode(machine.terminal_delta());
    // The shell asks the terminal where the cursor is and waits for the answer.
    if (delta.includes("\u001b[6n")) { machine.feed_input(enc.encode("\u001b[1;1R")); delta = delta.replaceAll("\u001b[6n", ""); }
    out += delta;
    // The prompt, once the init says it is ready. The kernel may log a line right after it, so the
    // prompt is looked for as a line of its own, not only at the very end.
    const ready = out.indexOf("devcontainer ready");
    if (ready >= 0 && /\n[^\n]*[#$] /.test(out.slice(ready))) break;
    if (performance.now() - started > 600_000) throw new Error("no prompt after ten minutes:\n" + out.slice(-400));
  }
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
    if (performance.now() - started > 600_000) throw new Error("the console was not quieted:\n" + out.slice(-400));
  }
  // A little longer, so the snapshot is of a shell waiting at its prompt, not one still drawing it.
  for (let i = 0; i < 4; i++) { machine.run(CHUNK); chunks++; out += dec.decode(machine.terminal_delta()); }
  const snapshot = machine.suspend();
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
  const prompt = (out.slice(out.indexOf("devcontainer ready")).match(/\n([^\n]*?[#$] )/) ?? [, ""])[1];
  const record = await writeMachineRecord({ arch: x64.arch, module: files["emulator.mjs"], wasm: files["emulator.wasm"], packed, sha256: found.sha256, bytes: found.bytes, prompt });
  console.log(`machine/dist/kappa: the machine is ${record}`);
  return {
    arch: x64.arch,
    emulator: { module: "x64-emulator.mjs", wasm: "x64-emulator.wasm", sha256: x64.files["emulator.wasm"].sha256 },
    snapshot: { file: "x64-snapshot.gz", name: `blake3:${blake3Hex(new Uint8Array(packed))}`, packed: packed.length, sha256: found.sha256, bytes: found.bytes },
    prompt,
    machine: record,
  };
}

// The machine as content: every part in machine/dist/kappa/ under the 64 hex of its own BLAKE3 label,
// and one record naming the parts by label. The record's label names the whole machine, so an app that
// names it pins the emulator and the snapshot byte for byte, and a page takes each part only if it is
// its label. Keys are sorted and the JSON has no spacing, so the same machine is always the same label.
const label = (bytes) => `blake3:${blake3Hex(new Uint8Array(bytes))}`;
async function writeMachineRecord({ arch, module, wasm, packed, sha256: whole, bytes, prompt }) {
  await mkdir(at("./dist/kappa"), { recursive: true });
  const put = async (content) => { const name = label(content); await writeFile(at(`./dist/kappa/${name.slice(7)}`), content); return name; };
  const record = { arch, emulator: { module: await put(module), wasm: await put(wasm) }, prompt, schema: "holospace/machine/1", snapshot: { bytes, packed: await put(packed), sha256: whole } };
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
