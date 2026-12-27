#include "rw_gl.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

/* Weak hook to rw_render_set_canvas_pixels so rw_gl.o links cleanly in standalone
 * tests without rw_render.o and calls the real renderer in stomp-remote-worker. */
extern __attribute__((weak)) int rw_render_set_canvas_pixels(void *ctx,
                                                             uint32_t node_id,
                                                             uint32_t width,
                                                             uint32_t height,
                                                             const uint8_t *rgba,
                                                             size_t len);

#ifndef RW_HAS_GLES

struct rw_gl_mgr {
	int dummy;
};

rw_gl_mgr *rw_gl_mgr_create(void) {
	fprintf(stderr, "[rw-gl] GLES support compiled out (RW_HAS_GLES=0)\n");
	return NULL;
}

void rw_gl_mgr_destroy(rw_gl_mgr *mgr) {
	(void)mgr;
}

int32_t rw_gl_create_ctx(rw_gl_mgr *mgr, int version, int width, int height, uint32_t flags) {
	(void)mgr; (void)version; (void)width; (void)height; (void)flags;
	fprintf(stderr, "[rw-gl] rw_gl_create_ctx unavailable (RW_HAS_GLES=0)\n");
	return -1;
}

int rw_gl_resize(rw_gl_mgr *mgr, int32_t ctx_id, int width, int height) {
	(void)mgr; (void)ctx_id; (void)width; (void)height;
	return -1;
}

void rw_gl_destroy_ctx(rw_gl_mgr *mgr, int32_t ctx_id) {
	(void)mgr; (void)ctx_id;
}

int rw_gl_exec_batch(rw_gl_mgr *mgr, int32_t ctx_id, const uint8_t *cmd_buf, size_t len) {
	(void)mgr; (void)ctx_id; (void)cmd_buf; (void)len;
	return -1;
}

int rw_gl_query(rw_gl_mgr *mgr, int32_t ctx_id, uint32_t query_op,
                const uint8_t *args, size_t args_len, char **out_json, size_t *out_len) {
	(void)mgr; (void)ctx_id; (void)query_op; (void)args; (void)args_len;
	if (out_json) *out_json = NULL;
	if (out_len) *out_len = 0;
	return -1;
}

int rw_gl_present_to_render(rw_gl_mgr *mgr, int32_t ctx_id, void *render_ctx, uint64_t node_id) {
	(void)mgr; (void)ctx_id; (void)render_ctx; (void)node_id;
	return -1;
}

int rw_gl_readback(rw_gl_mgr *mgr, int32_t ctx_id, uint8_t **out_rgba, int *out_w, int *out_h) {
	(void)mgr; (void)ctx_id;
	if (out_rgba) *out_rgba = NULL;
	if (out_w) *out_w = 0;
	if (out_h) *out_h = 0;
	return -1;
}

#else /* RW_HAS_GLES */

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>
#include <pthread.h>

#ifndef EGL_PLATFORM_SURFACELESS_MESA
#define EGL_PLATFORM_SURFACELESS_MESA 0x31DD
#endif

#ifndef GL_UNPACK_FLIP_Y_WEBGL
#define GL_UNPACK_FLIP_Y_WEBGL 0x9240
#endif

#ifndef GL_UNPACK_PREMULTIPLY_ALPHA_WEBGL
#define GL_UNPACK_PREMULTIPLY_ALPHA_WEBGL 0x9241
#endif

#ifndef GL_UNPACK_COLORSPACE_CONVERSION_WEBGL
#define GL_UNPACK_COLORSPACE_CONVERSION_WEBGL 0x9243
#endif

#ifndef GL_DEPTH_STENCIL_WEBGL
#define GL_DEPTH_STENCIL_WEBGL 0x84F9
#endif

#ifndef GL_UNMASKED_VENDOR_WEBGL
#define GL_UNMASKED_VENDOR_WEBGL 0x9245
#endif

#ifndef GL_UNMASKED_RENDERER_WEBGL
#define GL_UNMASKED_RENDERER_WEBGL 0x9246
#endif

#ifndef GL_TEXTURE_MAX_ANISOTROPY_EXT
#define GL_TEXTURE_MAX_ANISOTROPY_EXT 0x84FE
#endif

#ifndef GL_MAX_TEXTURE_MAX_ANISOTROPY_EXT
#define GL_MAX_TEXTURE_MAX_ANISOTROPY_EXT 0x84FF
#endif

#ifndef GL_HALF_FLOAT_OES
#define GL_HALF_FLOAT_OES 0x8D61
#endif

#define RW_GL_MAX_CTXS 64
#define RW_GL_MAX_DIM  8192

typedef struct rw_gl_handle_tbl {
	GLuint *items;
	size_t cap;
} rw_gl_handle_tbl;

static int htbl_set(rw_gl_handle_tbl *t, uint32_t js_id, GLuint handle) {
	if (js_id == 0 || js_id > 1048576u) return -1;
	if ((size_t)js_id >= t->cap) {
		size_t new_cap = t->cap ? t->cap : 64;
		while (new_cap <= (size_t)js_id) new_cap *= 2;
		GLuint *p = (GLuint *)realloc(t->items, new_cap * sizeof(GLuint));
		if (!p) return -1;
		memset(p + t->cap, 0, (new_cap - t->cap) * sizeof(GLuint));
		t->items = p;
		t->cap = new_cap;
	}
	t->items[js_id] = handle;
	return 0;
}

static GLuint htbl_get(const rw_gl_handle_tbl *t, uint32_t js_id) {
	if (js_id == 0 || (size_t)js_id >= t->cap) return 0;
	return t->items[js_id];
}

static GLuint htbl_take(rw_gl_handle_tbl *t, uint32_t js_id) {
	if (js_id == 0 || (size_t)js_id >= t->cap) return 0;
	GLuint h = t->items[js_id];
	t->items[js_id] = 0;
	return h;
}

typedef struct rw_gl_ctx {
	int in_use;
	int32_t id;
	int version; /* 1 = WebGL1 (ES2/3), 2 = WebGL2 (ES3) */
	int width;
	int height;
	uint32_t flags;
	EGLContext egl_ctx;

	/* Default offscreen FBO acting as the canvas drawing buffer. */
	GLuint fbo;
	GLuint color_tex;
	GLuint depth_stencil_rbo;
	GLuint bound_draw_fbo;
	GLuint bound_read_fbo;

	/* WebGL pixelStorei state. */
	int unpack_flip_y;
	int unpack_premul_alpha;

	/* Per-context JS id -> GLuint handle tables. */
	rw_gl_handle_tbl buffers;
	rw_gl_handle_tbl shaders;
	rw_gl_handle_tbl programs;
	rw_gl_handle_tbl textures;
	rw_gl_handle_tbl framebuffers;
	rw_gl_handle_tbl renderbuffers;
	rw_gl_handle_tbl vaos;
	rw_gl_handle_tbl samplers;

	/* Reusable readback buffers (zero per-frame allocation). */
	uint8_t *read_scratch;
	uint8_t *flip_scratch;
	size_t scratch_cap;
} rw_gl_ctx;

struct rw_gl_mgr {
	pthread_mutex_t mu;
	int egl_inited;
	int egl_failed;
	int is_software;
	EGLDisplay dpy;
	EGLConfig cfg;
	int32_t next_id;
	rw_gl_ctx ctxs[RW_GL_MAX_CTXS];
};

/* Process-wide singleton EGL display for EGL_PLATFORM_SURFACELESS_MESA.
 * Mesa returns the same EGLDisplay handle across all sessions in the process;
 * calling eglTerminate() in one session's rw_gl_mgr_destroy() invalidates the
 * display for all concurrent sessions (causing EGL_BAD_DISPLAY / 0x3008 in
 * eglMakeCurrent). Initialize once and keep alive for the process lifetime. */
static pthread_mutex_t g_egl_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_egl_inited = 0;
static int g_egl_failed = 0;
static int g_egl_is_software = 0;
static EGLDisplay g_egl_dpy = EGL_NO_DISPLAY;
static EGLConfig g_egl_cfg = NULL;

/* ---- Safe little-endian binary reader ---- */
typedef struct rw_bin_reader {
	const uint8_t *p;
	size_t len;
	size_t pos;
} rw_bin_reader;

static int rd_u8(rw_bin_reader *r, uint8_t *out) {
	if (r->pos + 1 > r->len) return -1;
	*out = r->p[r->pos++];
	return 0;
}

static int rd_u16(rw_bin_reader *r, uint16_t *out) {
	if (r->pos + 2 > r->len) return -1;
	uint16_t v;
	memcpy(&v, r->p + r->pos, 2);
	r->pos += 2;
	*out = v;
	return 0;
}

static int rd_u32(rw_bin_reader *r, uint32_t *out) {
	if (r->pos + 4 > r->len) return -1;
	uint32_t v;
	memcpy(&v, r->p + r->pos, 4);
	r->pos += 4;
	*out = v;
	return 0;
}

static int rd_i32(rw_bin_reader *r, int32_t *out) {
	uint32_t u;
	if (rd_u32(r, &u) != 0) return -1;
	*out = (int32_t)u;
	return 0;
}

static int rd_f32(rw_bin_reader *r, float *out) {
	if (r->pos + 4 > r->len) return -1;
	float v;
	memcpy(&v, r->p + r->pos, 4);
	r->pos += 4;
	*out = v;
	return 0;
}

static int rd_bytes(rw_bin_reader *r, size_t n, const uint8_t **out) {
	if (n > r->len - r->pos) return -1;
	*out = r->p + r->pos;
	r->pos += n;
	return 0;
}

/* ---- Lazy EGL initialization ---- */

static int try_init_egl_display_global(void) {
	EGLDisplay dpy = eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA,
	                                       EGL_DEFAULT_DISPLAY, NULL);
	if (dpy == EGL_NO_DISPLAY) {
		fprintf(stderr, "[rw-gl] eglGetPlatformDisplay(SURFACELESS_MESA) failed (err=0x%x)\n",
		        (unsigned)eglGetError());
		return -1;
	}
	EGLint major = 0, minor = 0;
	if (!eglInitialize(dpy, &major, &minor)) {
		fprintf(stderr, "[rw-gl] eglInitialize failed (err=0x%x)\n", (unsigned)eglGetError());
		return -1;
	}
	if (!eglBindAPI(EGL_OPENGL_ES_API)) {
		fprintf(stderr, "[rw-gl] eglBindAPI(OPENGL_ES) failed (err=0x%x)\n", (unsigned)eglGetError());
		eglTerminate(dpy);
		return -1;
	}

	const EGLint cfg_attrs_es3[] = {
		EGL_SURFACE_TYPE, EGL_PBUFFER_BIT,
		EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT,
		EGL_RED_SIZE, 8,
		EGL_GREEN_SIZE, 8,
		EGL_BLUE_SIZE, 8,
		EGL_ALPHA_SIZE, 8,
		EGL_NONE
	};
	const EGLint cfg_attrs_es2[] = {
		EGL_SURFACE_TYPE, EGL_PBUFFER_BIT,
		EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
		EGL_RED_SIZE, 8,
		EGL_GREEN_SIZE, 8,
		EGL_BLUE_SIZE, 8,
		EGL_ALPHA_SIZE, 8,
		EGL_NONE
	};
	const EGLint cfg_attrs_any[] = {
		EGL_SURFACE_TYPE, EGL_DONT_CARE,
		EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
		EGL_NONE
	};
	EGLConfig cfg = NULL;
	EGLint ncfg = 0;
	if (!eglChooseConfig(dpy, cfg_attrs_es3, &cfg, 1, &ncfg) || ncfg < 1) {
		if (!eglChooseConfig(dpy, cfg_attrs_es2, &cfg, 1, &ncfg) || ncfg < 1) {
			if (!eglChooseConfig(dpy, cfg_attrs_any, &cfg, 1, &ncfg) || ncfg < 1) {
				fprintf(stderr, "[rw-gl] eglChooseConfig failed (err=0x%x)\n", (unsigned)eglGetError());
				eglTerminate(dpy);
				return -1;
			}
		}
	}

	g_egl_dpy = dpy;
	g_egl_cfg = cfg;
	g_egl_inited = 1;
	fprintf(stderr, "[rw-gl] EGL %d.%d initialized (%s)\n",
	        major, minor, eglQueryString(dpy, EGL_VENDOR));
	return 0;
}

