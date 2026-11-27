// The official WASI test suite (WebAssembly/wasi-testsuite) as WASI 0.2 components, for the host's suite tests
// (test/wasi-suite.test.mjs in Node, test/wasi-suite.browser.test.mjs in three engines).
//
// The suite has no WASI 0.2 cases of its own: its README says it holds tests for WASI preview 1 and preview 3, and
// its prebuilt branch has wasm32-wasip1 core modules (Rust, C, AssemblyScript) and wasm32-wasip3 components (WASI
// 0.3's async interfaces, which a 0.2 host cannot link). So the 0.2 cases are its preview 1 cases made into WASI 0.2
// components the standard way: each prebuilt module, as the suite publishes it at the pinned commit, is given the
// Bytecode Alliance's preview 1 adapter (wasi_snapshot_preview1.command.wasm, as jco 1.42.0 ships it), which
// implements every preview 1 call on WASI 0.2's interfaces (wasi:cli, wasi:io, wasi:clocks, wasi:random,
// wasi:filesystem), by wasm-tools' component new (as @bytecodealliance/jco-transpile 0.24.0 ships it, the package
// the host's jco comes from, run here on the host's own WASI). Before that the module's DWARF custom sections
// (".debug_*") are dropped: they are debugging information only and are 95% of a Rust case's bytes.
//
// Everything is pinned (suite.json): the suite's commit, each module and each file of the cases' folders by
// BLAKE3 label, the two npm tarballs by the registry's integrity and the files taken from them by label, and each
// component made by label. The components and the files are not kept in the repository; they are made into
// fixtures/wasi-suite/cases/ (and the tools into tools/) and held to their labels each time.
// Usage: node fixtures/wasi-suite/build.mjs          make what is missing, and check everything against suite.json
//        node fixtures/wasi-suite/build.mjs --check  make everything again from the fetched sources and compare
//        node fixtures/wasi-suite/build.mjs --pin [--from <checkout>]   write suite.json's labels from what is made
//                                                    (from a local checkout of the suite at the commit, or fetched)
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { blake3Hex } from "../../hash.mjs";
import { wasiHost } from "../../wasi-host.mjs";
import { JCO } from "../../wasi/jco-pin.mjs";
import { untar } from "../../wasi/fetch-jco.mjs";

const here = fileURLToPath(new URL("./", import.meta.url));
const CASES = join(here, "cases");
const TOOLS = join(here, "tools");
const labelOf = (bytes) => `blake3:${blake3Hex(bytes)}`;
const PIN = join(here, "suite.json");

/** The suite's prebuilt folders this host takes, by language: its preview 1 cases, made into 0.2 components. */
export const FOLDERS = Object.freeze({ rust: "tests/rust/testsuite/wasm32-wasip1", c: "tests/c/testsuite/wasm32-wasip1", assemblyscript: "tests/assemblyscript/testsuite/wasm32-wasip1" });
/**
 * Its preview 3 cases that ask for what the kernel never links to a program: a network connection (wasi:sockets) or
 * an outgoing request (wasi:http's client). They are components already, taken as they are (without DWARF); the
 * host must refuse each before it runs, whatever version of WASI it is written for.
 */
export const REFUSALS = Object.freeze({ folder: "tests/rust/testsuite/wasm32-wasip3", names: /^(sockets-|http-client)/ });

const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const lebOf = (value) => { const out = []; do { let byte = value & 0x7f; value = Math.floor(value / 128); if (value > 0) byte |= 0x80; out.push(byte); } while (value > 0); return Uint8Array.from(out); };

/**
 * A module or a component without its DWARF custom sections (".debug_*"); every other section, custom or not, is kept
 * as it is. A component's core modules (section 1) and nested components (section 4) are stripped the same way.
 */
export function withoutDebug(bytes) {
  if (bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) throw new Error("not WebAssembly");
  const component = bytes[6] === 1 && bytes[7] === 0;
  const kept = [bytes.subarray(0, 8)];
  const leb = (at) => { let value = 0; let shift = 0; let byte; do { byte = bytes[at++]; value += (byte & 0x7f) * 2 ** shift; shift += 7; } while (byte & 0x80); return [value, at]; };
  for (let at = 8; at < bytes.length;) {
    const start = at;
    const id = bytes[at++];
    const [size, body] = leb(at);
    const end = body + size;
    if (id === 0) {
      const [length, name] = leb(body);
      if (!new TextDecoder().decode(bytes.subarray(name, name + length)).startsWith(".debug_")) kept.push(bytes.subarray(start, end));
    } else if (component && (id === 1 || id === 4)) {
      const inner = withoutDebug(bytes.subarray(body, end));
      kept.push(Uint8Array.of(id), lebOf(inner.length), inner);
    } else kept.push(bytes.subarray(start, end));
    at = end;
  }
  return concat(kept);
}

