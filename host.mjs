// The host: what a holospace may do, and nothing more. Every operation here
// asks a kernel and does what it answers:
//   identity      provisioning identity (guarantees 21, 22): computed here, tested
//   lifecycle     start, suspend, resume, terminate            (guarantees 1 to 6)
//   isolation     which stored item a holospace may touch     (guarantees 7 to 9)
//   capability    read, write, network, secrets, exec, show   (guarantees 17 to 20)
// State is in memory: this is the decision path, not yet a durable store.
import { blake3, blake3Hex } from "./vendor/prism-code/src/blake3.mjs";

const enc = new TextEncoder();
export const ARCHITECTURES = Object.freeze(["riscv64", "aarch64", "x86_64"]);
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** Canonical JSON: keys sorted at every level, no spacing, so key order and whitespace never change the bytes. */
export function canonical(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) refuse("identity.number", "a definition holds whole numbers only");
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  refuse("identity.value", `a definition cannot hold a ${typeof value}`);
}

/**
 * The bytes a holospace's identity is the hash of: one architecture byte, then
 * the 32-byte BLAKE3 of the canonical encoding of its definition. This is the
 * encoding the kernel's identity theorems are about (HolospaceIdentity): read
 * as a number it is arch * 2^256 + digest, and different architectures or
 * digests never give the same bytes.
 */
export function preimageOf(definition, arch) {
  const index = ARCHITECTURES.indexOf(arch);
  if (index < 0) refuse("identity.arch", `${arch} is not one of ${ARCHITECTURES.join(", ")}`);
  if (definition === null || typeof definition !== "object" || Array.isArray(definition)) refuse("identity.definition", "a definition is an object");
  const bytes = new Uint8Array(33);
  bytes[0] = index;
  bytes.set(blake3(enc.encode(canonical(definition))), 1);
  return bytes;
}

/** The identity of a holospace: the BLAKE3 of preimageOf. That BLAKE3 has no collisions is assumed. */
export function identityOf(definition, arch) {
  return `blake3:${blake3Hex(preimageOf(definition, arch))}`;
}

/**
 * One holospace's life. The kernel answers each action from the phase, the
 * number of the latest snapshot, and the number of the snapshot offered for a
 * resume; this applies what the answer means, which is the next state the
 * model defines (lifecycleNextPhase, lifecycleNextSaved). `chosen` defaults to
 * the latest snapshot; the kernel refuses a resume offered any other.
 */
export function lifeOf(kernels) {
  let phase = "provisioned";
  let saved = 0;
  const step = async (action, chosen = saved) => {
    const answer = await kernels.lifecycle.decide(`${phase} ${saved} ${chosen} ${action}`);
    if (answer === "started" || answer === "resumed") phase = "running";
    else if (answer === "paused") { phase = "suspended"; saved += 1; }
    else if (answer === "ended") phase = "terminated";
    return answer;
  };
  return Object.freeze({ step, get state() { return { phase, saved }; } });
}

const RESOURCES = ["show", "read", "write", "network", "secrets", "exec"];
const yes = (flag) => (flag ? "yes" : "no");

/**
 * A host over the kernels. `grants` is the user's decisions, an input:
 * grants.granted(id, resource, target) and grants.denied(id, resource, target).
 */
