// The Prism shell: a small shell over a holospace's workspace, whose every command is dispatched by the kernel.
//
// It decides nothing about what runs. Before anything of a line runs, each command in it is put to the kernel's
// command word (HK-12, route `command`): `<found> <verified> <path>`,
//   found     builtin (one of BUILTINS), table (the holospace's command table names a program for it, or the name
//             is one of prism-code's that the toolchain runs, check and build), none
//   verified  for a program: its bytes hash to the κ the table names for it (BLAKE3); for check and build, the
//             toolchain's listing hashes to the κ the shell pins for it (toolchain-pin.mjs); a builtin is the shell's own
//   path      inside, or outside when any path the command names (its arguments that are paths, its redirections,
//             from any directory the line could be in when it runs) is not in the workspace
// and acts on the answer: builtin runs the builtin, run starts the program as a process (process.mjs: its every
// event is the kernel's too), notfound says so (status 127). Any refuse refuses the whole line: nothing of it runs
// (status 126).
//
// The language: words, 'single' and "double" quotes, \ escapes, $NAME, ${NAME} and $? (expanded when the line is
// read, so an assignment takes effect from the next line), NAME=value (alone, it sets the shell's variable; before
// a command, that command's), pipes |, redirections > >> < (to and from files in the workspace), && || ;, and #
// comments. A pipeline runs one command after another, each given the whole output of the one before.
// The builtins: cd ls cat cp mv rm mkdir echo env pwd exit, and prism-code's test verify run, which judge and run a
// holo with the holospace's own open path and replace(). check and build are prism-code's own build (toolchain.mjs).
const refuse = (code, message, more = {}) => { throw Object.assign(new Error(message), { code, ...more }); };
const enc = new TextEncoder();

export const BUILTINS = Object.freeze(["cd", "ls", "cat", "cp", "mv", "rm", "mkdir", "echo", "env", "pwd", "exit", "test", "verify", "run"]);
/** prism-code's names that run its toolchain as a program (toolchain.mjs), each resolved to the toolchain's κ. */
export const TOOLCHAIN_COMMANDS = Object.freeze(["check", "build"]);
/** prism-code's commands the shell runs: `check && build && run` on a project in the workspace. */
export const PRISM_COMMANDS = Object.freeze(["check", "build", "test", "verify", "run"]);
/** The status a line ends with when it is refused, a name is not found, or a process ends without a code. */
export const STATUS = Object.freeze({ refused: 126, notfound: 127, killed: 130, time: 124, memory: 137, trap: 134 });

// ── reading a line ────────────────────────────────────────────────────────────────────────────────
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPERATORS = ["&&", "||", ">>", "|", ">", "<", ";"];

