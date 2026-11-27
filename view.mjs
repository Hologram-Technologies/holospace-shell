// Mounting a holo's View. A View is a small site carried inside the holo: an
// entry HTML file with its stylesheet and script. Its script asks the app one
// thing only: POST /_hologram/intent with {version, name, payload}, answered
// by {version, outputs: [text]}.
//
// The View is another publisher's code, so it never runs in the shell's
// origin. It is assembled into one document and placed in a sandboxed frame
// with an opaque origin (view.html makes it: mountView): no access to the shell's page, storage or caches. It
// runs as the app it is, as a web page runs: it may reach the network over
// https and wss, and it keeps its data in a store the holospace holds for this
// app alone (serveStore). Its requests to the app itself are answered by the
// shell, over postMessage, from the verified app. The frame allows scripts and
// forms and nothing else. Forms are allowed only so a View's own submit handler
// runs; the policy's form-action 'none' means no form is sent anywhere.

/**
 * The policy of a mounted View. Scripts are only those the View carries (inline, or data: modules the shell makes from
 * its module files, so `import { invoke } from './prism.js'` works) and blob: or WebAssembly code the View builds from
 * bytes it holds, such as modules it fetched and checked against their addresses: nothing runs that the holo did not
 * carry or the app did not check. Everything else a page reaches for, data, images, fonts and media, may come over
 * https and wss, as on the web.
 */
export const VIEW_POLICY = "default-src 'none'; script-src 'unsafe-inline' data: blob: 'wasm-unsafe-eval'; style-src 'unsafe-inline' blob:; img-src data: blob: https:; media-src data: blob: https:; font-src data: https:; connect-src https: wss:; worker-src blob:; form-action 'none'; base-uri 'none'";
export const INTENT = "application.invoke";

/**
 * A View's own errors, as its page tells them (SHIM, then serveViewErrors): an uncaught exception, an unhandled
 * rejection, and console.error. Each is { kind, message, stack?, path }: `path` is the View's entry file and the
 * hash its page shows, and every text is held to its limit, in characters.
 */
export const VIEW_ERROR_KINDS = Object.freeze(["uncaught-exception", "unhandled-rejection", "console-error"]);
export const VIEW_ERROR_LIMITS = Object.freeze({ message: 2048, stack: 8192, path: 1024 });
// Which of them are told: "all", "exceptions-only" (no console.error, as WebContainers' forwardPreviewErrors names
// it), or "none". `true` is all and `false` none.
const forwardOf = (option) => (option === "exceptions-only" ? "exceptions-only" : option === false || option === "none" ? "none" : "all");

