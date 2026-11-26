// An app's source, for the IDE, from the repository its holo is published from.
//
// A holo built before sources travelled inside it carries none, and most publishers put no model/ beside
// it. A holo published on GitHub Pages names its repository by its address: https://OWNER.github.io/NAME/
// is github.com/OWNER/NAME (https://OWNER.github.io/ is OWNER/OWNER.github.io). The source is taken at
// the commit Pages last deployed, the build that published the holo, else at the default branch.
//
// What is read is shown as source, not trusted as the app: the IDE proves the model again before it
// builds anything from it, and the app that runs is still the holo the holospace verified.

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
// What the IDE edits: the model, its manifests and its notes. Nothing built, nothing vendored.
const KEPT = /(\.lex\.tex|\.toml|\.md|\.json)$/;
const SKIPPED = /(^|\/)(node_modules|target|\.prism|\.git|vendor|site|dist)(\/|$)/;
const MAXIMUM = { files: 1000, bytes: 32 * 1024 * 1024 };

/** The GitHub repository a holo's address names, or null for an address that is not on GitHub Pages. */
export function repositoryOf(holoUrl) {
  let url;
  try { url = new URL(holoUrl); } catch { return null; }
  const host = /^([a-z0-9](?:[a-z0-9-]{0,38}))\.github\.io$/i.exec(url.hostname);
  if (url.protocol !== "https:" || !host) return null;
  const owner = host[1];
  const first = url.pathname.split("/").filter(Boolean)[0];
  // A holo at the site's root, or a path with no folder, is the owner's own site repository.
  const repo = first && url.pathname.split("/").filter(Boolean).length > 1 ? first : `${owner}.github.io`;
  return /^[\w.-]+$/.test(repo) ? { owner, repo } : null;
}

/** The folder of the tree the app is built from: the one with prism.toml, else app/, else the first with lexlean.toml. */
export function folderOf(paths) {
  const folders = paths.filter((p) => p.endsWith("lexlean.toml") && !SKIPPED.test(p)).map((p) => p.slice(0, -"lexlean.toml".length));
  if (folders.length === 0) return null;
  return folders.find((f) => paths.includes(`${f}prism.toml`)) ?? folders.find((f) => f === "app/") ?? folders.sort((a, b) => a.length - b.length)[0];
}

/** The file the IDE opens first: lexlean.toml's first entrypoint, else the model named application, else the first. */
export function entryOf(files) {
  const text = (path) => new TextDecoder().decode(files.get(path) ?? new Uint8Array());
  const named = /entrypoints\s*=\s*\[\s*"([^"]+)"/.exec(text("lexlean.toml"))?.[1];
  if (named && files.has(named)) return named;
  const models = [...files.keys()].filter((p) => p.endsWith(".lex.tex")).sort();
  return models.find((p) => /name:\s*application/.test(text(p))) ?? models[0] ?? null;
}

/**
 * Read an app's source from its repository: { files: Map(path → bytes), entry, repository, commit }, paths
 * relative to the app's folder. Refuses (throws) where there is no repository to read or no model in it.
 */
export async function sourceOf(holoUrl, { fetch: get = globalThis.fetch.bind(globalThis) } = {}) {
  const repository = repositoryOf(holoUrl);
  if (!repository) throw new Error("its holo is not published from a GitHub repository");
  const { owner, repo } = repository;
  const json = async (url) => {
    const response = await get(url, { headers: { accept: "application/vnd.github+json" } });
    if (!response.ok) throw new Error(`${url.replace(API, "GitHub")} answered ${response.status}`);
    return response.json();
  };
  // The commit Pages last deployed; a repository that publishes another way is read at its default branch.
  const deployed = await json(`${API}/repos/${owner}/${repo}/deployments?environment=github-pages&per_page=1`).catch(() => []);
  const commit = /^[0-9a-f]{40}$/.test(deployed?.[0]?.sha ?? "") ? deployed[0].sha : "HEAD";
  const tree = await json(`${API}/repos/${owner}/${repo}/git/trees/${commit}?recursive=1`);
  const paths = (tree.tree ?? []).filter((entry) => entry.type === "blob").map((entry) => entry.path);
  const folder = folderOf(paths);
  if (folder === null) throw new Error(`github.com/${owner}/${repo} has no Prism model (no lexlean.toml)`);
  const wanted = paths.filter((p) => p.startsWith(folder) && KEPT.test(p) && !SKIPPED.test(p.slice(folder.length))).slice(0, MAXIMUM.files);
  const at = commit;
  const files = new Map();
  let bytes = 0;
  const queue = [...wanted];
  const work = async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const response = await get(`${RAW}/${owner}/${repo}/${at}/${path.split("/").map(encodeURIComponent).join("/")}`);
      if (!response.ok) throw new Error(`${path} answered ${response.status}`);
      const data = new Uint8Array(await response.arrayBuffer());
      bytes += data.length;
      if (bytes > MAXIMUM.bytes) throw new Error(`the model is larger than ${MAXIMUM.bytes} bytes`);
      files.set(path.slice(folder.length), data);
    }
  };
  await Promise.all(Array.from({ length: 6 }, work));
  const entry = entryOf(files);
  if (entry === null) throw new Error(`github.com/${owner}/${repo} has no .lex.tex model`);
  return { files, entry, repository: `https://github.com/${owner}/${repo}`, commit: at };
}
