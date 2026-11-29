// The Prism shell is prism-code where they overlap: `npx prism-code@<the pinned version>` is run here, in a folder on
// disk, and the shell runs the same verbs in a holospace's workspace. init writes the same files, byte for byte (the
// project's random ID aside); check, build, vectors and inspect give the same --json reports; build makes the same holo.
// Needs npx and the network once (npm's cache keeps the release). PRISM_PARITY=0 skips it.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { TOOLCHAIN, labelOf, memoryBacking, openHolospace, pinnedReprover } from "../holospace.mjs";
import { inProcessHost } from "../toolchain.mjs";
import { mirrored } from "./toolchain-mirror.mjs";

const skip = process.env.PRISM_PARITY === "0" ? "PRISM_PARITY=0" : false;
const enc = new TextEncoder();
const dec = new TextDecoder();
const root = new URL("../", import.meta.url);
const disk = await mkdtemp(join(tmpdir(), "parity-"));
test.after(() => rm(disk, { recursive: true, force: true }));
const npx = (args, cwd = disk) => {
  try { return { status: 0, out: execSync(`npx -y prism-code@${TOOLCHAIN.prismCode} ${args}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 }) }; }
  catch (error) { return { status: error.status, out: String(error.stdout ?? ""), err: String(error.stderr ?? "") }; }
};
const filesOn = async (dir, { skipped = [] } = {}) => {
  const out = new Map();
  const visit = async (at) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      const rel = relative(dir, path).split(sep).join("/");
      if (skipped.some((s) => rel === s || rel.startsWith(`${s}/`))) continue;
      if (entry.isDirectory()) await visit(path); else out.set(rel, new Uint8Array(await readFile(path)));
    }
  };
  await visit(dir);
  return out;
};

const kernelFetch = async (url) => new Response(await readFile(fileURLToPath(url)));
const load = async (bytes) => { const file = join(disk, `loader-${Math.random()}.mjs`); await (await import("node:fs/promises")).writeFile(file, bytes); return (await import(pathToFileURL(file).href)).default; };
const h = await openHolospace({ base: root, fetchBytes: async (url) => new Uint8Array(await readFile(fileURLToPath(url))), backing: memoryBacking(), locks: null, reprove: pinnedReprover({ base: new URL("lean-kernel/", root), fetch: kernelFetch, load }) });
const project = await h.project({ files: { "prism.project": enc.encode(`id = "${"5e".repeat(32)}"\n`) } });
const shell = project.shell({ toolchain: h.toolchain({ fetchBytes: mirrored, kernelFetch, host: await inProcessHost({ dir: join(disk, ".jobs") }) }) });
const line = async (text) => {
  const out = [];
  const err = [];
  const result = await shell.run(text, { out: (bytes) => out.push(dec.decode(bytes)), err: (bytes) => err.push(dec.decode(bytes)) });
  return { status: result.status, out: out.join(""), err: err.join("") };
};
const workspaceFiles = async (dir) => {
  const out = new Map();
  const visit = async (at) => {
    for (const entry of await project.workspace.readDirectory(at)) {
      const path = `${at}/${entry.name}`;
      if (entry.dir) await visit(path); else out.set(path.slice(dir.length + 1), await project.workspace.readFile(path));
    }
  };
  await visit(dir);
  return out;
};
const withoutId = (bytes) => dec.decode(bytes).replace(/^id = "[0-9a-f]{64}"$/m, 'id = "<random>"');

test(`init writes what npx prism-code@${TOOLCHAIN.prismCode} init writes, byte for byte`, { skip, timeout: 900_000 }, async () => {
  for (const args of ["init app --no-skill", "init shop --name my-shop --no-skill"]) {
    const cli = npx(args);
    assert.equal(cli.status, 0, cli.err);
    const here = await line(args);
    assert.equal(here.status, 0, here.err);
    const folder = args.split(" ")[1];
    const there = await filesOn(join(disk, folder));
    const ours = await workspaceFiles(folder);
    assert.deepEqual([...ours.keys()].sort(), [...there.keys()].sort(), `${args}: the same files`);
    for (const [path, bytes] of there) {
      if (path === "prism.project") assert.equal(withoutId(ours.get(path)), withoutId(bytes), "prism.project, its random ID aside");
      else assert.equal(labelOf(ours.get(path)), labelOf(bytes), `${args}: ${path}`);
    }
  }
});

test(`check, build, vectors and inspect give npx prism-code@${TOOLCHAIN.prismCode}'s --json reports, and build its holo`, { skip, timeout: 900_000 }, async () => {
  const at = join(disk, "app");
  const cli = (args) => npx(args, at);
  const report = (text) => JSON.parse(text);
  // check: the same summary and diagnostics.
  const [checkThere, checkHere] = [cli("check --json"), await line("cd app && check --json")];
  assert.equal(checkHere.status, checkThere.status, checkHere.err);
  const [a, b] = [report(checkThere.out), report(checkHere.out)];
  assert.deepEqual({ ...b, durationMs: 0 }, { ...a, durationMs: 0 });
  // build: the same holo, and every member of the report the browser has, the same.
  const [buildThere, buildHere] = [cli("build --json"), await line("build --json")];
  assert.equal(buildHere.status, 0, buildHere.err);
  const [x, y] = [report(buildThere.out), report(buildHere.out)];
  assert.equal(y.summary.address, x.summary.address, "the same holo");
  assert.equal(labelOf(new Uint8Array(await readFile(join(at, x.summary.artifact)))), y.summary.address);
  // Not given here: `design` (the design system's sheet and runtime, which engine.mjs reports and buildFromFiles does
  // not), `site` (the static folder prism-code writes beside the build; null here), and `holospace.run`, the shell's
  // spelling of the command that runs it.
  const comparable = (s) => { const { design, site, holospace, ...rest } = s; return { ...rest, holospace: { link: holospace.link, choose: holospace.choose } }; };
  assert.deepEqual(comparable(y.summary), comparable(x.summary));
  assert.deepEqual([y.schema, y.ok, y.command, y.diagnostics], [x.schema, x.ok, x.command, x.diagnostics]);
  assert.deepEqual(Object.keys(x.summary).filter((key) => !(key in y.summary)), ["design"]);
  // vectors and inspect of what each built.
  const holo = x.summary.artifact;
  const [vectorsThere, vectorsHere] = [cli(`vectors ${holo} --json`), await line(`vectors ${holo} --json`)];
  assert.deepEqual({ ...report(vectorsHere.out), durationMs: 0 }, { ...report(vectorsThere.out), durationMs: 0 });
  const [inspectThere, inspectHere] = [cli(`inspect ${holo} --json`), await line(`inspect ${holo} --json`)];
  assert.equal(inspectHere.out, inspectThere.out, "inspect --json, byte for byte");
  assert.equal((await line(`inspect ${holo} --format name`)).out, cli(`inspect ${holo} --format name`).out);
  // verify: both pass, on the same holo, with the same counts.
  const [verifyThere, verifyHere] = [cli("verify --json"), await line("verify --json")];
  const [v, w] = [report(verifyThere.out), report(verifyHere.out)];
  assert.deepEqual([w.ok, w.summary.address, w.summary.vectorsPassed, w.summary.vectorsTotal, w.summary.identitiesVerified, w.summary.reproved.passed], [v.ok, v.summary.address, v.summary.vectorsPassed, v.summary.vectorsTotal, v.summary.identitiesVerified, v.summary.reproved.passed]);
  // A usage error is 64 in both.
  assert.deepEqual([(await line("check --bogus")).status, cli("check --bogus").status], [64, 64]);
});
