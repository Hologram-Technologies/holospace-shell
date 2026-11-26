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

// A record that names its startup parts gzipped as well: the gzipped ones are fetched, unpacked and held to the
// parts' own labels; a gzipped part that unpacks to other bytes is refused; a catalog lists its machines.
test("a machine's gzipped parts are unpacked and held to their own labels, and a catalog lists its machines", async () => {
  const { gzipSync } = await import("node:zlib");
  const { labelOf } = await import("../store.mjs");
  const objects = new Map();
  const put = (bytes) => { const b = new Uint8Array(bytes); const l = labelOf(b); objects.set(l.slice(7), b); return l; };
  const enc = new TextEncoder();
  const module = enc.encode("export default 1;"), wasm = new Uint8Array(4096).fill(7), hot = new Uint8Array(8192).fill(3);
  const record = {
    arch: "x86_64", schema: "holospace/machine/2", prompt: "# ",
    emulator: { module: put(module), wasm: put(wasm), gz: { module: put(gzipSync(module)), wasm: put(gzipSync(wasm)) } },
    named: { manifest: put(enc.encode("manifest")), hot: { index: put(new Uint8Array(32)), pack: labelOf(hot), gz: put(gzipSync(hot)) } },
  };
  const name = put(enc.encode(JSON.stringify(record)));
  const fetchBytes = async (url) => { const hex = url.slice(url.lastIndexOf("/") + 1); if (!objects.has(hex)) throw new Error(`no ${hex}`); return objects.get(hex); };
  const { fetchMachine } = await import("../machine-app.mjs");
  const parts = await fetchMachine(name, { from: "https://example.invalid/kappa/", fetchBytes });
  assert.deepEqual(parts.wasm, wasm);
  assert.deepEqual(parts.module, module);
  assert.deepEqual(parts.packs[labelOf(hot)], hot);
  // The raw hot pack was never fetched: only its gzipped form is published here.
  assert.equal(objects.has(labelOf(hot).slice(7)), false);

  const lying = { ...record, named: { ...record.named, hot: { ...record.named.hot, gz: put(gzipSync(new Uint8Array(8192).fill(4))) } } };
  await assert.rejects(fetchMachine(put(enc.encode(JSON.stringify(lying))), { from: "https://example.invalid/kappa/", fetchBytes }), (e) => e.code === "machine.altered");

  const catalog = put(enc.encode(JSON.stringify({ schema: "holospace/machines/1", machines: [{ id: "a", name: "A", line: "first", machine: name }] })));
  assert.deepEqual(await fetchMachine(catalog, { from: "https://example.invalid/kappa/", fetchBytes }), { catalog: [{ id: "a", name: "A", line: "first", machine: name }] });
});
