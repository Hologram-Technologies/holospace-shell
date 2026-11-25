// What a command line answers, read from what Alpine's shell printed for it (machine-app.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { echoEnd, plain } from "../machine-app.mjs";

// What the shell answered after a command: past its echo, up to the prompt.
const answerOf = (printed, line, prompt = "localhost:/workspace# ") => {
  const seen = plain(printed);
  const echoed = echoEnd(seen, line);
  return seen.slice(echoed + 1, seen.lastIndexOf(prompt)).replace(/\n$/, "");
};

test("a command line longer than the terminal is wide answers without a piece of its echo", () => {
  // Alpine's shell, as it printed these (the line editor breaks its echo with "\r\r\n").
  const line = "cat /etc/alpine-release; uname -srm; cat /proc/cmdline | grep -o init_on_free=1";
  const printed = "cat /etc/alpine-release; uname -srm; cat /proc/cmdline | g\r\r\nrep -o init_on_free=1\r\n3.24.4\r\nLinux 6.18.60-0-virt x86_64\r\ninit_on_free=1\r\nlocalhost:/workspace# \u001b[6n";
  assert.equal(answerOf(printed, line), "3.24.4\nLinux 6.18.60-0-virt x86_64\ninit_on_free=1");

  const x = "x".repeat(170);
  const long = `echo ${x}; echo done`;
  const printedLong = `echo ${x.slice(0, 55)}\r\r\n${x.slice(55, 135)}\r\r\n${x.slice(135)}; echo done\r\n${x}\r\ndone\r\nlocalhost:/workspace# \u001b[6n`;
  assert.equal(answerOf(printedLong, long), `${x}\ndone`);
});

test("a short command line answers as before, and an echo still arriving is waited for", () => {
  assert.equal(answerOf("uname -m\r\nx86_64\r\nlocalhost:/workspace# ", "uname -m"), "x86_64");
  assert.equal(echoEnd(plain("cat /etc/alpine-rel"), "cat /etc/alpine-release"), -1);
  // A line rewritten in place (a carriage return alone) still shows only what was written last.
  assert.equal(plain("10%\r55%\r100%\r\n"), "100%\n");
});
