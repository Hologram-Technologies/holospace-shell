// One app's holospace, as a page: the app runs here, and its IDE opens here.
//
//   space.html#app=blake3:<label>&holo=<address of the published holo>&ide=blake3:<label>&source=<where the IDE is published>[&store=kappa/]
//
// The app is fetched once, taken only if it is its label, and judged by the launch verdict before
// anything of it runs. Its holospace is named by that label (holospace.mjs, app()): its files, its
// own storage and the user's answers are kept under it. "Edit" loads Prism IDE by the IDE's own
// label (ide.mjs) into a frame of this page and hands it this app's things, and nothing else:
//
//   window.holospaceHost = { space, app, files, run, view, replace, store }
//   app: { address, name, holo, from }: `from` is where the link says the app is published, or null
//
// The framed page reads it as parent.holospaceHost. It is the same origin as this page, so what it
// is handed is least authority by construction and not a wall: the IDE, admitted by its label, is
// inside this origin's trust. An app's own View is not: it runs in a sandboxed frame, as ever.
import { openHolospace, labelOf, viewDocument, viewFiles, serveHeight, serveIntents } from "./holospace.mjs";
import { chooseIde, openIde, serveAdmissions } from "./ide.mjs";

const $ = (id) => document.getElementById(id);
const say = (id, text) => { $(id).textContent = text; };
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const state = (window.holospace = { ready: false, error: null, app: null, verdict: null, ide: null, replaced: [] });

if ("serviceWorker" in navigator) await navigator.serviceWorker.register("./sw.js").then(() => navigator.serviceWorker.ready).catch(() => {});

const asked = new URLSearchParams(location.hash.slice(1));
const LABEL = /^blake3:[0-9a-f]{64}$/;

