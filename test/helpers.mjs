// Shared by the tests: the kernel as the shell opens it, and a reference that
// reads each kernel's original spec and applies its rules directly. The specs
// in test/specs/ are the statements the LexLean model was first rendered from;
// the reference shares no code with the holo, so agreement means something.
import { readFile } from "node:fs/promises";
import { onDemandOf, openKernels } from "../kernel.mjs";

export const at = (path) => new URL(path, import.meta.url);
export const bytes = async (path) => new Uint8Array(await readFile(at(path)));
export const json = async (path) => JSON.parse(await readFile(at(path), "utf8"));

export const SPECS = {
  launchVerdict: "./specs/launch-verdict.json",
  admission: "./specs/admission.json",
  capabilityGate: "./specs/capability-gate.json",
  ideBoundary: "./specs/ide-boundary.json",
  programImports: "./specs/program-imports.json",
  process: "./specs/process.json",
  command: "./specs/command.json",
  routing: "./specs/routing.json",
};

export const pinned = await json("../kernels/kernel.json");

/** The on-demand kernels the pin names, each read from disk when it is first asked. */
export const onDemand = () => onDemandOf(pinned, (path) => bytes(`../${path}`));

export const kernels = await openKernels({ holoBytes: await bytes(`../${pinned.holo}`), pin: pinned.blake3, sha256: pinned.sha256, onDemand: onDemand() });

const holds = (condition, request) => {
  const left = request[condition.field];
  const right = typeof condition.value === "object" ? request[condition.value.field] : condition.value;
  switch (condition.op) {
    case "is": case "=": return left === right;
    case "is not": case "!=": return left !== right;
    case "<": return left < right;
    case "<=": return left <= right;
    case ">": return left > right;
    case ">=": return left >= right;
    default: throw new Error(`unknown operator ${condition.op}`);
  }
};

/** The spec's own rules, first match decides. */
export const reference = (spec) => (request) => (spec.rules.find((rule) => rule.when.every((c) => holds(c, request))) ?? { then: spec.otherwise }).then;

/** Every request a spec of choices admits, as { field: value } objects. */
export function everyRequest(spec) {
  let requests = [{}];
  for (const field of spec.fields) {
    if (field.kind !== "choice") throw new Error(`${field.name} is not a choice; enumerate it by hand`);
    requests = requests.flatMap((r) => field.values.map((v) => ({ ...r, [field.name]: v })));
  }
  return requests;
}
export const line = (spec, request) => spec.fields.map((f) => request[f.name]).join(" ");
