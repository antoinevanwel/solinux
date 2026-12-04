// Every color the terminal paints, as 0xRRGGBB. The screen model fills cells
// with these, the shader draws the cursor with CURSOR, and the app letterboxes
// the grid with WINDOW_BG.

export const DEFAULT_FG = 0xd8dee9
export const DEFAULT_BG = 0x0b0e14

// Cursor block color when the cell under it has the default background.
export const CURSOR = 0xd8dee9

// Standard 16-color ANSI palette (0-7 normal, 8-15 bright).
export const PALETTE = [
  0x1c1f26, 0xe06c75, 0x98c379, 0xd19a66, 0x61afef, 0xc678dd, 0x56b6c2, 0xabb2bf,
  0x5c6370, 0xff7a85, 0xa9d489, 0xe5c07b, 0x74bfff, 0xd48aed, 0x66ccd9, 0xffffff,
]

// The window around the cell grid (the padding left over after whole cells).
export const WINDOW_BG = "#05070a"
