// What Phase 2 left open on the file providers, closed here: the gate kernel is asked on every file
// request made for a holospace, a file's time moves when its content does, and a change made behind
// the workbench (a program in the machine, another tab) is found and announced.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { FILE_RESOURCE, changesBetween, gatedProvider, labelOf, memoryBacking, openHolospace, openStore, snapshotOf, storeFolder, walk, workbenchProvider, workspaceProvider } from "../holospace.mjs";
import { FileChangeType } from "../workbench.mjs";
import { kernels } from "./helpers.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const root = new URL("../", import.meta.url);
const fromDisk = async (url) => new Uint8Array(await readFile(fileURLToPath(url)));
const open = (grants, map = new Map()) => openHolospace({ base: root, fetchBytes: fromDisk, backing: memoryBacking(map), grants });
const refuses = (code, answer) => (error) => error.code === code && (answer === undefined || error.answer === answer);
const uri = (path) => ({ scheme: "file", path, with(change) { return uri(change.path); } });
const everything = { granted: () => true, denied: () => false };
const scoped = { capabilities: ["read", "write"], scopes: { read: ["workspace/main/"], write: ["workspace/main/src/"] }, trusted: true };

test("every file request names the resource the gate is asked for", () => {
  assert.deepEqual(FILE_RESOURCE, { stat: "read", readDirectory: "read", readFile: "read", writeFile: "write", createDirectory: "write", delete: "write", rename: "write" });
});

test("a holospace's file requests go through the gate kernel: in scope and granted is allowed, anything else never reaches the folder", async () => {
  const holospace = await open(everything);
  const space = await holospace.host.provision({ name: "editor-extension" }, "riscv64", scoped);
  const owner = holospace.workspace("main");
  const fs = holospace.workspace("main", { space });

  await fs.writeFile("src/a.txt", enc.encode("alpha"));
  assert.equal(dec.decode(await fs.readFile("src/a.txt")), "alpha");
  assert.deepEqual((await fs.readDirectory("src")).map((entry) => entry.name), ["a.txt"]);
  // The kernel was asked, with the facts the host computed: resource declared denied trusted inscope granted route.
  const asked = holospace.host.log.filter((entry) => entry.kernel === "capabilityGate");
  assert.deepEqual(asked.map((entry) => [entry.request, entry.answer]), [
    ["write yes no yes yes yes tab no", "allow"],
    ["read yes no yes yes yes tab no", "allow"],
    ["read yes no yes yes yes tab no", "allow"],
  ]);

  // Planted: a write outside the scope its grant covers. Reading there is in scope; writing is not.
  await owner.writeFile("notes.txt", enc.encode("the owner's"));
  assert.equal(dec.decode(await fs.readFile("notes.txt")), "the owner's");
  await assert.rejects(fs.writeFile("notes.txt", enc.encode("overwritten")), refuses("fs.denied", "deny"));
  await assert.rejects(fs.delete("notes.txt"), refuses("fs.denied", "deny"));
  await assert.rejects(fs.createDirectory("elsewhere"), refuses("fs.denied", "deny"));
  // A rename asks about both ends: out of the scope, and into it.
  await assert.rejects(fs.rename("src/a.txt", "a.txt"), refuses("fs.denied", "deny"));
  await assert.rejects(fs.rename("notes.txt", "src/notes.txt"), refuses("fs.denied", "deny"));
  assert.equal(dec.decode(await owner.readFile("notes.txt")), "the owner's");
  assert.deepEqual((await owner.readDirectory("")).map((entry) => entry.name), ["notes.txt", "src"]);
  // A path outside the folder is refused before the gate is asked anything.
  const before = holospace.host.log.length;
  await assert.rejects(fs.readFile("../kernels/kernel.json"), refuses("fs.path"));
  assert.equal(holospace.host.log.length, before);
});

test("without a grant the gate answers ask, which is a refusal that says so; a refusal by the user wins over a grant", async () => {
  const none = await open({ granted: () => false, denied: () => false });
  const asking = none.workspace("main", { space: await none.host.provision({ name: "x" }, "riscv64", scoped) });
  await assert.rejects(asking.readFile("src/a.txt"), refuses("fs.denied", "ask"));
  await assert.rejects(asking.writeFile("src/a.txt", enc.encode("a")), refuses("fs.denied", "ask"));
  assert.deepEqual(await none.workspace("main").readDirectory(""), []);

  const refused = await open({ granted: () => true, denied: (id, resource) => resource === "write" });
  const fs = refused.workspace("main", { space: await refused.host.provision({ name: "x" }, "riscv64", scoped) });
  await assert.rejects(fs.writeFile("src/a.txt", enc.encode("a")), refuses("fs.denied", "deny"));
  assert.deepEqual(await fs.readDirectory(""), []);
});

