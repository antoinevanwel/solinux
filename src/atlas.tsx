// Font atlas: bake one GPU texture holding every glyph the terminal can show,
// cache it to disk, and reload it on later launches. The terminal shader
// indexes into this atlas per cell (see index.tsx). Baking technique is from
// the solidrt-open terminal example.
//
// Two kinds of cell live in the atlas. Most are baked from the font, at 4x
// size and downsampled (see SS below). The box-drawing and block-element
// range is instead drawn pixel by pixel (see boxdraw.ts), because line art has
// to tile across cells and the phase search that sharpens letters would nick
// the joins.

import { measureText, onLayout } from "@solidrt/core";
import {
  captureSnapshot,
  readTexture,
  createTexture,
  destroyTexture,
} from "@solidrt/core/gpu";
import { file } from "flux:fs";

import { drawBoxGlyph, BOX_FIRST, BOX_LAST, BOX_COUNT } from "./boxdraw";

// The "mono" role alias resolves to the runtime's built-in mono font on
// every platform; a literal family name silently falls back to the default
// sans where it is missing (Android), which breaks the fixed-cell grid.
let FONT = "mono";
let FONT_SIZE = 11;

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

// Atlas cell layout: the dense ASCII block first, so the common lookup stays
// `cp - 0x20`, then the font-baked extras, then the drawn box-drawing range.
// Only the first two groups need a cell in the builder tree.
const FONT_COUNT = ASCII_COUNT + EXTRAS.length;
const BOX_BASE = FONT_COUNT;
const COUNT = FONT_COUNT + BOX_COUNT;

// Wide rather than tall on purpose: the builder tree renders its cells at 4x,
// and at 16 columns the tree would be taller than most windows - which bakes
// clipped, empty glyphs (see the warning below). The shader reads the column
// count as a uniform, so this is free to change.
const ATLAS_COLS = 32;
const ATLAS_ROWS = Math.ceil(COUNT / ATLAS_COLS);
const BUILDER_ROWS = Math.ceil(FONT_COUNT / ATLAS_COLS);

let CHARS: string[] = [];
for (let c = ASCII_FIRST; c <= ASCII_LAST; c++)
  CHARS.push(String.fromCharCode(c));
for (let cp of EXTRAS) CHARS.push(String.fromCodePoint(cp));

// A baked atlas already uploaded to the GPU: the texture id plus the geometry
// the shader needs to slice it into glyph cells.
export type Atlas = {
  id: number;
  cellW: number;
  cellH: number;
  cols: number;
  count: number;
};

// The baked atlas before it becomes a GPU texture: the raw RGBA pixels plus
// the geometry needed to slice them back into glyph cells. This is what gets
// persisted to disk and reconstituted on the next launch. There is no
// codepoint range in here: glyphFor owns the codepoint-to-cell mapping, and a
// change to it means a new glyph set, which is what the cache version below
// invalidates.
export type AtlasData = {
  data: Uint8Array;
  atlasW: number;
  atlasH: number;
  cellW: number;
  cellH: number;
  cols: number;
  count: number;
};

// The cache holds pixels for one exact glyph set; changing that set (or the
// bake) means bumping this, which lands the new atlas on a filename of its own
// and leaves the stale one to be ignored.
const ATLAS_VERSION = 2;
const ATLAS_CACHE_PATH = `atlas-font${FONT_SIZE}-v${ATLAS_VERSION}.bin`;
const ATLAS_MAGIC = 0x41544c53; // "ATLS"
const ATLAS_HEADER_BYTES = 28;

// Supersample factor for the bake: glyphs are rendered at SS times the target
// size and box-downsampled back. Two separate wins come out of that. The
// rasterizer under-inks fractionally positioned stems at 1x (measured ~25%
// light on this font at 14px, while pixel-aligned stems match exactly), and
// downsampling a 4x render recovers the missing ink. And because the
// downsample window can start at any whole source pixel, shifting it yields
// 1/SS-pixel positioning phases for free - no re-render - which is what the
// phase search below exploits.
const SS = 4;

