// Virtual HTTP servers (Phase 1.6): a component that exports wasi:http/incoming-handler is served at
// /~/<space κ>/<path>, the holospace's stand-in for a dev server and a port. Nothing listens anywhere: a request is
// a call, answered by the component in a worker of its own (wasi.mjs serveRequest), and its response streams back.
//
// It decides nothing. Who answers is the kernel's request routing (HK-13, route `route`): each request is put to
// it as `<space> <handler> <build>` and served only on "serve"; "none" is answered 404 and "refuse" 403, each with a
// typed body. The facts are read here, never guessed:
//   space     own when the holospace that answers is the one whose κ the path names, other when it is not. The
//             holospace that answers is the asker's own when the request comes through a holospace's bridge (its
//             preview's fetches, view.mjs serveHttp), else the one the path names. Never by the app's name: two
//             holospaces may run the same app, and neither answers for the other.
//   handler   present when that holospace has a verified handler: a component that exports the handler and that the
//             kernel's imports word (HK-10) linked (its current build, or the verified build a request names).
//   build     current, candidate or stale: which of that holospace's builds the handler is. A request is pinned to
//             a build when it starts, before anything is awaited: during a replace every request sees the old build
//             or the new, never a mix, and one that started on the old build finishes on it.
// Which interfaces a handler is linked to is the kernel's imports word (wasi.mjs link): it gets no outgoing network
// unless the person granted httpout, and this host does not provide one yet (wasi.unsupported if linked).
import { blake3Hex } from "./hash.mjs";
import { HTTP_LIMITS, jspiAvailable, prepareHandler, serveRequest } from "./wasi.mjs";
import { IMAGE_TYPES, VIEW_MAXIMUM, viewDocument } from "./view.mjs";

export { HTTP_LIMITS };
/** Where served holospaces are: /~/<space κ>/<path>. */
export const SERVED = "/~/";
const SPACE = /^blake3:[0-9a-f]{64}$/;
const SERVED_PATH = /^\/~\/(blake3:[0-9a-f]{64})(\/.*)?$/;
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
/** How many stale builds a holospace remembers, so a request pinned to one is told it is stale rather than unknown. */
const STALE_KEPT = 16;
/** How many requests one holospace's server answers at once; more are answered 503 (http.busy). */
export const CONCURRENT = 32;
// Response statuses that carry no body.
const NO_BODY = new Set([101, 103, 204, 205, 304]);

/** A URL as a served request: { space, path } (the path from the holospace's root, with its query), or null. */
export function servedPath(url) {
  let at;
  try { at = new URL(String(url), "https://holospace.invalid/"); } catch { return null; }
  const match = SERVED_PATH.exec(at.pathname);
  return match ? { space: match[1], path: `${match[2] ?? "/"}${at.search}` } : null;
}

/** Where a holospace is served: /~/<space κ>/. */
export const servedAt = (space) => `${SERVED}${space}/`;

const json = (status, fields, extra = {}) => new Response(JSON.stringify(fields), { status, headers: { "content-type": "application/json", ...extra } });

// A refusal before a response, as a status: the request was too large, the handler too slow, or it failed.
const STATUS_OF = { "http.limit": 413, "engine.time": 504, "http.busy": 503 };

function responseOf({ status, headers, body }, extra) {
  const held = new Headers();
  for (const [name, value] of headers) { try { held.append(name, value); } catch { /* a name or value a response may not carry here */ } }
  for (const [name, value] of Object.entries(extra)) held.set(name, value);
  if (NO_BODY.has(status)) { body.cancel().catch(() => {}); return new Response(null, { status, headers: held }); }
  return new Response(body, { status, headers: held });
}

/**
 * The servers of one page: every holospace's, by its κ, and the router that puts each request to the kernel.
 *   route(line)     the kernel's request-routing word (kernels.routing.decide)
 *   imports(line)   the kernel's program-imports word (kernels.programImports.decide), asked for each handler
 *   limits          HTTP_LIMITS, as wasi.mjs states them, and `concurrent` (CONCURRENT)
 * Gives { server(space), request(input, init), servers() }.
 */
