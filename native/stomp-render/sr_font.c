#include "sr_font.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#ifdef SR_HAS_FREETYPE
#include <ft2build.h>
#include FT_FREETYPE_H
#endif

/* Minimal UTF-8 decoder returning next codepoint and advancing *p. */
static uint32_t utf8_next(const char **p, const char *end) {
	if (*p >= end) return 0;
	const uint8_t *s = (const uint8_t *)*p;
	if (s[0] < 0x80) {
		*p += 1;
		return s[0];
	}
	if ((s[0] & 0xE0) == 0xC0 && *p + 2 <= end) {
		uint32_t cp = ((uint32_t)(s[0] & 0x1F) << 6) | (uint32_t)(s[1] & 0x3F);
		*p += 2;
		return cp;
	}
	if ((s[0] & 0xF0) == 0xE0 && *p + 3 <= end) {
		uint32_t cp = ((uint32_t)(s[0] & 0x0F) << 12) |
		              ((uint32_t)(s[1] & 0x3F) << 6) |
		              (uint32_t)(s[2] & 0x3F);
		*p += 3;
		return cp;
	}
	if ((s[0] & 0xF8) == 0xF0 && *p + 4 <= end) {
		uint32_t cp = ((uint32_t)(s[0] & 0x07) << 18) |
		              ((uint32_t)(s[1] & 0x3F) << 12) |
		              ((uint32_t)(s[2] & 0x3F) << 6) |
		              (uint32_t)(s[3] & 0x3F);
		*p += 4;
		return cp;
	}
	*p += 1;
	return '?';
}

