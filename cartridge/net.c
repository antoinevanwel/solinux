// net.c: userspace NAT gateway for the guest NIC - a minimal slirp built for
// an async host instead of BSD sockets.
//
// The guest's raw ethernet frames land in net_input (wired to the virtio-net
// EthernetDevice by vm.c). Everything protocol-shaped happens here, in
// compiled code: ARP, IPv4, ICMP echo, checksums, and a guest-side TCP that
// terminates each connection and proxies its payload bytes to the host
// through narrow imports. The host (JS) never parses a packet - it only
// shuttles whole payload buffers between these imports/exports and real
// sockets:
//
//   imports (async operations the host services):
//     host_tcp_connect(id, ip, port)   start a TCP connect for flow `id`
//     host_tcp_send(id, ptr, len)      payload bytes guest -> remote
//     host_tcp_shutdown(id)            guest FIN: half-close the write side,
//                                      keep reading the remote
//     host_tcp_close(id)               drop the stream
//     host_tcp_resume(id)              backpressure release: we drained our
//                                      buffer, host may push data again
//                                      (host must defer re-entry, see below)
//     host_udp_send(id, ip, port, ptr, len)  datagram guest -> remote; the
//                                      host lazily binds a socket per id
//     host_udp_close(id)               drop the socket
//     host_icmp_echo(token, ip, ptr, len)  guest ping: echo `payload` at the
//                                      real host, answer via vm_net_icmp_reply
//
//   exports (host pushes results back in; must NOT be called while a vm_*
//   export is still on the stack - defer to a microtask):
//     vm_net_tcp_event(id, ev)         ev 0 = connected, 1 = closed/refused
//     vm_net_tcp_data(id, ptr, len) -> accepted byte count; when < len the
//                                      host stops pushing until resume
//     vm_net_udp_data(id, ptr, len)    datagram remote -> guest
//     vm_net_icmp_reply(token, ptr, len)  echo reply payload for a pending
//                                      host_icmp_echo (never called on
//                                      timeout: the ping just reads as loss)
//
// Topology (classic slirp addressing so stock guest configs just work):
//   guest 10.0.2.15/24, gateway 10.0.2.2 (us), dns 10.0.2.3 (the host
//   forwards it to a real resolver).
//
// Why this TCP fits in a few hundred lines: the guest <-> gateway link is an
// in-process queue that never loses or reorders a frame, so we need no
// retransmit machinery and no reassembly - only correct sequence numbers,
// the guest's flow control, and setup/teardown. Loss out on the real
// internet is the host kernel's problem inside the backend sockets.

#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <time.h>

#include "cutils.h"
#include "iomem.h"
#include "virtio.h"
#include "net.h"

__attribute__((import_module("env"), import_name("host_tcp_connect")))
extern void host_tcp_connect(int id, uint32_t ip, int port);
__attribute__((import_module("env"), import_name("host_tcp_send")))
extern void host_tcp_send(int id, const uint8_t *buf, int len);
__attribute__((import_module("env"), import_name("host_tcp_shutdown")))
extern void host_tcp_shutdown(int id);
__attribute__((import_module("env"), import_name("host_tcp_close")))
extern void host_tcp_close(int id);
__attribute__((import_module("env"), import_name("host_tcp_resume")))
extern void host_tcp_resume(int id);
__attribute__((import_module("env"), import_name("host_udp_send")))
extern void host_udp_send(int id, uint32_t ip, int port, const uint8_t *buf, int len);
__attribute__((import_module("env"), import_name("host_udp_close")))
extern void host_udp_close(int id);
__attribute__((import_module("env"), import_name("host_icmp_echo")))
extern void host_icmp_echo(int token, uint32_t ip, const uint8_t *buf, int len);

#define GW_IP      0x0a000202u /* 10.0.2.2 */
#define DNS_IP     0x0a000203u /* 10.0.2.3 */
#define MSS        1460        /* guest MTU 1500 - IP 20 - TCP 20 */
#define ADV_WIN    65535       /* receive window we advertise to the guest */
#define RING_SIZE  (64 * 1024) /* per-flow remote->guest buffer */
#define RING_RESUME (RING_SIZE / 2)
#define TCP_MAX    64
#define UDP_MAX    32
#define EQ_MAX     256         /* egress frames queued while the rx ring is full */
#define FRAME_MAX  1514

