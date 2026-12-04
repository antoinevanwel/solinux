# Build the TinyEMU riscv64 wasm cartridge for hosting under the GENERIC
# flux:wasm interpreter (no emscripten runtime on the host side).
# Requires emcc on PATH: export PATH="/usr/lib/emscripten:$PATH"
#
# Upstream TinyEMU and Bellard's known-good riscv64 boot images are fetched +
# checksum-verified into build/ (gitignored) rather than vendored, so the repo
# holds only vm.c + this Makefile.
#
# The module must be self-contained: its only imports are host_console_write
# plus plain WASI syscalls the app stubs in JS. Hence:
# -sSTANDALONE_WASM=1     : heap growth via memory.grow inside the module,
#                           libc lowered to WASI imports, no JS glue.
# --no-entry              : reactor, not a command; the host calls vm_*.
# -sSUPPORT_LONGJMP=0     : TinyEMU uses no setjmp/longjmp.
# -sALLOW_MEMORY_GROWTH=1 : guest RAM (128MB+) is malloc'd at vm_boot.
#
# EMSCRIPTEN + MAX_XLEN=64 + CONFIG_RISCV_MAX_XLEN=64 selects the single-CPU
# riscv64 build (see riscv_cpu.c's dispatcher); network, SDL, x86 and the
# fs_net HTTP layers are simply not compiled.

EMCC ?= emcc

TEMU_VERSION := 2019-12-21
TEMU_SHA256  := be8351f2121819b3172fcedce5cb1826fa12c87da1b7ed98f269d3e802a05555
TEMU_URL     := https://bellard.org/tinyemu/tinyemu-$(TEMU_VERSION).tar.gz

DISK_VERSION := 2018-09-23
DISK_SHA256  := 808ecc1b32efdd76103172129b77b46002a616dff2270664207c291e4fde9e14
DISK_URL     := https://bellard.org/tinyemu/diskimage-linux-riscv-$(DISK_VERSION).tar.gz

ALPINE_VERSION := 3.24.4
ALPINE_BRANCH  := v3.24
ALPINE_SHA256  := 010683db6c73b3ad1c334fc8f93f64ae748ef67ae6d69e964929aeaf8517bff3
ALPINE_URL     := https://dl-cdn.alpinelinux.org/alpine/$(ALPINE_BRANCH)/releases/riscv64/alpine-minirootfs-$(ALPINE_VERSION)-riscv64.tar.gz
ALPINE_IMG_MB  := 32

BUILD    := build
ASSETS   := ../assets
TEMU_SRC := $(BUILD)/tinyemu-$(TEMU_VERSION)
DISK_DIR := $(BUILD)/diskimage-linux-riscv-$(DISK_VERSION)

# TinyEMU objects: riscv64 machine + virtio console/block, no net/SDL/x86.
TEMU_SRCS := riscv_machine.c machine.c softfp.c virtio.c pci.c fs.c \
             iomem.c cutils.c json.c simplefb.c

EMFLAGS := -O2 \
	-fno-strict-aliasing \
	-D_FILE_OFFSET_BITS=64 -D_LARGEFILE_SOURCE \
	-DEMSCRIPTEN -DMAX_XLEN=64 -DCONFIG_RISCV_MAX_XLEN=64 \
	-sSTANDALONE_WASM=1 \
	--no-entry \
	-sSUPPORT_LONGJMP=0 \
	-sALLOW_MEMORY_GROWTH=1 \
	-I $(TEMU_SRC)

.PHONY: all clean distclean images alpine sources notices

all: $(ASSETS)/vm.wasm images alpine

# Fetch + verify + extract upstream TinyEMU. riscv_cpu.c is the sentinel.
$(TEMU_SRC)/riscv_cpu.c:
	@mkdir -p $(BUILD)
	@echo "fetching TinyEMU $(TEMU_VERSION)..."
	@curl -fsSL -o $(BUILD)/temu.tar.gz $(TEMU_URL)
	@echo "$(TEMU_SHA256)  $(BUILD)/temu.tar.gz" | sha256sum -c -
	@tar xzf $(BUILD)/temu.tar.gz -C $(BUILD)
	@touch $(TEMU_SRC)/riscv_cpu.c

