CC        := gcc
CFLAGS    := -std=c11 -D_GNU_SOURCE -Wall -Wextra -O2 -I. -I../stomp-render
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

HW_INC    ?= /home/dev/src/holyWisp/include
HW_SO     := libhw_stomp_rw.so
SR_PIC_OBJS := sr_style.pic.o sr_dom.pic.o sr_font.pic.o sr_layout.pic.o sr_paint.pic.o
HW_OBJS   := rw_fetch.pic.o rw_cache.pic.o rw_webapi.pic.o rw_video_enc.pic.o rw_render.pic.o rw_gl.pic.o $(SR_PIC_OBJS) rw_js2wasm_backend.pic.o rw_js2wasm.pic.o rw_holywisp_app.pic.o

.PHONY: all hw-app hw-app-edge clean-hw-pic test-webapi clean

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
	$(CC) $(LDFLAGS) -o $@ $(OBJS) $(LDLIBS)
	$(call check_no_v8,$@)

rw_fetch.o: rw_fetch.c rw_fetch.h rw_cache.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_cache.o: rw_cache.c rw_cache.h rw_fetch.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_webapi.o: rw_webapi.c rw_webapi.h rw_fetch.h ../stomp-render/sr_style.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_video_enc.o: rw_video_enc.c rw_video_enc.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_render.o: rw_render.c rw_render.h rw_video_enc.h rw_session.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_gl.o: rw_gl.c rw_gl.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_gl_test: rw_gl_test.c rw_gl.o
	$(CC) $(CFLAGS) -o $@ rw_gl_test.c rw_gl.o $(GL_LIBS) -lm -lpthread

sr_%.o: ../stomp-render/sr_%.c
	$(CC) $(CFLAGS) -c -o $@ $<

rw_js2wasm.o: rw_js2wasm.c rw_js2wasm.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_server.o: rw_server.c rw_fetch.h rw_session.h
	$(CC) $(CFLAGS) -c -o $@ $<

rw_js2wasm_backend.o: rw_js2wasm_backend.c rw_session.h rw_fetch.h rw_render.h rw_webapi.h rw_gl.h
	$(CC) $(CFLAGS) -c -o $@ $<

# First-party holyWisp hw_app_module v1 shared library (`use stomp_rw;`).
hw-app: $(HW_SO)

# Edge-compatible build without libva (uses Mesa llvmpipe GLES + software libx264).
hw-app-edge:
	$(MAKE) clean-hw-pic
	$(MAKE) HAS_VAAPI=0 HAS_AVCODEC=1 HAS_GLES=1 hw-app

clean-hw-pic:
	rm -f $(HW_OBJS) $(HW_SO)

$(HW_SO): $(HW_OBJS) $(RUNNER_A)
	$(CC) -shared -fPIC $(LDFLAGS) -o $@ $(HW_OBJS) $(LDLIBS)
	$(call check_no_v8,$@)

rw_fetch.pic.o: rw_fetch.c rw_fetch.h rw_cache.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_cache.pic.o: rw_cache.c rw_cache.h rw_fetch.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_webapi.pic.o: rw_webapi.c rw_webapi.h rw_fetch.h ../stomp-render/sr_style.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_video_enc.pic.o: rw_video_enc.c rw_video_enc.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_render.pic.o: rw_render.c rw_render.h rw_video_enc.h rw_session.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_gl.pic.o: rw_gl.c rw_gl.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

sr_%.pic.o: ../stomp-render/sr_%.c
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_js2wasm.pic.o: rw_js2wasm.c rw_js2wasm.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_js2wasm_backend.pic.o: rw_js2wasm_backend.c rw_session.h rw_fetch.h rw_render.h rw_webapi.h rw_gl.h
	$(CC) $(CFLAGS) -fPIC -c -o $@ $<

rw_holywisp_app.pic.o: rw_holywisp_app.c rw_fetch.h rw_session.h $(HW_INC)/holywisp/app.h
	$(CC) $(CFLAGS) -fPIC -I$(HW_INC) -c -o $@ $<

rw_webapi_test: rw_webapi_test.c rw_webapi.o rw_fetch.o rw_cache.o sr_style.o sr_dom.o
	$(CC) $(CFLAGS) -o $@ rw_webapi_test.c rw_webapi.o rw_fetch.o rw_cache.o sr_style.o sr_dom.o $(RUNNER_A) -lcurl -lcrypto -lz -ldl -lm -lpthread

test-webapi: rw_webapi_test $(HW_SO)
	./rw_webapi_test

clean:
	rm -f $(OBJS) $(HW_OBJS) $(TARGET) $(HW_SO) rw_gl_test rw_webapi_test