test("an undeclared capability and an untrusted holospace write nothing", async () => {
  const holospace = await open(everything);
  const reader = holospace.workspace("main", { space: await holospace.host.provision({ name: "reader" }, "riscv64", { ...scoped, capabilities: ["read"] }) });
  await assert.rejects(reader.writeFile("src/a.txt", enc.encode("a")), refuses("fs.denied", "deny"));
  const untrusted = holospace.workspace("main", { space: await holospace.host.provision({ name: "untrusted" }, "riscv64", { ...scoped, trusted: false }) });
  await assert.rejects(untrusted.writeFile("src/a.txt", enc.encode("a")), refuses("fs.denied", "deny"));
  assert.deepEqual(await untrusted.readDirectory(""), []);
});

test("a holospace reads and writes its own storage with no grant, trusted or not, and nothing else by it", async () => {
  const holospace = await open({ granted: () => false, denied: () => false });
  const declared = { capabilities: ["read", "write", "exec"], scopes: {}, trusted: false };
  const one = await holospace.host.provision({ name: "extension-one" }, "riscv64", declared);
  const two = await holospace.host.provision({ name: "extension-two" }, "riscv64", declared);
  const mine = holospace.storage(one);
  await mine.writeFile("state/settings.json", enc.encode("{}"));
  await mine.writeFiles({ "log/a.txt": enc.encode("a"), "log/b.txt": enc.encode("b") });
  assert.equal(dec.decode(await mine.readFile("state/settings.json")), "{}");
  // The kernel was told it is the holospace's own, and nothing was granted: resource declared denied trusted inscope granted route own.
  const asked = holospace.host.log.filter((entry) => entry.kernel === "capabilityGate");
  assert.deepEqual([asked[0].request, asked[0].answer], ["write yes no no yes no tab yes", "allow"]);
  assert.ok(asked.every((entry) => entry.request.endsWith(" yes") && entry.answer === "allow"));
  // Another holospace's storage is another folder: it sees none of this, and its own is empty.
  assert.deepEqual(await holospace.storage(two).readDirectory(""), []);
  assert.notEqual(await holospace.storage(two).label(), await mine.label());
  // The same holospace has no such leave anywhere else: a workspace still needs a grant.
  await assert.rejects(holospace.workspace("main", { space: one }).readFile("a.txt"), refuses("fs.denied", "deny"));
  // Its own storage is its own target only: the other's prefix, asked for by this one, is not "own".
  const { ownStorageOf } = await import("../holospace.mjs");
  assert.equal(await holospace.host.gate(one, "write", `${ownStorageOf(one)}x`), "allow");
  assert.equal(await holospace.host.gate(one, "write", `${ownStorageOf(two)}x`), "deny");
  assert.equal(await holospace.host.gate(one, "exec", `${ownStorageOf(one)}x`), "deny", "untrusted, and own storage covers read and write only");
  assert.notEqual(ownStorageOf(one), ownStorageOf(two));
});

test("own storage is refused to a holospace that does not declare it, and a refusal by the user wins", async () => {
  const undeclared = await open({ granted: () => true, denied: () => false });
  const space = await undeclared.host.provision({ name: "x" }, "riscv64", { capabilities: ["read"], scopes: {}, trusted: true });
  await assert.rejects(undeclared.storage(space).writeFile("a.txt", enc.encode("a")), refuses("fs.denied", "deny"));
  assert.deepEqual(await undeclared.storage(space).readDirectory(""), []);
  const refused = await open({ granted: () => true, denied: () => true });
  const other = await refused.host.provision({ name: "x" }, "riscv64", { capabilities: ["read", "write"], scopes: {}, trusted: true });
  await assert.rejects(refused.storage(other).readDirectory(""), refuses("fs.denied", "deny"));
});

// Prism IDE's own gate (model/ide-capability-gate, version 3), as its session stated its seven rules.
function ideGate({ resource, declared, denied, trusted, target, granted }) {
  if (denied) return "deny";
  if (!declared) return "deny";
  if (target === "outside") return "deny";
  if (target === "storage" && (resource === "read" || resource === "write")) return "allow";
  if (!trusted && ["write", "network", "secrets", "exec"].includes(resource)) return "deny";
  return granted ? "allow" : "ask";
}