# Fetch + verify + extract the riscv64 bios/kernel/rootfs images.
$(DISK_DIR)/bbl64.bin:
	@mkdir -p $(BUILD)
	@echo "fetching riscv disk images $(DISK_VERSION)..."
	@curl -fsSL -o $(BUILD)/disk.tar.gz $(DISK_URL)
	@echo "$(DISK_SHA256)  $(BUILD)/disk.tar.gz" | sha256sum -c -
	@tar xzf $(BUILD)/disk.tar.gz -C $(BUILD)
	@touch $(DISK_DIR)/bbl64.bin

# Copy the boot images the app ships next to the wasm. Only what the app
# actually loads goes to assets/ (everything there ships with the app);
# root-riscv64.bin, the unused buildroot rootfs, stays in build/.
images: $(DISK_DIR)/bbl64.bin
	@mkdir -p $(ASSETS)
	@cp -u $(DISK_DIR)/bbl64.bin $(DISK_DIR)/kernel-riscv64.bin $(ASSETS)/

# Fetch + verify the Alpine riscv64 minirootfs (a plain container rootfs:
# busybox + apk, no kernel, no openrc, empty /dev).
$(BUILD)/alpine-minirootfs.tar.gz:
	@mkdir -p $(BUILD)
	@echo "fetching Alpine minirootfs $(ALPINE_VERSION)..."
	@curl -fsSL -o $@ $(ALPINE_URL)
	@echo "$(ALPINE_SHA256)  $@" | sha256sum -c -

# Pack the minirootfs + our busybox-init overlay (alpine/) into an ext2 image
# the 4.15 guest kernel mounts as /dev/vda. fakeroot makes tar's uid/gid and
# device-bit metadata stick for mke2fs -d without needing real root; devtmpfs
# is kernel-mounted so the image ships an empty /dev.
alpine: $(ASSETS)/root-alpine.bin

$(ASSETS)/root-alpine.bin: $(BUILD)/alpine-minirootfs.tar.gz \
		alpine/etc/inittab alpine/etc/init.d/rcS alpine/etc/hostname \
		alpine/etc/profile.d/logo.sh alpine/etc/profile.d/term.sh Makefile
	@mkdir -p $(ASSETS)
	@rm -rf $(BUILD)/alpine-root
	@mkdir -p $(BUILD)/alpine-root
	fakeroot sh -ec ' \
		tar xzf $(BUILD)/alpine-minirootfs.tar.gz -C $(BUILD)/alpine-root; \
		cp -r alpine/. $(BUILD)/alpine-root/; \
		chmod 755 $(BUILD)/alpine-root/etc/init.d/rcS; \
		mke2fs -q -t ext2 -F -d $(BUILD)/alpine-root $@ $(ALPINE_IMG_MB)m'
	@echo "built $@"

$(ASSETS)/vm.wasm: vm.c net.c net.h $(TEMU_SRC)/riscv_cpu.c
	@command -v $(EMCC) >/dev/null 2>&1 || { echo 'error: emcc not on PATH (export PATH="/usr/lib/emscripten:$$PATH")'; exit 1; }
	@mkdir -p $(ASSETS)
	$(EMCC) $(EMFLAGS) vm.c net.c \
		$(addprefix $(TEMU_SRC)/, $(TEMU_SRCS)) \
		$(TEMU_SRC)/riscv_cpu.c \
		-o $(ASSETS)/vm.wasm
	@echo "built $(ASSETS)/vm.wasm"

# License texts and the corresponding source of every third-party binary in
# assets/ (see legal.sh). The notices are committed; the sources are
# published next to each release.
LEGAL_ENV := TEMU_VERSION=$(TEMU_VERSION) DISK_VERSION=$(DISK_VERSION) \
	ALPINE_VERSION=$(ALPINE_VERSION) ALPINE_BRANCH=$(ALPINE_BRANCH) EMCC=$(EMCC)
LEGAL_DEPS := legal.sh $(TEMU_SRC)/riscv_cpu.c $(DISK_DIR)/bbl64.bin \
	$(BUILD)/alpine-minirootfs.tar.gz

sources: $(LEGAL_DEPS)
	$(LEGAL_ENV) ./legal.sh sources ../dist/sources

notices: ../THIRD-PARTY-NOTICES.txt

../THIRD-PARTY-NOTICES.txt: $(LEGAL_DEPS) ../assets/fonts/LICENSE
	$(LEGAL_ENV) ./legal.sh notices $@

clean:
	rm -f $(ASSETS)/vm.wasm $(ASSETS)/bbl64.bin $(ASSETS)/kernel-riscv64.bin \
	      $(ASSETS)/root-alpine.bin

distclean: clean
	rm -rf $(BUILD)