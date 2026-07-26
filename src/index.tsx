// Minimal Linux in a SolidRT window: TinyEMU (riscv64, wasm cartridge) boots
// a real kernel + BusyBox rootfs; the guest tty renders through the GPU cell
// grid from the solidrt-open terminal example (font atlas + one shader pass).

import { createMemo, createEffect } from "solid-js";
import {
  render,
  onFrame,
  createSignal,
  displayScale,
  windowSize,
  setFocus,
  untrack,
} from "@solidrt/core";
import {
  createMutableTexture,
  createShader,
  uploadTexture,
  resizeTexture,
  setShaderSize,
} from "@solidrt/core/gpu";

import { registerDebug } from "srt:dev";

import { bootLinux, loadImages, type LinuxVM, type VMImages } from "./vm";
import { createScreen, DEFAULT_BG, type Screen } from "./term";
import { TERMINAL_FRAG } from "./shaders/terminal-frag";
import {
  AtlasBuilder,
  glyphFor,
  loadAtlasData,
  saveAtlasData,
  atlasToTexture,
  type Atlas,
  type AtlasData,
} from "./atlas";

// What the runtime sends with key events; the published @solidrt/core 0.0.36
// KeyEvent type still declares only { key }. Delete this (and the cast below)
// once a release ships the widened KeyEvent.
type RtKeyEvent = {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
};

// W3C KeyboardEvent.key values -> guest tty byte sequences (vt102-flavored).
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

function LinuxTerminal(props: { atlas: Atlas; images: VMImages }) {
  let atlas = untrack(() => props.atlas);
  let cw = atlas.cellW;
  let ch = atlas.cellH;

  // Character-cell grid sized to the window. Quantized to whole cells, so
  // each memo only notifies when the column/row COUNT actually changes - a
  // sub-cell drag produces no churn - and that transition is what drives a
  // rebuild. The floors guard degenerate sizes only; keep them small enough
  // that a phone in portrait never gets a grid wider than its window.
  let cols = createMemo(() =>
    Math.min(
      200,
      Math.max(20, Math.floor((windowSize().width * displayScale() - 24) / cw)),
    ),
  );
  let rows = createMemo(() =>
    Math.min(
      80,
      Math.max(
        10,
        Math.floor((windowSize().height * displayScale() - 24) / ch),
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
  let glyphTex = createMutableTexture(glyphBuf, curCols, curRows);
  let fgTex = createMutableTexture(fgBuf, curCols, curRows);
  let bgTex = createMutableTexture(bgBuf, curCols, curRows);

  let vm: LinuxVM;
  // Forward reference: onWake fires from async socket callbacks that run long
  // after mount, by which point setTick (defined below) is bound in.
  let wake = () => {};
  let screen: Screen = createScreen(curCols, curRows, (s) => vm.input(s));
  vm = bootLinux(
    untrack(() => props.images),
    {
      onOutput: (bytes) => screen.write(bytes),
      onWake: () => wake(),
    },
  );
  vm.resize(curCols, curRows);

  // Dev-only console access for the MCP tools: `type` feeds bytes to the
  // guest tty ("\n" to run), `read` returns the visible screen as text.
  registerDebug("type", (args?: { text?: string }) => {
    if (args?.text) vm.input(args.text);
  });
  registerDebug("read", () => {
    let lines: string[] = [];
    for (let y = 0; y < curRows; y++) {
      let row = "";
      for (let x = 0; x < curCols; x++)
        row += String.fromCharCode(screen.chars[y * curCols + x] || 0x20);
      lines.push(row.trimEnd());
    }
    return lines.join("\n").replace(/\n+$/, "");
  });

  let shaderId = createShader(
    TERMINAL_FRAG,
    curCols * cw,
    curRows * ch,
    { uCellW: cw, uCellH: ch, uAtlasCols: atlas.cols, tick: 0 },
    { atlasTex: atlas.id, glyphTex, fgTex, bgTex },
  );

  // On a column/row-count change: resize the terminal model and the GPU
  // resources in place (same ids, so the <texture> element and the shader's
  // sampler bindings are untouched), repaint, then tell the guest its console
  // resized. The VM keeps running - only the display grid changes, no reboot.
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
      setShaderSize(shaderId, c * cw, r * ch);

      // Paint the resized content now, instead of waiting for the
      // demand-gated frame loop (which may not run while the guest is idle
      // and would leave the resized grid blank).
      repaint(true);

      vm.resize(c, r);
    },
  );

  let [tick, setTick] = createSignal(0);
  // Nudge the loop when silent network I/O lands (see vm.ts onWake). The
  // runtime's idle ticks already keep onFrame running, so this only trims the
  // worst-case up-to-one-frame latency before the guest processes the data;
  // it is cheap (a coalesced signal write) and keeps us robust if the idle-
  // tick policy ever changes.
  wake = () => setTick((t) => t + 1);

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
        bg = t === DEFAULT_BG ? 0xd8dee9 : t;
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
    uploadTexture(glyphTex, glyphBuf);
    uploadTexture(fgTex, fgBuf);
    uploadTexture(bgTex, bgBuf);
    setTick((t) => t + 1);
  };

  // Drive the VM from the frame loop: while the guest is busy give it most of
  // the frame in bounded slices; when it sleeps this costs almost nothing. A
  // static terminal renders in well under a millisecond, so a large step
  // budget is safe. The runtime keeps calling onFrame at the refresh cadence
  // via idle ticks even when we present nothing, so a CPU-bound guest with no
  // console output (a TLS handshake) keeps getting stepped - no need to force
  // a repaint to stay scheduled. We only repaint when the screen changed.
  let lastBlink = true;
  onFrame((_ms, frame) => {
    let t0 = Date.now();
    let delay = 0;
    do {
      delay = vm.step(2_000_000);
    } while (delay === 0 && Date.now() - t0 < 14);

    let blink = frame % 75 < 45;
    if (screen.dirty || blink !== lastBlink) {
      screen.dirty = false;
      lastBlink = blink;
      repaint(blink);
    }
  });

  let handleKey = (e: RtKeyEvent) => {
    let seq = KEYSEQ[e.key];
    if (seq) {
      vm.input(seq);
      return;
    }
    if (e.key.length === 1) {
      // printables arrive via onTextInput; keydowns only matter for chords
      if (e.ctrlKey) {
        let c = e.key.toUpperCase().charCodeAt(0);
        if (c >= 64 && c <= 95) vm.input(new Uint8Array([c & 31]));
        else if (e.key === " ") vm.input(new Uint8Array([0]));
      } else if (e.altKey) {
        // W3C key values already reflect Shift ("A", "@"), so send verbatim.
        vm.input("\x1b" + e.key);
      }
    }
  };

  let node: { id: number } | undefined;
  let focus = () => node && setFocus(node.id);

  return (
    <view
      ref={(r: { id: number }) => {
        node = r;
        queueMicrotask(focus);
      }}
      onPointerDown={focus}
      onKeyDown={(e) => handleKey(e as RtKeyEvent)}
      onTextInput={(e) => vm.input(e.text)}
    >
      <texture
        src={shaderId}
        params={{ tick: tick() }}
        width={(cols() * cw) / displayScale()}
        height={(rows() * ch) / displayScale()}
      />
    </view>
  );
}