/** A line as tokens: { word } (expanded, quoting removed) or { op }. A malformed line is refused (shell.syntax). */
export function tokenize(line, { env = {}, status = 0 } = {}) {
  if (typeof line !== "string") refuse("shell.syntax", "a command line is text");
  const tokens = [];
  let word = null; // the word being read, or null between words
  let quoted = false; // whether any of it was quoted, so an empty "" is still a word
  const take = (text) => { word = (word ?? "") + text; };
  const end = () => { if (word !== null && (word !== "" || quoted)) tokens.push({ word }); word = null; quoted = false; };
  const variable = (at) => {
    if (line[at] === "?") return [String(status), at + 1];
    if (line[at] === "{") {
      const close = line.indexOf("}", at);
      const name = close < 0 ? "" : line.slice(at + 1, close);
      if (!NAME.test(name)) refuse("shell.syntax", `\${${name}} is not a variable`);
      return [env[name] ?? "", close + 1];
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(at))?.[0];
    return name ? [env[name] ?? "", at + name.length] : ["$", at];
  };
  for (let at = 0; at < line.length;) {
    const c = line[at];
    if (c === " " || c === "\t" || c === "\n" || c === "\r") { end(); at += 1; continue; }
    if (c === "#" && word === null) break;
    const op = OPERATORS.find((o) => line.startsWith(o, at));
    if (op) { end(); tokens.push({ op }); at += op.length; continue; }
    if (c === "&") refuse("shell.syntax", "& alone is not understood here: nothing runs in the background");
    if (c === "\\") { if (at + 1 >= line.length) refuse("shell.syntax", "the line ends in a \\"); take(line[at + 1]); at += 2; continue; }
    if (c === "'") {
      const close = line.indexOf("'", at + 1);
      if (close < 0) refuse("shell.syntax", "a ' is not closed");
      take(line.slice(at + 1, close)); quoted = true; at = close + 1; continue;
    }
    if (c === '"') {
      quoted = true; take("");
      for (at += 1; ; ) {
        if (at >= line.length) refuse("shell.syntax", 'a " is not closed');
        const d = line[at];
        if (d === '"') { at += 1; break; }
        if (d === "\\" && at + 1 < line.length && '"\\$`'.includes(line[at + 1])) { take(line[at + 1]); at += 2; continue; }
        if (d === "$") { const [value, next] = variable(at + 1); take(value); at = next; continue; }
        take(d); at += 1;
      }
      continue;
    }
    if (c === "$") { const [value, next] = variable(at + 1); take(value); at = next; continue; }
    take(c); at += 1;
  }
  end();
  return tokens;
}

/**
 * A line as a list: [{ op (null for the first, else "&&", "||" or ";"), pipeline: [command] }], each command
 * { assigns: [[name, value]], argv: [words], redirects: [{ op: ">" | ">>" | "<", path }] }.
 */
export function parse(line, context) {
  const tokens = tokenize(line, context);
  const list = [];
  let op = null;
  let pipeline = [];
  let command = null;
  const fresh = () => ({ assigns: [], argv: [], redirects: [] });
  const endCommand = (why) => {
    if (command === null || (command.argv.length === 0 && command.assigns.length === 0)) refuse("shell.syntax", `nothing to run ${why}`);
    if (command.argv.length === 0 && command.redirects.length > 0) refuse("shell.syntax", "a redirection with nothing to run");
    pipeline.push(command);
    command = null;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.word !== undefined) {
      command ??= fresh();
      const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(token.word);
      if (assign && command.argv.length === 0) command.assigns.push([assign[1], assign[2]]);
      else command.argv.push(token.word);
      continue;
    }
    if (token.op === ">" || token.op === ">>" || token.op === "<") {
      const target = tokens[i + 1];
      if (target?.word === undefined) refuse("shell.syntax", `${token.op} names no file`);
      command ??= fresh();
      command.redirects.push({ op: token.op, path: target.word });
      i += 1;
      continue;
    }
    if (token.op === "|") { endCommand("before |"); continue; }
    // && || ;
    endCommand(`before ${token.op}`);
    list.push({ op, pipeline });
    pipeline = [];
    op = token.op;
  }
  if (command !== null) endCommand("at the end");
  else if (pipeline.length > 0) refuse("shell.syntax", "nothing to run after |");
  if (pipeline.length > 0) list.push({ op, pipeline });
  else if (op !== null && op !== ";") refuse("shell.syntax", `nothing to run after ${op}`);
  return list;
}

// ── paths ─────────────────────────────────────────────────────────────────────────────────────────
/**
 * Where `path` is from the directory `cwd` (an absolute shell path, "/" the workspace's root): the workspace path
 * ("" the root, "a/b"), or null when it is not in the workspace (a ".." above the root, or a character that could
 * name another place than it says).
 */
export function resolvePath(cwd, path) {
  if (typeof path !== "string" || /[\u0000-\u001f\u007f\\]/.test(path)) return null;
  const parts = path.startsWith("/") ? [] : String(cwd).split("/").filter(Boolean);
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (parts.length === 0) return null; parts.pop(); continue; }
    parts.push(part);
  }
  return parts.join("/");
}
const shown = (at) => `/${at}`;

