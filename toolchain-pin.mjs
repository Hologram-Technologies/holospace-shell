// The toolchain the Prism shell's `check` and `build` run: prism-code's own build, LexLean and the evaluator guest, as
// Prism IDE publishes them. It is the IDE this release pins (ide.json, the same label): the listing of the IDE's
// published files, each with its BLAKE3 label, is held to `label`, and every file taken from it to the label the
// listing gives it. So `build` here makes the bytes the pinned IDE makes, and nothing is taken on the site's word.
// Lean's kernel is not taken from the listing: the build is proved with the shell's own (lean-kernel/, reprove.mjs).
//
// This pin is the shell's own, apart from ide.json, so a link that names another IDE never names the toolchain the
// shell runs: a test holds the two to the same label, and moving one without the other is a choice made here.
export const TOOLCHAIN = Object.freeze({
  // The listing (offline.json) of Prism IDE at UOR-Foundation/prismpm commit 35fb54ca, as ide.json pins it.
  label: "blake3:31c3d0f7f6ed878d592160e336cfd36401c196a1ba53772672239b7c372486c0",
  source: "https://uor-foundation.github.io/prismpm/",
  // The folder of the source that serves every file at the 64 hex of its own label: nothing is fetched by path.
  store: "kappa/",
  commit: "35fb54cadd7a73a52fd840b265c156a8d6b2364f",
  // prism-code as the IDE carries it, and the modules a job imports; what they import is taken with them.
  root: "edit/prism-code/",
  entries: Object.freeze(["journey/build-core.mjs", "journey/toolchain.mjs", "journey/prove-core.mjs", "journey/lexlean-core.mjs", "journey/model-guest.mjs"]),
  // LexLean's front end (wasm32-wasip1, served gzipped) and the label of its decoded module, which is the one
  // prism-code pins (src/journey/lexlean-wasm.mjs LEXLEAN_WASM.kappa) and the IDE's pin.json names.
  lexlean: Object.freeze({ file: "edit/lexlean.wasm.gz", pin: "edit/pin.json", kappa: "blake3:4f302c18e02a46b0d015c57bd389a0754b301ec876aa7a637f786c4562274ecb", encoding: "gzip" }),
  // The evaluator guest every holo of a text application runs; model-guest.mjs admits it by its own pin.
  evaluator: "edit/prism-code/journey/guest/evaluator.wasm",
});
