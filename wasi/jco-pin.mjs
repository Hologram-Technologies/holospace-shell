// The WASI host's transpiler: the Bytecode Alliance's jco, as the package @bytecodealliance/jco-transpile
// publishes it, pinned by the npm registry's integrity for its tarball and by the BLAKE3 label of each file
// the host takes from it. Those five files are js-component-bindgen (jco's own component, compiled from Rust)
// and the JavaScript that instantiates it; nothing else of the package, and none of its dependencies, is used:
// the WASI it needs is the host's own (wasi-host.mjs). `node wasi/fetch-jco.mjs` fetches and checks them into
// wasi/jco/, which is not kept in the repository; wasi-jco.mjs checks each again before it is compiled.
export const JCO = Object.freeze({
  package: "@bytecodealliance/jco-transpile",
  version: "0.24.0",
  // The version of @bytecodealliance/jco that depends on this one (its `transpile` is this package's).
  jco: "1.42.0",
  tarball: "https://registry.npmjs.org/@bytecodealliance/jco-transpile/-/jco-transpile-0.24.0.tgz",
  integrity: "sha512-ISCXvZc+TOX07L+V9WhO7tg8zv1zj9Ll48tT0tKZTUo5O5Cxwn2tCSAMvDtA6Ni6V0baosB3XCaBVFkLNpuBSA==",
  licence: "Apache-2.0 WITH LLVM-exception",
  files: Object.freeze({
    "js-component-bindgen-component-instantiation.js": { blake3: "blake3:256f9f5bf1bcedf4fd790c569ec931a3c10d29876aba729c9cd0e420bb67684f", size: 558290 },
    "js-component-bindgen-component.core.wasm": { blake3: "blake3:a7b09217f5477ceba4bbae94e52931655bd75b472eb0b0d0c086952de259716c", size: 5669325 },
    "js-component-bindgen-component.core2.wasm": { blake3: "blake3:8061a1b05c8ba10eb7f077dfe9efb9cf467472435210a6c123927d89aeb65c33", size: 14120 },
    "js-component-bindgen-component.core3.wasm": { blake3: "blake3:12df784a2cb133ed4ee65bf73132e9ed99659cacf54ec6726cf99482c0deedce", size: 943 },
    "js-component-bindgen-component.core4.wasm": { blake3: "blake3:32432264b313f7c60d8661b305d4e43b109eed8ab037b684702ef062a067f0f9", size: 715 },
  }),
});
