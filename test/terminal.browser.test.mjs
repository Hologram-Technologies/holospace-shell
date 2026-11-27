// Processes (HK-11), the Prism shell (HK-12) and the terminal in Chromium, Firefox and WebKit, on the pinned kernel.
// The library's modules as they are, and space.html as bundle.mjs makes it (run it first: `node bundle.mjs`, which also
// fetches jco and xterm by their pins). Playwright is taken from the global install (PLAYWRIGHT_MODULE overrides where).
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const root = fileURLToPath(new URL("../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".css": "text/css" };
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (pathname === "/process-test.html") { response.setHeader("content-type", types[".html"]); return response.end('<!doctype html><meta charset="utf-8"><title>Processes</title>'); }
    const path = resolve(root, "." + pathname);
    assert.ok(path.startsWith(root.endsWith(sep) ? root : root + sep));
    response.setHeader("content-type", types[extname(path)] ?? "application/octet-stream");
    response.end(await readFile(path));
  } catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;
test.after(() => server.close());
const BROWSERS = (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",");

for (const name of BROWSERS) {
  test(`${name}: processes and the Prism shell: spawn, stream, kill and exit; a pipeline; refused and unknown commands; nothing after an exit; no worker left`, async (t) => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${url}process-test.html`);
      const out = await page.evaluate(async () => {
        const lib = await import("./holospace.mjs");
        const { spawnComponent } = await import("./wasi.mjs");
        const enc = new TextEncoder();
        const dec = new TextDecoder();
        const bytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
        const collect = async (stream) => { const parts = []; for (const reader = stream.getReader(); ;) { const { done, value } = await reader.read(); if (done) break; parts.push(dec.decode(value)); } return parts.join(""); };
        const lines = (trail) => trail.map(({ line, answer }) => `${line} -> ${answer}`);
        const h = await lib.openHolospace({ backing: lib.memoryBacking(), locks: null });
        const [probe, tty] = [await bytes("./fixtures/wasi/probe.wasm"), await bytes("./fixtures/wasi/tty.wasm")];
        const space = await h.app({ address: lib.labelOf(probe) });
        await space.commands.add("probe", probe);
        await space.commands.add("tty", tty);
        await space.commands.add("sockets", await bytes("./fixtures/wasi/sockets.wasm"));
        const result = { jspi: lib.jspiAvailable() };

        // Spawn and stream: the first run transpiles (jco, in a worker of its own), a second starts from memory.
        let started = performance.now();
        const hello = await space.spawn("probe", ["hello"]);
        result.hello = { output: await collect(hello.output), exit: await hello.exit, trail: lines(hello.trail), firstMs: performance.now() - started };
        const spawns = [];
        for (let i = 0; i < 5; i += 1) { started = performance.now(); const again = await space.spawn("probe", ["hello"]); spawns.push(performance.now() - started); await collect(again.output); await again.exit; }
        result.spawnMs = spawns.sort((a, b) => a - b)[2];
        // Kill: always ends it.
        const spin = await space.spawn("probe", ["spin"]);
        result.kill = { answer: await spin.kill(), exit: await spin.exit, trail: lines(spin.trail) };
        // An exit code.
        const failing = await space.spawn("probe", ["exit", "3"]);
        result.exitCode = (await failing.exit).code;
        // Output after the exit, from a host that writes it: asked, ignored, never delivered.
        let late = null;
        const runner = async (programBytes, options) => { const real = await spawnComponent(programBytes, options); late = () => options.output(1, enc.encode("late\n")); return real; };
        const watched = await lib.spawnProcess(probe, { expected: lib.labelOf(probe), args: ["hello"], decide: h.kernels.process.decide, imports: h.kernels.programImports.decide, runner });
        const read = collect(watched.output);
        await watched.exit;
        late();
        await watched.kill();
        result.late = { output: await read, delivered: watched.delivered, trail: lines(watched.trail).slice(-3) };
        // Input as it is typed: where the engine can suspend a program (JSPI). Elsewhere input is given when it starts.
        if (result.jspi) {
          const typed = await space.spawn("tty", ["lines"], { open: true });
          const reader = typed.output.getReader();
          const writer = typed.input.getWriter();
          await writer.write(enc.encode("abc\n"));
          result.typed = [dec.decode((await reader.read()).value)];
          await writer.write(enc.encode("de\n"));
          result.typed.push(dec.decode((await reader.read()).value));
          await writer.close();
          result.typed.push(dec.decode((await reader.read()).value));
          result.typedExit = await typed.exit;
        } else {
          const given = await space.spawn("tty", ["lines"], { stdin: enc.encode("abc\nde\n"), open: false });
          result.typed = [await collect(given.output)];
          result.typedExit = await given.exit;
        }
        // The shell.
        const shell = space.shell();
        const run = async (text) => { const parts = { out: [], err: [] }; const said = await shell.run(text, { out: (b) => parts.out.push(dec.decode(b)), err: (b) => parts.err.push(dec.decode(b)) }); return { status: said.status, out: parts.out.join(""), err: parts.err.join(""), answers: said.answers.map((a) => `${a.line} -> ${a.answer}`) }; };
        result.pipeline = await run("echo hello there | probe stdin");
        // A program starts at the workspace's root: its C library does not ask wasi:cli for the directory it is given.
        result.files = await run("mkdir src && echo kept > src/a.txt && probe cat src/a.txt | probe stdin > src/b.txt; cd src; cat b.txt; pwd");
        await run("cd /");
        result.outside = await run("cd ..");
        result.outsideAfter = await run("echo first > first.txt; cat ../../x");
        result.firstWritten = await space.workspace.stat("first.txt").then(() => true, () => false);
        result.unknown = await run("nosuch arg || echo fell through");
        result.refusedImports = await run("sockets");
        result.workers = lib.liveProcesses();
        return result;
      });
      t.diagnostic(`${name}: JSPI ${out.jspi}; first spawn to exit ${Math.round(out.hello.firstMs)} ms (jco loaded and run); spawn of a cached program ${out.spawnMs.toFixed(1)} ms (median of 5)`);
      assert.deepEqual([out.hello.output, out.hello.exit.code], ["hello from a component\n", 0]);
      assert.deepEqual(out.hello.trail, ["none start yes -> start", "running output yes -> deliver", "running exit yes -> end"]);
      assert.deepEqual([out.kill.answer, out.kill.exit.reason, out.kill.exit.error], ["end", "killed", "engine.killed"]);
      assert.deepEqual(out.kill.trail, ["none start yes -> start", "running kill yes -> end", "running exit yes -> end"]);
      assert.equal(out.exitCode, 1, "WASI 0.2's exit says failure, not which code");
      assert.equal(out.late.output, "hello from a component\n");
      assert.deepEqual(out.late.delivered, { chunks: 1, bytes: 23 }, "nothing was delivered after the exit");
      assert.deepEqual(out.late.trail, ["running exit yes -> end", "exited output yes -> ignore", "exited kill yes -> ignore"]);
      if (out.jspi) assert.deepEqual(out.typed, ["> ABC\n", "> DE\n", "bye\n"], "each line answered as it was typed");
      else assert.deepEqual(out.typed, ["> ABC\n> DE\nbye\n"]);
      assert.equal(out.typedExit.code, 0);
      assert.deepEqual([out.pipeline.status, out.pipeline.out, out.pipeline.err], [0, "HELLO THERE\n", "read 12 bytes\n"]);
      assert.deepEqual(out.pipeline.answers, ["builtin yes inside -> builtin", "table yes inside -> run"]);
      assert.deepEqual([out.files.status, out.files.out], [0, "KEPT\n/src\n"]);
      assert.deepEqual([out.outside.status, out.outside.answers], [126, ["builtin yes outside -> refuse"]]);
      assert.match(out.outside.err, /shell\.refused/);
      assert.deepEqual([out.outsideAfter.status, out.firstWritten], [126, false], "a refused line runs nothing of itself");
      assert.deepEqual([out.unknown.answers[0], out.unknown.out], ["none no inside -> notfound", "fell through\n"]);
      assert.match(out.unknown.err, /nosuch: not found.*\(shell\.notfound\)/);
      assert.match(out.refusedImports.err, /wasi\.refused/);
      assert.equal(out.workers, 0, "no process's worker is left");
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

for (const name of BROWSERS) {
  test(`${name}: space.html's Terminal: xterm loaded only when opened, a shell on the app's files, a program that redraws drawn right`, async (t) => {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      const asked = [];
      page.on("request", (request) => asked.push(new URL(request.url()).pathname));
      await page.goto(`${url}space.html#app=${await labelOfFixture("fixtures/Calculator.v6.holo")}&holo=${encodeURIComponent(`${url}fixtures/Calculator.v6.holo`)}`);
      await page.waitForFunction(() => window.holospace?.ready === true || window.holospace?.terminal !== undefined, null, { timeout: 60_000 });
      await page.waitForFunction(() => window.holospace?.terminal !== undefined, null, { timeout: 60_000 });
      assert.equal(await page.evaluate(() => window.holospace.verdict), "verified");
      const before = asked.filter((path) => /terminal|xterm/.test(path));
      assert.deepEqual(before, [], "nothing of the terminal is fetched before it is opened");
      assert.equal(await page.isHidden("#terminal"), true);
      let started = Date.now();
      await page.click("#terminal-open");
      await page.waitForFunction(() => window.holospace.terminal.status?.version !== undefined || window.holospace.terminal.status?.error !== undefined, null, { timeout: 30_000 });
      const opened = await page.evaluate(() => ({ status: { version: window.holospace.terminal.status.version, error: window.holospace.terminal.status.error, openMs: window.holospace.terminal.status.openMs }, hidden: document.getElementById("terminal").hidden }));
      assert.deepEqual([opened.status.version, opened.status.error, opened.hidden], ["6.0.0", undefined, false]);
      const xtermFiles = asked.filter((path) => path.startsWith("/terminal/xterm/")).sort();
      assert.deepEqual(xtermFiles, ["/terminal/xterm/addon-fit.mjs", "/terminal/xterm/xterm.css", "/terminal/xterm/xterm.mjs"]);
      t.diagnostic(`${name}: the terminal opened in ${opened.status.openMs} ms (terminal.mjs and xterm fetched, checked against their labels, imported)`);
      // The app's command table: the test programs, by their κ.
      await page.evaluate(async () => {
        const bytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());
        await window.holospace.terminal.commands.add("probe", await bytes("./fixtures/wasi/probe.wasm"));
        await window.holospace.terminal.commands.add("tty", await bytes("./fixtures/wasi/tty.wasm"));
      });
      const type = async (line) => { await page.evaluate((text) => { window.holospace.terminal.type(text); }, `${line}\r`); await page.evaluate(() => window.holospace.terminal.idle()); };
      const screen = () => page.evaluate(() => window.holospace.terminal.screen());
      started = Date.now();
      await type("echo hello there | probe stdin");
      t.diagnostic(`${name}: a pipeline of a builtin into a program, typed to its prompt: ${Date.now() - started} ms`);
      await type("cd ..");
      await type("nosuch");
      const said = await screen();
      assert.deepEqual(said.slice(0, 4), ["/$ echo hello there | probe stdin", "HELLO THERE", "read 12 bytes", "/$ cd .."]);
      assert.match(said.join("\n"), /cd: refused, nothing on this line ran: the kernel answered refuse to "builtin yes outside"/);
      assert.match(said.join("\n"), /nosuch: not found/);
      // A program that clears the screen and redraws with cursor moves, a carriage return and an erase.
      await type("tty draw");
      assert.deepEqual(await screen(), ["ALPHA              right", "beTA", "gamma", "count 3", "end", "/$ "]);
      // Typed into the terminal itself, as a person would.
      await page.click("#terminal-screen");
      await page.keyboard.type("echo typed");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => window.holospace.terminal.screen().slice(-3).join("|") === "/$ echo typed|typed|/$ ", null, { timeout: 10_000 });
      // A line typed to its answer on the screen (the command kernel asked, the builtin run, xterm drawn), and a
      // program already transpiled run from the prompt to its exit: medians of 5.
      const timed = await page.evaluate(async () => {
        const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
        const time = async (line) => { const started = performance.now(); window.holospace.terminal.type(`${line}\r`); await window.holospace.terminal.idle(); return performance.now() - started; };
        const echo = [];
        const program = [];
        for (let i = 0; i < 5; i += 1) { echo.push(await time(`echo ${i}`)); program.push(await time("probe hello")); }
        return { echo: median(echo), program: median(program) };
      });
      t.diagnostic(`${name}: echo typed to drawn ${timed.echo.toFixed(1)} ms; a cached program from the prompt to its exit ${timed.program.toFixed(1)} ms (medians of 5)`);
      assert.equal(await page.evaluate(() => window.holospace.terminal.processes()), 0, "no process's worker is left");
      // The control hides it, and shows it again as it was.
      await page.click("#terminal-open");
      assert.equal(await page.isHidden("#terminal"), true);
      await page.click("#terminal-open");
      await page.waitForFunction(() => !document.getElementById("terminal").hidden);
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

async function labelOfFixture(path) {
  const { labelOf } = await import("../store.mjs");
  return labelOf(new Uint8Array(await readFile(join(root, path))));
}
