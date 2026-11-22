// What Holospace supplies to Prism IDE: a workspace kept in the store, and either folder in the shape
// the IDE's workbench mounts. The workbench itself is not loaded here; its interface is restated in
// workbench.mjs, and these tests hold the adapter to it.
import assert from "node:assert/strict";
import test from "node:test";
import { MANIFEST_TYPE, labelOf, memoryBacking, openStore } from "../store.mjs";
import { walk, workspaceProvider } from "../workspace.mjs";
import { FILE_TYPE, FOLDER_TYPE, WORKSPACE_TYPE, storeFolder } from "../workspace-store.mjs";
import { CAPABILITIES, FileChangeType, FileType, workbenchProvider } from "../workbench.mjs";
import { kernels } from "./helpers.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const fresh = () => { const map = new Map(); return { map, store: openStore(memoryBacking(map), kernels) }; };
const refuses = (code) => (error) => error.code === code;
const uri = (path) => ({ scheme: "file", path, with(change) { return uri(change.path); } });

test("a stored workspace is an OCI manifest of file blobs under their κ-labels, named by a tag", async () => {
  const { store } = fresh();
  const folder = storeFolder(store, "main");
  const fs = workspaceProvider(folder);
  assert.equal(await folder.label(), null);
  await fs.writeFile("src/a.txt", enc.encode("alpha"));
  await fs.writeFile("b.txt", enc.encode("beta"));
  await fs.createDirectory("empty");
  const label = await folder.label();
  assert.match(label, /^blake3:[0-9a-f]{64}$/);
  assert.equal(await store.getTag("workspace/main", "current"), label);
  const manifest = JSON.parse(dec.decode(await store.getBlob(label)));
  assert.deepEqual([manifest.schemaVersion, manifest.mediaType, manifest.artifactType], [2, MANIFEST_TYPE, WORKSPACE_TYPE]);
  assert.deepEqual(manifest.layers.map((layer) => [layer.annotations["org.opencontainers.image.title"], layer.mediaType, layer.size]),
    [["b.txt", FILE_TYPE, 4], ["empty", FOLDER_TYPE, 0], ["src/a.txt", FILE_TYPE, 5]]);
  // Each file is the blob its layer names.
  assert.equal(dec.decode(await store.getBlob(manifest.layers[2].digest)), "alpha");
});

test("a stored workspace follows the same rules as the machine's folder", async () => {
  const fs = workspaceProvider(storeFolder(fresh().store, "main"));
  await fs.writeFile("old/a.txt", enc.encode("a"));
  await fs.writeFile("old/deep/b.txt", enc.encode("b"));
  assert.deepEqual(await fs.stat("old"), { dir: true, size: 0 });
  // A stored file is named by its content; a folder is not.
  assert.deepEqual(await fs.readDirectory("old"), [{ name: "a.txt", dir: false, size: 1, label: labelOf(enc.encode("a")) }, { name: "deep", dir: true, size: 0 }]);
  assert.deepEqual(await fs.stat("old/a.txt"), { dir: false, size: 1, label: labelOf(enc.encode("a")) });
  await assert.rejects(fs.readFile("old"), refuses("fs.absent"));
  await assert.rejects(fs.readDirectory("old/a.txt"), refuses("fs.absent"));
  await assert.rejects(fs.writeFile("old/a.txt/x", enc.encode("x")), refuses("fs.exists"));
  await assert.rejects(fs.rename("old", "old/inner"), refuses("fs.path"));
  await fs.rename("old", "new");
  assert.deepEqual((await walk(fs)).map((entry) => entry.path), ["new", "new/a.txt", "new/deep", "new/deep/b.txt"]);
  await fs.delete("new/deep");
  assert.deepEqual((await walk(fs)).map((entry) => entry.path), ["new", "new/a.txt"]);
  await fs.delete("new/a.txt");
  await assert.rejects(fs.stat("new"), refuses("fs.absent"));
});

test("a stored workspace is there again from the same store, and the same content is the same label", async () => {
  const { map, store } = fresh();
  const first = workspaceProvider(storeFolder(store, "main"));
  await first.writeFile("notes/hello.txt", enc.encode("kept"));
  // A new page: a new store object over the same backing.
  const again = storeFolder(openStore(memoryBacking(map), kernels), "main");
  assert.equal(dec.decode(await workspaceProvider(again).readFile("notes/hello.txt")), "kept");
  // The same files in another workspace, written in another order, are the same manifest.
  const other = storeFolder(store, "other");
  await workspaceProvider(other).writeFile("notes/hello.txt", enc.encode("kept"));
  assert.equal(await other.label(), await again.label());
});

test("two tabs see each other's saves", async () => {
  const { map } = fresh();
  const one = workspaceProvider(storeFolder(openStore(memoryBacking(map), kernels), "main"));
  const two = workspaceProvider(storeFolder(openStore(memoryBacking(map), kernels), "main"));
  await one.writeFile("a.txt", enc.encode("one"));
  assert.equal(dec.decode(await two.readFile("a.txt")), "one");
  await one.writeFile("b.txt", enc.encode("from one"));
  await two.writeFile("c.txt", enc.encode("from two"));
  assert.deepEqual((await walk(one)).map((entry) => entry.path), ["a.txt", "b.txt", "c.txt"]);
});

