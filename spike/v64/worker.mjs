// Measurement spike: v64 (an x86-64 PC emulator that compiles guest code to WebAssembly), driven
// headless from a dedicated worker over its serial port, booting Alpine 3.24 x86_64 from its ISO.
// Nothing here is product code. It records how long each step takes, in this browser, on this machine.
// The files come from ./cache (see README.md): v64's build at a pinned commit and Alpine's pinned ISO.
const now = () => performance.now();
const say = (kind, data = {}) => self.postMessage({ kind, ...data });
const get = async (path) => { const r = await fetch(`./cache/${path}`); if (!r.ok) throw new Error(`${path}: ${r.status}`); return r.arrayBuffer(); };
const hex = async (buffer) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", buffer))].map((b) => b.toString(16).padStart(2, "0")).join("");
const gzip = async (bytes) => new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };

let V86 = null;
const CURSOR_QUERY = "\u001b[6n";
const CURSOR_ANSWER = "\u001b[1;1R";
// Anything v64 rejects without a listener, reported rather than lost.
self.addEventListener("unhandledrejection", (e) => say("rejection", { error: String(e.reason?.stack ?? e.reason).slice(0, 800) }));
self.addEventListener("error", (e) => say("worker-error", { error: String(e.message) }));
let files = null;

// One machine and what its serial port printed, decoded as it arrives.
function machine({ autostart }) {
  const dec = new TextDecoder();
  const state = { out: "", waiters: [] };
  const emulator = new V86({
    wasm_path: "./cache/build/v86.wasm",
    cpu_type: "x86_64",
    memory_size: 512 * 1024 * 1024,
    graphics_adapter: "bochs_vga",
    acpi: true,
    bios: { buffer: files.bios },
    vga_bios: { buffer: files.vgabios },
    bzimage: { buffer: files.kernel },
    initrd: { buffer: files.initrd },
    cdrom: { buffer: files.iso },
    cmdline: "console=ttyS0 modules=loop,squashfs,sd-mod,usb-storage",
    disable_keyboard: true,
    disable_mouse: true,
    disable_speaker: true,
    autostart,
  });
  emulator.add_listener("serial0-output-byte", (byte) => {
    state.out += dec.decode(new Uint8Array([byte]), { stream: true });
    // BusyBox's line editor asks the terminal where the cursor is and waits; a terminal answers.
    if (state.out.endsWith(CURSOR_QUERY)) { state.out = state.out.slice(0, -CURSOR_QUERY.length); emulator.serial0_send("[1;1R"); }
    if (state.out.length > 200_000) state.out = state.out.slice(-100_000);
    for (const w of [...state.waiters]) if (w.test(state.out)) { state.waiters.splice(state.waiters.indexOf(w), 1); w.done(); }
  });
  const until = (pattern, seconds) => new Promise((resolve, reject) => {
    const from = state.out.length;
    // Look only at what arrives after the wait began.
    const w = { test: (out) => pattern.test(out.slice(from)), done: resolve };
    if (w.test(state.out)) return resolve();
    state.waiters.push(w);
    setTimeout(() => { const i = state.waiters.indexOf(w); if (i >= 0) { state.waiters.splice(i, 1); reject(Object.assign(new Error(`timeout waiting for ${pattern}`), { tail: state.out.slice(-600) })); } }, seconds * 1000);
  });
  const ready = new Promise((resolve, reject) => {
    emulator.add_listener("emulator-loaded", resolve);
    setTimeout(() => reject(Object.assign(new Error("the machine did not load in 60 s"), { tail: state.out.slice(-600) })), 60_000);
  });
  return { emulator, state, until, ready, send: (text) => emulator.serial0_send(text) };
}

const PROMPT = /:~# $/;
// A command ends when the guest prints a marker it had to compute, so the typed line's own echo
// never counts as the answer.
let marks = 1000;
async function command(m, line, seconds = 60) {
  const n = ++marks;
  const t = now();
  const waiting = m.until(new RegExp(`__E${n}__\\r?\\n`), seconds);
  m.send(`${line}; echo __E$((${n}+0))__\n`);
  await waiting;
  return now() - t;
}

// A key's way back as an echo: one character typed at the prompt, timed until the guest prints it.
async function echoes(m, count) {
  const times = [];
  for (let i = 0; i < count; i++) {
    const ch = String.fromCharCode(97 + (i % 26));
    const t = now();
    const waiting = m.until(new RegExp(ch + "$"), 10);
    m.send(ch);
    await waiting;
    times.push(now() - t);
    await new Promise((r) => setTimeout(r, 30));
  }
  // Clear the typed line.
  m.send("\u0015");
  await command(m, "true", 10);
  return times;
}

