#include "rw_render.h"
#include "rw_video_enc.h"

#include "../stomp-render/sr_dom.h"
#include "../stomp-render/sr_font.h"
#include "../stomp-render/sr_layout.h"
#include "../stomp-render/sr_paint.h"

#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <zlib.h>

#define WIRE_MAGIC_0       0x53
#define WIRE_MAGIC_1       0x57
#define WIRE_VERSION       1
#define WIRE_HEADER_BYTES  12
#define WIRE_OP_CUSTOM     0x7f

#define WIRE_TAG_FALSE     0x02
#define WIRE_TAG_TRUE      0x03
#define WIRE_TAG_INT32     0x04
#define WIRE_TAG_FLOAT64   0x05
#define WIRE_TAG_STRING    0x06
#define WIRE_TAG_BYTES     0x08
#define WIRE_TAG_OBJECT    0x0a

struct rw_render_ctx {
	sr_doc *doc;
	sr_font_ctx *font;
	sr_fb *fb;
	rw_video_enc *video_enc;
	uint32_t video_fps;
	uint32_t video_bitrate;
	uint64_t start_us;
	bool video_init_failed;
	rw_v8_send_fn send_fn;
	void *user_data;
	rw_render_codec codec;
	uint16_t seq;
};

static uint64_t rw_render_now_us(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (uint64_t)ts.tv_sec * 1000000ULL + (uint64_t)(ts.tv_nsec / 1000ULL);
}

typedef struct wp_out {
	uint8_t *data;
	size_t len;
	size_t cap;
} wp_out;

static int wp_reserve(wp_out *b, size_t need) {
	if (b->len + need <= b->cap) return 0;
	size_t nc = b->cap == 0 ? 4096 : b->cap * 2;
	while (nc < b->len + need) nc *= 2;
	uint8_t *p = (uint8_t *)realloc(b->data, nc);
	if (!p) return -1;
	b->data = p;
	b->cap = nc;
	return 0;
}

static void wp_u8(wp_out *b, uint8_t v) {
	if (wp_reserve(b, 1) == 0) b->data[b->len++] = v;
}

static void wp_varuint(wp_out *b, uint32_t v) {
	while (v >= 0x80) {
		wp_u8(b, (uint8_t)((v & 0x7f) | 0x80));
		v >>= 7;
	}
	wp_u8(b, (uint8_t)v);
}

static void wp_str(wp_out *b, const char *s) {
	uint32_t n = (uint32_t)(s ? strlen(s) : 0);
	wp_u8(b, WIRE_TAG_STRING);
	wp_varuint(b, n);
	if (n > 0 && wp_reserve(b, n) == 0) {
		memcpy(b->data + b->len, s, n);
		b->len += n;
	}
}

static void wp_zigzag(wp_out *b, int32_t v) {
	uint32_t zz = ((uint32_t)v << 1) ^ (uint32_t)(v >> 31);
	wp_varuint(b, zz);
}

static void wp_int(wp_out *b, int32_t v) {
	wp_u8(b, WIRE_TAG_INT32);
	wp_zigzag(b, v);
}

static void wp_f64(wp_out *b, double v) {
	wp_u8(b, WIRE_TAG_FLOAT64);
	if (wp_reserve(b, 8) == 0) {
		memcpy(b->data + b->len, &v, 8);
		b->len += 8;
	}
}

static void wp_bool(wp_out *b, bool v) {
	wp_u8(b, v ? WIRE_TAG_TRUE : WIRE_TAG_FALSE);
}

static void wp_bytes(wp_out *b, const uint8_t *src, size_t n) {
	wp_u8(b, WIRE_TAG_BYTES);
	wp_varuint(b, (uint32_t)n);
	if (n > 0 && wp_reserve(b, n) == 0) {
		memcpy(b->data + b->len, src, n);
		b->len += n;
	}
}

