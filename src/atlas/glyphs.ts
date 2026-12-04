// Which fonts the terminal draws with, at what size, and the stand-ins for
// codepoints neither font has. Pure data - the glyph cache (glyph-cache.ts)
// does the resolving.

// The "mono" role alias resolves to the runtime's built-in mono font on
// every platform; a literal family name silently falls back to the default
// sans where it is missing (Android), which breaks the fixed-cell grid. Its
// "M" sets the cell size.
export const FONT = "mono";

// The default font size in logical pixels; the zoom chords step it.
export const FONT_SIZE = 10;
export const MIN_FONT_SIZE = 6;
export const MAX_FONT_SIZE = 40;

// The icon font this app ships in assets/fonts and binds to the "icons" alias
// via package.json "solidrt.fonts" (the manifest carries that annotation, so
// dev pushes and packs both register it). It is the fallback for what the
// built-in mono lacks: braille (TUI graphs: btop, gping), the powerline
// separators and the rest of the Nerd Font icons.
export const ICON_FONT = "icons";

// Codepoints with a close enough stand-in, tried only when neither font has
// the glyph. Resolved through the cache like any other codepoint, so an
// alias can point at a drawn glyph as easily as a font one.
export const ALIASES: Record<number, number> = {
  0x2010: 0x2d, // hyphen
  0x2011: 0x2d, // non-breaking hyphen
  0x2212: 0x2d, // minus sign
  0x2032: 0x27, // prime
  0x2033: 0x22, // double prime
  0x201a: 0x2c, // single low quote
  0x201e: 0x22, // double low quote
  0x2039: 0x3c, // single left angle quote
  0x203a: 0x3e, // single right angle quote
  0x2044: 0x2f, // fraction slash
  0x2713: 0x76, // check mark -> v
  0x2714: 0x76,
  0x2717: 0x78, // ballot X -> x
  0x2718: 0x78,
  0x25b4: 0x25b2, // small triangles -> their full-size ones
  0x25b8: 0x25b6,
  0x25be: 0x25bc,
  0x25c2: 0x25c0,
};

// What a codepoint with no glyph anywhere draws as.
export const MISSING = 0x3f; // ?
