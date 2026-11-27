# Vendored prism-code

`src/` holds files copied byte for byte from `src/` of prism-code at UOR-Foundation/prismpm commit cfdfac22 (main after #853, the proof record; its package.json still says 0.11.0): `index.mjs`, `blake3.mjs`, `browser.mjs` and every file they import that a browser build keeps (the package's own `browser` map leaves out `node.mjs`, `images-namespace.mjs`, `check.mjs` and `attest.mjs`). Nothing here is rebuilt or edited.
`LICENSE` is that package's licence (MIT, UOR Foundation).
`../../fixtures/Calculator.holo` is the package's own sample app.

0.10.5 is the first release whose reader checks a holo v6's members by BLAKE3 (UOR-Foundation/prismpm#798), so a v6 verifies. Its `blake3.mjs` is the faster one (#781), with the same exports and digests as before.

Why not from npm this time: the IDE's site builds with prismpm main, so its holos carry the proof record (#853) and the 0.11.0 reader refuses them (archive.bounds). This copy is taken from the source tree at that commit (`git archive cfdfac22 sdk/npm/prism-code`), by vendor.mjs, unchanged. Re-vendor from npm when a release carries #853.
`../../fixtures/template.proof.holo` is that site's template app, `blake3:e775ec187a948708664edf88202264b014ff747bf42d6c53dc003a225910c595`, 179043 bytes.

Since prismpm main 877bb454: journey/proof-record.mjs (reprove), journey/prove-core.mjs (openKernelFrom) and journey/model-kernel-pins.mjs (MODEL_KERNEL_FILES) are vendored as further entries, with what they import, unchanged. The rest of src/ is byte for byte as at cfdfac22. `../../lean-kernel/` holds the three files MODEL_KERNEL_FILES names, copied from prismpm at 67ba3a17 (the commit it names); a test holds each to its pin.

Since prismpm main after the holo-links and shared-proofs change (UOR-Foundation/prismpm#906, merged to main as 2ecd2cd3): journey/prove-core.mjs and journey/proof-record.mjs are copied again, and journey/proof-cache.mjs is added, each unchanged. prove-core.mjs now imports vendor/kernel-path/lower.mjs (already here, byte for byte the same) and proof-cache.mjs (which imports blake3.mjs alone). With them a re-proof takes `proofs`, a model's proofs by its key, and Lean's kernel judges those instead of finding them again (stores.mjs, reprove.mjs).

One local change, awaiting upstream (`upstream/prism-code-hash-once.patch`, against `sdk/npm/prism-code`): the reader hashes each byte once. A holo v6's seal and its whole-file label are taken in one BLAKE3 pass (`blake3Extended`, `layout`'s `label`); each object is labelled once, not once per check; `readObjects` does not check a seal twice; `loadArchive` takes a parse already made; and `parseArchiveAsync` hashes the snapshot by WebCrypto beside the rest of the parse. Every check is the same check on the same bytes. `src/` is otherwise byte for byte as above.
