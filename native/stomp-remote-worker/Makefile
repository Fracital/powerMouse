CC        := gcc
CXX       := g++
CFLAGS    := -std=c11 -D_GNU_SOURCE -Wall -Wextra -O2 -I. -I../stomp-render
CXXFLAGS  := -std=c++17 -Wall -Wextra -O2 -I. -I../stomp-render
LDFLAGS   :=
RUNNER_A  := ../../rust/js2wasm_runner/target/release/libjs2wasm_runner.a
RENDER_LIBS :=
HAS_FT    := $(shell pkg-config --exists freetype2 2>/dev/null && echo 1 || echo 0)
ifeq ($(HAS_FT),1)
CFLAGS      += -DSR_HAS_FREETYPE=1 $(shell pkg-config --cflags freetype2)
RENDER_LIBS += $(shell pkg-config --libs freetype2)
endif
VIDEO_LIBS  :=
HAS_VAAPI   := $(shell pkg-config --exists libva libva-drm 2>/dev/null && echo 1 || echo 0)
ifeq ($(HAS_VAAPI),1)
CFLAGS      += -DRW_HAS_VAAPI=1 $(shell pkg-config --cflags libva libva-drm)
VIDEO_LIBS  += $(shell pkg-config --libs libva libva-drm)
endif
HAS_AVCODEC := $(shell pkg-config --exists libavcodec libavutil 2>/dev/null && echo 1 || echo 0)
ifeq ($(HAS_AVCODEC),1)
CFLAGS      += -DRW_HAS_AVCODEC=1 $(shell pkg-config --cflags libavcodec libavutil)
VIDEO_LIBS  += $(shell pkg-config --libs libavcodec libavutil)
endif
GL_LIBS     :=
HAS_GLES    := $(shell pkg-config --exists egl glesv2 2>/dev/null && echo 1 || echo 0)
ifeq ($(HAS_GLES),1)
CFLAGS      += -DRW_HAS_GLES=1 $(shell pkg-config --cflags egl glesv2)
GL_LIBS     += $(shell pkg-config --libs egl glesv2)
endif
LDLIBS    := $(RUNNER_A) -lcurl -lcrypto -lz $(RENDER_LIBS) $(VIDEO_LIBS) $(GL_LIBS) -ldl -lm -lpthread

TARGET    := stomp-remote-worker
SR_OBJS   := sr_style.o sr_dom.o sr_font.o sr_layout.o sr_paint.o
OBJS      := rw_fetch.o rw_cache.o rw_webapi.o rw_video_enc.o rw_render.o rw_gl.o $(SR_OBJS) rw_js2wasm_backend.o rw_js2wasm.o rw_server.o

V8_TARGET := stomp-remote-worker-v8
V8_OBJS   := rw_fetch.o rw_cache.o rw_webapi.o rw_video_enc.o rw_render.o rw_gl.o $(SR_OBJS) rw_js2wasm_backend_v8.o rw_js2wasm.o rw_v8_impl.o rw_server_v8.o
V8_FLAGS  := -I/usr/include/node
V8_LIBS   := $(RUNNER_A) -lnode -lcurl -lcrypto -lz $(RENDER_LIBS) $(VIDEO_LIBS) $(GL_LIBS) -ldl -lm -lpthread

HW_INC    ?= /home/dev/src/holyWisp/include
HW_SO     := libhw_stomp_rw.so
SR_PIC_OBJS := sr_style.pic.o sr_dom.pic.o sr_font.pic.o sr_layout.pic.o sr_paint.pic.o
HW_OBJS   := rw_fetch.pic.o rw_cache.pic.o rw_webapi.pic.o rw_video_enc.pic.o rw_render.pic.o rw_gl.pic.o $(SR_PIC_OBJS) rw_js2wasm_backend.pic.o rw_js2wasm.pic.o rw_holywisp_app.pic.o

.PHONY: all v8 hw-app hw-app-edge rw_cache_index_test clean-hw-pic clean

define check_no_v8
	@if nm -D --demangle "$(1)" 2>/dev/null | grep -qE '(v8::|libnode)'; then \
		echo "ERROR: V8/libnode symbol detected in $(1):" >&2; \
		nm -D --demangle "$(1)" 2>/dev/null | grep -E '(v8::|libnode)' | head -n 20 >&2; \
		exit 1; \
	fi
	@if nm -D "$(1)" 2>/dev/null | grep -qE '_ZN2v8'; then \
		echo "ERROR: mangled v8:: symbol detected in $(1)" >&2; \
		exit 1; \
	fi
	@echo "OK: no v8:: or libnode symbols in $(1)"
