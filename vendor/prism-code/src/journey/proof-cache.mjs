/**
 * A model's proofs, kept and shared by κ, so a proof found once is checked everywhere else instead of found again.
 *
 * Finding a proof is the slow part of proving a model: the booking example's 31 theorems take about 15 s to find
 * and 3.7 s for Lean's kernel to check. Once found, the proofs are lean4export lines that continue the model's
 * declarations. They are kept as one bundle per model, by a derivation key over the model's semantic_id, the
 * kernel, its library and the lowering: the same key gives the same declarations, numbered the same way, so the
 * lines apply as they are. A bundle is bytes named by their own κ-label; the key leads to that label
 * (`derived/<key>` and `bytes/<label>`, kappa-store.mjs's layout, the layout of a public store, proof-store.mjs).
 *
 * Nothing in a bundle is trusted. Its lines are taken only when every one is a name, a level, an expression above
 * the declarations' own numbering, or a theorem: nothing that could add a definition, an axiom or a type, so
 * nothing that could change what a statement means. Then, for each theorem, a line `LexBind.<name> : LexStmt.<name>
 * := <name>` is added: the kernel accepts it only when the bundle's theorem has the statement the model's lowering
 * declared (emit.mjs, `bind`). Lean's kernel judges the declarations, the bundle and the binds together, in this
 * run, and reports the axioms each theorem rests on. A bundle that fails any of this is set aside and the proofs
 * are found again. A store saves finding a proof, never judging one.
 *
 * No import of Node: a page checks a bundle the same way (prove-core.mjs, proof-record.mjs).
 */
import { kappa } from '../blake3.mjs';

/** The schema of a bundle, and the domain of its key. */
export const PROOFS_SCHEMA = 'prism/kernel-proofs/1';

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const LABEL = /^blake3:[0-9a-f]{64}$/;
const ID = /^[0-9a-f]{64}$/;

/**
 * A derivation key in BLAKE3, Hologram's κ: the label of a domain tag and the operands, in order, each framed by
 * its length, so no two different derivations share one (kappa-store.mjs frames its SHA-256 keys the same way).
 */
export function derive(domain, operands) {
  const parts = [domain, ...operands].map((part) => enc.encode(part));
  const bytes = new Uint8Array(parts.reduce((n, part) => n + 4 + part.length, 0));
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const part of parts) {
    view.setUint32(at, part.length, true);
    bytes.set(part, at + 4);
    at += 4 + part.length;
  }
  return kappa(bytes);
}

/** The key a model's proofs are kept under, or null when one of its parts is not known. */
export function proofsKey({ semanticId, kernel, library, lowering }) {
  if (!ID.test(semanticId ?? '') || ![kernel, library, lowering].every((label) => LABEL.test(label ?? ''))) return null;
  return derive(PROOFS_SCHEMA, [kernel, library, lowering, `semantic_id:${semanticId}`]);
}

/** Canonical JSON: keys sorted, no space. A bundle's bytes are a function of what it holds. */
const canonical = (value) =>
  Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`
    : JSON.stringify(value);

/** The bytes of a bundle: the proofs of `theorems`, the lines that follow the model's declarations. */
export function proofsBundle({ key, semanticId, kernel, library, lowering, theorems, lines }) {
  return enc.encode(canonical({ schema: PROOFS_SCHEMA, key, semantic_id: semanticId, kernel, library, lowering, theorems: [...theorems].sort(), lines }));
}

/** A bundle read back: `{ theorems, lines }` when it is a bundle for `key`, else null. Says nothing of its proofs. */
export function readBundle(bytes, key) {
  let bundle;
  try {
    bundle = JSON.parse(typeof bytes === 'string' ? bytes : dec.decode(bytes));
  } catch {
    return null;
  }
  if (bundle?.schema !== PROOFS_SCHEMA || bundle.key !== key || typeof bundle.lines !== 'string') return null;
  if (!Array.isArray(bundle.theorems) || bundle.theorems.some((name) => typeof name !== 'string')) return null;
  return { theorems: bundle.theorems, lines: bundle.lines };
}

/** What a line declares or defines: its kind and index. */
const ENTRY = ['in', 'il', 'ie'];

/**
 * The numbering of a library export and the lines after it: the full name of each name index, and the highest
 * index of names, levels and expressions. `names` is the library's own (emit.mjs `loadLibrary`, `lib.names`).
 */
export function numbering(library, ...texts) {
  const names = new Map(library.names.map((name, ix) => [ix, name]));
  const top = { in: library.maxIn, il: library.maxIl, ie: library.maxIe };
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('{"i')) continue;
      const o = JSON.parse(line);
      for (const kind of ENTRY) if (kind in o) top[kind] = Math.max(top[kind], o[kind]);
      if ('in' in o) {
        const part = o.str ?? o.num;
        const pre = names.get(part.pre) ?? '';
        const tail = o.str ? part.str : String(part.i);
        names.set(o.in, pre ? `${pre}.${tail}` : tail);
      }
    }
  }
  return { names, top };
}

/**
 * Whether `lines` may follow declarations numbered up to `top`: each a JSON object that is a name, a level or an
 * expression with a new index above `top`, in increasing order, or a theorem. Nothing else: no definition, axiom,
 * inductive type or opaque constant, which could change what a statement means. Returns the reason it may not, or null.
 */
export function inadmissible(lines, top) {
  const last = { ...top };
  for (const line of lines.split('\n')) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      return 'a line is not JSON';
    }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return 'a line is not an object';
    const kinds = Object.keys(o);
    const entry = ENTRY.find((kind) => kind in o);
    if (entry) {
      if (kinds.filter((kind) => ENTRY.includes(kind)).length !== 1 || kinds.length !== 2) return 'a line declares more than one entry';
      if (!Number.isSafeInteger(o[entry]) || o[entry] <= last[entry]) return `an index ${o[entry]} is not new`;
      last[entry] = o[entry];
      continue;
    }
    if (kinds.length !== 1 || kinds[0] !== 'thm') return `a line declares ${kinds.join(', ')}, which a proof may not`;
    const t = o.thm;
    if (!t || !Number.isSafeInteger(t.name) || !Number.isSafeInteger(t.type) || !Number.isSafeInteger(t.value) || !Array.isArray(t.levelParams) || t.levelParams.length) return 'a theorem line is not one the emitter writes';
  }
  return null;
}

/**
 * The lines that hold each theorem of `theorems` to its statement: `LexBind.<name> : LexStmt.<name> := <name>`,
 * numbered after `top`, with the full names `names` already holds (`numbering`).
 */
export function bindLines(theorems, { names, top }) {
  const out = [];
  const byName = new Map([...names].map(([ix, name]) => [name, ix]));
  let nIn = top.in;
  let nIe = top.ie;
  const nameIx = (full) => {
    if (byName.has(full)) return byName.get(full);
    const cut = full.lastIndexOf('.');
    const pre = cut < 0 ? 0 : nameIx(full.slice(0, cut));
    const ix = ++nIn;
    out.push(JSON.stringify({ in: ix, str: { pre, str: full.slice(cut + 1) } }));
    byName.set(full, ix);
    return ix;
  };
  const constant = (full) => {
    const ix = ++nIe;
    out.push(JSON.stringify({ ie: ix, const: { name: nameIx(full), us: [] } }));
    return ix;
  };
  for (const name of theorems) {
    const bound = nameIx(`LexBind.${name}`);
    const type = constant(`LexStmt.${name}`);
    const value = constant(name);
    out.push(JSON.stringify({ thm: { all: [bound], levelParams: [], name: bound, type, value } }));
  }
  return out.length ? `${out.join('\n')}\n` : '';
}
