#include "sr_style.h"
#include "sr_dom.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

static int sr_stricmp_n(const char *a, const char *b, size_t n) {
	for (size_t i = 0; i < n; i++) {
		unsigned char ca = (unsigned char)tolower((unsigned char)a[i]);
		unsigned char cb = (unsigned char)tolower((unsigned char)b[i]);
		if (ca != cb) return (int)ca - (int)cb;
		if (ca == 0) return 0;
	}
	return 0;
}

static const char *skip_ws(const char *p) {
	while (p && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r' || *p == '\f')) p++;
	return p;
}

static void trim_inplace(char *s) {
	char *start = (char *)skip_ws(s);
	size_t len = strlen(start);
	while (len > 0 && isspace((unsigned char)start[len - 1])) len--;
	if (start != s) memmove(s, start, len);
	s[len] = '\0';
}

static char *sr_strndup_s(const char *s, size_t n) {
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	if (n > 0) memcpy(p, s, n);
	p[n] = '\0';
	return p;
}

static char *sr_strndup_lower_s(const char *s, size_t n) {
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	for (size_t i = 0; i < n; i++) p[i] = (char)tolower((unsigned char)s[i]);
	p[n] = '\0';
	return p;
}

static int hex_val(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
	if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
	return -1;
}

static const struct {
	const char *name;
	uint8_t r, g, b, a;
} g_named_colors[] = {
	{"transparent", 0, 0, 0, 0},
	{"black", 0, 0, 0, 255},
	{"white", 255, 255, 255, 255},
	{"red", 255, 0, 0, 255},
	{"green", 0, 128, 0, 255},
	{"blue", 0, 0, 255, 255},
	{"yellow", 255, 255, 0, 255},
	{"cyan", 0, 255, 255, 255},
	{"magenta", 255, 0, 255, 255},
	{"gray", 128, 128, 128, 255},
	{"grey", 128, 128, 128, 255},
	{"lightgray", 211, 211, 211, 255},
	{"lightgrey", 211, 211, 211, 255},
	{"darkgray", 169, 169, 169, 255},
	{"darkgrey", 169, 169, 169, 255},
	{"silver", 192, 192, 192, 255},
	{"orange", 255, 165, 0, 255},
	{"purple", 128, 0, 128, 255},
	{"rebeccapurple", 102, 51, 153, 255},
	{"pink", 255, 192, 203, 255},
	{"navy", 0, 0, 128, 255},
	{"teal", 0, 128, 128, 255},
	{"lime", 0, 255, 0, 255},
	{"maroon", 128, 0, 0, 255},
	{"olive", 128, 128, 0, 255},
	{"aqua", 0, 255, 255, 255},
	{"fuchsia", 255, 0, 255, 255},
	{"indigo", 75, 0, 130, 255},
	{"gold", 255, 215, 0, 255},
	{"coral", 255, 127, 80, 255},
	{"crimson", 220, 20, 60, 255},
	{"royalblue", 65, 105, 225, 255},
	{"dodgerblue", 30, 144, 255, 255},
	{"steelblue", 70, 130, 180, 255},
	{"slategray", 112, 128, 144, 255},
	{"slategrey", 112, 128, 144, 255},
	{"whitesmoke", 245, 245, 245, 255},
	{"inherit", 0, 0, 0, 0},
};

bool sr_parse_color(const char *s, sr_color *out) {
	if (!s || !out) return false;
	s = skip_ws(s);
	if (*s == '\0') return false;
	if (strcasecmp(s, "inherit") == 0 || strcasecmp(s, "initial") == 0 ||
	    strcasecmp(s, "unset") == 0 || strcasecmp(s, "currentcolor") == 0) {
		return false;
	}

	if (*s == '#') {
		s++;
		size_t n = 0;
		while (s[n] && isxdigit((unsigned char)s[n])) n++;
		if (n == 3 || n == 4) {
			int r = hex_val(s[0]);
			int g = hex_val(s[1]);
			int b = hex_val(s[2]);
			int a = (n == 4) ? hex_val(s[3]) : 15;
			out->r = (uint8_t)(r * 17);
			out->g = (uint8_t)(g * 17);
			out->b = (uint8_t)(b * 17);
			out->a = (uint8_t)(a * 17);
			return true;
		}
		if (n == 6 || n == 8) {
			int r = hex_val(s[0]) * 16 + hex_val(s[1]);
			int g = hex_val(s[2]) * 16 + hex_val(s[3]);
			int b = hex_val(s[4]) * 16 + hex_val(s[5]);
			int a = (n == 8) ? (hex_val(s[6]) * 16 + hex_val(s[7])) : 255;
			out->r = (uint8_t)r;
			out->g = (uint8_t)g;
			out->b = (uint8_t)b;
			out->a = (uint8_t)a;
			return true;
		}
		return false;
	}

	if (strncasecmp(s, "rgb(", 4) == 0 || strncasecmp(s, "rgba(", 5) == 0) {
		bool has_a = (s[3] == 'a' || s[3] == 'A');
		const char *p = s + (has_a ? 5 : 4);
		float v[4] = {0, 0, 0, 1.0f};
		for (int i = 0; i < (has_a ? 4 : 3); i++) {
			p = skip_ws(p);
			char *end = NULL;
			v[i] = strtof(p, &end);
			if (end == p) return false;
			if (*end == '%') {
				v[i] = (i < 3) ? (v[i] * 2.55f) : (v[i] / 100.0f);
				end++;
			}
			p = skip_ws(end);
			if (*p == ',' || *p == '/') p++;
		}
		for (int i = 0; i < 3; i++) {
			if (v[i] < 0) v[i] = 0;
			if (v[i] > 255) v[i] = 255;
		}
		if (v[3] < 0) v[3] = 0;
		if (v[3] > 1) v[3] = 1;
		out->r = (uint8_t)v[0];
		out->g = (uint8_t)v[1];
		out->b = (uint8_t)v[2];
		out->a = (uint8_t)(v[3] * 255.0f + 0.5f);
		return true;
	}

	for (size_t i = 0; i < sizeof(g_named_colors) / sizeof(g_named_colors[0]); i++) {
		if (strcasecmp(s, g_named_colors[i].name) == 0) {
			if (strcasecmp(g_named_colors[i].name, "inherit") == 0) return false;
			out->r = g_named_colors[i].r;
			out->g = g_named_colors[i].g;
			out->b = g_named_colors[i].b;
			out->a = g_named_colors[i].a;
			return true;
		}
	}
	return false;
}

static bool extract_background_color(const char *val, sr_color *out) {
	if (sr_parse_color(val, out)) return true;
	/* Handle shorthands like "#fff url(...) no-repeat" or "none repeat rgba(...)" */
	char buf[256];
	snprintf(buf, sizeof(buf), "%s", val);
	char *p = buf;
	while (*p) {
		p = (char *)skip_ws(p);
		if (!*p) break;
		char *tok = p;
		int paren = 0;
		while (*p && (paren > 0 || !isspace((unsigned char)*p))) {
			if (*p == '(') paren++;
			else if (*p == ')' && paren > 0) paren--;
			p++;
		}
		char saved = *p;
		*p = '\0';
		if (sr_parse_color(tok, out)) return true;
		if (strcasecmp(tok, "none") == 0) {
			*out = sr_rgba(0, 0, 0, 0);
			return true;
		}
		*p = saved;
	}
	return false;
}

sr_length sr_parse_length(const char *s, float font_size, float root_font_size) {
	if (!s) return sr_len_auto();
	s = skip_ws(s);
	if (*s == '\0' || strcasecmp(s, "auto") == 0 || strcasecmp(s, "none") == 0 ||
	    strcasecmp(s, "initial") == 0 || strcasecmp(s, "inherit") == 0) {
		return sr_len_auto();
	}
	if (strncasecmp(s, "var(", 4) == 0 || strncasecmp(s, "calc(", 5) == 0) {
		return sr_len_auto();
	}
	char *end = NULL;
	float v = strtof(s, &end);
	if (end == s) return sr_len_auto();
	end = (char *)skip_ws(end);
	if (*end == '%') {
		sr_length l = {v, SR_LEN_PCT};
		return l;
	}
	if (sr_stricmp_n(end, "rem", 3) == 0) return sr_len_px(v * root_font_size);
	if (sr_stricmp_n(end, "em", 2) == 0) return sr_len_px(v * font_size);
	if (sr_stricmp_n(end, "pt", 2) == 0) return sr_len_px(v * (96.0f / 72.0f));
	if (sr_stricmp_n(end, "px", 2) == 0 || *end == '\0') return sr_len_px(v);
	return sr_len_px(v);
}

static void parse_edges_shorthand(const char *val, sr_edges *out, float fs, float rfs) {
	char buf[256];
	snprintf(buf, sizeof(buf), "%s", val);
	float vals[4] = {0, 0, 0, 0};
	int count = 0;
	char *p = buf;
	while (*p && count < 4) {
		p = (char *)skip_ws(p);
		if (!*p) break;
		char *tok = p;
		int paren = 0;
		while (*p && (paren > 0 || !isspace((unsigned char)*p))) {
			if (*p == '(') paren++;
			else if (*p == ')' && paren > 0) paren--;
			p++;
		}
		if (*p) *p++ = '\0';
		sr_length l = sr_parse_length(tok, fs, rfs);
		vals[count++] = (l.unit == SR_LEN_PX) ? l.value : 0.0f;
	}
	if (count == 1) {
		out->top = out->right = out->bottom = out->left = vals[0];
	} else if (count == 2) {
		out->top = out->bottom = vals[0];
		out->left = out->right = vals[1];
	} else if (count == 3) {
		out->top = vals[0];
		out->left = out->right = vals[1];
		out->bottom = vals[2];
	} else if (count >= 4) {
		out->top = vals[0];
		out->right = vals[1];
		out->bottom = vals[2];
		out->left = vals[3];
	}
}

static void parse_border_shorthand(const char *val,
                                   float *out_w,
                                   sr_color *out_c,
                                   bool *has_c,
                                   float fs,
                                   float rfs) {
	char buf[256];
	snprintf(buf, sizeof(buf), "%s", val);
	*out_w = 0.0f;
	*has_c = false;
	char *p = buf;
	while (*p) {
		p = (char *)skip_ws(p);
		if (!*p) break;
		char *tok = p;
		int paren = 0;
		while (*p && (paren > 0 || !isspace((unsigned char)*p))) {
			if (*p == '(') paren++;
			else if (*p == ')' && paren > 0) paren--;
			p++;
		}
		if (*p) *p++ = '\0';
		if (strcasecmp(tok, "none") == 0) {
			*out_w = 0.0f;
			return;
		}
		if (strcasecmp(tok, "thin") == 0) { *out_w = 1.0f; continue; }
		if (strcasecmp(tok, "medium") == 0) { *out_w = 2.0f; continue; }
		if (strcasecmp(tok, "thick") == 0) { *out_w = 4.0f; continue; }
		if (strcasecmp(tok, "solid") == 0 || strcasecmp(tok, "dashed") == 0 ||
		    strcasecmp(tok, "dotted") == 0 || strcasecmp(tok, "double") == 0 ||
		    strcasecmp(tok, "groove") == 0 || strcasecmp(tok, "ridge") == 0 ||
		    strcasecmp(tok, "inset") == 0 || strcasecmp(tok, "outset") == 0) {
			continue;
		}
		sr_color c;
		if (sr_parse_color(tok, &c)) {
			*out_c = c;
			*has_c = true;
			continue;
		}
		if (isdigit((unsigned char)tok[0]) || tok[0] == '.') {
			sr_length l = sr_parse_length(tok, fs, rfs);
			if (l.unit == SR_LEN_PX) *out_w = l.value;
		}
	}
}

void sr_style_default(sr_style *st, const char *tag, const sr_style *parent) {
	memset(st, 0, sizeof(*st));

	if (parent) {
		st->color = parent->color;
		st->font_size = parent->font_size;
		st->font_weight = parent->font_weight;
		st->line_height = parent->line_height;
		st->line_height_px = parent->line_height_px;
		st->monospace = parent->monospace;
		st->text_align = parent->text_align;
	} else {
		st->color = sr_rgba(30, 35, 45, 255);
		st->font_size = 16.0f;
		st->font_weight = 400;
		st->line_height = 1.4f;
		st->line_height_px = false;
		st->monospace = false;
		st->text_align = SR_TEXT_LEFT;
	}

	st->display = SR_DISPLAY_BLOCK;
	st->position = SR_POS_STATIC;
	st->overflow = SR_OVERFLOW_VISIBLE;
	st->background = sr_rgba(0, 0, 0, 0);
	for (int i = 0; i < 4; i++) st->border_color[i] = st->color;
	st->width = sr_len_auto();
	st->height = sr_len_auto();
	st->min_width = sr_len_auto();
	st->max_width = sr_len_auto();
	st->top = sr_len_auto();
	st->right = sr_len_auto();
	st->bottom = sr_len_auto();
	st->left = sr_len_auto();
	st->flex_dir = SR_FLEX_ROW;
	st->justify_content = SR_JUSTIFY_START;
	st->align_items = SR_ALIGN_STRETCH;
	st->flex_grow = 0.0f;
	st->flex_shrink = 1.0f;
	st->flex_basis = sr_len_auto();
	st->gap = 0.0f;

	if (!tag) {
		st->display = SR_DISPLAY_INLINE;
		return;
	}

	if (strcmp(tag, "head") == 0 || strcmp(tag, "script") == 0 || strcmp(tag, "style") == 0 ||
	    strcmp(tag, "meta") == 0 || strcmp(tag, "title") == 0 || strcmp(tag, "link") == 0 ||
	    strcmp(tag, "template") == 0 || strcmp(tag, "svg") == 0 || strcmp(tag, "path") == 0 ||
	    strcmp(tag, "circle") == 0 || strcmp(tag, "rect") == 0 || strcmp(tag, "g") == 0 ||
	    strcmp(tag, "iframe") == 0 || strcmp(tag, "option") == 0 || strcmp(tag, "datalist") == 0 ||
	    strcmp(tag, "base") == 0 || strcmp(tag, "param") == 0 || strcmp(tag, "source") == 0 ||
	    strcmp(tag, "track") == 0) {
		st->display = SR_DISPLAY_NONE;
		return;
	}

	if (strcmp(tag, "span") == 0 || strcmp(tag, "a") == 0 || strcmp(tag, "b") == 0 ||
	    strcmp(tag, "strong") == 0 || strcmp(tag, "i") == 0 || strcmp(tag, "em") == 0 ||
	    strcmp(tag, "code") == 0 || strcmp(tag, "small") == 0 || strcmp(tag, "label") == 0 ||
	    strcmp(tag, "br") == 0 || strcmp(tag, "abbr") == 0 || strcmp(tag, "cite") == 0 ||
	    strcmp(tag, "sub") == 0 || strcmp(tag, "sup") == 0 || strcmp(tag, "mark") == 0 ||
	    strcmp(tag, "q") == 0 || strcmp(tag, "time") == 0) {
		st->display = SR_DISPLAY_INLINE;
		if (strcmp(tag, "a") == 0) st->color = sr_rgba(26, 13, 171, 255);
		if (strcmp(tag, "b") == 0 || strcmp(tag, "strong") == 0) st->font_weight = 700;
		if (strcmp(tag, "code") == 0) {
			st->monospace = true;
			st->background = sr_rgba(241, 245, 249, 255);
			st->font_size = parent ? parent->font_size * 0.9f : 14.0f;
		}
		if (strcmp(tag, "small") == 0) st->font_size = parent ? parent->font_size * 0.85f : 13.0f;
		return;
	}

	if (strcmp(tag, "body") == 0) {
		st->margin.top = st->margin.right = st->margin.bottom = st->margin.left = 0.0f;
		st->background = sr_rgba(255, 255, 255, 255);
		return;
	}
	if (strcmp(tag, "h1") == 0) {
		st->font_size = 32.0f;
		st->font_weight = 700;
		st->line_height = 1.2f;
		st->margin.top = 12.0f;
		st->margin.bottom = 12.0f;
	} else if (strcmp(tag, "h2") == 0) {
		st->font_size = 24.0f;
		st->font_weight = 700;
		st->line_height = 1.25f;
		st->margin.top = 12.0f;
		st->margin.bottom = 6.0f;
	} else if (strcmp(tag, "h3") == 0) {
		st->font_size = 19.0f;
		st->font_weight = 700;
		st->line_height = 1.3f;
		st->margin.top = 10.0f;
		st->margin.bottom = 4.0f;
	} else if (strcmp(tag, "h4") == 0) {
		st->font_size = 16.0f;
		st->font_weight = 700;
		st->margin.top = 8.0f;
		st->margin.bottom = 4.0f;
	} else if (strcmp(tag, "h5") == 0) {
		st->font_size = 14.0f;
		st->font_weight = 700;
		st->margin.top = 6.0f;
		st->margin.bottom = 4.0f;
	} else if (strcmp(tag, "h6") == 0) {
		st->font_size = 12.0f;
		st->font_weight = 700;
		st->margin.top = 6.0f;
		st->margin.bottom = 4.0f;
	} else if (strcmp(tag, "p") == 0) {
		st->margin.top = 8.0f;
		st->margin.bottom = 8.0f;
	} else if (strcmp(tag, "ul") == 0 || strcmp(tag, "ol") == 0) {
		st->margin.top = 8.0f;
		st->margin.bottom = 8.0f;
		st->padding.left = 26.0f;
	} else if (strcmp(tag, "li") == 0) {
		st->display = SR_DISPLAY_LIST_ITEM;
		st->margin.top = 3.0f;
		st->margin.bottom = 3.0f;
	} else if (strcmp(tag, "pre") == 0) {
		st->monospace = true;
		st->font_size = 13.0f;
		st->background = sr_rgba(241, 245, 249, 255);
		st->padding.top = st->padding.bottom = 10.0f;
		st->padding.left = st->padding.right = 12.0f;
		st->margin.top = st->margin.bottom = 8.0f;
		st->border_radius = 4.0f;
	} else if (strcmp(tag, "hr") == 0) {
		st->height = sr_len_px(1.0f);
		st->background = sr_rgba(203, 213, 225, 255);
		st->margin.top = st->margin.bottom = 12.0f;
	} else if (strcmp(tag, "button") == 0 || strcmp(tag, "input") == 0 ||
	           strcmp(tag, "select") == 0) {
		st->display = SR_DISPLAY_INLINE_BLOCK;
		st->padding.top = st->padding.bottom = 5.0f;
		st->padding.left = st->padding.right = 10.0f;
		st->border_width.top = st->border_width.right = st->border_width.bottom = st->border_width.left = 1.0f;
		for (int i = 0; i < 4; i++) st->border_color[i] = sr_rgba(148, 163, 184, 255);
		st->border_radius = 4.0f;
		st->background = (strcmp(tag, "input") == 0)
		                     ? sr_rgba(255, 255, 255, 255)
		                     : sr_rgba(241, 245, 249, 255);
	} else if (strcmp(tag, "img") == 0) {
		st->display = SR_DISPLAY_INLINE_BLOCK;
	} else if (strcmp(tag, "table") == 0) {
		st->display = SR_DISPLAY_BLOCK;
		st->margin.top = st->margin.bottom = 6.0f;
	} else if (strcmp(tag, "tr") == 0) {
		st->display = SR_DISPLAY_FLEX;
		st->flex_dir = SR_FLEX_ROW;
		st->gap = 8.0f;
	} else if (strcmp(tag, "th") == 0 || strcmp(tag, "td") == 0) {
		st->display = SR_DISPLAY_BLOCK;
		st->padding.top = st->padding.bottom = 4.0f;
		st->padding.left = st->padding.right = 6.0f;
		if (strcmp(tag, "th") == 0) st->font_weight = 700;
	} else if (strcmp(tag, "noscript") == 0) {
		st->display = SR_DISPLAY_BLOCK;
		st->padding.top = st->padding.bottom = 8.0f;
		st->padding.left = st->padding.right = 12.0f;
		st->background = sr_rgba(254, 249, 195, 255);
		st->color = sr_rgba(113, 63, 18, 255);
		st->border_radius = 4.0f;
		st->margin.top = st->margin.bottom = 8.0f;
	}
}

static void apply_decl(sr_style *st, const char *prop, const char *val, const sr_style *parent) {
	float rfs = 16.0f;
	float fs = st->font_size > 0 ? st->font_size : 16.0f;

	if (prop[0] == '-' && prop[1] == '-') return; /* skip CSS custom properties */

	if (strcasecmp(prop, "display") == 0) {
		if (strcasecmp(val, "none") == 0) st->display = SR_DISPLAY_NONE;
		else if (strcasecmp(val, "block") == 0 || strcasecmp(val, "table") == 0 ||
		         strcasecmp(val, "table-cell") == 0 || strcasecmp(val, "grid") == 0 ||
		         strcasecmp(val, "flow-root") == 0) st->display = SR_DISPLAY_BLOCK;
		else if (strcasecmp(val, "inline") == 0) st->display = SR_DISPLAY_INLINE;
		else if (strcasecmp(val, "inline-block") == 0) st->display = SR_DISPLAY_INLINE_BLOCK;
		else if (strcasecmp(val, "flex") == 0 || strcasecmp(val, "inline-flex") == 0) {
			st->display = SR_DISPLAY_FLEX;
		} else if (strcasecmp(val, "table-row") == 0) {
			st->display = SR_DISPLAY_FLEX;
			st->flex_dir = SR_FLEX_ROW;
		} else if (strcasecmp(val, "list-item") == 0) st->display = SR_DISPLAY_LIST_ITEM;
	} else if (strcasecmp(prop, "visibility") == 0) {
		if (strcasecmp(val, "hidden") == 0 || strcasecmp(val, "collapse") == 0) {
			st->display = SR_DISPLAY_NONE;
		}
	} else if (strcasecmp(prop, "position") == 0) {
		if (strcasecmp(val, "static") == 0) st->position = SR_POS_STATIC;
		else if (strcasecmp(val, "relative") == 0) st->position = SR_POS_RELATIVE;
		else if (strcasecmp(val, "absolute") == 0 || strcasecmp(val, "fixed") == 0) {
			st->position = SR_POS_ABSOLUTE;
		}
	} else if (strcasecmp(prop, "overflow") == 0 || strcasecmp(prop, "overflow-x") == 0 ||
	           strcasecmp(prop, "overflow-y") == 0) {
		if (strcasecmp(val, "hidden") == 0 || strcasecmp(val, "clip") == 0) {
			st->overflow = SR_OVERFLOW_HIDDEN;
		} else {
			st->overflow = SR_OVERFLOW_VISIBLE;
		}
	} else if (strcasecmp(prop, "color") == 0) {
		sr_color c;
		if (sr_parse_color(val, &c)) st->color = c;
	} else if (strcasecmp(prop, "background") == 0 || strcasecmp(prop, "background-color") == 0) {
		sr_color c;
		if (extract_background_color(val, &c)) st->background = c;
	} else if (strcasecmp(prop, "font-size") == 0) {
		float base = parent ? parent->font_size : 16.0f;
		sr_length l = sr_parse_length(val, base, rfs);
		if (l.unit == SR_LEN_PX && l.value > 0) st->font_size = l.value;
		else if (l.unit == SR_LEN_PCT && l.value > 0) st->font_size = base * (l.value / 100.0f);
		else if (strcasecmp(val, "small") == 0) st->font_size = 13.0f;
		else if (strcasecmp(val, "x-small") == 0) st->font_size = 11.0f;
		else if (strcasecmp(val, "medium") == 0) st->font_size = 16.0f;
		else if (strcasecmp(val, "large") == 0) st->font_size = 18.0f;
		else if (strcasecmp(val, "x-large") == 0) st->font_size = 24.0f;
	} else if (strcasecmp(prop, "font-weight") == 0) {
		if (strcasecmp(val, "bold") == 0 || strcasecmp(val, "bolder") == 0) st->font_weight = 700;
		else if (strcasecmp(val, "normal") == 0 || strcasecmp(val, "lighter") == 0) st->font_weight = 400;
		else {
			int w = atoi(val);
			if (w > 0) st->font_weight = (w >= 600) ? 700 : 400;
		}
	} else if (strcasecmp(prop, "font-family") == 0) {
		if (strcasestr(val, "mono") || strcasestr(val, "courier") || strcasestr(val, "consolas")) {
			st->monospace = true;
		} else {
			st->monospace = false;
		}
	} else if (strcasecmp(prop, "line-height") == 0) {
		if (strcasecmp(val, "normal") == 0) {
			st->line_height = 1.4f;
			st->line_height_px = false;
		} else if (strchr(val, 'p') || strchr(val, 'e') || strchr(val, 'r')) {
			sr_length l = sr_parse_length(val, fs, rfs);
			if (l.unit == SR_LEN_PX && l.value > 0) {
				st->line_height = l.value;
				st->line_height_px = true;
			}
		} else {
			float mult = strtof(val, NULL);
			if (mult > 0) {
				st->line_height = mult;
				st->line_height_px = false;
			}
		}
	} else if (strcasecmp(prop, "text-align") == 0) {
		if (strcasecmp(val, "center") == 0) st->text_align = SR_TEXT_CENTER;
		else if (strcasecmp(val, "right") == 0 || strcasecmp(val, "end") == 0) {
			st->text_align = SR_TEXT_RIGHT;
		} else st->text_align = SR_TEXT_LEFT;
	} else if (strcasecmp(prop, "margin") == 0) {
		parse_edges_shorthand(val, &st->margin, fs, rfs);
	} else if (strcasecmp(prop, "margin-top") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX) st->margin.top = l.value;
	} else if (strcasecmp(prop, "margin-right") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX) st->margin.right = l.value;
	} else if (strcasecmp(prop, "margin-bottom") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX) st->margin.bottom = l.value;
	} else if (strcasecmp(prop, "margin-left") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX) st->margin.left = l.value;
	} else if (strcasecmp(prop, "padding") == 0) {
		parse_edges_shorthand(val, &st->padding, fs, rfs);
	} else if (strcasecmp(prop, "padding-top") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX) st->padding.top = l.value;
	} else if (strcasecmp(prop, "padding-right") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX) st->padding.right = l.value;
	} else if (strcasecmp(prop, "padding-bottom") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX) st->padding.bottom = l.value;
	} else if (strcasecmp(prop, "padding-left") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX) st->padding.left = l.value;
	} else if (strcasecmp(prop, "border") == 0) {
		float w = 0;
		sr_color c = st->color;
		bool hc = false;
		parse_border_shorthand(val, &w, &c, &hc, fs, rfs);
		st->border_width.top = st->border_width.right = st->border_width.bottom = st->border_width.left = w;
		if (hc) {
			for (int i = 0; i < 4; i++) st->border_color[i] = c;
		}
	} else if (strcasecmp(prop, "border-top") == 0 || strcasecmp(prop, "border-right") == 0 ||
	           strcasecmp(prop, "border-bottom") == 0 || strcasecmp(prop, "border-left") == 0) {
		float w = 0;
		sr_color c = st->color;
		bool hc = false;
		parse_border_shorthand(val, &w, &c, &hc, fs, rfs);
		int side = 0;
		if (strcasecmp(prop, "border-right") == 0) side = 1;
		else if (strcasecmp(prop, "border-bottom") == 0) side = 2;
		else if (strcasecmp(prop, "border-left") == 0) side = 3;
		if (side == 0) st->border_width.top = w;
		else if (side == 1) st->border_width.right = w;
		else if (side == 2) st->border_width.bottom = w;
		else st->border_width.left = w;
		if (hc) st->border_color[side] = c;
	} else if (strcasecmp(prop, "border-width") == 0) {
		parse_edges_shorthand(val, &st->border_width, fs, rfs);
	} else if (strcasecmp(prop, "border-color") == 0) {
		sr_color c;
		if (sr_parse_color(val, &c)) {
			for (int i = 0; i < 4; i++) st->border_color[i] = c;
		}
	} else if (strcasecmp(prop, "border-radius") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX && l.value >= 0) st->border_radius = l.value;
	} else if (strcasecmp(prop, "width") == 0) {
		st->width = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "height") == 0) {
		st->height = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "min-width") == 0) {
		st->min_width = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "max-width") == 0) {
		st->max_width = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "top") == 0) {
		st->top = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "right") == 0) {
		st->right = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "bottom") == 0) {
		st->bottom = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "left") == 0) {
		st->left = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "z-index") == 0) {
		if (strcasecmp(val, "auto") == 0) {
			st->has_z_index = false;
			st->z_index = 0;
		} else {
			st->has_z_index = true;
			st->z_index = (int32_t)strtol(val, NULL, 10);
		}
	} else if (strcasecmp(prop, "flex-direction") == 0) {
		if (strcasecmp(val, "column") == 0 || strcasecmp(val, "column-reverse") == 0) {
			st->flex_dir = SR_FLEX_COLUMN;
		} else st->flex_dir = SR_FLEX_ROW;
	} else if (strcasecmp(prop, "justify-content") == 0) {
		if (strcasecmp(val, "center") == 0) st->justify_content = SR_JUSTIFY_CENTER;
		else if (strcasecmp(val, "flex-end") == 0 || strcasecmp(val, "end") == 0) {
			st->justify_content = SR_JUSTIFY_END;
		} else if (strcasecmp(val, "space-between") == 0) {
			st->justify_content = SR_JUSTIFY_SPACE_BETWEEN;
		} else if (strcasecmp(val, "space-around") == 0) {
			st->justify_content = SR_JUSTIFY_SPACE_AROUND;
		} else st->justify_content = SR_JUSTIFY_START;
	} else if (strcasecmp(prop, "align-items") == 0) {
		if (strcasecmp(val, "center") == 0) st->align_items = SR_ALIGN_CENTER;
		else if (strcasecmp(val, "flex-start") == 0 || strcasecmp(val, "start") == 0) {
			st->align_items = SR_ALIGN_START;
		} else if (strcasecmp(val, "flex-end") == 0 || strcasecmp(val, "end") == 0) {
			st->align_items = SR_ALIGN_END;
		} else st->align_items = SR_ALIGN_STRETCH;
	} else if (strcasecmp(prop, "flex-grow") == 0) {
		st->flex_grow = fmaxf(0.0f, strtof(val, NULL));
	} else if (strcasecmp(prop, "flex-shrink") == 0) {
		st->flex_shrink = fmaxf(0.0f, strtof(val, NULL));
	} else if (strcasecmp(prop, "flex-basis") == 0) {
		st->flex_basis = sr_parse_length(val, fs, rfs);
	} else if (strcasecmp(prop, "flex") == 0) {
		char buf[256];
		snprintf(buf, sizeof(buf), "%s", val);
		char *p = buf;
		float nums[2] = {0, 1};
		int nc = 0;
		bool got_basis = false;
		while (*p) {
			p = (char *)skip_ws(p);
			if (!*p) break;
			char *tok = p;
			while (*p && !isspace((unsigned char)*p)) p++;
			if (*p) *p++ = '\0';
			if (strchr(tok, 'p') || strchr(tok, '%') || strcasecmp(tok, "auto") == 0) {
				st->flex_basis = sr_parse_length(tok, fs, rfs);
				got_basis = true;
			} else if (nc < 2) {
				nums[nc++] = strtof(tok, NULL);
			}
		}
		if (nc >= 1) st->flex_grow = fmaxf(0.0f, nums[0]);
		if (nc >= 2) st->flex_shrink = fmaxf(0.0f, nums[1]);
		if (nc >= 1 && !got_basis) st->flex_basis = sr_len_px(0.0f);
	} else if (strcasecmp(prop, "gap") == 0 || strcasecmp(prop, "column-gap") == 0 ||
	           strcasecmp(prop, "row-gap") == 0) {
		sr_length l = sr_parse_length(val, fs, rfs);
		if (l.unit == SR_LEN_PX && l.value >= 0) st->gap = l.value;
	}
}

