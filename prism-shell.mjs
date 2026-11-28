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
// The language is the kernel's to read and to group (HK-14 and HK-15, `line`: the shell asks it for every line and only puts its answer
// together): words, 'single' and "double" quotes, \ escapes, $NAME, ${NAME} and $? (given their values when the line is
// read, so an assignment takes effect from the next line), NAME=value (alone, it sets the shell's variable; before
// a command, that command's), pipes |, redirections > >> < (to and from files in the workspace), && || ;, and #
// comments. A pipeline runs one command after another, each given the whole output of the one before.
// The builtins: cd ls cat cp mv rm mkdir echo env pwd exit; prism-code's vectors (and test, its alias here) and run,
// which judge and run a holo with the holospace's own open path and replace(); share, the link that opens a build in
// any holospace; and each of prism-code's verbs a browser cannot carry out, which answers notsupported (status 69,
// shell.notsupported) naming the command to run instead. init, check, build, verify and inspect are prism-code's own
// (toolchain.mjs), with its arguments, exit codes and --json reports; verify is the shell's own judgement of a holo
// when the shell was given no toolchain.
const refuse = (code, message, more = {}) => { throw Object.assign(new Error(message), { code, ...more }); };
const enc = new TextEncoder();

/**
 * prism-code's verbs a browser cannot carry out, each with why: they serve, watch or edit on the machine, write to a
 * registry or a repository with credentials, sign, or read a folder outside the holospace. Each answers notsupported,
 * naming `npx prism-code@<version> <verb>` to run instead. (rm is also the shell's own builtin, which it stays.)
 */
export const NOT_SUPPORTED = Object.freeze({
  dev: "it watches a folder on disk and serves the local studio",
  edit: "it serves an editor on this machine",
  lock: "it is run on disk; the browser's build writes a stale lexlean.lock again itself, as prism-code build does",
  push: "it writes to a registry or a repository, with your credentials; share gives the link and the file",
  pull: "it fetches from a registry; open a holo link in the holospace page instead",
  record: "it writes a recording beside the holo on disk",
  replay: "it re-executes recordings read from disk",
  attest: "it signs with a key on this machine",
  "verify-attestation": "it checks signatures with sigstore's packages",
  export: "it writes a release's browser export to disk",
  generate: "it writes bindings and a client to disk",
  "publish-model": "it writes the model beside its page on disk",
  manifest: "it lints prism.toml with its overlay, on disk",
  providers: "it starts providers on this machine",
  skill: "it copies the Prism skill into a folder on disk",
  design: "it reads the design system from disk",
  eval: "it is not carried in the browser's toolchain yet",
  brief: "it reads the brief from disk",
  defects: "it plants defects in a folder on disk",
  auth: "it keeps credentials on this machine", login: "it keeps credentials on this machine", logout: "it keeps credentials on this machine",
  containers: "it manages containers on this machine", container: "it manages containers on this machine",
  images: "it manages stored images on this machine", image: "it manages stored images on this machine",
  volumes: "it manages volumes on this machine", volume: "it manages volumes on this machine",
  system: "it reports on this machine",
});
export const BUILTINS = Object.freeze(["cd", "ls", "cat", "cp", "mv", "rm", "mkdir", "echo", "env", "pwd", "exit", "vectors", "test", "verify", "run", "share", ...Object.keys(NOT_SUPPORTED)]);
/** prism-code's verbs that run its toolchain as a program (toolchain.mjs), each resolved to the toolchain's κ. */
export const TOOLCHAIN_COMMANDS = Object.freeze(["init", "check", "build", "verify", "inspect"]);
/** prism-code's verbs the shell answers, and the shell's own `test` (vectors) and `share` (push's link, with no server). */
export const PRISM_COMMANDS = Object.freeze(["init", "check", "build", "verify", "run", "inspect", "vectors", "test", "share", ...Object.keys(NOT_SUPPORTED)]);
/** The status a line ends with when it is refused, a name is not found, a verb is not carried out here, or a process ends without a code. */
export const STATUS = Object.freeze({ refused: 126, notfound: 127, notsupported: 69, killed: 130, time: 124, memory: 137, trap: 134 });
/** Options of prism-code's verbs whose value is not a path. */
const TEXT_OPTIONS = new Set(["--name", "--format", "--input"]);

