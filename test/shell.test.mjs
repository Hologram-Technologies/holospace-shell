// Processes (HK-11) and the Prism shell (HK-12) in Node, on the pinned kernel: the shell's reading of a line, its
// dispatch of every command by the kernel's command word, and a process whose every event is the kernel's to decide.
// The programs are the WASI test components (fixtures/wasi); jco is fetched by its pin first.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createShell, liveProcesses, memoryBacking, openHolospace, parseCommandLine, spawnProcess } from "../holospace.mjs";
import { readLine, resolvePath } from "../prism-shell.mjs";
import { parse as parseBefore } from "./line-before.mjs";
import { readBySpec, sampleLines, spec as lineSpec } from "./line-cases.mjs";
import { spawnComponent } from "../wasi.mjs";
import { labelOf } from "../store.mjs";
import { fetchJco } from "../wasi/fetch-jco.mjs";
import { kernels } from "./helpers.mjs";

await fetchJco();
const enc = new TextEncoder();
const dec = new TextDecoder();
const root = new URL("../", import.meta.url);
const fixture = async (name) => new Uint8Array(await readFile(new URL(`../fixtures/wasi/${name}`, import.meta.url)));
const probe = await fixture("probe.wasm");
const tty = await fixture("tty.wasm");
const sockets = await fixture("sockets.wasm");
const h = await openHolospace({ base: root, fetchBytes: async (url) => new Uint8Array(await readFile(fileURLToPath(url))), backing: memoryBacking() });
const space = await h.app({ address: labelOf(probe) });
await space.commands.add("probe", probe);
await space.commands.add("tty", tty);
await space.commands.add("sockets", sockets);

/** A line run in a shell: its status and what it wrote to each stream, as text. */
async function line(shell, text) {
  const out = [];
  const err = [];
  const result = await shell.run(text, { out: (bytes) => out.push(dec.decode(bytes)), err: (bytes) => err.push(dec.decode(bytes)) });
  return { ...result, out: out.join(""), err: err.join("") };
}
async function collect(stream) {
  const parts = [];
  for (const reader = stream.getReader(); ;) { const { done, value } = await reader.read(); if (done) break; parts.push(dec.decode(value)); }
  return parts.join("");
}
const lines = (trail) => trail.map(({ line: asked, answer }) => `${asked} -> ${answer}`);

// ── reading a line ──
const read = kernels.commandLine.decide;
test("a line is read into words by the kernel: quotes, escapes and variables", async () => {
  const words = async (text, context) => (await readLine(text, { read, ...context })).filter((token) => !token.gone).map((token) => token.word ?? token.op);
  assert.deepEqual(await words(`echo 'a  b' "c $X \\" d" e\\ f $Y\${X}z $?`, { env: { X: "x", Y: "y" }, status: 3 }), ["echo", "a  b", 'c x " d', "e f", "yxz", "3"]);
  assert.deepEqual(await words(`a|b>>c>d<e&&f||g;h # a comment`), ["a", "|", "b", ">>", "c", ">", "d", "<", "e", "&&", "f", "||", "g", ";", "h"]);
  assert.deepEqual(await words(`echo "" $NONE ''`), ["echo", "", ""], "a quoted empty word is a word; an unquoted empty one is not");
  assert.deepEqual(await words("echo $constructor ${toString}"), ["echo"], "a variable is one that was set, never something every object has");
  for (const [bad, reason] of [[`echo 'open`, "quote"], [`echo "open`, "quote"], [`a &`, "background"], [`echo \${1x}`, "variable"], ["echo \\", "escape"], ["echo a\u0001b", "control"], ["x".repeat(513), "long"]]) {
    await assert.rejects(readLine(bad, { read }), { code: "shell.syntax", reason }, bad);
  }
  await assert.rejects(readLine("echo", {}), { code: "shell.read" });
});

