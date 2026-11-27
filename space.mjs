// One app's holospace, as a page: the app runs here, and its IDE opens here.
//
//   space.html#app=blake3:<label>&holo=<address of the published holo>&ide=blake3:<label>&source=<where the IDE is published>[&store=kappa/]
//
// The app is fetched once, taken only if it is its label, and judged by the launch verdict before
// anything of it runs. Its holospace is named by that label (holospace.mjs, app()): its files, its
// own storage and the user's answers are kept under it. "Edit" loads Prism IDE by the IDE's own
// label (ide.mjs) into a frame of this page and hands it this app's things, and nothing else:
//
//   window.holospaceHost = { space, app, files, run, view, replace, store, machine }
//   machine: null, or for an app that names a machine { name, arch, terminal(listener) -> { write, close } }
//   app: { address, name, holo, from }: `from` is where the link says the app is published, or null
//
// The framed page reads it as parent.holospaceHost. It is the same origin as this page, so what it
// is handed is least authority by construction and not a wall: the IDE, admitted by its label, is
// inside this origin's trust. An app's own View is not: it runs in a sandboxed frame, as ever.
import { openHolospace, labelOf, viewDocument, viewFiles, serveHeight, serveIntents, serveTheme } from "./holospace.mjs";
import { chooseIde, openIde, serveAdmissions } from "./ide.mjs";
import { labelOfHost, placeOf } from "./origin.mjs";
import { sha256 } from "./kernel.mjs";
import { loadFrame, opensAt } from "./frame/mount.mjs";
import { fetchMachine, machineOf, startMachine } from "./machine-app.mjs";
import { attachDisplay } from "./machine-display.mjs";
import { routerFetch } from "./router-extension.mjs";

const $ = (id) => document.getElementById(id);
const say = (id, text) => { $(id).textContent = text; };
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const state = (window.holospace = { ready: false, error: null, app: null, verdict: null, ide: null, replaced: [], frame: null });

// The frame every Prism app opens in (frame/): the template's bar over the app, with its verdict, the address bar
// that finds and opens any app the Prism index lists, the IDE and the theme. It is drawn as soon as it loads,
// before the app is opened. A holospace whose frame cannot be loaded is shown without it, as before.
const frame = document.createElement("prism-frame");
frame.setAttribute("verdict", "wait");
frame.setAttribute("verdict-label", "Opening the app");
frame.setAttribute("home", new URL("./", location.href).href);
const framed = loadFrame().then(
  () => { document.body.prepend(frame); document.documentElement.classList.add("framed"); state.frame = { shown: true }; },
  (error) => { state.frame = { shown: false, error: error?.code ?? "frame.failed", message: String(error?.message ?? error) }; },
);

// The offline copy (sw.js): waited for, but not for ever. A worker that never becomes ready (its
// install failed, or the browser holds it back) must not keep the app from opening.
if ("serviceWorker" in navigator) {
  await Promise.race([
    navigator.serviceWorker.register("./sw.js").then(() => navigator.serviceWorker.ready).catch(() => {}),
    new Promise((done) => setTimeout(done, 5000)),
  ]);
}

const asked = new URLSearchParams(location.hash.slice(1));

/** Show the machines an app offers and resolve to the one the visitor picks. */
function pickMachine(catalog) {
  return new Promise((resolve) => {
    const list = $("machine-list");
    list.replaceChildren(...catalog.map((entry) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const name = document.createElement("strong");
      name.textContent = entry.name;
      const line = document.createElement("span");
      line.textContent = entry.line;
      button.append(name, line);
      button.addEventListener("click", () => { $("machines").hidden = true; resolve(entry); });
      item.append(button);
      // Its license and where its source is, beside it (a link may not sit inside the button).
      if (entry.license || entry.source) {
        const about = document.createElement("small");
        if (entry.license) about.append(entry.license);
        // Its source, one link or several, each named by its file (or its site, for a project page).
        const sources = entry.source ?? [];
        const one = sources.length === 1;
        sources.forEach((url, i) => {
          const link = document.createElement("a");
          link.href = url;
          const path = new URL(url).pathname.split("/").filter(Boolean);
          link.textContent = one ? "Source" : /\.(zip|tar|gz|bz2|xz|tgz)$/.test(path.at(-1) ?? "") ? path.at(-1) : path.slice(0, 2).join("/") || new URL(url).host;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          const before = i > 0 ? ", " : one ? (entry.license ? " · " : "") : entry.license ? " · Source: " : "Source: ";
          about.append(before, link);
        });
        item.append(about);
      }
      return item;
    }));
    $("machines").hidden = false;
    list.querySelector("button")?.focus();
  });
}
const LABEL = /^blake3:[0-9a-f]{64}$/;

