# linux

Linux in a SolidRT window: [TinyEMU](https://bellard.org/tinyemu/), compiled to
WebAssembly, boots Alpine Linux (riscv64). The console renders as a GPU
terminal. The guest has network access, so `apk add` works.

```sh
bun install
bun run dev     # run the app
bun run check   # typecheck
bun run test    # tests
```

## Layout

- [src/index.tsx](src/index.tsx): boots the VM and connects it to the terminal
- [src/vm.ts](src/vm.ts): wasm VM binding
- [src/terminal.tsx](src/terminal.tsx), [src/term.ts](src/term.ts): GPU terminal and VT100 screen model
- [src/atlas.tsx](src/atlas.tsx), [src/boxdraw.ts](src/boxdraw.ts): font atlas
- [src/net.ts](src/net.ts), [src/nethost.ts](src/nethost.ts): guest networking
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
every launch starts fresh. There's only a few MB of free space. Raise
`ALPINE_IMG_MB` in the [Makefile](cartridge/Makefile) for more.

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

## Rebuilding the cartridge

The files in `assets/` are committed build outputs. To rebuild them you need
`emcc`, `fakeroot` and `mke2fs`:

```sh
cd cartridge
make           # everything
make alpine    # only the disk image (no emcc needed)
bun harness.ts # check that it boots, without the app
```

[cartridge/alpine/](cartridge/alpine/) is added on top of the Alpine root
filesystem, including the startup logo in
[etc/profile.d/logo.sh](cartridge/alpine/etc/profile.d/logo.sh).