test("the kernel says what each word is: an assignment, a word of its command, or a redirection's file", async () => {
  const roles = async (text, context) => (await readLine(text, { read, ...context })).map((token) => token.op ?? `${token.role}:${token.word}`);
  assert.deepEqual(await roles("A=1 B='2 3' cmd C=4 > out.txt < D=5"), ["assignment:A=1", "assignment:B=2 3", "word:cmd", "word:C=4", ">", "file:out.txt", "<", "file:D=5"]);
  assert.deepEqual(await roles("> f A=1 cmd"), [">", "file:f", "assignment:A=1", "word:cmd"]);
  // An assignment is one by how it is written: a name and an =, before anything quoted or expanded.
  assert.deepEqual(await roles(`'A'=1 "B=2" $N=3 9x=4 a-b=5`, { env: { N: "N" } }), ["word:A=1", "word:B=2", "word:N=3", "word:9x=4", "word:a-b=5"]);
  assert.deepEqual((await parseCommandLine("A=$V cmd", { read, env: { V: "v w" } }))[0].pipeline[0].assigns, [["A", "v w"]]);
  for (const [bad, reason] of [["| a", "empty"], ["a |", "empty"], ["a && ", "empty"], ["&& a", "empty"], ["a ; ; b", "empty"], ["; a", "empty"], ["a | | b", "empty"], ["> f", "redirect"], ["A=1 > f", "redirect"], ["echo >", "target"], ["a > > b", "target"], ["a > | b", "target"]]) {
    await assert.rejects(parseCommandLine(bad, { read }), { code: "shell.syntax", reason }, bad);
  }
  // Only the shell knows a variable's value, so a word that comes to nothing is settled here, as the kernel settles one written so.
  for (const [bad, reason] of [["$NONE", "empty"], ["a | $NONE", "empty"], ["a > $NONE", "target"], ["$NONE > f", "redirect"]]) {
    await assert.rejects(parseCommandLine(bad, { read }), { code: "shell.syntax", reason }, bad);
  }
  assert.deepEqual((await parseCommandLine("$NONE echo hi", { read }))[0].pipeline[0].argv, ["echo", "hi"]);
});

// The kernel's reading and grouping (HK-14, HK-15) against the tables they were written from, and against what the
// shell did itself before the kernel did.
test("the pinned kernel reads and groups every line as its tables say, and as the shell did before the kernel", async () => {
  for (const vector of lineSpec.vectors) {
    const request = Buffer.from(vector.request, "hex").toString("utf8").slice("line ".length);
    assert.equal(await read(request), Buffer.from(vector.response, "hex").toString("utf8"), JSON.stringify(request));
  }
  const context = { env: { X: "x y", Y: "y", NAME: "n" }, status: 7 };
  let same = 0;
  let refusedBoth = 0;
  let gone = 0;
  for (const text of sampleLines(2500)) {
    assert.equal(await read(text), readBySpec(text), JSON.stringify(text));
    // What an assignment is changed on purpose (by how it is written, not by what it comes to), so lines with an =
    // are held to the tables alone.
    if (text.includes("=")) continue;
    const before = await Promise.resolve().then(() => parseBefore(text, context)).catch((error) => { assert.equal(error.code, "shell.syntax"); return null; });
    const now = await parseCommandLine(text, { read, ...context }).catch((error) => { assert.equal(error.code, "shell.syntax", String(error)); return error; });
    if (before === null) { assert.ok(now instanceof Error, `${JSON.stringify(text)} was refused before and is taken now`); refusedBoth += 1; continue; }
    if (now instanceof Error) {
      // Taken before and refused now only where a word came to nothing: the shell used to drop it before grouping,
      // which let the next word stand in for it (`c > $NONE b` wrote to b).
      assert.ok(["empty", "redirect", "target"].includes(now.reason) && /\$/.test(text), `${JSON.stringify(text)} was taken before and is refused now: ${now.reason}`);
      gone += 1;
      continue;
    }
    assert.deepEqual(now, before, JSON.stringify(text));
    same += 1;
  }
  assert.ok(same > 300 && refusedBoth > 300, `${same} grouped alike, ${refusedBoth} refused alike, ${gone} refused now for a word that came to nothing`);
});

