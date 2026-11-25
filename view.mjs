// Mounting a holo's View. A View is a small site carried inside the holo: an
// entry HTML file with its stylesheet and script. Its script asks the app one
// thing only: POST /_hologram/intent with {version, name, payload}, answered
// by {version, outputs: [text]}.
//
// The View is another publisher's code, so it never runs in the shell's
// origin. It is assembled into one document and placed in a sandboxed frame
// with an opaque origin: no access to the shell's page, storage or caches, and
// a Content-Security-Policy that allows no network at all. The one request it
// may make is answered by the shell, over postMessage, from the verified app.
// The frame allows scripts and forms and nothing else. Forms are allowed only so
// a View's own submit handler runs; the policy's form-action 'none' means no
// form can actually be sent anywhere.

/**
 * The policy of a mounted View: its own inline script and style, and nothing from anywhere else. Scripts may also
 * be data: modules: the shell makes one from each module file the View carries and imports (viewDocument), so a
 * View's modules can import one another, as prism-code's pages do with `import { invoke } from './prism.js'`.
 * A data: script carries its own bytes, so it admits nothing the View did not carry, and nothing from the network.
 */
export const VIEW_POLICY = "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
export const INTENT = "application.invoke";

// Runs first inside the frame. It replaces fetch: the intent request goes to
// the shell and comes back as a Response; every other request is refused here,
// before the policy would refuse it anyway.
const SHIM = `(() => {
  const waiting = new Map();
  let next = 0;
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
    const done = waiting.get(event.data.holospaceIntent);
    if (!done) return;
    waiting.delete(event.data.holospaceIntent);
    done(event.data);
  });
  globalThis.fetch = (input, init = {}) => {
    const url = String(typeof input === "string" ? input : input && input.url);
    if (!/(^|\\/)_hologram\\/intent$/.test(url.split(/[?#]/)[0]) || String(init.method).toUpperCase() !== "POST") {
      return Promise.reject(new TypeError("a View has no network"));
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
 * refuse it. Throws when the entry is missing.
 */
export function viewDocument({ entry, files }) {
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
    if (src === null) return `<script${attributes}>${module ? link(inline, entry) : inline}</script>`;
    const name = localName(src) ?? "";
    const code = get(name);
    if (typeof code !== "string") return "";
    return `<script${type ? ` type="${type}"` : ""}>${escapeIn("script", module ? link(code, name, [name]) : code)}</script>`;
  });
  // A View's own policy can only narrow ours: ours comes first and both apply.
  const head = `<meta http-equiv="Content-Security-Policy" content="${VIEW_POLICY}"><script>${SHIM}</script>`;
  return /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, (tag) => tag + head) : head + html;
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
