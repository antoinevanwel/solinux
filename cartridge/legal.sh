#!/usr/bin/env bash
# Source code and license notices for the third-party binaries in assets/.
#
#   legal.sh sources <dir>   the corresponding source of every binary: what
#                            GPLv2 asks to accompany a copy of the kernel,
#                            BusyBox and the rest of the Alpine image
#   legal.sh notices <file>  the license texts and notices for all of them
#
# Everything is downloaded once into build/legal/ and pinned: the kernel and
# the boot loader by the git commits Bellard built them from (his
# patches/readme.txt), each Alpine package by the aports commit recorded in
# the image's package database, and each upstream tarball by the sha512 in
# its APKBUILD. Run from cartridge/ (the Makefile does).
set -euo pipefail

TEMU_VERSION=${TEMU_VERSION:?}
DISK_VERSION=${DISK_VERSION:?}
ALPINE_VERSION=${ALPINE_VERSION:?}
ALPINE_BRANCH=${ALPINE_BRANCH:?}

BUILD=build
CACHE=$BUILD/legal
DISK_DIR=$BUILD/diskimage-linux-riscv-$DISK_VERSION
TEMU_TGZ=$BUILD/temu.tar.gz
ALPINE_TGZ=$BUILD/alpine-minirootfs.tar.gz

# The commits Bellard's kernel-riscv64.bin and bbl64.bin were built from.
LINUX_COMMIT=$(sed -n 's/^riscv-linux *//p' "$DISK_DIR/patches/readme.txt")
PK_COMMIT=$(sed -n 's/^riscv-pk *//p' "$DISK_DIR/patches/readme.txt")
LINUX_TGZ=$CACHE/riscv-linux-$LINUX_COMMIT.tar.gz
PK_TGZ=$CACHE/riscv-pk-$PK_COMMIT.tar.gz

# Alpine's GitHub mirror: gitlab.alpinelinux.org answers cloud CI runners
# with HTTP 418.
APORTS=https://github.com/alpinelinux/aports.git
DISTFILES=https://distfiles.alpinelinux.org/distfiles/$ALPINE_BRANCH

fetch() { # url file
	[ -s "$2" ] && return
	echo "fetching $(basename "$2")..." >&2
	mkdir -p "$(dirname "$2")"
	curl -fsSL -o "$2.part" "$1"
	mv "$2.part" "$2"
}

# The image's package database: one "origin commit" line per source package.
origins() {
	tar xzOf "$ALPINE_TGZ" ./lib/apk/db/installed |
		awk -F: '$1 == "o" { o = $2 } $1 == "c" { print o, $2 }' | sort -u
}

# One line per installed package: name, version, license.
packages() {
	tar xzOf "$ALPINE_TGZ" ./lib/apk/db/installed |
		awk -F: '$1 == "P" { p = $2 } $1 == "V" { v = $2 } $1 == "L" { print p "\t" v "\t" substr($0, 3) }'
}

# aports/<origin>: the APKBUILD and Alpine's patches and files, at the
# commit the package was built from, then the upstream tarballs it names,
# verified against its sha512sums.
# aports <path> at <commit> into <dir>: a one-commit fetch without blobs,
# then git archive pulls in just the blobs under <path>.
aports_at() { # commit path dir
	local repo=$CACHE/aports.git
	[ -d "$repo" ] || {
		git init -q --bare "$repo"
		git -C "$repo" remote add origin "$APORTS"
	}
	git -C "$repo" fetch -q --depth=1 --filter=blob:none origin "$1"
	git -C "$repo" archive "$1" "$2" | tar x -C "$3" --strip-components=2
}

fetch_alpine() {
	local origin commit dir sum file
	origins | while read -r origin commit; do
		dir=$CACHE/alpine/$origin
		if [ ! -f "$dir/APKBUILD" ]; then
			echo "fetching aports/$origin..." >&2
			mkdir -p "$dir"
			aports_at "$commit" "main/$origin" "$dir"
		fi
		sed -n '/^sha512sums="/,/"$/p' "$dir/APKBUILD" | { grep -E '^[0-9a-f]{128} ' || true; } |
			while read -r sum file; do
				[ -e "$dir/$file" ] && continue
				fetch "$DISTFILES/$file" "$dir/$file"
				echo "$sum  $dir/$file" | sha512sum -c --quiet - ||
					{ rm -f "$dir/$file"; exit 1; }
			done
	done
}

fetch_all() {
	fetch "https://github.com/riscv/riscv-linux/archive/$LINUX_COMMIT.tar.gz" "$LINUX_TGZ"
	fetch "https://github.com/riscv-software-src/riscv-pk/archive/$PK_COMMIT.tar.gz" "$PK_TGZ"
	fetch_alpine
}