static int ensure_egl(rw_gl_mgr *mgr) {
	if (mgr->egl_inited) return 0;
	if (mgr->egl_failed) return -1;

	pthread_mutex_lock(&g_egl_mu);
	if (!g_egl_inited && !g_egl_failed) {
		if (try_init_egl_display_global() == 0) {
			const char *sw = getenv("LIBGL_ALWAYS_SOFTWARE");
			g_egl_is_software = (sw && strcmp(sw, "1") == 0) ? 1 : 0;
		} else {
			/* Fall back to Mesa llvmpipe if hardware DRM is unavailable. */
			fprintf(stderr, "[rw-gl] retrying EGL with LIBGL_ALWAYS_SOFTWARE=1 (llvmpipe fallback)\n");
			setenv("LIBGL_ALWAYS_SOFTWARE", "1", 1);
			if (try_init_egl_display_global() == 0) {
				g_egl_is_software = 1;
			} else {
				g_egl_failed = 1;
				fprintf(stderr, "[rw-gl] EGL initialization failed on both hardware and software paths\n");
			}
		}
	}
	int ok = g_egl_inited;
	if (ok) {
		mgr->dpy = g_egl_dpy;
		mgr->cfg = g_egl_cfg;
		mgr->is_software = g_egl_is_software;
		mgr->egl_inited = 1;
	} else {
		mgr->egl_failed = 1;
	}
	pthread_mutex_unlock(&g_egl_mu);
	if (!ok) return -1;

	/* eglBindAPI is per-thread state in EGL; bind OpenGL ES on this session thread. */
	eglBindAPI(EGL_OPENGL_ES_API);
	return 0;
}

static rw_gl_ctx *find_ctx(rw_gl_mgr *mgr, int32_t ctx_id) {
	if (!mgr || ctx_id <= 0) return NULL;
	for (int i = 0; i < RW_GL_MAX_CTXS; i++) {
		if (mgr->ctxs[i].in_use && mgr->ctxs[i].id == ctx_id) {
			return &mgr->ctxs[i];
		}
	}
	return NULL;
}

static int make_current(rw_gl_mgr *mgr, rw_gl_ctx *ctx) {
	if (!eglMakeCurrent(mgr->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, ctx->egl_ctx)) {
		fprintf(stderr, "[rw-gl] eglMakeCurrent failed (ctx=%d err=0x%x)\n",
		        ctx->id, (unsigned)eglGetError());
		return -1;
	}
	return 0;
}

static int alloc_fbo_attachments(rw_gl_ctx *ctx, int width, int height) {
	if (width < 1) width = 1;
	if (height < 1) height = 1;
	if (width > RW_GL_MAX_DIM) width = RW_GL_MAX_DIM;
	if (height > RW_GL_MAX_DIM) height = RW_GL_MAX_DIM;

	GLint prev_tex = 0, prev_rbo = 0, prev_fbo = 0;
	glGetIntegerv(GL_TEXTURE_BINDING_2D, &prev_tex);
	glGetIntegerv(GL_RENDERBUFFER_BINDING, &prev_rbo);
	glGetIntegerv(GL_FRAMEBUFFER_BINDING, &prev_fbo);

	if (ctx->fbo == 0) glGenFramebuffers(1, &ctx->fbo);
	if (ctx->color_tex == 0) glGenTextures(1, &ctx->color_tex);
	if (ctx->depth_stencil_rbo == 0) glGenRenderbuffers(1, &ctx->depth_stencil_rbo);

	glBindTexture(GL_TEXTURE_2D, ctx->color_tex);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
	glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
	glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, width, height, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);

	glBindRenderbuffer(GL_RENDERBUFFER, ctx->depth_stencil_rbo);
	glRenderbufferStorage(GL_RENDERBUFFER, GL_DEPTH24_STENCIL8, width, height);

	glBindFramebuffer(GL_FRAMEBUFFER, ctx->fbo);
	glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, ctx->color_tex, 0);
	glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_STENCIL_ATTACHMENT,
	                          GL_RENDERBUFFER, ctx->depth_stencil_rbo);

	GLenum status = glCheckFramebufferStatus(GL_FRAMEBUFFER);
	glBindTexture(GL_TEXTURE_2D, (GLuint)prev_tex);
	glBindRenderbuffer(GL_RENDERBUFFER, (GLuint)prev_rbo);
	if (prev_fbo != 0) {
		glBindFramebuffer(GL_FRAMEBUFFER, (GLuint)prev_fbo);
	} else {
		glBindFramebuffer(GL_FRAMEBUFFER, ctx->fbo);
	}

	if (status != GL_FRAMEBUFFER_COMPLETE) {
		fprintf(stderr, "[rw-gl] offscreen FBO incomplete: 0x%x (%dx%d)\n",
		        (unsigned)status, width, height);
		return -1;
	}

	ctx->width = width;
	ctx->height = height;
	return 0;
}

static int ensure_scratch(rw_gl_ctx *ctx, size_t bytes) {
	if (ctx->scratch_cap >= bytes) return 0;
	uint8_t *r = (uint8_t *)realloc(ctx->read_scratch, bytes);
	if (!r) return -1;
	ctx->read_scratch = r;
	uint8_t *f = (uint8_t *)realloc(ctx->flip_scratch, bytes);
	if (!f) return -1;
	ctx->flip_scratch = f;
	ctx->scratch_cap = bytes;
	return 0;
}

/* ---- Public lifecycle API ---- */

rw_gl_mgr *rw_gl_mgr_create(void) {
	rw_gl_mgr *mgr = (rw_gl_mgr *)calloc(1, sizeof(*mgr));
	if (!mgr) return NULL;
	pthread_mutex_init(&mgr->mu, NULL);
	mgr->dpy = EGL_NO_DISPLAY;
	mgr->next_id = 1;
	return mgr;
}

static void destroy_ctx_locked(rw_gl_mgr *mgr, rw_gl_ctx *ctx) {
	if (!ctx->in_use) return;
	if (mgr->egl_inited && ctx->egl_ctx != EGL_NO_CONTEXT) {
		if (make_current(mgr, ctx) == 0) {
			for (size_t i = 1; i < ctx->buffers.cap; i++)
				if (ctx->buffers.items[i]) glDeleteBuffers(1, &ctx->buffers.items[i]);
			for (size_t i = 1; i < ctx->shaders.cap; i++)
				if (ctx->shaders.items[i]) glDeleteShader(ctx->shaders.items[i]);
			for (size_t i = 1; i < ctx->programs.cap; i++)
				if (ctx->programs.items[i]) glDeleteProgram(ctx->programs.items[i]);
			for (size_t i = 1; i < ctx->textures.cap; i++)
				if (ctx->textures.items[i]) glDeleteTextures(1, &ctx->textures.items[i]);
			for (size_t i = 1; i < ctx->framebuffers.cap; i++)
				if (ctx->framebuffers.items[i]) glDeleteFramebuffers(1, &ctx->framebuffers.items[i]);
			for (size_t i = 1; i < ctx->renderbuffers.cap; i++)
				if (ctx->renderbuffers.items[i]) glDeleteRenderbuffers(1, &ctx->renderbuffers.items[i]);
			for (size_t i = 1; i < ctx->vaos.cap; i++)
				if (ctx->vaos.items[i]) glDeleteVertexArrays(1, &ctx->vaos.items[i]);
			for (size_t i = 1; i < ctx->samplers.cap; i++)
				if (ctx->samplers.items[i]) glDeleteSamplers(1, &ctx->samplers.items[i]);
			if (ctx->fbo) glDeleteFramebuffers(1, &ctx->fbo);
			if (ctx->color_tex) glDeleteTextures(1, &ctx->color_tex);
			if (ctx->depth_stencil_rbo) glDeleteRenderbuffers(1, &ctx->depth_stencil_rbo);
			eglMakeCurrent(mgr->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
		}
		eglDestroyContext(mgr->dpy, ctx->egl_ctx);
	}
	free(ctx->buffers.items);
	free(ctx->shaders.items);
	free(ctx->programs.items);
	free(ctx->textures.items);
	free(ctx->framebuffers.items);
	free(ctx->renderbuffers.items);
	free(ctx->vaos.items);
	free(ctx->samplers.items);
	free(ctx->read_scratch);
	free(ctx->flip_scratch);
	memset(ctx, 0, sizeof(*ctx));
}

void rw_gl_mgr_destroy(rw_gl_mgr *mgr) {
	if (!mgr) return;
	pthread_mutex_lock(&mgr->mu);
	for (int i = 0; i < RW_GL_MAX_CTXS; i++) {
		if (mgr->ctxs[i].in_use) destroy_ctx_locked(mgr, &mgr->ctxs[i]);
	}
	/* Do not call eglTerminate() on the shared process-wide EGLDisplay. */
	mgr->dpy = EGL_NO_DISPLAY;
	mgr->egl_inited = 0;
	pthread_mutex_unlock(&mgr->mu);
	pthread_mutex_destroy(&mgr->mu);
	free(mgr);
}

int32_t rw_gl_create_ctx(rw_gl_mgr *mgr, int version, int width, int height, uint32_t flags) {
	if (!mgr) return -1;
	pthread_mutex_lock(&mgr->mu);
	if (ensure_egl(mgr) != 0) {
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}

	rw_gl_ctx *slot = NULL;
	for (int i = 0; i < RW_GL_MAX_CTXS; i++) {
		if (!mgr->ctxs[i].in_use) {
			slot = &mgr->ctxs[i];
			break;
		}
	}
	if (!slot) {
		fprintf(stderr, "[rw-gl] max contexts (%d) reached\n", RW_GL_MAX_CTXS);
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}

	int major = (version >= 2) ? 3 : 2;
	EGLint ctx_attrs[] = {
		EGL_CONTEXT_CLIENT_VERSION, major,
		EGL_NONE
	};
	EGLContext egl_ctx = eglCreateContext(mgr->dpy, mgr->cfg, EGL_NO_CONTEXT, ctx_attrs);
	if (egl_ctx == EGL_NO_CONTEXT && major == 2) {
		/* Try ES 3.0 if ES 2.0 was requested and driver prefers 3.0. */
		ctx_attrs[1] = 3;
		egl_ctx = eglCreateContext(mgr->dpy, mgr->cfg, EGL_NO_CONTEXT, ctx_attrs);
	}
	if (egl_ctx == EGL_NO_CONTEXT) {
		fprintf(stderr, "[rw-gl] eglCreateContext(ES %d) failed (err=0x%x)\n",
		        major, (unsigned)eglGetError());
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}

	memset(slot, 0, sizeof(*slot));
	slot->in_use = 1;
	slot->id = mgr->next_id++;
	slot->version = (version >= 2) ? 2 : 1;
	slot->flags = flags;
	slot->egl_ctx = egl_ctx;

	if (make_current(mgr, slot) != 0 || alloc_fbo_attachments(slot, width, height) != 0) {
		destroy_ctx_locked(mgr, slot);
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}

	slot->bound_draw_fbo = slot->fbo;
	slot->bound_read_fbo = slot->fbo;
	glBindFramebuffer(GL_FRAMEBUFFER, slot->fbo);
	glViewport(0, 0, slot->width, slot->height);
	glClearColor(0.0f, 0.0f, 0.0f, 0.0f);
	glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT);

	int32_t out_id = slot->id;
	pthread_mutex_unlock(&mgr->mu);
	return out_id;
}

int rw_gl_resize(rw_gl_mgr *mgr, int32_t ctx_id, int width, int height) {
	if (!mgr) return -1;
	pthread_mutex_lock(&mgr->mu);
	rw_gl_ctx *ctx = find_ctx(mgr, ctx_id);
	if (!ctx) {
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}
	if (width == ctx->width && height == ctx->height) {
		pthread_mutex_unlock(&mgr->mu);
		return 0;
	}
	int rc = -1;
	if (make_current(mgr, ctx) == 0) {
		rc = alloc_fbo_attachments(ctx, width, height);
	}
	pthread_mutex_unlock(&mgr->mu);
	return rc;
}

void rw_gl_destroy_ctx(rw_gl_mgr *mgr, int32_t ctx_id) {
	if (!mgr) return;
	pthread_mutex_lock(&mgr->mu);
	rw_gl_ctx *ctx = find_ctx(mgr, ctx_id);
	if (ctx) destroy_ctx_locked(mgr, ctx);
	pthread_mutex_unlock(&mgr->mu);
}

/* ---- Texture pixel preprocessing for WebGL UNPACK_FLIP_Y / PREMULTIPLY ---- */