function App() {
  let [atlas, setAtlas] = createSignal<Atlas | undefined>(undefined);
  // Bake the atlas only when the cache lookup comes up empty; this flips true
  // to mount the builder, and back to nothing once it hands the atlas over.
  let [building, setBuilding] = createSignal(false);
  // The VM images live in assets/ as storage files; fetch them while the
  // atlas loads or bakes.
  let [images, setImages] = createSignal<VMImages | undefined>(undefined);
  loadImages()
    .then(setImages)
    .catch((e) => console.log(`[vm] asset load failed: ${e}`));

  // Prefer the on-disk atlas; only fall back to baking (via AtlasBuilder) when
  // it is missing or unreadable. Baking needs the render tree, so it cannot
  // happen here - flip `building` and let the builder call back.
  loadAtlasData()
    .then((d) => (d ? setAtlas(atlasToTexture(d)) : setBuilding(true)))
    .catch((e) => {
      console.log(`[atlas] cache load failed, rebaking: ${e}`);
      setBuilding(true);
    });

  // Persist the freshly baked atlas for next launch, then use it this run.
  let onBaked = (d: AtlasData) => {
    setBuilding(false);
    saveAtlasData(d).catch((e) =>
      console.log(`[atlas] cache write failed: ${e}`),
    );
    setAtlas(atlasToTexture(d));
  };

  // Boot only once the images arrived and the window has a real size; the
  // memo keeps later resizes from remounting (and thus rebooting) the VM.
  let ready = createMemo(
    () => !!atlas() && !!images() && windowSize().width > 0,
  );

  return (
    <window alignItems="center" justifyContent="center">
      <d-rect color="#05070a" />
      {atlas() ? (
        ready() ? (
          <LinuxTerminal atlas={atlas()!} images={images()!} />
        ) : undefined
      ) : building() ? (
        <AtlasBuilder onReady={onBaked} />
      ) : undefined}
    </window>
  );
}

render(() => <App />);
