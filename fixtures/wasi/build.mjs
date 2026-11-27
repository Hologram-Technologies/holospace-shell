// Builds the WASI host's test components from src/bin/*.rs: probe.wasm (one program whose first argument says
// what it does), sockets.wasm (a program that asks for a network connection, so imports wasi:sockets) and tty.wasm
// (a program for the terminal: one that redraws with cursor moves, and one that answers its input a line at a time).
// Rust 1.97.1 (rust-toolchain.toml) for wasm32-wasip2, with no crates but std, so the components are WASI 0.2
// components exporting wasi:cli/run, made by the toolchain's own linker (wasm-component-ld). The build is
// deterministic: the same toolchain gives the same bytes, and fixtures.json names them by BLAKE3 label.
// Usage: node fixtures/wasi/build.mjs           build and write probe.wasm, sockets.wasm, tty.wasm and fixtures.json
//        node fixtures/wasi/build.mjs --check   build and say whether the bytes are the ones kept here
// Needs rustup with toolchain 1.97.1 and its wasm32-wasip2 target (rustup reads rust-toolchain.toml).
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { blake3Hex } from "../../hash.mjs";

const here = fileURLToPath(new URL("./", import.meta.url));
const run = (command, args) => execFileSync(command, args, { cwd: here, encoding: "utf8" }).trim();
run("cargo", ["build", "--release", "--locked", "--target", "wasm32-wasip2"]);
const check = process.argv.includes("--check");
const listing = { rustc: run("rustc", ["--version"]), target: "wasm32-wasip2", command: "cargo build --release --locked --target wasm32-wasip2", components: {} };
let same = true;
for (const name of ["probe", "sockets", "tty"]) {
  const bytes = new Uint8Array(await readFile(new URL(`./target/wasm32-wasip2/release/${name}.wasm`, import.meta.url)));
  listing.components[`${name}.wasm`] = { blake3: `blake3:${blake3Hex(bytes)}`, size: bytes.length };
  if (check) {
    const kept = new Uint8Array(await readFile(new URL(`./${name}.wasm`, import.meta.url)));
    const equal = kept.length === bytes.length && kept.every((byte, i) => byte === bytes[i]);
    console.log(`${name}.wasm ${equal ? "is" : "is NOT"} the kept bytes (${listing.components[`${name}.wasm`].blake3})`);
    same &&= equal;
  } else await writeFile(new URL(`./${name}.wasm`, import.meta.url), bytes);
}
if (!check) await writeFile(new URL("./fixtures.json", import.meta.url), JSON.stringify(listing, null, 1) + "\n");
if (!same) process.exit(1);
console.log(check ? "the kept components are what this toolchain builds" : `built with ${listing.rustc}`);