test("a save that races another tab's is refused, not lost, and goes through when made again", async () => {
  const { map, store } = fresh();
  const other = workspaceProvider(storeFolder(openStore(memoryBacking(map), kernels), "main"));
  // This tab's store lets the other tab save between this tab's read of the tag and its move of it.
  let interlope = null;
  const racing = { ...store, setTag: async (...args) => { if (interlope) { const run = interlope; interlope = null; await run(); } return store.setTag(...args); } };
  const fs = workspaceProvider(storeFolder(racing, "main"));
  await fs.writeFile("a.txt", enc.encode("first"));
  interlope = () => other.writeFile("theirs.txt", enc.encode("theirs"));
  await assert.rejects(fs.writeFile("mine.txt", enc.encode("mine")), refuses("fs.conflict"));
  assert.deepEqual((await walk(fs)).map((entry) => entry.path), ["a.txt", "theirs.txt"]);
  await fs.writeFile("mine.txt", enc.encode("mine"));
  assert.deepEqual((await walk(other)).map((entry) => entry.path), ["a.txt", "mine.txt", "theirs.txt"]);
});

test("a file altered in the store is refused when read", async () => {
  const { map, store } = fresh();
  const fs = workspaceProvider(storeFolder(store, "main"));
  await fs.writeFile("a.txt", enc.encode("honest content"));
  for (const [key, value] of map) {
    if (value instanceof Uint8Array && dec.decode(value) === "honest content") map.set(key, enc.encode("forged content"));
  }
  await assert.rejects(fs.readFile("a.txt"));
});

test("the workbench provider speaks the workbench's interface over the folder", async () => {
  let now = 1000;
  const provider = workbenchProvider(workspaceProvider(storeFolder(fresh().store, "main")), { clock: () => now });
  assert.equal(provider.capabilities, CAPABILITIES);
  const changes = [];
  const subscription = provider.onDidChangeFile((batch) => changes.push(...batch.map((change) => [change.type, change.resource.path])));

  now = 2000;
  await provider.writeFile(uri("/workspace/src/main.txt"), enc.encode("hello"), { create: true, overwrite: false });
  assert.deepEqual(await provider.stat(uri("/workspace/src/main.txt")), { type: FileType.File, ctime: 1000, mtime: 2000, size: 5 });
  assert.equal((await provider.stat(uri("/workspace"))).type, FileType.Directory);
  assert.deepEqual(await provider.readdir(uri("/workspace")), [["src", FileType.Directory]]);
  assert.deepEqual(await provider.readdir(uri("/workspace/src")), [["main.txt", FileType.File]]);
  assert.equal(dec.decode(await provider.readFile(uri("/workspace/src/main.txt"))), "hello");
  await provider.writeFile(uri("/workspace/src/main.txt"), enc.encode("hello!"), { create: false, overwrite: true });
  await provider.mkdir(uri("/workspace/docs"));
  await provider.rename(uri("/workspace/src/main.txt"), uri("/workspace/docs/main.txt"), { overwrite: false });
  await provider.delete(uri("/workspace/docs"), { recursive: true });
  assert.deepEqual(changes, [
    [FileChangeType.ADDED, "/workspace/src/main.txt"],
    [FileChangeType.UPDATED, "/workspace/src/main.txt"],
    [FileChangeType.ADDED, "/workspace/docs"],
    [FileChangeType.DELETED, "/workspace/src/main.txt"],
    [FileChangeType.ADDED, "/workspace/docs/main.txt"],
    [FileChangeType.DELETED, "/workspace/docs"],
  ]);

  // A change made underneath, announced by the host.
  provider.refresh(uri("/workspace"), "from/guest.txt", FileChangeType.ADDED);
  assert.deepEqual(changes.at(-1), [FileChangeType.ADDED, "/workspace/from/guest.txt"]);
  subscription.dispose();
  provider.refresh(uri("/workspace"), "unheard.txt");
  assert.equal(changes.length, 7);
});

test("the workbench provider names refusals as the workbench reads them, and nothing outside the root exists", async () => {
  const provider = workbenchProvider(workspaceProvider(storeFolder(fresh().store, "main")));
  const named = (name) => (error) => error.name === `${name} (FileSystemError)` && error.code === name;
  await assert.rejects(provider.stat(uri("/workspace/nope")), named("EntryNotFound"));
  await assert.rejects(provider.readFile(uri("/workspace/nope")), named("EntryNotFound"));
  await assert.rejects(provider.stat(uri("/secret/token.txt")), named("EntryNotFound"));
  await assert.rejects(provider.readFile(uri("/workspacex/a")), named("EntryNotFound"));
  await assert.rejects(provider.readFile(uri("/workspace/../secret/token.txt")), named("NoPermissions"));
  await provider.writeFile(uri("/workspace/a.txt"), enc.encode("a"), {});
  await assert.rejects(provider.writeFile(uri("/workspace/a.txt"), enc.encode("b"), { create: true, overwrite: false }), named("EntryExists"));
  await assert.rejects(provider.writeFile(uri("/workspace/b.txt"), enc.encode("b"), { create: false, overwrite: true }), named("EntryNotFound"));
  await provider.mkdir(uri("/workspace/dir"));
  await assert.rejects(provider.writeFile(uri("/workspace/dir"), enc.encode("x"), {}), named("EntryIsADirectory"));
  await assert.rejects(provider.rename(uri("/workspace/a.txt"), uri("/workspace/dir"), { overwrite: false }), named("EntryExists"));
});

test("a machine that is not running is unavailable to the workbench, not empty", async () => {
  const stopped = async () => { throw Object.assign(new Error("the machine is not running"), { code: "machine.not-running" }); };
  const provider = workbenchProvider(workspaceProvider(stopped));
  await assert.rejects(provider.readdir(uri("/workspace")), (error) => error.code === "Unavailable");
  await assert.rejects(provider.writeFile(uri("/workspace/a.txt"), enc.encode("a"), {}), (error) => error.code === "Unavailable");
});