static const uint8_t GW_MAC[6] = { 0x52, 0x54, 0x00, 0x12, 0x35, 0x02 };

static EthernetDevice *eth_dev;
static uint8_t guest_mac[6];
static BOOL have_guest_mac;
static uint32_t lru_tick;

// --- byte order / checksums -------------------------------------------------

static uint16_t rd16(const uint8_t *p) { return (p[0] << 8) | p[1]; }
static uint32_t rd32(const uint8_t *p)
{
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) | p[3];
}
static void wr16(uint8_t *p, uint32_t v) { p[0] = v >> 8; p[1] = v; }
static void wr32(uint8_t *p, uint32_t v)
{
    p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v;
}

static uint32_t csum_add(uint32_t sum, const uint8_t *p, int len)
{
    while (len > 1) {
        sum += (p[0] << 8) | p[1];
        p += 2;
        len -= 2;
    }
    if (len)
        sum += p[0] << 8;
    return sum;
}

static uint16_t csum_fin(uint32_t sum)
{
    while (sum >> 16)
        sum = (sum & 0xffff) + (sum >> 16);
    return (uint16_t)(~sum & 0xffff);
}

static uint32_t pseudo_sum(uint32_t src, uint32_t dst, int proto, int len)
{
    return (src >> 16) + (src & 0xffff) + (dst >> 16) + (dst & 0xffff) +
           proto + len;
}

/* RFC 793 modular sequence compare. */
static BOOL seq_lt(uint32_t a, uint32_t b) { return (int32_t)(a - b) < 0; }
static BOOL seq_leq(uint32_t a, uint32_t b) { return (int32_t)(a - b) <= 0; }

// --- egress: frames to the guest --------------------------------------------
// Control frames (ARP/ICMP/UDP/TCP acks) queue when the virtio rx ring is
// momentarily full. TCP payload is never queued here - tcp_flow_poll only
// generates a data segment when the ring can take it, so buffered stream data
// stays in the flow ring where flow control governs it.

typedef struct {
    uint8_t *data;
    int len;
} QFrame;
static QFrame eq[EQ_MAX];
static int eq_head, eq_count;

static void emit_frame(const uint8_t *buf, int len)
{
    if (eq_count == 0 && eth_dev->device_can_write_packet(eth_dev)) {
        eth_dev->device_write_packet(eth_dev, buf, len);
        return;
    }
    if (eq_count >= EQ_MAX)
        return; /* drop: acks/datagrams are recoverable */
    QFrame *q = &eq[(eq_head + eq_count) % EQ_MAX];
    q->data = malloc(len);
    memcpy(q->data, buf, len);
    q->len = len;
    eq_count++;
}

static void flush_queue(void)
{
    while (eq_count > 0 && eth_dev->device_can_write_packet(eth_dev)) {
        QFrame *q = &eq[eq_head];
        eth_dev->device_write_packet(eth_dev, q->data, q->len);
        free(q->data);
        eq_head = (eq_head + 1) % EQ_MAX;
        eq_count--;
    }
}

static uint16_t ip_id;

static void send_ip(uint32_t src, uint32_t dst, int proto,
                    const uint8_t *payload, int len)
{
    uint8_t f[FRAME_MAX];
    if (!have_guest_mac || 34 + len > FRAME_MAX)
        return;
    memcpy(f, guest_mac, 6);
    memcpy(f + 6, GW_MAC, 6);
    wr16(f + 12, 0x0800);
    uint8_t *ip = f + 14;
    ip[0] = 0x45;
    ip[1] = 0;
    wr16(ip + 2, 20 + len);
    wr16(ip + 4, ip_id++);
    wr16(ip + 6, 0x4000); /* don't fragment */
    ip[8] = 64;           /* ttl */
    ip[9] = proto;
    wr16(ip + 10, 0);
    wr32(ip + 12, src);
    wr32(ip + 16, dst);
    wr16(ip + 10, csum_fin(csum_add(0, ip, 20)));
    memcpy(ip + 20, payload, len);
    emit_frame(f, 34 + len);
}

// --- ARP: we answer for the gateway and the DNS address ---------------------

