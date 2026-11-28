// The Holospace shell page. It opens the kernels, then opens any .holo the
// visitor names, and shows an app only when the launch verdict kernel says
// "verified". Guest work runs in worker.mjs; this page only shows results.
import { workspaceProvider } from "./workspace.mjs";
import { appStore, mountView, serveIntents, serveStore, unmountView, viewDocument } from "./view.mjs";
import { scriptURL } from "./trusted-types.mjs";

const $ = (id) => document.getElementById(id);
const say = (id, text, state) => { $(id).textContent = text; if (state) $(id).dataset.state = state; };

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register(scriptURL("./sw.js")).catch(() => {});
  // A newer release was kept while this page was open. This page keeps the one it started with.
  navigator.serviceWorker.addEventListener("message", ({ data }) => {
    if (typeof data?.holospaceRelease !== "string") return;
    window.holospace.release = data.holospaceRelease;
    document.getElementById("release").hidden = false;
  });
  document.getElementById("release-reload").addEventListener("click", () => location.reload());
}
const showOffline = () => { $("offline").hidden = navigator.onLine; };
addEventListener("online", showOffline);
addEventListener("offline", showOffline);
showOffline();

// worker-start.mjs asks for the kernel at once, then loads the worker's bundle (worker.bundle.mjs).
const worker = new Worker(scriptURL("./worker-start.mjs"), { type: "module" });
let next = 0;
const waiting = new Map();
worker.onmessage = ({ data }) => {
  const done = waiting.get(data.id);
  waiting.delete(data.id);
  if (!done) return;
  if (data.ok) done.resolve(data.value);
  else done.reject(Object.assign(new Error(data.error), { code: data.code }));
};
const call = (kind, payload = {}, transfer = []) => new Promise((resolve, reject) => {
  const id = ++next;
  waiting.set(id, { resolve, reject });
  worker.postMessage({ id, kind, ...payload }, transfer);
});

// Each fact: the value that passes, what to say when it does, and when it does not.
const FACTS = {
  seal: ["intact", "The archive's seal recomputes to the stated one", "The archive's seal does not recompute"],
  members: ["match", "Every member matches its identity", "A member does not match its identity"],
  provenance: ["consistent", "Manifest and provenance agree", "Manifest and provenance disagree"],
  vectors: ["passed", "Every acceptance vector gives its stated answer", "The acceptance vectors did not all pass"],
  signature: ["absent", "It carries no signed statements, so it claims no signer", "A signed statement it carries does not verify"],
};
// Who signed, as the statements say: a certificate's identity and issuer, or a key's hint. Data, not a policy.
const signersOf = (opened) => [...new Set((opened.signatures ?? []).map((s) => s.signer?.kind === "certificate" ? `${s.signer.identity ?? "an unnamed identity"} (${s.signer.issuer ?? "no issuer"})` : `the key ${String(s.signer?.keyId ?? "unnamed").slice(0, 16)}`))].join(", ");
const signerLine = (opened) => (opened.facts.signature === "valid" ? `Signed by ${signersOf(opened)}; nothing here says whether that signer is one to trust.` : "It claims no signer.");
let stopServing = null;
// The holospace the open app runs in: its identity, its phase and how much it has journaled.
function showSpace(holospace) {
  window.holospace.space = holospace;
  $("space").hidden = !holospace;
  if (!holospace) return;
  $("space-id").textContent = holospace.id;
  $("arch").value = holospace.arch;
  const snapshot = holospace.saved > 0 ? `, latest snapshot ${holospace.saved}` : "";
  say("space-state", `${holospace.phase}${snapshot}, ${holospace.journal} answered in this holospace`, holospace.phase === "running" ? "good" : "wait");
}
const refreshSpace = async () => showSpace((await call("holospace")).holospace);
window.holospace = { ready: false, kernels: null, opened: null, answers: [], intents: 0, mounted: false, decide: (kernel, line) => call("decide", { kernel, line }) };