self.onmessage = async ({ data: options }) => {
  try {
    // A module worker has importScripts, but it always throws. v64's plugin loader uses it whenever it
    // exists, so the display plugin would fail to load and the machine would never finish loading. Without
    // it the loader imports the plugin as a module, as it does in a page.
    delete self.importScripts;
    if (typeof self.importScripts === "function") self.importScripts = undefined;
    let t = now();
    ({ V86 } = await import("./cache/build/libv86.mjs"));
    say("step", { step: "libv86 module loaded", ms: now() - t });

    t = now();
    const [bios, vgabios, kernel, initrd, iso] = await Promise.all(["bios/seabios.bin", "bios/vgabios.bin", "alpine/vmlinuz-virt", "alpine/initramfs-virt", "alpine/alpine-virt-3.24.0-x86_64.iso"].map(get));
    files = { bios, vgabios, kernel, initrd, iso };
    say("step", { step: "BIOS, kernel, initramfs and ISO fetched", ms: now() - t, kernel: kernel.byteLength, initrd: initrd.byteLength, iso: iso.byteLength });

    t = now();
    let m = machine({ autostart: true });
    await m.ready;
    say("step", { step: "machine constructed (wasm compiled)", ms: now() - t });

    t = now();
    await m.until(/login: $/, options.bootSeconds ?? 300);
    const toLogin = now() - t;
    const loggedIn = m.until(PROMPT, 60);
    m.send("root\n");
    await loggedIn;
    say("step", { step: "cold boot to a root prompt", ms: now() - t, toLoginMs: toLogin, instructions: m.emulator.get_instruction_counter() });

    const firstMs = await command(m, "uname -a; echo one-$((6*7))");
    say("step", { step: "first command", ms: firstMs, saw: /one-42/.test(m.state.out), tail: m.state.out.slice(-300) });

    const times = await echoes(m, 30);
    say("step", { step: "a key back as an echo", medianMs: median(times), p90Ms: p90(times), maxMs: Math.max(...times) });

    // Raw speed once booted: a shell loop, timed by the guest's own instruction count and by the clock.
    const before = m.emulator.get_instruction_counter();
    t = now();
    const loopMs = await command(m, "i=0; while [ $i -lt 300000 ]; do i=$((i+1)); done; echo loop-$i", 300);
    const counted = m.emulator.get_instruction_counter() - before;
    say("step", { step: "shell loop of 300000", ms: loopMs, mips: counted / 1e6 / ((now() - t) / 1000) });

    // Save the whole machine, and how large it is packed.
    t = now();
    const saved = await m.emulator.save_state();
    const saveMs = now() - t;
    t = now();
    const packed = await gzip(new Uint8Array(saved));
    say("step", { step: "save_state", ms: saveMs, bytes: saved.byteLength, gzipMs: now() - t, gzipBytes: packed.length, sha256: await hex(saved) });
    // What the shell's store would keep: 256 KiB chunks, empty ones and repeats stored once.
    // (SHA-256 stands in for BLAKE3 here; only equality matters.)
    t = now();
    const CHUNK = 256 * 1024;
    const seen = new Set();
    let zero = 0, unique = 0, uniqueBytes = 0;
    for (let at = 0; at < saved.byteLength; at += CHUNK) {
      const part = new Uint8Array(saved, at, Math.min(CHUNK, saved.byteLength - at));
      if (part.every((b) => b === 0)) { zero++; continue; }
      const key = await hex(part.slice());
      if (!seen.has(key)) { seen.add(key); unique++; uniqueBytes += part.length; }
    }
    const chunks = Math.ceil(saved.byteLength / CHUNK);
    say("step", { step: "the state as 256 KiB chunks", chunks, zero, unique, uniqueBytes, ms: now() - t });

    // Restore it into a fresh machine, as a reload would: a new instance, the same images, the state.
    await m.emulator.destroy();
    t = now();
    m = machine({ autostart: false });
    await m.ready;
    const builtMs = now() - t;
    t = now();
    await m.emulator.restore_state(saved);
    await m.emulator.run();
    const restoreMs = now() - t;
    t = now();
    const afterMs = await command(m, "echo two-$((8*8)); uptime", 60);
    say("step", { step: "restored into a new machine, then a command", builtMs, restoreMs, commandMs: afterMs, firstAnswerMs: now() - t, saw: /two-64/.test(m.state.out), tail: m.state.out.slice(-200) });
    await m.emulator.destroy();
    say("done");
  } catch (error) {
    say("error", { error: String(error?.stack ?? error).slice(0, 800), tail: error?.tail });
  }
};
