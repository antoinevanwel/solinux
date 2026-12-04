# Delegates every target to cartridge/Makefile (the wasm VM and boot images
# it builds into assets/). `make` builds all; `make alpine`, `make clean`, ...
# pass straight through.

.PHONY: all
all:
	@$(MAKE) -C cartridge all

# Keep make from trying to remake this file through the catch-all below.
Makefile: ;

%:
	@$(MAKE) -C cartridge $@
