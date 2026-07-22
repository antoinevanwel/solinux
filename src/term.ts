// A small VT100/ANSI terminal screen model: feed it the guest tty byte
// stream, it maintains a cols x rows grid of codepoints + colors that the GPU
// terminal renders. Covers what the Linux console, BusyBox tools, vi and less
// actually emit: C0 controls, CSI cursor movement/erase/scroll/SGR, scroll
// regions, alternate screen (as clear), DSR replies, UTF-8 decoding.

export type Screen = {
  cols: number
  rows: number
  // one entry per cell, row-major: codepoint, 0xRRGGBB foreground/background
  chars: Uint32Array
  fg: Uint32Array
  bg: Uint32Array
  cursorX: number
  cursorY: number
  cursorVisible: boolean
  // set on any visible change; consumer clears it after repainting
  dirty: boolean
  write(bytes: Uint8Array): void
  // Resize the grid in place, keeping the cursor, colors, parser state and
  // the visible cells that still fit. Preserving the internal cursor is what
  // lets the guest's post-SIGWINCH redraw (CR + prompt + erase-below) land on
  // the right row instead of wiping the screen from the top.
  resize(cols: number, rows: number): void
}

export const DEFAULT_FG = 0xd8dee9
export const DEFAULT_BG = 0x0b0e14

// Standard 16-color ANSI palette (0-7 normal, 8-15 bright).
const PALETTE = [
  0x1c1f26, 0xe06c75, 0x98c379, 0xd19a66, 0x61afef, 0xc678dd, 0x56b6c2, 0xabb2bf,
  0x5c6370, 0xff7a85, 0xa9d489, 0xe5c07b, 0x74bfff, 0xd48aed, 0x66ccd9, 0xffffff,
]

// xterm 256-color: 16 palette + 6x6x6 cube + 24 grays.
function color256(n: number): number {
  if (n < 16) return PALETTE[n]
  if (n < 232) {
    let v = n - 16
    let step = (k: number) => (k === 0 ? 0 : 55 + k * 40)
    return (step(Math.floor(v / 36)) << 16) | (step(Math.floor(v / 6) % 6) << 8) | step(v % 6)
  }
  let g = 8 + (n - 232) * 10
  return (g << 16) | (g << 8) | g
}

const ST_NORMAL = 0
const ST_ESC = 1
const ST_CSI = 2
const ST_OSC = 3