async function begin() {
  // Pulled from a Prism store (a folder of objects named by their labels, as prism-code push writes it):
  // #bundle=<κ of an app bundle>&from=<store>, or #app=<κ of a holo>&from=<store>. Every object is held to its label.
  const store = asked.get("from") ? new URL(asked.get("from").replace(/\/*$/, "/"), location.href) : null;
  if (store !== null && store.protocol !== "https:" && store.hostname !== "localhost" && store.hostname !== "127.0.0.1") refuse("app.from", `${store.href} is not a Prism store this page reads: an https address`);
  const pulled = asked.get("bundle") ? await pullBundle(asked.get("bundle"), store) : null;
  // Named by SHA-256, as the Prism index names every app (the frame's address bar opens them so): fetched once from
  // where the link says, taken only if its bytes are that name, then named by its BLAKE3 label like every holospace.
  const bySha = pulled === null && /^sha256:[0-9a-f]{64}$/.test(asked.get("app") ?? "") ? await fetchBySha256(asked.get("app"), asked.get("holo")) : null;
  const address = pulled?.holo ?? bySha?.label ?? asked.get("app");
  if (!LABEL.test(address ?? "")) refuse("app.address", "this page opens one app, named by its BLAKE3 label: #app=blake3:…");
  if (pulled && asked.get("app") && asked.get("app") !== address) refuse("app.altered", `the bundle's app is ${address}, not the ${asked.get("app")} this link names`);
  // One origin per holospace, where the shell is published at a domain that serves every subdomain
  // (origin.json): the page goes to the app's own origin before it opens anything, and a page at a
  // holospace's origin opens that holospace's app and no other.
  const setting = await fetch("./origin.json", { cache: "no-cache" }).then((response) => (response.ok ? response.json() : null)).catch(() => null);
  const domain = typeof setting?.domain === "string" && setting.domain !== "" ? setting.domain : null;
  if (domain !== null) {
    const owner = labelOfHost(location.hostname, domain);
    if (owner !== null && owner !== address) refuse("app.origin", `this is the holospace of ${owner}; ${address} opens at its own origin`);
    const there = placeOf(location.href, address, domain);
    if (there !== null) { state.moving = there; say("verdict", "Opening the app at its own origin…"); location.replace(there); return; }
  }
  state.origin = domain === null ? "shared" : location.origin;
  frame.setAttribute("open", opensAt(location.href, domain));
  // Builds handed to replace() are proved again here, by Lean's kernel opened from the package's own pins.
  const h = await openHolospace({ reprove: "pinned" });
  // The app's bytes: from this browser if it holds them, else from where the link says, once.
  let bytes = bySha?.bytes ?? (await h.store.getBlob(address).catch(() => null));
  // Where the app is published, as the link says it: an address, absolute. Nothing is trusted for coming from it.
  const published = asked.get("holo") ? new URL(asked.get("holo"), location.href).href : null;
  if (bytes === null) {
    const from = asked.get("holo") ?? (store ? new URL(address.slice(7), store).href : null);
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
  // The app as published is judged by its verdict; it is not proved again to be shown (that costs the kernel).
  const opened = await h.open(bytes, { prove: false });
  state.verdict = opened.verdict;
  say("verdict", opened.verdict === "verified" ? `Verified: ${opened.replay.passed} of ${opened.replay.total} of its own examples give their recorded answer.` : `Not run: judged ${opened.verdict}${opened.error ? ` (${opened.error})` : ""}.`);
  $("verdict").dataset.state = opened.verdict === "verified" ? "good" : "bad";
  if (opened.name) { say("name", opened.name); document.title = opened.name; }
  // The frame says the same: the app's name, its address, and the verdict on its bytes and examples.
  if (opened.name) frame.setAttribute("name", opened.name);
  frame.setAttribute("live", location.href);
  frame.setAttribute("fingerprint", address.slice("blake3:".length));
  if (opened.replay) frame.setAttribute("examples", `${opened.replay.passed}/${opened.replay.total}`);
  frame.setAttribute("verdict-label", $("verdict").textContent);
  frame.setAttribute("verdict", opened.verdict === "verified" ? "good" : "bad");
  if (opened.verdict !== "verified") return;
  const space = await h.app({ address });
  state.app = { address, id: space.id, name: opened.name, kind: opened.kind, stateful: opened.stateful };
  // A pulled bundle carries the app's model: it goes into the app's workspace, where Edit opens it, unless the person already has files there.
  if (pulled && pulled.files.size > 0 && (await space.workspace.readDirectory("").catch(() => [])).length === 0) await space.workspace.writeFiles([...pulled.files]);
  state.pulled = pulled ? { bundle: asked.get("bundle"), files: pulled.files.size } : null;
  say("identity", space.id);
  $("about").hidden = false;

  // The running app runs as a container in this holospace: in a worker of its own, under the holospace's
  // limits, every move the lifecycle kernel's, each step saved after its answer and taken up again on the
  // next visit. An app that keeps a session is rebuilt from its steps, never from saved guest memory.
  let runner;
  let container = null;
  // A holo older than v5 is no UORC archive, so it cannot be a container (archive.magic): it runs as it ran before
  // containers, by this page's runner, and the page says so. Its View is sealed off as every View is.
  if (opened.dispatch || opened.open) container = await h.contain({ bytes, opened, space: space.space }).catch((error) => { if (error?.code !== "archive.magic") throw error; return null; });
  if (container === null && (opened.dispatch || opened.open)) {
    runner = h.run(opened);
    state.container = { legacy: true };
    say("run-state", "It runs in this page, not as a container: its holo is older than the v5 format a container takes, so the holospace's time and memory limits do not hold it.");
  } else if (container !== null) {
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
  // An app whose own code names a machine (machine-app.mjs) has that machine run in this holospace, every
  // part fetched by its label and taken only if it is that label, and its View is answered by the machine:
  // a request is a command line, the answer what the machine printed before its prompt came back.
  const machineName = await machineOf(opened);
  let machine = null;
  if (machineName !== null) {
    say("run-state", `It names a machine, ${machineName.slice(0, 19)}…: fetching its parts by label.`);
    // Where the machine's objects are published, each named by its BLAKE3 hex: machine/sources.json's places
    // (an IPFS gateway's folder, a kappa node), a #kappa=<url> of the link's own, and this site last. Each is
    // tried in order; the first that serves the app's machine record as its label is used for every other part.
    // No place is trusted: every part is checked against its label wherever it came from.
    const listed = await fetch("./machine/sources.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const places = [...(asked.get("kappa") ? [asked.get("kappa")] : []), ...(Array.isArray(listed?.sources) ? listed.sources : []), "./machine/dist/kappa/"]
      .map((place) => new URL(place.endsWith("/") ? place : `${place}/`, location.href).href);
    let from = null;
    let parts = null;
    for (const place of places) {
      parts = await fetchMachine(machineName, { from: place }).catch(() => null);
      if (parts) { from = place; break; }
    }
    if (!parts) parts = await fetchMachine(machineName, { from: places.at(-1) });
    from ??= places.at(-1);
    state.source = from;
    let named = machineName;
    // An app that offers several machines (a catalog): the one the link names (#os=<id>), else the one the
    // visitor picks. Another choice later is another link, and the page opens that one.
    if (parts.catalog) {
      const chosen = parts.catalog.find((m) => m.id === asked.get("os")) ?? await pickMachine(parts.catalog);
      // The link says which, so it opens the same one again; the rest of the link is kept as it was written.
      if (asked.get("os") !== chosen.id) history.replaceState(null, "", `#${[...location.hash.slice(1).split("&").filter((p) => p && !p.startsWith("os=")), `os=${encodeURIComponent(chosen.id)}`].join("&")}`);
      addEventListener("hashchange", () => { if (new URLSearchParams(location.hash.slice(1)).get("os") !== chosen.id) location.reload(); });
      state.os = { id: chosen.id, name: chosen.name, machine: chosen.machine, offered: parts.catalog.map((m) => m.id) };
      named = chosen.machine;
      say("run-state", `It runs ${chosen.name}: fetching its parts by label.`);
      parts = await fetchMachine(named, { from });
      if (parts.catalog) throw Object.assign(new Error("a catalog names a catalog, not a machine"), { code: "machine.record" });
    }
    const started = performance.now();
    // The guest's network fetches what the machine's mirror does not hold through the router extension,
    // when the holospace names one (#router=<extension id>) and the visitor installed it (router-extension.mjs).
    const router = asked.get("router");
    // #blocks=<heat>: compiled code by page, for a page of guest code run that many times.
    const blocks = Number(asked.get("blocks")) || null;
    // The machine's published compiled code (machine/build-x64.mjs), installed once it arrives; #compiled=0
    // runs without it (apk add htop in Chromium: 8.6 to 9.4 s with it, 12.4 to 13.2 s without).
    // What the machine fetches as it runs comes from the place that served its record, and from the others
    // in turn when that one refuses or lacks a part (a public gateway limits how often it answers).
    parts.places = [from, ...places.filter((place) => place !== from)];
    machine = await startMachine(parts, { fetchOut: router ? (url) => routerFetch(router, url) : null, blocks, compiled: asked.get("compiled") !== "0" });
    state.machine = { name: named, arch: parts.record.arch, fetchMs: parts.fetchMs, checkMs: parts.checkMs, loadMs: machine.loadMs, resumeMs: machine.resumeMs, byName: Boolean(parts.manifest), hotBytes: machine.hotBytes, totalMs: Math.round(performance.now() - started) };
    say("run-state", `It runs ${state.os ? `${state.os.name}, one of the machines its code names,` : `the ${parts.record.arch} machine its code names,`} resumed in ${state.machine.totalMs} ms; every part was the bytes its label names.`);
    addEventListener("pagehide", () => machine.stop());
    window.holospace.machineStatus = () => machine.lazyStatus();
    // A machine with a display (its record says so, or #display): its screen drawn here once it shows
    // something, its keyboard and tablet the canvas's own.
    if (parts.record.display || asked.has("display")) {
      const screen = attachDisplay($("screen"), machine.display, { onFrame: (frame) => {
        // A mode of 800 pixels or fewer across is enlarged pixel for pixel (space.html); it changes with the guest's mode.
        $("screen").toggleAttribute("data-small", frame.width <= 800);
        if (!$("display-mount").hidden) return;
        $("display-mount").hidden = false;
        document.documentElement.classList.add("display");
        state.machine.display = { width: frame.width, height: frame.height };
      } });
      addEventListener("pagehide", () => screen.stop());
    }
  }
  const answer = machine !== null ? (request) => machine.run(request) : async (request) => (await runner.step(request)).at(-1) ?? "";
  // The running app: its own View, sealed off from this page and from the network.
  if (opened.view) {
    const view = $("view");
    serveIntents(view, answer);
    serveHeight(view);
    serveTheme(view);
    view.srcdoc = viewDocument(viewFiles(opened.view));
    $("mount").hidden = false;
  }
  // A request the app refuses (out of time, out of memory, a trap) is said by name, not swallowed.
  window.holospace.ask = machine !== null ? answer : (request) => runner.step(request).catch((error) => { say("container", `The app did not answer: ${error?.code ?? "error"}. ${error?.message ?? ""}`); throw error; });

  /**
   * Interface 7. The holospace judges the bytes itself: the launch verdict, then the proof record,
   * re-proved by Lean's kernel here (open() with the library's reprove). No page's word stands in for
   * that. Only a build that verifies and is proved here replaces the running app; it runs in a container
   * of its own, an app's session is carried over by giving it every earlier request, and the old build
   * is ended. The kernel is opened on the first build to judge (lean-kernel/, held to its pins).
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

  // For a test or a person at the console: the same call the IDE is handed.
  window.holospace.replace = replace;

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
    // The machine the app names, when it names one: its console, for the IDE's terminal panel. Null otherwise.
    machine: machine === null ? null : Object.freeze({ name: state.machine.name, arch: state.machine.arch, terminal: (listener) => machine.terminal(listener) }),
  });

  // Interface 6. "Edit": the IDE by its label, into this app's holospace.
  // The link's own, or else this page's default (ide.json, published beside it).
  // The default is kept in this browser each time the site gives it, so a visit with no network still offers the IDE
  // it last named. A site that answers with no ide.json has none, and the kept one is forgotten; only a request that
  // could not be made at all falls back to it. What is kept is a choice, not a trust: chooseIde and openIde check it
  // as they check the site's, and the IDE's files are taken only as the labels they name.
  const KEPT_IDE = "holospace-ide-default";
  const pageDefault = asked.get("ide") ? null : await fetch("./ide.json", { cache: "no-cache" }).then(async (response) => {
    const value = response.ok ? await response.json() : null;
    try { if (value) localStorage.setItem(KEPT_IDE, JSON.stringify(value)); else localStorage.removeItem(KEPT_IDE); } catch { /* no storage: nothing is kept */ }
    return value;
  }).catch(() => { try { return JSON.parse(localStorage.getItem(KEPT_IDE)); } catch { return null; } });
  const chosen = chooseIde({ label: asked.get("ide"), source: asked.get("source"), store: asked.get("store") }, pageDefault);
  state.ideChoice = chosen;
  const edit = $("edit");
  edit.hidden = chosen === null;
  window.holospace.edit = async () => {
    edit.disabled = true;
    try {
      say("ide-state", "Opening the IDE…");
      $("ide-state").dataset.state = "wait";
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
      // The IDE takes the window under the bar, as vscode.dev does; the bar's IDE control goes back to the app.
      document.documentElement.classList.add("ide-open");
      state.ide = { label: ide.label, entry: ide.entry, checked: checked.checked, files: part.files, bytes: part.bytes, fetched: part.fetched };
      say("ide-state", `The IDE ${ide.label.slice(0, 19)}… is open on this app: ${part.files} files, ${part.bytes} bytes, each the file its listing names.`);
      $("ide-state").dataset.state = "good";
    } catch (error) {
      state.ide = { error: error?.code ?? "ide.failed", message: String(error?.message ?? error) };
      say("ide-state", `The IDE was not opened: ${state.ide.message}`);
      $("ide-state").dataset.state = "bad";
    } finally { edit.disabled = false; }
    return state.ide;
  };
  edit.addEventListener("click", () => { window.holospace.edit(); });
  // The frame's IDE control opens the same IDE, here, in this app's holospace.
  if (chosen !== null) {
    frame.setAttribute("ide", "here");
    // Pressed again while the IDE is open, it goes back to the app; the IDE stays loaded, so the next press is instant.
    frame.addEventListener("prism-ide", async () => {
      const root = document.documentElement;
      if (root.classList.contains("ide-open")) { root.classList.remove("ide-open"); return; }
      if (state.ide?.label) { root.classList.add("ide-open"); return; }
      await window.holospace.edit();
    });
  }
}