async function open(source) {
  $("ask").hidden = true;
  showSpace(null);
  say("life-answer", "");
  $("mount").hidden = true;
  window.holospace.mounted = false;
  if (stopServing) stopServing();
  stopServing = null;
  unmountView($("view"));
  $("verdict").hidden = true;
  say("answer", "");
  say("status", "Opening", "wait");
  const started = performance.now();
  const opened = await call("open", { ...source, arch: $("arch").value });
  window.holospace.opened = { ...opened, ms: Math.round(performance.now() - started) };
  $("facts").replaceChildren(...Object.entries(FACTS).map(([key, [good, yes, no]]) => {
    const li = document.createElement("li");
    const ok = opened.facts[key] === good || (key === "signature" && opened.facts.signature === "valid");
    li.dataset.state = ok ? "good" : "bad";
    li.textContent = key === "signature" && opened.facts.signature === "valid" ? `Every signed statement it carries verifies: signed by ${signersOf(opened)}`
      : key === "signature" && opened.facts.signature === "unjudged" ? "Its signed statements could not be checked here"
      : ok ? yes : key === "vectors" && opened.facts.vectors === "skipped" ? "The acceptance vectors were not replayed" : no;
    return li;
  }));
  const verified = opened.verdict === "verified";
  $("app-name").textContent = opened.name ?? "Not opened";
  window.holospace.runs = false;
  const line = opened.error === "format.hologram" ? "This is a Hologram archive, not a Prism app. This shell opens Prism apps only, so it does not run."
    : opened.error === "signature.unjudged" ? `Blocked: it carries ${opened.attestations} signed statement${opened.attestations === 1 ? "" : "s"} about its build, and they could not be checked here. A signature that cannot be judged is not passed off as good. It does not run.`
    : opened.error?.startsWith("signature.") ? `Blocked: a signed statement it carries about its build does not verify (${opened.error}). It does not run.`
    : verified && opened.stateful ? `Verified: ${opened.replay.passed} of ${opened.replay.total} session steps pass. ${signerLine(opened)} It keeps state between steps, and runs as a session.`
    : verified ? `Verified: ${opened.replay.passed} of ${opened.replay.total} vectors pass. ${signerLine(opened)} It may run.`
    : "Unverified. It does not run.";
  const runs = verified && !opened.error;
  window.holospace.runs = runs;
  say("verdict-line", line, runs ? "good" : "bad");
  // How the holo says it was built, and what the verdict above does not cover.
  const build = opened.build;
  const how = !build ? "" : build.route === "sdk" ? "Its record says the Prism SDK built it: Lean elaborated the model and its export was compiled to the guest."
    : build.route === "evaluator" ? `Its record says ${build.builder} built it: the model's program is run by one pinned evaluator guest, and nothing was compiled.`
    : "Its record does not say how it was built.";
  say("built", verified ? `${how} Verified is about these bytes and the answers they give. That the guest follows its model is tested by its vectors, not proved.` : "");
  // A link that opens this app again: by its SHA-256 name and source anywhere, or from this browser's store.
  const named = opened.admitted?.checked && /^https:\/\//.test(opened.admitted.trail?.at(-1)?.source ?? "") ? `${opened.admitted.checked}@${opened.admitted.trail.at(-1).source}` : null;
  const link = !runs ? null : named ?? opened.label;
  $("app-link").hidden = link === null;
  if (link !== null) {
    $("app-link-a").href = `#${link}`;
    say("app-link-note", named ? "It names the app by SHA-256, so the bytes are checked wherever it is opened." : "It opens from this browser's store only.");
  }
  $("verdict").hidden = false;
  $("ask").hidden = !runs;
  showSpace(opened.holospace);
  if (verified && opened.view) {
    // The View runs in a sandboxed frame; its requests to the app are answered here, by the verified app, and its
    // store is kept here under the app's own label.
    try {
      const frame = $("view");
      const kept = appStore(opened.label);
      const local = await kept.entries("local").catch(() => ({}));
      const stopIntents = serveIntents(frame, async (payload) => {
        window.holospace.intents += 1;
        try { return await call("dispatch", { request: payload }); } finally { refreshSpace(); }
      });
      const stopStore = serveStore(frame, kept);
      stopServing = () => { stopIntents(); stopStore(); };
      $("mount").hidden = false;
      // The View's own page (view.html), under the View's policy alone, written with the View's document.
      mountView(frame, viewDocument(opened.view, { local })).then(() => { window.holospace.mounted = true; }, () => {});
    } catch (error) {
      window.holospace.viewError = error.code ?? error.message;
    }
  }
  if (verified && opened.example) $("request").value = opened.example;
  say("status", runs ? "Open" : "Blocked", runs ? "good" : "bad");
}

