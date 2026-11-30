// The person's devices in Chromium, Firefox and WebKit (Phase 1.7, A4; relay.mjs, device-sync.mjs). Two browser
// contexts stand in for two devices, each with storage of its own, both on space.html with the same app. Each is told
// to use a relay stub on this machine's loopback (the setting, kept in the store and admitted by the page's policy),
// which answers as ntfy does: POST /<topic>, GET /<topic>/json?poll=1, a WebSocket on /<topic>/ws. Nothing here talks
// to ntfy.sh. The second joins the first's Prism ID through the frame's own link and six-digit code, then:
//   - the two find a direct path over WebRTC, signalled on the relay, and a stored object moves over the data channel,
//     with no request to the relay from the moment the path is open until it has arrived (where the engine has WebRTC);
//   - with the direct path blocked (no route: ICE may use relay candidates only, and there is no TURN server), they
//     fall back, and the object goes over the relay, sealed;
//   - with relaying turned off, nothing reaches the relay and sharing is refused.
// Playwright is taken from the global install (PLAYWRIGHT_MODULE overrides where). Run `npm run precache` first.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { labelOf } from "../store.mjs";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".css": "text/css", ".holo": "application/octet-stream", ".wasm": "application/wasm", ".jpg": "image/jpeg" };

const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname.replace(/\/$/, "/index.html");
    if (pathname === "/ide.json" || pathname === "/origin.json") { response.statusCode = 404; return response.end("none"); }
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    const body = await readFile(path);
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(body);
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;