void sr_style_apply_inline(sr_style *st, const char *css, const sr_style *parent) {
	if (!st || !css || !*css) return;
	const char *p = css;
	while (*p) {
		while (*p && (isspace((unsigned char)*p) || *p == ';')) p++;
		if (!*p) break;
		if (p[0] == '/' && p[1] == '*') {
			const char *end = strstr(p + 2, "*/");
			p = end ? end + 2 : p + strlen(p);
			continue;
		}
		const char *colon = strchr(p, ':');
		if (!colon) break;
		const char *semi = colon + 1;
		int paren = 0;
		while (*semi) {
			if (*semi == '(') paren++;
			else if (*semi == ')' && paren > 0) paren--;
			else if (*semi == ';' && paren == 0) break;
			semi++;
		}
		size_t plen = (size_t)(colon - p);
		size_t vlen = (size_t)(semi - (colon + 1));

		char prop[64];
		char val[256];
		if (plen >= sizeof(prop)) plen = sizeof(prop) - 1;
		if (vlen >= sizeof(val)) vlen = sizeof(val) - 1;
		memcpy(prop, p, plen);
		prop[plen] = '\0';
		memcpy(val, colon + 1, vlen);
		val[vlen] = '\0';
		trim_inplace(prop);
		trim_inplace(val);

		/* Strip !important */
		char *imp = strcasestr(val, "!important");
		if (imp) {
			*imp = '\0';
			trim_inplace(val);
		}
		if (prop[0] && val[0]) apply_decl(st, prop, val, parent);

		if (!*semi) break;
		p = semi + 1;
	}
}

