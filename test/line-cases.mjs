// A second reading of the tables of HK-14 (reading a line) and HK-15 (grouping its words), for the tests:
// test/specs/line.json holds the tables the kernel's model was written from, walked here in JavaScript. The pinned
// kernel is held to it.
import { readFile } from "node:fs/promises";

export const spec = JSON.parse(await readFile(new URL("./specs/line.json", import.meta.url), "utf8"));
const enc = new TextEncoder();
const dec = new TextDecoder();
const CLASS = Object.fromEntries(spec.classes.map((name, i) => [name, i]));
const NAMED = { 0x27: "squote", 0x22: "dquote", 0x5c: "backslash", 0x24: "dollar", 0x7c: "pipe", 0x26: "amp", 0x3b: "semi", 0x3c: "lt", 0x3e: "gt", 0x23: "hash", 0x3f: "question", 0x7b: "lbrace", 0x7d: "rbrace", 0x60: "backtick", 0x5f: "name", 0x3d: "equals" };
const classOf = (b) => {
  if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) return CLASS.space;
  if (NAMED[b]) return CLASS[NAMED[b]];
  if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) return CLASS.name;
  if (b >= 0x30 && b <= 0x39) return CLASS.digit;
  if (b < 0x20 || b === 0x7f) return CLASS.control;
  return CLASS.other;
};
const BETWEEN = 0;
const DONE = 17;
const EVENT = Object.fromEntries(spec.events.map((name, i) => [name, i]));
const GROUP = Object.fromEntries(spec.groups.map((name, i) => [name, i]));
const inWord = (state) => (state >= 1 && state <= 13) || state === spec.prefix;
const roleOf = (group, event) => (group === GROUP.file || group === GROUP["file-of-words"] ? 0x74 : event === EVENT.assignment && group !== GROUP.words ? 0x61 : 0x77);

/** What the kernel answers to `line <text>`, by `table` and `grouping` (the spec's own unless others are given). */
export function readBySpec(text, table = spec.table, grouping = spec.group) {
  const line = enc.encode(text);
  if (line.length > spec.limit) return spec.long;
  const out = [];
  let state = BETWEEN;
  let group = GROUP.start;
  let assigned = 0;
  for (let i = 0, fuel = line.length * 2 + 4; fuel > 0; fuel -= 1) {
    const c = i < line.length ? classOf(line[i]) : CLASS.end;
    const row = table[state];
    const [next, action, again] = row[c] ?? row.else;
    if (action >= 20) return spec.refusals[action];
    if (state === BETWEEN && inWord(next)) out.push(0x1f, 0x57);
    if (action === spec.assign) assigned = 1;
    if (inWord(state) && !inWord(next)) {
      const [to, refusal] = grouping[group][assigned];
      if (refusal) return spec.refusals[refusal];
      out.push(0x1b, roleOf(group, assigned));
      group = to;
      assigned = 0;
    }
    if (spec.operators[action]) {
      const [to, refusal] = grouping[group][spec.operatorEvent[action]];
      if (refusal) return spec.refusals[refusal];
      group = to;
    }
    if (action === 1) out.push(line[i]);
    else if (action === 2) out.push(0x1d);
    else if (action === 3) out.push(0x24);
    else if (action === 4) out.push(0x5c);
    else if (action === 5) out.push(0x1e, line[i]);
    else if (action === 6) out.push(0x1e, 0x3f, 0x1e);
    else if (action === 7 || action === 8) out.push(0x1e);
    else if (action === spec.assign) out.push(0x1c, line[i]);
    else if (spec.operators[action]) out.push(0x1f, 0x4f, ...enc.encode(spec.operators[action]));
    if (next === DONE) {
      const [, refusal] = grouping[group][EVENT.end];
      return refusal ? spec.refusals[refusal] : `ok${dec.decode(new Uint8Array(out))}`;
    }
    if (!again) i += 1;
    state = next;
  }
  return spec.long;
}

/** Lines made from what a shell line is made of, the same every run: a small generator with a fixed seed. */
export function sampleLines(count, seed = 0x5eed) {
  const parts = ["a", "b1", "_x", " ", "  ", "\t", "'", '"', "\\", "$", "$X", "${Y}", "$?", "${", "}", "|", "||", "&", "&&", ";", "<", ">", ">>", "#", "`", "=", "é", "✓", "X=1", "echo", "/p/q", ".", " ", " | ", " ; ", " > "];
  let state = seed >>> 0;
  const next = (n) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state >>> 8) % n; };
  return Array.from({ length: count }, () => Array.from({ length: 1 + next(12) }, () => parts[next(parts.length)]).join(""));
}
