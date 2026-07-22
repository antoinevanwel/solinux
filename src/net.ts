// flux:net backend for the NAT shuttle (src/nethost.ts): the app-side socket
// implementation. The harness's Bun equivalent lives in cartridge/harness.ts;
// everything protocol-shaped is inside the wasm (cartridge/net.c).

import { connect, udp } from "flux:net"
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
          if (why !== "eof") console.log(`[net] ${host}:${port} closed: ${why}`)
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
      return {
        write: (d) => void conn.write(d).catch((e) => ended(`write error: ${e}`)),
        close: () => {
          closed = true
          conn.close()
          gate?.()
        },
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
      let stopped = false
      ;(async () => {
        try {
          while (!stopped) {
            let d = await sock.recv()
            if (!stopped) onData(d.data)
          }
        } catch {}
      })()
      return {
        send: (d, host, port) => void sock.send(d, host, port).catch(() => {}),
        // flux:net's Udp has no close(); stop delivering and drop the ref.
        close: () => {
          stopped = true
        },
      }
    },
  }
}