// Planted defects in the second reading: tables that read or group otherwise than the kernel are told apart by it,
// so a kernel built from either would fail the comparison above.
test("a table that takes an operator inside single quotes, or an assignment after a command's first word, is not the kernel's", async () => {
  const wrong = structuredClone(lineSpec.table);
  wrong[2][6] = [0, 11, 0];
  assert.equal(await read("echo 'a|b'"), readBySpec("echo 'a|b'"));
  assert.notEqual(readBySpec("echo 'a|b'", wrong), await read("echo 'a|b'"));
  const grouped = structuredClone(lineSpec.group);
  grouped[4][1] = [3, 0];
  assert.equal(await read("cmd A=1 B=2"), readBySpec("cmd A=1 B=2"));
  assert.notEqual(readBySpec("cmd A=1 B=2", lineSpec.table, grouped), await read("cmd A=1 B=2"));
});

test("a line is read into a list of pipelines of commands with their redirections", async () => {
  const list = await parseCommandLine("A=1 probe x | cat > out.txt && echo ok || echo no; pwd", { read });
  assert.deepEqual(list.map((item) => [item.op, item.pipeline.map((c) => c.argv.join(" "))]), [[null, ["probe x", "cat"]], ["&&", ["echo ok"]], ["||", ["echo no"]], [";", ["pwd"]]]);
  assert.deepEqual(list[0].pipeline[0].assigns, [["A", "1"]]);
  assert.deepEqual(list[0].pipeline[1].redirects, [{ op: ">", path: "out.txt" }]);
  assert.deepEqual((await parseCommandLine("echo a;", { read })).length, 1);
  for (const bad of ["| a", "a |", "a && ", "&& a", "a ; ; b", "> f", "echo >", "a | | b"]) await assert.rejects(parseCommandLine(bad, { read }), { code: "shell.syntax" }, bad);
});

test("a path is in the workspace or it is not: nothing above the root, nothing that could name another place", () => {
  assert.equal(resolvePath("/", "a/b/../c"), "a/c");
  assert.equal(resolvePath("/a/b", ".."), "a");
  assert.equal(resolvePath("/a/b", "/x"), "x");
  assert.equal(resolvePath("/a", "../.."), null);
  assert.equal(resolvePath("/", ".."), null);
  assert.equal(resolvePath("/", "a\\..\\.."), null);
  assert.equal(resolvePath("/", "a\u0000"), null);
});

// ── dispatch ──
test("every command is asked of the kernel's command word first, and a program of the table runs as a process", async () => {
  const shell = space.shell();
  const piped = await line(shell, "echo hello | probe stdin");
  assert.deepEqual([piped.status, piped.out, piped.err], [0, "HELLO\n", "read 6 bytes\n"]);
  assert.deepEqual(piped.answers.map((said) => `${said.name}: ${said.line} -> ${said.answer}`), ["echo: builtin yes inside -> builtin", "probe: table yes inside -> run"]);
  // The name runs the program its table names, by κ.
  assert.equal(piped.answers[1].label, labelOf(probe));
  assert.deepEqual(await line(shell, "probe hello").then((r) => r.out), "hello from a component\n");
  assert.equal(liveProcesses(), 0, "no process is left");
});

test("a path outside the workspace refuses the whole line: nothing of it runs", async () => {
  const shell = space.shell();
  for (const text of ["cd ..", "echo made > made.txt; cd ..", "cat ../x", "echo x > ../x", "probe cat ../secret", "mkdir a && cd a && cd ../.."]) {
    const result = await line(shell, text);
    assert.equal(result.status, 126, text);
    assert.equal(result.refused, true, text);
    assert.ok(result.answers.some((said) => said.line.endsWith("outside") && said.answer === "refuse"), text);
    assert.match(result.err, /refused, nothing on this line ran: the kernel answered refuse to "(builtin|table) yes outside".*\(shell\.refused\)/, text);
  }
  assert.equal((await space.workspace.stat("made.txt").catch((error) => error.code)), "fs.absent", "the line before the refused cd did not run");
  assert.equal((await space.workspace.stat("a").catch((error) => error.code)), "fs.absent");
  assert.equal(shell.cwd, "/");
});

