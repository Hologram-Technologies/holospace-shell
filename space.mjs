// One app's holospace, as a page: the app runs here, and its IDE opens here.
//
//   space.html#app=blake3:<label>&holo=<address of the published holo>&ide=blake3:<label>&source=<where the IDE is published>[&store=kappa/]
//   space.html#app=blake3:<label>&from=<store>        (a Prism store: an https address, or github:<owner>/<repo>)
//   space.html#holo://blake3:<label>[?from=<store>]    (a holo link, as prism-code push prints it)
//   …&edit   opens with the IDE shown;   …&dev   on this machine's loopback only: the IDE edits the project on disk (dev.mjs)
//
// With no address for the app's bytes, they are asked of the stores the link names, then those this browser learned,
// then those the page names beside it (stores.json), as Hologram's KappaSync asks (stores.mjs): the first bytes that
// are the label are taken, and the store they came from is learned. The model's proofs are asked of the same stores.
//
// The app is fetched once, taken only if it is its label, and judged by the launch verdict before
// anything of it runs. Its holospace is named by that label (holospace.mjs, app()): its files, its
// own storage and the user's answers are kept under it. "Edit" frames Prism IDE from its own site, by
// the IDE's label, and the browser walls it off from this page. It reaches this app's files, builds
// and its own settings over one channel (holospace-ide/1, ide-bridge.mjs), each call answered only
// when the kernel's IDE boundary (HK-09) and the capability gate allow it. An app's own View runs in
// a sandboxed frame, as ever.
import { adoptedView } from "./adopt.mjs";
import { sourceOf } from "./source.mjs";
import { devMode, followDisk, mirroredWorkspace, readProject } from "./dev.mjs";
import { STORE_LOCK, appStore, emitter, liveProcesses, memoryBacking, openHolospace, labelOf, viewDocument, viewFiles, serveHeight, serveIntents, serveOpens, serveStore, serveTheme, servePrism, serveViewErrors, hostedName } from "./holospace.mjs";
import { servePlayer, serveCatalogue } from "./player.mjs";
import { chooseIde } from "./ide.mjs";
import { PROTOCOL as IDE_PROTOCOL, builds, serveIde, terminals } from "./ide-bridge.mjs";
import { labelOfHost, placeOf } from "./origin.mjs";
import { openKernels, sha256 } from "./kernel.mjs";
import { loadFrame, opensAt } from "./frame/mount.mjs";
import { mountView } from "./view.mjs";
import { scriptURL } from "./trusted-types.mjs";
import { learnStore, learnedStores, pageStores, parseHoloLink, storeSync, storeUrl } from "./stores.mjs";
import { fetchMachine, machineOf, startMachine } from "./machine-app.mjs";
import { attachDisplay } from "./machine-display.mjs";
import { routerFetch } from "./router-extension.mjs";

const $ = (id) => document.getElementById(id);
const say = (id, text) => { $(id).textContent = text; };
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const state = (window.holospace = { ready: false, error: null, app: null, verdict: null, ide: null, replaced: [], frame: null, events: [] });

// The frame every Prism app opens in (frame/): the template's bar over the app, with its verdict, the address bar
// that finds and opens any app the Prism index lists, the IDE and the theme. It is drawn as soon as it loads,
// before the app is opened. A holospace whose frame cannot be loaded is shown without it, as before.
const frame = document.createElement("prism-frame");
frame.setAttribute("verdict", "wait");
frame.setAttribute("verdict-label", "Opening the app");
frame.setAttribute("home", new URL("./", location.href).href);
// Embedded (#embed=1): the holospace is a window inside a host page that draws its own bar (Prism Foundry). The
// frame is not drawn: the app fills the whole page, the host's theme is taken, and the host is told the app's name
// and verdict so its bar can say them. Only what the link names changes this; the app is opened and judged as ever.
// The holospace paints no ground, so the host's window shows through in every theme; the host frames it with
// `color-scheme: normal` on the iframe, the scheme this page declares, or the browser paints an opaque ground.
const embedded = new URLSearchParams(location.hash.slice(1)).get("embed") === "1" && window.parent !== window;
// The host's Prism ID, for the running app (servePrism): an embedded holospace asks the page that holds it,
// { holospacePrism, op, app, data, session, options }, and takes the answer from that window only.
const hostWaiting = new Map();
let hostAsked = 0;
if (embedded) addEventListener("message", (event) => {
  if (event.source !== window.parent || typeof event.data !== "object" || event.data === null || !("ok" in event.data)) return;
  const done = hostWaiting.get(event.data.holospacePrism);
  if (!done) return;
  hostWaiting.delete(event.data.holospacePrism);
  done(event.data);
});
// Not embedded, this page's own frame holds the visitor's Prism ID and answers for the app, by the same name.
async function askOwnFrame(op, { app, data, session, options, keys, why }) {
  dispatchEvent(new Event("scroll"));   // the app is being used: the frame, which loads its Prism ID on the visitor's first move on this page, takes it as one
  if (op === "session") return frame.sessionFor(app);
  if (op === "sign") return frame.signFor(app, data);
  if (op === "workspace") return frame.workspaceFor(app);
  if (op === "details") return frame.detailsFor(app, state.app?.name ?? "", keys, why);
  if (op === "verify") return (await frame.panels()).verifySession(session, options);
  return frame.shadowRoot?.getElementById("account-panel")?.showPopover();
}
function askHost(op, fields) {
  return new Promise((ok, no) => {
    const id = ++hostAsked;
    hostWaiting.set(id, (reply) => (reply.ok ? ok(reply.value) : no(Object.assign(new Error(reply.error), { code: reply.error }))));
    window.parent.postMessage({ holospacePrism: id, op, ...fields }, "*");
  });
}

const framed = embedded ? embed() : loadFrame(new URL("./frame/published/", location.href)).then(
  () => { document.body.prepend(frame); document.documentElement.classList.add("framed"); state.frame = { shown: true }; },
  (error) => { state.frame = { shown: false, error: error?.code ?? "frame.failed", message: String(error?.message ?? error) }; },
);

