// The publisher's own interface, adopted as an app's View.
//
// An app made from the older PrismPM template carries only the template's default View in its holo: its real
// interface is the card its site draws (site/card.html, card.mjs, card.css), which that site runs against the app
// it loads itself. Here the holospace takes the publisher's page and its card, and runs them as the app's View:
// in the same sealed frame every View gets (the network a web page has, its own store, no navigation), with the card's one call,
// app.dispatch, answered by the verified app this holospace runs, through the intent channel.
//
// Trust does not move: the answers are the verified model's, whatever draws them. The page is the publisher's and
// is untrusted, as every View is. What was adopted is said and fingerprinted (state.adopted), so a person can see it.

import { registeredApp, registryOf } from "./source.mjs";
const MAXIMUM = 2 * 1024 * 1024;

// Started in the frame before the card: the card's `app` speaks to the holospace, and the page takes the theme.
const ADAPTER = `import start from "./card.mjs";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const $ = (id) => document.getElementById(id);
const chip = (element, text, state) => { if (!element) return; element.textContent = text; element.className = "chip chip-" + state; };
const hex = (bytes) => "hex:" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const show = (bytes) => { try { const t = decoder.decode(bytes); return /[\\u0000-\\u0008\\u000b-\\u001f\\u007f]/.test(t) ? hex(bytes) : t; } catch { return hex(bytes); } };
const parse = (text) => encoder.encode(text);
const app = Object.freeze({
  async dispatch(request) {
    const response = await fetch("/_hologram/intent", { method: "POST", body: JSON.stringify({ version: 1, name: "application.invoke", payload: decoder.decode(request) }) });
    const reply = await response.json();
    if (!response.ok) throw new Error(reply.error ?? "refused");
    return encoder.encode(reply.outputs?.[0] ?? "");
  },
});
addEventListener("message", (event) => {
  const theme = event.data?.holospaceTheme;
  if (typeof theme !== "string") return;
  const marks = document.documentElement.classList;
  marks.toggle("dark", theme !== "light");
  marks.toggle("light", theme === "light");
  marks.toggle("immersive", theme === "immersive");
});
start({ app, reason: "", $, chip, show, parse });
`;

// What the publisher's page carries that a sealed View cannot use: its own policy, its frame (a custom element from elsewhere), its
// loader, its import map and prefetch rules, and the spec drawer the loader opened.
const strip = (html) => html
  // The page's own policy names its own scripts by hash and its own origin; the holospace's policy, stricter, replaces it.
  .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, "")
  .replace(/<prism-frame\b[\s\S]*?<\/prism-frame\s*>/gi, "")
  .replace(/<script\b[^>]*type\s*=\s*["']?(?:importmap|speculationrules)["']?[^>]*>[\s\S]*?<\/script\s*>/gi, "")
  .replace(/<script\b[^>]*\bsrc\s*=[^>]*>\s*<\/script\s*>/gi, "")
  .replace(/<\/head\s*>/i, `<style>#open-spec,#spec{display:none!important}</style></head>`)
  .replace(/<\/body\s*>/i, `<script type="module" src="adopt.mjs"></script></body>`);

async function text(url) {
  const response = await fetch(url, { cache: "no-cache", credentials: "omit" });
  if (!response.ok) return null;
  const body = await response.text();
  return body.length > MAXIMUM ? null : body;
}

async function sha256(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return "sha256:" + Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The publisher's card page for an app published at `published` (where its holo is), as View files
 * ({ entry, files }) with what was adopted, or null when the publisher has no card. Never throws.
 */
export async function adoptedView(published) {
  try {
    // A holo a registry mirrors is not beside its publisher's page: the registry's index says where that is.
    const registry = registryOf(published);
    const live = registry ? (await registeredApp(registry, { url: published }).catch(() => null))?.live : null;
    if (registry && typeof live !== "string") return null;
    const base = new URL(".", registry ? new URL("index.html", live) : published);
    if (base.protocol !== "https:" && !/^(localhost|127\.0\.0\.1)$/.test(base.hostname)) return null;
    const [page, card] = await Promise.all([text(new URL("index.html", base)), text(new URL("card.mjs", base))]);
    if (page === null || card === null) return null;
    // Only a page that says it draws a card (the older template's app-data, "card": true) is adopted.
    const data = page.match(/<script\b[^>]*id\s*=\s*["']?app-data["']?[^>]*>([\s\S]*?)<\/script\s*>/i)?.[1];
    if (!data || JSON.parse(data).card !== true) return null;
    const files = { "index.html": strip(page), "card.mjs": card, "adopt.mjs": ADAPTER };
    return { entry: "index.html", files, adopted: { from: base.href, page: await sha256(page), card: await sha256(card) } };
  } catch {
    return null;
  }
}
