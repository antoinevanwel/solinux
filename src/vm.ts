// Linux VM binding: boots assets/vm.wasm (TinyEMU's riscv64 machine) under
// the generic flux:wasm host and exposes a stepped console-mode VM.
//
// The module is self-contained (emcc standalone build); its imports are
// host_console_write (guest tty output, fired synchronously during step()),
// the net.c socket imports (host_tcp_*/host_udp_*, serviced with flux:net
// via the nethost shuttle), and WASI/libc odds and ends stubbed here.
//
// The wasm module and boot images ship as storage files under assets/
// (built by cartridge/Makefile), loaded here at startup - they are far too
// big to inline into the bundle.

import { Module } from "flux:wasm"
import { file } from "flux:fs"

import { createNetHost, type NetVM } from "./nethost"
import { fluxNetBackend } from "./net"

export type VMImages = {
  wasm: Uint8Array
  bios: Uint8Array
  kernel: Uint8Array
  root: Uint8Array
}

const IMAGE_PATHS = {
  wasm: "assets/vm.wasm",
  bios: "assets/bbl64.bin",
  kernel: "assets/kernel-riscv64.bin",
  root: "assets/root-alpine.bin",
}

// Read the cartridge images from the app's assets. Validated here so a
// missing or truncated image fails loudly at startup, not as a boot hang.
export async function loadImages(): Promise<VMImages> {
  let entries = await Promise.all(
    Object.entries(IMAGE_PATHS).map(async ([key, path]) => {
      let bytes = await file(path).bytes()
      if (bytes.length === 0) throw new Error(path + " is empty")
      return [key, bytes] as const
    }),
  )
  return Object.fromEntries(entries) as VMImages
}

export type LinuxVM = {
  // Interpret up to `budget` guest cycles. Returns the machine's sleep hint
  // in ms: 0 = more work pending (step again soon), >0 = guest idle for that
  // long or until input. Console output fires via onOutput during the call.
  step(budget?: number): number
  // Queue bytes for the guest tty (keyboard input, VT response sequences).
  input(data: Uint8Array | string): void
  // Tell the guest the terminal winsize changed.
  resize(cols: number, rows: number): void
  // Port forwarding: listen on host:hostPort (default host 127.0.0.1) and
  // deliver each connection to the guest's guestPort. Rejects when the port
  // cannot be bound; close() the result to stop listening.
  forward(rule: ForwardRule): Promise<{ close(): void }>
}

export type ForwardRule = { hostPort: number; guestPort: number; host?: string }

export type LinuxVMOptions = {
  ramMb?: number
  cmdline?: string
  onOutput: (bytes: Uint8Array) => void
  // Re-arm the frame loop when the guest has pending network I/O with no
  // console output (e.g. a TLS handshake); see nethost's wake option.
  onWake?: () => void
}

const enc = new TextEncoder()