static void wp_header(wp_out *b, uint8_t opcode, uint16_t seq) {
	uint32_t raw_len = (uint32_t)(b->len - WIRE_HEADER_BYTES);
	b->data[0] = WIRE_MAGIC_0;
	b->data[1] = WIRE_MAGIC_1;
	b->data[2] = WIRE_VERSION;
	b->data[3] = 0;
	b->data[4] = opcode;
	b->data[5] = 0;
	b->data[6] = (uint8_t)(seq & 0xff);
	b->data[7] = (uint8_t)((seq >> 8) & 0xff);
	b->data[8] = (uint8_t)(raw_len & 0xff);
	b->data[9] = (uint8_t)((raw_len >> 8) & 0xff);
	b->data[10] = (uint8_t)((raw_len >> 16) & 0xff);
	b->data[11] = (uint8_t)((raw_len >> 24) & 0xff);
}

rw_render_ctx *rw_render_create(uint32_t width,
                                uint32_t height,
                                rw_v8_send_fn send_fn,
                                void *user_data) {
	rw_render_ctx *ctx = (rw_render_ctx *)calloc(1, sizeof(rw_render_ctx));
	if (!ctx) return NULL;
	ctx->doc = sr_doc_create();
	ctx->font = sr_font_create();
	ctx->fb = sr_fb_create(width ? width : 960, height ? height : 640);
	ctx->send_fn = send_fn;
	ctx->user_data = user_data;
	ctx->codec = RW_RENDER_CODEC_PNG;
	ctx->video_fps = 30;
	ctx->video_bitrate = 2000000;
	ctx->start_us = rw_render_now_us();
	if (!ctx->doc || !ctx->font || !ctx->fb) {
		rw_render_destroy(ctx);
		return NULL;
	}
	return ctx;
}

void rw_render_destroy(rw_render_ctx *ctx) {
	if (!ctx) return;
	if (ctx->video_enc) rw_video_enc_destroy(ctx->video_enc);
	sr_fb_destroy(ctx->fb);
	sr_font_destroy(ctx->font);
	sr_doc_destroy(ctx->doc);
	free(ctx);
}

void rw_render_set_send(rw_render_ctx *ctx, rw_v8_send_fn send_fn, void *user_data) {
	if (!ctx) return;
	ctx->send_fn = send_fn;
	ctx->user_data = user_data;
}

void rw_render_set_codec(rw_render_ctx *ctx, rw_render_codec codec) {
	if (!ctx) return;
	ctx->codec = codec;
	if (codec != RW_RENDER_CODEC_H264 && ctx->video_enc) {
		rw_video_enc_destroy(ctx->video_enc);
		ctx->video_enc = NULL;
	}
	ctx->video_init_failed = false;
}

void rw_render_set_video_options(rw_render_ctx *ctx, uint32_t fps, uint32_t target_bitrate) {
	if (!ctx) return;
	if (fps > 0) ctx->video_fps = fps;
	if (target_bitrate > 0) ctx->video_bitrate = target_bitrate;
	if (ctx->video_enc) {
		rw_video_enc_destroy(ctx->video_enc);
		ctx->video_enc = NULL;
	}
	ctx->video_init_failed = false;
}

void rw_render_request_keyframe(rw_render_ctx *ctx) {
	if (ctx && ctx->video_enc) rw_video_enc_request_idr(ctx->video_enc);
}

const char *rw_render_video_backend_name(const rw_render_ctx *ctx) {
	if (!ctx || !ctx->video_enc) return "none";
	return rw_video_enc_backend_name(ctx->video_enc);
}

int rw_render_resize(rw_render_ctx *ctx, uint32_t width, uint32_t height) {
	if (!ctx) return -1;
	int rc = sr_fb_resize(ctx->fb, width, height);
	if (rc == 0) {
		ctx->doc->dirty = true;
		if (ctx->video_enc) {
			rw_video_enc_destroy(ctx->video_enc);
			ctx->video_enc = NULL;
		}
		ctx->video_init_failed = false;
	}
	return rc;
}

int rw_render_load_html(rw_render_ctx *ctx, const char *html, size_t len) {
	if (!ctx) return -1;
	return sr_doc_load_html(ctx->doc, html, len);
}

