#ifndef RW_RENDER_H
#define RW_RENDER_H

#include <stddef.h>
#include <stdint.h>

#include "rw_v8.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum rw_render_codec {
	RW_RENDER_CODEC_PNG = 0,
	RW_RENDER_CODEC_ZLIB,
	RW_RENDER_CODEC_RAW,
	RW_RENDER_CODEC_H264,
} rw_render_codec;

typedef struct rw_render_ctx rw_render_ctx;

rw_render_ctx *rw_render_create(uint32_t width,
                                uint32_t height,
                                rw_v8_send_fn send_fn,
                                void *user_data);
void rw_render_destroy(rw_render_ctx *ctx);
void rw_render_set_send(rw_render_ctx *ctx, rw_v8_send_fn send_fn, void *user_data);
void rw_render_set_codec(rw_render_ctx *ctx, rw_render_codec codec);
void rw_render_set_video_options(rw_render_ctx *ctx, uint32_t fps, uint32_t target_bitrate);
void rw_render_request_keyframe(rw_render_ctx *ctx);
const char *rw_render_video_backend_name(const rw_render_ctx *ctx);
int rw_render_resize(rw_render_ctx *ctx, uint32_t width, uint32_t height);

/* Load initial HTML into the server-side DOM. */
int rw_render_load_html(rw_render_ctx *ctx, const char *html, size_t len);

/* Append CSS rules to the document stylesheet. */
int rw_render_add_stylesheet(rw_render_ctx *ctx, const char *css, size_t len);

/* VDOM mutation entry points matching the remote worker mutation stream. */
int rw_render_create_element(rw_render_ctx *ctx, uint32_t id, const char *tag);
int rw_render_create_text(rw_render_ctx *ctx, uint32_t id, const char *text, size_t len);
int rw_render_set_attr(rw_render_ctx *ctx, uint32_t id, const char *name, const char *value);
int rw_render_set_text(rw_render_ctx *ctx, uint32_t id, const char *text, size_t len);
int rw_render_append_child(rw_render_ctx *ctx, uint32_t parent_id, uint32_t child_id);
uint32_t rw_render_body_id(const rw_render_ctx *ctx);
int rw_render_insert_before(rw_render_ctx *ctx, uint32_t parent_id, uint32_t child_id, uint32_t ref_id);
int rw_render_remove_child(rw_render_ctx *ctx, uint32_t parent_id, uint32_t child_id);
int rw_render_add_listener(rw_render_ctx *ctx, uint32_t id);
int rw_render_set_canvas_pixels(rw_render_ctx *ctx,
                                uint32_t node_id,
                                uint32_t width,
                                uint32_t height,
                                const uint8_t *rgba,
                                size_t len);

/* Run layout + paint and emit a PAINT_FRAME over WIRE_OP_CUSTOM (0x7f).
 * Returns 0 on success. If out_frame_len != NULL, reports bytes sent. */
int rw_render_flush_frame(rw_render_ctx *ctx, float scroll_y, size_t *out_frame_len);

#ifdef __cplusplus
}
#endif

#endif /* RW_RENDER_H */