static void arp_input(const uint8_t *f, int len)
{
    uint8_t r[42];
    if (len < 42 || rd16(f + 20) != 1) /* requests only */
        return;
    uint32_t tip = rd32(f + 38);
    if (tip != GW_IP && tip != DNS_IP)
        return;
    memcpy(r, f + 6, 6);      /* eth dst = requester */
    memcpy(r + 6, GW_MAC, 6); /* eth src */
    wr16(r + 12, 0x0806);
    wr16(r + 14, 1);      /* hw = ethernet */
    wr16(r + 16, 0x0800); /* proto = ipv4 */
    r[18] = 6;
    r[19] = 4;
    wr16(r + 20, 2); /* reply */
    memcpy(r + 22, GW_MAC, 6);
    wr32(r + 28, tip);
    memcpy(r + 32, f + 22, 6); /* target = requester */
    memcpy(r + 38, f + 28, 4);
    emit_frame(r, 42);
}

// --- ICMP -------------------------------------------------------------------
// Echo to the gateway/dns addresses is answered right here; echo to a real
// host is proxied through host_icmp_echo (the host's unprivileged ping) and
// forged back with the guest's original id/seq when the reply lands. A
// timeout never answers, so the guest just sees packet loss. Everything
// non-echo is dropped.

typedef struct {
    BOOL used;
    uint32_t gip, dst;
    uint16_t id, seq;
} PingSlot;
#define PING_MAX 16
static PingSlot pings[PING_MAX];
static int ping_next;

static void icmp_input(const uint8_t *ip, int ihl, int tot,
                       uint32_t src, uint32_t dst)
{
    const uint8_t *ic = ip + ihl;
    int len = tot - ihl;
    uint8_t r[FRAME_MAX];
    if (len < 8 || ic[0] != 8 /* echo request */)
        return;
    if (dst != GW_IP && dst != DNS_IP) {
        /* Proxy to the real host; the slot ring tolerates lost replies. */
        int slot = ping_next;
        ping_next = (ping_next + 1) % PING_MAX;
        pings[slot] = (PingSlot){ .used = TRUE, .gip = src, .dst = dst,
                                  .id = rd16(ic + 4), .seq = rd16(ic + 6) };
        host_icmp_echo(slot, dst, ic + 8, len - 8);
        return;
    }
    if (34 + len > FRAME_MAX)
        return;
    memcpy(r, ic, len);
    r[0] = 0; /* echo reply */
    r[2] = 0;
    r[3] = 0;
    uint16_t c = csum_fin(csum_add(0, r, len));
    r[2] = c >> 8;
    r[3] = c;
    send_ip(dst, src, 1, r, len);
}

__attribute__((export_name("vm_net_icmp_reply")))
void vm_net_icmp_reply(int token, const uint8_t *buf, int len)
{
    if (token < 0 || token >= PING_MAX || !pings[token].used)
        return;
    PingSlot *p = &pings[token];
    p->used = FALSE;
    uint8_t r[FRAME_MAX];
    if (8 + len > FRAME_MAX - 34)
        return;
    r[0] = 0; /* echo reply */
    r[1] = 0;
    r[2] = 0;
    r[3] = 0;
    wr16(r + 4, p->id);
    wr16(r + 6, p->seq);
    memcpy(r + 8, buf, len);
    uint16_t c = csum_fin(csum_add(0, r, 8 + len));
    r[2] = c >> 8;
    r[3] = c;
    send_ip(p->dst, p->gip, 1, r, 8 + len);
}

// --- UDP: one host socket per (guest port, dest) flow -----------------------
// Replies are forged from the address the guest addressed (face), which also
// makes the DNS intercept transparent: the guest talks to 10.0.2.3, the host
// really talks to a resolver, and the answer appears to come from 10.0.2.3.

typedef struct {
    BOOL used;
    uint32_t gip, face_ip;
    uint16_t gport, face_port;
    uint32_t stamp;
} UdpFlow;
static UdpFlow udp_flows[UDP_MAX];

