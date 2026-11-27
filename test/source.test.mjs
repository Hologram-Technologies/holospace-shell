import { test } from "node:test";
import assert from "node:assert/strict";
import { entryOf, folderOf, githubOf, lexiconsOf, registryOf, repositoryOf, rootsOf, sourceOf } from "../source.mjs";

test("a holo on GitHub Pages names its repository; any other address names none", () => {
  assert.deepEqual(repositoryOf("https://humuhumu33.github.io/prism-legal-chess/app.holo"), { owner: "humuhumu33", repo: "prism-legal-chess" });
  assert.deepEqual(repositoryOf("https://alice.github.io/app.holo"), { owner: "alice", repo: "alice.github.io" });
  assert.equal(repositoryOf("https://example.com/x/app.holo"), null);
  assert.equal(repositoryOf("http://alice.github.io/x/app.holo"), null);
  assert.equal(repositoryOf("not a url"), null);
});

test("the app's folder is the one with prism.toml, else app/", () => {
  assert.equal(folderOf(["app/lexlean.toml", "prism/lexlean.toml", "prism/prism.toml"]), "prism/");
  assert.equal(folderOf(["app/lexlean.toml", "other/lexlean.toml"]), "app/");
  assert.equal(folderOf(["lexlean.toml"]), "");
  assert.equal(folderOf(["node_modules/x/lexlean.toml", "README.md"]), null);
});

test("the entry is lexlean.toml's entrypoint, else the application model", () => {
  const e = (o) => new Map(Object.entries(o).map(([k, v]) => [k, new TextEncoder().encode(v)]));
  assert.equal(entryOf(e({ "lexlean.toml": 'entrypoints = ["src/B.lex.tex"]', "src/A.lex.tex": "", "src/B.lex.tex": "" })), "src/B.lex.tex");
  assert.equal(entryOf(e({ "src/A.lex.tex": "", "src/B.lex.tex": "name: application" })), "src/B.lex.tex");
  assert.equal(entryOf(e({ "README.md": "" })), null);
});

test("the source is read at the commit Pages deployed, relative to the app's folder", async () => {
  const sha = "a".repeat(40);
  const asked = [];
  const fetch = async (url) => {
    asked.push(url);
    if (url.includes("/deployments")) return Response.json([{ sha }]);
    if (url.includes("/git/trees/")) return Response.json({ tree: [{ type: "blob", path: "app/lexlean.toml" }, { type: "blob", path: "app/src/Chess.lex.tex" }, { type: "blob", path: "app/site/x.js" }, { type: "blob", path: "README.md" }] });
    if (url.endsWith("lexlean.toml")) return new Response('entrypoints = ["src/Chess.lex.tex"]');
    if (url.endsWith("Chess.lex.tex")) return new Response("\\begin{lexlean}");
    return new Response("", { status: 404 });
  };
  const found = await sourceOf("https://o.github.io/r/app.holo", { fetch });
  assert.deepEqual([...found.files.keys()].sort(), ["lexlean.toml", "src/Chess.lex.tex"]);
  assert.equal(found.entry, "src/Chess.lex.tex");
  assert.equal(found.commit, sha);
  assert.ok(asked.some((u) => u === `https://raw.githubusercontent.com/o/r/${sha}/app/src/Chess.lex.tex`));
});

test("a repository with no model, or none at all, is refused", async () => {
  const empty = async (url) => (url.includes("/git/trees/") ? Response.json({ tree: [{ type: "blob", path: "README.md" }] }) : Response.json([]));
  await assert.rejects(sourceOf("https://o.github.io/r/app.holo", { fetch: empty }), /no Prism model/);
  const gone = async () => new Response("", { status: 404 });
  await assert.rejects(sourceOf("https://o.github.io/r/app.holo", { fetch: gone }), /answered 404/);
  await assert.rejects(sourceOf("https://example.com/app.holo"), /not published from a GitHub repository/);
});

