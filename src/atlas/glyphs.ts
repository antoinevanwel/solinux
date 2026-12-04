// The atlas's glyph set: which codepoints get a cell, in which order, baked
// from which font, and the codepoint-to-cell lookup the terminal runs for
// every cell it paints. Pure data and arithmetic - the bake (bake.tsx) and the
// cache (cache.ts) both read their geometry from here.

import { BOX_FIRST, BOX_LAST, BOX_COUNT } from "./boxdraw";

// The "mono" role alias resolves to the runtime's built-in mono font on
// every platform; a literal family name silently falls back to the default
// sans where it is missing (Android), which breaks the fixed-cell grid.
export const FONT = "mono";
export const FONT_SIZE = 10;

// The icon font this app ships in assets/fonts and binds to the "icons" alias
// via package.json "solidrt.fonts" (the manifest carries that annotation, so
// dev pushes and packs both register it). It is the only source for braille and
// the powerline separators - the built-in mono has neither. Each atlas cell is
// baked with its own family, so borrowing this font for those ranges leaves the
// ASCII block, and therefore the cell metrics and the whole grid, on mono.
export const ICON_FONT = "icons";

const ASCII_FIRST = 0x20;
const ASCII_LAST = 0x7e;
const ASCII_COUNT = ASCII_LAST - ASCII_FIRST + 1;

// Non-ASCII codepoints that get a cell of their own, baked from the font like
// the ASCII block. All of these are in the runtime's built-in mono (Noto Sans
// Mono); one that is not would bake empty and trip the warning in the builder.
// Box drawing and block elements are deliberately absent - they come from
// boxdraw.ts instead.
const EXTRAS = [
  0x00a9, 0x00ab, 0x00ae, 0x00b0, 0x00b1, 0x00b5, 0x00b7, 0x00bb, 0x00d7,
  0x00f7, 0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2026,
  0x2190, 0x2191, 0x2192, 0x2193, 0x2194, 0x2195, 0x2264, 0x2265, 0x25a0,
  0x25a1, 0x25aa, 0x25ab, 0x25b2, 0x25b6, 0x25bc, 0x25c0, 0x25c6, 0x25c7,
  0x25cb, 0x25cf,
];

// Codepoints that only the icon font has: the powerline prompt marks (branch,
// line number, padlock, column) and the four separator wedges with their thin
// variants. Kept to codepoints the font actually covers - anything in the
// unassigned gaps of the private-use block would bake empty.
const ICON_EXTRAS = [
  0xe0a0, 0xe0a1, 0xe0a2, 0xe0a3, 0xe0b0, 0xe0b1, 0xe0b2, 0xe0b3, 0xe0b4,
  0xe0b5, 0xe0b6, 0xe0b7,
];

// Braille is what TUI graphs plot with (btop, gping): 256 contiguous
// codepoints, one per combination of the eight dots, all in the icon font. Big
// enough to be worth an offset rather than a table.
const BRAILLE_FIRST = 0x2800;
const BRAILLE_COUNT = 256;

// Atlas cell layout: the dense ASCII block first, so the common lookup stays
// `cp - 0x20`, then the font-baked ranges, then the drawn box-drawing range
// last (it is the only group with no cell in the builder tree).
const EXTRA_BASE = ASCII_COUNT;
const ICON_EXTRA_BASE = EXTRA_BASE + EXTRAS.length;
const BRAILLE_BASE = ICON_EXTRA_BASE + ICON_EXTRAS.length;
// Cells baked from a font: [0, FONT_COUNT). The drawn box range follows.
export const FONT_COUNT = BRAILLE_BASE + BRAILLE_COUNT;
export const BOX_BASE = FONT_COUNT;
// Every cell in the atlas; a cache file must carry exactly this many.
export const GLYPH_COUNT = FONT_COUNT + BOX_COUNT;

// Atlas texture geometry. Wide rather than tall keeps the texture square-ish;
// the shader reads the column count as a uniform, so this is free to change.
// It has nothing to do with how the builder lays its cells out (see BATCH in
// bake.tsx).
export const ATLAS_COLS = 32;
export const ATLAS_ROWS = Math.ceil(GLYPH_COUNT / ATLAS_COLS);

// One cell to bake from a font: what to render, and which family renders it.
export type Baked = { ch: string; font: string };

// The font-baked cells in atlas order, FONT_COUNT of them.
export const CELLS: Baked[] = [];
for (let c = ASCII_FIRST; c <= ASCII_LAST; c++)
  CELLS.push({ ch: String.fromCharCode(c), font: FONT });
for (let cp of EXTRAS) CELLS.push({ ch: String.fromCodePoint(cp), font: FONT });
for (let cp of ICON_EXTRAS)
  CELLS.push({ ch: String.fromCodePoint(cp), font: ICON_FONT });
for (let i = 0; i < BRAILLE_COUNT; i++)
  CELLS.push({ ch: String.fromCodePoint(BRAILLE_FIRST + i), font: ICON_FONT });

const EXTRA_CELL = new Map<number, number>();
for (let i = 0; i < EXTRAS.length; i++)
  EXTRA_CELL.set(EXTRAS[i], EXTRA_BASE + i);
for (let i = 0; i < ICON_EXTRAS.length; i++)
  EXTRA_CELL.set(ICON_EXTRAS[i], ICON_EXTRA_BASE + i);

// Codepoints with no cell of their own but a close enough stand-in among the
// ones that do. Written as codepoints and resolved through glyphFor, so an
// alias can point at a drawn glyph as easily as a baked one.
const ALIASES: Record<number, number> = {
  0xa0: 0x20, // no-break space
  0x2007: 0x20, // figure space
  0x202f: 0x20, // narrow no-break space
  0x2010: 0x2d, // hyphen
  0x2011: 0x2d, // non-breaking hyphen
  0x2212: 0x2d, // minus sign
  0x2032: 0x27, // prime
  0x2033: 0x22, // double prime
  0x201a: 0x2c, // single low quote
  0x201e: 0x22, // double low quote
  0x2039: 0x3c, // single left angle quote
  0x203a: 0x3e, // single right angle quote
  0x2044: 0x2f, // fraction slash
  0x2713: 0x76, // check mark -> v
  0x2714: 0x76,
  0x2717: 0x78, // ballot X -> x
  0x2718: 0x78,
  0x25b4: 0x25b2, // small triangles -> their full-size cells
  0x25b8: 0x25b6,
  0x25be: 0x25bc,
  0x25c2: 0x25c0,
};

// Codepoint -> atlas cell. The ASCII block is a subtraction, the drawn box and
// braille ranges are offsets, the extras a table lookup; everything else
// resolves to a stand-in that does exist, or to '?'.
export function glyphFor(cp: number): number {
  if (cp >= ASCII_FIRST && cp <= ASCII_LAST) return cp - ASCII_FIRST;
  if (cp >= BOX_FIRST && cp <= BOX_LAST) return BOX_BASE + cp - BOX_FIRST;
  if (cp >= BRAILLE_FIRST && cp < BRAILLE_FIRST + BRAILLE_COUNT)
    return BRAILLE_BASE + cp - BRAILLE_FIRST;
  let cell = EXTRA_CELL.get(cp);
  if (cell !== undefined) return cell;
  let alias = ALIASES[cp];
  if (alias !== undefined) return glyphFor(alias);
  return 0x3f - ASCII_FIRST; // ?
}
