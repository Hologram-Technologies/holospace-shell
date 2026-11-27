// wasi:http/types for one request handed to a served component (wasi:http/incoming-handler@0.2), in JavaScript,
// as the import object a jco-transpiled component takes: resources as classes, a result's error thrown as its
// payload (never as an Error, which jco takes for a trap). Only the incoming side is here: the request the
// component is given, the response it sets and the body it writes. wasi:http/outgoing-handler, the network, is
// not provided; a component that imports it is linked only if the kernel links httpout, and is then refused as
// wasi.unsupported (wasi-worker.mjs), never given a stub.
//
// It decides nothing. The request and its limits come from the page (wasi.mjs serveRequest); here they are handed
// over as WASI's resources, and what the component answers is reported as it happens:
//   respond({ status, headers })   once, when the component sets its response (headers as [[name, value]])
//   write(bytes)                    each piece of the body as it is written
//   finish()                        the body is complete
//   abort(code, message)            the body was dropped unfinished, or grew past its limit
// The request's body is a stream the page feeds by input(bytes) and end(), as standard input is fed.

const symbolDispose = Symbol.dispose ?? Symbol.for("dispose");

// A field's name is a token, its value has no line breaks or NULs (RFC 9110). Hop-by-hop fields are the
// connection's, which a component does not have: they are refused as wasi:http says (forbidden).
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "host", "http2-settings"]);
const METHODS = ["get", "head", "post", "put", "delete", "connect", "options", "trace", "patch"];
const enc = new TextEncoder();
const dec = new TextDecoder();

const nameOf = (name) => {
  if (typeof name !== "string" || !TOKEN.test(name)) throw { tag: "invalid-syntax" };
  const lower = name.toLowerCase();
  if (FORBIDDEN.has(lower)) throw { tag: "forbidden" };
  return lower;
};
const valueOf = (value) => {
  const bytes = value instanceof Uint8Array ? value : enc.encode(String(value));
  if (bytes.some((byte) => byte === 0 || byte === 10 || byte === 13)) throw { tag: "invalid-syntax" };
  return bytes.slice();
};

/** The method as wasi:http's variant. */
export const methodOf = (method) => {
  const lower = String(method).toLowerCase();
  return METHODS.includes(lower) && String(method) === String(method).toUpperCase() ? { tag: lower } : { tag: "other", val: String(method) };
};

/**
 * The wasi:http/types host for one request. `streams` is the wasi:io host's (wasi-host.mjs wasiHost().streams), so
 * the bodies are the same streams a component reads and writes everywhere else. `request` is { method,
 * pathWithQuery, scheme ("http" or "https"), authority, headers: [[name, value]] }; `body` is { chunks, closed },
 * what of the request's body is here when it starts. `limit` is the most bytes the response's body may hold.
 * Gives { imports, request, outparam, input(bytes), end() }: `request` and `outparam` are what handle() is called with.
 */
