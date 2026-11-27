// The transpiler, loaded only when a component is first run: jco's js-component-bindgen (wasi/jco-pin.mjs),
// which reads a component's own bytes and gives its core modules and the JavaScript that lifts and lowers
// between them and the host (the canonical ABI). No per-program glue is shipped: it is derived here, from the
// program, when it is loaded. jco's component runs on the host's own WASI (wasi-host.mjs) with no files,
// no input and no network. Each of its files is held to its pinned BLAKE3 label before it is compiled.
import { instantiate } from "./wasi/jco/js-component-bindgen-component-instantiation.js";
import { blake3Hex } from "./hash.mjs";
import { wasiHost } from "./wasi-host.mjs";
import { JCO } from "./wasi/jco-pin.mjs";

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const inNode = typeof process === "object" && typeof process.versions?.node === "string" && typeof window === "undefined" && typeof WorkerGlobalScope === "undefined";

async function coreModule(name) {
  const pin = JCO.files[name] ?? refuse("wasi.jco", `jco asked for ${name}, which is not pinned`);
  const address = new URL(`./wasi/jco/${name}`, import.meta.url);
  let bytes;
  if (inNode) {
    const { readFile } = await import(/* @vite-ignore */ "node:fs/promises");
    bytes = new Uint8Array(await readFile(address));
  } else {
    const response = await fetch(address);
    if (!response.ok) refuse("wasi.jco", `${name} answered ${response.status}`);
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  const label = `blake3:${blake3Hex(bytes)}`;
  if (label !== pin.blake3) refuse("wasi.jco", `${name} is ${label}, not the pinned ${pin.blake3}`);
  return WebAssembly.compile(bytes);
}

let bindgen = null;
const load = () => (bindgen ??= (async () => {
  const errors = [];
  const host = wasiHost({ output: (fd, bytes) => { if (fd === 2) errors.push(bytes); } });
  const component = await instantiate(coreModule, host.imports);
  return { component, errors };
})());

// The imports and the exports that may wait, under JSPI: reading input, polling, blocking on a pollable, and run itself
// (a program) or handle (a served component).
const SUSPENDING = ["wasi:io/poll#poll", "wasi:io/poll#[method]pollable.block", "wasi:io/streams#[method]input-stream.blocking-read", "wasi:io/streams#[method]input-stream.blocking-skip", "wasi:io/streams#[method]output-stream.blocking-splice"];

/**
 * A component's bytes to what runs it: { js (text, an ES module exporting instantiate), modules ([[name, bytes]]),
 * imports (interface names), exports }. With `jspi`, the calls that may wait suspend the program instead.
 */
export async function transpile(bytes, { jspi = false } = {}) {
  const { component } = await load();
  let out;
  try {
    out = component.generate(bytes, {
      name: "program",
      instantiation: { tag: "async" },
      importBindings: { tag: "js" },
      asyncMode: jspi ? { tag: "jspi", val: { imports: SUSPENDING, exports: ["wasi:cli/run#run", "wasi:http/incoming-handler#handle"] } } : undefined,
      asyncImportsMayReturnSync: true,
      noTypescript: true,
      noNodejsCompat: true,
      noComponentErrorWrapping: true,
      base64Cutoff: 0,
      map: [],
    });
  } catch (error) {
    refuse("wasi.component", `the bytes are not a component this host can run: ${error?.payload ?? error?.message ?? error}`);
  }
  const js = out.files.find(([name]) => name.endsWith(".js"));
  if (!js) refuse("wasi.component", "jco gave no JavaScript for the component");
  return {
    js: new TextDecoder().decode(js[1]),
    modules: out.files.filter(([name]) => name.endsWith(".wasm")).map(([name, data]) => [name, data.slice()]),
    imports: [...out.imports],
    exports: out.exports.map(([name]) => name),
  };
}

export const version = JCO.version;
