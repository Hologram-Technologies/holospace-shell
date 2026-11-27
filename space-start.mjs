// space.html's script: the page as one module (bundle.mjs). A checkout that has not built it runs space.mjs and its
// imports as they are. A file, not inline: the page's policy runs no inline script.
import("./space.bundle.mjs").catch((error) => (error instanceof TypeError && /module|fetch/i.test(error.message) ? import("./space.mjs") : Promise.reject(error)));