// Serialize an atlas as a fixed little-endian header (magic plus the six
// geometry fields) followed by the raw RGBA pixels. Little-endian and
// self-describing so the file is portable and self-validating on load.
function encodeAtlas(d: AtlasData): Uint8Array {
  let out = new Uint8Array(ATLAS_HEADER_BYTES + d.data.length);
  let dv = new DataView(out.buffer);
  dv.setUint32(0, ATLAS_MAGIC, true);
  dv.setUint32(4, d.atlasW, true);
  dv.setUint32(8, d.atlasH, true);
  dv.setUint32(12, d.cellW, true);
  dv.setUint32(16, d.cellH, true);
  dv.setUint32(20, d.cols, true);
  dv.setUint32(24, d.count, true);
  out.set(d.data, ATLAS_HEADER_BYTES);
  return out;
}

// Parse a cache file back into AtlasData, returning undefined on any mismatch
// (wrong magic, truncated, a pixel length that disagrees with the header, or a
// glyph count that is not the one this build indexes) so an unusable cache
// falls back to a rebuild. The glyph set itself is versioned by filename.
function decodeAtlas(bytes: Uint8Array): AtlasData | undefined {
  if (bytes.length < ATLAS_HEADER_BYTES) return undefined;
  let dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== ATLAS_MAGIC) return undefined;
  let atlasW = dv.getUint32(4, true);
  let atlasH = dv.getUint32(8, true);
  let count = dv.getUint32(24, true);
  let data = bytes.subarray(ATLAS_HEADER_BYTES);
  if (data.length !== atlasW * atlasH * 4 || count !== COUNT) return undefined;
  return {
    data,
    atlasW,
    atlasH,
    cellW: dv.getUint32(12, true),
    cellH: dv.getUint32(16, true),
    cols: dv.getUint32(20, true),
    count,
  };
}

// Read the cached atlas, or undefined if it is absent or unusable.
export async function loadAtlasData(): Promise<AtlasData | undefined> {
  let f = file(ATLAS_CACHE_PATH);
  if (!(await f.exists())) return undefined;
  return decodeAtlas(await f.bytes());
}

// Persist a freshly baked atlas for the next launch.
export async function saveAtlasData(d: AtlasData): Promise<void> {
  await file(ATLAS_CACHE_PATH).write(encodeAtlas(d));
}

// Upload baked atlas pixels to the GPU and package them as a ready-to-use
// Atlas. The texture is intentionally ownerless (created off a promise tick),
// so it lives for the whole app run rather than being freed when the builder
// unmounts.
export function atlasToTexture(d: AtlasData): Atlas {
  let id = createTexture(d.data, d.atlasW, d.atlasH);
  return {
    id,
    cellW: d.cellW,
    cellH: d.cellH,
    cols: d.cols,
    count: d.count,
  };
}

// ---------------------------------------------------------------------------
// Font atlas baked from SolidRT's own text renderer (see the terminal example
// in solidrt-open for the technique).
// ---------------------------------------------------------------------------

// One glyph's supersampled pixels box-downsampled to the target cell, with the
// sampling window shifted by (dx, dy) whole source pixels. Reads outside the
// source count as zero, so a shift that would drag ink off the cell edge shows
// up as lost ink and gets rejected by the caller.
function downsample(
  src: { data: Uint8Array; width: number; height: number },
  pw: number,
  ph: number,
  dx: number,
  dy: number,
): Uint8Array {
  let out = new Uint8Array(pw * ph);
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      let sum = 0;
      for (let sy = 0; sy < SS; sy++) {
        let ty = y * SS + sy + dy;
        if (ty >= src.height) continue;
        for (let sx = 0; sx < SS; sx++) {
          let tx = x * SS + sx + dx;
          if (tx >= src.width) continue;
          sum += src.data[(ty * src.width + tx) * 4];
        }
      }
      out[y * pw + x] = sum / (SS * SS);
    }
  }
  return out;
}

