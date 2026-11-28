// The machine's network, carried by the page (machine-net.mjs): the guest's HTTP, answered from the
// mirror by BLAKE3 name, or fetched out, and nothing but port 80.
import assert from "node:assert/strict";
import test from "node:test";
import { machineNet } from "../machine-net.mjs";
import { labelOf } from "../store.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const frame = (op, id, data = new Uint8Array(0)) => {
  const f = new Uint8Array(5 + data.length);
  f[0] = op;
  new DataView(f.buffer).setUint32(1, id);
  f.set(data, 5);
  return f;
};
const openHost = (id, host, port) => {
  const name = enc.encode(host);
  const f = new Uint8Array(7 + name.length);
  f[0] = 0x04;
  new DataView(f.buffer).setUint32(1, id);
  f[5] = port >> 8;
  f[6] = port & 255;
  f.set(name, 7);
  return f;
};
const settle = () => new Promise((done) => setTimeout(done, 10));

function harness({ fetchOut = null } = {}) {
  const index = enc.encode("signed index");
  const objects = new Map([[labelOf(index), index]]);
  const list = enc.encode(JSON.stringify({ files: { "alpine/v3.24/main/x86_64/APKINDEX.tar.gz": labelOf(index) } }));
  objects.set(labelOf(list), list);
  const sent = [];
  const net = machineNet({ send: (f) => sent.push(f), mirror: labelOf(list), object: async (l) => objects.get(l) ?? Promise.reject(new Error("absent")), fetchOut });
  const received = (id) => dec.decode(Buffer.concat(sent.filter((f) => f[0] === 0x12 && new DataView(f.buffer, f.byteOffset).getUint32(1) === id).map((f) => f.subarray(5))));
  return { net, sent, received, index };
}

test("a request is answered from the mirror by name, and the next on the same connection from outside", async () => {
  const asked = [];
  const { net, sent, received } = harness({ fetchOut: async (url) => { asked.push(url); return { status: 200, body: enc.encode("from outside") }; } });
  net.frame(openHost(1, "dl-cdn.alpinelinux.org", 80));
  assert.equal(sent[0][0], 0x11, "the connection is opened");
  net.frame(frame(0x02, 1, enc.encode("GET /alpine/v3.24/main/x86_64/APKINDEX.tar.gz HTTP/1.1\r\nHost: dl-cdn.alpinelinux.org\r\n\r\nGET /alpine/v3.24/main/x86_64/htop-3.4.1-r0.apk HTTP/1.1\r\nHost: dl-cdn.alpinelinux.org\r\n\r\n")));
  await settle();
  const answer = received(1);
  assert.match(answer, /^HTTP\/1\.1 200 OK\r\nContent-Length: 12\r\n[\s\S]*\r\n\r\nsigned index/);
  assert.match(answer, /HTTP\/1\.1 200 OK\r\nContent-Length: 12\r\n[\s\S]*\r\n\r\nfrom outside$/);
  assert.deepEqual(asked, ["https://dl-cdn.alpinelinux.org/alpine/v3.24/main/x86_64/htop-3.4.1-r0.apk"]);
  assert.equal(net.stats.fromMirror, 1);
  assert.equal(net.stats.fromOut, 1);
});

test("without a way out, what the mirror lacks is not found; a port other than 80 is refused", async () => {
  const { net, sent, received } = harness();
  net.frame(openHost(2, "example.org", 80));
  net.frame(frame(0x02, 2, enc.encode("GET /nothing HTTP/1.1\r\nHost: example.org\r\nConnection: close\r\n\r\n")));
  await settle();
  assert.match(received(2), /^HTTP\/1\.1 404 Not Found\r\n/);
  assert.equal(sent.at(-1)[0], 0x13, "closed after a Connection: close request");
  net.frame(openHost(3, "example.org", 443));
  assert.equal(sent.at(-1)[0], 0x14, "port 443 fails");
});