/* Compact 5x7 ASCII bitmap fallback (printable 32..126) for zero-dep offline builds. */
static const uint8_t g_font5x7[95][5] = {
	{0x00,0x00,0x00,0x00,0x00}, /* ' ' */
	{0x00,0x00,0x5F,0x00,0x00}, /* '!' */
	{0x00,0x07,0x00,0x07,0x00}, /* '"' */
	{0x14,0x7F,0x14,0x7F,0x14}, /* '#' */
	{0x24,0x2A,0x7F,0x2A,0x12}, /* '$' */
	{0x23,0x13,0x08,0x64,0x62}, /* '%' */
	{0x36,0x49,0x55,0x22,0x50}, /* '&' */
	{0x00,0x05,0x03,0x00,0x00}, /* ''' */
	{0x00,0x1C,0x22,0x41,0x00}, /* '(' */
	{0x00,0x41,0x22,0x1C,0x00}, /* ')' */
	{0x14,0x08,0x3E,0x08,0x14}, /* '*' */
	{0x08,0x08,0x3E,0x08,0x08}, /* '+' */
	{0x00,0x50,0x30,0x00,0x00}, /* ',' */
	{0x08,0x08,0x08,0x08,0x08}, /* '-' */
	{0x00,0x60,0x60,0x00,0x00}, /* '.' */
	{0x20,0x10,0x08,0x04,0x02}, /* '/' */
	{0x3E,0x51,0x49,0x45,0x3E}, /* '0' */
	{0x00,0x42,0x7F,0x40,0x00}, /* '1' */
	{0x42,0x61,0x51,0x49,0x46}, /* '2' */
	{0x21,0x41,0x45,0x4B,0x31}, /* '3' */
	{0x18,0x14,0x12,0x7F,0x10}, /* '4' */
	{0x27,0x45,0x45,0x45,0x39}, /* '5' */
	{0x3C,0x4A,0x49,0x49,0x30}, /* '6' */
	{0x01,0x71,0x09,0x05,0x03}, /* '7' */
	{0x36,0x49,0x49,0x49,0x36}, /* '8' */
	{0x06,0x49,0x49,0x29,0x1E}, /* '9' */
	{0x00,0x36,0x36,0x00,0x00}, /* ':' */
	{0x00,0x56,0x36,0x00,0x00}, /* ';' */
	{0x08,0x14,0x22,0x41,0x00}, /* '<' */
	{0x14,0x14,0x14,0x14,0x14}, /* '=' */
	{0x00,0x41,0x22,0x14,0x08}, /* '>' */
	{0x02,0x01,0x51,0x09,0x06}, /* '?' */
	{0x32,0x49,0x79,0x41,0x3E}, /* '@' */
	{0x7E,0x11,0x11,0x11,0x7E}, /* 'A' */
	{0x7F,0x49,0x49,0x49,0x36}, /* 'B' */
	{0x3E,0x41,0x41,0x41,0x22}, /* 'C' */
	{0x7F,0x41,0x41,0x22,0x1C}, /* 'D' */
	{0x7F,0x49,0x49,0x49,0x41}, /* 'E' */
	{0x7F,0x09,0x09,0x09,0x01}, /* 'F' */
	{0x3E,0x41,0x49,0x49,0x7A}, /* 'G' */
	{0x7F,0x08,0x08,0x08,0x7F}, /* 'H' */
	{0x00,0x41,0x7F,0x41,0x00}, /* 'I' */
	{0x20,0x40,0x41,0x3F,0x01}, /* 'J' */
	{0x7F,0x08,0x14,0x22,0x41}, /* 'K' */
	{0x7F,0x40,0x40,0x40,0x40}, /* 'L' */
	{0x7F,0x02,0x0C,0x02,0x7F}, /* 'M' */
	{0x7F,0x04,0x08,0x10,0x7F}, /* 'N' */
	{0x3E,0x41,0x41,0x41,0x3E}, /* 'O' */
	{0x7F,0x09,0x09,0x09,0x06}, /* 'P' */
	{0x3E,0x41,0x51,0x21,0x5E}, /* 'Q' */
	{0x7F,0x09,0x19,0x29,0x46}, /* 'R' */
	{0x46,0x49,0x49,0x49,0x31}, /* 'S' */
	{0x01,0x01,0x7F,0x01,0x01}, /* 'T' */
	{0x3F,0x40,0x40,0x40,0x3F}, /* 'U' */
	{0x1F,0x20,0x40,0x20,0x1F}, /* 'V' */
	{0x3F,0x40,0x38,0x40,0x3F}, /* 'W' */
	{0x63,0x14,0x08,0x14,0x63}, /* 'X' */
	{0x07,0x08,0x70,0x08,0x07}, /* 'Y' */
	{0x61,0x51,0x49,0x45,0x43}, /* 'Z' */
	{0x00,0x7F,0x41,0x41,0x00}, /* '[' */
	{0x02,0x04,0x08,0x10,0x20}, /* '\' */
	{0x00,0x41,0x41,0x7F,0x00}, /* ']' */
	{0x04,0x02,0x01,0x02,0x04}, /* '^' */
	{0x40,0x40,0x40,0x40,0x40}, /* '_' */
	{0x00,0x01,0x02,0x04,0x00}, /* '`' */
	{0x20,0x54,0x54,0x54,0x78}, /* 'a' */
	{0x7F,0x48,0x44,0x44,0x38}, /* 'b' */
	{0x38,0x44,0x44,0x44,0x20}, /* 'c' */
	{0x38,0x44,0x44,0x48,0x7F}, /* 'd' */
	{0x38,0x54,0x54,0x54,0x18}, /* 'e' */
	{0x08,0x7E,0x09,0x01,0x02}, /* 'f' */
	{0x0C,0x52,0x52,0x52,0x3E}, /* 'g' */
	{0x7F,0x08,0x04,0x04,0x78}, /* 'h' */
	{0x00,0x44,0x7D,0x40,0x00}, /* 'i' */
	{0x20,0x40,0x44,0x3D,0x00}, /* 'j' */
	{0x7F,0x10,0x28,0x44,0x00}, /* 'k' */
	{0x00,0x41,0x7F,0x40,0x00}, /* 'l' */
	{0x7C,0x04,0x18,0x04,0x78}, /* 'm' */
	{0x7C,0x08,0x04,0x04,0x78}, /* 'n' */
	{0x38,0x44,0x44,0x44,0x38}, /* 'o' */
	{0x7C,0x14,0x14,0x14,0x08}, /* 'p' */
	{0x08,0x14,0x14,0x18,0x7C}, /* 'q' */
	{0x7C,0x08,0x04,0x04,0x08}, /* 'r' */
	{0x48,0x54,0x54,0x54,0x20}, /* 's' */
	{0x04,0x3F,0x44,0x40,0x20}, /* 't' */
	{0x3C,0x40,0x40,0x20,0x7C}, /* 'u' */
	{0x1C,0x20,0x40,0x20,0x1C}, /* 'v' */
	{0x3C,0x40,0x30,0x40,0x3C}, /* 'w' */
	{0x44,0x28,0x10,0x28,0x44}, /* 'x' */
	{0x0C,0x50,0x50,0x50,0x3C}, /* 'y' */
	{0x44,0x64,0x54,0x4C,0x44}, /* 'z' */
	{0x00,0x08,0x36,0x41,0x00}, /* '{' */
	{0x00,0x00,0x7F,0x00,0x00}, /* '|' */
	{0x00,0x41,0x36,0x08,0x00}, /* '}' */
	{0x08,0x04,0x08,0x10,0x08}, /* '~' */
};

