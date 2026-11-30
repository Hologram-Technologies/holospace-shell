// A reload asked with the network gone, for the browser tests.
//
// The tests' server refuses every connection once it is "down" (it destroys the socket). The service worker's
// fetches then fail and it answers from what it holds. Playwright's WebKit on Linux sometimes ends such a reload
// itself: first "WebKit encountered an internal error", and then, asked again, "Connection terminated unexpectedly",
// its network library's own word for a connection cut short (CI, on main and on branches that change no shipped
// code; never Chromium or Firefox, and not WebKit on Windows, where the same reload is answered by the worker).
//
// Telling the browser itself that there is no network (context.setOffline) is not used: under it this WebKit fails
// every way of loading the page again with the internal error, before the worker is asked, though the worker is
// active and holds the page whole (tried on Windows, 2026-11-29: reload, location.reload, goto, location.href).
//
// A reload the engine ends is asked again, three times at most, each said in the test's output. A shell that does
// not open with no network fails every one of them, so the test still fails; what it holds after the reload is its
// own to assert, unchanged. When it fails for good and `up` is given (it brings the server back), the worker's state
// is read from a fresh page and printed, so a failure says whether the worker was active and held the page. Why
// Linux WebKit ends the reload is not known yet; that line is how it will be found.
const ENGINE = /WebKit encountered an internal error|Connection terminated unexpectedly/;

async function workerState(page, up) {
  try {
    const failed = page.url();
    await up();
    const fresh = await page.context().newPage();
    await fresh.goto(new URL("./", failed).href);
    const state = await fresh.evaluate(async (address) => {
      const registrations = await navigator.serviceWorker.getRegistrations();
      const held = [];
      for (const name of await caches.keys()) {
        const cache = await caches.open(name);
        held.push({ name, whole: Boolean(await cache.match("./__whole")), page: Boolean(await cache.match(address, { ignoreSearch: true })), entries: (await cache.keys()).length });
      }
      return { controlled: navigator.serviceWorker.controller !== null, registrations: registrations.map((r) => ({ active: r.active?.state ?? null, waiting: r.waiting?.state ?? null, installing: r.installing?.state ?? null })), held };
    }, failed.split("#")[0]);
    await fresh.close();
    return JSON.stringify(state);
  } catch (error) { return `not read: ${String(error?.message ?? error).split(String.fromCharCode(10))[0]}`; }
}

// How the network is taken away. The tests' server used only to cut each connection it was given (socket.destroy):
// a connection made and then dropped mid-request. Playwright's WebKit on Linux does not survive that: its network
// process ends, and with it everything the browser held for the site (seen in CI, 2026-11-30: after such a reload a
// fresh page found no worker and no caches at all, which nothing in a page can do). No network is, to a browser, a
// connection that cannot be made. So the server stops listening and closes the connections it has open: every
// request from then on is refused at once, as with no network, and nothing is dropped half way.
const ports = new WeakMap();
export async function refuse(server) {
  if (!server.listening) return;
  ports.set(server, server.address());
  await new Promise((done) => { server.close(() => done()); server.closeAllConnections(); });
}
/** The server listens again where it did. Does nothing to one that was never stopped. */
export async function restore(server) {
  const at = ports.get(server);
  if (server.listening || !at) return;
  await new Promise((done, failed) => { server.once("error", failed); server.listen(at.port, at.address, () => { server.off("error", failed); done(); }); });
}

export async function reloadOffline(page, name, { up = null, server = null } = {}) {
  // Only for WebKit, the engine that ends on a cut connection: Firefox, given a refused one, did not draw the app's
  // View in the offline test (tried 2026-11-30, three of three), and it and Chromium pass with the cut one.
  if (server && name === "webkit") { await refuse(server); const was = up; up = async () => { await restore(server); was?.(); }; }
  for (let again = 0; ; again += 1) {
    try { return await page.reload(); } catch (error) {
      const first = String(error?.message).split(String.fromCharCode(10))[0];
      if (name === "webkit" && again < 3 && ENGINE.test(first)) {
        console.log(`# ${name}: a reload with no network ended in the engine (${again + 1}: ${first}); asked again`);
        await new Promise((wait) => setTimeout(wait, 500 * (again + 1)));
        continue;
      }
      if (up) console.log(`# ${name}: the reload with no network failed (${first}); the worker then held: ${await workerState(page, up)}`);
      throw error;
    }
  }
}
