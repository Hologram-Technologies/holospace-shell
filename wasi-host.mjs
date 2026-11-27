// WASI 0.2 for a component, in JavaScript: wasi:cli, wasi:io, wasi:clocks, wasi:random and wasi:filesystem,
// as the import object a jco-transpiled component takes (unversioned interface names, resources as classes,
// a result's error thrown as its payload). wasi:sockets and wasi:http are not here: a component that imports
// them is refused before it runs (wasi.mjs), never given a stub.
//
// It decides nothing. Which interfaces a program is linked to is the kernel's word (wasi.mjs asks it); here,
// an interface not linked is not in the import object at all, and the program is not instantiated.
//
// The file system is one preopen, the holospace's workspace, held in memory for the run: the page reads the
// workspace before the program starts and gives it here as a tree; every change the program makes is applied
// here and reported as an operation (applyOp), which the page applies to its own copy and, when the program
// has ended, to the workspace. Every path is held by checkPath (workspace.mjs), the workspace's own rule: a path
// that could name anything outside the folder is refused (not-permitted), not repaired.
//
// Blocking. Without SharedArrayBuffer a worker cannot wait on a thread, so a call that must wait (reading input
// that has not come, a clock that has not reached its time) can wait only by suspending the WebAssembly, which
// is JSPI (WebAssembly.Suspending). With `jspi`, such a call answers with a promise; without it, it refuses the
// whole run with wasi.blocking. It never waits by spinning.
import { checkPath } from "./workspace.mjs";

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/**
 * The kernel's interface word for an import, or null for one that is not WASI's. For a component that is served
 * (`serving`, wasi.mjs prepareHandler), wasi:http/types is the request it is handed and the response it hands back,
 * made of streams, and is asked as `io`; wasi:http/outgoing-handler, the network, is `httpout` as for any program.
 */
export function ifaceOf(name, { serving = false } = {}) {
  const match = /^wasi:([a-z-]+)\//.exec(name);
  if (!match) return null;
  if (serving && /^wasi:http\/types(@|$)/.test(name)) return "io";
  return { cli: "cli", io: "io", clocks: "clocks", random: "random", filesystem: "filesystem", http: "httpout", sockets: "sockets" }[match[1]] ?? null;
}

/** The most bytes the files of a run may hold together, as a holospace's storage bound. */
export const FILES_MAXIMUM = 64 * 1024 * 1024;
/**
 * Where the workspace is in the program's file system: its root, so a relative path and an absolute one both
 * name a place in the workspace (a preopen named "/workspace" would leave relative paths unresolved, since the
 * C library these programs are built on starts in "/" and does not ask for the initial directory).
 */
export const PREOPEN = "/";

// ---- The tree: Map(path -> node), "" the workspace itself; a node is { dir: true } or { data, size }. ----

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const under = (path, folder) => folder === "" || path === folder || path.startsWith(`${folder}/`);

/** A tree from [[path, bytes | null]] (null a folder), as the page reads the workspace. */
export function treeOf(entries = []) {
  const tree = new Map([["", { dir: true, time: Date.now() }]]);
  for (const [path, bytes] of entries) {
    const at = checkPath(path);
    for (let parent = parentOf(at); parent !== "" && !tree.has(parent); parent = parentOf(parent)) tree.set(parent, { dir: true, time: Date.now() });
    tree.set(at, bytes === null ? { dir: true, time: Date.now() } : { data: bytes.slice(), size: bytes.length, time: Date.now() });
  }
  return tree;
}
export const contentOf = (node) => node.data.subarray(0, node.size);
export const bytesHeld = (tree) => { let sum = 0; for (const node of tree.values()) if (!node.dir) sum += node.size; return sum; };

/**
 * One change to a tree, the same here and on the page: { op, path, ... }.
 *   write { at, bytes }   bytes at an offset, the file made if absent and grown as needed
 *   size  { size }        the file cut or grown (with zeros) to size
 *   create                an empty file, if there is none
 *   mkdir | unlink | rmdir
 *   rename { to }         a file, or a folder with everything in it
 */
