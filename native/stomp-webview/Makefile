UNAME_S := $(shell uname -s)

TARGET := stomp-webview

ifeq ($(UNAME_S),Darwin)
CC := clang
SRC := stomp_webview.c
CFLAGS := -std=c11 -O2 -Wall -Wextra -ObjC -fobjc-arc
LDFLAGS := -framework Cocoa -framework WebKit
else
CC ?= cc
SRC := stomp_webview.c stomp_native_pool.c
HDR := stomp_native_pool.h
PKG_CFLAGS := $(shell pkg-config --cflags webkit2gtk-4.1 gtk+-3.0 cairo)
PKG_LIBS := $(shell pkg-config --libs webkit2gtk-4.1 gtk+-3.0 cairo)
HAVE_LIBCURL := $(shell pkg-config --exists libcurl && echo 1 || echo 0)
ifeq ($(HAVE_LIBCURL),1)
CURL_CFLAGS := -DSTOMP_HAVE_LIBCURL=1 $(shell pkg-config --cflags libcurl)
CURL_LIBS := $(shell pkg-config --libs libcurl)
endif
CFLAGS := -std=c11 -O2 -Wall -Wextra -pthread $(PKG_CFLAGS) $(CURL_CFLAGS)
LDFLAGS := -pthread $(PKG_LIBS) $(CURL_LIBS)
endif

PREFIX ?= /usr/local
LIBEXECDIR ?= $(PREFIX)/libexec
INSTALL ?= install

.PHONY: all clean install uninstall

all: $(TARGET)

$(TARGET): $(SRC) $(HDR)
	$(CC) $(CFLAGS) -o $@ $(SRC) $(LDFLAGS)

install: $(TARGET)
	$(INSTALL) -d "$(DESTDIR)$(LIBEXECDIR)"
	$(INSTALL) -m 755 $(TARGET) "$(DESTDIR)$(LIBEXECDIR)/$(TARGET)"

uninstall:
	rm -f "$(DESTDIR)$(LIBEXECDIR)/$(TARGET)"

clean:
	rm -f $(TARGET)