// The paths a command names: its redirections, and for a builtin its arguments that are paths; for a program, every
// argument that could be one (it has a /, or is . or ..), since what it does with them is its own.
const PATH_BUILTINS = new Set(["cd", "ls", "cat", "cp", "mv", "rm", "mkdir", "test", "verify", "run"]);
function pathsOf(command) {
  const [name, ...args] = command.argv;
  const paths = command.redirects.map((r) => r.path);
  if (name === undefined) return paths;
  // prism-code's commands take a project folder or a holo: each argument that is not a flag is a path.
  if (TOOLCHAIN_COMMANDS.includes(name)) return [...paths, ...args.filter((arg) => !(arg.startsWith("-") && arg.length > 1))];
  if (BUILTINS.includes(name)) {
    if (PATH_BUILTINS.has(name)) paths.push(...args.filter((arg) => !(arg.startsWith("-") && arg.length > 1)).filter((arg) => !(name === "cat" && arg === "-")));
    if (name === "cd" && args.length === 0) paths.push("/");
    return paths;
  }
  return [...paths, ...args.filter((arg) => arg.includes("/") || arg === "." || arg === "..")];
}

// ── the shell ─────────────────────────────────────────────────────────────────────────────────────
/**
 * A shell on a workspace. Given:
 *   workspace   a file provider (workspace.mjs) whose paths are the workspace's
 *   decide      the kernel's command word
 *   commands    the holospace's command table: lookup(name) -> κ or null, bytes(κ) -> Uint8Array or null
 *   spawn(name, args, options) -> a process (process.mjs), for a program the kernel answered run
 *   labelOf     BLAKE3 labels, as the store takes them
 *   env, cwd    where it starts ("/" the workspace's root)
 *   jspi        whether a program can be given input as it is typed (WebAssembly JSPI); elsewhere it is given none
 *   prism       prism-code's commands, each optional:
 *                 lookup(name) -> κ of the toolchain for check and build, or null; bytes(κ) -> its listing's bytes
 *                 spawn(name, args, options) -> check or build as a process (holospace.mjs, toolchain.mjs)
 *                 open(holoBytes, { prove }) -> the holospace's judgement (holospace.mjs open): test and verify
 *                 replace(holoBytes) -> the holospace's replace(): run
 * Gives { run(line, io) -> { status, refused, answers }, cwd, env, status, ended, input(bytes), endInput(),
 * interrupt(), resize(cols, rows), running }. `io` is { out(bytes), err(bytes) }, where a line's output goes.
 */