export function httpServers({ route, imports, limits = {}, jspi = jspiAvailable(), worker } = {}) {
  if (typeof route !== "function" || typeof imports !== "function") refuse("http.kernel", "serving needs the kernel's route and imports words");
  const limit = { ...HTTP_LIMITS, concurrent: CONCURRENT, ...limits };
  const held = new Map(); // space κ -> { current, candidate, stale, queue, numbers, active }

  const stateOf = (space) => {
    if (!held.has(space)) held.set(space, { current: null, candidate: null, stale: [], queue: Promise.resolve(), numbers: 0, active: 0 });
    return held.get(space);
  };
  const about = (build) => (build === null ? null : { label: build.label, number: build.number, name: build.name, linked: build.prepared?.linked ?? null });

  /**
   * A holospace's server. replace(bytes) makes a component its handler: the component is a candidate while it is
   * made ready (transpiled, its exports checked, its imports put to the kernel); then, in one step, it becomes the
   * current build and the one before it stale. One replacement at a time, in the order asked. Answers:
   *   { replaced: true, started, label, number, url }   (started: it is the holospace's first handler)
   *   { replaced: false, reason, why, label }            reason: http.component, wasi.refused, wasi.unsupported, ...
   * `name` is the app's name as its publisher gives it (default: the component's κ); it names the build and is
   * never what a request is routed by.
   */
  function server(space) {
    if (!SPACE.test(String(space))) refuse("http.space", `${JSON.stringify(space)} is not a holospace's κ`);
    const state = stateOf(space);
    const url = servedAt(space);
    return Object.freeze({
      space, url,
      replace(bytes, { grants = [], name = null } = {}) {
        const copy = new Uint8Array(bytes);
        const label = `blake3:${blake3Hex(copy)}`;
        const turn = state.queue.then(async () => {
          const build = { label, number: (state.numbers += 1), name: name ?? label, prepared: null };
          state.candidate = build;
          try {
            build.prepared = await prepareHandler(copy, { decide: imports, grants, jspi, worker });
          } catch (error) {
            if (state.candidate === build) state.candidate = null;
            return { replaced: false, reason: error?.code ?? "replace.failed", why: String(error?.message ?? error), label };
          }
          // One step: no request can start between the old build going stale and the new one becoming current.
          const started = state.current === null;
          if (state.current !== null) state.stale = [state.current, ...state.stale].slice(0, STALE_KEPT);
          state.current = build;
          state.candidate = null;
          return { replaced: true, started, label, number: build.number, url };
        });
        state.queue = turn.catch(() => {});
        return turn;
      },
      /** What this holospace serves: { current, candidate, stale } (each { label, number, name, linked }), as it is now. */
      serving: () => ({ current: about(state.current), candidate: about(state.candidate), stale: state.stale.map(about) }),
      /** A request from this holospace itself: its own path, or a /~/ URL naming another (which it does not answer). */
      request: (input, init = {}) => request(typeof input === "string" && !input.startsWith(SERVED) ? `${url}${input.replace(/^\/+/, "")}` : input, { ...init, from: space }),
      /** Stop serving: the current build goes stale, and requests are answered 404 (handler absent) until a replace. */
      close() {
        state.queue = state.queue.then(() => { if (state.current !== null) state.stale = [state.current, ...state.stale].slice(0, STALE_KEPT); state.current = null; });
        return state.queue;
      },
    });
  }

  // The build a request is pinned to, and which of current, candidate or stale it is. Read at once, never awaited.
  function pin(state, asked) {
    if (state === undefined) return { build: null, word: "current" };
    if (asked === null) return { build: state.current, word: "current" };
    if (state.current?.label === asked) return { build: state.current, word: "current" };
    if (state.candidate?.label === asked) return { build: state.candidate, word: "candidate" };
    const stale = state.stale.find((build) => build.label === asked);
    return stale ? { build: stale, word: "stale" } : { build: null, word: "current" };
  }

  /**
   * One request: `input` a URL (or a Request) whose path is /~/<space κ>/<path>, `init` { method, headers, body,
   * from, build }. `from` is the κ of the holospace whose bridge asks (null: the page itself), `build` a build's
   * label to pin instead of the current one (the kernel refuses a candidate's and a stale one's). Always gives a
   * Response: the handler's, or a typed refusal (JSON { code, message, answer, line }) with x-holospace-route
   * naming the kernel's answer: 404 route.none, 403 route.refuse, 500 route.invalid; 400 http.path for a URL that
   * names no holospace; 503 http.busy; and, when the handler fails before its response, 413 http.limit,
   * 504 engine.time, or 502 with the handler's own code.
   */
  async function request(input, { method, headers, body, from = null, build = null } = {}) {
    const isRequest = typeof Request === "function" && input instanceof Request;
    const url = isRequest ? input.url : String(input);
    const named = servedPath(url);
    if (named === null) return json(400, { code: "http.path", message: `${url} names no holospace: a served path is ${SERVED}<space κ>/<path>` });
    // Read at once: who answers, and the build the request is pinned to.
    const answering = from ?? named.space;
    const state = held.get(answering);
    const pinned = pin(state, build);
    const facts = {
      space: answering === named.space ? "own" : "other",
      handler: state?.current?.prepared || pinned.build?.prepared ? "present" : "absent",
      build: pinned.word,
    };
    const line = `${facts.space} ${facts.handler} ${facts.build}`;
    const answer = String(await route(line)).trim();
    const routed = { "x-holospace-route": answer };
    if (answer === "none") return json(404, { code: "route.none", message: `${named.space} has no handler`, answer, line }, routed);
    if (answer === "refuse") return json(403, { code: "route.refuse", message: facts.space === "other" ? `${answering} does not answer for ${named.space}` : `a ${facts.build} build does not answer`, answer, line }, routed);
    if (answer !== "serve") return json(500, { code: "route.invalid", message: `the kernel answered ${answer} to "${line}"`, answer, line }, routed);
    if (state.active >= limit.concurrent) return json(503, { code: "http.busy", message: `${named.space} is answering ${limit.concurrent} requests already`, answer, line }, routed);

    const served = pinned.build;
    const at = new URL(url, "https://holospace.invalid/");
    const given = isRequest ? { method: input.method, headers: [...input.headers], body: input.body } : { method: method ?? "GET", headers: headers === undefined ? [] : [...new Headers(headers)], body: body ?? null };
    const bytes = typeof given.body === "string" ? new TextEncoder().encode(given.body) : given.body instanceof ArrayBuffer ? new Uint8Array(given.body) : ArrayBuffer.isView(given.body) ? new Uint8Array(given.body.buffer, given.body.byteOffset, given.body.byteLength) : given.body;
    state.active += 1;
    let response;
    try {
      response = await serveRequest(served.prepared, { method: given.method.toUpperCase(), pathWithQuery: named.path, scheme: at.protocol.replace(/:$/, ""), authority: at.host, headers: given.headers, body: bytes }, { limits: limit });
    } catch (error) {
      state.active -= 1;
      const code = error?.code ?? "engine.trap";
      return json(STATUS_OF[code] ?? 502, { code, message: String(error?.message ?? error), answer, line }, { ...routed, "x-holospace-build": served.label });
    }
    response.done.then(() => { state.active -= 1; });
    if (response.status < 200) {
      response.body.cancel().catch(() => {});
      return json(502, { code: "http.status", message: `the component answered status ${response.status}, which a response here cannot carry`, answer, line }, { ...routed, "x-holospace-build": served.label });
    }
    return responseOf(response, { ...routed, "x-holospace-build": served.label });
  }

  return Object.freeze({
    server, request,
    /** The κ of every holospace that has a server here. */
    servers: () => [...held.keys()],
    limits: Object.freeze(limit),
  });
}

