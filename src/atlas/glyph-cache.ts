// The terminal's glyphs, rasterized lazily on first use: every codepoint the
// screen shows maps to a SLOT, and a slot says where its coverage lives and
// how it sits in the cell. The shader reads the slot table and samples one of
// three coverage textures:
//
//   mono  - the runtime's glyph atlas for the mono face (flux:font, "mask"
//           cells, fully hinted: a grid drawn at whole pixels is what "full"
//           hinting is for)
//   icons - the same for the bundled icon font, the fallback for what mono
//           lacks (braille, powerline, Nerd Font icons)
//   box   - box drawing and block elements, drawn here pixel by pixel
//           (boxdraw.ts) so line art tiles across cells exactly
//
// Font cells are made on the runtime's worker thread and land a frame or so
// later; until then the slot draws as blank. The cache never forgets a slot,
// so it holds every glyph it gives one: the atlas never evicts a cell the
// slot table points at. A cache is built for one device
// pixel size: a zoom or a display-scale change builds a new one.
//
// Slot table: one rgba32ui texel per slot, TABLE_W slots per row, slot 0
// blank. A texel is
//   x: atlas x | atlas y << 16   (the glyph's rect in its texture)
//   y: width   | height  << 16
//   z: dx + 32768 | (dy + 32768) << 16   (the rect's top-left in the cell)
//   w: source (SRC_*)

import {
  createFont,
  destroyFont,
  fontAtlas,
  glyphCells,
  holdGlyphs,
  prepareText,
  requestGlyphs,
  type FontId,
  type GlyphCells,
} from "flux:font";
import {
  createMutableTexture,
  createTexture,
  destroyTexture,
  resizeTexture,
  uploadTexture,
  type TextureId,
} from "@solidrt/core/gpu";

import { BOX_COUNT, BOX_FIRST, BOX_LAST, drawBoxGlyph } from "./boxdraw";
import { ALIASES, FONT, ICON_FONT, MISSING } from "./glyphs";

export const TABLE_W = 256;
const TABLE_ROWS = 16; // 4096 slots to start; grows by doubling

export const SRC_NONE = 0;
export const SRC_MONO = 1;
export const SRC_ICONS = 2;
export const SRC_BOX = 3;

const BOX_COLS = 16;

// Codepoints that never carry ink: whitespace, controls, format characters
// (zero-width joiners and the like).
const BLANK = /^[\s\p{Cc}\p{Cf}]$/u;

export type GlyphTextures = {
  monoTex: TextureId;
  iconTex: TextureId;
  boxTex: TextureId;
  glyphTab: TextureId;
};

export type GlyphCache = {
  // The device pixel size the cache was built for.
  fontSize: number;
  // The cell, in device pixels: mono's advance by its line height.
  cellW: number;
  cellH: number;
  // The shader's sampler bindings.
  textures: GlyphTextures;
  // The slot for a codepoint, assigned on first sight. Writes to the slot
  // table are held until commit().
  slot(cp: number): number;
  // Upload the slot table rows that changed and ask the runtime for the font
  // cells requested since the last commit (one batch per font).
  commit(): void;
  destroy(): void;
};

// One font face the cache draws from.
type Face = {
  font: FontId;
  src: number;
  // Baseline, in rows from the cell top.
  baseline: number;
  // Font glyph id -> slot, so two codepoints on one glyph share a slot.
  slots: Map<number, number>;
  // Glyph ids requested since the last commit.
  pending: number[];
  // The atlas's move count the placements were read at; a change means
  // every cell moved (a growth or a repack).
  moves: number;
};

// Each face is its own font with no fallback chain, so every glyph is face
// index 0 of its font. A face column of zeros, as long as `n`.
let zeros = (n: number) => new Uint16Array(n);

