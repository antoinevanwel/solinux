// Boot-check harness: runs ../assets/vm.wasm under Bun's WebAssembly (NOT
// flux) to prove the cartridge boots Linux and reaches an interactive shell.
// Usage:
//   bun harness.ts [seconds]
// Exits 0 once the shell answers `uname -a`, 1 on timeout.

const budgetSeconds = Number(process.argv[2] ?? 60)

const wasmBytes = await Bun.file(new URL("../assets/vm.wasm", import.meta.url)).arrayBuffer()

let inst: WebAssembly.Instance
const mem = () => new Uint8Array((inst.exports.memory as WebAssembly.Memory).buffer)
const dec = new TextDecoder()
const enc = new TextEncoder()

let out = ""
const env = {
  host_console_write: (ptr: number, len: number) => {
    const s = dec.decode(mem().slice(ptr, ptr + len))
    out += s
    process.stdout.write(s)
  },
  emscripten_notify_memory_growth: () => {},
}

const NS = 1_000_000n
const wasi = {
  proc_exit: (code: number) => {
    throw new Error(`proc_exit(${code})`)
  },
  clock_time_get: (_id: number, _prec: bigint, ptr: number) => {
    const buf = new Uint8Array(8)
    new DataView(buf.buffer).setBigUint64(0, BigInt(Date.now()) * NS, true)
    mem().set(buf, ptr)
    return 0
  },
  fd_close: () => 0,
  fd_seek: () => 70, // ESPIPE
  // stray printf/vm_error output -> stderr
  fd_write: (_fd: number, iovs: number, count: number, nwritten: number) => {
    let total = 0
    const m = mem()
    const dv = new DataView(m.buffer)
    for (let i = 0; i < count; i++) {
      const ptr = dv.getUint32(iovs + i * 8, true)
      const len = dv.getUint32(iovs + i * 8 + 4, true)
      if (len > 0) process.stderr.write(dec.decode(m.slice(ptr, ptr + len)))
      total += len
    }
    const outb = new Uint8Array(4)
    new DataView(outb.buffer).setUint32(0, total, true)
    mem().set(outb, nwritten)
    return 0
  },
}

const module = await WebAssembly.compile(wasmBytes)
inst = await WebAssembly.instantiate(module, { env, wasi_snapshot_preview1: wasi })
const x = inst.exports as Record<string, Function>
x._initialize()

const stage = async (name: string) => {
  const bytes = new Uint8Array(await Bun.file(new URL(`../assets/${name}`, import.meta.url)).arrayBuffer())
  const ptr = x.vm_alloc(bytes.length) as number
  mem().set(bytes, ptr)
  return { ptr, len: bytes.length }
}

const bios = await stage("bbl64.bin")
const kernel = await stage("kernel-riscv64.bin")
const drive = await stage(process.env.DRIVE ?? "root-alpine.bin")
x.vm_set_file(0, bios.ptr, bios.len)
x.vm_set_file(1, kernel.ptr, kernel.len)
x.vm_set_drive(drive.ptr, drive.len)

const cmdline = enc.encode("console=hvc0 root=/dev/vda rw")
const cptr = x.vm_alloc(cmdline.length) as number
mem().set(cmdline, cptr)
const rc = x.vm_boot(128, cptr, cmdline.length) as number
x.vm_free(cptr)
if (rc !== 0) {
  console.error(`vm_boot failed: ${rc}`)
  process.exit(1)
}

const type = (s: string) => {
  const b = enc.encode(s)
  const p = x.vm_alloc(b.length) as number
  mem().set(b, p)
  x.vm_console_input(p, b.length)
  x.vm_free(p)
}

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
  if (delay > 0) await Bun.sleep(Math.min(delay, 10))
}
console.error("\n[harness] timeout without reaching a shell")
process.exit(1)