export function createShell({ workspace, decide, commands, spawn, labelOf, env = {}, cwd = "/", jspi = false, terminal = null, prism = {} } = {}) {
  if (typeof decide !== "function") refuse("shell.decide", "the shell needs the kernel's command word, decide(line)");
  const state = { cwd: shown(resolvePath("/", cwd) ?? ""), env: { HOME: "/", ...env }, status: 0, ended: false, foreground: null, size: terminal };
  state.env.PWD = state.cwd;

  // What the kernel is told of a command, and its answer.
  async function dispatch(command, cwds) {
    const name = command.argv[0];
    const paths = pathsOf(command);
    const inside = paths.every((path) => cwds.every((at) => resolvePath(at, path) !== null));
    let found = "none";
    let verified = "no";
    let label = null;
    let bytes = null;
    let toolchain = false;
    if (name === undefined || BUILTINS.includes(name)) { found = "builtin"; verified = "yes"; }
    else if (TOOLCHAIN_COMMANDS.includes(name)) {
      // prism-code's own: the toolchain's κ, never a name of the holospace's table (which cannot hold these names).
      if ((label = prism.lookup?.(name) ?? null) !== null) {
        found = "table";
        toolchain = true;
        bytes = await Promise.resolve().then(() => prism.bytes(label)).catch(() => null);
        verified = bytes instanceof Uint8Array && labelOf(bytes) === label ? "yes" : "no";
      }
    } else if ((label = commands?.lookup(name) ?? null) !== null) {
      found = "table";
      bytes = await commands.bytes(label).catch(() => null);
      verified = bytes !== null && labelOf(bytes) === label ? "yes" : "no";
    }
    const line = `${found} ${verified} ${inside ? "inside" : "outside"}`;
    const answer = String(await decide(line)).trim();
    return { name: name ?? "", line, answer, label, toolchain };
  }

  async function run(line, io = {}) {
    if (state.ended) refuse("shell.ended", "the shell has ended");
    const out = (bytes) => io.out?.(typeof bytes === "string" ? enc.encode(bytes) : bytes);
    const err = (text) => io.err?.(typeof text === "string" ? enc.encode(text) : text);
    let list;
    try { list = parse(line, { env: state.env, status: state.status }); } catch (error) {
      if (error?.code !== "shell.syntax") throw error;
      err(`prism-shell: ${error.message} (shell.syntax)\n`);
      state.status = 2;
      return { status: 2, refused: false, answers: [], error: "shell.syntax" };
    }
    // Every command is asked before anything runs, with each directory the line could be in when it runs.
    const answers = [];
    let cwds = [state.cwd];
    for (const item of list) {
      for (const command of item.pipeline) {
        const said = await dispatch(command, cwds);
        answers.push(said);
        command.dispatched = said;
      }
      const [only] = item.pipeline;
      if (item.pipeline.length === 1 && only.argv[0] === "cd") {
        const target = only.argv[1] ?? "/";
        const next = cwds.map((at) => resolvePath(at, target)).filter((at) => at !== null).map(shown);
        cwds = [...new Set([...cwds, ...next])];
      }
    }
    const refusedBy = answers.filter((said) => said.answer !== "builtin" && said.answer !== "run" && said.answer !== "notfound");
    if (refusedBy.length > 0) {
      for (const said of refusedBy) err(`prism-shell: ${said.name}: refused, nothing on this line ran: the kernel answered ${said.answer} to "${said.line}"${said.line.endsWith("outside") ? " (a path is outside the workspace)" : ""} (shell.refused)\n`);
      state.status = STATUS.refused;
      return { status: STATUS.refused, refused: true, answers, error: "shell.refused" };
    }
    for (const item of list) {
      if (state.ended) break;
      if ((item.op === "&&" && state.status !== 0) || (item.op === "||" && state.status === 0)) continue;
      state.status = await pipeline(item.pipeline, { out, err });
    }
    return { status: state.status, refused: false, answers };
  }

  async function pipeline(commands, { out, err }) {
    let given = null; // what the command before gave, as bytes
    let status = 0;
    for (let i = 0; i < commands.length; i += 1) {
      const last = i === commands.length - 1;
      const command = commands[i];
      const collected = [];
      let sink = last ? out : (bytes) => collected.push(bytes);
      const to = command.redirects.filter((r) => r.op !== "<").at(-1);
      if (to) sink = (bytes) => collected.push(bytes);
      try {
        const from = command.redirects.filter((r) => r.op === "<").at(-1);
        const stdin = from ? await workspace.readFile(at(from.path)) : given;
        status = await one(command, { stdin, terminal: i === 0 && !from, out: sink, err });
        if (to) {
          const bytes = join(collected);
          const path = at(to.path);
          const before = to.op === ">>" ? await workspace.readFile(path).catch((error) => (error?.code === "fs.absent" ? new Uint8Array() : Promise.reject(error))) : new Uint8Array();
          await workspace.writeFile(path, join([before, bytes]));
          collected.length = 0;
        }
      } catch (error) {
        err(`prism-shell: ${command.argv[0] ?? ""}: ${error?.message ?? error}${error?.code ? ` (${error.code})` : ""}\n`);
        status = 1;
      }
      given = join(collected);
    }
    return status;
  }

  // A shell path to a workspace path; a path that is not in the workspace is refused (it was asked of the kernel already).
  const at = (path) => resolvePath(state.cwd, path) ?? refuse("fs.path", `${path} is not in the workspace`);

  async function one(command, { stdin, terminal, out, err }) {
    const said = command.dispatched;
    const env = { ...state.env, ...Object.fromEntries(command.assigns) };
    if (command.argv.length === 0) { Object.assign(state.env, Object.fromEntries(command.assigns)); return 0; }
    const [name, ...args] = command.argv;
    if (said.answer === "notfound") { err(`prism-shell: ${name}: not found: ${TOOLCHAIN_COMMANDS.includes(name) ? "this shell was given no toolchain to run prism-code's" : "no builtin and no program in this holospace's command table has that name"} (shell.notfound)\n`); return STATUS.notfound; }
    if (said.answer === "builtin") return builtin(name, args, { stdin, out, err, env });
    // run: a program from the table, as a process.
    const interactive = terminal && jspi;
    const child = await (said.toolchain ? prism.spawn : spawn)(name, args, { cwd: state.cwd.slice(1), env, stdin: interactive ? null : stdin, open: interactive, separate: true, terminal: state.size });
    state.foreground = child;
    try {
      const pump = async (stream, take) => { for (const reader = stream.getReader(); ;) { const { done, value } = await reader.read(); if (done) break; take(value); } };
      const [outcome] = await Promise.all([child.exit, pump(child.output, out), pump(child.errors, err)]);
      if (outcome.code !== null) return outcome.code;
      err(`prism-shell: ${name}: ${outcome.reason === "killed" ? "killed" : `ended (${outcome.reason}): ${outcome.message}`} (${outcome.error})\n`);
      return STATUS[outcome.reason] ?? STATUS.trap;
    } finally { state.foreground = null; }
  }

  async function builtin(name, args, { stdin, out, err, env }) {
    const say = (text) => out(enc.encode(text));
    const fail = (text, status = 1) => { err(`${name}: ${text}\n`); return status; };
    const flags = (allowed) => {
      const set = new Set();
      const rest = [];
      for (const arg of args) {
        if (arg.startsWith("-") && arg.length > 1 && rest.length === 0) { for (const f of arg.slice(1)) { if (!allowed.includes(f)) refuse("shell.usage", `-${f} is not an option of ${name}`); set.add(f); } }
        else rest.push(arg);
      }
      return [set, rest];
    };
    const statOf = (path) => workspace.stat(path).catch((error) => (error?.code === "fs.absent" ? null : Promise.reject(error)));
    const base = (path) => path.slice(path.lastIndexOf("/") + 1);
    const into = async (from, to) => { const target = at(to); const there = await statOf(target); return there?.dir ? (target === "" ? base(from) : `${target}/${base(from)}`) : target; };
    try {
      switch (name) {
        case "pwd": say(`${state.cwd}\n`); return 0;
        case "echo": {
          const newline = args[0] !== "-n";
          say(`${(newline ? args : args.slice(1)).join(" ")}${newline ? "\n" : ""}`);
          return 0;
        }
        case "env":
          if (args.length > 0) return fail("takes no arguments; NAME=value before a command sets it for that command", 2);
          say(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => `${key}=${value}\n`).join(""));
          return 0;
        case "exit": {
          const code = args.length === 0 ? state.status : Number(args[0]);
          if (!Number.isInteger(code) || code < 0 || code > 255) return fail(`${args[0]} is not a status from 0 to 255`, 2);
          state.ended = true;
          return code;
        }
        case "cd": {
          if (args.length > 1) return fail("takes one folder", 2);
          const target = at(args[0] ?? "/");
          const there = await statOf(target);
          if (!there?.dir) return fail(`${args[0]}: not a folder`);
          state.cwd = shown(target);
          state.env.PWD = state.cwd;
          return 0;
        }
        case "ls": {
          const [, paths] = flags(["a", "l"]);
          const list = paths.length ? paths : ["."];
          let status = 0;
          for (const path of list) {
            const target = at(path);
            const there = await statOf(target);
            if (!there) { status = fail(`${path}: no such file or folder`); continue; }
            if (list.length > 1 && there.dir) say(`${path}:\n`);
            if (there.dir) say((await workspace.readDirectory(target)).map((entry) => `${entry.name}${entry.dir ? "/" : ""}\n`).join(""));
            else say(`${path}\n`);
          }
          return status;
        }
        case "cat": {
          if (args.length === 0) { if (stdin) out(stdin); return 0; }
          let status = 0;
          for (const path of args) {
            if (path === "-") { if (stdin) out(stdin); continue; }
            const target = at(path);
            const there = await statOf(target);
            if (!there || there.dir) { status = fail(`${path}: ${there ? "is a folder" : "no such file"}`); continue; }
            out(await workspace.readFile(target));
          }
          return status;
        }
        case "cp": case "mv": {
          if (args.length !== 2) return fail(`takes a file and where it goes`, 2);
          const from = at(args[0]);
          const there = await statOf(from);
          if (!there) return fail(`${args[0]}: no such file`);
          if (there.dir && name === "cp") return fail(`${args[0]}: is a folder; only files are copied`);
          const to = await into(from, args[1]);
          if (to === from) return fail(`${args[0]} and ${args[1]} are the same file`);
          if (name === "cp") await workspace.writeFile(to, await workspace.readFile(from));
          else await workspace.rename(from, to, { overwrite: true });
          return 0;
        }
        case "rm": {
          const [set, paths] = flags(["r", "f"]);
          if (paths.length === 0) return fail("names nothing to remove", 2);
          let status = 0;
          for (const path of paths) {
            const target = at(path);
            if (target === "") { status = fail("the workspace itself is not removed"); continue; }
            const there = await statOf(target);
            if (!there) { if (!set.has("f")) status = fail(`${path}: no such file or folder`); continue; }
            if (there.dir && !set.has("r")) { status = fail(`${path}: is a folder (rm -r removes one)`); continue; }
            await workspace.delete(target);
          }
          return status;
        }
        case "mkdir": {
          const [set, paths] = flags(["p"]);
          if (paths.length === 0) return fail("names no folder", 2);
          let status = 0;
          for (const path of paths) {
            const target = at(path);
            const there = await statOf(target);
            if (there) { if (!(set.has("p") && there.dir)) status = fail(`${path}: already exists`); continue; }
            const parent = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
            if (!set.has("p") && !(await statOf(parent))?.dir) { status = fail(`${path}: its folder does not exist (mkdir -p makes it)`); continue; }
            await workspace.createDirectory(target);
          }
          return status;
        }
        case "test": case "verify": case "run": return await judged(name, args, { say, fail });
        default: return fail("is not a builtin", 2);
      }
    } catch (error) {
      if (error?.code === "shell.usage") return fail(error.message, 2);
      throw error;
    }
  }

  // prism-code's test, verify and run, on a holo in the workspace: the one `build` wrote under the directory the
  // shell is in (.prism/build), or the one named. Each is judged by the holospace's own open path; nothing is taken
  // from the toolchain that built it.
  async function judged(name, args, { say, fail }) {
    if (args.some((arg) => arg.startsWith("-") && arg.length > 1) || args.length > 1) return fail(`usage: ${name} [<app.holo>]`, 2);
    let target;
    if (args.length === 1) target = at(args[0]);
    else {
      const folder = resolvePath(state.cwd, ".prism/build");
      const held = await workspace.readDirectory(folder).catch(() => []);
      const holos = held.filter((entry) => !entry.dir && entry.name.endsWith(".holo")).map((entry) => `${folder}/${entry.name}`);
      if (holos.length !== 1) return fail(holos.length === 0 ? `no holo was named and /${folder} holds none: build writes one` : `no holo was named and /${folder} holds ${holos.length}: name one`, 2);
      [target] = holos;
    }
    let bytes;
    try { bytes = await workspace.readFile(target); } catch (error) { return fail(`/${target}: ${error?.code === "fs.absent" ? "no such file" : error?.message ?? error}`, 2); }
    const label = labelOf(bytes);
    if (name === "run") {
      if (typeof prism.replace !== "function") return fail("this holospace runs no builds of its own: a project's holospace, or a holospace's page, runs one", 2);
      const result = await prism.replace(bytes);
      if (!result?.replaced) {
        say(`/${target}: not run: ${result?.reason ?? "refused"}${result?.why ? ` (${result.why})` : ""}. What runs is unchanged.\n`);
        return 1;
      }
      const how = result.started ? ", started" : `, in place of the build before${result.carried ? `, ${result.carried} steps carried` : ""}`;
      say(`/${target}: ${result.label} runs now, judged and proved here${how}${result.reason === "state.reset" ? ` (${result.why})` : ""}.\n`);
      return 0;
    }
    if (typeof prism.open !== "function") return fail("this shell has no holospace to judge a holo with", 2);
    if (name === "test") {
      const opened = await prism.open(bytes, { prove: false });
      const replay = opened.replay;
      if (!replay) { say(`/${target}: ${label}: its acceptance vectors were not replayed (${opened.facts?.vectors ?? "skipped"}): its bytes do not hold together\n`); return 1; }
      const failed = Array.isArray(replay.failed) ? replay.failed.length : Number(replay.failed ?? replay.total - replay.passed);
      say(`/${target}: ${label}: ${replay.passed} of ${replay.total} acceptance vectors pass${failed ? `, ${failed} fail` : ""}\n`);
      return opened.facts?.vectors === "passed" && failed === 0 ? 0 : 1;
    }
    // verify: every fact the launch verdict rests on, the verdict, and the proof record re-proved by Lean's kernel here.
    const opened = await prism.open(bytes);
    const facts = opened.facts ?? {};
    const replay = opened.replay ? `${opened.replay.passed}/${opened.replay.total}` : "not replayed";
    const reproved = opened.reproved
      ? (opened.reproved.passed ? `proved, ${opened.reproved.theorems?.length ?? 0} theorems` : `not proved: ${opened.reproved.reason ?? "refused"}`)
      : "not re-proved: this holospace has no Lean kernel to prove with";
    say(`/${target}: ${label}\n  seal ${facts.seal}, members ${facts.members}, provenance ${facts.provenance}, vectors ${facts.vectors} (${replay}), signature ${facts.signature}\n  verdict ${opened.verdict}\n  reproved ${reproved}\n`);
    return opened.verdict === "verified" && opened.proved === true ? 0 : 1;
  }

  return Object.freeze({
    run,
    get cwd() { return state.cwd; },
    get env() { return { ...state.env }; },
    get status() { return state.status; },
    get ended() { return state.ended; },
    /** The process the shell is waiting for, or null. */
    get running() { return state.foreground; },
    /** Input typed while a program runs, for that program (where it can be given input as it comes). */
    async input(bytes) { const child = state.foreground; if (!child) return; const writer = child.input.getWriter(); try { await writer.write(bytes); } finally { writer.releaseLock(); } },
    /** The end of the input typed for the running program. */
    async endInput() { const child = state.foreground; if (!child) return; await child.input.close().catch(() => {}); },
    /** Ends the running program, if the kernel answers end. Gives its answer, or null when nothing runs. */
    interrupt: () => state.foreground?.kill() ?? Promise.resolve(null),
    /** The terminal's size, for the programs started from now on and the one running. */
    resize(cols, rows) { state.size = { cols, rows }; return state.foreground?.resize(cols, rows) ?? Promise.resolve(null); },
  });
}

function join(parts) {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.length; }
  return all;
}