static uint8_t *preprocess_tex_pixels(const rw_gl_ctx *ctx,
                                      const uint8_t *src,
                                      size_t byte_len,
                                      int width,
                                      int height,
                                      GLenum format,
                                      GLenum type) {
	if (!src || byte_len == 0 || width <= 0 || height <= 0) return NULL;
	if (!ctx->unpack_flip_y && !ctx->unpack_premul_alpha) return NULL;
	if (type != GL_UNSIGNED_BYTE) return NULL;
	int bpp = 0;
	if (format == GL_RGBA) bpp = 4;
	else if (format == GL_RGB) bpp = 3;
	else if (format == GL_LUMINANCE_ALPHA) bpp = 2;
	else if (format == GL_ALPHA || format == GL_LUMINANCE || format == GL_RED) bpp = 1;
	else return NULL;

	size_t row_bytes = (size_t)width * (size_t)bpp;
	if (row_bytes * (size_t)height > byte_len) return NULL;

	uint8_t *tmp = (uint8_t *)malloc(byte_len);
	if (!tmp) return NULL;

	if (ctx->unpack_flip_y) {
		for (int y = 0; y < height; y++) {
			memcpy(tmp + (size_t)y * row_bytes,
			       src + (size_t)(height - 1 - y) * row_bytes,
			       row_bytes);
		}
	} else {
		memcpy(tmp, src, byte_len);
	}

	if (ctx->unpack_premul_alpha && bpp == 4) {
		size_t px = (size_t)width * (size_t)height;
		for (size_t i = 0; i < px; i++) {
			uint8_t *p = tmp + i * 4;
			unsigned a = p[3];
			p[0] = (uint8_t)((p[0] * a + 127u) / 255u);
			p[1] = (uint8_t)((p[1] * a + 127u) / 255u);
			p[2] = (uint8_t)((p[2] * a + 127u) / 255u);
		}
	}
	return tmp;
}

/* ---- Batched binary command stream executor ---- */

