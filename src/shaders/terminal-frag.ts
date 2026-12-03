// Terminal cell-grid fragment shader: for each pixel, look up its character
// cell's glyph index and fg/bg colors, sample glyph coverage from the font
// atlas and blend.
//
// Cells arrive as one "rgba32ui" texel each, read through a usampler2D as
// plain integers: x the atlas cell index, y the foreground and z the
// background as 0xRRGGBB (w unused). One texture, one upload per change.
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
export const TERMINAL_FRAG = `
precision highp usampler2D;

const float TEXT_GAMMA = 2.2;

uniform sampler2D atlasTex;
uniform usampler2D cellTex;
uniform float uCellW;
uniform float uCellH;
uniform float uAtlasCols;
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
  int glyph = int(cell.x);
  uint fgc = cell.y;
  uint bgc = cell.z;
  if (cellXY == ivec2(uCursor)) {
    uint t = fgc;
    fgc = bgc;
    bgc = t == uint(uDefaultBg) ? uint(uCursorColor) : t;
  }

  int ac = int(uAtlasCols);
  ivec2 atlasCell = ivec2(glyph - (glyph / ac) * ac, glyph / ac);
  ivec2 ap = ivec2(atlasCell.x * cw + local.x, atlasCell.y * chh + local.y);
  float cov = texelFetch(atlasTex, ap, 0).r;

  vec3 lit = mix(pow(unpackRgb(bgc), vec3(TEXT_GAMMA)), pow(unpackRgb(fgc), vec3(TEXT_GAMMA)), cov);
  fragColor = vec4(pow(lit, vec3(1.0 / TEXT_GAMMA)), 1.0);
}
`
