// The network of a machine a holospace runs, carried by the page.
//
// The emulator gives the guest a network card and a NAT: DHCP, DNS (every name answered with a stand-in
// address), and TCP. Each TCP connection the guest opens reaches here as egress frames: OPEN_HOST (the
// name it looked up and the port) or OPEN (an address), then DATA and CLOSE. A page has no sockets, so a
// connection is answered here, as HTTP, and only on port 80: each request is served from the machine's
// mirror, a set of files named by BLAKE3 and published with the machine (every one taken only if it is its
// name), or else by `fetchOut`, which fetches the same URL over HTTPS where the page may (the router
// extension's CORS-free fetch; plain fetch where there is no CORS to mind, as in Node). Anything else is
// refused, and the guest sees its connection fail.
//
// What a guest fetches this way is what Alpine's apk fetches: its signed index and its packages, which apk
// checks against Alpine's own keys, whichever way they came.

const OP = { OPEN: 0x01, DATA: 0x02, CLOSE: 0x03, OPEN_HOST: 0x04, OPENED: 0x11, RDATA: 0x12, CLOSED: 0x13, FAILED: 0x14 };
const REASON = { 200: "OK", 400: "Bad Request", 404: "Not Found", 405: "Method Not Allowed", 502: "Bad Gateway" };
const CHUNK = 32 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();

const frameOf = (op, id, data) => {
  const f = new Uint8Array(5 + (data?.length ?? 0));
  f[0] = op;
  new DataView(f.buffer).setUint32(1, id);
  if (data) f.set(data, 5);
  return f;
};

/**
 * `send(frame)`: hands a frame to the guest's NAT. `mirror`: the label of the mirror's list
 * ({ files: { "alpine/v3.24/main/x86_64/APKINDEX.tar.gz": "blake3:…", … } }), or null. `object(label)`:
 * resolves to the bytes of a published object, checked against its label. `fetchOut(url)`: resolves to
 * { status, body } or null. Gives { frame(bytes), stats, pending }.
 */
export function machineNet({ send, mirror = null, object, fetchOut = null }) {
  const conns = new Map(); // id → { host, port, buf, queue }
  const stats = { connections: 0, requests: 0, fromMirror: 0, fromOut: 0, refused: 0, bytes: 0 };
  let inFlight = 0;
  let files = null;
  const list = async () => {
    if (files) return files;
    if (!mirror) return (files = {});
    try {
      files = JSON.parse(dec.decode(await object(mirror))).files ?? {};
    } catch {
      files = {};
    }
    return files;
  };

  // The mirror's name for a request's path: the path itself, or from its "alpine/" on (a mirror's own prefix).
  const inMirror = (all, path) => {
    const key = path.replace(/^\/+/, "").split("?")[0];
    const at = key.indexOf("alpine/");
    return all[key] ?? (at > 0 ? all[key.slice(at)] : undefined);
  };

  async function answer(host, method, path) {
    stats.requests++;
    if (method !== "GET" && method !== "HEAD") return { status: 405, body: new Uint8Array(0) };
    const label = inMirror(await list(), path);
    if (label) {
      try {
        const body = await object(label);
        stats.fromMirror++;
        return { status: 200, body };
      } catch {}
    }
    const got = fetchOut ? await fetchOut(`https://${host}${path}`).catch(() => null) : null;
    if (got) {
      stats.fromOut++;
      return got;
    }
    stats.refused++;
    return { status: label === undefined && !fetchOut ? 404 : 502, body: new Uint8Array(0) };
  }

  // Requests on one connection, answered in order (HTTP/1.1 keep-alive and pipelining).
  async function serve(id) {
    const c = conns.get(id);
    if (!c || c.busy) return;
    c.busy = true;
    try {
      for (;;) {
        const text = dec.decode(c.buf.subarray(0, Math.min(c.buf.length, 16384)));
        const end = text.indexOf("\r\n\r\n");
        if (end < 0) break;
        const [line, ...headers] = text.slice(0, end).split("\r\n");
        const [method, path] = line.split(" ");
        const field = (name) => headers.find((h) => h.toLowerCase().startsWith(name + ":"))?.slice(name.length + 1).trim();
        const length = Number(field("content-length") ?? 0);
        if (c.buf.length < end + 4 + length) break;
        c.buf = c.buf.subarray(end + 4 + length);
        const host = (field("host") ?? c.host).replace(/:80$/, "");
        inFlight++;
        const { status, body } = method && path ? await answer(host, method, path).finally(() => inFlight--) : (inFlight--, { status: 400, body: new Uint8Array(0) });
        if (!conns.has(id)) return;
        const close = /close/i.test(field("connection") ?? "");
        const head = enc.encode(`HTTP/1.1 ${status} ${REASON[status] ?? "Error"}\r\nContent-Length: ${body.length}\r\nContent-Type: application/octet-stream\r\nConnection: ${close ? "close" : "keep-alive"}\r\n\r\n`);
        send(frameOf(OP.RDATA, id, head));
        if (method !== "HEAD") for (let o = 0; o < body.length; o += CHUNK) send(frameOf(OP.RDATA, id, body.subarray(o, o + CHUNK)));
        stats.bytes += body.length;
        if (close) {
          conns.delete(id);
          send(frameOf(OP.CLOSED, id));
          return;
        }
      }
    } finally {
      if (conns.has(id)) conns.get(id).busy = false;
    }
  }

  function open(id, host, port) {
    if (port !== 80) {
      stats.refused++;
      return send(frameOf(OP.FAILED, id));
    }
    stats.connections++;
    conns.set(id, { host, port, buf: new Uint8Array(0), busy: false });
    send(frameOf(OP.OPENED, id));
  }

  /** One frame the guest's NAT sent. */
  function frame(bytes) {
    const f = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (f.length < 5) return;
    const id = new DataView(f.buffer, f.byteOffset).getUint32(1);
    if (f[0] === OP.OPEN_HOST && f.length >= 7) return open(id, dec.decode(f.subarray(7)), (f[5] << 8) | f[6]);
    if (f[0] === OP.OPEN && f.length >= 11) return open(id, Array.from(f.subarray(5, 9)).join("."), (f[9] << 8) | f[10]);
    const c = conns.get(id);
    if (f[0] === OP.DATA && c) {
      const joined = new Uint8Array(c.buf.length + f.length - 5);
      joined.set(c.buf);
      joined.set(f.subarray(5), c.buf.length);
      c.buf = joined;
      serve(id);
    } else if (f[0] === OP.CLOSE) {
      conns.delete(id);
    }
  }

  // pending: how many requests are being answered now (a build waits for them, so what the guest sees
  // does not depend on how fast the network was).
  return { frame, stats, get pending() { return inFlight; } };
}
