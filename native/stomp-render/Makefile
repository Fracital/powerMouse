CC       := gcc
CFLAGS   := -std=c11 -D_GNU_SOURCE -Wall -Wextra -O2 -I.
LDFLAGS  :=
LDLIBS   := -lz -lm
WS_LIBS  := -lcrypto -lz -lm

HAS_FT   := $(shell pkg-config --exists freetype2 2>/dev/null && echo 1 || echo 0)
ifeq ($(HAS_FT),1)
CFLAGS   += -DSR_HAS_FREETYPE=1 $(shell pkg-config --cflags freetype2)
LDLIBS   += $(shell pkg-config --libs freetype2)
WS_LIBS  += $(shell pkg-config --libs freetype2)
endif

BUILD_DIR ?= /tmp/stomp-render-build
LIB       := $(BUILD_DIR)/libstomp_render.a
DEMO      := $(BUILD_DIR)/stomp-render-demo
BENCH     := $(BUILD_DIR)/sr-page-bench
SERVER    := $(BUILD_DIR)/sr-render-server
CLIENT    := $(BUILD_DIR)/sr-client
RW_RENDER := ../stomp-remote-worker/rw_render.c
TOOLS_TOML := ../../rust/stomp_tools/Cargo.toml
TOOLS_BIN  := ../../rust/stomp_tools/target/release/sr-client

SRCS      := sr_style.c sr_dom.c sr_font.c sr_layout.c sr_paint.c
OBJS      := $(patsubst %.c,$(BUILD_DIR)/%.o,$(SRCS))

.PHONY: all demo client clean

all: $(LIB) $(DEMO) $(BENCH) $(SERVER) $(CLIENT)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(BUILD_DIR)/%.o: %.c sr_types.h sr_style.h sr_dom.h sr_font.h sr_layout.h sr_paint.h | $(BUILD_DIR)
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD_DIR)/rw_render.o: $(RW_RENDER) ../stomp-remote-worker/rw_render.h | $(BUILD_DIR)
	$(CC) $(CFLAGS) -I../stomp-remote-worker -c -o $@ $<

$(LIB): $(OBJS)
	ar rcs $@ $(OBJS)

$(DEMO): sr_demo.c $(LIB)
	$(CC) $(CFLAGS) -o $@ $< $(LIB) $(LDLIBS)

$(BENCH): sr_page_bench.c $(LIB)
	$(CC) $(CFLAGS) -o $@ $< $(LIB) $(LDLIBS)

$(SERVER): sr_render_server.c $(BUILD_DIR)/rw_render.o $(LIB)
	$(CC) $(CFLAGS) -I../stomp-remote-worker -o $@ $< $(BUILD_DIR)/rw_render.o $(LIB) $(WS_LIBS)

$(CLIENT): $(TOOLS_TOML) ../../rust/stomp_tools/src/lib.rs ../../rust/stomp_tools/src/wire.rs ../../rust/stomp_tools/src/bin/sr_client.rs | $(BUILD_DIR)
	cargo build --release --manifest-path $(TOOLS_TOML) --bin sr-client --offline
	cp $(TOOLS_BIN) $@

client: $(CLIENT)

demo: $(DEMO)
	$(DEMO) /tmp/stomp-render-demo.png

clean:
	rm -rf $(BUILD_DIR)
