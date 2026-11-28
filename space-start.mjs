// space.html's script: the page as one module (bundle.mjs). A checkout that has not built it runs space.mjs and its
// imports as they are. A file, not inline: the page's policy runs no inline script.
// The kernel's pin and the Holospace kernel's holo start on their way at the page's first script, before the page's own
// module, which is the largest thing it loads and needs neither to arrive. space.mjs takes them from here
// (holospaceAhead); nothing is trusted for where it came from: the bytes are held to the pin as always.
const ahead = new Map();
const early = (path) => {
  const url = new URL(path, location.href).href;
  if (!ahead.has(url)) ahead.set(url, fetch(url).then((response) => (response.ok ? response.arrayBuffer() : null)).catch(() => null));
  return ahead.get(url);
};
early("./kernels/kernel.json").then((bytes) => {
  try { const pin = bytes && JSON.parse(new TextDecoder().decode(bytes)); if (typeof pin?.holo === "string") early(`./${pin.holo}`); } catch { /* space.mjs reads it again */ }
});
globalThis.holospaceAhead = (url) => ahead.get(url) ?? null;
import("./space.bundle.mjs").catch((error) => (error instanceof TypeError && /module|fetch/i.test(error.message) ? import("./space.mjs") : Promise.reject(error)));
