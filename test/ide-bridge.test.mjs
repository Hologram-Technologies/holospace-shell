// Prism IDE behind a wall (holospace-ide/1): each call the IDE makes is answered only when the kernel's IDE boundary
// (HK-09) allows it, and then only through the holospace's gated workspace and storage.
import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL, RESOURCE, RUNNING, SETTINGS, answer, builds, serveIde, terminals } from "../ide-bridge.mjs";
import { kernels } from "./helpers.mjs";

const enc = new TextEncoder();
// A holospace whose calls are recorded; `denied` paths are refused as the gated provider refuses them.
function holospace({ denied = [] } = {}) {
  const made = [];
  const gate = (path) => { if (denied.includes(path)) throw Object.assign(new Error(`write of ${path} is not allowed: the gate answered deny`), { code: "fs.denied" }); };
  const files = new Proxy({}, { get: (_, method) => async (path, ...rest) => { gate(path); made.push(["workspace", method, path]); return method === "readFile" ? enc.encode("file") : null; } });
  const storage = { readFile: async (path) => { made.push(["storage", "readFile", path]); return enc.encode("{}"); }, writeFile: async (path) => { made.push(["storage", "writeFile", path]); } };
  const build = { replace: async () => { made.push(["build", "replace"]); return { replaced: true }; }, open: async () => ({ handle: 1, verdict: "verified" }), dispatch: async () => enc.encode("answer"), close: async () => null };
  return { made, space: { workspace: files, storage }, build };
}

test("a walled IDE is answered for its own holospace's files, build and settings", async () => {
  const { made, space, build } = holospace();
  const ask = (call, ...args) => answer({ kernels, walled: true, space, build }, call, args);
  assert.equal(new TextDecoder().decode(await ask("workspace.readFile", "src/App.lex.tex")), "file");
  await ask("workspace.writeFile", "src/App.lex.tex", enc.encode("x"), {});
  await ask("storage.writeFile", `${SETTINGS}project.json`, enc.encode("{}"));
  assert.deepEqual(await ask("replace", enc.encode("holo")), { replaced: true });
  assert.deepEqual(made, [["workspace", "readFile", "src/App.lex.tex"], ["workspace", "writeFile", "src/App.lex.tex"], ["storage", "writeFile", `${SETTINGS}project.json`], ["build", "replace"]]);
});

test("an IDE that shares the page's origin is answered nothing, and touches nothing", async () => {
  const { made, space, build } = holospace();
  for (const call of Object.keys(RESOURCE)) {
    const args = call.startsWith("storage.") ? [`${SETTINGS}a`] : ["src/a"];
    await assert.rejects(answer({ kernels, walled: false, space, build }, call, args), { code: "ide.refused" }, call);
  }
  assert.deepEqual(made, []);
});

test("storage outside the IDE's settings, and any call the protocol does not name, are refused", async () => {
  const { made, space, build } = holospace();
  const ask = (call, ...args) => answer({ kernels, walled: true, space, build }, call, args);
  for (const path of ["/grants", "/prism-ide/../grants", "prism-ide/x", 42]) await assert.rejects(ask("storage.readFile", path), { code: "ide.refused" }, String(path));
  for (const call of ["store.getBlob", "keys.sign", "grants.set", "workspace.__proto__", "constructor", ""]) await assert.rejects(ask(call, "x"), { code: "ide.refused" }, call);
  assert.deepEqual(made, []);
});

test("a path the capability gate denies stays denied for the IDE", async () => {
  const { space, build } = holospace({ denied: ["secret/a"] });
  await assert.rejects(answer({ kernels, walled: true, space, build }, "workspace.writeFile", ["secret/a", enc.encode("x")]), { code: "fs.denied" });
});