/* ---- CSS stylesheet parser and indexed selector matcher ---- */

typedef struct sr_simple_sel {
	char *tag;       /* lowercased tag name, NULL if '*' or omitted */
	char *id;        /* #id */
	char **classes;  /* .class list */
	size_t class_count;
	bool child_comb; /* true if combinator after this part is '>' (to next part) */
} sr_simple_sel;

typedef struct sr_rule {
	sr_simple_sel *parts; /* left-to-right; rightmost is parts[part_count - 1] */
	size_t part_count;
	char *decls;
	uint32_t spec;  /* (ids << 20) | (classes << 10) | tags */
	uint32_t order;
} sr_rule;

#define SR_CSS_BUCKETS 256

typedef struct sr_rule_bucket {
	uint32_t *indices;
	size_t count;
	size_t cap;
} sr_rule_bucket;

struct sr_stylesheet {
	sr_rule *rules;
	size_t rule_count;
	size_t rule_cap;

	sr_rule_bucket by_tag[SR_CSS_BUCKETS];
	sr_rule_bucket by_class[SR_CSS_BUCKETS];
	sr_rule_bucket by_id[SR_CSS_BUCKETS];
	sr_rule_bucket universal;
};

static uint32_t fnv1a_lower(const char *s, size_t n) {
	uint32_t h = 2166136261u;
	for (size_t i = 0; i < n; i++) {
		h ^= (uint8_t)tolower((unsigned char)s[i]);
		h *= 16777619u;
	}
	return h;
}

