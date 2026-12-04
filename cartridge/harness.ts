// Boot-check harness: runs ../assets/vm.wasm under Bun's WebAssembly (NOT
// flux) to prove the cartridge boots Linux and reaches an interactive shell.
// Networking is live: net.c's socket imports are serviced with Bun sockets,
// so a PROBE can exercise DNS/TCP against the real internet.
// Usage:
//   bun harness.ts [seconds]
//   PROBE='wget -qO- http://example.com' bun harness.ts 120
// Exits 0 once the shell answers `uname -a`, 1 on timeout.

import { createNetHost, type NetBackend, type NetVM } from "../src/vm/nethost"
import { bootMachine, consoleInput, stubMissing, wasiImports } from "../src/vm/wasm-host"

const budgetSeconds = Number(process.argv[2] ?? 60)

const wasmBytes = await Bun.file(new URL("../assets/vm.wasm", import.meta.url)).arrayBuffer()

let inst: WebAssembly.Instance
const mem = () => new Uint8Array((inst.exports.memory as WebAssembly.Memory).buffer)
const dec = new TextDecoder()

let out = ""
const env: Record<string, (...args: any[]) => any> = {
  host_console_write: (ptr: number, len: number) => {
    const s = dec.decode(mem().slice(ptr, ptr + len))
    out += s
    process.stdout.write(s)
  },
  emscripten_notify_memory_growth: () => {},
}

// Bun sockets behind the shuttle's backend interface (the app uses flux:net).
const bunBackend: NetBackend = {
  tcpConnect: (host, port, h) =>
    new Promise((resolve, reject) => {
      Bun.connect({
        hostname: host,
        port,
        socket: {
          open(socket) {
            resolve({
              write: (d) => void socket.write(d),
              close: () => socket.end(),
              closeWrite: () => socket.end(), // Bun end() = flush + FIN, reads continue
            })
          },
          data: (_socket, d) => h.data(new Uint8Array(d)),
          close: () => h.close(),
          error: () => h.close(),
          connectError: (_socket, e) => reject(e),
        },
      }).catch(reject)
    }),
  udpOpen: async (onData) => {
    const sock = await Bun.udpSocket({
      socket: { data: (_s: unknown, buf: Uint8Array) => onData(new Uint8Array(buf)) },
    })
    return {
      send: (d, host, port) => void sock.send(d, port, host),
      close: () => sock.close(),
    }
  },
}

const netVm: NetVM = {
  call: (name, ...args) => (inst.exports as any)[name](...args) as number,
  alloc: (len) => (inst.exports as any).vm_alloc(len) as number,
  free: (ptr) => void (inst.exports as any).vm_free(ptr),
  write: (ptr, data) => mem().set(data, ptr),
  read: (ptr, len) => mem().slice(ptr, ptr + len),
}
Object.assign(env, createNetHost(() => netVm, bunBackend, { log: (m) => console.error(m) }).imports)
// stray printf/vm_error output -> stderr
const wasi = wasiImports(() => netVm, (text) => process.stderr.write(text))

const module = await WebAssembly.compile(wasmBytes)
stubMissing(WebAssembly.Module.imports(module), env, wasi)
inst = await WebAssembly.instantiate(module, { env, wasi_snapshot_preview1: wasi })
const x = inst.exports as Record<string, Function>
x._initialize()

const image = async (name: string) =>
  new Uint8Array(await Bun.file(new URL(`../assets/${name}`, import.meta.url)).arrayBuffer())

bootMachine(
  netVm,
  {
    bios: await image("bbl64.bin"),
    kernel: await image("kernel-riscv64.bin"),
    root: await image(process.env.DRIVE ?? "root-alpine.bin"),
  },
  128,
)

const type = (s: string) => consoleInput(netVm, s)

const deadline = Date.now() + budgetSeconds * 1000
let probed = false
while (Date.now() < deadline) {
  const delay = x.vm_step(3_000_000) as number
  // Prompt check on plain text: the shell may trail escape sequences after
  // the prompt (e.g. Alpine's profile probes cursor position with ESC[6n).
  const plain = out.replace(/\x1b(\[[0-9;?]*[a-zA-Z]|\][^\x07\x1b]*(\x07|\x1b\\)?|[a-zA-Z0-9=><])/g, "")
  if (!probed && /# $/.test(plain)) {
    probed = true
    type((process.env.PROBE ? process.env.PROBE + "; " : "") + "uname -a\n")
  }
  if (probed && /riscv64 GNU\/Linux|riscv64 Linux/.test(out)) {
    console.error("\n[harness] shell is interactive; boot OK")
    process.exit(0)
  }
  // Always yield: socket callbacks (connects, inbound data) must get the
  // event loop even while the guest is compute-busy (delay 0).
  await Bun.sleep(delay > 0 ? Math.min(delay, 10) : 0)
}
console.error("\n[harness] timeout without reaching a shell")
process.exit(1)