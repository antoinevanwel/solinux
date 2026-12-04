# make            everything below except check and test: a full release in dist/
# make cartridge  the wasm VM + boot images in assets/ (needs emcc)
# make alpine     only the Alpine disk image (no emcc needed)
# make notices    THIRD-PARTY-NOTICES.txt, the licenses of what assets/ ships
# make pack       dist/solinux from the assets/ as they are, with its licenses
# make sources    dist/sources, the source code of the binaries in assets/
# make check      typecheck
# make test       run the tests
# make clean      remove dist/ and the built assets
# make distclean  also drop the cartridge's downloads
# make help       this list

BIN := dist/solinux
SRC := package.json $(shell find src -type f)

# The SolidRT platform package sol pack takes its runtime from.
PLATFORM := linux-$(subst x86_64,x64,$(subst aarch64,arm64,$(shell uname -m)))-gnu
SOLIDRT_NOTICES := node_modules/@solidrt/$(PLATFORM)/THIRD-PARTY-NOTICES.txt

# What ships next to the binary: its own license and everyone else's.
LEGAL := dist/LICENSE dist/THIRD-PARTY-NOTICES.txt dist/THIRD-PARTY-NOTICES-solidrt.txt

.PHONY: all cartridge alpine notices pack sources check test clean distclean help

# pack runs in a fresh make so its asset list is read after the cartridge
# has (re)built them.
all: cartridge notices
	$(MAKE) pack sources

cartridge:
	$(MAKE) -C cartridge all

alpine:
	$(MAKE) -C cartridge alpine

notices:
	$(MAKE) -C cartridge notices

sources:
	$(MAKE) -C cartridge sources

pack: $(BIN) $(LEGAL)

# sol pack bakes assets/ into the binary, so it depends on them too.
$(BIN): $(SRC) $(shell find assets -type f)
	bun run pack

dist/LICENSE dist/THIRD-PARTY-NOTICES.txt: dist/%: %
	@mkdir -p dist
	cp $< $@

dist/THIRD-PARTY-NOTICES-solidrt.txt: $(SOLIDRT_NOTICES)
	@mkdir -p dist
	cp $< $@

check:
	bun run check

test:
	bun run test

clean:
	rm -rf dist
	$(MAKE) -C cartridge clean

distclean: clean
	$(MAKE) -C cartridge distclean

# Prints the header comment above, so the list lives in one place.
help:
	@sed -n 's/^# \(make.*\)/\1/p' $(firstword $(MAKEFILE_LIST))
