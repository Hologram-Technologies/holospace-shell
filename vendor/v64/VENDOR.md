# Vendored v64

v64 (https://github.com/speedyHKjournalist/v64) is an x86 and x86-64 PC emulator that compiles the guest's machine code to WebAssembly as it runs. Its JavaScript API keeps v86's names (`V86`, `libv86`). This folder holds what the x86-64 machine runs, built from commit `bc033e209fe7add85f6f66a0b29d8c23ea896eeb` (2026-11-22). Nothing here is edited after the build.

| File | What it is | SHA-256 |
| --- | --- | --- |
| `libv86.mjs` | the emulator's library, `make build/libv86.mjs` (Closure Compiler, SIMPLE) | `1fa7f3f0cb7a4e48389eee14f369a5235436904dc758b521c800eef772088310` |
| `v86.wasm` | the emulator's core and compiler, `make build/v86.wasm` (Rust, release) | `a556e71297a805452aee1aba1f1aeb74e2c489d466dd371116f8bb8c16317372` |
| `v86-bochs-vga.js` | the display device's plugin, built with the library | `ce8415006ca38dc53bd807323fc01fcfc47e9d3c31b7aad3934636e4408d1984` |
| `seabios.bin` | SeaBIOS rel-1.16.2, as v64 ships it in `bios/` | `73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98` |
| `vgabios.bin` | SeaBIOS's VGA BIOS, rel-1.16.2, as v64 ships it in `bios/` | `a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880` |

The same hashes are pinned in `machine/base.json`; the shell's worker refuses any other bytes.

## How it was built

In a `node:24-bookworm` container, with Debian's `clang`, `lld`, `make` and `default-jre-headless`, and Rust stable with the `wasm32-unknown-unknown` target:

```
git clone https://github.com/speedyHKjournalist/v64 && cd v64
git checkout bc033e209fe7add85f6f66a0b29d8c23ea896eeb
npm ci
make build/libv86.mjs build/v86.wasm
```

`make build/libv86.mjs` also builds the device plugins; only the display's is kept. The machine is configured with no network card and no sound card, so their plugins are never asked for. Whether a second build gives the same bytes has not been checked.

## Licences

- v64 (and v86 before it): BSD 2-Clause, `LICENSE`. Parts taken from QEMU are under the MIT licence, `LICENSE.MIT`.
- SeaBIOS and its VGA BIOS: GNU LGPL version 3, `COPYING.LESSER`. Their source is SeaBIOS's tag `rel-1.16.2` at https://git.seabios.org/seabios.git, built with the configuration in v64's `bios/seabios.config` by v64's `bios/fetch-and-build-seabios.sh`.
- The guest (Alpine Linux, fetched by `npm run machine`, not kept here) is its own: Linux is GPL-2.0, BusyBox GPL-2.0, and the rest as Alpine states. Its source is Alpine's (https://gitlab.alpinelinux.org/alpine/aports, release 3.24.0).

## One workaround, stated

A module worker has `importScripts`, but it always throws. v64 loads a device plugin with `importScripts` whenever it exists, so in a module worker the plugin fails to load and the machine never finishes loading, with no error. `machine-v64-worker.mjs` removes `importScripts` before loading v64, so v64 imports the plugin as a module. A fix in v64 (prefer `import()` unless the worker is a classic one) would make this unnecessary.