export function createHost(kernels, { grants = { granted: () => false, denied: () => false } } = {}) {
  const spaces = new Map(); // identity -> holospace
  const privateState = new Map(); // `${identity}/${key}` -> value
  const content = new Map(); // content name -> bytes, written only by admit()
  const snapshots = new Map(); // `${identity}#${n}` -> the private state at suspend n
  const log = [];
  const say = (kernel, request, answer) => { log.push({ kernel, request, answer }); return answer; };

  /** A new holospace, or the one this definition and architecture already name. */
  function provision(definition, arch, { capabilities = [], scopes = {}, trusted = false } = {}) {
    const id = identityOf(definition, arch);
    if (spaces.has(id)) return spaces.get(id);
    // The isolation model stands numbers in for identities: one number per identity, never reused.
    const space = Object.freeze({ id, arch, index: spaces.size, capabilities: Object.freeze([...capabilities]), scopes: Object.freeze({ ...scopes }), trusted, life: lifeOf(kernels) });
    spaces.set(id, space);
    return space;
  }
  const known = (space) => (spaces.get(space?.id) === space ? space : refuse("host.unknown", "not a holospace of this host"));

  /** The capability gate's answer for one use of a resource. Nothing proceeds on "deny" or "ask". */
  async function gate(space, resource, target = "", route = "tab") {
    known(space);
    if (!RESOURCES.includes(resource)) refuse("host.resource", `${resource} is not a resource`);
    const scope = space.scopes[resource];
    const inscope = scope === undefined ? false : scope.some((prefix) => String(target).startsWith(prefix));
    const request = [resource, yes(space.capabilities.includes(resource)), yes(grants.denied(space.id, resource, target)), yes(space.trusted), yes(inscope), yes(grants.granted(space.id, resource, target)), route].join(" ");
    return say("capabilityGate", request, await kernels.capabilityGate.decide(request));
  }

  /** start, suspend, resume or terminate. The kernel answers; the host does what the answer means. */
  async function lifecycle(space, action, snapshot = space.life.state.saved) {
    known(space);
    // `snapshot` is the number of the snapshot a resume would restore: the latest, unless a caller offers another.
    const answer = say("lifecycle", action, await space.life.step(action, snapshot));
    const mine = [...privateState].filter(([key]) => key.startsWith(`${space.id}/`));
    if (answer === "paused") snapshots.set(`${space.id}#${space.life.state.saved}`, new Map(mine));
    if (answer === "resumed") {
      // Resume uses the most recent snapshot: the one the kernel's own count names.
      for (const [key] of mine) privateState.delete(key);
      for (const [key, value] of snapshots.get(`${space.id}#${space.life.state.saved}`)) privateState.set(key, value);
    }
    if (answer === "ended") for (const [key] of mine) privateState.delete(key);
    return answer;
  }
  const running = (space) => space.life.state.phase === "running" || refuse("host.not-running", `the holospace is ${space.life.state.phase}`);

  /** Isolation, then the capability gate. Both must allow. */
  async function access(space, owner, kind, op, key) {
    known(space); known(owner); running(space);
    const request = `${space.index} ${owner.index} ${kind} ${op}`;
    if (say("isolation", request, await kernels.isolation.decide(request)) !== "allow") refuse("host.isolated", `isolation refused ${op} of ${kind} state`);
    const gated = await gate(space, op, key);
    if (gated !== "allow") refuse(`host.gate.${gated}`, `the capability gate answered ${gated} for ${op} ${key}`);
  }
  // Every durable key of private state is derived from the owner's identity.
  const keyOf = (owner, key) => `${owner.id}/${key}`;

  const JOURNAL = "journal";
  /**
   * The runtime's record of what a holospace's app was asked and answered: part
   * of the holospace's private state, so it is kept under its identity, taken
   * into each snapshot and discarded at terminate. Writing it is the runtime's
   * act, not the guest's, so isolation is asked and the capability gate is not.
   */
  async function record(space, entry) {
    known(space); running(space);
    const request = `${space.index} ${space.index} private write`;
    if (say("isolation", request, await kernels.isolation.decide(request)) !== "allow") refuse("host.isolated", "isolation refused the journal");
    const next = [...(privateState.get(keyOf(space, JOURNAL)) ?? []), entry];
    privateState.set(keyOf(space, JOURNAL), next);
    return next.length;
  }
  /** The journal as it stands: empty for a holospace that is not running. */
  const journalOf = (space) => (known(space).life.state.phase === "running" ? [...(privateState.get(keyOf(space, JOURNAL)) ?? [])] : []);

  return Object.freeze({
    provision, gate, lifecycle, log, record, journalOf,
    /** Read one item of a holospace's private state. `owner` defaults to the reader. */
    async read(space, key, owner = space) { await access(space, owner, "private", "read", key); return privateState.get(keyOf(owner, key)); },
    async write(space, key, value, owner = space) { await access(space, owner, "private", "write", key); privateState.set(keyOf(owner, key), value); },
    /** Shared content by name. It is never written here: only admit() adds it. */
    async readContent(space, name) { await access(space, space, "content", "read", name); return content.get(name); },
    async writeContent(space, name, bytes) { await access(space, space, "content", "write", name); content.set(name, bytes); },
    /** What fetchByName returned goes in under its key. */
    admit({ key, bytes }) { content.set(key, bytes); return key; },
    /**
     * A connection for a holospace. Returns { answer, serverless }: it may be
     * opened only on "allow" (from the tab itself) or "relayed" (through an
     * extension or a node, which is never called serverless).
     */
    async connect(space, target, route = "tab") {
      known(space); running(space);
      const answer = await gate(space, "network", target, route);
      return { answer, open: answer === "allow" || answer === "relayed", serverless: answer === "allow" };
    },
  });
}