static void udp_input(const uint8_t *ip, int ihl, int tot,
                      uint32_t src, uint32_t dst)
{
    const uint8_t *u = ip + ihl;
    int ulen = tot - ihl;
    if (ulen < 8)
        return;
    uint16_t sport = rd16(u), dport = rd16(u + 2);
    int plen = rd16(u + 4) - 8;
    if (plen < 0 || plen > ulen - 8)
        return;
    if (dst == GW_IP) /* no UDP services on the gateway; never leak to host */
        return;

    int slot = -1, free_slot = -1, evict = -1;
    uint32_t oldest = 0xffffffffu;
    for (int i = 0; i < UDP_MAX; i++) {
        UdpFlow *fl = &udp_flows[i];
        if (fl->used) {
            if (fl->gip == src && fl->gport == sport &&
                fl->face_ip == dst && fl->face_port == dport) {
                slot = i;
                break;
            }
            if (fl->stamp < oldest) {
                oldest = fl->stamp;
                evict = i;
            }
        } else if (free_slot < 0) {
            free_slot = i;
        }
    }
    if (slot < 0) {
        slot = free_slot >= 0 ? free_slot : evict;
        if (udp_flows[slot].used)
            host_udp_close(slot);
        udp_flows[slot] = (UdpFlow){ .used = TRUE, .gip = src,
                                     .face_ip = dst, .gport = sport,
                                     .face_port = dport };
    }
    udp_flows[slot].stamp = ++lru_tick;
    host_udp_send(slot, dst, dport, u + 8, plen);
}

/* Skip a (possibly compressed) DNS name; returns the offset after it. */
static int dns_skip_name(const uint8_t *p, int len, int off)
{
    while (off < len) {
        int c = p[off];
        if (c == 0)
            return off + 1;
        if ((c & 0xc0) == 0xc0)
            return off + 2;
        off += 1 + c;
    }
    return -1;
}

/* Remove AAAA answers in place, returns the new length. The guest kernel has
   no IPv6 and busybox wget aborts on the first v6 address instead of falling
   back to v4, so v6 answers only ever break things. (Compression pointers in
   later records still resolve: they overwhelmingly target the question name,
   which never moves.) */
static int dns_strip_aaaa(uint8_t *p, int len)
{
    if (len < 12)
        return len;
    int qd = rd16(p + 4), an = rd16(p + 6);
    int off = 12;
    for (int i = 0; i < qd; i++) {
        off = dns_skip_name(p, len, off);
        if (off < 0 || off + 4 > len)
            return len;
        off += 4;
    }
    int kept = an;
    for (int i = 0; i < an; i++) {
        int start = off;
        off = dns_skip_name(p, len, off);
        if (off < 0 || off + 10 > len)
            return len;
        int type = rd16(p + off);
        int rdlen = rd16(p + off + 8);
        int end = off + 10 + rdlen;
        if (end > len)
            return len;
        if (type == 28) { /* AAAA */
            memmove(p + start, p + end, len - end);
            len -= end - start;
            off = start;
            kept--;
        } else {
            off = end;
        }
    }
    wr16(p + 6, kept);
    return len;
}

__attribute__((export_name("vm_net_udp_data")))
void vm_net_udp_data(int id, const uint8_t *buf, int len)
{
    if (id < 0 || id >= UDP_MAX || !udp_flows[id].used)
        return;
    UdpFlow *fl = &udp_flows[id];
    uint8_t u[FRAME_MAX];
    if (len > FRAME_MAX - 42) /* no IP fragmentation: drop oversized */
        return;
    memcpy(u + 8, buf, len);
    if (fl->face_ip == DNS_IP && fl->face_port == 53)
        len = dns_strip_aaaa(u + 8, len);
    wr16(u, fl->face_port);
    wr16(u + 2, fl->gport);
    wr16(u + 4, 8 + len);
    wr16(u + 6, 0);
    uint16_t c = csum_fin(csum_add(pseudo_sum(fl->face_ip, fl->gip, 17, 8 + len),
                                   u, 8 + len));
    wr16(u + 6, c ? c : 0xffff);
    send_ip(fl->face_ip, fl->gip, 17, u, 8 + len);
}

// --- TCP: terminate the guest side, proxy payload to the host ---------------

/* T_CONNECTING: guest dialed out, host is connecting the real socket.
   T_OPENING: inbound (port forward) - we sent the guest a SYN and wait for
   its SYN,ACK; host bytes already buffer in the ring meanwhile. */
