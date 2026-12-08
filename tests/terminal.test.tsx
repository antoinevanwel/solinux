// The GPU terminal mounted headless with its real glyph cache: what the
// shader draws for written cells and the cursor, that row-band uploads land
// where they belong, that font glyphs arrive lazily with fallback, that an
// idle terminal stops asking for frames, that keys reach the host, and that
// a zoom rebuilds the grid.
//
// Ink checks use the full block U+2588: it is drawn by the cache itself
// (no font, no wait) and covers the whole cell, so a cell showing it reads as
// pure foreground and every other cell as pure background.

import { test, expect } from "@solidrt/test"

import { Terminal, type TerminalHandle } from "../src/terminal/terminal"
import { DEFAULT_BG, DEFAULT_FG } from "../src/terminal/theme"

type App = Parameters<Parameters<typeof test>[1]>[0]

const BLOCK = "\u2588"

let rgb = (c: number) => [(c >> 16) & 255, (c >> 8) & 255, c & 255]

// The center pixel of cell (cx, cy), as [r, g, b].
function cellColor(app: App, term: TerminalHandle, cx: number, cy: number) {
  let { width, height } = term.cell()
  let [r, g, b] = app
    .find({ kind: "texture" })
    .pixel(cx * width + (width >> 1), cy * height + (height >> 1))
  return [r, g, b]
}

// Every pixel of cell (cx, cy), as one [r, g, b] list per pixel.
function cellPixels(app: App, term: TerminalHandle, cx: number, cy: number) {
  let { width, height } = term.cell()
  let tex = app.find({ kind: "texture" })
  let out: number[][] = []
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let [r, g, b] = tex.pixel(cx * width + x, cy * height + y)
      out.push([r, g, b])
    }
  return out
}

// How many pixels of the cell are not the default background: its ink.
function inkOf(app: App, term: TerminalHandle, cx: number, cy: number) {
  let bg = rgb(DEFAULT_BG)
  return cellPixels(app, term, cx, cy).filter((p) => p.some((v, i) => Math.abs(v - bg[i]) > 8)).length
}

function expectColor(got: number[], want: number) {
  let w = rgb(want)
  for (let i = 0; i < 3; i++) expect(Math.abs(got[i] - w[i])).toBeLessThanOrEqual(2)
}

type Mounted = { term: TerminalHandle; inputs: (Uint8Array | string)[]; sizes: [number, number][] }

async function mountTerminal(app: App): Promise<Mounted> {
  let m = { inputs: [], sizes: [] } as unknown as Mounted
  await app.mount(() => (
    <Terminal
      onReady={(t) => (m.term = t)}
      onInput={(d) => m.inputs.push(d)}
      onResize={(c, r) => m.sizes.push([c, r])}
    />
  ))
  await app.settle()
  return m
}

let enc = new TextEncoder()

test("written cells draw their glyph in the foreground on the background", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode(BLOCK))
  await app.settle()
  expectColor(cellColor(app, term, 0, 0), DEFAULT_FG)
  expectColor(cellColor(app, term, 3, 0), DEFAULT_BG)
})

test("SGR colors reach the shader through the integer cell texture", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("\x1b[38;2;255;0;0m\x1b[48;2;0;0;255m" + BLOCK + " \x1b[0m"))
  await app.settle()
  expectColor(cellColor(app, term, 0, 0), 0xff0000) // glyph ink: foreground
  expectColor(cellColor(app, term, 1, 0), 0x0000ff) // blank: background
})

test("a later write to another row uploads that band without disturbing the rest", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode(BLOCK))
  await app.settle()
  term.write(enc.encode("\x1b[3;5H" + BLOCK))
  await app.settle()
  expectColor(cellColor(app, term, 0, 0), DEFAULT_FG)
  expectColor(cellColor(app, term, 4, 2), DEFAULT_FG)
  expectColor(cellColor(app, term, 4, 1), DEFAULT_BG)
  expect(term.read()).toBe(`${BLOCK}\n\n    ${BLOCK}`)
})

test("the cursor is drawn by the shader and blinks on frame time", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("\x1b[2;3H"))
  await app.settle()
  // Blink on: the block shows on the cursor cell only.
  expectColor(cellColor(app, term, 2, 1), DEFAULT_FG)
  expectColor(cellColor(app, term, 3, 1), DEFAULT_BG)
  // Past the on phase (750 of every 1250 ms): gone.
  await app.advance(800)
  expectColor(cellColor(app, term, 2, 1), DEFAULT_BG)
  // And back for the next period.
  await app.advance(500)
  expectColor(cellColor(app, term, 2, 1), DEFAULT_FG)
})

test("a hidden cursor is not drawn", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("\x1b[?25l"))
  await app.settle()
  expectColor(cellColor(app, term, 0, 0), DEFAULT_BG)
})

test("an idle terminal comes to rest instead of drawing every frame", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode(BLOCK))
  // Fails after 5 s of app time if anything still demands frames - which a
  // standing onFrame does. Pending blink timers are not waited for.
  await app.settle()
  expectColor(cellColor(app, term, 0, 0), DEFAULT_FG)
})

