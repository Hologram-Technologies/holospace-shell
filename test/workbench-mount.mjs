// The Holospace workbench adapter under the workbench's own FileService, as monaco-vscode-api 39.0.5 ships it.
// Not part of `npm test`: it needs the IDE's installed packages.
// node test/workbench-mount.mjs <node_modules/@codingame> [<holospace-shell>]
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const [nm, given] = process.argv.slice(2);
const shell = given ? pathToFileURL(`${given}/`).href : new URL("../", import.meta.url).href;
const at = (base, path) => (base.startsWith("file:") ? new URL(path, base).href : pathToFileURL(`${base}/${path}`).href);
const { FileService } = await import(at(nm, "monaco-vscode-files-service-override/vscode/src/vs/platform/files/common/fileService.js"));
const { NullLogService } = await import(at(nm, "monaco-vscode-api/vscode/src/vs/platform/log/common/log.js"));
const { URI } = await import(at(nm, "monaco-vscode-api/vscode/src/vs/base/common/uri.js"));
const { VSBuffer } = await import(at(nm, "monaco-vscode-api/vscode/src/vs/base/common/buffer.js"));
const h = await import(at(shell, "holospace.mjs"));
const { kernels } = await import(at(shell, "test/helpers.mjs"));

const results = [];
const step = async (name, work) => { try { await work(); results.push(["ok", name]); } catch (error) { results.push(["FAIL", name, error?.message?.split("\n")[0], error?.fileOperationResult ?? error?.code]); } };

const map = new Map();
const store = h.openStore(h.memoryBacking(map), kernels);
const folder = h.workspaceProvider(h.storeFolder(store, "main"));
let tick = null;
const provider = h.workbenchProvider(folder, { timer: { set: (work) => { tick = work; return 1; }, clear() { tick = null; } } });
const service = new FileService(new NullLogService());
service.registerProvider("file", provider);
const file = (path) => URI.file(path);
const events = [];
service.onDidFilesChange((event) => events.push(event));
const text = async (path) => (await service.readFile(file(path))).value.toString();

let overlay = "not tried";
try {
  const files = await import(at(nm, "monaco-vscode-files-service-override/index.js"));
  overlay = typeof files.registerFileSystemOverlay === "function" ? "module loads in Node" : "no export";
} catch (error) { overlay = `module does not load in Node: ${error?.message?.split("\n")[0]}`; }

