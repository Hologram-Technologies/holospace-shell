// Measurement spike: the emulator Hologram already publishes, driven from a dedicated worker.
// Nothing here is product code. It records how long each step takes, in this browser, on this machine.
const SITE = "https://hologram-technologies.github.io/holospaces";
const now = () => performance.now();
const say = (kind, data = {}) => self.postMessage({ kind, ...data });
const gunzip = async (bytes) => new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
const gzip = async (bytes) => new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
const get = async (path) => { const r = await fetch(`${SITE}/${path}`); if (!r.ok) throw new Error(`${path}: ${r.status}`); return new Uint8Array(await r.arrayBuffer()); };
const dec = new TextDecoder(); const enc = new TextEncoder();
const CHUNK = 2_000_000;

// Run until the console shows a shell prompt at the end of its output, or the budget of seconds runs out.
function runUntilPrompt(ws, seconds, sinceOutput = "") {
  const started = now(); let chunks = 0; let out = sinceOutput;
  for (;;) {
    const halted = ws.run(CHUNK); chunks++;
    let delta = dec.decode(ws.terminal_delta());
    // The shell's line editor asks the terminal where the cursor is; a terminal answers. Without an answer it waits.
    if (delta.includes("[6n")) { ws.feed_input(enc.encode("[1;1R")); delta = delta.replaceAll("[6n", ""); }
    out += delta;
    const tail = out.slice(-40);
    if (/[#$] $/.test(tail)) return { ok: true, ms: now() - started, chunks, out, halted };
    if (halted) return { ok: false, why: "halted", ms: now() - started, chunks, out };
    if (now() - started > seconds * 1000) return { ok: false, why: "timeout", ms: now() - started, chunks, out };
  }
}
function command(ws, line, seconds = 30) {
  ws.terminal_delta();
  ws.feed_input(enc.encode(line + "\n"));
  return runUntilPrompt(ws, seconds);
}

self.onmessage = async ({ data: options }) => {
  try {
    let t = now();
    const wasm = await import(`${SITE}/pkg/holospaces_web.js`);
    await wasm.default(`${SITE}/pkg/holospaces_web_bg.wasm`);
    say("step", { step: "emulator module loaded", ms: now() - t });

    t = now();
    const [kernelGz, layer] = await Promise.all([get("devcontainer-kernel.gz"), get("devcontainer-lsp-layer.tar.gz")]);
    const kernel = await gunzip(kernelGz);
    say("step", { step: "kernel and root layer fetched", ms: now() - t, kernelGz: kernelGz.length, kernel: kernel.length, layerGz: layer.length });

    t = now();
    const image = new wasm.DevcontainerImage();
    image.add_layer("application/vnd.oci.image.layer.v1.tar+gzip", layer);
    const rootfs = image.assemble_bootable(128 * 1024 * 1024);
    say("step", { step: "root disk assembled", ms: now() - t, rootfs: rootfs.length });

    t = now();
    let ws = wasm.Workspace.boot_devcontainer(kernel, rootfs);
    const boot = runUntilPrompt(ws, options.bootSeconds ?? 240);
    say("step", { step: "cold boot to prompt", ok: boot.ok, why: boot.why, ms: boot.ms, instructions: boot.chunks * CHUNK, mips: (boot.chunks * CHUNK) / 1e6 / (boot.ms / 1000), tail: boot.out.slice(-600) });
    if (!boot.ok) return say("done");

    const first = command(ws, "uname -a; echo one-$((6*7))");
    say("step", { step: "first command", ok: first.ok, ms: first.ms, instructions: first.chunks * CHUNK, tail: first.out.slice(-400) });

    // The editor's side of the shared workspace: write a file from outside, read it inside the guest.
    t = now();
    ws.ws_write("spike.txt", enc.encode("written from the page\n"));
    const shared = command(ws, "ls /workspace 2>/dev/null | head -5; cat /workspace/spike.txt 2>&1; mount | grep -i 9p");
    say("step", { step: "file written outside, read in the guest", ok: shared.ok, ms: now() - t, seen: shared.out.includes("written from the page"), tail: shared.out.slice(-500) });
    const back = command(ws, "echo from-the-guest > /workspace/guest.txt; sync");
    let read = null; try { read = dec.decode(ws.ws_read("guest.txt")); } catch (error) { read = "ERR " + error; }
    say("step", { step: "file written in the guest, read outside", ok: back.ok, read });

    t = now();
    const snapshot = ws.suspend();
    const suspendMs = now() - t;
    t = now();
    const packed = await gzip(snapshot);
    say("step", { step: "suspend", ms: suspendMs, snapshot: snapshot.length, gzipMs: now() - t, snapshotGz: packed.length });

    ws.free?.();
    t = now();
    const unpacked = await gunzip(packed);
    const gunzipMs = now() - t;
    t = now();
    ws = wasm.Workspace.resume_devcontainer(unpacked);
    const resumeMs = now() - t;
    const after = command(ws, "cat /workspace/guest.txt; echo two-$((8*8))");
    say("step", { step: "resume, then a command", gunzipMs, resumeMs, ok: after.ok, commandMs: after.ms, sawGuestFile: after.out.includes("from-the-guest"), tail: after.out.slice(-300) });

    // Raw speed once booted: a fixed count of instructions on a busy loop.
    ws.terminal_delta(); ws.feed_input(enc.encode("while :; do :; done\n"));
    t = now(); const N = 20; for (let i = 0; i < N; i++) ws.run(CHUNK);
    say("step", { step: "busy loop speed", mips: (N * CHUNK) / 1e6 / ((now() - t) / 1000) });
    say("done");
  } catch (error) {
    say("error", { error: String(error?.stack ?? error).slice(0, 800) });
  }
};
