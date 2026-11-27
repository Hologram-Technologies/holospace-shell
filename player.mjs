// Two things a View cannot do for itself, done for it by the page that holds it.
//
// A View runs in a sandboxed frame with an opaque origin and a policy that loads no frame (view.mjs). So it cannot
// show YouTube's or SoundCloud's own player, and it cannot read a catalogue that refuses a page with no origin.
//
// servePlayer: the page holds the player. The View names a provider and an identifier in that provider's own form;
// the page checks both, builds the frame's address itself, and lays the frame over the rectangle the View gives,
// inside the View's own frame and never smaller than the providers' terms allow. The View never gives an address,
// never gets a handle on the frame, and cannot cover or shrink it. State comes back as plain messages.
//
// serveCatalogue: the page fetches for the View, from a short fixed list of open catalogue hosts, by GET, without
// credentials or a referrer, within a size and a time. It is not a proxy: no other host, method or header.

/** The players a page will hold. */
export const PLAYER_PROVIDERS = Object.freeze(["youtube", "soundcloud"]);
/** The least a shown player measures, each way, in pixels: YouTube's terms for an embedded player. */
export const PLAYER_LEAST = 200;
/** The origins a page frames for players: what its own policy must allow as frame-src, and nothing wider. */
export const PLAYER_ORIGINS = Object.freeze(["https://www.youtube-nocookie.com", "https://w.soundcloud.com"]);
/** The catalogue hosts a page fetches from for a View. */
export const CATALOGUE_HOSTS = Object.freeze(["itunes.apple.com", "rss.marketingtools.apple.com"]);
export const CATALOGUE_MAXIMUM = 2 * 1024 * 1024;

const refuse = (code) => Object.assign(new Error(code), { code });

/** A YouTube video identifier: eleven characters, each a letter, a digit, a hyphen or an underscore. */
export const youtubeId = (ref) => typeof ref === "string" && /^[A-Za-z0-9_-]{11}$/.test(ref);

/** A SoundCloud track or set address: https, soundcloud.com itself, a path, no credentials, no port. */
export function soundcloudAddress(ref) {
  if (typeof ref !== "string" || ref.length > 512 || !URL.canParse(ref)) return null;
  const url = new URL(ref);
  if (url.protocol !== "https:" || (url.hostname !== "soundcloud.com" && url.hostname !== "www.soundcloud.com" && url.hostname !== "api.soundcloud.com")) return null;
  if (url.username || url.password || url.port || url.pathname.length < 2) return null;
  return `https://${url.hostname}${url.pathname}`;
}

/** The address of a provider's player for a checked identifier, built here and nowhere else. Throws a coded refusal. */
export function playerAddress(provider, ref, { origin = "", plain = false } = {}) {
  if (provider === "youtube") {
    if (!youtubeId(ref)) throw refuse("player.reference");
    const query = new URLSearchParams({ enablejsapi: "1", playsinline: "1", rel: "0", modestbranding: "1", autoplay: "1" });
    if (origin) query.set("origin", origin);
    // A View that draws its own transport may ask for the player without YouTube's control bar: YouTube's own parameter.
    if (plain) { query.set("controls", "0"); query.set("iv_load_policy", "3"); }
    return `${PLAYER_ORIGINS[0]}/embed/${ref}?${query}`;
  }
  if (provider === "soundcloud") {
    const address = soundcloudAddress(ref);
    if (address === null) throw refuse("player.reference");
    const query = new URLSearchParams({ url: address, auto_play: "true", visual: "true", show_comments: "false", show_teaser: "false", hide_related: "true" });
    return `${PLAYER_ORIGINS[1]}/player/?${query}`;
  }
  throw refuse("player.provider");
}

/**
 * Where a player may sit: `place` is { left, top, wide, tall } in the View's own pixels, `frame` the View's frame as
 * { wide, tall }. Shown only at PLAYER_LEAST each way and wholly inside the frame. Throws a coded refusal.
 */
export function playerPlace(place, frame) {
  const numbers = place !== null && typeof place === "object" ? [place.left, place.top, place.wide, place.tall] : [];
  if (numbers.length !== 4 || !numbers.every((n) => Number.isFinite(n) && n >= 0 && n <= 100000)) throw refuse("player.place");
  const [left, top, wide, tall] = numbers.map(Math.round);
  if (wide < PLAYER_LEAST || tall < PLAYER_LEAST) throw refuse("player.small");
  if (left + wide > Math.ceil(frame.wide) || top + tall > Math.ceil(frame.tall)) throw refuse("player.outside");
  return { left, top, wide, tall };
}