// ── reading a line ────────────────────────────────────────────────────────────────────────────────
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why the kernel refuses a line it is asked to read and group (HK-14, HK-15), in the shell's words. */
const UNREAD = Object.freeze({
  quote: "a quote is not closed",
  escape: "the line ends in a \\",
  background: "& alone is not understood here: nothing runs in the background",
  variable: "${…} names no variable",
  control: "a control character is not read",
  long: "a line is at most 512 bytes",
  empty: "nothing to run where a command is needed",
  redirect: "a redirection with nothing to run",
  target: "a redirection names no file",
});
const unread = (reason, answer) => { throw Object.assign(new Error(UNREAD[reason] ?? `the kernel answered ${answer}`), { code: "shell.syntax", reason }); };
const ROLES = Object.freeze({ a: "assignment", w: "word", t: "file" });

/**
 * A line as tokens: { op }, or a word { word, role, gone } with role "word" (of its command), "file" (of the
 * redirection before it) or "assignment" (then also { name, value }). The shell reads and groups nothing itself:
 * `read` is the kernel's line word (HK-14 and HK-15, route `line`), which answers `ok` and the line as read, each
 * word with what it is, or `refuse <why>`, and a line it refuses is refused here (shell.syntax, with `reason`).
 * What comes back is only put together: U+001F begins a token (`W` a word, `O` an operator); in a word, U+001D
 * says some of it was quoted, a variable's name stands between two U+001E (`?` the status before the line),
 * U+001C stands before the = of an assignment, and U+001B and a letter end it with what it is. `gone` is a word
 * that came to nothing: only variables that are not set, none of it quoted.
 */
export async function readLine(line, { read, env = {}, status = 0 } = {}) {
  if (typeof line !== "string") refuse("shell.syntax", "a command line is text");
  if (typeof read !== "function") refuse("shell.read", "the shell needs the kernel's line word, read(line)");
  const answer = String(await read(line));
  if (!answer.startsWith("ok")) unread(answer.startsWith("refuse ") ? answer.slice(7) : "long", answer);
  const given = (text) => text.replaceAll("\u001d", "").split("\u001e")
    .map((part, i) => (i % 2 === 0 ? part : part === "?" ? String(status) : Object.hasOwn(env, part) ? String(env[part]) : ""))
    .join("");
  const tokens = [];
  for (const token of answer.slice(2).split("\u001f").slice(1)) {
    if (token[0] === "O") { tokens.push({ op: token.slice(1) }); continue; }
    const end = token.lastIndexOf("\u001b");
    const role = ROLES[token[end + 1]];
    const text = token.slice(1, end);
    if (role === "assignment") {
      const at = text.indexOf("\u001c");
      const name = text.slice(0, at);
      const value = given(text.slice(at + 2));
      tokens.push({ word: `${name}=${value}`, role, name, value, gone: false });
      continue;
    }
    const word = given(text.replaceAll("\u001c", ""));
    tokens.push({ word, role, gone: word === "" && !text.includes("\u001d") });
  }
  return tokens;
}

/**
 * A line as a list: [{ op (null for the first, else "&&", "||" or ";"), pipeline: [command] }], each command
 * { assigns: [[name, value]], argv: [words], redirects: [{ op: ">" | ">>" | "<", path }] }. The kernel has said what
 * each word is and refused a line that does not group; this only follows it. One thing is left to do here, because
 * only here are the variables' values known: a word that came to nothing is no word, so a command left with nothing
 * to run, or a redirection left with no file, is refused as the kernel refuses one written so.
 */