int rw_gl_exec_batch(rw_gl_mgr *mgr, int32_t ctx_id, const uint8_t *cmd_buf, size_t len) {
	if (!mgr || !cmd_buf || len < RW_GL_CMD_HDR_LEN) return -1;

	rw_bin_reader r = { cmd_buf, len, 0 };
	uint32_t magic = 0;
	uint16_t ver = 0, reserved = 0;
	if (rd_u32(&r, &magic) != 0 || rd_u16(&r, &ver) != 0 || rd_u16(&r, &reserved) != 0) {
		return -1;
	}
	if (magic != RW_GL_CMD_MAGIC || ver != RW_GL_CMD_VERSION) {
		fprintf(stderr, "[rw-gl] bad batch header magic=0x%08x ver=%u\n", magic, ver);
		return -1;
	}

	pthread_mutex_lock(&mgr->mu);
	rw_gl_ctx *ctx = find_ctx(mgr, ctx_id);
	if (!ctx || make_current(mgr, ctx) != 0) {
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}

	int rc = 0;
	while (r.pos < r.len) {
		uint8_t op = 0;
		if (rd_u8(&r, &op) != 0) { rc = -1; break; }

		switch ((rw_gl_cmd_op)op) {
		/* ---- State ---- */
		case RW_GL_OP_VIEWPORT: {
			int32_t x, y, w, h;
			if (rd_i32(&r, &x) || rd_i32(&r, &y) || rd_i32(&r, &w) || rd_i32(&r, &h)) { rc = -1; break; }
			glViewport(x, y, w, h);
			break;
		}
		case RW_GL_OP_SCISSOR: {
			int32_t x, y, w, h;
			if (rd_i32(&r, &x) || rd_i32(&r, &y) || rd_i32(&r, &w) || rd_i32(&r, &h)) { rc = -1; break; }
			glScissor(x, y, w, h);
			break;
		}
		case RW_GL_OP_CLEAR_COLOR: {
			float cr, cg, cb, ca;
			if (rd_f32(&r, &cr) || rd_f32(&r, &cg) || rd_f32(&r, &cb) || rd_f32(&r, &ca)) { rc = -1; break; }
			glClearColor(cr, cg, cb, ca);
			break;
		}
		case RW_GL_OP_CLEAR_DEPTH: {
			float d;
			if (rd_f32(&r, &d)) { rc = -1; break; }
			glClearDepthf(d);
			break;
		}
		case RW_GL_OP_CLEAR_STENCIL: {
			int32_t s;
			if (rd_i32(&r, &s)) { rc = -1; break; }
			glClearStencil(s);
			break;
		}
		case RW_GL_OP_CLEAR: {
			uint32_t mask;
			if (rd_u32(&r, &mask)) { rc = -1; break; }
			glClear(mask);
			break;
		}
		case RW_GL_OP_ENABLE: {
			uint32_t cap;
			if (rd_u32(&r, &cap)) { rc = -1; break; }
			glEnable(cap);
			break;
		}
		case RW_GL_OP_DISABLE: {
			uint32_t cap;
			if (rd_u32(&r, &cap)) { rc = -1; break; }
			glDisable(cap);
			break;
		}
		case RW_GL_OP_COLOR_MASK: {
			uint8_t cr, cg, cb, ca;
			if (rd_u8(&r, &cr) || rd_u8(&r, &cg) || rd_u8(&r, &cb) || rd_u8(&r, &ca)) { rc = -1; break; }
			glColorMask(cr ? GL_TRUE : GL_FALSE, cg ? GL_TRUE : GL_FALSE,
			            cb ? GL_TRUE : GL_FALSE, ca ? GL_TRUE : GL_FALSE);
			break;
		}
		case RW_GL_OP_DEPTH_MASK: {
			uint8_t fl;
			if (rd_u8(&r, &fl)) { rc = -1; break; }
			glDepthMask(fl ? GL_TRUE : GL_FALSE);
			break;
		}
		case RW_GL_OP_DEPTH_FUNC: {
			uint32_t fn;
			if (rd_u32(&r, &fn)) { rc = -1; break; }
			glDepthFunc(fn);
			break;
		}
		case RW_GL_OP_DEPTH_RANGE: {
			float zn, zf;
			if (rd_f32(&r, &zn) || rd_f32(&r, &zf)) { rc = -1; break; }
			glDepthRangef(zn, zf);
			break;
		}
		case RW_GL_OP_CULL_FACE: {
			uint32_t mode;
			if (rd_u32(&r, &mode)) { rc = -1; break; }
			glCullFace(mode);
			break;
		}
		case RW_GL_OP_FRONT_FACE: {
			uint32_t mode;
			if (rd_u32(&r, &mode)) { rc = -1; break; }
			glFrontFace(mode);
			break;
		}
		case RW_GL_OP_BLEND_FUNC: {
			uint32_t sf, df;
			if (rd_u32(&r, &sf) || rd_u32(&r, &df)) { rc = -1; break; }
			glBlendFunc(sf, df);
			break;
		}
		case RW_GL_OP_BLEND_FUNC_SEPARATE: {
			uint32_t sr, dr, sa, da;
			if (rd_u32(&r, &sr) || rd_u32(&r, &dr) || rd_u32(&r, &sa) || rd_u32(&r, &da)) { rc = -1; break; }
			glBlendFuncSeparate(sr, dr, sa, da);
			break;
		}
		case RW_GL_OP_BLEND_EQUATION: {
			uint32_t mode;
			if (rd_u32(&r, &mode)) { rc = -1; break; }
			glBlendEquation(mode);
			break;
		}
		case RW_GL_OP_BLEND_EQUATION_SEPARATE: {
			uint32_t mr, ma;
			if (rd_u32(&r, &mr) || rd_u32(&r, &ma)) { rc = -1; break; }
			glBlendEquationSeparate(mr, ma);
			break;
		}
		case RW_GL_OP_BLEND_COLOR: {
			float cr, cg, cb, ca;
			if (rd_f32(&r, &cr) || rd_f32(&r, &cg) || rd_f32(&r, &cb) || rd_f32(&r, &ca)) { rc = -1; break; }
			glBlendColor(cr, cg, cb, ca);
			break;
		}
		case RW_GL_OP_STENCIL_FUNC: {
			uint32_t fn, mask; int32_t ref;
			if (rd_u32(&r, &fn) || rd_i32(&r, &ref) || rd_u32(&r, &mask)) { rc = -1; break; }
			glStencilFunc(fn, ref, mask);
			break;
		}
		case RW_GL_OP_STENCIL_FUNC_SEPARATE: {
			uint32_t face, fn, mask; int32_t ref;
			if (rd_u32(&r, &face) || rd_u32(&r, &fn) || rd_i32(&r, &ref) || rd_u32(&r, &mask)) { rc = -1; break; }
			glStencilFuncSeparate(face, fn, ref, mask);
			break;
		}
		case RW_GL_OP_STENCIL_OP: {
			uint32_t f, zf, zp;
			if (rd_u32(&r, &f) || rd_u32(&r, &zf) || rd_u32(&r, &zp)) { rc = -1; break; }
			glStencilOp(f, zf, zp);
			break;
		}
		case RW_GL_OP_STENCIL_OP_SEPARATE: {
			uint32_t face, f, zf, zp;
			if (rd_u32(&r, &face) || rd_u32(&r, &f) || rd_u32(&r, &zf) || rd_u32(&r, &zp)) { rc = -1; break; }
			glStencilOpSeparate(face, f, zf, zp);
			break;
		}
		case RW_GL_OP_STENCIL_MASK: {
			uint32_t mask;
			if (rd_u32(&r, &mask)) { rc = -1; break; }
			glStencilMask(mask);
			break;
		}
		case RW_GL_OP_STENCIL_MASK_SEPARATE: {
			uint32_t face, mask;
			if (rd_u32(&r, &face) || rd_u32(&r, &mask)) { rc = -1; break; }
			glStencilMaskSeparate(face, mask);
			break;
		}
		case RW_GL_OP_PIXEL_STOREI: {
			uint32_t pname; int32_t param;
			if (rd_u32(&r, &pname) || rd_i32(&r, &param)) { rc = -1; break; }
			if (pname == GL_UNPACK_FLIP_Y_WEBGL) {
				ctx->unpack_flip_y = param ? 1 : 0;
			} else if (pname == GL_UNPACK_PREMULTIPLY_ALPHA_WEBGL) {
				ctx->unpack_premul_alpha = param ? 1 : 0;
			} else if (pname == GL_UNPACK_COLORSPACE_CONVERSION_WEBGL) {
				/* Accepted WebGL enum, no-op in linear GLES upload. */
			} else {
				glPixelStorei(pname, param);
			}
			break;
		}
		case RW_GL_OP_LINE_WIDTH: {
			float w;
			if (rd_f32(&r, &w)) { rc = -1; break; }
			glLineWidth(w);
			break;
		}
		case RW_GL_OP_POLYGON_OFFSET: {
			float fac, units;
			if (rd_f32(&r, &fac) || rd_f32(&r, &units)) { rc = -1; break; }
			glPolygonOffset(fac, units);
			break;
		}
		case RW_GL_OP_FLUSH:
			glFlush();
			break;
		case RW_GL_OP_FINISH:
			glFinish();
			break;

		/* ---- Buffers ---- */
		case RW_GL_OP_CREATE_BUFFER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = 0;
			glGenBuffers(1, &h);
			htbl_set(&ctx->buffers, js_id, h);
			break;
		}
		case RW_GL_OP_DELETE_BUFFER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_take(&ctx->buffers, js_id);
			if (h) glDeleteBuffers(1, &h);
			break;
		}
		case RW_GL_OP_BIND_BUFFER: {
			uint32_t target, js_id;
			if (rd_u32(&r, &target) || rd_u32(&r, &js_id)) { rc = -1; break; }
			glBindBuffer(target, htbl_get(&ctx->buffers, js_id));
			break;
		}
		case RW_GL_OP_BUFFER_DATA: {
			uint32_t target, usage, byte_len;
			uint8_t has_data;
			if (rd_u32(&r, &target) || rd_u32(&r, &usage) ||
			    rd_u32(&r, &byte_len) || rd_u8(&r, &has_data)) { rc = -1; break; }
			const uint8_t *data = NULL;
			if (has_data) {
				if (rd_bytes(&r, byte_len, &data) != 0) { rc = -1; break; }
			}
			glBufferData(target, (GLsizeiptr)byte_len, data, usage);
			break;
		}
		case RW_GL_OP_BUFFER_SUB_DATA: {
			uint32_t target, offset, byte_len;
			if (rd_u32(&r, &target) || rd_u32(&r, &offset) || rd_u32(&r, &byte_len)) { rc = -1; break; }
			const uint8_t *data = NULL;
			if (rd_bytes(&r, byte_len, &data) != 0) { rc = -1; break; }
			glBufferSubData(target, (GLintptr)offset, (GLsizeiptr)byte_len, data);
			break;
		}
		case RW_GL_OP_BIND_BUFFER_BASE: {
			uint32_t target, index, js_id;
			if (rd_u32(&r, &target) || rd_u32(&r, &index) || rd_u32(&r, &js_id)) { rc = -1; break; }
			glBindBufferBase(target, index, htbl_get(&ctx->buffers, js_id));
			break;
		}
		case RW_GL_OP_BIND_BUFFER_RANGE: {
			uint32_t target, index, js_id, offset, size;
			if (rd_u32(&r, &target) || rd_u32(&r, &index) || rd_u32(&r, &js_id) ||
			    rd_u32(&r, &offset) || rd_u32(&r, &size)) { rc = -1; break; }
			glBindBufferRange(target, index, htbl_get(&ctx->buffers, js_id),
			                  (GLintptr)offset, (GLsizeiptr)size);
			break;
		}

		/* ---- Shaders & Programs ---- */
		case RW_GL_OP_CREATE_SHADER: {
			uint32_t js_id, type;
			if (rd_u32(&r, &js_id) || rd_u32(&r, &type)) { rc = -1; break; }
			GLuint h = glCreateShader(type);
			htbl_set(&ctx->shaders, js_id, h);
			break;
		}
		case RW_GL_OP_DELETE_SHADER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_take(&ctx->shaders, js_id);
			if (h) glDeleteShader(h);
			break;
		}
		case RW_GL_OP_SHADER_SOURCE: {
			uint32_t js_id, byte_len;
			if (rd_u32(&r, &js_id) || rd_u32(&r, &byte_len)) { rc = -1; break; }
			const uint8_t *src = NULL;
			if (rd_bytes(&r, byte_len, &src) != 0) { rc = -1; break; }
			GLuint h = htbl_get(&ctx->shaders, js_id);
			if (h) {
				const GLchar *s = (const GLchar *)src;
				GLint slen = (GLint)byte_len;
				glShaderSource(h, 1, &s, &slen);
			}
			break;
		}
		case RW_GL_OP_COMPILE_SHADER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_get(&ctx->shaders, js_id);
			if (h) glCompileShader(h);
			break;
		}
		case RW_GL_OP_CREATE_PROGRAM: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = glCreateProgram();
			htbl_set(&ctx->programs, js_id, h);
			break;
		}
		case RW_GL_OP_DELETE_PROGRAM: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_take(&ctx->programs, js_id);
			if (h) glDeleteProgram(h);
			break;
		}
		case RW_GL_OP_ATTACH_SHADER: {
			uint32_t pid, sid;
			if (rd_u32(&r, &pid) || rd_u32(&r, &sid)) { rc = -1; break; }
			GLuint ph = htbl_get(&ctx->programs, pid);
			GLuint sh = htbl_get(&ctx->shaders, sid);
			if (ph && sh) glAttachShader(ph, sh);
			break;
		}
		case RW_GL_OP_DETACH_SHADER: {
			uint32_t pid, sid;
			if (rd_u32(&r, &pid) || rd_u32(&r, &sid)) { rc = -1; break; }
			GLuint ph = htbl_get(&ctx->programs, pid);
			GLuint sh = htbl_get(&ctx->shaders, sid);
			if (ph && sh) glDetachShader(ph, sh);
			break;
		}
		case RW_GL_OP_LINK_PROGRAM: {
			uint32_t pid;
			if (rd_u32(&r, &pid)) { rc = -1; break; }
			GLuint ph = htbl_get(&ctx->programs, pid);
			if (ph) glLinkProgram(ph);
			break;
		}
		case RW_GL_OP_USE_PROGRAM: {
			uint32_t pid;
			if (rd_u32(&r, &pid)) { rc = -1; break; }
			glUseProgram(htbl_get(&ctx->programs, pid));
			break;
		}
		case RW_GL_OP_BIND_ATTRIB_LOCATION: {
			uint32_t pid, idx, nlen;
			if (rd_u32(&r, &pid) || rd_u32(&r, &idx) || rd_u32(&r, &nlen)) { rc = -1; break; }
			const uint8_t *nb = NULL;
			if (rd_bytes(&r, nlen, &nb) != 0) { rc = -1; break; }
			GLuint ph = htbl_get(&ctx->programs, pid);
			if (ph && nlen < 1024) {
				char tmp[1024];
				memcpy(tmp, nb, nlen);
				tmp[nlen] = '\0';
				glBindAttribLocation(ph, idx, tmp);
			}
			break;
		}
		case RW_GL_OP_UNIFORM_BLOCK_BINDING: {
			uint32_t pid, bidx, bind;
			if (rd_u32(&r, &pid) || rd_u32(&r, &bidx) || rd_u32(&r, &bind)) { rc = -1; break; }
			GLuint ph = htbl_get(&ctx->programs, pid);
			if (ph) glUniformBlockBinding(ph, bidx, bind);
			break;
		}

		/* ---- Uniforms ---- */
		case RW_GL_OP_UNIFORM_1I: {
			int32_t loc, v0;
			if (rd_i32(&r, &loc) || rd_i32(&r, &v0)) { rc = -1; break; }
			glUniform1i(loc, v0);
			break;
		}
		case RW_GL_OP_UNIFORM_2I: {
			int32_t loc, v0, v1;
			if (rd_i32(&r, &loc) || rd_i32(&r, &v0) || rd_i32(&r, &v1)) { rc = -1; break; }
			glUniform2i(loc, v0, v1);
			break;
		}
		case RW_GL_OP_UNIFORM_3I: {
			int32_t loc, v0, v1, v2;
			if (rd_i32(&r, &loc) || rd_i32(&r, &v0) || rd_i32(&r, &v1) || rd_i32(&r, &v2)) { rc = -1; break; }
			glUniform3i(loc, v0, v1, v2);
			break;
		}
		case RW_GL_OP_UNIFORM_4I: {
			int32_t loc, v0, v1, v2, v3;
			if (rd_i32(&r, &loc) || rd_i32(&r, &v0) || rd_i32(&r, &v1) ||
			    rd_i32(&r, &v2) || rd_i32(&r, &v3)) { rc = -1; break; }
			glUniform4i(loc, v0, v1, v2, v3);
			break;
		}
		case RW_GL_OP_UNIFORM_1F: {
			int32_t loc; float v0;
			if (rd_i32(&r, &loc) || rd_f32(&r, &v0)) { rc = -1; break; }
			glUniform1f(loc, v0);
			break;
		}
		case RW_GL_OP_UNIFORM_2F: {
			int32_t loc; float v0, v1;
			if (rd_i32(&r, &loc) || rd_f32(&r, &v0) || rd_f32(&r, &v1)) { rc = -1; break; }
			glUniform2f(loc, v0, v1);
			break;
		}
		case RW_GL_OP_UNIFORM_3F: {
			int32_t loc; float v0, v1, v2;
			if (rd_i32(&r, &loc) || rd_f32(&r, &v0) || rd_f32(&r, &v1) || rd_f32(&r, &v2)) { rc = -1; break; }
			glUniform3f(loc, v0, v1, v2);
			break;
		}
		case RW_GL_OP_UNIFORM_4F: {
			int32_t loc; float v0, v1, v2, v3;
			if (rd_i32(&r, &loc) || rd_f32(&r, &v0) || rd_f32(&r, &v1) ||
			    rd_f32(&r, &v2) || rd_f32(&r, &v3)) { rc = -1; break; }
			glUniform4f(loc, v0, v1, v2, v3);
			break;
		}
		case RW_GL_OP_UNIFORM_FV: {
			int32_t loc; uint8_t comp; uint32_t count;
			if (rd_i32(&r, &loc) || rd_u8(&r, &comp) || rd_u32(&r, &count)) { rc = -1; break; }
			if (comp < 1 || comp > 4 || count > 65536u) { rc = -1; break; }
			size_t bytes = (size_t)comp * (size_t)count * sizeof(float);
			const uint8_t *raw = NULL;
			if (rd_bytes(&r, bytes, &raw) != 0) { rc = -1; break; }
			float *tmp = (float *)malloc(bytes);
			if (!tmp) { rc = -1; break; }
			memcpy(tmp, raw, bytes);
			if (comp == 1) glUniform1fv(loc, (GLsizei)count, tmp);
			else if (comp == 2) glUniform2fv(loc, (GLsizei)count, tmp);
			else if (comp == 3) glUniform3fv(loc, (GLsizei)count, tmp);
			else glUniform4fv(loc, (GLsizei)count, tmp);
			free(tmp);
			break;
		}
		case RW_GL_OP_UNIFORM_IV: {
			int32_t loc; uint8_t comp; uint32_t count;
			if (rd_i32(&r, &loc) || rd_u8(&r, &comp) || rd_u32(&r, &count)) { rc = -1; break; }
			if (comp < 1 || comp > 4 || count > 65536u) { rc = -1; break; }
			size_t bytes = (size_t)comp * (size_t)count * sizeof(int32_t);
			const uint8_t *raw = NULL;
			if (rd_bytes(&r, bytes, &raw) != 0) { rc = -1; break; }
			int32_t *tmp = (int32_t *)malloc(bytes);
			if (!tmp) { rc = -1; break; }
			memcpy(tmp, raw, bytes);
			if (comp == 1) glUniform1iv(loc, (GLsizei)count, tmp);
			else if (comp == 2) glUniform2iv(loc, (GLsizei)count, tmp);
			else if (comp == 3) glUniform3iv(loc, (GLsizei)count, tmp);
			else glUniform4iv(loc, (GLsizei)count, tmp);
			free(tmp);
			break;
		}
		case RW_GL_OP_UNIFORM_MATRIX_FV: {
			int32_t loc; uint8_t dim, transp; uint32_t count;
			if (rd_i32(&r, &loc) || rd_u8(&r, &dim) || rd_u8(&r, &transp) || rd_u32(&r, &count)) { rc = -1; break; }
			if (dim < 2 || dim > 4 || count > 16384u) { rc = -1; break; }
			size_t bytes = (size_t)dim * (size_t)dim * (size_t)count * sizeof(float);
			const uint8_t *raw = NULL;
			if (rd_bytes(&r, bytes, &raw) != 0) { rc = -1; break; }
			float *tmp = (float *)malloc(bytes);
			if (!tmp) { rc = -1; break; }
			memcpy(tmp, raw, bytes);
			GLboolean tr = transp ? GL_TRUE : GL_FALSE;
			if (dim == 2) glUniformMatrix2fv(loc, (GLsizei)count, tr, tmp);
			else if (dim == 3) glUniformMatrix3fv(loc, (GLsizei)count, tr, tmp);
			else glUniformMatrix4fv(loc, (GLsizei)count, tr, tmp);
			free(tmp);
			break;
		}
		case RW_GL_OP_UNIFORM_1UI: {
			int32_t loc; uint32_t v0;
			if (rd_i32(&r, &loc) || rd_u32(&r, &v0)) { rc = -1; break; }
			glUniform1ui(loc, v0);
			break;
		}
		case RW_GL_OP_UNIFORM_2UI: {
			int32_t loc; uint32_t v0, v1;
			if (rd_i32(&r, &loc) || rd_u32(&r, &v0) || rd_u32(&r, &v1)) { rc = -1; break; }
			glUniform2ui(loc, v0, v1);
			break;
		}
		case RW_GL_OP_UNIFORM_3UI: {
			int32_t loc; uint32_t v0, v1, v2;
			if (rd_i32(&r, &loc) || rd_u32(&r, &v0) || rd_u32(&r, &v1) || rd_u32(&r, &v2)) { rc = -1; break; }
			glUniform3ui(loc, v0, v1, v2);
			break;
		}
		case RW_GL_OP_UNIFORM_4UI: {
			int32_t loc; uint32_t v0, v1, v2, v3;
			if (rd_i32(&r, &loc) || rd_u32(&r, &v0) || rd_u32(&r, &v1) ||
			    rd_u32(&r, &v2) || rd_u32(&r, &v3)) { rc = -1; break; }
			glUniform4ui(loc, v0, v1, v2, v3);
			break;
		}
		case RW_GL_OP_UNIFORM_UIV: {
			int32_t loc; uint8_t comp; uint32_t count;
			if (rd_i32(&r, &loc) || rd_u8(&r, &comp) || rd_u32(&r, &count)) { rc = -1; break; }
			if (comp < 1 || comp > 4 || count > 65536u) { rc = -1; break; }
			size_t bytes = (size_t)comp * (size_t)count * sizeof(uint32_t);
			const uint8_t *raw = NULL;
			if (rd_bytes(&r, bytes, &raw) != 0) { rc = -1; break; }
			uint32_t *tmp = (uint32_t *)malloc(bytes);
			if (!tmp) { rc = -1; break; }
			memcpy(tmp, raw, bytes);
			if (comp == 1) glUniform1uiv(loc, (GLsizei)count, tmp);
			else if (comp == 2) glUniform2uiv(loc, (GLsizei)count, tmp);
			else if (comp == 3) glUniform3uiv(loc, (GLsizei)count, tmp);
			else glUniform4uiv(loc, (GLsizei)count, tmp);
			free(tmp);
			break;
		}

		/* ---- Vertex Arrays & Attributes ---- */
		case RW_GL_OP_CREATE_VAO: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = 0;
			glGenVertexArrays(1, &h);
			htbl_set(&ctx->vaos, js_id, h);
			break;
		}
		case RW_GL_OP_DELETE_VAO: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_take(&ctx->vaos, js_id);
			if (h) glDeleteVertexArrays(1, &h);
			break;
		}
		case RW_GL_OP_BIND_VAO: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			glBindVertexArray(htbl_get(&ctx->vaos, js_id));
			break;
		}
		case RW_GL_OP_ENABLE_VERTEX_ATTRIB: {
			uint32_t idx;
			if (rd_u32(&r, &idx)) { rc = -1; break; }
			glEnableVertexAttribArray(idx);
			break;
		}
		case RW_GL_OP_DISABLE_VERTEX_ATTRIB: {
			uint32_t idx;
			if (rd_u32(&r, &idx)) { rc = -1; break; }
			glDisableVertexAttribArray(idx);
			break;
		}
		case RW_GL_OP_VERTEX_ATTRIB_POINTER: {
			uint32_t idx, type, offset; int32_t size, stride; uint8_t norm;
			if (rd_u32(&r, &idx) || rd_i32(&r, &size) || rd_u32(&r, &type) ||
			    rd_u8(&r, &norm) || rd_i32(&r, &stride) || rd_u32(&r, &offset)) { rc = -1; break; }
			glVertexAttribPointer(idx, size, type, norm ? GL_TRUE : GL_FALSE,
			                      stride, (const void *)(uintptr_t)offset);
			break;
		}
		case RW_GL_OP_VERTEX_ATTRIB_IPOINTER: {
			uint32_t idx, type, offset; int32_t size, stride;
			if (rd_u32(&r, &idx) || rd_i32(&r, &size) || rd_u32(&r, &type) ||
			    rd_i32(&r, &stride) || rd_u32(&r, &offset)) { rc = -1; break; }
			glVertexAttribIPointer(idx, size, type, stride, (const void *)(uintptr_t)offset);
			break;
		}
		case RW_GL_OP_VERTEX_ATTRIB_DIVISOR: {
			uint32_t idx, div;
			if (rd_u32(&r, &idx) || rd_u32(&r, &div)) { rc = -1; break; }
			glVertexAttribDivisor(idx, div);
			break;
		}
		case RW_GL_OP_VERTEX_ATTRIB_4F: {
			uint32_t idx; float x, y, z, w;
			if (rd_u32(&r, &idx) || rd_f32(&r, &x) || rd_f32(&r, &y) ||
			    rd_f32(&r, &z) || rd_f32(&r, &w)) { rc = -1; break; }
			glVertexAttrib4f(idx, x, y, z, w);
			break;
		}

		/* ---- Textures & Samplers ---- */
		case RW_GL_OP_CREATE_TEXTURE: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = 0;
			glGenTextures(1, &h);
			htbl_set(&ctx->textures, js_id, h);
			break;
		}
		case RW_GL_OP_DELETE_TEXTURE: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_take(&ctx->textures, js_id);
			if (h) glDeleteTextures(1, &h);
			break;
		}
		case RW_GL_OP_ACTIVE_TEXTURE: {
			uint32_t unit;
			if (rd_u32(&r, &unit)) { rc = -1; break; }
			glActiveTexture(unit);
			break;
		}
		case RW_GL_OP_BIND_TEXTURE: {
			uint32_t target, js_id;
			if (rd_u32(&r, &target) || rd_u32(&r, &js_id)) { rc = -1; break; }
			glBindTexture(target, htbl_get(&ctx->textures, js_id));
			break;
		}
		case RW_GL_OP_TEX_IMAGE_2D: {
			uint32_t target, fmt, type, byte_len;
			int32_t level, ifmt, w, h, border;
			uint8_t has_data;
			if (rd_u32(&r, &target) || rd_i32(&r, &level) || rd_i32(&r, &ifmt) ||
			    rd_i32(&r, &w) || rd_i32(&r, &h) || rd_i32(&r, &border) ||
			    rd_u32(&r, &fmt) || rd_u32(&r, &type) ||
			    rd_u32(&r, &byte_len) || rd_u8(&r, &has_data)) { rc = -1; break; }
			const uint8_t *data = NULL;
			if (has_data) {
				if (rd_bytes(&r, byte_len, &data) != 0) { rc = -1; break; }
			}
			uint8_t *pre = preprocess_tex_pixels(ctx, data, byte_len, w, h, fmt, type);
			glTexImage2D(target, level, ifmt, w, h, border, fmt, type, pre ? pre : data);
			free(pre);
			break;
		}
		case RW_GL_OP_TEX_SUB_IMAGE_2D: {
			uint32_t target, fmt, type, byte_len;
			int32_t level, xoff, yoff, w, h;
			if (rd_u32(&r, &target) || rd_i32(&r, &level) || rd_i32(&r, &xoff) ||
			    rd_i32(&r, &yoff) || rd_i32(&r, &w) || rd_i32(&r, &h) ||
			    rd_u32(&r, &fmt) || rd_u32(&r, &type) || rd_u32(&r, &byte_len)) { rc = -1; break; }
			const uint8_t *data = NULL;
			if (rd_bytes(&r, byte_len, &data) != 0) { rc = -1; break; }
			uint8_t *pre = preprocess_tex_pixels(ctx, data, byte_len, w, h, fmt, type);
			glTexSubImage2D(target, level, xoff, yoff, w, h, fmt, type, pre ? pre : data);
			free(pre);
			break;
		}
		case RW_GL_OP_TEX_PARAMETERI: {
			uint32_t target, pname; int32_t param;
			if (rd_u32(&r, &target) || rd_u32(&r, &pname) || rd_i32(&r, &param)) { rc = -1; break; }
			glTexParameteri(target, pname, param);
			break;
		}
		case RW_GL_OP_TEX_PARAMETERF: {
			uint32_t target, pname; float param;
			if (rd_u32(&r, &target) || rd_u32(&r, &pname) || rd_f32(&r, &param)) { rc = -1; break; }
			glTexParameterf(target, pname, param);
			break;
		}
		case RW_GL_OP_GENERATE_MIPMAP: {
			uint32_t target;
			if (rd_u32(&r, &target)) { rc = -1; break; }
			glGenerateMipmap(target);
			break;
		}
		case RW_GL_OP_TEX_STORAGE_2D: {
			uint32_t target, ifmt; int32_t levels, w, h;
			if (rd_u32(&r, &target) || rd_i32(&r, &levels) || rd_u32(&r, &ifmt) ||
			    rd_i32(&r, &w) || rd_i32(&r, &h)) { rc = -1; break; }
			glTexStorage2D(target, levels, ifmt, w, h);
			break;
		}
		case RW_GL_OP_CREATE_SAMPLER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = 0;
			glGenSamplers(1, &h);
			htbl_set(&ctx->samplers, js_id, h);
			break;
		}
		case RW_GL_OP_DELETE_SAMPLER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_take(&ctx->samplers, js_id);
			if (h) glDeleteSamplers(1, &h);
			break;
		}
		case RW_GL_OP_BIND_SAMPLER: {
			uint32_t unit, js_id;
			if (rd_u32(&r, &unit) || rd_u32(&r, &js_id)) { rc = -1; break; }
			glBindSampler(unit, htbl_get(&ctx->samplers, js_id));
			break;
		}
		case RW_GL_OP_SAMPLER_PARAMETERI: {
			uint32_t js_id, pname; int32_t param;
			if (rd_u32(&r, &js_id) || rd_u32(&r, &pname) || rd_i32(&r, &param)) { rc = -1; break; }
			GLuint h = htbl_get(&ctx->samplers, js_id);
			if (h) glSamplerParameteri(h, pname, param);
			break;
		}
		case RW_GL_OP_SAMPLER_PARAMETERF: {
			uint32_t js_id, pname; float param;
			if (rd_u32(&r, &js_id) || rd_u32(&r, &pname) || rd_f32(&r, &param)) { rc = -1; break; }
			GLuint h = htbl_get(&ctx->samplers, js_id);
			if (h) glSamplerParameterf(h, pname, param);
			break;
		}

		/* ---- Framebuffers & Renderbuffers ---- */
		case RW_GL_OP_CREATE_FRAMEBUFFER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = 0;
			glGenFramebuffers(1, &h);
			htbl_set(&ctx->framebuffers, js_id, h);
			break;
		}
		case RW_GL_OP_DELETE_FRAMEBUFFER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_take(&ctx->framebuffers, js_id);
			if (h) glDeleteFramebuffers(1, &h);
			break;
		}
		case RW_GL_OP_BIND_FRAMEBUFFER: {
			uint32_t target, js_id;
			if (rd_u32(&r, &target) || rd_u32(&r, &js_id)) { rc = -1; break; }
			/* js_id == 0 represents the canvas default drawing buffer (ctx->fbo). */
			GLuint h = (js_id == 0) ? ctx->fbo : htbl_get(&ctx->framebuffers, js_id);
			glBindFramebuffer(target, h);
			if (target == GL_FRAMEBUFFER || target == GL_DRAW_FRAMEBUFFER) ctx->bound_draw_fbo = h;
			if (target == GL_FRAMEBUFFER || target == GL_READ_FRAMEBUFFER) ctx->bound_read_fbo = h;
			break;
		}
		case RW_GL_OP_FRAMEBUFFER_TEXTURE_2D: {
			uint32_t target, att, textarget, tid; int32_t level;
			if (rd_u32(&r, &target) || rd_u32(&r, &att) || rd_u32(&r, &textarget) ||
			    rd_u32(&r, &tid) || rd_i32(&r, &level)) { rc = -1; break; }
			glFramebufferTexture2D(target, att, textarget, htbl_get(&ctx->textures, tid), level);
			break;
		}
		case RW_GL_OP_CREATE_RENDERBUFFER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = 0;
			glGenRenderbuffers(1, &h);
			htbl_set(&ctx->renderbuffers, js_id, h);
			break;
		}
		case RW_GL_OP_DELETE_RENDERBUFFER: {
			uint32_t js_id;
			if (rd_u32(&r, &js_id)) { rc = -1; break; }
			GLuint h = htbl_take(&ctx->renderbuffers, js_id);
			if (h) glDeleteRenderbuffers(1, &h);
			break;
		}
		case RW_GL_OP_BIND_RENDERBUFFER: {
			uint32_t target, js_id;
			if (rd_u32(&r, &target) || rd_u32(&r, &js_id)) { rc = -1; break; }
			glBindRenderbuffer(target, htbl_get(&ctx->renderbuffers, js_id));
			break;
		}
		case RW_GL_OP_RENDERBUFFER_STORAGE: {
			uint32_t target, ifmt; int32_t w, h;
			if (rd_u32(&r, &target) || rd_u32(&r, &ifmt) || rd_i32(&r, &w) || rd_i32(&r, &h)) { rc = -1; break; }
			if (ifmt == GL_DEPTH_STENCIL_WEBGL) ifmt = GL_DEPTH24_STENCIL8;
			glRenderbufferStorage(target, ifmt, w, h);
			break;
		}
		case RW_GL_OP_FRAMEBUFFER_RENDERBUFFER: {
			uint32_t target, att, rbt, rbid;
			if (rd_u32(&r, &target) || rd_u32(&r, &att) || rd_u32(&r, &rbt) || rd_u32(&r, &rbid)) { rc = -1; break; }
			glFramebufferRenderbuffer(target, att, rbt, htbl_get(&ctx->renderbuffers, rbid));
			break;
		}
		case RW_GL_OP_DRAW_BUFFERS: {
			uint32_t count;
			if (rd_u32(&r, &count) || count > 32u) { rc = -1; break; }
			GLenum bufs[32];
			for (uint32_t i = 0; i < count; i++) {
				uint32_t b = 0;
				if (rd_u32(&r, &b)) { rc = -1; break; }
				/* Map GL_BACK (0x0405) on default FBO to GL_COLOR_ATTACHMENT0. */
				if (b == 0x0405u && ctx->bound_draw_fbo == ctx->fbo) b = GL_COLOR_ATTACHMENT0;
				bufs[i] = b;
			}
			if (rc == 0) glDrawBuffers((GLsizei)count, bufs);
			break;
		}
		case RW_GL_OP_BLIT_FRAMEBUFFER: {
			int32_t sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1;
			uint32_t mask, filter;
			if (rd_i32(&r, &sx0) || rd_i32(&r, &sy0) || rd_i32(&r, &sx1) || rd_i32(&r, &sy1) ||
			    rd_i32(&r, &dx0) || rd_i32(&r, &dy0) || rd_i32(&r, &dx1) || rd_i32(&r, &dy1) ||
			    rd_u32(&r, &mask) || rd_u32(&r, &filter)) { rc = -1; break; }
			glBlitFramebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter);
			break;
		}
		case RW_GL_OP_READ_BUFFER: {
			uint32_t src;
			if (rd_u32(&r, &src)) { rc = -1; break; }
			/* Map GL_BACK (0x0405) on default FBO to GL_COLOR_ATTACHMENT0. */
			if (src == 0x0405u && ctx->bound_read_fbo == ctx->fbo) src = GL_COLOR_ATTACHMENT0;
			glReadBuffer(src);
			break;
		}
		case RW_GL_OP_RENDERBUFFER_STORAGE_MULTISAMPLE: {
			uint32_t target, ifmt; int32_t samples, w, h;
			if (rd_u32(&r, &target) || rd_i32(&r, &samples) || rd_u32(&r, &ifmt) ||
			    rd_i32(&r, &w) || rd_i32(&r, &h)) { rc = -1; break; }
			if (ifmt == GL_DEPTH_STENCIL_WEBGL) ifmt = GL_DEPTH24_STENCIL8;
			glRenderbufferStorageMultisample(target, samples, ifmt, w, h);
			break;
		}
		case RW_GL_OP_FRAMEBUFFER_TEXTURE_LAYER: {
			uint32_t target, att, tid; int32_t level, layer;
			if (rd_u32(&r, &target) || rd_u32(&r, &att) || rd_u32(&r, &tid) ||
			    rd_i32(&r, &level) || rd_i32(&r, &layer)) { rc = -1; break; }
			glFramebufferTextureLayer(target, att, htbl_get(&ctx->textures, tid), level, layer);
			break;
		}

		/* ---- Draw calls & WebGL2 buffer clears ---- */
		case RW_GL_OP_DRAW_ARRAYS: {
			uint32_t mode; int32_t first, count;
			if (rd_u32(&r, &mode) || rd_i32(&r, &first) || rd_i32(&r, &count)) { rc = -1; break; }
			glDrawArrays(mode, first, count);
			break;
		}
		case RW_GL_OP_DRAW_ELEMENTS: {
			uint32_t mode, type, offset; int32_t count;
			if (rd_u32(&r, &mode) || rd_i32(&r, &count) || rd_u32(&r, &type) || rd_u32(&r, &offset)) { rc = -1; break; }
			glDrawElements(mode, count, type, (const void *)(uintptr_t)offset);
			break;
		}
		case RW_GL_OP_DRAW_ARRAYS_INSTANCED: {
			uint32_t mode; int32_t first, count, inst;
			if (rd_u32(&r, &mode) || rd_i32(&r, &first) || rd_i32(&r, &count) || rd_i32(&r, &inst)) { rc = -1; break; }
			glDrawArraysInstanced(mode, first, count, inst);
			break;
		}
		case RW_GL_OP_DRAW_ELEMENTS_INSTANCED: {
			uint32_t mode, type, offset; int32_t count, inst;
			if (rd_u32(&r, &mode) || rd_i32(&r, &count) || rd_u32(&r, &type) ||
			    rd_u32(&r, &offset) || rd_i32(&r, &inst)) { rc = -1; break; }
			glDrawElementsInstanced(mode, count, type, (const void *)(uintptr_t)offset, inst);
			break;
		}
		case RW_GL_OP_DRAW_RANGE_ELEMENTS: {
			uint32_t mode, start, end, type, offset; int32_t count;
			if (rd_u32(&r, &mode) || rd_u32(&r, &start) || rd_u32(&r, &end) ||
			    rd_i32(&r, &count) || rd_u32(&r, &type) || rd_u32(&r, &offset)) { rc = -1; break; }
			glDrawRangeElements(mode, start, end, count, type, (const void *)(uintptr_t)offset);
			break;
		}
		case RW_GL_OP_CLEAR_BUFFER_FV: {
			uint32_t buffer; int32_t drawbuffer; uint8_t count;
			if (rd_u32(&r, &buffer) || rd_i32(&r, &drawbuffer) || rd_u8(&r, &count)) { rc = -1; break; }
			if (count != 1 && count != 4) { rc = -1; break; }
			GLfloat v[4] = { 0.0f, 0.0f, 0.0f, 0.0f };
			for (uint8_t i = 0; i < count; i++) {
				if (rd_f32(&r, &v[i])) { rc = -1; break; }
			}
			if (rc == 0) glClearBufferfv(buffer, drawbuffer, v);
			break;
		}
		case RW_GL_OP_CLEAR_BUFFER_IV: {
			uint32_t buffer; int32_t drawbuffer; uint8_t count;
			if (rd_u32(&r, &buffer) || rd_i32(&r, &drawbuffer) || rd_u8(&r, &count)) { rc = -1; break; }
			if (count != 1 && count != 4) { rc = -1; break; }
			GLint v[4] = { 0, 0, 0, 0 };
			for (uint8_t i = 0; i < count; i++) {
				int32_t val = 0;
				if (rd_i32(&r, &val)) { rc = -1; break; }
				v[i] = val;
			}
			if (rc == 0) glClearBufferiv(buffer, drawbuffer, v);
			break;
		}
		case RW_GL_OP_CLEAR_BUFFER_UIV: {
			uint32_t buffer; int32_t drawbuffer; uint8_t count;
			if (rd_u32(&r, &buffer) || rd_i32(&r, &drawbuffer) || rd_u8(&r, &count)) { rc = -1; break; }
			if (count != 1 && count != 4) { rc = -1; break; }
			GLuint v[4] = { 0, 0, 0, 0 };
			for (uint8_t i = 0; i < count; i++) {
				uint32_t val = 0;
				if (rd_u32(&r, &val)) { rc = -1; break; }
				v[i] = val;
			}
			if (rc == 0) glClearBufferuiv(buffer, drawbuffer, v);
			break;
		}
		case RW_GL_OP_CLEAR_BUFFER_FI: {
			uint32_t buffer; int32_t drawbuffer, stencil; float depth;
			if (rd_u32(&r, &buffer) || rd_i32(&r, &drawbuffer) ||
			    rd_f32(&r, &depth) || rd_i32(&r, &stencil)) { rc = -1; break; }
			glClearBufferfi(buffer, drawbuffer, depth, stencil);
			break;
		}

		default:
			fprintf(stderr, "[rw-gl] unknown command opcode 0x%02x at offset %zu\n",
			        (unsigned)op, r.pos - 1);
			rc = -1;
			break;
		}
		if (rc != 0) break;
	}

	pthread_mutex_unlock(&mgr->mu);
	return rc;
}

