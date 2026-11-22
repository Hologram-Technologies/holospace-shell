// Holospace as a library: what another page, Prism IDE first, imports to stand on this runtime.
//
//   import { openHolospace } from "https://hologram-technologies.github.io/holospace-shell/holospace.mjs";
//   const holospace = await openHolospace();
//
// It is the same code the shell's own page runs, behind one door, and it decides nothing itself: every
// answer comes from the Holospace kernel, a proved Prism app this release pins by SHA-256. It gives the
// interfaces the build, the IDE and the shell agreed on:
//
//   Files         holospace.workspace(name)            a workspace kept in the store, as a file system provider
//                 holospace.workspace(name, { space }) the same for a holospace: the gate is asked on every request
//                 holospace.workbench(provider)        that provider in the shape the IDE's workbench mounts
//   Open and run  holospace.open(bytes)                the launch verdict and, only when verified, dispatch, view or a session
//                 holospace.run(opened)                a runner: one request in, its answers out, sessions kept by a journal
//   Store         holospace.store                      putBlob, getBlob, putObject, getObject, tags; κ-labels are BLAKE3
//                 holospace.storage(space)             a holospace's own storage: read and written with no grant
//   Permission    holospace.permission(line)           one request line to the gate kernel, one word back
//
// The page that imports this owns the storage: the store is the importing origin's, not this site's.
// Proved: the kernel's rules. Tested, not proved: that this code does what an answer says.
import { openKernels, sha256 } from "./kernel.mjs";
import { buildOf, fetchByName, kindOf, nameOf, openApp } from "./open.mjs";
import { ARCHITECTURES, createHost, identityOf, ownStorageOf } from "./host.mjs";
import { bestBacking, labelOf, memoryBacking, openStore } from "./store.mjs";
import { STEPS_MAXIMUM, asBytes, asText, roomIn, sessionAt, stepOf } from "./session.mjs";
import { FILE_RESOURCE, changesBetween, checkPath, gatedProvider, snapshotOf, walk, workspaceProvider } from "./workspace.mjs";
import { storeFolder } from "./workspace-store.mjs";
import { workbenchProvider } from "./workbench.mjs";
import { viewDocument, viewFiles, serveIntents, VIEW_POLICY } from "./view.mjs";

export {
  ARCHITECTURES, FILE_RESOURCE, STEPS_MAXIMUM, VIEW_POLICY,
  asBytes, asText, buildOf, changesBetween, checkPath, createHost, fetchByName, gatedProvider, identityOf, kindOf, labelOf, memoryBacking, nameOf,
  openApp, openKernels, openStore, ownStorageOf, serveIntents, sessionAt, snapshotOf, stepOf, storeFolder, viewDocument, viewFiles, walk,
  workbenchProvider, workspaceProvider,
};

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const HERE = new URL("./", import.meta.url);

/** The gate's fields, in the order its request line takes them, each with the words it admits. */
export const PERMISSION_FIELDS = Object.freeze({
  resource: ["show", "read", "write", "network", "secrets", "exec"],
  declared: ["no", "yes"],
  denied: ["no", "yes"],
  trusted: ["no", "yes"],
  inscope: ["no", "yes"],
  granted: ["no", "yes"],
  route: ["tab", "extension", "node"],
  own: ["no", "yes"],
});

/** A request line for the gate from named fields. A field left out or misspelt is refused here, not guessed. */
export function permissionLine(fields) {
  return Object.entries(PERMISSION_FIELDS).map(([name, words]) => {
    const word = typeof fields?.[name] === "boolean" ? (fields[name] ? "yes" : "no") : fields?.[name];
    if (!words.includes(word)) refuse("permission.field", `${name} is ${JSON.stringify(fields?.[name])}; it is one of ${words.join(", ")}`);
    return word;
  }).join(" ");
}

/**
 * Open the runtime.
 *   base        where this release is published; the kernel holo and its pin are read from there
 *   fetchBytes  how bytes are fetched (url -> Uint8Array); the default is fetch
 *   backing     where the store keeps its bytes; the default is the best the browser has
 *   grants      { granted(id, resource, target), denied(id, resource, target) } for the gate; default: nothing granted
 * The kernel is opened by its fixed rule: its bytes are the pinned ones, verify as a holo and pass their own vectors.
 */