// Runs first inside the frame. The intent request goes to the shell and comes back as a Response; every other
// request goes to the network as the policy allows. localStorage and sessionStorage are the app's own: the frame has
// no origin to keep them, so localStorage starts from what the holospace kept for this app (LOCAL, set by
// viewDocument) and every change is kept again there; sessionStorage lasts as long as the page. holospace.store keeps
// any value the browser can clone, a non-extractable CryptoKey too, in the same app's store.
const SHIM = `(() => {
  // The page's own errors, told to the shell before anything of the View runs: which ones ("all", "exceptions-only"
  // or "none") viewDocument sets here. Each is { holospaceViewError: { kind, message, stack, path } },
  // cut to its limit here; nothing else of the page is sent, and console.error still logs as it did.
  const forward = VIEW_FORWARD;
  if (forward !== "none") {
    const cut = (text, most) => { const s = String(text); return s.length > most ? s.slice(0, most) : s; };
    const textOf = (value) => {
      try {
        if (value instanceof Error) return value.name + ": " + value.message;
        if (typeof value === "string") return value;
        const json = JSON.stringify(value);
        return json === undefined ? String(value) : json;
      } catch { try { return String(value); } catch { return "[a value that cannot be written as text]"; } }
    };
    const stackOf = (value) => { try { return value instanceof Error && typeof value.stack === "string" && value.stack !== "" ? cut(value.stack, ${VIEW_ERROR_LIMITS.stack}) : undefined; } catch { return undefined; } };
    const tellError = (kind, message, stack) => {
      try { parent.postMessage({ holospaceViewError: { kind, message: cut(message, ${VIEW_ERROR_LIMITS.message}), ...(stack === undefined ? {} : { stack }), path: cut(VIEW_PATH + location.hash, ${VIEW_ERROR_LIMITS.path}) } }, "*"); } catch {}
    };
    addEventListener("error", (event) => tellError("uncaught-exception", event.error instanceof Error ? textOf(event.error) : textOf(event.message), stackOf(event.error)));
    addEventListener("unhandledrejection", (event) => tellError("unhandled-rejection", textOf(event.reason), stackOf(event.reason)));
    if (forward === "all") {
      const logged = console.error;
      console.error = function (...values) {
        tellError("console-error", values.map(textOf).join(" "), stackOf(values.find((value) => value instanceof Error)));
        return logged.apply(this, values);
      };
    }
  }
  const waiting = new Map();
  let next = 0;
  const network = globalThis.fetch.bind(globalThis);
  const stored = new Map();
  let asked = 0;
  const ask = (area, op, fields) => new Promise((ok, no) => {
    const id = ++asked;
    stored.set(id, (reply) => (reply.ok ? ok(reply.value) : no(Object.assign(new Error(reply.error), { code: reply.error }))));
    parent.postMessage({ holospaceStore: id, area, op, ...fields }, "*");
  });
  // A Storage as a page uses one: its methods, and its keys as its own properties (Object.keys, storage.name).
  const memory = (map, keep) => {
    const api = {
      get length() { return map.size; },
      key: (index) => [...map.keys()][index] ?? null,
      getItem: (key) => (map.has(String(key)) ? map.get(String(key)) : null),
      setItem: (key, value) => { map.set(String(key), String(value)); keep && keep("set", { key: String(key), value: String(value) }).catch(() => {}); },
      removeItem: (key) => { if (map.delete(String(key))) keep && keep("delete", { key: String(key) }).catch(() => {}); },
      clear: () => { map.clear(); keep && keep("clear", {}).catch(() => {}); },
    };
    return new Proxy(api, {
      get: (target, name) => (name in target ? target[name] : typeof name === "string" && map.has(name) ? map.get(name) : undefined),
      set: (target, name, value) => { if (typeof name !== "string" || name in target) return false; api.setItem(name, value); return true; },
      deleteProperty: (target, name) => { if (typeof name === "string") api.removeItem(name); return true; },
      has: (target, name) => name in target || map.has(String(name)),
      ownKeys: () => [...map.keys()],
      getOwnPropertyDescriptor: (target, name) => (typeof name === "string" && map.has(name) ? { value: map.get(name), enumerable: true, configurable: true, writable: true } : undefined),
    });
  };
  const own = (name, value) => { try { Object.defineProperty(globalThis, name, { value, configurable: true }); } catch {} };
  own("localStorage", memory(new Map(Object.entries(LOCAL)), (op, fields) => ask("local", op, fields)));
  own("sessionStorage", memory(new Map(), null));
  // The visitor's Prism ID, when this holospace has one to offer (PRISM, set by viewDocument): the app's own session
  // under it, data signed with that session's key, a session checked, the app's own workspace key, and the Prism ID panel. The key never
  // reaches the app; the app is named by the holospace, not by itself.
  const prismWaiting = new Map();
  let prismAsked = 0;
  const prismAsk = (op, fields) => new Promise((ok, no) => {
    const id = ++prismAsked;
    prismWaiting.set(id, (reply) => (reply.ok ? ok(reply.value) : no(Object.assign(new Error(reply.error), { code: reply.error }))));
    parent.postMessage({ holospacePrism: id, op, ...fields }, "*");
  });
  const prism = PRISM ? Object.freeze({
    session: () => prismAsk("session", {}),
    sign: (data) => prismAsk("sign", { data }),
    verify: (session, options) => prismAsk("verify", { session, options }),
    workspace: () => prismAsk("workspace", {}),
    details: (keys, why) => prismAsk("details", { keys, why }),
    panel: () => prismAsk("panel", {}),
  }) : undefined;
  globalThis.holospace = Object.freeze({ prism, store: Object.freeze({
    get: (key) => ask("store", "get", { key: String(key) }),
    set: (key, value) => ask("store", "set", { key: String(key), value }),
    delete: (key) => ask("store", "delete", { key: String(key) }),
    keys: (prefix = "") => ask("store", "keys", { prefix: String(prefix) }),
    entries: (prefix = "") => ask("store", "entries", { prefix: String(prefix) }),
    clear: () => ask("store", "clear", {}),
  }) });
  // Who may answer: the window that holds this frame, or one that holds that window. A message's source is the
  // window whose code sent it, and the code that answers may be a page above the parent: a holospace answers the
  // View its IDE previews, and the IDE's window is this frame's parent. A sibling or a frame of this one never is.
  const above = (source) => {
    for (let at = parent; ; at = at.parent) {
      if (source === at) return true;
      if (at === at.parent) return false;
    }
  };
  addEventListener("message", (event) => {
    if (!above(event.source) || typeof event.data !== "object" || event.data === null) return;
    if ("ok" in event.data && prismWaiting.has(event.data.holospacePrism)) {
      const done = prismWaiting.get(event.data.holospacePrism);
      prismWaiting.delete(event.data.holospacePrism);
      return done(event.data);
    }
    if ("ok" in event.data && stored.has(event.data.holospaceStore)) {
      const done = stored.get(event.data.holospaceStore);
      stored.delete(event.data.holospaceStore);
      return done(event.data);
    }
    if ("holospaceHttp" in event.data && !("url" in event.data)) return served.get(event.data.holospaceHttp)?.(event.data);
    const done = waiting.get(event.data.holospaceIntent);
    if (!done) return;
    waiting.delete(event.data.holospaceIntent);
    done(event.data);
  });
  // A served holospace's preview (HTTP, its path /~/<space κ>/, set by viewDocument): a request to the app's own server
  // goes to the shell, which puts it to the holospace's handler as a request from this holospace, and its response
  // streams back here. Its own server is a relative path, a path from its root, or any /~/ path (another holospace's
  // is refused there, not here). Anything with a scheme, or a Request object, goes to the network as before.
  const HTTP = HTTP_BASE;
  const served = new Map();
  let servedAsked = 0;
  const servedPath = (input) => {
    if (HTTP === null || !(typeof input === "string" || input instanceof URL)) return null;
    const raw = String(input);
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//")) return null;
    const at = new URL(raw.startsWith("/~/") ? raw : raw.startsWith("/") ? HTTP + raw.slice(1) : raw, "https://holospace.invalid" + HTTP);
    return at.pathname + at.search;
  };
  const bodyBytes = async (body) => {
    if (body === undefined || body === null) return null;
    if (typeof body === "string" || body instanceof URLSearchParams) return new TextEncoder().encode(String(body));
    if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
    if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
    return new TextEncoder().encode(String(body));
  };
  const askServed = async (path, init) => {
    const id = ++servedAsked;
    const body = await bodyBytes(init.body);
    return new Promise((resolve, reject) => {
      let controller = null;
      const stream = new ReadableStream({ start: (c) => { controller = c; }, cancel: () => { served.delete(id); parent.postMessage({ holospaceHttp: id, cancel: true }, "*"); } });
      served.set(id, (reply) => {
        if (reply.head) {
          const status = reply.head.status;
          const empty = [101, 103, 204, 205, 304].includes(status);
          resolve(new Response(empty ? null : stream, { status, headers: reply.head.headers }));
        } else if (reply.chunk) { try { controller.enqueue(new Uint8Array(reply.chunk)); } catch {} }
        else if (reply.end) { served.delete(id); try { controller.close(); } catch {} }
        else if (reply.error) {
          served.delete(id);
          const error = Object.assign(new TypeError("the holospace's server failed: " + reply.error), { code: reply.error });
          try { controller.error(error); } catch {}
          reject(error);
        }
      });
      parent.postMessage({ holospaceHttp: id, url: path, method: String(init.method ?? "GET").toUpperCase(), headers: [...new Headers(init.headers ?? {})], body }, "*");
    });
  };
  globalThis.fetch = (input, init = {}) => {
    const path = servedPath(input);
    if (path !== null) return askServed(path, init);
    const url = String(typeof input === "string" ? input : input && input.url);
    if (!/(^|\\/)_hologram\\/intent$/.test(url.split(/[?#]/)[0]) || String(init.method).toUpperCase() !== "POST") {
      return network(input, init);
    }
    return new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, (reply) => {
        const body = new TextEncoder().encode(JSON.stringify(reply.ok ? { version: 1, outputs: [reply.output] } : { version: 1, error: reply.error }));
        resolve(new Response(body, { status: reply.ok ? 200 : 400, headers: { "content-type": "application/json", "content-length": String(body.length) } }));
      });
      parent.postMessage({ holospaceIntent: id, body: typeof init.body === "string" ? init.body : "" }, "*");
    });
  };
  // The frame's theme. The page is asked for nothing: it is told { holospaceTheme: "light" | "dark" | "immersive" },
  // once it asks here and again on every change, and a page that takes it marks its own root with those words. The
  // shell is told which one the page shows, so a photo is let through only behind a page that drew itself for it.
  addEventListener("message", (event) => {
    if (!above(event.source) || typeof event.data !== "object" || event.data === null || typeof event.data.holospaceTheme !== "string") return;
    setTimeout(() => {
      const marks = document.documentElement.classList;
      parent.postMessage({ holospaceThemed: marks.contains("immersive") ? "immersive" : marks.contains("dark") ? "dark" : marks.contains("light") ? "light" : "" }, "*");
    }, 0);
  });
  parent.postMessage({ holospaceAsks: "theme" }, "*");
  // A link out of the page. The frame may open nothing itself (no pop-ups, no top-level navigation), so a click on an
  // https link the page did not handle asks the shell instead, { holospaceOpens: href }, and the shell decides.
  addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!link || event.defaultPrevented || event.button !== 0 || !/^https:\\/\\//.test(link.href)) return;
    event.preventDefault();
    parent.postMessage({ holospaceOpens: link.href }, "*");
  });
  // How tall the page is, so the frame can be as tall and the View never scrolls inside it. A number, nothing else.
  const tell = () => parent.postMessage({ holospaceHeight: Math.ceil(document.documentElement.scrollHeight) }, "*");
  addEventListener("load", () => { tell(); if (typeof ResizeObserver === "function") new ResizeObserver(tell).observe(document.documentElement); });
})();`;

