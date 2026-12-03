// flux:net backend for the NAT shuttle (src/nethost.ts): the app-side socket
// implementation. The harness's Bun equivalent lives in cartridge/harness.ts;
// everything protocol-shaped is inside the wasm (cartridge/net.c).

import { connect, listen, udp, icmpEcho, type Conn } from "flux:net"
import type { NetBackend, TcpHandlers, TcpSocket } from "./nethost"

// Wire a live connection to the shuttle's handlers: dialed (tcpConnect) and
// accepted (tcpListen) connections behave the same from here on.
function wrapConn(conn: Conn, label: string, h: TcpHandlers): TcpSocket {
  let closed = false
  let paused = false
  let gate: (() => void) | null = null
  let ended = (why: string) => {
    if (!closed) {
      closed = true
      // Normal closes (eof) stay quiet; errors are worth a log line.
      if (why !== "eof") console.log(`[net] ${label} error: ${why}`)
      h.close()
    }
  }
  // Pull loop: the async iterator only reads the socket when we ask, so
  // pausing here is real backpressure all the way to the host kernel.
  ;(async () => {
    try {
      for await (let chunk of conn.readable) {
        h.data(chunk)
        while (paused && !closed) await new Promise<void>((r) => (gate = r))
        if (closed) return
      }
      ended("eof")
    } catch (e) {
      ended(`read error: ${e}`)
    }
  })()
  // Writes go through one stream writer, which queues them in order: net.c
  // can emit several guest->remote segments within one vm_step (a TLS
  // handshake burst), and reordered bytes corrupt TLS. writer.close() is
  // the half-close and waits behind the queue, so the FIN lands after the
  // last byte, not mid-flight.
  let writer = conn.writable.getWriter()
  return {
    write: (d) => void writer.write(d).catch((e) => ended(`write error: ${e}`)),
    close: () => {
      closed = true
      conn.close()
      gate?.()
    },
    // Half-close: guest FIN -> FIN on the real socket, reads continue.
    closeWrite: () => void writer.close().catch(() => {}),
    pause: (on) => {
      paused = on
      if (!on) {
        gate?.()
        gate = null
      }
    },
  }
}

export function fluxNetBackend(): NetBackend {
  return {
    async tcpConnect(host, port, h) {
      // Generous dial timeout: the guest's own TCP does the real timing out.
      let conn = await connect(host, port, { timeoutMs: 120000 })
      return wrapConn(conn, `${host}:${port}`, h)
    },

    async tcpListen(host, port, onAccept) {
      let listener = await listen(port, { host })
      ;(async () => {
        try {
          for await (let conn of listener) {
            onAccept((h) => wrapConn(conn, `forward :${port}`, h))
          }
        } catch (e) {
          console.log(`[net] listener :${port} stopped: ${e}`)
        }
      })()
      return { close: () => listener.close() }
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
