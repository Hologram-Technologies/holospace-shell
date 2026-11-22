# Vendored prism-code

`src/` holds files copied byte for byte from `src/` of the published `prism-code@0.10.4` npm package: `index.mjs`, `blake3.mjs`, `browser.mjs` and every file they import that a browser build keeps (the package's own `browser` map leaves out `node.mjs`, `images-namespace.mjs`, `check.mjs` and `attest.mjs`). Nothing here is rebuilt or edited.
`LICENSE` is that package's licence (MIT, UOR Foundation).
`../../fixtures/Calculator.holo` is the package's own sample app.

0.10.4 is the first release whose reader opens holo v6, and its `blake3.mjs` is the faster one (UOR-Foundation/prismpm#781), with the same exports and digests as before.