export function applyOp(tree, op) {
  const now = Date.now();
  const file = () => {
    let node = tree.get(op.path);
    if (!node) tree.set(op.path, (node = { data: new Uint8Array(0), size: 0, time: now }));
    return node;
  };
  const room = (node, length) => {
    if (length <= node.data.length) return;
    const data = new Uint8Array(Math.max(length, node.data.length * 2, 64));
    data.set(node.data.subarray(0, node.size));
    node.data = data;
  };
  switch (op.op) {
    case "write": {
      const node = file();
      room(node, op.at + op.bytes.length);
      if (op.at > node.size) node.data.fill(0, node.size, op.at);
      node.data.set(op.bytes, op.at);
      node.size = Math.max(node.size, op.at + op.bytes.length);
      node.time = now;
      delete node.mtime;
      return;
    }
    case "size": {
      const node = file();
      room(node, op.size);
      if (op.size > node.size) node.data.fill(0, node.size, op.size);
      node.size = op.size;
      node.time = now;
      delete node.mtime;
      return;
    }
    case "create": file(); return;
    case "mkdir": tree.set(op.path, { dir: true, time: now }); return;
    case "unlink": case "rmdir": tree.delete(op.path); return;
    case "rename": {
      const moved = [...tree].filter(([path]) => path !== "" && under(path, op.path));
      for (const [path] of [...tree]) if (path !== "" && under(path, op.to)) tree.delete(path);
      for (const [path] of moved) tree.delete(path);
      for (const [path, node] of moved) tree.set(op.to + path.slice(op.path.length), node);
      return;
    }
    default: refuse("wasi.op", `no such change ${op.op}`);
  }
}

// ---- The host ----

/** A run refused because a call would have to wait and this engine cannot suspend the program. */
export const blocking = (what) => Object.assign(new Error(`${what} would wait, and this engine cannot suspend a program (no WebAssembly JSPI): a blocking call is refused`), { code: "wasi.blocking" });

/** The program asked to exit: thrown through the program to the caller of run. */
export class Exit extends Error {
  constructor(code) { super(`exit ${code}`); this.exitCode = code; }
}

/**
 * The WASI imports for one program.
 *   args, env          its arguments (the first its name) and its environment, as [[name, value]]
 *   stdin              { chunks: [bytes], closed }: input given up front; more comes by input() and end()
 *   tree               the workspace (treeOf), or null for a program with no preopen
 *   output(fd, bytes)  each write to stdout (1) and stderr (2), as it happens
 *   change(op)         each change to the tree, after it is applied here
 *   refused(path)      each path refused as outside the workspace
 *   jspi               a call that must wait answers with a promise (the program is suspended), instead of refusing
 *   cwd                the program's initial directory, a workspace path ("" its root), as wasi:cli/environment says it
 * Gives { imports, input(bytes), end(), streams }: `streams` makes the host's own wasi:io streams and pollables from a
 * source or a sink (as stdin's and stdout's are made), for another interface whose resources are streams (wasi:http).
 */
