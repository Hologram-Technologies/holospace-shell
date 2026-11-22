// The shell's store, behind Hologram's KappaStore contract.
//
// Hologram's space contract (specs/refactor/02-space-contract.md) names a store by what it does:
// put by axis, get, contains, pin and unpin, iterate, content length, a range, a streaming write
// that is held to the label it was told to expect. This module is those calls over store.mjs, with
// Hologram's names in camel case and its refusals as codes:
//
//   kappa.axis          UnknownAxis    an axis that is not blake3: never a silent other hash
//   kappa.not-pinned    NotPinned      unpin of a label that is not pinned
//   kappa.out-of-range  OutOfRange     a range past the end of the content: refused, not cut short
//   kappa.mismatch      KappaMismatch  a streaming write whose bytes are not the label expected
//
// It decides nothing and adds no second store: a blob is at the kappa-registry's path under its
// BLAKE3 label, and a pin is a tag. Three things differ from Hologram's own stores, and are said
// here because a conformance run must not hide them:
//   - Only the blake3 axis. The other four of Hologram's axes are declined, as its battery allows.
//   - A get is a fresh copy every time. JavaScript has no bytes that cannot be changed, so one
//     buffer handed to two callers could be altered by one under the other, and what the store
//     handed out would no longer be its label. Hologram's zero-copy floor is not met, by choice.
//   - A read is hashed again before it is returned, so a range is cut from verified content: the
//     whole blob is read to serve any part of it.
import { labelOf } from "./store.mjs";
import { Blake3, toHex } from "./vendor/prism-code/src/blake3.mjs";

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
const LABEL = /^blake3:[0-9a-f]{64}$/;
const PINS = "kappa/pins";
const axisOf = (label) => (typeof label === "string" && label.includes(":") ? label.slice(0, label.indexOf(":")) : "");

export const AXES = Object.freeze(["blake3"]);

export function kappaStore(store) {
  const known = (axis) => (AXES.includes(axis) ? axis : refuse("kappa.axis", `${JSON.stringify(axis)} is not an axis of this store; it has ${AXES.join(", ")}`));
  const labelled = (label) => { known(axisOf(label)); return LABEL.test(label) ? label : refuse("kappa.axis", `${JSON.stringify(label)} is not a blake3 label`); };
  const put = async (axis, bytes) => { known(axis); return (await store.putBlob(bytes)).label; };
  const get = async (label) => store.getBlob(labelled(label));
  const contains = async (label) => store.hasBlob(labelled(label));
  return Object.freeze({
    axes: AXES,
    put, get, contains,
    putAxis: put, getAxis: get, containsAxis: contains,
    /** A pin is a tag: it keeps a label named, so nothing that clears unnamed content would take it. */
    async pin(label) { await store.setTag(PINS, labelled(label).slice(7), label); },
    async unpin(label) {
      const tag = labelled(label).slice(7);
      if ((await store.getTag(PINS, tag)) === null) refuse("kappa.not-pinned", `${label} is not pinned`);
      await store.deleteTag(PINS, tag);
    },
    pinnedRoots: async () => (await store.tagsOf(PINS)).map((tag) => `blake3:${tag}`),
    /** Every label held. */
    iterate: () => store.labels(),
    count: async () => (await store.labels()).length,
    /** The length of a label's content, or null when it is not held. */
    async contentLen(label) { const bytes = await get(label); return bytes === null ? null : bytes.length; },
    /** `length` bytes from `offset`, or null when the label is not held. A range that passes the end is refused. */
    async getRange(label, offset, length) {
      const bytes = await get(label);
      if (bytes === null) return null;
      const [from, count] = [BigInt(offset), BigInt(length)];
      if (from < 0n || count < 0n || from + count > BigInt(bytes.length)) refuse("kappa.out-of-range", `${count} bytes from ${from} pass the end of ${bytes.length}`);
      return bytes.slice(Number(from), Number(from + count));
    },
    /**
     * A write in parts, held to the label it was told to expect. Nothing is stored until finish(),
     * and finish() stores nothing unless the parts together are that label. abandon() stores nothing.
     */
    putWriter(expected) {
      labelled(expected);
      const parts = [];
      const hasher = new Blake3();
      let open = true;
      const closed = () => refuse("kappa.writer", "this write is finished or abandoned");
      return Object.freeze({
        write(part) { if (!open) closed(); const copy = Uint8Array.from(part); parts.push(copy); hasher.update(copy); },
        async finish() {
          if (!open) closed();
          open = false;
          const label = `blake3:${toHex(hasher.digest(32))}`;
          if (label !== expected) { parts.length = 0; refuse("kappa.mismatch", `the bytes written are ${label}, not the ${expected} expected`); }
          const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
          let at = 0;
          for (const part of parts) { whole.set(part, at); at += part.length; }
          parts.length = 0;
          const put = await store.putBlob(whole);
          if (put.label !== expected) refuse("kappa.mismatch", `the store named the bytes ${put.label}, not ${expected}`);
          return put.label;
        },
        abandon() { open = false; parts.length = 0; },
      });
    },
  });
}

export { labelOf };
