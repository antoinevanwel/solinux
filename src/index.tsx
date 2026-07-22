// Minimal Linux in a SolidRT window: TinyEMU (riscv64, wasm cartridge) boots
// a real kernel + BusyBox rootfs; the guest tty renders through the GPU cell
// grid from the solidrt-open terminal example (font atlas + one shader pass).

import { createMemo, createEffect, onCleanup } from "solid-js"
import {
  render,
  onLayout,
  onFrame,
  measureText,
  createSignal,
  displayScale,
  windowSize,
  setFocus,
  untrack,
} from "@solidrt/core"
import {
  captureSnapshot,
  readTexture,
  createTexture,
  uploadTexture,
  destroyTexture,
} from "@solidrt/core/gpu"
// The grid's data textures and shader are rebuilt on every window resize, so
// use the raw flux:gpu primitives (no reactive auto-cleanup): their disposal
// is managed by hand against the current grid rather than stacked on the
// component owner across rebuilds.
import { createMutableTexture, createShader } from "flux:gpu"

import { bootLinux, loadImages, type LinuxVM, type VMImages } from "./vm"
import { createScreen, DEFAULT_BG, type Screen } from "./term"

// The "mono" role alias resolves to the runtime's built-in mono font on
// every platform; a literal family name silently falls back to the default
// sans where it is missing (Android), which breaks the fixed-cell grid.
let FONT = "mono"
let FONT_SIZE = 13
let FIRST = 0x20
let LAST = 0x7e
let COUNT = LAST - FIRST + 1
let ATLAS_COLS = 16
let ATLAS_ROWS = Math.ceil(COUNT / ATLAS_COLS)

let CHARS: string[] = []
for (let c = FIRST; c <= LAST; c++) CHARS.push(String.fromCharCode(c))

type Atlas = {
  id: number
  cellW: number
  cellH: number
  cols: number
  first: number
  count: number
}

// ---------------------------------------------------------------------------
// Font atlas baked from SolidRT's own text renderer (see the terminal example
// in solidrt-open for the technique).
// ---------------------------------------------------------------------------
function AtlasBuilder(props: { onReady: (atlas: Atlas) => void }) {
  let cell = measureText("M", { fontFamily: FONT, fontSize: FONT_SIZE })
  let cellW = Math.ceil(cell.width)
  let cellH = Math.ceil(cell.height)

  let refs: { id: number }[] = new Array(COUNT)
  let done = false

  onLayout(() => {
    if (done) return
    for (let i = 0; i < COUNT; i++) if (!refs[i]) return
    done = true

    Promise.all(refs.map((r) => captureSnapshot(r.id)))
      .then((snaps) => {
        let pw = snaps[0].width
        let ph = snaps[0].height
        let atlasW = ATLAS_COLS * pw
        let atlasH = ATLAS_ROWS * ph
        let atlas = new Uint8Array(atlasW * atlasH * 4)

        for (let i = 0; i < COUNT; i++) {
          let tex = readTexture(snaps[i].id)
          let ox = (i % ATLAS_COLS) * pw
          let oy = Math.floor(i / ATLAS_COLS) * ph
          for (let y = 0; y < ph; y++) {
            for (let x = 0; x < pw; x++) {
              let cov = tex.data[(y * tex.width + x) * 4]
              let d = ((oy + y) * atlasW + (ox + x)) * 4
              atlas[d] = cov
              atlas[d + 1] = cov
              atlas[d + 2] = cov
              atlas[d + 3] = 255
            }
          }
          destroyTexture(snaps[i].id)
        }

        let id = createTexture(atlas, atlasW, atlasH)
        props.onReady({ id, cellW: pw, cellH: ph, cols: ATLAS_COLS, first: FIRST, count: COUNT })
      })
      .catch((e) => console.log(`[atlas] failed: ${e}`))
  })

  return (
    <view flexDirection="column">
      {Array.from({ length: ATLAS_ROWS }, (_, row) => (
        <view flexDirection="row">
          {CHARS.slice(row * ATLAS_COLS, row * ATLAS_COLS + ATLAS_COLS).map((ch, i) => (
            <view
              ref={(n: { id: number }) => (refs[row * ATLAS_COLS + i] = n)}
              width={cellW}
              height={cellH}
            >
              <d-rect color="#000000" />
              <d-text x={0} y={0} w={cellW} fontFamily={FONT} fontSize={FONT_SIZE} color="#ffffff">
                {ch}
              </d-text>
            </view>
          ))}
        </view>
      ))}
    </view>
  )
}