// The relay stub: ntfy's three calls, in memory, every request recorded. A WebSocket is answered by hand (RFC 6455):
// the handshake, then each new message on its topic as one unmasked text frame.
function relayStub() {
  const topics = new Map();
  const sockets = new Set();
  const log = [];
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST" };
  const frameOf = (text) => {
    const payload = Buffer.from(text);
    const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : payload.length < 65536 ? Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(payload.length), 2); return b; })();
    return Buffer.concat([head, payload]);
  };
  const relay = createServer((request, response) => {
    const at = new URL(request.url, "http://relay");
    const name = at.pathname.split("/")[1];
    if (request.method === "OPTIONS") return response.writeHead(204, cors).end();
    log.push({ method: request.method, path: at.pathname, at: Date.now() });
    if (request.method === "POST") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const message = Buffer.concat(chunks).toString("utf8");
        topics.set(name, [...(topics.get(name) ?? []), message]);
        const event = JSON.stringify({ event: "message", message });
        for (const socket of sockets) if (socket.name === name) socket.raw.write(frameOf(event));
        response.writeHead(200, { ...cors, "content-type": "application/json" }).end("{}");
      });
      return;
    }
    if (request.method === "GET" && at.pathname.endsWith("/json")) {
      const body = (topics.get(name) ?? []).map((message) => JSON.stringify({ event: "message", message })).join("\n");
      return response.writeHead(200, { ...cors, "content-type": "application/x-ndjson" }).end(body);
    }
    response.writeHead(404, cors).end();
  });
  relay.on("upgrade", (request, raw) => {
    const at = new URL(request.url, "http://relay");
    log.push({ method: "WS", path: at.pathname, at: Date.now() });
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    raw.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const socket = { name: at.pathname.split("/")[1], raw };
    sockets.add(socket);
    // What the browser sends is only its close; the stub ends the socket then.
    raw.on("data", (data) => { if ((data[0] & 0x0f) === 0x8) raw.end(); });
    raw.on("close", () => sockets.delete(socket));
    raw.on("error", () => sockets.delete(socket));
  });
  return {
    log,
    // What the relay was handed, opened as far as the relay can open it: stitch's frames put together, and the bus's
    // envelope read. What is inside is the page's sealed text.
    carried() {
      const whole = new Map();
      for (const messages of topics.values()) for (const message of messages) {
        const frame = JSON.parse(message);
        const key = `${frame.s} ${frame.m}`;
        if (!whole.has(key)) whole.set(key, { count: frame.n, parts: new Map() });
        whole.get(key).parts.set(frame.i, Buffer.from(frame.x, "base64url"));
      }
      // A message whose frames are still on their way is left out.
      return [...whole.values()].filter(({ count, parts }) => parts.size === count)
        .map(({ count, parts }) => Buffer.concat(Array.from({ length: count }, (_, i) => parts.get(i))))
        .map((bytes) => Buffer.from(JSON.parse(bytes.toString("utf8")).bytes, "base64url").toString("utf8"));
    },
    listen: () => new Promise((done) => relay.listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${relay.address().port}`))),
    close: () => { for (const socket of sockets) socket.raw.destroy(); relay.close(); },
  };
}

const loan = labelOf(new Uint8Array(await readFile(join(root, "fixtures/evaluator-loan.holo"))));
const page = `${url}space.html#app=${loan}&holo=./fixtures/evaluator-loan.holo`;

// The direct path blocked: ICE may use relay candidates only, and no TURN server is named, so there is no route.
const NO_ROUTE = () => {
  const Real = window.RTCPeerConnection;
  if (!Real) return;
  window.RTCPeerConnection = class extends Real { constructor(config = {}) { super({ ...config, iceTransportPolicy: "relay" }); } };
};

// The frame fetches its panels and Prism ID from where it is published (frame/build.mjs bakes the site's address in):
// they are answered from this build's frame/published/, which is what the site would serve once released.
const PUBLISHED = "https://hologram-technologies.github.io/holospace-shell/frame/published/";
// The service worker is kept out: a request it answers is not one the context's route sees (Playwright), and opening
// an app does not need it.
async function device(browser, relayUrl) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  await context.route(`${PUBLISHED}**`, async (route) => {
    const path = resolve(root, "frame/published", "." + new URL(route.request().url()).pathname.slice(new URL(PUBLISHED).pathname.length - 1));
    try { await route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "content-type": types[extname(path)] ?? "application/octet-stream" }, body: await readFile(path) }); } catch { await route.fulfill({ status: 404, body: "" }); }
  });
  const tab = await context.newPage();
  const errors = [];
  // Playwright's own blocking of service workers throws in the View's opaque sandbox; that is the harness, not the page.
  tab.on("pageerror", (error) => { if (!/Service ?worker is disabled because the context is sandboxed/i.test(String(error))) errors.push(String(error)) && (errors.stacks ??= []).push(String(error.stack)); });
  await tab.goto(page);
  await tab.waitForFunction(() => window.holospace?.ready === true && window.holospace.devices, null, { timeout: 90_000 });
  const chosen = await tab.evaluate((relay) => window.holospace.devices.choose({ relay }).then((s) => s.relay), relayUrl);
  assert.equal(chosen, relayUrl);
  // The visitor's first key press: the frame makes the Prism ID, with nothing to click.
  await tab.keyboard.press("Shift");
  await tab.locator("#account.signed-in").waitFor({ timeout: 30_000 });
  return { context, tab, errors };
}
const account = (tab) => tab.evaluate(() => document.querySelector("prism-frame").account);
const peers = (tab) => tab.evaluate(() => window.holospace.devices.peers());

// The second device joins the first's Prism ID: a link, then the six digits, as identity/test.mjs does it.
async function joinId(first, second) {
  await second.locator("#account").click();
  await second.locator("#account-join").click();
  await first.locator("#account").click();
  await first.locator("#account-link").click();
  await first.locator("#account-offer").waitFor({ timeout: 15_000 });
  const uri = await first.locator("#account-offer").textContent();
  await second.locator("#account-uri").fill(uri);
  await second.locator("#account-join-go").click();
  await second.locator("#account-join-code").waitFor({ timeout: 15_000 });
  const code = /(\d{6})/.exec(await second.locator("#account-join-code").textContent())[1];
  await first.locator("#account-code").waitFor({ timeout: 15_000 });
  await first.locator("#account-code").fill(code);
  await first.locator("#account-accept").click();
  const id = (await account(first)).id;
  await second.waitForFunction((want) => document.querySelector("prism-frame").account?.id === want, id, { timeout: 20_000 });
  await first.keyboard.press("Escape");
  await second.keyboard.press("Escape");
  return id;
}