test("an unknown name is not found, typed, with status 127, and || runs after it", async () => {
  const shell = space.shell();
  const missing = await line(shell, "nosuch thing");
  assert.deepEqual([missing.status, missing.answers[0].line, missing.answers[0].answer], [127, "none no inside", "notfound"]);
  assert.match(missing.err, /nosuch: not found.*\(shell\.notfound\)/);
  assert.equal((await line(shell, "nosuch || echo fallback")).out, "fallback\n");
  assert.equal((await line(shell, "nosuch && echo never")).out, "");
});

test("a table's program whose bytes are not its κ is refused by the kernel, and nothing of the line runs", async () => {
  const shell = createShell({ workspace: space.workspace, decide: kernels.command.decide, read, labelOf, spawn: () => assert.fail("nothing is spawned"), commands: { lookup: (name) => (name === "probe" ? labelOf(probe) : null), bytes: async () => tty } });
  const result = await line(shell, "echo before > before.txt; probe hello");
  assert.deepEqual([result.status, result.answers[1].line, result.answers[1].answer], [126, "table no inside", "refuse"]);
  assert.equal(await space.workspace.stat("before.txt").catch((error) => error.code), "fs.absent");
});

test("the builtins work on the workspace, with redirections, && || ; and exit codes", async () => {
  const shell = space.shell({ env: { GREETING: "hi" } });
  const run = (text) => line(shell, text);
  assert.equal((await run("mkdir -p src/deep && echo $GREETING there > src/deep/a.txt && echo more >> src/deep/a.txt")).status, 0);
  assert.equal((await run("cat src/deep/a.txt")).out, "hi there\nmore\n");
  assert.equal((await run("cd src && pwd && cp deep/a.txt b.txt && mv b.txt deep && ls deep")).out, "/src\na.txt\nb.txt\n");
  assert.equal(shell.cwd, "/src");
  assert.equal((await run("ls ..")).out, "src/\n");
  assert.equal((await run("probe stdin < deep/b.txt")).out, "HI THERE\nMORE\n");
  assert.equal((await run("cat deep/a.txt | probe stdin | cat > /up.txt; cat ../up.txt")).out, "HI THERE\nMORE\n");
  const failed = await run("rm deep");
  assert.deepEqual([failed.status, failed.err], [1, "rm: deep: is a folder (rm -r removes one)\n"]);
  assert.equal((await run("rm -r deep && ls")).out, "");
  assert.equal((await run("mkdir x/y")).status, 1);
  assert.equal((await run("cat nothing.txt || echo $?")).out, "1\n", "$? is the status before the line: the mkdir's");
  assert.equal((await run("probe exit 3 && echo never")).status, 1, "WASI 0.2's exit says failure, not which code");
  assert.equal((await run("probe exit 3 || echo after")).out, "after\n");
  assert.equal((await run("NAME=one")).status, 0);
  assert.match((await run("env")).out, /^HOME=\/\nNAME=one\nPWD=\/src\n/m);
  assert.equal((await run("NAME=two probe args")).out.split("\n").includes("env NAME=two"), true, "an assignment before a command is that command's");
  // The stored workspace keeps a folder while something is in it: src, emptied by the rm, is gone.
  assert.equal((await run("cd /; ls")).out, "up.txt\n");
  assert.equal((await run("echo -n a; echo b")).out, "ab\n");
  assert.equal((await run("exit 4")).status, 4);
  assert.equal(shell.ended, true);
  await assert.rejects(shell.run("echo"), { code: "shell.ended" });
  assert.equal((await line(space.shell(), "echo 'unclosed")).err, "prism-shell: a quote is not closed (shell.syntax)\n");
  assert.equal(liveProcesses(), 0);
});

test("a program that imports what the kernel will not link is refused, typed, and its line goes on", async () => {
  const result = await line(space.shell(), "sockets; echo next");
  assert.match(result.err, /wasi\.refused/);
  assert.equal(result.out, "next\n");
  assert.equal(liveProcesses(), 0);
});