// Images a View may carry, by the ending of the file's name. SVG is shown as an image, where it cannot run script.
export const IMAGE_TYPES = Object.freeze({ png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", ico: "image/x-icon" });
/** All of a View's files together may be this large; a larger View is refused, not trimmed. */
export const VIEW_MAXIMUM = 4 * 1024 * 1024;
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const base64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const strictText = new TextDecoder("utf-8", { fatal: true });

/**
 * A View's files in the form viewDocument takes: text files as text, and the images it carries as
 * data: URLs. A file that is neither is left out. `files` maps names to bytes.
 */
export function viewFiles(view) {
  if (!view || typeof view.entry !== "string" || !(view.files instanceof Map)) return null;
  const files = {};
  let total = 0;
  for (const [name, value] of view.files) {
    const bytes = value?.content ?? value;
    if (!(bytes instanceof Uint8Array)) continue;
    total += bytes.length;
    if (total > VIEW_MAXIMUM) refuse("view.size", `the View is larger than ${VIEW_MAXIMUM} bytes`);
    const type = IMAGE_TYPES[(/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? "").toLowerCase()];
    if (type !== undefined) { files[name] = { image: `data:${type};base64,${base64(bytes)}` }; continue; }
    try { files[name] = strictText.decode(bytes); } catch { /* neither text nor an image this shell shows */ }
  }
  return { entry: view.entry, files };
}

// A file name as a View writes it: "./logo.png" and "logo.png" are the same file; anything with a scheme,
// a query or a way out of the folder names nothing the View carries.
const localName = (reference) => {
  const name = String(reference ?? "").trim().replace(/^\.\//, "");
  return name === "" || /^[a-z][a-z0-9+.-]*:|^\/|[?#]|(^|\/)\.\.(\/|$)/i.test(name) ? null : name;
};

const escapeIn = (tag, text) => text.replace(new RegExp(`</(${tag})`, "gi"), "<\\/$1");
const attribute = (tagText, name) => (new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tagText) ?? []).slice(1).find((v) => v !== undefined) ?? null;

/**
 * One self-contained document for a View. `files` maps file names to text.
 * Stylesheets and scripts the entry names are inlined when the View carries
 * them; anything it names but does not carry is dropped, and the policy would
 * refuse it. `local` is what the app's localStorage held, `{ key: text }`, as its
 * holospace kept it. `errors` is which of the page's own errors it tells the shell ("all", "exceptions-only", "none";
 * serveViewErrors hears them); the policy and the frame are the same whichever. `http`, for a served holospace's
 * preview, is its path (/~/<space κ>/): the page's fetches of its own server go to the shell (serveHttp). Throws when
 * the entry is missing.
 */
export function viewDocument({ entry, files }, { local = {}, prism = false, errors = "all", http = null } = {}) {
  if (http !== null && !/^\/~\/blake3:[0-9a-f]{64}\/$/.test(http)) refuse("view.http", `${JSON.stringify(http)} is not a served holospace's path`);
  const get = (name) => (files instanceof Map ? files.get(name) : Object.hasOwn(files, name) ? files[name] : undefined);
  const imageOf = (reference) => { const name = localName(reference); const file = name === null ? undefined : get(name); return typeof file?.image === "string" ? file.image : null; };
  // In a stylesheet, url(…) of an image the View carries becomes that image; the policy refuses the rest.
  const withImages = (css) => css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, (whole, a, b, c) => { const image = imageOf(a ?? b ?? c); return image === null ? whole : `url("${image}")`; });
  let html = get(entry);
  if (typeof html !== "string") throw Object.assign(new Error(`the View has no ${entry}`), { code: "view.entry" });
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\bstylesheet\b/i.test(attribute(tag, "rel") ?? "")) return "";
    const sheet = get(localName(attribute(tag, "href")) ?? "");
    return typeof sheet === "string" ? `<style>${escapeIn("style", withImages(sheet))}</style>` : "";
  });
  html = html.replace(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, (whole, attributes, css) => (css.includes("data:image/") ? whole : `<style${attributes}>${withImages(css)}</style>`));
  // An <img> whose file the View carries shows it; one that names anything else keeps its name, which the policy refuses.
  html = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const image = imageOf(attribute(tag, "src"));
    return image === null ? tag : tag.replace(/\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `src="${image}"`);
  });
  // A module's imports of the View's own modules become data: modules made from the files the View carries, each
  // linked the same way, so `import { invoke } from './prism.js'` works in the one document. A name the View does
  // not carry, or an import that would loop, is left as written and fails, as the policy would make it.
  const linked = new Map();
  const link = (code, from, path = []) => code.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"'\n]+)\2/g, (whole, lead, quote, specifier) => {
    const name = localName(specifier.startsWith("./") || specifier.startsWith("../") ? new URL(specifier, `https://view/${from}`).pathname.slice(1) : specifier);
    if (name === null || !/\.m?js$/i.test(name) || path.includes(name) || typeof get(name) !== "string") return whole;
    if (!linked.has(name)) linked.set(name, `data:text/javascript;base64,${base64(new TextEncoder().encode(link(get(name), name, [...path, name])))}`);
    return `${lead}${quote}${linked.get(name)}${quote}`;
  });
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (whole, attributes, inline) => {
    const src = attribute(attributes, "src");
    const type = attribute(attributes, "type");
    const module = /^module$/i.test(type ?? "");
    // A classic script may import modules too, by import(): those the View carries are linked as a module's are.
    if (src === null) return `<script${attributes}>${link(inline, entry)}</script>`;
    const name = localName(src) ?? "";
    const code = get(name);
    if (typeof code !== "string") return "";
    return `<script${type ? ` type="${type}"` : ""}>${escapeIn("script", link(code, name, [name]))}</script>`;
  });
  // A View's own policy can only narrow ours: ours comes first and both apply.
  const kept = Object.fromEntries(Object.entries(local ?? {}).filter(([, value]) => typeof value === "string"));
  // Written as a script literal: every "<" escaped, so no kept text can end the script or open a comment in it.
  const literal = (value) => JSON.stringify(value).replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const shim = SHIM.replace("HTTP_BASE", () => literal(http)).replace("VIEW_FORWARD", () => literal(forwardOf(errors))).replace("VIEW_PATH", () => literal(String(entry)))
    .replace("PRISM ?", prism ? "true ?" : "false ?").replace("LOCAL", () => literal(kept));
  const head = `<meta http-equiv="Content-Security-Policy" content="${VIEW_POLICY}"><script>${shim}</script>`;
  return /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, (tag) => tag + head) : head + html;
}

