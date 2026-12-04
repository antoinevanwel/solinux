// A GPU terminal display: a character-cell grid sized to the window, painted
// with one shader pass over a lazily filled glyph cache (atlas/glyph-cache.ts).
// It owns the screen model (screen.ts), the keyboard (mapped in keys.ts), the
// font size (zoom chords) and the repaint loop, and
// knows nothing about what produces the byte stream - a VM, a pty, a socket, a test fixture all look
// the same from here.
//
// The host wires three things:
//   onReady  - hands back a handle to write output bytes in and read the
//              visible screen back out
//   onInput  - keystrokes and VT replies headed for the host process
//   onResize - the cell grid changed (mount included); tell the process
//
// Frames are demand-driven: a frame runs only when the picture changes -
// output written, a resize, a cursor blink edge - so an idle terminal runs
// no frames between blinks. The host runs its process on its own schedule
// (timers, I/O callbacks), not on the frame loop: a frame requested just to
// give the host a turn is still run and presented by the runtime.

import { createMemo, createEffect, createSignal, onCleanup } from "solid-js";
import {
  onFrame,
  requestFrame,
  displayScale,
  windowSize,
  safeArea,
  setFocus,
  untrack,
} from "@solidrt/core";
import type { KeyEvent } from "@solidrt/core";
import { platform } from "flux:process";
import {
  createMutableTexture,
  createShaderTexture,
  uploadTexture,
  resizeTexture,
  setTargetParams,
  setTargetSize,
  setTargetTextures,
} from "@solidrt/core/gpu";

import { createScreen, type Screen } from "./screen";
import { TERMINAL_FRAG } from "./shader";
import { isPasteChord, keyBytes, zoomChord } from "./keys";
import { CURSOR, DEFAULT_BG } from "./theme";
import { createGlyphCache } from "../atlas/glyph-cache";
import { FONT_SIZE, MAX_FONT_SIZE, MIN_FONT_SIZE } from "../atlas/glyphs";

// Grid floors and window padding, in device pixels. The grid fills the
// window with as many whole cells as fit; there is no ceiling, so a tall or
// wide window gets every row and column it has room for. The floors guard
// degenerate sizes only; keep them small enough that a phone in portrait
// never gets a grid wider than its window.
const MIN_COLS = 20;
const MIN_ROWS = 10;
const PADDING = 24;

// The edges the terminal keeps clear, in logical points: the safe-area
// insets along the window's long axis only (top and bottom in portrait,
// left and right in landscape). That is where a camera cutout sits, and
// those two bands already cover the rounded corners, so the insets on the
// other edges - 30 points each on a Pixel 7 in fullscreen - would only cost
// columns.
export function screenInsets() {
  let s = safeArea();
  let size = windowSize();
  return size.height >= size.width
    ? { top: s.top, bottom: s.bottom, left: 0, right: 0 }
    : { top: 0, bottom: 0, left: s.left, right: s.right };
}

// The font size a terminal starts at, in logical pixels. On Android the
// window is the screen: logical pixels there are density-independent, so
// FONT_SIZE is about the same physical size on a phone and a tablet, but a
// tablet is held farther away. The size grows with the square root of the
// screen's short side over a phone's, which does not change on rotation:
// a 411-point phone keeps 10, an 800-point tablet gets 14. A desktop
// window is not the screen, so it keeps FONT_SIZE.
const PHONE_SHORT_SIDE = 411;

function startFontSize() {
  if (platform !== "android") return FONT_SIZE;
  let size = windowSize();
  let ratio = Math.min(size.width, size.height) / PHONE_SHORT_SIDE;
  let scaled = Math.round(FONT_SIZE * Math.sqrt(Math.max(1, ratio)));
  return Math.min(MAX_FONT_SIZE, scaled);
}

// Cursor blink, in ms of wall time: on for the first BLINK_ON of every
// BLINK_PERIOD. Time-based, so the rate does not follow the refresh rate.
// Date.now(), not the frame tick: across a gap over half a second the tick
// advances one refresh period, not the gap, and an idle terminal's frames
// are 500-750 ms apart - the tick would barely move and the blink edge
// would keep receding. (Under `sol test` Date.now() moves with the frames.)
const BLINK_PERIOD = 1250;
const BLINK_ON = 750;

export type TerminalHandle = {
  // Feed process output into the screen model. Painting happens on the next
  // frame; a batch of writes costs one repaint.
  write(bytes: Uint8Array): void;
  // The visible screen as text, trailing blanks trimmed (tests, debug tools).
  read(): string;
  // Give the terminal keyboard focus.
  focus(): void;
  // The current cell size in device pixels (tests, debug tools).
  cell(): { width: number; height: number };
};

export type TerminalProps = {
  onReady?: (term: TerminalHandle) => void;
  onInput?: (data: Uint8Array | string) => void;
  onResize?: (cols: number, rows: number) => void;
};

