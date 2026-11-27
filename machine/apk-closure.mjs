// The packages a set of names needs from Alpine's repositories: each name, and everything it depends on,
// as apk would resolve it from the repositories' own APKINDEX (the text inside APKINDEX.tar.gz).
//
// closure(indexes, wanted) → [{ repo, name, version, size, file }] for every package in the closure.
// `indexes` is [{ repo, text }]; a dependency is met by a package of that name or by one that provides it
// (p: names, so: libraries, cmd: commands). The first repository listed wins, as in apk's own order.

const bare = (token) => token.replace(/^!/, "").split(/[<>=~]/)[0];

export function parseIndex(repo, text) {
  const packages = [];
  for (const block of text.split("\n\n")) {
    const p = { repo, depends: [], provides: [] };
    for (const line of block.split("\n")) {
      const at = line.indexOf(":");
      if (at !== 1) continue;
      const [key, value] = [line[0], line.slice(2)];
      if (key === "P") p.name = value;
      else if (key === "V") p.version = value;
      else if (key === "S") p.size = Number(value);
      else if (key === "D") p.depends = value.split(" ").filter((d) => d && !d.startsWith("!"));
      else if (key === "p") p.provides = value.split(" ").filter(Boolean).map(bare);
    }
    if (p.name) packages.push({ ...p, file: `${p.name}-${p.version}.apk` });
  }
  return packages;
}

export function closure(indexes, wanted) {
  const byName = new Map();
  const byProvide = new Map();
  for (const { repo, text } of indexes) {
    for (const p of parseIndex(repo, text)) {
      if (!byName.has(p.name)) byName.set(p.name, p);
      for (const name of p.provides) if (!byProvide.has(name)) byProvide.set(name, p);
    }
  }
  const take = new Map();
  const missing = [];
  const queue = [...wanted];
  while (queue.length) {
    const want = bare(queue.shift());
    const p = byName.get(want) ?? byProvide.get(want);
    if (!p) { missing.push(want); continue; }
    if (take.has(p.name)) continue;
    take.set(p.name, p);
    queue.push(...p.depends);
  }
  return { packages: [...take.values()], missing };
}