export function wasiHost({ args = [], env = [], stdin = { chunks: [], closed: true }, tree = null, output = () => {}, change = () => {}, refused = () => {}, jspi = false, cwd = "" } = {}) {
  // wasi:io
  class IoError {
    constructor(message, code = undefined) { this.message = message; this.code = code; }
    toDebugString() { return this.message; }
  }
  const failed = (message, code) => ({ tag: "last-operation-failed", val: new IoError(message, code) });
  const CLOSED = { tag: "closed" };

  class Pollable {
    #ready; #wait;
    constructor(ready, wait) { this.#ready = ready; this.#wait = wait; }
    ready() { return this.#ready(); }
    block() {
      if (this.#ready()) return undefined;
      if (!jspi) throw blocking("a wait on a pollable");
      return this.#wait().then(() => this.block());
    }
    static wait(pollable) { return pollable.#wait(); }
  }
  const always = () => new Pollable(() => true, () => Promise.resolve());
  function poll(list) {
    const ready = [];
    list.forEach((pollable, i) => { if (pollable.ready()) ready.push(i); });
    if (ready.length > 0) return new Uint32Array(ready);
    if (!jspi) throw blocking("a poll");
    return Promise.race(list.map((pollable) => Pollable.wait(pollable))).then(() => poll(list));
  }

  // A source is { read(n) -> bytes (empty: nothing yet) | throws CLOSED, ready(), wait() }.
  class InputStream {
    #source;
    constructor(source) { this.#source = source; }
    read(length) { return this.#source.read(Number(length > 0x7fffffffn ? 0x7fffffffn : length)); }
    blockingRead(length) {
      if (this.#source.ready()) return this.read(length);
      if (!jspi) throw blocking("a read of input that has not come");
      return this.#source.wait().then(() => this.blockingRead(length));
    }
    skip(length) { return BigInt(this.read(length).length); }
    blockingSkip(length) { const got = this.blockingRead(length); return got instanceof Promise ? got.then((bytes) => BigInt(bytes.length)) : BigInt(got.length); }
    subscribe() { return new Pollable(() => this.#source.ready(), () => this.#source.wait()); }
  }
  // A sink is { write(bytes) | throws }.
  class OutputStream {
    #sink;
    constructor(sink) { this.#sink = sink; }
    checkWrite() { return 1048576n; }
    write(contents) { this.#sink.write(contents); }
    blockingWriteAndFlush(contents) { this.#sink.write(contents); }
    flush() {}
    blockingFlush() {}
    subscribe() { return always(); }
    writeZeroes(length) { this.#sink.write(new Uint8Array(Number(length))); }
    blockingWriteZeroesAndFlush(length) { this.writeZeroes(length); }
    splice(source, length) { const bytes = source.read(length); this.#sink.write(bytes); return BigInt(bytes.length); }
    blockingSplice(source, length) {
      const got = source.blockingRead(length);
      const put = (bytes) => { this.#sink.write(bytes); return BigInt(bytes.length); };
      return got instanceof Promise ? got.then(put) : put(got);
    }
  }

  // wasi:cli
  const input = { chunks: stdin.chunks.map((chunk) => chunk.slice()), closed: stdin.closed, waiting: [] };
  const wake = () => { const waiting = input.waiting; input.waiting = []; for (const done of waiting) done(); };
  const stdinSource = {
    ready: () => input.chunks.length > 0 || input.closed,
    wait: () => new Promise((done) => input.waiting.push(done)),
    read(n) {
      if (input.chunks.length === 0) { if (input.closed) throw CLOSED; return new Uint8Array(0); }
      const chunk = input.chunks[0];
      if (chunk.length <= n) { input.chunks.shift(); return chunk; }
      input.chunks[0] = chunk.subarray(n);
      return chunk.slice(0, n);
    },
  };
  const stdinStream = new InputStream(stdinSource);
  const stdoutStream = new OutputStream({ write: (bytes) => output(1, bytes.slice()) });
  const stderrStream = new OutputStream({ write: (bytes) => output(2, bytes.slice()) });
  class TerminalInput {}
  class TerminalOutput {}

  // wasi:clocks
  const origin = typeof performance !== "undefined" ? performance : { now: () => Date.now() };
  const monotonicNow = () => BigInt(Math.round(origin.now() * 1e6));
  const at = (deadline) => new Pollable(() => monotonicNow() >= deadline, () => new Promise((done) => setTimeout(done, Math.max(0, Math.ceil(Number(deadline - monotonicNow()) / 1e6)))));
  const datetime = (ms) => ({ seconds: BigInt(Math.floor(ms / 1000)), nanoseconds: Math.floor((ms % 1000) * 1e6) });

  // wasi:random
  const randomBytes = (length) => {
    const bytes = new Uint8Array(Number(length));
    for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(bytes.length, i + 65536)));
    return bytes;
  };
  const randomU64 = () => new DataView(randomBytes(8).buffer).getBigUint64(0, true);

  // wasi:filesystem
  const READ_WRITE = Object.freeze({ read: true, write: true, mutateDirectory: true });
  const typeOf = (node) => (node.dir ? "directory" : "regular-file");
  // A node's times: when it last changed (`time`, ms), unless a program set its access or modification time (ns),
  // which is kept for the run (the workspace keeps no times).
  const nanos = (ms) => BigInt(Math.round(ms * 1e6));
  const stamp = (ns) => ({ seconds: ns / 1000000000n, nanoseconds: Number(ns % 1000000000n) });
  const statOf = (node) => ({ type: typeOf(node), linkCount: 1n, size: BigInt(node.dir ? 0 : node.size), dataAccessTimestamp: stamp(node.atime ?? nanos(node.time)), dataModificationTimestamp: stamp(node.mtime ?? nanos(node.time)), statusChangeTimestamp: datetime(node.time) });
  const setTimesOf = (node, access, modification) => {
    const of = (given, kept) => (given?.tag === "now" ? nanos(Date.now()) : given?.tag === "timestamp" ? BigInt(given.val.seconds) * 1000000000n + BigInt(given.val.nanoseconds) : kept);
    const [atime, mtime] = [of(access, node.atime), of(modification, node.mtime)];
    if (atime !== undefined) node.atime = atime;
    if (mtime !== undefined) node.mtime = mtime;
  };
  const apply = (op) => { applyOp(tree, op); change(op); };
  const nodeAt = (path) => tree.get(path) ?? null;
  const roomFor = (node, at, length) => {
    const grows = Math.max(0, at + length - (node ? node.size : 0));
    if (grows > 0 && bytesHeld(tree) + grows > FILES_MAXIMUM) throw "insufficient-space";
  };
  const fileSink = (path, start, append) => {
    let offset = start;
    return {
      write(bytes) {
        const node = nodeAt(path);
        if (!node || node.dir) throw failed(`${path} is gone`, "no-entry");
        const where = append ? node.size : offset;
        try { roomFor(node, where, bytes.length); } catch (code) { throw failed(`no room for ${bytes.length} bytes`, code); }
        apply({ op: "write", path, at: where, bytes: bytes.slice() });
        offset = where + bytes.length;
      },
    };
  };
  const fileSource = (path, start) => {
    let offset = start;
    return {
      ready: () => true,
      wait: () => Promise.resolve(),
      read(n) {
        const node = nodeAt(path);
        if (!node || node.dir) throw failed(`${path} is gone`, "no-entry");
        if (offset >= node.size) throw CLOSED;
        const bytes = node.data.slice(offset, Math.min(node.size, offset + n));
        offset += bytes.length;
        return bytes;
      },
    };
  };

  class DirectoryEntryStream {
    #entries;
    constructor(entries) { this.#entries = entries; }
    readDirectoryEntry() { return this.#entries.shift(); }
  }

  class Descriptor {
    #path; #flags;
    constructor(path, flags) { this.#path = path; this.#flags = flags; }
    #node() { const node = nodeAt(this.#path); if (!node) throw "no-entry"; return node; }
    #folder() { const node = this.#node(); if (!node.dir) throw "not-directory"; }
    // A path from this folder, held by the workspace's rule. An absolute path, or one that could leave the folder, is refused.
    // A ".." steps back over a name the path itself gave, never above this folder (as cap-std holds a path to the
    // folder it is resolved from): "a/../b" is "b", and ".." or "a/../.." is refused like any path that leaves it.
    #resolve(path) {
      if (typeof path !== "string" || path.includes("\0")) throw "invalid";
      if (path.startsWith("/")) { refused(path); throw "not-permitted"; }
      const segments = [];
      for (const segment of path.split("/")) {
        if (segment === "" || segment === ".") continue;
        if (segment !== "..") { segments.push(segment); continue; }
        if (segments.length === 0) { refused(path); throw "not-permitted"; }
        segments.pop();
      }
      const joined = [this.#path, ...segments].filter((segment) => segment !== "").join("/");
      try { return checkPath(joined); } catch { refused(path); throw "not-permitted"; }
    }
    #at(path) { this.#folder(); return this.#resolve(path); }
    // A path that ends in "/" names a folder: a file there is not-directory.
    #folderOnly(path, node) { if (node && !node.dir && /\/\.?$/.test(path)) throw "not-directory"; }
    #mutable() { if (!this.#flags.mutateDirectory) throw "read-only"; }

    readViaStream(offset) { if (this.#node().dir) throw "is-directory"; if (!this.#flags.read) throw "bad-descriptor"; return new InputStream(fileSource(this.#path, Number(offset))); }
    writeViaStream(offset) { if (this.#node().dir) throw "is-directory"; if (!this.#flags.write) throw "bad-descriptor"; return new OutputStream(fileSink(this.#path, Number(offset), false)); }
    appendViaStream() { if (this.#node().dir) throw "is-directory"; if (!this.#flags.write) throw "bad-descriptor"; return new OutputStream(fileSink(this.#path, 0, true)); }
    advise() {}
    syncData() {}
    sync() {}
    getFlags() { return { ...this.#flags }; }
    getType() { return typeOf(this.#node()); }
    setSize(size) {
      const node = this.#node();
      if (node.dir) throw "is-directory";
      if (!this.#flags.write) throw "bad-descriptor";
      roomFor(node, 0, Number(size));
      apply({ op: "size", path: this.#path, size: Number(size) });
    }
    setTimes(access, modification) { setTimesOf(this.#node(), access, modification); }
    read(length, offset) {
      const node = this.#node();
      if (node.dir) throw "is-directory";
      if (!this.#flags.read) throw "bad-descriptor";
      const from = Number(offset);
      const bytes = from >= node.size ? new Uint8Array(0) : node.data.slice(from, Math.min(node.size, from + Number(length)));
      return [bytes, from + bytes.length >= node.size];
    }
    write(buffer, offset) {
      const node = this.#node();
      if (node.dir) throw "is-directory";
      if (!this.#flags.write) throw "bad-descriptor";
      roomFor(node, Number(offset), buffer.length);
      apply({ op: "write", path: this.#path, at: Number(offset), bytes: buffer.slice() });
      return BigInt(buffer.length);
    }
    readDirectory() {
      this.#folder();
      const prefix = this.#path === "" ? "" : `${this.#path}/`;
      const entries = [...tree].filter(([path]) => path !== "" && path.startsWith(prefix) && !path.slice(prefix.length).includes("/")).map(([path, node]) => ({ type: typeOf(node), name: path.slice(prefix.length) })).sort((a, b) => (a.name < b.name ? -1 : 1));
      return new DirectoryEntryStream(entries);
    }
    createDirectoryAt(path) {
      const at = this.#at(path);
      this.#mutable();
      if (at === "" || nodeAt(at)) throw "exist";
      const parent = nodeAt(parentOf(at));
      if (!parent) throw "no-entry";
      if (!parent.dir) throw "not-directory";
      apply({ op: "mkdir", path: at });
    }
    stat() { return statOf(this.#node()); }
    statAt(pathFlags, path) { const node = nodeAt(this.#at(path)); if (!node) throw "no-entry"; this.#folderOnly(path, node); return statOf(node); }
    setTimesAt(pathFlags, path, access, modification) { const node = nodeAt(this.#at(path)); if (!node) throw "no-entry"; this.#folderOnly(path, node); setTimesOf(node, access, modification); }
    linkAt() { throw "not-permitted"; }
    symlinkAt() { throw "not-permitted"; }
    readlinkAt(path) { if (!nodeAt(this.#at(path))) throw "no-entry"; throw "invalid"; }
    openAt(pathFlags, path, openFlags, flags) {
      const at = this.#at(path);
      let node = nodeAt(at);
      this.#folderOnly(path, node);
      if (node && openFlags.create && openFlags.exclusive) throw "exist";
      if (!node) {
        if (!openFlags.create || openFlags.directory) throw "no-entry";
        this.#mutable();
        const parent = nodeAt(parentOf(at));
        if (!parent) throw "no-entry";
        if (!parent.dir) throw "not-directory";
        apply({ op: "create", path: at });
        node = nodeAt(at);
      }
      if (openFlags.directory && !node.dir) throw "not-directory";
      if (node.dir && (flags.write || openFlags.truncate)) throw "is-directory";
      if ((flags.write || flags.mutateDirectory) && !this.#flags.mutateDirectory) throw "read-only";
      if (openFlags.truncate && node.size !== 0) apply({ op: "size", path: at, size: 0 });
      // A folder opened from a folder may change what is in it as its parent may, whatever flags it was asked with (as
      // wasmtime's host gives it its parent's permissions): the preview 1 adapter never asks for mutate-directory.
      return new Descriptor(at, { read: Boolean(flags.read) || node.dir === true, write: Boolean(flags.write), mutateDirectory: node.dir === true && this.#flags.mutateDirectory, fileIntegritySync: Boolean(flags.fileIntegritySync), dataIntegritySync: Boolean(flags.dataIntegritySync), requestedWriteSync: Boolean(flags.requestedWriteSync) });
    }
    removeDirectoryAt(path) {
      const at = this.#at(path);
      this.#mutable();
      if (at === "") throw "access";
      const node = nodeAt(at);
      if (!node) throw "no-entry";
      if (!node.dir) throw "not-directory";
      for (const other of tree.keys()) if (other !== at && under(other, at)) throw "not-empty";
      apply({ op: "rmdir", path: at });
    }
    renameAt(oldPath, newDescriptor, newPath) {
      const from = this.#at(oldPath);
      const to = newDescriptor.#at(newPath);
      this.#mutable();
      newDescriptor.#mutable();
      if (from === "" || to === "") throw "access";
      const node = nodeAt(from);
      if (!node) throw "no-entry";
      const parent = nodeAt(parentOf(to));
      if (!parent) throw "no-entry";
      if (!parent.dir) throw "not-directory";
      if (from === to) return;
      if (node.dir && under(to, from)) throw "invalid";
      const target = nodeAt(to);
      if (target) {
        if (target.dir && !node.dir) throw "is-directory";
        if (!target.dir && node.dir) throw "not-directory";
        if (target.dir) for (const other of tree.keys()) if (other !== to && under(other, to)) throw "not-empty";
      }
      apply({ op: "rename", path: from, to });
    }
    unlinkFileAt(path) {
      const at = this.#at(path);
      this.#mutable();
      const node = nodeAt(at);
      if (!node) throw "no-entry";
      this.#folderOnly(path, node);
      if (node.dir) throw "is-directory";
      apply({ op: "unlink", path: at });
    }
    isSameObject(other) { return other instanceof Descriptor && other.#path === this.#path; }
    metadataHash() { return hashOf(this.#path, this.#node()); }
    metadataHashAt(pathFlags, path) { const at = this.#at(path); const node = nodeAt(at); if (!node) throw "no-entry"; return hashOf(at, node); }
  }
  const hashOf = (path, node) => {
    let lower = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(path)) lower = BigInt.asUintN(64, (lower ^ BigInt(byte)) * 0x100000001b3n);
    return { lower, upper: BigInt(node.time) };
  };
  const preopens = tree === null ? [] : [[new Descriptor("", READ_WRITE), PREOPEN]];

  const imports = {
    "wasi:cli/environment": { getEnvironment: () => env.map(([name, value]) => [name, value]), getArguments: () => [...args], initialCwd: () => (tree === null ? undefined : `${PREOPEN}${cwd}`) },
    "wasi:cli/exit": { exit: (status) => { throw new Exit(status?.tag === "err" ? 1 : 0); }, exitWithCode: (code) => { throw new Exit(code & 0xff); } },
    "wasi:cli/stdin": { getStdin: () => stdinStream },
    "wasi:cli/stdout": { getStdout: () => stdoutStream },
    "wasi:cli/stderr": { getStderr: () => stderrStream },
    "wasi:cli/terminal-input": { TerminalInput },
    "wasi:cli/terminal-output": { TerminalOutput },
    "wasi:cli/terminal-stdin": { getTerminalStdin: () => undefined },
    "wasi:cli/terminal-stdout": { getTerminalStdout: () => undefined },
    "wasi:cli/terminal-stderr": { getTerminalStderr: () => undefined },
    "wasi:io/error": { Error: IoError },
    "wasi:io/poll": { Pollable, poll },
    "wasi:io/streams": { InputStream, OutputStream },
    "wasi:clocks/monotonic-clock": { now: monotonicNow, resolution: () => 1000n, subscribeInstant: (when) => at(when), subscribeDuration: (duration) => at(monotonicNow() + duration) },
    "wasi:clocks/wall-clock": { now: () => datetime(Date.now()), resolution: () => ({ seconds: 0n, nanoseconds: 1000000 }) },
    "wasi:random/random": { getRandomBytes: randomBytes, getRandomU64: randomU64 },
    "wasi:random/insecure": { getInsecureRandomBytes: randomBytes, getInsecureRandomU64: randomU64 },
    "wasi:random/insecure-seed": { insecureSeed: () => [randomU64(), randomU64()] },
    "wasi:filesystem/preopens": { getDirectories: () => (tree === null ? [] : preopens) },
    "wasi:filesystem/types": { Descriptor, DirectoryEntryStream, filesystemErrorCode: (error) => (error instanceof IoError ? error.code : undefined) },
  };
  return {
    imports,
    streams: Object.freeze({ input: (source) => new InputStream(source), output: (sink) => new OutputStream(sink), pollable: (ready, wait) => new Pollable(ready, wait), closed: () => CLOSED, failed, IoError }),
    input(bytes) { if (input.closed) return; input.chunks.push(bytes.slice()); wake(); },
    end() { input.closed = true; wake(); },
  };
}