/* ---- Minimal JSON helpers for rw_gl_query ---- */

static int json_get_int(const char *json, size_t len, const char *key, int64_t *out) {
	if (!json || !key || !out) return -1;
	char pat[128];
	int pn = snprintf(pat, sizeof(pat), "\"%s\"", key);
	if (pn <= 0 || (size_t)pn >= sizeof(pat)) return -1;
	const char *p = json;
	const char *end = json + len;
	while (p < end) {
		const char *hit = strstr(p, pat);
		if (!hit || hit >= end) return -1;
		const char *q = hit + pn;
		while (q < end && isspace((unsigned char)*q)) q++;
		if (q < end && *q == ':') {
			q++;
			while (q < end && isspace((unsigned char)*q)) q++;
			if (q < end && (*q == '-' || isdigit((unsigned char)*q))) {
				char *ep = NULL;
				long long v = strtoll(q, &ep, 10);
				if (ep && ep > q) {
					*out = (int64_t)v;
					return 0;
				}
			}
		}
		p = hit + 1;
	}
	return -1;
}

static int json_get_str(const char *json, size_t len, const char *key, char *out, size_t out_cap) {
	if (!json || !key || !out || out_cap == 0) return -1;
	char pat[128];
	int pn = snprintf(pat, sizeof(pat), "\"%s\"", key);
	if (pn <= 0 || (size_t)pn >= sizeof(pat)) return -1;
	const char *p = json;
	const char *end = json + len;
	while (p < end) {
		const char *hit = strstr(p, pat);
		if (!hit || hit >= end) return -1;
		const char *q = hit + pn;
		while (q < end && isspace((unsigned char)*q)) q++;
		if (q < end && *q == ':') {
			q++;
			while (q < end && isspace((unsigned char)*q)) q++;
			if (q < end && *q == '"') {
				q++;
				size_t w = 0;
				while (q < end && *q != '"') {
					if (*q == '\\' && q + 1 < end) q++;
					if (w + 1 < out_cap) out[w++] = *q;
					q++;
				}
				out[w] = '\0';
				return 0;
			}
		}
		p = hit + 1;
	}
	return -1;
}

