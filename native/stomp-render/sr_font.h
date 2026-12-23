#ifndef SR_FONT_H
#define SR_FONT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct sr_glyph {
	int w;
	int h;
	int bearing_x;
	int bearing_y;
	float advance;
	const uint8_t *alpha; /* w * h grayscale coverage */
} sr_glyph;

typedef struct sr_font_ctx sr_font_ctx;

sr_font_ctx *sr_font_create(void);
void sr_font_destroy(sr_font_ctx *ctx);

/* Returns true if FreeType2 loaded system TTF fonts; false if using built-in bitmap font. */
bool sr_font_is_freetype(const sr_font_ctx *ctx);

/* Measure advance width of a UTF-8 slice at given size/weight/monospace. */
float sr_font_measure_text(sr_font_ctx *ctx,
                           const char *text,
                           size_t len,
                           float font_size,
                           int font_weight,
                           bool monospace);

/* Return font vertical metrics in pixels. */
void sr_font_metrics(sr_font_ctx *ctx,
                     float font_size,
                     int font_weight,
                     bool monospace,
                     float *out_ascent,
                     float *out_descent,
                     float *out_line_height);

/* Look up/rasterize a single Unicode codepoint. Pointer valid until next destroy. */
const sr_glyph *sr_font_get_glyph(sr_font_ctx *ctx,
                                  uint32_t cp,
                                  float font_size,
                                  int font_weight,
                                  bool monospace);

#ifdef __cplusplus
}
#endif

#endif /* SR_FONT_H */
