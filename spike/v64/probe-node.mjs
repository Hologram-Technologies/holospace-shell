// Node probe: does the machine load at all with these options? Prints v86's own log.
import { readFileSync } from "node:fs";
const { V86 } = await import("./cache/build/libv86.mjs");
const buf = (p) => { const b = readFileSync("./cache/" + p); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const t = performance.now();
const e = new V86({
  wasm_path: new URL("./cache/build/v86.wasm", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1"),
  cpu_type: "x86_64", memory_size: 512 << 20, graphics_adapter: process.env.GFX ?? "bochs_vga", acpi: true,
  bios: { buffer: buf("bios/seabios.bin") }, vga_bios: { buffer: buf("bios/vgabios.bin") },
  bzimage: { buffer: buf("alpine/vmlinuz-virt") }, initrd: { buffer: buf("alpine/initramfs-virt") }, cdrom: { buffer: buf("alpine/alpine-virt-3.24.0-x86_64.iso") },
  cmdline: "console=ttyS0 modules=loop,squashfs,sd-mod,usb-storage",
  disable_keyboard: true, disable_mouse: true, disable_speaker: true, autostart: true, log_level: Number(process.env.LOG ?? 0),
});
e.add_listener("emulator-loaded", () => console.log("loaded", Math.round(performance.now() - t)));
e.add_listener("emulator-started", () => console.log("started", Math.round(performance.now() - t)));
let out = "";
e.add_listener("serial0-output-byte", (b) => { out += String.fromCharCode(b); if (out.endsWith("login: ")) { console.log("login prompt", Math.round(performance.now() - t)); process.exit(0); } });
setTimeout(() => { console.log("TIMEOUT; serial tail:", JSON.stringify(out.slice(-800))); process.exit(1); }, Number(process.env.SECS ?? 60) * 1000);
