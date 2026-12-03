// A GPU terminal display: a character-cell grid sized to the window, painted
// with one shader pass over a font atlas. It owns the screen model (term.ts),
// the keyboard mapping and the repaint loop, and knows nothing about what
// produces the byte stream - a VM, a pty, a socket, a test fixture all look
// the same from here.
//
// The host wires four things:
//   onReady  - hands back a handle to write output bytes in and read the
//              visible screen back out
//   onInput  - keystrokes and VT replies headed for the host process
//   onResize - the cell grid changed (mount included); tell the process
//   onFrame  - runs at the top of every frame, before the screen is checked
//              for changes, so output produced there paints the same frame.
//              Returns when it next needs a frame: 0 for as soon as possible,
//              a number of ms, or nothing for "not until something happens".
//
// Frames are demand-driven: nothing runs while the screen is idle except a
// timer for the next cursor blink edge or host wake-up. A frame happens when
// the host asks for one (its onFrame return, wake()), on input, on output,
// and on a blink edge.

import { createMemo, createEffect, onCleanup } from "solid-js";
import {
  onFrame,
  requestFrame,
  displayScale,
  windowSize,
  setFocus,
  untrack,
} from "@solidrt/core";
import type { KeyEvent } from "@solidrt/core";
import {
  createMutableTexture,
  createShaderTexture,
  uploadTexture,
  resizeTexture,
  setTargetParams,
  setTargetSize,
} from "@solidrt/core/gpu";

import { createScreen, DEFAULT_BG, type Screen } from "./term";
import { TERMINAL_FRAG } from "./shaders/terminal-frag";
import { glyphFor, type Atlas } from "./atlas";

// W3C KeyboardEvent.key values -> tty byte sequences (vt102-flavored).
// Numpad keys need no entries of their own: NumpadEnter arrives as "Enter",
// and with NumLock off the navigation cluster arrives as ArrowUp/Home/etc.
// Paste chords: Ctrl+Shift+V and Shift+Insert as Linux terminals have them
// (plain Ctrl+V stays ^V for the guest), and Cmd+V on macOS.
function isPasteChord(e: KeyEvent): boolean {
  let v = e.key === "v" || e.key === "V";
  return (
    (v && e.ctrlKey && e.shiftKey && !e.altKey) ||
    (v && e.metaKey && !e.ctrlKey) ||
    (e.key === "Insert" && e.shiftKey && !e.ctrlKey)
  );
}

const KEYSEQ: Record<string, string> = {
  Enter: "\r",
  Backspace: "\x7f",
  Tab: "\t",
  Escape: "\x1b",
  ArrowUp: "\x1b[A",
  ArrowDown: "\x1b[B",
  ArrowRight: "\x1b[C",
  ArrowLeft: "\x1b[D",
  Home: "\x1b[1~",
  Insert: "\x1b[2~",
  Delete: "\x1b[3~",
  End: "\x1b[4~",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
};

// Grid floors and window padding, in device pixels. The grid fills the
// window with as many whole cells as fit; there is no ceiling, so a tall or
// wide window gets every row and column it has room for. The floors guard
// degenerate sizes only; keep them small enough that a phone in portrait
// never gets a grid wider than its window.
const MIN_COLS = 20;
const MIN_ROWS = 10;
const PADDING = 24;

// Cursor block color when the cell under it has the default background.
const CURSOR = 0xd8dee9;

// Cursor blink, in ms of frame time: on for the first BLINK_ON of every
// BLINK_PERIOD. Time-based, so the rate does not follow the refresh rate.
const BLINK_PERIOD = 1250;
const BLINK_ON = 750;

export type TerminalHandle = {
  // Feed process output into the screen model. Painting happens on the next
  // frame; a batch of writes costs one repaint.
  write(bytes: Uint8Array): void;
  // The visible screen as text, trailing blanks trimmed (tests, debug tools).
  read(): string;
  // Request a frame when something changed outside the byte stream (silent
  // network I/O, say), so the host's onFrame runs. Cheap and coalesced. The
  // frame loop is demand-driven, so a host event that nothing else turns
  // into a frame needs this to be seen promptly.
  wake(): void;
  // Give the terminal keyboard focus.
  focus(): void;
};

export type TerminalProps = {
  atlas: Atlas;
  onReady?: (term: TerminalHandle) => void;
  onInput?: (data: Uint8Array | string) => void;
  onResize?: (cols: number, rows: number) => void;
  onFrame?: (tick: number, frame: number, rate: number) => number | void;
};

