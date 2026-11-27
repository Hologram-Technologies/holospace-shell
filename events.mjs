// A holospace's events. They report decisions already made, and make none: a listener is told what the launch
// verdict, the build loop (HK-07) or a View's own page already did, after it is done, and nothing it does changes
// that. Each decision is told once, in the order the decisions were made.
//
//   ready       { label }                        an app opened verified and runs: the κ of the build that runs
//   replace     { from, to, carried }            a build verified and proved here replaced the running one
//   kept        { label, reason, why? }          a build was not taken: the reason the judgement gave
//   error       { code, message, label? }        something failed that is not a decision: typed by its code
//   view-error  { kind, message, stack?, path }  the View's page threw, rejected or logged an error (view.mjs)

export const SPACE_EVENTS = Object.freeze(["ready", "replace", "kept", "error", "view-error"]);

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/**
 * Listeners by event type. `on(type, listener)` returns the remover; `emit(type, detail)` tells every listener the
 * same frozen event, `{ ...detail, type }`, in the order they were added, and gives it back. A listener that throws
 * is the listener's own: the others are still told, and the emitter goes on.
 */
export function emitter(types = SPACE_EVENTS) {
  const listeners = new Map(types.map((type) => [type, new Set()]));
  return Object.freeze({
    on(type, listener) {
      if (!listeners.has(type)) refuse("events.type", `${JSON.stringify(type)} is not an event here: ${types.join(", ")}`);
      if (typeof listener !== "function") refuse("events.listener", "a listener is a function");
      const set = listeners.get(type);
      const entry = (event) => listener(event);
      set.add(entry);
      return () => { set.delete(entry); };
    },
    emit(type, detail = {}) {
      if (!listeners.has(type)) refuse("events.type", `${JSON.stringify(type)} is not an event here`);
      const event = Object.freeze({ ...detail, type });
      for (const listener of [...listeners.get(type)]) { try { listener(event); } catch { /* the listener's own */ } }
      return event;
    },
  });
}