$("open").addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = $("file").files[0];
  try {
    await open(file ? { bytes: new Uint8Array(await file.arrayBuffer()) } : { url: $("source").value.trim() || $("source").placeholder });
  } catch (error) {
    say("status", `Could not open it: ${error.code ?? error.message}`, "bad");
    window.holospace.opened = { error: error.code ?? error.message };
  }
});

// The registry's apps, each opened by its SHA-256 name through admission, or from this browser's store.
$("registry-load").addEventListener("click", async () => {
  say("registry-state", "Reading the registry's index", "wait");
  try {
    const { from, apps } = await call("registry");
    window.holospace.registry = { from, apps };
    $("registry-list").replaceChildren(...apps.map((entry) => {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = entry.name;
      button.dataset.sha256 = entry.sha256;
      button.addEventListener("click", async () => {
        $("source").value = `sha256:${entry.sha256} ${entry.url}`;
        $("file").value = "";
        try { await open({ url: $("source").value }); } catch (error) { say("status", `Could not open it: ${error.code ?? error.message}`, "bad"); window.holospace.opened = { error: error.code ?? error.message }; }
        $("verdict").scrollIntoView({ block: "nearest" });
      });
      const note = document.createElement("small");
      note.textContent = `${entry.held ? "In this browser's store. " : ""}${entry.purpose}`;
      li.append(button, note);
      return li;
    }));
    say("registry-state", `${apps.length} apps, from ${from === "store" ? "the index this browser kept" : "the registry"}`, "good");
  } catch (error) { say("registry-state", `Could not read the registry: ${error.code ?? error.message}`, "bad"); }
});

// Opening by link. The part after # is a name: "blake3:…" for an app this browser holds, or
// "sha256:…@https://…" for one fetched by name. Either way the bytes are checked against the name
// and judged by the launch verdict before anything runs; a link can choose what is opened, never
// whether it is trusted.
const LINK = /^(blake3:[0-9a-f]{64}|sha256:[0-9a-f]{64}@https:\/\/[^\s@]{1,2000})$/;
async function openLink() {
  let target;
  try { target = decodeURIComponent(location.hash.slice(1)); } catch { return; }
  if (!LINK.test(target)) return;
  const [name, source] = target.split("@");
  $("source").value = source ? `${name} ${source}` : name;
  $("file").value = "";
  window.holospace.linked = target;
  try { await open({ url: $("source").value }); } catch (error) { say("status", `Could not open the linked app: ${error.code ?? error.message}`, "bad"); window.holospace.opened = { error: error.code ?? error.message }; }
}
addEventListener("hashchange", openLink);

$("ask").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const answer = await call("dispatch", { request: $("request").value });
    window.holospace.answers.push(answer);
    // A stateful app answers a step with zero or more responses.
    say("answer", Array.isArray(answer) ? (answer.length ? answer.join("\n") : "(no response)") : answer);
  } catch (error) {
    window.holospace.answers.push(null);
    say("answer", `refused: ${error.code ?? error.message}`);
  }
  refreshSpace();
});

for (const button of document.querySelectorAll("#life button")) {
  button.addEventListener("click", async () => {
    try {
      const { answer, holospace } = await call("lifecycle", { action: button.dataset.action });
      say("life-answer", `${button.dataset.action}: ${answer}`);
      showSpace(holospace);
    } catch (error) { say("life-answer", `refused: ${error.code ?? error.message}`); }
  });
}
$("arch").addEventListener("change", async () => {
  if (!window.holospace.space) return;
  try { showSpace((await call("arch", { arch: $("arch").value })).holospace); say("life-answer", ""); }
  catch (error) { say("life-answer", `refused: ${error.code ?? error.message}`); }
});