// The host's theme, from the window that frames this one and no other: { holospaceHostTheme: "light" | "dark" |
// "immersive" }. The root is marked as the frame marks it, so serveTheme tells the app the same theme. Dark until told.
function embed() {
  const root = document.documentElement;
  root.classList.add("framed", "embedded", "dark");
  state.frame = { shown: false, embedded: true };
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const theme = event.data?.holospaceHostTheme;
    if (!["light", "dark", "immersive"].includes(theme)) return;
    root.classList.toggle("dark", theme !== "light");
    root.classList.toggle("immersive", theme === "immersive");
  });
  window.parent.postMessage({ holospaceAsks: "theme" }, "*");
  return Promise.resolve();
}

// A link the running app's View asks to open (serveOpens). A holospace link, a space.html with an app's label and
// where its holo is published, opens that app: in a host's window, where the host decides (it is told the label and
// the address, public facts), or else here, in place, so the browser's back returns to this app. The bytes are held
// to the label as for any link, so whose page the link names changes nothing. Any other https link opens in a tab.
function opensFromView(url) {
  const linked = new URLSearchParams(url.hash.slice(1));
  const app = linked.get("app") ?? "";
  if (url.pathname.endsWith("/space.html") && (/^blake3:[0-9a-f]{64}$/.test(app) || /^sha256:[0-9a-f]{64}$/.test(app))) {
    if (embedded) return window.parent.postMessage({ holospaceOpens: { app, holo: linked.get("holo") ?? "" } }, "*");
    const here = new URL(location.href);
    here.hash = new URLSearchParams({ app, ...(linked.get("holo") ? { holo: linked.get("holo") } : {}) }).toString();
    location.assign(here.href);
    return location.reload();
  }
  window.open(url.href, "_blank", "noopener");
}

// What the host's bar shows: the app's name, its address and the verdict, as the frame's bar would. Public facts only.
// `shown` says the app's own page has drawn (its View has loaded, styled and in the host's look), so a host can keep
// its window quiet until then rather than show a page that is not yet there. `ide` says whether this holospace offers
// its IDE and whether it is open ("none", "closed", "open"), so the host's bar can draw the IDE control the frame's
// bar would.
function report() {
  if (!embedded) return;
  const verdict = frame.getAttribute("verdict");
  window.parent.postMessage({ holospace: { name: frame.getAttribute("name") ?? "", address: state.app?.address ?? asked.get("app") ?? "", verdict, label: frame.getAttribute("verdict-label") ?? "", shown: state.shown === true, ide: state.ideChoice ? (document.documentElement.classList.contains("ide-open") ? "open" : "closed") : "none" } }, "*");
}
new MutationObserver(report).observe(frame, { attributes: true, attributeFilter: ["verdict", "name"] });

// What this holospace decided, told after it is decided and never before (events.mjs): "ready" { label, name } when
// the app opened verified and runs, "replace" { from, to, carried } when a build proved here replaced it, "kept"
// { label, reason, why? } when a build was refused, "error" { code, message, label? } when something failed that is
// not a decision, and "view-error" { kind, message, stack?, path } for the View's own errors (view.mjs). Each is told
// once, in order, to window.holospace.on(type, listener), kept in window.holospace.events, and, embedded, posted to
// the host as { holospaceEvent: event }. Nothing a listener or the host does changes what was decided.
const events = emitter();
state.on = events.on;
function tell(type, detail) {
  const event = events.emit(type, detail);
  state.events.push(event);
  if (embedded) window.parent.postMessage({ holospaceEvent: event }, "*");
  return event;
}

// A holo link as the whole of the hash is read as the app's label and the stores the link names.
const holoLink = (() => {
  const hash = decodeURIComponent(location.hash.slice(1));
  if (!hash.startsWith("holo://")) return null;
  try { return parseHoloLink(hash, location.href); } catch (error) { return { error }; }
})();
const asked = holoLink?.label ? new URLSearchParams({ app: holoLink.label }) : new URLSearchParams(holoLink ? "" : location.hash.slice(1));
// A holospace with no app named opens on a start page (welcome, below), with no bar above it; a project begun from
// it (&new) has none either. The starter (starter/) is the app `npx prism-code init` and `build` make, with the
// project it was built in beside it as workspace.json, as `prism-code run` writes one: the editor shows that project.
const launcher = !embedded && holoLink === null && [...asked.keys()].join() === "welcome";
const blank = !embedded && holoLink === null && ([...asked.keys()].length === 0 || launcher);
const STARTER = "./starter/app.holo";
let handed = null; // a .holo file the person chose on the start page, for begin()
if (blank || asked.has("new")) document.documentElement.classList.add("studio");
// Which of the View's own errors are told (&view-errors=): all of them unless the link says "exceptions-only" or "off".
const viewErrors = { "exceptions-only": "exceptions-only", off: "none" }[asked.get("view-errors")] ?? "all";
// The stores asked for the app's bytes and its model's proofs, the one its bytes came from first.
const storesAsked = [];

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
// An app's name, <owner>/<repository>, as the whole of the hash or as #app=: the app the Prism registry lists under
// that name (names/<owner>/<repo>.json, prism/name/1; which app holds a name is the registry kernel's decision). The
// record only says which label and where: begin() takes the bytes only if they are that label, as for every link.
const NAMES = "https://uor-foundation.github.io/prism-registry/names/";
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const bare = holoLink ? "" : decodeURIComponent(location.hash.slice(1));
const nameAsked = NAME.test(bare) ? bare : NAME.test(asked.get("app") ?? "") ? asked.get("app") : null;
if (nameAsked) {
  const lower = nameAsked.toLowerCase();
  const record = await fetch(`${NAMES}${lower}.json`).then((response) => (response.ok ? response.json() : null)).catch(() => null);
  if (record?.spec === "prism/name/1" && record.name === lower && LABEL.test(record.address ?? "") && typeof record.holo?.url === "string") {
    asked.delete(bare);
    asked.set("app", record.address);
    asked.set("holo", record.holo.url);
  }
}
// The app's bytes start on their way at once, beside the worker, the origin check and the kernel, none of which
// needs them: a first open no longer waits for all three before its download begins. The browser may answer from
// its own cache, since nothing is taken for where it came from: begin() takes these bytes only if they are the
// label the link names, and otherwise fetches again past every cache, as it always has.
const early = LABEL.test(asked.get("app") ?? "") && asked.get("holo")
  ? fetch(new URL(asked.get("holo"), location.href)).then((response) => (response.ok ? response.arrayBuffer() : null)).catch(() => null)
  : null;