export async function parse(line, context) {
  const tokens = await readLine(line, context);
  const list = [];
  let op = null;
  let pipeline = [];
  let command = null;
  const close = () => {
    if (command === null) return;
    if (command.argv.length === 0 && command.redirects.length > 0) unread("redirect");
    if (command.argv.length === 0 && command.assigns.length === 0) unread("empty");
    pipeline.push(command);
    command = null;
  };
  for (const token of tokens) {
    if (token.op === undefined) {
      command ??= { assigns: [], argv: [], redirects: [] };
      if (token.role === "assignment") command.assigns.push([token.name, token.value]);
      else if (token.role === "file") { if (token.gone) unread("target"); command.redirects.at(-1).path = token.word; }
      else if (!token.gone) command.argv.push(token.word);
      continue;
    }
    if (token.op === ">" || token.op === ">>" || token.op === "<") {
      command ??= { assigns: [], argv: [], redirects: [] };
      command.redirects.push({ op: token.op, path: null });
      continue;
    }
    close();
    if (token.op === "|") continue;
    list.push({ op, pipeline });
    pipeline = [];
    op = token.op;
  }
  close();
  if (pipeline.length > 0) list.push({ op, pipeline });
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
const PATH_BUILTINS = new Set(["cd", "ls", "cat", "cp", "mv", "rm", "mkdir"]);
const PRISM_PATHS = new Set([...TOOLCHAIN_COMMANDS, "vectors", "test", "run", "share"]);
/** The arguments of one of prism-code's verbs that name paths: not flags, not the values of TEXT_OPTIONS, and for run only its holo or project. */
function prismPaths(name, args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (TEXT_OPTIONS.has(arg)) { i += 1; continue; }
    if ([...TEXT_OPTIONS].some((option) => arg.startsWith(`${option}=`))) continue;
    if (arg.startsWith("--") && arg.includes("=")) { out.push(arg.slice(arg.indexOf("=") + 1)); continue; }
    if (arg.startsWith("-") && arg.length > 1) continue;
    out.push(arg);
  }
  return name === "run" ? out.slice(0, 1) : out;
}
function pathsOf(command) {
  const [name, ...args] = command.argv;
  const paths = command.redirects.map((r) => r.path);
  if (name === undefined) return paths;
  // prism-code's commands take a project folder or a holo: each argument that is not a flag is a path.
  if (PRISM_PATHS.has(name)) return [...paths, ...prismPaths(name, args)];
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
 *   read        the kernel's line word (HK-14): how a line is read
 *   commands    the holospace's command table: lookup(name) -> κ or null, bytes(κ) -> Uint8Array or null
 *   spawn(name, args, options) -> a process (process.mjs), for a program the kernel answered run
 *   labelOf     BLAKE3 labels, as the store takes them
 *   env, cwd    where it starts ("/" the workspace's root)
 *   jspi        whether a program can be given input as it is typed (WebAssembly JSPI); elsewhere it is given none
 *   prism       prism-code's commands, each optional:
 *                 lookup(name) -> κ of the toolchain for init, check, build, verify and inspect, or null;
 *                 bytes(κ) -> its listing's bytes; version, the prism-code release it is
 *                 spawn(name, args, options) -> one of those as a process (holospace.mjs, toolchain.mjs)
 *                 open(holoBytes, { prove }) -> the holospace's judgement (holospace.mjs open): vectors, verify, share
 *                 answer(holoBytes, input) -> { verdict, answers }: run with an input
 *                 replace(holoBytes) -> the holospace's replace(): run
 *                 publish { store, put(bytes) -> { label } }: a store the person chose to write to, for share
 *                 download(name, bytes): hands a file over, for share when there is no such store
 *                 page: the holospace page links name
 * Gives { run(line, io) -> { status, refused, answers }, cwd, env, status, ended, input(bytes), endInput(),
 * interrupt(), resize(cols, rows), running }. `io` is { out(bytes), err(bytes) }, where a line's output goes.
 */
export function createShell({ workspace, decide, read, commands, spawn, labelOf, env = {}, cwd = "/", jspi = false, terminal = null, prism = {} } = {}) {
  if (typeof decide !== "function") refuse("shell.decide", "the shell needs the kernel's command word, decide(line)");
  if (typeof read !== "function") refuse("shell.read", "the shell needs the kernel's line word, read(line)");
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
    // prism-code's own: the toolchain's κ, never a name of the holospace's table (which cannot hold these names).
    if (TOOLCHAIN_COMMANDS.includes(name) && (label = prism.lookup?.(name) ?? null) !== null) {
      found = "table";
      toolchain = true;
      bytes = await Promise.resolve().then(() => prism.bytes(label)).catch(() => null);
      verified = bytes instanceof Uint8Array && labelOf(bytes) === label ? "yes" : "no";
    } else if (name === undefined || BUILTINS.includes(name)) { found = "builtin"; verified = "yes"; label = null; }
    else if (TOOLCHAIN_COMMANDS.includes(name)) label = null;
    else if ((label = commands?.lookup(name) ?? null) !== null) {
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
    try { list = await parse(line, { read, env: state.env, status: state.status }); } catch (error) {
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
        case "vectors": case "test": case "verify": case "run": case "share": return await judged(name, args, { say, fail, err });
        default:
          if (Object.hasOwn(NOT_SUPPORTED, name)) {
            err(`${name}: not supported here: ${NOT_SUPPORTED[name]}. Run it on your machine: npx prism-code@${prism.version ?? "latest"} ${[name, ...args].join(" ")} (shell.notsupported)\n`);
            return STATUS.notsupported;
          }
          return fail("is not a builtin", 2);
      }
    } catch (error) {
      if (error?.code === "shell.usage") return fail(error.message, 2);
      throw error;
    }
  }

  // prism-code's vectors (test), run, and verify of a holo, and the shell's share: on a holo in the workspace, the one
  // named, or, with none named, the one `build` wrote under the folder named (the one the shell is in by default) or
  // under its model's folder. Each is judged by the holospace's own open path; nothing is taken from the toolchain
  // that built it.
  async function judged(name, argv, { say, fail, err }) {
    const options = {};
    const positional = [];
    const VALUES = { run: ["input"], share: [] }[name] ?? [];
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg.startsWith("--") && arg.length > 2) {
        const eq = arg.indexOf("=");
        const key = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
        if (VALUES.includes(key)) { const value = eq > 0 ? arg.slice(eq + 1) : argv[++i]; if (typeof value !== "string") return usage(`--${key} takes a value`); options[key] = value; }
        else if (key === "json" && eq < 0 && name !== "run") options.json = true;
        else return usage(`unknown option ${arg}`);
      } else positional.push(arg);
    }
    function usage(message) {
      const forms = { vectors: "vectors [<app.holo>] [--json]", test: "test [<app.holo>] [--json]   (prism-code's vectors)", verify: "verify [<app.holo>] [--json]", run: "run [<app.holo | dir>] [<input> | --input <text>]", share: "share [<app.holo | dir>] [--json]" };
      err(`${message}\n\nUsage: ${forms[name]}\n`);
      return 64;
    }
    if (positional.length > (name === "run" ? 2 : 1) || (name === "run" && positional.length === 2 && options.input !== undefined)) return usage(`${name} takes one artifact${name === "run" ? " and at most one input" : ""}`);
    const input = options.input ?? (name === "run" ? positional[1] : undefined);
    // The holo: the one named, or the one build wrote for the project at the folder named.
    let target = positional.length > 0 ? at(positional[0]) : resolvePath(state.cwd, ".");
    const there = await workspace.stat(target).catch(() => null);
    if (!there) return fail(`/${target}: no such file or folder`, 2);
    if (there.dir) {
      const built = async (folder) => (await workspace.readDirectory(folder === "" ? ".prism/build" : `${folder}/.prism/build`).catch(() => [])).filter((entry) => !entry.dir && entry.name.endsWith(".holo")).map((entry) => `${folder === "" ? "" : `${folder}/`}.prism/build/${entry.name}`);
      let holos = await built(target);
      if (holos.length === 0) for (const entry of await workspace.readDirectory(target).catch(() => [])) if (entry.dir && !entry.name.startsWith(".")) holos.push(...(await built(target === "" ? entry.name : `${target}/${entry.name}`)));
      if (holos.length !== 1) return fail(holos.length === 0 ? `/${target} holds no build: build writes one, under the model's folder in .prism/build` : `/${target} holds ${holos.length} builds: name one`, 2);
      [target] = holos;
    }
    let bytes;
    try { bytes = await workspace.readFile(target); } catch (error) { return fail(`/${target}: ${error?.message ?? error}`, 2); }
    const label = labelOf(bytes);
    const file = target.slice(target.lastIndexOf("/") + 1);
    if (name === "run" && input === undefined) {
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
    if (name === "run") {
      // One request, answered and printed: prism-code's `run <app.holo> <input>`, the app judged here first.
      if (typeof prism.answer !== "function") return fail("this holospace answers no single request", 2);
      const answered = await prism.answer(bytes, input);
      if (answered.verdict !== "verified") { err(`run: /${target}: ${label} is not run: the launch verdict is ${answered.verdict}\n`); return 1; }
      say(answered.answers.map((a) => `${a}`).join("\n") + (answered.answers.length ? "\n" : ""));
      return 0;
    }
    if (name === "vectors" || name === "test") {
      const started = Date.now();
      const opened = await prism.open(bytes, { prove: false });
      const replay = opened.replay;
      const identities = opened.facts?.seal === "intact" && opened.facts?.members === "match";
      const failed = new Set((Array.isArray(replay?.failed) ? replay.failed : []).map((f) => f?.index ?? f));
      const total = replay?.total ?? 0;
      const passed = replay?.passed ?? 0;
      const ok = identities && total > 0 && failed.size === 0 && passed === total;
      if (options.json) {
        // The artifact as prism-code names it: as given, or relative to the folder the shell is in.
        const here = state.cwd === "/" ? [] : state.cwd.slice(1).split("/");
        const parts = target.split("/");
        let common = 0;
        while (common < here.length && here[common] === parts[common]) common += 1;
        const path = positional[0] ?? [...here.slice(common).map(() => ".."), ...parts.slice(common)].join("/");
        const report = { schema: "prism/report/1", ok, command: "vectors", durationMs: Date.now() - started, summary: { artifact: path, identitiesVerified: identities, vectorsPassed: passed, vectorsTotal: total }, diagnostics: [...failed].map((index) => ({ code: "vectors.failed", severity: "error", file: path, line: null, column: null, message: `Acceptance vector ${index} answers otherwise than the model states.`, remediation: "Repair the rule or the example in the model, then build again." })), vectors: (opened.vectors ?? []).map((v, index) => ({ index, passed: !failed.has(index), requestBytes: v.request?.length ?? 0, responseBytes: v.response?.length ?? 0 })) };
        say(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        for (const index of failed) say(`vector ${index}: answers otherwise than the model states\n`);
        say(`${passed} of ${total} vectors passed (${opened.name ?? "unnamed"}${identities ? ", identities verified" : ", identities NOT verified"})\n`);
      }
      return ok ? 0 : 1;
    }
    if (name === "share") return share({ bytes, label, file, target, json: options.json === true, say, err });
    // verify, when the shell has no toolchain: the holospace's judgement of the holo, the proof record re-proved here.
    const opened = await prism.open(bytes);
    const facts = opened.facts ?? {};
    const replay = opened.replay ? `${opened.replay.passed}/${opened.replay.total}` : "not replayed";
    const reproved = opened.reproved
      ? (opened.reproved.passed ? `proved, ${opened.reproved.theorems?.length ?? 0} theorems` : `not proved: ${opened.reproved.reason ?? "refused"}`)
      : "not re-proved: this holospace has no Lean kernel to prove with";
    say(`/${target}: ${label}\n  seal ${facts.seal}, members ${facts.members}, provenance ${facts.provenance}, vectors ${facts.vectors} (${replay}), signature ${facts.signature}\n  verdict ${opened.verdict}\n  reproved ${reproved}\n`);
    return opened.verdict === "verified" && opened.proved === true ? 0 : 1;
  }

  /**
   * share: what `prism-code push` gives, with no server and no credentials. The build is judged here first. Into a
   * store the person chose to write to (prism.publish), it is put by its label and read back, and the lines push
   * prints are printed: holo, run, open. With none, the holo is handed over as a file (prism.download) and the links
   * are printed as they will be once it is published, with the command that publishes it.
   */
  async function share({ bytes, label, file, target, json, say, err }) {
    const opened = await prism.open(bytes, { prove: false });
    if (opened.verdict !== "verified") { err(`share: /${target}: ${label} is not shared: the launch verdict is ${opened.verdict}\n`); return 1; }
    const version = prism.version ?? "latest";
    const page = prism.page ?? "https://hologram-technologies.github.io/holospace-shell/space.html";
    const result = { schema: "prism/share-result/1", label, size: bytes.length, file, published: false, store: null, holo: null, link: `${page}#app=${label}`, run: null, downloaded: false, publish: `npx prism-code@${version} push ${file} github:<you>/<repo>` };
    if (typeof prism.publish?.put === "function") {
      const store = prism.publish.store;
      const put = await prism.publish.put(bytes);
      if (put?.label !== label) { err(`share: the store ${store} did not keep ${label}\n`); return 2; }
      Object.assign(result, { published: true, store, holo: `holo://${label}?from=${store}`, link: `${page}#app=${label}&from=${encodeURIComponent(store)}` });
      result.run = `npx prism-code@${version} run "${result.holo}"`;
    } else if (typeof prism.download === "function") {
      result.downloaded = (await prism.download(file, bytes)) !== false;
    }
    if (json) { say(`${JSON.stringify(result, null, 2)}\n`); return 0; }
    say(`${file}: ${label} size: ${bytes.length}\n`);
    if (result.published) {
      say(`read back from ${result.store}: the same bytes\n`);
      say(`holo: ${result.holo}\nrun:  ${result.run}\nopen: ${result.link}\n`);
      return 0;
    }
    say(`${result.downloaded ? `saved: ${file}, downloaded from this page` : `not saved: this page hands over no files; copy /${target} out of the workspace`}\n`);
    say(`open: ${result.link}\n      opens it verified in any holospace once that browser has the file: the page asks for it, and takes it only if its bytes are ${label}\n`);
    say(`Not published: this holospace has no store you chose to write to. Publish it once, with the CLI:\n  ${result.publish}\n`);
    say(`then the link anyone opens is ${page}#app=${label}&from=<the store push names>\n`);
    return 0;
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
