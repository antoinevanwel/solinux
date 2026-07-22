// linux cartridge: TinyEMU's riscv64 machine hosted under the generic
// flux:wasm interpreter.
//
// Built standalone (emcc -sSTANDALONE_WASM --no-entry): the module's only
// imports are host_console_write below plus plain WASI syscalls the app stubs
// in JS (fd_write for stray printf/vm_error output, clock_time_get for the
// guest RTC).
//
// The host drives everything through exports:
//   vm_alloc/vm_free            scratch buffers to copy images/bytes into
//   vm_set_file(kind, ptr, len) hand over bios/kernel/initrd (ownership moves)
//   vm_set_drive(ptr, len)      hand over a raw disk image (RAM-backed vda)
//   vm_boot(ram_mb, cmdline...) build the machine and start it
//   vm_step(budget)             interpret up to `budget` cycles; returns the
//                               machine's sleep hint in ms (0 = keep going)
//   vm_console_input(ptr, len)  queue guest console input bytes
//   vm_console_resize(w, h)     schedule a terminal winsize update
// Guest console output arrives through the host_console_write import,
// synchronously during a vm_step/vm_boot call.
//
// Networking: the guest gets a virtio-net eth0 whose frames feed the in-wasm
// NAT gateway (net.c). The host never sees packets - it services net.c's
// narrow socket imports (host_tcp_*/host_udp_*) with real sockets.

#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#include "cutils.h"
#include "iomem.h"
#include "virtio.h"
#include "machine.h"

#include "net.h"

__attribute__((import_module("env"), import_name("host_console_write")))
extern void host_console_write(const char *ptr, int len);

static VirtMachine *vm;
static VirtMachineParams params;

// --- network: guest virtio-net -> in-wasm NAT (net.c) ----------------------

static EthernetDevice *eth;

static void eth_write_packet(EthernetDevice *net, const uint8_t *buf, int len)
{
    (void)net;
    net_input(buf, len);
}

// --- console: guest tty <-> host ------------------------------------------

static uint8_t cons_fifo[4096];
static int cons_windex, cons_rindex, cons_count;
static int term_w = 80, term_h = 24;
static BOOL resize_pending = TRUE;

static void cons_write(void *opaque, const uint8_t *buf, int len)
{
    (void)opaque;
    host_console_write((const char *)buf, len);
}

static int cons_read(void *opaque, uint8_t *buf, int len)
{
    int out_len, l;
    (void)opaque;
    len = min_int(len, cons_count);
    cons_count -= len;
    out_len = 0;
    while (len != 0) {
        l = min_int(len, sizeof(cons_fifo) - cons_rindex);
        memcpy(buf + out_len, cons_fifo + cons_rindex, l);
        len -= l;
        out_len += l;
        cons_rindex += l;
        if (cons_rindex == sizeof(cons_fifo))
            cons_rindex = 0;
    }
    return out_len;
}

__attribute__((export_name("vm_console_input")))
void vm_console_input(const uint8_t *buf, int len)
{
    for (int i = 0; i < len; i++) {
        if (cons_count >= (int)sizeof(cons_fifo))
            break;
        cons_fifo[cons_windex] = buf[i];
        if (++cons_windex == (int)sizeof(cons_fifo))
            cons_windex = 0;
        cons_count++;
    }
}

__attribute__((export_name("vm_console_resize")))
void vm_console_resize(int w, int h)
{
    term_w = w;
    term_h = h;
    resize_pending = TRUE;
}

// --- RAM-backed block device (vda) ----------------------------------------
// The host copies a raw image into wasm memory and hands it over; reads and
// writes hit that buffer directly and complete synchronously (return 0).

typedef struct {
    uint8_t *data;
    int64_t nb_sectors;
} RamDisk;

#define SECTOR_SIZE 512

static int64_t rd_get_sector_count(BlockDevice *bs)
{
    RamDisk *d = bs->opaque;
    return d->nb_sectors;
}

static int rd_read_async(BlockDevice *bs, uint64_t sector_num, uint8_t *buf,
                         int n, BlockDeviceCompletionFunc *cb, void *opaque)
{
    RamDisk *d = bs->opaque;
    (void)cb; (void)opaque;
    if ((int64_t)(sector_num + n) > d->nb_sectors)
        return -1;
    memcpy(buf, d->data + sector_num * SECTOR_SIZE, (size_t)n * SECTOR_SIZE);
    return 0;
}

static int rd_write_async(BlockDevice *bs, uint64_t sector_num,
                          const uint8_t *buf, int n,
                          BlockDeviceCompletionFunc *cb, void *opaque)
{
    RamDisk *d = bs->opaque;
    (void)cb; (void)opaque;
    if ((int64_t)(sector_num + n) > d->nb_sectors)
        return -1;
    memcpy(d->data + sector_num * SECTOR_SIZE, buf, (size_t)n * SECTOR_SIZE);
    return 0;
}

