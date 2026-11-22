// The Linux machine's own worker. It holds the emulator (Hologram's, as published) and nothing else:
// no kernel of ours, no storage, no network. It never cold-boots: it starts by resuming a snapshot the
// shell fetched or took from its store and checked, and it suspends and resumes only when told to.
// Whether a suspend or resume is allowed is decided before a message reaches this worker, by the
// lifecycle kernel. A snapshot it takes is handed to the shell to keep; nothing is kept here.
import { checkPath } from "./workspace.mjs";

const enc = new TextEncoder();
const CURSOR_QUERY = "\u001b[6n";
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

let emulator = null;
let machine = null;
let decoder = null;
let timer = null;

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
  /** Load the emulator from bytes the shell checked, if it is not loaded yet, and resume a snapshot the shell checked. */
  async start({ module, wasm, snapshot }) {
    if (machine) refuse("machine.running", "the machine is already running");
    const started = performance.now();
    if (!emulator) {
      emulator = await import(module);
      await emulator.default({ module_or_path: wasm });
    }
    const loaded = performance.now();
    run(new Uint8Array(snapshot));
    return { loadMs: Math.round(loaded - started), resumeMs: Math.round(performance.now() - loaded) };
  },
  input({ text }) {
    if (!machine) refuse("machine.not-running", "the machine is not running");
    machine.feed_input(enc.encode(text));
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