static uint32_t fnv1a_exact(const char *s, size_t n) {
	uint32_t h = 2166136261u;
	for (size_t i = 0; i < n; i++) {
		h ^= (uint8_t)s[i];
		h *= 16777619u;
	}
	return h;
}

static void bucket_push(sr_rule_bucket *b, uint32_t rule_idx) {
	if (b->count >= b->cap) {
		size_t nc = b->cap == 0 ? 8 : b->cap * 2;
		uint32_t *ni = (uint32_t *)realloc(b->indices, nc * sizeof(uint32_t));
		if (!ni) return;
		b->indices = ni;
		b->cap = nc;
	}
	b->indices[b->count++] = rule_idx;
}

static void free_simple_sel(sr_simple_sel *s) {
	free(s->tag);
	free(s->id);
	for (size_t i = 0; i < s->class_count; i++) free(s->classes[i]);
	free(s->classes);
	s->tag = NULL;
	s->id = NULL;
	s->classes = NULL;
	s->class_count = 0;
}

sr_stylesheet *sr_stylesheet_create(void) {
	return (sr_stylesheet *)calloc(1, sizeof(sr_stylesheet));
}

void sr_stylesheet_clear(sr_stylesheet *ss) {
	if (!ss) return;
	for (size_t i = 0; i < ss->rule_count; i++) {
		for (size_t p = 0; p < ss->rules[i].part_count; p++) {
			free_simple_sel(&ss->rules[i].parts[p]);
		}
		free(ss->rules[i].parts);
		free(ss->rules[i].decls);
	}
	free(ss->rules);
	ss->rules = NULL;
	ss->rule_count = ss->rule_cap = 0;
	for (int i = 0; i < SR_CSS_BUCKETS; i++) {
		free(ss->by_tag[i].indices);
		ss->by_tag[i] = (sr_rule_bucket){0};
		free(ss->by_class[i].indices);
		ss->by_class[i] = (sr_rule_bucket){0};
		free(ss->by_id[i].indices);
		ss->by_id[i] = (sr_rule_bucket){0};
	}
	free(ss->universal.indices);
	ss->universal = (sr_rule_bucket){0};
}