// What each provider's player is told, and what it says back, over its own postMessage protocol. No script of
// either service is loaded into this page.
const YOUTUBE = {
  hello: (send) => { send(JSON.stringify({ event: "listening", id: 1, channel: "widget" })); },
  play: (send) => send(JSON.stringify({ event: "command", func: "playVideo", args: [] })),
  pause: (send) => send(JSON.stringify({ event: "command", func: "pauseVideo", args: [] })),
  seek: (send, seconds) => send(JSON.stringify({ event: "command", func: "seekTo", args: [seconds, true] })),
  volume: (send, level) => send(JSON.stringify({ event: "command", func: "setVolume", args: [level] })),
  heard(data, state) {
    let said; try { said = typeof data === "string" ? JSON.parse(data) : data; } catch { return null; }
    if (said === null || typeof said !== "object") return null;
    if (said.event === "onReady") return "ready";
    if (said.event === "onError") return "error";
    const info = said.info;
    if (info === null || typeof info !== "object") return null;
    if (Number.isFinite(info.currentTime)) state.position = info.currentTime;
    if (Number.isFinite(info.duration) && info.duration > 0) state.duration = info.duration;
    if (Number.isFinite(info.playerState)) return { "-1": "ready", 0: "ended", 1: "playing", 2: "paused", 3: "loading", 5: "ready" }[info.playerState] ?? null;
    return "time";
  },
};
const SOUNDCLOUD = {
  hello: (send) => { for (const name of ["ready", "play", "pause", "finish", "playProgress", "error"]) send(JSON.stringify({ method: "addEventListener", value: name })); send(JSON.stringify({ method: "getDuration" })); },
  play: (send) => send(JSON.stringify({ method: "play" })),
  pause: (send) => send(JSON.stringify({ method: "pause" })),
  seek: (send, seconds) => send(JSON.stringify({ method: "seekTo", value: Math.round(seconds * 1000) })),
  volume: (send, level) => send(JSON.stringify({ method: "setVolume", value: level })),
  heard(data, state, send) {
    let said; try { said = typeof data === "string" ? JSON.parse(data) : data; } catch { return null; }
    if (said === null || typeof said !== "object" || typeof said.method !== "string") return null;
    if (said.method === "getDuration" && Number.isFinite(said.value)) { state.duration = said.value / 1000; return "time"; }
    if (said.method === "playProgress" && said.value && Number.isFinite(said.value.currentPosition)) { state.position = said.value.currentPosition / 1000; return "time"; }
    if (said.method === "ready") { SOUNDCLOUD.hello(send); return "ready"; }
    return { play: "playing", pause: "paused", finish: "ended", error: "error" }[said.method] ?? null;
  },
};
const PROTOCOL = { youtube: YOUTUBE, soundcloud: SOUNDCLOUD };

/**
 * The page's side of a View's player: { holospacePlayer: id, op, ... } from that frame's window, answered
 * { holospacePlayer: id, ok, value | error }. Ops: offer (the providers held here), load { provider, ref, place, plain },
 * place { place }, play, pause, seek { seconds }, volume { level 0..100 }, close. One player at a time for a View.
 * State is told as { holospacePlayerState: { state, position, duration } }, state one of ready, loading, playing,
 * paused, ended, error, time, closed. The player is removed when the View's frame loads a new page, and by the
 * remover this returns.
 */
