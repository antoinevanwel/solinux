// Box drawing (U+2500..U+257F) and block elements (U+2580..U+259F) drawn
// straight into atlas coverage instead of rasterized from the font.
//
// Two reasons not to take these from the typeface, even though the built-in
// mono has them all. They have to tile: a run of U+2500 must read as one
// unbroken rule and a column of U+2502 must join across rows, so the strokes
// have to land exactly on the cell edges - while the bake in atlas.tsx
// deliberately shifts each glyph to the phase that sharpens it, which is right
// for letters and fatal for line art. And the weights become ours to pick: a
// 1px stem in a 7px cell is a decision, not something to recover from an
// outline at that size.
//
// Everything here is integer pixel work, so the result is crisp by
// construction and needs no supersampled render or phase search.

export const BOX_FIRST = 0x2500;
export const BOX_LAST = 0x259f;
export const BOX_COUNT = BOX_LAST - BOX_FIRST + 1;

// Arm weights: none, light, heavy, double. Ordered so Math.max picks the
// thicker of two arms (see the perpendicular weight below).
const NONE = 0;
const LIGHT = 1;
const HEAVY = 2;
const DOUBLE = 3;

const WEIGHT: Record<string, number> = {
  ".": NONE,
  l: LIGHT,
  h: HEAVY,
  d: DOUBLE,
};

// One entry per codepoint in U+2500..U+257F: the four arm weights in
// up/right/down/left order. Dashed variants carry the same arms as their solid
// counterpart and pick up a dash count from DASHES. The arcs (U+256D..U+2570)
// keep their arms here - the curve replaces the corner, but the ends still
// have to meet the cell edges - and the diagonals (U+2571..U+2573) have none.
const ARMS = [
  // 2500  ─     ━       │       ┃       ┄       ┅       ┆       ┇
  ".l.l", ".h.h", "l.l.", "h.h.", ".l.l", ".h.h", "l.l.", "h.h.",
  // 2508  ┈     ┉       ┊       ┋       ┌       ┍       ┎       ┏
  ".l.l", ".h.h", "l.l.", "h.h.", ".ll.", ".hl.", ".lh.", ".hh.",
  // 2510  ┐     ┑       ┒       ┓       └       ┕       ┖       ┗
  "..ll", "..lh", "..hl", "..hh", "ll..", "lh..", "hl..", "hh..",
  // 2518  ┘     ┙       ┚       ┛       ├       ┝       ┞       ┟
  "l..l", "l..h", "h..l", "h..h", "lll.", "lhl.", "hll.", "llh.",
  // 2520  ┠     ┡       ┢       ┣       ┤       ┥       ┦       ┧
  "hlh.", "hhl.", "lhh.", "hhh.", "l.ll", "l.lh", "h.ll", "l.hl",
  // 2528  ┨     ┩       ┪       ┫       ┬       ┭       ┮       ┯
  "h.hl", "h.lh", "l.hh", "h.hh", ".lll", ".llh", ".hll", ".hlh",
  // 2530  ┰     ┱       ┲       ┳       ┴       ┵       ┶       ┷
  ".lhl", ".lhh", ".hhl", ".hhh", "ll.l", "ll.h", "lh.l", "lh.h",
  // 2538  ┸     ┹       ┺       ┻       ┼       ┽       ┾       ┿
  "hl.l", "hl.h", "hh.l", "hh.h", "llll", "lllh", "lhll", "lhlh",
  // 2540  ╀     ╁       ╂       ╃       ╄       ╅       ╆       ╇
  "hlll", "llhl", "hlhl", "hllh", "hhll", "llhh", "lhhl", "hhlh",
  // 2548  ╈     ╉       ╊       ╋       ╌       ╍       ╎       ╏
  "lhhh", "hlhh", "hhhl", "hhhh", ".l.l", ".h.h", "l.l.", "h.h.",
  // 2550  ═     ║       ╒       ╓       ╔       ╕       ╖       ╗
  ".d.d", "d.d.", ".dl.", ".ld.", ".dd.", "..ld", "..dl", "..dd",
  // 2558  ╘     ╙       ╚       ╛       ╜       ╝       ╞       ╟
  "ld..", "dl..", "dd..", "l..d", "d..l", "d..d", "ldl.", "dld.",
  // 2560  ╠     ╡       ╢       ╣       ╤       ╥       ╦       ╧
  "ddd.", "l.ld", "d.dl", "d.dd", ".dld", ".ldl", ".ddd", "ld.d",
  // 2568  ╨     ╩       ╪       ╫       ╬       ╭       ╮       ╯
  "dl.l", "dd.d", "ldld", "dldl", "dddd", ".ll.", "..ll", "l..l",
  // 2570  ╰     ╱       ╲       ╳       ╴       ╵       ╶       ╷
  "ll..", "....", "....", "....", "...l", "l...", ".l..", "..l.",
  // 2578  ╸     ╹       ╺       ╻       ╼       ╽       ╾       ╿
  "...h", "h...", ".h..", "..h.", ".h.l", "l.h.", ".l.h", "h.l.",
];