void sr_stylesheet_destroy(sr_stylesheet *ss) {
	if (!ss) return;
	sr_stylesheet_clear(ss);
	free(ss);
}

size_t sr_stylesheet_rule_count(const sr_stylesheet *ss) {
	return ss ? ss->rule_count : 0;
}

static bool is_ident_char(unsigned char c) {
	return isalnum(c) || c == '-' || c == '_' || c >= 0x80;
}

/* Parse a single selector chain (one comma-separated item).
 * Returns false if unsupported (e.g. :hover, ::before, sibling combinators +/~). */
static bool parse_selector_chain(const char *sel,
                                 sr_simple_sel **out_parts,
                                 size_t *out_count,
                                 uint32_t *out_spec) {
	const char *p = skip_ws(sel);
	if (!*p) return false;

	sr_simple_sel *parts = NULL;
	size_t count = 0, cap = 0;
	uint32_t ids = 0, classes = 0, tags = 0;
	bool next_is_child = false;

	while (*p) {
		p = skip_ws(p);
		if (!*p) break;

		if (*p == '>') {
			if (count == 0) goto fail;
			parts[count - 1].child_comb = true;
			next_is_child = true;
			p++;
			continue;
		}
		if (*p == '+' || *p == '~') goto fail;

		sr_simple_sel cur = {0};
		bool any = false;

		if (*p == '*') {
			any = true;
			p++;
		} else if (is_ident_char((unsigned char)*p)) {
			const char *s = p;
			while (is_ident_char((unsigned char)*p)) p++;
			cur.tag = sr_strndup_lower_s(s, (size_t)(p - s));
			tags++;
			any = true;
		}

		while (*p && !isspace((unsigned char)*p) && *p != '>' && *p != '+' && *p != '~') {
			if (*p == '#') {
				p++;
				const char *s = p;
				while (is_ident_char((unsigned char)*p)) p++;
				if (p == s) { free_simple_sel(&cur); goto fail; }
				free(cur.id);
				cur.id = sr_strndup_s(s, (size_t)(p - s));
				ids++;
				any = true;
			} else if (*p == '.') {
				p++;
				const char *s = p;
				while (is_ident_char((unsigned char)*p)) p++;
				if (p == s) { free_simple_sel(&cur); goto fail; }
				char **nc = (char **)realloc(cur.classes, (cur.class_count + 1) * sizeof(char *));
				if (!nc) { free_simple_sel(&cur); goto fail; }
				cur.classes = nc;
				cur.classes[cur.class_count++] = sr_strndup_s(s, (size_t)(p - s));
				classes++;
				any = true;
			} else if (*p == ':') {
				/* Skip rules with interactive or generated pseudo-selectors */
				free_simple_sel(&cur);
				goto fail;
			} else if (*p == '[') {
				/* Skip attribute selector rules for now */
				while (*p && *p != ']') p++;
				if (*p == ']') p++;
				free_simple_sel(&cur);
				goto fail;
			} else {
				free_simple_sel(&cur);
				goto fail;
			}
		}

		if (!any) {
			free_simple_sel(&cur);
			goto fail;
		}
		if (count >= cap) {
			cap = cap == 0 ? 4 : cap * 2;
			sr_simple_sel *np = (sr_simple_sel *)realloc(parts, cap * sizeof(sr_simple_sel));
			if (!np) { free_simple_sel(&cur); goto fail; }
			parts = np;
		}
		parts[count++] = cur;
		next_is_child = false;
	}

	if (count == 0 || next_is_child) goto fail;
	if (ids > 1023) ids = 1023;
	if (classes > 1023) classes = 1023;
	if (tags > 1023) tags = 1023;
	*out_parts = parts;
	*out_count = count;
	*out_spec = (ids << 20) | (classes << 10) | tags;
	return true;

fail:
	for (size_t i = 0; i < count; i++) free_simple_sel(&parts[i]);
	free(parts);
	return false;
}

