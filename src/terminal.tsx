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
//              for changes, so output produced there paints the same frame

import { createMemo, createEffect } from "solid-js";
import {
  onFrame,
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
  setTargetSize,
} from "@solidrt/core/gpu";
import { requestFrame } from "flux:rendertree";

import { createScreen, DEFAULT_BG, type Screen } from "./term";
import { TERMINAL_FRAG } from "./shaders/terminal-frag";
import { glyphFor, type Atlas } from "./atlas";

// W3C KeyboardEvent.key values -> tty byte sequences (vt102-flavored).
// Numpad keys need no entries of their own: NumpadEnter arrives as "Enter",
// and with NumLock off the navigation cluster arrives as ArrowUp/Home/etc.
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

// Grid bounds and window padding, in device pixels. The floors guard
// degenerate sizes only; keep them small enough that a phone in portrait
// never gets a grid wider than its window.
const MIN_COLS = 20;
const MAX_COLS = 200;
const MIN_ROWS = 10;
const MAX_ROWS = 80;
const PADDING = 24;

// Cursor block color when the cell under it has the default background.
const CURSOR = 0xd8dee9;

export type TerminalHandle = {
  // Feed process output into the screen model. Painting happens on the next
  // frame; a batch of writes costs one repaint.
  write(bytes: Uint8Array): void;
  // The visible screen as text, trailing blanks trimmed (tests, debug tools).
  read(): string;
  // Request a frame when something changed outside the byte stream (silent
  // network I/O, say). Cheap and coalesced. Belt-and-braces in practice: a
  // registered onFrame is a standing frame request, so the loop below is
  // already running every frame and would step the host anyway - this only
  // matters if the terminal ever stops driving onFrame.
  wake(): void;
  // Give the terminal keyboard focus.
  focus(): void;
};