typedef struct sr_glyph_entry {
	uint64_t key;
	sr_glyph glyph;
	uint8_t *alpha_buf;
	bool used;
} sr_glyph_entry;

#define SR_GLYPH_CACHE_CAP 4096

struct sr_font_ctx {
	bool has_ft;
#ifdef SR_HAS_FREETYPE
	FT_Library ft_lib;
	FT_Face face_sans;
	FT_Face face_sans_bold;
	FT_Face face_mono;
	FT_Face face_mono_bold;
#endif
	sr_glyph_entry *cache;
	size_t cache_cap;
};

static uint64_t glyph_key(uint32_t cp, int px_size, int face_idx) {
	return ((uint64_t)cp << 20) | ((uint64_t)(px_size & 0x3FF) << 4) | (uint64_t)(face_idx & 0xF);
}

static uint32_t mix64(uint64_t k) {
	k ^= k >> 33;
	k *= 0xff51afd7ed558ccdULL;
	k ^= k >> 33;
	k *= 0xc4ceb9fe1a85ec53ULL;
	k ^= k >> 33;
	return (uint32_t)k;
}

sr_font_ctx *sr_font_create(void) {
	sr_font_ctx *ctx = (sr_font_ctx *)calloc(1, sizeof(sr_font_ctx));
	if (!ctx) return NULL;
	ctx->cache_cap = SR_GLYPH_CACHE_CAP;
	ctx->cache = (sr_glyph_entry *)calloc(ctx->cache_cap, sizeof(sr_glyph_entry));

#ifdef SR_HAS_FREETYPE
	if (FT_Init_FreeType(&ctx->ft_lib) == 0) {
		const char *sans = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
		const char *sans_b = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
		const char *mono = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf";
		const char *mono_b = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf";
		if (FT_New_Face(ctx->ft_lib, sans, 0, &ctx->face_sans) == 0) {
			ctx->has_ft = true;
			if (FT_New_Face(ctx->ft_lib, sans_b, 0, &ctx->face_sans_bold) != 0)
				ctx->face_sans_bold = ctx->face_sans;
			if (FT_New_Face(ctx->ft_lib, mono, 0, &ctx->face_mono) != 0)
				ctx->face_mono = ctx->face_sans;
			if (FT_New_Face(ctx->ft_lib, mono_b, 0, &ctx->face_mono_bold) != 0)
				ctx->face_mono_bold = ctx->face_mono;
		}
	}
#endif
	return ctx;
}

void sr_font_destroy(sr_font_ctx *ctx) {
	if (!ctx) return;
	if (ctx->cache) {
		for (size_t i = 0; i < ctx->cache_cap; i++) free(ctx->cache[i].alpha_buf);
		free(ctx->cache);
	}
#ifdef SR_HAS_FREETYPE
	if (ctx->face_mono_bold && ctx->face_mono_bold != ctx->face_mono) FT_Done_Face(ctx->face_mono_bold);
	if (ctx->face_mono && ctx->face_mono != ctx->face_sans) FT_Done_Face(ctx->face_mono);
	if (ctx->face_sans_bold && ctx->face_sans_bold != ctx->face_sans) FT_Done_Face(ctx->face_sans_bold);
	if (ctx->face_sans) FT_Done_Face(ctx->face_sans);
	if (ctx->ft_lib) FT_Done_FreeType(ctx->ft_lib);
#endif
	free(ctx);
}

bool sr_font_is_freetype(const sr_font_ctx *ctx) {
	return ctx && ctx->has_ft;
}

#ifdef SR_HAS_FREETYPE
static FT_Face pick_face(sr_font_ctx *ctx, int font_weight, bool monospace) {
	bool bold = (font_weight >= 600);
	if (monospace) return bold ? ctx->face_mono_bold : ctx->face_mono;
	return bold ? ctx->face_sans_bold : ctx->face_sans;
}
#endif

static int pick_face_idx(int font_weight, bool monospace) {
	return (monospace ? 2 : 0) | (font_weight >= 600 ? 1 : 0);
}

void sr_font_metrics(sr_font_ctx *ctx,
                     float font_size,
                     int font_weight,
                     bool monospace,
                     float *out_ascent,
                     float *out_descent,
                     float *out_line_height) {
	if (font_size < 4.0f) font_size = 4.0f;
#ifdef SR_HAS_FREETYPE
	if (ctx && ctx->has_ft) {
		FT_Face face = pick_face(ctx, font_weight, monospace);
		if (face) {
			float scale = font_size / (float)face->units_per_EM;
			float asc = (float)face->ascender * scale;
			float desc = -(float)face->descender * scale;
			if (out_ascent) *out_ascent = asc;
			if (out_descent) *out_descent = desc;
			if (out_line_height) *out_line_height = (float)face->height * scale;
			return;
		}
	}
#endif
	(void)ctx;
	(void)font_weight;
	(void)monospace;
	if (out_ascent) *out_ascent = font_size * 0.8f;
	if (out_descent) *out_descent = font_size * 0.2f;
	if (out_line_height) *out_line_height = font_size * 1.25f;
}

