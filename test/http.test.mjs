// Virtual HTTP servers (http.mjs) under Node, with the real pinned kernel: each request is put to the kernel's
// request routing (HK-13) and served only on "serve"; a request is pinned to a build when it starts, so a replace
// never mixes builds; a handler is linked by the kernel's imports word (HK-10). The component is
// fixtures/http/one.wasm and two.wasm (node fixtures/http/build.mjs --check rebuilds them and compares).
import assert from "node:assert/strict";
import test from "node:test";
import { bytes, json, kernels, reference, SPECS } from "./helpers.mjs";
import { httpServers, servedPath, SERVED } from "../http.mjs";
import { wasiWorkers } from "../wasi.mjs";
import { fetchJco } from "../wasi/fetch-jco.mjs";

// The pinned jco files the host transpiles with, fetched here too: test files run in parallel, and this one must not
// depend on another having fetched them first (a fresh CI machine has none).
await fetchJco();

const one = await bytes("../fixtures/http/one.wasm");
const two = await bytes("../fixtures/http/two.wasm");
const probe = await bytes("../fixtures/wasi/probe.wasm");
const listing = await json("../fixtures/http/fixtures.json");
const routing = reference(await json(SPECS.routing));
const A = `blake3:${"a".repeat(64)}`;
const B = `blake3:${"b".repeat(64)}`;
const C = `blake3:${"c".repeat(64)}`;
const servers = () => httpServers({ route: kernels.routing.decide, imports: kernels.programImports.decide });
const text = async (response) => ({ status: response.status, build: response.headers.get("x-build"), route: response.headers.get("x-holospace-route"), body: await response.text() });
const until = async (condition, ms = 20000) => { const end = Date.now() + ms; while (!condition()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((done) => setTimeout(done, 2)); } };

test("the fixtures are the components fixtures.json names", async () => {
  const { blake3Hex } = await import("../hash.mjs");
  assert.equal(`blake3:${blake3Hex(one)}`, listing.components["one.wasm"].blake3);
  assert.equal(`blake3:${blake3Hex(two)}`, listing.components["two.wasm"].blake3);
});

test("a served path names a holospace by its κ, and nothing else is one", () => {
  assert.deepEqual(servedPath(`${SERVED}${A}/echo?x=1`), { space: A, path: "/echo?x=1" });
  assert.deepEqual(servedPath(`https://example.org${SERVED}${A}`), { space: A, path: "/" });
  assert.equal(servedPath("/~/hello-http/"), null, "an app's name is not a holospace");
  assert.equal(servedPath(`/~/${"a".repeat(64)}/`), null);
  assert.equal(servedPath("/echo"), null);
});

test("an HTTP app answers its routes, and every answer is the kernel's", async () => {
  const http = servers();
  const a = http.server(A);
  const started = await a.replace(one);
  assert.deepEqual([started.replaced, started.started, started.label, started.url], [true, true, listing.components["one.wasm"].blake3, `${SERVED}${A}/`]);
  assert.deepEqual(a.serving().current.linked, ["cli", "clocks", "io"], "linked to what the kernel allowed, and no network");

  const page = await text(await http.request(`${SERVED}${A}/`));
  assert.equal(page.status, 200);
  assert.equal(page.route, "serve");
  assert.match(page.body, /hello from build <span id="build">one<\/span>/);
  const echo = await text(await http.request(`${SERVED}${A}/echo?x=1`, { method: "POST", body: "ping", headers: { "x-test": "yes" } }));
  assert.deepEqual([echo.status, echo.body], [200, "POST /echo?x=1 build one\nping"]);
  const streamed = await text(await http.request(`${SERVED}${A}/stream?n=3`));
  assert.deepEqual(streamed.body.trim().split("\n"), ["build one line 1 of 3", "build one line 2 of 3", "build one line 3 of 3"]);
  const missing = await text(await http.request(`${SERVED}${A}/nowhere`));
  assert.deepEqual([missing.status, missing.route, missing.body], [404, "serve", "no route /nowhere in build one\n"], "the app's own 404 is served");
  const own = await text(await a.request("/echo", { method: "PUT", body: new Uint8Array([104, 105]) }));
  assert.equal(own.body, "PUT /echo build one\nhi", "a holospace asks its own server by its path");
  assert.equal((await http.request("/echo")).status, 400, "a path that names no holospace");
});

test("a holospace never answers for another, though both run the same app", async () => {
  const http = servers();
  await http.server(A).replace(one, { name: "hello-http" });
  await http.server(B).replace(one, { name: "hello-http" });
  const fromA = await http.request(`${SERVED}${B}/`, { from: A });
  assert.equal(fromA.status, 403, "A's bridge asked for B's κ");
  const typed = await fromA.json();
  assert.deepEqual([typed.code, typed.answer, typed.line], ["route.refuse", "refuse", "other present current"]);
  assert.equal(typed.line.split(" ").length, 3);
  assert.equal(await routing({ space: "other", handler: "present", build: "current" }), "refuse");
  const page = await text(await http.request(`${SERVED}${B}/`));
  assert.deepEqual([page.status, page.build], [200, "one"], "the page itself reaches B at B's κ");
  assert.equal((await http.server(A).request(`${SERVED}${B}/echo`)).status, 403, "A's own request naming B");
});