test("keys and typed text reach the host as tty bytes", async (app) => {
  let m = await mountTerminal(app)
  await app.type("ls")
  await app.key("Enter")
  await app.key("ArrowUp")
  let text = m.inputs.map((d) => (typeof d === "string" ? d : String.fromCharCode(...d))).join("")
  expect(text).toBe("ls\r\x1b[A")
})

test("cursor keys switch to SS3 while the guest enables DECCKM", async (app) => {
  let m = await mountTerminal(app)
  let sent = () => m.inputs.map((d) => (typeof d === "string" ? d : String.fromCharCode(...d))).join("")
  await app.key("ArrowLeft")
  await app.key("Home")
  m.term.write(new TextEncoder().encode("\x1b[?1h"))
  await app.key("ArrowLeft")
  await app.key("End")
  m.term.write(new TextEncoder().encode("\x1b[?1l"))
  await app.key("ArrowUp")
  expect(sent()).toBe("\x1b[D\x1b[H\x1bOD\x1bOF\x1b[A")
})

let inputText = (m: Mounted) =>
  m.inputs.map((d) => (typeof d === "string" ? d : String.fromCharCode(...d))).join("")

test("Ctrl+Shift+V pastes the clipboard with line breaks as Enter", async (app) => {
  let m = await mountTerminal(app)
  app.setClipboard({ text: "echo one\necho two\r\n" })
  await app.key("V", { ctrl: true, shift: true })
  await app.settle()
  expect(inputText(m)).toBe("echo one\recho two\r")
})

test("plain Ctrl+V still sends ^V to the guest", async (app) => {
  let m = await mountTerminal(app)
  app.setClipboard({ text: "nope" })
  await app.key("v", { ctrl: true })
  await app.settle()
  expect(inputText(m)).toBe("\x16")
})

test("a paste is bracketed once the guest enables DECSET 2004", async (app) => {
  let m = await mountTerminal(app)
  m.term.write(new TextEncoder().encode("\x1b[?2004h"))
  app.setClipboard({ text: "ls" })
  await app.key("Insert", { shift: true })
  await app.settle()
  expect(inputText(m)).toBe("\x1b[200~ls\x1b[201~")
})

test("the terminal draws from a single integer cell texture", async (app) => {
  await mountTerminal(app)
  let inv = JSON.stringify(app.gpu({ label: "terminal-cells" }))
  expect(inv).toContain("rgba32ui")
})

test("font glyphs arrive lazily and land with ink", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("\x1b[?25lM"))
  await app.settle()
  expect(inkOf(app, term, 0, 0)).toBeGreaterThan(0)
  expect(inkOf(app, term, 1, 0)).toBe(0)
})

test("a character mono lacks comes from the icon font", async (app) => {
  let { term } = await mountTerminal(app)
  // Braille with all eight dots, which only the icon font has.
  term.write(enc.encode("\x1b[?25l\u28ff"))
  await app.settle()
  expect(inkOf(app, term, 0, 0)).toBeGreaterThan(0)
})

test("a character no font has draws as ?", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("\x1b[?25l\u4e2d ?"))
  await app.settle()
  let missing = cellPixels(app, term, 0, 0)
  expect(missing.some((p) => p.some((v, i) => v !== rgb(DEFAULT_BG)[i]))).toBe(true)
  expect(missing).toEqual(cellPixels(app, term, 2, 0))
})

test("the zoom chords rebuild the glyphs at a new size and resize the grid", async (app) => {
  let m = await mountTerminal(app)
  let before = m.term.cell()
  let [cols] = m.sizes.at(-1)!
  m.term.write(enc.encode(BLOCK))
  await app.key("=", { ctrl: true })
  await app.key("=", { ctrl: true })
  await app.settle()
  let after = m.term.cell()
  expect(after.height).toBeGreaterThan(before.height)
  expect(m.sizes.at(-1)![0]).toBeLessThan(cols)
  // Cells were re-encoded against the new cache.
  expectColor(cellColor(app, m.term, 0, 0), DEFAULT_FG)
  // Nothing reached the guest, and Ctrl+0 goes back.
  await app.key("0", { ctrl: true })
  await app.settle()
  expect(m.term.cell()).toEqual(before)
  expect(m.inputs).toEqual([])
})

// The grid is every whole cell that fits the window less its padding, with
// no ceiling: a big window gets all its rows and columns, and the host hears
// the size through onResize (the first report can be the floor: the window
// is 0x0 until its first resize lands).
for (let [w, h, scale] of [[1280, 720, 1], [390, 844, 3]] as const) {
  test(`the grid fills a ${w}x${h}@${scale} window`, async (app) => {
    let m = await mountTerminal(app)
    let { width, height } = m.term.cell()
    let cols = Math.floor((w * scale - 24) / width)
    let rows = Math.floor((h * scale - 24) / height)
    expect(m.sizes.at(-1)).toEqual([cols, rows])
  }, { size: [w, h], scale })
}