for (const name of (process.env.ENGINES ?? "chromium,firefox,webkit").split(",")) {
  test(`${name}: two devices of one Prism ID sync a stored object directly, fall back to the relay, and keep off the relay when it is off`, { timeout: 300_000 }, async (t) => {
    const stub = relayStub();
    const relayUrl = await stub.listen();
    const browser = await playwright[name].launch();
    // A step that never settles outlives the test's time limit, and the browser it waits on would then keep this file
    // from ever ending (CI ran two hours with nothing said). At the limit the browser and the relay are closed, so
    // what was waiting fails, and the step it was at is said.
    let at = "the first device";
    let finished = false; // the signal is also raised when the test ends as it should
    t.signal.addEventListener("abort", () => { if (finished) return; console.log(`# ${name}: the time limit passed at: ${at}`); browser.close().catch(() => {}); stub.close(); });
    try {
      const a = await device(browser, relayUrl);
      const b = await device(browser, relayUrl);
      const id = await joinId(a.tab, b.tab);
      assert.notEqual((await account(a.tab)).key, (await account(b.tab)).key, "two devices");
      // Both pages' sync runs on the joined id; starting again finds each other.
      for (const d of [a, b]) await d.tab.evaluate(() => window.holospace.devices.start());
      const rtc = await a.tab.evaluate(() => typeof RTCPeerConnection === "function");
      t.diagnostic(`${name}: RTCPeerConnection ${rtc ? "present" : "absent"}`);

      const step = (what) => { at = what; if (process.env.DEVICES_TRACE) console.error(`${name} ${new Date().toISOString()} ${what}`); };
      step("joined");
      // 1. The direct path.
      const settled = (tab) => tab.waitForFunction(() => window.holospace.devices.peers().some((p) => p.path === "direct" || p.path === "relay"), null, { timeout: 30_000 });
      await Promise.all([settled(a.tab), settled(b.tab)]);
      const direct = (await peers(a.tab)).some((p) => p.path === "direct") && (await peers(b.tab)).some((p) => p.path === "direct");
      t.diagnostic(`${name}: direct path ${direct ? "open" : "not open"}: a ${JSON.stringify(await peers(a.tab))}, b ${JSON.stringify(await peers(b.tab))}`);
      if (rtc) assert.equal(direct, true, `${name} has WebRTC: the two devices reach each other directly on loopback`);
      if (direct) {
        const before = stub.log.length;
        const object = `an object kept on the first device, ${name}, ${Date.now()}`;
        const shared = await a.tab.evaluate((text) => window.holospace.devices.share(new TextEncoder().encode(text)), object);
        assert.deepEqual(shared.direct, [(await account(b.tab)).key]);
        assert.equal(shared.relay, false, "nothing went to the relay");
        await b.tab.waitForFunction((label) => window.holospace.devices.received.some((r) => r.label === label), shared.label, { timeout: 20_000 });
        assert.deepEqual(stub.log.slice(before), [], "no request reached the relay from the open path to the object's arrival");
        const got = await b.tab.evaluate((label) => ({ received: window.holospace.devices.received.find((r) => r.label === label), has: null }), shared.label);
        assert.equal(got.received.via, "direct");
        assert.equal(await b.tab.evaluate((label) => window.holospace.devices.has(label), shared.label), true, "kept in the second device's store");
        assert.equal(shared.label, labelOf(new TextEncoder().encode(object)));
      }

      step("direct done");
      // 2. The direct path blocked: both fall back to the relay, and the object goes over it, sealed.
      for (const d of [a, b]) await d.tab.evaluate(`(${NO_ROUTE})()`);
      // Choosing the same relay again starts device sync again, now with no route.
      for (const d of [a, b]) await d.tab.evaluate((relay) => window.holospace.devices.choose({ relay }), relayUrl);
      const fallen = (tab) => tab.waitForFunction(() => window.holospace.devices.peers().some((p) => p.path === "relay"), null, { timeout: 40_000 });
      try { await Promise.all([fallen(a.tab), fallen(b.tab)]); } catch (error) {
        for (const d of [a, b]) t.diagnostic(JSON.stringify({ peers: await peers(d.tab), trail: await d.tab.evaluate(() => window.holospace.devices.trail()) }));
        throw error;
      }
      const posted = stub.log.filter((r) => r.method === "POST").length;
      const object = `an object for the relay, ${name}, ${Date.now()}`;
      const shared = await a.tab.evaluate((text) => window.holospace.devices.share(new TextEncoder().encode(text)), object);
      assert.deepEqual(shared.direct, []);
      assert.equal(shared.relay, true);
      await b.tab.waitForFunction((label) => window.holospace.devices.received.some((r) => r.label === label && r.via === "relay"), shared.label, { timeout: 30_000 });
      assert.ok(stub.log.filter((r) => r.method === "POST").length > posted, "the object went to the relay");
      const relayed = shared.label;
      assert.equal(await b.tab.evaluate((label) => window.holospace.devices.has(label), shared.label), true);
      // The relay saw no plaintext: opened as far as it can open them, its messages are sealed text alone, with no
      // signal, no object part and none of the object's bytes in the clear.
      const carried = stub.carried();
      assert.ok(carried.length > 0);
      for (const text of carried) {
        assert.doesNotMatch(text, /holospace\/(signal|sync)\/1|v=0|a=fingerprint/, "no signal or object part in the clear");
        assert.ok(!text.includes(Buffer.from(object).toString("base64url").slice(0, 24)) && !text.includes(object), "none of the object's bytes");
      }

      step("relay done");
      // 3. Relaying off: sharing is refused, and nothing reaches the relay. The second device is closed first, so
      // whatever reaches the relay from here is the first device's.
      const second = (await account(b.tab)).id;
      await b.context.close();
      step("second closed");
      // What was already on its way (the last signals of step 2) is let arrive first.
      for (let last = -1; last !== stub.log.length; ) { last = stub.log.length; await a.tab.waitForTimeout(1500); }
      const quiet = stub.log.length;
      const off = await a.tab.evaluate(() => window.holospace.devices.choose({ relay: null }).then((s) => s.relay));
      assert.equal(off, null);
      const refused = await a.tab.evaluate(() => window.holospace.devices.share(new TextEncoder().encode("never sent")).then(() => "sent", (error) => error.code));
      assert.equal(refused, "sync.off");
      await a.tab.evaluate(() => document.querySelector("prism-frame").appChannel(() => {}).then((c) => c.send({ probe: true })));
      await a.tab.waitForTimeout(1000);
      assert.deepEqual(stub.log.slice(quiet).filter((r) => r.method !== "WS"), [], "nothing reached the relay once it was off");
      assert.equal(await a.tab.evaluate(() => window.holospace.devices.setting().relay), null, "kept");
      step("off checked");
      // Kept in the store across a reload.
      await a.tab.reload();
      await a.tab.waitForFunction(() => window.holospace?.ready === true && window.holospace.devices, null, { timeout: 90_000 });
      // Only where the engine kept this context's storage across the reload: the object step 2 kept is the witness.
      if (await a.tab.evaluate((label) => window.holospace.devices.has(label), relayed)) {
        assert.deepEqual(await a.tab.evaluate(() => window.holospace.devices.setting()), { relay: null, ice: [], kept: "chosen" });
        assert.match(await a.tab.locator("#relay-now").textContent(), /Relaying is off/);
      } else t.diagnostic(`${name}: the context's storage was not kept across a reload, so the kept setting is not checked here`);
      if (a.errors.length + b.errors.length) t.diagnostic(JSON.stringify([...(a.errors.stacks ?? []), ...(b.errors.stacks ?? [])]));
      assert.deepEqual([...a.errors, ...b.errors], []);
      assert.equal(id, second);
    } finally {
      finished = true;
      await browser.close();
      stub.close();
    }
  });
}

test.after(() => server.close());
