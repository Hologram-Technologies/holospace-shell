// A machine-backed app: an app whose own code names a whole machine for its holospace to run.
//
// A Prism app is a model compiled to a small guest that answers one request at a time, and a View that
// may not run WebAssembly or reach the network. Neither can hold a 64-bit Linux. So the app does not
// carry the machine; it names it. Asked the fixed request `holospace.machine`, its own code answers
// `machine blake3:<label>`, and an acceptance vector records that answer, so the app's own label pins it.
// The label is that of a small record (holospace/machine/1) naming every part of the machine by its own
// BLAKE3 label: the emulator's module and wasm, and the packed snapshot with its SHA-256 and length.
//
// The holospace fetches each part by its label, takes it only if its bytes are that label, resumes the
// machine in a worker, and answers the app's View from it: a request is a command line, and the answer
// is what the machine printed before it was back at its prompt. An app that answers the question with
// anything else is an ordinary app, and nothing here runs.
import { labelOf } from "./store.mjs";
import { scriptURL } from "./trusted-types.mjs";

export const MACHINE_QUESTION = "holospace.machine";
const ANSWER = /^machine (blake3:[0-9a-f]{64})$/;
const LABEL = /^blake3:[0-9a-f]{64}$/;
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const enc = new TextEncoder();

/** The label of the machine an opened app names, or null when it names none. */
export async function machineOf(opened) {
  if (typeof opened?.dispatch !== "function") return null;
  let said;
  try { said = new TextDecoder("utf-8", { fatal: true }).decode(await opened.dispatch(enc.encode(MACHINE_QUESTION))); } catch { return null; }
  return ANSWER.exec(said)?.[1] ?? null;
}

/**
 * Fetch a machine by its label: the record, then each part it names, every one taken only if its bytes
 * are its label. `from` is the folder that serves each part under the 64 hex of its label.
 * Gives { record, module, wasm, snapshot, fetchMs, checkMs }, or { catalog: [{ id, name, line, machine }] } when
 * the label names a catalog of machines (holospace/machines/1): the caller picks one and fetches it the same way.
 */