async function begin() {
  const address = asked.get("app");
  if (!LABEL.test(address ?? "")) refuse("app.address", "this page opens one app, named by its BLAKE3 label: #app=blake3:…");
  const h = await openHolospace();
  // The app's bytes: from this browser if it holds them, else from where the link says, once.
  let bytes = await h.store.getBlob(address).catch(() => null);
  // Where the app is published, as the link says it: an address, absolute. Nothing is trusted for coming from it.
  const published = asked.get("holo") ? new URL(asked.get("holo"), location.href).href : null;
  if (bytes === null) {
    const from = asked.get("holo");
    if (from) {
      const response = await fetch(new URL(from, location.href), { cache: "no-store" });
      if (!response.ok) refuse("app.fetch", `${from} answered ${response.status}`);
      bytes = new Uint8Array(await response.arrayBuffer());
      if (labelOf(bytes) !== address) refuse("app.altered", `the bytes at ${from} are ${labelOf(bytes)}, not the app this page was opened for`);
    } else {
      // No address to fetch from: the person gives the file. How the bytes arrive changes nothing about
      // whether they are taken: the label in the link decides, and other bytes are refused, as for a fetch.
      say("verdict", "Waiting for the app's file.");
      bytes = await chosenFile(address);
    }
    if (h.store.writable !== false) await h.store.putBlob(bytes);
  }
  const opened = await h.open(bytes);
  state.verdict = opened.verdict;
  say("verdict", opened.verdict === "verified" ? `Verified: ${opened.replay.passed} of ${opened.replay.total} of its own examples give their recorded answer.` : `Not run: judged ${opened.verdict}${opened.error ? ` (${opened.error})` : ""}.`);
  $("verdict").dataset.state = opened.verdict === "verified" ? "good" : "bad";
  if (opened.name) { say("name", opened.name); document.title = opened.name; }
  if (opened.verdict !== "verified") return;
  const space = await h.app({ address });
  state.app = { address, id: space.id, name: opened.name, kind: opened.kind, stateful: opened.stateful };
  say("identity", space.id);
  $("about").hidden = false;

  // The running app runs as a container in this holospace: in a worker of its own, under the holospace's
  // limits, every move the lifecycle kernel's, each step saved after its answer and taken up again on the
  // next visit. An app that keeps a session is rebuilt from its steps, never from saved guest memory.
  let runner;
  let container = null;
  if (opened.dispatch || opened.open) {
    container = await h.contain({ bytes, opened, space: space.space });
    runner = container;
    state.container = { id: container.id, limits: container.limits, recovered: container.recovered, lost: container.lost };
    // How it runs is the holospace's business: said in "This holospace". Only what the person should know is said above.
    say("run-state", container.recovered ? `It runs as a container, and took up the ${container.saved().saved} steps saved on an earlier visit.` : "It runs as a container: its own worker, held to the holospace's limits.");
    if (container.lost) say("container", `The history saved earlier could not be taken up (${container.lost}); the app starts afresh.`);
    // A page that is hidden or left keeps what it answered: the steps not yet saved are written now.
    const keep = () => { container.flush().catch(() => {}); };
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") keep(); });
    addEventListener("pagehide", keep);
  } else runner = h.run(opened);
  // The running app: its own View, sealed off from this page and from the network.
  if (opened.view) {
    const frame = $("view");
    serveIntents(frame, async (request) => (await runner.step(request)).at(-1) ?? "");
    serveHeight(frame);
    frame.srcdoc = viewDocument(viewFiles(opened.view));
    $("mount").hidden = false;
  }
  // A request the app refuses (out of time, out of memory, a trap) is said by name, not swallowed.
  window.holospace.ask = (request) => runner.step(request).catch((error) => { say("container", `The app did not answer: ${error?.code ?? "error"}. ${error?.message ?? ""}`); throw error; });

  /**
   * Interface 7. The holospace judges the bytes itself: the launch verdict, then the proof record,
   * re-proved by Lean's kernel here (open() with the library's reprove). No page's word stands in for
   * that. Only a build that verifies and is proved here replaces the running app; it runs in a container
   * of its own, an app's session is carried over by giving it every earlier request, and the old build
   * is ended. Until this page can re-prove (prism-code's reprove, opened here), every build answers
   * proof.unjudged and the running app stays.
   */
  async function replace(holoBytes) {
    const copy = new Uint8Array(holoBytes); // a copy made here: the bytes may be another page's
    const judgedApp = await h.open(copy);
    const judged = { sealed: judgedApp.facts.seal === "intact" && judgedApp.facts.members === "match", vectors: judgedApp.replay ? { passed: judgedApp.replay.passed, total: judgedApp.replay.total } : null, reproved: judgedApp.reproved, sources: null };
    let result;
    if (judgedApp.verdict !== "verified") result = { replaced: false, reason: `holo.${judgedApp.verdict}`, judged };
    else if (judgedApp.proved !== true) result = { replaced: false, reason: judgedApp.reproved ? "proof.refused" : "proof.unjudged", judged, ...(judgedApp.reproved?.reason ? { why: judgedApp.reproved.reason } : {}) };
    else if (!container) result = { replaced: false, reason: "replace.unbuilt", judged };
    else {
      try {
        const swapped = await container.replace(copy, judgedApp);
        result = { replaced: true, label: swapped.label, carried: swapped.carried, judged, ...(swapped.reset ? { reason: "state.reset", why: swapped.reset } : {}) };
        say("container", swapped.reset ? `Replaced by the build ${swapped.label.slice(0, 19)}…, proved here. ${swapped.reset}.` : `Replaced by the build ${swapped.label.slice(0, 19)}…, proved here${swapped.carried ? `, its session carried over ${swapped.carried} steps` : ""}.`);
      } catch (error) { result = { replaced: false, reason: error?.code ?? "replace.failed", judged, why: String(error?.message ?? error) }; }
    }
    state.replaced.push(result);
    return result;
  }

  const host = Object.freeze({
    space: Object.freeze({ id: space.id, address, workspace: space.workspace, storage: space.storage, grants: space.grants }),
    app: Object.freeze({ address, name: opened.name, holo: bytes, from: published }),
    files: Object.freeze({ workbench: (provider, options) => h.workbench(provider, options) }),
    run: Object.freeze({ open: (holoBytes) => h.open(holoBytes), runner: (app) => h.run(app) }),
    view: Object.freeze({ viewFiles, viewDocument, serveIntents }),
    replace,
    // What this holospace grants the running app, for a page that shows it: null where the app is not a container.
    limits: container ? container.limits : null,
    store: Object.freeze({ get writable() { return h.store.writable; }, onWritable: (listener) => h.store.onWritable(listener), persisted: () => h.store.persisted(), persist: () => h.store.persist() }),
  });

  // Interface 6. "Edit": the IDE by its label, into this app's holospace.
  // The link's own, or else this page's default (ide.json, published beside it).
  const pageDefault = asked.get("ide") ? null : await fetch("./ide.json", { cache: "no-cache" }).then((response) => (response.ok ? response.json() : null)).catch(() => null);
  const chosen = chooseIde({ label: asked.get("ide"), source: asked.get("source"), store: asked.get("store") }, pageDefault);
  state.ideChoice = chosen;
  const edit = $("edit");
  edit.hidden = chosen === null;
  window.holospace.edit = async () => {
    edit.disabled = true;
    try {
      say("ide-state", "Loading the IDE by its label…");
      const ide = await openIde({ label: chosen.label, source: chosen.source, byLabel: chosen.byLabel });
      serveAdmissions(ide);
      // What this browser holds is checked again before any of it is opened.
      const checked = await ide.check();
      if (checked.altered.length > 0) refuse("ide.altered", `${checked.altered.length} of the IDE's files kept here were not the files it lists (${checked.altered.slice(0, 3).join(", ")}); they were discarded and the IDE was not opened. Open it again to fetch them afresh.`);
      const part = ide.parts.workbench ? await ide.admitPart("workbench") : { files: 1, bytes: (await ide.admit(ide.entry.slice(ide.base.length))).bytes, fetched: null };
      window.holospaceHost = host;
      const frame = $("ide");
      frame.src = ide.entry;
      $("ide-mount").hidden = false;
      state.ide = { label: ide.label, entry: ide.entry, checked: checked.checked, files: part.files, bytes: part.bytes, fetched: part.fetched };
      say("ide-state", `The IDE ${ide.label.slice(0, 19)}… is open on this app: ${part.files} files, ${part.bytes} bytes, each the file its listing names.`);
    } catch (error) {
      state.ide = { error: error?.code ?? "ide.failed", message: String(error?.message ?? error) };
      say("ide-state", `The IDE was not opened: ${state.ide.message}`);
    } finally { edit.disabled = false; }
    return state.ide;
  };
  edit.addEventListener("click", () => { window.holospace.edit(); });
}

/**
 * The app's .holo, given by the person: a file chosen or dropped. A file that is not the app the link
 * names is refused and the page waits for another; nothing of it is kept or run.
 */
function chosenFile(address) {
  const area = $("choose");
  area.hidden = false;
  return new Promise((done) => {
    const take = async (file) => {
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const label = labelOf(bytes);
      if (label !== address) { say("verdict", `${file.name} is ${label}, not the app this link names. Choose another.`); $("verdict").dataset.state = "bad"; return; }
      area.hidden = true;
      done(bytes);
    };
    $("pick").addEventListener("change", (event) => take(event.target.files?.[0]));
    area.addEventListener("dragover", (event) => { event.preventDefault(); area.classList.add("over"); });
    area.addEventListener("dragleave", () => area.classList.remove("over"));
    area.addEventListener("drop", (event) => { event.preventDefault(); area.classList.remove("over"); take(event.dataTransfer?.files?.[0]); });
  });
}

try { await begin(); } catch (error) {
  state.error = error?.code ?? "space.failed";
  say("verdict", `Not opened: ${error?.message ?? error}`);
}
state.ready = true;