sources() {
	local out=$1 origin commit
	fetch_all
	rm -rf "$out"
	mkdir -p "$out/linux" "$out/riscv-pk" "$out/tinyemu" "$out/alpine"

	cp "$LINUX_TGZ" "$DISK_DIR/patches/riscv-linux.diff" \
		"$DISK_DIR/patches/config_linux_riscv64" "$out/linux/"
	cp "$PK_TGZ" "$DISK_DIR/patches/riscv-pk.diff" "$out/riscv-pk/"
	cp "$DISK_DIR/readme.txt" "$out/linux/build-notes.txt"
	cp "$DISK_DIR/readme.txt" "$out/riscv-pk/build-notes.txt"
	cp "$TEMU_TGZ" "$out/tinyemu/tinyemu-$TEMU_VERSION.tar.gz"
	cp vm.c net.c net.h Makefile "$out/tinyemu/"
	origins | while read -r origin commit; do
		cp -r "$CACHE/alpine/$origin" "$out/alpine/"
		echo "$commit" > "$out/alpine/$origin/aports-commit"
	done

	cat > "$out/README.txt" <<EOF
Corresponding source for the third-party binaries in SoLinux.

linux/      kernel-riscv64.bin (GPL-2.0): Linux 4.15 from the riscv-linux
            tree at commit $LINUX_COMMIT,
            with riscv-linux.diff applied, built with config_linux_riscv64
            and converted to a raw image as build-notes.txt describes.
riscv-pk/   bbl64.bin (BSD-3-Clause): riscv-pk at commit
            $PK_COMMIT,
            with riscv-pk.diff applied.
tinyemu/    vm.wasm (MIT): TinyEMU $TEMU_VERSION with vm.c, net.c and net.h,
            built by the Makefile here with Emscripten.
alpine/     root-alpine.bin: the Alpine Linux $ALPINE_VERSION riscv64
            minirootfs. One folder per source package: its APKBUILD and
            Alpine's patches at the aports commit in aports-commit, and the
            upstream source tarballs it builds from.
EOF
	echo "wrote $out" >&2
}

# Prints the first file in archive $1 matching $2 (a tar wildcard).
member() {
	tar xOf "$1" --wildcards --no-anchored "$2" 2>/dev/null | head -c 100000
}

section() { printf '\n\n%s\n%s\n\n' "$1" "$(printf '=%.0s' $(seq ${#1}))"; }

notices() {
	local emsdk alpine=$CACHE/alpine
	fetch_all
	emsdk=$(dirname "$(readlink -f "$(command -v "${EMCC:-emcc}")")")
	{
		cat <<EOF
SoLinux third-party notices
===========================

SoLinux itself is under the MIT license (LICENSE). It ships the following
third-party software. The source code of every component below, including
the complete corresponding source of the GPL-2.0 ones, is published
alongside each release as "sources".

  vm.wasm              TinyEMU $TEMU_VERSION (MIT), compiled with Emscripten
                       (MIT; its libc is musl, MIT; compiler-rt is
                       Apache-2.0 WITH LLVM-exception)
  bbl64.bin            riscv-pk / Berkeley Boot Loader (BSD-3-Clause)
  kernel-riscv64.bin   Linux 4.15 (GPL-2.0)
  root-alpine.bin      Alpine Linux $ALPINE_VERSION minirootfs, these packages:

EOF
		packages | awk -F'\t' '{ printf "                         %-24s %-14s %s\n", $1, $2, $3 }'
		cat <<EOF

  CaskaydiaMono Nerd Font   Cascadia Code (SIL Open Font License 1.1)
  SolidRT runtime           see THIRD-PARTY-NOTICES-solidrt.txt
EOF
		section "TinyEMU"
		member "$TEMU_TGZ" MIT-LICENSE.txt
		section "Emscripten"
		cat "$emsdk/LICENSE"
		section "musl libc (in vm.wasm and in root-alpine.bin)"
		cat "$emsdk/system/lib/libc/musl/COPYRIGHT"
		section "riscv-pk / Berkeley Boot Loader"
		member "$PK_TGZ" LICENSE
		section "OpenSSL (libcrypto3, libssl3)"
		member "$alpine/openssl/openssl-"*.tar.gz LICENSE.txt
		section "zlib"
		member "$alpine/zlib/zlib-"*.tar.gz LICENSE
		section "Linux, BusyBox, apk-tools, alpine-baselayout, pax-utils: GNU General Public License, version 2"
		member "$alpine/pax-utils/pax-utils-"*.tar.xz COPYING
		section "Cascadia Code (CaskaydiaMono Nerd Font)"
		cat ../assets/fonts/LICENSE
	} > "$1"
	echo "wrote $1" >&2
}

case "${1:-}" in
	sources) sources "${2:?output dir}" ;;
	notices) notices "${2:?output file}" ;;
	*) echo "usage: legal.sh sources <dir> | notices <file>" >&2; exit 2 ;;
esac
