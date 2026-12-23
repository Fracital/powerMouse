#include "sr_paint.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <zlib.h>

static double now_ms(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

sr_fb *sr_fb_create(uint32_t width, uint32_t height) {
	if (width == 0 || height == 0) return NULL;
	sr_fb *fb = (sr_fb *)calloc(1, sizeof(sr_fb));
	if (!fb) return NULL;
	fb->width = width;
	fb->height = height;
	fb->stride = width * 4;
	fb->pixels = (uint8_t *)malloc((size_t)fb->stride * (size_t)height);
	if (!fb->pixels) {
		free(fb);
		return NULL;
	}
	memset(fb->pixels, 255, (size_t)fb->stride * (size_t)height);
	fb->full_dirty = true;
	return fb;
}

void sr_fb_destroy(sr_fb *fb) {
	if (!fb) return;
	free(fb->pixels);
	free(fb);
}

int sr_fb_resize(sr_fb *fb, uint32_t width, uint32_t height) {
	if (!fb || width == 0 || height == 0) return -1;
	if (fb->width == width && fb->height == height) return 0;
	uint32_t stride = width * 4;
	uint8_t *p = (uint8_t *)malloc((size_t)stride * (size_t)height);
	if (!p) return -1;
	free(fb->pixels);
	fb->pixels = p;
	fb->width = width;
	fb->height = height;
	fb->stride = stride;
	sr_fb_mark_full_dirty(fb);
	return 0;
}

void sr_fb_mark_full_dirty(sr_fb *fb) {
	if (!fb) return;
	fb->full_dirty = true;
	fb->dirty_count = 1;
	fb->dirty[0].x = 0;
	fb->dirty[0].y = 0;
	fb->dirty[0].w = (int32_t)fb->width;
	fb->dirty[0].h = (int32_t)fb->height;
}

void sr_fb_mark_dirty(sr_fb *fb, int32_t x, int32_t y, int32_t w, int32_t h) {
	if (!fb || fb->full_dirty || w <= 0 || h <= 0) return;
	if (x < 0) { w += x; x = 0; }
	if (y < 0) { h += y; y = 0; }
	if (x + w > (int32_t)fb->width) w = (int32_t)fb->width - x;
	if (y + h > (int32_t)fb->height) h = (int32_t)fb->height - y;
	if (w <= 0 || h <= 0) return;

	/* Merge with an overlapping or nearby rect */
	for (uint32_t i = 0; i < fb->dirty_count; i++) {
		sr_irect *r = &fb->dirty[i];
		int32_t x1 = (x < r->x) ? x : r->x;
		int32_t y1 = (y < r->y) ? y : r->y;
		int32_t x2 = (x + w > r->x + r->w) ? x + w : r->x + r->w;
		int32_t y2 = (y + h > r->y + r->h) ? y + h : r->y + r->h;
		int64_t union_area = (int64_t)(x2 - x1) * (int64_t)(y2 - y1);
		int64_t sum_area = (int64_t)w * h + (int64_t)r->w * r->h;
		if (union_area <= sum_area + 4096) {
			r->x = x1; r->y = y1; r->w = x2 - x1; r->h = y2 - y1;
			return;
		}
	}
	if (fb->dirty_count < SR_MAX_DIRTY_RECTS) {
		fb->dirty[fb->dirty_count++] = (sr_irect){x, y, w, h};
	} else {
		sr_fb_mark_full_dirty(fb);
	}
}

void sr_fb_clear_dirty(sr_fb *fb) {
	if (!fb) return;
	fb->full_dirty = false;
	fb->dirty_count = 0;
}

static inline void blend_px(uint8_t *dst, sr_color c, uint8_t cov) {
	uint32_t sa = ((uint32_t)c.a * (uint32_t)cov + 127U) / 255U;
	if (sa == 0) return;
	if (sa == 255) {
		dst[0] = c.r;
		dst[1] = c.g;
		dst[2] = c.b;
		dst[3] = 255;
		return;
	}
	uint32_t inv = 255U - sa;
	dst[0] = (uint8_t)((c.r * sa + dst[0] * inv + 127U) / 255U);
	dst[1] = (uint8_t)((c.g * sa + dst[1] * inv + 127U) / 255U);
	dst[2] = (uint8_t)((c.b * sa + dst[2] * inv + 127U) / 255U);
	dst[3] = 255;
}

static sr_irect clip_intersect(sr_irect a, sr_irect b) {
	int32_t x1 = a.x > b.x ? a.x : b.x;
	int32_t y1 = a.y > b.y ? a.y : b.y;
	int32_t x2 = (a.x + a.w) < (b.x + b.w) ? (a.x + a.w) : (b.x + b.w);
	int32_t y2 = (a.y + a.h) < (b.y + b.h) ? (a.y + a.h) : (b.y + b.h);
	if (x2 <= x1 || y2 <= y1) return (sr_irect){0, 0, 0, 0};
	return (sr_irect){x1, y1, x2 - x1, y2 - y1};
}

static float rounded_rect_sdf(float px, float py, float x, float y, float w, float h, float r) {
	float hw = w * 0.5f;
	float hh = h * 0.5f;
	if (r > hw) r = hw;
	if (r > hh) r = hh;
	float qx = fabsf(px - (x + hw)) - (hw - r);
	float qy = fabsf(py - (y + hh)) - (hh - r);
	float ox = qx > 0.0f ? qx : 0.0f;
	float oy = qy > 0.0f ? qy : 0.0f;
	float dist = sqrtf(ox * ox + oy * oy) + (qx > qy ? (qx < 0.0f ? qx : 0.0f) : (qy < 0.0f ? qy : 0.0f)) - r;
	return dist;
}

static void fill_rect_aa(sr_fb *fb, sr_irect clip, float x, float y, float w, float h, float radius, sr_color c) {
	if (c.a == 0 || w <= 0.0f || h <= 0.0f || clip.w <= 0 || clip.h <= 0) return;
	int32_t x0 = (int32_t)floorf(x);
	int32_t y0 = (int32_t)floorf(y);
	int32_t x1 = (int32_t)ceilf(x + w);
	int32_t y1 = (int32_t)ceilf(y + h);
	if (x0 < clip.x) x0 = clip.x;
	if (y0 < clip.y) y0 = clip.y;
	if (x1 > clip.x + clip.w) x1 = clip.x + clip.w;
	if (y1 > clip.y + clip.h) y1 = clip.y + clip.h;
	if (x1 <= x0 || y1 <= y0) return;

	if (radius <= 0.5f) {
		for (int32_t py = y0; py < y1; py++) {
			uint8_t *row = fb->pixels + (size_t)py * fb->stride + (size_t)x0 * 4;
			if (c.a == 255) {
				for (int32_t px = x0; px < x1; px++, row += 4) {
					row[0] = c.r; row[1] = c.g; row[2] = c.b; row[3] = 255;
				}
			} else {
				for (int32_t px = x0; px < x1; px++, row += 4) blend_px(row, c, 255);
			}
		}
		return;
	}

	float max_r = fminf(radius, fminf(w, h) * 0.5f);
	for (int32_t py = y0; py < y1; py++) {
		uint8_t *row = fb->pixels + (size_t)py * fb->stride + (size_t)x0 * 4;
		float cy = (float)py + 0.5f;
		bool in_mid_y = (cy >= y + max_r && cy <= y + h - max_r);
		for (int32_t px = x0; px < x1; px++, row += 4) {
			float cx = (float)px + 0.5f;
			if (in_mid_y || (cx >= x + max_r && cx <= x + w - max_r)) {
				blend_px(row, c, 255);
			} else {
				float d = rounded_rect_sdf(cx, cy, x, y, w, h, max_r);
				if (d <= -0.5f) {
					blend_px(row, c, 255);
				} else if (d < 0.5f) {
					uint8_t cov = (uint8_t)((0.5f - d) * 255.0f + 0.5f);
					blend_px(row, c, cov);
				}
			}
		}
	}
}

static void draw_borders(sr_fb *fb, sr_irect clip, float x, float y, float w, float h, const sr_style *st) {
	const sr_edges *bw = &st->border_width;
	if (bw->top <= 0 && bw->right <= 0 && bw->bottom <= 0 && bw->left <= 0) return;

	if (st->border_radius > 0.5f && bw->top == bw->right && bw->right == bw->bottom && bw->bottom == bw->left) {
		/* Fast SDF ring for uniform rounded border */
		float b = bw->top;
		float r_out = fminf(st->border_radius, fminf(w, h) * 0.5f);
		float r_in = fmaxf(0.0f, r_out - b);
		sr_color c = st->border_color[0];
		int32_t x0 = (int32_t)floorf(x);
		int32_t y0 = (int32_t)floorf(y);
		int32_t x1 = (int32_t)ceilf(x + w);
		int32_t y1 = (int32_t)ceilf(y + h);
		if (x0 < clip.x) x0 = clip.x;
		if (y0 < clip.y) y0 = clip.y;
		if (x1 > clip.x + clip.w) x1 = clip.x + clip.w;
		if (y1 > clip.y + clip.h) y1 = clip.y + clip.h;
		for (int32_t py = y0; py < y1; py++) {
			uint8_t *row = fb->pixels + (size_t)py * fb->stride + (size_t)x0 * 4;
			float cy = (float)py + 0.5f;
			for (int32_t px = x0; px < x1; px++, row += 4) {
				float cx = (float)px + 0.5f;
				if (cx > x + b && cx < x + w - b && cy > y + b && cy < y + h - b &&
				    ((cy >= y + r_out && cy <= y + h - r_out) ||
				     (cx >= x + r_out && cx <= x + w - r_out))) {
					continue;
				}
				float d_out = rounded_rect_sdf(cx, cy, x, y, w, h, r_out);
				float d_in = rounded_rect_sdf(cx, cy, x + b, y + b, w - 2 * b, h - 2 * b, r_in);
				float cov_out = d_out <= -0.5f ? 1.0f : (d_out >= 0.5f ? 0.0f : (0.5f - d_out));
				float cov_in = d_in <= -0.5f ? 1.0f : (d_in >= 0.5f ? 0.0f : (0.5f - d_in));
				float cov = cov_out - cov_in;
				if (cov > 0.0f) blend_px(row, c, (uint8_t)(cov * 255.0f + 0.5f));
			}
		}
		return;
	}

	if (bw->top > 0) fill_rect_aa(fb, clip, x, y, w, bw->top, 0.0f, st->border_color[0]);
	if (bw->bottom > 0) fill_rect_aa(fb, clip, x, y + h - bw->bottom, w, bw->bottom, 0.0f, st->border_color[2]);
	if (bw->left > 0) fill_rect_aa(fb, clip, x, y, bw->left, h, 0.0f, st->border_color[3]);
	if (bw->right > 0) fill_rect_aa(fb, clip, x + w - bw->right, y, bw->right, h, 0.0f, st->border_color[1]);
}

static uint32_t utf8_next_paint(const char **p, const char *end) {
	if (*p >= end) return 0;
	const uint8_t *s = (const uint8_t *)*p;
	if (s[0] < 0x80) { *p += 1; return s[0]; }
	if ((s[0] & 0xE0) == 0xC0 && *p + 2 <= end) {
		uint32_t cp = ((uint32_t)(s[0] & 0x1F) << 6) | (uint32_t)(s[1] & 0x3F);
		*p += 2; return cp;
	}
	if ((s[0] & 0xF0) == 0xE0 && *p + 3 <= end) {
		uint32_t cp = ((uint32_t)(s[0] & 0x0F) << 12) | ((uint32_t)(s[1] & 0x3F) << 6) | (uint32_t)(s[2] & 0x3F);
		*p += 3; return cp;
	}
	if ((s[0] & 0xF8) == 0xF0 && *p + 4 <= end) {
		uint32_t cp = ((uint32_t)(s[0] & 0x07) << 18) | ((uint32_t)(s[1] & 0x3F) << 12) |
		              ((uint32_t)(s[2] & 0x3F) << 6) | (uint32_t)(s[3] & 0x3F);
		*p += 4; return cp;
	}
	*p += 1; return '?';
}

static uint32_t blit_text_run(sr_fb *fb,
                              sr_font_ctx *font,
                              sr_irect clip,
                              const char *text,
                              size_t len,
                              float x,
                              float baseline_y,
                              const sr_style *st) {
	if (!text || len == 0 || clip.w <= 0 || clip.h <= 0) return 0;
	uint32_t count = 0;
	const char *p = text;
	const char *end = text + len;
	float cur_x = x;

	while (p < end) {
		uint32_t cp = utf8_next_paint(&p, end);
		if (cp == '\n' || cp == '\r' || cp == '\t') cp = ' ';
		const sr_glyph *g = sr_font_get_glyph(font, cp, st->font_size, st->font_weight, st->monospace);
		if (!g) { cur_x += st->font_size * 0.5f; continue; }
		if (g->alpha && g->w > 0 && g->h > 0) {
			int32_t gx0 = (int32_t)floorf(cur_x) + g->bearing_x;
			int32_t gy0 = (int32_t)floorf(baseline_y) - g->bearing_y;
			for (int row = 0; row < g->h; row++) {
				int32_t py = gy0 + row;
				if (py < clip.y || py >= clip.y + clip.h) continue;
				const uint8_t *src = g->alpha + (size_t)row * (size_t)g->w;
				uint8_t *dst = fb->pixels + (size_t)py * fb->stride;
				for (int col = 0; col < g->w; col++) {
					int32_t px = gx0 + col;
					if (px < clip.x || px >= clip.x + clip.w) continue;
					uint8_t cov = src[col];
					if (cov > 0) blend_px(dst + (size_t)px * 4, st->color, cov);
				}
			}
			count++;
		}
		cur_x += g->advance;
	}
	return count;
}

static void blit_canvas_rgba(sr_fb *fb,
                             sr_irect clip,
                             float dx,
                             float dy,
                             float dw,
                             float dh,
                             const uint8_t *src_pixels,
                             int src_w,
                             int src_h,
                             int src_stride) {
	if (!fb || !fb->pixels || !src_pixels || src_w <= 0 || src_h <= 0 || src_stride < src_w * 4) return;
	if (dw <= 0.0f || dh <= 0.0f || clip.w <= 0 || clip.h <= 0) return;

	int32_t x0 = (int32_t)floorf(dx);
	int32_t y0 = (int32_t)floorf(dy);
	int32_t x1 = (int32_t)ceilf(dx + dw);
	int32_t y1 = (int32_t)ceilf(dy + dh);
	int32_t dst_w = x1 - x0;
	int32_t dst_h = y1 - y0;
	if (dst_w <= 0 || dst_h <= 0) return;

	int32_t cx0 = x0 < clip.x ? clip.x : x0;
	int32_t cy0 = y0 < clip.y ? clip.y : y0;
	int32_t cx1 = x1 > (clip.x + clip.w) ? (clip.x + clip.w) : x1;
	int32_t cy1 = y1 > (clip.y + clip.h) ? (clip.y + clip.h) : y1;
	if (cx1 <= cx0 || cy1 <= cy0) return;

	bool fast_1to1 = (dst_w == src_w && dst_h == src_h);
	for (int32_t py = cy0; py < cy1; py++) {
		int32_t sy = fast_1to1 ? (py - y0) : (int32_t)(((int64_t)(py - y0) * src_h) / dst_h);
		if (sy < 0) sy = 0;
		if (sy >= src_h) sy = src_h - 1;
		const uint8_t *srow = src_pixels + (size_t)sy * (size_t)src_stride;
		uint8_t *drow = fb->pixels + (size_t)py * (size_t)fb->stride + (size_t)cx0 * 4;
		if (fast_1to1) {
			const uint8_t *sp = srow + (size_t)(cx0 - x0) * 4;
			for (int32_t px = cx0; px < cx1; px++, sp += 4, drow += 4) {
				uint8_t sa = sp[3];
				if (sa == 0) continue;
				if (sa == 255) {
					drow[0] = sp[0];
					drow[1] = sp[1];
					drow[2] = sp[2];
					drow[3] = 255;
				} else {
					blend_px(drow, sr_rgba(sp[0], sp[1], sp[2], sa), 255);
				}
			}
		} else {
			for (int32_t px = cx0; px < cx1; px++, drow += 4) {
				int32_t sx = (int32_t)(((int64_t)(px - x0) * src_w) / dst_w);
				if (sx < 0) sx = 0;
				if (sx >= src_w) sx = src_w - 1;
				const uint8_t *sp = srow + (size_t)sx * 4;
				uint8_t sa = sp[3];
				if (sa == 0) continue;
				if (sa == 255) {
					drow[0] = sp[0];
					drow[1] = sp[1];
					drow[2] = sp[2];
					drow[3] = 255;
				} else {
					blend_px(drow, sr_rgba(sp[0], sp[1], sp[2], sa), 255);
				}
			}
		}
	}
}

typedef struct paint_item {
	uint32_t node_id;
	int32_t z;
	uint32_t order;
	sr_irect clip;
} paint_item;

static int cmp_paint_item(const void *a, const void *b) {
	const paint_item *pa = (const paint_item *)a;
	const paint_item *pb = (const paint_item *)b;
	if (pa->z != pb->z) return (pa->z < pb->z) ? -1 : 1;
	return (pa->order < pb->order) ? -1 : (pa->order > pb->order ? 1 : 0);
}

static void collect_paint_items(sr_doc *doc,
                                uint32_t id,
                                int32_t eff_z,
                                sr_irect clip,
                                float scroll_y,
                                paint_item **list,
                                size_t *count,
                                size_t *cap,
                                uint32_t *order) {
	sr_node *n = sr_doc_find(doc, id);
	if (!n || n->style.display == SR_DISPLAY_NONE) return;
	if (n->kind == SR_NODE_ELEMENT && !n->box.laid_out) {
		if (n->style.display == SR_DISPLAY_INLINE) {
			for (uint32_t cid = n->first_child; cid != 0;) {
				sr_node *c = sr_doc_find(doc, cid);
				if (!c) break;
				collect_paint_items(doc, cid, eff_z, clip, scroll_y, list, count, cap, order);
				cid = c->next_sibling;
			}
		}
		return;
	}

	int32_t z = n->style.has_z_index ? n->style.z_index : eff_z;
	sr_irect child_clip = clip;

	if (n->kind == SR_NODE_ELEMENT && n->style.overflow == SR_OVERFLOW_HIDDEN) {
		sr_irect self_rect = {
			(int32_t)floorf(n->box.x),
			(int32_t)floorf(n->box.y - scroll_y),
			(int32_t)ceilf(n->box.w),
			(int32_t)ceilf(n->box.h)
		};
		child_clip = clip_intersect(clip, self_rect);
	}

	if (*count >= *cap) {
		*cap = *cap == 0 ? 256 : *cap * 2;
		*list = (paint_item *)realloc(*list, *cap * sizeof(paint_item));
	}
	(*list)[(*count)++] = (paint_item){n->id, z, (*order)++, clip};

	for (uint32_t cid = n->first_child; cid != 0;) {
		sr_node *c = sr_doc_find(doc, cid);
		if (!c) break;
		collect_paint_items(doc, cid, z, child_clip, scroll_y, list, count, cap, order);
		cid = c->next_sibling;
	}
}

int sr_paint_doc(sr_doc *doc,
                 sr_font_ctx *font,
                 sr_fb *fb,
                 float scroll_y,
                 sr_paint_stats *stats) {
	if (!doc || !font || !fb || !fb->pixels) return -1;
	double t0 = now_ms();
	if (stats) memset(stats, 0, sizeof(*stats));

	/* Clear framebuffer to opaque white */
	memset(fb->pixels, 255, (size_t)fb->stride * (size_t)fb->height);

	uint32_t root_id = doc->body_id ? doc->body_id : doc->root_id;
	if (root_id == 0 && doc->node_count > 0) root_id = doc->nodes[0].id;
	if (root_id == 0) return -1;

	sr_irect root_clip = {0, 0, (int32_t)fb->width, (int32_t)fb->height};
	paint_item *items = NULL;
	size_t count = 0, cap = 0;
	uint32_t order = 0;

	collect_paint_items(doc, root_id, 0, root_clip, scroll_y, &items, &count, &cap, &order);
	qsort(items, count, sizeof(paint_item), cmp_paint_item);

	uint32_t boxes_painted = 0;
	uint32_t glyphs_blitted = 0;

	for (size_t i = 0; i < count; i++) {
		sr_node *n = sr_doc_find(doc, items[i].node_id);
		if (!n) continue;
		sr_irect clip = items[i].clip;
		if (clip.w <= 0 || clip.h <= 0) continue;

		if (n->kind == SR_NODE_ELEMENT) {
			float bx = n->box.x;
			float by = n->box.y - scroll_y;
			float bw = n->box.w;
			float bh = n->box.h;
			if (by > (float)fb->height || by + bh < 0.0f) continue;

			if (n->style.background.a > 0) {
				fill_rect_aa(fb, clip, bx, by, bw, bh, n->style.border_radius, n->style.background);
			}
			draw_borders(fb, clip, bx, by, bw, bh, &n->style);

			/* Draw <input> value or placeholder text */
			if (n->tag && strcmp(n->tag, "input") == 0) {
				const char *itype = sr_doc_get_attr(doc, n->id, "type");
				if (!itype || strcasecmp(itype, "hidden") != 0) {
					const char *val = sr_doc_get_attr(doc, n->id, "value");
					const char *ph = sr_doc_get_attr(doc, n->id, "placeholder");
					const char *txt = (val && *val) ? val : ph;
					if (txt && *txt) {
						float asc = 0, desc = 0, lh = 0;
						sr_font_metrics(font, n->style.font_size, n->style.font_weight, n->style.monospace, &asc, &desc, &lh);
						sr_style tst = n->style;
						if (!val || !*val) tst.color = sr_rgba(148, 163, 184, 255);
						float ty = n->box.content_y - scroll_y + (n->box.content_h - (asc + desc)) * 0.5f + asc;
						glyphs_blitted += blit_text_run(fb, font, clip, txt, strlen(txt),
						                                n->box.content_x, ty, &tst);
					}
				}
			} else if (n->tag && strcmp(n->tag, "img") == 0 && bw > 2.0f && bh > 2.0f) {
				fill_rect_aa(fb, clip, bx, by, bw, bh, 2.0f, sr_rgba(226, 232, 240, 255));
			} else if (n->tag && strcmp(n->tag, "canvas") == 0 && n->pixels && n->width > 0 && n->height > 0) {
				blit_canvas_rgba(fb, clip,
				                 n->box.content_x,
				                 n->box.content_y - scroll_y,
				                 n->box.content_w,
				                 n->box.content_h,
				                 n->pixels,
				                 n->width,
				                 n->height,
				                 n->stride);
			}

			/* Draw list marker for <li> */
			if (n->style.display == SR_DISPLAY_LIST_ITEM) {
				sr_node *parent = sr_doc_find(doc, n->parent_id);
				bool is_ol = parent && parent->tag && strcmp(parent->tag, "ol") == 0;
				float mx = n->box.content_x - 16.0f;
				float my = n->box.content_y - scroll_y + n->style.font_size * 0.45f;
				if (is_ol) {
					int idx = 1;
					for (uint32_t sid = parent->first_child; sid != 0 && sid != n->id;) {
						sr_node *sn = sr_doc_find(doc, sid);
						if (!sn) break;
						if (sn->kind == SR_NODE_ELEMENT && sn->style.display == SR_DISPLAY_LIST_ITEM) idx++;
						sid = sn->next_sibling;
					}
					char num[16];
					snprintf(num, sizeof(num), "%d.", idx);
					float asc = 0, desc = 0, lh = 0;
					sr_font_metrics(font, n->style.font_size, n->style.font_weight, n->style.monospace, &asc, &desc, &lh);
					glyphs_blitted += blit_text_run(fb, font, clip, num, strlen(num),
					                                n->box.content_x - 22.0f,
					                                n->box.content_y - scroll_y + asc, &n->style);
				} else {
					fill_rect_aa(fb, clip, mx, my, 5.0f, 5.0f, 2.5f, n->style.color);
				}
			}
			boxes_painted++;
		} else if (n->text && n->run_count > 0) {
			for (uint32_t r = 0; r < n->run_count; r++) {
				sr_line_run *lr = &doc->runs[n->run_start + r];
				float ry = lr->y - scroll_y;
				if (ry > (float)fb->height || ry + lr->h < 0.0f) continue;
				if (lr->text_offset + lr->text_len <= n->text_len) {
					sr_node *tp = sr_doc_find(doc, n->parent_id);
					sr_color bg = (tp && tp->style.display == SR_DISPLAY_INLINE && tp->style.background.a > 0)
					                  ? tp->style.background
					                  : n->style.background;
					if (bg.a > 0) {
						fill_rect_aa(fb, clip, lr->x - 1.0f, ry + 2.0f, lr->w + 2.0f, lr->h - 4.0f, 3.0f, bg);
					}
					glyphs_blitted += blit_text_run(fb, font, clip,
					                                n->text + lr->text_offset, lr->text_len,
					                                lr->x, lr->baseline - scroll_y, &n->style);
				}
			}
		}
	}

	free(items);
	fb->frame_id++;
	sr_fb_mark_full_dirty(fb);

	if (stats) {
		stats->paint_ms = now_ms() - t0;
		stats->boxes_painted = boxes_painted;
		stats->glyphs_blitted = glyphs_blitted;
		stats->dirty_rects = fb->dirty_count;
	}
	return 0;
}

/* ---- Minimal zlib-backed PNG writer (RGBA8, filter 0) ---- */
static void put_be32(uint8_t *p, uint32_t v) {
	p[0] = (uint8_t)((v >> 24) & 0xff);
	p[1] = (uint8_t)((v >> 16) & 0xff);
	p[2] = (uint8_t)((v >> 8) & 0xff);
	p[3] = (uint8_t)(v & 0xff);
}

typedef struct byte_buf {
	uint8_t *data;
	size_t len;
	size_t cap;
} byte_buf;

static int bb_append(byte_buf *b, const void *src, size_t n) {
	if (b->len + n > b->cap) {
		size_t nc = b->cap == 0 ? 4096 : b->cap * 2;
		while (nc < b->len + n) nc *= 2;
		uint8_t *p = (uint8_t *)realloc(b->data, nc);
		if (!p) return -1;
		b->data = p;
		b->cap = nc;
	}
	memcpy(b->data + b->len, src, n);
	b->len += n;
	return 0;
}

static int png_chunk(byte_buf *out, const char type[4], const uint8_t *data, uint32_t len) {
	uint8_t hdr[8];
	put_be32(hdr, len);
	memcpy(hdr + 4, type, 4);
	if (bb_append(out, hdr, 8) != 0) return -1;
	if (len > 0 && bb_append(out, data, len) != 0) return -1;
	uLong crc = crc32(0L, Z_NULL, 0);
	crc = crc32(crc, (const Bytef *)type, 4);
	if (len > 0) crc = crc32(crc, (const Bytef *)data, len);
	uint8_t crc_be[4];
	put_be32(crc_be, (uint32_t)crc);
	return bb_append(out, crc_be, 4);
}

int sr_encode_png_region(const uint8_t *pixels,
                         uint32_t stride,
                         uint32_t x,
                         uint32_t y,
                         uint32_t w,
                         uint32_t h,
                         uint8_t **out_buf,
                         size_t *out_len) {
	if (!pixels || !out_buf || !out_len || w == 0 || h == 0) return -1;

	size_t raw_row = 1 + (size_t)w * 4;
	size_t raw_len = raw_row * (size_t)h;
	uint8_t *raw = (uint8_t *)malloc(raw_len);
	if (!raw) return -1;
	for (uint32_t row = 0; row < h; row++) {
		raw[row * raw_row] = 0; /* filter: None */
		memcpy(raw + row * raw_row + 1,
		       pixels + (size_t)(y + row) * stride + (size_t)x * 4,
		       (size_t)w * 4);
	}

	uLongf zcap = compressBound((uLong)raw_len);
	uint8_t *zbuf = (uint8_t *)malloc(zcap);
	if (!zbuf) { free(raw); return -1; }
	int zrc = compress2(zbuf, &zcap, raw, (uLong)raw_len, 6);
	free(raw);
	if (zrc != Z_OK) { free(zbuf); return -1; }

	byte_buf out = {0};
	static const uint8_t sig[8] = {137, 80, 78, 71, 13, 10, 26, 10};
	bb_append(&out, sig, 8);

	uint8_t ihdr[13];
	put_be32(ihdr, w);
	put_be32(ihdr + 4, h);
	ihdr[8] = 8;  /* bit depth */
	ihdr[9] = 6;  /* color type: RGBA */
	ihdr[10] = 0; /* compression */
	ihdr[11] = 0; /* filter */
	ihdr[12] = 0; /* interlace */
	png_chunk(&out, "IHDR", ihdr, 13);
	png_chunk(&out, "IDAT", zbuf, (uint32_t)zcap);
	png_chunk(&out, "IEND", NULL, 0);
	free(zbuf);

	*out_buf = out.data;
	*out_len = out.len;
	return 0;
}

int sr_fb_write_png(const sr_fb *fb, const char *path) {
	if (!fb || !fb->pixels || !path) return -1;
	uint8_t *png = NULL;
	size_t png_len = 0;
	if (sr_encode_png_region(fb->pixels, fb->stride, 0, 0, fb->width, fb->height, &png, &png_len) != 0) {
		return -1;
	}
	FILE *fp = fopen(path, "wb");
	if (!fp) { free(png); return -1; }
	size_t wrote = fwrite(png, 1, png_len, fp);
	fclose(fp);
	free(png);
	return (wrote == png_len) ? 0 : -1;
}
