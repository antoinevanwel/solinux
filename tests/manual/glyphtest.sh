#!/bin/sh
# Glyph test for the terminal's glyph cache: every line exercises glyphs the
# cache has to supply. Box drawing at all four weights, the arcs and diagonals,
# block elements and shades, non-ASCII from the mono font and the icon-font
# fallback, and the codepoints that resolve to a stand-in. See
# src/atlas/glyph-cache.ts, src/atlas/boxdraw.ts and src/atlas/glyphs.ts.
#
# Runs in the guest (BusyBox ash). To get it there, feed it to the guest tty as
# a heredoc - the tty is the only channel in - then run it:
#
#   cat > /root/glyphtest.sh <<'SH'
#   ...contents...
#   SH
#   sh /root/glyphtest.sh
#
# What to look for: horizontal rules unbroken across cells, verticals joining
# row to row, double lines with hollow crossings and nested corners, the block
# ramp stepping evenly, and nothing showing up as '?'.

echo 'light   ┌──┬──┐  ├──┼──┤  └──┴──┘   half ╴╵╶╷ ╸╹╺╻'
echo '        │  │  │  │  │  │  │  │  │   mix  ╼╽╾╿'
echo 'heavy   ┏━━┳━━┓  ┣━━╋━━┫  ┗━━┻━━┛   dash ┄┅┈┉╌╍'
echo '        ┃  ┃  ┃  ┃  ┃  ┃  ┃  ┃  ┃        ┆┇┊┋╎╏'
echo 'double  ╔══╦══╗  ╠══╬══╣  ╚══╩══╝   arcs ╭──╮'
echo '        ║  ║  ║  ║  ║  ║  ║  ║  ║        ╰──╯'
echo 'mixed   ┍━┯━┑ ┎─┰─┒ ╒═╤═╕ ╓─╥─╖   diag ╱╲╳'
echo '        ┕━┷━┙ ┖─┸─┚ ╘═╧═╛ ╙─╨─╜'
echo 'joins   ┽┾┿╀╁╂╃╄╅╆╇╈╉╊ ┞┟┡┢┦┧┩┪ ┭┮┱┲┵┶┹┺ ╞╟╡╢╤╥╧╨╪╫'
echo 'blocks  ▁▂▃▄▅▆▇█  ▏▎▍▌▋▊▉█  ▀▄▌▐▔▕  ░▒▓█'
echo 'quads   ▖▗▘▝▚▞▙▛▜▟   shapes ■□▪▫●○◆◇▲▼▶◀'
echo 'extras  ←↑→↓↔↕ •·°±×÷≤≥ «»‹› “x” ‘y’ – — … µ © ®'
echo 'braille ⠀⠁⠃⠇⠏⠟⠿⡿⣿ ⣀⣤⣶⣿ ⠁⠉⠛⠿ ⢀⢠⢰⢸ ⡀⡄⡆⡇'
echo 'plot    ⣀⣠⣤⣴⣶⣾⣿⣷⣶⣦⣤⣄⣀⡀ ⠉⠛⠿⣿⠿⠛⠉ ⡇⡆⡄⡀'
# Powerline lives in the private use area; octal escapes keep this file free of
# codepoints that only render in the icon font (U+E0A0-A3, U+E0B0-B7).
printf 'power   \356\202\240 \356\202\241 \356\202\242 \356\202\243   '
printf '\356\202\260\356\202\261\356\202\262\356\202\263 '
printf '\356\202\264\356\202\265\356\202\266\356\202\267\n'
echo 'aliases ✓✔✗✘ (-> v x)  ‹y› (-> <y>)  ⁇ (-> ?)'
