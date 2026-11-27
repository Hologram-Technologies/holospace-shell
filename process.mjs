// A holospace's processes: a WASI 0.2 program (wasi.mjs) run as a process whose every event is the kernel's to decide.
//
// It decides nothing. Each event is put to the kernel's process word (HK-11, route `process`):
// `<phase> <event> <verified>`, phase none|running|exited, event start|output|input|resize|kill|exit, and the
// process acts only on the answer:
//   start    the program is started (anything else refuses the spawn, process.refused, and no worker is started)
//   deliver  the chunk of output reaches `output`, the input reaches the program, the size is taken
//   end      a kill ends the program; an exit ends the process
//   ignore   nothing happens (after the exit)
//   refuse   nothing happens, and the caller is told (process.refused)
// Nothing is delivered that the kernel did not answer `deliver`. The events are asked one at a time in the order
// they happened, so an answer is always about the phase the earlier events left.
//
// The program is verified when its bytes hash (BLAKE3, the store's labelOf) to the κ its holospace's command table
// names for it, so that a name always runs the same bytes. That is the only rule here; the kernel is told the
// answer (`verified`) and decides what follows from it.
//
// Its imports are linked by the kernel's imports word (HK-10), as wasi.mjs asks it. Each process is one worker,
// started for it and ended when it exits however it ends; none is kept warm, so none is left after.
import { blake3Hex } from "./hash.mjs";
import { jspiAvailable, spawnComponent } from "./wasi.mjs";

export { wasiWorkers as liveProcesses } from "./wasi.mjs";

const refuse = (code, message, more = {}) => { throw Object.assign(new Error(message), { code, ...more }); };
const enc = new TextEncoder();

/** The typed reason a process ended without an exit code, from the host's refusal. */
export const REASONS = Object.freeze({ "engine.killed": "killed", "engine.memory": "memory", "engine.time": "time", "engine.trap": "trap" });
/** Whether bytes are the program a table names: their BLAKE3 label is the κ it gives. */
export const verifiedBy = (bytes, expected) => (bytes instanceof Uint8Array && typeof expected === "string" && `blake3:${blake3Hex(bytes)}` === expected ? "yes" : "no");

const sizeOf = (cols, rows) => {
  const ok = (n) => Number.isInteger(n) && n > 0 && n <= 1000;
  if (!ok(cols) || !ok(rows)) refuse("process.size", `a terminal is 1 to 1000 columns and rows, not ${cols} by ${rows}`);
  return Object.freeze({ cols, rows });
};

/**
 * Start a program as a process. `bytes` are the program (null when the table names none), `expected` the κ its
 * holospace's command table names for it. `decide` is the kernel's process word, `imports` its imports word.
 * Options:
 *   args, env ({ name: value }), cwd (a workspace path), workspace (a provider), name (its first argument)
 *   terminal { cols, rows }   the size it starts at, given to the program as COLUMNS and LINES (WASI 0.2 has no
 *                             terminal size of its own, so a program cannot learn of a later resize)
 *   stdin (bytes given first), open (more input may come: default where the engine can suspend a program, JSPI)
 *   separate                  stderr is `errors`, apart from `output`, which is then stdout alone
 *   grants, timeoutMs, jspi, runner (what runs the component: spawnComponent)
 * Gives, once the kernel has answered start and the program's worker has started:
 *   input     a WritableStream of bytes (or text); each write is put to the kernel as input
 *   output    a ReadableStream of what it writes to stdout and stderr, in order, each chunk as the kernel answered
 *   exit      a promise of { code } or, ended otherwise, { code: null, reason, error, message }: reason one of
 *             killed, memory, time, trap; error the host's own code (a refused blocking read ends it as a trap)
 *   kill()    asks the kernel; on `end` the program is ended. Gives the answer.
 *   resize(cols, rows)   asks the kernel; on `deliver` the size is taken (`size`, and onresize). Gives the answer.
 *   phase, verified, label, trail (each question and answer, in order), delivered ({ chunks, bytes })
 */
