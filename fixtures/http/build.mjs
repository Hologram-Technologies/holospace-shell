// Builds the virtual HTTP server's test component from src/lib.rs, twice: one.wasm (build "one") and two.wasm
// (build "two", --features two), the same app before and after a replace. Rust 1.97.1 (rust-toolchain.toml) for
// wasm32-wasip2, with one crate, wasip2 1.0.4+wasi-0.2.12 (the Bytecode Alliance's WASI 0.2 bindings, and through it
// wit-bindgen 0.57.1 and bitflags 2.13.1, all pinned by Cargo.lock), so the components export
// wasi:http/incoming-handler@0.2.12, made by the toolchain's own linker (wasm-component-ld). The build is
// deterministic: the same toolchain and crates give the same bytes, and fixtures.json names them by BLAKE3 label.
// Usage: node fixtures/http/build.mjs           build and write one.wasm, two.wasm and fixtures.json
//        node fixtures/http/build.mjs --check   build and say whether the bytes are the ones kept here
// Needs rustup with toolchain 1.97.1 and its wasm32-wasip2 target, and the three crates (fetched by cargo, or
// already in its cache: the build runs with --offline when HOLOSPACE_OFFLINE=1). On Windows the build scripts
// of the crates need a host linker: set HOLOSPACE_RUST_HOST=x86_64-pc-windows-gnu to use MinGW's.
import { execFileSync } from "node:child_process";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { blake3Hex } from "../../hash.mjs";

const here = fileURLToPath(new URL("./", import.meta.url));
const host = process.env.HOLOSPACE_RUST_HOST ? [`+1.97.1-${process.env.HOLOSPACE_RUST_HOST}`] : [];
const offline = process.env.HOLOSPACE_OFFLINE === "1" ? ["--offline"] : [];
const run = (command, args) => execFileSync(command, args, { cwd: here, encoding: "utf8" }).trim();
const BUILT = new URL("./target/wasm32-wasip2/release/holospace_http_fixture.wasm", import.meta.url);
const check = process.argv.includes("--check");
const listing = { rustc: run("rustc", [...host, "--version"]), target: "wasm32-wasip2", crates: { wasip2: "1.0.4+wasi-0.2.12", "wit-bindgen": "0.57.1", bitflags: "2.13.1" }, command: "cargo build --release --locked --target wasm32-wasip2 [--features two]", components: {} };
let same = true;
for (const [name, features] of [["one", []], ["two", ["--features", "two"]]]) {
  run("cargo", [...host, "build", "--release", "--locked", ...offline, "--target", "wasm32-wasip2", ...features]);
  const bytes = new Uint8Array(await readFile(BUILT));
  listing.components[`${name}.wasm`] = { blake3: `blake3:${blake3Hex(bytes)}`, size: bytes.length };
  if (check) {
    const kept = new Uint8Array(await readFile(new URL(`./${name}.wasm`, import.meta.url)));
    const equal = kept.length === bytes.length && kept.every((byte, i) => byte === bytes[i]);
    console.log(`${name}.wasm ${equal ? "is" : "is NOT"} the kept bytes (${listing.components[`${name}.wasm`].blake3})`);
    same &&= equal;
  } else await copyFile(BUILT, new URL(`./${name}.wasm`, import.meta.url));
}
if (!check) await writeFile(new URL("./fixtures.json", import.meta.url), JSON.stringify(listing, null, 1) + "\n");
if (!same) process.exit(1);
console.log(check ? "the kept components are what this toolchain builds" : `built with ${listing.rustc}`);