test("a holospace with no handler answers none; a component that is no handler never becomes one", async () => {
  const http = servers();
  const none = await http.request(`${SERVED}${C}/`);
  assert.deepEqual([none.status, (await none.json()).line], [404, "own absent current"]);
  const c = http.server(C);
  const refused = await c.replace(probe);
  assert.deepEqual([refused.replaced, refused.reason], [false, "http.component"], "wasi:cli/run is not a handler");
  assert.equal((await http.request(`${SERVED}${C}/`)).status, 404);
  const strict = httpServers({ route: kernels.routing.decide, imports: (line) => (line.startsWith("io ") ? "refuse" : kernels.programImports.decide(line)) });
  const unlinked = await strict.server(C).replace(one);
  assert.deepEqual([unlinked.replaced, unlinked.reason], [false, "wasi.refused"], "the kernel's imports word decides what a handler is linked to");
  assert.equal((await strict.request(`${SERVED}${C}/`)).status, 404);
});

test("a replace pins each request to one build: the candidate never answers before it replaces, a stale one never after", async () => {
  const http = servers();
  const a = http.server(A);
  const first = await a.replace(one);
  const replacing = a.replace(two);
  await until(() => a.serving().candidate !== null);
  const candidate = a.serving().candidate.label;
  assert.equal(candidate, listing.components["two.wasm"].blake3);
  const during = await text(await http.request(`${SERVED}${A}/`));
  assert.deepEqual([during.status, during.build], [200, "one"], "while two is a candidate, one answers");
  const asked = await http.request(`${SERVED}${A}/`, { build: candidate });
  assert.deepEqual([asked.status, (await asked.json()).line], [403, "own present candidate"], "a candidate asked by name is refused");
  const done = await replacing;
  assert.deepEqual([done.replaced, done.started], [true, false]);
  const after = await text(await http.request(`${SERVED}${A}/`));
  assert.deepEqual([after.status, after.build], [200, "two"]);
  const stale = await http.request(`${SERVED}${A}/`, { build: first.label });
  assert.deepEqual([stale.status, (await stale.json()).line], [403, "own present stale"], "the replaced build never answers again");
  assert.deepEqual(a.serving().stale.map((build) => build.label), [first.label]);
});

test("a replace mid-stream: the response finishes on the old build, and the next request is the new", async () => {
  const http = servers();
  const a = http.server(A);
  await a.replace(one);
  const response = await http.request(`${SERVED}${A}/stream?n=400`);
  assert.equal(response.headers.get("x-holospace-build"), listing.components["one.wasm"].blake3);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let seen = decoder.decode((await reader.read()).value, { stream: true });
  const replaced = await a.replace(two);
  assert.equal(replaced.replaced, true);
  for (;;) { const { done, value } = await reader.read(); if (done) break; seen += decoder.decode(value, { stream: true }); }
  const lines = seen.trim().split("\n");
  assert.equal(lines.length, 400);
  assert.ok(lines.every((line) => line.startsWith("build one ")), "every line of the stream is the old build's");
  const next = await text(await http.request(`${SERVED}${A}/stream?n=2`));
  assert.deepEqual(next.body.trim().split("\n"), ["build two line 1 of 2", "build two line 2 of 2"]);
});

test("limits: a request's body, a response's body, and a wait the engine cannot make", async () => {
  const http = httpServers({ route: kernels.routing.decide, imports: kernels.programImports.decide, limits: { requestBytes: 1024, responseBytes: 4096 } });
  await http.server(A).replace(one);
  const large = await http.request(`${SERVED}${A}/echo`, { method: "POST", body: new Uint8Array(2048) });
  assert.deepEqual([large.status, (await large.json()).code], [413, "http.limit"]);
  const long = await http.request(`${SERVED}${A}/stream?n=1000`);
  assert.equal(long.status, 200);
  await assert.rejects(long.text(), (error) => error.code === "http.limit");
  if (typeof WebAssembly.Suspending !== "function") {
    const waits = await http.request(`${SERVED}${A}/stream?n=2&ms=10`);
    await assert.rejects(waits.text(), (error) => error.code === "wasi.blocking", "a sleep without JSPI is refused, not spun");
  }
});

test("the library: a holospace serves at /~/<its κ>/, and another holospace's request for it is refused", async () => {
  const { memoryBacking, openHolospace } = await import("../holospace.mjs");
  const { readFile } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const holospace = await openHolospace({ base: new URL("../", import.meta.url), fetchBytes: async (url) => new Uint8Array(await readFile(fileURLToPath(url))), backing: memoryBacking() });
  const first = await holospace.app({ address: `blake3:${"1".repeat(64)}` });
  const second = await holospace.app({ address: `blake3:${"2".repeat(64)}` });
  assert.notEqual(first.id, second.id);
  assert.equal(first.url, `${SERVED}${first.id}/`);
  const told = [];
  first.on("server-ready", (event) => told.push(event));
  assert.equal((await first.serve(one)).started, true);
  assert.deepEqual(told.map((event) => ({ ...event })), [{ space: first.id, url: first.url, type: "server-ready" }], "server-ready is told once the server has started");
  assert.equal((await second.serve(one)).started, true);
  assert.equal((await first.serve(two)).replaced, true);
  assert.equal(told.length, 1, "a replace is not a second server-ready");
  assert.equal((await first.serve(one)).replaced, true);
  const page = await text(await holospace.request(`${first.url}echo`, { method: "POST", body: "from the page" }));
  assert.equal(page.body, "POST /echo build one\nfrom the page");
  assert.equal((await first.request("/stream?n=1")).status, 200);
  const across = await first.request(`${second.url}`);
  assert.deepEqual([across.status, (await across.json()).line], [403, "other present current"]);
  assert.equal((await second.serve(two)).replaced, true);
  assert.equal((await text(await holospace.request(second.url))).build, "two");
  assert.equal(first.serving().current.label, listing.components["one.wasm"].blake3);
});

test("no handler's worker is left", async () => {
  await until(() => wasiWorkers() === 0, 5000);
  assert.equal(wasiWorkers(), 0);
});