// Sharpness score. Shifting the phase barely changes how much ink a glyph
// carries - it just lands in different columns - so maximizing the sum of
// squares picks the phase that concentrates each stem into the fewest pixels.
// That is what a hinted rasterizer achieves by grid-fitting the outline, and
// it is the closest we can get without hinting control.
function energy(c: Uint8Array): number {
  let e = 0;
  for (let i = 0; i < c.length; i++) e += c[i] * c[i];
  return e;
}

function ink(c: Uint8Array): number {
  let t = 0;
  for (let i = 0; i < c.length; i++) t += c[i];
  return t;
}
export function AtlasBuilder(props: { onReady: (atlas: AtlasData) => void }) {
  let cell = measureText("M", { fontFamily: FONT, fontSize: FONT_SIZE });
  let cellW = Math.ceil(cell.width);
  let cellH = Math.ceil(cell.height);
  // The cells the tree actually renders: SS times the target, so each snapshot
  // carries SS x SS source samples per final texel.
  let hiW = cellW * SS;
  let hiH = cellH * SS;

  // Only the font-baked cells need a node in the tree; the box-drawing range
  // is drawn into the finished atlas below.
  let refs: { id: number }[] = new Array(FONT_COUNT);
  let done = false;

  onLayout(() => {
    if (done) return;
    for (let i = 0; i < FONT_COUNT; i++) if (!refs[i]) return;
    done = true;

    Promise.all(refs.map((r) => captureSnapshot(r.id)))
      .then((snaps) => {
        let pw = Math.floor(snaps[0].width / SS);
        let ph = Math.floor(snaps[0].height / SS);
        let texes = snaps.map((s) => readTexture(s.id));

        // Score every (dx, dy) phase for every glyph up front. Phases that
        // lose ink off an edge score zero so they can never win.
        let scores = new Float64Array(FONT_COUNT * SS * SS);
        for (let i = 0; i < FONT_COUNT; i++) {
          let full = ink(downsample(texes[i], pw, ph, 0, 0));
          for (let dy = 0; dy < SS; dy++) {
            for (let dx = 0; dx < SS; dx++) {
              let c = downsample(texes[i], pw, ph, dx, dy);
              scores[(i * SS + dy) * SS + dx] =
                ink(c) < full * 0.995 ? 0 : energy(c);
            }
          }
        }

        // One vertical phase for the whole set - glyphs share a baseline, and
        // letting it vary per glyph would make the text bounce line to line.
        // Horizontal phase is chosen per glyph, which is exactly what hinting
        // does: it moves each glyph's stems onto the pixel grid without
        // touching the advance, so the cell rhythm is untouched.
        let bestDy = 0;
        let bestTotal = -1;
        for (let dy = 0; dy < SS; dy++) {
          let total = 0;
          for (let i = 0; i < FONT_COUNT; i++) {
            let b = 0;
            for (let dx = 0; dx < SS; dx++)
              b = Math.max(b, scores[(i * SS + dy) * SS + dx]);
            total += b;
          }
          if (total > bestTotal) {
            bestTotal = total;
            bestDy = dy;
          }
        }

        let atlasW = ATLAS_COLS * pw;
        let atlasH = ATLAS_ROWS * ph;
        let atlas = new Uint8Array(atlasW * atlasH * 4);
        let blank = 0;

        // Coverage for one cell, written to all three color channels; the
        // shader only reads red, but a grey atlas is far easier to eyeball in
        // a texture dump.
        let put = (i: number, c: Uint8Array) => {
          let ox = (i % ATLAS_COLS) * pw;
          let oy = Math.floor(i / ATLAS_COLS) * ph;
          for (let y = 0; y < ph; y++) {
            for (let x = 0; x < pw; x++) {
              let cov = c[y * pw + x];
              let d = ((oy + y) * atlasW + (ox + x)) * 4;
              atlas[d] = cov;
              atlas[d + 1] = cov;
              atlas[d + 2] = cov;
              atlas[d + 3] = 255;
            }
          }
        };

        for (let i = 0; i < FONT_COUNT; i++) {
          let bestDx = 0;
          let b = -1;
          for (let dx = 0; dx < SS; dx++) {
            let s = scores[(i * SS + bestDy) * SS + dx];
            if (s > b) {
              b = s;
              bestDx = dx;
            }
          }

          let c = downsample(texes[i], pw, ph, bestDx, bestDy);
          if (ink(c) === 0 && CHARS[i] !== " ") blank++;
          put(i, c);
          destroyTexture(snaps[i].id);
        }

        // The builder lays out FONT_COUNT cells at SS x size; if the window
        // cannot fit that, snapshots come back clipped and glyphs land empty.
        // Cheap to detect here, and silent corruption would otherwise be
        // cached.
        if (blank > 0)
          console.log(
            `[atlas] WARNING: ${blank} glyphs baked empty - the ${
              ATLAS_COLS * hiW
            }x${BUILDER_ROWS * hiH} builder tree may not fit the window`,
          );

        // The drawn range: no snapshot, no phase search, just coverage laid
        // down on the pixel grid at the cell size the bake settled on.
        for (let cp = BOX_FIRST; cp <= BOX_LAST; cp++)
          put(BOX_BASE + cp - BOX_FIRST, drawBoxGlyph(cp, pw, ph)!);

        props.onReady({
          data: atlas,
          atlasW,
          atlasH,
          cellW: pw,
          cellH: ph,
          cols: ATLAS_COLS,
          count: COUNT,
        });
      })
      .catch((e) => console.log(`[atlas] failed: ${e}`));
  });

  return (
    <view flexDirection="column" flexShrink={0}>
      {Array.from({ length: BUILDER_ROWS }, (_, row) => (
        <view flexDirection="row" flexShrink={0}>
          {CHARS.slice(row * ATLAS_COLS, row * ATLAS_COLS + ATLAS_COLS).map(
            (ch, i) => (
              <view
                ref={(n: { id: number }) => (refs[row * ATLAS_COLS + i] = n)}
                width={hiW}
                height={hiH}
                flexShrink={0}
              >
                <d-rect color="#000000" />
                <d-text
                  x={0}
                  y={0}
                  w={hiW}
                  fontFamily={FONT}
                  fontSize={FONT_SIZE * SS}
                  fontWeight={400}
                  color="#ffffff"
                >
                  {ch}
                </d-text>
              </view>
            ),
          )}
        </view>
      ))}
    </view>
  );
}

