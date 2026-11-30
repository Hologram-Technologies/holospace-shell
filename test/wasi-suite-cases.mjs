// The official WASI test suite's cases (fixtures/wasi-suite), run through the host the same way in Node
// (test/wasi-suite.test.mjs) and in each engine (test/wasi-suite.browser.test.mjs).
//
// A case is run as the suite's own runner runs it (its test specification, doc/specification.md at the pinned commit):
// its arguments and environment, its folder (`root`, the files of fs-tests.dir) as the preopen "/", here the
// holospace's workspace; then its exit code (0 unless the specification says) and, where the specification gives
// them, its stdout and stderr are compared. The program's imports are linked by the kernel's imports word.
//
// Each case ends in one of:
//   pass      it ran, and its exit code and output are the ones the suite expects
//   refused   it was refused before it ran, and the suite's case is one the kernel must refuse (it asks for
//             wasi:sockets or an outgoing network): a pass of the refusal
//   blocking  it was refused with wasi.blocking: it makes a call that must wait, and this engine cannot suspend a
//             program (no JSPI). Not a pass; counted apart
//   fail      anything else, with what differed

const dec = new TextDecoder();

/** The suite's specification of a case, with its defaults (legacy form: args, env, root, exit_code, stdout, stderr). */
export function specOf(entry) {
  const spec = entry.spec ?? {};
  return { args: spec.args ?? [], env: spec.env ?? {}, root: spec.root ?? null, exit: spec.exit_code ?? 0, stdout: spec.stdout, stderr: spec.stderr };
}

/**
 * Run one case. `context`: { wasi (the host module), decide (the imports word), jspi, folder() (a fresh workspace
 * provider), bytes (the component), files ([[path, bytes | null]] of its root folder, null a folder), timeoutMs }.
 * A case the suite.json marks `refusal` is one the kernel must refuse. Gives { outcome, detail?, ms }.
 */
export async function runSuiteCase(entry, { wasi, decide, jspi, folder, bytes, files = [], timeoutMs = 20000 }) {
  const spec = specOf(entry);
  const refusal = entry.refusal === true;
  const started = performance.now();
  const done = (outcome, detail) => ({ outcome, ...(detail ? { detail } : {}), ms: Math.round(performance.now() - started) });
  let workspace = null;
  if (spec.root !== null) {
    workspace = folder();
    for (const [path, content] of files) {
      if (content === null) await workspace.createDirectory(path);
      else await workspace.writeFile(path, content);
    }
  }
  let run;
  try {
    run = await wasi.runComponent(bytes, { args: spec.args, env: spec.env, decide, workspace, jspi, timeoutMs, name: entry.source.split("/").pop() });
  } catch (error) {
    if (refusal && error?.code === "wasi.refused" && ["sockets", "httpout"].includes(error.iface)) return done("refused", `${error.import}: ${error.message}`);
    if (error?.code === "wasi.blocking" && !jspi) return done("blocking", error.message);
    const said = error?.stderr ? dec.decode(error.stderr).slice(-300) : "";
    return done("fail", `${error?.code ?? "error"}: ${error?.message ?? error}${said ? ` | stderr: ${said}` : ""}`);
  }
  if (refusal) return done("fail", `it ran (exit ${run.code}); the kernel should have refused it`);
  const wrong = [];
  if (run.code !== spec.exit) wrong.push(`exit ${run.code}, expected ${spec.exit}`);
  if (spec.stdout !== undefined && dec.decode(run.stdout) !== spec.stdout) wrong.push(`stdout ${JSON.stringify(dec.decode(run.stdout).slice(0, 200))}, expected ${JSON.stringify(spec.stdout)}`);
  if (spec.stderr !== undefined && dec.decode(run.stderr) !== spec.stderr) wrong.push(`stderr ${JSON.stringify(dec.decode(run.stderr).slice(0, 200))}, expected ${JSON.stringify(spec.stderr)}`);
  if (wrong.length > 0) {
    const said = dec.decode(run.stderr).slice(-400);
    return done("fail", `${wrong.join("; ")}${said && spec.stderr === undefined ? ` | stderr: ${said}` : ""}`);
  }
  return done("pass");
}

/**
 * The cases expected to fail here, each with why: the suite's own expectations mechanism (`expected = "fail"`). Each must
 * still fail; one that passes is a failure too (the expectation is stale), as the suite's runner counts an XPASS.
 */
export const EXPECTED_FAIL = Object.freeze({
  // The workspace holds files and folders only: it has no links, so the host refuses to make one (not-permitted).
  "rust/nofollow_errors": "makes a symbolic link: the workspace has no links",
  "rust/path_exists": "makes a symbolic link: the workspace has no links",
  "rust/path_link": "makes a hard link: the workspace has no links",
  "rust/path_symlink_trailing_slashes": "makes symbolic links: the workspace has no links",
  "rust/readlink": "makes a symbolic link: the workspace has no links",
  "rust/symlink_create": "makes a symbolic link: the workspace has no links",
  "rust/symlink_filestat": "makes a symbolic link: the workspace has no links",
  // What the preview 1 adapter does with a preview 1 program, not what the host does.
  "assemblyscript/proc_exit-failure": "proc_exit(33): the adapter calls WASI 0.2's exit(err), which carries failure (1), not 33",
  "assemblyscript/fd_write-to-invalid-fd": "the adapter answers success to a write of no bytes before it looks at the descriptor, so EBADF never comes",
  "assemblyscript/args_get-multiple-arguments": "the adapter's own state fails its check (\"assertion failed at adapter line 2858\", magic2) after AssemblyScript's __alloc; the host's arguments are the ones args_sizes_get counted (that case passes)",
  "assemblyscript/environ_get-multiple-variables": "the adapter's own state fails its check (\"assertion failed at adapter line 2858\", magic2) after AssemblyScript's __alloc; the host's environment is the one environ_sizes_get counted (that case passes)",
});

/** Counts by outcome: { pass, refused, blocking, xfail (a fail EXPECTED_FAIL names), fail }. */
export const tally = (results) => results.reduce((counts, { name, outcome }) => {
  const kind = outcome === "fail" && name in EXPECTED_FAIL ? "xfail" : outcome;
  return { ...counts, [kind]: counts[kind] + 1 };
}, { pass: 0, refused: 0, blocking: 0, xfail: 0, fail: 0 });

/**
 * What is wrong with a run of the suite, as the suite's runner would say it: a case that fails and is not expected to
 * (FAIL), one expected to fail that passed (XPASS), a refusal case that was not refused, and a blocking refusal where
 * the engine can suspend a program. Empty when all is as it should be.
 */
export function problems(results, { jspi }) {
  const wrong = [];
  for (const { name, outcome, detail } of results) {
    if (name in EXPECTED_FAIL) { if (outcome !== "fail") wrong.push(`XPASS ${name} (${outcome}): expected to fail, ${EXPECTED_FAIL[name]}`); continue; }
    if (outcome === "pass" || outcome === "refused") continue;
    if (outcome === "blocking" && !jspi) continue;
    wrong.push(`FAIL ${name} (${outcome}): ${detail ?? ""}`);
  }
  return wrong;
}

/** One line per case, for a test's diagnostics. */
export const lines = (results) => results.map(({ name, outcome, detail, ms }) => `${(name in EXPECTED_FAIL && outcome === "fail" ? "xfail" : outcome).padEnd(8)} ${name} ${ms} ms${detail && outcome !== "pass" ? `: ${detail.replace(/\s+/g, " ").slice(0, 240)}` : ""}`);