test("an editor extension's request is answered as Prism IDE's own gate answers it, for every request it can make", async () => {
  const { extensionLine, placeOf } = await import("../holospace.mjs");
  const holospace = await open({ granted: () => false, denied: () => false });
  const roots = { workspace: "/workspace", storage: ["/user/globalStorage/pub.ext", "/logs/pub.ext"] };
  const targets = { outside: "/secret/token.txt", workspace: "/workspace/src/a.txt", storage: "/user/globalStorage/pub.ext/state.json" };
  let cases = 0;
  for (const resource of ["show", "read", "write", "network", "secrets", "exec"]) for (const declared of [false, true]) for (const denied of [false, true]) for (const trusted of [false, true]) for (const granted of [false, true]) for (const target of Object.keys(targets)) {
    const facts = { resource, declared, denied, trusted, granted, target: targets[target], ...roots };
    const got = await holospace.extensionGate(facts);
    assert.equal(got.place, target);
    assert.equal(got.answer, ideGate({ resource, declared, denied, trusted, target, granted }), got.line);
    // The manifest's list of resources says the same as yes or no for this one.
    assert.equal(extensionLine({ ...facts, declared: declared ? ["show", resource] : ["none"] }).line, got.line);
    cases++;
  }
  assert.equal(cases, 288);
  // The planted defect of the joint plan: a resource the manifest does not declare, whatever else holds.
  assert.deepEqual(await holospace.extensionGate({ resource: "network", declared: ["read", "write"], denied: false, trusted: true, granted: true, target: targets.workspace, ...roots }), { answer: "deny", place: "workspace", line: "network no no yes yes yes tab no" });
  // "ask" comes back as it is: nothing was decided, and the editor owns the question.
  assert.equal((await holospace.extensionGate({ resource: "exec", declared: true, denied: false, trusted: true, granted: false, target: targets.workspace, ...roots })).answer, "ask");
  // Its log folder is its own too; another extension's storage is not.
  assert.equal(placeOf("/logs/pub.ext/today.log", roots), "storage");
  assert.equal(placeOf("/user/globalStorage/other.ext/state.json", roots), "outside");
  assert.equal(placeOf("/user/globalStorage/pub.ext", roots), "storage");
});

test("a target that could name another place than it says is outside, and a root that would claim everything is refused", async () => {
  const { placeOf, extensionLine } = await import("../holospace.mjs");
  const roots = { workspace: "/workspace", storage: ["/user/globalStorage/pub.ext"] };
  for (const target of ["/user/globalStorage/pub.ext/../other.ext/x", "/user/globalStorage/pub.extra/x", "/workspace/../secret", "/workspace/./a", "/workspace//a", "workspace/a", "", "/user/globalStorage/pub.ext\\..\\x", "/workspacex/a", null, undefined, 7, "/"]) {
    assert.equal(placeOf(target, roots), "outside", JSON.stringify(target));
  }
  assert.equal(placeOf("/workspace/a/", roots), "workspace");
  assert.equal(placeOf("/anything", { storage: [] }), "outside");
  for (const bad of [{ workspace: "/", storage: [] }, { workspace: "/workspace", storage: ["/"] }, { workspace: "/workspace", storage: [""] }, { workspace: "relative", storage: [] }, { workspace: "/workspace", storage: ["/a/../b"] }]) {
    assert.throws(() => placeOf("/workspace/a", bad), (error) => error.code === "permission.field", JSON.stringify(bad));
  }
  // A fact left out is refused, not guessed.
  assert.throws(() => extensionLine({ resource: "read", declared: true, denied: false, trusted: true, target: "/workspace/a", ...roots }), (error) => error.code === "permission.field");
  assert.throws(() => extensionLine({ resource: "format", declared: true, denied: false, trusted: true, granted: true, target: "/workspace/a", ...roots }), (error) => error.code === "permission.field");
});