/**
 * Where a shell page mounts a View: view.html, beside this module, in the page's frame (#view). A View is not made a
 * srcdoc of a shell page: a srcdoc takes the policy of the page that holds it as well as its own, and the shell's
 * policy runs no inline script, which every View is made of. view.html is a page of this origin under VIEW_POLICY
 * alone, so the service worker serves it with no network (a frame with an opaque origin never reaches the worker).
 * It makes the View's own frame, sandboxed without allow-same-origin (an opaque origin, as before), with the View as
 * its srcdoc, and passes messages between that frame and this page each way, so the View talks to the shell as it
 * did: the frame's window here is view.html's. Each mount is a new page, named by a random token in its query: what
 * it is handed goes to that page only.
 */
export const VIEW_PAGE = "view.html";
const mounts = new WeakMap();
const tokenOf = () => (typeof crypto.randomUUID === "function" ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join(""));

/**
 * Mount `html` (viewDocument's) in `frame`, a frame of a page of this origin. Resolves once the View has loaded in
 * its sandboxed frame; rejects when another mount or unmountView takes the frame first. `page` is view.html's address.
 */
export function mountView(frame, html, { page = new URL(VIEW_PAGE, import.meta.url) } = {}) {
  unmountView(frame, { blank: false });
  const token = tokenOf();
  const scope = windowOf(frame);
  return new Promise((resolve, reject) => {
    const onMessage = (event) => {
      if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null || event.data.holospaceView !== token) return;
      if (event.data.ready === true) frame.contentWindow.postMessage({ holospaceView: token, html }, "*");
      else if (event.data.written === true) { stop(); resolve(); }
    };
    const stop = () => { scope.removeEventListener("message", onMessage); if (mounts.get(frame)?.token === token) mounts.delete(frame); };
    mounts.set(frame, { token, cancel: () => { stop(); reject(Object.assign(new Error("another View took the frame"), { code: "view.replaced" })); } });
    scope.addEventListener("message", onMessage);
    const address = new URL(page);
    address.search = new URLSearchParams({ view: token }).toString();
    frame.src = address.href;
  });
}

