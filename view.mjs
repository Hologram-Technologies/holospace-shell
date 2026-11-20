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

/** The policy of a mounted View: its own inline script and style, and nothing from anywhere else. */
export const VIEW_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
export const INTENT = "application.invoke";

// Runs first inside the frame. It replaces fetch: the intent request goes to
// the shell and comes back as a Response; every other request is refused here,
// before the policy would refuse it anyway.
const SHIM = `(() => {
  const waiting = new Map();
  let next = 0;
  addEventListener("message", (event) => {
    if (event.source !== parent || typeof event.data !== "object" || event.data === null) return;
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
})();`;

const escapeIn = (tag, text) => text.replace(new RegExp(`</(${tag})`, "gi"), "<\\/$1");
const attribute = (tagText, name) => (new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tagText) ?? []).slice(1).find((v) => v !== undefined) ?? null;

/**
 * One self-contained document for a View. `files` maps file names to text.
 * Stylesheets and scripts the entry names are inlined when the View carries
 * them; anything it names but does not carry is dropped, and the policy would
 * refuse it. Throws when the entry is missing.
 */
export function viewDocument({ entry, files }) {
  const get = (name) => (files instanceof Map ? files.get(name) : files[name]);
  let html = get(entry);
  if (typeof html !== "string") throw Object.assign(new Error(`the View has no ${entry}`), { code: "view.entry" });
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\bstylesheet\b/i.test(attribute(tag, "rel") ?? "")) return "";
    const sheet = get(attribute(tag, "href") ?? "");
    return typeof sheet === "string" ? `<style>${escapeIn("style", sheet)}</style>` : "";
  });
  html = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (whole, attributes, inline) => {
    const src = attribute(attributes, "src");
    if (src === null) return `<script${attributes}>${inline}</script>`;
    const code = get(src);
    if (typeof code !== "string") return "";
    const type = attribute(attributes, "type");
    return `<script${type ? ` type="${type}"` : ""}>${escapeIn("script", code)}</script>`;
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
  addEventListener("message", onMessage);
  return () => removeEventListener("message", onMessage);
}