const base64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
// A name a page gives by a relative path, as a View carries its files: no scheme, no root, no way up, no query.
const relativeName = (reference) => {
  const name = String(reference ?? "").trim().replace(/^\.\//, "");
  return name === "" || /^[a-z][a-z0-9+.-]*:|^\/|[?#]|(^|\/)\.\.(\/|$)/i.test(name) ? null : name;
};

/**
 * A served holospace's page as a View's document, for its preview: the page its handler answers at `path`, with the
 * scripts, stylesheets and images it names by relative path asked of the same handler and carried in, as a View
 * carries its files (view.mjs viewDocument, at most VIEW_MAXIMUM bytes together). Every request is put to the kernel
 * as one from `from` (default: the holospace itself). In the frame, the page's fetch() of its own paths reaches the
 * handler through the shell (serveHttp); nothing else of it loads from anywhere but what the View policy allows.
 * Refused as http.preview when the page is not answered 200.
 */
export async function previewDocument(request, space, { path = "/", from = space, local = {} } = {}) {
  const base = servedAt(space);
  const page = await request(`${base}${String(path).replace(/^\/+/, "")}`, { from });
  if (page.status !== 200) refuse("http.preview", `${base}${String(path).replace(/^\/+/, "")} answered ${page.status}`);
  const html = await page.text();
  const files = { "index.html": html };
  let total = new TextEncoder().encode(html).length;
  const names = new Set();
  for (const [tag] of html.matchAll(/<(?:script|img|link)\b[^>]*>/gi)) {
    const attribute = /^<link/i.test(tag) ? (/\brel\s*=\s*["']?stylesheet/i.test(tag) ? "href" : null) : "src";
    const value = attribute && (new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag) ?? []).slice(1).find((v) => v !== undefined);
    const name = relativeName(value);
    if (name !== null) names.add(name);
  }
  for (const name of names) {
    const response = await request(`${base}${name}`, { from });
    if (response.status !== 200) continue;
    const bytes = new Uint8Array(await response.arrayBuffer());
    total += bytes.length;
    if (total > VIEW_MAXIMUM) refuse("view.size", `the page and what it names are larger than ${VIEW_MAXIMUM} bytes`);
    const type = IMAGE_TYPES[(/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? "").toLowerCase()];
    files[name] = type === undefined ? new TextDecoder().decode(bytes) : { image: `data:${type};base64,${base64(bytes)}` };
  }
  return viewDocument({ entry: "index.html", files }, { http: base, local });
}
