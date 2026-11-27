// A machine's display on a canvas: what its framebuffer shows, drawn as it changes, and the canvas's
// keyboard and pointer handed to the machine as its virtio keyboard and tablet (evdev events).
//
// attachDisplay(canvas, display, { onFrame }) with `display` from startMachine (machine-app.mjs); onFrame(frame)
// is told of each frame drawn. Gives { stop() }.
// The canvas takes keys while it has focus; the pointer's place is scaled to the tablet's 0..32767.

const EV_SYN = 0, EV_KEY = 1, EV_REL = 2, EV_ABS = 3;
const KEYBOARD = 0, TABLET = 1;
const TABLET_MAX = 0x7fff;
const REL_WHEEL = 8;
const BUTTONS = [0x110, 0x112, 0x111]; // BTN_LEFT, BTN_MIDDLE, BTN_RIGHT by MouseEvent.button
const FRAME_MS = 50;

// KeyboardEvent.code to Linux's key codes (input-event-codes.h).
const row = (codes, first) => Object.fromEntries(codes.map((c, i) => [c, first + i]));
export const KEYCODES = {
  Escape: 1, ...row(["Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9", "Digit0", "Minus", "Equal", "Backspace", "Tab"], 2),
  ...row(["KeyQ", "KeyW", "KeyE", "KeyR", "KeyT", "KeyY", "KeyU", "KeyI", "KeyO", "KeyP", "BracketLeft", "BracketRight", "Enter", "ControlLeft"], 16),
  ...row(["KeyA", "KeyS", "KeyD", "KeyF", "KeyG", "KeyH", "KeyJ", "KeyK", "KeyL", "Semicolon", "Quote", "Backquote", "ShiftLeft", "Backslash"], 30),
  ...row(["KeyZ", "KeyX", "KeyC", "KeyV", "KeyB", "KeyN", "KeyM", "Comma", "Period", "Slash", "ShiftRight", "NumpadMultiply", "AltLeft", "Space", "CapsLock"], 44),
  ...row(["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "NumLock", "ScrollLock"], 59),
  ...row(["Numpad7", "Numpad8", "Numpad9", "NumpadSubtract", "Numpad4", "Numpad5", "Numpad6", "NumpadAdd", "Numpad1", "Numpad2", "Numpad3", "Numpad0", "NumpadDecimal"], 71),
  IntlBackslash: 86, F11: 87, F12: 88, NumpadEnter: 96, ControlRight: 97, NumpadDivide: 98, PrintScreen: 99, AltRight: 100,
  Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111,
  Pause: 119, MetaLeft: 125, MetaRight: 126, ContextMenu: 127,
};

// A key event without a code (some on-screen and remote keyboards send only the key): its US key by what it types.
const CODE_OF_KEY = {
  " ": "Space", "-": "Minus", _: "Minus", "=": "Equal", "+": "Equal", "[": "BracketLeft", "{": "BracketLeft", "]": "BracketRight", "}": "BracketRight",
  ";": "Semicolon", ":": "Semicolon", "'": "Quote", '"': "Quote", "`": "Backquote", "~": "Backquote", "\\": "Backslash", "|": "Backslash",
  ",": "Comma", "<": "Comma", ".": "Period", ">": "Period", "/": "Slash", "?": "Slash",
  "!": "Digit1", "@": "Digit2", "#": "Digit3", $: "Digit4", "%": "Digit5", "^": "Digit6", "&": "Digit7", "*": "Digit8", "(": "Digit9", ")": "Digit0",
  Enter: "Enter", Backspace: "Backspace", Tab: "Tab", Escape: "Escape", Shift: "ShiftLeft", Control: "ControlLeft", Alt: "AltLeft",
};

export function attachDisplay(canvas, display, { onFrame = null } = {}) {
  const context = canvas.getContext("2d");
  let stopped = false;
  let timer = null;
  const draw = async () => {
    if (stopped) return;
    const frame = await display.frame().catch(() => null);
    if (frame && !stopped) {
      if (canvas.width !== frame.width || canvas.height !== frame.height) [canvas.width, canvas.height] = [frame.width, frame.height];
      context.putImageData(new ImageData(new Uint8ClampedArray(frame.pixels), frame.width, frame.height), 0, 0);
      onFrame?.(frame);
    }
    if (!stopped) timer = setTimeout(() => requestAnimationFrame(draw), FRAME_MS);
  };
  draw();

  const send = (events) => display.send(events).catch(() => {});
  // The keys pressed and not yet released, by Linux key code.
  const held = new Set();
  const key = (down) => (event) => {
    const code = KEYCODES[event.code] ?? KEYCODES[CODE_OF_KEY[event.key] ?? (/^[a-z]$/i.test(event.key) ? `Key${event.key.toUpperCase()}` : /^\d$/.test(event.key) ? `Digit${event.key}` : "")];
    if (code === undefined) return;
    event.preventDefault();
    // A key that says Shift, Ctrl or Alt is held, without that key's own press having come (on-screen and
    // some mobile keyboards, typed-in text), is sent inside a press and release of it, so "(" is not "9".
    const wrap = down ? [["shiftKey", 42, 54], ["ctrlKey", 29, 97], ["altKey", 56, 100]].filter(([flag, left, right]) => event[flag] && !held.has(left) && !held.has(right) && code !== left && code !== right).map(([, left]) => left) : [];
    if (down) held.add(code); else held.delete(code);
    send([...wrap.map((k) => [KEYBOARD, EV_KEY, k, 1]), [KEYBOARD, EV_KEY, code, down ? (event.repeat ? 2 : 1) : 0], ...wrap.map((k) => [KEYBOARD, EV_KEY, k, 0]), [KEYBOARD, EV_SYN, 0, 0]]);
  };
  const place = (event) => {
    const box = canvas.getBoundingClientRect();
    const x = Math.round(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * TABLET_MAX);
    const y = Math.round(Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)) * TABLET_MAX);
    return [[TABLET, EV_ABS, 0, x], [TABLET, EV_ABS, 1, y]];
  };
  const listeners = {
    keydown: key(true),
    keyup: key(false),
    pointermove: (event) => send([...place(event), [TABLET, EV_SYN, 0, 0]]),
    pointerdown: (event) => {
      canvas.focus();
      canvas.setPointerCapture(event.pointerId);
      const button = BUTTONS[event.button];
      if (button) send([...place(event), [TABLET, EV_KEY, button, 1], [TABLET, EV_SYN, 0, 0]]);
      event.preventDefault();
    },
    pointerup: (event) => {
      const button = BUTTONS[event.button];
      if (button) send([...place(event), [TABLET, EV_KEY, button, 0], [TABLET, EV_SYN, 0, 0]]);
    },
    wheel: (event) => {
      event.preventDefault();
      send([[TABLET, EV_REL, REL_WHEEL, event.deltaY < 0 ? 1 : -1], [TABLET, EV_SYN, 0, 0]]);
    },
    contextmenu: (event) => event.preventDefault(),
  };
  canvas.tabIndex = 0;
  // Only the pointer's moves and releases never cancel what the browser would do; the rest may.
  for (const [name, listener] of Object.entries(listeners)) canvas.addEventListener(name, listener, { passive: name === "pointermove" || name === "pointerup" });
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      for (const [name, listener] of Object.entries(listeners)) canvas.removeEventListener(name, listener);
    },
  };
}
