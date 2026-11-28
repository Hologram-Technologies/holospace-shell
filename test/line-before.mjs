// The reading of a command line this shell had before the kernel read it (prism-shell.mjs, to 2026-11-28), kept
// for the tests alone: the kernel's reading (HK-14) is held to it on lines it could read, so the move changed
// nothing a person typed. Nothing the shell ships imports this.
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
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
