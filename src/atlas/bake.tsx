// Bake the font atlas from SolidRT's own text renderer (the technique is from
// the solidrt-open terminal example): mount the glyph cells in batches,
// snapshot them, and reduce the snapshots to one coverage byte per pixel.
//
// Two kinds of cell live in the atlas. Most are baked from the font, at 4x
// size and downsampled (see SS below). The box-drawing and block-element
// range is instead drawn pixel by pixel (see boxdraw.ts), because line art has
// to tile across cells and the phase search that sharpens letters would nick
// the joins.

import { createSignal, measureText, onLayout, untrack } from "@solidrt/core";
import { captureSnapshot } from "@solidrt/core/gpu";

import { drawBoxGlyph, BOX_FIRST, BOX_LAST } from "./boxdraw";
import {
  ATLAS_COLS,
  ATLAS_ROWS,
  BOX_BASE,
  CELLS,
  FONT,
  FONT_COUNT,
  FONT_SIZE,
  GLYPH_COUNT,
  ICON_FONT,
} from "./glyphs";
import type { AtlasData } from "./cache";

// Supersample factor for the bake: glyphs are rendered at SS times the target
// size and box-downsampled back. Two separate wins come out of that. The
// rasterizer under-inks fractionally positioned stems at 1x (measured ~25%
// light on this font at 14px, while pixel-aligned stems match exactly), and
// downsampling a 4x render recovers the missing ink. And because the
// downsample window can start at any whole source pixel, shifting it yields
// 1/SS-pixel positioning phases for free - no re-render - which is what the
// phase search below exploits.
const SS = 4;

// One glyph's supersampled coverage, one byte per source pixel: what a snapshot
// of a builder cell reduces to (the bake reads a single channel, and the whole
// set has to stay resident across batches).
type Source = { data: Uint8Array; width: number; height: number };