const sr_glyph *sr_font_get_glyph(sr_font_ctx *ctx,
                                  uint32_t cp,
                                  float font_size,
                                  int font_weight,
                                  bool monospace) {
	if (!ctx || !ctx->cache) return NULL;
	int px = (int)(font_size + 0.5f);
	if (px < 6) px = 6;
	if (px > 128) px = 128;
	int fidx = pick_face_idx(font_weight, monospace);
	uint64_t key = glyph_key(cp, px, fidx);
	size_t mask = ctx->cache_cap - 1;
	size_t pos = mix64(key) & mask;

	if (ctx->cache[pos].used && ctx->cache[pos].key == key) {
		return &ctx->cache[pos].glyph;
	}

	sr_glyph_entry *e = &ctx->cache[pos];
	free(e->alpha_buf);
	e->alpha_buf = NULL;
	e->used = true;
	e->key = key;
	memset(&e->glyph, 0, sizeof(e->glyph));

#ifdef SR_HAS_FREETYPE
	if (ctx->has_ft) {
		FT_Face face = pick_face(ctx, font_weight, monospace);
		if (face && FT_Set_Pixel_Sizes(face, 0, (FT_UInt)px) == 0 &&
		    FT_Load_Char(face, cp, FT_LOAD_RENDER | FT_LOAD_TARGET_NORMAL) == 0) {
			FT_GlyphSlot g = face->glyph;
			int w = (int)g->bitmap.width;
			int h = (int)g->bitmap.rows;
			e->glyph.w = w;
			e->glyph.h = h;
			e->glyph.bearing_x = g->bitmap_left;
			e->glyph.bearing_y = g->bitmap_top;
			e->glyph.advance = (float)(g->advance.x) / 64.0f;
			if (w > 0 && h > 0 && g->bitmap.buffer) {
				size_t sz = (size_t)w * (size_t)h;
				e->alpha_buf = (uint8_t *)malloc(sz);
				if (e->alpha_buf) {
					for (int row = 0; row < h; row++) {
						memcpy(e->alpha_buf + (size_t)row * (size_t)w,
						       g->bitmap.buffer + (size_t)row * (size_t)g->bitmap.pitch,
						       (size_t)w);
					}
					e->glyph.alpha = e->alpha_buf;
				}
			}
			return &e->glyph;
		}
	}
#endif

	/* Built-in 5x7 fallback scaled to px */
	int scale = px / 9;
	if (scale < 1) scale = 1;
	int bold_extra = (font_weight >= 600) ? 1 : 0;
	int idx = (cp >= 32 && cp <= 126) ? (int)(cp - 32) : (int)('?' - 32);
	int w = 5 * scale + bold_extra;
	int h = 7 * scale;
	e->glyph.w = w;
	e->glyph.h = h;
	e->glyph.bearing_x = 0;
	e->glyph.bearing_y = h;
	e->glyph.advance = (float)(6 * scale + bold_extra);
	e->alpha_buf = (uint8_t *)calloc((size_t)w * (size_t)h, 1);
	if (e->alpha_buf) {
		for (int col = 0; col < 5; col++) {
			uint8_t bits = g_font5x7[idx][col];
			for (int row = 0; row < 7; row++) {
				if ((bits >> row) & 1) {
					for (int sy = 0; sy < scale; sy++) {
						for (int sx = 0; sx < scale + bold_extra; sx++) {
							int dx = col * scale + sx;
							int dy = row * scale + sy;
							if (dx < w && dy < h) {
								e->alpha_buf[dy * w + dx] = 255;
							}
						}
					}
				}
			}
		}
		e->glyph.alpha = e->alpha_buf;
	}
	return &e->glyph;
}

float sr_font_measure_text(sr_font_ctx *ctx,
                           const char *text,
                           size_t len,
                           float font_size,
                           int font_weight,
                           bool monospace) {
	if (!ctx || !text || len == 0) return 0.0f;
	float w = 0.0f;
	const char *p = text;
	const char *end = text + len;
	while (p < end) {
		uint32_t cp = utf8_next(&p, end);
		const sr_glyph *g = sr_font_get_glyph(ctx, cp, font_size, font_weight, monospace);
		if (g) w += g->advance;
		else w += font_size * 0.5f;
	}
	return w;
}
