// Trusted Types. Every page of the shell requires them for scripts (require-trusted-types-for 'script' in its
// Content-Security-Policy, README), so a browser that enforces them (Chromium, WebKit) refuses a plain string at any
// sink that loads or writes script: innerHTML and its kin, srcdoc, a worker's or a service worker's address. This is
// the one named policy the shell's own code hands such a value through, "holospace". It makes script addresses only:
// one on this origin (a worker or the service worker, by its file) or a blob: this origin made (a worker started from
// a line that imports one). It makes no HTML and no script text, so nothing here can write markup into a sink.
//
// A browser without Trusted Types (Firefox) gets the same check and the plain string. Any other realm that loads this
// module (a worker, the library on another site) makes its own policy, or none where its own policy forbids the name:
// then the plain string goes to the sink, as it always did, and that realm's browser decides.

export const POLICY = "holospace";
const HELD = Symbol.for("holospace.trusted-types");

/** The address, if it is one this origin may start a script from: its own origin, or a blob: it made. Throws otherwise. */
export function checkScriptURL(input) {
  const here = globalThis.location?.href;
  let url;
  try { url = new URL(String(input), here); } catch { throw new TypeError(`${String(input).slice(0, 200)} is not an address`); }
  const origin = globalThis.location?.origin;
  if (origin === undefined || origin === "null" || url.origin !== origin || !["http:", "https:", "blob:"].includes(url.protocol)) {
    throw new TypeError(`${url.href.slice(0, 200)} is not a script of this origin, so it is not started`);
  }
  return url.href;
}

// One per realm: a module bundled twice into one page (the page's bundle and the library's) shares it, since a
// policy's name can be created only once.
function policy() {
  if (Object.hasOwn(globalThis, HELD)) return globalThis[HELD];
  let made = null;
  try { made = globalThis.trustedTypes?.createPolicy?.(POLICY, { createScriptURL: checkScriptURL }) ?? null; } catch { made = null; }
  Object.defineProperty(globalThis, HELD, { value: made });
  return made;
}

/** A worker's or service worker's address, as the sink takes it: a TrustedScriptURL where the browser has them. */
export function scriptURL(input) {
  const made = policy();
  return made ? made.createScriptURL(String(input instanceof URL ? input.href : input)) : checkScriptURL(input);
}