export function servePlayer(frame, { origin = globalThis.location?.origin ?? "" } = {}) {
  const page = frame.ownerDocument;
  const scope = page?.defaultView ?? globalThis;
  let held = null; // { provider, element, place, state, timer }
  const tell = (state) => { try { frame.contentWindow?.postMessage({ holospacePlayerState: { state, position: held?.state.position ?? 0, duration: held?.state.duration ?? 0 } }, "*"); } catch { /* the frame has gone */ } };
  const send = (message) => { try { held?.element.contentWindow?.postMessage(message, PLAYER_ORIGINS[PLAYER_PROVIDERS.indexOf(held.provider)]); } catch { /* not loaded yet */ } };
  const lay = () => {
    if (held === null) return;
    const box = frame.getBoundingClientRect();
    const { left, top, wide, tall } = held.place;
    Object.assign(held.element.style, { left: `${Math.round(box.left + left)}px`, top: `${Math.round(box.top + top)}px`, width: `${wide}px`, height: `${tall}px` });
  };
  const close = () => {
    if (held === null) return;
    scope.clearInterval?.(held.timer);
    held.element.remove();
    held = null;
    tell("closed");
  };
  const frameSize = () => { const box = frame.getBoundingClientRect(); return { wide: box.width, tall: box.height }; };
  const OPS = {
    offer: () => ({ providers: [...PLAYER_PROVIDERS], least: PLAYER_LEAST }),
    load(m) {
      const address = playerAddress(m.provider, m.ref, { origin, plain: m.plain === true });
      const place = playerPlace(m.place, frameSize());
      close();
      const element = page.createElement("iframe");
      element.setAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation");
      element.setAttribute("allow", "autoplay; encrypted-media; fullscreen");
      element.setAttribute("referrerpolicy", "strict-origin");
      element.setAttribute("title", m.provider === "youtube" ? "YouTube player" : "SoundCloud player");
      element.dataset.holospacePlayer = m.provider;
      Object.assign(element.style, { position: "fixed", border: "0", zIndex: "40", borderRadius: "12px", background: "#000" });
      held = { provider: m.provider, element, place, state: { position: 0, duration: 0 }, timer: 0 };
      lay();
      element.addEventListener("load", () => { if (held?.element === element) PROTOCOL[held.provider].hello(send); });
      element.src = address;
      (frame.parentNode ?? page.body).appendChild(element);
      // The frame can move under the player (a resized window, a scrolled page): it is laid again, cheaply.
      held.timer = scope.setInterval?.(lay, 250) ?? 0;
      return null;
    },
    place(m) { if (held === null) throw refuse("player.none"); held.place = playerPlace(m.place, frameSize()); lay(); return null; },
    play() { if (held === null) throw refuse("player.none"); PROTOCOL[held.provider].play(send); return null; },
    pause() { if (held === null) throw refuse("player.none"); PROTOCOL[held.provider].pause(send); return null; },
    seek(m) { if (held === null) throw refuse("player.none"); if (!Number.isFinite(m.seconds) || m.seconds < 0 || m.seconds > 864000) throw refuse("player.seek"); PROTOCOL[held.provider].seek(send, m.seconds); return null; },
    volume(m) { if (held === null) throw refuse("player.none"); if (!Number.isFinite(m.level) || m.level < 0 || m.level > 100) throw refuse("player.volume"); PROTOCOL[held.provider].volume(send, Math.round(m.level)); return null; },
    close() { close(); return null; },
  };
  const onMessage = (event) => {
    // The player's own words, read only from its window and its origin.
    if (held !== null && event.source === held.element.contentWindow) {
      if (event.origin !== PLAYER_ORIGINS[PLAYER_PROVIDERS.indexOf(held.provider)]) return;
      const state = PROTOCOL[held.provider].heard(event.data, held.state, send);
      if (state !== null) tell(state);
      return;
    }
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null || "ok" in event.data) return;
    const id = event.data.holospacePlayer;
    if (!Number.isSafeInteger(id)) return;
    const reply = (message) => { try { frame.contentWindow?.postMessage({ holospacePlayer: id, ...message }, "*"); } catch { /* the frame has gone */ } };
    try {
      const op = event.data.op;
      if (typeof op !== "string" || !Object.hasOwn(OPS, op)) throw refuse("player.request");
      reply({ ok: true, value: OPS[op](event.data) });
    } catch (error) {
      reply({ ok: false, error: error?.code ?? "refused" });
    }
  };
  // A new page in the View's frame did not ask for the player the last one held.
  const onLoad = () => close();
  frame.addEventListener?.("load", onLoad);
  scope.addEventListener("message", onMessage);
  return () => { close(); frame.removeEventListener?.("load", onLoad); scope.removeEventListener("message", onMessage); };
}

/** A catalogue address the page will fetch: https, one of CATALOGUE_HOSTS, no credentials or port. Else null. */
export function catalogueAddress(href) {
  if (typeof href !== "string" || href.length > 2048 || !URL.canParse(href)) return null;
  const url = new URL(href);
  if (url.protocol !== "https:" || !CATALOGUE_HOSTS.includes(url.hostname) || url.username || url.password || url.port) return null;
  return url.href;
}

/**
 * The page's side of a View's catalogue reads: { holospaceCatalogue: id, url } from that frame's window, answered
 * { holospaceCatalogue: id, ok, value: text | error }. `url` must pass catalogueAddress. Returns the remover.
 */
export function serveCatalogue(frame, { fetch: get = globalThis.fetch, maximum = CATALOGUE_MAXIMUM, timeout = 8000, busy = 6 } = {}) {
  const scope = frame.ownerDocument?.defaultView ?? globalThis;
  let running = 0;
  const onMessage = async (event) => {
    if (event.source !== frame.contentWindow || typeof event.data !== "object" || event.data === null || "ok" in event.data) return;
    const id = event.data.holospaceCatalogue;
    if (!Number.isSafeInteger(id)) return;
    const reply = (message) => { try { frame.contentWindow?.postMessage({ holospaceCatalogue: id, ...message }, "*"); } catch { /* the frame has gone */ } };
    const address = catalogueAddress(event.data.url);
    if (address === null) return reply({ ok: false, error: "catalogue.address" });
    if (running >= busy) return reply({ ok: false, error: "catalogue.busy" });
    running += 1;
    try {
      const answer = await get(address, { method: "GET", credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", signal: AbortSignal.timeout(timeout) });
      if (!answer.ok) throw refuse(`catalogue.status.${answer.status}`);
      const text = await answer.text();
      if (text.length > maximum) throw refuse("catalogue.size");
      reply({ ok: true, value: text });
    } catch (error) {
      reply({ ok: false, error: typeof error?.code === "string" ? error.code : "catalogue.unreachable" });
    } finally { running -= 1; }
  };
  scope.addEventListener("message", onMessage);
  return () => scope.removeEventListener("message", onMessage);
}