// `reply` carries terminal responses (cursor position reports etc.) back to
// the guest's input stream.
export function createScreen(cols: number, rows: number, reply?: (s: string) => void): Screen {
  let n = cols * rows
  let chars = new Uint32Array(n).fill(0x20)
  let fg = new Uint32Array(n).fill(DEFAULT_FG)
  let bg = new Uint32Array(n).fill(DEFAULT_BG)

  let cx = 0
  let cy = 0
  let cursorVisible = true
  let savedX = 0
  let savedY = 0
  let regionTop = 0
  let regionBottom = rows // exclusive

  let curFg = DEFAULT_FG
  let curBg = DEFAULT_BG
  let bold = false
  let reverse = false

  let pendingWrap = false
  let state = ST_NORMAL
  let csi = ""
  // UTF-8 decoder state
  let u8cp = 0
  let u8left = 0

  let screen: Screen

  let clearCells = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      chars[i] = 0x20
      fg[i] = curFg
      bg[i] = curBg
    }
  }

  // Scroll the region [top, bottom) by `k` lines (positive = up).
  let scroll = (k: number, top = regionTop, bottom = regionBottom) => {
    let len = cols * (bottom - top)
    let off = cols * top
    if (k > 0) {
      let shift = Math.min(k, bottom - top) * cols
      chars.copyWithin(off, off + shift, off + len)
      fg.copyWithin(off, off + shift, off + len)
      bg.copyWithin(off, off + shift, off + len)
      clearCells(off + len - shift, off + len)
    } else if (k < 0) {
      let shift = Math.min(-k, bottom - top) * cols
      chars.copyWithin(off + shift, off, off + len - shift)
      fg.copyWithin(off + shift, off, off + len - shift)
      bg.copyWithin(off + shift, off, off + len - shift)
      clearCells(off, off + shift)
    }
  }

  let lineFeed = () => {
    if (cy === regionBottom - 1) scroll(1)
    else if (cy < rows - 1) cy++
  }

  let putChar = (cp: number) => {
    if (pendingWrap) {
      pendingWrap = false
      cx = 0
      lineFeed()
    }
    let i = cy * cols + cx
    chars[i] = cp
    fg[i] = reverse ? curBg : bold && curFg === DEFAULT_FG ? 0xffffff : curFg
    bg[i] = reverse ? curFg : curBg
    if (cx === cols - 1) pendingWrap = true
    else cx++
  }

  let sgr = (params: number[]) => {
    for (let i = 0; i < params.length; i++) {
      let p = params[i]
      if (p === 0) {
        curFg = DEFAULT_FG
        curBg = DEFAULT_BG
        bold = false
        reverse = false
      } else if (p === 1) bold = true
      else if (p === 22) bold = false
      else if (p === 7) reverse = true
      else if (p === 27) reverse = false
      else if (p >= 30 && p <= 37) curFg = PALETTE[p - 30 + (bold ? 8 : 0)]
      else if (p === 39) curFg = DEFAULT_FG
      else if (p >= 40 && p <= 47) curBg = PALETTE[p - 40]
      else if (p === 49) curBg = DEFAULT_BG
      else if (p >= 90 && p <= 97) curFg = PALETTE[p - 90 + 8]
      else if (p >= 100 && p <= 107) curBg = PALETTE[p - 100 + 8]
      else if (p === 38 || p === 48) {
        let target: number | undefined
        if (params[i + 1] === 5) {
          target = color256(params[i + 2] ?? 0)
          i += 2
        } else if (params[i + 1] === 2) {
          target = ((params[i + 2] ?? 0) << 16) | ((params[i + 3] ?? 0) << 8) | (params[i + 4] ?? 0)
          i += 4
        }
        if (target !== undefined) {
          if (p === 38) curFg = target
          else curBg = target
        }
      }
    }
  }

  let csiCommand = (cmd: string, raw: string) => {
    let priv = raw.startsWith("?")
    let params = (priv ? raw.slice(1) : raw)
      .split(";")
      .map((s) => (s === "" ? 0 : parseInt(s, 10)))
    let p0 = params[0] ?? 0
    let n1 = Math.max(1, p0)

    switch (cmd) {
      case "A": cy = Math.max(regionTop, cy - n1); pendingWrap = false; break
      case "B": case "e": cy = Math.min(regionBottom - 1, cy + n1); pendingWrap = false; break
      case "C": case "a": cx = Math.min(cols - 1, cx + n1); pendingWrap = false; break
      case "D": cx = Math.max(0, cx - n1); pendingWrap = false; break
      case "E": cy = Math.min(regionBottom - 1, cy + n1); cx = 0; pendingWrap = false; break
      case "F": cy = Math.max(regionTop, cy - n1); cx = 0; pendingWrap = false; break
      case "G": case "`": cx = Math.min(cols - 1, n1 - 1); pendingWrap = false; break
      case "d": cy = Math.min(rows - 1, n1 - 1); pendingWrap = false; break
      case "H": case "f":
        cy = Math.min(rows - 1, Math.max(0, (params[0] ?? 1) - 1))
        cx = Math.min(cols - 1, Math.max(0, (params[1] ?? 1) - 1))
        pendingWrap = false
        break
      case "J": {
        let i = cy * cols + cx
        if (p0 === 0) clearCells(i, n)
        else if (p0 === 1) clearCells(0, i + 1)
        else clearCells(0, n)
        pendingWrap = false
        break
      }
      case "K": {
        let start = cy * cols
        if (p0 === 0) clearCells(start + cx, start + cols)
        else if (p0 === 1) clearCells(start, start + cx + 1)
        else clearCells(start, start + cols)
        pendingWrap = false
        break
      }
      case "L": if (cy >= regionTop && cy < regionBottom) scroll(-n1, cy, regionBottom); break
      case "M": if (cy >= regionTop && cy < regionBottom) scroll(n1, cy, regionBottom); break
      case "P": { // delete chars in line
        let start = cy * cols
        let count = Math.min(n1, cols - cx)
        chars.copyWithin(start + cx, start + cx + count, start + cols)
        fg.copyWithin(start + cx, start + cx + count, start + cols)
        bg.copyWithin(start + cx, start + cx + count, start + cols)
        clearCells(start + cols - count, start + cols)
        break
      }
      case "@": { // insert blank chars in line
        let start = cy * cols
        let count = Math.min(n1, cols - cx)
        chars.copyWithin(start + cx + count, start + cx, start + cols - count)
        fg.copyWithin(start + cx + count, start + cx, start + cols - count)
        bg.copyWithin(start + cx + count, start + cx, start + cols - count)
        clearCells(start + cx, start + cx + count)
        break
      }
      case "X": clearCells(cy * cols + cx, cy * cols + Math.min(cols, cx + n1)); break
      case "S": scroll(n1); break
      case "T": scroll(-n1); break
      case "r":
        regionTop = Math.max(0, (params[0] ?? 1) - 1)
        regionBottom = Math.min(rows, params[1] ? params[1] : rows)
        if (regionBottom <= regionTop) { regionTop = 0; regionBottom = rows }
        cx = 0
        cy = regionTop
        break
      case "m": sgr(params); break
      case "h": case "l": {
        let on = cmd === "h"
        if (priv) {
          for (let p of params) {
            if (p === 25) cursorVisible = on
            else if (p === 1049 || p === 47 || p === 1047) {
              // alternate screen approximated as clear-on-switch
              clearCells(0, n)
              cx = 0
              cy = 0
            }
          }
        }
        break
      }
      case "n":
        if (p0 === 6) reply?.(`\x1b[${cy + 1};${cx + 1}R`)
        else if (p0 === 5) reply?.("\x1b[0n")
        break
      case "c": reply?.("\x1b[?6c"); break // "I am a VT102"
      case "s": savedX = cx; savedY = cy; break
      case "u": cx = savedX; cy = savedY; break
      default: break // ignore the rest
    }
  }

  let control = (b: number) => {
    switch (b) {
      case 8: if (cx > 0) cx--; pendingWrap = false; break // BS
      case 9: cx = Math.min(cols - 1, (cx & ~7) + 8); break // TAB
      case 10: case 11: case 12: lineFeed(); pendingWrap = false; break
      case 13: cx = 0; pendingWrap = false; break
      default: break // BEL, NUL, SO/SI...
    }
  }

  let feed = (cp: number) => {
    if (state === ST_NORMAL) {
      if (cp === 0x1b) state = ST_ESC
      else if (cp < 0x20) control(cp)
      else putChar(cp)
    } else if (state === ST_ESC) {
      state = ST_NORMAL
      switch (cp) {
        case 0x5b: state = ST_CSI; csi = ""; break // [
        case 0x5d: state = ST_OSC; break // ]
        case 0x37: savedX = cx; savedY = cy; break // 7
        case 0x38: cx = savedX; cy = savedY; pendingWrap = false; break // 8
        case 0x44: lineFeed(); break // D index
        case 0x45: lineFeed(); cx = 0; break // E next line
        case 0x4d: // M reverse index
          if (cy === regionTop) scroll(-1)
          else if (cy > 0) cy--
          break
        case 0x63: { // c full reset
          curFg = DEFAULT_FG; curBg = DEFAULT_BG; bold = false; reverse = false
          regionTop = 0; regionBottom = rows
          clearCells(0, n)
          cx = 0; cy = 0
          cursorVisible = true
          break
        }
        case 0x28: case 0x29: case 0x23: state = ST_ESC + 16; break // ( ) # eat one
        default: break // = > and friends: ignore
      }
    } else if (state === ST_ESC + 16) {
      state = ST_NORMAL // charset/alignment byte consumed
    } else if (state === ST_CSI) {
      if (cp >= 0x40 && cp <= 0x7e) {
        state = ST_NORMAL
        csiCommand(String.fromCharCode(cp), csi)
      } else if (csi.length < 64) {
        csi += String.fromCharCode(cp)
      }
    } else if (state === ST_OSC) {
      // swallow until BEL or ESC \ (the ESC re-enters ST_ESC harmlessly)
      if (cp === 7) state = ST_NORMAL
      else if (cp === 0x1b) state = ST_ESC
    }
  }

  let write = (bytes: Uint8Array) => {
    for (let i = 0; i < bytes.length; i++) {
      let b = bytes[i]
      // UTF-8 decode (escape sequences are all ASCII, so decoding first is safe)
      if (u8left > 0) {
        if ((b & 0xc0) === 0x80) {
          u8cp = (u8cp << 6) | (b & 0x3f)
          if (--u8left === 0) feed(u8cp)
          continue
        }
        u8left = 0 // malformed: drop and reprocess as fresh byte
      }
      if (b < 0x80) feed(b)
      else if ((b & 0xe0) === 0xc0) { u8cp = b & 0x1f; u8left = 1 }
      else if ((b & 0xf0) === 0xe0) { u8cp = b & 0x0f; u8left = 2 }
      else if ((b & 0xf8) === 0xf0) { u8cp = b & 0x07; u8left = 3 }
      // else: stray continuation byte, drop
    }
    screen.dirty = true
    screen.cursorX = cx
    screen.cursorY = cy
    screen.cursorVisible = cursorVisible
  }

  let resize = (newCols: number, newRows: number) => {
    if (newCols === cols && newRows === rows) return
    let newChars = new Uint32Array(newCols * newRows).fill(0x20)
    let newFg = new Uint32Array(newCols * newRows).fill(DEFAULT_FG)
    let newBg = new Uint32Array(newCols * newRows).fill(DEFAULT_BG)
    let cc = Math.min(cols, newCols)
    let rr = Math.min(rows, newRows)
    for (let y = 0; y < rr; y++) {
      let src = y * cols
      let dst = y * newCols
      for (let x = 0; x < cc; x++) {
        newChars[dst + x] = chars[src + x]
        newFg[dst + x] = fg[src + x]
        newBg[dst + x] = bg[src + x]
      }
    }
    chars = newChars
    fg = newFg
    bg = newBg
    cols = newCols
    rows = newRows
    n = cols * rows
    cx = Math.min(cx, cols - 1)
    cy = Math.min(cy, rows - 1)
    savedX = Math.min(savedX, cols - 1)
    savedY = Math.min(savedY, rows - 1)
    regionTop = 0
    regionBottom = rows // full screen; the guest reprograms any scroll region
    pendingWrap = false
    screen.cols = cols
    screen.rows = rows
    screen.chars = chars
    screen.fg = fg
    screen.bg = bg
    screen.cursorX = cx
    screen.cursorY = cy
    screen.dirty = true
  }

  screen = {
    cols,
    rows,
    chars,
    fg,
    bg,
    cursorX: 0,
    cursorY: 0,
    cursorVisible: true,
    dirty: true,
    write,
    resize,
  }
  return screen
}