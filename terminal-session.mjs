// A Prism shell (prism-shell.mjs) in a terminal: a prompt, a line editor, each line run. The terminal is anything
// with write(data, done), onData, onResize, cols and rows: xterm in the holospace's own terminal (terminal.mjs), or
// the editor's panel across its channel (ide-bridge.mjs). Nothing of xterm is loaded for it.
const enc = new TextEncoder();

/**
 * A Prism shell in the terminal, until it ends (`exit`), which `ended` settles with its status. While a line runs,
 * what is typed is a line for the running program (where it can take input as it comes: JSPI), Ctrl-D ends its input
 * and Ctrl-C asks the kernel to end it. Gives { ended, type(text), idle() }: type() is a keystroke as the terminal
 * would send it, idle() settles when no line is running and the screen holds all that was written.
 */
export function shellSession(term, shell, { prompt = () => `${shell.cwd}$ ` } = {}) {
  let line = "";
  let busy = null;
  let finish;
  const ended = new Promise((resolve) => { finish = resolve; });
  const io = { out: (bytes) => term.write(bytes), err: (bytes) => term.write(bytes) };
  const showPrompt = () => term.write(prompt());
  const keystroke = (data) => {
    if (shell.ended) return;
    if (data === "\x03") {
      if (busy) { shell.interrupt().catch(() => {}); return; }
      line = "";
      term.write("^C\r\n");
      showPrompt();
      return;
    }
    if (busy) {
      // A program runs: a cooked line for it, echoed here.
      if (data === "\x04") { if (line) { shell.input(enc.encode(line)).catch(() => {}); line = ""; } shell.endInput().catch(() => {}); return; }
      for (const c of data) {
        if (c === "\r") { term.write("\r\n"); shell.input(enc.encode(`${line}\n`)).catch(() => {}); line = ""; }
        else if (c === "\x7f" || c === "\b") { if (line) { line = line.slice(0, -1); term.write("\b \b"); } }
        else if (c >= " ") { line += c; term.write(c); }
      }
      return;
    }
    for (const c of data) {
      if (c === "\r") {
        term.write("\r\n");
        const text = line;
        line = "";
        busy = shell.run(text, io).catch((error) => { term.write(`prism-shell: ${error?.message ?? error} (${error?.code ?? "shell.failed"})\r\n`); }).then(() => {
          busy = null;
          if (shell.ended) { term.write(`[the shell ended with status ${shell.status}]\r\n`); finish(shell.status); } else showPrompt();
        });
        return;
      }
      if (c === "\x7f" || c === "\b") { if (line) { line = line.slice(0, -1); term.write("\b \b"); } }
      else if (c >= " ") { line += c; term.write(c); }
    }
  };
  const typed = term.onData(keystroke);
  const sized = term.onResize(({ cols, rows }) => { shell.resize(cols, rows).catch(() => {}); });
  shell.resize(term.cols, term.rows).catch(() => {});
  showPrompt();
  ended.then(() => { typed.dispose(); sized.dispose(); });
  // xterm parses what it is given in a later task: idle() also waits until the screen holds everything written.
  const drawn = () => new Promise((resolve) => term.write("", resolve));
  return Object.freeze({ ended, type: keystroke, idle: async () => { while (busy) await busy; await drawn(); } });
}
