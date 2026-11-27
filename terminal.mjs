// The terminal: xterm.js (terminal/xterm-pin.mjs), loaded only when a terminal is first opened. Nothing imports this
// module ahead: a page imports it by an address it computes, so no bundle and no precache list holds it or xterm,
// and a first visit loads neither. Each of xterm's files is fetched from terminal/xterm/ and held to its pinned BLAKE3
// label before it is used; the scripts are then imported from those checked bytes, never from the address again.
//
//   openTerminal(element, options)   an xterm in `element`, fitted to it and refitted as it changes size
//   connect(terminal, process)       a process's output to the screen, keystrokes to its input, the size to resize()
//   shellSession(terminal, shell)    a Prism shell (prism-shell.mjs) in the terminal: a prompt, a line editor,
//                                    each line run; while a program runs, typed lines go to it, Ctrl-D ends its
//                                    input and Ctrl-C asks the kernel to end it
//   screenOf(terminal)               the rows the terminal shows, as text (for a test, or a reader)
import { XTERM } from "./terminal/xterm-pin.mjs";

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const enc = new TextEncoder();
const dec = new TextDecoder();
export const VERSION = XTERM.packages[0].version;

let loading = null;
/**
 * xterm's Terminal and FitAddon, from the pinned files. `labelOf` takes BLAKE3 labels as the store does (the page's
 * own, so nothing more is loaded for it); without one, hash.mjs is imported for it. Refused as terminal.xterm when a
 * file is missing or is not its label. Gives { Terminal, FitAddon, version, bytes } (bytes: the raw size loaded).
 */
export function loadXterm({ labelOf = null, base = new URL("./terminal/xterm/", import.meta.url) } = {}) {
  loading ??= (async () => {
    const label = labelOf ?? (await import(/* @vite-ignore */ new URL("./hash.mjs", import.meta.url).href).then(({ blake3Hex }) => (bytes) => `blake3:${blake3Hex(bytes)}`));
    const get = async (name) => {
      const pin = XTERM.files[name];
      const response = await fetch(new URL(name, base));
      if (!response.ok) refuse("terminal.xterm", `${name} answered ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== pin.size || label(bytes) !== pin.blake3) refuse("terminal.xterm", `${name} is ${label(bytes)}, not the pinned ${pin.blake3}`);
      return bytes;
    };
    const [script, style, fit] = await Promise.all(["xterm.mjs", "xterm.css", "addon-fit.mjs"].map(get));
    const sheet = document.createElement("style");
    sheet.dataset.xterm = VERSION;
    sheet.textContent = dec.decode(style);
    document.head.append(sheet);
    const fromBytes = async (bytes) => {
      const address = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
      try { return await import(/* @vite-ignore */ address); } finally { URL.revokeObjectURL(address); }
    };
    const [{ Terminal }, { FitAddon }] = await Promise.all([fromBytes(script), fromBytes(fit)]);
    return Object.freeze({ Terminal, FitAddon, version: VERSION, bytes: script.length + style.length + fit.length });
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

/**
 * An xterm in `element`. `convertEol`: a lone line feed starts a new line, as a terminal's own line discipline
 * would (a WASI program writes "\n"); a machine with a tty of its own (the Linux machine) turns it off.
 */
export async function openTerminal(element, { labelOf = null, convertEol = true, fontSize = 13, scrollback = 5000 } = {}) {
  const { Terminal, FitAddon } = await loadXterm({ labelOf });
  const style = getComputedStyle(element);
  const term = new Terminal({
    convertEol, fontSize, scrollback, cursorBlink: true, allowProposedApi: false,
    fontFamily: style.getPropertyValue("--font-mono").trim() || "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    theme: { background: style.getPropertyValue("--term-background").trim() || "#111", foreground: style.getPropertyValue("--term-foreground").trim() || "#eee" },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(element);
  const refit = () => { try { if (element.clientWidth > 0 && element.clientHeight > 0) fit.fit(); } catch { /* not laid out */ } };
  refit();
  const watcher = typeof ResizeObserver === "function" ? new ResizeObserver(refit) : null;
  watcher?.observe(element);
  return Object.assign(term, { refit, release() { watcher?.disconnect(); term.dispose(); } });
}

/** The rows the terminal shows now, each without its trailing blanks, without the empty rows at the end. */
export function screenOf(term) {
  const buffer = term.buffer.active;
  const rows = [];
  for (let y = 0; y < term.rows; y += 1) rows.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? "");
  while (rows.length && rows.at(-1) === "") rows.pop();
  return rows;
}

/** A process's output to the screen and keystrokes to its input; the terminal's size to its resize(). Gives a remover. */
export function connect(term, process) {
  const reader = process.output.getReader();
  (async () => { for (;;) { const { done, value } = await reader.read(); if (done) break; term.write(value); } })().catch(() => {});
  const writer = process.input.getWriter();
  const typed = term.onData((data) => { writer.write(enc.encode(data)).catch(() => {}); });
  const sized = term.onResize(({ cols, rows }) => { process.resize(cols, rows).catch(() => {}); });
  return () => { typed.dispose(); sized.dispose(); reader.releaseLock(); writer.releaseLock(); };
}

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
