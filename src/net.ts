// flux:net backend for the NAT shuttle (src/nethost.ts): the app-side socket
// implementation. The harness's Bun equivalent lives in cartridge/harness.ts;
// everything protocol-shaped is inside the wasm (cartridge/net.c).

import { connect, udp, icmpEcho } from "flux:net"
import type { NetBackend } from "./nethost"

export function fluxNetBackend(): NetBackend {
  return {
    async tcpConnect(host, port, h) {
      // Generous dial timeout: the guest's own TCP does the real timing out.
      let conn = await connect(host, port, { timeoutMs: 120000 })
      let closed = false
      let paused = false
      let gate: (() => void) | null = null
      let ended = (why: string) => {
        if (!closed) {
          closed = true
          // Normal closes (eof) stay quiet; errors are worth a log line.
          if (why !== "eof") console.log(`[net] ${host}:${port} error: ${why}`)
          h.close()
        }
      }
      // Pull loop: the async iterator only reads the socket when we ask, so
      // pausing here is real backpressure all the way to the host kernel.
      ;(async () => {
        try {
          for await (let chunk of conn) {
            h.data(chunk)
            while (paused && !closed) await new Promise<void>((r) => (gate = r))
            if (closed) return
          }
          ended("eof")
        } catch (e) {
          ended(`read error: ${e}`)
        }
      })()
      // Serialize writes: net.c can emit several guest->remote segments within
      // one vm_step (a TLS handshake burst), and overlapping unawaited
      // conn.write() calls race and reorder the byte stream - which corrupts
      // TLS (plain HTTP sends its request in one write, so it never showed).
      // closeWrite chains behind the queue so the FIN lands after the last
      // byte, not mid-flight.
      let writeChain: Promise<void> = Promise.resolve()
      let enqueue = (op: () => Promise<void>) => {
        writeChain = writeChain.then(op, op)
      }
      return {
        write: (d) => enqueue(() => conn.write(d).catch((e) => ended(`write error: ${e}`))),
        close: () => {
          closed = true
          conn.close()
          gate?.()
        },
        // Half-close: guest FIN -> FIN on the real socket, reads continue.
        closeWrite: () => enqueue(() => conn.closeWrite().catch(() => {})),
        pause: (on) => {
          paused = on
          if (!on) {
            gate?.()
            gate = null
          }
        },
      }
    },

    async udpOpen(onData) {
      let sock = await udp()
      ;(async () => {
        try {
          while (true) {
            let d = await sock.recv()
            if (!d) return // closed: pending recv resolves null
            onData(d.data)
          }
        } catch {}
      })()
      return {
        send: (d, host, port) => void sock.send(d, host, port).catch(() => {}),
        close: () => sock.close(),
      }
    },

    // Ping proxy for the guest: reply payload, or null on timeout/unsupported.
    icmpEcho: async (host, payload) => {
      let r = await icmpEcho(host, payload, { timeoutMs: 4000 })
      return r.status === "reply" ? r.payload : null
    },
  }
}
