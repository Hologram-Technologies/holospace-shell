// The Prism shell's `init`: what `npx prism-code@<version> init` writes, written into the holospace's workspace.
//
// prism-code's init (src/init-cli.mjs, src/journey/template.mjs, src/init.mjs) reads its files from disk, so it is not
// run here as it is: this is its rule, step for step, over the same bytes. The canonical template is the one the
// pinned release carries (templates/canonical/: index.json, whose label is the template's, and each file by its BLAKE3
// label), and the starter page its templates/view/; the toolchain admits each by label before anything is written.
// A test runs `npx prism-code@<version> init` and holds every file written here to the bytes it writes.
//
// Two things differ, both said when init runs: the Prism skill (.claude/skills/prism, .agents/skills/prism) is for an
// agent working on disk and is not written here, as with --no-skill; and prism.project's ID is 32 random bytes, as it
// is on every init.

export const PROJECT_FILE = "prism.project";
export const APP_FOLDER = "app";
const PAGE_FOLDER = "view";
const TEMPLATE_APP_NAME = "template";
const NAMED_FILES = Object.freeze(["app/lexlean.toml", "app/lakefile.toml", "app/lake-manifest.json", "app/prismpm.toml", "app/src/App.lex.tex"]);
const LOCK = "app/lexlean.lock";
const SKILL_FOLDERS = Object.freeze([".claude/skills/prism", ".agents/skills/prism"]);
const VALUE_OPTIONS = ["name"];
const FLAGS = ["force", "help", "no-skill"];

const enc = new TextEncoder();
const dec = new TextDecoder();
const initError = (code, message) => Object.assign(new Error(message), { code, init: true });

export const INIT_USAGE = `Usage: init [<dir>] [--name <name>] [--no-skill] [--force]

  <dir>               the project directory, created when absent; default the current directory
  --name <name>       the app's name, in prism.toml and its model; default the directory's name
  --no-skill          do not write the Prism skill into ${SKILL_FOLDERS.join(" and ")}
  --force             overwrite files that already exist

Every app starts from the canonical template, UOR-Foundation/template, which this package carries.
`;

/** init's arguments, as init-cli.mjs parses them: { positional, options } or { error }. */
export function parseInit(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (VALUE_OPTIONS.includes(key)) options[key] = eq > 0 ? a.slice(eq + 1) : argv[++i];
      else if (FLAGS.includes(key)) options[key] = true;
      else if (key === "template") return { error: "init no longer takes --template: every app starts from the one canonical template" };
      else if (key === "sdk-image") return { error: "init no longer takes --sdk-image: prism-code runs no SDK image; check, build and verify run in this process" };
      else return { error: `unknown option ${a}` };
    } else positional.push(a);
  }
  for (const key of VALUE_OPTIONS) if (Object.hasOwn(options, key) && (typeof options[key] !== "string" || options[key] === "")) return { error: `--${key} takes a value` };
  if (positional.length > 1) return { error: "init takes at most one directory" };
  return { positional, options };
}

/** A project name from a directory name (init.mjs nameFromDirectory). */
export function nameFromDirectory(directory) {
  const base = directory.split(/[\\/]/).filter(Boolean).pop() ?? "";
  const name = base.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "").slice(0, 63);
  return name || "app";
}

/** The forms of an app's name (journey/template.mjs appNames). */
export function appNames(name) {
  const upper = name.split("-").filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join("");
  return { name, module: `Prism${upper}`, crate: `prism-${name}` };
}

/** The app's prism.toml (init-cli.mjs templateManifest). */
export function templateManifest(name) {
  return [
    "[application]",
    `name = ${JSON.stringify(name)}`,
    'version = "0.1.0"',
    'description = "A Prism application, started from the canonical template."',
    "",
    "[model]",
    `source = "${APP_FOLDER}/src"`,
    `watch = ["${APP_FOLDER}/src/**/*.lex.tex", "${APP_FOLDER}/language/**/*.toml", "${APP_FOLDER}/lexlean.toml", "${APP_FOLDER}/view/**", "model/**/*.toml", "features/**/*.feature"]`,
    "",
    "# Deny by default: an empty set grants the holo nothing.",
    "[capabilities]",
    "",
  ].join("\n");
}