static void add_rule(sr_stylesheet *ss,
                     sr_simple_sel *parts,
                     size_t part_count,
                     uint32_t spec,
                     const char *decls,
                     size_t decls_len) {
	if (ss->rule_count >= ss->rule_cap) {
		size_t nc = ss->rule_cap == 0 ? 64 : ss->rule_cap * 2;
		sr_rule *nr = (sr_rule *)realloc(ss->rules, nc * sizeof(sr_rule));
		if (!nr) {
			for (size_t i = 0; i < part_count; i++) free_simple_sel(&parts[i]);
			free(parts);
			return;
		}
		ss->rules = nr;
		ss->rule_cap = nc;
	}
	uint32_t idx = (uint32_t)ss->rule_count++;
	sr_rule *r = &ss->rules[idx];
	r->parts = parts;
	r->part_count = part_count;
	r->decls = sr_strndup_s(decls, decls_len);
	r->spec = spec;
	r->order = idx;

	/* Index by rightmost simple selector for fast lookup */
	const sr_simple_sel *key = &parts[part_count - 1];
	if (key->id) {
		bucket_push(&ss->by_id[fnv1a_exact(key->id, strlen(key->id)) & (SR_CSS_BUCKETS - 1)], idx);
	} else if (key->class_count > 0) {
		const char *cl = key->classes[0];
		bucket_push(&ss->by_class[fnv1a_exact(cl, strlen(cl)) & (SR_CSS_BUCKETS - 1)], idx);
	} else if (key->tag) {
		bucket_push(&ss->by_tag[fnv1a_lower(key->tag, strlen(key->tag)) & (SR_CSS_BUCKETS - 1)], idx);
	} else {
		bucket_push(&ss->universal, idx);
	}
}