enum { T_FREE = 0, T_CONNECTING, T_ESTABLISHED, T_OPENING };

#define GUEST_IP   0x0a00020fu /* 10.0.2.15: where forwarded connections go */
#define FWD_PORT0  40000       /* source ports the gateway dials the guest from */
#define FWD_PORTS  20000

typedef struct {
    int state;
    BOOL local; /* served by the gateway itself; no host socket behind it */
    uint32_t gip, rip;
    uint16_t gport, rport;
    uint32_t rcv_next; /* next guest seq expected (what we ack) */
    uint32_t snd_next; /* next seq we hand the guest */
    uint32_t snd_una;  /* oldest of ours not yet acked by the guest */
    uint32_t gwin;     /* guest's advertised window */
    uint8_t *ring;     /* remote->guest bytes awaiting window/ring space */
    int rhead, rlen;
    BOOL paused;        /* we returned a short count; owe host a resume */
    BOOL need_ack;      /* owe the guest a bare ack */
    BOOL fin_rcvd;      /* guest FIN consumed and acked */
    BOOL remote_closed; /* backend EOF/error: drain ring then FIN */
    BOOL fin_sent;
    BOOL fin_acked;
    uint32_t fin_seq;
    uint32_t stamp;
} TcpFlow;
static TcpFlow tcp_flows[TCP_MAX];
static uint32_t isn = 0x1000; /* lossless link: only self-consistency matters */

static void tcp_emit(TcpFlow *t, int flags, const uint8_t *payload, int len)
{
    uint8_t s[FRAME_MAX];
    int opt = (flags & 0x02) ? 4 : 0; /* MSS option on SYN */
    int hl = 20 + opt;
    wr16(s, t->rport);
    wr16(s + 2, t->gport);
    wr32(s + 4, t->snd_next);
    wr32(s + 8, t->rcv_next);
    s[12] = (hl / 4) << 4;
    s[13] = flags;
    wr16(s + 14, ADV_WIN);
    wr16(s + 16, 0);
    wr16(s + 18, 0);
    if (opt) {
        s[20] = 2;
        s[21] = 4;
        wr16(s + 22, MSS);
    }
    if (len)
        memcpy(s + hl, payload, len);
    wr16(s + 16, csum_fin(csum_add(pseudo_sum(t->rip, t->gip, 6, hl + len),
                                   s, hl + len)));
    send_ip(t->rip, t->gip, 6, s, hl + len);
}

static void tcp_free(TcpFlow *t, BOOL rst, BOOL tell_host)
{
    if (t->state == T_FREE)
        return;
    if (rst)
        tcp_emit(t, 0x14, NULL, 0); /* RST,ACK */
    if (tell_host && !t->local)
        host_tcp_close((int)(t - tcp_flows));
    free(t->ring);
    memset(t, 0, sizeof(*t));
}

static int ring_put(TcpFlow *t, const uint8_t *buf, int len)
{
    int space = RING_SIZE - t->rlen;
    int n = len < space ? len : space;
    int tail = (t->rhead + t->rlen) % RING_SIZE;
    int first = RING_SIZE - tail;
    if (first > n)
        first = n;
    memcpy(t->ring + tail, buf, first);
    if (n > first)
        memcpy(t->ring, buf + first, n - first);
    t->rlen += n;
    return n;
}

static void ring_get(TcpFlow *t, uint8_t *dst, int n)
{
    int first = RING_SIZE - t->rhead;
    if (first > n)
        first = n;
    memcpy(dst, t->ring + t->rhead, first);
    if (n > first)
        memcpy(dst + first, t->ring, n - first);
    t->rhead = (t->rhead + n) % RING_SIZE;
    t->rlen -= n;
}

