# Included by GRUB's generated grub-core/Makefile via:
#   make -f Makefile -f ../../scripts/grub-module.mk carousel-module
#
# This builds the Phase 0 carousel module against the exact GRUB build tree
# (headers, config.h, compiler flags) without modifying GRUB's autotools
# files. The generated carousel.module is then wrapped into carousel.mod by
# the normal GRUB genmod.sh / genmoddep.awk tooling.

CAROUSEL_MODULE_OBJ = $(builddir)/carousel_standalone.o
CAROUSEL_MODULE_BIN = $(builddir)/carousel.module

carousel-module: $(CAROUSEL_MODULE_BIN)

$(CAROUSEL_MODULE_OBJ): $(srcdir)/commands/carousel.c
	$(CC) $(DEFS) $(DEFAULT_INCLUDES) $(INCLUDES) \
		$(AM_CPPFLAGS) $(CPPFLAGS) $(CPPFLAGS_MODULE) \
		$(AM_CFLAGS) $(CFLAGS) $(CFLAGS_MODULE) \
		-c -o $@ $<

$(CAROUSEL_MODULE_BIN): $(CAROUSEL_MODULE_OBJ)
	$(CCLD) $(AM_LDFLAGS) $(LDFLAGS_MODULE) -o $@ $<