export type TerminalProps = {
  atlas: Atlas;
  onReady?: (term: TerminalHandle) => void;
  onInput?: (data: Uint8Array | string) => void;
  onResize?: (cols: number, rows: number) => void;
  onFrame?: (tick: number, frame: number, rate: number) => void;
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
    Math.min(
      MAX_COLS,
      Math.max(
        MIN_COLS,
        Math.floor((windowSize().width * displayScale() - PADDING) / cw),
      ),
    ),
  );
  let rows = createMemo(() =>
    Math.min(
      MAX_ROWS,
      Math.max(
        MIN_ROWS,
        Math.floor((windowSize().height * displayScale() - PADDING) / ch),
      ),
    ),
  );

  // Current grid size and cell buffers; the render loop and repaint close
  // over these mutable bindings. The GPU ids below are stable for the
  // component's whole life (resizes happen in place), so the owner-scoped
  // auto-free from @solidrt/core covers disposal - no manual cleanup.
  let curCols = untrack(cols);
  let curRows = untrack(rows);
  let n = curCols * curRows;
  let glyphBuf = new Uint8Array(n * 4);
  let fgBuf = new Uint8Array(n * 4);
  let bgBuf = new Uint8Array(n * 4);
  // The labels name these three in the dev server's GPU inventory, where
  // "cells-fg" beats a bare id.
  let glyphTex = createMutableTexture(glyphBuf, curCols, curRows, {
    label: "cells-glyph",
  });
  let fgTex = createMutableTexture(fgBuf, curCols, curRows, {
    label: "cells-fg",
  });
  let bgTex = createMutableTexture(bgBuf, curCols, curRows, {
    label: "cells-bg",
  });

  let screen: Screen = createScreen(curCols, curRows, (s) => props.onInput?.(s));

  // The three cell textures are bound as sampler inputs, which makes them live
  // dependencies of this pass: uploading to any of them re-renders the shader
  // on its own. Nothing else drives it - the uniforms here are fixed for the
  // component's life (a resize goes through setTargetSize, not params).
  let shaderId = createShaderTexture(
    TERMINAL_FRAG,
    curCols * cw,
    curRows * ch,
    { uCellW: cw, uCellH: ch, uAtlasCols: atlas.cols },
    {
      label: "terminal-pass",
      textures: { atlasTex: atlas.id, glyphTex, fgTex, bgTex },
    },
  );

  let repaint = (cursorOn: boolean) => {
    let ci =
      screen.cursorVisible && cursorOn
        ? screen.cursorY * curCols + screen.cursorX
        : -1;
    for (let i = 0; i < n; i++) {
      let fg = screen.fg[i];
      let bg = screen.bg[i];
      if (i === ci) {
        let t = fg;
        fg = bg;
        bg = t === DEFAULT_BG ? CURSOR : t;
      }
      // Cell index across red and green: the atlas outgrew a single byte once
      // it stopped being ASCII-only (see atlas.tsx).
      let g = glyphFor(screen.chars[i]);
      glyphBuf[i * 4] = g & 255;
      glyphBuf[i * 4 + 1] = g >> 8;
      glyphBuf[i * 4 + 3] = 255;
      fgBuf[i * 4] = (fg >> 16) & 255;
      fgBuf[i * 4 + 1] = (fg >> 8) & 255;
      fgBuf[i * 4 + 2] = fg & 255;
      fgBuf[i * 4 + 3] = 255;
      bgBuf[i * 4] = (bg >> 16) & 255;
      bgBuf[i * 4 + 1] = (bg >> 8) & 255;
      bgBuf[i * 4 + 2] = bg & 255;
      bgBuf[i * 4 + 3] = 255;
    }
    // Each upload marks the shader's sampler input dirty, so the pass
    // re-renders once for the batch - no repaint nudge of our own.
    uploadTexture(glyphTex, glyphBuf);
    uploadTexture(fgTex, fgBuf);
    uploadTexture(bgTex, bgBuf);
  };

  // On a column/row-count change: resize the screen model and the GPU
  // resources in place (same ids, so the <texture> element and the shader's
  // sampler bindings are untouched), repaint, then tell the host.
  createEffect(
    () => [cols(), rows()] as const,
    ([c, r]) => {
      if (c === curCols && r === curRows) return;
      curCols = c;
      curRows = r;
      n = c * r;
      glyphBuf = new Uint8Array(n * 4);
      fgBuf = new Uint8Array(n * 4);
      bgBuf = new Uint8Array(n * 4);
      resizeTexture(glyphTex, glyphBuf, c, r);
      resizeTexture(fgTex, fgBuf, c, r);
      resizeTexture(bgTex, bgBuf, c, r);

      screen.resize(c, r);
      setTargetSize(shaderId, c * cw, r * ch);

      // Paint the resized content now, instead of waiting for the
      // demand-gated frame loop (which may not run while the host is idle
      // and would leave the resized grid blank).
      repaint(true);

      props.onResize?.(c, r);
    },
  );

  // Repaint whenever the screen changed, and blink the cursor. The runtime
  // keeps calling onFrame at the refresh cadence via idle ticks even when we
  // present nothing, so props.onFrame keeps getting called for a host that is
  // busy with no console output - no need to force a repaint to stay
  // scheduled.
  let lastBlink = true;
  onFrame((ms, frame, rate) => {
    props.onFrame?.(ms, frame, rate);

    let blink = frame % 75 < 45;
    if (screen.dirty || blink !== lastBlink) {
      screen.dirty = false;
      lastBlink = blink;
      repaint(blink);
    }
  });

  // Keys now bubble from the focused node to the window root, so a key this
  // terminal turns into tty bytes is consumed here - otherwise an app-global
  // shortcut on <window> would fire on the same keystroke the guest is reading.
  // Keys we do not translate keep bubbling.
  let handleKey = (e: KeyEvent) => {
    let send = (data: Uint8Array | string) => {
      props.onInput?.(data);
      e.stopPropagation();
    };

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
    write: (bytes) => screen.write(bytes),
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
      onTextInput={(e) => props.onInput?.(e.text)}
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
