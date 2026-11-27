// The terminal: xterm.js and its fit addon, as the npm registry publishes them, pinned by the registry's integrity
// for each tarball and by the BLAKE3 label of each file taken from it. `node terminal/fetch-xterm.mjs` fetches and
// checks them into terminal/xterm/, which is not kept in the repository (bundle.mjs runs it); terminal.mjs checks
// each file against its label again before the page uses it. They are loaded only when a terminal is first opened:
// they are not in precache.json and not in any bundle a first visit loads.
export const XTERM = Object.freeze({
  licence: "MIT",
  packages: Object.freeze([
    Object.freeze({
      package: "@xterm/xterm",
      version: "6.0.0",
      tarball: "https://registry.npmjs.org/@xterm/xterm/-/xterm-6.0.0.tgz",
      integrity: "sha512-TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg==",
      files: Object.freeze({ "lib/xterm.mjs": "xterm.mjs", "css/xterm.css": "xterm.css", LICENSE: "LICENSE-xterm" }),
    }),
    Object.freeze({
      package: "@xterm/addon-fit",
      version: "0.11.0",
      tarball: "https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.11.0.tgz",
      integrity: "sha512-jYcgT6xtVYhnhgxh3QgYDnnNMYTcf8ElbxxFzX0IZo+vabQqSPAjC3c1wJrKB5E19VwQei89QCiZZP86DCPF7g==",
      files: Object.freeze({ "lib/addon-fit.mjs": "addon-fit.mjs", LICENSE: "LICENSE-addon-fit" }),
    }),
  ]),
  // Each file as it is kept in terminal/xterm/, by its BLAKE3 label and size.
  files: Object.freeze({
    "xterm.mjs": { blake3: "blake3:0fb91bbba715c823066298e81ad178f38eeb231c172415878c5fd069e91185c9", size: 344970 },
    "xterm.css": { blake3: "blake3:7245fbf91260b1188f1515513c7e0ba35cffdbed8caf88818c1c940571bcb191", size: 7112 },
    "addon-fit.mjs": { blake3: "blake3:4de844d5a3bccf0f2df49f92f9d921b29d614b1b6708ba46131f97b86b2bb0b7", size: 1967 },
    "LICENSE-xterm": { blake3: "blake3:622f83fda05e07ef1611bd0b90fe8cd8b181e486accb63816dd7a558a1967288", size: 1261 },
    "LICENSE-addon-fit": { blake3: "blake3:ea5a02d218423b9b19995f1ed19290a3e63a37a91ec07cc47b8a02e56b101642", size: 1103 },
  }),
});
