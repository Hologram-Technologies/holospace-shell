// Preview events and a View's diagnostics (Phase 1.5): events that report decisions already made, once each, in
// order; and a View's own errors, told by its page as typed messages and heard from its frame alone.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import vm from "node:vm";
import { SPACE_EVENTS, emitter } from "../events.mjs";
import { PROJECT_FILE, labelOf, memoryBacking, openHolospace } from "../holospace.mjs";
import { VIEW_ERROR_KINDS, VIEW_ERROR_LIMITS, VIEW_POLICY, serveViewErrors, viewDocument, viewErrorOf } from "../view.mjs";

const enc = new TextEncoder();
const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));

test("an emitter tells each listener the same frozen event, in the order they were added, and only known types", () => {
  const events = emitter();
  assert.deepEqual(SPACE_EVENTS, ["ready", "replace", "kept", "error", "view-error"]);
  const heard = [];
  events.on("replace", (event) => heard.push(["a", event]));
  events.on("replace", () => { throw new Error("a listener's own"); });
  const off = events.on("replace", (event) => heard.push(["c", event]));
  const told = events.emit("replace", { from: "x", to: "y", type: "kept" });
  assert.equal(told.type, "replace", "a detail cannot rename the event");
  assert.ok(Object.isFrozen(told));
  assert.deepEqual(heard.map(([who]) => who), ["a", "c"], "a listener that throws stops no other");
  assert.ok(heard.every(([, event]) => event === told));
  off();
  events.emit("replace", { from: "y", to: "z" });
  assert.equal(heard.length, 3, "a removed listener is not told");
  assert.throws(() => events.on("navigate", () => {}), { code: "events.type" });
  assert.throws(() => events.on("ready", "not a function"), { code: "events.listener" });
  assert.throws(() => events.emit("navigate"), { code: "events.type" });
});

test("a View's error is taken as { kind, message, stack?, path } and nothing else; past its limits, or of another kind, it is not taken", () => {
  assert.deepEqual(VIEW_ERROR_KINDS, ["uncaught-exception", "unhandled-rejection", "console-error"]);
  const said = { kind: "uncaught-exception", message: "Error: boom", stack: "at x", path: "index.html", extra: "dropped" };
  const taken = viewErrorOf({ holospaceViewError: said, holospaceIntent: 1 });
  assert.deepEqual(taken, { kind: "uncaught-exception", message: "Error: boom", stack: "at x", path: "index.html" });
  assert.ok(Object.isFrozen(taken));
  assert.deepEqual(viewErrorOf({ holospaceViewError: { kind: "console-error", message: "m", path: "" } }), { kind: "console-error", message: "m", path: "" });
  for (const bad of [
    null, "text", {}, { holospaceViewError: null }, { holospaceViewError: "x" },
    { holospaceViewError: { ...said, kind: "navigate" } },
    { holospaceViewError: { ...said, message: 5 } },
    { holospaceViewError: { ...said, message: "x".repeat(VIEW_ERROR_LIMITS.message + 1) } },
    { holospaceViewError: { ...said, stack: "x".repeat(VIEW_ERROR_LIMITS.stack + 1) } },
    { holospaceViewError: { ...said, stack: null } },
    { holospaceViewError: { ...said, path: undefined } },
    { holospaceViewError: { ...said, path: "x".repeat(VIEW_ERROR_LIMITS.path + 1) } },
  ]) assert.equal(viewErrorOf(bad), null, JSON.stringify(bad)?.slice(0, 80));
  // Exceptions only: console.error is not taken, whatever the View sends; none: nothing is.
  const logged = { holospaceViewError: { kind: "console-error", message: "m", path: "p" } };
  assert.equal(viewErrorOf(logged, { errors: "exceptions-only" }), null);
  assert.notEqual(viewErrorOf({ holospaceViewError: said }, { errors: "exceptions-only" }), null);
  assert.equal(viewErrorOf({ holospaceViewError: said }, { errors: "none" }), null);
  assert.equal(viewErrorOf({ holospaceViewError: said }, { errors: false }), null);
});

