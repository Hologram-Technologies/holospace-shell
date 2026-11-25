// Verdict receipts. Judging a holo (its seal, its members, its provenance, replaying its acceptance vectors)
// is a function of three things only: the holo's bytes, the kernel's bytes and this library's code. A
// receipt records that judgement for one triple, keyed by their labels: the app's κ-label, the kernel's,
// and the build's (the label of the sources the library was bundled from, HOLOSPACE_BUILD). On a later
// open of bytes with the same label, under the same kernel and build, the receipt stands in for the
// replay of the vectors, and only for that.
//
// The store is not trusted (it can be edited), so a receipt is sealed: an HMAC-SHA-256 over its record,
// with a key the browser made non-extractable and keeps in IndexedDB. No script, this one included, can
// read the key out; it can only ask the browser to seal or check. A receipt that does not check, that
// names other labels than the ones asked for, or that does not parse, is treated as absent.
//
// What a receipt does not do: it never names bytes. The bytes are hashed to their label on every open,
// and every check that the reader makes as it reads them (seal, members, provenance, the signature fact)
// is made again; only the vectors' replay is skipped, and only when those facts are the receipt's.
const enc = new TextEncoder();
const dec = new TextDecoder();
const LABEL = /^blake3:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
export const RECEIPT_SCHEMA = "holospace/receipt/1";
/** Where receipts are named in the store: one tag per (app, kernel, build). */
export const RECEIPTS = "holospace/receipts";
const FACTS = ["seal", "members", "provenance", "vectors", "signature"];

/** This library's build label, given by bundle.mjs to the bundles; null when the sources are imported one by one. */
/* global HOLOSPACE_BUILD */
export const LIBRARY_BUILD = typeof HOLOSPACE_BUILD === "string" && LABEL.test(HOLOSPACE_BUILD) ? HOLOSPACE_BUILD : null;

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));

/** A new sealing key: HMAC-SHA-256, made by the browser, which never gives its bytes out. */
export const newReceiptKey = () => crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

/**
 * The origin's sealing key, kept in IndexedDB (database holospace-receipts, store keys, key "hmac"), made
 * the first time it is asked for. Two tabs that make one at once keep the first one written. Null where
 * there is no IndexedDB or no WebCrypto: then there are no receipts.
 */
export async function receiptKey({ indexedDB = globalThis.indexedDB, name = "holospace-receipts" } = {}) {
  if (!indexedDB || !globalThis.crypto?.subtle) return null;
  const request = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  try {
    const opening = indexedDB.open(name, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("keys");
    const db = await request(opening);
    try {
      const read = async () => request(db.transaction("keys", "readonly").objectStore("keys").get("hmac"));
      const held = await read();
      if (held instanceof CryptoKey && held.extractable === false && held.algorithm?.name === "HMAC") return held;
      const made = await newReceiptKey();
      // add, not put: a key another tab wrote first is kept, and this one is dropped for it.
      await request(db.transaction("keys", "readwrite").objectStore("keys").add(made, "hmac")).catch(() => {});
      const kept = await read();
      return kept instanceof CryptoKey && kept.extractable === false ? kept : null;
    } finally { db.close(); }
  } catch { return null; }
}

/** The record a receipt seals, in one order, so its bytes are the same whenever it is written or checked. */
function recordOf({ app, kernel, build, facts, replay }) {
  return {
    schema: RECEIPT_SCHEMA, app, kernel, build,
    facts: Object.fromEntries(FACTS.map((name) => [name, facts[name]])),
    replay: { total: replay.total, passed: replay.passed },
  };
}
const wellFormed = (record) => LABEL.test(record?.app ?? "") && LABEL.test(record?.kernel ?? "") && LABEL.test(record?.build ?? "")
  && FACTS.every((name) => typeof record.facts?.[name] === "string")
  && Number.isSafeInteger(record.replay?.total) && Number.isSafeInteger(record.replay?.passed);

/**
 * Receipts over a store, for one kernel and one build, sealed with `key` (a CryptoKey for HMAC).
 *   read(app)            { receipt, status }: status is "found" (receipt is the record), "absent", or
 *                        "refused" (something is kept under the name and it is not a receipt this key sealed
 *                        for these labels; it is then the same as absent)
 *   write(app, judged)   seal and keep { facts, replay } for the app; true if kept. A store this tab cannot
 *                        write (store.locked) keeps nothing, and that is no error.
 * `labelOf` names the tag: the BLAKE3 of the three labels.
 */
export function receiptBook({ store, key, kernel, build, labelOf }) {
  if (!LABEL.test(kernel ?? "") || !LABEL.test(build ?? "")) throw Object.assign(new Error("a receipt needs the kernel's and the build's labels"), { code: "receipt.labels" });
  const tagOf = (app) => labelOf(enc.encode(`${RECEIPT_SCHEMA}\n${app}\n${kernel}\n${build}`)).slice(7);
  const sign = async (record) => hex(await crypto.subtle.sign("HMAC", key, enc.encode(JSON.stringify(record))));
  return Object.freeze({
    kernel, build,
    async read(app) {
      if (!LABEL.test(app ?? "")) return { receipt: null, status: "absent" };
      let label;
      try { label = await store.getTag(RECEIPTS, tagOf(app)); } catch (error) { if (error?.code === "store.busy") throw error; return { receipt: null, status: "absent" }; }
      if (label === null) return { receipt: null, status: "absent" };
      let kept;
      try { kept = JSON.parse(dec.decode((await store.getBlob(label)) ?? new Uint8Array())); } catch { return { receipt: null, status: "refused" }; }
      if (!wellFormed(kept) || kept.schema !== RECEIPT_SCHEMA || kept.app !== app || kept.kernel !== kernel || kept.build !== build || !HEX64.test(kept.seal ?? "")) return { receipt: null, status: "refused" };
      const record = recordOf(kept);
      let sound = false;
      try { sound = await crypto.subtle.verify("HMAC", key, unhex(kept.seal), enc.encode(JSON.stringify(record))); } catch { sound = false; }
      return sound ? { receipt: record, status: "found" } : { receipt: null, status: "refused" };
    },
    async write(app, { facts, replay }) {
      if (!LABEL.test(app ?? "") || replay === null || replay === undefined) return false;
      const record = recordOf({ app, kernel, build, facts, replay });
      const sealed = enc.encode(JSON.stringify({ ...record, seal: await sign(record) }));
      try {
        const { label } = await store.putBlob(sealed);
        await store.setTag(RECEIPTS, tagOf(app), label);
        return true;
      } catch (error) {
        if (error?.code === "store.locked") return false;
        throw error;
      }
    },
  });
}
