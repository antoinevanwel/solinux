// Keydowns -> tty bytes, as xterm sends them (the guest runs with
// TERM=xterm-256color). Pure: the terminal component decides what to do with
// the result, so this runs under `sol test` with no window.
//
// Printable characters are not here: they arrive through onTextInput, and a
// keydown only matters for named keys and for Ctrl/Alt chords.

import type { KeyEvent } from "@solidrt/core";

export type KeyLike = Pick<KeyEvent, "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey">;

// Paste chords: Ctrl+Shift+V and Shift+Insert as Linux terminals have them
// (plain Ctrl+V stays ^V for the guest), and Cmd+V on macOS.
export function isPasteChord(e: KeyLike): boolean {
  let v = e.key === "v" || e.key === "V";
  return (
    (v && e.ctrlKey && e.shiftKey && !e.altKey) ||
    (v && e.metaKey && !e.ctrlKey) ||
    (e.key === "Insert" && e.shiftKey && !e.ctrlKey)
  );
}

// Font zoom chords, as GUI terminals have them: Ctrl (Cmd on macOS) with
// = or + to zoom in, - to zoom out, 0 to reset (+ is Shift+= on most
// layouts). None of these has a control code, so the guest never saw them.
// Not "_": Ctrl+_ is ^_, readline's undo. Returns the step, 0 for reset,
// undefined for any other key.
export function zoomChord(e: KeyLike): 1 | -1 | 0 | undefined {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return undefined;
  if (e.key === "=" || e.key === "+") return 1;
  if (e.key === "-") return -1;
  if (e.key === "0" || e.key === ")") return 0;
  return undefined;
}

// W3C KeyboardEvent.key values -> tty byte sequences.
// Numpad keys need no entries of their own: NumpadEnter arrives as "Enter",
// and with NumLock off the navigation cluster arrives as ArrowUp/Home/etc.
const KEYSEQ: Record<string, string> = {
  Enter: "\r",
  Backspace: "\x7f",
  Tab: "\t",
  Escape: "\x1b",
  Insert: "\x1b[2~",
  Delete: "\x1b[3~",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
};

// The cursor keys' final bytes. They go out as CSI (ESC [ A) normally and as
// SS3 (ESC O A) once the guest enables application cursor keys (DECCKM) -
// which curses programs do whenever terminfo says the terminal is an xterm,
// and then they recognize only the SS3 form.
const CURSOR_KEYS: Record<string, string> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
};

// The bytes a keydown sends to the guest, or undefined for a key the terminal
// does not translate (it should keep bubbling). Paste chords are not handled
// here; check isPasteChord first.
export function keyBytes(e: KeyLike, appCursorKeys: boolean): string | Uint8Array | undefined {
  let final = CURSOR_KEYS[e.key];
  if (final) return (appCursorKeys ? "\x1bO" : "\x1b[") + final;
  let seq = KEYSEQ[e.key];
  if (seq) return seq;
  if (e.key.length !== 1) return undefined;
  if (e.ctrlKey) {
    let c = e.key.toUpperCase().charCodeAt(0);
    if (c >= 64 && c <= 95) return new Uint8Array([c & 31]);
    if (e.key === " ") return new Uint8Array([0]);
    return undefined;
  }
  // W3C key values already reflect Shift ("A", "@"), so send verbatim.
  if (e.altKey) return "\x1b" + e.key;
  return undefined;
}