test("a View's errors are heard from its own frame only, at most `rate` a second, and not once stopped", () => {
  const scope = new EventTarget();
  const view = {};
  const frame = { ownerDocument: { defaultView: scope }, contentWindow: view };
  const message = (data, source = view) => Object.assign(new Event("message"), { data, source });
  const said = (text, kind = "uncaught-exception") => ({ holospaceViewError: { kind, message: text, path: "index.html" } });
  const heard = [];
  const stop = serveViewErrors(frame, (error) => heard.push(error), { rate: 3 });
  scope.dispatchEvent(message(said("one")));
  scope.dispatchEvent(message(said("forged"), {}));
  scope.dispatchEvent(message(said("forged by the page"), null));
  scope.dispatchEvent(message({ holospaceHeight: 5 }));
  scope.dispatchEvent(message(said("two", "unhandled-rejection")));
  scope.dispatchEvent(message(said("three", "console-error")));
  scope.dispatchEvent(message(said("four")));
  assert.deepEqual(heard.slice(0, 3).map((error) => error.message), ["one", "two", "three"]);
  // The fourth is past the rate unless the second turned over between them.
  assert.ok(heard.length === 3 || heard.length === 4);
  stop();
  scope.dispatchEvent(message(said("after")));
  assert.ok(!heard.some((error) => error.message === "after"));
  const only = [];
  serveViewErrors(frame, (error) => only.push(error.kind), { errors: "exceptions-only" });
  scope.dispatchEvent(message(said("logged", "console-error")));
  scope.dispatchEvent(message(said("thrown")));
  assert.deepEqual(only, ["uncaught-exception"]);
});

// The View's side, run as the frame runs it: the shim's own script, in a context of its own, with the window's
// events and parent.postMessage stood in for.
function runShim(html) {
  const shim = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const listeners = {};
  const posted = [];
  const logged = [];
  const context = {
    addEventListener: (type, listener) => { (listeners[type] ??= []).push(listener); },
    parent: { postMessage: (message) => posted.push(message) },
    location: { hash: "#/settings" },
    console: { error: (...values) => logged.push(values) },
    fetch: () => {}, TextEncoder, Response: class {}, setTimeout,
  };
  vm.createContext(context);
  context.Error = vm.runInContext("Error", context);
  vm.runInContext(shim, context);
  const fire = (type, event) => { for (const listener of listeners[type] ?? []) listener(event); };
  return { context, fire, posted: () => posted.filter((m) => m.holospaceViewError).map((m) => m.holospaceViewError), logged };
}

test("a View's page tells its exceptions, rejections and console errors, cut to their limits, before any of its own script runs", () => {
  const page = { entry: "main.html", files: { "main.html": "<html><head><script>window.mine = 1;</script></head><body></body></html>" } };
  const html = viewDocument(page);
  assert.ok(html.indexOf("holospaceViewError") < html.indexOf("window.mine"), "the forwarding is in place before the View's own script");
  // The policy and the frame are as strict as before: the policy is the first thing in the head and is unchanged.
  assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${VIEW_POLICY}"><script>`));
  assert.equal(VIEW_POLICY, "default-src 'none'; script-src 'unsafe-inline' data: blob: 'wasm-unsafe-eval'; style-src 'unsafe-inline' blob:; img-src data: blob: https:; media-src data: blob: https:; font-src data: https:; connect-src https: wss:; worker-src blob:; form-action 'none'; base-uri 'none'");
  assert.equal(html.match(/<\/script>/gi).length, 2, "the forwarding adds no script element: it is the shim's own");

  const frame = runShim(html);
  const thrown = new frame.context.Error("boom");
  frame.fire("error", { error: thrown, message: "Uncaught Error: boom" });
  frame.fire("error", { error: null, message: "Script error." });
  frame.fire("unhandledrejection", { reason: new frame.context.Error("refused") });
  frame.fire("unhandledrejection", { reason: { code: 7 } });
  frame.context.console.error("logged", 1, { a: true }, "x".repeat(VIEW_ERROR_LIMITS.message));
  const told = frame.posted();
  assert.deepEqual(told.map((e) => e.kind), ["uncaught-exception", "uncaught-exception", "unhandled-rejection", "unhandled-rejection", "console-error"]);
  assert.deepEqual(told.map((e) => e.message.slice(0, 30)), ["Error: boom", "Script error.", "Error: refused", '{"code":7}', 'logged 1 {"a":true} xxxxxxxxxx']);
  assert.equal(told[0].stack, thrown.stack);
  assert.equal("stack" in told[1], false, "no stack where there is no error");
  assert.equal(told[4].message.length, VIEW_ERROR_LIMITS.message, "cut to its limit in the frame");
  assert.ok(told.every((e) => e.path === "main.html#/settings"));
  assert.ok(told.every((e) => viewErrorOf({ holospaceViewError: e }) !== null), "everything the frame tells, the shell takes");
  assert.equal(frame.logged.length, 1, "console.error still logs");
});