/** Take the View out of `frame`: a mount still waiting is let go, and the frame shows nothing. */
export function unmountView(frame, { blank = true } = {}) {
  mounts.get(frame)?.cancel();
  if (blank && frame.getAttribute("src") !== null) frame.src = "about:blank";
}

/**
 * The shell's side of the intent channel. `invoke(text)` answers a request
 * through the verified app. Returns the listener's remover. Only messages
 * from this frame's own window are read, and only a well-formed intent is
 * passed on; anything else is answered with an error and never reaches the app.
 */
/**
 * Size a View's frame to the View's own page, as the View reports it: a number of pixels, held
 * between `least` and `most`. Only messages from that frame's window are read. Returns the remover.
 */
export function serveHeight(frame, { least = 240, most = 4000 } = {}) {
  const onMessage = (event) => {
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null) return;
    const height = event.data.holospaceHeight;
    if (!Number.isFinite(height)) return;
    frame.style.height = `${Math.min(most, Math.max(least, Math.ceil(height)))}px`;
  };
  const scope = windowOf(frame);
  scope.addEventListener("message", onMessage);
  return () => scope.removeEventListener("message", onMessage);
}

/**
 * One of a View's own errors as the shell takes it, from a message's data: { kind, message, stack?, path }, made here
 * from those four fields alone and frozen, or null for anything else: another kind, a text that is not one or is past
 * its limit (VIEW_ERROR_LIMITS), or a console error when only exceptions are told. Nothing else the View sent is kept.
 */
