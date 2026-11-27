// Prism IDE behind a wall (holospace-ide/1): each call the IDE makes is answered only when the kernel's IDE boundary
// (HK-09) allows it, and then only through the holospace's gated workspace and storage.
import assert from "node:assert/strict";
import test from "node:test";
import { RESOURCE, SETTINGS, answer } from "../ide-bridge.mjs";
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