export function Terminal(props: TerminalProps) {
  let atlas = untrack(() => props.atlas);
  let cw = atlas.cellW;
  let ch = atlas.cellH;

  // Character-cell grid sized to the window. Quantized to whole cells, so
  // each memo only notifies when the column/row COUNT actually changes - a
  // sub-cell drag produces no churn - and that transition is what drives a
  // rebuild.
  let cols = createMemo(() =>
    Math.max(
      MIN_COLS,
      Math.floor((windowSize().width * displayScale() - PADDING) / cw),
    ),
  );
  let rows = createMemo(() =>
    Math.max(
      MIN_ROWS,
      Math.floor((windowSize().height * displayScale() - PADDING) / ch),
    ),
  );

  // Current grid size and the cell buffer the render loop and repaint close
  // over. Four uint32 per cell (glyph index, fg, bg, unused) - the
  // "rgba32ui" texel the shader reads. The GPU ids below are stable for the
  // component's whole life (resizes happen in place), so the owner-scoped
  // auto-free from @solidrt/core covers disposal - no manual cleanup.
  let curCols = untrack(cols);
  let curRows = untrack(rows);
  let cells = new Uint32Array(curCols * curRows * 4);
  // The label names it in the dev server's GPU inventory (and in tests).
  let cellTex = createMutableTexture(cells, curCols, curRows, {
    format: "rgba32ui",
    label: "terminal-cells",
  });

  // VT replies (cursor position reports) go back to the guest like keystrokes.
  let screen: Screen = createScreen(curCols, curRows, (s) => {
    props.onInput?.(s);
    requestFrame();
  });

  // The cell texture is bound as a sampler input, which makes it a live
  // dependency of this pass: uploading to it re-renders the shader on its
  // own. The cursor uniforms are the only params that change after this.
  let shaderId = createShaderTexture(
    TERMINAL_FRAG,
    curCols * cw,
    curRows * ch,
    {
      uCellW: cw,
      uCellH: ch,
      uAtlasCols: atlas.cols,
      uCursor: [-1, -1],
      uDefaultBg: DEFAULT_BG,
      uCursorColor: CURSOR,
    },
    {
      label: "terminal-pass",
      textures: { atlasTex: atlas.id, cellTex },
    },
  );

  // Re-encode the rows the screen model marked dirty and upload just that
  // band of the texture. Typing on one line costs one row; a scroll still
  // costs the scrolled region.
  let paintDirty = () => {
    let y0 = screen.dirtyTop;
    let y1 = Math.min(screen.dirtyBottom, curRows);
    screen.markClean();
    if (y0 >= y1) return;
    let { chars, fg, bg } = screen;
    let end = y1 * curCols;
    for (let i = y0 * curCols; i < end; i++) {
      let o = i * 4;
      cells[o] = glyphFor(chars[i]);
      cells[o + 1] = fg[i];
      cells[o + 2] = bg[i];
    }
    uploadTexture(cellTex, cells.subarray(y0 * curCols * 4, end * 4), {
      x: 0,
      y: y0,
      width: curCols,
      height: y1 - y0,
    });
  };

  // The cursor cell as the shader sees it; written only when it changes.
  let cursorX = -1;
  let cursorY = -1;
  let paintCursor = (on: boolean) => {
    let show = on && screen.cursorVisible;
    let x = show ? screen.cursorX : -1;
    let y = show ? screen.cursorY : -1;
    if (x === cursorX && y === cursorY) return;
    cursorX = x;
    cursorY = y;
    setTargetParams(shaderId, { uCursor: [x, y] });
  };

  let blinkOn = (tick: number) => tick % BLINK_PERIOD < BLINK_ON;

  // On a column/row-count change: resize the screen model and the GPU
  // resources in place (same ids, so the <texture> element and the shader's
  // sampler binding are untouched), repaint, then tell the host.
  createEffect(
    () => [cols(), rows()] as const,
    ([c, r]) => {
      if (c === curCols && r === curRows) return;
      curCols = c;
      curRows = r;
      cells = new Uint32Array(c * r * 4);
      resizeTexture(cellTex, cells, c, r);

      screen.resize(c, r); // marks every row dirty
      setTargetSize(shaderId, c * cw, r * ch);

      // Paint the resized content now rather than on the next frame.
      paintDirty();
      paintCursor(true);

      props.onResize?.(c, r);
    },
  );

  // One pending wake-up timer at most: the next blink edge or the host's
  // requested step, whichever comes first.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeIn = (ms: number) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (ms <= 0) {
      requestFrame();
      return;
    }
    if (ms === Infinity) return;
    timer = setTimeout(() => {
      timer = undefined;
      requestFrame();
    }, Math.ceil(ms));
  };
  onCleanup(() => timer !== undefined && clearTimeout(timer));

  // `demand: false`: called on every frame the runtime runs, but asks for
  // none itself, so an idle terminal presents nothing. Each run decides when
  // the next one is needed and arms exactly that.
  onFrame(
    (tick, frame, rate) => {
      let hostWait = props.onFrame?.(tick, frame, rate);
      paintDirty();
      let on = blinkOn(tick);
      paintCursor(on);

      let phase = tick % BLINK_PERIOD;
      // +1: land just past the edge, not a hair before it.
      let toEdge = screen.cursorVisible
        ? (on ? BLINK_ON : BLINK_PERIOD) - phase + 1
        : Infinity;
      wakeIn(Math.min(typeof hostWait === "number" ? hostWait : Infinity, toEdge));
    },
    { demand: false },
  );
  // The first frame: paint the initial screen and start the schedule.
  requestFrame();

  // Everything bound for the host goes through here, with a frame requested
  // so the host's onFrame runs and the keystroke reaches it promptly.
  let input = (data: Uint8Array | string) => {
    props.onInput?.(data);
    requestFrame();
  };

  // Clipboard text goes to the host as if typed, with line breaks as the
  // Enter key sends them (CR): a pasted multi-line script runs line by line.
  // When the guest asked for bracketed paste (DECSET 2004) the text is
  // wrapped so a shell or editor can tell it from typing.
  let paste = () => {
    if (!("clipboard" in navigator)) return;
    navigator.clipboard
      .readText()
      .then((text) => {
        if (!text) return;
        text = text.replace(/\r\n?|\n/g, "\r");
        input(screen.bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text);
      })
      .catch((e) => console.log(`[terminal] paste failed: ${e}`));
  };

  // Keys now bubble from the focused node to the window root, so a key this
  // terminal turns into tty bytes is consumed here - otherwise an app-global
  // shortcut on <window> would fire on the same keystroke the guest is reading.
  // Keys we do not translate keep bubbling.
  let handleKey = (e: KeyEvent) => {
    let send = (data: Uint8Array | string) => {
      input(data);
      e.stopPropagation();
    };
    if (isPasteChord(e)) {
      e.stopPropagation();
      paste();
      return;
    }
    let seq = KEYSEQ[e.key];
    if (seq) {
      send(seq);
      return;
    }
    if (e.key.length === 1) {
      // printables arrive via onTextInput; keydowns only matter for chords
      if (e.ctrlKey) {
        let c = e.key.toUpperCase().charCodeAt(0);
        if (c >= 64 && c <= 95) send(new Uint8Array([c & 31]));
        else if (e.key === " ") send(new Uint8Array([0]));
      } else if (e.altKey) {
        // W3C key values already reflect Shift ("A", "@"), so send verbatim.
        send("\x1b" + e.key);
      }
    }
  };

  let node: { id: number } | undefined;
  let focus = () => node && setFocus(node.id);

  props.onReady?.({
    write: (bytes) => {
      screen.write(bytes);
      requestFrame();
    },
    read: () => {
      let lines: string[] = [];
      for (let y = 0; y < curRows; y++) {
        let row = "";
        for (let x = 0; x < curCols; x++)
          row += String.fromCharCode(screen.chars[y * curCols + x] || 0x20);
        lines.push(row.trimEnd());
      }
      return lines.join("\n").replace(/\n+$/, "");
    },
    wake: () => requestFrame(),
    focus,
  });

  // The host learns the initial grid size the same way it learns about later
  // ones; the effect above only fires on changes.
  props.onResize?.(curCols, curRows);

  return (
    <view
      ref={(r: { id: number }) => {
        node = r;
        queueMicrotask(focus);
      }}
      onPointerDown={focus}
      onKeyDown={handleKey}
      onTextInput={(e) => input(e.text)}
      // Everything the OS does to "help" a text field is wrong for a tty: a
      // shell prompt is not a sentence, so auto-capitalization and autocorrect
      // would rewrite commands on the way in. Matters on the phone client,
      // where the on-screen keyboard is the one applying them.
      textInputHints={{
        type: "text",
        capitalize: "none",
        autocorrect: false,
        multiline: false,
      }}
    >
      <texture
        src={shaderId}
        width={(cols() * cw) / displayScale()}
        height={(rows() * ch) / displayScale()}
      />
    </view>
  );
}
