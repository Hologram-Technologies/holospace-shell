// A reload asked with the network gone, for the browser tests.
//
// Playwright's WebKit on Linux sometimes ends such a reload in the engine, before this shell's service worker is asked:
// first with "WebKit encountered an internal error", and then, asked again at once, with "Connection terminated
// unexpectedly", the navigation having gone to the network past a worker that was not there to take it (CI, on main
// and on branches that change no shipped code; never Chromium or Firefox). Neither is an answer from this shell. So
// the reload is asked again, three times at most, each after a moment for the worker to be started again, still with
// no network, and each time is said in the test's output. A shell that does not open with no network fails every
// one of them, so the test still fails; what it holds after the reload is its own to assert, unchanged.
const ENGINE = /WebKit encountered an internal error|Connection terminated unexpectedly/;
export async function reloadOffline(page, name) {
  for (let again = 0; ; again += 1) {
    try { return await page.reload(); } catch (error) {
      if (name !== "webkit" || again === 3 || !ENGINE.test(String(error?.message))) throw error;
      console.log(`# ${name}: a reload with no network ended in the engine (${again + 1}: ${String(error.message).split(String.fromCharCode(10))[0]}); asked again`);
      await new Promise((wait) => setTimeout(wait, 500 * (again + 1)));
    }
  }
}
