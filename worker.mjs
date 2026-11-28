// The shell's worker: the kernels and every guest live here. Only facts,
// verdicts and answers cross to the page; no guest bytes are trusted from it.
import { onDemandOf, openKernels, sha256 } from "./kernel.mjs";
import { openApp, fetchByName, nameOf } from "./open.mjs";
import { viewFiles } from "./view.mjs";
import { ARCHITECTURES, createHost } from "./host.mjs";
import { bestBacking, labelOf, openStore } from "./store.mjs";
import { asBytes, asText, roomIn, sessionAt, stepOf } from "./session.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
// Every fetch the worker makes is kept by the worker itself, and read back when
// the network fails. The service worker cannot be relied on for this: a worker
// started before the service worker took control is, in some engines, never
// controlled by it. Nothing kept here is trusted: an app is verified again on
// every open, whatever its bytes came from.
const KEPT = "holospace-opened-1";
const bytesOf = async (url) => {
  const opening = globalThis.caches ? caches.open(KEPT).catch(() => null) : Promise.resolve(null);
  // What worker-start.mjs asked for before this bundle had loaded, if it did: its response, and its bytes already read.
  const early = await globalThis.holospaceWorkerAhead?.(url);
  const read = early?.response.ok ? await early.bytes.catch(() => null) : null;
  if (read !== null) {
    opening.then((cache) => cache?.put(url, early.response)).catch(() => {});
    return new Uint8Array(read);
  }
  const cache = await opening;
  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    response = cache ? await cache.match(url) : undefined;
    if (!response) refuse("load.fetch", `${url} could not be reached and was not kept`);
    return new Uint8Array(await response.arrayBuffer());
  }
  if (!response.ok) refuse("load.fetch", `${url} answered ${response.status}`);
  // Kept beside the reading, not before it: the bytes are not held back while the cache writes them.
  if (cache) cache.put(url, response.clone()).catch(() => {});
  return new Uint8Array(await response.arrayBuffer());
};
const json = async (url) => JSON.parse(dec.decode(await bytesOf(url)));
// Requests and answers as text, by the Prism app page's own convention: text that starts with "hex:"
// stands for those raw bytes, and bytes that are not UTF-8 are shown the same way. Anything else is UTF-8.
const strict = new TextDecoder("utf-8", { fatal: true });
// For the one thing that must be current when there is a network: a pointer. No cache is read or written.
const fetchFresh = async (url) => {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) refuse("load.fetch", `${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

// A View's files as text, for the page to assemble. Files that are not UTF-8 text are left out.
let kernels = null;
let app = null;
// Each verified app runs in a holospace: an identity from the app and an architecture, a life the
// lifecycle kernel decides, and a journal kept under that identity. What is durable is its last suspend.
let host = null;
let store = null;
let space = null;
// The open stateful app's session, when one is live. It is dropped whenever its holospace stops running
// and rebuilt from the holospace's journal at the next step.
let session = null;
const endSession = () => { if (session) session.close(); session = null; };
let appName = null;
// The Linux machine is a holospace too: its identity comes from the snapshot and emulator it is made of.
let machineSpace = null;
const stateOf = (s) => (s ? { id: s.id, arch: s.arch, recovered: s.recovered, ...s.life.state } : null);
// A holospace's definition carries an instance name, so that after one ends a new one can begin: terminated
// is final for a holospace, not for the visitor. The current instance of a slot is a tag in the store.
const slotRepository = (slot) => `shell/instance/${labelOf(enc.encode(slot)).slice(7, 39)}`;
async function instanceOf(slot) {
  const label = await store.getTag(slotRepository(slot), "current");
  const held = label ? await store.getObject(label).catch(() => null) : null;
  if (held?.config?.slot === slot && typeof held.config.instance === "string") return held.config.instance;
  const instance = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const put = await store.putObject(new Uint8Array(), { artifactType: "application/vnd.holospace.instance.v1+json", config: { schema: "holospace/instance/1", slot, instance } });
  await store.setTag(slotRepository(slot), "current", put.manifest);
  return instance;
}
const retire = (slot) => store.deleteTag(slotRepository(slot), "current");
const appSlot = (arch) => `app ${appName} ${arch}`;
async function provisionApp(arch) {
  endSession();
  space = await host.provision({ app: appName, instance: await instanceOf(appSlot(arch)) }, arch);
  if (space.life.state.phase === "provisioned") await host.lifecycle(space, "start");
}
// Unpack into a buffer of the size the pin states, so the snapshot is held once, not once per chunk.
async function gunzipInto(packed, size) {
  const out = new Uint8Array(size);
  let at = 0;
  const reader = new Response(packed).body.pipeThrough(new DecompressionStream("gzip")).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > size) refuse("machine.snapshot", "the snapshot unpacks to more than its pinned size");
    out.set(value, at);
    at += value.length;
  }
  if (at !== size) refuse("machine.snapshot", "the snapshot unpacks to less than its pinned size");
  return out;
}
/**
 * Open the Linux machine. The lifecycle kernel is asked to start its holospace; only on "started" is
 * the published snapshot fetched, by name through admission, unpacked and checked against the pin
 * this shell was released with. The emulator's bytes are checked against their pin the same way.
 */
let machineBase = null;
// The direct line to the machine's worker, handed in by the page. `machineLoaded` says whether that
// worker already holds the emulator; a new worker does not.
let machinePort = null;
let machineLoaded = false;
let machineNext = 0;
const machineWaiting = new Map();
function connectMachine(port) {
  machinePort = port;
  machineLoaded = false;
  machineWaiting.clear();
  port.onmessage = ({ data }) => {
    const done = machineWaiting.get(data.id);
    machineWaiting.delete(data.id);
    if (!done) return;
    if (data.ok) done.resolve(data.value);
    else done.reject(Object.assign(new Error(data.error), { code: data.code }));
  };
}
const machineRpc = (kind, payload = {}, transfer = []) => new Promise((resolve, reject) => {
  if (!machinePort) return reject(Object.assign(new Error("the machine's worker is not connected"), { code: "machine.disconnected" }));
  const id = ++machineNext;
  machineWaiting.set(id, { resolve, reject });
  machinePort.postMessage({ id, kind, ...payload }, transfer);
});
// Run a checked snapshot in the machine's worker, loading the emulator there first if it is new.
// `parts` is the emulator when the caller already began fetching it beside the snapshot.
async function runMachine(snapshot, parts = null) {
  if (machineLoaded) return machineRpc("resume", { snapshot: snapshot.buffer }, [snapshot.buffer]);
  const { module, wasm, arch } = await (parts ?? emulatorParts());
  const run = await machineRpc("start", { module, wasm, arch, snapshot: snapshot.buffer }, [wasm, snapshot.buffer]);
  machineLoaded = true;
  return run;
}
// Two machines can be opened: the published snapshot, resumed ("snapshot"), or Holo Linux, booted here
// ("holo"). Holo Linux has its own slot, so a Holo Linux machine is found again after a reload.
// A third, x86-64 Linux on v64 ("v64"), is booted here too and has its own slot; its holospace's
// architecture is x86_64, so its identity is never one of the riscv64 machines'.
// A fourth, x86-64 Linux on Hologram's own core ("x64"), is resumed from its published snapshot, as
// the first is, and has its own slot. It is named by its snapshot and its emulator.
let machineKind = "snapshot";
const HOLO = "holo-linux";
const V64 = "v64-linux";
const X64 = "x64-linux";
const slotKind = { [X64]: "x64", [V64]: "v64", [HOLO]: "holo" };
const kindSlot = { x64: X64, v64: V64, holo: HOLO, snapshot: "machine" };
async function provisionMachine(kind = null) {
  machineBase ??= await json("./machine/base.json");
  if (kind === null) {
    kind = "snapshot";
    for (const [slot, named] of Object.entries(slotKind)) if (await store.getTag(slotRepository(slot), "current")) { kind = named; break; }
  }
  machineKind = kind;
  const emulator = machineBase.files["emulator.wasm"].sha256;
  if (machineKind === "x64") {
    const { files, snapshot, arch } = machineBase.x64;
    machineSpace = await host.provision({ machine: snapshot.sha256, emulator: files["emulator.wasm"].sha256, instance: await instanceOf(X64) }, arch);
    return machineBase;
  }
  if (machineKind === "v64") {
    const { files, alpine, arch } = machineBase.v64;
    const definition = { machine: V64, iso: alpine.iso.sha256, kernel: alpine.kernel.sha256, initrd: alpine.initrd.sha256, emulator: files["v86.wasm"].sha256, instance: await instanceOf(V64) };
    machineSpace = await host.provision(definition, arch);
    return machineBase;
  }
  const definition = machineKind === "holo"
    ? { machine: HOLO, kernel: machineBase.files["kernel.gz"].sha256, rootfs: machineBase.holoLinux.rootfs.sha256, emulator, instance: await instanceOf(HOLO) }
    : { machine: machineBase.snapshot.sha256, emulator, instance: await instanceOf("machine") };
  machineSpace = await host.provision(definition, machineBase.arch);
  return machineBase;
}
// The emulator's bytes, checked against the pin this shell was released with.
// The x86-64 machine on Hologram's core has an emulator of its own, pinned beside its snapshot.
async function emulatorParts() {
  machineBase ??= await json("./machine/base.json");
  const x64 = machineKind === "x64";
  const pins = x64 ? machineBase.x64 : machineBase;
  const whole = await json("./machine/dist/machine.json");
  const manifest = x64 ? whole.x64 : whole;
  const wasm = await bytesOf(`./machine/dist/${manifest.emulator.wasm}`);
  if ((await sha256(wasm)) !== `sha256:${pins.files["emulator.wasm"].sha256}`) refuse("machine.emulator", "the emulator is not the pinned one");
  return { manifest, arch: pins.arch, module: new URL(`./machine/dist/${manifest.emulator.module}`, self.location.href).href, wasm: wasm.buffer };
}
/**
 * Open a machine from its published snapshot: the small riscv64 one ("snapshot"), or x86-64 Linux on
 * Hologram's core ("x64"). Nothing is booted. The snapshot is fetched by name, unpacked to its pinned
 * size and checked against its pinned SHA-256, and the emulator is fetched and checked beside it, at
 * the same time, so the wait is the longer of the two and not their sum.
 */
async function openMachine(kind = "snapshot") {
  const base = await provisionMachine(kind);
  if (machineSpace.life.state.phase !== "provisioned") return { answer: null, holospace: stateOf(machineSpace) };
  const answer = await host.lifecycle(machineSpace, "start");
  if (answer !== "started") return { answer, holospace: stateOf(machineSpace) };
  const started = performance.now();
  const whole = await json("./machine/dist/machine.json");
  const manifest = kind === "x64" ? whole.x64 : whole;
  const pin = kind === "x64" ? base.x64.snapshot : base.snapshot;
  // Settled, so a failure of the emulator is reported after the snapshot's own, not as an unhandled one.
  const emulator = machineLoaded ? null : emulatorParts().then((parts) => ({ parts }), (error) => ({ error }));
  const admitted = await fetchByName(manifest.snapshot.name, [`./machine/dist/${manifest.snapshot.file}`], kernels, { stage: "import", fetchBytes: bytesOf });
  const fetched = performance.now();
  const snapshot = await gunzipInto(admitted.bytes, pin.bytes);
  if ((await sha256(snapshot)) !== `sha256:${pin.sha256}`) refuse("machine.snapshot", "the snapshot is not the pinned one");
  const checked = performance.now();
  const loaded = emulator ? await emulator : null;
  if (loaded?.error) throw loaded.error;
  const run = await runMachine(snapshot, loaded ? Promise.resolve(loaded.parts) : null);
  return {
    answer,
    holospace: stateOf(machineSpace),
    name: manifest.snapshot.name,
    // The prompt the machine waits at, as its build recorded it.
    prompt: manifest.prompt ?? null,
    trail: admitted.trail,
    fetchMs: Math.round(fetched - started),
    checkMs: Math.round(checked - fetched),
    ...run,
  };
}
const gunzip = async (bytes) => new Uint8Array(await new Response(new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
/**
 * Boot Holo Linux. As with the snapshot, the lifecycle kernel is asked first; only on "started" are the
 * kernel, Debian's root and the one-file BusyBox layer fetched by name through admission and each
 * checked against its SHA-256: the kernel and root against this shell's pins, the layer against the
 * manifest its build wrote. The machine's worker puts the disk together and boots it.
 */
async function bootMachine() {
  const base = await provisionMachine("holo");
  if (machineSpace.life.state.phase !== "provisioned") return { answer: null, holospace: stateOf(machineSpace) };
  const answer = await host.lifecycle(machineSpace, "start");
  if (answer !== "started") return { answer, holospace: stateOf(machineSpace) };
  const started = performance.now();
  const { holoLinux } = await json("./machine/dist/machine.json");
  const pins = { kernel: base.files["kernel.gz"].sha256, rootfs: base.holoLinux.rootfs.sha256, tool: holoLinux.tool.sha256 };
  const trail = [];
  const parts = {};
  await Promise.all(Object.keys(pins).map(async (part) => {
    const admitted = await fetchByName(holoLinux[part].name, [`./machine/dist/${holoLinux[part].file}`], kernels, { stage: "import", fetchBytes: bytesOf });
    trail.push(...admitted.trail);
    parts[part] = admitted.bytes;
  }));
  const fetched = performance.now();
  for (const [part, pin] of Object.entries(pins)) {
    if ((await sha256(parts[part])) !== `sha256:${pin}`) refuse("machine.holo", `the ${part} is not the pinned one`);
  }
  const kernel = await gunzip(parts.kernel);
  const checked = performance.now();
  const emulator = machineLoaded ? {} : await emulatorParts();
  const layers = [parts.rootfs.buffer, parts.tool.buffer];
  const transfer = [kernel.buffer, ...layers, ...(emulator.wasm ? [emulator.wasm] : [])];
  const run = await machineRpc("boot", { module: emulator.module, wasm: emulator.wasm, kernel: kernel.buffer, layers, diskBytes: holoLinux.disk_bytes }, transfer);
  machineLoaded = true;
  return { answer, holospace: stateOf(machineSpace), trail, fetchMs: Math.round(fetched - started), checkMs: Math.round(checked - fetched), ...run };
}

/**
 * What the x86-64 machine runs, every part checked: v64's own files against this shell's pins, and
 * Alpine's ISO, kernel and initramfs fetched by name through admission and checked against their pins.
 * Fetched only once the lifecycle kernel has said "started" or "resumed".
 */
async function v64Parts() {
  machineBase ??= await json("./machine/base.json");
  const { files, alpine, memory_bytes: memoryBytes, cmdline } = machineBase.v64;
  const started = performance.now();
  const own = {};
  await Promise.all(Object.entries(files).map(async ([name, { path, sha256: pin }]) => {
    const bytes = await bytesOf(`./${path}`);
    if ((await sha256(bytes)) !== `sha256:${pin}`) refuse("machine.emulator", `${name} is not the pinned one`);
    own[name] = bytes;
  }));
  const { v64 } = await json("./machine/dist/machine.json");
  const trail = [];
  const images = {};
  await Promise.all(["iso", "kernel", "initrd"].map(async (part) => {
    const admitted = await fetchByName(v64[part].name, [`./machine/dist/${v64[part].file}`], kernels, { stage: "import", fetchBytes: bytesOf });
    trail.push(...admitted.trail);
    if ((await sha256(admitted.bytes)) !== `sha256:${alpine[part].sha256}`) refuse("machine.v64", `the ${part} is not the pinned one`);
    images[part] = admitted.bytes;
  }));
  const parts = {
    libv86: own["libv86.mjs"].buffer, wasm: own["v86.wasm"].buffer, plugin: own["v86-bochs-vga.js"].buffer,
    bios: own["seabios.bin"].buffer, vgabios: own["vgabios.bin"].buffer,
    kernel: images.kernel.buffer, initrd: images.initrd.buffer, iso: images.iso.buffer, memoryBytes, cmdline,
  };
  const transfer = ["libv86", "wasm", "plugin", "bios", "vgabios", "kernel", "initrd", "iso"].map((key) => parts[key]);
  return { parts, transfer, trail, fetchMs: Math.round(performance.now() - started) };
}
/** Boot x86-64 Linux on v64, after the lifecycle kernel says "started". */
async function bootV64() {
  await provisionMachine("v64");
  if (machineSpace.life.state.phase !== "provisioned") return { answer: null, holospace: stateOf(machineSpace) };
  const answer = await host.lifecycle(machineSpace, "start");
  if (answer !== "started") return { answer, holospace: stateOf(machineSpace) };
  const { parts, transfer, trail, fetchMs } = await v64Parts();
  const run = await machineRpc("boot", parts, transfer);
  machineLoaded = true;
  return { answer, holospace: stateOf(machineSpace), trail, fetchMs, ...run };
}

const spaceState = () => (space ? { id: space.id, arch: space.arch, ...space.life.state, journal: host.journalOf(space).length } : null);
// Where a start's time goes, in ms from this worker's own beginning: its modules loaded, the kernel's
// bytes fetched, the kernel checked and open, the store open.
const timings = { modules: Math.round(performance.now()) };
// The machine's state as first looked at, begun when the worker is ready (below).
let firstLook = null;
const ready = (async () => {
  // The store's backing opens while the kernel is fetched and checked: it needs nothing of the kernel.
  // worker-start.mjs began opening it before this bundle had loaded; else it is opened now.
  const backed = (globalThis.holospaceWorkerBacking ?? Promise.reject()).catch(() => bestBacking());
  backed.catch(() => {});
  const pinned = await json("./kernels/kernel.json");
  const holoBytes = await bytesOf(`./${pinned.holo}`);
  timings.fetched = Math.round(performance.now());
  // The on-demand kernels are fetched and opened when one of their words is first asked, not here.
  kernels = await openKernels({ holoBytes, pin: pinned.blake3, sha256: pinned.sha256 ?? null, vectors: pinned.vectors ?? null, onDemand: onDemandOf(pinned, (path) => bytesOf(`./${path}`)) });
  timings.kernels = Math.round(performance.now());
  store = openStore(await backed, kernels);
  host = createHost(kernels, { store });
  timings.store = Math.round(performance.now());
  // The page's next question is the machine's state (a look that starts nothing): begun now, beside the answer
  // about the kernels, and given to that question when it comes.
  firstLook = provisionMachine();
  firstLook.catch(() => {});
})();

// An app the store holds under a name: a κ-label directly, or a SHA-256 name through its alias. The
// store verifies the bytes against the κ-label; a SHA-256 name is checked against the bytes again here.
async function heldApp(name) {
  const label = name.startsWith("blake3:") ? name : await store.getTag("alias/sha256", name.slice(7)).catch(() => null);
  if (!label) return null;
  const bytes = await store.getBlob(label).catch(() => null);
  if (bytes === null) return null;
  if (name.startsWith("sha256:") && (await sha256(bytes)) !== name) return null;
  return { label, bytes };
}

// The Prism registry's index of apps. The pointer names the index by SHA-256 and the index is checked
// against it. The last index seen is kept in the store, so the list is there with no network.
const REGISTRY = "https://registry.uor.foundation/index/";
async function registryApps() {
  let bytes = null;
  let from = "registry";
  try {
    const pointer = JSON.parse(dec.decode(await fetchFresh(`${REGISTRY}current.json`)));
    if (!/^[0-9a-f]{64}$/.test(pointer?.sha256 ?? "")) refuse("registry.pointer", "the registry's pointer names no index");
    bytes = await bytesOf(`${REGISTRY}${pointer.sha256}.json`);
    if ((await sha256(bytes)) !== `sha256:${pointer.sha256}`) refuse("registry.index", "the index is not the one the pointer names");
    await store.setTag("registry/index", "current", (await store.putBlob(bytes)).label);
  } catch (error) {
    const label = await store.getTag("registry/index", "current").catch(() => null);
    bytes = label ? await store.getBlob(label).catch(() => null) : null;
    if (bytes === null) throw error;
    from = "store";
  }
  const apps = [];
  for (const entry of JSON.parse(dec.decode(bytes)).apps ?? []) {
    if (typeof entry?.name !== "string" || !/^https:\/\//.test(entry.holo?.url ?? "") || !/^[0-9a-f]{64}$/.test(entry.holo?.sha256 ?? "")) continue;
    const held = (await store.getTag("alias/sha256", entry.holo.sha256).catch(() => null)) !== null;
    apps.push({ name: entry.name, purpose: String(entry.purpose ?? "").slice(0, 300), live: entry.live ?? null, url: entry.holo.url, sha256: entry.holo.sha256, held });
  }
  return { from, apps };
}

async function open(data) {
  endSession();
  app = null;
  space = null;
  // "name source source…" opens by name through admission; a bare URL is fetched as it is.
  let bytes = data.bytes;
  let admitted = null;
  if (!bytes) {
    const [first, ...sources] = data.url.split(/\s+/);
    if (/^(blake3|sha256):/.test(first)) {
      // An app this browser already holds is taken from the store, verified on the way; else it is fetched by name.
      const held = await heldApp(first);
      if (held) {
        bytes = held.bytes;
        admitted = { key: held.label, checked: first.startsWith("sha256:") ? first : null, trail: [{ source: "store", answer: "accept" }] };
      } else {
        admitted = await fetchByName(first, sources, kernels, { stage: "import", fetchBytes: bytesOf });
        bytes = admitted.bytes;
      }
    } else {
      bytes = await bytesOf(first);
    }
  }
  const opened = await openApp(bytes, kernels);
  app = opened.dispatch || opened.open ? opened : null;
  let label = null;
  if (app) {
    // A verified app is kept under its κ-label. If it was asked for by a SHA-256 name, that name is
    // kept beside it as a checked alias, as admission's "rekey" says.
    label = (await store.putBlob(bytes)).label;
    if (admitted?.checked) await store.setTag("alias/sha256", admitted.checked.slice(7), label);
    // The same app and architecture always name the same holospace; a fresh one is started.
    appName = await nameOf(bytes, "blake3");
    await provisionApp(ARCHITECTURES.includes(data.arch) ? data.arch : ARCHITECTURES[0]);
  }
  return {
    facts: opened.facts,
    verdict: opened.verdict,
    replay: opened.replay,
    name: opened.name,
    fingerprint: opened.fingerprint,
    format: opened.format,
    kind: opened.kind,
    stateful: opened.stateful,
    build: opened.build,
    attestations: opened.attestations,
    signatures: opened.signatures,
    error: opened.error,
    example: app && app.vectors[0] ? asText(app.vectors[0].request) : app && app.sessions[0]?.[0] ? asText(app.sessions[0][0].request) : null,
    view: app ? viewFiles(app.view) : null,
    holospace: spaceState(),
    label,
    exampleAnswer: app && app.vectors[0] ? asText(app.vectors[0].response) : null,
    admitted: admitted && { key: admitted.key, checked: admitted.checked, trail: admitted.trail },
  };
}

self.onmessage = async ({ data }) => {
  const { id, kind } = data;
  try {
    await ready;
    let value;
    if (kind === "kernels") {
      const { address, sha256: alsoNamed, fingerprint, vectors, ...rest } = kernels;
      value = { address, sha256: alsoNamed, fingerprint, vectors, timings, store: { kind: store.kind, durable: store.durable }, kernels: Object.fromEntries(Object.entries(rest).map(([key, k]) => [key, { name: k.name, source: k.source }])) };
    } else if (kind === "registry") {
      value = await registryApps();
    } else if (kind === "decide") {
      if (!kernels[data.kernel]?.decide) refuse("shell.kernel", `no kernel named ${data.kernel}`);
      value = await kernels[data.kernel].decide(data.line);
    } else if (kind === "open") {
      value = await open(data);
    } else if (kind === "dispatch") {
      if (!app) refuse("shell.not-verified", "no verified app is open");
      // An app answers only while its holospace is running; each answer goes into the holospace's journal.
      if (space.life.state.phase !== "running") refuse("holospace.not-running", `the holospace is ${space.life.state.phase}`);
      if (app.open) {
        // A stateful app: one step of its session. The session is the journal's requests, in order, given
        // to a fresh instance; the step's answers, or the failure that ended the session, are journaled.
        roomIn(host.journalOf(space));
        session ??= await sessionAt(app.open, host.journalOf(space), { asBytes, asText });
        const entry = await stepOf(session, data.request, { asBytes, asText });
        await host.record(space, entry);
        if (entry.error !== undefined) refuse(entry.error, "the step failed, which ended the session");
        value = entry.answers;
      } else {
        value = asText(await app.dispatch(asBytes(data.request)));
        await host.record(space, { request: data.request, answer: value });
      }
    } else if (kind === "lifecycle") {
      if (!space) refuse("shell.not-verified", "no holospace is open");
      const answer = await host.lifecycle(space, data.action);
      if (answer === "paused" || answer === "ended") endSession();
      // An ended holospace stays ended; the next one for this app and architecture is a new instance.
      if (answer === "ended") await retire(appSlot(space.arch));
      value = { answer, holospace: spaceState() };
    } else if (kind === "arch") {
      if (!app) refuse("shell.not-verified", "no verified app is open");
      await provisionApp(ARCHITECTURES.includes(data.arch) ? data.arch : refuse("identity.arch", `${data.arch} is not an architecture`));
      value = { holospace: spaceState() };
    } else if (kind === "machine-open") {
      value = await openMachine();
    } else if (kind === "machine-open-x64") {
      value = await openMachine("x64");
    } else if (kind === "machine-boot") {
      value = await bootMachine();
    } else if (kind === "machine-boot-v64") {
      value = await bootV64();
    } else if (kind === "machine-state") {
      // Look, without starting anything: after a reload a suspended machine is still there.
      const look = firstLook;
      firstLook = null;
      if (look === null || !(await look.then(() => true, () => false))) await provisionMachine();
      // Which machine it is says which worker the page starts to resume it in.
      value = { holospace: stateOf(machineSpace), kind: machineKind };
    } else if (kind === "machine-life") {
      if (!machineSpace) refuse("machine.closed", "the machine has not been opened");
      // A resume needs the snapshot kept beside the latest suspend, verified, before the kernel is asked.
      let snapshot = null;
      if (data.action === "resume" && machineSpace.life.state.phase === "suspended") {
        // Verified now, chunk by chunk; put together only after the kernel has answered, so the kernel
        // is never asked while this worker holds a machine's whole memory.
        snapshot = await host.keptOf(machineSpace, "machine", { lazy: true });
        if (snapshot === null) refuse("machine.snapshot", "the machine's latest snapshot is not in the store");
      }
      const answer = await host.lifecycle(machineSpace, data.action);
      value = { answer, holospace: stateOf(machineSpace) };
      if (answer === "paused") {
        // The machine hands its state straight to this worker, which keeps it as chunks under their κ-labels.
        // Its memory is the last and largest part of a snapshot, so the chunks are cut from the end.
        const started = performance.now();
        const taken = await machineRpc("suspend");
        const put = await host.keep(machineSpace, "machine", new Uint8Array(taken.snapshot), { align: "end" });
        value.kept = { manifest: put.manifest, bytes: put.bytes, chunks: put.chunks, stored: put.stored, storedBytes: put.storedBytes, durable: store.durable, kind: store.kind, ms: Math.round(performance.now() - started) };
      }
      if (answer === "resumed" && machineKind === "v64") {
        // The x86-64 machine resumes on its images: a worker that booted holds them; a new one is sent them.
        const state = snapshot();
        if (machineLoaded) await machineRpc("resume", { snapshot: state.buffer }, [state.buffer]);
        else {
          const { parts, transfer } = await v64Parts();
          await machineRpc("resume", { snapshot: state.buffer, ...parts }, [state.buffer, ...transfer]);
          machineLoaded = true;
        }
      } else if (answer === "resumed") await runMachine(snapshot());
      if (answer === "ended") { await machineRpc("terminate").catch(() => {}); await retire(kindSlot[machineKind]); machineSpace = null; }
    } else if (kind === "machine-connect") {
      connectMachine(data.port);
      value = true;
    } else if (kind === "holospace") {
      value = { holospace: spaceState(), journal: space ? host.journalOf(space) : [] };
    } else {
      refuse("shell.request", `unknown request ${kind}`);
    }
    // Large buffers are handed over, not copied.
    const transfer = value?.transfer ?? [];
    if (value?.transfer) delete value.transfer;
    self.postMessage({ id, ok: true, value }, transfer);
  } catch (error) {
    self.postMessage({ id, ok: false, error: error?.message ?? String(error), code: error?.code });
  }
};
