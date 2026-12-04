// Byte shuttle between the cartridge's in-wasm NAT (cartridge/net.c) and
// real sockets. No packet parsing happens here: net.c terminates the guest's
// TCP/UDP inside the wasm and this file only moves whole payload buffers
// across the boundary, so per-byte work stays in compiled code.
//
// The socket side is a narrow injected backend, which is the only
// runtime-specific piece: the app supplies a flux:net implementation
// (net-flux.ts), the boot-check harness a Bun one (cartridge/harness.ts).
//
// Re-entrancy rule (see net.c's header): the wasm exports (vm_net_*) must
// never be called while a vm_* call is still on the stack. Every path into
// them here runs from an async callback - except host_tcp_resume, which the
// wasm itself calls during vm_step; its drain is deferred to a microtask.

export type TcpHandlers = {
  data(d: Uint8Array): void
  close(): void // EOF or error, either side
}
export type TcpSocket = {
  write(d: Uint8Array): void
  close(): void
  // Optional half-close: propagate the guest's FIN (stop writing, keep
  // reading). Without it the remote never sees the guest's EOF.
  closeWrite?(): void
  // Optional real backpressure: stop/resume reading the underlying socket.
  // Without it the shuttle just stashes unaccepted bytes in JS.
  pause?(on: boolean): void
}
export type UdpSocket = {
  send(d: Uint8Array, host: string, port: number): void
  close(): void
}
// An accepted inbound connection, not yet wired: attach() starts reading
// into the handlers and returns the socket.
export type TcpAccept = (h: TcpHandlers) => TcpSocket
export type TcpListener = { close(): void }
export type NetBackend = {
  // Must reject (or call handlers.close) on failure, never yield a dead socket.
  tcpConnect(host: string, port: number, h: TcpHandlers): Promise<TcpSocket>
  // Optional, for port forwarding: listen on host:port, one call per accepted
  // connection. Rejects when the port cannot be bound.
  tcpListen?(host: string, port: number, onAccept: (accept: TcpAccept) => void): Promise<TcpListener>
  udpOpen(onData: (d: Uint8Array) => void): Promise<UdpSocket>
  // Optional ping proxy: resolve the echo reply payload, or null when the
  // host timed out / the platform has no unprivileged ICMP.
  icmpEcho?(host: string, payload: Uint8Array): Promise<Uint8Array | null>
}

// The wasm instance surface the shuttle needs; both the flux:wasm instance
// and the harness's raw WebAssembly instance adapt to this in a few lines.
export type NetVM = {
  call(name: string, ...args: number[]): number
  alloc(len: number): number
  free(ptr: number): void
  write(ptr: number, data: Uint8Array): void
  read(ptr: number, len: number): Uint8Array // must copy, not alias
}

// Port forward: listen on host:hostPort (default 127.0.0.1) and deliver each
// connection to guestPort in the guest.
export type ForwardRule = { hostPort: number; guestPort: number; host?: string }

export type NetHostOptions = {
  // Real resolver that answers the guest's 10.0.2.3 DNS traffic.
  resolver?: string
  log?: (msg: string) => void
  // Called after data is pushed into the guest from an async socket callback.
  // TLS and other silent traffic produce no console output, and an idle
  // guest may be asleep for a while; wake() asks the host to step the machine
  // soon so it processes what just arrived.
  wake?: () => void
}

const DNS_FACE = ip4(10, 0, 2, 3)
const DEFAULT_RESOLVER = "1.1.1.1"

function ip4(a: number, b: number, c: number, d: number): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0)
}
function ipStr(v: number): string {
  v = v >>> 0
  return `${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`
}

type TcpEntry = {
  sock: TcpSocket | null
  // Guest->remote bytes that arrived before the connect resolved.
  earlyOut: Uint8Array[]
  // Remote->guest bytes net.c did not accept yet (its ring was full).
  stash: Uint8Array[]
  paused: boolean
  closed: boolean
  // Guest FIN arrived before the connect resolved: half-close once it does.
  shutdownEarly: boolean
}