test("exceptions only: console.error is not hooked; none: nothing is told", () => {
  const page = { entry: "index.html", files: { "index.html": "<html><head></head><body></body></html>" } };
  const only = runShim(viewDocument(page, { errors: "exceptions-only" }));
  only.context.console.error("not told");
  only.fire("error", { error: new only.context.Error("told"), message: "" });
  assert.deepEqual(only.posted().map((e) => e.kind), ["uncaught-exception"]);
  assert.equal(only.logged.length, 1);
  const none = runShim(viewDocument(page, { errors: false }));
  none.context.console.error("not told");
  none.fire("error", { error: new none.context.Error("not told"), message: "" });
  none.fire("unhandledrejection", { reason: "not told" });
  assert.deepEqual(none.posted(), []);
});

// The library: a project's builds tell what each replace() decided, once, in order, after it is decided.
test("a project's builds tell ready, kept and replace once per decision, in order, and never before the build is judged", async () => {
  const ID = "cd".repeat(32);
  let proves = false;
  const reprove = async () => (proves ? { passed: true, theorems: [{ name: "t", status: "proved" }], reason: null } : { passed: false, theorems: [], reason: "the kernel refused t" });
  const h = await openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(), locks: null, reprove });
  const project = await h.project({ files: { [PROJECT_FILE]: enc.encode(`id = "${ID}"\n`) } });
  const heard = [];
  for (const type of ["ready", "replace", "kept", "error"]) project.on(type, (event) => heard.push({ ...event }));
  const probe = await fromDisk(new URL("fixtures/SessionProbe.holo", root));
  const label = labelOf(probe);
  const altered = probe.slice();
  altered[altered.length >> 1] ^= 1;
  // Handed over all at once, as an IDE's builds can arrive: each is decided in turn, and told in turn.
  const answers = await Promise.all([project.replace(probe), project.replace(altered)]);
  assert.deepEqual(answers.map((a) => a.reason), ["proof.refused", "holo.blocked"]);
  proves = true;
  await project.replace(probe);
  await project.step("ab");
  await project.replace(probe);
  // Each kept event says why, as diagnostics (diagnostics.mjs): here nothing the holo carries places either.
  const said = (code, message) => [{ code, message, severity: "error", source: null }];
  assert.deepEqual(heard, [
    { type: "kept", label, reason: "proof.refused", why: "the kernel refused t", diagnostics: said("proof.refused", "the kernel refused t") },
    { type: "kept", label: labelOf(altered), reason: "holo.blocked", diagnostics: [
      ...said("holo.seal", "The holo's seal does not hold over its bytes."), ...said("holo.members", "The holo's members are not the bytes its manifest names."),
      ...said("holo.provenance", "The holo's provenance does not agree with its manifest."), ...said("signature.unjudged", "The holo's signed statements are unjudged."),
    ] },
    { type: "ready", label },
    { type: "replace", from: label, to: label, carried: 1 },
  ]);
});