// Dash count for the dashed line variants; the pattern is masked over the
// whole cell so consecutive cells keep an even rhythm.
const DASHES: Record<number, number> = {
  0x2504: 3,
  0x2505: 3,
  0x2506: 3,
  0x2507: 3,
  0x2508: 4,
  0x2509: 4,
  0x250a: 4,
  0x250b: 4,
  0x254c: 2,
  0x254d: 2,
  0x254e: 2,
  0x254f: 2,
};

const UP = 0;
const RIGHT = 1;
const DOWN = 2;
const LEFT = 3;

// A stroke as a strip across the cell: its start pixel on the cross axis plus
// its thickness.
type Rail = { at: number; t: number };

// The strips one arm weight paints, centered on a cell axis of `span` pixels.
// Light and heavy are a single stroke; double is two light strokes with a
// light-wide gap between them, which is what leaves the junction glyphs
// hollow in the middle without any special casing.
function railsFor(weight: number, span: number, light: number): Rail[] {
  if (weight === HEAVY) {
    let t = Math.max(2, light * 2);
    return [{ at: Math.floor((span - t) / 2), t }];
  }
  if (weight === DOUBLE) {
    let at = Math.floor((span - light * 3) / 2);
    return [
      { at, t: light },
      { at: at + light * 2, t: light },
    ];
  }
  return [{ at: Math.floor((span - light) / 2), t: light }];
}

function fill(
  out: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): void {
  let ax = Math.max(0, x0);
  let ay = Math.max(0, y0);
  let bx = Math.min(w - 1, x1);
  let by = Math.min(h - 1, y1);
  for (let y = ay; y <= by; y++)
    for (let x = ax; x <= bx; x++) out[y * w + x] = 255;
}

