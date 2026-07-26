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
let FONT_SIZE = 14;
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
const ATLAS_VERSION = 1;
const ATLAS_HEADER_BYTES = 36;

// Serialize an atlas as a fixed little-endian header (magic, version, and the
// seven geometry fields) followed by the raw RGBA pixels. Little-endian and
// self-describing so the file is portable and self-validating on load.
function encodeAtlas(d: AtlasData): Uint8Array {
  let out = new Uint8Array(ATLAS_HEADER_BYTES + d.data.length);
  let dv = new DataView(out.buffer);
  dv.setUint32(0, ATLAS_MAGIC, true);
  dv.setUint32(4, ATLAS_VERSION, true);
  dv.setUint32(8, d.atlasW, true);
  dv.setUint32(12, d.atlasH, true);
  dv.setUint32(16, d.cellW, true);
  dv.setUint32(20, d.cellH, true);
  dv.setUint32(24, d.cols, true);
  dv.setUint32(28, d.first, true);
  dv.setUint32(32, d.count, true);
  out.set(d.data, ATLAS_HEADER_BYTES);
  return out;
}

// Parse a cache file back into AtlasData, returning undefined on any mismatch
// (wrong magic/version, truncated, or a pixel length that disagrees with the
// header) so a corrupt or outdated cache falls back to a rebuild.
function decodeAtlas(bytes: Uint8Array): AtlasData | undefined {
  if (bytes.length < ATLAS_HEADER_BYTES) return undefined;
  let dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    dv.getUint32(0, true) !== ATLAS_MAGIC ||
    dv.getUint32(4, true) !== ATLAS_VERSION
  )
    return undefined;
  let atlasW = dv.getUint32(8, true);
  let atlasH = dv.getUint32(12, true);
  let data = bytes.subarray(ATLAS_HEADER_BYTES);
  if (data.length !== atlasW * atlasH * 4) return undefined;
  return {
    data,
    atlasW,
    atlasH,
    cellW: dv.getUint32(16, true),
    cellH: dv.getUint32(20, true),
    cols: dv.getUint32(24, true),
    first: dv.getUint32(28, true),
    count: dv.getUint32(32, true),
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
export function AtlasBuilder(props: { onReady: (atlas: AtlasData) => void }) {
  let cell = measureText("M", { fontFamily: FONT, fontSize: FONT_SIZE });
  let cellW = Math.ceil(cell.width);
  let cellH = Math.ceil(cell.height);

  let refs: { id: number }[] = new Array(COUNT);
  let done = false;

  onLayout(() => {
    if (done) return;
    for (let i = 0; i < COUNT; i++) if (!refs[i]) return;
    done = true;

    Promise.all(refs.map((r) => captureSnapshot(r.id)))
      .then((snaps) => {
        let pw = snaps[0].width;
        let ph = snaps[0].height;
        let atlasW = ATLAS_COLS * pw;
        let atlasH = ATLAS_ROWS * ph;
        let atlas = new Uint8Array(atlasW * atlasH * 4);

        for (let i = 0; i < COUNT; i++) {
          let tex = readTexture(snaps[i].id);
          let ox = (i % ATLAS_COLS) * pw;
          let oy = Math.floor(i / ATLAS_COLS) * ph;
          for (let y = 0; y < ph; y++) {
            for (let x = 0; x < pw; x++) {
              let cov = tex.data[(y * tex.width + x) * 4];
              let d = ((oy + y) * atlasW + (ox + x)) * 4;
              atlas[d] = cov;
              atlas[d + 1] = cov;
              atlas[d + 2] = cov;
              atlas[d + 3] = 255;
            }
          }
          destroyTexture(snaps[i].id);
        }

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
    <view flexDirection="column">
      {Array.from({ length: ATLAS_ROWS }, (_, row) => (
        <view flexDirection="row">
          {CHARS.slice(row * ATLAS_COLS, row * ATLAS_COLS + ATLAS_COLS).map(
            (ch, i) => (
              <view
                ref={(n: { id: number }) => (refs[row * ATLAS_COLS + i] = n)}
                width={cellW}
                height={cellH}
              >
                <d-rect color="#000000" />
                <d-text
                  x={0}
                  y={0}
                  w={cellW}
                  fontFamily={FONT}
                  fontSize={FONT_SIZE}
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
