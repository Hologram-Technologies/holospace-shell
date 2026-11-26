// Builds the legacy PC machines: DOS, early Windows, ELKS, MikeOS, 32-bit Linux and boot-sector games from
// the Hologram app shelf, each booted once here on Hologram's own x86 core (its legacy modes) and published
// by name, so a visitor never boots one: the page resumes it, fetching only the pieces it reaches.
//
// Every input is used only with its pinned SHA-256: the emulator, the VGA BIOS the fonts are read from, and
// each disk image, which comes from the app shelf (Hologram-Technologies/hologram-apps) as its own 256 KiB
// pieces, assembled here and checked whole.
//
//   node machine/build-pc.mjs [id ...]          build them into machine/dist/, refusing a snapshot that is not the pinned one
//   node machine/build-pc.mjs --pin [id ...]    build, and record each snapshot's hash in machine/base.json
//
// Each machine is booted to its first usable screen by base.json's `pc.machines[].boot` steps, published
// holospace/machine/2 (writeMachineRecord, as build-x64.mjs does), and then checked the way a visitor would
// run it: resumed by name, it is typed at (`check`), and the build fails unless it answers. Its label goes
// into machine/dist/machine.json as pc-<id>, and base.json's `catalog` offers it (from: "pc-<id>").
//
// Until Hologram's site publishes an emulator with the legacy modes, HOLOGRAM_PKG names a folder holding a
// build of it (wasm-pack's output), used only if it has the pinned SHA-256 all the same.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { inlineSnippets, writeMachineRecord } from "./build-x64.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const CHUNK = 2_000_000;
const PACK_PIECES = 1024;

/** A pinned file: from the cache, HOLOGRAM_PKG (the emulator), or its URL; refused unless it has its SHA-256. */
async function pinned(name, { url, path, sha256: want }) {
  const cached = at(`./cache/pc-${name}`);
  let bytes = await readFile(cached).catch(() => null);
  if (bytes && sha256(bytes) === want) return bytes;
  if (process.env.HOLOGRAM_PKG && path) {
    bytes = await readFile(join(process.env.HOLOGRAM_PKG, path.slice(path.lastIndexOf("/") + 1))).catch(() => null);
    if (bytes && name === "emulator.mjs") bytes = Buffer.from(await inlineSnippets(bytes.toString("utf8"), process.env.HOLOGRAM_PKG));
  }
  if (!bytes || sha256(bytes) !== want) {
    if (!url) throw new Error(`${name}: no file with the pinned ${want}${path ? "; set HOLOGRAM_PKG to a folder holding the build" : ""}`);
    const r = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!r.ok) throw new Error(`${url} answered ${r.status}`);
    bytes = Buffer.from(await r.arrayBuffer());
  }
  if (sha256(bytes) !== want) throw new Error(`${name} is ${sha256(bytes)}, not the pinned ${want}`);
  await writeFile(cached, bytes);
  return bytes;
}