// Per-flow output pass: move ring bytes into data segments as far as the
// guest's window and the virtio rx ring allow, then owed FIN/ACK, then
// backpressure release and teardown when both directions are done.
static void tcp_flow_poll(TcpFlow *t)
{
    int id = (int)(t - tcp_flows);
    if (t->state != T_ESTABLISHED)
        return;

    while (t->rlen > 0 && eq_count == 0 &&
           eth_dev->device_can_write_packet(eth_dev)) {
        uint32_t inflight = t->snd_next - t->snd_una;
        int room = t->gwin > inflight ? (int)(t->gwin - inflight) : 0;
        int n = t->rlen < MSS ? t->rlen : MSS;
        if (n > room)
            n = room;
        if (n <= 0)
            break;
        uint8_t tmp[MSS];
        ring_get(t, tmp, n);
        tcp_emit(t, 0x18, tmp, n); /* PSH,ACK */
        t->snd_next += n;
        t->need_ack = FALSE;
    }

    if (t->remote_closed && t->rlen == 0 && !t->fin_sent) {
        t->fin_seq = t->snd_next;
        tcp_emit(t, 0x11, NULL, 0); /* FIN,ACK */
        t->snd_next++;
        t->fin_sent = TRUE;
        t->need_ack = FALSE;
    }

    if (t->need_ack) {
        tcp_emit(t, 0x10, NULL, 0);
        t->need_ack = FALSE;
    }

    if (t->paused && t->rlen <= RING_RESUME) {
        t->paused = FALSE;
        host_tcp_resume(id);
    }

    if (t->fin_sent && t->fin_acked && t->fin_rcvd)
        tcp_free(t, FALSE, TRUE);
}

static void tcp_input(const uint8_t *ip, int ihl, int tot,
                      uint32_t src, uint32_t dst)
{
    const uint8_t *s = ip + ihl;
    int slen = tot - ihl;
    if (slen < 20)
        return;
    uint16_t sport = rd16(s), dport = rd16(s + 2);
    uint32_t seq = rd32(s + 4), ack = rd32(s + 8);
    int doff = (s[12] >> 4) * 4;
    int flags = s[13];
    uint32_t win = rd16(s + 14);
    if (doff < 20 || doff > slen)
        return;
    const uint8_t *pay = s + doff;
    int plen = slen - doff;

    TcpFlow *t = NULL;
    for (int i = 0; i < TCP_MAX; i++) {
        TcpFlow *c = &tcp_flows[i];
        if (c->state != T_FREE && c->gip == src && c->gport == sport &&
            c->rip == dst && c->rport == dport) {
            t = c;
            break;
        }
    }

    if (flags & 0x04) { /* guest RST */
        if (t)
            tcp_free(t, FALSE, TRUE);
        return;
    }

    if ((flags & 0x02) && !(flags & 0x10)) { /* initial SYN */
        BOOL to_gw = (dst == GW_IP || dst == DNS_IP);
        if (to_gw && dport != 37) {
            /* No such service on the gateway; refuse instead of leaking the
               connect onto the host's real network. */
            TcpFlow tmp = { .gip = src, .rip = dst, .gport = sport,
                            .rport = dport, .snd_next = 0,
                            .rcv_next = seq + 1 };
            tcp_emit(&tmp, 0x14, NULL, 0); /* RST,ACK */
            return;
        }
        if (t) {
            if (t->state == T_CONNECTING)
                return; /* SYN retransmit while we dial: ignore */
            tcp_free(t, FALSE, TRUE); /* new incarnation of the tuple */
            t = NULL;
        }
        int slot = -1, evict = -1;
        uint32_t oldest = 0xffffffffu;
        for (int i = 0; i < TCP_MAX; i++) {
            if (tcp_flows[i].state == T_FREE) {
                slot = i;
                break;
            }
            if (tcp_flows[i].stamp < oldest) {
                oldest = tcp_flows[i].stamp;
                evict = i;
            }
        }
        if (slot < 0) {
            tcp_free(&tcp_flows[evict], TRUE, TRUE);
            slot = evict;
        }
        t = &tcp_flows[slot];
        *t = (TcpFlow){ .state = T_CONNECTING, .gip = src, .rip = dst,
                        .gport = sport, .rport = dport,
                        .rcv_next = seq + 1, /* consume the SYN */
                        .snd_next = isn, .snd_una = isn, .gwin = win,
                        .ring = malloc(RING_SIZE), .stamp = ++lru_tick };
        isn += 0x3941;
        if (to_gw) {
            /* RFC 868 TIME on 10.0.2.2:37, served by the gateway itself so
               the guest (no RTC in this machine) can set its clock with
               `rdate 10.0.2.2` - TLS cert validation needs a sane date.
               Handshake locally, hand over the 4 time bytes, close. */
            t->local = TRUE;
            t->state = T_ESTABLISHED;
            tcp_emit(t, 0x12, NULL, 0); /* SYN,ACK */
            t->snd_next++;
            t->snd_una = t->snd_next;
            uint8_t tb[4];
            wr32(tb, (uint32_t)(time(NULL) + 2208988800u)); /* 1900 epoch */
            ring_put(t, tb, 4);
            t->remote_closed = TRUE; /* drain, FIN */
            return;
        }
        host_tcp_connect(slot, dst, dport);
        return;
    }

    if (!t)
        return; /* stray segment for an unknown flow */
    t->stamp = ++lru_tick;
    t->gwin = win;

    if (t->state == T_OPENING) {
        /* Inbound handshake: only the guest's SYN,ACK for our SYN moves it.
           (A refusal arrives as RST and was handled above.) */
        if ((flags & 0x12) != 0x12 || ack != t->snd_next)
            return;
        t->rcv_next = seq + 1; /* consume the guest's SYN */
        t->snd_una = ack;
        t->state = T_ESTABLISHED;
        t->need_ack = TRUE; /* completes the handshake; polled below */
        tcp_flow_poll(t);
        return;
    }
    if ((flags & 0x02) && t->state == T_ESTABLISHED) {
        t->need_ack = TRUE; /* duplicate SYN,ACK: our ACK was lost, re-ack */
        tcp_flow_poll(t);
        return;
    }

    if (flags & 0x10) {
        if (seq_lt(t->snd_una, ack) && seq_leq(ack, t->snd_next))
            t->snd_una = ack;
        if (t->fin_sent && !t->fin_acked && seq_leq(t->fin_seq + 1, ack))
            t->fin_acked = TRUE;
    }

    if (plen > 0) {
        if (seq == t->rcv_next) {
            t->rcv_next += plen;
            if (!t->remote_closed && t->state == T_ESTABLISHED && !t->local)
                host_tcp_send((int)(t - tcp_flows), pay, plen);
            t->need_ack = TRUE;
        } else if (seq_lt(seq, t->rcv_next)) {
            t->need_ack = TRUE; /* duplicate we already acked: re-ack */
        }
        /* ahead of rcv_next is impossible on the lossless link: drop */
    }

    if (flags & 0x01) { /* guest FIN */
        uint32_t fseq = seq + plen;
        if (fseq == t->rcv_next && !t->fin_rcvd) {
            t->rcv_next++; /* the FIN itself */
            t->fin_rcvd = TRUE;
            t->need_ack = TRUE;
            /* Propagate the guest's EOF: half-close the real socket's write
               side; its read side keeps streaming the response. */
            if (!t->local && !t->remote_closed)
                host_tcp_shutdown((int)(t - tcp_flows));
        } else if (seq_lt(fseq, t->rcv_next)) {
            t->need_ack = TRUE;
        }
    }

    tcp_flow_poll(t);
}

