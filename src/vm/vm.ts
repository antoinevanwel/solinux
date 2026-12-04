// Linux VM binding: boots assets/vm.wasm (TinyEMU's riscv64 machine) under
// the generic flux:wasm host and runs it on its own timer.
//
// The module is self-contained (emcc standalone build); its imports are
// host_console_write (guest tty output, fired synchronously during a step),
// the net.c socket imports (host_tcp_*/host_udp_*, serviced with flux:net
// via the nethost shuttle), and WASI/libc odds and ends (wasm-host.ts).
//
// The wasm module and boot images ship as storage files under assets/
// (built by cartridge/Makefile), loaded here at startup - they are far too
// big to inline into the bundle.

import { Module } from "flux:wasm"
import { file } from "flux:fs"

import { createNetHost, type ForwardRule, type NetVM } from "./nethost"
import { fluxNetBackend } from "./net-flux"
import { bootMachine, consoleInput, stubMissing, wasiImports } from "./wasm-host"

export type { ForwardRule } from "./nethost"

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
  // Queue bytes for the guest tty (keyboard input, VT response sequences)
  // and step the machine soon.
  input(data: Uint8Array | string): void
  // Tell the guest the terminal winsize changed.
  resize(cols: number, rows: number): void
  // Port forwarding: listen on host:hostPort (default host 127.0.0.1) and
  // deliver each connection to the guest's guestPort. Rejects when the port
  // cannot be bound; close() the result to stop listening.
  forward(rule: ForwardRule): Promise<{ close(): void }>
  // Stop running the machine for good (dispose).
  stop(): void
}

export type LinuxVMOptions = {
  ramMb?: number
  cmdline?: string
  // Guest tty output, fired synchronously while the machine steps.
  onOutput: (bytes: Uint8Array) => void
}

// While the guest is busy, give it most of a frame's worth of time in
// bounded slices, then yield so input and painting get their turn.
const SLICE_CYCLES = 2_000_000
const BUSY_MS = 14

// 256MB: 128 boots fine but apk's package world + fork()ing install
// triggers OOM during `apk add` (seen as "fork: Out of memory").
const DEFAULT_RAM_MB = 256

// Boot the machine and start running it.
//
// The VM runs on its own timer, not on the frame loop: the guest sleeps
// 10 ms at a time while idle (MAX_SLEEP_TIME in vm.c), and a frame
// requested that often is run and presented by the runtime even when it
// draws nothing. Stepping from a timer keeps an idle guest off the GPU;
// a frame happens only when the guest writes to the console.
export function bootLinux(images: VMImages, opts: LinuxVMOptions): LinuxVM {
  let mod = new Module(images.wasm)

  // `inst` is late-bound: the imports below only touch it from export calls
  // and async callbacks, by which point it is assigned (readMemory and
  // writeMemory copy, never alias).
  let inst: any
  let vm: NetVM = {
    call: (name, ...args) => inst.call(name, ...args) as number,
    alloc: (len) => inst.call("vm_alloc", len) as number,
    free: (ptr) => void inst.call("vm_free", ptr),
    write: (ptr, data) => inst.writeMemory(ptr, data),
    read: (ptr, len) => inst.readMemory(ptr, len),
  }

  // Step soon: input arrived or a socket has data for the guest. Silent
  // network I/O (a TLS handshake) produces no console output, so the
  // shuttle wakes the machine too.
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let run = () => {
    timer = undefined
    let t0 = Date.now()
    let delay = 0
    do {
      delay = vm.call("vm_step", SLICE_CYCLES)
    } while (delay === 0 && Date.now() - t0 < BUSY_MS)
    // delay: 0 = more work pending, > 0 = asleep for that long (or until
    // input), -1 = no machine.
    if (delay >= 0 && !stopped) timer = setTimeout(run, delay)
  }
  let kick = () => {
    if (stopped) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(run, 0)
  }

  let netHost = createNetHost(() => vm, fluxNetBackend(), {
    log: (m) => console.log(m),
    wake: kick,
  })
  let env: Record<string, (...args: any[]) => any> = {
    host_console_write: (ptr: number, len: number) => opts.onOutput(vm.read(ptr, len)),
    emscripten_notify_memory_growth: () => {},
    ...netHost.imports,
  }
  let wasi = wasiImports(() => vm, (text) => console.log("[vm] " + text.trimEnd()))
  stubMissing(mod.imports, env, wasi)

  inst = mod.instantiate({ env, wasi_snapshot_preview1: wasi })

  // Reactor init: run C constructors once before any vm_* export.
  if (inst.exports.some((e: any) => e.name === "_initialize")) inst.call("_initialize")

  bootMachine(vm, images, opts.ramMb ?? DEFAULT_RAM_MB, opts.cmdline)
  kick()

  return {
    input: (data) => {
      consoleInput(vm, data)
      kick()
    },
    resize: (cols, rows) => void vm.call("vm_console_resize", cols, rows),
    forward: (rule) => netHost.forward(rule),
    stop: () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
  }
}