// The service worker keeps this page and Prism IDE's files. Opening an app needs neither, so it does not wait for it: on a first visit
// the worker's install (every file of the release, kept ahead) would otherwise come before the app. Only the IDE waits for it.
const worker = "serviceWorker" in navigator ? navigator.serviceWorker.register(scriptURL("./sw.js")).then(() => navigator.serviceWorker.ready).catch(() => {}) : Promise.resolve();

// Points of the open path a measurement reads (performance.getEntriesByName): the kernels open, the app's bytes in hand,
// its verdict, and its View drawn.
const mark = (name) => { try { performance.mark(`holospace:${name}`); } catch { /* a browser without marks */ } };
// The kernel's files as space-start.mjs began to fetch them, else fetched now. Any bytes are held to the pin.
const kernelBytes = async (url) => {
  const ahead = await (globalThis.holospaceAhead?.(url) ?? null);
  if (ahead) return new Uint8Array(ahead);
  const response = await fetch(url);
  if (!response.ok) refuse("load.fetch", `${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

async function begin() {
  // Pulled from a Prism store (a folder of objects named by their labels, as prism-code push writes it):
  // #bundle=<κ of an app bundle>&from=<store>, or #app=<κ of a holo>&from=<store>. Every object is held to its label.
  if (holoLink?.error) throw holoLink.error;
  const named = asked.get("from") ? storeUrl(asked.get("from"), location.href) : null;
  if (asked.get("from") && named === null) refuse("app.from", `${asked.get("from")} is not a Prism store this page reads: an https address, or github:<owner>/<repo>`);
  const store = named ? new URL(named) : null;
  for (const url of [...(holoLink?.stores ?? []), ...(named ? [named] : [])]) if (!storesAsked.includes(url)) storesAsked.push(url);
  const pulled = asked.get("bundle") ? await pullBundle(asked.get("bundle"), store) : null;
  // Named by SHA-256, as the Prism index names every app (the frame's address bar opens them so): fetched once from
  // where the link says, taken only if its bytes are that name, then named by its BLAKE3 label like every holospace.
  const bySha = pulled === null && /^sha256:[0-9a-f]{64}$/.test(asked.get("app") ?? "") ? await fetchBySha256(asked.get("app"), asked.get("holo")) : null;
  const address = pulled?.holo ?? bySha?.label ?? asked.get("app");
  if (!LABEL.test(address ?? "")) refuse("app.address", nameAsked ? `the Prism registry lists no app under ${nameAsked}` : "this page opens one app, named by its BLAKE3 label or by <owner>/<repository>: #app=blake3:…");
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
  // One page at a time keeps an app's records in this browser's holospace store: the lock is named for the app, so
  // pages running other apps (a host's windows kept side by side) each keep theirs. A page opened while another keeps
  // this same app (the App Store in a tab of its own, and again in Foundry's window) runs it from memory instead: it
  // is opened, judged and run as ever, and only what it would have kept is let go when it closes.
  const appLock = `${STORE_LOCK}:${address}`;
  const shared = await globalThis.navigator?.locks?.query?.().then((held) => held.held.some((lock) => lock.name === appLock)).catch(() => false);
  if (shared) say("run-state", "Another tab keeps this browser's holospace store, so this one runs from memory and keeps nothing once it closes.");
  // An older app's real interface is its publisher's card: asked for now, while the runtime opens, and adopted as its View (adopt.mjs).
  let published = asked.get("holo") ? new URL(asked.get("holo"), location.href).href : null;
  let adopting = published ? adoptedView(published) : Promise.resolve(null);
  // Builds handed to replace() are proved again here, by Lean's kernel opened from the package's own pins. Receipts:
  // an app this browser has judged before, by the same kernel and build, is not replayed again (receipt.mjs).
  const h = await openHolospace({ reprove: "pinned", receipt: !shared, lock: appLock, stores: () => storesAsked, fetchBytes: kernelBytes, ...(shared ? { backing: memoryBacking(), locks: null } : {}) });
  mark("kernel");
  // The app's bytes: from this browser if it holds them, else from where the link says, once.
  let bytes = bySha?.bytes ?? (await h.store.getBlob(address).catch(() => null));
  // Whether this page has itself seen these bytes at that address: the app's own store is named by it (ownerOf).
  let seenThere = bySha !== null;
  let unheld = "";
  if (bytes === null && !asked.get("holo")) {
    // No address for the bytes: the stores the link names, those this browser learned and those the page names.
    for (const url of [...learnedStores(), ...(await pageStores(location.href))]) if (!storesAsked.includes(url)) storesAsked.push(url);
    const found = storesAsked.length ? await storeSync(storesAsked).fetch(address) : null;
    if (found) {
      bytes = found.bytes;
      published = new URL(address.slice(7), found.store).href;
      // The store it came from is asked first for the model's proofs, and is learned: the label alone opens it here next time.
      storesAsked.splice(storesAsked.indexOf(found.store), 1);
      storesAsked.unshift(found.store);
      learnStore(found.store);
      state.store = found.store;
      if (h.store.writable !== false) await h.store.putBlob(bytes);
      adopting = adoptedView(published);
      seenThere = true;
    } else if (storesAsked.length) {
      state.store = null;
      unheld = `None of the ${storesAsked.length} stores asked holds ${address}; bytes that are not that label are never taken. `;
    }
  }
  if (bytes === null) {
    const from = asked.get("holo");
    if (from) {
      const ahead = early && from === asked.get("holo") ? await early : null;
      if (ahead && labelOf(new Uint8Array(ahead)) === address) bytes = new Uint8Array(ahead);
      else {
        const response = await fetch(new URL(from, location.href), { cache: "no-store" });
        if (!response.ok) refuse("app.fetch", `${from} answered ${response.status}`);
        bytes = new Uint8Array(await response.arrayBuffer());
        if (labelOf(bytes) !== address) refuse("app.altered", `the bytes at ${from} are ${labelOf(bytes)}, not the app this page was opened for`);
      }
      seenThere = from === asked.get("holo");
    } else {
      // No address to fetch from: the person gives the file. How the bytes arrive changes nothing about
      // whether they are taken: the label in the link decides, and other bytes are refused, as for a fetch.
      say("verdict", `${unheld}Waiting for the app's file.`);
      if (handed !== null && labelOf(handed) === address) { bytes = handed; handed = null; } else bytes = await chosenFile(address);
    }
    if (h.store.writable !== false) await h.store.putBlob(bytes);
  }
  // The app as published is judged by its verdict; it is not proved again to be shown (that costs the kernel).
  mark("holo");
  const opened = await h.open(bytes, { prove: false, receipt: true });
  state.verdict = opened.verdict;
  mark("verdict");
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
  runtimeSaid();
  if (opened.verdict !== "verified") {
    tell("error", { code: `holo.${opened.verdict}`, message: $("verdict").textContent, label: address });
    return;
  }
  const space = await h.app({ address });
  state.app = { address, id: space.id, name: opened.name, kind: opened.kind, stateful: opened.stateful };
  // A pulled bundle carries the app's model: it goes into the app's workspace, where Edit opens it, unless the person already has files there.
  if (pulled && pulled.files.size > 0 && (await space.workspace.readDirectory("").catch(() => [])).length === 0) await space.workspace.writeFiles([...pulled.files]);
  state.pulled = pulled ? { bundle: asked.get("bundle"), files: pulled.files.size } : null;
  say("identity", space.id);
  $("about").hidden = false;
  // The shell's check and build run the toolchain this release pins, loaded on first use; run hands a build to this
  // page's replace(), which judges it as it judges the IDE's.
  const toolchain = h.toolchain();
  terminalFor(space, { toolchain, replace: (holoBytes) => replace(holoBytes), download: saveFile });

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
    // The machine's console, for a page or a test that types at it: `listener(text)` is given what it prints.
    window.holospace.terminal = (listener) => machine.terminal(listener);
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
  // The running app: its own View (or its publisher's, adopted), sealed off from this page, with the network a web page has and its own store.
  const adopted = await adopting;
  // Draws the View again for a build that replaced the app: its own View, or its publisher's card, kept.
  let redraw = async () => {};
  let reload = async () => refuse("view.none", "this app has no View to mount");
  // The build that runs, by its κ, and what was judged of it: the published app until a build replaces it.
  let running = { label: address, app: opened };
  if (adopted) {
    state.adopted = adopted.adopted;
    say("run-state", `${$("run-state").textContent} Its interface is its publisher's own, from ${adopted.adopted.from}, sealed off like any View; every answer is the verified app's.`);
  }
  if (opened.view || adopted) {
    const view = $("view");
    const owner = await ownerOf(address, published, seenThere);
    const kept = appStore(owner);
    const local = await kept.entries("local").catch(() => ({}));
    // An app that names a machine is answered by it: a request is a command line (machine-app.mjs).
    serveIntents(view, answer);
    serveStore(view, kept);
    serveHeight(view);
    serveTheme(view);
    serveOpens(view, opensFromView);
    // The View's own exceptions, rejections and console errors, from that frame only, typed (view.mjs).
    serveViewErrors(view, (error) => tell("view-error", error), { errors: viewErrors });
    // The players and the catalogue reads a View cannot make from a frame with no origin: held and made here (player.mjs).
    servePlayer(view);
    serveCatalogue(view);
    // The visitor's Prism ID for the app: the host's when embedded, else this page's own frame's, once it has shown.
    const prism = embedded || (await framed, !!state.frame?.shown);
    // The app's name a request for details shows is the holospace's to say (a host may say its own), never the app's.
    if (prism) servePrism(view, await hostedName(owner), embedded ? (op, fields) => askHost(op, { ...fields, title: state.app?.name ?? "" }) : askOwnFrame);
    // The View says it has loaded by its first height (sent on its page's load, styles and images in), from that
    // frame only: the app is then shown, and the host is told.
    const drawn = (event) => {
      if (event.source !== view.contentWindow || !Number.isFinite(event.data?.holospaceHeight)) return;
      removeEventListener("message", drawn);
      state.shown = true;
      mark("view");
      report();
    };
    addEventListener("message", drawn);
    // The View's own page (view.html), under the View's policy alone: a srcdoc would take this page's policy too.
    mountView(view, viewDocument(adopted ?? viewFiles(opened.view), { local, prism, errors: viewErrors })).catch(() => {});
    redraw = async (app) => { if (adopted || app.view) await mountView(view, viewDocument(adopted ?? viewFiles(app.view), { local: await kept.entries("local").catch(() => local), prism, errors: viewErrors })).catch(() => {}); };
    // The View mounted again from the build that runs, as it was verified: a new page in the same frame (view.html,
    // which makes the View's sealed frame again). It settles once that page has loaded the View.
    reload = async () => {
      const shown = adopted ?? (running.app.view ? viewFiles(running.app.view) : null);
      if (shown === null) refuse("view.none", "the build that runs has no View to mount");
      const html = viewDocument(shown, { local: await kept.entries("local").catch(() => local), prism, errors: viewErrors });
      await mountView(view, html);
      return { label: running.label };
    };
    $("mount").hidden = false;
  } else {
    state.shown = true;
    report();
  }
  tell("ready", { label: address, name: opened.name ?? null });
  // A request the app refuses (out of time, out of memory, a trap) is said by name, not swallowed.
  window.holospace.ask = machine !== null ? answer : (request) => runner.step(request).catch((error) => { say("container", `The app did not answer: ${error?.code ?? "error"}. ${error?.message ?? ""}`); throw error; });

  /**
   * Interface 7. The holospace judges the bytes itself: the launch verdict, then the proof record,
   * re-proved by Lean's kernel here (open() with the library's reprove). No page's word stands in for
   * that. Only a build that verifies and is proved here replaces the running app; it runs in a container
   * of its own, an app's session is carried over by giving it every earlier request, and the old build
   * is ended. The kernel is opened on the first build to judge (lean-kernel/, held to its pins).
   * One replacement at a time, as the library's builds() takes them: an IDE's builds can arrive faster than one is
   * judged, and the first to start a container must have started it before the next asks for one.
   */
  let replacing = Promise.resolve();
  function replace(holoBytes) {
    const turn = replacing.then(() => replaceNow(holoBytes));
    replacing = turn.catch(() => {});
    return turn;
  }
  async function replaceNow(holoBytes) {
    const copy = new Uint8Array(holoBytes); // a copy made here: the bytes may be another page's
    const label = labelOf(copy);
    const from = running.label;
    let judgedApp;
    try { judgedApp = await h.open(copy); } catch (error) {
      tell("error", { code: error?.code ?? "replace.failed", message: String(error?.message ?? error), label });
      throw error;
    }
    const judged = { sealed: judgedApp.facts.seal === "intact" && judgedApp.facts.members === "match", vectors: judgedApp.replay ? { passed: judgedApp.replay.passed, total: judgedApp.replay.total } : null, reproved: judgedApp.reproved, sources: null };
    let result;
    if (judgedApp.verdict !== "verified") result = { replaced: false, reason: `holo.${judgedApp.verdict}`, judged };
    else if (judgedApp.proved !== true) result = { replaced: false, reason: judgedApp.reproved ? "proof.refused" : "proof.unjudged", judged, ...(judgedApp.reproved?.reason ? { why: judgedApp.reproved.reason } : {}) };
    else if (!container) {
      // A holo older than v5 ran in this page, not as a container (above). A build that verifies and is proved here
      // is a holo a container takes, so it starts as this app's first container and answers from now on, as a
      // project's first build does (the library's builds()). The page's runner saved no steps, so an app that keeps
      // a session starts afresh, and says so.
      try {
        container = await h.contain({ bytes: copy, opened: judgedApp, space: space.space });
        runner = container;
        state.container = { id: container.id, limits: container.limits, recovered: false, lost: null, started: "replace" };
        const keep = () => { container.flush().catch(() => {}); };
        document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") keep(); });
        addEventListener("pagehide", keep);
        await redraw(judgedApp);
        const reset = opened.stateful ? "it ran in this page before, so no earlier steps were saved to carry over" : null;
        result = { replaced: true, started: true, label: container.label, carried: 0, judged, ...(reset ? { reason: "state.reset", why: reset } : {}) };
        running = { label: container.label, app: judgedApp };
        say("run-state", "It runs as a container: its own worker, held to the holospace's limits.");
        say("container", `Replaced by the build ${container.label.slice(0, 19)}…, proved here; it now runs as a container${reset ? `, and ${reset}` : ""}.`);
      } catch (error) { result = { replaced: false, reason: error?.code ?? "replace.failed", judged, why: String(error?.message ?? error) }; }
    } else {
      try {
        const swapped = await container.replace(copy, judgedApp);
        await redraw(judgedApp);
        result = { replaced: true, label: swapped.label, carried: swapped.carried, judged, ...(swapped.reset ? { reason: "state.reset", why: swapped.reset } : {}) };
        running = { label: swapped.label, app: judgedApp };
        say("container", swapped.reset ? `Replaced by the build ${swapped.label.slice(0, 19)}…, proved here. ${swapped.reset}.` : `Replaced by the build ${swapped.label.slice(0, 19)}…, proved here${swapped.carried ? `, its session carried over ${swapped.carried} steps` : ""}.`);
      } catch (error) { result = { replaced: false, reason: error?.code ?? "replace.failed", judged, why: String(error?.message ?? error) }; }
    }
    state.replaced.push(result);
    // The frame names the build that runs now: its address, its name and its own examples, as it named the first.
    if (result.replaced) {
      frame.setAttribute("fingerprint", result.label.slice("blake3:".length));
      if (judgedApp.name) frame.setAttribute("name", judgedApp.name);
      if (judgedApp.replay) frame.setAttribute("examples", `${judgedApp.replay.passed}/${judgedApp.replay.total}`);
    }
    // Told once the answer is there: one event for the one decision.
    if (result.replaced) tell("replace", { from, to: result.label, carried: result.carried });
    else if (/^(holo|proof)\./.test(result.reason)) tell("kept", { label, reason: result.reason, ...(result.why ? { why: result.why } : {}) });
    else tell("error", { code: result.reason, message: result.why ?? result.reason, label });
    return result;
  }

  // For a test or a person at the console: the same call the IDE is handed.
  window.holospace.replace = replace;
  // The View mounted again from the build that runs. An embedded holospace's host asks it with
  // { holospaceHostReload: true }, heard from the framing window only.
  window.holospace.reload = () => reload();
  if (embedded) addEventListener("message", (event) => {
    if (event.source === window.parent && event.data?.holospaceHostReload === true) reload().catch((error) => tell("error", { code: error?.code ?? "view.reload", message: String(error?.message ?? error) }));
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
  // The host's bar may have been told before the IDE was chosen: tell it again, now that it is known.
  report();
  const edit = $("edit");
  edit.hidden = chosen === null;
  // Loaded once: asked for again while it loads (warmed, then shown), the same load is awaited. `show: false` boots it
  // out of sight (ide-warm), so the press that shows it is instant.
  let loading = null;
  let stopIde = null;
  window.holospace.edit = async ({ show = true } = {}) => {
    loading ??= load().finally(() => { if (!state.ide?.label) loading = null; });
    await loading;
    if (state.ide?.label) document.documentElement.classList.add(show ? "ide-open" : "ide-warm");
    report();
    return state.ide;
  };
  const load = async () => {
    edit.disabled = true;
    try {
      say("ide-state", "Opening the IDE…");
      $("ide-state").dataset.state = "wait";
      // The app's source, for an app whose holo carries none: read once from the repository it is published
      // from, into its workspace, where the IDE opens it. Files the person already has there are kept.
      // Served on this machine for editing (dev.mjs): the project on disk is the app's source, read again each time
      // the IDE opens, so the IDE shows the files as they are now; its writes go back to the disk.
      const dev = devMode(asked);
      if (dev && state.app) {
        say("ide-state", "Reading the project from disk…");
        const project = await readProject();
        await space.workspace.writeFiles([...project.files]);
        if (project.entry !== null) await space.storage.writeFile("/prism-ide/project.json", new TextEncoder().encode(JSON.stringify({ entry: project.entry, files: [...project.files.keys()].sort() })));
        state.source = { disk: true, files: project.files.size, entry: project.entry };
      } else if (!asked.has("new") && published && state.app && (await space.workspace.readDirectory("").catch(() => [])).length === 0) {
        say("ide-state", "Reading the app's source…");
        try {
          const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
          const found = await sourceOf(published, { sha256 });
          await space.workspace.writeFiles([...found.files]);
          await space.storage.writeFile("/prism-ide/project.json", new TextEncoder().encode(JSON.stringify({ entry: found.entry, files: [...found.files.keys()].sort() })));
          state.source = { repository: found.repository, commit: found.commit, files: found.files.size, entry: found.entry };
        } catch (error) {
          state.source = { error: String(error?.message ?? error) };
        }
      }
      // Prism IDE behind a wall (holospace-ide/1, A1). It is framed from its own published site, by the label this page
      // pins, whose service worker serves each of its files only as the bytes that label's listing names. The browser
      // keeps it out of this page, its storage, its caches and its service worker; what it needs from this holospace
      // crosses one channel, and each call is answered only when the kernel's IDE boundary (HK-09) and the capability
      // gate allow it (ide-bridge.mjs). An IDE served from this page's own origin would share its trust, so it is not
      // opened at all.
      const ideOrigin = new URL(chosen.source).origin;
      if (ideOrigin === location.origin) refuse("ide.shared", `the IDE at ${chosen.source} is served from this page's own origin, so it would share its trust; it is not opened`);
      const entry = new URL(`b/${chosen.label.slice("blake3:".length)}/edit/ide/index.html#host=${IDE_PROTOCOL}`, chosen.source).href;
      const frame = $("ide");
      // A build the IDE opens to try is run here, for the IDE, under the holospace's own judgement; the IDE holds only a number.
      // The app this holospace runs is not started again for the IDE: asked for by its own bytes, it is the one the IDE is given (ide-bridge.mjs).
      const build = builds({ replace: (holoBytes) => replace(holoBytes), open: (holoBytes) => h.open(holoBytes), run: (judged) => h.run(judged), labelOf, view: viewFiles, running: () => running, ask: (request) => answer(request) });
      state.ideBuilds = () => build.tried();
      stopIde?.();
      stopIde = serveIde({
        frame, ideOrigin, kernels: h.kernels, build,
        space: { workspace: live(dev ? mirroredWorkspace(space.workspace) : space.workspace), storage: space.storage },
        connect: { space: { id: space.id, address }, app: { address, name: opened.name, from: published, holo: bytes }, limits: container ? container.limits : null, store: { writable: h.store.writable } },
        onWritable: (listener) => h.store.onWritable(listener),
        // The editor's terminal panel is this holospace's shell: the same shell, toolchain and files as the holospace's own
        // terminal, drawn by the editor (ide-bridge.mjs). The session's code is loaded when a terminal is first opened.
        terminal: (out) => (state.ideTerminals = terminals({
          shell: () => space.shell({ toolchain, replace: (holoBytes) => replace(holoBytes), download: saveFile }),
          session: async (term, shell) => (await import(/* @vite-ignore */ new URL("./terminal-session.mjs", import.meta.url).href)).shellSession(term, shell),
          out,
        })),
        onShows: (shows) => { document.documentElement.classList.toggle("ide-previews", shows.includes("preview")); document.documentElement.classList.toggle("ide-terminals", shows.includes("terminal")); },
        // An editor that says when it has drawn is believed; one that does not is taken to have drawn a little after
        // its Explorer first lists a folder (live, below).
        onDrawn: () => { state.ideDrawn = Math.round(performance.now() - opening); document.documentElement.classList.add("ide-live", "ide-said-drawn"); },
        // On this machine, the project on disk may be edited outside the IDE: each change the server serves is read
        // into the workspace, and the IDE is told which files changed.
        onChanged: dev ? (listener) => followDisk(space.workspace, listener) : null,
      });
      opening = performance.now();
      frame.src = entry;
      $("ide-mount").hidden = false;
      state.ide = { label: chosen.label, entry, origin: ideOrigin, walled: true };
      runtimeSaid();
      say("ide-state", `The IDE ${chosen.label.slice(0, 19)}… is open on this app, from ${ideOrigin}, walled off from this page: it reaches this app's files, builds and its own settings only, as the holospace's kernel allows.`);
      $("ide-state").dataset.state = "good";
    } catch (error) {
      state.ide = { error: error?.code ?? "ide.failed", message: String(error?.message ?? error) };
      say("ide-state", `The IDE was not opened: ${state.ide.message}`);
      $("ide-state").dataset.state = "bad";
    } finally { edit.disabled = false; }
    return state.ide;
  };
  edit.addEventListener("click", () => { window.holospace.edit(); });
  // `&edit` in the link: the page opens with the IDE shown (`prism-code edit`).
  if (chosen !== null && asked.has("edit")) window.holospace.edit();
  // The frame's IDE control opens the same IDE, here, in this app's holospace.
  if (chosen !== null) {
    frame.setAttribute("ide", "here");
    // Pressed again while the IDE is open, it goes back to the app; the IDE stays loaded, so the next press is instant.
    const toggleIde = async () => {
      const root = document.documentElement;
      if (root.classList.contains("ide-open")) root.classList.remove("ide-open");
      else if (state.ide?.label) root.classList.add("ide-open");
      else await window.holospace.edit();
      report();
    };
    frame.addEventListener("prism-ide", toggleIde);
    // Embedded, the frame's bar is not drawn and the host's bar has the IDE control: it asks { holospaceHostIde:
    // "toggle" }, heard from the framing window only, and is told the IDE's state by the next report.
    if (embedded) addEventListener("message", (event) => {
      if (event.source !== window.parent) return;
      if (event.data?.holospaceHostIde === "toggle") toggleIde();
      // The host's IDE control reached for (or an IDE used earlier on this visit): it boots now, out of sight.
      if (event.data?.holospaceHostIde === "warm") window.holospace.edit({ show: false });
    });
    split();
  }
  report();
}

/**
 * The Terminal control: a Prism shell (prism-shell.mjs) on this app's workspace, in an xterm, opened when the control is
 * first used. Its code and xterm are loaded then, by an address computed here, so neither is in this page's bundle or
 * its first visit's bytes (terminal.mjs). Every command is the command kernel's to dispatch, and every program it runs
 * is a process whose events the process kernel decides (holospace.mjs: commands, spawn, shell). The control shows and
 * hides it; window.holospace.terminal opens it and reads it.
 */
/** Hands bytes over as a file the person saves (the shell's share, when there is no store they chose to write to). */
function saveFile(name, bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}

function terminalFor(space, { toolchain = null, replace = null, download = null } = {}) {
  const control = $("terminal-open");
  const panel = $("terminal");
  control.hidden = false;
  let made = null; // { module, term }
  let session = null;
  let status = null; // { version, openMs, shell } once open, or { error, message }
  const show = (on) => {
    panel.hidden = !on;
    control.setAttribute("aria-expanded", String(on));
    document.documentElement.classList.toggle("terminal-on", on);
  };
  const open = async () => {
    show(true);
    if (made === null) {
      const started = performance.now();
      try {
        const module = await import(/* @vite-ignore */ new URL("./terminal.mjs", import.meta.url).href);
        made = { module, term: await module.openTerminal($("terminal-screen"), { labelOf }) };
        status = { version: module.VERSION, openMs: Math.round(performance.now() - started), shell: null };
      } catch (error) {
        status = { error: error?.code ?? "terminal.failed", message: String(error?.message ?? error) };
        $("terminal-screen").textContent = `The terminal did not open: ${status.message}`;
        return status;
      }
    }
    if (session === null) {
      const shell = space.shell({ toolchain, replace, download });
      session = made.module.shellSession(made.term, shell);
      status.shell = shell;
      session.ended.then(() => { session = null; });
    }
    made.term.refit();
    made.term.focus();
    return status;
  };
  control.addEventListener("click", () => { if (panel.hidden) open(); else show(false); });
  window.holospace.terminal = Object.freeze({
    open,
    commands: space.commands,
    /** The app's workspace, where the shell works: for a test, or a person at the console. */
    workspace: space.workspace,
    /** The rows the terminal shows, as text. */
    screen: () => (made ? made.module.screenOf(made.term) : []),
    /** A keystroke, as the terminal sends one ("
" is Enter). */
    type: (text) => session?.type(text),
    /** Settles when no line is running. */
    idle: () => session?.idle() ?? Promise.resolve(),
    get shell() { return status?.shell ?? null; },
    get status() { return status; },
    /** How many processes (each a worker) are running now. */
    processes: () => liveProcesses(),
  });
}

/**
 * Who an app is, for its own store: the folder its holo is published from, as a web page's origin names its storage,
 * so each new build published there keeps the app's data, and nothing published anywhere else can read it. The folder
 * counts only once this page has seen these very bytes at that address (fetched there now, or remembered from a
 * visit that did); bytes this browser holds that were never seen there are checked there once, and an app with no
 * address, or whose address does not serve it, is named by its own label, so its store is its alone.
 */
async function ownerOf(address, published, seenThere) {
  if (published === null) return address;
  const folder = new URL("./", published).href;
  const SEEN = `holospace-seen:${address}`;
  let seen = [];
  try { seen = JSON.parse(localStorage.getItem(SEEN) ?? "[]"); } catch { seen = []; }
  if (!seenThere && !seen.includes(published)) {
    seenThere = await fetch(published, { cache: "no-store" }).then((r) => (r.ok ? r.arrayBuffer() : null)).then((b) => b !== null && labelOf(new Uint8Array(b)) === address).catch(() => false);
  }
  if (!seenThere && !seen.includes(published)) return address;
  if (!seen.includes(published)) try { localStorage.setItem(SEEN, JSON.stringify([...seen, published].slice(-8))); } catch { /* not remembered: checked again next time */ }
  return folder;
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

// When the editor's frame was given its address, for saying how long it took to draw (state.ideDrawn, ms).
let opening = 0;

/** A file provider that says, at its first call, that the editor has begun to ask for files. */
function live(provider) {
  return new Proxy(provider, { get(target, key) {
    const member = target[key];
    if (typeof member !== "function") return member;
    // The Explorer listing a folder is the editor drawing its window; the calls before it are the editor starting.
    return (...given) => { if (key === "readDirectory") setTimeout(() => document.documentElement.classList.add("ide-live"), 6000); return member.apply(target, given); };
  } });
}

/** The studio's own bars: what the status bar says of the app, its Terminal control, and the preview's reload. */
function studio() {
  const said = (text, how) => { $("studio-verdict").textContent = text; $("studio-verdict").dataset.state = how; };
  const judged = () => (state.error ? said("Could not open", "bad") : state.verdict === "verified" ? said("Verified", "good") : state.verdict ? said(`Not verified: ${state.verdict}`, "bad") : said("Starting…", "wait"));
  judged();
  $("preview-name").textContent = state.app?.name ? ` · ${state.app.name}` : "";
  window.holospace.on?.("ready", judged);
  window.holospace.on?.("error", judged);
  window.holospace.on?.("replace", () => { judged(); $("studio-said").textContent = `Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`; });
  window.holospace.on?.("kept", () => { $("studio-said").textContent = "Your last change did not pass, so the preview was kept"; });
  $("studio-terminal").addEventListener("click", () => $("terminal-open").click());
  $("preview-reload").addEventListener("click", () => window.holospace.reload?.());
}

/**
 * The kernel's start word (HK-16): what a holospace opens on, and what a choice made on the start page does. The
 * kernel is this release's pinned one, opened by the same fixed rule as for an app, before any app is opened.
 */
let starting = null;
async function startWord(askedFor, setting, choice) {
  starting ??= (async () => {
    const pinned = await (await fetch("./kernels/kernel.json", { cache: "no-cache" })).json();
    const kernels = await openKernels({ holoBytes: await kernelBytes(new URL(pinned.holo, location.href).href), pin: pinned.blake3, sha256: pinned.sha256, vectors: pinned.vectors });
    return kernels.start.decide;
  })();
  const answer = String(await (await starting)(`${askedFor} ${setting} ${choice}`));
  state.start = { asked: askedFor, setting, choice, answer };
  return answer;
}

/** The start page of a holospace with no app named. Each choice names an app in the link and opens it here. */
async function welcome() {
  const root = document.documentElement;
  const told = (text) => { $("welcome-said").textContent = text; };
  const go = async (set) => {
    for (const [key, value] of Object.entries(set)) asked.set(key, value);
    history.replaceState(null, "", `#${[...asked].map(([key, value]) => (value === "" ? key : `${key}=${encodeURIComponent(value)}`)).join("&")}`);
    root.classList.remove("welcome");
    $("welcome").hidden = true;
    state.welcome = false;
    document.getElementById("ide-warm")?.remove();
    await start();
  };
  const KEPT = "holospace-welcome";
  const project = async () => {
    told("Creating your project…");
    try {
      const response = await fetch(STARTER);
      if (!response.ok) throw new Error(`${STARTER} answered ${response.status}`);
      handed = new Uint8Array(await response.arrayBuffer());
      try { localStorage.setItem("holospace-recent", "1"); } catch { /* not remembered */ }
      await go({ app: labelOf(handed), holo: STARTER, edit: "", new: "" });
    } catch (error) { told(`The project could not be created: ${error?.message ?? error}`); }
  };
  // Open Link is the box at the top of the window, where an editor takes what to open.
  const link = () => { const box = $("welcome-name"); box.placeholder = box.dataset.hint; box.focus(); };
  // Each choice is put to the kernel, which says what it does; the page carries out only that.
  const askedFor = launcher ? "welcome" : "nothing";
  const setting = () => ($("welcome-show").checked ? "shown" : "hidden");
  const carry = { project, file: () => $("welcome-pick").click(), link };
  for (const control of document.querySelectorAll("#welcome [data-do]")) control.addEventListener("click", async () => {
    const answer = await startWord(askedFor, setting(), control.dataset.do).catch((error) => String(error?.code ?? error));
    if (carry[answer]) carry[answer](); else told(`Nothing was opened: the kernel answered ${answer}.`);
  });
  $("welcome-pick").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    handed = new Uint8Array(await file.arrayBuffer());
    await go({ app: labelOf(handed) });
  });
  $("welcome-open").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = $("welcome-name").value.trim();
    if (name === "") return told("Paste a link, or type owner/repository.");
    // A name or a link is the whole of the hash, as the address bar opens one: the page begins again with it.
    location.hash = name;
    location.reload();
  });
  // "Show welcome page on startup", kept in this browser: unticked, a holospace with nothing named goes straight to
  // a new project, and #welcome still shows this page.
  let shown = true;
  try { shown = localStorage.getItem(KEPT) !== "off"; } catch { /* shown */ }
  $("welcome-show").checked = shown;
  $("welcome-show").addEventListener("change", (event) => { try { localStorage.setItem(KEPT, event.target.checked ? "on" : "off"); } catch { /* not kept */ } });
  try { if (localStorage.getItem("holospace-recent")) $("wb-recent").replaceChildren(Object.assign(document.createElement("button"), { className: "link", type: "button", textContent: "My project", onclick: project })); } catch { /* none said */ }
  asked.delete("welcome");
  // What this holospace opens on is the kernel's to say: the start page, or a project at once.
  const opening = await startWord(askedFor, shown ? "shown" : "hidden", "none").catch((error) => String(error?.code ?? error));
  if (opening === "project") { project(); return; }
  if (opening !== "welcome") told(`The kernel answered ${opening}.`);
  root.classList.add("welcome");
  $("welcome").hidden = false;
  state.welcome = true;
  // While the start page is read, the editor this release pins is fetched out of sight, in a frame of its own site
  // that is told nothing and connected to nothing: its files are then held by the browser when a project is opened.
  fetch("./ide.json", { cache: "no-cache" }).then((response) => (response.ok ? response.json() : null)).then((pinned) => {
    if (!/^blake3:[0-9a-f]{64}$/.test(pinned?.label ?? "") || typeof pinned.source !== "string" || !state.welcome) return;
    const entry = new URL(`b/${pinned.label.slice(7)}/edit/ide/index.html#host=${IDE_PROTOCOL}`, new URL(pinned.source, location.href));
    if (entry.origin === location.origin) return;
    const warm = Object.assign(document.createElement("iframe"), { id: "ide-warm", hidden: true, title: "", src: entry.href });
    warm.setAttribute("sandbox", "allow-scripts allow-same-origin");
    warm.setAttribute("aria-hidden", "true");
    document.body.append(warm);
    state.ideWarmed = entry.origin;
  }).catch(() => {});
}