export async function openHolospace({ base = HERE, fetchBytes, backing, grants } = {}) {
  const at = (path) => new URL(path, base).href;
  const get = fetchBytes ?? (async (url) => {
    const response = await fetch(url);
    if (!response.ok) refuse("load.fetch", `${url} answered ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  });
  const pinned = JSON.parse(new TextDecoder().decode(await get(at("./kernels/kernel.json"))));
  const kernels = await openKernels({ holoBytes: await get(at(`./${pinned.holo}`)), pin: pinned.sha256 });
  const store = openStore(backing ?? (await bestBacking()), kernels);
  const host = createHost(kernels, { store, grants: grants ?? { granted: () => false, denied: () => false } });
  const form = { asBytes, asText };

  /** The launch verdict for a holo's bytes. `dispatch`, `view` and `open` are there only when it is "verified". */
  const open = (bytes) => openApp(bytes, kernels);

  /**
   * A runner for an opened, verified app: step(request) takes text (or "hex:…") and returns the answers,
   * one for an app that answers each request alone, zero or more for a session. A session's steps are
   * kept in `journal`, which is plain data: give it back to continue after a reload.
   */
  function run(opened, { journal = [] } = {}) {
    if (opened?.verdict !== "verified" || (!opened.dispatch && !opened.open)) refuse("shell.not-verified", "only a verified app runs");
    const kept = [...journal];
    let session = null;
    return Object.freeze({
      stateful: opened.stateful,
      journal: () => [...kept],
      async step(request) {
        if (!opened.open) return [asText(await opened.dispatch(asBytes(request)))];
        roomIn(kept);
        session ??= await sessionAt(opened.open, kept, form);
        const entry = await stepOf(session, request, form);
        kept.push(entry);
        if (entry.error !== undefined) refuse(entry.error, "the step failed, which ended the session");
        return entry.answers;
      },
      close() { if (session) session.close(); session = null; },
    });
  }

  return Object.freeze({
    kernel: Object.freeze({ address: kernels.address, fingerprint: kernels.fingerprint, vectors: kernels.vectors, commit: pinned.commit ?? null, repository: pinned.repository ?? null }),
    kernels, store, host, open, run,
    /**
     * A workspace kept in the store, by name, as a file system provider. `label()` names its current version.
     * With `space`, a holospace of this host (an extension, an app), every request first asks the gate
     * kernel for "read" or "write" on `workspace/<name>/<path>`, with that holospace's declared
     * capabilities, scopes, trust and the user's grants; anything but "allow" is refused as fs.denied.
     * Without one the caller is the page itself, which owns the store, and nothing is asked.
     */
    workspace(name, { space = null } = {}) {
      const folder = storeFolder(store, name);
      const files = workspaceProvider(folder);
      const provider = space === null ? files : gatedProvider(files, (resource, path) => host.gate(space, resource, `workspace/${name}/${path}`));
      return Object.assign(Object.create(null), provider, { label: folder.label });
    },
    /**
     * A holospace's own storage: a folder kept in the store under its identity, behind the gate. The
     * kernel allows a holospace to read and write there with no grant, when it declares read and write
     * and the user has not refused it; nothing else of the store is reached through it.
     */
    storage(space) {
      const prefix = ownStorageOf(space);
      const folder = storeFolder(store, `own-${prefix.slice(4, 62)}`);
      return Object.assign(Object.create(null), gatedProvider(workspaceProvider(folder), (resource, path) => host.gate(space, resource, `${prefix}${path}`)), { label: folder.label });
    },
    /** Any provider behind the gate, for a holospace: `target(path)` is what the gate's scope is matched against. */
    gated: (provider, space, target = (path) => path) => gatedProvider(provider, (resource, path) => host.gate(space, resource, target(path))),
    /**
     * A provider in the shape the IDE's workbench mounts with registerFileSystemOverlay. While the
     * workbench watches, changes made behind it are found by comparing the folder, and announced.
     */
    workbench: (provider, options) => workbenchProvider(provider, { digest: labelOf, ...options }),
    /** One request line to the gate kernel: allow, relayed, ask, deny, or invalid for a line it does not admit. */
    permission: (line) => kernels.capabilityGate.decide(typeof line === "string" ? line : permissionLine(line)),
    /** Fetch bytes by `blake3:` or `sha256:` name from sources; admission decides what happens to each response. */
    fetchByName: (name, sources, { stage = "import" } = {}) => fetchByName(name, sources, kernels, { stage, fetchBytes: get }),
    sha256,
  });
}
