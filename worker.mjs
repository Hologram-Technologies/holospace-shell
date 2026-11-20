// The shell's worker: the kernels and every guest live here. Only facts,
// verdicts and answers cross to the page; no guest bytes are trusted from it.
import { openKernels } from "./kernel.mjs";
import { openApp, fetchByName, nameOf } from "./open.mjs";
import { ARCHITECTURES, createHost } from "./host.mjs";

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
  const cache = globalThis.caches ? await caches.open(KEPT).catch(() => null) : null;
  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    response = cache ? await cache.match(url) : undefined;
    if (!response) refuse("load.fetch", `${url} could not be reached and was not kept`);
    return new Uint8Array(await response.arrayBuffer());
  }
  if (!response.ok) refuse("load.fetch", `${url} answered ${response.status}`);
  if (cache) await cache.put(url, response.clone()).catch(() => {});
  return new Uint8Array(await response.arrayBuffer());
};
const json = async (url) => JSON.parse(dec.decode(await bytesOf(url)));

// A View's files as text, for the page to assemble. Files that are not UTF-8 text are left out.
function viewText(view) {
  if (!view || typeof view.entry !== "string" || !(view.files instanceof Map)) return null;
  const files = {};
  for (const [name, bytes] of view.files) {
    try { files[name] = new TextDecoder("utf-8", { fatal: true }).decode(bytes?.content ?? bytes); } catch { /* not text */ }
  }
  return { entry: view.entry, files };
}

let kernels = null;
let app = null;
// Each verified app runs in a holospace: an identity from the app and an architecture, a life the
// lifecycle kernel decides, and a journal kept under that identity. State is in memory for now.
let host = null;
let space = null;
let appName = null;
const spaceState = () => (space ? { id: space.id, arch: space.arch, ...space.life.state, journal: host.journalOf(space).length } : null);
const ready = (async () => {
  const pinned = await json("./kernels/kernel.json");
  kernels = await openKernels({ holoBytes: await bytesOf(`./${pinned.holo}`), pin: pinned.sha256 });
  host = createHost(kernels);
})();

async function open(data) {
  app = null;
  space = null;
  // "name source source…" opens by name through admission; a bare URL is fetched as it is.
  let bytes = data.bytes;
  let admitted = null;
  if (!bytes) {
    const [first, ...sources] = data.url.split(/\s+/);
    if (/^(blake3|sha256):/.test(first)) {
      admitted = await fetchByName(first, sources, kernels, { stage: "import", fetchBytes: bytesOf });
      bytes = admitted.bytes;
    } else {
      bytes = await bytesOf(first);
    }
  }
  const opened = await openApp(bytes, kernels);
  app = opened.dispatch ? opened : null;
  if (app) {
    // The same app and architecture always name the same holospace; a fresh one is started.
    appName = await nameOf(bytes, "blake3");
    space = host.provision({ app: appName }, ARCHITECTURES.includes(data.arch) ? data.arch : ARCHITECTURES[0]);
    if (space.life.state.phase === "provisioned") await host.lifecycle(space, "start");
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
    attestations: opened.attestations,
    error: opened.error,
    example: app && app.vectors[0] ? dec.decode(app.vectors[0].request) : null,
    view: app ? viewText(app.view) : null,
    holospace: spaceState(),
    admitted: admitted && { key: admitted.key, checked: admitted.checked, trail: admitted.trail },
  };
}

self.onmessage = async ({ data }) => {
  const { id, kind } = data;
  try {
    await ready;
    let value;
    if (kind === "kernels") {
      const { address, fingerprint, vectors, ...rest } = kernels;
      value = { address, fingerprint, vectors, kernels: Object.fromEntries(Object.entries(rest).map(([key, k]) => [key, { name: k.name, source: k.source }])) };
    } else if (kind === "decide") {
      if (!kernels[data.kernel]?.decide) refuse("shell.kernel", `no kernel named ${data.kernel}`);
      value = await kernels[data.kernel].decide(data.line);
    } else if (kind === "open") {
      value = await open(data);
    } else if (kind === "dispatch") {
      if (!app) refuse("shell.not-verified", "no verified app is open");
      // An app answers only while its holospace is running; each answer goes into the holospace's journal.
      if (space.life.state.phase !== "running") refuse("holospace.not-running", `the holospace is ${space.life.state.phase}`);
      value = dec.decode(await app.dispatch(enc.encode(data.request)));
      await host.record(space, { request: data.request, answer: value });
    } else if (kind === "lifecycle") {
      if (!space) refuse("shell.not-verified", "no holospace is open");
      value = { answer: await host.lifecycle(space, data.action), holospace: spaceState() };
    } else if (kind === "arch") {
      if (!app) refuse("shell.not-verified", "no verified app is open");
      space = host.provision({ app: appName }, ARCHITECTURES.includes(data.arch) ? data.arch : refuse("identity.arch", `${data.arch} is not an architecture`));
      if (space.life.state.phase === "provisioned") await host.lifecycle(space, "start");
      value = { holospace: spaceState() };
    } else if (kind === "holospace") {
      value = { holospace: spaceState(), journal: space ? host.journalOf(space) : [] };
    } else {
      refuse("shell.request", `unknown request ${kind}`);
    }
    self.postMessage({ id, ok: true, value });
  } catch (error) {
    self.postMessage({ id, ok: false, error: error?.message ?? String(error), code: error?.code });
  }
};