test("the workbench reads a gate refusal as NoPermissions, and any folder can stand behind the gate", async () => {
  const holospace = await open(everything);
  const space = await holospace.host.provision({ name: "machine-user" }, "riscv64", { capabilities: ["read"], scopes: { read: ["machine/"] }, trusted: true });
  const folder = workspaceProvider(storeFolder(holospace.store, "other"));
  await folder.writeFile("a.txt", enc.encode("a"));
  const provider = holospace.workbench(holospace.gated(folder, space, (path) => `machine/${path}`));
  assert.equal(dec.decode(await provider.readFile(uri("/workspace/a.txt"))), "a");
  await assert.rejects(provider.writeFile(uri("/workspace/a.txt"), enc.encode("b"), {}), (error) => error.code === "NoPermissions" && error.cause.answer === "deny");
  assert.equal(dec.decode(await folder.readFile("a.txt")), "a");
});

test("a gate that answers anything but allow lets nothing through, whatever the word", async () => {
  const folder = workspaceProvider(storeFolder(openStore(memoryBacking(), kernels), "main"));
  for (const word of ["deny", "ask", "relayed", "invalid", undefined, ""]) {
    const fs = gatedProvider(folder, async () => word);
    for (const [method, args] of [["stat", [""]], ["readDirectory", [""]], ["readFile", ["a"]], ["writeFile", ["a", enc.encode("a")]], ["createDirectory", ["d"]], ["delete", ["a"]], ["rename", ["a", "b"]]]) {
      await assert.rejects(fs[method](...args), refuses("fs.denied"), `${method} under ${word}`);
    }
  }
  assert.deepEqual(await folder.readDirectory(""), []);
});

test("a file's time moves when its content does, and not otherwise", async () => {
  let now = 1000;
  const map = new Map();
  const store = openStore(memoryBacking(map), kernels);
  const provider = workbenchProvider(workspaceProvider(storeFolder(store, "main")), { clock: () => now });
  now = 2000;
  await provider.writeFile(uri("/workspace/a.txt"), enc.encode("one"), {});
  assert.equal((await provider.stat(uri("/workspace/a.txt"))).mtime, 2000);
  now = 3000;
  assert.equal((await provider.stat(uri("/workspace/a.txt"))).mtime, 2000);
  // Another tab saves the same file: a second store over the same backing. Same size, other content.
  await workspaceProvider(storeFolder(openStore(memoryBacking(map), kernels), "main")).writeFile("a.txt", enc.encode("two"));
  now = 4000;
  assert.deepEqual(await provider.stat(uri("/workspace/a.txt")), { type: 1, ctime: 1000, mtime: 4000, size: 3 });
  now = 5000;
  assert.equal((await provider.stat(uri("/workspace/a.txt"))).mtime, 4000);
});

test("a folder's state names each file by size and content, and two states give what changed", async () => {
  const fs = workspaceProvider(storeFolder(openStore(memoryBacking(), kernels), "main"));
  await fs.writeFile("a.txt", enc.encode("a"));
  await fs.writeFile("d/b.txt", enc.encode("b"));
  const before = await snapshotOf(fs);
  assert.deepEqual([...before], [["a.txt", `1:${labelOf(enc.encode("a"))}`], ["d", "dir"], ["d/b.txt", `1:${labelOf(enc.encode("b"))}`]]);
  await fs.writeFile("a.txt", enc.encode("z"));
  await fs.delete("d");
  await fs.writeFile("c.txt", enc.encode("c"));
  assert.deepEqual(changesBetween(before, await snapshotOf(fs)), [{ type: "updated", path: "a.txt" }, { type: "added", path: "c.txt" }, { type: "deleted", path: "d" }, { type: "deleted", path: "d/b.txt" }]);
});