export function Terminal(props: TerminalProps) {
  // Font size in logical pixels, stepped by the zoom chords. The glyph cache
  // is built for device pixels, so a display-scale change (the window moved
  // to another monitor) rebuilds it as a zoom does: the text stays sharp.
  // It starts at startFontSize(), read once, and a zoom reset returns there.
  let startSize = untrack(startFontSize);
  let [fontSize, setFontSize] = createSignal(startSize);
  let devSize = createMemo(() => fontSize() * displayScale());

  // The current cache. Plain state, swapped by the effect below; `cell` is
  // its reactive face for the grid memos and the <texture> size.
  let glyphs = createGlyphCache(untrack(devSize));
  onCleanup(() => glyphs.destroy());
  let [cell, setCell] = createSignal({ w: glyphs.cellW, h: glyphs.cellH });

  // Character-cell grid sized to the window. Quantized to whole cells, so
  // each memo only notifies when the column/row COUNT actually changes - a
  // sub-cell drag produces no churn - and that transition is what drives a
  // rebuild.
  // The room is the window inside screenInsets() (the app pads the window by
  // them, so the grid centers there).
  let cols = createMemo(() => {
    let room = windowSize().width - screenInsets().left - screenInsets().right;
    return Math.max(MIN_COLS, Math.floor((room * displayScale() - PADDING) / cell().w));
  });
  let rows = createMemo(() => {
    let room = windowSize().height - screenInsets().top - screenInsets().bottom;
    return Math.max(MIN_ROWS, Math.floor((room * displayScale() - PADDING) / cell().h));
  });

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
  let screen: Screen = createScreen(curCols, curRows, (s) => props.onInput?.(s));

  // The cell texture is bound as a sampler input, which makes it a live
  // dependency of this pass: uploading to it re-renders the shader on its
  // own. The cursor uniforms are the only params that change after this.
  let shaderId = createShaderTexture(
    TERMINAL_FRAG,
    curCols * glyphs.cellW,
    curRows * glyphs.cellH,
    {
      uCellW: glyphs.cellW,
      uCellH: glyphs.cellH,
      uCursor: [-1, -1],
      uDefaultBg: DEFAULT_BG,
      uCursorColor: CURSOR,
    },
    {
      label: "terminal-pass",
      textures: { ...glyphs.textures, cellTex },
    },
  );

  // Re-encode the rows the screen model marked dirty and upload just that
  // band of the texture. Typing on one line costs one row; a scroll still
  // costs the scrolled region. A codepoint seen for the first time gets its
  // slot here, and commit() sends its glyph off to be rasterized.
  let paintDirty = () => {
    let y0 = screen.dirtyTop;
    let y1 = Math.min(screen.dirtyBottom, curRows);
    screen.markClean();
    if (y0 >= y1) return;
    let { chars, fg, bg } = screen;
    let end = y1 * curCols;
    for (let i = y0 * curCols; i < end; i++) {
      let o = i * 4;
      cells[o] = glyphs.slot(chars[i]);
      cells[o + 1] = fg[i];
      cells[o + 2] = bg[i];
    }
    glyphs.commit();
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

  let blinkOn = (ms: number) => ms % BLINK_PERIOD < BLINK_ON;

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
      setTargetSize(shaderId, c * glyphs.cellW, r * glyphs.cellH);

      // Paint the resized content now rather than on the next frame.
      paintDirty();
      paintCursor(true);

      props.onResize?.(c, r);
    },
  );

  // A new device font size: build a cache for it, point the shader at its
  // textures, re-encode every cell (slots belong to a cache) and free the old
  // one. The new cell size then flows through cols/rows into the resize
  // effect above, which tells the host when the grid count changed.
  createEffect(devSize, (size) => {
    if (size === glyphs.fontSize) return;
    let old = glyphs;
    glyphs = createGlyphCache(size);
    setTargetTextures(shaderId, glyphs.textures);
    setTargetParams(shaderId, { uCellW: glyphs.cellW, uCellH: glyphs.cellH });
    setTargetSize(shaderId, curCols * glyphs.cellW, curRows * glyphs.cellH);
    old.destroy();
    screen.markAllDirty();
    paintDirty();
    setCell({ w: glyphs.cellW, h: glyphs.cellH });
  });

  let zoom = (step: 1 | -1 | 0) =>
    setFontSize((s) =>
      step === 0 ? startSize : Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, s + step)),
    );

  // One pending timer at most, for the next cursor blink edge.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeIn = (ms: number) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (ms === Infinity) return;
    timer = setTimeout(() => {
      timer = undefined;
      requestFrame();
    }, Math.ceil(ms));
  };
  onCleanup(() => timer !== undefined && clearTimeout(timer));

  // `demand: false`: called on every frame the runtime runs, but asks for
  // none itself, so an idle terminal presents nothing. Each run arms the
  // timer for the next blink edge.
  onFrame(
    () => {
      paintDirty();
      let now = Date.now();
      let on = blinkOn(now);
      paintCursor(on);

      let phase = now % BLINK_PERIOD;
      // +1: land just past the edge, not a hair before it.
      let toEdge = screen.cursorVisible
        ? (on ? BLINK_ON : BLINK_PERIOD) - phase + 1
        : Infinity;
      wakeIn(toEdge);
    },
    { demand: false },
  );
  // The first frame: paint the initial screen and start the schedule.
  requestFrame();

  // Everything bound for the host goes through here.
  let input = (data: Uint8Array | string) => props.onInput?.(data);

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
    if (isPasteChord(e)) {
      e.stopPropagation();
      paste();
      return;
    }
    let z = zoomChord(e);
    if (z !== undefined) {
      e.stopPropagation();
      zoom(z);
      return;
    }
    let bytes = keyBytes(e, screen.appCursorKeys);
    if (bytes === undefined) return;
    input(bytes);
    e.stopPropagation();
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
    focus,
    cell: () => ({ width: glyphs.cellW, height: glyphs.cellH }),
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
        width={(cols() * cell().w) / displayScale()}
        height={(rows() * cell().h) / displayScale()}
      />
    </view>
  );
}
