// The GPU terminal mounted headless with a tiny hand-made atlas: what the
// shader draws for written cells and the cursor, that row-band uploads land
// where they belong, that an idle terminal stops asking for frames, and that
// keys reach the host. Plus the font atlas's GPU format and disk cache.

import { test, expect } from "@solidrt/test"
import { createTexture, type TextureId } from "@solidrt/core/gpu"

import { Terminal, type TerminalHandle } from "../src/terminal/terminal"
import {
  atlasToTexture,
  loadAtlasData,
  saveAtlasData,
  type Atlas,
} from "../src/atlas/cache"
import { GLYPH_COUNT } from "../src/atlas/glyphs"
import { DEFAULT_BG, DEFAULT_FG } from "../src/terminal/theme"

// 4x4 cells, 32 per atlas row (glyphFor's ASCII block is `cp - 0x20`). Only
// "A" (cell 33) has ink: a solid block, so a cell showing it reads as pure
// foreground and every other cell as pure background.
const CELL = 4
const ATLAS_COLS = 32
const A_CELL = "A".charCodeAt(0) - 0x20

function fakeAtlas(): Atlas {
  let w = ATLAS_COLS * CELL
  let h = 2 * CELL
  let data = new Uint8Array(w * h)
  let ox = (A_CELL % ATLAS_COLS) * CELL
  let oy = Math.floor(A_CELL / ATLAS_COLS) * CELL
  for (let y = 0; y < CELL; y++)
    for (let x = 0; x < CELL; x++) data[(oy + y) * w + ox + x] = 255
  let id = createTexture(data, w, h, { format: "r8", label: "test-atlas" }) as TextureId
  return { id, cellW: CELL, cellH: CELL, cols: ATLAS_COLS, count: 2 * ATLAS_COLS }
}

let rgb = (c: number) => [(c >> 16) & 255, (c >> 8) & 255, c & 255]

// The center pixel of cell (cx, cy), as [r, g, b].
function cellColor(app: Parameters<Parameters<typeof test>[1]>[0], cx: number, cy: number) {
  let [r, g, b] = app.find({ kind: "texture" }).pixel(cx * CELL + 2, cy * CELL + 2)
  return [r, g, b]
}

function expectColor(got: number[], want: number) {
  let w = rgb(want)
  for (let i = 0; i < 3; i++) expect(Math.abs(got[i] - w[i])).toBeLessThanOrEqual(2)
}

type Mounted = { term: TerminalHandle; inputs: (Uint8Array | string)[] }

async function mountTerminal(app: Parameters<Parameters<typeof test>[1]>[0]): Promise<Mounted> {
  let m = { inputs: [] } as unknown as Mounted
  await app.mount(() => (
    <Terminal
      atlas={fakeAtlas()}
      onReady={(t) => (m.term = t)}
      onInput={(d) => m.inputs.push(d)}
    />
  ))
  await app.frame()
  return m
}

let enc = new TextEncoder()

test("written cells draw their glyph in the foreground on the background", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("A"))
  await app.frame()
  expectColor(cellColor(app, 0, 0), DEFAULT_FG)
  expectColor(cellColor(app, 3, 0), DEFAULT_BG)
})

test("SGR colors reach the shader through the integer cell texture", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("\x1b[38;2;255;0;0m\x1b[48;2;0;0;255mA \x1b[0m"))
  await app.frame()
  expectColor(cellColor(app, 0, 0), 0xff0000) // glyph ink: foreground
  expectColor(cellColor(app, 1, 0), 0x0000ff) // blank: background
})

test("a later write to another row uploads that band without disturbing the rest", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("A"))
  await app.frame()
  term.write(enc.encode("\x1b[3;5HA"))
  await app.frame()
  expectColor(cellColor(app, 0, 0), DEFAULT_FG)
  expectColor(cellColor(app, 4, 2), DEFAULT_FG)
  expectColor(cellColor(app, 4, 1), DEFAULT_BG)
  expect(term.read()).toBe("A\n\n    A")
})

test("the cursor is drawn by the shader and blinks on frame time", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("\x1b[2;3H"))
  await app.frame()
  // Blink on: the block shows on the cursor cell only.
  expectColor(cellColor(app, 2, 1), DEFAULT_FG)
  expectColor(cellColor(app, 3, 1), DEFAULT_BG)
  // Past the on phase (750 of every 1250 ms): gone.
  await app.advance(800)
  expectColor(cellColor(app, 2, 1), DEFAULT_BG)
  // And back for the next period.
  await app.advance(500)
  expectColor(cellColor(app, 2, 1), DEFAULT_FG)
})

test("a hidden cursor is not drawn", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("\x1b[?25l"))
  await app.frame()
  expectColor(cellColor(app, 0, 0), DEFAULT_BG)
})

test("an idle terminal comes to rest instead of drawing every frame", async (app) => {
  let { term } = await mountTerminal(app)
  term.write(enc.encode("A"))
  // Fails after 5 s of app time if anything still demands frames - which a
  // standing onFrame does. Pending blink timers are not waited for.
  await app.settle()
  expectColor(cellColor(app, 0, 0), DEFAULT_FG)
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

test("the font atlas is a single-channel texture", async (app) => {
  await app.mount(() => {
    let w = 64
    let h = 8
    atlasToTexture({ data: new Uint8Array(w * h), atlasW: w, atlasH: h, cellW: 2, cellH: 8, cols: 32, count: 64 })
    return <view />
  })
  let inv = JSON.stringify(app.gpu({ label: "font-atlas" }))
  expect(inv).toContain('"r8"')
})

test("the atlas cache round-trips one byte per pixel", async (app) => {
  await app.mount(() => <view />)
  expect(await loadAtlasData()).toBe(undefined)
  let w = 64
  let h = 16
  let data = new Uint8Array(w * h)
  for (let i = 0; i < data.length; i++) data[i] = i & 255
  await saveAtlasData({ data, atlasW: w, atlasH: h, cellW: 2, cellH: 8, cols: 32, count: GLYPH_COUNT })
  let back = await loadAtlasData()
  expect(back?.data.length).toBe(w * h)
  expect(back?.data[300]).toBe(300 & 255)
  expect([back?.atlasW, back?.atlasH, back?.cellW, back?.cellH]).toEqual([w, h, 2, 8])
})

// The grid is every whole cell that fits the window less its padding, with
// no ceiling: a big window gets all its rows and columns, and the host hears
// the size through onResize (the first report can be the floor: the window
// is 0x0 until its first resize lands).
for (let [w, h, scale] of [[1280, 720, 1], [390, 844, 3]] as const) {
  test(`the grid fills a ${w}x${h}@${scale} window`, async (app) => {
    let sizes: [number, number][] = []
    await app.mount(() => (
      <Terminal atlas={fakeAtlas()} onResize={(c, r) => sizes.push([c, r])} />
    ))
    await app.frame()
    let cols = Math.floor((w * scale - 24) / CELL)
    let rows = Math.floor((h * scale - 24) / CELL)
    expect(sizes.at(-1)).toEqual([cols, rows])
  }, { size: [w, h], scale })
}