const EXTRA_CELL = new Map<number, number>();
for (let i = 0; i < EXTRAS.length; i++)
  EXTRA_CELL.set(EXTRAS[i], ASCII_COUNT + i);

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
  0xe0b0: 0x25b6, // powerline separators -> triangles
  0xe0b1: 0x3e,
  0xe0b2: 0x25c0,
  0xe0b3: 0x3c,
};

// Codepoint -> atlas cell. The ASCII block is a subtraction, the drawn box
// range an offset, the extras a table lookup; everything else resolves to a
// stand-in that does exist, or to '?'.
export function glyphFor(cp: number): number {
  if (cp >= ASCII_FIRST && cp <= ASCII_LAST) return cp - ASCII_FIRST;
  if (cp >= BOX_FIRST && cp <= BOX_LAST) return BOX_BASE + cp - BOX_FIRST;
  let cell = EXTRA_CELL.get(cp);
  if (cell !== undefined) return cell;
  let alias = ALIASES[cp];
  if (alias !== undefined) return glyphFor(alias);
  // Braille is what TUI graphs plot with (btop, gping) and neither the font
  // nor the drawn range has any of it. A shade block picked by dot count keeps
  // a sparkline reading as a sparkline instead of as a row of '?'.
  if (cp >= 0x2800 && cp <= 0x28ff) {
    let dots = 0;
    for (let bits = cp - 0x2800; bits; bits >>= 1) dots += bits & 1;
    if (dots === 0) return 0;
    return glyphFor(dots <= 2 ? 0x2591 : dots <= 5 ? 0x2592 : 0x2593);
  }
  return 0x3f - ASCII_FIRST; // ?
}
