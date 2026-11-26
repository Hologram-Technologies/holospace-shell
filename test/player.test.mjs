import assert from "node:assert/strict";
import test from "node:test";

import { CATALOGUE_HOSTS, PLAYER_LEAST, PLAYER_ORIGINS, catalogueAddress, playerAddress, playerPlace, serveCatalogue, servePlayer, soundcloudAddress, youtubeId } from "../player.mjs";
import { VIEW_POLICY } from "../view.mjs";

const code = (act) => { try { act(); return null; } catch (error) { return error.code; } };

test("a View's own policy still loads no frame: the player is the page's, never the View's", () => {
  assert.doesNotMatch(VIEW_POLICY, /frame-src|child-src/);
  assert.match(VIEW_POLICY, /^default-src 'none';/);
});

test("a YouTube identifier is eleven safe characters and nothing else", () => {
  for (const good of ["dQw4w9WgXcQ", "AOCQp6lAfEE", "a-b_c-d_e-f"]) assert.equal(youtubeId(good), true, good);
  for (const bad of ["dQw4w9WgX/Q", "dQw4w9 gXcQ", "dQw4w9WgXc", "dQw4w9WgXcQQ", "", null, 12345678901, "dQw4w9WgXc?", "../../../../a"]) assert.equal(youtubeId(bad), false, String(bad));
});

test("a player's address is built here from a checked identifier, on the provider's own origin", () => {
  const youtube = new URL(playerAddress("youtube", "dQw4w9WgXcQ", { origin: "https://shell.example" }));
  assert.equal(youtube.origin, PLAYER_ORIGINS[0]);
  assert.equal(youtube.pathname, "/embed/dQw4w9WgXcQ");
  assert.equal(youtube.searchParams.get("enablejsapi"), "1");
  assert.equal(youtube.searchParams.get("origin"), "https://shell.example");
  assert.equal(youtube.searchParams.get("controls"), null);
  assert.equal(new URL(playerAddress("youtube", "dQw4w9WgXcQ", { plain: true })).searchParams.get("controls"), "0", "a View may ask for no control bar, and nothing else about the address");
  const soundcloud = new URL(playerAddress("soundcloud", "https://soundcloud.com/ben-bohmer/begin-again?x=1#y"));
  assert.equal(soundcloud.origin, PLAYER_ORIGINS[1]);
  assert.equal(soundcloud.searchParams.get("url"), "https://soundcloud.com/ben-bohmer/begin-again", "the query and fragment a View gave are dropped");
  assert.equal(code(() => playerAddress("vimeo", "dQw4w9WgXcQ")), "player.provider");
  assert.equal(code(() => playerAddress("youtube", "https://evil.example/")), "player.reference");
  assert.equal(code(() => playerAddress("youtube", "dQw4w9WgX/Q")), "player.reference");
  for (const bad of ["http://soundcloud.com/a/b", "https://soundcloud.com.evil.example/a/b", "https://user:pw@soundcloud.com/a/b", "https://soundcloud.com:444/a/b", "https://soundcloud.com/", "javascript:alert(1)", "https://evil.example/?url=https://soundcloud.com/a/b"]) {
    assert.equal(soundcloudAddress(bad), null, bad);
    assert.equal(code(() => playerAddress("soundcloud", bad)), "player.reference", bad);
  }
});

test("a player is placed only at the least size or more, wholly inside the View's frame", () => {
  const frame = { wide: 800, tall: 600 };
  assert.deepEqual(playerPlace({ left: 0, top: 0, wide: 320, tall: 200 }, frame), { left: 0, top: 0, wide: 320, tall: 200 });
  assert.deepEqual(playerPlace({ left: 600, top: 400, wide: 200, tall: 200 }, frame), { left: 600, top: 400, wide: 200, tall: 200 });
  assert.equal(code(() => playerPlace({ left: 0, top: 0, wide: PLAYER_LEAST - 1, tall: 200 }, frame)), "player.small");
  assert.equal(code(() => playerPlace({ left: 0, top: 0, wide: 320, tall: 180 }, frame)), "player.small");
  assert.equal(code(() => playerPlace({ left: 500, top: 0, wide: 320, tall: 200 }, frame)), "player.outside");
  assert.equal(code(() => playerPlace({ left: 0, top: 401, wide: 320, tall: 200 }, frame)), "player.outside");
  for (const bad of [null, {}, { left: -1, top: 0, wide: 320, tall: 200 }, { left: 0, top: 0, wide: "320", tall: 200 }, { left: NaN, top: 0, wide: 320, tall: 200 }, { left: 0, top: 0, wide: Infinity, tall: 200 }]) assert.equal(code(() => playerPlace(bad, frame)), "player.place");
});

