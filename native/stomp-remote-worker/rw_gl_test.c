#include "rw_gl.h"

#include <GLES3/gl3.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

typedef struct cmd_builder {
	uint8_t *buf;
	size_t len;
	size_t cap;
} cmd_builder;

static void cb_init(cmd_builder *b) {
	b->cap = 4096;
	b->buf = (uint8_t *)malloc(b->cap);
	b->len = 0;
	uint32_t magic = RW_GL_CMD_MAGIC;
	uint16_t ver = RW_GL_CMD_VERSION;
	uint16_t res = 0;
	memcpy(b->buf + 0, &magic, 4);
	memcpy(b->buf + 4, &ver, 2);
	memcpy(b->buf + 6, &res, 2);
	b->len = RW_GL_CMD_HDR_LEN;
}

static void cb_reset(cmd_builder *b) {
	b->len = RW_GL_CMD_HDR_LEN;
}

static void cb_free(cmd_builder *b) {
	free(b->buf);
	b->buf = NULL;
	b->len = b->cap = 0;
}

static void cb_reserve(cmd_builder *b, size_t extra) {
	if (b->len + extra <= b->cap) return;
	while (b->len + extra > b->cap) b->cap *= 2;
	b->buf = (uint8_t *)realloc(b->buf, b->cap);
}

static void cb_u8(cmd_builder *b, uint8_t v) { cb_reserve(b, 1); b->buf[b->len++] = v; }
static void cb_u32(cmd_builder *b, uint32_t v) { cb_reserve(b, 4); memcpy(b->buf + b->len, &v, 4); b->len += 4; }
static void cb_i32(cmd_builder *b, int32_t v) { cb_u32(b, (uint32_t)v); }
static void cb_f32(cmd_builder *b, float v) { cb_reserve(b, 4); memcpy(b->buf + b->len, &v, 4); b->len += 4; }
static void cb_bytes(cmd_builder *b, const void *p, size_t n) {
	cb_reserve(b, n);
	memcpy(b->buf + b->len, p, n);
	b->len += n;
}

