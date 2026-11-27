// The Linux machine's own worker. It holds the emulator (Hologram's, as published) and the machine's
// network (machine-net.mjs), and nothing else: no kernel of ours, no storage. It starts either by resuming a snapshot the shell fetched
// or took from its store and checked, or by booting Holo Linux from a kernel and root the shell fetched
// and checked; it suspends and resumes only when told to.
// Whether a suspend or resume is allowed is decided before a message reaches this worker, by the
// lifecycle kernel. A snapshot it takes is handed to the shell to keep; nothing is kept here.
import { checkPath } from "./workspace.mjs";
import { machinePieces } from "./machine-pieces.mjs";
import { machineNet } from "./machine-net.mjs";
import { labelOf } from "./store.mjs";

const enc = new TextEncoder();
const CURSOR_QUERY = "\u001b[6n";
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

let emulator = null;
// Which of the emulator's machines this worker runs: the riscv64 one, or the x86-64 one, which takes
// the same requests. It is set when the machine is started and holds for a later resume.
let arch = "riscv64";
let machine = null;
let decoder = null;
let timer = null;
// Holo Linux: the emulator's boot script starts a BusyBox shell. At its first prompt the machine is
// told to replace it with Debian's login bash, as Holo Linux runs it. What the guest printed until then
// is watched for that prompt.
const BUSYBOX_PROMPT = /holospace:\/workspace# $/;
let toBash = null;
// The machine's network (machine-net.mjs), when its machine has a card; its fetches out go to the page.
let net = null;
const outbound = new Map();
let nextOut = 0;
/**
 * An object by its BLAKE3 label from the first of `from`'s places (one folder, or several) that serves it as
 * that label; a place that refuses, lacks it or serves other bytes is passed over, and once all have, the
 * round is tried again after 1 s, 2 s, 4 s.
 */
async function byLabelFrom(from, label) {
  const places = [].concat(from);
  let last = "no place";
  for (let round = 0; round < 4; round++) {
    if (round > 0) await new Promise((done) => setTimeout(done, 1000 * 2 ** (round - 1)));
    for (const place of places) {
      const response = await fetch(new URL(label.slice(7), place).href).catch(() => null);
      if (!response?.ok) { last = `${place} answered ${response?.status ?? "nothing"}`; continue; }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (labelOf(bytes) === label) return bytes;
      last = `${place} served other bytes`;
    }
  }
  throw new Error(`${label}: ${last}`);
}
function connectNet(mirror, from) {
  if (typeof machine?.egress_outbound !== "function") return;
  const object = (label) => byLabelFrom(from, label);
  // The page fetches out (the router extension lives on the page's thread, not a worker's).
  const fetchOut = (url) => new Promise((resolve) => {
    const fid = ++nextOut;
    outbound.set(fid, resolve);
    self.postMessage({ kind: "fetch-out", fid, url });
  });
  net = machineNet({ send: (frame) => { machine?.egress_inbound(frame); busyUntil = performance.now() + QUIET_MS; soon(); }, mirror, object, fetchOut });
}
/**
 * The machine's published compiled code (holospace/machine/2 `compiled`, machine/build-x64.mjs): the
 * module gzipped and its index, each fetched by its BLAKE3 label and taken only if it is that label, the
 * module once more after it is unpacked. Compiled off this thread, then installed: each function runs
 * only once the guest code it was made from is found in memory. `heat`: how hot code must be to be
 * compiled here as well (by default LOCAL_HEAT).
 */
const LOCAL_HEAT = 256;
async function installCompiled(compiled, from, heat) {
  const started = performance.now();
  const fetchLabel = (label) => byLabelFrom(from, label);
  const unpack = async (bytes) => new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const [packed, packedIndex] = await Promise.all([fetchLabel(compiled.module), fetchLabel(compiled.index)]);
  const [wasm, index] = await Promise.all([unpack(packed), unpack(packedIndex)]);
  if (labelOf(wasm) !== compiled.wasm || labelOf(index) !== compiled.indexRaw) throw new Error("the compiled code unpacked is not what its record names");
  const module = await WebAssembly.compile(wasm);
  if (!machine) return;
  // What it does not hold (the build trained on one run; a visitor's differs in where it starts
  // pieces) is compiled here, once hot: published and local together ran apk add in half the time.
  if (!heat) machine.enableCompiledBlocks(LOCAL_HEAT);
  if (!machine.installCompiled(module, index)) throw new Error("the compiled code could not be installed");
  lazyStats.compiledAt = Math.round(performance.now() - started);
  lazyStats.compiledBytes = packed.length + packedIndex.length;
}
function pumpNet() {
  if (!net) return;
  for (let frame = machine.egress_outbound(); frame !== undefined; frame = machine.egress_outbound()) net.frame(frame);
}
// A machine resumed by name: what its pieces cost (machine-pieces.mjs).
let lazyStats = null;
// How the machine has been run: milliseconds inside the emulator, slices, and slices that ended idle.
const runStats = { ms: 0, slices: 0, idle: 0 };
// The display's last frame handed to the page (RGBA), to hand over only what changed.
let lastFrame = null;

