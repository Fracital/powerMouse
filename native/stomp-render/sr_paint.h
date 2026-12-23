#ifndef SR_PAINT_H
#define SR_PAINT_H

#include "sr_dom.h"
#include "sr_font.h"

#ifdef __cplusplus
extern "C" {
#endif

#define SR_MAX_DIRTY_RECTS 32

typedef struct sr_fb {
	uint32_t width;
	uint32_t height;
	uint32_t stride; /* bytes per row = width * 4 */
	uint8_t *pixels; /* RGBA8 premult-free straight alpha, opaque white base */
	uint64_t frame_id;

	sr_irect dirty[SR_MAX_DIRTY_RECTS];
	uint32_t dirty_count;
	bool full_dirty;
} sr_fb;

typedef struct sr_paint_stats {
	double paint_ms;
	uint32_t boxes_painted;
	uint32_t glyphs_blitted;
	uint32_t dirty_rects;
} sr_paint_stats;

sr_fb *sr_fb_create(uint32_t width, uint32_t height);
void sr_fb_destroy(sr_fb *fb);
int sr_fb_resize(sr_fb *fb, uint32_t width, uint32_t height);
void sr_fb_mark_dirty(sr_fb *fb, int32_t x, int32_t y, int32_t w, int32_t h);
void sr_fb_mark_full_dirty(sr_fb *fb);
void sr_fb_clear_dirty(sr_fb *fb);

int sr_paint_doc(sr_doc *doc,
                 sr_font_ctx *font,
                 sr_fb *fb,
                 float scroll_y,
                 sr_paint_stats *stats);

/* Encode RGBA8 image region to PNG in memory (caller frees *out_buf). */
int sr_encode_png_region(const uint8_t *pixels,
                         uint32_t stride,
                         uint32_t x,
                         uint32_t y,
                         uint32_t w,
                         uint32_t h,
                         uint8_t **out_buf,
                         size_t *out_len);

/* Write entire framebuffer to a PNG file on disk using zlib. */
int sr_fb_write_png(const sr_fb *fb, const char *path);

#ifdef __cplusplus
}
#endif

#endif /* SR_PAINT_H */