async function start() {
  try { await begin(); } catch (error) {
  state.error = error?.code ?? "space.failed";
  tell("error", { code: state.error, message: String(error?.message ?? error) });
  say("verdict", `Not opened: ${error?.message ?? error}`);
  frame.setAttribute("verdict-label", $("verdict").textContent);
  frame.setAttribute("verdict", "bad");
}
}
if (blank) await welcome(); else await start();
if (document.documentElement.classList.contains("studio")) studio();
await framed;
state.ready = true;

// The divider between the IDE and the app's preview: dragged, or moved 32 px at a time by the arrow keys; between
// 280 px and 70 percent of the window for the preview, and kept in this browser.
function split() {
  const bar = document.getElementById("split");
  // A page a cache served from an earlier release has no divider: the IDE then takes the window, as before.
  if (!bar) return;
  const root = document.documentElement;
  const KEPT = "holospace-preview-width";
  const set = (px) => {
    const width = Math.round(Math.min(Math.max(px, 280), innerWidth * 0.7));
    root.style.setProperty("--preview", `${width}px`);
    bar.setAttribute("aria-valuenow", String(width));
    try { localStorage.setItem(KEPT, String(width)); } catch { /* not kept */ }
  };
  try { const kept = Number(localStorage.getItem(KEPT)); if (kept > 0) root.style.setProperty("--preview", `${kept}px`); } catch { /* the default */ }
  bar.addEventListener("pointerdown", (event) => {
    bar.setPointerCapture(event.pointerId);
    bar.classList.add("moving");
    root.classList.add("splitting");
    const move = (e) => set(innerWidth - e.clientX);
    const stop = () => { bar.classList.remove("moving"); root.classList.remove("splitting"); bar.removeEventListener("pointermove", move); };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", stop, { once: true });
    bar.addEventListener("pointercancel", stop, { once: true });
  });
  bar.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: 32, ArrowRight: -32 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    set((Number.parseFloat(getComputedStyle(root).getPropertyValue("--preview")) || innerWidth * 0.42) + step);
  });
}

// What this app runs in, said at the foot of the shield's panel: this holospace's release (precache.json), the kernel it
// pins (kernels/kernel.json) and the IDE it opens (state.ide), each by its label. Read from this page's own files, so
// what is said is what runs; a part that is not there is left out, and nothing is decided by it.
async function runtimeSaid() {
  // precache.json is past the browser's own cache (GitHub Pages keeps it ten minutes), so the release said is the one
  // the site serves, which is the one the worker keeps; kernel.json is a file of the release, so it is that release's.
  const member = (path, name) => fetch(path, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((j) => (typeof j?.[name] === "string" ? j[name] : null)).catch(() => null);
  const short = (label) => `${label.slice(0, 19)}…`;
  const [release, kernel] = await Promise.all([member("./precache.json", "version"), member("./kernels/kernel.json", "blake3")]);
  const ide = state.ide?.label ?? null;
  const parts = [release && `release ${release}`, kernel && `kernel ${short(kernel)}`, ide && `IDE ${short(ide)}`].filter(Boolean);
  if (parts.length) frame.setAttribute("runtime", `Holospace ${parts.join(", ")}`);
}