// Run the guest in slices of about SLICE_MS and yield between them, so input and messages are never
// starved. The yield is a message to this worker itself, which no browser delays the way it delays a
// timer. An emulator that says when its guest went idle (runUntilIdle: an idle HLT, nothing typed
// waiting) gets its slices back to back while the guest has work, and IDLE_GAP_MS apart only once it
// waits, so a silent computation runs at full speed and a prompt nobody types at holds a fifth of a
// core. One that does not say is run back to back for QUIET_MS after it was typed to or printed, then
// IDLE_GAP_MS apart. A key, or the network's answer, ends a gap at once.
// The guest's clock is its own: its TSC runs with its instructions, and an idle HLT jumps it to its next
// timer at once. Left alone, an idle desktop's clock would run many times faster than the visitor's. So
// a guest that is idle and ahead of this page's clock (from when it was resumed) is not run until the
// page's clock catches up, unless a key, the network or its own output calls it sooner; one that fell
// behind (a slow device, a hidden page) runs its idle slices back to back while that moves its clock,
// and one more than CATCH_UP_MS behind is taken as it is.
const CATCH_UP_MS = 60_000;
const MAX_REST_MS = 10_000;
let clock = null;
let wasIdle = false;
function anchorClock() {
  clock = typeof machine?.guestMillis === "function" ? { guest: machine.guestMillis(), wall: performance.now() } : null;
}
function ahead() {
  if (!clock) return 0;
  const by = machine.guestMillis() - clock.guest - (performance.now() - clock.wall);
  if (by < -CATCH_UP_MS) { anchorClock(); return 0; }
  return by;
}
// A resumed machine's date is the snapshot's: it is set to the page's once, at the prompt, and what the
// shell prints for that (its echo, the marker, the next prompt) is not shown.
const CLOCK_SET = /hs-clock-set\r?\n[^\n]*?[#$] /;
let hiding = null;
function setDate() {
  if (arch !== "x86_64" || typeof machine?.guestMillis !== "function") return;
  hiding = { text: "", until: performance.now() + 15_000 };
  machine.feed_input(enc.encode(`date -s @${Math.round(Date.now() / 1000)} >/dev/null; echo hs-clock-""set\n`));
}
const SLICE_MS = 8;
const QUIET_MS = 400;
const IDLE_GAP_MS = 8;
let budget = 250_000;
let busyUntil = 0;
let queued = false;
const beat = new MessageChannel();
beat.port1.onmessage = () => { queued = false; pump(); };
function soon() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  if (queued || !machine) return;
  queued = true;
  beat.port2.postMessage(0);
}
function pump() {
  timer = null;
  if (!machine) return;
  // Idle, ahead of the page's clock, and nothing calls for it: rest until the page's clock gets there.
  // A guest with work runs at full speed, whatever its clock says.
  const early = !wasIdle || performance.now() < busyUntil ? 0 : ahead();
  if (early > IDLE_GAP_MS) { timer = setTimeout(pump, Math.min(early, MAX_REST_MS)); return; }
  const guestBefore = machine.guestMillis?.() ?? 0;
  const started = performance.now();
  // 0: the budget was spent, the guest has work; 1: it went idle; 2: it halted.
  const idleAware = typeof machine.runUntilIdle === "function";
  const state = idleAware ? machine.runUntilIdle(budget) : machine.run(budget) ? 2 : 0;
  const halted = state === 2;
  wasIdle = state === 1;
  pumpNet();
  const took = performance.now() - started;
  runStats.ms += took;
  runStats.slices++;
  if (state === 1) runStats.idle++;
  // Aim the next slice at SLICE_MS, whatever this device's speed; a slice cut short by idleness says
  // nothing of the speed.
  if (state === 0 && took > 0.1) budget = Math.max(50_000, Math.min(20_000_000, Math.round((budget * SLICE_MS) / took)));
  let text = decoder.decode(machine.terminal_delta(), { stream: true });
  // The shell's line editor asks where the cursor is and waits; a terminal answers.
  if (text.includes(CURSOR_QUERY)) {
    machine.feed_input(enc.encode("\u001b[1;1R"));
    text = text.replaceAll(CURSOR_QUERY, "");
    busyUntil = performance.now() + QUIET_MS;
  }
  if (toBash !== null && text) {
    toBash = (toBash + text).slice(-200);
    if (BUSYBOX_PROMPT.test(toBash)) {
      toBash = null;
      machine.feed_input(enc.encode("exec bash -l\n"));
    }
  }
  if (hiding !== null) {
    hiding.text += text;
    text = "";
    const set = CLOCK_SET.exec(hiding.text);
    if (set || performance.now() > hiding.until) {
      text = set ? hiding.text.slice(set.index + set[0].length) : hiding.text;
      hiding = null;
    }
  }
  if (text) {
    self.postMessage({ kind: "output", text });
    busyUntil = performance.now() + QUIET_MS;
  }
  if (halted) return self.postMessage({ kind: "halted", missing: machine.missingPage?.() });
  // Behind the page's clock and catching up: the next idle slice at once.
  const catching = state === 1 && ahead() < 0 && (machine.guestMillis?.() ?? 0) > guestBefore;
  if (idleAware ? state === 0 || catching : performance.now() < busyUntil) soon();
  else timer = setTimeout(pump, IDLE_GAP_MS);
}
function stop() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}
function run(snapshot) {
  machine = arch === "x86_64" ? emulator.X64Workspace.resume(snapshot) : emulator.Workspace.resume_devcontainer(snapshot);
  // A resumed x86-64 machine hands back its whole console, from the first line of its boot. What was
  // printed before the suspend is not printed again: the page shows the prompt the machine waits at.
  if (arch === "x86_64") machine.terminal_delta();
  toBash = null;
  decoder = new TextDecoder();
  anchorClock();
  setDate();
  busyUntil = performance.now() + QUIET_MS;
  soon();
}