test("a registry's mirror is looked up by SHA-256 in that registry's index", async () => {
  const base = "https://reg.github.io/prism-registry/";
  const url = `${base}holo/${"b".repeat(64)}.holo`;
  assert.equal(registryOf(url), base);
  assert.equal(registryOf("https://o.github.io/r/app.holo"), null);
  assert.deepEqual(githubOf("https://github.com/Alice/my.app"), { owner: "Alice", repo: "my.app" });
  const fetch = async (u) => {
    if (u === `${base}index/current.json`) return Response.json({ sha256: "c".repeat(64) });
    if (u === `${base}index/${"c".repeat(64)}.json`) return Response.json({ apps: [{ repository: "https://github.com/alice/chess", holo: { sha256: "d".repeat(64), url } }] });
    if (u.includes("/deployments")) return Response.json([]);
    if (u.includes("/repos/alice/chess/git/trees/HEAD")) return Response.json({ tree: [{ type: "blob", path: "lexlean.toml" }, { type: "blob", path: "src/A.lex.tex" }] });
    if (u.endsWith("/lexlean.toml")) return new Response("name = \"a\"");
    if (u.endsWith("/src/A.lex.tex")) return new Response("x");
    return new Response("", { status: 404 });
  };
  const found = await sourceOf(url, { sha256: "d".repeat(64), fetch });
  assert.equal(found.repository, "https://github.com/alice/chess");
  assert.deepEqual([...found.files.keys()].sort(), ["lexlean.toml", "src/A.lex.tex"]);
});

test("source_roots bound the model; nested projects and other folders are left out", async () => {
  assert.deepEqual(rootsOf('source_roots = ["src", "tests/lexlean"]'), ["src", "tests/lexlean"]);
  assert.deepEqual(rootsOf('name = "x"'), []);
  const tree = ["lexlean.toml", "README.md", "src/A.lex.tex", "tests/lexlean/B.lex.tex", "tests/fixtures/x/lexlean.toml", "tests/fixtures/x/C.lex.tex", "docs/old/lexlean.toml", "docs/old/D.lex.tex", "docs/E.lex.tex"];
  const fetch = async (u) => {
    if (u.includes("/deployments")) return Response.json([]);
    if (u.includes("/git/trees/")) return Response.json({ tree: tree.map((path) => ({ type: "blob", path })) });
    if (u.endsWith("/lexlean.toml")) return new Response('source_roots = ["src", "tests/lexlean"]');
    return new Response("x");
  };
  const found = await sourceOf("https://o.github.io/r/app.holo", { fetch });
  assert.deepEqual([...found.files.keys()].sort(), ["README.md", "lexlean.toml", "src/A.lex.tex", "tests/lexlean/B.lex.tex"]);
});

test("a model's own lexicons and its lock are read with it", async () => {
  const manifest = `source_roots = ["src"]
[[lexicon_source]]
package = "lexlean.std.nat"
kind = "builtin"
[[lexicon_source]]
package = "prism.arch"
kind = "path"
path = "language/prism.arch"
[limits]
max = 1`;
  assert.deepEqual(lexiconsOf(manifest), ["language/prism.arch"]);
  const tree = ["app/lexlean.toml", "app/lexlean.lock", "app/src/A.lex.tex", "app/language/prism.arch/entries/x.toml", "app/site/y.json"];
  const fetch = async (u) => {
    if (u.includes("/deployments")) return Response.json([]);
    if (u.includes("/git/trees/")) return Response.json({ tree: tree.map((path) => ({ type: "blob", path })) });
    if (u.endsWith("/lexlean.toml")) return new Response(manifest);
    return new Response("x");
  };
  const found = await sourceOf("https://o.github.io/r/app.holo", { fetch });
  assert.deepEqual([...found.files.keys()].sort(), ["language/prism.arch/entries/x.toml", "lexlean.lock", "lexlean.toml", "src/A.lex.tex"]);
});
