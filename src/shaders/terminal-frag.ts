// Terminal cell-grid fragment shader: for each pixel, look up the glyph index
// and fg/bg colors of its character cell, then sample glyph coverage from the
// font atlas and blend.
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
const float TEXT_GAMMA = 2.2;

uniform sampler2D atlasTex;
uniform sampler2D glyphTex;
uniform sampler2D fgTex;
uniform sampler2D bgTex;
uniform float uCellW;
uniform float uCellH;
uniform float uAtlasCols;

void main() {
  ivec2 ip = ivec2(vUV * iResolution);
  int cw = int(uCellW);
  int chh = int(uCellH);
  ivec2 cellXY = ivec2(ip.x / cw, ip.y / chh);
  ivec2 local = ivec2(ip.x - cellXY.x * cw, ip.y - cellXY.y * chh);

  // Glyph index, little-endian across two channels: the atlas holds more than
  // 256 cells, so red alone cannot address it (see index.tsx).
  vec2 gi = texelFetch(glyphTex, cellXY, 0).rg;
  int glyph = int(gi.r * 255.0 + 0.5) + 256 * int(gi.g * 255.0 + 0.5);
  vec3 fg = texelFetch(fgTex, cellXY, 0).rgb;
  vec3 bg = texelFetch(bgTex, cellXY, 0).rgb;

  int ac = int(uAtlasCols);
  ivec2 atlasCell = ivec2(glyph - (glyph / ac) * ac, glyph / ac);
  ivec2 ap = ivec2(atlasCell.x * cw + local.x, atlasCell.y * chh + local.y);
  float cov = texelFetch(atlasTex, ap, 0).r;

  vec3 lit = mix(pow(bg, vec3(TEXT_GAMMA)), pow(fg, vec3(TEXT_GAMMA)), cov);
  fragColor = vec4(pow(lit, vec3(1.0 / TEXT_GAMMA)), 1.0);
}
`
