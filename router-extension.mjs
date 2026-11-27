// The holospaces router extension's content role, from a page: a CORS-free fetch of a URL the page itself
// may not fetch (Hologram's spaces/holospaces-browser/extension, port "holospaces-content"). Only a page the
// extension lists in its externally_connectable can reach it, and only when the visitor installed it.
//
// routerFetch(extensionId, url) resolves to { status, body } (body a Uint8Array), or null when there is no
// extension to ask or the fetch failed.

let port = null;
let next = 0;
const pending = new Map();

function channel(extensionId) {
  if (port) return port;
  if (!extensionId || typeof chrome === "undefined" || !chrome.runtime?.connect) return null;
  try {
    port = chrome.runtime.connect(extensionId, { name: "holospaces-content" });
  } catch {
    return null;
  }
  port.onMessage.addListener((m) => {
    const p = pending.get(m.id);
    if (!p) return;
    if (m.type === "head") p.status = m.status;
    else if (m.type === "chunk") p.chunks.push(Uint8Array.from(m.bytes));
    else if (m.type === "end") {
      pending.delete(m.id);
      const body = new Uint8Array(p.chunks.reduce((n, c) => n + c.length, 0));
      let o = 0;
      for (const c of p.chunks) { body.set(c, o); o += c.length; }
      p.resolve({ status: p.status, body });
    } else if (m.type === "error") {
      pending.delete(m.id);
      p.resolve(null);
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    for (const [, p] of pending) p.resolve(null);
    pending.clear();
  });
  return port;
}

export function routerFetch(extensionId, url, headers = {}) {
  const to = channel(extensionId);
  if (!to) return Promise.resolve(null);
  const id = ++next;
  return new Promise((resolve) => {
    pending.set(id, { chunks: [], status: 0, resolve });
    try {
      to.postMessage({ type: "fetch", id, url, headers });
    } catch {
      pending.delete(id);
      resolve(null);
    }
  });
}