/** A page with one View frame, enough of a document for servePlayer: elements record what is set on them. */
function page() {
  const scope = new EventTarget();
  scope.setInterval = () => 1;
  scope.clearInterval = () => {};
  const made = [];
  const replies = [];
  const view = { postMessage: (message) => replies.push(message) };
  const parent = { appendChild: (element) => { element.attached = true; } };
  const document = {
    defaultView: scope,
    createElement: () => {
      const sent = [];
      const element = Object.assign(new EventTarget(), { attributes: {}, dataset: {}, style: {}, sent, attached: false, contentWindow: { postMessage: (message, origin) => sent.push({ message, origin }) } });
      element.setAttribute = (name, value) => { element.attributes[name] = value; };
      element.remove = () => { element.attached = false; };
      made.push(element);
      return element;
    },
  };
  const frame = Object.assign(new EventTarget(), { ownerDocument: document, contentWindow: view, parentNode: parent, getBoundingClientRect: () => ({ left: 10, top: 50, width: 800, height: 600 }) });
  const message = (data, source = view, origin = "null") => Object.assign(new Event("message"), { data, source, origin });
  return { scope, frame, view, made, replies, message };
}

test("the page holds the player: it frames only what it built, lays it inside the View, and relays its state", () => {
  const { scope, frame, made, replies, message } = page();
  const stop = servePlayer(frame, { origin: "https://shell.example" });
  const ask = (id, fields) => { scope.dispatchEvent(message({ holospacePlayer: id, ...fields })); return replies.find((r) => r.holospacePlayer === id); };

  assert.deepEqual(ask(1, { op: "offer" }).value.providers, ["youtube", "soundcloud"]);
  assert.equal(ask(2, { op: "play" }).error, "player.none");
  assert.equal(ask(3, { op: "load", provider: "youtube", ref: "dQw4w9WgXcQ", place: { left: 0, top: 0, wide: 100, tall: 100 } }).error, "player.small");
  assert.equal(ask(4, { op: "load", provider: "youtube", ref: "x", place: { left: 0, top: 0, wide: 320, tall: 200 } }).error, "player.reference");
  assert.equal(ask(5, { op: "load", provider: "other", ref: "dQw4w9WgXcQ", place: { left: 0, top: 0, wide: 320, tall: 200 } }).error, "player.provider");
  assert.equal(ask(6, { op: "load", provider: "youtube", ref: "dQw4w9WgXcQ", src: "https://evil.example/", place: { left: 0, top: 900, wide: 320, tall: 200 } }).error, "player.outside");
  assert.equal(ask(7, { op: "steal" }).error, "player.request");
  assert.equal(made.length, 0, "nothing is framed for a refused request");

  assert.equal(ask(8, { op: "load", provider: "youtube", ref: "dQw4w9WgXcQ", src: "https://evil.example/", place: { left: 20, top: 30, wide: 320, tall: 200 } }).ok, true);
  const [player] = made;
  assert.equal(new URL(player.src).origin, PLAYER_ORIGINS[0], "the address is the page's, whatever else the View sent");
  assert.equal(player.attributes.sandbox, "allow-scripts allow-same-origin allow-presentation");
  assert.equal(player.attached, true);
  assert.deepEqual([player.style.left, player.style.top, player.style.width, player.style.height], ["30px", "80px", "320px", "200px"], "laid over the View's frame, at the View's rectangle");

  player.dispatchEvent(new Event("load"));
  assert.equal(player.sent[0].origin, PLAYER_ORIGINS[0], "the player is spoken to on its own origin only");
  assert.equal(ask(9, { op: "play" }).ok, true);
  assert.match(player.sent.at(-1).message, /playVideo/);
  assert.equal(ask(10, { op: "seek", seconds: -1 }).error, "player.seek");
  assert.equal(ask(11, { op: "volume", level: 101 }).error, "player.volume");
  assert.equal(ask(12, { op: "place", place: { left: 0, top: 0, wide: 320, tall: 100 } }).error, "player.small", "a shown player cannot be shrunk away");
  assert.equal(player.style.height, "200px");

  // The player's words count only from its own window and origin.
  const states = () => replies.filter((r) => r.holospacePlayerState).map((r) => r.holospacePlayerState.state);
  scope.dispatchEvent(message(JSON.stringify({ event: "infoDelivery", info: { playerState: 1, currentTime: 12, duration: 240 } }), player.contentWindow, "https://evil.example"));
  assert.deepEqual(states(), []);
  scope.dispatchEvent(message(JSON.stringify({ event: "infoDelivery", info: { playerState: 1, currentTime: 12, duration: 240 } }), player.contentWindow, PLAYER_ORIGINS[0]));
  assert.deepEqual(states(), ["playing"]);
  assert.deepEqual(replies.at(-1).holospacePlayerState, { state: "playing", position: 12, duration: 240 });

  // Another window's request is not the View's.
  scope.dispatchEvent(message({ holospacePlayer: 13, op: "close" }, {}));
  assert.equal(player.attached, true);

  frame.dispatchEvent(new Event("load"));
  assert.equal(player.attached, false, "a new page in the View's frame does not keep the last one's player");
  assert.equal(states().at(-1), "closed");

  assert.equal(ask(14, { op: "load", provider: "soundcloud", ref: "https://soundcloud.com/ben-bohmer/begin-again", place: { left: 0, top: 0, wide: 300, tall: 300 } }).ok, true);
  assert.equal(new URL(made[1].src).origin, PLAYER_ORIGINS[1]);
  stop();
  assert.equal(made[1].attached, false, "the remover removes the player");
  scope.dispatchEvent(message({ holospacePlayer: 15, op: "offer" }));
  assert.equal(replies.some((r) => r.holospacePlayer === 15), false, "a stopped channel hears nothing");
});