test("many files are one saved version: one manifest, one move of the tag, all or nothing", async () => {
  const store = openStore(memoryBacking(), kernels);
  const folder = storeFolder(store, "main");
  const fs = workspaceProvider(folder);
  await fs.writeFile("keep.txt", enc.encode("kept"));
  const before = await folder.label();
  let moves = 0;
  const setTag = store.setTag;
  const counting = Object.freeze({ ...store, setTag: (...args) => { moves += 1; return setTag(...args); } });
  const counted = workspaceProvider(storeFolder(counting, "main"));
  await counted.writeFiles({ "src/A.lex.tex": enc.encode("a"), "src/deep/B.lex.tex": enc.encode("b"), "lexlean.toml": enc.encode("t"), "keep.txt": enc.encode("replaced") });
  assert.equal(moves, 1);
  assert.deepEqual((await walk(fs)).filter((entry) => !entry.dir).map((entry) => entry.path), ["keep.txt", "lexlean.toml", "src/A.lex.tex", "src/deep/B.lex.tex"]);
  assert.equal(dec.decode(await fs.readFile("keep.txt")), "replaced");
  const after = await folder.label();
  assert.notEqual(after, before);
  // Planted: one bad entry among good ones. Nothing is saved, the good ones included.
  await assert.rejects(fs.writeFiles({ "ok.txt": enc.encode("ok"), "keep.txt/under": enc.encode("x") }), refuses("fs.exists"));
  await assert.rejects(fs.writeFiles({ "ok.txt": enc.encode("ok"), "../out.txt": enc.encode("x") }), refuses("fs.path"));
  await assert.rejects(fs.writeFiles({ "ok.txt": enc.encode("ok"), "src": enc.encode("x") }), refuses("fs.is-folder"));
  await assert.rejects(fs.writeFiles({ "ok.txt": "text, not bytes" }), refuses("fs.content"));
  assert.equal(await folder.label(), after);
  await assert.rejects(fs.stat("ok.txt"), refuses("fs.absent"));
  // The same files written one by one are the same version: a workspace is named by its content.
  const single = workspaceProvider(storeFolder(openStore(memoryBacking(), kernels), "main"));
  for (const [path, text] of [["keep.txt", "replaced"], ["src/A.lex.tex", "a"], ["src/deep/B.lex.tex", "b"], ["lexlean.toml", "t"]]) await single.writeFile(path, enc.encode(text));
  assert.equal(await storeFolder(store, "main").label(), after);
  const other = openStore(memoryBacking(), kernels);
  const twin = storeFolder(other, "main");
  await workspaceProvider(twin).writeFiles([["keep.txt", enc.encode("replaced")], ["src/A.lex.tex", enc.encode("a")], ["src/deep/B.lex.tex", enc.encode("b")], ["lexlean.toml", enc.encode("t")]]);
  assert.equal(await twin.label(), after);
});

test("many files go to a folder that has no single change one after another, and through the gate path by path", async () => {
  const guest = plainFolder();
  const plain = workspaceProvider(async (kind, payload) => (payload.op === "writeAll" ? Promise.reject(Object.assign(new Error("unknown file request writeAll"), { code: "fs.request" })) : guest.call(kind, payload)));
  await plain.writeFiles({ "a.txt": enc.encode("a"), "d/b.txt": enc.encode("b") });
  assert.deepEqual([...guest.files.keys()], ["a.txt", "d/b.txt"]);
  const asked = [];
  const gated = gatedProvider(plain, async (resource, path) => { asked.push(`${resource} ${path}`); return path.startsWith("src/") ? "allow" : "deny"; });
  await assert.rejects(gated.writeFiles({ "src/ok.txt": enc.encode("ok"), "outside.txt": enc.encode("no") }), refuses("fs.denied", "deny"));
  assert.deepEqual(asked, ["write src/ok.txt", "write outside.txt"]);
  assert.equal(guest.files.has("src/ok.txt"), false);
  await gated.writeFiles({ "src/ok.txt": enc.encode("ok") });
  assert.equal(guest.files.has("src/ok.txt"), true);
});

