import { test } from "node:test";
import assert from "node:assert/strict";
import { entryOf, folderOf, repositoryOf, sourceOf } from "../source.mjs";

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
