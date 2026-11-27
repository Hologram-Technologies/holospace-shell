# v64 spike

A measurement spike, not product code. It asks one question: can v64 (https://github.com/speedyHKjournalist/v64, an x86-64 PC emulator that compiles guest code to WebAssembly) boot a real 64-bit Linux headless in a browser worker, fast enough and with a state small enough to suspend and resume? The product integration that followed is `machine-v64-worker.mjs`.

`worker.mjs` runs v64 in a module worker with no screen, on its serial port, and boots Alpine Linux 3.24 x86_64 from its official ISO (kernel and initramfs taken out of it, 512 MiB of RAM, one core). It logs in as root, then measures a first command, 30 single keys coming back as echoes, a shell loop, `save_state`, and a restore into a new machine. `run.mjs` serves the folder without cross-origin isolation headers, as GitHub Pages serves the shell, and drives one browser. `probe-node.mjs` boots the same machine in Node.

## Run it

`cache/` (ignored) must hold v64's build at `bc033e2` in `cache/build/` (`libv86.mjs`, `v86.wasm`, `v86-*.js`), its `bios/seabios.bin` and `bios/vgabios.bin` in `cache/bios/`, and in `cache/alpine/` `alpine-virt-3.24.0-x86_64.iso` (SHA-256 `6cd1a38a…6102`) with its `boot/vmlinuz-virt` and `boot/initramfs-virt` beside it. Then `node run.mjs chromium` (or `firefox`, `webkit`).

## Results

2026-11-24, one Windows 11 desktop, headless Playwright, one run each, nothing else heavy running except where noted. Chromium was run three times; its range is given.

| | Chromium 141 | Firefox 142 | WebKit 26 |
| --- | --- | --- | --- |
| Emulator loaded and machine built | 0.1 s | 0.3 s | 0.2 s |
| Power-on to root prompt | 35 to 40 s | 317 s | 101 s |
| A key back as an echo, median (p90) | 1.6 to 2.3 ms (2.7 to 3.7) | 19 ms (61) | 6 ms (12) |
| Shell loop of 300,000 | 11.9 to 13.1 s | did not finish in 300 s | 62 s |
| Instructions per second in that loop | 57 to 63 M | | 14 M |
| `save_state` | 0.17 to 0.2 s, 211 MB | | 0.21 s, 210 MB |
| gzip of the state | 126 MB | | 125 MB |
| 256 KiB chunks: all, empty, distinct | 805, 35, 749 (196 MB) | | 803, 35, 747 (196 MB) |
| Restore into a new machine, then a command | 0.17 s, then 0.5 s | | 0.11 s, then 0.8 s |

For comparison, on the same desktop, the riscv64 interpreter the shell runs today reaches Holo Linux's bash in 19.7 s (Chromium), 131 s (Firefox), 29.8 s (WebKit), echoes a key in 16 to 29 ms, and runs 15 to 20 M instructions per second in Chromium. Instruction counts across two instruction sets are only indicative.

## What it found

- It works. v64 boots an unmodified 64-bit distribution from its ISO in all three engines, and a saved state restores into a fresh machine, as a reload needs.
- Chromium is fast: about 3 to 4 times the riscv64 interpreter's instruction rate and a key echo under 3 ms. WebKit is about 4 times slower than Chromium. Firefox is about 9 times slower to boot, and a CPU-bound loop did not finish in five minutes. v64's compiled code runs much worse there; this is not investigated.
- The state does not deduplicate. Of 805 chunks of 256 KiB only 35 are empty and 749 are distinct, so a first suspend keeps about 196 MB, where the riscv64 machine's 540 MB snapshot keeps about 39 MB. v64's state is already compact (512 MiB of RAM in 211 MB), and what is left is mostly the guest's page cache of the ISO's compressed files. A second suspend's cost (how many chunks change) is not measured yet.
- Two v64 behaviours needed working around: its release library hangs on load unless its device plugin files are beside it, and in a module worker `importScripts` exists but always throws, so its plugin loader fails silently. `graphics_adapter: "none"` crashes the boot on a write to unmapped memory; `bochs_vga` with no screen works.
- Not measured: whether a boot is deterministic (very likely not: the guest's clock is read from the host), `save_state_stream` for larger machines, memory use of the tab, phones.
