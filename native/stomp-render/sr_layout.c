#include "sr_layout.h"

#include <ctype.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

typedef struct layout_ctx {
	sr_doc *doc;
	sr_font_ctx *font;
	float vw;
	float vh;
	sr_layout_stats *stats;
} layout_ctx;

static double now_ms(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static float resolve_len(sr_length l, float base, float fallback) {
	if (l.unit == SR_LEN_PX) return l.value;
	if (l.unit == SR_LEN_PCT) return base * (l.value / 100.0f);
	return fallback;
}

static float resolved_line_height(const sr_style *st, sr_font_ctx *font) {
	if (st->line_height_px) return st->line_height;
	float asc = 0, desc = 0, lh = 0;
	sr_font_metrics(font, st->font_size, st->font_weight, st->monospace, &asc, &desc, &lh);
	float mult = st->line_height > 0 ? st->line_height : 1.4f;
	float calc = st->font_size * mult;
	return (calc > asc + desc) ? calc : (asc + desc);
}

static sr_line_run *push_run(sr_doc *doc,
                             uint32_t node_id,
                             uint32_t offset,
                             uint32_t len,
                             float x,
                             float y,
                             float w,
                             float h,
                             float baseline) {
	if (doc->run_count >= doc->run_cap) {
		size_t new_cap = doc->run_cap == 0 ? 256 : doc->run_cap * 2;
		sr_line_run *nr = (sr_line_run *)realloc(doc->runs, new_cap * sizeof(sr_line_run));
		if (!nr) return NULL;
		doc->runs = nr;
		doc->run_cap = new_cap;
	}
	sr_line_run *r = &doc->runs[doc->run_count++];
	r->node_id = node_id;
	r->text_offset = offset;
	r->text_len = len;
	r->x = x;
	r->y = y;
	r->w = w;
	r->h = h;
	r->baseline = baseline;
	return r;
}

/* Forward declarations */
static void layout_block(layout_ctx *lc, sr_node *n, float x, float y, float avail_w, float cb_w, float cb_h);

typedef struct inline_item {
	uint32_t node_id;
	uint32_t off;
	uint32_t len;
	float w;
	float h;
	float asc;
	bool is_br;
} inline_item;

static void flush_inline_line(layout_ctx *lc,
                              inline_item *items,
                              size_t count,
                              float line_x,
                              float line_y,
                              float avail_w,
                              sr_text_align align,
                              float *out_line_h) {
	/* Trim trailing collapsible whitespace before measuring line height and width */
	while (count > 0 && items[count - 1].len == 1) {
		sr_node *tn = sr_doc_find(lc->doc, items[count - 1].node_id);
		if (tn && tn->text && isspace((unsigned char)tn->text[items[count - 1].off])) {
			count--;
		} else {
			break;
		}
	}
	if (count == 0) {
		*out_line_h = 0.0f;
		return;
	}
	float total_w = 0.0f;
	float max_h = 0.0f;
	float max_asc = 0.0f;
	for (size_t i = 0; i < count; i++) {
		total_w += items[i].w;
		if (items[i].h > max_h) max_h = items[i].h;
		if (items[i].asc > max_asc) max_asc = items[i].asc;
	}
	float ox = line_x;
	if (align == SR_TEXT_CENTER && avail_w > total_w) ox += (avail_w - total_w) * 0.5f;
	else if (align == SR_TEXT_RIGHT && avail_w > total_w) ox += (avail_w - total_w);

	float cur_x = ox;
	for (size_t i = 0; i < count; i++) {
		if (items[i].len > 0 && !items[i].is_br) {
			sr_node *tn = sr_doc_find(lc->doc, items[i].node_id);
			if (tn) {
				if (tn->run_count == 0) tn->run_start = (uint32_t)lc->doc->run_count;
				push_run(lc->doc, items[i].node_id, items[i].off, items[i].len,
				         cur_x, line_y, items[i].w, max_h, line_y + max_asc);
				tn->run_count++;
			}
		}
		cur_x += items[i].w;
	}
	if (lc->stats) lc->stats->lines_created++;
	*out_line_h = max_h;
}

static void collect_inline_words(layout_ctx *lc,
                                 sr_node *n,
                                 inline_item **items,
                                 size_t *count,
                                 size_t *cap) {
	if (n->kind == SR_NODE_ELEMENT) {
		if (n->style.display == SR_DISPLAY_NONE) return;
		if (n->tag && strcmp(n->tag, "br") == 0) {
			if (*count >= *cap) {
				*cap = *cap == 0 ? 64 : *cap * 2;
				*items = (inline_item *)realloc(*items, *cap * sizeof(inline_item));
			}
			inline_item it = {n->id, 0, 0, 0, resolved_line_height(&n->style, lc->font), n->style.font_size * 0.8f, true};
			(*items)[(*count)++] = it;
			return;
		}
		for (uint32_t cid = n->first_child; cid != 0;) {
			sr_node *c = sr_doc_find(lc->doc, cid);
			if (!c) break;
			if (c->kind == SR_NODE_TEXT || c->style.display == SR_DISPLAY_INLINE) {
				collect_inline_words(lc, c, items, count, cap);
			}
			cid = c->next_sibling;
		}
		return;
	}

	if (!n->text || n->text_len == 0) return;
	float asc = 0, desc = 0, flh = 0;
	sr_font_metrics(lc->font, n->style.font_size, n->style.font_weight, n->style.monospace, &asc, &desc, &flh);
	float lh = resolved_line_height(&n->style, lc->font);
	float space_w = sr_font_measure_text(lc->font, " ", 1, n->style.font_size, n->style.font_weight, n->style.monospace);

	size_t i = 0;
	while (i < n->text_len) {
		if (isspace((unsigned char)n->text[i])) {
			size_t ws = i;
			while (i < n->text_len && isspace((unsigned char)n->text[i])) i++;
			if (*count >= *cap) {
				*cap = *cap == 0 ? 64 : *cap * 2;
				*items = (inline_item *)realloc(*items, *cap * sizeof(inline_item));
			}
			inline_item it = {n->id, (uint32_t)ws, 1, space_w, lh, asc, false};
			(*items)[(*count)++] = it;
			continue;
		}
		size_t ws = i;
		while (i < n->text_len && !isspace((unsigned char)n->text[i])) i++;
		size_t wlen = i - ws;
		float ww = sr_font_measure_text(lc->font, n->text + ws, wlen,
		                                n->style.font_size, n->style.font_weight, n->style.monospace);
		if (*count >= *cap) {
			*cap = *cap == 0 ? 64 : *cap * 2;
			*items = (inline_item *)realloc(*items, *cap * sizeof(inline_item));
		}
		inline_item it = {n->id, (uint32_t)ws, (uint32_t)wlen, ww, lh, asc, false};
		(*items)[(*count)++] = it;
	}
}

static float layout_inline_run(layout_ctx *lc,
                               sr_node *container,
                               inline_item *items,
                               size_t count,
                               float x,
                               float y,
                               float avail_w,
                               sr_text_align align) {
	if (count == 0) return 0.0f;
	(void)container;
	float cur_y = y;
	size_t line_start = 0;
	float line_w = 0.0f;
	float default_lh = resolved_line_height(&container->style, lc->font);

	for (size_t i = 0; i < count; i++) {
		if (items[i].is_br) {
			float lh = default_lh;
			if (i > line_start) {
				flush_inline_line(lc, items + line_start, i - line_start, x, cur_y, avail_w, align, &lh);
			}
			cur_y += lh;
			line_start = i + 1;
			line_w = 0.0f;
			continue;
		}
		/* Skip leading whitespace on a fresh line */
		if (i == line_start && items[i].len == 1) {
			sr_node *tn = sr_doc_find(lc->doc, items[i].node_id);
			if (tn && tn->text && isspace((unsigned char)tn->text[items[i].off])) {
				line_start = i + 1;
				continue;
			}
		}
		if (i > line_start && line_w + items[i].w > avail_w && avail_w > 0.0f) {
			float lh = default_lh;
			flush_inline_line(lc, items + line_start, i - line_start, x, cur_y, avail_w, align, &lh);
			cur_y += lh;
			line_start = i;
			line_w = 0.0f;
			/* Skip leading whitespace on wrapped line */
			if (items[i].len == 1) {
				sr_node *tn = sr_doc_find(lc->doc, items[i].node_id);
				if (tn && tn->text && isspace((unsigned char)tn->text[items[i].off])) {
					line_start = i + 1;
					continue;
				}
			}
		}
		line_w += items[i].w;
	}
	if (line_start < count) {
		float lh = default_lh;
		flush_inline_line(lc, items + line_start, count - line_start, x, cur_y, avail_w, align, &lh);
		cur_y += lh;
	}
	return cur_y - y;
}

static bool is_inline_node(const sr_node *n) {
	if (n->kind == SR_NODE_TEXT) return true;
	return n->style.display == SR_DISPLAY_INLINE;
}

static void shift_subtree(sr_doc *doc, sr_node *n, float dx, float dy) {
	if (dx == 0.0f && dy == 0.0f) return;
	n->box.x += dx;
	n->box.y += dy;
	n->box.content_x += dx;
	n->box.content_y += dy;
	for (uint32_t r = 0; r < n->run_count; r++) {
		sr_line_run *lr = &doc->runs[n->run_start + r];
		lr->x += dx;
		lr->y += dy;
		lr->baseline += dy;
	}
	for (uint32_t cid = n->first_child; cid != 0;) {
		sr_node *c = sr_doc_find(doc, cid);
		if (!c) break;
		shift_subtree(doc, c, dx, dy);
		cid = c->next_sibling;
	}
}

static void layout_flex(layout_ctx *lc, sr_node *n, float cx, float cy, float cw, float cb_h, float *out_content_h) {
	bool is_row = (n->style.flex_dir == SR_FLEX_ROW);
	float gap = n->style.gap;

	uint32_t ids[512];
	size_t count = 0;
	for (uint32_t cid = n->first_child; cid != 0 && count < 512;) {
		sr_node *c = sr_doc_find(lc->doc, cid);
		if (!c) break;
		if (c->style.display != SR_DISPLAY_NONE && c->style.position != SR_POS_ABSOLUTE &&
		    c->kind == SR_NODE_ELEMENT) {
			ids[count++] = c->id;
		}
		cid = c->next_sibling;
	}
	if (count == 0) {
		*out_content_h = 0.0f;
		return;
	}

	float bases[512];
	float grows[512];
	float main_total = 0.0f;
	float total_grow = 0.0f;

	for (size_t i = 0; i < count; i++) {
		sr_node *c = sr_doc_find(lc->doc, ids[i]);
		float mb_h = c->style.margin.left + c->style.margin.right;
		float mb_v = c->style.margin.top + c->style.margin.bottom;
		float basis = 0.0f;
		if (is_row) {
			if (c->style.flex_basis.unit != SR_LEN_AUTO) {
				basis = resolve_len(c->style.flex_basis, cw, 0.0f);
			} else if (c->style.width.unit != SR_LEN_AUTO) {
				basis = resolve_len(c->style.width, cw, 0.0f);
			} else if (c->style.flex_grow > 0.0f) {
				basis = 0.0f;
			} else {
				basis = (cw - gap * (float)(count - 1)) / (float)count;
			}
			bases[i] = basis + mb_h;
		} else {
			if (c->style.flex_basis.unit != SR_LEN_AUTO) {
				basis = resolve_len(c->style.flex_basis, cb_h, 0.0f);
			} else if (c->style.height.unit != SR_LEN_AUTO) {
				basis = resolve_len(c->style.height, cb_h, 0.0f);
			} else {
				basis = 0.0f;
			}
			bases[i] = basis + mb_v;
		}
		grows[i] = c->style.flex_grow;
		total_grow += grows[i];
		main_total += bases[i];
	}

	float gap_total = gap * (float)(count - 1);
	if (is_row) {
		float free_space = cw - main_total - gap_total;
		float final_sizes[512];
		for (size_t i = 0; i < count; i++) {
			float extra = (free_space > 0 && total_grow > 0) ? (free_space * (grows[i] / total_grow)) : 0.0f;
			final_sizes[i] = fmaxf(0.0f, bases[i] + extra);
		}
		float used = gap_total;
		for (size_t i = 0; i < count; i++) used += final_sizes[i];
		float rem = fmaxf(0.0f, cw - used);

		float offset_x = cx;
		float step_gap = gap;
		if (n->style.justify_content == SR_JUSTIFY_CENTER) offset_x += rem * 0.5f;
		else if (n->style.justify_content == SR_JUSTIFY_END) offset_x += rem;
		else if (n->style.justify_content == SR_JUSTIFY_SPACE_BETWEEN && count > 1) step_gap += rem / (float)(count - 1);
		else if (n->style.justify_content == SR_JUSTIFY_SPACE_AROUND) {
			float pad = rem / (float)count;
			offset_x += pad * 0.5f;
			step_gap += pad;
		}

		float cur_x = offset_x;
		float max_cross = 0.0f;
		for (size_t i = 0; i < count; i++) {
			sr_node *c = sr_doc_find(lc->doc, ids[i]);
			layout_block(lc, c, cur_x, cy, final_sizes[i], cw, cb_h);
			float ch = c->box.h + c->style.margin.top + c->style.margin.bottom;
			if (ch > max_cross) max_cross = ch;
			cur_x += final_sizes[i] + step_gap;
		}

		/* Cross-axis alignment */
		for (size_t i = 0; i < count; i++) {
			sr_node *c = sr_doc_find(lc->doc, ids[i]);
			float ch = c->box.h + c->style.margin.top + c->style.margin.bottom;
			if (n->style.align_items == SR_ALIGN_STRETCH && ch < max_cross && c->style.height.unit == SR_LEN_AUTO) {
				float new_h = max_cross - c->style.margin.top - c->style.margin.bottom;
				float pad_b = c->style.padding.top + c->style.padding.bottom +
				              c->style.border_width.top + c->style.border_width.bottom;
				c->box.h = new_h;
				c->box.content_h = fmaxf(0.0f, new_h - pad_b);
			} else if (n->style.align_items == SR_ALIGN_CENTER && ch < max_cross) {
				shift_subtree(lc->doc, c, 0.0f, (max_cross - ch) * 0.5f);
			} else if (n->style.align_items == SR_ALIGN_END && ch < max_cross) {
				shift_subtree(lc->doc, c, 0.0f, max_cross - ch);
			}
		}
		*out_content_h = max_cross;
	} else {
		float cur_y = cy;
		for (size_t i = 0; i < count; i++) {
			sr_node *c = sr_doc_find(lc->doc, ids[i]);
			layout_block(lc, c, cx, cur_y, cw, cw, cb_h);
			cur_y += c->box.h + c->style.margin.top + c->style.margin.bottom + (i + 1 < count ? gap : 0.0f);
		}
		*out_content_h = cur_y - cy;
	}
}

static void layout_absolute_children(layout_ctx *lc, sr_node *cb) {
	float cb_x = cb->box.x + cb->style.border_width.left;
	float cb_y = cb->box.y + cb->style.border_width.top;
	float cb_w = cb->box.w - cb->style.border_width.left - cb->style.border_width.right;
	float cb_h = cb->box.h - cb->style.border_width.top - cb->style.border_width.bottom;
	if (cb_w < 0) cb_w = 0;
	if (cb_h < 0) cb_h = 0;

	for (uint32_t cid = cb->first_child; cid != 0;) {
		sr_node *c = sr_doc_find(lc->doc, cid);
		if (!c) break;
		if (c->style.display != SR_DISPLAY_NONE && c->style.position == SR_POS_ABSOLUTE) {
			float est_w = (c->style.width.unit != SR_LEN_AUTO)
			                  ? resolve_len(c->style.width, cb_w, cb_w) +
			                        c->style.padding.left + c->style.padding.right +
			                        c->style.border_width.left + c->style.border_width.right +
			                        c->style.margin.left + c->style.margin.right
			                  : 200.0f;
			layout_block(lc, c, cb_x, cb_y, est_w, cb_w, cb_h);
			float tx = cb_x;
			float ty = cb_y;
			if (c->style.left.unit != SR_LEN_AUTO) {
				tx = cb_x + resolve_len(c->style.left, cb_w, 0.0f) + c->style.margin.left;
			} else if (c->style.right.unit != SR_LEN_AUTO) {
				tx = cb_x + cb_w - resolve_len(c->style.right, cb_w, 0.0f) - c->box.w - c->style.margin.right;
			}
			if (c->style.top.unit != SR_LEN_AUTO) {
				ty = cb_y + resolve_len(c->style.top, cb_h, 0.0f) + c->style.margin.top;
			} else if (c->style.bottom.unit != SR_LEN_AUTO) {
				ty = cb_y + cb_h - resolve_len(c->style.bottom, cb_h, 0.0f) - c->box.h - c->style.margin.bottom;
			}
			shift_subtree(lc->doc, c, tx - c->box.x, ty - c->box.y);
		}
		cid = c->next_sibling;
	}
}

static void layout_block(layout_ctx *lc, sr_node *n, float x, float y, float avail_w, float cb_w, float cb_h) {
	if (!n || n->style.display == SR_DISPLAY_NONE) return;
	const sr_style *st = &n->style;

	/* Hide <input type="hidden"> */
	if (n->kind == SR_NODE_ELEMENT && n->tag && strcmp(n->tag, "input") == 0) {
		const char *itype = sr_doc_get_attr(lc->doc, n->id, "type");
		if (itype && strcasecmp(itype, "hidden") == 0) {
			n->box = (sr_box){0};
			return;
		}
	}

	float border_x = x + st->margin.left;
	float border_y = y + st->margin.top;
	float horiz_mbp = st->margin.left + st->margin.right +
	                  st->border_width.left + st->border_width.right +
	                  st->padding.left + st->padding.right;

	float content_w = 0.0f;
	if (st->width.unit != SR_LEN_AUTO) {
		content_w = resolve_len(st->width, cb_w, avail_w - horiz_mbp);
	} else if (n->kind == SR_NODE_ELEMENT && n->tag && strcmp(n->tag, "img") == 0) {
		const char *wa = sr_doc_get_attr(lc->doc, n->id, "width");
		content_w = (wa && *wa) ? fmaxf(0.0f, strtof(wa, NULL)) : 16.0f;
	} else if (n->kind == SR_NODE_ELEMENT && n->tag && strcmp(n->tag, "input") == 0) {
		const char *itype = sr_doc_get_attr(lc->doc, n->id, "type");
		const char *val = sr_doc_get_attr(lc->doc, n->id, "value");
		if (itype && (strcasecmp(itype, "submit") == 0 || strcasecmp(itype, "button") == 0)) {
			const char *label = (val && *val) ? val : "Submit";
			content_w = sr_font_measure_text(lc->font, label, strlen(label),
			                                 st->font_size, st->font_weight, st->monospace) + 8.0f;
		} else {
			content_w = fminf(avail_w - horiz_mbp, 320.0f);
		}
	} else {
		content_w = avail_w - horiz_mbp;
	}
	if (st->max_width.unit != SR_LEN_AUTO) {
		float mw = resolve_len(st->max_width, cb_w, content_w);
		if (content_w > mw) content_w = mw;
	}
	if (st->min_width.unit != SR_LEN_AUTO) {
		float mnw = resolve_len(st->min_width, cb_w, 0.0f);
		if (content_w < mnw) content_w = mnw;
	}
	if (content_w < 0.0f) content_w = 0.0f;

	float content_x = border_x + st->border_width.left + st->padding.left;
	float content_y = border_y + st->border_width.top + st->padding.top;
	float content_h = 0.0f;

	n->run_start = 0;
	n->run_count = 0;

	if (st->display == SR_DISPLAY_FLEX) {
		layout_flex(lc, n, content_x, content_y, content_w, cb_h, &content_h);
	} else {
		/* Normal block flow with inline run coalescing and vertical margin collapsing */
		float cur_y = content_y;
		float prev_mb = 0.0f;
		inline_item *inline_buf = NULL;
		size_t inline_count = 0, inline_cap = 0;

		for (uint32_t cid = n->first_child; cid != 0;) {
			sr_node *c = sr_doc_find(lc->doc, cid);
			if (!c) break;
			uint32_t next = c->next_sibling;
			if (c->style.display == SR_DISPLAY_NONE || c->style.position == SR_POS_ABSOLUTE) {
				cid = next;
				continue;
			}
			if (is_inline_node(c)) {
				collect_inline_words(lc, c, &inline_buf, &inline_count, &inline_cap);
			} else {
				if (inline_count > 0) {
					cur_y += layout_inline_run(lc, n, inline_buf, inline_count,
					                           content_x, cur_y, content_w, st->text_align);
					inline_count = 0;
					prev_mb = 0.0f;
				}
				float collapse = fminf(prev_mb, c->style.margin.top);
				if (cur_y > content_y && collapse > 0.0f) cur_y -= collapse;
				layout_block(lc, c, content_x, cur_y, content_w, content_w, cb_h);
				cur_y += c->box.h + c->style.margin.top + c->style.margin.bottom;
				prev_mb = c->style.margin.bottom;
			}
			cid = next;
		}
		if (inline_count > 0) {
			cur_y += layout_inline_run(lc, n, inline_buf, inline_count,
			                           content_x, cur_y, content_w, st->text_align);
		}
		free(inline_buf);
		content_h = cur_y - content_y;
	}

	if (st->height.unit != SR_LEN_AUTO) {
		float eh = resolve_len(st->height, cb_h, content_h);
		if (eh > 0.0f) content_h = eh;
	} else if (n->kind == SR_NODE_ELEMENT && n->tag && strcmp(n->tag, "img") == 0) {
		const char *ha = sr_doc_get_attr(lc->doc, n->id, "height");
		content_h = (ha && *ha) ? fmaxf(0.0f, strtof(ha, NULL)) : 16.0f;
	} else if (n->kind == SR_NODE_ELEMENT && n->tag && strcmp(n->tag, "input") == 0 && content_h <= 0.0f) {
		content_h = resolved_line_height(st, lc->font);
	}

	n->box.x = border_x;
	n->box.y = border_y;
	n->box.w = content_w + st->padding.left + st->padding.right +
	           st->border_width.left + st->border_width.right;
	n->box.h = content_h + st->padding.top + st->padding.bottom +
	           st->border_width.top + st->border_width.bottom;
	n->box.content_x = content_x;
	n->box.content_y = content_y;
	n->box.content_w = content_w;
	n->box.content_h = content_h;
	n->box.laid_out = true;
	if (lc->stats) lc->stats->boxes_laid_out++;

	/* Position relative offset */
	if (st->position == SR_POS_RELATIVE) {
		float dx = (st->left.unit != SR_LEN_AUTO) ? resolve_len(st->left, cb_w, 0.0f)
		         : (st->right.unit != SR_LEN_AUTO) ? -resolve_len(st->right, cb_w, 0.0f) : 0.0f;
		float dy = (st->top.unit != SR_LEN_AUTO) ? resolve_len(st->top, cb_h, 0.0f)
		         : (st->bottom.unit != SR_LEN_AUTO) ? -resolve_len(st->bottom, cb_h, 0.0f) : 0.0f;
		if (dx != 0.0f || dy != 0.0f) shift_subtree(lc->doc, n, dx, dy);
	}

	/* Absolute children anchored to this box */
	layout_absolute_children(lc, n);
}

int sr_layout_doc(sr_doc *doc,
                  sr_font_ctx *font,
                  float viewport_w,
                  float viewport_h,
                  sr_layout_stats *stats) {
	if (!doc || !font) return -1;
	double t0 = now_ms();
	if (stats) memset(stats, 0, sizeof(*stats));

	sr_doc_resolve_styles(doc);
	doc->run_count = 0;
	for (size_t i = 0; i < doc->node_count; i++) {
		doc->nodes[i].box.laid_out = false;
		doc->nodes[i].run_start = 0;
		doc->nodes[i].run_count = 0;
	}

	uint32_t root_id = doc->body_id ? doc->body_id : doc->root_id;
	if (root_id == 0 && doc->node_count > 0) root_id = doc->nodes[0].id;
	sr_node *root = sr_doc_find(doc, root_id);
	if (!root) return -1;

	layout_ctx lc = {doc, font, viewport_w, viewport_h, stats};
	layout_block(&lc, root, 0.0f, 0.0f, viewport_w, viewport_w, viewport_h);
	doc->dirty = false;

	if (stats) {
		stats->layout_ms = now_ms() - t0;
		stats->content_height = root->box.h + root->style.margin.top + root->style.margin.bottom;
	}
	return 0;
}