endef

all: $(TARGET)

$(TARGET): $(OBJS) $(RUNNER_A)
	$(CXX) $(LDFLAGS) -o $@ $(OBJS) $(LDLIBS)
	$(call check_no_v8,$@)

rw_fetch.o: rw_fetch.c rw_fetch.h rw_cache.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_cache.o: rw_cache.c rw_cache.h rw_fetch.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_webapi.o: rw_webapi.c rw_webapi.h rw_fetch.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_video_enc.o: rw_video_enc.c rw_video_enc.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_render.o: rw_render.c rw_render.h rw_video_enc.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_gl.o: rw_gl.c rw_gl.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_gl_test: rw_gl_test.c rw_gl.o
	$(CC) $(CFLAGS) -o $@ rw_gl_test.c rw_gl.o $(GL_LIBS) -lm -lpthread

rw_cache_index_test: rw_cache_index_test.c rw_cache.c rw_cache.h rw_fetch.h
	$(CC) $(CFLAGS) -o $@ rw_cache_index_test.c -lcrypto -lpthread

sr_%.o: ../stomp-render/sr_%.c
	$(CC) $(CFLAGS) -c -o $@ $<

rw_js2wasm.o: rw_js2wasm.c rw_js2wasm.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_server.o: rw_server.c rw_fetch.h rw_v8.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_js2wasm_backend.o: rw_js2wasm_backend.cpp rw_v8.h rw_fetch.h rw_render.h
	$(CXX) $(CXXFLAGS) -c -o $@ $<

# Optional fallback build with both V8 (libnode) and js2wasm backends enabled.
# Select at runtime with STOMP_RW_ENGINE=v8|js2wasm (default: v8).
v8: $(V8_TARGET)

$(V8_TARGET): $(V8_OBJS) $(RUNNER_A)
	$(CXX) -Wl,-rpath,/usr/lib/x86_64-linux-gnu -o $@ $(V8_OBJS) $(V8_LIBS)

rw_js2wasm_backend_v8.o: rw_js2wasm_backend.cpp rw_v8.h rw_fetch.h rw_render.h
	$(CXX) $(CXXFLAGS) -DRW_WITH_V8=1 -c -o $@ $<

rw_server_v8.o: rw_server.c rw_fetch.h rw_v8.h
	$(CC) $(CFLAGS) -DRW_WITH_V8=1 -c -o $@ $<

rw_v8_impl.o: rw_v8.cpp rw_v8.h rw_fetch.h
	$(CXX) $(CXXFLAGS) $(V8_FLAGS) -DRW_V8_AS_IMPL=1 -c -o $@ $<

# First-party holyWisp hw_app_module v1 shared library (`use stomp_rw;`).
hw-app: $(HW_SO)

# Edge-compatible build without libva/libavcodec/libEGL/libGLESv2.
hw-app-edge:
	$(MAKE) clean-hw-pic
	$(MAKE) HAS_VAAPI=0 HAS_AVCODEC=0 HAS_GLES=0 hw-app

clean-hw-pic:
	rm -f $(HW_OBJS) $(HW_SO)

$(HW_SO): $(HW_OBJS) $(RUNNER_A)
	$(CXX) -shared -fPIC $(LDFLAGS) -o $@ $(HW_OBJS) $(LDLIBS)
	$(call check_no_v8,$@)

rw_fetch.pic.o: rw_fetch.c rw_fetch.h rw_cache.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_cache.pic.o: rw_cache.c rw_cache.h rw_fetch.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_webapi.pic.o: rw_webapi.c rw_webapi.h rw_fetch.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_video_enc.pic.o: rw_video_enc.c rw_video_enc.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_render.pic.o: rw_render.c rw_render.h rw_video_enc.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_gl.pic.o: rw_gl.c rw_gl.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

sr_%.pic.o: ../stomp-render/sr_%.c
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_js2wasm.pic.o: rw_js2wasm.c rw_js2wasm.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_js2wasm_backend.pic.o: rw_js2wasm_backend.cpp rw_v8.h rw_fetch.h rw_render.h
	$(CXX) $(CXXFLAGS) -fPIC -c -o $@ $<

rw_holywisp_app.pic.o: rw_holywisp_app.c rw_fetch.h rw_v8.h $(HW_INC)/holywisp/app.h
	$(CC) $(CFLAGS) -fPIC -I$(HW_INC) -c -o $@ $<

clean:
	rm -f $(OBJS) $(V8_OBJS) $(HW_OBJS) $(TARGET) $(V8_TARGET) $(HW_SO) rw_gl_test rw_cache_index_test