export async function spawnProcess(bytes, { expected = null, decide, imports, args = [], env = {}, cwd = "", workspace = null, name = "program", terminal = null, stdin = null, open, separate = false, grants = [], timeoutMs, jspi = jspiAvailable(), runner = spawnComponent } = {}) {
  if (typeof decide !== "function") refuse("process.decide", "a process needs the kernel's process word, decide(line)");
  const verified = verifiedBy(bytes, expected);
  let phase = "none";
  const trail = [];
  const ask = async (event) => {
    const line = `${phase} ${event} ${verified}`;
    const answer = String(await decide(line)).trim();
    trail.push(Object.freeze({ line, answer }));
    return answer;
  };
  // The events, one at a time, in the order they happened.
  let turn = Promise.resolve();
  const inOrder = (work) => { const next = turn.then(work); turn = next.catch(() => {}); return next; };

  const answered = await ask("start");
  if (answered !== "start") refuse("process.refused", `${name} was not started: the kernel answered ${answered} to "none start ${verified}"`, { answer: answered, verified: verified === "yes" });
  phase = "running";

  let out, err;
  const output = new ReadableStream({ start: (controller) => { out = controller; } });
  const errors = separate ? new ReadableStream({ start: (controller) => { err = controller; } }) : null;
  const delivered = { chunks: 0, bytes: 0 };
  const close = () => { for (const controller of [out, err]) try { controller?.close(); } catch { /* closed */ } };
  // What the program writes, as it comes: each chunk is delivered only when the kernel answers deliver.
  const written = (fd, chunk) => { inOrder(async () => {
    if ((await ask("output")) !== "deliver") return;
    delivered.chunks += 1;
    delivered.bytes += chunk.length;
    try { (fd === 2 && err ? err : out).enqueue(chunk); } catch { /* the reader has gone */ }
  }).catch(() => {}); };

  let size = terminal ? sizeOf(terminal.cols, terminal.rows) : null;
  const environment = { ...(size ? { COLUMNS: String(size.cols), LINES: String(size.rows) } : {}), ...env };
  let spawned;
  try {
    spawned = await runner(bytes, { args, env: environment, cwd, workspace, name, stdin, open: open ?? jspi, decide: imports, grants, jspi, ...(timeoutMs === undefined ? {} : { timeoutMs }), output: written });
  } catch (error) {
    // It never ran (its imports were refused, or its bytes are not a component): the process ends here.
    await inOrder(async () => { if ((await ask("exit")) === "end") phase = "exited"; close(); });
    throw error;
  }

  let ended;
  const exit = new Promise((resolve) => { ended = resolve; });
  spawned.exit.then(
    ({ code, refused }) => ({ code, refused }),
    (error) => ({ code: null, reason: REASONS[error?.code] ?? "trap", error: error?.code ?? "engine.trap", message: String(error?.message ?? error), refused: error?.refused ?? [] }),
  ).then((outcome) => inOrder(async () => {
    const answer = await ask("exit");
    if (answer !== "end") return ended({ code: null, reason: "trap", error: "process.kernel", message: `the kernel answered ${answer} to the exit`, refused: outcome.refused });
    phase = "exited";
    close();
    ended(outcome);
  })).catch((error) => ended({ code: null, reason: "trap", error: "process.kernel", message: `the kernel did not answer the exit: ${error?.message ?? error}`, refused: [] }));

  const listeners = new Set();
  const input = new WritableStream({
    write: (chunk) => inOrder(async () => {
      const answer = await ask("input");
      if (answer === "refuse") refuse("process.refused", `input was refused: the kernel answered refuse`);
      if (answer === "deliver") spawned.write(typeof chunk === "string" ? enc.encode(chunk) : new Uint8Array(chunk));
    }),
    close: () => inOrder(async () => { if ((await ask("input")) === "deliver") spawned.end(); }),
  });

  return Object.freeze({
    label: expected, name, verified: verified === "yes",
    get phase() { return phase; },
    get size() { return size; },
    get trail() { return [...trail]; },
    get delivered() { return { ...delivered }; },
    input, output, errors, exit,
    kill: () => inOrder(async () => {
      const answer = await ask("kill");
      if (answer === "end") spawned.kill();
      return answer;
    }),
    resize: (cols, rows) => {
      const next = sizeOf(cols, rows);
      return inOrder(async () => {
        const answer = await ask("resize");
        if (answer === "deliver") { size = next; for (const listener of [...listeners]) { try { listener(next); } catch { /* the listener's */ } } }
        return answer;
      });
    },
    /** Told each size the kernel let the process take. Returns the remover. */
    onresize(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  });
}