async function fetchBytes(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) { if (attempt >= 4) throw error; await new Promise((done) => setTimeout(done, 1000 * attempt)); }
  }
}

/** A tarball from the npm registry, held to its integrity. */
async function tarball(url, integrity) {
  const bytes = await fetchBytes(url);
  const got = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (got !== integrity) throw new Error(`${url} is ${got}, not the pinned ${integrity}`);
  return untar(gunzipSync(bytes));
}

const held = async (path, label) => { try { return labelOf(new Uint8Array(await readFile(path))) === label; } catch { return false; } };

/** The tools, each file held to its pin: wasm-tools (from jco-transpile, the tarball wasi/jco-pin.mjs pins) and the adapter (from jco). */
async function tools(pin) {
  const want = [...Object.entries(pin.wasmTools.files).map(([name, file]) => [name, file]), [pin.adapter.name, pin.adapter]];
  if (!(await Promise.all(want.map(([name, { blake3 }]) => held(join(TOOLS, name), blake3)))).every(Boolean)) {
    await mkdir(TOOLS, { recursive: true });
    const transpile = await tarball(JCO.tarball, JCO.integrity);
    for (const [name, { blake3, from }] of Object.entries(pin.wasmTools.files)) {
      const bytes = transpile.get(from);
      if (!bytes || labelOf(bytes) !== blake3) throw new Error(`${from} of ${JCO.package}@${JCO.version} is ${bytes ? labelOf(bytes) : "absent"}, not the pinned ${blake3}`);
      await writeFile(join(TOOLS, name), bytes);
    }
    const jco = await tarball(pin.adapter.tarball, pin.adapter.integrity);
    const adapter = jco.get(pin.adapter.from);
    if (!adapter || labelOf(adapter) !== pin.adapter.blake3) throw new Error(`${pin.adapter.from} of ${pin.adapter.package}@${pin.adapter.version} is not the pinned ${pin.adapter.blake3}`);
    await writeFile(join(TOOLS, pin.adapter.name), adapter);
  }
  const { instantiate } = await import(pathToFileURL(join(TOOLS, "wasm-tools-instantiation.mjs")).href);
  const component = await instantiate(async (name) => WebAssembly.compile(await readFile(join(TOOLS, name))), wasiHost({}).imports);
  return { componentNew: (module) => component.tools.componentNew(module, [["wasi_snapshot_preview1", new Uint8Array(readFileSync(join(TOOLS, pin.adapter.name)))]]), print: (bytes) => component.tools.print(bytes) };
}