static char *json_escape_string(const char *s, size_t *out_len) {
	if (!s) s = "";
	size_t n = strlen(s);
	size_t cap = n * 2 + 8;
	char *buf = (char *)malloc(cap);
	if (!buf) return NULL;
	size_t w = 0;
	buf[w++] = '"';
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (w + 8 >= cap) {
			cap *= 2;
			char *nb = (char *)realloc(buf, cap);
			if (!nb) { free(buf); return NULL; }
			buf = nb;
		}
		if (c == '"' || c == '\\') {
			buf[w++] = '\\';
			buf[w++] = (char)c;
		} else if (c == '\n') {
			buf[w++] = '\\'; buf[w++] = 'n';
		} else if (c == '\r') {
			buf[w++] = '\\'; buf[w++] = 'r';
		} else if (c == '\t') {
			buf[w++] = '\\'; buf[w++] = 't';
		} else if (c < 0x20) {
			w += (size_t)snprintf(buf + w, cap - w, "\\u%04x", (unsigned)c);
		} else {
			buf[w++] = (char)c;
		}
	}
	buf[w++] = '"';
	buf[w] = '\0';
	if (out_len) *out_len = w;
	return buf;
}

static char *b64_encode(const uint8_t *src, size_t len, size_t *out_len) {
	static const char tbl[] =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	size_t olen = 4 * ((len + 2) / 3);
	char *out = (char *)malloc(olen + 1);
	if (!out) return NULL;
	size_t i = 0, j = 0;
	while (i < len) {
		uint32_t a = i < len ? src[i++] : 0;
		uint32_t b = i < len ? src[i++] : 0;
		uint32_t c = i < len ? src[i++] : 0;
		uint32_t triple = (a << 16) | (b << 8) | c;
		out[j++] = tbl[(triple >> 18) & 0x3F];
		out[j++] = tbl[(triple >> 12) & 0x3F];
		out[j++] = tbl[(triple >> 6) & 0x3F];
		out[j++] = tbl[triple & 0x3F];
	}
	size_t mod = len % 3;
	if (mod == 1) { out[olen - 1] = '='; out[olen - 2] = '='; }
	else if (mod == 2) { out[olen - 1] = '='; }
	out[olen] = '\0';
	if (out_len) *out_len = olen;
	return out;
}

static int set_json_out(const char *s, char **out_json, size_t *out_len) {
	size_t n = strlen(s);
	char *p = (char *)malloc(n + 1);
	if (!p) return -1;
	memcpy(p, s, n + 1);
	if (out_json) *out_json = p; else free(p);
	if (out_len) *out_len = n;
	return 0;
}