export function createGlyphCache(fontSize: number): GlyphCache {
  let makeFace = (family: string, src: number): Face => {
    let font = createFont(
      { fontFamily: family, fontSize, fontWeight: 400 },
      { cells: "mask", hint: "full", label: `font-${family}` },
    );
    return { font, src, baseline: 0, slots: new Map(), pending: [], moves: fontAtlas(font).moves };
  };
  let mono = makeFace(FONT, SRC_MONO);
  let icons = makeFace(ICON_FONT, SRC_ICONS);
  let faces = [mono, icons];

  // The cell is mono's: its advance (whole pixels, since a fully hinted
  // mono advance is whole already) by its line.
  let m = prepareText(mono.font, "M");
  let lineOf = (p: { ascent: Float32Array; descent: Float32Array }) =>
    p.ascent[0] + p.descent[0];
  let cellW = Math.max(1, Math.ceil(m.advance[0] - 0.01));
  let cellH = Math.max(1, Math.ceil(lineOf(m) - 0.01));
  // Each face's line box centered in the cell. For mono that is its own
  // line from the cell top; the icon font's shorter line sits in the middle.
  for (let f of faces) {
    let p = prepareText(f.font, "M");
    f.baseline = Math.round((cellH - lineOf(p)) / 2 + p.ascent[0]);
  }

  // The drawn range, all of it up front: it is integer work on 160 small
  // cells.
  let boxRows = Math.ceil(BOX_COUNT / BOX_COLS);
  let boxW = BOX_COLS * cellW;
  let box = new Uint8Array(boxW * boxRows * cellH);
  for (let i = 0; i < BOX_COUNT; i++) {
    let c = drawBoxGlyph(BOX_FIRST + i, cellW, cellH)!;
    let ox = (i % BOX_COLS) * cellW;
    let oy = Math.floor(i / BOX_COLS) * cellH;
    for (let y = 0; y < cellH; y++)
      box.set(c.subarray(y * cellW, (y + 1) * cellW), (oy + y) * boxW + ox);
  }
  // "r8": coverage only, one byte per pixel.
  let boxTex = createTexture(box, boxW, boxRows * cellH, {
    format: "r8",
    label: "font-box",
    autoFree: false,
  });

  let rows = TABLE_ROWS;
  let table = new Uint32Array(TABLE_W * rows * 4);
  let glyphTab = createMutableTexture(table, TABLE_W, rows, {
    format: "rgba32ui",
    label: "glyph-table",
    autoFree: false,
  });
  let dirtyTop = rows;
  let dirtyBottom = 0;
  let next = 1; // slot 0: blank
  let bySlot = new Map<number, number>(); // codepoint -> slot
  let destroyed = false;

  let alloc = () => {
    if (next >= TABLE_W * rows) {
      let grown = new Uint32Array(table.length * 2);
      grown.set(table);
      table = grown;
      rows *= 2;
      resizeTexture(glyphTab, table, TABLE_W, rows);
      dirtyTop = rows;
      dirtyBottom = 0;
    }
    return next++;
  };

  let write = (
    s: number,
    src: number,
    x: number,
    y: number,
    w: number,
    h: number,
    dx: number,
    dy: number,
  ) => {
    let o = s * 4;
    table[o] = x | (y << 16);
    table[o + 1] = w | (h << 16);
    table[o + 2] = ((dx + 32768) & 0xffff) | (((dy + 32768) & 0xffff) << 16);
    table[o + 3] = src;
    let row = Math.floor(s / TABLE_W);
    if (row < dirtyTop) dirtyTop = row;
    if (row + 1 > dirtyBottom) dirtyBottom = row + 1;
  };

  // Cell i of `c` into slot s. A cell that is not ready (a color glyph, a
  // full atlas) or has no ink draws as blank.
  let place = (f: Face, s: number, c: GlyphCells, i: number) => {
    if (!c.ready[i] || c.width[i] === 0 || c.height[i] === 0) write(s, SRC_NONE, 0, 0, 0, 0, 0, 0);
    else write(s, f.src, c.x[i], c.y[i], c.width[i], c.height[i], c.left[i], f.baseline - c.top[i]);
  };

  // The cells moved: re-read all the face's placements.
  let replaceAll = (f: Face) => {
    let ids = Uint16Array.from(f.slots.keys());
    let cells = glyphCells(f.font, zeros(ids.length), ids);
    for (let i = 0; i < ids.length; i++) place(f, f.slots.get(ids[i])!, cells, i);
  };

  // The face's glyph id for one character, 0 for one it lacks.
  let glyphOf = (f: Face, ch: string) => {
    let p = prepareText(f.font, ch);
    return p.length ? p.glyphs.id[p.glyphs.first[0]] : 0;
  };

  let fontSlot = (f: Face, id: number) => {
    let s = f.slots.get(id);
    if (s !== undefined) return s;
    s = alloc();
    f.slots.set(id, s);
    f.pending.push(id);
    holdGlyphs(f.font, [0], [id]);
    return s;
  };

  let resolve = (cp: number): number => {
    if (cp >= BOX_FIRST && cp <= BOX_LAST) {
      let i = cp - BOX_FIRST;
      let s = alloc();
      write(s, SRC_BOX, (i % BOX_COLS) * cellW, Math.floor(i / BOX_COLS) * cellH, cellW, cellH, 0, 0);
      return s;
    }
    let ch = String.fromCodePoint(cp);
    if (BLANK.test(ch)) return 0;
    for (let f of faces) {
      let id = glyphOf(f, ch);
      if (id !== 0) return fontSlot(f, id);
    }
    let alias = ALIASES[cp];
    if (alias !== undefined) return slot(alias);
    return cp === MISSING ? 0 : slot(MISSING);
  };

  let slot = (cp: number): number => {
    if (cp <= 0x20) return 0;
    let s = bySlot.get(cp);
    if (s === undefined) {
      s = resolve(cp);
      bySlot.set(cp, s);
    }
    return s;
  };

  let upload = () => {
    if (dirtyTop >= dirtyBottom) return;
    uploadTexture(glyphTab, table.subarray(dirtyTop * TABLE_W * 4, dirtyBottom * TABLE_W * 4), {
      x: 0,
      y: dirtyTop,
      width: TABLE_W,
      height: dirtyBottom - dirtyTop,
    });
    dirtyTop = rows;
    dirtyBottom = 0;
  };

  let commit = () => {
    upload();
    for (let f of faces) {
      if (f.pending.length === 0) continue;
      let ids = Uint16Array.from(f.pending);
      f.pending = [];
      requestGlyphs(f.font, zeros(ids.length), ids)
        .then((cells) => {
          if (destroyed) return;
          let moves = fontAtlas(f.font).moves;
          if (moves !== f.moves) {
            f.moves = moves;
            replaceAll(f);
          } else {
            for (let i = 0; i < ids.length; i++) place(f, f.slots.get(ids[i])!, cells, i);
          }
          // The table is a live sampler input: uploading it repaints.
          upload();
        })
        .catch((e) => {
          if (!destroyed) console.log(`[glyphs] rasterizing failed: ${e}`);
        });
    }
  };

  // A missing icon alias falls back to sans, which has none of the icon
  // ranges: everything the fallback was for would show as "?".
  if (glyphOf(icons, "") === 0)
    console.log(`[glyphs] WARNING: font "${ICON_FONT}" has no powerline glyphs - is it registered?`);

  // The ASCII block is what nearly every screen starts with: ask for it now
  // so the first frame's text is already on its way.
  for (let cp = 0x21; cp < 0x7f; cp++) slot(cp);
  commit();

  return {
    fontSize,
    cellW,
    cellH,
    textures: { monoTex: fontAtlas(mono.font).texture as TextureId, iconTex: fontAtlas(icons.font).texture as TextureId, boxTex, glyphTab },
    slot,
    commit,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      for (let f of faces) destroyFont(f.font);
      destroyTexture(boxTex);
      destroyTexture(glyphTab);
    },
  };
}