/** A disk image from the app shelf: its block list, then each block, assembled and checked whole. */
async function shelfImage(pc, m) {
  const cached = at(`./cache/pc-${m.id}.img`);
  const kept = await readFile(cached).catch(() => null);
  if (kept && sha256(kept) === m.sha256) return kept;
  const dir = `${pc.shelf}/apps/${m.app}/images/${m.file}`;
  const get = async (url) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!r.ok) throw new Error(`${url} answered ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  };
  const list = JSON.parse((await get(`${dir}.kblocks.json`)).toString("utf8"));
  const parts = [];
  for (const did of list.blocks) {
    const want = did.split(":").pop();
    const part = await get(`${dir}.kblocks/.holo/sha256/${want}`);
    if (sha256(part) !== want) throw new Error(`${m.id}: a piece of its image is not ${want}`);
    parts.push(part);
  }
  const image = Buffer.concat(parts).subarray(0, m.bytes);
  if (sha256(image) !== m.sha256) throw new Error(`${m.id}: the image is ${sha256(image)}, not the pinned ${m.sha256}`);
  await writeFile(cached, image);
  return image;
}

// Typing, as the page's keyboard sends it: evdev key codes (set 1 for these keys) and Shift.
const LOWER = "\0\x1b1234567890-=\b\tqwertyuiop[]\r\0asdfghjkl;'`\0\\zxcvbnm,./";
const UPPER = "\0\x1b!@#$%^&*()_+\b\0QWERTYUIOP{}\r\0ASDFGHJKL:\"~\0|ZXCVBNM<>?";
const NAMED = { "{enter}": 28, "{space}": 57, "{esc}": 1, "{up}": 103, "{down}": 108, "{left}": 105, "{right}": 106, "{tab}": 15, "{shift}": 42, "{ctrl}": 29, "{alt}": 56 };
// Each key is released at once, or after `hold` ms of guest time (a game that reads whether a key is down),
// with `twin` run as long so the two stay in step.
function type(machine, text, hold = 0, twin = null) {
  const press = (code, shift) => {
    if (shift) machine.inputEvent(0, 1, 42, 1);
    machine.inputEvent(0, 1, code, 1);
    machine.inputEvent(0, 0, 0, 0);
    if (hold) {
      runUntil(machine, hold);
      if (twin) runUntil(twin, hold);
    }
    machine.inputEvent(0, 1, code, 0);
    if (shift) machine.inputEvent(0, 1, 42, 0);
    machine.inputEvent(0, 0, 0, 0);
  };
  for (let i = 0; i < text.length; ) {
    const named = Object.keys(NAMED).find((k) => text.startsWith(k, i));
    if (named) { press(NAMED[named], false); i += named.length; continue; }
    const c = text[i++] === "\n" ? "\r" : text[i - 1];
    const lo = c === " " ? 57 : LOWER.indexOf(c);
    if (lo > 0) press(lo, false);
    else if (UPPER.indexOf(c) > 0) press(UPPER.indexOf(c), true);
    else throw new Error(`cannot type ${JSON.stringify(c)}`);
  }
}

/** Run until `ms` of guest time have passed, or `seen()` holds; false when the limit came first. */
function runUntil(machine, ms, seen = () => false) {
  const end = machine.guestMillis() + ms;
  while (machine.guestMillis() < end) {
    if (machine.runUntilIdle(CHUNK) === 2) throw new Error(`the machine stopped: ${machine.haltReason()}`);
    if (seen()) return true;
  }
  return false;
}

/** What the machine shows: its text screen, or a digest of its frame in a graphics mode. */
function screenOf(machine) {
  const text = machine.pcScreenText();
  if (text) return text;
  machine.refreshDisplay();
  const fb = machine.framebuffer();
  return fb ? `frame:${sha256(fb)}` : "";
}

/** Boot one machine to its first usable screen by its steps. */
function boot(machine, m) {
  for (const step of m.boot) {
    if (step.until) {
      if (!runUntil(machine, step.within ?? 60_000, () => machine.pcScreenText().includes(step.until))) {
        throw new Error(`${m.id}: no "${step.until}" on its screen:\n${machine.pcScreenText()}`);
      }
    }
    if (step.wait) runUntil(machine, step.wait);
    if (step.keys) type(machine, step.keys);
  }
  // A little longer, so the snapshot is of a machine waiting, not one still drawing.
  runUntil(machine, 500);
}

/**
 * The machine by name (holospace/machine/2), packed as build-x64.mjs's namedForm packs Alpine: the hot pack
 * is what the machine reaches waiting at its first screen, the screen's own pages included; the warm pack
 * is what answering the check reaches; the cold packs are the rest, in the order the emulator lists names.
 * The check is made here, on the machine resumed by name, so a machine that does not take keys is never
 * published.
 */
function namedForm(emulator, machine, m) {
  const [manifest, labels, pieces] = machine.suspendNamed();
  const byLabel = new Map(labels.map((l, i) => [l, pieces[i]]));
  const order = [];
  const seen = new Set();
  const take = (l) => { if (!seen.has(l)) { seen.add(l); order.push(l); } return byLabel.get(l); };
  const probe = emulator.X64Workspace.resumeLazy(manifest, (l) => take(l), (_i, l) => take(l));
  const names = probe.names();
  runUntil(probe, 1000);
  // The screen: video memory (A0000h-BFFFFh) and, in a high-colour mode, the frame at the top of RAM.
  const mode = probe.displayMode();
  const screenPages = new Set();
  for (let p = 0xa0; p < 0xc0; p++) screenPages.add(p);
  if (mode && mode[2] === 32) {
    const from = (m.ram << 20) - (8 << 20) + mode[4] * mode[3] * 4;
    for (let p = Math.floor(from / 4096); p < Math.ceil((from + mode[1] * mode[3] * 4) / 4096); p++) screenPages.add(p);
  }
  for (let o = 0; o < names.length; o += 37) {
    const index = names[o + 1] | (names[o + 2] << 8) | (names[o + 3] << 16) | (names[o + 4] * 2 ** 24);
    if (names[o] === 0 && screenPages.has(index)) take(`blake3:${hex(names.subarray(o + 5, o + 37))}`);
  }
  const idle = order.length;
  // The check, as a visitor would type it. With text to expect, the screen must show it. Without (a game
  // that animates on its own), the machine typed at must differ from the original run as long untouched:
  // the two are the same machine, so only the keys can tell them apart.
  let answered;
  if (m.check.expect) {
    type(probe, m.check.keys);
    answered = runUntil(probe, m.check.within ?? 10_000, () => screenOf(probe).includes(m.check.expect));
  } else {
    // Compared every 100 ms: a game typed at may come back to where it was (a bird that falls).
    runUntil(machine, 1000);
    type(probe, m.check.keys, m.check.hold ?? 0, machine);
    answered = false;
    for (let t = 0; t < (m.check.within ?? 3000) && !answered; t += 100) {
      runUntil(probe, 100);
      runUntil(machine, 100);
      answered = screenOf(probe) !== screenOf(machine);
    }
  }
  if (!answered) throw new Error(`${m.id}: resumed by name, it did not answer ${JSON.stringify(m.check.keys)}:\n${screenOf(probe)}`);
  if (probe.missingPage() !== undefined) throw new Error(`${m.id}: resumed by name, it missed page ${probe.missingPage()}`);
  const warmEnd = order.length;
  probe.free();
  const all = [];
  const listed = new Set();
  for (let o = 0; o < names.length; o += 37) {
    const l = `blake3:${hex(names.subarray(o + 5, o + 37))}`;
    if (!listed.has(l)) { listed.add(l); all.push(l); }
  }
  const hot = order.slice(0, idle).filter((l) => listed.has(l));
  const warm = order.slice(idle, warmEnd).filter((l) => listed.has(l));
  const hotSet = new Set([...hot, ...warm]);
  const cold = all.filter((l) => !hotSet.has(l));
  const pack = (list) => Buffer.concat(list.map((l) => Buffer.from(byLabel.get(l))));
  const coldPacks = [];
  for (let i = 0; i < cold.length; i += PACK_PIECES) coldPacks.push(pack(cold.slice(i, i + PACK_PIECES)));
  console.log(`${m.id} by name: ${all.length} distinct pieces; hot ${hot.length} (${(pack(hot).length / 1e6).toFixed(2)} MB), warm ${warm.length}, cold ${coldPacks.length} packs; manifest ${manifest.length} bytes`);
  return {
    manifest: Buffer.from(manifest),
    hotIndex: Buffer.concat(hot.map((l) => Buffer.from(l.slice(7), "hex"))),
    hotPack: pack(hot),
    warmIndex: Buffer.concat(warm.map((l) => Buffer.from(l.slice(7), "hex"))),
    warmPack: pack(warm),
    coldPacks,
    compiled: null,
  };
}

/** Build the machines `ids` (all when empty): boot, pin or check, publish; their parts of machine.json. */
export async function buildPc(base, { pinning = false, ids = [] } = {}) {
  const pc = base.pc;
  await mkdir(at("./cache"), { recursive: true });
  await mkdir(at("./dist"), { recursive: true });
  const files = {};
  for (const [name, spec] of Object.entries(pc.files)) files[name] = await pinned(name, spec);
  await writeFile(at("./cache/pc-emulator-load.mjs"), files["emulator.mjs"]);
  const emulator = await import(pathToFileURL(at("./cache/pc-emulator-load.mjs")).href);
  await emulator.default({ module_or_path: files["emulator.wasm"] });
  // The VGA BIOS's 8x8 and 8x16 fonts, found by their smiley (glyph 1).
  const rom = files["vgabios.bin"];
  const find = (needle) => rom.indexOf(Buffer.from(needle));
  const f16 = find([0, 0, 0x7e, 0x81, 0xa5, 0x81, 0x81, 0xbd, 0x99, 0x81, 0x81, 0x7e]) - 16;
  const f8 = find([0x7e, 0x81, 0xa5, 0x81, 0xbd, 0x99, 0x81, 0x7e]) - 8;
  const font8 = new Uint8Array(rom.subarray(f8, f8 + 2048));
  const font16 = new Uint8Array(rom.subarray(f16, f16 + 4096));

  const parts = {};
  const failed = [];
  for (const m of pc.machines) {
    if (ids.length && !ids.includes(m.id)) continue;
    try {
      parts[`pc-${m.id}`] = await buildOne(pc, m, files, emulator, font8, font16, pinning);
    } catch (e) {
      // One machine that fails is reported and left out; the others are still built.
      console.error(`${m.id} FAILED: ${e.message}`);
      failed.push(m.id);
    }
  }
  if (failed.length) process.exitCode = 1;
  return parts;
}

/** Boot one machine, pin or check its snapshot, publish it by name; its part of machine.json. */
async function buildOne(pc, m, files, emulator, font8, font16, pinning) {
  const started = performance.now();
  const image = await shelfImage(pc, m);
  const machine = emulator.X64Workspace.bootPc(new Uint8Array(image), m.drive, m.ram, pc.epoch, font8, font16);
  boot(machine, m);
  const snapshot = machine.suspend();
  const found = { sha256: sha256(snapshot), bytes: snapshot.length };
  if (pinning) m.snapshot = found;
  else if (found.sha256 !== m.snapshot?.sha256) {
    throw new Error(`${m.id}: the snapshot is ${found.sha256}, not the pinned ${m.snapshot?.sha256}: the boot is no longer reproducible, or its inputs changed`);
  }
  machine.refreshDisplay();
  const mode = machine.displayMode();
  const display = { width: mode?.[0] ?? 640, height: mode?.[1] ?? 400 };
  const named = namedForm(emulator, machine, m);
  machine.free();
  const packed = gzipSync(snapshot, { level: 9 });
  const record = await writeMachineRecord({ arch: "i686", module: files["emulator.mjs"], wasm: files["emulator.wasm"], packed, sha256: found.sha256, bytes: found.bytes, prompt: "", named, display });
  console.log(`${m.id}: booted, checked by name and published in ${Math.round((performance.now() - started) / 1000)} s: ${record}`);
  return {
    arch: "i686",
    emulator: { sha256: pc.files["emulator.wasm"].sha256 },
    snapshot: { sha256: found.sha256, bytes: found.bytes },
    display,
    machine: record,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const pinning = process.argv.includes("--pin");
  const ids = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const base = JSON.parse(await readFile(at("./base.json"), "utf8"));
  const parts = await buildPc(base, { pinning, ids });
  // Every machine built is offered in the catalog, after what is there already.
  for (const m of base.pc.machines) {
    if (parts[`pc-${m.id}`] && !base.catalog.some((c) => c.from === `pc-${m.id}`)) {
      base.catalog.push({ id: m.id, name: m.name, line: m.line, from: `pc-${m.id}` });
    }
  }
  await writeFile(at("./base.json"), JSON.stringify(base, null, 2) + "\n");
  if (pinning) console.log("pinned in machine/base.json");
  const manifest = JSON.parse(await readFile(at("./dist/machine.json"), "utf8").catch(() => "{}"));
  Object.assign(manifest, parts);
  await writeFile(at("./dist/machine.json"), JSON.stringify(manifest, null, 2) + "\n");
}