// The Linux machine. It runs in its own worker; the shell's worker asks the lifecycle kernel first, and
// only when the kernel allows a step is the machine told to take it.
let machine = null;
let machineNext = 0;
const machineWaiting = new Map();
const machineCall = (kind, payload = {}, transfer = []) => new Promise((resolve, reject) => {
  // A suspended machine has no worker (see the suspend below): nothing runs to answer.
  if (machine === null) return reject(Object.assign(new Error("the machine is not running"), { code: "machine.not-running" }));
  const id = ++machineNext;
  machineWaiting.set(id, { resolve, reject });
  machine.postMessage({ id, kind, ...payload }, transfer);
});
// The console is drawn by xterm (terminal.mjs: loaded when the machine is first shown, each file held to its pinned
// label), so a program that moves the cursor looks as it should, and what is typed in it goes to the machine. Until it
// has loaded, and where it cannot, the console is plain text. `screen` is the plain reading of everything written
// (control sequences dropped, backspace and newlines honoured), for a page or a test to read.
let screen = "";
let xterm = null;
let pending = "";
let xtermLoading = null;
let xtermFailed = false;
function loadConsole() {
  if (xtermLoading === null) $("term").textContent = "";
  xtermLoading ??= import(/* @vite-ignore */ new URL("./terminal.mjs", import.meta.url).href)
    .then(async (terminal) => {
      const term = await terminal.openTerminal($("term"), { convertEol: false });
      term.onData((data) => { machineCall("input", { text: data }).catch(() => {}); });
      $("term").dataset.xterm = terminal.VERSION;
      term.write(pending);
      pending = "";
      xterm = term;
      window.holospace.linux.xterm = terminal.VERSION;
    })
    .catch((error) => { xtermFailed = true; window.holospace.linux.xterm = { error: error?.code ?? "terminal.failed", message: String(error?.message ?? error) }; plain(); });
  return xtermLoading;
}
const plain = () => { $("term").textContent = screen; $("term").scrollTop = $("term").scrollHeight; };
// Printing wakes whoever waits on it (window.holospace.linux.printed), and a machine that boots is ready
// once its prompt shows.
let printWaiters = [];
let bootingSince = null;
let booting = { prompt: /root@holo:\S*# $/, name: "Holo Linux" };
const BOOTS = { holo: { prompt: /root@holo:\S*# $/, name: "Holo Linux" }, v64: { prompt: /localhost:~# $/, name: "x86-64 Linux" } };
// A carriage return alone means "back to the start of this line": the guest's line editor redraws the
// line after one. It is held until the next piece shows which it was, since a wrapped line sends one
// before its line feed.
let returned = false;
// The machine buttons open the console and bring it into view: xterm draws nothing while it is off screen.
const terminal = () => loadConsole();
function showTerminal() {
  $("term").scrollIntoView({ block: "nearest" });
  xterm?.focus();
}
function print(text) {
  if (xterm) xterm.write(text);
  else pending = (pending + text).slice(-40000);
  for (const part of text.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[@-_]/g, "").split(/(\r\n|\n|\r|\u0008|\u0007)/)) {
    if (part === "") continue;
    if (part === "\r") { returned = true; continue; }
    if (returned && part !== "\n" && part !== "\r\n" && part !== "\u0007") screen = screen.slice(0, screen.lastIndexOf("\n") + 1);
    returned = false;
    if (part === "\r\n" || part === "\n") screen += "\n";
    else if (part === "\u0008") { if (screen.length && !screen.endsWith("\n")) screen = screen.slice(0, -1); }
    else if (part !== "\r" && part !== "\u0007") screen += part;
  }
  if (screen.length > 40000) screen = screen.slice(-30000);
  if (!xterm && (xtermLoading === null || xtermFailed)) plain();
  window.holospace.linux.screen = screen;
  for (const done of printWaiters.splice(0)) done();
  if (bootingSince !== null && booting.prompt.test(screen.slice(-80))) {
    const readyMs = Math.round(performance.now() - bootingSince);
    bootingSince = null;
    window.holospace.linux.readyMs = readyMs;
    say("linux-state", `running, ${booting.name} ready in ${(readyMs / 1000).toFixed(1)} s`, "good");
  }
}
function showLinux(holospace, note = "") {
  window.holospace.linux.space = holospace;
  const running = holospace?.phase === "running";
  if (holospace && holospace.phase !== "provisioned") loadConsole();
  const snapshot = holospace?.saved > 0 ? `, latest snapshot ${holospace.saved}` : "";
  say("linux-state", holospace ? `${holospace.phase}${snapshot}${note}` : note, running ? "good" : "wait");
  $("linux-running").hidden = !holospace || holospace.phase === "provisioned";
  $("term-in").disabled = !running;
  $("linux-open").disabled = $("linux-boot").disabled = $("linux-v64").disabled = $("linux-x64").disabled = Boolean(holospace) && holospace.phase !== "provisioned";
}
// The machine's /workspace as a file system provider: what an editor attaches to. This page has no editor.
window.holospace.linux = { space: null, screen: "", xterm: null, timings: null, fs: workspaceProvider((kind, payload) => machineCall(kind, payload)), write: (name, text) => machineCall("write", { name, text }), read: (name) => machineCall("read", { name }),
  // What a key does, without a keyboard: for a test that times the way back.
  type: (text) => machineCall("input", { text }),
  printed: () => new Promise((done) => printWaiters.push(done)) };

// Start the machine's worker and give it and the shell's worker the two ends of one channel. The
// x86-64 machine has a worker of its own, which takes the same requests.
let machineKindSeen = null;
// The prompt the open machine waits at, printed when it is resumed: a resumed machine does not draw it again.
let machinePrompt = "holospace:/workspace# ";
async function startMachineWorker(kind = "riscv64") {
  machine = new Worker(scriptURL(kind === "v64" ? "./machine-v64-worker.mjs" : "./machine-worker.mjs"), { type: "module" });
  machine.onmessage = ({ data }) => {
    if (data.kind === "output") return print(data.text);
    if (data.kind === "halted") return say("linux-answer", "The machine powered off.");
    const done = machineWaiting.get(data.id);
    machineWaiting.delete(data.id);
    if (!done) return;
    if (data.ok) done.resolve(data.value);
    else done.reject(Object.assign(new Error(data.error), { code: data.code }));
  };
  const channel = new MessageChannel();
  await machineCall("connect", { port: channel.port1 }, [channel.port1]);
  await call("machine-connect", { port: channel.port2 }, [channel.port2]);
}
function stopMachineWorker() {
  if (machine) machine.terminate();
  machine = null;
  machineWaiting.clear();
}

$("linux-open").addEventListener("click", async () => {
  $("linux-open").disabled = true;
  say("linux-state", "Asking the kernel, then fetching the snapshot by name", "wait");
  // Ask the browser not to evict what this page stores. It may say no; nothing depends on the answer.
  navigator.storage?.persist?.().catch(() => {});
  try {
    const started = performance.now();
    await startMachineWorker();
    machineKindSeen = "riscv64";
    const opened = await call("machine-open");
    if (opened.answer !== "started") {
      stopMachineWorker();
      return showLinux(opened.holospace, opened.answer ? `: start was ${opened.answer}` : "");
    }
    window.holospace.linux.timings = { fetchMs: opened.fetchMs, checkMs: opened.checkMs, loadMs: opened.loadMs, resumeMs: opened.resumeMs, totalMs: Math.round(performance.now() - started), trail: opened.trail };
    showLinux(opened.holospace, `, resumed in ${window.holospace.linux.timings.totalMs} ms`);
    await terminal();
    print("holospace:/workspace# ");
    showTerminal();
  } catch (error) {
    stopMachineWorker();
    say("linux-state", `Could not open Linux: ${error.code ?? error.message}`, "bad");
    $("linux-open").disabled = $("linux-boot").disabled = $("linux-v64").disabled = $("linux-x64").disabled = false;
  }
});

// Holo Linux: booted here, its kernel's messages shown as it comes up.
$("linux-boot").addEventListener("click", async () => {
  $("linux-boot").disabled = $("linux-open").disabled = $("linux-v64").disabled = $("linux-x64").disabled = true;
  say("linux-state", "Asking the kernel, then fetching Linux and Debian by name", "wait");
  navigator.storage?.persist?.().catch(() => {});
  try {
    const started = performance.now();
    $("linux-running").hidden = false;
    await terminal();
    await startMachineWorker();
    machineKindSeen = "riscv64";
    booting = BOOTS.holo;
    bootingSince = started;
    const booted = await call("machine-boot");
    if (booted.answer !== "started") {
      bootingSince = null;
      stopMachineWorker();
      return showLinux(booted.holospace, booted.answer ? `: start was ${booted.answer}` : "");
    }
    window.holospace.linux.timings = { fetchMs: booted.fetchMs, checkMs: booted.checkMs, loadMs: booted.loadMs, assembleMs: booted.assembleMs, bootMs: booted.bootMs, totalMs: Math.round(performance.now() - started), trail: booted.trail };
    if (bootingSince !== null) showLinux(booted.holospace, ", booting");
    else showLinux(booted.holospace, `, Holo Linux ready in ${(window.holospace.linux.readyMs / 1000).toFixed(1)} s`);
    showTerminal();
  } catch (error) {
    bootingSince = null;
    stopMachineWorker();
    say("linux-state", `Could not boot Holo Linux: ${error.code ?? error.message}`, "bad");
    $("linux-boot").disabled = $("linux-open").disabled = $("linux-v64").disabled = $("linux-x64").disabled = false;
  }
});

// x86-64 Linux on Hologram's own core: resumed from its published snapshot, at its prompt. It runs in
// the same worker the riscv64 machine does; the worker is told which machine the snapshot is of.
$("linux-x64").addEventListener("click", async () => {
  $("linux-boot").disabled = $("linux-open").disabled = $("linux-v64").disabled = true;
  say("linux-state", "Asking the kernel, then fetching the Alpine snapshot by name", "wait");
  navigator.storage?.persist?.().catch(() => {});
  try {
    const started = performance.now();
    // The terminal is loaded while the snapshot is fetched, so neither waits for the other.
    const drawn = terminal();
    await startMachineWorker("x64");
    machineKindSeen = "x64";
    const opened = await call("machine-open-x64");
    if (opened.answer !== "started") {
      stopMachineWorker();
      return showLinux(opened.holospace, opened.answer ? `: start was ${opened.answer}` : "");
    }
    await drawn;
    machinePrompt = opened.prompt ?? "holospace:/workspace# ";
    print(machinePrompt);
    window.holospace.linux.timings = { fetchMs: opened.fetchMs, checkMs: opened.checkMs, loadMs: opened.loadMs, resumeMs: opened.resumeMs, totalMs: Math.round(performance.now() - started), trail: opened.trail };
    showLinux(opened.holospace, `, Alpine Linux resumed in ${window.holospace.linux.timings.totalMs} ms`);
    showTerminal();
  } catch (error) {
    stopMachineWorker();
    say("linux-state", `Could not open Alpine Linux: ${error.code ?? error.message}`, "bad");
    $("linux-boot").disabled = $("linux-open").disabled = $("linux-v64").disabled = false;
  }
});

// x86-64 Linux on v64: Alpine booted here from its official ISO, logged in as root on its console.
$("linux-v64").addEventListener("click", async () => {
  $("linux-boot").disabled = $("linux-open").disabled = $("linux-v64").disabled = $("linux-x64").disabled = true;
  say("linux-state", "Asking the kernel, then fetching v64 and Alpine by name", "wait");
  navigator.storage?.persist?.().catch(() => {});
  try {
    const started = performance.now();
    $("linux-running").hidden = false;
    await terminal();
    await startMachineWorker("v64");
    machineKindSeen = "v64";
    booting = BOOTS.v64;
    bootingSince = started;
    const booted = await call("machine-boot-v64");
    if (booted.answer !== "started") {
      bootingSince = null;
      stopMachineWorker();
      return showLinux(booted.holospace, booted.answer ? `: start was ${booted.answer}` : "");
    }
    window.holospace.linux.timings = { fetchMs: booted.fetchMs, loadMs: booted.loadMs, bootMs: booted.bootMs, totalMs: Math.round(performance.now() - started), trail: booted.trail };
    if (bootingSince !== null) showLinux(booted.holospace, ", booting");
    else showLinux(booted.holospace, `, x86-64 Linux ready in ${(window.holospace.linux.readyMs / 1000).toFixed(1)} s`);
    showTerminal();
  } catch (error) {
    bootingSince = null;
    stopMachineWorker();
    say("linux-state", `Could not boot x86-64 Linux: ${error.code ?? error.message}`, "bad");
    $("linux-boot").disabled = $("linux-open").disabled = $("linux-v64").disabled = $("linux-x64").disabled = false;
  }
});

$("term-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const line = $("term-in").value;
  $("term-in").value = "";
  try { await machineCall("input", { text: line + "\n" }); } catch (error) { say("linux-answer", `refused: ${error.code ?? error.message}`); }
});
$("term-interrupt").addEventListener("click", () => machineCall("input", { text: "\u0003" }).catch(() => {}));

// The kernel decides each step; the machine takes it only on the answer that allows it. A suspend's
// snapshot goes to the store, as chunks under their κ-labels; a resume takes it back from there, verified.
for (const button of document.querySelectorAll("#linux-life button[data-action]")) {
  button.addEventListener("click", async () => {
    const action = button.dataset.action;
    try {
      const started = performance.now();
      // After a reload there is no machine worker yet; a resume needs one to run in.
      if (action === "resume" && machine === null) { await terminal(); await startMachineWorker(machineKindSeen ?? "riscv64"); }
      const life = await call("machine-life", { action });
      let note = "";
      if (life.kept) {
        window.holospace.linux.kept = life.kept;
        note = `, ${Math.round(life.kept.storedBytes / 1e5) / 10} MB new of ${Math.round(life.kept.bytes / 1e6)} MB, ${life.kept.durable ? "stored" : "in memory"} in ${Math.round(performance.now() - started)} ms`;
      }
      if (life.answer === "resumed") {
        if (!screen) print(machinePrompt);
        note = `, resumed from the store in ${Math.round(performance.now() - started)} ms`;
      }
      // A suspended machine holds no memory. Its state is in the store, and the emulator's WebAssembly memory
      // (over a gigabyte at its peak, and never given back while its worker lives) goes with the worker. A
      // resume starts a new one. Kept alive, it stayed until collected, and in WebKit on a CI runner the next
      // page's resume or suspend found no memory left and the emulator stopped (`unreachable`).
      if (life.answer === "paused") stopMachineWorker();
      say("linux-answer", `${action}: ${life.answer}`);
      showLinux(life.holospace, note);
      if (life.answer === "ended") { stopMachineWorker(); $("linux-open").disabled = $("linux-boot").disabled = $("linux-v64").disabled = $("linux-x64").disabled = false; }
    } catch (error) { say("linux-answer", `refused: ${error.code ?? error.message}`); }
  });
}

try {
  // The kernels and the machine's state are asked for together: the worker answers each once it is ready.
  const asking = call("kernels");
  const looking = call("machine-state");
  looking.catch(() => {});
  window.holospace.kernels = await asking;
  window.holospace.store = window.holospace.kernels.store;
  $("registry-load").disabled = false;
  // A machine suspended before a reload is still there: show it, ready to resume.
  const state = await looking;
  const seen = state.holospace;
  machineKindSeen = state.kind;
  if (seen.phase === "provisioned") $("linux-open").disabled = $("linux-boot").disabled = $("linux-v64").disabled = $("linux-x64").disabled = false;
  else showLinux(seen, seen.recovered === "durable" ? ", kept from an earlier visit" : "");
  const opened = window.holospace.kernels;
  const later = Object.values(opened.kernels).filter((k) => k.source !== "holo").length;
  say("status", `Kernel open: ${Object.keys(opened.kernels).length - later} kernels in one proved holo, ${opened.vectors} of its own vectors replayed${later ? `; ${later} more opened when first asked` : ""}`, "good");
} catch (error) {
  say("status", `The kernels did not open, so nothing can be opened: ${error.code ?? error.message}`, "bad");
}
window.holospace.ready = true;
// A page opened by a link opens what the link names.
if (window.holospace.kernels) openLink();