__attribute__((export_name("vm_net_tcp_event")))
void vm_net_tcp_event(int id, int event)
{
    if (id < 0 || id >= TCP_MAX)
        return;
    TcpFlow *t = &tcp_flows[id];
    if (t->state == T_FREE)
        return;
    if (event == 0) { /* connected */
        if (t->state != T_CONNECTING)
            return;
        t->state = T_ESTABLISHED;
        tcp_emit(t, 0x12, NULL, 0); /* SYN,ACK */
        t->snd_next++;              /* our SYN consumed one seq */
        t->snd_una = t->snd_next;
        return;
    }
    /* closed or refused */
    if (t->state == T_CONNECTING) {
        tcp_emit(t, 0x14, NULL, 0); /* RST,ACK: connection refused */
        tcp_free(t, FALSE, FALSE);  /* host side is already gone */
        return;
    }
    t->remote_closed = TRUE;
    tcp_flow_poll(t);
}

__attribute__((export_name("vm_net_tcp_data")))
int vm_net_tcp_data(int id, const uint8_t *buf, int len)
{
    if (id < 0 || id >= TCP_MAX)
        return len;
    TcpFlow *t = &tcp_flows[id];
    if (t->state != T_ESTABLISHED && t->state != T_OPENING)
        return len; /* stale push for a dead flow: discard */
    int n = ring_put(t, buf, len);
    if (n < len)
        t->paused = TRUE;
    tcp_flow_poll(t);
    return n;
}