int rw_render_add_stylesheet(rw_render_ctx *ctx, const char *css, size_t len) {
	if (!ctx) return -1;
	return sr_doc_add_stylesheet(ctx->doc, css, len);
}

int rw_render_create_element(rw_render_ctx *ctx, uint32_t id, const char *tag) {
	return (ctx && sr_doc_create_element(ctx->doc, id, tag)) ? 0 : -1;
}

int rw_render_create_text(rw_render_ctx *ctx, uint32_t id, const char *text, size_t len) {
	return (ctx && sr_doc_create_text(ctx->doc, id, text, len)) ? 0 : -1;
}

int rw_render_set_attr(rw_render_ctx *ctx, uint32_t id, const char *name, const char *value) {
	return ctx ? sr_doc_set_attr(ctx->doc, id, name, value) : -1;
}

int rw_render_set_text(rw_render_ctx *ctx, uint32_t id, const char *text, size_t len) {
	return ctx ? sr_doc_set_text(ctx->doc, id, text, len) : -1;
}

int rw_render_append_child(rw_render_ctx *ctx, uint32_t parent_id, uint32_t child_id) {
	return ctx ? sr_doc_append_child(ctx->doc, parent_id, child_id) : -1;
}

uint32_t rw_render_body_id(const rw_render_ctx *ctx) {
	if (!ctx || !ctx->doc) return 0;
	return ctx->doc->body_id ? ctx->doc->body_id : ctx->doc->root_id;
}

int rw_render_insert_before(rw_render_ctx *ctx, uint32_t parent_id, uint32_t child_id, uint32_t ref_id) {
	return ctx ? sr_doc_insert_before(ctx->doc, parent_id, child_id, ref_id) : -1;
}

int rw_render_remove_child(rw_render_ctx *ctx, uint32_t parent_id, uint32_t child_id) {
	return ctx ? sr_doc_remove_child(ctx->doc, parent_id, child_id) : -1;
}

int rw_render_add_listener(rw_render_ctx *ctx, uint32_t id) {
	return ctx ? sr_doc_add_listener(ctx->doc, id) : -1;
}

int rw_render_set_canvas_pixels(rw_render_ctx *ctx,
                                uint32_t node_id,
                                uint32_t width,
                                uint32_t height,
                                const uint8_t *rgba,
                                size_t len) {
	if (!ctx || !ctx->doc || node_id == 0 || width == 0 || height == 0 || width > 16384 || height > 16384) {
		return -1;
	}
	int rc = sr_doc_set_canvas_pixels(ctx->doc, node_id, (int)width, (int)height, rgba, len);
	if (rc == 0) {
		ctx->doc->dirty = true;
		if (ctx->fb) sr_fb_mark_full_dirty(ctx->fb);
	}
	return rc;
}