// ── processes ──
test("a process: started only on the kernel's start, its output delivered, its exit ended, its worker gone", async () => {
  const process = await space.spawn("probe", ["hello"]);
  assert.equal(process.verified, true);
  assert.equal(await collect(process.output), "hello from a component\n");
  assert.deepEqual(await process.exit, { code: 0, refused: [] });
  assert.deepEqual(lines(process.trail), ["none start yes -> start", "running output yes -> deliver", "running exit yes -> end"]);
  assert.equal(process.phase, "exited");
  assert.equal(liveProcesses(), 0);
  // After the exit: a kill, a resize and input are each asked, and each is ignored.
  assert.equal(await process.kill(), "ignore");
  assert.equal(await process.resize(100, 30), "ignore");
  assert.equal(process.size, null);
});

test("a kill always ends a process; its exit says killed", async () => {
  const process = await space.spawn("probe", ["spin"], { terminal: { cols: 80, rows: 24 } });
  assert.equal(await process.resize(120, 40), "deliver");
  assert.deepEqual(process.size, { cols: 120, rows: 40 });
  assert.equal(await process.kill(), "end");
  const exit = await process.exit;
  assert.deepEqual([exit.code, exit.reason, exit.error], [null, "killed", "engine.killed"]);
  assert.deepEqual(lines(process.trail), ["none start yes -> start", "running resize yes -> deliver", "running kill yes -> end", "running exit yes -> end"]);
  assert.equal(liveProcesses(), 0);
});

test("an exit is a code or a typed reason: time and trap", async () => {
  const slow = await space.spawn("probe", ["spin"], { timeoutMs: 300 });
  assert.deepEqual(await slow.exit.then(({ reason, error }) => [reason, error]), ["time", "engine.time"]);
  const trapped = await space.spawn("probe", ["trap"]);
  assert.deepEqual(await trapped.exit.then(({ reason, error }) => [reason, error]), ["trap", "engine.trap"]);
  assert.equal(liveProcesses(), 0);
});

test("a name the table does not hold, or bytes that are not its κ, are refused before any worker starts", async () => {
  await assert.rejects(space.spawn("nosuch"), (error) => error.code === "process.refused" && error.answer === "refuse" && error.verified === false);
  await assert.rejects(spawnProcess(tty, { expected: labelOf(probe), decide: kernels.process.decide, imports: kernels.programImports.decide }), { code: "process.refused" });
  assert.equal(liveProcesses(), 0);
});

test("output after the exit is never delivered, even from a host that writes it", async () => {
  let late = null;
  // A host that writes one more chunk once the process has ended.
  const runner = async (bytes, options) => { const real = await spawnComponent(bytes, options); late = () => options.output(1, enc.encode("late\n")); return real; };
  const process = await spawnProcess(probe, { expected: labelOf(probe), args: ["hello"], decide: kernels.process.decide, imports: kernels.programImports.decide, runner });
  const read = collect(process.output);
  await process.exit;
  late();
  assert.equal(await process.kill(), "ignore"); // asked after the late chunk, so it has been answered
  assert.equal(await read, "hello from a component\n");
  assert.deepEqual(process.delivered, { chunks: 1, bytes: 23 });
  assert.deepEqual(lines(process.trail).slice(-3), ["running exit yes -> end", "exited output yes -> ignore", "exited kill yes -> ignore"]);
  assert.equal(liveProcesses(), 0);
});

test("a process's input reaches it only as the kernel delivers it, and its output in the order written", async () => {
  const process = await space.spawn("probe", ["stdin"], { stdin: enc.encode("given "), open: false });
  assert.equal(await collect(process.output), "read 6 bytes\nGIVEN ", "as the program wrote them: it flushes its stdout at its exit");
  await process.exit;
  const writer = process.input.getWriter();
  await writer.write("after the exit");
  assert.deepEqual(lines(process.trail).slice(-1), ["exited input yes -> ignore"]);
});
