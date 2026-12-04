// The screen model on its own: what a byte stream does to the grid, and
// which rows it reports dirty - the renderer uploads only those rows, so a
// change outside the reported range would never reach the screen.

import { test, expect } from "flux:test"
import { createScreen } from "../src/terminal/screen"
import { DEFAULT_BG, DEFAULT_FG } from "../src/terminal/theme"

let enc = new TextEncoder()

function screenOf(cols = 10, rows = 5, reply?: (s: string) => void) {
  let s = createScreen(cols, rows, reply)
  s.markClean()
  return s
}

function dirty(s: { dirtyTop: number; dirtyBottom: number }) {
  return s.dirtyTop < s.dirtyBottom ? [s.dirtyTop, s.dirtyBottom] : null
}

function row(s: ReturnType<typeof createScreen>, y: number) {
  let out = ""
  for (let x = 0; x < s.cols; x++) out += String.fromCodePoint(s.chars[y * s.cols + x])
  return out.trimEnd()
}

test("a new screen is dirty everywhere until marked clean", () => {
  let s = createScreen(10, 5)
  expect(dirty(s)).toEqual([0, 5])
  s.markClean()
  expect(dirty(s)).toBe(null)
})

test("printing dirties only the row written to and moves the cursor", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[3;1Hhi"))
  expect(dirty(s)).toEqual([2, 3])
  expect(row(s, 2)).toBe("hi")
  expect([s.cursorX, s.cursorY]).toEqual([2, 2])
})

test("a cursor move alone dirties no row", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[4;7H"))
  expect(dirty(s)).toBe(null)
  expect([s.cursorX, s.cursorY]).toEqual([6, 3])
})

test("hiding the cursor is reported without dirtying a row", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[?25l"))
  expect(s.cursorVisible).toBe(false)
  expect(dirty(s)).toBe(null)
  s.write(enc.encode("\x1b[?25h"))
  expect(s.cursorVisible).toBe(true)
})

test("writes across several rows widen the dirty range to cover them all", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[2;1Ha"))
  s.write(enc.encode("\x1b[4;1Hb"))
  expect(dirty(s)).toEqual([1, 4])
})

test("a line feed on the last row scrolls and dirties the whole region", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[1;1Htop\x1b[5;1H"))
  s.markClean()
  s.write(enc.encode("\n"))
  expect(dirty(s)).toEqual([0, 5])
  expect(row(s, 0)).toBe("") // "top" scrolled off
})

test("a scroll inside a scroll region dirties only that region", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[2;4r")) // region rows 2-4 (1-based)
  s.write(enc.encode("\x1b[4;1H"))
  s.markClean()
  s.write(enc.encode("\n"))
  expect(dirty(s)).toEqual([1, 4])
})

test("erase in line dirties that row, erase below dirties from the cursor down", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[2;3H"))
  s.markClean()
  s.write(enc.encode("\x1b[K"))
  expect(dirty(s)).toEqual([1, 2])
  s.markClean()
  s.write(enc.encode("\x1b[J"))
  expect(dirty(s)).toEqual([1, 5])
})

test("deleting and inserting characters dirties the cursor row", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[3;1Habcdef\x1b[3;2H"))
  s.markClean()
  s.write(enc.encode("\x1b[2P"))
  expect(row(s, 2)).toBe("adef")
  expect(dirty(s)).toEqual([2, 3])
  s.markClean()
  s.write(enc.encode("\x1b[1@"))
  expect(row(s, 2)).toBe("a def")
  expect(dirty(s)).toEqual([2, 3])
})

test("a resize marks every row of the new grid dirty", () => {
  let s = screenOf()
  s.resize(20, 8)
  expect(dirty(s)).toEqual([0, 8])
  s.markClean()
  expect(dirty(s)).toBe(null)
})

test("a resize re-wraps a soft-wrapped line at the new width", () => {
  let s = screenOf(4, 4)
  s.write(enc.encode("abcdef"))
  expect([row(s, 0), row(s, 1)]).toEqual(["abcd", "ef"])
  s.resize(8, 4)
  expect(row(s, 0)).toBe("abcdef")
  expect([s.cursorX, s.cursorY]).toEqual([6, 0])
})

test("SGR colors land on the written cells", () => {
  let s = screenOf()
  s.write(enc.encode("\x1b[31;44mx\x1b[0my"))
  expect(s.fg[0]).not.toBe(DEFAULT_FG)
  expect(s.bg[0]).not.toBe(DEFAULT_BG)
  expect([s.fg[1], s.bg[1]]).toEqual([DEFAULT_FG, DEFAULT_BG])
})

test("UTF-8 sequences decode to one cell per codepoint", () => {
  let s = screenOf()
  s.write(enc.encode("─⠁"))
  expect([s.chars[0], s.chars[1]]).toEqual([0x2500, 0x2801])
  expect(s.cursorX).toBe(2)
})

test("a cursor position request is answered through the reply callback", () => {
  let replies: string[] = []
  let s = screenOf(10, 5, (r) => replies.push(r))
  s.write(enc.encode("\x1b[3;4H\x1b[6n"))
  expect(replies).toEqual(["\x1b[3;4R"])
})

test("DECSET 1 turns on application cursor keys, DECRST and a full reset turn them off", () => {
  let s = screenOf()
  expect(s.appCursorKeys).toBe(false)
  s.write(enc.encode("\x1b[?1h"))
  expect(s.appCursorKeys).toBe(true)
  s.write(enc.encode("\x1b[?1l"))
  expect(s.appCursorKeys).toBe(false)
  s.write(enc.encode("\x1b[?1h\x1bc"))
  expect(s.appCursorKeys).toBe(false)
})
