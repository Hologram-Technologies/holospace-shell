// The WASI host's cases, the same in Node (test/wasi.test.mjs) and in each browser (test/wasi.browser.test.mjs).
// Each case throws when it fails. A case is given { wasi, probe, sockets, decide, folder, jspi }: the host
// module, the test components' bytes (fixtures/wasi), the kernel's program-imports word, a fresh workspace
// provider, and whether this engine can suspend a program.

/**
 * HK-10's rules as the kernel states them (holospace app/src/HolospaceProgramImports.lex.tex, at 73d47ed), read
 * again here: the shell's pinned kernel does not route `imports` yet. Four words, at most 112 bytes; first
 * matching rule: sockets refuse; undeclared refuse; filesystem outside refuse; httpout not granted refuse;
 * otherwise link. Anything else is invalid.
 */
export function decideImports(line) {
  if (typeof line !== "string" || new TextEncoder().encode(line).length > 112) return "invalid";
  const words = line.split(" ");
  if (words.length !== 4) return "invalid";
  const [iface, declared, granted, scope] = words;
  if (!["cli", "io", "clocks", "random", "filesystem", "httpout", "sockets"].includes(iface) || !["yes", "no"].includes(declared) || !["yes", "no"].includes(granted) || !["inside", "outside"].includes(scope)) return "invalid";
  if (iface === "sockets") return "refuse";
  if (declared === "no") return "refuse";
  if (iface === "filesystem" && scope === "outside") return "refuse";
  if (iface === "httpout" && granted === "no") return "refuse";
  return "link";
}

