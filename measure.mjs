// Measures the shell against its Phase 2 latency budgets, on the published page, in each engine.
//   shell warm start   300 ms   a returning visit: navigation to the kernels open and ready
//   Prism app, cold   1000 ms   an app this browser has never held, fetched by name and verified
//   Prism app, warm    100 ms   the same app again, from this browser's store
// These are measurements, not tests: a few runs on one machine, reported as the median and the range.
// Usage: node measure.mjs [url]      BROWSERS=chromium,firefox,webkit  RUNS=5
import { execSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const moduleAt = process.env.PLAYWRIGHT_MODULE ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "playwright", "index.mjs");
const playwright = await import(pathToFileURL(moduleAt).href);
const url = process.argv[2] ?? "https://hologram-technologies.github.io/holospace-shell/";
const runs = Number(process.env.RUNS ?? 5);
const BUDGETS = { warmStart: 300, appCold: 1000, appWarm: 100 };

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const summary = (values) => ({ median: Math.round(median(values)), least: Math.round(Math.min(...values)), most: Math.round(Math.max(...values)) });
// From the start of navigation to the moment the page says the kernels are open, by the page's own clock.
const readyMs = (page) => page.evaluate(() => new Promise((resolve) => {
  const check = () => (window.holospace?.ready === true ? resolve(performance.now()) : setTimeout(check, 1));
  check();
}));
const openMs = async (page, source) => {
  await page.fill("#source", source);
  await page.evaluate(() => { window.holospace.opened = null; });
  await page.evaluate(() => document.getElementById("open").requestSubmit());
  await page.waitForFunction(() => window.holospace.opened !== null, null, { timeout: 120_000 });
  const opened = await page.evaluate(() => window.holospace.opened);
  if (opened.verdict !== "verified") throw new Error(`not verified: ${opened.error}`);
  return opened.ms;
};

const results = {};
for (const name of (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",")) {
  const browser = await playwright[name].launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    // The first visit installs the service worker and fills its cache; it is the cold start.
    const coldStarted = Date.now();
    await page.goto(url);
    await page.waitForFunction(() => window.holospace?.ready === true, null, { timeout: 120_000 });
    const coldStart = Date.now() - coldStarted;
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 60_000 }).catch(() => {});

    const warmStart = [];
    for (let i = 0; i < runs; i++) {
      await page.reload();
      warmStart.push(await readyMs(page));
    }

    // Apps from the registry, each one new to this browser the first time and held the second.
    await page.waitForFunction(() => document.getElementById("registry-load").disabled === false);
    await page.evaluate(() => document.getElementById("registry-load").click());
    await page.waitForFunction(() => window.holospace.registry, null, { timeout: 60_000 });
    const apps = (await page.evaluate(() => window.holospace.registry.apps)).slice(0, runs);
    const appCold = [];
    const appWarm = [];
    for (const app of apps) {
      appCold.push(await openMs(page, `sha256:${app.sha256} ${app.url}`));
      appWarm.push(await openMs(page, `sha256:${app.sha256} ${app.url}`));
    }
    results[name] = { version: browser.version(), coldStart, warmStart: summary(warmStart), appCold: summary(appCold), appWarm: summary(appWarm), apps: apps.length };
  } finally { await browser.close(); }
}

console.log(`# ${url}, ${runs} runs each, ${new Date().toISOString().slice(0, 10)}`);
console.log("| | Budget | " + Object.keys(results).map((name) => `${name} ${results[name].version}`).join(" | ") + " |");
console.log("|---|---|" + Object.keys(results).map(() => "---|").join(""));
const line = (label, budget, pick) => console.log(`| ${label} | ${budget} | ` + Object.values(results).map(pick).join(" | ") + " |");
const cell = (key) => (r) => `${r[key].median} ms (${r[key].least} to ${r[key].most})${r[key].median <= BUDGETS[key] ? "" : ", over"}`;
line("Shell, first visit", "none set", (r) => `${r.coldStart} ms`);
line("Shell, returning visit", `${BUDGETS.warmStart} ms`, cell("warmStart"));
line("Prism app, never held", `${BUDGETS.appCold} ms`, cell("appCold"));
line("Prism app, from the store", `${BUDGETS.appWarm} ms`, cell("appWarm"));
console.log(JSON.stringify(results));
