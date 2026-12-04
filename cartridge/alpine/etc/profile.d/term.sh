# BusyBox init sets TERM=vt102 on a console that is not a Linux VT (hvc0
# here), and the vt102 terminfo entry has no colors. The host terminal
# speaks xterm: 256 colors, truecolor, application cursor keys.
export TERM=xterm-256color