export function viewErrorOf(data, { errors = "all" } = {}) {
  const forward = forwardOf(errors);
  if (forward === "none" || typeof data !== "object" || data === null) return null;
  const said = data.holospaceViewError;
  if (typeof said !== "object" || said === null) return null;
  const { kind, message, stack, path } = said;
  if (!VIEW_ERROR_KINDS.includes(kind) || (forward === "exceptions-only" && kind === "console-error")) return null;
  if (typeof message !== "string" || message.length > VIEW_ERROR_LIMITS.message) return null;
  if (stack !== undefined && (typeof stack !== "string" || stack.length > VIEW_ERROR_LIMITS.stack)) return null;
  if (typeof path !== "string" || path.length > VIEW_ERROR_LIMITS.path) return null;
  return Object.freeze({ kind, message, ...(stack === undefined ? {} : { stack }), path });
}

/**
 * The shell's side of a View's errors: each one its page tells (viewErrorOf), from that frame's window only, is passed
 * to `onError`, at most `rate` in any one second; past that they are dropped, so a View that logs in a loop cannot
 * flood the page. `errors` is as viewDocument's, and holds here too: a View that sends a kind it was not asked for
 * is not heard. Returns the remover.
 */
export function serveViewErrors(frame, onError, { errors = "all", rate = 50 } = {}) {
  let second = 0;
  let told = 0;
  const onMessage = (event) => {
    if (event.source !== frame.contentWindow) return;
    const error = viewErrorOf(event.data, { errors });
    if (error === null) return;
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) { second = now; told = 0; }
    if (++told > rate) return;
    onError(error);
  };
  const scope = windowOf(frame);
  scope.addEventListener("message", onMessage);
  return () => scope.removeEventListener("message", onMessage);
}

/**
 * The window a View's messages arrive at: the one whose document holds its frame. A View posts to its parent, which
 * is that window, wherever this module was loaded: a page that hands these functions to another (the IDE, given them
 * by its holospace) has a frame in that other window, and a listener here would never hear it.
 */
function windowOf(frame) {
  return frame?.ownerDocument?.defaultView ?? globalThis;
}

/** The themes a frame has, as it marks the page's root: immersive is dark with a photo behind it. */
export const THEMES = Object.freeze(["light", "dark", "immersive"]);
export const themeOf = (marks) => (marks.contains("immersive") ? "immersive" : marks.contains("dark") ? "dark" : "light");

/**
 * Tell a View the frame's theme, and keep what the View says it shows. The frame owns the theme and marks `root`
 * (the shell's <html>) with it; a View cannot see that, so it is told: { holospaceTheme } when its page asks, when
 * it has loaded, and on every change. Nothing is told on a page with no frame, where a View follows the system as
 * before. A View that takes the theme answers { holospaceThemed }, kept as the frame's data-themed, which is how the
 * page knows to let immersive's photo through. Only messages from that frame's window are read. Returns the remover.
 */
export function serveTheme(frame, { root = document.documentElement } = {}) {
  const tell = () => { if (root.classList.contains("framed")) frame.contentWindow?.postMessage({ holospaceTheme: themeOf(root.classList) }, "*"); };
  const onMessage = (event) => {
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null) return;
    if (event.data.holospaceAsks === "theme") return tell();
    const shown = event.data.holospaceThemed;
    if (typeof shown !== "string") return;
    if (THEMES.includes(shown)) frame.dataset.themed = shown; else delete frame.dataset.themed;
  };
  const watch = new MutationObserver(tell);
  watch.observe(root, { attributes: true, attributeFilter: ["class"] });
  // A new page in the frame has said nothing yet about what it shows.
  const onLoad = () => { delete frame.dataset.themed; tell(); };
  frame.addEventListener("load", onLoad);
  const scope = windowOf(frame);
  scope.addEventListener("message", onMessage);
  return () => { watch.disconnect(); frame.removeEventListener("load", onLoad); scope.removeEventListener("message", onMessage); };
}

/**
 * A View's request to open a link, { holospaceOpens: href }: an https address and nothing else, read only from that
 * frame's window and passed to `open` as a URL. What it opens, and where, is the page's to decide. Returns the remover.
 */
export function serveOpens(frame, open) {
  const onMessage = (event) => {
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null) return;
    const href = event.data.holospaceOpens;
    if (typeof href !== "string" || href.length > 4096 || !URL.canParse(href)) return;
    const url = new URL(href);
    if (url.protocol === "https:") open(url);
  };
  const scope = windowOf(frame);
  scope.addEventListener("message", onMessage);
  return () => scope.removeEventListener("message", onMessage);
}