static size_t rw_gl_pixel_bytes(GLenum format, GLenum type) {
	/* Packed pixel types encode an entire pixel per element. */
	switch (type) {
	case GL_UNSIGNED_SHORT_5_6_5:
	case GL_UNSIGNED_SHORT_4_4_4_4:
	case GL_UNSIGNED_SHORT_5_5_5_1:
		return 2;
	case GL_UNSIGNED_INT_2_10_10_10_REV:
	case GL_UNSIGNED_INT_10F_11F_11F_REV:
	case GL_UNSIGNED_INT_5_9_9_9_REV:
	case GL_UNSIGNED_INT_24_8:
		return 4;
	case GL_FLOAT_32_UNSIGNED_INT_24_8_REV:
		return 8;
	default:
		break;
	}

	size_t comps = 0;
	switch (format) {
	case GL_RED:
	case GL_RED_INTEGER:
	case GL_ALPHA:
	case GL_LUMINANCE:
	case GL_DEPTH_COMPONENT:
		comps = 1;
		break;
	case GL_RG:
	case GL_RG_INTEGER:
	case GL_LUMINANCE_ALPHA:
		comps = 2;
		break;
	case GL_RGB:
	case GL_RGB_INTEGER:
		comps = 3;
		break;
	case GL_RGBA:
	case GL_RGBA_INTEGER:
		comps = 4;
		break;
	default:
		return 0;
	}

	size_t bpc = 0;
	switch (type) {
	case GL_UNSIGNED_BYTE:
	case GL_BYTE:
		bpc = 1;
		break;
	case GL_UNSIGNED_SHORT:
	case GL_SHORT:
	case GL_HALF_FLOAT:
	case GL_HALF_FLOAT_OES:
		bpc = 2;
		break;
	case GL_UNSIGNED_INT:
	case GL_INT:
	case GL_FLOAT:
		bpc = 4;
		break;
	default:
		return 0;
	}

	return comps * bpc;
}

static int has_gles_ext(const char *needle) {
	GLint num = 0;
	glGetIntegerv(GL_NUM_EXTENSIONS, &num);
	for (GLint i = 0; i < num; i++) {
		const char *ext = (const char *)glGetStringi(GL_EXTENSIONS, (GLuint)i);
		if (ext && strcmp(ext, needle) == 0) return 1;
	}
	return 0;
}

static int json_arr_push_str(char **arr, size_t *cap, size_t *w, const char *s) {
	size_t elen = 0;
	char *esc = json_escape_string(s, &elen);
	if (!esc) return -1;
	if (*w + elen + 4 >= *cap) {
		size_t ncap = (*cap + elen + 64) * 2;
		char *na = (char *)realloc(*arr, ncap);
		if (!na) { free(esc); return -1; }
		*arr = na;
		*cap = ncap;
	}
	if (*w > 1) (*arr)[(*w)++] = ',';
	memcpy(*arr + *w, esc, elen);
	*w += elen;
	free(esc);
	return 0;
}

/* ---- Synchronous query API ---- */

int rw_gl_query(rw_gl_mgr *mgr,
                int32_t ctx_id,
                uint32_t query_op,
                const uint8_t *args,
                size_t args_len,
                char **out_json,
                size_t *out_len) {
	if (out_json) *out_json = NULL;
	if (out_len) *out_len = 0;
	if (!mgr) return -1;

	/* Null-terminate args copy so strstr/strtoll are always bounded. */
	char *args_str = (char *)malloc(args_len + 1);
	if (!args_str) return -1;
	if (args && args_len > 0) memcpy(args_str, args, args_len);
	args_str[args_len] = '\0';

	pthread_mutex_lock(&mgr->mu);
	rw_gl_ctx *ctx = find_ctx(mgr, ctx_id);
	if (!ctx || make_current(mgr, ctx) != 0) {
		pthread_mutex_unlock(&mgr->mu);
		free(args_str);
		return -1;
	}

	int rc = 0;
	char buf[512];

	switch ((rw_gl_query_op)query_op) {
	case RW_GL_Q_GET_ERROR: {
		GLenum err = glGetError();
		snprintf(buf, sizeof(buf), "%u", (unsigned)err);
		rc = set_json_out(buf, out_json, out_len);
		break;
	}
	case RW_GL_Q_GET_PARAMETER: {
		int64_t pname_i = 0;
		if (json_get_int(args_str, args_len, "pname", &pname_i) != 0) { rc = -1; break; }
		GLenum pname = (GLenum)pname_i;
		if (pname == GL_VENDOR || pname == GL_RENDERER ||
		    pname == GL_VERSION || pname == GL_SHADING_LANGUAGE_VERSION ||
		    pname == GL_UNMASKED_VENDOR_WEBGL || pname == GL_UNMASKED_RENDERER_WEBGL) {
			GLenum query_enum = pname;
			if (pname == GL_UNMASKED_VENDOR_WEBGL) query_enum = GL_VENDOR;
			else if (pname == GL_UNMASKED_RENDERER_WEBGL) query_enum = GL_RENDERER;
			const char *s = (const char *)glGetString(query_enum);
			size_t elen = 0;
			char *esc = json_escape_string(s ? s : "", &elen);
			if (!esc) { rc = -1; break; }
			if (out_json) *out_json = esc; else free(esc);
			if (out_len) *out_len = elen;
		} else if (pname == GL_MAX_TEXTURE_MAX_ANISOTROPY_EXT) {
			GLfloat v = 1.0f;
			glGetFloatv(GL_MAX_TEXTURE_MAX_ANISOTROPY_EXT, &v);
			if (v < 1.0f) v = 1.0f;
			snprintf(buf, sizeof(buf), "%.6g", v);
			rc = set_json_out(buf, out_json, out_len);
		} else if (pname == GL_VIEWPORT || pname == GL_SCISSOR_BOX) {
			GLint v[4] = {0, 0, 0, 0};
			glGetIntegerv(pname, v);
			snprintf(buf, sizeof(buf), "[%d,%d,%d,%d]", v[0], v[1], v[2], v[3]);
			rc = set_json_out(buf, out_json, out_len);
		} else if (pname == GL_MAX_VIEWPORT_DIMS) {
			GLint v[2] = {0, 0};
			glGetIntegerv(pname, v);
			snprintf(buf, sizeof(buf), "[%d,%d]", v[0], v[1]);
			rc = set_json_out(buf, out_json, out_len);
		} else if (pname == GL_COLOR_CLEAR_VALUE || pname == GL_BLEND_COLOR) {
			GLfloat v[4] = {0, 0, 0, 0};
			glGetFloatv(pname, v);
			snprintf(buf, sizeof(buf), "[%.6g,%.6g,%.6g,%.6g]", v[0], v[1], v[2], v[3]);
			rc = set_json_out(buf, out_json, out_len);
		} else if (pname == GL_DEPTH_RANGE || pname == GL_ALIASED_LINE_WIDTH_RANGE ||
		           pname == GL_ALIASED_POINT_SIZE_RANGE) {
			GLfloat v[2] = {0, 0};
			glGetFloatv(pname, v);
			snprintf(buf, sizeof(buf), "[%.6g,%.6g]", v[0], v[1]);
			rc = set_json_out(buf, out_json, out_len);
		} else if (pname == GL_COLOR_WRITEMASK) {
			GLboolean v[4] = {0, 0, 0, 0};
			glGetBooleanv(pname, v);
			snprintf(buf, sizeof(buf), "[%s,%s,%s,%s]",
			         v[0] ? "true" : "false", v[1] ? "true" : "false",
			         v[2] ? "true" : "false", v[3] ? "true" : "false");
			rc = set_json_out(buf, out_json, out_len);
		} else if (pname == GL_DEPTH_WRITEMASK || pname == GL_BLEND ||
		           pname == GL_CULL_FACE || pname == GL_DEPTH_TEST ||
		           pname == GL_DITHER || pname == GL_POLYGON_OFFSET_FILL ||
		           pname == GL_SCISSOR_TEST || pname == GL_STENCIL_TEST) {
			GLboolean b = GL_FALSE;
			glGetBooleanv(pname, &b);
			rc = set_json_out(b ? "true" : "false", out_json, out_len);
		} else if (pname == GL_UNPACK_FLIP_Y_WEBGL) {
			rc = set_json_out(ctx->unpack_flip_y ? "true" : "false", out_json, out_len);
		} else if (pname == GL_UNPACK_PREMULTIPLY_ALPHA_WEBGL) {
			rc = set_json_out(ctx->unpack_premul_alpha ? "true" : "false", out_json, out_len);
		} else {
			GLint v = 0;
			glGetIntegerv(pname, &v);
			snprintf(buf, sizeof(buf), "%d", v);
			rc = set_json_out(buf, out_json, out_len);
		}
		break;
	}
	case RW_GL_Q_GET_SHADER_PARAMETER: {
		int64_t sid = 0, pname_i = 0;
		if (json_get_int(args_str, args_len, "shader", &sid) != 0 ||
		    json_get_int(args_str, args_len, "pname", &pname_i) != 0) { rc = -1; break; }
		GLuint sh = htbl_get(&ctx->shaders, (uint32_t)sid);
		GLint val = 0;
		if (sh) glGetShaderiv(sh, (GLenum)pname_i, &val);
		if (pname_i == GL_COMPILE_STATUS || pname_i == GL_DELETE_STATUS) {
			rc = set_json_out(val ? "true" : "false", out_json, out_len);
		} else {
			snprintf(buf, sizeof(buf), "%d", val);
			rc = set_json_out(buf, out_json, out_len);
		}
		break;
	}
	case RW_GL_Q_GET_SHADER_INFO_LOG: {
		int64_t sid = 0;
		if (json_get_int(args_str, args_len, "shader", &sid) != 0) { rc = -1; break; }
		GLuint sh = htbl_get(&ctx->shaders, (uint32_t)sid);
		GLint log_len = 0;
		if (sh) glGetShaderiv(sh, GL_INFO_LOG_LENGTH, &log_len);
		char *log = (char *)calloc(1, (size_t)(log_len > 0 ? log_len + 1 : 1));
		if (!log) { rc = -1; break; }
		if (sh && log_len > 0) glGetShaderInfoLog(sh, log_len, NULL, log);
		size_t elen = 0;
		char *esc = json_escape_string(log, &elen);
		free(log);
		if (!esc) { rc = -1; break; }
		if (out_json) *out_json = esc; else free(esc);
		if (out_len) *out_len = elen;
		break;
	}
	case RW_GL_Q_GET_PROGRAM_PARAMETER: {
		int64_t pid = 0, pname_i = 0;
		if (json_get_int(args_str, args_len, "program", &pid) != 0 ||
		    json_get_int(args_str, args_len, "pname", &pname_i) != 0) { rc = -1; break; }
		GLuint ph = htbl_get(&ctx->programs, (uint32_t)pid);
		GLint val = 0;
		if (ph) glGetProgramiv(ph, (GLenum)pname_i, &val);
		if (pname_i == GL_LINK_STATUS || pname_i == GL_VALIDATE_STATUS || pname_i == GL_DELETE_STATUS) {
			rc = set_json_out(val ? "true" : "false", out_json, out_len);
		} else {
			snprintf(buf, sizeof(buf), "%d", val);
			rc = set_json_out(buf, out_json, out_len);
		}
		break;
	}
	case RW_GL_Q_GET_PROGRAM_INFO_LOG: {
		int64_t pid = 0;
		if (json_get_int(args_str, args_len, "program", &pid) != 0) { rc = -1; break; }
		GLuint ph = htbl_get(&ctx->programs, (uint32_t)pid);
		GLint log_len = 0;
		if (ph) glGetProgramiv(ph, GL_INFO_LOG_LENGTH, &log_len);
		char *log = (char *)calloc(1, (size_t)(log_len > 0 ? log_len + 1 : 1));
		if (!log) { rc = -1; break; }
		if (ph && log_len > 0) glGetProgramInfoLog(ph, log_len, NULL, log);
		size_t elen = 0;
		char *esc = json_escape_string(log, &elen);
		free(log);
		if (!esc) { rc = -1; break; }
		if (out_json) *out_json = esc; else free(esc);
		if (out_len) *out_len = elen;
		break;
	}
	case RW_GL_Q_GET_ATTRIB_LOCATION: {
		int64_t pid = 0;
		char name[512];
		if (json_get_int(args_str, args_len, "program", &pid) != 0 ||
		    json_get_str(args_str, args_len, "name", name, sizeof(name)) != 0) { rc = -1; break; }
		GLuint ph = htbl_get(&ctx->programs, (uint32_t)pid);
		GLint loc = ph ? glGetAttribLocation(ph, name) : -1;
		snprintf(buf, sizeof(buf), "%d", loc);
		rc = set_json_out(buf, out_json, out_len);
		break;
	}
	case RW_GL_Q_GET_UNIFORM_LOCATION: {
		int64_t pid = 0;
		char name[512];
		if (json_get_int(args_str, args_len, "program", &pid) != 0 ||
		    json_get_str(args_str, args_len, "name", name, sizeof(name)) != 0) { rc = -1; break; }
		GLuint ph = htbl_get(&ctx->programs, (uint32_t)pid);
		GLint loc = ph ? glGetUniformLocation(ph, name) : -1;
		snprintf(buf, sizeof(buf), "%d", loc);
		rc = set_json_out(buf, out_json, out_len);
		break;
	}
	case RW_GL_Q_CHECK_FRAMEBUFFER_STATUS: {
		int64_t target = GL_FRAMEBUFFER;
		json_get_int(args_str, args_len, "target", &target);
		GLenum st = glCheckFramebufferStatus((GLenum)target);
		snprintf(buf, sizeof(buf), "%u", (unsigned)st);
		rc = set_json_out(buf, out_json, out_len);
		break;
	}
	case RW_GL_Q_GET_SUPPORTED_EXTENSIONS: {
		size_t cap = 512;
		char *arr = (char *)malloc(cap);
		if (!arr) { rc = -1; break; }
		size_t w = 0;
		arr[w++] = '[';

		const char *exts[16];
		size_t nexts = 0;
		exts[nexts++] = "WEBGL_debug_renderer_info";
		exts[nexts++] = "WEBGL_lose_context";

		if (has_gles_ext("GL_EXT_texture_filter_anisotropic")) {
			exts[nexts++] = "EXT_texture_filter_anisotropic";
		}
		if (has_gles_ext("GL_OES_texture_float_linear")) {
			exts[nexts++] = "OES_texture_float_linear";
		}
		if (ctx->version >= 2) {
			if (has_gles_ext("GL_EXT_color_buffer_float")) {
				exts[nexts++] = "EXT_color_buffer_float";
			}
		} else {
			/* WebGL1 extensions backed by GLES3 core or GLES extensions. */
			exts[nexts++] = "OES_vertex_array_object";
			exts[nexts++] = "ANGLE_instanced_arrays";
			exts[nexts++] = "OES_texture_float";
			exts[nexts++] = "WEBGL_depth_texture";
			if (has_gles_ext("GL_EXT_color_buffer_float")) {
				exts[nexts++] = "EXT_color_buffer_float";
			}
		}

		for (size_t i = 0; i < nexts; i++) {
			if (json_arr_push_str(&arr, &cap, &w, exts[i]) != 0) {
				free(arr);
				rc = -1;
				break;
			}
		}
		if (rc == 0) {
			arr[w++] = ']';
			arr[w] = '\0';
			if (out_json) *out_json = arr; else free(arr);
			if (out_len) *out_len = w;
		}
		break;
	}
	case RW_GL_Q_READ_PIXELS: {
		int64_t x = 0, y = 0, w = 0, h = 0, fmt = GL_RGBA, type = GL_UNSIGNED_BYTE;
		json_get_int(args_str, args_len, "x", &x);
		json_get_int(args_str, args_len, "y", &y);
		if (json_get_int(args_str, args_len, "width", &w) != 0 ||
		    json_get_int(args_str, args_len, "height", &h) != 0 ||
		    w <= 0 || h <= 0 || w > RW_GL_MAX_DIM || h > RW_GL_MAX_DIM) { rc = -1; break; }
		json_get_int(args_str, args_len, "format", &fmt);
		json_get_int(args_str, args_len, "type", &type);
		size_t bpp = rw_gl_pixel_bytes((GLenum)fmt, (GLenum)type);
		if (bpp == 0) { rc = -1; break; }
		size_t bytes = (size_t)w * (size_t)h * bpp;
		uint8_t *px = (uint8_t *)malloc(bytes);
		if (!px) { rc = -1; break; }
		GLint prev_pack = 4;
		glGetIntegerv(GL_PACK_ALIGNMENT, &prev_pack);
		glPixelStorei(GL_PACK_ALIGNMENT, 1);
		glReadPixels((GLint)x, (GLint)y, (GLsizei)w, (GLsizei)h, (GLenum)fmt, (GLenum)type, px);
		glPixelStorei(GL_PACK_ALIGNMENT, prev_pack);
		size_t b64_len = 0;
		char *b64 = b64_encode(px, bytes, &b64_len);
		free(px);
		if (!b64) { rc = -1; break; }
		size_t jcap = b64_len + 96;
		char *res = (char *)malloc(jcap);
		if (!res) { free(b64); rc = -1; break; }
		int n = snprintf(res, jcap, "{\"width\":%lld,\"height\":%lld,\"data\":\"%s\"}",
		                 (long long)w, (long long)h, b64);
		free(b64);
		if (out_json) *out_json = res; else free(res);
		if (out_len) *out_len = (size_t)n;
		break;
	}
	case RW_GL_Q_GET_ACTIVE_ATTRIB:
	case RW_GL_Q_GET_ACTIVE_UNIFORM: {
		int64_t pid = 0, idx = 0;
		if (json_get_int(args_str, args_len, "program", &pid) != 0 ||
		    json_get_int(args_str, args_len, "index", &idx) != 0) { rc = -1; break; }
		GLuint ph = htbl_get(&ctx->programs, (uint32_t)pid);
		char name[512] = {0};
		GLsizei nlen = 0;
		GLint size = 0;
		GLenum type = 0;
		if (ph) {
			if (query_op == RW_GL_Q_GET_ACTIVE_ATTRIB)
				glGetActiveAttrib(ph, (GLuint)idx, (GLsizei)sizeof(name), &nlen, &size, &type, name);
			else
				glGetActiveUniform(ph, (GLuint)idx, (GLsizei)sizeof(name), &nlen, &size, &type, name);
		}
		char *esc = json_escape_string(name, NULL);
		if (!esc) { rc = -1; break; }
		snprintf(buf, sizeof(buf), "{\"name\":%s,\"size\":%d,\"type\":%u}",
		         esc, size, (unsigned)type);
		free(esc);
		rc = set_json_out(buf, out_json, out_len);
		break;
	}
	case RW_GL_Q_GET_UNIFORM_BLOCK_INDEX: {
		int64_t pid = 0;
		char name[512];
		if (json_get_int(args_str, args_len, "program", &pid) != 0 ||
		    json_get_str(args_str, args_len, "name", name, sizeof(name)) != 0) { rc = -1; break; }
		GLuint ph = htbl_get(&ctx->programs, (uint32_t)pid);
		GLuint idx = ph ? glGetUniformBlockIndex(ph, name) : GL_INVALID_INDEX;
		snprintf(buf, sizeof(buf), "%u", (unsigned)idx);
		rc = set_json_out(buf, out_json, out_len);
		break;
	}
	case RW_GL_Q_GET_BUFFER_PARAMETER: {
		int64_t target = 0, pname_i = 0;
		if (json_get_int(args_str, args_len, "target", &target) != 0 ||
		    json_get_int(args_str, args_len, "pname", &pname_i) != 0) { rc = -1; break; }
		GLint val = 0;
		glGetBufferParameteriv((GLenum)target, (GLenum)pname_i, &val);
		snprintf(buf, sizeof(buf), "%d", val);
		rc = set_json_out(buf, out_json, out_len);
		break;
	}
	case RW_GL_Q_GET_RENDERER_INFO: {
		const char *v = (const char *)glGetString(GL_VENDOR);
		const char *r = (const char *)glGetString(GL_RENDERER);
		const char *ver = (const char *)glGetString(GL_VERSION);
		const char *sl = (const char *)glGetString(GL_SHADING_LANGUAGE_VERSION);
		char *ev = json_escape_string(v ? v : "", NULL);
		char *er = json_escape_string(r ? r : "", NULL);
		char *ever = json_escape_string(ver ? ver : "", NULL);
		char *esl = json_escape_string(sl ? sl : "", NULL);
		if (!ev || !er || !ever || !esl) {
			free(ev); free(er); free(ever); free(esl);
			rc = -1;
			break;
		}
		size_t cap = strlen(ev) + strlen(er) + strlen(ever) + strlen(esl) + 128;
		char *res = (char *)malloc(cap);
		if (res) {
			int n = snprintf(res, cap,
			                 "{\"vendor\":%s,\"renderer\":%s,\"version\":%s,"
			                 "\"shadingLanguageVersion\":%s,\"software\":%s}",
			                 ev, er, ever, esl, mgr->is_software ? "true" : "false");
			if (out_json) *out_json = res; else free(res);
			if (out_len) *out_len = (size_t)n;
		} else {
			rc = -1;
		}
		free(ev); free(er); free(ever); free(esl);
		break;
	}
	default:
		rc = -1;
		break;
	}

	pthread_mutex_unlock(&mgr->mu);
	free(args_str);
	return rc;
}