/** A workspace provider over memory (workspace.mjs's provider over a folder held in a Map). */
export function memoryFolder(workspaceProvider) {
  const files = new Map();
  const folders = new Set([""]);
  const parent = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
  const mkdirs = (path) => { for (let at = path; at !== "" && !folders.has(at); at = parent(at)) folders.add(at); };
  const under = (path, folder) => path === folder || path.startsWith(`${folder}/`);
  return workspaceProvider(async (kind, { op, path, data, to, files: many }) => {
    switch (op) {
      case "stat": return folders.has(path) ? { dir: true, size: 0 } : files.has(path) ? { dir: false, size: files.get(path).length } : null;
      case "list": {
        if (!folders.has(path)) return null;
        const prefix = path === "" ? "" : `${path}/`;
        const names = [...folders].filter((p) => p !== "" && p.startsWith(prefix) && !p.slice(prefix.length).includes("/")).map((p) => ({ name: p.slice(prefix.length), dir: true, size: 0 }))
          .concat([...files].filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/")).map(([p, b]) => ({ name: p.slice(prefix.length), dir: false, size: b.length })));
        return names.sort((a, b) => (a.name < b.name ? -1 : 1));
      }
      case "read": return files.has(path) ? { bytes: files.get(path).slice() } : null;
      case "write": mkdirs(parent(path)); files.set(path, data.slice()); return true;
      case "writeAll": for (const [at, bytes] of many) { mkdirs(parent(at)); files.set(at, bytes.slice()); } return true;
      case "mkdir": mkdirs(path); return true;
      case "delete": {
        const had = folders.has(path) || files.has(path);
        for (const p of [...files.keys()]) if (under(p, path)) files.delete(p);
        for (const p of [...folders]) if (p !== "" && under(p, path)) folders.delete(p);
        return had;
      }
      case "rename": {
        if (files.has(path)) { files.set(to, files.get(path)); files.delete(path); return true; }
        return false;
      }
      default: throw Object.assign(new Error(`unknown file request ${op}`), { code: "fs.request" });
    }
  });
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const text = (bytes) => dec.decode(bytes);
const check = (condition, message) => { if (!condition) throw new Error(message); };
const equal = (actual, expected, what) => check(actual === expected, `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
async function refusal(promise, code, what) {
  try { await promise; } catch (error) { equal(error?.code, code, `${what} is refused`); return error; }
  throw new Error(`${what}: expected a refusal (${code}), and it ran`);
}
const noWorkers = (wasi, what) => equal(wasi.wasiWorkers(), 0, `WASI workers left after ${what}`);

export const CASES = [
  ["hello world prints to stdout and exits 0, and its worker is gone", async ({ wasi, probe, decide, folder }) => {
    const run = await wasi.runComponent(probe, { args: ["hello"], decide, workspace: folder() });
    equal(run.code, 0, "exit code");
    equal(text(run.stdout), "hello from a component\n", "stdout");
    equal(text(run.stderr), "", "stderr");
    noWorkers(wasi, "a run");
  }],
  ["args and env arrive", async ({ wasi, probe, decide }) => {
    const run = await wasi.runComponent(probe, { args: ["args", "two words", "ü"], env: { ZED: "last", ALPHA: "a=b" }, decide, name: "probe" });
    equal(text(run.stdout), "arg probe\narg args\narg two words\narg ü\nenv ALPHA=a=b\nenv ZED=last\n", "stdout");
    equal(run.code, 0, "exit code");
  }],
  ["a file in the workspace is read by the program", async ({ wasi, probe, decide, folder }) => {
    const workspace = folder();
    await workspace.writeFile("notes/today.txt", enc.encode("written by the editor\n"));
    const run = await wasi.runComponent(probe, { args: ["cat", "notes/today.txt"], decide, workspace });
    equal(text(run.stdout), "written by the editor\n", "stdout");
    const listed = await wasi.runComponent(probe, { args: ["ls", "/notes"], decide, workspace });
    equal(text(listed.stdout), "today.txt\n", "listing");
  }],
  ["a file the program writes is in the workspace, and one it removes is gone", async ({ wasi, probe, decide, folder }) => {
    const workspace = folder();
    await workspace.writeFile("old.txt", enc.encode("to be removed"));
    const run = await wasi.runComponent(probe, { args: ["write", "/made/by/program.txt", "written by the program"], decide, workspace });
    equal(run.code, 0, `exit code (stderr ${text(run.stderr)})`);
    equal(text(await workspace.readFile("made/by/program.txt")), "written by the program", "the file in the workspace");
    const removed = await wasi.runComponent(probe, { args: ["rm", "old.txt"], decide, workspace });
    equal(removed.code, 0, "exit code of rm");
    equal((await workspace.stat("old.txt").then(() => "there", (error) => error.code)), "fs.absent", "the removed file");
  }],
  ["a path outside the workspace is refused", async ({ wasi, probe, decide, folder }) => {
    const run = await wasi.runComponent(probe, { args: ["cat", "../secret.txt"], decide, workspace: folder() });
    equal(run.code, 1, "exit code (the program exits 3 on a refused file request; WASI 0.2's exit carries failure as 1)");
    check(/PermissionDenied/.test(text(run.stderr)), `the program was told not permitted: ${text(run.stderr)}`);
    check(run.refused.includes("../secret.txt"), `the host refused the path: ${JSON.stringify(run.refused)}`);
    const write = await wasi.runComponent(probe, { args: ["write", "/../escaped.txt", "x"], decide, workspace: folder() });
    equal(write.code, 1, "exit code of a write outside");
    check(write.refused.length > 0 && write.refused.every((path) => path.split("/").includes("..")), `a write outside is refused too: ${JSON.stringify(write.refused)}`);
  }],
  ["a program asking for sockets is refused at link", async ({ wasi, sockets, decide }) => {
    const error = await refusal(wasi.runComponent(sockets, { decide }), "wasi.refused", "a program that imports wasi:sockets");
    equal(error.iface, "sockets", "the refused interface");
    check(/^wasi:sockets\//.test(error.import), `the refused import is named: ${error.import}`);
    noWorkers(wasi, "a refusal");
  }],
  ["an interface the kernel refuses is not linked", async ({ wasi, probe }) => {
    const asked = [];
    const noFiles = (line) => { asked.push(line); return line.startsWith("filesystem ") ? "refuse" : "link"; };
    const error = await refusal(wasi.runComponent(probe, { args: ["hello"], decide: noFiles }), "wasi.refused", "a program the kernel does not link to the file system");
    equal(error.iface, "filesystem", "the refused interface");
    check(asked.includes("filesystem yes no inside"), `the kernel was asked about the workspace: ${JSON.stringify(asked)}`);
    await refusal(wasi.runComponent(probe, { args: ["hello"], decide: () => "invalid" }), "wasi.refused", "a program the kernel answers invalid");
  }],
  ["the exit code propagates", async ({ wasi, probe, decide }) => {
    equal((await wasi.runComponent(probe, { args: ["exit", "0"], decide })).code, 0, "exit 0");
    equal((await wasi.runComponent(probe, { args: ["exit", "7"], decide })).code, 1, "exit 7, which WASI 0.2's stable exit carries as failure");
    equal((await wasi.runComponent(probe, { args: ["no-such-command"], decide })).code, 1, "a program that fails");
  }],
  ["a program that does not exit in its time is ended", async ({ wasi, probe, decide }) => {
    const started = Date.now();
    await refusal(wasi.runComponent(probe, { args: ["spin"], decide, timeoutMs: 300 }), "engine.time", "a program that never exits");
    check(Date.now() - started < 20000, "it was ended near its limit");
    noWorkers(wasi, "a timeout");
  }],
  ["a trap ends the run as engine.trap", async ({ wasi, probe, decide }) => {
    await refusal(wasi.runComponent(probe, { args: ["trap"], decide }), "engine.trap", "a program that traps");
    noWorkers(wasi, "a trap");
  }],
  ["input given up front is read", async ({ wasi, probe, decide }) => {
    const run = await wasi.runComponent(probe, { args: ["stdin"], stdin: enc.encode("given at spawn"), decide });
    equal(text(run.stdout), "GIVEN AT SPAWN", "stdout");
    equal(text(run.stderr), "read 14 bytes\n", "stderr");
  }],
  ["clocks and randomness answer", async ({ wasi, probe, decide }) => {
    const run = await wasi.runComponent(probe, { args: ["time"], decide });
    equal(text(run.stdout), "wall after 2020: true\nmonotonic moves forward: true\nrandom keyed map: true\n", "stdout");
  }],
  ["a read that would wait is refused where the program cannot be suspended", async ({ wasi, probe, decide }) => {
    const spawned = await wasi.spawnComponent(probe, { args: ["stdin"], stdin: enc.encode("some"), open: true, decide, jspi: false });
    await refusal(spawned.exit, "wasi.blocking", "a read of input that has not come");
    noWorkers(wasi, "a blocking refusal");
  }],
  ["input written after the start reaches a suspended program (JSPI only)", async ({ wasi, probe, decide, jspi }) => {
    if (!jspi) return "skipped: no JSPI";
    const spawned = await wasi.spawnComponent(probe, { args: ["stdin"], stdin: enc.encode("first "), open: true, decide });
    const out = [];
    const reading = (async () => { for (const reader = spawned.stdout.getReader(); ;) { const { done, value } = await reader.read(); if (done) return; out.push(...value); } })();
    await new Promise((done) => setTimeout(done, 50));
    spawned.write(enc.encode("then later"));
    spawned.end();
    equal((await spawned.exit).code, 0, "exit code");
    await reading;
    equal(text(new Uint8Array(out)), "FIRST THEN LATER", "stdout");
    noWorkers(wasi, "a streamed run");
  }],
];

/** Run every case; gives [{ name, ok, note?, error? }]. */
export async function runCases(context) {
  const results = [];
  for (const [name, run] of CASES) {
    try { const note = await run(context); results.push({ name, ok: true, ...(note ? { note } : {}) }); }
    catch (error) { results.push({ name, ok: false, error: `${error?.code ? `${error.code}: ` : ""}${error?.message ?? error}` }); }
  }
  return results;
}
