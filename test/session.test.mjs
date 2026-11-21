// Stateful apps: a session keeps state across steps, and is rebuilt from the journal after a suspend.
// The app is fixtures/SessionProbe.holo, a test input built by test/session-probe/build.mjs from
// prism-code's session probe: a counter and an accumulating buffer. It is not a published app.
import assert from "node:assert/strict";
import test from "node:test";
import { openApp } from "../open.mjs";
import { createHost } from "../host.mjs";
import { STEPS_MAXIMUM, asBytes, asText, roomIn, sessionAt, stepOf } from "../session.mjs";
import { bytes, kernels } from "./helpers.mjs";

const form = { asBytes, asText };
const probe = await bytes("../fixtures/SessionProbe.holo");
const n = (count) => "hex:" + count.toString(16).padStart(8, "0");

test("a stateful app opens verified and is handed out as a session, never as a single dispatch or a View", async () => {
  const opened = await openApp(probe, kernels);
  assert.deepEqual(opened.facts, { seal: "intact", members: "match", provenance: "consistent", vectors: "passed", signature: "absent" });
  assert.deepEqual([opened.verdict, opened.stateful, opened.error, opened.dispatch, opened.view], ["verified", true, null, null, null]);
  assert.deepEqual(opened.replay, { total: 6, passed: 6 });
  assert.equal(typeof opened.open, "function");
  assert.equal(opened.sessions.length, 3);
});

test("an altered stateful app is blocked and hands out no session", async () => {
  for (const at of [12, 400, 2000, 6000, probe.length - 40, probe.length - 1]) {
    const altered = probe.slice();
    altered[at] ^= 1;
    const opened = await openApp(altered, kernels);
    assert.deepEqual([opened.verdict, opened.open, opened.dispatch], ["blocked", null, null], `byte ${at}`);
  }
});

test("a session keeps its state across steps, and two sessions share nothing", async () => {
  const { open } = await openApp(probe, kernels);
  const first = await sessionAt(open, [], form);
  assert.deepEqual((await stepOf(first, "ab", form)).answers, [n(1), "ab"]);
  assert.deepEqual((await stepOf(first, "c", form)).answers, [n(2), "abc"]);
  const second = await sessionAt(open, [], form);
  assert.deepEqual((await stepOf(second, "x", form)).answers, [n(1), "x"]);
  assert.deepEqual((await stepOf(first, "d", form)).answers, [n(3), "abcd"]);
});

test("a session rebuilt from its journal continues exactly where the first one was", async () => {
  const { open } = await openApp(probe, kernels);
  const journal = [];
  const first = await sessionAt(open, journal, form);
  for (const request of ["ab", "c", "d"]) journal.push(await stepOf(first, request, form));
  first.close();
  // The journal as a store gives it back: plain data, no instance.
  const rebuilt = await sessionAt(open, JSON.parse(JSON.stringify(journal)), form);
  assert.equal(rebuilt.steps, 3);
  assert.deepEqual((await stepOf(rebuilt, "e", form)).answers, [n(4), "abcde"]);
});

test("a journal the app does not reproduce is refused, not continued", async () => {
  const { open } = await openApp(probe, kernels);
  const journal = [{ request: "ab", answers: [n(1), "ab"] }, { request: "c", answers: [n(2), "abX"] }];
  await assert.rejects(sessionAt(open, journal, form), (e) => e.code === "session.diverged");
  await assert.rejects(sessionAt(open, [{ request: "ab", answers: [n(1)] }], form), (e) => e.code === "session.diverged");
});

test("a failed step ends the session, is journaled as the end, and stays the end after a rebuild", async () => {
  const { open } = await openApp(probe, kernels);
  const session = await sessionAt(open, [], form);
  const journal = [await stepOf(session, "ab", form)];
  // Longer than the app's request bound of 64 bytes.
  const failed = await stepOf(session, "x".repeat(65), form);
  assert.equal(typeof failed.error, "string");
  assert.equal(failed.answers, undefined);
  journal.push(failed);
  await assert.rejects(stepOf(session, "c", form), (e) => e.code === "session.closed");
  const rebuilt = await sessionAt(open, journal, form);
  assert.equal(rebuilt.closed, true);
  await assert.rejects(stepOf(rebuilt, "c", form), (e) => e.code === "session.closed");
});

test("in a holospace: steps are journaled, and a suspend and resume brings the session back from the journal", async () => {
  const { open } = await openApp(probe, kernels);
  const host = createHost(kernels, { grants: { granted: () => true, denied: () => false } });
  const space = await host.provision({ app: "session-probe", instance: 1 }, "riscv64");
  assert.equal(await host.lifecycle(space, "start"), "started");
  let session = await sessionAt(open, host.journalOf(space), form);
  for (const request of ["hello", " world"]) await host.record(space, await stepOf(session, request, form));
  assert.equal(await host.lifecycle(space, "suspend"), "paused");
  session.close();
  assert.deepEqual(host.journalOf(space), []);
  assert.equal(await host.lifecycle(space, "resume"), "resumed");
  session = await sessionAt(open, host.journalOf(space), form);
  const entry = await stepOf(session, "!", form);
  assert.deepEqual(entry.answers, [n(3), "hello world!"]);
});

test("the text form: control characters and bytes that are not text are shown as hex, and typed hex is bytes", () => {
  assert.equal(asText(Uint8Array.of(0, 0, 0, 1)), "hex:00000001");
  assert.equal(asText(Uint8Array.of(0xff)), "hex:ff");
  assert.equal(asText(asBytes("1\tok\t0")), "1\tok\t0");
  assert.deepEqual([...asBytes("hex:00ff")], [0, 255]);
});

test("a journal at its bound takes no more steps, and says why", () => {
  roomIn(new Array(STEPS_MAXIMUM - 1));
  assert.throws(() => roomIn(new Array(STEPS_MAXIMUM)), (e) => e.code === "session.full");
});