/* Port forwarding: the host accepted a connection and wants it delivered to
   the guest's `port`. Opens a flow from 10.0.2.2:<ephemeral> to
   10.0.2.15:<port> by sending the guest a SYN. Returns the flow id the host
   then drives exactly like an outbound one (vm_net_tcp_data / _event, and
   the host_tcp_* imports back), or -1 when the guest NIC is not up yet.
   A closed guest port answers RST, which reaches the host as host_tcp_close. */
__attribute__((export_name("vm_net_tcp_open")))
int vm_net_tcp_open(int port)
{
    static uint32_t next_port;
    if (!eth_dev || !have_guest_mac || port <= 0 || port > 65535)
        return -1;

    /* A source port no live flow to this guest port is using. */
    uint16_t sport = 0;
    for (int tries = 0; tries < FWD_PORTS && !sport; tries++) {
        uint16_t p = FWD_PORT0 + next_port++ % FWD_PORTS;
        BOOL used = FALSE;
        for (int i = 0; i < TCP_MAX && !used; i++)
            used = tcp_flows[i].state != T_FREE && tcp_flows[i].rip == GW_IP &&
                   tcp_flows[i].rport == p && tcp_flows[i].gport == port;
        if (!used)
            sport = p;
    }
    if (!sport)
        return -1;

    int slot = -1, evict = -1;
    uint32_t oldest = 0xffffffffu;
    for (int i = 0; i < TCP_MAX; i++) {
        if (tcp_flows[i].state == T_FREE) {
            slot = i;
            break;
        }
        if (tcp_flows[i].stamp < oldest) {
            oldest = tcp_flows[i].stamp;
            evict = i;
        }
    }
    if (slot < 0) {
        tcp_free(&tcp_flows[evict], TRUE, TRUE);
        slot = evict;
    }
    TcpFlow *t = &tcp_flows[slot];
    *t = (TcpFlow){ .state = T_OPENING, .gip = GUEST_IP, .rip = GW_IP,
                    .gport = port, .rport = sport,
                    .snd_next = isn, .snd_una = isn, .gwin = 0,
                    .ring = malloc(RING_SIZE), .stamp = ++lru_tick };
    isn += 0x3941;
    tcp_emit(t, 0x02, NULL, 0); /* SYN (rcv_next 0 is ignored without ACK) */
    t->snd_next++;              /* our SYN consumes one seq */
    return slot;
}

// --- entry points from vm.c -------------------------------------------------

void net_input(const uint8_t *frame, int len)
{
    if (len < 14)
        return;
    if (!have_guest_mac) {
        memcpy(guest_mac, frame + 6, 6);
        have_guest_mac = TRUE;
    }
    int et = rd16(frame + 12);
    if (et == 0x0806) {
        arp_input(frame, len);
        return;
    }
    if (et != 0x0800) /* IPv6 etc: drop */
        return;
    const uint8_t *ip = frame + 14;
    int iplen = len - 14;
    if (iplen < 20 || (ip[0] >> 4) != 4)
        return;
    int ihl = (ip[0] & 15) * 4;
    int tot = rd16(ip + 2);
    if (ihl < 20 || tot < ihl || tot > iplen)
        return;
    if (rd16(ip + 6) & 0x3fff) /* fragments: drop */
        return;
    uint32_t src = rd32(ip + 12), dst = rd32(ip + 16);
    switch (ip[9]) {
    case 1:
        icmp_input(ip, ihl, tot, src, dst);
        break;
    case 6:
        tcp_input(ip, ihl, tot, src, dst);
        break;
    case 17:
        udp_input(ip, ihl, tot, src, dst);
        break;
    }
}

void net_poll(void)
{
    if (!eth_dev)
        return;
    flush_queue();
    for (int i = 0; i < TCP_MAX; i++)
        if (tcp_flows[i].state == T_ESTABLISHED)
            tcp_flow_poll(&tcp_flows[i]);
}

void net_init(EthernetDevice *eth)
{
    eth_dev = eth;
}
