// One origin per holospace: an app's label as a host name, and back.
import assert from "node:assert/strict";
import test from "node:test";
import { base32, domainOf, fromBase32, hostOf, labelOfHost, placeOf } from "../origin.mjs";

const label = `blake3:${"8bea089378bc2014ada8ebb558bbca33006fed84e499352f3fc493796bb53b1d"}`;

test("base32 is RFC 4648's, lowercase and unpadded, and goes back to the same bytes", () => {
  const enc = new TextEncoder();
  // RFC 4648's own vectors, lowercased and without padding.
  for (const [text, expected] of [["", ""], ["f", "my"], ["fo", "mzxq"], ["foo", "mzxw6"], ["foob", "mzxw6yq"], ["fooba", "mzxw6ytb"], ["foobar", "mzxw6ytboi"]]) {
    assert.equal(base32(enc.encode(text)), expected, text);
    assert.deepEqual(fromBase32(expected), enc.encode(text), expected);
  }
  // Bits left over that are not zero would give one label two names: refused.
  assert.equal(fromBase32("mz"), null);
  for (const bad of ["MY", "m1", "m=", "m y"]) assert.equal(fromBase32(bad), null, bad);
});

test("an app's host name is 52 characters of base32 under the domain, and names that app and no other", () => {
  const host = hostOf(label, "holospace.example");
  assert.match(host, /^[a-z2-7]{52}\.holospace\.example$/);
  assert.ok(host.split(".")[0].length <= 63, "it is one DNS label");
  assert.equal(labelOfHost(host, "holospace.example"), label);
  assert.equal(labelOfHost(host.toUpperCase(), "Holospace.Example"), label);
  // The domain itself, another domain, a shorter or longer name, or a name with bits left over, names no app.
  for (const other of ["holospace.example", "a.holospace.example", host.replace(".holospace.example", ".other.example"), `x${host}`, host.slice(1)]) assert.equal(labelOfHost(other, "holospace.example"), null, other);
  assert.throws(() => hostOf("sha256:" + "0".repeat(64), "holospace.example"), (error) => error.code === "origin.label");
  for (const bad of ["", "-x.example", "x..example", "exa mple", "x_y.example"]) assert.throws(() => domainOf(bad), (error) => error.code === "origin.domain", bad);
});

test("a page moves to its app's own origin, keeping its scheme, port, path and link; and stays when it is there", () => {
  const here = `http://localhost:4179/space.html#app=${label}&holo=./a.holo`;
  const there = placeOf(here, label, "localhost");
  const url = new URL(there);
  assert.equal(url.hostname, hostOf(label, "localhost"));
  assert.deepEqual([url.protocol, url.port, url.pathname, url.hash], ["http:", "4179", "/space.html", `#app=${label}&holo=./a.holo`]);
  assert.equal(placeOf(there, label, "localhost"), null);
  assert.equal(placeOf(here, label, null), null, "no domain, one shared origin");
});