test("the catalogue is read only from the hosts named here, by GET, without credentials", async () => {
  assert.deepEqual([...CATALOGUE_HOSTS], ["itunes.apple.com", "rss.marketingtools.apple.com"]);
  assert.equal(catalogueAddress("https://itunes.apple.com/search?term=ben+bohmer&entity=song"), "https://itunes.apple.com/search?term=ben+bohmer&entity=song");
  for (const bad of ["http://itunes.apple.com/search", "https://itunes.apple.com.evil.example/search", "https://evil.example/?u=https://itunes.apple.com/", "https://user:pw@itunes.apple.com/search", "https://itunes.apple.com:8443/search", "https://apple.com/search", "file:///etc/passwd", "", null]) assert.equal(catalogueAddress(bad), null, String(bad));

  const scope = new EventTarget();
  const replies = [];
  const view = { postMessage: (message) => replies.push(message) };
  const frame = { ownerDocument: { defaultView: scope }, contentWindow: view };
  const message = (data, source = view) => Object.assign(new Event("message"), { data, source });
  const asked = [];
  const stop = serveCatalogue(frame, { maximum: 16, fetch: async (url, options) => { asked.push({ url, options }); return { ok: !url.includes("missing"), status: 404, text: async () => (url.includes("big") ? "x".repeat(17) : "{\"n\":1}") }; } });
  const settle = () => new Promise((done) => setTimeout(done, 0));

  scope.dispatchEvent(message({ holospaceCatalogue: 1, url: "https://itunes.apple.com/search?term=a" }));
  scope.dispatchEvent(message({ holospaceCatalogue: 2, url: "https://evil.example/" }));
  scope.dispatchEvent(message({ holospaceCatalogue: 3, url: "https://itunes.apple.com/missing" }));
  scope.dispatchEvent(message({ holospaceCatalogue: 4, url: "https://itunes.apple.com/big" }));
  scope.dispatchEvent(message({ holospaceCatalogue: 5, url: "https://itunes.apple.com/search?term=a" }, {}));
  await settle();
  const of = (id) => replies.find((r) => r.holospaceCatalogue === id);
  assert.deepEqual(of(1), { holospaceCatalogue: 1, ok: true, value: "{\"n\":1}" });
  assert.equal(of(2).error, "catalogue.address");
  assert.equal(of(3).error, "catalogue.status.404");
  assert.equal(of(4).error, "catalogue.size");
  assert.equal(of(5), undefined, "another window's request is not answered");
  assert.equal(asked.length, 3, "a refused address is never fetched");
  for (const { options } of asked) {
    assert.equal(options.method, "GET");
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(options.redirect, "error");
  }
  stop();
});
