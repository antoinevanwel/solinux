// The atlas as data: its two shapes (raw pixels, and uploaded to the GPU),
// the on-disk cache file that carries the pixels between launches, and the
// upload from one shape to the other.

import { createTexture, type TextureId } from "@solidrt/core/gpu";
import { file } from "flux:fs";

import { FONT_SIZE, GLYPH_COUNT } from "./glyphs";

// A baked atlas already uploaded to the GPU: the texture id plus the geometry
// the shader needs to slice it into glyph cells. The id is branded (a
// TextureId, not a bare number), so it can only be bound where a texture
// belongs.
export type Atlas = {
  id: TextureId;
  cellW: number;
  cellH: number;
  cols: number;
  count: number;
};

// The baked atlas before it becomes a GPU texture: the raw coverage bytes
// (one per pixel - the "r8" format the texture is created with) plus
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
// bake, or the pixel format) means bumping this, which lands the new atlas on
// a filename of its own and leaves the stale one to be ignored. v4: one
// coverage byte per pixel instead of RGBA.
const ATLAS_VERSION = 4;
const ATLAS_CACHE_PATH = `atlas-font${FONT_SIZE}-v${ATLAS_VERSION}.bin`;
const ATLAS_MAGIC = 0x41544c53; // "ATLS"
const ATLAS_HEADER_BYTES = 28;

// Serialize an atlas as a fixed little-endian header (magic plus the six
// geometry fields) followed by the raw coverage bytes. Little-endian and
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
  if (data.length !== atlasW * atlasH || count !== GLYPH_COUNT) return undefined;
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
  // The label is purely for legibility: it names the texture in the dev
  // server's GPU inventory, where "font-atlas" beats a bare id.
  // "r8": the shader reads coverage from red only, so one byte per pixel is
  // a quarter of the GPU memory (and of the cache file) of RGBA. A texture
  // dump shows it as red-on-black.
  let id = createTexture(d.data, d.atlasW, d.atlasH, {
    format: "r8",
    label: "font-atlas",
  });
  return {
    id,
    cellW: d.cellW,
    cellH: d.cellH,
    cols: d.cols,
    count: d.count,
  };
}
