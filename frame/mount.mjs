// The frame every holospace shows: the template's <prism-frame> (frame/build.mjs), loaded from frame/published/
// and held to the SHA-256 its pointer names, as every Prism app page loaded it from the template's site.
// Bytes that are not the frame the pointer names are never run.
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const HEX = /^[0-9a-f]{64}$/;

/** Define <prism-frame> from the published frame at `base`. Returns its pointer. */
export async function loadFrame(base = new URL("./published/", import.meta.url)) {
  if (customElements.get("prism-frame")) return null;
  const answer = await fetch(new URL("current.json", base), { cache: "no-cache" });
  if (!answer.ok) refuse("frame.missing", `the frame's pointer answered ${answer.status}`);
  const pointer = await answer.json();
  if (pointer?.spec !== "prism/frame/1" || !HEX.test(pointer.sha256 ?? "") || pointer.module !== `${pointer.sha256}/prism-frame.mjs`) refuse("frame.pointer", "the frame's pointer is not a prism/frame/1 pointer");
  const bytes = await (await fetch(new URL(pointer.module, base))).arrayBuffer();
  const hex = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (hex !== pointer.sha256) refuse("frame.altered", "the frame is not the one its pointer names");
  const url = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
  try { await import(url); } finally { URL.revokeObjectURL(url); }
  return pointer;
}

/**
 * Where an app the Prism index lists opens: this shell's holospace page, by the SHA-256 the index names its holo
 * by and where it is published. With one origin per holospace, the shell's own origin (the domain), never this
 * holospace's, so one holospace's origin never opens another's app. The app is named in the query too, so going
 * to it is a navigation that opens it afresh, not a change of this page's # alone; the service worker answers the
 * page whatever its query.
 */
export function opensAt(here, domain) {
  const url = new URL(here);
  if (domain) url.hostname = domain;
  return `${url.origin}${url.pathname}?open={sha256}#app=sha256:{sha256}&holo={holo}`;
}
