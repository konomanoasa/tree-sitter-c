NAME := tree-sitter-c
VERSION := 0.10.0
DESCRIPTION := Tree-sitter grammar for C.
HOMEPAGE_URL := https://github.com/konomanoasa/tree-sitter-c

PREFIX ?= /usr/local
BINDIR ?= $(PREFIX)/bin
DATADIR ?= $(PREFIX)/share
INCLUDEDIR ?= $(PREFIX)/include
LIBDIR ?= $(PREFIX)/lib
PCLIBDIR ?= $(LIBDIR)/pkgconfig
TS ?= tree-sitter

BUILD := bindings/c/build
OBJECTS := $(BUILD)/parser.o $(BUILD)/scanner.o
STATIC := $(BUILD)/lib$(NAME).a
PC := $(BUILD)/$(NAME).pc
HEADER := tree_sitter/$(NAME).h
QUERYDIR := $(DATADIR)/tree-sitter/queries/c
ABI := $(shell sed -n 's/^\#define LANGUAGE_VERSION //p' src/parser.c)
MAJOR := $(firstword $(subst ., ,$(VERSION)))
MACHINE := $(shell $(CC) -dumpmachine)
override CFLAGS += -std=c17 -fPIC -fvisibility=hidden -Isrc

ifneq ($(findstring darwin,$(MACHINE)),)
  SHARED := lib$(NAME).dylib
  SONAME := lib$(NAME).$(ABI).dylib
  VERSIONED := lib$(NAME).$(ABI).$(MAJOR).dylib
  SHARED_FLAGS := -dynamiclib -Wl,-install_name,@rpath/$(VERSIONED)
else ifneq ($(findstring mingw,$(MACHINE)),)
  SHARED := lib$(NAME).dll
  SHARED_FLAGS := -shared -Wl,--out-implib,$(BUILD)/$(SHARED).a
else
  SHARED := lib$(NAME).so
  SONAME := $(SHARED).$(ABI)
  VERSIONED := $(SONAME).$(MAJOR)
  SHARED_FLAGS := -shared -Wl,-soname,$(VERSIONED)
endif

.PHONY: all install uninstall clean test $(PC)
all: $(STATIC) $(BUILD)/$(SHARED) $(PC)

$(BUILD):
	mkdir -p $@

$(BUILD)/%.o: src/%.c src/tree_sitter/parser.h | $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

$(BUILD)/scanner.o: src/input.h src/source.h src/tokens.h src/tree_sitter/alloc.h

$(STATIC): $(OBJECTS)
	$(AR) rcs $@ $^

$(BUILD)/$(SHARED): $(OBJECTS)
	$(CC) $(LDFLAGS) $(SHARED_FLAGS) $^ $(LDLIBS) -o $@

$(PC): bindings/c/$(NAME).pc.in | $(BUILD)
	sed -e 's|@PREFIX@|$(PREFIX)|g' \
	    -e 's|@LIBDIR@|$(LIBDIR)|g' \
	    -e 's|@INCLUDEDIR@|$(INCLUDEDIR)|g' \
	    -e 's|@DESCRIPTION@|$(DESCRIPTION)|g' \
	    -e 's|@HOMEPAGE_URL@|$(HOMEPAGE_URL)|g' \
	    -e 's|@VERSION@|$(VERSION)|g' $< > $@

install: all
	install -d "$(DESTDIR)$(INCLUDEDIR)/tree_sitter" "$(DESTDIR)$(PCLIBDIR)" "$(DESTDIR)$(LIBDIR)" "$(DESTDIR)$(QUERYDIR)"
	install -m644 bindings/c/$(HEADER) "$(DESTDIR)$(INCLUDEDIR)/$(HEADER)"
	install -m644 $(PC) "$(DESTDIR)$(PCLIBDIR)/$(NAME).pc"
	install -m644 $(STATIC) "$(DESTDIR)$(LIBDIR)/lib$(NAME).a"
	install -m644 queries/highlights.scm "$(DESTDIR)$(QUERYDIR)/highlights.scm"
ifdef SONAME
	install -m755 $(BUILD)/$(SHARED) "$(DESTDIR)$(LIBDIR)/$(VERSIONED)"
	ln -sf $(VERSIONED) "$(DESTDIR)$(LIBDIR)/$(SONAME)"
	ln -sf $(SONAME) "$(DESTDIR)$(LIBDIR)/$(SHARED)"
else
	install -d "$(DESTDIR)$(BINDIR)"
	install -m755 $(BUILD)/$(SHARED) "$(DESTDIR)$(BINDIR)/$(SHARED)"
	install -m644 $(BUILD)/$(SHARED).a "$(DESTDIR)$(LIBDIR)/$(SHARED).a"
endif

uninstall:
	$(RM) "$(DESTDIR)$(INCLUDEDIR)/$(HEADER)" "$(DESTDIR)$(PCLIBDIR)/$(NAME).pc" \
	      "$(DESTDIR)$(LIBDIR)/lib$(NAME).a" "$(DESTDIR)$(QUERYDIR)/highlights.scm"
ifdef SONAME
	$(RM) "$(DESTDIR)$(LIBDIR)/$(VERSIONED)" "$(DESTDIR)$(LIBDIR)/$(SONAME)" "$(DESTDIR)$(LIBDIR)/$(SHARED)"
else
	$(RM) "$(DESTDIR)$(BINDIR)/$(SHARED)" "$(DESTDIR)$(LIBDIR)/$(SHARED).a"
endif

clean:
	$(RM) $(OBJECTS) $(STATIC) $(BUILD)/$(SHARED) $(BUILD)/$(SHARED).a $(PC)

test:
	$(TS) test
