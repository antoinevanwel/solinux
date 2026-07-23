// Terminal cell-grid fragment shader: for each pixel, look up the glyph index
// and fg/bg colors of its character cell, then sample glyph coverage from the
// font atlas and blend.
export const TERMINAL_FRAG = `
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

  int glyph = int(texelFetch(glyphTex, cellXY, 0).r * 255.0 + 0.5);
  vec3 fg = texelFetch(fgTex, cellXY, 0).rgb;
  vec3 bg = texelFetch(bgTex, cellXY, 0).rgb;

  int ac = int(uAtlasCols);
  ivec2 atlasCell = ivec2(glyph - (glyph / ac) * ac, glyph / ac);
  ivec2 ap = ivec2(atlasCell.x * cw + local.x, atlasCell.y * chh + local.y);
  float cov = texelFetch(atlasTex, ap, 0).r;

  fragColor = vec4(mix(bg, fg, cov), 1.0);
}
`