int rw_render_flush_frame(rw_render_ctx *ctx, float scroll_y, size_t *out_frame_len) {
	if (!ctx || !ctx->send_fn) return -1;

	if (ctx->doc->dirty) {
		sr_layout_doc(ctx->doc, ctx->font, (float)ctx->fb->width, (float)ctx->fb->height, NULL);
	}
	sr_paint_doc(ctx->doc, ctx->font, ctx->fb, scroll_y, NULL);

	const char *codec_name = "png";
	const char *format_name = "rgba8";
	const char *codec_string = NULL;
	bool is_keyframe = true;
	uint8_t *payload = NULL;
	size_t payload_len = 0;

	if (ctx->codec == RW_RENDER_CODEC_H264) {
		if (!ctx->video_enc && !ctx->video_init_failed) {
			rw_video_enc_config vcfg;
			memset(&vcfg, 0, sizeof(vcfg));
			vcfg.width = ctx->fb->width;
			vcfg.height = ctx->fb->height;
			vcfg.fps = ctx->video_fps ? ctx->video_fps : 30;
			vcfg.target_bitrate = ctx->video_bitrate ? ctx->video_bitrate : 2000000;
			ctx->video_enc = rw_video_enc_create(&vcfg);
			if (!ctx->video_enc) {
				ctx->video_init_failed = true;
			}
		}
		if (ctx->video_enc &&
		    rw_video_enc_encode_rgba(ctx->video_enc,
		                             ctx->fb->pixels,
		                             ctx->fb->stride,
		                             false,
		                             &payload,
		                             &payload_len,
		                             &is_keyframe) == 0) {
			codec_name = "h264";
			format_name = "annexb";
			codec_string = rw_video_enc_codec_string(ctx->video_enc);
		} else {
			/* Automatic fallback to PNG if no H.264 backend is available. */
			codec_name = "png";
			if (sr_encode_png_region(ctx->fb->pixels, ctx->fb->stride,
			                         0, 0, ctx->fb->width, ctx->fb->height,
			                         &payload, &payload_len) != 0) {
				return -1;
			}
		}
	} else if (ctx->codec == RW_RENDER_CODEC_PNG) {
		codec_name = "png";
		if (sr_encode_png_region(ctx->fb->pixels, ctx->fb->stride,
		                         0, 0, ctx->fb->width, ctx->fb->height,
		                         &payload, &payload_len) != 0) {
			return -1;
		}
	} else if (ctx->codec == RW_RENDER_CODEC_ZLIB) {
		codec_name = "zlib";
		size_t raw_len = (size_t)ctx->fb->stride * ctx->fb->height;
		uLongf zlen = compressBound((uLong)raw_len);
		payload = (uint8_t *)malloc(zlen);
		if (!payload || compress2(payload, &zlen, ctx->fb->pixels, (uLong)raw_len, 6) != Z_OK) {
			free(payload);
			return -1;
		}
		payload_len = (size_t)zlen;
	} else {
		codec_name = "raw";
		payload_len = (size_t)ctx->fb->stride * ctx->fb->height;
		payload = (uint8_t *)malloc(payload_len);
		if (!payload) return -1;
		memcpy(payload, ctx->fb->pixels, payload_len);
	}

	uint8_t dirty_bytes[16];
	int32_t rect[4] = {0, 0, (int32_t)ctx->fb->width, (int32_t)ctx->fb->height};
	memcpy(dirty_bytes, rect, sizeof(dirty_bytes));

	uint64_t ts_us = rw_render_now_us() - ctx->start_us;
	uint32_t prop_count = codec_string ? 13 : 12;

	wp_out b = {0};
	wp_reserve(&b, WIRE_HEADER_BYTES + 320 + payload_len);
	b.len = WIRE_HEADER_BYTES;

	wp_u8(&b, WIRE_TAG_OBJECT);
	wp_varuint(&b, prop_count);

	wp_str(&b, "kind");        wp_str(&b, "PAINT_FRAME");
	wp_str(&b, "frameId");     wp_int(&b, (int32_t)ctx->fb->frame_id);
	wp_str(&b, "timestampUs"); wp_f64(&b, (double)ts_us);
	wp_str(&b, "width");       wp_int(&b, (int32_t)ctx->fb->width);
	wp_str(&b, "height");      wp_int(&b, (int32_t)ctx->fb->height);
	wp_str(&b, "stride");      wp_int(&b, (int32_t)ctx->fb->stride);
	wp_str(&b, "format");      wp_str(&b, format_name);
	wp_str(&b, "full");        wp_bool(&b, true);
	wp_str(&b, "keyframe");    wp_bool(&b, is_keyframe);
	wp_str(&b, "codec");       wp_str(&b, codec_name);
	if (codec_string) {
		wp_str(&b, "codecString"); wp_str(&b, codec_string);
	}
	wp_str(&b, "dirty");       wp_bytes(&b, dirty_bytes, sizeof(dirty_bytes));
	wp_str(&b, "data");        wp_bytes(&b, payload, payload_len);

	free(payload);
	wp_header(&b, WIRE_OP_CUSTOM, ctx->seq++);
	ctx->send_fn(ctx->user_data, b.data, b.len);
	if (out_frame_len) *out_frame_len = b.len;
	free(b.data);
	sr_fb_clear_dirty(ctx->fb);
	return 0;
}
