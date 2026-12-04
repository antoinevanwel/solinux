# SoLinux

Linux in a SolidRT window: [TinyEMU](https://bellard.org/tinyemu/), compiled to
WebAssembly, boots Alpine Linux (riscv64). The console renders as a GPU
terminal. The guest has network access, so `apk add` works.

<img src="docs/screenshot.png" alt="SoLinux at the shell prompt on a phone: the colored SoLinux logo, the kernel and Alpine versions, and alpine:~#" width="270">

> This is a demo application for [SolidRT](https://solidrt.com). It
> exists to show what SolidRT can do, and building it is how SolidRT itself
> gets tested and pushed forward: gaps found here become fixes upstream.

## Download

Prebuilt binaries from the [latest release](https://github.com/antoinevanwel/solinux/releases/latest):

| Platform | Download |
|---|---|
| Linux x64 | [solinux-linux-x64.tar.gz](https://github.com/antoinevanwel/solinux/releases/latest/download/solinux-linux-x64.tar.gz) |
| Linux arm64 | [solinux-linux-arm64.tar.gz](https://github.com/antoinevanwel/solinux/releases/latest/download/solinux-linux-arm64.tar.gz) |
| macOS (Apple silicon) | [solinux-macos-arm64.tar.gz](https://github.com/antoinevanwel/solinux/releases/latest/download/solinux-macos-arm64.tar.gz) |
| Windows x64 | [solinux-windows-x64.zip](https://github.com/antoinevanwel/solinux/releases/latest/download/solinux-windows-x64.zip) |
| Android (arm64) | [solinux-android-arm64.apk](https://github.com/antoinevanwel/solinux/releases/latest/download/solinux-android-arm64.apk) |
| Source of the third-party binaries | [solinux-sources.tar.gz](https://github.com/antoinevanwel/solinux/releases/latest/download/solinux-sources.tar.gz) |

Each archive holds a single executable, `solinux` (`solinux.exe` on
Windows), with its license notices next to it.

These builds are not optimized for size. The disk image is shipped at full
size, free space included, and the APK stores it uncompressed. The executables
carry the complete stock SolidRT runtime, including features SoLinux doesn't
use, such as video encoding and peer-to-peer networking. A runtime built with
only the features SoLinux needs would be considerably smaller.

The binaries are not signed:

- macOS: the first launch is blocked. Run
  `xattr -d com.apple.quarantine solinux` once, or allow it under System
  Settings > Privacy & Security.
- Windows: SmartScreen warns. Choose "More info", then "Run anyway".
- Android: the APK is signed with a development key. Allow installs from
  unknown sources to sideload it.

Releases are built by [.github/workflows/release.yml](.github/workflows/release.yml)
when a `v*` tag is pushed.

## Development

```sh
bun install
bun run dev     # run the app
bun run check   # typecheck
bun run test    # tests
```

## Layout

- [src/index.tsx](src/index.tsx): boots the VM and connects it to the terminal
- [src/terminal/](src/terminal/): GPU terminal (`terminal.tsx`), VT100 screen model (`screen.ts`), key mapping, shader, colors
- [src/atlas/](src/atlas/): glyph cache - fonts rasterized lazily through `flux:font`, drawn box glyphs
- [src/vm/](src/vm/): wasm VM binding and guest networking
- [tests/](tests/): `bun run test`; [tests/manual/](tests/manual/) holds checks run by hand in the guest
- [cartridge/](cartridge/): builds the wasm module and the boot images

## Port forwarding

`localhost:8080` on the host goes to port 80 in the guest, so a web server
in the VM can be opened in a browser:

```sh
apk add busybox-extras
mkdir -p /www && echo hello > /www/index.html
busybox-extras httpd -p 80 -h /www
```

Then open http://localhost:8080. The rules are `FORWARDS` in
[src/index.tsx](src/index.tsx). They only listen on localhost.

## Storage

The disk image is loaded into memory at boot and never written back, so
every launch starts fresh. The 32 MB image leaves about 22 MB free. Raise
`ALPINE_IMG_MB` in the [Makefile](cartridge/Makefile) for more, then run
`make alpine`.

## Debug commands

In development the app registers two debug commands for driving the console
without a keyboard:

- `type` sends `{ "text": "..." }` to the guest tty. End it with `\n` to run
  the command. A bare string is ignored.
- `read` returns the visible screen as text.

`type` doesn't wait for the guest, and the emulated CPU is slow, so call
`read` repeatedly until the prompt comes back.

Over MCP:

```
call_debug  name: "type"  args: { "text": "uname -a\n" }
call_debug  name: "read"
```

Or over HTTP, using the dev server's port:

```sh
curl -X POST "http://127.0.0.1:$PORT/__control__/debug?name=type" -d '{"text":"uname -a\n"}'
curl -X POST "http://127.0.0.1:$PORT/__control__/debug?name=read"
```

## Building

`make pack` (or `bun run pack`) builds `dist/solinux`, a single-file
executable that holds the app and everything in `assets/`, with the license
files it must ship with next to it. The VM and boot images in `assets/` are
committed, so packing needs only bun.

`make` builds a full release in `dist/`: it rebuilds those images from
[cartridge/](cartridge/), regenerates the notices, packs, and collects the
sources. That needs `emcc`, `fakeroot` and `mke2fs`. `make help` lists every
target:

```sh
make           # everything: a full release in dist/
make pack      # the executable, from assets/ as they are
make cartridge # only the cartridge
make alpine    # only the disk image (no emcc needed)
make notices   # THIRD-PARTY-NOTICES.txt
make sources   # dist/sources
make check     # typecheck
make test      # tests
make clean     # remove dist/ and the built assets
make distclean # also drop the cartridge's downloads
```

To check that the VM boots without the app, run `bun harness.ts` in
`cartridge/`.

[cartridge/alpine/](cartridge/alpine/) is added on top of the Alpine root
filesystem. It holds the startup logo in
[etc/profile.d/logo.sh](cartridge/alpine/etc/profile.d/logo.sh), and
[etc/profile.d/term.sh](cartridge/alpine/etc/profile.d/term.sh), which sets
`TERM=xterm-256color` so programs use colors.

The bootloader (`bbl64.bin`) and the Linux 4.15 kernel
(`kernel-riscv64.bin`) come from Bellard's 2018 TinyEMU disk images.

## License

SoLinux is under the [MIT license](LICENSE). The binaries in `assets/` are
third-party software under their own licenses, listed in
[THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt). The kernel, BusyBox and
other parts of the Alpine image are GPL-2.0, so wherever you publish the
executable or these assets, publish `dist/sources` (from `make sources`) in
the same place, for example as a file on the same release.