async function load(module, wasm) {
  if (emulator) return;
  emulator = await import(module);
  await emulator.default({ module_or_path: wasm });
}
const LAYER = "application/vnd.oci.image.layer.v1.tar+gzip";

const handlers = {
  /**
   * Resume an x86-64 machine by name (holospace/machine/2, machine-pieces.mjs): the manifest only, then
   * the hot pack before it runs; the rest of its RAM is pushed in as it arrives, and anything reached
   * before then is fetched on the spot. Every piece is checked against its name by the emulator.
   */
  async startLazy({ module, wasm, manifest, packs, named, from, mirror = null, blocks = null, compiled = null, setClock = true }) {
    if (machine) refuse("machine.running", "the machine is already running");
    const started = performance.now();
    const pieces = machinePieces(named, from, packs);
    await load(module, wasm);
    if (typeof emulator.X64Workspace?.resumeLazy !== "function") refuse("machine.emulator", "this emulator cannot resume a machine by name");
    arch = "x86_64";
    const loaded = performance.now();
    machine = emulator.X64Workspace.resumeLazy(new Uint8Array(manifest), (label) => pieces.piece(label), (_index, label) => pieces.piece(label));
    pieces.learn(machine.names());
    connectNet(mirror, from);
    // Compiled code by page (#167), when asked: a page of guest code run `blocks` times becomes WebAssembly.
    if (blocks) machine.enableCompiledBlocks?.(blocks);
    // The machine's own compiled code, published with it: installed once it is here, the machine running meanwhile.
    if (compiled && typeof machine.installCompiled === "function") {
      lazyStats = lazyStats ?? {};
      installCompiled(compiled, from, blocks).catch((error) => { (lazyStats ?? {}).compiledError = String(error?.message ?? error); });
    }
    const hotPages = await pieces.hot();
    for (const label of hotPages) for (const index of pieces.pagesOf(label)) machine.providePage(index, pieces.haveOf(label));
    const ready = performance.now();
    machine.terminal_delta();
    toBash = null;
    decoder = new TextDecoder();
    anchorClock();
    // A machine with a shell on its console has its date set there; a PC whose screen is its console has not.
    if (setClock) setDate();
    busyUntil = performance.now() + QUIET_MS;
    soon();
    // The rest of RAM, in the background, a pack at a time, the machine running between.
    lazyStats = pieces.stats;
    pieces.stream((index, bytes) => machine && machine.providePage(index, bytes), () => new Promise((done) => setTimeout(done, 0)))
      .then(() => { lazyStats.streamedAt = Math.round(performance.now() - started); })
      .catch((error) => { lazyStats.streamError = String(error?.message ?? error); });
    return { loadMs: Math.round(loaded - started), resumeMs: Math.round(ready - loaded), hotBytes: pieces.stats.hotBytes, hotPages: hotPages.length };
  },
  /** How a machine resumed by name is getting on: what arrived, how, and what is still absent. */
  lazyStatus() {
    const blocks = machine?.blockStats ? JSON.parse(machine.blockStats()) : null;
    return { ...(lazyStats ?? {}), absent: machine?.absentPages?.() ?? null, net: net?.stats ?? null, blocks, run: { ...runStats, ms: Math.round(runStats.ms), insns: machine?.insns?.() ?? null } };
  },
  /** The page's answer to a fetch out: { status, body } or null. */
  fetchedOut({ fid, answer }) {
    const done = outbound.get(fid);
    outbound.delete(fid);
    done?.(answer ? { status: answer.status, body: new Uint8Array(answer.body) } : null);
    return true;
  },
  /** Load the emulator from bytes the shell checked, if it is not loaded yet, and resume a snapshot the shell checked. */
  async start({ module, wasm, snapshot, arch: wanted = "riscv64" }) {
    if (machine) refuse("machine.running", "the machine is already running");
    if (wanted !== "riscv64" && wanted !== "x86_64") refuse("machine.arch", `this worker runs no ${wanted} machine`);
    const started = performance.now();
    await load(module, wasm);
    if (wanted === "x86_64" && typeof emulator.X64Workspace?.resume !== "function") refuse("machine.emulator", "this emulator cannot resume an x86-64 machine");
    arch = wanted;
    const loaded = performance.now();
    run(new Uint8Array(snapshot));
    return { loadMs: Math.round(loaded - started), resumeMs: Math.round(performance.now() - loaded) };
  },
  /**
   * Boot Holo Linux: the root's layers are put together into a disk here, in this worker, and the
   * kernel is started on it. Its messages are printed as it boots. All bytes were checked by the shell.
   */
  async boot({ module, wasm, kernel, layers, diskBytes }) {
    if (machine) refuse("machine.running", "the machine is already running");
    const started = performance.now();
    await load(module, wasm);
    const loaded = performance.now();
    const image = new emulator.DevcontainerImage();
    for (const layer of layers) image.add_layer(LAYER, new Uint8Array(layer));
    const disk = image.assemble_bootable(diskBytes);
    image.free();
    const assembled = performance.now();
    machine = emulator.Workspace.boot_devcontainer(new Uint8Array(kernel), disk);
    decoder = new TextDecoder();
    toBash = "";
    busyUntil = performance.now() + QUIET_MS;
    soon();
    return { loadMs: Math.round(loaded - started), assembleMs: Math.round(assembled - loaded), bootMs: Math.round(performance.now() - assembled) };
  },
  input({ text }) {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    machine.feed_input(enc.encode(text));
    // Do not wait out an idle gap: the next slice carries this key.
    busyUntil = performance.now() + QUIET_MS;
    soon();
    return true;
  },
  /**
   * What the machine's display shows, when it changed since the last frame asked for: { width, height,
   * pixels } with pixels RGBA, handed over. Null without a display, or with nothing new.
   */
  frame() {
    // A legacy PC draws its text, CGA, EGA and VGA modes into a frame of its own on request; a machine
    // whose guest draws its frame itself has nothing to do here.
    machine?.refreshDisplay?.();
    const mode = machine?.displayMode?.();
    if (!mode) return null;
    const [width, height, bpp, line, first] = mode;
    if (bpp !== 32) return null;
    // The framebuffer is a view of the emulator's memory: copied at once, as B, G, R, unused.
    const raw = new Uint32Array(machine.framebuffer().slice().buffer, first * line * 4);
    const pixels = new Uint32Array(width * height);
    let changed = !lastFrame || lastFrame.length !== pixels.length;
    for (let y = 0; y < height; y++) {
      for (let x = 0, s = y * line, d = y * width; x < width; x++) {
        const p = raw[s + x];
        const q = (0xff000000 | (p & 0xff00) | ((p >>> 16) & 0xff) | ((p & 0xff) << 16)) >>> 0;
        if (!changed && lastFrame[d + x] !== q) changed = true;
        pixels[d + x] = q;
      }
    }
    if (!changed) return null;
    lastFrame = pixels.slice();
    return { width, height, pixels: pixels.buffer, transfer: [pixels.buffer] };
  },
  /** Keyboard and tablet events for the display's input: [device, kind, code, value] each (evdev's). */
  inputs({ events }) {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    for (const [device, kind, code, value] of events) machine.inputEvent(device, kind, code, value);
    busyUntil = performance.now() + QUIET_MS;
    soon();
    return true;
  },
  /** Take the machine's whole state, stop it, and hand the bytes to the shell to keep. */
  suspend() {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    stop();
    const started = performance.now();
    const snapshot = machine.suspend();
    machine.free();
    machine = null;
    return { snapshot: snapshot.buffer, bytes: snapshot.length, ms: Math.round(performance.now() - started), transfer: [snapshot.buffer] };
  },
  /** Resume from a snapshot the shell took from its store, after the lifecycle kernel allowed it. */
  resume({ snapshot }) {
    if (machine) refuse("machine.running", "the machine is already running");
    if (!emulator) refuse("machine.emulator", "the emulator is not loaded");
    const started = performance.now();
    run(new Uint8Array(snapshot));
    return { ms: Math.round(performance.now() - started) };
  },
  terminate() {
    stop();
    if (machine) machine.free();
    machine = null;
    return true;
  },
  /** The shared workspace: a file written here is /workspace/<name> in the guest, and the reverse. */
  write({ name, text }) {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    machine.ws_write(name, enc.encode(text));
    return true;
  },
  read({ name }) {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    return new TextDecoder().decode(machine.ws_read(name));
  },
  /**
   * The workspace by path, for an editor: workspace.mjs is the provider that calls this. Paths arrive
   * already checked there and are checked again here, because this worker is what touches the guest.
   */
  fs({ op, path, to, data, files }) {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    // checkPath refuses anything that could name a place outside the folder.
    const inside = (value) => checkPath(value) || refuse("fs.path", "not a path inside the workspace");
    if (op === "writeAll") {
      // Many files, one after another: the guest's folder has no single change to make them in.
      const checked = files.map(([name, content]) => [inside(name), new Uint8Array(content)]);
      for (const [name, content] of checked) {
        if (name.includes("/")) machine.ws_mkdir_path(name.slice(0, name.lastIndexOf("/")));
        machine.ws_write_path(name, content);
      }
      return true;
    }
    const at = path === "" ? "" : inside(path);
    if (op === "stat") return at === "" ? { dir: true, size: 0 } : JSON.parse(machine.ws_stat_path(at) ?? "null");
    if (op === "list") return JSON.parse((at === "" ? machine.ws_list() : machine.ws_list_path(at)) ?? "null");
    if (op === "read") {
      const bytes = at === "" ? undefined : machine.ws_read_path(at);
      return bytes === undefined ? null : { bytes: bytes.buffer, transfer: [bytes.buffer] };
    }
    if (at === "") refuse("fs.path", "the workspace itself is not changed");
    if (op === "write") return machine.ws_write_path(at, new Uint8Array(data)), true;
    if (op === "mkdir") return machine.ws_mkdir_path(at), true;
    if (op === "delete") return machine.ws_delete_path(at);
    if (op === "rename") return machine.ws_rename_path(at, inside(to));
    refuse("fs.request", `unknown file request ${op}`);
  },
};

// Requests come from the page (input, the shared files) and, over a port the page hands in, from the
// shell's worker (start, suspend, resume, terminate). Snapshots travel on that port, worker to worker,
// so the page's own thread never holds one.
function serve(target) {
  return async ({ data }) => {
    const { id, kind } = data;
    try {
      if (kind === "connect") {
        data.port.onmessage = serve(data.port);
        return target.postMessage({ id, ok: true, value: true });
      }
      if (!handlers[kind]) refuse("machine.request", `unknown request ${kind}`);
      const value = await handlers[kind](data);
      // Large buffers are handed over, not copied.
      const transfer = value?.transfer ?? [];
      if (value?.transfer) delete value.transfer;
      target.postMessage({ id, ok: true, value }, transfer);
    } catch (error) {
      target.postMessage({ id, ok: false, error: error?.message ?? String(error), code: error?.code });
    }
  };
}
self.onmessage = serve(self);
