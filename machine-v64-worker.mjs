// The x86-64 machine's own worker. It holds v64 (vendor/v64, an x86-64 PC that compiles the guest's
// code to WebAssembly) and nothing else: no kernel of ours, no storage, no network. It speaks the same
// requests as machine-worker.mjs (boot, input, suspend, resume, terminate), so the shell drives either
// machine the same way.
// Every byte it runs was fetched and checked by the shell's worker: the emulator's module, its wasm,
// its display plugin and BIOS, and the guest's kernel, initramfs and ISO. The module and the plugin
// are loaded from those bytes, never fetched again by address.
// Whether a start, suspend or resume is allowed is decided before a message reaches this worker, by
// the lifecycle kernel. A state it saves is handed to the shell to keep; nothing is kept here but the
// images, so that a resume in this same worker needs nothing sent again.
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

// A module worker has importScripts, but it always throws; v64 loads its plugins with it whenever it
// exists, and its machine would then never finish loading. Without it, v64 imports the plugin as a module.
delete self.importScripts;
if (typeof self.importScripts === "function") self.importScripts = undefined;

let V86 = null;
let parts = null; // { wasm, plugin, bios, vgabios, kernel, initrd, iso, memoryBytes, cmdline }
let emulator = null;
let stopping = false;
// Alpine's ISO boots to a login prompt; the machine logs in as root there once, as a console does.
let loggedIn = false;
let seen = "";

// What the guest prints on its serial port, sent to the page in pieces rather than byte by byte.
const decoder = new TextDecoder();
let pending = [];
let flushing = false;
function flush() {
  flushing = false;
  if (!pending.length) return;
  const text = decoder.decode(new Uint8Array(pending), { stream: true });
  pending = [];
  if (!loggedIn && emulator) {
    seen = (seen + text).slice(-200);
    if (/login: $/.test(seen)) { loggedIn = true; emulator.serial0_send("root\n"); }
  }
  if (text) self.postMessage({ kind: "output", text });
}

async function load({ libv86, wasm, plugin, bios, vgabios }) {
  if (V86) return;
  const url = URL.createObjectURL(new Blob([libv86], { type: "text/javascript" }));
  try { ({ V86 } = await import(url)); } finally { URL.revokeObjectURL(url); }
  parts = { ...parts, wasm, plugin, bios, vgabios };
}

/** A new machine on the images this worker holds. It runs at once, or waits for a state to resume. */
function machine(autostart) {
  const plugin = URL.createObjectURL(new Blob([parts.plugin], { type: "text/javascript" }));
  const made = new V86({
    cpu_type: "x86_64",
    memory_size: parts.memoryBytes,
    // A display device the guest's firmware writes to; nothing is drawn. The console is the serial port.
    graphics_adapter: "bochs_vga",
    graphics_adapter_path: plugin,
    wasm_fn: async (imports) => (await WebAssembly.instantiate(parts.wasm, imports)).instance.exports,
    net_device: { type: "none" },
    audio_device: "none",
    acpi: true,
    bios: { buffer: parts.bios },
    vga_bios: { buffer: parts.vgabios },
    bzimage: { buffer: parts.kernel },
    initrd: { buffer: parts.initrd },
    cdrom: { buffer: parts.iso },
    cmdline: parts.cmdline,
    disable_keyboard: true,
    disable_mouse: true,
    disable_speaker: true,
    autostart,
  });
  made.add_listener("serial0-output-byte", (byte) => {
    pending.push(byte);
    if (!flushing) { flushing = true; setTimeout(flush, 0); }
  });
  made.add_listener("emulator-stopped", () => { if (!stopping && emulator === made) self.postMessage({ kind: "halted" }); });
  return new Promise((resolve, reject) => {
    made.add_listener("emulator-loaded", () => { URL.revokeObjectURL(plugin); resolve(made); });
    setTimeout(() => reject(Object.assign(new Error("the machine did not load"), { code: "machine.load" })), 60_000);
  });
}

const handlers = {
  /** Load v64 from bytes the shell checked and boot the guest from images the shell checked. */
  async boot({ libv86, wasm, plugin, bios, vgabios, kernel, initrd, iso, memoryBytes, cmdline }) {
    if (emulator) refuse("machine.running", "the machine is already running");
    const started = performance.now();
    await load({ libv86, wasm, plugin, bios, vgabios });
    parts = { ...parts, kernel, initrd, iso, memoryBytes, cmdline };
    const loaded = performance.now();
    loggedIn = false;
    seen = "";
    emulator = await machine(true);
    return { loadMs: Math.round(loaded - started), bootMs: Math.round(performance.now() - loaded) };
  },
  input({ text }) {
    if (!emulator) refuse("machine.not-running", "the machine is not running");
    emulator.serial0_send(text);
    return true;
  },
  /** Save the machine's whole state, stop it, and hand the bytes to the shell to keep. */
  async suspend() {
    if (!emulator) refuse("machine.not-running", "the machine is not running");
    const started = performance.now();
    stopping = true;
    try {
      await emulator.stop();
      const state = await emulator.save_state();
      await emulator.destroy();
      emulator = null;
      return { snapshot: state, bytes: state.byteLength, ms: Math.round(performance.now() - started), transfer: [state] };
    } finally {
      stopping = false;
    }
  },
  /**
   * Resume a state the shell took from its store, after the lifecycle kernel allowed it. A new worker
   * (after a reload) is sent the emulator and the images with it; one that booted holds them already.
   */
  async resume({ snapshot, libv86, wasm, plugin, bios, vgabios, kernel, initrd, iso, memoryBytes, cmdline }) {
    if (emulator) refuse("machine.running", "the machine is already running");
    if (libv86) await load({ libv86, wasm, plugin, bios, vgabios });
    if (kernel) parts = { ...parts, kernel, initrd, iso, memoryBytes, cmdline };
    if (!V86 || !parts?.iso) refuse("machine.emulator", "the emulator or the guest's images are not loaded");
    const started = performance.now();
    loggedIn = true;
    const made = await machine(false);
    await made.restore_state(snapshot);
    emulator = made;
    await made.run();
    return { ms: Math.round(performance.now() - started) };
  },
  async terminate() {
    stopping = true;
    try { if (emulator) await emulator.destroy(); } finally { stopping = false; }
    emulator = null;
    return true;
  },
  // The x86-64 machine has no shared /workspace yet (v64 has virtio-9p; it is not wired here).
  write() { refuse("machine.fs", "the x86-64 machine has no shared workspace yet"); },
  read() { refuse("machine.fs", "the x86-64 machine has no shared workspace yet"); },
  fs() { refuse("machine.fs", "the x86-64 machine has no shared workspace yet"); },
};

// Requests come from the page (input) and, over a port the page hands in, from the shell's worker
// (boot, suspend, resume, terminate). Images and states travel on that port, worker to worker, so the
// page's own thread never holds one.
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
      const transfer = value?.transfer ?? [];
      if (value?.transfer) delete value.transfer;
      target.postMessage({ id, ok: true, value }, transfer);
    } catch (error) {
      target.postMessage({ id, ok: false, error: error?.message ?? String(error), code: error?.code });
    }
  };
}
self.onmessage = serve(self);