/** The interfaces a component imports, as the kernel's words name them (wasi:cli/exit@0.2.12 is cli). */
const interfacesOf = (wat) => [...new Set([...wat.matchAll(/^\s*\(import "(wasi:[a-z-]+)\//gm)].map((match) => ({ "wasi:cli": "cli", "wasi:io": "io", "wasi:clocks": "clocks", "wasi:random": "random", "wasi:filesystem": "filesystem", "wasi:sockets": "sockets", "wasi:http": "httpout" }[match[1]] ?? match[1])))].sort();

/** suite.json as it is kept: each case, and each case folder, on a line of its own. */
const listing = (pin) => {
  const { cases, trees, ...head } = pin;
  const lines = (object) => Object.entries(object).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(",\n");
  return `${JSON.stringify(head, null, 1).slice(0, -2)},\n "cases": {\n${lines(cases)}\n },\n "trees": {\n${lines(trees)}\n }\n}\n`;
};

/** Bytes of a file of the suite at the pinned commit: from a local checkout, or fetched. */
const source = (pin, from) => (path) => (from ? readFile(join(from, path)).then((bytes) => new Uint8Array(bytes)) : fetchBytes(`${pin.suite.raw}${pin.suite.commit}/${path}`));

/**
 * Make what is missing (or, with `again`, everything) and hold each thing to its pin. With `writePins`, the labels
 * are taken from what is made and suite.json is rewritten (the cases and trees listed by `from`, a local checkout).
 * Gives { dir, pin }.
 */
export async function ensureSuite({ again = false, writePins = false, from = null } = {}) {
  const pin = JSON.parse(await readFile(PIN, "utf8"));
  const get = source(pin, from);
  if (writePins) {
    if (!from) throw new Error("--pin needs --from <a checkout of the suite at the pinned commit>");
    const { readdir } = await import("node:fs/promises");
    pin.cases = {};
    pin.trees = {};
    for (const [lang, folder] of Object.entries(FOLDERS)) {
      const names = (await readdir(join(from, folder))).filter((name) => name.endsWith(".wasm")).sort();
      for (const name of names) {
        const base = name.slice(0, -5);
        const bytes = await get(`${folder}/${name}`);
        const specPath = join(from, folder, `${base}.json`);
        pin.cases[`${lang}/${base}`] = { source: `${folder}/${name}`, blake3: labelOf(bytes), size: bytes.length, spec: existsSync(specPath) ? JSON.parse(await readFile(specPath, "utf8")) : {} };
      }
      const walk = async (dir, prefix) => {
        const out = [];
        for (const entry of (await readdir(join(from, folder, dir), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
          const path = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) { out.push([path, null]); out.push(...(await walk(`${dir}/${entry.name}`, path))); }
          else out.push([path, labelOf(new Uint8Array(await readFile(join(from, folder, dir, entry.name))))]);
        }
        return out;
      };
      if (existsSync(join(from, folder, "fs-tests.dir"))) pin.trees[lang] = await walk("fs-tests.dir", "");
    }
    for (const name of (await readdir(join(from, REFUSALS.folder))).filter((file) => file.endsWith(".wasm") && REFUSALS.names.test(file)).sort()) {
      const base = name.slice(0, -5);
      const bytes = await get(`${REFUSALS.folder}/${name}`);
      const specPath = join(from, REFUSALS.folder, `${base}.json`);
      pin.cases[`rust-p3/${base}`] = { source: `${REFUSALS.folder}/${name}`, blake3: labelOf(bytes), size: bytes.length, refusal: true, spec: existsSync(specPath) ? JSON.parse(await readFile(specPath, "utf8")) : {} };
    }
  }
  const tool = await tools(pin);
  await mkdir(join(CASES, "fs"), { recursive: true });
  // The cases' folders: each file held to its label.
  for (const [lang, entries] of Object.entries(pin.trees)) {
    for (const [path, blake3] of entries) {
      const at = join(CASES, "fs", lang, path);
      if (blake3 === null) { await mkdir(at, { recursive: true }); continue; }
      if (!again && (await held(at, blake3))) continue;
      const bytes = await get(`${FOLDERS[lang]}/fs-tests.dir/${path}`);
      if (labelOf(bytes) !== blake3) throw new Error(`${lang} fs-tests.dir/${path} is ${labelOf(bytes)}, not the pinned ${blake3}`);
      await mkdir(join(at, ".."), { recursive: true });
      await writeFile(at, bytes);
    }
  }
  // The components.
  let made = 0;
  for (const [name, entry] of Object.entries(pin.cases)) {
    const at = join(CASES, `${name.replace("/", "-")}.wasm`);
    if (!again && !writePins && (await held(at, entry.component.blake3))) continue;
    const bytes = await get(entry.source);
    if (labelOf(bytes) !== entry.blake3) throw new Error(`${entry.source} is ${labelOf(bytes)}, not the pinned ${entry.blake3}`);
    const component = entry.refusal ? withoutDebug(bytes) : tool.componentNew(withoutDebug(bytes));
    if (writePins) entry.component = { blake3: labelOf(component), size: component.length, imports: interfacesOf(tool.print(component)) };
    else if (labelOf(component) !== entry.component.blake3) throw new Error(`${name} made ${labelOf(component)}, not the pinned ${entry.component.blake3}`);
    await writeFile(at, component);
    made += 1;
  }
  if (writePins) await writeFile(PIN, listing(pin));
  return { dir: CASES, pin, made };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const at = process.argv.indexOf("--from");
  const { pin, made } = await ensureSuite({ again: process.argv.includes("--check"), writePins: process.argv.includes("--pin"), from: at > 0 ? process.argv[at + 1] : null });
  console.log(`${Object.keys(pin.cases).length} cases of ${pin.suite.repository} at ${pin.suite.commit.slice(0, 7)}; ${made} made, every one its pinned label`);
}

