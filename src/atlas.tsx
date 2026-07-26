// Font atlas: bake one GPU texture holding every printable ASCII glyph, cache
// it to disk, and reload it on later launches. The terminal shader indexes
// into this atlas per cell (see index.tsx). Baking technique is from the
// solidrt-open terminal example.

import { measureText, onLayout } from "@solidrt/core";
import {
  captureSnapshot,
  readTexture,
  createTexture,
  destroyTexture,
} from "@solidrt/core/gpu";
import { file } from "flux:fs";

// The "mono" role alias resolves to the runtime's built-in mono font on
// every platform; a literal family name silently falls back to the default
// sans where it is missing (Android), which breaks the fixed-cell grid.
let FONT = "mono";
let FONT_SIZE = 11;
let FIRST = 0x20;
let LAST = 0x7e;
let COUNT = LAST - FIRST + 1;
let ATLAS_COLS = 16;
let ATLAS_ROWS = Math.ceil(COUNT / ATLAS_COLS);

let CHARS: string[] = [];
for (let c = FIRST; c <= LAST; c++) CHARS.push(String.fromCharCode(c));

// A baked atlas already uploaded to the GPU: the texture id plus the geometry
// the shader needs to slice it into glyph cells.
export type Atlas = {
  id: number;
  cellW: number;
  cellH: number;
  cols: number;
  first: number;
  count: number;
};

// The baked atlas before it becomes a GPU texture: the raw RGBA pixels plus
// the geometry needed to slice them back into glyph cells. This is what gets
// persisted to disk and reconstituted on the next launch.
export type AtlasData = {
  data: Uint8Array;
  atlasW: number;
  atlasH: number;
  cellW: number;
  cellH: number;
  cols: number;
  first: number;
  count: number;
};

const ATLAS_CACHE_PATH = `atlas-font${FONT_SIZE}.bin`;
const ATLAS_MAGIC = 0x41544c53; // "ATLS"
const ATLAS_HEADER_BYTES = 32;

// Supersample factor for the bake: glyphs are rendered at SS times the target
// size and box-downsampled back. Two separate wins come out of that. The
// rasterizer under-inks fractionally positioned stems at 1x (measured ~25%
// light on this font at 14px, while pixel-aligned stems match exactly), and
// downsampling a 4x render recovers the missing ink. And because the
// downsample window can start at any whole source pixel, shifting it yields
// 1/SS-pixel positioning phases for free - no re-render - which is what the
// phase search below exploits.
const SS = 4;

// Serialize an atlas as a fixed little-endian header (magic plus the seven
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
  dv.setUint32(24, d.first, true);
  dv.setUint32(28, d.count, true);
  out.set(d.data, ATLAS_HEADER_BYTES);
  return out;
}

// Parse a cache file back into AtlasData, returning undefined on any mismatch
// (wrong magic, truncated, or a pixel length that disagrees with the header)
// so a corrupt cache falls back to a rebuild. There is no format version:
// nothing ships this file, so changing the bake means deleting the stale one.
function decodeAtlas(bytes: Uint8Array): AtlasData | undefined {
  if (bytes.length < ATLAS_HEADER_BYTES) return undefined;
  let dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== ATLAS_MAGIC) return undefined;
  let atlasW = dv.getUint32(4, true);
  let atlasH = dv.getUint32(8, true);
  let data = bytes.subarray(ATLAS_HEADER_BYTES);
  if (data.length !== atlasW * atlasH * 4) return undefined;
  return {
    data,
    atlasW,
    atlasH,
    cellW: dv.getUint32(12, true),
    cellH: dv.getUint32(16, true),
    cols: dv.getUint32(20, true),
    first: dv.getUint32(24, true),
    count: dv.getUint32(28, true),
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
    first: d.first,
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

  let refs: { id: number }[] = new Array(COUNT);
  let done = false;

  onLayout(() => {
    if (done) return;
    for (let i = 0; i < COUNT; i++) if (!refs[i]) return;
    done = true;

    Promise.all(refs.map((r) => captureSnapshot(r.id)))
      .then((snaps) => {
        let pw = Math.floor(snaps[0].width / SS);
        let ph = Math.floor(snaps[0].height / SS);
        let texes = snaps.map((s) => readTexture(s.id));

        // Score every (dx, dy) phase for every glyph up front. Phases that
        // lose ink off an edge score zero so they can never win.
        let scores = new Float64Array(COUNT * SS * SS);
        for (let i = 0; i < COUNT; i++) {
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
          for (let i = 0; i < COUNT; i++) {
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

        for (let i = 0; i < COUNT; i++) {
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
          destroyTexture(snaps[i].id);
        }

        // The builder lays out COUNT cells at SS x size; if the window cannot
        // fit that, snapshots come back clipped and glyphs land empty. Cheap
        // to detect here, and silent corruption would otherwise be cached.
        if (blank > 0)
          console.log(
            `[atlas] WARNING: ${blank} glyphs baked empty - the ${
              ATLAS_COLS * hiW
            }x${ATLAS_ROWS * hiH} builder tree may not fit the window`,
          );

        props.onReady({
          data: atlas,
          atlasW,
          atlasH,
          cellW: pw,
          cellH: ph,
          cols: ATLAS_COLS,
          first: FIRST,
          count: COUNT,
        });
      })
      .catch((e) => console.log(`[atlas] failed: ${e}`));
  });

  return (
    <view flexDirection="column" flexShrink={0}>
      {Array.from({ length: ATLAS_ROWS }, (_, row) => (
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

// Codepoint -> atlas glyph index; non-ASCII gets an ASCII approximation.
export function glyphFor(cp: number): number {
  if (cp >= FIRST && cp <= LAST) return cp - FIRST;
  if (cp === 0xa0) return 0; // NBSP
  if (cp >= 0x2500 && cp <= 0x257f) {
    if (
      cp === 0x2500 ||
      cp === 0x2501 ||
      cp === 0x2550 ||
      (cp >= 0x2504 && cp <= 0x2509)
    )
      return 0x2d - FIRST; // -
    if (
      cp === 0x2502 ||
      cp === 0x2503 ||
      cp === 0x2551 ||
      (cp >= 0x2506 && cp <= 0x250b)
    )
      return 0x7c - FIRST; // |
    return 0x2b - FIRST; // +
  }
  if (cp >= 0x2580 && cp <= 0x259f) return 0x23 - FIRST; // block elements -> #
  if (cp === 0x2022) return 0x2a - FIRST; // bullet -> *
  if (cp === 0xb7) return 0x2e - FIRST; // middle dot -> .
  if (cp === 0x2190) return 0x3c - FIRST; // <
  if (cp === 0x2192) return 0x3e - FIRST; // >
  if (cp === 0x2191) return 0x5e - FIRST; // ^
  if (cp === 0x2193) return 0x76 - FIRST; // v
  return 0x3f - FIRST; // ?
}