static BlockDevice *ramdisk_init(uint8_t *data, int len)
{
    BlockDevice *bs = mallocz(sizeof(*bs));
    RamDisk *d = mallocz(sizeof(*d));
    d->data = data;
    d->nb_sectors = len / SECTOR_SIZE;
    bs->opaque = d;
    bs->get_sector_count = rd_get_sector_count;
    bs->read_async = rd_read_async;
    bs->write_async = rd_write_async;
    return bs;
}

// --- image staging ----------------------------------------------------------

__attribute__((export_name("vm_alloc")))
void *vm_alloc(int n)
{
    return malloc((size_t)n);
}

__attribute__((export_name("vm_free")))
void vm_free(void *p)
{
    free(p);
}

// kind: 0 = bios, 1 = kernel, 2 = initrd. The buffer must come from vm_alloc
// and is owned by the machine from here on.
__attribute__((export_name("vm_set_file")))
int vm_set_file(int kind, uint8_t *buf, int len)
{
    static const VMFileTypeEnum map[] = { VM_FILE_BIOS, VM_FILE_KERNEL,
                                          VM_FILE_INITRD };
    if (kind < 0 || kind > 2)
        return -1;
    params.files[map[kind]].buf = buf;
    params.files[map[kind]].len = len;
    return 0;
}

__attribute__((export_name("vm_set_drive")))
int vm_set_drive(uint8_t *buf, int len)
{
    if (params.drive_count >= MAX_DRIVE_DEVICE)
        return -1;
    params.tab_drive[params.drive_count].block_dev = ramdisk_init(buf, len);
    params.tab_drive[params.drive_count].device = strdup("virtio");
    params.drive_count++;
    return 0;
}

// --- boot and step ----------------------------------------------------------

__attribute__((export_name("vm_boot")))
int vm_boot(int ram_mb, const char *cmdline, int cmdline_len)
{
    CharacterDevice *cons;

    if (vm)
        return -1;
    params.vmc = &riscv_machine_class;
    params.machine_name = strdup("riscv64");
    params.vmc->virt_machine_set_defaults(&params);
    params.ram_size = (uint64_t)ram_mb << 20;
    params.rtc_real_time = TRUE;

    if (cmdline_len > 0) {
        char *s = malloc(cmdline_len + 1);
        memcpy(s, cmdline, cmdline_len);
        s[cmdline_len] = '\0';
        vm_add_cmdline(&params, s);
        free(s);
    }

    cons = mallocz(sizeof(*cons));
    cons->write_data = cons_write;
    cons->read_data = cons_read;
    params.console = cons;

    // virtio-net eth0 into the NAT gateway (locally administered MAC).
    static const uint8_t MAC[6] = { 0x52, 0x54, 0x00, 0x12, 0x34, 0x56 };
    eth = mallocz(sizeof(*eth));
    memcpy(eth->mac_addr, MAC, 6);
    eth->write_packet = eth_write_packet;
    params.tab_eth[0].net = eth;
    params.tab_eth[0].driver = strdup("user");
    params.eth_count = 1;
    net_init(eth);

    vm = virt_machine_init(&params);
    if (!vm)
        return -1;
    return 0;
}

// Feed pending console input to the guest, then interpret up to `budget`
// cycles in slices. Returns the machine's sleep hint in ms: 0 means there is
// immediate work left (call again soon), >0 means the guest is idle for that
// long (or until input arrives).
#define EXEC_SLICE_CYCLES 200000
#define MAX_SLEEP_TIME 10 /* ms */

__attribute__((export_name("vm_step")))
int vm_step(int budget)
{
    int delay = MAX_SLEEP_TIME;

    if (!vm)
        return -1;

    if (vm->console_dev && virtio_console_can_write_data(vm->console_dev)) {
        uint8_t buf[128];
        int ret, len;
        len = virtio_console_get_write_len(vm->console_dev);
        len = min_int(len, sizeof(buf));
        ret = vm->console->read_data(vm->console->opaque, buf, len);
        if (ret > 0)
            virtio_console_write_data(vm->console_dev, buf, ret);
        if (resize_pending) {
            virtio_console_resize_event(vm->console_dev, term_w, term_h);
            resize_pending = FALSE;
        }
    }

    net_poll();

    while (budget > 0) {
        delay = virt_machine_get_sleep_duration(vm, MAX_SLEEP_TIME);
        if (delay != 0)
            break;
        virt_machine_interp(vm, EXEC_SLICE_CYCLES);
        budget -= EXEC_SLICE_CYCLES;
        // Between slices too: the guest may have freed rx-ring buffers that
        // queued frames or flow-controlled TCP data are waiting on.
        net_poll();
    }
    return delay;
}