static double now_ms(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static void check_shader_ok(rw_gl_mgr *mgr, int32_t ctx, uint32_t sid, const char *label) {
	char qargs[64];
	snprintf(qargs, sizeof(qargs), "{\"shader\":%u,\"pname\":%u}", sid, (unsigned)GL_COMPILE_STATUS);
	char *out = NULL;
	size_t olen = 0;
	if (rw_gl_query(mgr, ctx, RW_GL_Q_GET_SHADER_PARAMETER, (const uint8_t *)qargs, strlen(qargs), &out, &olen) != 0 ||
	    !out || strcmp(out, "true") != 0) {
		char *log = NULL;
		snprintf(qargs, sizeof(qargs), "{\"shader\":%u}", sid);
		rw_gl_query(mgr, ctx, RW_GL_Q_GET_SHADER_INFO_LOG, (const uint8_t *)qargs, strlen(qargs), &log, NULL);
		fprintf(stderr, "FAIL: shader %s compile failed: status=%s log=%s\n",
		        label, out ? out : "(null)", log ? log : "(null)");
		free(log);
		free(out);
		exit(1);
	}
	free(out);
}

static void check_program_ok(rw_gl_mgr *mgr, int32_t ctx, uint32_t pid, const char *label) {
	char qargs[64];
	snprintf(qargs, sizeof(qargs), "{\"program\":%u,\"pname\":%u}", pid, (unsigned)GL_LINK_STATUS);
	char *out = NULL;
	size_t olen = 0;
	if (rw_gl_query(mgr, ctx, RW_GL_Q_GET_PROGRAM_PARAMETER, (const uint8_t *)qargs, strlen(qargs), &out, &olen) != 0 ||
	    !out || strcmp(out, "true") != 0) {
		char *log = NULL;
		snprintf(qargs, sizeof(qargs), "{\"program\":%u}", pid);
		rw_gl_query(mgr, ctx, RW_GL_Q_GET_PROGRAM_INFO_LOG, (const uint8_t *)qargs, strlen(qargs), &log, NULL);
		fprintf(stderr, "FAIL: program %s link failed: status=%s log=%s\n",
		        label, out ? out : "(null)", log ? log : "(null)");
		free(log);
		free(out);
		exit(1);
	}
	free(out);
}

static int query_int(rw_gl_mgr *mgr, int32_t ctx, uint32_t op, const char *args) {
	char *out = NULL;
	if (rw_gl_query(mgr, ctx, op, (const uint8_t *)args, strlen(args), &out, NULL) != 0 || !out) {
		fprintf(stderr, "FAIL: query op %u failed\n", op);
		exit(1);
	}
	int v = atoi(out);
	free(out);
	return v;
}

int main(void) {
	rw_gl_mgr *mgr = rw_gl_mgr_create();
	if (!mgr) {
		fprintf(stderr, "FAIL: rw_gl_mgr_create returned NULL\n");
		return 1;
	}

	/* ---- Test 1: GLSL ES 1.00 red triangle on blue clear ---- */
	int32_t ctx1 = rw_gl_create_ctx(mgr, 1, 128, 128, RW_GL_FLAG_ALPHA | RW_GL_FLAG_DEPTH);
	if (ctx1 <= 0) {
		fprintf(stderr, "FAIL: rw_gl_create_ctx(v1) failed\n");
		rw_gl_mgr_destroy(mgr);
		return 1;
	}

	char *info = NULL;
	if (rw_gl_query(mgr, ctx1, RW_GL_Q_GET_RENDERER_INFO, (const uint8_t *)"{}", 2, &info, NULL) == 0 && info) {
		printf("RENDERER_INFO: %s\n", info);
		free(info);
	}

	const char *vs1 =
		"attribute vec2 a_pos;\n"
		"void main() {\n"
		"  gl_Position = vec4(a_pos, 0.0, 1.0);\n"
		"}\n";
	const char *fs1 =
		"precision mediump float;\n"
		"void main() {\n"
		"  gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0);\n"
		"}\n";

	cmd_builder cb;
	cb_init(&cb);

	/* Compile & link */
	cb_u8(&cb, RW_GL_OP_CREATE_SHADER); cb_u32(&cb, 1); cb_u32(&cb, GL_VERTEX_SHADER);
	cb_u8(&cb, RW_GL_OP_SHADER_SOURCE); cb_u32(&cb, 1); cb_u32(&cb, (uint32_t)strlen(vs1)); cb_bytes(&cb, vs1, strlen(vs1));
	cb_u8(&cb, RW_GL_OP_COMPILE_SHADER); cb_u32(&cb, 1);

	cb_u8(&cb, RW_GL_OP_CREATE_SHADER); cb_u32(&cb, 2); cb_u32(&cb, GL_FRAGMENT_SHADER);
	cb_u8(&cb, RW_GL_OP_SHADER_SOURCE); cb_u32(&cb, 2); cb_u32(&cb, (uint32_t)strlen(fs1)); cb_bytes(&cb, fs1, strlen(fs1));
	cb_u8(&cb, RW_GL_OP_COMPILE_SHADER); cb_u32(&cb, 2);

	cb_u8(&cb, RW_GL_OP_CREATE_PROGRAM); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_ATTACH_SHADER); cb_u32(&cb, 1); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_ATTACH_SHADER); cb_u32(&cb, 1); cb_u32(&cb, 2);
	cb_u8(&cb, RW_GL_OP_LINK_PROGRAM); cb_u32(&cb, 1);

	if (rw_gl_exec_batch(mgr, ctx1, cb.buf, cb.len) != 0) {
		fprintf(stderr, "FAIL: exec_batch (test1 compile/link)\n");
		return 1;
	}
	check_shader_ok(mgr, ctx1, 1, "es1_vs");
	check_shader_ok(mgr, ctx1, 2, "es1_fs");
	check_program_ok(mgr, ctx1, 1, "es1_prog");

	int pos_loc = query_int(mgr, ctx1, RW_GL_Q_GET_ATTRIB_LOCATION, "{\"program\":1,\"name\":\"a_pos\"}");
	if (pos_loc < 0) {
		fprintf(stderr, "FAIL: a_pos attrib location %d\n", pos_loc);
		return 1;
	}

	const float tri_center[6] = {
		0.0f,  0.6f,
	   -0.6f, -0.6f,
		0.6f, -0.6f,
	};
	cb_reset(&cb);
	cb_u8(&cb, RW_GL_OP_VIEWPORT); cb_i32(&cb, 0); cb_i32(&cb, 0); cb_i32(&cb, 128); cb_i32(&cb, 128);
	cb_u8(&cb, RW_GL_OP_CLEAR_COLOR); cb_f32(&cb, 0.0f); cb_f32(&cb, 0.0f); cb_f32(&cb, 1.0f); cb_f32(&cb, 1.0f);
	cb_u8(&cb, RW_GL_OP_CLEAR); cb_u32(&cb, GL_COLOR_BUFFER_BIT);
	cb_u8(&cb, RW_GL_OP_USE_PROGRAM); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_CREATE_BUFFER); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_BIND_BUFFER); cb_u32(&cb, GL_ARRAY_BUFFER); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_BUFFER_DATA); cb_u32(&cb, GL_ARRAY_BUFFER); cb_u32(&cb, GL_STATIC_DRAW);
	cb_u32(&cb, sizeof(tri_center)); cb_u8(&cb, 1); cb_bytes(&cb, tri_center, sizeof(tri_center));
	cb_u8(&cb, RW_GL_OP_ENABLE_VERTEX_ATTRIB); cb_u32(&cb, (uint32_t)pos_loc);
	cb_u8(&cb, RW_GL_OP_VERTEX_ATTRIB_POINTER); cb_u32(&cb, (uint32_t)pos_loc); cb_i32(&cb, 2);
	cb_u32(&cb, GL_FLOAT); cb_u8(&cb, 0); cb_i32(&cb, 0); cb_u32(&cb, 0);
	cb_u8(&cb, RW_GL_OP_DRAW_ARRAYS); cb_u32(&cb, GL_TRIANGLES); cb_i32(&cb, 0); cb_i32(&cb, 3);

	if (rw_gl_exec_batch(mgr, ctx1, cb.buf, cb.len) != 0) {
		fprintf(stderr, "FAIL: exec_batch (test1 draw)\n");
		return 1;
	}

	uint8_t *rgba = NULL;
	int rw = 0, rh = 0;
	if (rw_gl_readback(mgr, ctx1, &rgba, &rw, &rh) != 0 || !rgba || rw != 128 || rh != 128) {
		fprintf(stderr, "FAIL: readback test1\n");
		return 1;
	}
	const uint8_t *c_px = rgba + ((64 * 128 + 64) * 4);
	const uint8_t *k_px = rgba + 0;
	printf("TEST1_ES100_RED_TRIANGLE: center=(%u,%u,%u,%u) corner=(%u,%u,%u,%u)\n",
	       c_px[0], c_px[1], c_px[2], c_px[3], k_px[0], k_px[1], k_px[2], k_px[3]);
	if (c_px[0] != 255 || c_px[1] != 0 || c_px[2] != 0 || c_px[3] != 255 ||
	    k_px[0] != 0 || k_px[1] != 0 || k_px[2] != 255 || k_px[3] != 255) {
		fprintf(stderr, "FAIL: test1 pixel mismatch\n");
		free(rgba);
		return 1;
	}
	free(rgba);

	/* ---- Test 2: Y-flip check (triangle strictly in TOP half of NDC) ---- */
	const float tri_top[6] = {
		0.0f,  0.9f,
	   -0.6f,  0.2f,
		0.6f,  0.2f,
	};
	cb_reset(&cb);
	cb_u8(&cb, RW_GL_OP_CLEAR_COLOR); cb_f32(&cb, 0.0f); cb_f32(&cb, 1.0f); cb_f32(&cb, 0.0f); cb_f32(&cb, 1.0f);
	cb_u8(&cb, RW_GL_OP_CLEAR); cb_u32(&cb, GL_COLOR_BUFFER_BIT);
	cb_u8(&cb, RW_GL_OP_BIND_BUFFER); cb_u32(&cb, GL_ARRAY_BUFFER); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_BUFFER_DATA); cb_u32(&cb, GL_ARRAY_BUFFER); cb_u32(&cb, GL_STATIC_DRAW);
	cb_u32(&cb, sizeof(tri_top)); cb_u8(&cb, 1); cb_bytes(&cb, tri_top, sizeof(tri_top));
	cb_u8(&cb, RW_GL_OP_DRAW_ARRAYS); cb_u32(&cb, GL_TRIANGLES); cb_i32(&cb, 0); cb_i32(&cb, 3);

	if (rw_gl_exec_batch(mgr, ctx1, cb.buf, cb.len) != 0) {
		fprintf(stderr, "FAIL: exec_batch (test2 draw)\n");
		return 1;
	}
	if (rw_gl_readback(mgr, ctx1, &rgba, &rw, &rh) != 0 || !rgba) {
		fprintf(stderr, "FAIL: readback test2\n");
		return 1;
	}
	/* In top-left DOM coordinates: y=32 is top quarter (NDC y=+0.5), y=96 is bottom quarter (NDC y=-0.5). */
	const uint8_t *top_px = rgba + ((32 * 128 + 64) * 4);
	const uint8_t *bot_px = rgba + ((96 * 128 + 64) * 4);
	printf("TEST2_YFLIP_TOP_HALF: top_row32=(%u,%u,%u,%u) bot_row96=(%u,%u,%u,%u)\n",
	       top_px[0], top_px[1], top_px[2], top_px[3], bot_px[0], bot_px[1], bot_px[2], bot_px[3]);
	if (top_px[0] != 255 || top_px[1] != 0 || top_px[2] != 0 || top_px[3] != 255 ||
	    bot_px[0] != 0 || bot_px[1] != 255 || bot_px[2] != 0 || bot_px[3] != 255) {
		fprintf(stderr, "FAIL: test2 Y-flip assertion failed\n");
		free(rgba);
		return 1;
	}
	free(rgba);
	rw_gl_destroy_ctx(mgr, ctx1);

	/* ---- Test 3: GLSL ES 3.00 (#version 300 es) with in/out varying and texImage2D ---- */
	int32_t ctx2 = rw_gl_create_ctx(mgr, 2, 128, 128, RW_GL_FLAG_ALPHA);
	if (ctx2 <= 0) {
		fprintf(stderr, "FAIL: rw_gl_create_ctx(v2) failed\n");
		return 1;
	}

	const char *vs3 =
		"#version 300 es\n"
		"in vec2 a_pos;\n"
		"in vec2 a_uv;\n"
		"out vec2 v_uv;\n"
		"void main() {\n"
		"  v_uv = a_uv;\n"
		"  gl_Position = vec4(a_pos, 0.0, 1.0);\n"
		"}\n";
	const char *fs3 =
		"#version 300 es\n"
		"precision mediump float;\n"
		"in vec2 v_uv;\n"
		"uniform sampler2D u_tex;\n"
		"out vec4 outColor;\n"
		"void main() {\n"
		"  outColor = texture(u_tex, v_uv);\n"
		"}\n";

	cb_reset(&cb);
	cb_u8(&cb, RW_GL_OP_CREATE_SHADER); cb_u32(&cb, 1); cb_u32(&cb, GL_VERTEX_SHADER);
	cb_u8(&cb, RW_GL_OP_SHADER_SOURCE); cb_u32(&cb, 1); cb_u32(&cb, (uint32_t)strlen(vs3)); cb_bytes(&cb, vs3, strlen(vs3));
	cb_u8(&cb, RW_GL_OP_COMPILE_SHADER); cb_u32(&cb, 1);

	cb_u8(&cb, RW_GL_OP_CREATE_SHADER); cb_u32(&cb, 2); cb_u32(&cb, GL_FRAGMENT_SHADER);
	cb_u8(&cb, RW_GL_OP_SHADER_SOURCE); cb_u32(&cb, 2); cb_u32(&cb, (uint32_t)strlen(fs3)); cb_bytes(&cb, fs3, strlen(fs3));
	cb_u8(&cb, RW_GL_OP_COMPILE_SHADER); cb_u32(&cb, 2);

	cb_u8(&cb, RW_GL_OP_CREATE_PROGRAM); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_ATTACH_SHADER); cb_u32(&cb, 1); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_ATTACH_SHADER); cb_u32(&cb, 1); cb_u32(&cb, 2);
	cb_u8(&cb, RW_GL_OP_LINK_PROGRAM); cb_u32(&cb, 1);

	if (rw_gl_exec_batch(mgr, ctx2, cb.buf, cb.len) != 0) {
		fprintf(stderr, "FAIL: exec_batch (test3 compile/link)\n");
		return 1;
	}
	check_shader_ok(mgr, ctx2, 1, "es3_vs");
	check_shader_ok(mgr, ctx2, 2, "es3_fs");
	check_program_ok(mgr, ctx2, 1, "es3_prog");

	int p3_loc = query_int(mgr, ctx2, RW_GL_Q_GET_ATTRIB_LOCATION, "{\"program\":1,\"name\":\"a_pos\"}");
	int uv_loc = query_int(mgr, ctx2, RW_GL_Q_GET_ATTRIB_LOCATION, "{\"program\":1,\"name\":\"a_uv\"}");
	int tx_loc = query_int(mgr, ctx2, RW_GL_Q_GET_UNIFORM_LOCATION, "{\"program\":1,\"name\":\"u_tex\"}");
	if (p3_loc < 0 || uv_loc < 0 || tx_loc < 0) {
		fprintf(stderr, "FAIL: es3 locations p=%d uv=%d tex=%d\n", p3_loc, uv_loc, tx_loc);
		return 1;
	}

	/* 2x2 texture: all texels teal (10, 200, 150, 255). */
	const uint8_t tex_px[16] = {
		10, 200, 150, 255,  10, 200, 150, 255,
		10, 200, 150, 255,  10, 200, 150, 255,
	};
	const float quad[24] = {
		-1.0f, -1.0f, 0.0f, 0.0f,
		 1.0f, -1.0f, 1.0f, 0.0f,
		-1.0f,  1.0f, 0.0f, 1.0f,
		-1.0f,  1.0f, 0.0f, 1.0f,
		 1.0f, -1.0f, 1.0f, 0.0f,
		 1.0f,  1.0f, 1.0f, 1.0f,
	};

	cb_reset(&cb);
	cb_u8(&cb, RW_GL_OP_CREATE_VAO); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_BIND_VAO); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_CREATE_BUFFER); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_BIND_BUFFER); cb_u32(&cb, GL_ARRAY_BUFFER); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_BUFFER_DATA); cb_u32(&cb, GL_ARRAY_BUFFER); cb_u32(&cb, GL_STATIC_DRAW);
	cb_u32(&cb, sizeof(quad)); cb_u8(&cb, 1); cb_bytes(&cb, quad, sizeof(quad));
	cb_u8(&cb, RW_GL_OP_ENABLE_VERTEX_ATTRIB); cb_u32(&cb, (uint32_t)p3_loc);
	cb_u8(&cb, RW_GL_OP_VERTEX_ATTRIB_POINTER); cb_u32(&cb, (uint32_t)p3_loc); cb_i32(&cb, 2);
	cb_u32(&cb, GL_FLOAT); cb_u8(&cb, 0); cb_i32(&cb, 16); cb_u32(&cb, 0);
	cb_u8(&cb, RW_GL_OP_ENABLE_VERTEX_ATTRIB); cb_u32(&cb, (uint32_t)uv_loc);
	cb_u8(&cb, RW_GL_OP_VERTEX_ATTRIB_POINTER); cb_u32(&cb, (uint32_t)uv_loc); cb_i32(&cb, 2);
	cb_u32(&cb, GL_FLOAT); cb_u8(&cb, 0); cb_i32(&cb, 16); cb_u32(&cb, 8);

	cb_u8(&cb, RW_GL_OP_CREATE_TEXTURE); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_ACTIVE_TEXTURE); cb_u32(&cb, GL_TEXTURE0);
	cb_u8(&cb, RW_GL_OP_BIND_TEXTURE); cb_u32(&cb, GL_TEXTURE_2D); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_TEX_PARAMETERI); cb_u32(&cb, GL_TEXTURE_2D); cb_u32(&cb, GL_TEXTURE_MIN_FILTER); cb_i32(&cb, GL_NEAREST);
	cb_u8(&cb, RW_GL_OP_TEX_PARAMETERI); cb_u32(&cb, GL_TEXTURE_2D); cb_u32(&cb, GL_TEXTURE_MAG_FILTER); cb_i32(&cb, GL_NEAREST);
	cb_u8(&cb, RW_GL_OP_TEX_IMAGE_2D); cb_u32(&cb, GL_TEXTURE_2D); cb_i32(&cb, 0);
	cb_i32(&cb, GL_RGBA8); cb_i32(&cb, 2); cb_i32(&cb, 2); cb_i32(&cb, 0);
	cb_u32(&cb, GL_RGBA); cb_u32(&cb, GL_UNSIGNED_BYTE); cb_u32(&cb, sizeof(tex_px)); cb_u8(&cb, 1);
	cb_bytes(&cb, tex_px, sizeof(tex_px));

	cb_u8(&cb, RW_GL_OP_USE_PROGRAM); cb_u32(&cb, 1);
	cb_u8(&cb, RW_GL_OP_UNIFORM_1I); cb_i32(&cb, tx_loc); cb_i32(&cb, 0);
	cb_u8(&cb, RW_GL_OP_DRAW_ARRAYS); cb_u32(&cb, GL_TRIANGLES); cb_i32(&cb, 0); cb_i32(&cb, 6);

	if (rw_gl_exec_batch(mgr, ctx2, cb.buf, cb.len) != 0) {
		fprintf(stderr, "FAIL: exec_batch (test3 draw)\n");
		return 1;
	}
	int gl_err = query_int(mgr, ctx2, RW_GL_Q_GET_ERROR, "{}");
	if (rw_gl_readback(mgr, ctx2, &rgba, &rw, &rh) != 0 || !rgba) {
		fprintf(stderr, "FAIL: readback test3\n");
		return 1;
	}
	const uint8_t *t3_px = rgba + ((64 * 128 + 64) * 4);
	printf("TEST3_ES300_TEXTURED: center=(%u,%u,%u,%u) glGetError=%d\n",
	       t3_px[0], t3_px[1], t3_px[2], t3_px[3], gl_err);
	if (t3_px[0] != 10 || t3_px[1] != 200 || t3_px[2] != 150 || t3_px[3] != 255 || gl_err != 0) {
		fprintf(stderr, "FAIL: test3 pixel or error mismatch\n");
		free(rgba);
		return 1;
	}
	free(rgba);
	rw_gl_destroy_ctx(mgr, ctx2);

	/* ---- Test 4: 1280x800 readback + Y-flip cost measurement (10 frames) ---- */
	int32_t ctx_bench = rw_gl_create_ctx(mgr, 2, 1280, 800, RW_GL_FLAG_ALPHA);
	if (ctx_bench > 0) {
		cb_reset(&cb);
		cb_u8(&cb, RW_GL_OP_CLEAR_COLOR); cb_f32(&cb, 0.2f); cb_f32(&cb, 0.4f); cb_f32(&cb, 0.6f); cb_f32(&cb, 1.0f);
		cb_u8(&cb, RW_GL_OP_CLEAR); cb_u32(&cb, GL_COLOR_BUFFER_BIT);
		rw_gl_exec_batch(mgr, ctx_bench, cb.buf, cb.len);

		/* 2 warmup reads */
		for (int i = 0; i < 2; i++) {
			rw_gl_readback(mgr, ctx_bench, &rgba, &rw, &rh);
			free(rgba);
		}
		double min_ms = 1e9, max_ms = 0.0, sum_ms = 0.0;
		const int iters = 10;
		for (int i = 0; i < iters; i++) {
			double t0 = now_ms();
			rw_gl_readback(mgr, ctx_bench, &rgba, &rw, &rh);
			double dt = now_ms() - t0;
			free(rgba);
			if (dt < min_ms) min_ms = dt;
			if (dt > max_ms) max_ms = dt;
			sum_ms += dt;
		}
		printf("BENCH_1280x800_READBACK_YFLIP: frames=%d min=%.2fms avg=%.2fms max=%.2fms bytes=%d\n",
		       iters, min_ms, sum_ms / iters, max_ms, 1280 * 800 * 4);
		rw_gl_destroy_ctx(mgr, ctx_bench);
	}

	cb_free(&cb);
	rw_gl_mgr_destroy(mgr);

	/* ---- Test 5: Concurrent sessions sharing EGLDisplay (regression for EGL_BAD_DISPLAY 0x3008) ---- */
	{
		rw_gl_mgr *m1 = rw_gl_mgr_create();
		rw_gl_mgr *m2 = rw_gl_mgr_create();
		if (!m1 || !m2) {
			fprintf(stderr, "FAIL: test5 mgr create\n");
			return 1;
		}
		int32_t c1 = rw_gl_create_ctx(m1, 2, 64, 64, RW_GL_FLAG_ALPHA);
		int32_t c2 = rw_gl_create_ctx(m2, 2, 64, 64, RW_GL_FLAG_ALPHA);
		if (c1 <= 0 || c2 <= 0) {
			fprintf(stderr, "FAIL: test5 ctx create (c1=%d c2=%d)\n", c1, c2);
			return 1;
		}
		/* Destroying session 1 must not terminate the shared EGLDisplay for session 2. */
		rw_gl_mgr_destroy(m1);

		cmd_builder cb2;
		cb_init(&cb2);
		cb_u8(&cb2, RW_GL_OP_CLEAR_COLOR); cb_f32(&cb2, 0.0f); cb_f32(&cb2, 1.0f); cb_f32(&cb2, 0.0f); cb_f32(&cb2, 1.0f);
		cb_u8(&cb2, RW_GL_OP_CLEAR); cb_u32(&cb2, GL_COLOR_BUFFER_BIT);
		if (rw_gl_exec_batch(m2, c2, cb2.buf, cb2.len) != 0) {
			fprintf(stderr, "FAIL: test5 exec_batch on m2 after m1 destroy failed\n");
			cb_free(&cb2);
			rw_gl_mgr_destroy(m2);
			return 1;
		}
		uint8_t *px = NULL;
		int pw = 0, ph = 0;
		if (rw_gl_readback(m2, c2, &px, &pw, &ph) != 0 || !px || pw != 64 || ph != 64 ||
		    px[0] != 0 || px[1] != 255 || px[2] != 0 || px[3] != 255) {
			fprintf(stderr, "FAIL: test5 readback mismatch\n");
			free(px);
			cb_free(&cb2);
			rw_gl_mgr_destroy(m2);
			return 1;
		}
		printf("TEST5_MULTI_SESSION_SURVIVES_DESTROY: pixel=(%u,%u,%u,%u)\n",
		       px[0], px[1], px[2], px[3]);
		free(px);
		cb_free(&cb2);
		rw_gl_mgr_destroy(m2);
	}

	printf("ALL_TESTS_PASSED\n");
	return 0;
}