// The protocol's shapes, whatever the holospace's provider gives: the IDE reads `type` (the editor's file-type bits).
// Before this, a stat passed on the provider's { dir, size, label }, the IDE took the workspace's root for a file, and
// its Explorer showed no folder.
test("a stat and a listing are answered in the protocol's shapes: a folder is type 2, a file type 1", async () => {
  const workspace = {
    stat: async (path) => (path === "" || path === "src" ? { dir: true, size: 0 } : { dir: false, size: 4, label: "blake3:" + "ab".repeat(32) }),
    readDirectory: async () => [{ name: "src", dir: true, size: 0 }, { name: "prism.toml", dir: false, size: 4 }],
  };
  const ask = (call, ...args) => answer({ kernels, walled: true, space: { workspace, storage: {} }, build: {} }, call, args);
  assert.deepEqual(await ask("workspace.stat", ""), { type: 2, size: 0, mtime: 0, ctime: 0, label: null });
  assert.deepEqual(await ask("workspace.stat", "prism.toml"), { type: 1, size: 4, mtime: 0, ctime: 0, label: "blake3:" + "ab".repeat(32) });
  assert.deepEqual(await ask("workspace.readDirectory", ""), [["src", 2], ["prism.toml", 1]]);
});

// What the editor says it draws itself, with its hello: told to the page, which then need not draw the same beside
// it. Only the editor's own frame, at its own origin, speaking the protocol, is heard; nothing is granted by it.
test("an editor's hello says what it draws itself, heard only from its own frame and origin", () => {
  const heard = [];
  const listeners = [];
  const posted = [];
  const ide = { postMessage: (message, origin) => posted.push([message.holospaceIde, origin]) };
  const view = { location: { origin: "http://page.example" }, addEventListener: (type, listener) => listeners.push(listener), removeEventListener: () => {} };
  const { space, build } = holospace();
  let drawn = 0;
  const stop = serveIde({ frame: { contentWindow: ide }, ideOrigin: "http://ide.example/", kernels, space, build, connect: {}, onShows: (shows) => heard.push(shows), onDrawn: () => { drawn += 1; }, window: view });
  const say = (data, { source = ide, origin = "http://ide.example" } = {}) => { for (const listener of listeners) listener({ source, origin, data }); };
  say({ holospaceIde: "hello", protocol: PROTOCOL, shows: ["preview"] }, { source: {} });
  say({ holospaceIde: "hello", protocol: PROTOCOL, shows: ["preview"] }, { origin: "http://other.example" });
  say({ holospaceIde: "hello", protocol: "holospace-ide/0", shows: ["preview"] });
  assert.deepEqual([heard, posted], [[], []], "a stranger's frame, another origin and another protocol are not heard");
  say({ holospaceIde: "hello", protocol: PROTOCOL, shows: ["preview", 7, { not: "a name" }] });
  assert.deepEqual(heard, [["preview"]], "only names are taken");
  say({ holospaceIde: "hello", protocol: PROTOCOL });
  assert.deepEqual(heard, [["preview"]], "an editor that says nothing of it changes nothing");
  assert.deepEqual(posted, [["connect", "http://ide.example"], ["connect", "http://ide.example"]], "each hello is answered with a connect, to the editor's origin alone");
  // "Drawn" is heard the same way, and answered with nothing: it is not a hello.
  say({ holospaceIde: "drawn", protocol: PROTOCOL }, { source: {} });
  say({ holospaceIde: "drawn", protocol: PROTOCOL }, { origin: "http://other.example" });
  say({ holospaceIde: "drawn", protocol: "holospace-ide/0" });
  assert.equal(drawn, 0);
  say({ holospaceIde: "drawn", protocol: PROTOCOL });
  assert.deepEqual([drawn, posted.length], [1, 2]);
  stop();
});

