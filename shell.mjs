// The Holospace shell page. It opens the kernels, then opens any .holo the
// visitor names, and shows an app only when the launch verdict kernel says
// "verified". Guest work runs in worker.mjs; this page only shows results.
import { serveIntents, viewDocument } from "./view.mjs";

const $ = (id) => document.getElementById(id);
const say = (id, text, state) => { $(id).textContent = text; if (state) $(id).dataset.state = state; };

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
const showOffline = () => { $("offline").hidden = navigator.onLine; };
addEventListener("online", showOffline);
addEventListener("offline", showOffline);
showOffline();

const worker = new Worker("./worker.mjs", { type: "module" });
let next = 0;
const waiting = new Map();
worker.onmessage = ({ data }) => {
  const done = waiting.get(data.id);
  waiting.delete(data.id);
  if (!done) return;
  if (data.ok) done.resolve(data.value);
  else done.reject(Object.assign(new Error(data.error), { code: data.code }));
};
const call = (kind, payload = {}) => new Promise((resolve, reject) => {
  const id = ++next;
  waiting.set(id, { resolve, reject });
  worker.postMessage({ id, kind, ...payload });
});

// Each fact: the value that passes, what to say when it does, and when it does not.
const FACTS = {
  seal: ["intact", "The archive's seal recomputes to the stated one", "The archive's seal does not recompute"],
  members: ["match", "Every member matches its identity", "A member does not match its identity"],
  provenance: ["consistent", "Manifest and provenance agree", "Manifest and provenance disagree"],
  vectors: ["passed", "Every acceptance vector gives its stated answer", "The acceptance vectors did not all pass"],
};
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
  $("view").removeAttribute("srcdoc");
  $("verdict").hidden = true;
  say("answer", "");
  say("status", "Opening", "wait");
  const started = performance.now();
  const opened = await call("open", { ...source, arch: $("arch").value });
  window.holospace.opened = { ...opened, ms: Math.round(performance.now() - started) };
  $("facts").replaceChildren(...Object.entries(FACTS).map(([key, [good, yes, no]]) => {
    const li = document.createElement("li");
    const ok = opened.facts[key] === good;
    li.dataset.state = ok ? "good" : "bad";
    li.textContent = ok ? yes : key === "vectors" && opened.facts.vectors === "skipped" ? "The acceptance vectors were not replayed" : no;
    return li;
  }));
  const verified = opened.verdict === "verified";
  $("app-name").textContent = opened.name ?? "Not opened";
  window.holospace.runs = false;
  const signed = opened.attestations > 0 ? ` It carries ${opened.attestations} signed statement${opened.attestations === 1 ? "" : "s"} about its build, which this shell does not check.` : "";
  const line = opened.error === "format.hologram" ? "This is a Hologram archive, not a Prism app. This shell opens Prism apps only, so it does not run."
    : opened.error === "app.stateful" ? "Verified, but it keeps state between steps, which this shell does not run yet. It does not run."
    : verified ? `Verified: ${opened.replay.passed} of ${opened.replay.total} vectors pass. It may run.${signed}`
    : "Unverified. It does not run.";
  const runs = verified && !opened.error;
  window.holospace.runs = runs;
  say("verdict-line", line, runs ? "good" : "bad");
  $("verdict").hidden = false;
  $("ask").hidden = !runs;
  showSpace(opened.holospace);
  if (verified && opened.view) {
    // The View runs in a sandboxed frame with no network; its one request is answered here, by the verified app.
    try {
      const frame = $("view");
      stopServing = serveIntents(frame, async (payload) => {
        window.holospace.intents += 1;
        try { return await call("dispatch", { request: payload }); } finally { refreshSpace(); }
      });
      frame.addEventListener("load", () => { window.holospace.mounted = true; }, { once: true });
      frame.srcdoc = viewDocument(opened.view);
      $("mount").hidden = false;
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

$("ask").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const answer = await call("dispatch", { request: $("request").value });
    window.holospace.answers.push(answer);
    say("answer", answer);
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

try {
  window.holospace.kernels = await call("kernels");
  const opened = window.holospace.kernels;
  say("status", `Kernel open: one proved holo, ${Object.keys(opened.kernels).length} kernels, ${opened.vectors} of its own vectors replayed`, "good");
} catch (error) {
  say("status", `The kernels did not open, so nothing can be opened: ${error.code ?? error.message}`, "bad");
}
window.holospace.ready = true;
