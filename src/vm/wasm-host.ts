// The runtime-free half of hosting the cartridge (assets/vm.wasm): the WASI
// stubs, the boot sequence and console input. No flux or Bun imports, so the
// app (vm.ts, on flux:wasm) and the boot-check harness (cartridge/harness.ts,
// on Bun's WebAssembly) share it - each adapts its instance to NetVM.

import type { NetVM } from "./nethost"

export const DEFAULT_CMDLINE = "console=hvc0 root=/dev/vda rw"

type Fn = (...args: any[]) => any

export type BootImages = { bios: Uint8Array; kernel: Uint8Array; root: Uint8Array }

const enc = new TextEncoder()

// The wasi_snapshot_preview1 functions the cartridge actually uses. `getVm`
// is late-bound: instantiation needs these before the instance exists, and
// they only run during export calls. `log` receives stray printf/vm_error
// output.
export function wasiImports(getVm: () => NetVM, log: (text: string) => void): Record<string, Fn> {
  let dec = new TextDecoder()
  return {
    // Guest RTC (CLOCK_MONOTONIC / CLOCK_REALTIME both fine as wall time).
    // Floored: under SolidRT's test and render clocks Date.now() moves with
    // the frames and has a fraction, which BigInt() rejects.
    clock_time_get: (_id: number, _precision: bigint, timePtr: number) => {
      let buf = new Uint8Array(8)
      let ms = BigInt(Math.floor(Date.now()))
      new DataView(buf.buffer).setBigUint64(0, ms * 1000000n, true)
      getVm().write(timePtr, buf)
      return 0
    },
    // Report everything written, so io paths don't loop.
    fd_write: (_fd: number, iovs: number, count: number, nwritten: number) => {
      let vm = getVm()
      let iov = vm.read(iovs, count * 8)
      let dv = new DataView(iov.buffer, iov.byteOffset, iov.byteLength)
      let total = 0
      let text = ""
      for (let i = 0; i < count; i++) {
        let ptr = dv.getUint32(i * 8, true)
        let len = dv.getUint32(i * 8 + 4, true)
        if (len > 0) text += dec.decode(vm.read(ptr, len))
        total += len
      }
      if (text) log(text)
      let out = new Uint8Array(4)
      new DataView(out.buffer).setUint32(0, total, true)
      vm.write(nwritten, out)
      return 0
    },
    fd_close: () => 0,
    fd_seek: () => 70, // ESPIPE
    proc_exit: (code: number) => {
      throw new Error("vm.wasm called proc_exit(" + code + ")")
    },
  }
}

// Every import must resolve. Whatever libc oddment is left fails cleanly
// with ENOSYS instead of trapping: env returns negative errno, WASI positive.
export function stubMissing(
  imports: Iterable<{ module: string; name: string }>,
  env: Record<string, Fn>,
  wasi: Record<string, Fn>,
) {
  for (let imp of imports) {
    let bag = imp.module === "env" ? env : imp.module === "wasi_snapshot_preview1" ? wasi : null
    if (!bag) throw new Error("unexpected import module " + imp.module + "." + imp.name)
    if (!bag[imp.name]) bag[imp.name] = imp.module === "env" ? () => -52 : () => 52
  }
}

// Copy bytes into cartridge memory; the caller owns the pointer.
function stage(vm: NetVM, bytes: Uint8Array): number {
  let ptr = vm.alloc(bytes.length)
  vm.write(ptr, bytes)
  return ptr
}

// Hand the machine its images (it takes ownership) and boot it. Throws when
// vm_boot fails.
export function bootMachine(vm: NetVM, images: BootImages, ramMb: number, cmdline = DEFAULT_CMDLINE) {
  vm.call("vm_set_file", 0, stage(vm, images.bios), images.bios.length)
  vm.call("vm_set_file", 1, stage(vm, images.kernel), images.kernel.length)
  vm.call("vm_set_drive", stage(vm, images.root), images.root.length)

  let line = enc.encode(cmdline)
  let ptr = stage(vm, line)
  let rc = vm.call("vm_boot", ramMb, ptr, line.length)
  vm.free(ptr)
  if (rc !== 0) throw new Error("vm_boot failed: " + rc)
}

// Queue bytes for the guest tty.
export function consoleInput(vm: NetVM, data: Uint8Array | string) {
  let bytes = typeof data === "string" ? enc.encode(data) : data
  if (bytes.length === 0) return
  let ptr = stage(vm, bytes)
  vm.call("vm_console_input", ptr, bytes.length)
  vm.free(ptr)
}