// A folder that gives no label for a file, as a machine's does: only { dir, size }.
function plainFolder() {
  const files = new Map();
  const call = async (kind, { op, path, to, data }) => {
    const under = (at) => [...files.keys()].filter((key) => key === at || key.startsWith(`${at}/`));
    const isDir = (at) => at === "" || [...files.keys()].some((key) => key.startsWith(`${at}/`));
    if (op === "stat") return files.has(path) ? { dir: false, size: files.get(path).length } : isDir(path) ? { dir: true, size: 0 } : null;
    if (op === "list") {
      if (!isDir(path)) return null;
      const prefix = path === "" ? "" : `${path}/`;
      const names = new Map();
      for (const [key, bytes] of files) if (key.startsWith(prefix)) { const rest = key.slice(prefix.length); const name = rest.split("/")[0]; names.set(name, rest.includes("/") ? { name, dir: true, size: 0 } : { name, dir: false, size: bytes.length }); }
      return [...names.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
    }
    if (op === "read") return files.has(path) ? { bytes: files.get(path).slice().buffer } : null;
    if (op === "write") return files.set(path, new Uint8Array(data)), true;
    if (op === "mkdir") return true;
    if (op === "delete") { const found = under(path); for (const key of found) files.delete(key); return found.length > 0; }
    if (op === "rename") { const found = under(path); for (const key of found) { files.set(to + key.slice(path.length), files.get(key)); files.delete(key); } return found.length > 0; }
    throw new Error(op);
  };
  return { files, call };
}

test("while the workbench watches, a change made behind it is announced once, and its own changes are not announced twice", async () => {
  let now = 1000;
  const guest = plainFolder();
  let tick = null;
  let cleared = 0;
  const timer = { set: (work) => { tick = work; return 7; }, clear: (id) => { assert.equal(id, 7); cleared += 1; tick = null; } };
  const provider = workbenchProvider(workspaceProvider(guest.call), { clock: () => now, digest: labelOf, timer });
  const changes = [];
  provider.onDidChangeFile((batch) => changes.push(...batch.map((change) => [change.type, change.resource.path])));

  // Nothing is compared until the workbench watches.
  assert.equal(tick, null);
  guest.files.set("early.txt", enc.encode("e"));
  assert.deepEqual(await provider.poll(), []);
  const watch = provider.watch(uri("/workspace"), { recursive: true, excludes: [] });
  const second = provider.watch(uri("/workspace/early.txt"), { recursive: false, excludes: [] });
  assert.equal(typeof tick, "function");
  assert.deepEqual(await provider.poll(), [], "what was there when watching began is not a change");

  // A program in the machine writes, changes a file without changing its size, and removes one.
  guest.files.set("built/out.txt", enc.encode("made in the guest"));
  guest.files.set("early.txt", enc.encode("E"));
  now = 2000;
  tick();
  await provider.poll();
  assert.deepEqual(changes, [[FileChangeType.ADDED, "/workspace/built"], [FileChangeType.ADDED, "/workspace/built/out.txt"], [FileChangeType.UPDATED, "/workspace/early.txt"]]);
  assert.equal((await provider.stat(uri("/workspace/early.txt"))).mtime, 2000);
  guest.files.delete("built/out.txt");
  await provider.poll();
  assert.deepEqual(changes.slice(3), [[FileChangeType.DELETED, "/workspace/built"], [FileChangeType.DELETED, "/workspace/built/out.txt"]]);
  assert.deepEqual(await provider.poll(), [], "a change is announced once");

  // The provider's own write is announced when it is made; the comparison after it adds only what
  // the write implied and did not announce, here the folder the rename made.
  changes.length = 0;
  await provider.writeFile(uri("/workspace/mine.txt"), enc.encode("mine"), {});
  await provider.rename(uri("/workspace/mine.txt"), uri("/workspace/kept/mine.txt"), {});
  await provider.poll();
  assert.deepEqual(changes, [[FileChangeType.ADDED, "/workspace/mine.txt"], [FileChangeType.DELETED, "/workspace/mine.txt"], [FileChangeType.ADDED, "/workspace/kept/mine.txt"], [FileChangeType.ADDED, "/workspace/kept"]]);

  // The comparing stops with the last watch, and only then.
  watch.dispose();
  watch.dispose();
  assert.equal(cleared, 0);
  second.dispose();
  assert.equal(cleared, 1);
  guest.files.set("late.txt", enc.encode("l"));
  assert.deepEqual(await provider.poll(), []);
});

test("a watched folder that cannot be read is compared again later, and a large file there is compared by size", async () => {
  const guest = plainFolder();
  let running = false;
  const call = async (...args) => (running ? guest.call(...args) : Promise.reject(Object.assign(new Error("the machine is not running"), { code: "machine.not-running" })));
  const provider = workbenchProvider(workspaceProvider(call), { digest: labelOf, timer: { set: () => 1, clear() {} } });
  const changes = [];
  provider.onDidChangeFile((batch) => changes.push(...batch.map((change) => [change.type, change.resource.path])));
  provider.watch(uri("/workspace"));
  assert.deepEqual(await provider.poll(), []);
  running = true;
  guest.files.set("big.bin", new Uint8Array(300000));
  assert.deepEqual(await provider.poll(), [], "the first state that can be read is where watching starts");
  guest.files.set("a.txt", enc.encode("a"));
  assert.deepEqual(await provider.poll(), [{ type: "added", path: "a.txt" }]);
  // Stated limit: over 256 KiB with no label, the same size is taken for the same file.
  guest.files.set("big.bin", new Uint8Array(300000).fill(1));
  assert.deepEqual(await provider.poll(), []);
  guest.files.set("big.bin", new Uint8Array(300001));
  assert.deepEqual(await provider.poll(), [{ type: "updated", path: "big.bin" }]);
});