// One glyph's supersampled pixels box-downsampled to the target cell, with the
// sampling window shifted by (dx, dy) whole source pixels. Reads outside the
// source count as zero, so a shift that would drag ink off the cell edge shows
// up as lost ink and gets rejected by the caller.
function downsample(
  src: Source,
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
          sum += src.data[ty * src.width + tx];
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
// The two cells that carry no ink on purpose: space, and the braille pattern
// with no dots raised. Everything else baking empty is a fault worth a warning.
const BLANK_BY_DESIGN = new Set([" ", "⠀"]);

// How many cells the builder mounts at once. Each is rendered at SS x the
// target size, so an 8x8 grid is already 224x480 logical pixels at font size
// 11 - and a cell the window cannot fit snapshots back empty. Baking the set in
// batches this size keeps the tree inside a phone in portrait no matter how
// many glyphs the atlas grows to; only the cache write waits for the last one.
const BUILDER_COLS = 8;
const BUILDER_ROWS = 8;
const BATCH = BUILDER_COLS * BUILDER_ROWS;
const BATCHES = Math.ceil(FONT_COUNT / BATCH);

export function AtlasBuilder(props: { onReady: (atlas: AtlasData) => void }) {
  let cell = measureText("M", { fontFamily: FONT, fontSize: FONT_SIZE });
  let cellW = Math.ceil(cell.width);
  let cellH = Math.ceil(cell.height);
  // The cells the tree actually renders: SS times the target, so each snapshot
  // carries SS x SS source samples per final texel.
  let hiW = cellW * SS;
  let hiH = cellH * SS;

  // Supersampled coverage for every font-baked cell. Collected batch by batch
  // and kept until the last one lands, because the phase search settles on one
  // baseline for the whole set. The box-drawing range needs no source: it is
  // drawn straight into the finished atlas.
  let srcs: Source[] = new Array(FONT_COUNT);
  // Cell count and node refs for the batch currently mounted.
  let [batch, setBatch] = createSignal(0);
  let refs: { id: number }[] = [];
  let busy = false;
  let done = false;

  let batchLen = (b: number) => Math.min(BATCH, FONT_COUNT - b * BATCH);

  // Every source is in: pick phases, lay the cells out in the atlas, draw the
  // box range at the cell size the bake settled on, and hand it over.
  let finish = () => {
    let pw = Math.floor(srcs[0].width / SS);
    let ph = Math.floor(srcs[0].height / SS);

    // Score every (dx, dy) phase for every glyph up front. Phases that
    // lose ink off an edge score zero so they can never win.
    let scores = new Float64Array(FONT_COUNT * SS * SS);
    for (let i = 0; i < FONT_COUNT; i++) {
      let full = ink(downsample(srcs[i], pw, ph, 0, 0));
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          let c = downsample(srcs[i], pw, ph, dx, dy);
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
    let atlas = new Uint8Array(atlasW * atlasH);
    let blank = 0;

    // Coverage for one cell, one byte per pixel (the atlas is "r8").
    let put = (i: number, c: Uint8Array) => {
      let ox = (i % ATLAS_COLS) * pw;
      let oy = Math.floor(i / ATLAS_COLS) * ph;
      for (let y = 0; y < ph; y++) {
        for (let x = 0; x < pw; x++) {
          atlas[(oy + y) * atlasW + (ox + x)] = c[y * pw + x];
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

      let c = downsample(srcs[i], pw, ph, bestDx, bestDy);
      if (ink(c) === 0 && !BLANK_BY_DESIGN.has(CELLS[i].ch)) blank++;
      put(i, c);
    }

    // An empty cell means the window could not fit the batch grid, or - for
    // the ranges baked from ICON_FONT - that the alias never registered and
    // the family fell back to something without those glyphs. Cheap to
    // detect here, and silent corruption would otherwise be cached.
    if (blank > 0)
      console.log(
        `[atlas] WARNING: ${blank} of ${FONT_COUNT} glyphs baked empty - the ` +
          `${BUILDER_COLS * hiW}x${BUILDER_ROWS * hiH} batch grid may not fit ` +
          `the window, or "${ICON_FONT}" may not be registered`,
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
      count: GLYPH_COUNT,
    });
  };

  // postLayout fires every frame, so this runs until the mounted batch has all
  // its refs, captures it, then advances - which re-renders the tree with the
  // next batch and brings us back here on a later frame.
  onLayout(() => {
    if (done || busy) return;
    let b = untrack(batch);
    let n = batchLen(b);
    for (let i = 0; i < n; i++) if (!refs[i]) return;
    busy = true;

    Promise.all(refs.slice(0, n).map((r) => captureSnapshot(r.id)))
      .then((snaps) => {
        for (let i = 0; i < n; i++) {
          let tex = snaps[i];
          // Keep the red channel only: it is all the bake reads, and every
          // source stays resident until the last batch lands.
          let cov = new Uint8Array(tex.width * tex.height);
          for (let p = 0; p < cov.length; p++) cov[p] = tex.data[p * 4];
          srcs[b * BATCH + i] = {
            data: cov,
            width: tex.width,
            height: tex.height,
          };
        }
        refs = [];
        busy = false;
        if (b + 1 < BATCHES) setBatch(b + 1);
        else {
          done = true;
          finish();
        }
      })
      .catch((e) => console.log(`[atlas] failed: ${e}`));
  });

  // The cells of the current batch, laid out in the batch grid. Reading batch()
  // here is what swaps the tree over once a batch has been captured.
  let grid = () => {
    let b = batch();
    let start = b * BATCH;
    let n = batchLen(b);
    return Array.from(
      { length: Math.ceil(n / BUILDER_COLS) },
      (_, row) => (
        <view flexDirection="row" flexShrink={0}>
          {CELLS.slice(
            start + row * BUILDER_COLS,
            start + Math.min(n, (row + 1) * BUILDER_COLS),
          ).map((c, i) => (
            <view
              ref={(node: { id: number }) =>
                (refs[row * BUILDER_COLS + i] = node)
              }
              width={hiW}
              height={hiH}
              flexShrink={0}
            >
              <rect detached color="#000000" />
              <text detached
                x={0}
                y={0}
                w={hiW}
                fontFamily={c.font}
                fontSize={FONT_SIZE * SS}
                fontWeight={400}
                color="#ffffff"
              >
                {c.ch}
              </text>
            </view>
          ))}
        </view>
      ),
    );
  };

  return (
    <view flexDirection="column" flexShrink={0}>
      {grid()}
    </view>
  );
}