let TERMINAL_FRAG = `
uniform sampler2D atlasTex;
uniform sampler2D glyphTex;
uniform sampler2D fgTex;
uniform sampler2D bgTex;
uniform float uCellW;
uniform float uCellH;
uniform float uAtlasCols;

void main() {
  ivec2 ip = ivec2(vUV * iResolution);
  int cw = int(uCellW);
  int chh = int(uCellH);
  ivec2 cellXY = ivec2(ip.x / cw, ip.y / chh);
  ivec2 local = ivec2(ip.x - cellXY.x * cw, ip.y - cellXY.y * chh);

  int glyph = int(texelFetch(glyphTex, cellXY, 0).r * 255.0 + 0.5);
  vec3 fg = texelFetch(fgTex, cellXY, 0).rgb;
  vec3 bg = texelFetch(bgTex, cellXY, 0).rgb;

  int ac = int(uAtlasCols);
  ivec2 atlasCell = ivec2(glyph - (glyph / ac) * ac, glyph / ac);
  ivec2 ap = ivec2(atlasCell.x * cw + local.x, atlasCell.y * chh + local.y);
  float cov = texelFetch(atlasTex, ap, 0).r;

  fragColor = vec4(mix(bg, fg, cov), 1.0);
}
`

// Codepoint -> atlas glyph index; non-ASCII gets an ASCII approximation.
function glyphFor(cp: number): number {
  if (cp >= FIRST && cp <= LAST) return cp - FIRST
  if (cp === 0xa0) return 0 // NBSP
  if (cp >= 0x2500 && cp <= 0x257f) {
    if (cp === 0x2500 || cp === 0x2501 || cp === 0x2550 || (cp >= 0x2504 && cp <= 0x2509))
      return 0x2d - FIRST // -
    if (cp === 0x2502 || cp === 0x2503 || cp === 0x2551 || (cp >= 0x2506 && cp <= 0x250b))
      return 0x7c - FIRST // |
    return 0x2b - FIRST // +
  }
  if (cp >= 0x2580 && cp <= 0x259f) return 0x23 - FIRST // block elements -> #
  if (cp === 0x2022) return 0x2a - FIRST // bullet -> *
  if (cp === 0xb7) return 0x2e - FIRST // middle dot -> .
  if (cp === 0x2190) return 0x3c - FIRST // <
  if (cp === 0x2192) return 0x3e - FIRST // >
  if (cp === 0x2191) return 0x5e - FIRST // ^
  if (cp === 0x2193) return 0x76 - FIRST // v
  return 0x3f - FIRST // ?
}

// What the desktop runtime actually sends with key events; the public
// KeyEvent type only declares { key }.
type RtKeyEvent = {
  key: string
  shiftKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  metaKey?: boolean
}

// SDL key names -> guest tty byte sequences (vt102-flavored).
const KEYSEQ: Record<string, string> = {
  Return: "\r",
  "Keypad Enter": "\r",
  Backspace: "\x7f",
  Tab: "\t",
  Escape: "\x1b",
  Up: "\x1b[A",
  Down: "\x1b[B",
  Right: "\x1b[C",
  Left: "\x1b[D",
  Home: "\x1b[1~",
  Insert: "\x1b[2~",
  Delete: "\x1b[3~",
  End: "\x1b[4~",
  PageUp: "\x1b[5~",
  "Page Up": "\x1b[5~",
  PageDown: "\x1b[6~",
  "Page Down": "\x1b[6~",
}