/** An app named by `sha256:<hex>` (the Prism index's names), fetched from `from` and taken only if its bytes are that name. */
async function fetchBySha256(name, from) {
  if (!from) refuse("app.fetch", `${name} names an app by SHA-256: add &holo=<where it is published>`);
  const where = new URL(from, location.href);
  if (where.protocol !== "https:" && where.hostname !== "localhost" && where.hostname !== "127.0.0.1") refuse("app.fetch", `${where.href} is not an https address`);
  const response = await fetch(where, { cache: "no-store" });
  if (!response.ok) refuse("app.fetch", `${where.href} answered ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if ((await sha256(bytes)) !== name) refuse("app.altered", `the bytes at ${where.href} are not ${name}`);
  const label = labelOf(bytes);
  // The link names the app as every holospace is named, by its BLAKE3 label, so a reload or a share opens the same one.
  asked.set("app", label);
  history.replaceState(null, "", `#${asked}`);
  return { bytes, label };
}

/**
 * An app bundle (prism/app-bundle/1, prism-code push) from a Prism store: its manifest, held to the label the
 * link names; the model's files, each held to its label; and the label of the built holo. The holo itself is
 * fetched by the usual path, by its label. A bundle that names no holo is refused: there is nothing to run.
 */
async function pullBundle(label, store) {
  if (!LABEL.test(label)) refuse("bundle.reference", `${JSON.stringify(label)} is not the label of an app bundle`);
  if (store === null) refuse("bundle.reference", "a bundle is pulled from a store: add &from=<the store's address>");
  const object = async (kappa, what) => {
    const response = await fetch(new URL(kappa.slice(7), store), { cache: "no-store" });
    if (!response.ok) refuse("bundle.missing", `${what} (${kappa}) is not in ${store.href}: it answered ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (labelOf(bytes) !== kappa) refuse("bundle.altered", `${what} from ${store.href} is ${labelOf(bytes)}, not ${kappa}: nothing of it was taken`);
    return bytes;
  };
  let manifest;
  try { manifest = JSON.parse(new TextDecoder().decode(await object(label, "the bundle's manifest"))); } catch (error) { if (error.code) throw error; refuse("bundle.schema", "the bundle's manifest is not JSON"); }
  if (manifest?.schema !== "prism/app-bundle/1") refuse("bundle.schema", `the manifest is a ${manifest?.schema}, not a prism/app-bundle/1`);
  if (manifest.built?.kind !== "holo" || !LABEL.test(manifest.built.holo ?? "")) refuse("bundle.unbuilt", "the bundle carries no built holo, so there is nothing here to run");
  const files = new Map();
  for (const [path, kappa] of Object.entries(manifest.model ?? {})) {
    if (typeof path !== "string" || path.startsWith("/") || path.split("/").includes("..") || !LABEL.test(kappa)) refuse("bundle.path", `the manifest names ${JSON.stringify(path)}, outside the app`);
    files.set(path, await object(kappa, path));
  }
  return { holo: manifest.built.holo, files };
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
  frame.setAttribute("verdict-label", $("verdict").textContent);
  frame.setAttribute("verdict", "bad");
}
await framed;
state.ready = true;
