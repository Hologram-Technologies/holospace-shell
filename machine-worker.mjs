// The Linux machine's own worker. It holds the emulator (Hologram's, as published) and nothing else:
// no kernel of ours, no storage, no network. It never cold-boots: it starts by resuming a snapshot the
// shell fetched by name and checked, and it suspends and resumes only when told to. Whether a suspend
// or resume is allowed is decided before a message reaches this worker, by the lifecycle kernel.
const enc = new TextEncoder();
const CURSOR_QUERY = "\u001b[6n";
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const gzip = async (bytes) => new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
const gunzip = async (bytes) => new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());

let emulator = null;
let machine = null;
let decoder = null;
let timer = null;
// Snapshots taken in this session, packed, by the number the lifecycle kernel gave each.
const snapshots = new Map();

// Run the guest in short slices so input and messages are never starved, and pass on what it printed.
function pump() {
  timer = null;
  if (!machine) return;
  const started = performance.now();
  let halted = false;
  while (!halted && performance.now() - started < 12) halted = machine.run(250_000);
  let text = decoder.decode(machine.terminal_delta(), { stream: true });
  // The shell's line editor asks where the cursor is and waits; a terminal answers.
  if (text.includes(CURSOR_QUERY)) {
    machine.feed_input(enc.encode("\u001b[1;1R"));
    text = text.replaceAll(CURSOR_QUERY, "");
  }
  if (text) self.postMessage({ kind: "output", text });
  if (halted) return self.postMessage({ kind: "halted" });
  timer = setTimeout(pump, 16);
}
function stop() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}
function run(snapshot) {
  machine = emulator.Workspace.resume_devcontainer(snapshot);
  decoder = new TextDecoder();
  pump();
}

const handlers = {
  /** Load the emulator from bytes the shell checked, and resume the published snapshot. */
  async start({ module, wasm, snapshot }) {
    if (machine) refuse("machine.running", "the machine is already running");
    const started = performance.now();
    emulator = await import(module);
    await emulator.default({ module_or_path: wasm });
    const loaded = performance.now();
    run(new Uint8Array(snapshot));
    return { loadMs: Math.round(loaded - started), resumeMs: Math.round(performance.now() - loaded) };
  },
  input({ text }) {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    machine.feed_input(enc.encode(text));
    return true;
  },
  /** Take the machine's whole state as snapshot `number`, and stop it. */
  async suspend({ number }) {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    stop();
    const started = performance.now();
    const snapshot = machine.suspend();
    machine.free();
    machine = null;
    const packed = await gzip(snapshot);
    snapshots.set(number, packed);
    return { bytes: snapshot.length, packed: packed.length, ms: Math.round(performance.now() - started) };
  },
  /** Resume from snapshot `number`, which the lifecycle kernel has confirmed is the latest. */
  async resume({ number }) {
    if (machine) refuse("machine.running", "the machine is already running");
    const packed = snapshots.get(number);
    if (!packed) refuse("machine.snapshot", `no snapshot numbered ${number} is held`);
    const started = performance.now();
    run(await gunzip(packed));
    return { ms: Math.round(performance.now() - started) };
  },
  terminate() {
    stop();
    if (machine) machine.free();
    machine = null;
    snapshots.clear();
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
};

self.onmessage = async ({ data }) => {
  const { id, kind } = data;
  try {
    if (!handlers[kind]) refuse("machine.request", `unknown request ${kind}`);
    self.postMessage({ id, ok: true, value: await handlers[kind](data) });
  } catch (error) {
    self.postMessage({ id, ok: false, error: error?.message ?? String(error), code: error?.code });
  }
};