export function bootLinux(images: VMImages, opts: LinuxVMOptions): LinuxVM {
  let mod = new Module(images.wasm)

  // `inst` is referenced by the host functions; they only fire during export
  // calls, by which point it is assigned.
  let inst: any

  let env: Record<string, (...args: any[]) => any> = {
    host_console_write: (ptr: number, len: number) =>
      opts.onOutput(inst.readMemory(ptr, len)),
    emscripten_notify_memory_growth: () => {},
  }

  // net.c's socket imports, serviced with flux:net. `inst` is late-bound:
  // the shuttle only touches it from import calls and async callbacks, by
  // which point it is assigned (readMemory/writeMemory copy, never alias).
  let netVm: NetVM = {
    call: (name, ...args) => inst.call(name, ...args) as number,
    alloc: (len) => inst.call("vm_alloc", len) as number,
    free: (ptr) => void inst.call("vm_free", ptr),
    write: (ptr, data) => inst.writeMemory(ptr, data),
    read: (ptr, len) => inst.readMemory(ptr, len),
  }
  let netHost = createNetHost(() => netVm, fluxNetBackend(), {
    log: (m) => console.log(m),
    wake: opts.onWake,
  })
  Object.assign(env, netHost.imports)

  let wasi: Record<string, (...args: any[]) => any> = {
    // Guest RTC (CLOCK_MONOTONIC / CLOCK_REALTIME both fine as wall time).
    clock_time_get: (_id: number, _precision: bigint, timePtr: number) => {
      let buf = new Uint8Array(8)
      new DataView(buf.buffer).setBigUint64(0, BigInt(Date.now()) * 1000000n, true)
      inst.writeMemory(timePtr, buf)
      return 0
    },
    // Stray printf/vm_error output: report it written so io paths don't loop.
    fd_write: (_fd: number, iovs: number, count: number, nwritten: number) => {
      let total = 0
      let parts: string[] = []
      let dec = new TextDecoder()
      for (let i = 0; i < count; i++) {
        let iov = inst.readMemory(iovs + i * 8, 8)
        let dv = new DataView(iov.buffer, iov.byteOffset, 8)
        let ptr = dv.getUint32(0, true)
        let len = dv.getUint32(4, true)
        if (len > 0) parts.push(dec.decode(inst.readMemory(ptr, len)))
        total += len
      }
      if (parts.length) console.log("[vm] " + parts.join("").trimEnd())
      let out = new Uint8Array(4)
      new DataView(out.buffer).setUint32(0, total, true)
      inst.writeMemory(nwritten, out)
      return 0
    },
    fd_close: () => 0,
    fd_seek: () => 70, // ESPIPE
    proc_exit: (code: number) => {
      throw new Error("vm.wasm called proc_exit(" + code + ")")
    },
  }

  // Every import must resolve. Whatever libc oddment is left fails cleanly
  // with ENOSYS instead of trapping: env returns negative errno, WASI positive.
  for (let imp of mod.imports) {
    let bag = imp.module === "env" ? env : imp.module === "wasi_snapshot_preview1" ? wasi : null
    if (!bag) throw new Error("unexpected import module " + imp.module + "." + imp.name)
    if (!bag[imp.name]) bag[imp.name] = imp.module === "env" ? () => -52 : () => 52
  }

  inst = mod.instantiate({ env, wasi_snapshot_preview1: wasi })

  // Reactor init: run C constructors once before any vm_* export.
  if (inst.exports.some((e: any) => e.name === "_initialize")) inst.call("_initialize")

  // Copy an image into cartridge memory; the machine takes ownership.
  let stage = (bytes: Uint8Array) => {
    let ptr = inst.call("vm_alloc", bytes.length)
    inst.writeMemory(ptr, bytes)
    return ptr
  }

  inst.call("vm_set_file", 0, stage(images.bios), images.bios.length)
  inst.call("vm_set_file", 1, stage(images.kernel), images.kernel.length)
  inst.call("vm_set_drive", stage(images.root), images.root.length)

  let cmdline = enc.encode(opts.cmdline ?? "console=hvc0 root=/dev/vda rw")
  let cptr = inst.call("vm_alloc", cmdline.length)
  inst.writeMemory(cptr, cmdline)
  // 256MB: 128 boots fine but apk's package world + fork()ing install
  // triggers OOM during `apk add` (seen as "fork: Out of memory").
  let rc = inst.call("vm_boot", opts.ramMb ?? 256, cptr, cmdline.length)
  inst.call("vm_free", cptr)
  if (rc !== 0) throw new Error("vm_boot failed: " + rc)

  return {
    step: (budget = 3_000_000) => inst.call("vm_step", budget) as number,
    input: (data) => {
      let bytes = typeof data === "string" ? enc.encode(data) : data
      if (bytes.length === 0) return
      let ptr = inst.call("vm_alloc", bytes.length)
      inst.writeMemory(ptr, bytes)
      inst.call("vm_console_input", ptr, bytes.length)
      inst.call("vm_free", ptr)
    },
    resize: (cols, rows) => inst.call("vm_console_resize", cols, rows),
    forward: (rule) => netHost.forward(rule),
  }
}