// Paint one arm: from its own cell edge inward, one span per strip.
//
// Where each strip stops is the whole game, and there are only two choices -
// stop at the NEAR perpendicular strip, or cross over to the FAR one:
//
//   - A through-line (its opposite is present) crosses, so single lines stay
//     unbroken. It stops near only if it is double AND the perpendicular
//     encloses something to keep hollow: either a full crossing, or the side
//     the perpendicular stem opens toward. That is what leaves ╬ hollow on
//     both axes while ╦ keeps its top rail unbroken and breaks the bottom one
//     between the descending pair.
//   - A corner or T stem nests instead: the strip on the perpendicular's side
//     stops near, the strip away from it crosses to the far one, which is what
//     makes ╔ two nested corners rather than a closed box.
function drawArm(
  out: Uint8Array,
  w: number,
  h: number,
  d: number,
  wgt: number[],
  light: number,
): void {
  let horiz = d === LEFT || d === RIGHT;
  let own = railsFor(wgt[d], horiz ? h : w, light);
  let pa = wgt[(d + 1) % 4];
  let pb = wgt[(d + 3) % 4];
  let perp = railsFor(Math.max(pa, pb) || LIGHT, horiz ? w : h, light);
  let near = perp[0];
  let far = perp[perp.length - 1];
  let through = wgt[(d + 2) % 4] !== NONE;
  // The perpendicular stem, when there is exactly one: DOWN or RIGHT sits at
  // the high end of the cross axis, UP or LEFT at the low end.
  let stem = pa !== NONE && pb === NONE ? (d + 1) % 4 : -1;
  if (stem < 0 && pb !== NONE && pa === NONE) stem = (d + 3) % 4;
  let stemHigh = stem === DOWN || stem === RIGHT;

  for (let i = 0; i < own.length; i++) {
    let r = own[i];
    let stemSide = stem >= 0 && i === (stemHigh ? own.length - 1 : 0);
    let atNear = through
      ? own.length > 1 && ((pa !== NONE && pb !== NONE) || stemSide)
      : stemSide;
    let lo = atNear ? far.at : near.at;
    let hi = (atNear ? near : far).at + (atNear ? near.t : far.t) - 1;
    if (horiz) {
      if (d === LEFT) fill(out, w, h, 0, r.at, hi, r.at + r.t - 1);
      else fill(out, w, h, lo, r.at, w - 1, r.at + r.t - 1);
    } else {
      if (d === UP) fill(out, w, h, r.at, 0, r.at + r.t - 1, hi);
      else fill(out, w, h, r.at, lo, r.at + r.t - 1, h - 1);
    }
  }
}

// Blank every pixel outside the dash pattern. Each of the `n` dashes takes its
// slot minus a gap, measured across the whole cell so the rhythm continues
// into the next one.
function dash(
  out: Uint8Array,
  w: number,
  h: number,
  n: number,
  horiz: boolean,
): void {
  let len = horiz ? w : h;
  let slot = len / n;
  let gap = Math.max(1, Math.round(slot / 3));
  let keep = new Uint8Array(len);
  for (let k = 0; k < n; k++) {
    let a = Math.round(k * slot);
    let b = Math.round((k + 1) * slot) - 1 - gap;
    for (let i = a; i <= b && i < len; i++) keep[i] = 1;
  }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (!keep[horiz ? x : y]) out[y * w + x] = 0;
}

// Stamp a light-thick square at a point along a curve or diagonal.
function stamp(
  out: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  t: number,
): void {
  let px = Math.round(x);
  let py = Math.round(y);
  fill(out, w, h, px, py, px + t - 1, py + t - 1);
}

// The rounded corners: a quadratic curve from one arm's edge point to the
// other's, with the sharp corner as the control point, so the ends land
// exactly where the straight neighbors expect them.
function drawArc(
  out: Uint8Array,
  w: number,
  h: number,
  cp: number,
  light: number,
): void {
  let vx = railsFor(LIGHT, w, light)[0].at;
  let hy = railsFor(LIGHT, h, light)[0].at;
  let down = cp === 0x256d || cp === 0x256e;
  let right = cp === 0x256d || cp === 0x2570;
  let x0 = vx;
  let y0 = down ? h - 1 : 0;
  let x1 = right ? w - 1 : 0;
  let y1 = hy;
  let steps = 3 * (w + h);
  for (let i = 0; i <= steps; i++) {
    let t = i / steps;
    let u = 1 - t;
    stamp(
      out,
      w,
      h,
      u * u * x0 + 2 * u * t * vx + t * t * x1,
      u * u * y0 + 2 * u * t * hy + t * t * y1,
      light,
    );
  }
}

function drawDiagonal(
  out: Uint8Array,
  w: number,
  h: number,
  cp: number,
  light: number,
): void {
  let steps = 2 * Math.max(w, h);
  for (let i = 0; i <= steps; i++) {
    let t = i / steps;
    let x = t * (w - 1);
    if (cp !== 0x2571) stamp(out, w, h, x, t * (h - 1), light);
    if (cp !== 0x2572) stamp(out, w, h, x, (1 - t) * (h - 1), light);
  }
}