// One app, run once: the IDE's preview of the app the holospace already runs is that app, not a second start of it.
test("the app a holospace runs is not started again for its IDE; any other build is run for the IDE alone", async () => {
  const started = [];
  const asked = [];
  const label = (bytes) => `blake3:${[...bytes].join("")}`;
  let running = { label: label(Uint8Array.of(1)), app: { name: "Counter", view: { entry: "index.html" } } };
  const build = builds({
    replace: async () => ({ replaced: true }),
    open: async (bytes) => ({ verdict: bytes[0] === 9 ? "refused" : "verified", address: label(bytes), name: "Tried", view: null }),
    run: (judged) => { started.push(judged.address); return { step: async (request) => [`tried ${request}`] }; },
    labelOf: label, view: (files) => files, running: () => running, ask: async (request) => { asked.push(request); return `running ${request}`; },
  });
  const live = await build.open(Uint8Array.of(1));
  assert.deepEqual([live.handle, live.live, live.verdict, live.name, live.view], [RUNNING, true, "verified", "Counter", { entry: "index.html" }]);
  assert.deepEqual([started, build.tried()], [[], 0], "nothing was started for it");
  assert.equal(await build.dispatch(RUNNING, "inc"), "running inc");
  assert.deepEqual(asked, ["inc"]);
  // Another holo is judged and run apart, and closed when the IDE is done with it.
  const other = await build.open(Uint8Array.of(2));
  assert.deepEqual([other.handle, other.live, build.tried(), started], [1, false, 1, [label(Uint8Array.of(2))]]);
  assert.equal(await build.dispatch(other.handle, "inc"), "tried inc");
  await build.close(other.handle);
  await assert.rejects(build.dispatch(other.handle, "inc"), { code: "ide.refused" });
  // Once that build replaces the running app, asking for it again gives the running app, and closing RUNNING ends nothing.
  running = { label: label(Uint8Array.of(2)), app: { name: "Tried" } };
  assert.equal((await build.open(Uint8Array.of(2))).handle, RUNNING);
  await build.close(RUNNING);
  assert.equal(await build.dispatch(RUNNING, "again"), "running again");
  // A build that is not verified is given a handle nothing answers to.
  const refused = await build.open(Uint8Array.of(9));
  assert.equal(refused.verdict, "refused");
  await assert.rejects(build.dispatch(refused.handle, "x"), { code: "ide.refused" });
});

// One terminal: the editor's panel is drawn by the editor and answered by the holospace's own shell.
test("an IDE's terminal is the holospace's shell: asked only where files and a build are both allowed, typed text in, what the shell writes out", async () => {
  const { shellSession } = await import("../terminal-session.mjs");
  const said = [];
  const lines = [];
  const shell = () => ({ cwd: "/", ended: false, status: 0, resize: async () => {}, interrupt: async () => { lines.push("^interrupt"); }, run: async (line, io) => { lines.push(line); io.out(enc.encode(`ran ${line}\n`)); } });
  const terminal = terminals({ shell, session: shellSession, out: (id, text) => said.push([id, text]), most: 2 });
  const { space, build } = holospace();
  const ask = (call, ...args) => answer({ kernels, walled: true, space, build, terminal }, call, args);
  const { id, name } = await ask("terminal.open", 100, 30);
  assert.deepEqual([id, name, said], [1, "holospace", [[1, "/$ "]]], "the prompt is the shell's own");
  await ask("terminal.input", id, "ls\r");
  await new Promise((wait) => setTimeout(wait, 10));
  assert.deepEqual(lines, ["ls"]);
  assert.equal(said.map(([, text]) => text).join(""), "/$ ls\r\nran ls\r\n/$ ", "typed text is echoed, a line feed starts a new line, the prompt comes back");
  await ask("terminal.resize", id, 120, 40);
  // No more than it may have open; a closed one answers nothing; text only.
  await ask("terminal.open", 80, 24);
  await assert.rejects(ask("terminal.open", 80, 24), { code: "ide.refused" });
  await assert.rejects(ask("terminal.input", id, { not: "text" }), { code: "ide.refused" });
  await ask("terminal.close", id);
  assert.equal(terminal.count(), 1);
  await assert.rejects(ask("terminal.input", id, "x"), { code: "ide.refused" });
  // A frame that could reach the page is refused it, as it is refused the files; a holospace that offers none says so.
  await assert.rejects(answer({ kernels, walled: false, space, build, terminal }, "terminal.open", [80, 24]), { code: "ide.refused" });
  await assert.rejects(answer({ kernels, walled: true, space, build }, "terminal.open", [80, 24]), { code: "ide.refused" });
  assert.deepEqual([RESOURCE["terminal.open"], RESOURCE["terminal.input"]], ["terminal", "terminal"]);
});
