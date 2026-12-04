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
  // The guest asked for bracketed paste (DECSET 2004): wrap pasted text in
  // ESC[200~ ... ESC[201~ so it can tell a paste from typing.
  bracketedPaste: boolean
  // The guest switched the cursor keys to application mode (DECSET 1, DECCKM;
  // curses programs do it through terminfo's smkx): arrows, Home and End are
  // then sent as SS3 (ESC O A) instead of CSI (ESC [ A).
  appCursorKeys: boolean
  // The rows whose cells changed since the consumer last called markClean(),
  // as [dirtyTop, dirtyBottom) - empty when dirtyTop >= dirtyBottom. Cursor
  // moves alone do not dirty a row: the renderer draws the cursor itself, so
  // typing on one line repaints that line, not the screen.
  dirtyTop: number
  dirtyBottom: number
  markClean(): void
  write(bytes: Uint8Array): void
  // Resize the grid, reflowing content: soft-wrapped lines are re-joined and
  // re-wrapped at the new width, so a line that overflowed the old width spans
  // the full new width instead of staying broken. The cursor is tracked
  // through the reflow (colors and parser state are kept) so the guest's
  // post-SIGWINCH redraw (CR + prompt + erase-below) lands on the right row
  // instead of wiping the screen from the top.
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
  // wrapped[y] === 1 means physical row y is a soft wrap: its content
  // overflowed the width and continues on row y+1. Hard line breaks (a
  // newline) leave it 0. This one bit per row is what lets resize re-join and
  // re-wrap an overflowed line at the new width instead of leaving it split.
  let wrapped = new Uint8Array(rows)

  let cx = 0
  let cy = 0
  let cursorVisible = true
  let bracketedPaste = false
  let appCursorKeys = false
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

  // Widen the dirty row range to cover rows [y0, y1).
  let touch = (y0: number, y1: number) => {
    if (y0 < screen.dirtyTop) screen.dirtyTop = y0
    if (y1 > screen.dirtyBottom) screen.dirtyBottom = y1
  }

  let clearCells = (from: number, to: number) => {
    if (to <= from) return
    touch(Math.floor(from / cols), Math.floor((to - 1) / cols) + 1)
    for (let i = from; i < to; i++) {
      chars[i] = 0x20
      fg[i] = curFg
      bg[i] = curBg
    }
  }

  // Scroll the region [top, bottom) by `k` lines (positive = up). The wrapped
  // flags move with their rows so a soft-wrapped line that scrolls stays
  // marked as continued.
  let scroll = (k: number, top = regionTop, bottom = regionBottom) => {
    if (k !== 0) touch(top, bottom)
    let len = cols * (bottom - top)
    let off = cols * top
    if (k > 0) {
      let rows_ = Math.min(k, bottom - top)
      let shift = rows_ * cols
      chars.copyWithin(off, off + shift, off + len)
      fg.copyWithin(off, off + shift, off + len)
      bg.copyWithin(off, off + shift, off + len)
      clearCells(off + len - shift, off + len)
      wrapped.copyWithin(top, top + rows_, bottom)
      wrapped.fill(0, bottom - rows_, bottom)
    } else if (k < 0) {
      let rows_ = Math.min(-k, bottom - top)
      let shift = rows_ * cols
      chars.copyWithin(off + shift, off, off + len - shift)
      fg.copyWithin(off + shift, off, off + len - shift)
      bg.copyWithin(off + shift, off, off + len - shift)
      clearCells(off, off + shift)
      wrapped.copyWithin(top + rows_, top, bottom - rows_)
      wrapped.fill(0, top, top + rows_)
    }
  }

  // `soft` marks the row being left as a wrap continuation (content overflowed
  // the width). Set the flag before any scroll so it travels with the content.
  let lineFeed = (soft = false) => {
    wrapped[cy] = soft ? 1 : 0
    if (cy === regionBottom - 1) scroll(1)
    else if (cy < rows - 1) cy++
  }

  let putChar = (cp: number) => {
    if (pendingWrap) {
      pendingWrap = false
      cx = 0
      lineFeed(true)
    }
    let i = cy * cols + cx
    touch(cy, cy + 1)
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
        if (p0 === 0) { clearCells(i, n); wrapped.fill(0, cy, rows) }
        else if (p0 === 1) { clearCells(0, i + 1); wrapped.fill(0, 0, cy + 1) }
        else { clearCells(0, n); wrapped.fill(0) }
        pendingWrap = false
        break
      }
      case "K": {
        let start = cy * cols
        // Erasing to (or past) end of line removes whatever overflowed, so the
        // row no longer continues onto the next.
        if (p0 === 0) { clearCells(start + cx, start + cols); wrapped[cy] = 0 }
        else if (p0 === 1) clearCells(start, start + cx + 1)
        else { clearCells(start, start + cols); wrapped[cy] = 0 }
        pendingWrap = false
        break
      }
      case "L": if (cy >= regionTop && cy < regionBottom) scroll(-n1, cy, regionBottom); break
      case "M": if (cy >= regionTop && cy < regionBottom) scroll(n1, cy, regionBottom); break
      case "P": { // delete chars in line
        let start = cy * cols
        let count = Math.min(n1, cols - cx)
        touch(cy, cy + 1)
        chars.copyWithin(start + cx, start + cx + count, start + cols)
        fg.copyWithin(start + cx, start + cx + count, start + cols)
        bg.copyWithin(start + cx, start + cx + count, start + cols)
        clearCells(start + cols - count, start + cols)
        break
      }
      case "@": { // insert blank chars in line
        let start = cy * cols
        let count = Math.min(n1, cols - cx)
        touch(cy, cy + 1)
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
            if (p === 1) appCursorKeys = on
            else if (p === 25) cursorVisible = on
            else if (p === 2004) bracketedPaste = on
            else if (p === 1049 || p === 47 || p === 1047) {
              // alternate screen approximated as clear-on-switch
              clearCells(0, n)
              wrapped.fill(0)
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
          wrapped.fill(0)
          cx = 0; cy = 0
          cursorVisible = true
          bracketedPaste = false
          appCursorKeys = false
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
    screen.cursorX = cx
    screen.cursorY = cy
    screen.cursorVisible = cursorVisible
    screen.bracketedPaste = bracketedPaste
    screen.appCursorKeys = appCursorKeys
  }

  let resize = (newCols: number, newRows: number) => {
    if (newCols === cols && newRows === rows) return

    // 1. Collapse the grid back into logical lines. Soft-wrapped rows carry
    //    their full width; the last row of each logical line is trimmed of
    //    trailing default-background blanks (but never before the cursor, so a
    //    cursor sitting in whitespace keeps its column). Each logical line is a
    //    flat run of cells that will be re-wrapped at the new width.
    type Cell = { ch: number; fg: number; bg: number }

    // Blank rows below the last content row (and below the cursor) are just
    // empty screen space, not lines to preserve - collapsing them would inflate
    // the reflowed height and push real content off the top. Find the last row
    // worth keeping; blank rows *between* content stay (they sit above it).
    let lastRow = cy
    for (let yy = 0; yy < rows; yy++) {
      for (let x = 0; x < cols; x++) {
        let i = yy * cols + x
        if (!(chars[i] === 0x20 && bg[i] === DEFAULT_BG)) { lastRow = Math.max(lastRow, yy); break }
      }
    }

    let lines: Cell[][] = []
    let cursorLine = 0
    let cursorOffset = 0
    let y = 0
    while (y <= lastRow) {
      let line: Cell[] = []
      while (true) {
        let soft = wrapped[y] === 1 && y < lastRow
        let rowStart = y * cols
        let used = cols
        if (!soft) {
          used = 0
          for (let x = 0; x < cols; x++) {
            let i = rowStart + x
            if (!(chars[i] === 0x20 && bg[i] === DEFAULT_BG)) used = x + 1
          }
        }
        if (y === cy) {
          if (!soft) used = Math.max(used, cx)
          cursorLine = lines.length
          cursorOffset = line.length + cx
        }
        for (let x = 0; x < used; x++) {
          let i = rowStart + x
          line.push({ ch: chars[i], fg: fg[i], bg: bg[i] })
        }
        y++
        if (!soft) break
      }
      lines.push(line)
    }

    // 2. Re-wrap every logical line at the new width, recording where the
    //    cursor lands and which produced rows are soft continuations.
    let outRows: Cell[][] = []
    let outWrapped: number[] = []
    let curRow = 0
    let curCol = 0
    for (let li = 0; li < lines.length; li++) {
      let cells = lines[li]
      let startRow = outRows.length
      if (cells.length === 0) {
        outRows.push([])
        outWrapped.push(0)
      } else {
        for (let off = 0; off < cells.length; off += newCols) {
          outRows.push(cells.slice(off, off + newCols))
          outWrapped.push(off + newCols < cells.length ? 1 : 0)
        }
      }
      if (li === cursorLine) {
        curRow = startRow + Math.floor(cursorOffset / newCols)
        curCol = cursorOffset % newCols
      }
    }

    // 3. Blit the reflowed rows into the new grid. If they overflow the new
    //    height, keep the bottom (most recent) rows - there is no scrollback,
    //    so older lines fall off the top as they would while running.
    let newChars = new Uint32Array(newCols * newRows).fill(0x20)
    let newFg = new Uint32Array(newCols * newRows).fill(DEFAULT_FG)
    let newBg = new Uint32Array(newCols * newRows).fill(DEFAULT_BG)
    let newWrapped = new Uint8Array(newRows)
    let firstRow = Math.max(0, outRows.length - newRows)
    for (let ry = 0; firstRow + ry < outRows.length && ry < newRows; ry++) {
      let src = outRows[firstRow + ry]
      let dst = ry * newCols
      for (let x = 0; x < src.length && x < newCols; x++) {
        newChars[dst + x] = src[x].ch
        newFg[dst + x] = src[x].fg
        newBg[dst + x] = src[x].bg
      }
      newWrapped[ry] = outWrapped[firstRow + ry]
    }

    chars = newChars
    fg = newFg
    bg = newBg
    wrapped = newWrapped
    cols = newCols
    rows = newRows
    n = cols * rows
    cx = Math.max(0, Math.min(curCol, cols - 1))
    cy = Math.max(0, Math.min(curRow - firstRow, rows - 1))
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
    screen.dirtyTop = 0
    screen.dirtyBottom = rows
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
    bracketedPaste: false,
    appCursorKeys: false,
    // Everything is dirty until the consumer has painted it once.
    dirtyTop: 0,
    dirtyBottom: rows,
    markClean: () => {
      screen.dirtyTop = rows
      screen.dirtyBottom = 0
    },
    write,
    resize,
  }
  return screen
}