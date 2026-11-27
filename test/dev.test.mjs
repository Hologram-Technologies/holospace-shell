// A holospace served on this machine for editing its project (dev.mjs): only on loopback and only when asked; the
// project is read from the server; each write the workspace took is written to the disk by the server, and nothing else.
import assert from "node:assert/strict";
import test from "node:test";
import { DEV_SCHEMA, DEV_WORKSPACE, devMode, mirroredWorkspace, readProject, writeToDisk } from "../dev.mjs";

const enc = new TextEncoder();
const at = (href) => new URL(href);
const json = (status, value) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

test("dev mode is taken only when asked, and only on this machine's loopback", () => {
  const asked = new URLSearchParams("app=blake3:aa&dev");
  for (const href of ["http://127.0.0.1:4173/holospace/space.html", "http://localhost:8080/", "http://app.localhost/", "http://[::1]:9/"]) assert.equal(devMode(asked, at(href)), true, href);
  for (const href of ["https://hologram-technologies.github.io/holospace-shell/space.html", "http://192.168.1.2/", "http://127.0.0.1.example.com/"]) assert.equal(devMode(asked, at(href)), false, href);
  assert.equal(devMode(new URLSearchParams("app=blake3:aa"), at("http://127.0.0.1/")), false);
});

test("the project is read from the server, with the model the IDE opens first", async () => {
  const listing = { schema: DEV_SCHEMA, model: "app", files: [
    { path: "README.md", text: "# app" },
    { path: "app/lexlean.toml", text: 'entrypoints = ["src/Counter.lex.tex"]' },
    { path: "app/src/Counter.lex.tex", text: "model" },
  ], skipped: [] };
  const project = await readProject({ fetch: async (url, init) => { assert.equal(url, DEV_WORKSPACE); assert.equal(init.cache, "no-store"); return json(200, listing); } });
  assert.equal(project.entry, "app/src/Counter.lex.tex");
  assert.deepEqual([...project.files.keys()], ["README.md", "app/lexlean.toml", "app/src/Counter.lex.tex"]);
  await assert.rejects(readProject({ fetch: async () => new Response("not found", { status: 404 }) }), { code: "dev.unavailable" });
  await assert.rejects(readProject({ fetch: async () => json(200, { schema: "other", files: [] }) }), { code: "dev.listing" });
});

// A workspace that records what lands in it; `denied` paths are refused as the gated workspace refuses them.
function workspace({ denied = [] } = {}) {
  const landed = [];
  return {
    landed,
    async writeFile(path, bytes) { if (denied.includes(path)) throw Object.assign(new Error("denied"), { code: "fs.denied" }); landed.push(["write", path]); },
    async writeFiles(files) { for (const [path] of files) if (denied.includes(path)) throw Object.assign(new Error("denied"), { code: "fs.denied" }); for (const [path] of files) landed.push(["write", path]); },
    async delete(path) { landed.push(["delete", path]); },
    async readFile() { return enc.encode("x"); },
  };
}
function server({ refuse = [] } = {}) {
  const posted = [];
  const fetch = async (url, init) => {
    assert.equal(url, DEV_WORKSPACE);
    assert.equal(init.method, "POST");
    assert.equal(init.headers["content-type"], "application/json");
    const body = JSON.parse(init.body);
    if (refuse.includes(body.path)) return json(403, { code: "workspace.write", message: `"${body.path}" is not written: the template binds it` });
    posted.push(body);
    return json(200, { written: true });
  };
  return { posted, fetch };
}

test("each write the workspace took is written to the disk, as text, after it landed", async () => {
  const w = workspace();
  const s = server();
  const mirrored = mirroredWorkspace(w, { fetch: s.fetch });
  await mirrored.writeFile("app/src/Counter.lex.tex", enc.encode("changed"), {});
  await mirrored.writeFiles({ "README.md": enc.encode("# new") });
  await mirrored.writeFiles(new Map([["a.txt", enc.encode("a")]]));
  assert.deepEqual(w.landed, [["write", "app/src/Counter.lex.tex"], ["write", "README.md"], ["write", "a.txt"]]);
  assert.deepEqual(s.posted, [{ path: "app/src/Counter.lex.tex", text: "changed" }, { path: "README.md", text: "# new" }, { path: "a.txt", text: "a" }]);
  // Reads and other changes are the workspace's own, and never reach the server.
  await mirrored.delete("a.txt");
  assert.equal(new TextDecoder().decode(await mirrored.readFile("README.md")), "x");
  assert.equal(s.posted.length, 3);
});

test("a write the workspace refuses never reaches the disk; one the disk refuses is told, typed", async () => {
  const w = workspace({ denied: ["secret/a"] });
  const s = server({ refuse: ["app/template.lock"] });
  const mirrored = mirroredWorkspace(w, { fetch: s.fetch });
  await assert.rejects(mirrored.writeFile("secret/a", enc.encode("x")), { code: "fs.denied" });
  await assert.rejects(mirrored.writeFiles([["secret/a", enc.encode("x")]]), { code: "fs.denied" });
  assert.deepEqual(s.posted, []);
  await assert.rejects(mirrored.writeFile("app/template.lock", enc.encode("x")), (error) => error.code === "dev.refused" && /workspace\.write/.test(error.message));
  await assert.rejects(writeToDisk("logo.png", new Uint8Array([0x89, 0x50, 0xff, 0xfe]), { fetch: s.fetch }), { code: "dev.binary" });
  assert.deepEqual(s.posted, []);
});

test("while the IDE is open, each change the server serves brings the workspace to the disk, and tells which files changed", async () => {
  const { followDisk, refreshFromDisk } = await import("../dev.mjs");
  const held = new Map([["a.txt", enc.encode("same")], ["b.txt", enc.encode("old")]]);
  const w = { async readFile(path) { if (!held.has(path)) throw Object.assign(new Error("none"), { code: "fs.notfound" }); return held.get(path); }, async writeFiles(files) { for (const [path, bytes] of files) held.set(path, bytes); } };
  let files = [{ path: "a.txt", text: "same" }, { path: "b.txt", text: "new" }, { path: "c.txt", text: "added" }];
  const fetch = async () => json(200, { schema: DEV_SCHEMA, model: null, files });
  assert.deepEqual(await refreshFromDisk(w, { fetch }), ["b.txt", "c.txt"]);
  assert.deepEqual(await refreshFromDisk(w, { fetch }), [], "nothing changed: nothing written, nothing told");
  // Followed: the server's live events are the only trigger, one refresh at a time.
  const listeners = [];
  const source = { addEventListener: (type, fn) => { assert.equal(type, "holo"); listeners.push(fn); }, removeEventListener: () => listeners.pop(), closed: false, close() { this.closed = true; } };
  const told = [];
  const stop = followDisk(w, (paths) => told.push(paths), { events: (path) => { assert.equal(path, "/_hologram/live"); return source; }, fetch });
  files = [{ path: "a.txt", text: "edited on disk" }];
  listeners[0]();
  listeners[0]();
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(told, [["a.txt"]]);
  assert.equal(new TextDecoder().decode(held.get("a.txt")), "edited on disk");
  stop();
  assert.equal(source.closed, true);
});