/**
 * The shell's side of a View's own store: { holospaceStore, area, op, key, value, prefix } from that frame's window,
 * answered from `store` (appStore), area "local" (its localStorage) or "store" (holospace.store). Returns the remover.
 */
export function serveStore(frame, store) {
  const OPS = {
    get: (area, m) => store.get(area, m.key), set: (area, m) => store.set(area, m.key, m.value), delete: (area, m) => store.delete(area, m.key),
    keys: (area, m) => store.keys(area, String(m.prefix ?? "")), clear: (area) => store.clear(area),
    entries: async (area, m) => Object.entries(await store.entries(area, String(m.prefix ?? ""))),
  };
  const onMessage = async (event) => {
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null || "ok" in event.data) return;
    const id = event.data.holospaceStore;
    if (!Number.isSafeInteger(id)) return;
    const reply = (message) => frame.contentWindow?.postMessage({ holospaceStore: id, ...message }, "*");
    try {
      const { area, op } = event.data;
      if ((area !== "local" && area !== "store") || !Object.hasOwn(OPS, op)) throw Object.assign(new Error("store.request"), { code: "store.request" });
      if ((op === "get" || op === "set" || op === "delete") && (typeof event.data.key !== "string" || event.data.key.length > 1024)) throw Object.assign(new Error("store.key"), { code: "store.key" });
      reply({ ok: true, value: (await OPS[op](area, event.data)) ?? null });
    } catch (error) {
      try { reply({ ok: false, error: error?.code ?? error?.name ?? "refused" }); } catch { /* the frame has gone */ }
    }
  };
  const scope = windowOf(frame);
  scope.addEventListener("message", onMessage);
  return () => scope.removeEventListener("message", onMessage);
}

/**
 * The name a Prism ID knows a hosted app by: https://<40 hex of the SHA-256 of who the app is>.holospace.invalid. Who
 * it is comes from where it is published (space.mjs, ownerOf), so the same app has the same name under every host,
 * and the name is never a real site's (.invalid is reserved): the frame signs sessions for no other name.
 */
export async function hostedName(identity) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`holospace/app/1 ${identity}`)));
  return `https://${[...digest.slice(0, 20)].map((b) => b.toString(16).padStart(2, "0")).join("")}.holospace.invalid`;
}

/**
 * The shell's side of a View's Prism ID: { holospacePrism, op, data, session, options } from that frame's window,
 * passed to `ask(op, fields)` with the app's name (`app`, from hostedName) set here, never by the View. Ops: session
 * (the app's account and delegation), sign (bytes signed with the app's session key), verify (a session checked),
 * workspace (the app's own 32-byte workspace key, derived for it), details (the visitor's details the app asks for by key,
 * answered by the visitor in the Prism ID panel: only what they share), panel (the Prism ID panel). Returns the remover.
 */
export function servePrism(frame, app, ask) {
  const OPS = new Set(["session", "sign", "verify", "workspace", "details", "panel"]);
  const onMessage = async (event) => {
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null || "ok" in event.data) return;
    const id = event.data.holospacePrism;
    if (!Number.isSafeInteger(id)) return;
    const reply = (message) => frame.contentWindow?.postMessage({ holospacePrism: id, ...message }, "*");
    try {
      const { op, data, session, options, keys, why } = event.data;
      if (!OPS.has(op)) throw Object.assign(new Error("prism.request"), { code: "prism.request" });
      if (op === "sign" && !(data instanceof Uint8Array)) throw Object.assign(new Error("prism.data"), { code: "prism.data" });
      if (op === "details" && !(Array.isArray(keys) && keys.length <= 8 && keys.every((key) => typeof key === "string" && key.length <= 32) && (why === undefined || (typeof why === "string" && why.length <= 200)))) throw Object.assign(new Error("prism.details"), { code: "prism.details" });
      reply({ ok: true, value: (await ask(op, { app, data, session, options, keys, why })) ?? null });
    } catch (error) {
      try { reply({ ok: false, error: error?.code ?? error?.name ?? "refused" }); } catch { /* the frame has gone */ }
    }
  };
  const scope = windowOf(frame);
  scope.addEventListener("message", onMessage);
  return () => scope.removeEventListener("message", onMessage);
}

/**
 * One app's store, kept in this page's IndexedDB under `identity` (who the app is: see space.mjs), so no other app
 * reads it. Values are whatever the browser can clone. `entries(area)` is every key and value of an area.
 */
