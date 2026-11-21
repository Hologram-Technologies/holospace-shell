// The workspace provider against a stand-in for the machine's folder. The real folder, in a running
// machine, is covered by the browser tests; this covers the provider's own rules.
import assert from "node:assert/strict";
import test from "node:test";
import { PATH_MAXIMUM, checkPath, walk, workspaceProvider } from "../workspace.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();

// A folder as the machine's worker answers for it: files and folders by path.
function fakeMachine() {
  const nodes = new Map(); // path -> Uint8Array for a file, null for a folder
  const under = (path) => [...nodes.keys()].filter((key) => key === path || key.startsWith(`${path}/`));
  const calls = [];
  const call = async (kind, { op, path, to, data }) => {
    assert.equal(kind, "fs");
    calls.push([op, path]);
    if (op === "stat") return path === "" ? { dir: true, size: 0 } : nodes.has(path) ? { dir: nodes.get(path) === null, size: nodes.get(path)?.length ?? 0 } : null;
    if (op === "list") {
      if (path !== "" && nodes.get(path) !== null) return null;
      const prefix = path === "" ? "" : `${path}/`;
      return [...nodes.keys()].filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/")).sort()
        .map((key) => ({ name: key.slice(prefix.length), dir: nodes.get(key) === null, size: nodes.get(key)?.length ?? 0 }));
    }
    if (op === "read") return nodes.get(path) instanceof Uint8Array ? { bytes: nodes.get(path).slice().buffer } : null;
    if (op === "mkdir") { path.split("/").forEach((_, i, parts) => nodes.set(parts.slice(0, i + 1).join("/"), nodes.get(parts.slice(0, i + 1).join("/")) ?? null)); return true; }
    if (op === "write") { nodes.set(path, new Uint8Array(data)); return true; }
    if (op === "delete") { const found = under(path); found.forEach((key) => nodes.delete(key)); return found.length > 0; }
    if (op === "rename") { const found = under(path); found.forEach((key) => { nodes.set(to + key.slice(path.length), nodes.get(key)); nodes.delete(key); }); return found.length > 0; }
    throw new Error(`unknown ${op}`);
  };
  return { call, calls, nodes };
}
const refuses = (code) => (error) => error.code === code;

test("a path is one form, and anything that could leave the folder is refused", () => {
  assert.equal(checkPath(""), "");
  assert.equal(checkPath("/"), "");
  assert.equal(checkPath("/src/main.rs"), "src/main.rs");
  assert.equal(checkPath("notes/"), "notes");
  assert.equal(checkPath(".git/HEAD"), ".git/HEAD");
  assert.equal(checkPath("a b/ünï.txt"), "a b/ünï.txt");
  for (const bad of ["..", "../etc/passwd", "a/../b", "a/./b", "a//b", ".", "a\\b", "a\u0000b", "a\nb", "x".repeat(PATH_MAXIMUM + 1), 7, null, undefined]) {
    assert.throws(() => checkPath(bad), refuses("fs.path"), JSON.stringify(bad));
  }
});

test("write, read, stat and list agree, and a write makes the folders above it", async () => {
  const machine = fakeMachine();
  const fs = workspaceProvider(machine.call);
  await fs.writeFile("src/lib/a.txt", enc.encode("alpha"));
  await fs.writeFile("b.txt", enc.encode("beta!"));
  assert.equal(dec.decode(await fs.readFile("/src/lib/a.txt")), "alpha");
  assert.deepEqual(await fs.stat("src/lib/a.txt"), { dir: false, size: 5 });
  assert.deepEqual(await fs.stat("src"), { dir: true, size: 0 });
  assert.deepEqual(await fs.stat(""), { dir: true, size: 0 });
  assert.deepEqual(await fs.readDirectory(""), [{ name: "b.txt", dir: false, size: 5 }, { name: "src", dir: true, size: 0 }]);
  assert.deepEqual((await walk(fs)).map((entry) => entry.path), ["b.txt", "src", "src/lib", "src/lib/a.txt"]);
  assert.deepEqual((await walk(fs, { limit: 2 })).length, 2);
});

test("what is absent is refused by name, never answered as empty", async () => {
  const fs = workspaceProvider(fakeMachine().call);
  await assert.rejects(fs.stat("nope"), refuses("fs.absent"));
  await assert.rejects(fs.readFile("nope"), refuses("fs.absent"));
  await assert.rejects(fs.readDirectory("nope"), refuses("fs.absent"));
  await assert.rejects(fs.delete("nope"), refuses("fs.absent"));
  await assert.rejects(fs.rename("nope", "other"), refuses("fs.absent"));
});

test("create and overwrite are honoured, and a folder is never written as a file", async () => {
  const fs = workspaceProvider(fakeMachine().call);
  await assert.rejects(fs.writeFile("a.txt", enc.encode("x"), { create: false }), refuses("fs.absent"));
  await fs.writeFile("a.txt", enc.encode("x"));
  await assert.rejects(fs.writeFile("a.txt", enc.encode("y"), { overwrite: false }), refuses("fs.exists"));
  await fs.writeFile("a.txt", enc.encode("y"));
  assert.equal(dec.decode(await fs.readFile("a.txt")), "y");
  await fs.createDirectory("dir");
  await assert.rejects(fs.writeFile("dir", enc.encode("z")), refuses("fs.is-folder"));
  await assert.rejects(fs.writeFile("", enc.encode("z")), refuses("fs.path"));
  await assert.rejects(fs.writeFile("b.txt", "text"), refuses("fs.content"));
});

test("rename and delete move and remove whole folders, and rename does not replace unless asked", async () => {
  const fs = workspaceProvider(fakeMachine().call);
  await fs.writeFile("old/a.txt", enc.encode("a"));
  await fs.writeFile("old/deep/b.txt", enc.encode("b"));
  await fs.writeFile("taken.txt", enc.encode("t"));
  await assert.rejects(fs.rename("old/a.txt", "taken.txt"), refuses("fs.exists"));
  await fs.rename("old", "new");
  assert.deepEqual((await walk(fs)).map((entry) => entry.path), ["new", "new/a.txt", "new/deep", "new/deep/b.txt", "taken.txt"]);
  await fs.rename("new/a.txt", "taken.txt", { overwrite: true });
  assert.equal(dec.decode(await fs.readFile("taken.txt")), "a");
  await fs.delete("new");
  assert.deepEqual((await walk(fs)).map((entry) => entry.path), ["taken.txt"]);
  await assert.rejects(fs.delete(""), refuses("fs.path"));
});

test("a refused path never reaches the machine", async () => {
  const machine = fakeMachine();
  const fs = workspaceProvider(machine.call);
  for (const attempt of [() => fs.readFile("../secret"), () => fs.writeFile("a/../../b", enc.encode("x")), () => fs.delete(".."), () => fs.rename("a", "../b"), () => fs.readDirectory("a//b"), () => fs.stat("./a")]) {
    await assert.rejects(attempt(), refuses("fs.path"));
  }
  assert.deepEqual(machine.calls, []);
});