int sr_stylesheet_parse(sr_stylesheet *ss, const char *css, size_t len) {
	if (!ss || !css || len == 0) return 0;

	/* Copy and strip comments + optional UTF-8 BOM */
	char *clean = (char *)malloc(len + 1);
	if (!clean) return -1;
	size_t o = 0;
	size_t i = 0;
	if (len >= 3 && (unsigned char)css[0] == 0xEF &&
	    (unsigned char)css[1] == 0xBB && (unsigned char)css[2] == 0xBF) {
		i = 3;
	}
	while (i < len) {
		if (i + 1 < len && css[i] == '/' && css[i + 1] == '*') {
			i += 2;
			while (i + 1 < len && !(css[i] == '*' && css[i + 1] == '/')) i++;
			i = (i + 1 < len) ? i + 2 : len;
			clean[o++] = ' ';
			continue;
		}
		clean[o++] = css[i++];
	}
	clean[o] = '\0';

	const char *p = clean;
	while (*p) {
		p = skip_ws(p);
		if (!*p) break;

		/* Skip @-rules (handles nested braces for @media/@keyframes/@supports) */
		if (*p == '@') {
			while (*p && *p != '{' && *p != ';') p++;
			if (*p == ';') { p++; continue; }
			if (*p == '{') {
				int depth = 1;
				p++;
				while (*p && depth > 0) {
					if (*p == '{') depth++;
					else if (*p == '}') depth--;
					p++;
				}
			}
			continue;
		}

		const char *sel_start = p;
		while (*p && *p != '{' && *p != '}') p++;
		if (*p == '}') { p++; continue; }
		if (*p != '{') break;

		size_t sel_len = (size_t)(p - sel_start);
		p++; /* skip '{' */
		const char *decl_start = p;
		int depth = 1;
		while (*p && depth > 0) {
			if (*p == '{') depth++;
			else if (*p == '}') depth--;
			if (depth > 0) p++;
		}
		size_t decl_len = (size_t)(p - decl_start);
		if (*p == '}') p++;

		char *sel_buf = sr_strndup_s(sel_start, sel_len);
		if (!sel_buf) continue;

		char *sp = sel_buf;
		while (*sp) {
			char *comma = strchr(sp, ',');
			if (comma) *comma = '\0';
			trim_inplace(sp);
			if (*sp) {
				sr_simple_sel *parts = NULL;
				size_t part_count = 0;
				uint32_t spec = 0;
				if (parse_selector_chain(sp, &parts, &part_count, &spec)) {
					add_rule(ss, parts, part_count, spec, decl_start, decl_len);
				}
			}
			if (!comma) break;
			sp = comma + 1;
		}
		free(sel_buf);
	}

	free(clean);
	return 0;
}

