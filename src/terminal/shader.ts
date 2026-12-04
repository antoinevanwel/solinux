// Terminal cell-grid fragment shader: for each pixel, look up its character
// cell's glyph slot and fg/bg colors, find the slot's glyph rect in the slot
// table, sample coverage from the texture the slot names and blend.
//
// Cells arrive as one "rgba32ui" texel each, read through a usampler2D as
// plain integers: x the glyph slot, y the foreground and z the background as
// 0xRRGGBB (w unused). One texture, one upload per change. The slot table's
// layout is documented in atlas/glyph-cache.ts; a slot whose glyph has not
// been rasterized yet has no source and draws as background.
//
// The cursor is not in the cell data: it is drawn here from uniforms, so a
// blink or a cursor move is a uniform write instead of a repaint of the grid.
// uCursor is the cursor's cell (negative when hidden or blinked off); the
// cell under it swaps fg and bg, and a default-background foreground becomes
// uCursorColor so the block stays visible on an empty cell. Colors passed as
// floats hold 24-bit integers, which a float represents exactly.
//
// The blend runs in linear light rather than on the sRGB-encoded bytes.
// Mixing encoded values makes light-on-dark text far too thin - a pixel at
// 50% coverage ends up carrying only ~21% of the light it should - which is
// why glyph edges washed out on the dark terminal background. TEXT_GAMMA is
// the knob: 2.2 is linear light (a pure power curve tracks the real sRGB
// transfer function to within 1/255 over this range, for two pows instead of
// a branchy decode), and 1.0 reproduces the old encoded-space blend if the
// text ever reads too heavy.
//
// Integers must be highp. GLSL ES defaults int and uint to mediump in a
// fragment shader, and mobile GPUs honor that: 16 bits, which loses the
// slot table's upper halves and the colors' red byte. Adreno saturates
// 0x0b0f17 to 0x00ffff (a cyan screen) and, knowing `x >> 16` of a 16-bit
// value is 0, optimizes the glyph lookup away entirely.
import { TABLE_W, SRC_MONO, SRC_ICONS, SRC_BOX } from "../atlas/glyph-cache";

export const TERMINAL_FRAG = `
precision highp int;
precision highp usampler2D;

const float TEXT_GAMMA = 2.2;

uniform sampler2D monoTex;
uniform sampler2D iconTex;
uniform sampler2D boxTex;
uniform usampler2D glyphTab;
uniform usampler2D cellTex;
uniform float uCellW;
uniform float uCellH;
uniform vec2 uCursor;
uniform float uDefaultBg;
uniform float uCursorColor;

vec3 unpackRgb(uint c) {
  return vec3(float((c >> 16u) & 255u), float((c >> 8u) & 255u), float(c & 255u)) / 255.0;
}

void main() {
  ivec2 ip = ivec2(vUV * iResolution);
  int cw = int(uCellW);
  int chh = int(uCellH);
  ivec2 cellXY = ivec2(ip.x / cw, ip.y / chh);
  ivec2 local = ivec2(ip.x - cellXY.x * cw, ip.y - cellXY.y * chh);

  uvec4 cell = texelFetch(cellTex, cellXY, 0);
  int slot = int(cell.x);
  uint fgc = cell.y;
  uint bgc = cell.z;
  if (cellXY == ivec2(uCursor)) {
    uint t = fgc;
    fgc = bgc;
    bgc = t == uint(uDefaultBg) ? uint(uCursorColor) : t;
  }

  uvec4 g = texelFetch(glyphTab, ivec2(slot % ${TABLE_W}, slot / ${TABLE_W}), 0);
  ivec2 org = ivec2(int(g.x & 0xffffu), int(g.x >> 16));
  ivec2 size = ivec2(int(g.y & 0xffffu), int(g.y >> 16));
  ivec2 p = local - ivec2(int(g.z & 0xffffu) - 32768, int(g.z >> 16) - 32768);
  float cov = 0.0;
  if (all(greaterThanEqual(p, ivec2(0))) && all(lessThan(p, size))) {
    // The font atlases are premultiplied white, the box texture r8: red is
    // coverage in all three.
    ivec2 ap = org + p;
    if (g.w == ${SRC_MONO}u) cov = texelFetch(monoTex, ap, 0).r;
    else if (g.w == ${SRC_ICONS}u) cov = texelFetch(iconTex, ap, 0).r;
    else if (g.w == ${SRC_BOX}u) cov = texelFetch(boxTex, ap, 0).r;
  }

  vec3 lit = mix(pow(unpackRgb(bgc), vec3(TEXT_GAMMA)), pow(unpackRgb(fgc), vec3(TEXT_GAMMA)), cov);
  fragColor = vec4(pow(lit, vec3(1.0 / TEXT_GAMMA)), 1.0);
}
`