function LinuxTerminal(props: { atlas: Atlas; images: VMImages }) {
  let atlas = untrack(() => props.atlas)
  let cw = atlas.cellW
  let ch = atlas.cellH

  // Character-cell grid sized to the window. Quantized to whole cells, so
  // each memo only notifies when the column/row COUNT actually changes - a
  // sub-cell drag produces no churn - and that transition is what drives a
  // rebuild. The floors guard degenerate sizes only; keep them small enough
  // that a phone in portrait never gets a grid wider than its window.
  let cols = createMemo(() =>
    Math.min(200, Math.max(20, Math.floor((windowSize().width * displayScale() - 24) / cw))),
  )
  let rows = createMemo(() =>
    Math.min(80, Math.max(10, Math.floor((windowSize().height * displayScale() - 24) / ch))),
  )

  // Current grid state. Rebuilt in place on resize (the effect below); the
  // render loop and repaint close over these mutable bindings, not a snapshot.
  let curCols = untrack(cols)
  let curRows = untrack(rows)
  let n = curCols * curRows
  let glyphBuf = new Uint8Array(n * 4)
  let fgBuf = new Uint8Array(n * 4)
  let bgBuf = new Uint8Array(n * 4)
  let glyphTex = createMutableTexture(glyphBuf, curCols, curRows)
  let fgTex = createMutableTexture(fgBuf, curCols, curRows)
  let bgTex = createMutableTexture(bgBuf, curCols, curRows)

  let vm: LinuxVM
  let screen: Screen = createScreen(curCols, curRows, (s) => vm.input(s))
  vm = bootLinux(untrack(() => props.images), { onOutput: (bytes) => screen.write(bytes) })
  vm.resize(curCols, curRows)

  // `liveShader` mirrors the current shader id so the resize effect and
  // cleanup can dispose it without a reactive read (which strict mode flags);
  // the signal only drives the <texture> element. makeShader closes over the
  // current grid bindings, so it always builds at the live size.
  let makeShader = () =>
    createShader(
      TERMINAL_FRAG,
      curCols * cw,
      curRows * ch,
      { uCellW: cw, uCellH: ch, uAtlasCols: atlas.cols, tick: 0 },
      { atlasTex: atlas.id, glyphTex, fgTex, bgTex },
    )
  let liveShader = makeShader()
  let [shaderId, setShaderId] = createSignal(liveShader)

  // On a column/row-count change: resize the terminal model in place, rebuild
  // the cell buffers/data textures/shader at the new size, repaint, then tell
  // the guest its console resized and dispose the old GPU resources. The VM
  // keeps running - only the display grid changes, so no reboot.
  createEffect(
    () => [cols(), rows()] as const,
    ([c, r]) => {
      if (c === curCols && r === curRows) return
      let oldGlyph = glyphTex
      let oldFg = fgTex
      let oldBg = bgTex
      let oldShader = liveShader

      curCols = c
      curRows = r
      n = c * r
      glyphBuf = new Uint8Array(n * 4)
      fgBuf = new Uint8Array(n * 4)
      bgBuf = new Uint8Array(n * 4)
      glyphTex = createMutableTexture(glyphBuf, c, r)
      fgTex = createMutableTexture(fgBuf, c, r)
      bgTex = createMutableTexture(bgBuf, c, r)

      screen.resize(c, r)

      liveShader = makeShader()
      setShaderId(liveShader)

      // Paint the resized content into the new textures now, instead of
      // waiting for the demand-gated frame loop (which may not run while the
      // guest is idle and would leave the freshly-created shader blank).
      repaint(true)

      vm.resize(c, r)

      destroyTexture(oldShader)
      destroyTexture(oldGlyph)
      destroyTexture(oldFg)
      destroyTexture(oldBg)
    },
  )

  // The grid resources come from the raw flux:gpu primitives (no owner-scoped
  // auto-free), so release the current live set when the terminal unmounts.
  onCleanup(() => {
    destroyTexture(liveShader)
    destroyTexture(glyphTex)
    destroyTexture(fgTex)
    destroyTexture(bgTex)
  })

  let [tick, setTick] = createSignal(0)

  let repaint = (cursorOn: boolean) => {
    let ci = screen.cursorVisible && cursorOn ? screen.cursorY * curCols + screen.cursorX : -1
    for (let i = 0; i < n; i++) {
      let fg = screen.fg[i]
      let bg = screen.bg[i]
      if (i === ci) {
        let t = fg
        fg = bg
        bg = t === DEFAULT_BG ? 0xd8dee9 : t
      }
      glyphBuf[i * 4] = glyphFor(screen.chars[i])
      glyphBuf[i * 4 + 3] = 255
      fgBuf[i * 4] = (fg >> 16) & 255
      fgBuf[i * 4 + 1] = (fg >> 8) & 255
      fgBuf[i * 4 + 2] = fg & 255
      fgBuf[i * 4 + 3] = 255
      bgBuf[i * 4] = (bg >> 16) & 255
      bgBuf[i * 4 + 1] = (bg >> 8) & 255
      bgBuf[i * 4 + 2] = bg & 255
      bgBuf[i * 4 + 3] = 255
    }
    uploadTexture(glyphTex, glyphBuf)
    uploadTexture(fgTex, fgBuf)
    uploadTexture(bgTex, bgBuf)
    setTick((t) => t + 1)
  }

  // Drive the VM from the frame loop: while the guest is busy give it up to
  // ~8ms of wall time per frame in bounded slices; when it sleeps this costs
  // almost nothing. Console output lands in `screen` during vm.step.
  let lastBlink = true
  onFrame((_ms, frame) => {
    let t0 = Date.now()
    let delay = 0
    do {
      delay = vm.step(2_000_000)
    } while (delay === 0 && Date.now() - t0 < 8)

    let blink = frame % 75 < 45
    if (screen.dirty || blink !== lastBlink) {
      screen.dirty = false
      lastBlink = blink
      repaint(blink)
    }
  })

  let handleKey = (e: RtKeyEvent) => {
    let seq = KEYSEQ[e.key]
    if (seq) {
      vm.input(seq)
      return
    }
    if (e.key.length === 1) {
      // printables arrive via onTextInput; keydowns only matter for chords
      if (e.ctrlKey) {
        let c = e.key.toUpperCase().charCodeAt(0)
        if (c >= 64 && c <= 95) vm.input(new Uint8Array([c & 31]))
        else if (e.key === " ") vm.input(new Uint8Array([0]))
      } else if (e.altKey) {
        vm.input("\x1b" + (e.shiftKey ? e.key.toUpperCase() : e.key.toLowerCase()))
      }
    }
  }

  let node: { id: number } | undefined
  let focus = () => node && setFocus(node.id)

  return (
    <view
      ref={(r: { id: number }) => {
        node = r
        queueMicrotask(focus)
      }}
      onPointerDown={focus}
      onKeyDown={(e) => handleKey(e as RtKeyEvent)}
      onTextInput={(e) => vm.input(e.text)}
    >
      <texture
        src={shaderId()}
        params={{ tick: tick() }}
        width={(cols() * cw) / displayScale()}
        height={(rows() * ch) / displayScale()}
      />
    </view>
  )
}

function App() {
  let [atlas, setAtlas] = createSignal<Atlas | undefined>(undefined)
  // The VM images live in assets/ as storage files; fetch them while the
  // atlas bakes.
  let [images, setImages] = createSignal<VMImages | undefined>(undefined)
  loadImages()
    .then(setImages)
    .catch((e) => console.log(`[vm] asset load failed: ${e}`))
  // Boot only once the images arrived and the window has a real size; the
  // memo keeps later resizes from remounting (and thus rebooting) the VM.
  let ready = createMemo(() => !!atlas() && !!images() && windowSize().width > 0)

  return (
    <window alignItems="center" justifyContent="center">
      <d-rect color="#05070a" />
      {!atlas() ? (
        <AtlasBuilder onReady={setAtlas} />
      ) : ready() ? (
        <LinuxTerminal atlas={atlas()!} images={images()!} />
      ) : undefined}
    </window>
  )
}

render(() => <App />)