static bool class_attr_contains(const char *attr, const char *cls) {
	if (!attr || !cls || !*cls) return false;
	size_t clen = strlen(cls);
	const char *p = attr;
	while (*p) {
		while (*p && isspace((unsigned char)*p)) p++;
		if (!*p) break;
		const char *s = p;
		while (*p && !isspace((unsigned char)*p)) p++;
		if ((size_t)(p - s) == clen && memcmp(s, cls, clen) == 0) return true;
	}
	return false;
}

static bool simple_matches(const sr_simple_sel *s, const sr_doc *doc, const sr_node *n) {
	if (!n || n->kind != SR_NODE_ELEMENT) return false;
	if (s->tag && (!n->tag || strcmp(s->tag, n->tag) != 0)) return false;
	if (s->id) {
		const char *nid = sr_doc_get_attr(doc, n->id, "id");
		if (!nid || strcmp(nid, s->id) != 0) return false;
	}
	if (s->class_count > 0) {
		const char *ncls = sr_doc_get_attr(doc, n->id, "class");
		if (!ncls) return false;
		for (size_t i = 0; i < s->class_count; i++) {
			if (!class_attr_contains(ncls, s->classes[i])) return false;
		}
	}
	return true;
}

static bool rule_matches(const sr_rule *r, const sr_doc *doc, const sr_node *n) {
	int idx = (int)r->part_count - 1;
	if (idx < 0 || !simple_matches(&r->parts[idx], doc, n)) return false;
	const sr_node *cur = n;
	while (idx > 0) {
		idx--;
		bool need_parent = r->parts[idx].child_comb;
		uint32_t pid = cur->parent_id;
		if (pid == 0) return false;
		if (need_parent) {
			cur = sr_doc_find_const(doc, pid);
			if (!cur || !simple_matches(&r->parts[idx], doc, cur)) return false;
		} else {
			bool matched = false;
			while (pid != 0) {
				const sr_node *anc = sr_doc_find_const(doc, pid);
				if (!anc) break;
				if (simple_matches(&r->parts[idx], doc, anc)) {
					cur = anc;
					matched = true;
					break;
				}
				pid = anc->parent_id;
			}
			if (!matched) return false;
		}
	}
	return true;
}

typedef struct matched_rule {
	const sr_rule *r;
} matched_rule;

static int cmp_matched_rule(const void *a, const void *b) {
	const sr_rule *ra = ((const matched_rule *)a)->r;
	const sr_rule *rb = ((const matched_rule *)b)->r;
	if (ra->spec != rb->spec) return (ra->spec < rb->spec) ? -1 : 1;
	return (ra->order < rb->order) ? -1 : (ra->order > rb->order ? 1 : 0);
}

void sr_stylesheet_apply(const sr_stylesheet *ss,
                         const struct sr_doc *doc,
                         sr_node *node,
                         sr_style *st,
                         const sr_style *parent) {
	if (!ss || ss->rule_count == 0 || !doc || !node || node->kind != SR_NODE_ELEMENT) return;

	matched_rule stack_buf[32];
	matched_rule *matches = stack_buf;
	size_t count = 0;
	size_t cap = 0;
	bool heap_used = false;

	/* Fast local collector helper via inline lambda-free loop */
	const sr_rule_bucket *buckets[16];
	size_t bcount = 0;

	if (ss->universal.count > 0) buckets[bcount++] = &ss->universal;
	if (node->tag) {
		const sr_rule_bucket *bt = &ss->by_tag[fnv1a_lower(node->tag, strlen(node->tag)) & (SR_CSS_BUCKETS - 1)];
		if (bt->count > 0) buckets[bcount++] = bt;
	}
	const char *nid = sr_doc_get_attr(doc, node->id, "id");
	if (nid && *nid) {
		const sr_rule_bucket *bi = &ss->by_id[fnv1a_exact(nid, strlen(nid)) & (SR_CSS_BUCKETS - 1)];
		if (bi->count > 0) buckets[bcount++] = bi;
	}
	const char *ncls = sr_doc_get_attr(doc, node->id, "class");
	if (ncls && *ncls) {
		const char *p = ncls;
		while (*p && bcount < 16) {
			while (*p && isspace((unsigned char)*p)) p++;
			if (!*p) break;
			const char *s = p;
			while (*p && !isspace((unsigned char)*p)) p++;
			const sr_rule_bucket *bc = &ss->by_class[fnv1a_exact(s, (size_t)(p - s)) & (SR_CSS_BUCKETS - 1)];
			if (bc->count > 0) {
				bool dup = false;
				for (size_t k = 0; k < bcount; k++) {
					if (buckets[k] == bc) { dup = true; break; }
				}
				if (!dup) buckets[bcount++] = bc;
			}
		}
	}

	if (bcount == 0) return;

	for (size_t bi = 0; bi < bcount; bi++) {
		const sr_rule_bucket *b = buckets[bi];
		for (size_t i = 0; i < b->count; i++) {
			const sr_rule *r = &ss->rules[b->indices[i]];
			if (rule_matches(r, doc, node)) {
				if (!heap_used && count < 32) {
					matches[count++].r = r;
				} else {
					if (!heap_used) {
						cap = 64;
						matches = (matched_rule *)malloc(cap * sizeof(matched_rule));
						memcpy(matches, stack_buf, count * sizeof(matched_rule));
						heap_used = true;
					} else if (count >= cap) {
						cap *= 2;
						matches = (matched_rule *)realloc(matches, cap * sizeof(matched_rule));
					}
					matches[count++].r = r;
				}
			}
		}
	}

	if (count > 1) qsort(matches, count, sizeof(matched_rule), cmp_matched_rule);
	for (size_t i = 0; i < count; i++) {
		sr_style_apply_inline(st, matches[i].r->decls, parent);
	}
	if (heap_used) free(matches);
}
