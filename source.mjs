// An app's source, for the IDE, from the repository its holo is published from.
//
// A holo built before sources travelled inside it carries none, and most publishers put no model/ beside
// it. A holo published on GitHub Pages names its repository by its address: https://OWNER.github.io/NAME/
// is github.com/OWNER/NAME (https://OWNER.github.io/ is OWNER/OWNER.github.io). A holo a registry mirrors
// (<registry>/holo/<hex>.holo) is looked up in that registry's index, by its SHA-256, for the repository the
// index names. The source is taken at the commit Pages last deployed, else at the default branch.
//
// What is read is shown as source, not trusted as the app: the IDE proves the model again before it
// builds anything from it, and the app that runs is still the holo the holospace verified.

const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";
// What the IDE edits: the model, its manifests, its lock (LexLean checks nothing without it) and its notes. Nothing built, nothing vendored.
const KEPT = /(\.lex\.tex|\.toml|\.md|\.json|(^|\/)lexlean\.lock)$/;
const SKIPPED = /(^|\/)(node_modules|target|\.prism|\.git|vendor|site|dist)(\/|$)/;
// The model's own limit (lexlean.toml's max_total_source_bytes) where it names one, never above 64 MiB.
const MAXIMUM = { files: 2000, bytes: 32 * 1024 * 1024, ceiling: 64 * 1024 * 1024 };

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

/** A holo a registry serves: the registry's base, from <base>/holo/<64 hex>.holo, or null. */
export function registryOf(holoUrl) {
  let url;
  try { url = new URL(holoUrl); } catch { return null; }
  const at = /^(.*\/)holo\/[0-9a-f]{64}\.holo$/.exec(url.pathname);
  return url.protocol === "https:" && at ? `${url.origin}${at[1]}` : null;
}

/** github.com/OWNER/REPO as { owner, repo }, or null. */
export function githubOf(repository) {
  const found = /^https:\/\/github\.com\/([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(repository ?? ""));
  return found ? { owner: found[1], repo: found[2] } : null;
}

/** The entry a registry's index has for the holo with this SHA-256 (or at this address), or null. */
export async function registeredApp(base, { sha256 = null, url }, get = globalThis.fetch.bind(globalThis)) {
  const pointer = await (await get(`${base}index/current.json`, { cache: "no-cache" })).json();
  if (!/^[0-9a-f]{64}$/.test(pointer?.sha256 ?? "")) return null;
  const index = await (await get(`${base}index/${pointer.sha256}.json`)).json();
  return (index?.apps ?? []).find((entry) => (sha256 && entry?.holo?.sha256 === sha256) || entry?.holo?.url === url) ?? null;
}

/** The repository a registry's index names for the holo, or null. */
export async function registeredRepository(base, holo, get) {
  return githubOf((await registeredApp(base, holo, get))?.repository);
}

/** The folder of the tree the app is built from: the one with prism.toml, else app/, else the first with lexlean.toml. */
export function folderOf(paths) {
  const folders = paths.filter((p) => p.endsWith("lexlean.toml") && !SKIPPED.test(p)).map((p) => p.slice(0, -"lexlean.toml".length));
  if (folders.length === 0) return null;
  return folders.find((f) => paths.includes(`${f}prism.toml`)) ?? folders.find((f) => f === "app/") ?? folders.sort((a, b) => a.length - b.length)[0];
}

/** lexlean.toml's source_roots, as folder paths with no slashes at either end; [] where it names none. */
export function rootsOf(manifest) {
  const list = /^\s*source_roots\s*=\s*\[([^\]]*)\]/m.exec(String(manifest ?? ""))?.[1] ?? "";
  return [...list.matchAll(/"([^"]+)"/g)].map((m) => m[1].replace(/^\.?\/+|\/+$/g, "")).filter((r) => r && !r.split("/").includes(".."));
}

/** The folders of lexicons the model reads from its own tree ([[lexicon_source]] of kind "path"): checked with it. */
export function lexiconsOf(manifest) {
  return String(manifest ?? "").split(/^\s*\[\[lexicon_source\]\]/m).slice(1)
    .map((block) => block.split(/^\s*\[/m)[0])
    .filter((block) => /^\s*kind\s*=\s*"path"/m.test(block))
    .map((block) => /^\s*path\s*=\s*"([^"]+)"/m.exec(block)?.[1]?.replace(/^\.?\/+|\/+$/g, ""))
    .filter((path) => path && !path.split("/").includes(".."));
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
export async function sourceOf(holoUrl, { sha256 = null, fetch: get = globalThis.fetch.bind(globalThis) } = {}) {
  const registry = registryOf(holoUrl);
  const repository = registry ? await registeredRepository(registry, { sha256, url: holoUrl }, get).catch(() => null) : repositoryOf(holoUrl);
  if (!repository) throw new Error(registry ? "the registry names no GitHub repository for it" : "its holo is not published from a GitHub repository");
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
  // A folder below the app's with a manifest of its own is another project (a fixture, a spec): not the app's.
  const nested = paths.filter((p) => /(^|\/)(lexlean|prism)\.toml$/.test(p)).map((p) => p.replace(/[^/]*$/, "")).filter((f) => f.startsWith(folder) && f !== folder);
  const at = commit;
  const raw = (path) => `${RAW}/${owner}/${repo}/${at}/${path.split("/").map(encodeURIComponent).join("/")}`;
  // The model is what lexlean.toml's source_roots name, beside the folder's own top-level files.
  const manifest = await get(raw(`${folder}lexlean.toml`)).then((r) => (r.ok ? r.text() : "")).catch(() => "");
  const roots = [...rootsOf(manifest), ...lexiconsOf(manifest)].map((root) => `${folder}${root}/`);
  const declared = Number(/^\s*max_total_source_bytes\s*=\s*(\d+)/m.exec(manifest)?.[1] ?? 0);
  const limit = declared > 0 ? Math.min(declared, MAXIMUM.ceiling) : MAXIMUM.bytes;
  const inScope = (p) => (roots.length === 0 ? p.startsWith(folder) : !p.slice(folder.length).includes("/") || roots.some((root) => p.startsWith(root)));
  const wanted = paths.filter((p) => p.startsWith(folder) && inScope(p) && KEPT.test(p) && !SKIPPED.test(p.slice(folder.length)) && !nested.some((f) => p.startsWith(f))).slice(0, MAXIMUM.files);
  const files = new Map();
  let bytes = 0;
  const queue = [...wanted];
  const work = async () => {
    for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
      const response = await get(raw(path));
      if (!response.ok) throw new Error(`${path} answered ${response.status}`);
      const data = new Uint8Array(await response.arrayBuffer());
      bytes += data.length;
      if (bytes > limit) throw new Error(`the model is larger than ${limit} bytes`);
      files.set(path.slice(folder.length), data);
    }
  };
  await Promise.all(Array.from({ length: 6 }, work));
  const entry = entryOf(files);
  if (entry === null) throw new Error(`github.com/${owner}/${repo} has no .lex.tex model`);
  return { files, entry, repository: `https://github.com/${owner}/${repo}`, commit: at };
}