/* ---- Readback and Present ---- */

static int readback_flipped_locked(rw_gl_mgr *mgr, rw_gl_ctx *ctx) {
	if (make_current(mgr, ctx) != 0) return -1;
	int w = ctx->width;
	int h = ctx->height;
	size_t row_bytes = (size_t)w * 4;
	size_t total = row_bytes * (size_t)h;
	if (ensure_scratch(ctx, total) != 0) return -1;

	GLint prev_read_fbo = 0, prev_pack = 4;
	glGetIntegerv(GL_READ_FRAMEBUFFER_BINDING, &prev_read_fbo);
	glGetIntegerv(GL_PACK_ALIGNMENT, &prev_pack);

	glBindFramebuffer(GL_READ_FRAMEBUFFER, ctx->fbo);
	glPixelStorei(GL_PACK_ALIGNMENT, 1);
	glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, ctx->read_scratch);

	glPixelStorei(GL_PACK_ALIGNMENT, prev_pack);
	glBindFramebuffer(GL_READ_FRAMEBUFFER, (GLuint)prev_read_fbo);

	/* Y-flip: OpenGL origin is bottom-left, DOM/canvas origin is top-left. */
	for (int y = 0; y < h; y++) {
		memcpy(ctx->flip_scratch + (size_t)y * row_bytes,
		       ctx->read_scratch + (size_t)(h - 1 - y) * row_bytes,
		       row_bytes);
	}
	return 0;
}

int rw_gl_present_to_render(rw_gl_mgr *mgr, int32_t ctx_id, void *render_ctx, uint64_t node_id) {
	if (!mgr || !render_ctx) return -1;
	if (!rw_render_set_canvas_pixels) {
		fprintf(stderr, "[rw-gl] rw_render_set_canvas_pixels symbol not linked\n");
		return -1;
	}
	pthread_mutex_lock(&mgr->mu);
	rw_gl_ctx *ctx = find_ctx(mgr, ctx_id);
	if (!ctx || readback_flipped_locked(mgr, ctx) != 0) {
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}
	size_t total = (size_t)ctx->width * (size_t)ctx->height * 4;
	int rc = rw_render_set_canvas_pixels(render_ctx,
	                                     (uint32_t)node_id,
	                                     (uint32_t)ctx->width,
	                                     (uint32_t)ctx->height,
	                                     ctx->flip_scratch,
	                                     total);
	pthread_mutex_unlock(&mgr->mu);
	return rc;
}

int rw_gl_readback(rw_gl_mgr *mgr,
                   int32_t ctx_id,
                   uint8_t **out_rgba,
                   int *out_w,
                   int *out_h) {
	if (out_rgba) *out_rgba = NULL;
	if (out_w) *out_w = 0;
	if (out_h) *out_h = 0;
	if (!mgr || !out_rgba) return -1;

	pthread_mutex_lock(&mgr->mu);
	rw_gl_ctx *ctx = find_ctx(mgr, ctx_id);
	if (!ctx || readback_flipped_locked(mgr, ctx) != 0) {
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}
	size_t total = (size_t)ctx->width * (size_t)ctx->height * 4;
	uint8_t *copy = (uint8_t *)malloc(total);
	if (!copy) {
		pthread_mutex_unlock(&mgr->mu);
		return -1;
	}
	memcpy(copy, ctx->flip_scratch, total);
	*out_rgba = copy;
	if (out_w) *out_w = ctx->width;
	if (out_h) *out_h = ctx->height;
	pthread_mutex_unlock(&mgr->mu);
	return 0;
}

#endif /* RW_HAS_GLES */