export function appStore(identity, { name = "holospace-apps", indexedDB = globalThis.indexedDB } = {}) {
  let opened = null;
  const db = () => (opened ??= new Promise((ok, no) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("kv");
    request.onsuccess = () => ok(request.result);
    request.onerror = () => { opened = null; no(request.error); };
  }));
  const run = async (mode, act) => {
    const database = await db();
    return new Promise((ok, no) => {
      const tx = database.transaction("kv", mode);
      const request = act(tx.objectStore("kv"));
      tx.oncomplete = () => ok(request?.result);
      tx.onerror = () => no(tx.error);
      tx.onabort = () => no(tx.error);
    });
  };
  const range = (area, prefix = "") => IDBKeyRange.bound([identity, area, prefix], [identity, area, `${prefix}￿`]);
  return Object.freeze({
    identity,
    get: (area, key) => run("readonly", (kv) => kv.get([identity, area, key])),
    set: (area, key, value) => run("readwrite", (kv) => kv.put(value, [identity, area, key])).then(() => null),
    delete: (area, key) => run("readwrite", (kv) => kv.delete([identity, area, key])).then(() => null),
    keys: (area, prefix) => run("readonly", (kv) => kv.getAllKeys(range(area, prefix))).then((keys) => keys.map((k) => k[2])),
    clear: (area) => run("readwrite", (kv) => kv.delete(range(area))).then(() => null),
    async entries(area, prefix = "") {
      const database = await db();
      return new Promise((ok, no) => {
        const kv = database.transaction("kv", "readonly").objectStore("kv");
        const keys = kv.getAllKeys(range(area, prefix));
        const values = kv.getAll(range(area, prefix));
        values.onsuccess = () => ok(Object.fromEntries(keys.result.map((k, i) => [k[2], values.result[i]])));
        values.onerror = () => no(values.error);
      });
    },
  });
}

export function serveIntents(frame, invoke, { maximum = 4096 } = {}) {
  const onMessage = async (event) => {
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null) return;
    const id = event.data.holospaceIntent;
    if (!Number.isSafeInteger(id)) return;
    const reply = (message) => frame.contentWindow?.postMessage({ holospaceIntent: id, ...message }, "*");
    try {
      const body = event.data.body;
      if (typeof body !== "string" || body.length > maximum) throw new Error("intent size");
      const intent = JSON.parse(body);
      if (intent === null || intent.version !== 1 || intent.name !== INTENT || typeof intent.payload !== "string") throw new Error("intent envelope");
      reply({ ok: true, output: await invoke(intent.payload) });
    } catch (error) {
      reply({ ok: false, error: error?.code ?? error?.message ?? "refused" });
    }
  };
  const scope = windowOf(frame);
  scope.addEventListener("message", onMessage);
  return () => scope.removeEventListener("message", onMessage);
}

/**
 * The shell's side of a served holospace's preview: { holospaceHttp, url, method, headers, body } from that frame's
 * window, put to `request(url, { method, headers, body, from })` (http.mjs, the router; `from` the holospace whose
 * preview this is, so the kernel is told who asks), and the response sent back as it streams: { head: { status,
 * headers } }, then { chunk } for each piece, then { end } or { error: code }. Nothing else of the frame's is read.
 * A request is at most `maximum` bytes of body (the router's own limit applies too) and its URL a /~/ path.
 * Returns the remover, which also stops every response still streaming.
 */
export function serveHttp(frame, request, { from, maximum = 16 * 1024 * 1024 } = {}) {
  const open = new Map();
  const onMessage = async (event) => {
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null) return;
    const id = event.data.holospaceHttp;
    if (!Number.isSafeInteger(id)) return;
    if (event.data.cancel === true) { open.get(id)?.cancel().catch(() => {}); return; }
    const reply = (message, transfer = []) => { try { frame.contentWindow?.postMessage({ holospaceHttp: id, ...message }, "*", transfer); } catch { /* the frame has gone */ } };
    try {
      const { url, method, headers, body } = event.data;
      if (typeof url !== "string" || url.length > 8192 || !url.startsWith("/~/")) throw Object.assign(new Error("http.request"), { code: "http.request" });
      if (typeof method !== "string" || !/^[A-Z]{1,16}$/.test(method)) throw Object.assign(new Error("http.method"), { code: "http.method" });
      if (!Array.isArray(headers) || headers.length > 100 || !headers.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((part) => typeof part === "string" && part.length <= 8192))) throw Object.assign(new Error("http.headers"), { code: "http.headers" });
      if (body !== null && !(body instanceof Uint8Array)) throw Object.assign(new Error("http.body"), { code: "http.body" });
      if (body !== null && body.length > maximum) throw Object.assign(new Error("http.limit"), { code: "http.limit" });
      const response = await request(url, { method, headers, body, from });
      reply({ head: { status: response.status, headers: [...response.headers] } });
      if (response.body === null) { reply({ end: true }); return; }
      const reader = response.body.getReader();
      open.set(id, reader);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value.slice();
        reply({ chunk }, [chunk.buffer]);
      }
      reply({ end: true });
    } catch (error) {
      reply({ error: error?.code ?? "http.bridge" });
    } finally { open.delete(id); }
  };
  const scope = windowOf(frame);
  scope.addEventListener("message", onMessage);
  return () => { scope.removeEventListener("message", onMessage); for (const reader of open.values()) reader.cancel().catch(() => {}); open.clear(); };
}