export async function fetchMachine(name, { from, fetchBytes = defaultFetch, byName = true } = {}) {
  if (!LABEL.test(name ?? "")) refuse("machine.name", `${JSON.stringify(name)} is not the BLAKE3 label of a machine`);
  const started = performance.now();
  const byLabel = async (label, what) => {
    if (!LABEL.test(label ?? "")) refuse("machine.record", `the machine's ${what} is not named by a BLAKE3 label`);
    const bytes = await fetchBytes(new URL(label.slice(7), from).href);
    if (labelOf(bytes) !== label) refuse("machine.altered", `the machine's ${what} at ${from} is ${labelOf(bytes)}, not ${label}`);
    return bytes;
  };
  // A part the record also names gzipped (`zipped`): that is fetched, checked, unpacked, and the unpacked bytes
  // checked against the part's own label. A record without it is fetched as before.
  const unzipped = async (label, zipped, what) => {
    if (!zipped) return byLabel(label, what);
    const packed = await byLabel(zipped, `${what} (gzipped)`);
    const bytes = new Uint8Array(await new Response(new Response(packed).body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    if (labelOf(bytes) !== label) refuse("machine.altered", `the machine's ${what}, unpacked, is ${labelOf(bytes)}, not ${label}`);
    return bytes;
  };
  const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await byLabel(name, "record")));
  // A catalog (holospace/machines/1): the machines the app offers, each by its label, for the visitor to pick.
  if (record?.schema === "holospace/machines/1") {
    const machines = Array.isArray(record.machines) ? record.machines : [];
    if (machines.length === 0 || !machines.every((m) => typeof m?.id === "string" && typeof m?.name === "string" && LABEL.test(m?.machine ?? ""))) refuse("machine.record", "the app's catalog of machines is not well formed");
    // Where each system's source is and its license, when the catalog says (an https URL only).
    const https = (list) => (Array.isArray(list) ? list : [list]).filter((s) => /^https:\/\//.test(s ?? ""));
    return { catalog: machines.map(({ id, name, line = "", machine, source, license }) => ({ id, name, line: String(line), machine, ...(https(source).length ? { source: https(source) } : {}), ...(typeof license === "string" && license ? { license } : {}) })) };
  }
  if (record?.schema !== "holospace/machine/1" && record?.schema !== "holospace/machine/2") refuse("machine.record", "the machine's record is not a holospace/machine record");
  // One emulator runs both: an x86-64 machine, and a PC that starts in real mode (i686: DOS, early Linux).
  if (record.arch !== "x86_64" && record.arch !== "i686") refuse("machine.arch", `this holospace runs no ${record.arch} machine`);
  // By name (holospace/machine/2): the emulator, the manifest and the hot pack now, all at once; the
  // machine fetches the rest as it reaches it (machine-pieces.mjs).
  if (byName && record.named) {
    const early = [record.named.hot?.index, record.named.hot?.pack, record.named.warm?.index].filter(Boolean);
    const zipped = { [record.named.hot?.pack]: record.named.hot?.gz };
    const [module, wasm, manifest, ...packs] = await Promise.all([unzipped(record.emulator?.module, record.emulator?.gz?.module, "emulator module"), unzipped(record.emulator?.wasm, record.emulator?.gz?.wasm, "emulator"), byLabel(record.named.manifest, "manifest"), ...early.map((l) => unzipped(l, zipped[l], "hot pack"))]);
    return { record, module, wasm, manifest, packs: Object.fromEntries(early.map((l, i) => [l, packs[i]])), from, fetchMs: Math.round(performance.now() - started), checkMs: 0 };
  }
  const [module, wasm, packed] = await Promise.all([unzipped(record.emulator?.module, record.emulator?.gz?.module, "emulator module"), unzipped(record.emulator?.wasm, record.emulator?.gz?.wasm, "emulator"), byLabel(record.snapshot?.packed, "snapshot")]);
  const fetched = performance.now();
  const snapshot = new Uint8Array(await new Response(new Response(packed).body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", snapshot)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (snapshot.length !== record.snapshot.bytes || sha !== record.snapshot.sha256) refuse("machine.snapshot", "the unpacked snapshot is not the one the record names");
  return { record, module, wasm, snapshot, fetchMs: Math.round(fetched - started), checkMs: Math.round(performance.now() - fetched) };
}

async function defaultFetch(url) {
  const response = await fetch(url, { cache: "force-cache" });
  if (!response.ok) refuse("machine.fetch", `${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

// Control sequences dropped, carriage returns and backspaces honoured: what the screen would show.
export function plain(text) {
  let out = "";
  // A carriage return before a line feed ends the line; it erases nothing (the shell's line editor wraps a
  // long command line with "\r\r\n").
  for (const part of text.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[@-_]/g, "").replace(/\r+\n/g, "\n").split(/(\n|\r|\u0008)/)) {
    if (part === "\n") out += "\n";
    else if (part === "\r") out = out.slice(0, out.lastIndexOf("\n") + 1);
    else if (part === "\u0008") { if (out && !out.endsWith("\n")) out = out.slice(0, -1); }
    else out += part;
  }
  return out;
}

/**
 * Where the echo of `line` ends in `seen` (the line feed after it), or -1 before it has all been echoed.
 * The shell breaks a command line longer than its terminal is wide, so the echo is the command's own
 * characters with line feeds among them; anything else there, and the echo ends at the first line feed.
 */
export function echoEnd(seen, line) {
  let i = 0;
  for (let j = 0; j < line.length; ) {
    if (i >= seen.length) return -1;
    if (seen[i] === line[j]) { i++; j++; }
    else if (seen[i] === "\n") i++;
    else return seen.indexOf("\n");
  }
  return seen.indexOf("\n", i);
}

/**
 * Resume a fetched machine in a worker (machine-worker.mjs, given the bytes checked above) and answer
 * command lines from it, one at a time. Gives { run(command), output(listener), stop(), loadMs, resumeMs }.
 *   run(command)   resolves to what the machine printed for it, up to its next prompt, at most `maximum`
 *                  bytes (the end is kept), or what it had printed when `timeoutMs` passed
 */
export async function startMachine(machine, { worker = new URL("./machine-worker.mjs", import.meta.url), maximum = 16384, timeoutMs = 30_000, fetchOut = null, blocks = null, compiled = true } = {}) {
  const process = new Worker(scriptURL(worker), { type: "module" });
  const moduleUrl = URL.createObjectURL(new Blob([machine.module], { type: "text/javascript" }));
  const waiting = new Map();
  const listeners = new Set();
  let next = 0;
  let printed = "";
  // Terminals open on the console (terminal()): while there is one, it answers the shell's questions.
  let terminals = 0;
  process.onmessage = ({ data }) => {
    if (data.kind === "output") {
      // The shell asks the terminal where its cursor is and waits for the answer; there is no terminal here.
      if (terminals === 0 && data.text.includes("\u001b[6n")) call("input", { text: "\u001b[1;1R" }).catch(() => {});
      printed += data.text;
      for (const listener of listeners) listener(data.text);
      return;
    }
    if (data.kind === "halted") { printed += "\n[the machine powered off]\n"; return; }
    // The guest's network asks the page to fetch a URL it may not (machine-net.mjs): through `fetchOut`
    // (the router extension's CORS-free fetch), or not at all.
    if (data.kind === "fetch-out") {
      Promise.resolve(fetchOut ? fetchOut(data.url) : null).catch(() => null).then((answer) => {
        const body = answer?.body ? new Uint8Array(answer.body).slice().buffer : null;
        call("fetchedOut", { fid: data.fid, answer: body ? { status: answer.status, body } : null }, body ? [body] : []).catch(() => {});
      });
      return;
    }
    const done = waiting.get(data.id);
    waiting.delete(data.id);
    if (done) data.ok ? done.resolve(data.value) : done.reject(Object.assign(new Error(data.error), { code: data.code }));
  };
  const call = (kind, payload = {}, transfer = []) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve, reject });
    process.postMessage({ id, kind, ...payload }, transfer);
  });
  const wasm = machine.wasm.slice().buffer;
  let started;
  if (machine.manifest) {
    const manifest = machine.manifest.slice().buffer;
    const packs = Object.fromEntries(Object.entries(machine.packs ?? {}).map(([l, b]) => [l, b.slice().buffer]));
    started = await call("startLazy", { module: moduleUrl, wasm, manifest, packs, named: machine.record.named, from: machine.places ?? machine.from, mirror: machine.record.mirror ?? null, blocks, compiled: compiled ? machine.record.compiled ?? null : null, setClock: Boolean(machine.record.prompt) }, [wasm, manifest, ...Object.values(packs)]);
  } else {
    const snapshot = machine.snapshot.slice().buffer;
    started = await call("start", { module: moduleUrl, wasm, snapshot, arch: machine.record.arch }, [wasm, snapshot]);
  }
  const prompt = machine.record.prompt;
  let queue = Promise.resolve();

  async function answer(command) {
    const line = String(command).replace(/\r?\n+$/, "").replace(/\r?\n/g, " ; ");
    const from = printed.length;
    await call("input", { text: line + "\n" });
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const seen = plain(printed.slice(from));
      // The echo of the command, then what it printed, then the prompt again.
      const echoed = echoEnd(seen, line);
      const back = typeof prompt === "string" && prompt !== "" ? seen.lastIndexOf(prompt) : -1;
      if (echoed >= 0 && back > echoed) return clip(seen.slice(echoed + 1, back).replace(/\n$/, ""));
      if (performance.now() > deadline) return clip(echoed >= 0 ? seen.slice(echoed + 1) : seen);
      await new Promise((done) => setTimeout(done, 15));
    }
  }
  const clip = (text) => { const bytes = enc.encode(text); return bytes.length <= maximum ? text : new TextDecoder().decode(bytes.subarray(bytes.length - maximum)).replace(/^�+/, ""); };

  return {
    loadMs: started.loadMs,
    resumeMs: started.resumeMs,
    hotBytes: started.hotBytes ?? null,
    /** For a machine resumed by name: what has arrived so far, and how. */
    lazyStatus: () => call("lazyStatus"),
    run: (command) => (queue = queue.then(() => answer(command), () => answer(command))),
    output: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    /**
     * A terminal on the machine's console, for an editor's terminal panel: `write(text)` sends keys as they
     * are, and `listener(text)` is given what the machine prints, starting with the last of what it has
     * printed so far, so a terminal opened late shows the prompt. While one is open it answers the shell's
     * cursor question itself, so this module stops answering it.
     */
    terminal: (listener) => {
      terminals++;
      listeners.add(listener);
      listener(printed.slice(-4096));
      return { write: (text) => call("input", { text: String(text) }), close: () => { if (listeners.delete(listener)) terminals--; } };
    },
    /**
     * The machine's display and its input (machine-display.mjs draws one): `frame()` resolves to
     * { width, height, pixels } (RGBA) when the screen changed, else null; `send(events)` hands the
     * keyboard (device 0) and tablet (1) evdev events, [device, kind, code, value] each.
     */
    display: {
      frame: () => call("frame"),
      send: (events) => call("inputs", { events }),
    },
    stop: () => { process.terminate(); URL.revokeObjectURL(moduleUrl); },
  };
}
