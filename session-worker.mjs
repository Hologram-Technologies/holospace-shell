// What the worker of an app that keeps a session imports (hologram.mjs, sessionEngine): the package's
// reader, to open the session from the holo, and capMemory, to hold every module it compiles to the
// holospace's memory limit. bundle.mjs makes this one file, session-worker.bundle.mjs, which a site that
// carries the library carries beside it (library.json lists it).
export { capMemory } from "./hologram.mjs";
export { loadArchive } from "./vendor/prism-code/src/index.mjs";