/** prism.project for `id` (journey/project-id.mjs projectFileText, then init-cli.mjs's version pin line). */
export function projectFileText(id, version) {
  return [
    "# The identity of this project to a holospace. `prism-code init` made it once, from 32 random bytes, and never",
    "# rewrites it. A holospace opened from this project is named by it, so it keeps its files and storage as the",
    "# model changes. A copy of this folder is the same project to a holospace: change the ID to make it another.",
    "# No build reads this file, so it is not part of the app and does not change the app's address.",
    `id = "${id}"`,
    "",
  ].join("\n") + `# The prism-code that made this project. An older prism-code started here runs this one instead.\nprism-code = "${version}"\n`;
}

const sha256Hex = async (bytes) => [...new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The template's files with its app named `name` (journey/template.mjs nameApp), the lock's hashes written again. */
export async function nameApp(files, name) {
  const from = appNames(TEMPLATE_APP_NAME);
  const to = appNames(name);
  const forms = [[from.crate, to.crate], [from.module, to.module], [JSON.stringify(from.name), JSON.stringify(to.name)]];
  const out = new Map(files);
  const found = new Set();
  for (const path of NAMED_FILES) {
    if (!out.has(path)) throw initError("template.altered", `the template has no ${path}, which names its app`);
    let text = dec.decode(out.get(path));
    for (const [old, now] of forms) {
      if (text.includes(old)) found.add(old);
      text = text.split(old).join(now);
    }
    out.set(path, enc.encode(text));
  }
  const missing = forms.map(([old]) => old).filter((old) => !found.has(old));
  if (missing.length > 0) throw initError("template.altered", `the template's app is not named ${missing.join(", ")} where its TEMPLATE-CONTRACT.md says: nothing was written`);
  if (!out.has(LOCK)) throw initError("template.altered", `the template has no ${LOCK}`);
  const digests = new Map();
  for (const path of out.keys()) if (path.startsWith("app/")) digests.set(path.slice(4), await sha256Hex(out.get(path)));
  let lock = dec.decode(out.get(LOCK));
  lock = lock.replace(/^project_config_sha256 = "[0-9a-f]{64}"$/m, () => `project_config_sha256 = "${digests.get("lexlean.toml")}"`);
  lock = lock.replace(/(\[\[workspace_file\]\]\npath = "([^"\n]+)"\nsha256 = ")[0-9a-f]{64}"/g, (all, head, file) => (digests.has(file) ? `${head}${digests.get(file)}"` : all));
  out.set(LOCK, enc.encode(lock));
  return out;
}

/** The lines init prints last (init.mjs nextSteps), in the shell's own spelling: its verbs are prism-code's. */
export function nextSteps(directory) {
  const step = (verb, what) => `  ${verb.padEnd(26)}${what}`;
  return [
    "Next:",
    `  cd ${/^[\w./\:-]+$/.test(directory) ? directory : JSON.stringify(directory)}`,
    step("check && build && run", "checks, proves and builds the app, then runs it in this holospace"),
    "",
    "The gates, each on its own, every step in this page:",
    step("check --json", "the model checks and every theorem is proved"),
    step("build --json", "check, then write the app"),
    step("verify --json", "judge what was built and replay every acceptance vector"),
    step("run --input <text>", "one request, answered and printed"),
    "",
    "To share it:",
    step("share", "the link that opens this build, verified, in any holospace"),
    "",
  ].join("\n");
}

/**
 * Run init in `workspace` (a file provider), in the folder `dir` ("" the workspace's root). `template` is
 * { index: { repository, commit, label, files }, object(label) -> bytes, page: Map(name -> bytes) }, every byte
 * already held to its label. `say(fd, text)` prints. Resolves the exit code: 0 written, 2 refused, 64 usage.
 */
export async function runInit(argv, { workspace, dir: cwd, resolvePath, template, version, say, random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) }) {
  const parsed = parseInit(argv);
  if (parsed.error) { say(2, `${parsed.error}\n\n${INIT_USAGE}`); return 64; }
  const { positional, options } = parsed;
  if (options.help) { say(1, INIT_USAGE); return 0; }
  const shown = positional[0] ?? ".";
  const directory = resolvePath(`/${cwd}`, shown);
  if (directory === null) { say(2, `init: ${shown} is not in the workspace\n`); return 2; }
  const at = (path) => (directory === "" ? path : `${directory}/${path}`);
  const where = `/${directory}`;
  const name = nameFromDirectory(options.name ?? directory);
  const stat = (path) => workspace.stat(path).catch(() => null);
  const read = (path) => workspace.readFile(path).catch(() => null);

  const identity = async () => {
    const held = await read(at(PROJECT_FILE));
    let what;
    if (held !== null) {
      const id = /^id = "([^"\n]*)"$/m.exec(dec.decode(held).replace(/\r\n/g, "\n"))?.[1];
      what = id && /^[0-9a-f]{64}$/.test(id) ? "the project ID, kept: it names this project's holospace, and no build reads it" : "states no project ID; left as it is";
    } else {
      const id = [...random(32)].map((b) => b.toString(16).padStart(2, "0")).join("");
      await workspace.writeFile(at(PROJECT_FILE), enc.encode(projectFileText(id, version)));
      what = "a new project ID: it names this project's holospace, and no build reads it";
    }
    say(1, `  ${PROJECT_FILE.padEnd(22)} ${what}\n`);
  };
  const skill = () => {
    if (options["no-skill"]) return;
    say(1, `  ${SKILL_FOLDERS.join(", ")}: not written here, as with --no-skill: the Prism skill is for an agent on disk (npx prism-code@${version} skill --out <dir>)\n`);
  };
  const lexTex = async (folder) => {
    const entries = await walkFiles(workspace, folder === "" ? "src" : `${folder}/src`);
    return entries.some((path) => path.endsWith(".lex.tex"));
  };

  // A folder that already holds a model keeps it.
  const held = (await lexTex(at(APP_FOLDER))) || (await lexTex(directory));
  if (held && !options.force) {
    say(1, `${name} in ${where}\n  a LexLean model is here already; left as it is\n`);
    await identity();
    skill();
    say(1, nextSteps(shown));
    return 0;
  }
  try {
    if ((await stat(at("prism.toml"))) && !options.force) throw initError("init.exists", `prism.toml already exists in ${where}; pass --force to overwrite`);
    const index = template.index;
    let files = new Map();
    for (const [path, label] of Object.entries(index.files)) files.set(path, await template.object(label));
    files = await nameApp(files, name);
    const same = async (path) => { const there = await read(at(path)); return there !== null && there.length === files.get(path).length && there.every((b, i) => b === files.get(path)[i]); };
    const clash = [];
    for (const path of files.keys()) if ((await stat(at(path))) && !(await same(path))) clash.push(path);
    if (clash.length > 0 && !options.force) throw initError("template.exists", `${clash.slice(0, 5).join(", ")}${clash.length > 5 ? ` and ${clash.length - 5} more` : ""} already exist in ${where} with other bytes; pass --force to overwrite`);
    let written = 0;
    let kept = 0;
    for (const [path, bytes] of files) {
      if (await same(path)) { kept += 1; continue; }
      await workspace.writeFile(at(path), bytes);
      written += 1;
    }
    await workspace.writeFile(at("prism.toml"), enc.encode(templateManifest(name)));
    let page = false;
    if (!(await stat(at(`${APP_FOLDER}/${PAGE_FOLDER}`)))) {
      for (const [file, bytes] of [...template.page].sort(([a], [b]) => (a < b ? -1 : 1))) await workspace.writeFile(at(`${APP_FOLDER}/${PAGE_FOLDER}/${file}`), enc.encode(dec.decode(bytes).replaceAll("\r\n", "\n")));
      page = true;
    }
    say(1, `Creating ${name} in ${where}\n`);
    say(1, `  prism.toml             application ${name} 0.1.0, no capabilities granted\n`);
    say(1, `  the canonical template ${written + kept} files of ${index.repository}, ${index.label}\n`);
    say(1, `  ${`${APP_FOLDER}/src/`.padEnd(22)} the model to edit, module ${appNames(name).module}: grow its one claim into your app\n`);
    say(1, `  ${"".padEnd(22)} build names the holo for the app: ${name}.holo\n`);
    if (page) say(1, `  ${`${APP_FOLDER}/${PAGE_FOLDER}/`.padEnd(22)} the app's own page: replace it with the app's interface; it asks the model through prism.js\n`);
  } catch (error) {
    if (!error?.init) throw error;
    say(2, `${error.code}: ${error.message}\n`);
    return 2;
  }
  await identity();
  skill();
  say(1, nextSteps(shown));
  return 0;
}

/** Every file under `folder`, as workspace paths; none when it is not there. */
async function walkFiles(workspace, folder) {
  const out = [];
  const visit = async (dir) => {
    let entries;
    try { entries = await workspace.readDirectory(dir); } catch { return; }
    for (const entry of entries) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.dir) await visit(path); else out.push(path);
    }
  };
  await visit(folder);
  return out;
}
