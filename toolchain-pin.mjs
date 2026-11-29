// The toolchain the Prism shell's init, check, build and verify run: prism-code's own release, the bytes
// `npx prism-code@<prismCode>` runs, as npm publishes it. toolchain/listing.json names every file the shell takes from
// that release (prism-code's modules, the evaluator guest, the canonical template and starter page init writes,
// LexLean) by its BLAKE3 label, and the release by the integrity npm states for its tarball; `label` is the label of
// the listing itself. toolchain/pin.mjs writes the listing and this pin, and `node toolchain/pin.mjs --check` says
// when npm has a newer release.
//
// Files are fetched by label from the IDE's κ folder (`source` + `store`, as ide.json names it), or, for the few it
// does not serve, from toolchain/kappa/ beside the shell. Where a file comes from changes nothing: each is held to the
// label the listing gives it. Lean's kernel is not taken from the release: the shell proves with its own
// (lean-kernel/, reprove.mjs), the same kernel prism-code pins.
export const TOOLCHAIN = Object.freeze({
  label: "blake3:5cd7e66f9b03f3e9b0edb1f3fc381ec3d807c1cbc88d6a8dbee6acda9014535e",
  prismCode: "0.11.8",
  listing: "toolchain/listing.json",
  kept: "toolchain/kappa/",
  source: "https://uor-foundation.github.io/prismpm/",
  store: "kappa/",
});