await step("createFile, then readFile gives the bytes", async () => { await service.createFile(file("/workspace/src/a.txt"), VSBuffer.fromString("alpha")); assert.equal(await text("/workspace/src/a.txt"), "alpha"); });
await step("the store holds it under the workspace tag", async () => assert.equal(new TextDecoder().decode(await folder.readFile("src/a.txt")), "alpha"));
await step("stat: a file with size, mtime and an etag", async () => { const s = await service.stat(file("/workspace/src/a.txt")); assert.equal(s.isFile, true); assert.equal(s.size, 5); assert.ok(s.mtime > 0 && s.etag); });
await step("resolve a folder with its children", async () => { const s = await service.resolve(file("/workspace")); assert.deepEqual(s.children.map((c) => [c.name, c.isDirectory]), [["src", true]]); });
await step("exists", async () => { assert.equal(await service.exists(file("/workspace/src/a.txt")), true); assert.equal(await service.exists(file("/workspace/nope")), false); });
await step("writeFile over it, with the etag it read (a clean save)", async () => { const s = await service.stat(file("/workspace/src/a.txt")); await service.writeFile(file("/workspace/src/a.txt"), VSBuffer.fromString("alpha two"), { mtime: s.mtime, etag: s.etag }); assert.equal(await text("/workspace/src/a.txt"), "alpha two"); });
await step("a save over a file another tab changed is refused as modified since (dirty write)", async () => {
  const s = await service.stat(file("/workspace/src/a.txt"));
  await new Promise((r) => setTimeout(r, 5));
  await h.workspaceProvider(h.storeFolder(h.openStore(h.memoryBacking(map), kernels), "main")).writeFile("src/a.txt", new TextEncoder().encode("from another tab"));
  await assert.rejects(service.writeFile(file("/workspace/src/a.txt"), VSBuffer.fromString("mine"), { mtime: s.mtime, etag: s.etag }), (error) => error.fileOperationResult === 3);
  assert.equal(await text("/workspace/src/a.txt"), "from another tab");
});
await step("createFolder", async () => { await service.createFolder(file("/workspace/docs/deep")); assert.equal((await service.stat(file("/workspace/docs/deep"))).isDirectory, true); });
await step("move a file", async () => { await service.move(file("/workspace/src/a.txt"), file("/workspace/docs/a.txt")); assert.equal(await text("/workspace/docs/a.txt"), "from another tab"); assert.equal(await service.exists(file("/workspace/src/a.txt")), false); });
await step("move onto an existing file without overwrite is refused", async () => { await service.createFile(file("/workspace/b.txt"), VSBuffer.fromString("b")); await assert.rejects(service.move(file("/workspace/b.txt"), file("/workspace/docs/a.txt"), false)); });
await step("copy a file (the service copies by read and write)", async () => { await service.copy(file("/workspace/b.txt"), file("/workspace/c.txt")); assert.equal(await text("/workspace/c.txt"), "b"); });
await step("copy a folder", async () => { await service.copy(file("/workspace/docs"), file("/workspace/docs2")); assert.equal(await text("/workspace/docs2/a.txt"), "from another tab"); });
await step("del a folder, recursive", async () => { await service.del(file("/workspace/docs2"), { recursive: true }); assert.equal(await service.exists(file("/workspace/docs2")), false); });
await step("del a folder that holds something, not recursive, is refused", async () => { await assert.rejects(service.del(file("/workspace/docs"), { recursive: false })); assert.equal(await service.exists(file("/workspace/docs/a.txt")), true); });
await step("reading a file that is not there is FILE_NOT_FOUND", async () => assert.rejects(service.readFile(file("/workspace/nope.txt")), (error) => error.fileOperationResult === 1));
await step("reading a folder as a file is FILE_IS_DIRECTORY", async () => assert.rejects(service.readFile(file("/workspace/docs")), (error) => error.fileOperationResult === 0));
await step("nothing outside the root exists", async () => assert.equal(await service.exists(file("/secret/token.txt")), false));
await step("readFile with a stream reader (readFileStream)", async () => { const s = await service.readFileStream(file("/workspace/b.txt")); let got = ""; await new Promise((res, rej) => { s.value.on("data", (d) => (got += d.toString())); s.value.on("end", res); s.value.on("error", rej); }); assert.equal(got, "b"); });
await step("watch: a change made behind the workbench reaches onDidFilesChange", async () => {
  const watch = service.watch(file("/workspace"), { recursive: true, excludes: [] });
  await provider.poll();
  events.length = 0;
  await h.workspaceProvider(h.storeFolder(h.openStore(h.memoryBacking(map), kernels), "main")).writeFile("behind.txt", new TextEncoder().encode("x"));
  assert.equal(typeof tick, "function");
  tick();
  await provider.poll();
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(events.some((event) => event.contains(file("/workspace/behind.txt"), 1)), "no ADDED event for behind.txt");
  watch.dispose();
});
await step("a gate refusal is FILE_PERMISSION_DENIED to the workbench", async () => {
  const denied = new FileService(new NullLogService());
  denied.registerProvider("file", h.workbenchProvider(h.gatedProvider(folder, async (resource) => (resource === "read" ? "allow" : "deny"))));
  assert.equal((await denied.readFile(file("/workspace/b.txt"))).value.toString(), "b");
  await assert.rejects(denied.writeFile(file("/workspace/b.txt"), VSBuffer.fromString("no")), (error) => error.fileOperationResult === 6);
});

for (const row of results) console.log(row.join(" | "));
console.log(`overlay: ${overlay}`);
console.log(`${results.filter((r) => r[0] === "ok").length} of ${results.length} pass`);
