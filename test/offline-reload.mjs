// A reload asked with the network gone, for the browser tests.
//
// Playwright's WebKit on Linux sometimes ends such a reload with "WebKit encountered an internal error" before the
// service worker is asked (in CI's runs on main and on branches that change no shipped code; never Chromium or
// Firefox). That is the navigation failing in the engine, not an answer from this shell, so the reload is asked
// again, twice at most, still with no network, and each time is said in the test's output. What a test holds after
// the reload is its own to assert, unchanged.
export async function reloadOffline(page, name, t) {
  for (let again = 0; ; again += 1) {
    try { return await page.reload(); } catch (error) {
      if (name !== "webkit" || again === 2 || !/WebKit encountered an internal error/.test(String(error?.message))) throw error;
      t?.diagnostic?.(`${name}: a reload with no network ended in WebKit's internal error (${again + 1}); asked again`);
      console.log(`# ${name}: a reload with no network ended in WebKit's internal error (${again + 1}); asked again`);
    }
  }
}