export function httpHost(streams, { request, body = { chunks: [], closed: true }, limit = Infinity, jspi = false, respond = () => {}, write = () => {}, finish = () => {}, abort = () => {} }) {
  const immutable = new WeakSet();

  class Fields {
    #entries = [];
    constructor() {}
    static fromList(list) {
      const fields = new Fields();
      for (const [name, value] of list) fields.#entries.push([nameOf(name), valueOf(value)]);
      return fields;
    }
    static frozen(list) {
      const fields = new Fields();
      for (const [name, value] of list) fields.#entries.push([String(name).toLowerCase(), valueOf(value)]);
      immutable.add(fields);
      return fields;
    }
    #mutable() { if (immutable.has(this)) throw { tag: "immutable" }; }
    get(name) { const lower = String(name).toLowerCase(); return this.#entries.filter(([n]) => n === lower).map(([, v]) => v.slice()); }
    has(name) { const lower = String(name).toLowerCase(); return this.#entries.some(([n]) => n === lower); }
    set(name, values) { this.#mutable(); const lower = nameOf(name); const held = values.map(valueOf); this.#entries = [...this.#entries.filter(([n]) => n !== lower), ...held.map((v) => [lower, v])]; }
    delete(name) { this.#mutable(); const lower = nameOf(name); this.#entries = this.#entries.filter(([n]) => n !== lower); }
    append(name, value) { this.#mutable(); this.#entries.push([nameOf(name), valueOf(value)]); }
    entries() { return this.#entries.map(([n, v]) => [n, v.slice()]); }
    clone() { const copy = new Fields(); copy.#entries = this.entries(); return copy; }
  }

  // The request's body: what the page has given, and more as it comes. A read of what has not come waits only
  // where the component can be suspended (JSPI); the page gives the whole body up front everywhere else.
  const queue = { chunks: body.chunks.map((chunk) => chunk.slice()), closed: body.closed, waiting: [] };
  const wake = () => { const waiting = queue.waiting; queue.waiting = []; for (const done of waiting) done(); };
  const source = {
    ready: () => queue.chunks.length > 0 || queue.closed,
    wait: () => new Promise((done) => queue.waiting.push(done)),
    read(n) {
      if (queue.chunks.length === 0) { if (queue.closed) throw streams.closed(); return new Uint8Array(0); }
      const chunk = queue.chunks[0];
      if (chunk.length <= n) { queue.chunks.shift(); return chunk; }
      queue.chunks[0] = chunk.subarray(n);
      return chunk.slice(0, n);
    },
  };

  class FutureTrailers {
    subscribe() { return streams.pollable(() => queue.closed, () => (queue.closed ? Promise.resolve() : source.wait().then(() => undefined))); }
    // Ready once the body has ended; a request here carries no trailers.
    get() { return queue.closed ? { tag: "ok", val: { tag: "ok", val: undefined } } : undefined; }
  }

  class IncomingBody {
    #streamed = false;
    stream() { if (this.#streamed) throw undefined; this.#streamed = true; return streams.input(source); }
    static finish() { return new FutureTrailers(); }
  }

  class IncomingRequest {
    #consumed = false;
    #headers = Fields.frozen(request.headers ?? []);
    method() { return methodOf(request.method ?? "GET"); }
    pathWithQuery() { return request.pathWithQuery ?? "/"; }
    scheme() { return request.scheme === "https" ? { tag: "HTTPS" } : request.scheme === "http" ? { tag: "HTTP" } : request.scheme ? { tag: "other", val: String(request.scheme) } : undefined; }
    authority() { return request.authority ?? undefined; }
    headers() { return this.#headers; }
    consume() { if (this.#consumed) throw undefined; this.#consumed = true; return new IncomingBody(); }
  }

  let responded = false;
  let written = 0;
  let ended = false;
  class OutgoingBody {
    #opened = false;
    #finished = false;
    write() {
      if (this.#opened) throw undefined;
      this.#opened = true;
      return streams.output({
        write: (bytes) => {
          if (ended) throw streams.failed("the response has ended", "closed");
          written += bytes.length;
          if (written > limit) { ended = true; abort("http.limit", `the response's body is larger than ${limit} bytes`); throw streams.failed("the response's body is past its limit", "insufficient-space"); }
          if (bytes.length > 0) write(bytes.slice());
        },
      });
    }
    static finish(outgoing, trailers) {
      if (outgoing.#finished) throw { tag: "internal-error", val: "the body is finished already" };
      outgoing.#finished = true;
      if (!ended) { ended = true; finish(trailers ? trailers.entries() : null); }
    }
    [symbolDispose]() { if (!this.#finished && !ended) { ended = true; abort("http.body", "the component dropped the response's body before finishing it"); } }
  }

  class OutgoingResponse {
    #status = 200;
    #headers;
    #body = null;
    constructor(headers) { this.#headers = headers; immutable.add(headers); }
    statusCode() { return this.#status; }
    setStatusCode(code) { if (!Number.isInteger(code) || code < 100 || code > 599) throw undefined; this.#status = code; }
    headers() { return this.#headers; }
    body() { if (this.#body !== null) throw undefined; this.#body = new OutgoingBody(); return this.#body; }
    static parts(response) { return { status: response.#status, headers: response.#headers.entries().map(([name, value]) => [name, dec.decode(value)]) }; }
  }

  class ResponseOutparam {
    static set(param, response) {
      if (responded) return;
      responded = true;
      if (response?.tag === "ok") respond(OutgoingResponse.parts(response.val));
      else respond({ error: response?.val?.tag ?? "internal-error" });
    }
  }

  const imports = {
    "wasi:http/types": {
      Fields, IncomingRequest, IncomingBody, FutureTrailers, OutgoingResponse, OutgoingBody, ResponseOutparam,
      httpErrorCode: () => undefined,
    },
  };
  return {
    imports,
    request: new IncomingRequest(),
    outparam: new ResponseOutparam(),
    get responded() { return responded; },
    get ended() { return ended; },
    input(bytes) { if (queue.closed) return; queue.chunks.push(bytes.slice()); wake(); },
    end() { queue.closed = true; wake(); },
    jspi,
  };
}