// Block elements: halves, eighths, quadrants and the three shades. The eighth
// fractions round to whole pixels and the halves share one split coordinate,
// so ▌ and ▐ (and ▀ and ▄) tile a cell exactly with no seam and no overlap.
function drawBlock(out: Uint8Array, w: number, h: number, cp: number): void {
  let ex = (k: number) => Math.round((w * k) / 8);
  let ey = (k: number) => Math.round((h * k) / 8);
  let hx = ex(4);
  let hy = ey(4);

  // Lower k/8 blocks, U+2581 (one eighth) through U+2588 (full). Measured from
  // the top as the complement of the (8-k)/8 upper block rather than up from
  // the bottom, so ▀ and ▄ still cover the cell exactly once between them when
  // the cell height is odd.
  if (cp >= 0x2581 && cp <= 0x2588) {
    fill(out, w, h, 0, ey(8 - (cp - 0x2580)), w - 1, h - 1);
    return;
  }
  // Left k/8 blocks, U+2589 (seven eighths) down to U+258F (one eighth).
  if (cp >= 0x2589 && cp <= 0x258f) {
    fill(out, w, h, 0, 0, ex(0x2590 - cp) - 1, h - 1);
    return;
  }
  // The shades are flat coverage rather than a dither pattern: the shader
  // blends coverage in linear light, so a quarter reads as a quarter.
  if (cp >= 0x2591 && cp <= 0x2593) {
    out.fill([0x40, 0x80, 0xbf][cp - 0x2591]);
    return;
  }
  if (cp >= 0x2596) {
    // Quadrants, U+2596..U+259F: bit 0 upper left, 1 upper right, 2 lower
    // left, 3 lower right.
    let q = [0b0100, 0b1000, 0b0001, 0b1101, 0b1001, 0b0111, 0b1011, 0b0010,
      0b0110, 0b1110][cp - 0x2596];
    if (q & 1) fill(out, w, h, 0, 0, hx - 1, hy - 1);
    if (q & 2) fill(out, w, h, hx, 0, w - 1, hy - 1);
    if (q & 4) fill(out, w, h, 0, hy, hx - 1, h - 1);
    if (q & 8) fill(out, w, h, hx, hy, w - 1, h - 1);
    return;
  }
  if (cp === 0x2580) fill(out, w, h, 0, 0, w - 1, hy - 1);
  else if (cp === 0x2590) fill(out, w, h, hx, 0, w - 1, h - 1);
  else if (cp === 0x2594) fill(out, w, h, 0, 0, w - 1, ey(1) - 1);
  else if (cp === 0x2595) fill(out, w, h, w - ex(1), 0, w - 1, h - 1);
}

// Coverage for one box-drawing or block codepoint, as a w*h byte grid (the
// same 0..255 coverage the font bake produces). Undefined outside the range.
export function drawBoxGlyph(
  cp: number,
  w: number,
  h: number,
): Uint8Array | undefined {
  if (cp < BOX_FIRST || cp > BOX_LAST) return undefined;
  let out = new Uint8Array(w * h);
  if (cp >= 0x2580) {
    drawBlock(out, w, h, cp);
    return out;
  }

  // Stem width scales with the cell: one pixel at a terminal-sized cell, two
  // once the cell is twice that tall.
  let light = Math.max(1, Math.round(h / 14));

  if (cp >= 0x2571 && cp <= 0x2573) {
    drawDiagonal(out, w, h, cp, light);
    return out;
  }
  if (cp >= 0x256d && cp <= 0x2570) {
    drawArc(out, w, h, cp, light);
    return out;
  }

  let spec = ARMS[cp - BOX_FIRST];
  let wgt = [
    WEIGHT[spec[0]],
    WEIGHT[spec[1]],
    WEIGHT[spec[2]],
    WEIGHT[spec[3]],
  ];
  for (let d = 0; d < 4; d++)
    if (wgt[d] !== NONE) drawArm(out, w, h, d, wgt, light);

  let n = DASHES[cp];
  if (n) dash(out, w, h, n, wgt[LEFT] !== NONE);
  return out;
}