// Returns the env import bag net.c needs. `vm` is late-bound via a getter
// because instantiation needs these imports before the instance exists.
export function createNetHost(getVm: () => NetVM, backend: NetBackend, opts?: NetHostOptions) {
  let resolver = opts?.resolver ?? DEFAULT_RESOLVER
  let log = opts?.log ?? (() => {})
  let wake = opts?.wake ?? (() => {})
  let tcp = new Map<number, TcpEntry>()
  let udp = new Map<number, { sock: UdpSocket | null; early: { d: Uint8Array; host: string; port: number }[] }>()

  // Hand one buffer to net.c, honoring its accepted count. Returns the
  // unaccepted remainder (or null when fully taken).
  let offerTcp = (id: number, d: Uint8Array): Uint8Array | null => {
    let vm = getVm()
    let ptr = vm.alloc(d.length)
    vm.write(ptr, d)
    let accepted = vm.call("vm_net_tcp_data", id, ptr, d.length)
    vm.free(ptr)
    return accepted < d.length ? d.subarray(accepted) : null
  }

  // Fresh chunk from the socket. Only called with an empty stash (a non-empty
  // stash implies paused, and paused chunks go straight to the stash), so a
  // partial accept starting the stash keeps stream order.
  let pushTcp = (id: number, entry: TcpEntry, d: Uint8Array) => {
    let rest = offerTcp(id, d)
    if (rest) {
      entry.stash.push(rest)
      entry.paused = true
      entry.sock?.pause?.(true)
    }
  }

  // Drain the stash strictly head-first: peek, replace the head with any
  // partial remainder, never rotate a leftover behind later chunks - that
  // would reorder the TCP byte stream.
  let drainTcp = (id: number, entry: TcpEntry) => {
    while (!entry.paused && entry.stash.length > 0) {
      let rest = offerTcp(id, entry.stash[0])
      if (rest) {
        entry.stash[0] = rest
        entry.paused = true
        entry.sock?.pause?.(true)
      } else {
        entry.stash.shift()
      }
    }
  }

  let newEntry = (id: number): TcpEntry => {
    let entry: TcpEntry = {
      sock: null,
      earlyOut: [],
      stash: [],
      paused: false,
      closed: false,
      shutdownEarly: false,
    }
    tcp.set(id, entry)
    return entry
  }

  // Remote side of a flow, the same for both directions of dial.
  let remoteHandlers = (id: number, entry: TcpEntry): TcpHandlers => ({
    data: (d) => {
      if (tcp.get(id) !== entry || entry.closed) return
      if (entry.paused) entry.stash.push(d)
      else pushTcp(id, entry, d)
      wake()
    },
    close: () => {
      if (tcp.get(id) !== entry || entry.closed) return
      entry.closed = true
      getVm().call("vm_net_tcp_event", id, 1)
      wake()
    },
  })

  let imports = {
    host_tcp_connect: (id: number, ip: number, port: number) => {
      let entry = newEntry(id)
      let host = ipStr(ip)
      backend
        .tcpConnect(host, port, remoteHandlers(id, entry))
        .then((sock) => {
          if (tcp.get(id) !== entry || entry.closed) {
            sock.close()
            return
          }
          entry.sock = sock
          for (let d of entry.earlyOut) sock.write(d)
          entry.earlyOut = []
          if (entry.shutdownEarly) sock.closeWrite?.()
          getVm().call("vm_net_tcp_event", id, 0)
          wake()
        })
        .catch((e) => {
          if (tcp.get(id) !== entry || entry.closed) return
          entry.closed = true
          log(`[net] connect ${host}:${port} failed: ${e}`)
          getVm().call("vm_net_tcp_event", id, 1)
          wake()
        })
    },

    host_tcp_send: (id: number, ptr: number, len: number) => {
      let entry = tcp.get(id)
      if (!entry || entry.closed) return
      let d = getVm().read(ptr, len)
      if (entry.sock) entry.sock.write(d)
      else entry.earlyOut.push(d)
    },

    host_tcp_shutdown: (id: number) => {
      let entry = tcp.get(id)
      if (!entry || entry.closed) return
      if (entry.sock) entry.sock.closeWrite?.()
      else entry.shutdownEarly = true
    },

    host_tcp_close: (id: number) => {
      let entry = tcp.get(id)
      if (!entry) return
      tcp.delete(id)
      entry.closed = true
      if (entry.sock) entry.sock.close()
    },

    host_tcp_resume: (id: number) => {
      // Called from inside vm_step: defer the vm_net_tcp_data re-entry.
      queueMicrotask(() => {
        let entry = tcp.get(id)
        if (!entry || entry.closed) return
        entry.paused = false
        drainTcp(id, entry)
        if (!entry.paused) entry.sock?.pause?.(false)
        wake()
      })
    },

    host_udp_send: (id: number, ip: number, port: number, ptr: number, len: number) => {
      let host = (ip >>> 0) === DNS_FACE ? resolver : ipStr(ip)
      let d = getVm().read(ptr, len)
      let entry = udp.get(id)
      if (!entry) {
        let e = { sock: null as UdpSocket | null, early: [] as { d: Uint8Array; host: string; port: number }[] }
        entry = e
        udp.set(id, e)
        backend
          .udpOpen((data) => {
            if (udp.get(id) !== e) return
            let vm = getVm()
            let p = vm.alloc(data.length)
            vm.write(p, data)
            vm.call("vm_net_udp_data", id, p, data.length)
            vm.free(p)
            wake()
          })
          .then((sock) => {
            if (udp.get(id) !== e) {
              sock.close()
              return
            }
            e.sock = sock
            for (let m of e.early) sock.send(m.d, m.host, m.port)
            e.early = []
          })
          .catch((err) => {
            log(`[net] udp open failed: ${err}`)
            if (udp.get(id) === e) udp.delete(id)
          })
      }
      if (entry.sock) entry.sock.send(d, host, port)
      else entry.early.push({ d, host, port })
    },

    host_udp_close: (id: number) => {
      let entry = udp.get(id)
      if (!entry) return
      udp.delete(id)
      if (entry.sock) entry.sock.close()
    },

    // Guest ping to a real host. Only successful replies go back in; timeouts
    // and unsupported platforms just read as packet loss in the guest.
    host_icmp_echo: (token: number, ip: number, ptr: number, len: number) => {
      if (!backend.icmpEcho) return
      let payload = getVm().read(ptr, len)
      backend
        .icmpEcho(ipStr(ip), payload)
        .then((reply) => {
          if (!reply) return
          let vm = getVm()
          let p = vm.alloc(reply.length)
          vm.write(p, reply)
          vm.call("vm_net_icmp_reply", token, p, reply.length)
          vm.free(p)
          wake()
        })
        .catch(() => {})
    },
  }

  // Port forwarding: listen on the host and deliver each accepted connection
  // to the guest's `guestPort` (net.c's vm_net_tcp_open sends the guest a
  // SYN). From then on the flow is driven exactly like an outbound one.
  // Call only once the VM is booted; accepts before the guest NIC is up are
  // refused (closed at once).
  let forward = async (rule: ForwardRule) => {
    if (!backend.tcpListen) throw new Error("backend cannot listen")
    let bind = rule.host ?? "127.0.0.1"
    return backend.tcpListen(bind, rule.hostPort, (accept) => {
      // Runs from the listener's async loop, never inside a vm_* call.
      let id = getVm().call("vm_net_tcp_open", rule.guestPort)
      if (id < 0) {
        accept({ data: () => {}, close: () => {} }).close()
        return
      }
      let entry = newEntry(id)
      entry.sock = accept(remoteHandlers(id, entry))
      wake()
    })
  }

  return { imports, forward }
}
