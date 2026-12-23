#include "sr_dom.h"
#include "sr_style.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

static char *sr_strdup_lower(const char *s, size_t len) {
	char *p = (char *)malloc(len + 1);
	if (!p) return NULL;
	for (size_t i = 0; i < len; i++) p[i] = (char)tolower((unsigned char)s[i]);
	p[len] = '\0';
	return p;
}

static char *sr_strndup_raw(const char *s, size_t len) {
	char *p = (char *)malloc(len + 1);
	if (!p) return NULL;
	if (len > 0) memcpy(p, s, len);
	p[len] = '\0';
	return p;
}

static uint32_t hash_id(uint32_t id) {
	id ^= id >> 16;
	id *= 0x7feb352dU;
	id ^= id >> 15;
	id *= 0x846ca68bU;
	id ^= id >> 16;
	return id;
}

static void id_map_rehash(sr_doc *doc, size_t new_cap) {
	sr_id_slot *slots = (sr_id_slot *)malloc(new_cap * sizeof(sr_id_slot));
	if (!slots) return;
	for (size_t i = 0; i < new_cap; i++) {
		slots[i].id = 0;
		slots[i].index = UINT32_MAX;
	}
	size_t mask = new_cap - 1;
	for (size_t i = 0; i < doc->node_count; i++) {
		uint32_t id = doc->nodes[i].id;
		if (id == 0) continue;
		size_t pos = hash_id(id) & mask;
		while (slots[pos].index != UINT32_MAX) pos = (pos + 1) & mask;
		slots[pos].id = id;
		slots[pos].index = (uint32_t)i;
	}
	free(doc->id_map);
	doc->id_map = slots;
	doc->id_map_cap = new_cap;
}

static void id_map_put(sr_doc *doc, uint32_t id, uint32_t index) {
	if (doc->id_map_cap == 0 || (doc->node_count + 1) * 4 >= doc->id_map_cap * 3) {
		size_t new_cap = doc->id_map_cap == 0 ? 128 : doc->id_map_cap * 2;
		id_map_rehash(doc, new_cap);
	}
	size_t mask = doc->id_map_cap - 1;
	size_t pos = hash_id(id) & mask;
	while (doc->id_map[pos].index != UINT32_MAX) {
		if (doc->id_map[pos].id == id) {
			doc->id_map[pos].index = index;
			return;
		}
		pos = (pos + 1) & mask;
	}
	doc->id_map[pos].id = id;
	doc->id_map[pos].index = index;
}

sr_doc *sr_doc_create(void) {
	sr_doc *doc = (sr_doc *)calloc(1, sizeof(sr_doc));
	if (!doc) return NULL;
	doc->next_auto_id = 1;
	doc->dirty = true;
	snprintf(doc->charset, sizeof(doc->charset), "utf-8");
	doc->stylesheet = sr_stylesheet_create();
	id_map_rehash(doc, 128);
	return doc;
}

static void free_node_fields(sr_node *n) {
	free(n->tag);
	free(n->text);
	free(n->pixels);
	for (size_t i = 0; i < n->attr_count; i++) {
		free(n->attrs[i].name);
		free(n->attrs[i].value);
	}
	free(n->attrs);
	n->tag = NULL;
	n->text = NULL;
	n->pixels = NULL;
	n->width = 0;
	n->height = 0;
	n->stride = 0;
	n->attrs = NULL;
	n->attr_count = n->attr_cap = 0;
}

void sr_doc_clear(sr_doc *doc) {
	if (!doc) return;
	for (size_t i = 0; i < doc->node_count; i++) free_node_fields(&doc->nodes[i]);
	doc->node_count = 0;
	doc->text_bytes = 0;
	doc->root_id = 0;
	doc->body_id = 0;
	doc->next_auto_id = 1;
	doc->run_count = 0;
	doc->dirty = true;
	snprintf(doc->charset, sizeof(doc->charset), "utf-8");
	if (doc->stylesheet) sr_stylesheet_clear(doc->stylesheet);
	for (size_t i = 0; i < doc->id_map_cap; i++) {
		doc->id_map[i].id = 0;
		doc->id_map[i].index = UINT32_MAX;
	}
}

void sr_doc_destroy(sr_doc *doc) {
	if (!doc) return;
	sr_doc_clear(doc);
	sr_stylesheet_destroy(doc->stylesheet);
	free(doc->nodes);
	free(doc->id_map);
	free(doc->runs);
	free(doc);
}

int sr_doc_add_stylesheet(sr_doc *doc, const char *css, size_t len) {
	if (!doc || !css) return -1;
	if (!doc->stylesheet) {
		doc->stylesheet = sr_stylesheet_create();
		if (!doc->stylesheet) return -1;
	}
	int rc = sr_stylesheet_parse(doc->stylesheet, css, len);
	if (rc == 0) doc->dirty = true;
	return rc;
}

sr_node *sr_doc_find(sr_doc *doc, uint32_t id) {
	if (!doc || id == 0 || doc->id_map_cap == 0) return NULL;
	size_t mask = doc->id_map_cap - 1;
	size_t pos = hash_id(id) & mask;
	while (doc->id_map[pos].index != UINT32_MAX) {
		if (doc->id_map[pos].id == id) {
			return &doc->nodes[doc->id_map[pos].index];
		}
		pos = (pos + 1) & mask;
	}
	return NULL;
}

const sr_node *sr_doc_find_const(const sr_doc *doc, uint32_t id) {
	return sr_doc_find((sr_doc *)doc, id);
}

static sr_node *alloc_node(sr_doc *doc, uint32_t id, sr_node_kind kind) {
	if (id == 0) id = doc->next_auto_id++;
	else if (id >= doc->next_auto_id) doc->next_auto_id = id + 1;

	sr_node *existing = sr_doc_find(doc, id);
	if (existing) return existing;

	if (doc->node_count >= doc->node_cap) {
		size_t new_cap = doc->node_cap == 0 ? 128 : doc->node_cap * 2;
		sr_node *nn = (sr_node *)realloc(doc->nodes, new_cap * sizeof(sr_node));
		if (!nn) return NULL;
		doc->nodes = nn;
		doc->node_cap = new_cap;
	}
	uint32_t idx = (uint32_t)doc->node_count++;
	sr_node *n = &doc->nodes[idx];
	memset(n, 0, sizeof(*n));
	n->id = id;
	n->kind = kind;
	n->style_dirty = true;
	id_map_put(doc, id, idx);
	doc->dirty = true;
	return n;
}

sr_node *sr_doc_create_element(sr_doc *doc, uint32_t id, const char *tag) {
	if (!doc || !tag) return NULL;
	sr_node *n = alloc_node(doc, id, SR_NODE_ELEMENT);
	if (!n) return NULL;
	free(n->tag);
	n->tag = sr_strdup_lower(tag, strlen(tag));
	if (doc->root_id == 0 && strcmp(n->tag, "html") == 0) doc->root_id = n->id;
	if (doc->body_id == 0 && strcmp(n->tag, "body") == 0) doc->body_id = n->id;
	return n;
}

sr_node *sr_doc_create_text(sr_doc *doc, uint32_t id, const char *text, size_t len) {
	if (!doc) return NULL;
	sr_node *n = alloc_node(doc, id, SR_NODE_TEXT);
	if (!n) return NULL;
	if (n->text) doc->text_bytes -= n->text_len;
	free(n->text);
	n->text = sr_strndup_raw(text ? text : "", len);
	n->text_len = len;
	doc->text_bytes += len;
	return n;
}

int sr_doc_set_attr(sr_doc *doc, uint32_t id, const char *name, const char *value) {
	sr_node *n = sr_doc_find(doc, id);
	if (!n || !name) return -1;
	for (size_t i = 0; i < n->attr_count; i++) {
		if (strcasecmp(n->attrs[i].name, name) == 0) {
			free(n->attrs[i].value);
			n->attrs[i].value = sr_strndup_raw(value ? value : "", value ? strlen(value) : 0);
			n->style_dirty = true;
			doc->dirty = true;
			return 0;
		}
	}
	if (n->attr_count >= n->attr_cap) {
		size_t new_cap = n->attr_cap == 0 ? 4 : n->attr_cap * 2;
		sr_attr *na = (sr_attr *)realloc(n->attrs, new_cap * sizeof(sr_attr));
		if (!na) return -1;
		n->attrs = na;
		n->attr_cap = new_cap;
	}
	n->attrs[n->attr_count].name = sr_strdup_lower(name, strlen(name));
	n->attrs[n->attr_count].value = sr_strndup_raw(value ? value : "", value ? strlen(value) : 0);
	n->attr_count++;
	n->style_dirty = true;
	doc->dirty = true;
	return 0;
}

const char *sr_doc_get_attr(const sr_doc *doc, uint32_t id, const char *name) {
	const sr_node *n = sr_doc_find_const(doc, id);
	if (!n || !name) return NULL;
	for (size_t i = 0; i < n->attr_count; i++) {
		if (strcasecmp(n->attrs[i].name, name) == 0) return n->attrs[i].value;
	}
	return NULL;
}

int sr_doc_set_text(sr_doc *doc, uint32_t id, const char *text, size_t len) {
	sr_node *n = sr_doc_find(doc, id);
	if (!n) return -1;
	if (n->text) doc->text_bytes -= n->text_len;
	free(n->text);
	n->text = sr_strndup_raw(text ? text : "", len);
	n->text_len = len;
	doc->text_bytes += len;
	doc->dirty = true;
	return 0;
}

static void detach_child(sr_doc *doc, sr_node *child) {
	if (!child || child->parent_id == 0) return;
	sr_node *p = sr_doc_find(doc, child->parent_id);
	if (!p) {
		child->parent_id = 0;
		child->prev_sibling = 0;
		child->next_sibling = 0;
		return;
	}
	if (child->prev_sibling) {
		sr_node *prev = sr_doc_find(doc, child->prev_sibling);
		if (prev) prev->next_sibling = child->next_sibling;
	} else {
		p->first_child = child->next_sibling;
	}
	if (child->next_sibling) {
		sr_node *next = sr_doc_find(doc, child->next_sibling);
		if (next) next->prev_sibling = child->prev_sibling;
	} else {
		p->last_child = child->prev_sibling;
	}
	if (p->child_count > 0) p->child_count--;
	child->parent_id = 0;
	child->prev_sibling = 0;
	child->next_sibling = 0;
}

int sr_doc_append_child(sr_doc *doc, uint32_t parent_id, uint32_t child_id) {
	sr_node *p = sr_doc_find(doc, parent_id);
	sr_node *c = sr_doc_find(doc, child_id);
	if (!p || !c || parent_id == child_id) return -1;
	if (c->parent_id) detach_child(doc, c);
	c->parent_id = p->id;
	c->prev_sibling = p->last_child;
	c->next_sibling = 0;
	if (p->last_child) {
		sr_node *last = sr_doc_find(doc, p->last_child);
		if (last) last->next_sibling = c->id;
	} else {
		p->first_child = c->id;
	}
	p->last_child = c->id;
	p->child_count++;
	doc->dirty = true;
	return 0;
}

int sr_doc_insert_before(sr_doc *doc, uint32_t parent_id, uint32_t child_id, uint32_t ref_id) {
	if (ref_id == 0) return sr_doc_append_child(doc, parent_id, child_id);
	sr_node *p = sr_doc_find(doc, parent_id);
	sr_node *c = sr_doc_find(doc, child_id);
	sr_node *r = sr_doc_find(doc, ref_id);
	if (!p || !c || !r || r->parent_id != p->id) return sr_doc_append_child(doc, parent_id, child_id);
	if (c->parent_id) detach_child(doc, c);
	c->parent_id = p->id;
	c->next_sibling = r->id;
	c->prev_sibling = r->prev_sibling;
	if (r->prev_sibling) {
		sr_node *prev = sr_doc_find(doc, r->prev_sibling);
		if (prev) prev->next_sibling = c->id;
	} else {
		p->first_child = c->id;
	}
	r->prev_sibling = c->id;
	p->child_count++;
	doc->dirty = true;
	return 0;
}

int sr_doc_remove_child(sr_doc *doc, uint32_t parent_id, uint32_t child_id) {
	sr_node *c = sr_doc_find(doc, child_id);
	if (!c || (parent_id != 0 && c->parent_id != parent_id)) return -1;
	detach_child(doc, c);
	doc->dirty = true;
	return 0;
}

int sr_doc_add_listener(sr_doc *doc, uint32_t id) {
	sr_node *n = sr_doc_find(doc, id);
	if (!n) return -1;
	n->has_listener = true;
	return 0;
}

int sr_doc_set_canvas_pixels(sr_doc *doc,
                             uint32_t id,
                             int width,
                             int height,
                             const uint8_t *rgba,
                             size_t len) {
	if (!doc || id == 0 || !rgba || width <= 0 || height <= 0) return -1;
	if (width > 16384 || height > 16384) return -1;
	size_t stride = (size_t)width * 4U;
	size_t need = stride * (size_t)height;
	if (len < need) return -1;

	/* Create a detached <canvas> node if the frame arrives before createElement. */
	sr_node *n = sr_doc_find(doc, id);
	if (!n) {
		n = sr_doc_create_element(doc, id, "canvas");
		if (!n) return -1;
	}

	if (!n->pixels || n->width != width || n->height != height) {
		uint8_t *copy = (uint8_t *)malloc(need);
		if (!copy) return -1;
		free(n->pixels);
		n->pixels = copy;
		n->width = width;
		n->height = height;
		n->stride = (int)stride;
	}
	memcpy(n->pixels, rgba, need);
	doc->dirty = true;
	return 0;
}

static void resolve_subtree(sr_doc *doc, uint32_t id, const sr_style *parent_style) {
	sr_node *n = sr_doc_find(doc, id);
	if (!n) return;
	if (n->kind == SR_NODE_ELEMENT) {
		sr_style_default(&n->style, n->tag, parent_style);
		if (doc->stylesheet) {
			sr_stylesheet_apply(doc->stylesheet, doc, n, &n->style, parent_style);
		}
		const char *inline_css = sr_doc_get_attr(doc, n->id, "style");
		if (inline_css && *inline_css) {
			sr_style_apply_inline(&n->style, inline_css, parent_style);
		}
		if (n->tag && strcmp(n->tag, "canvas") == 0) {
			if (n->style.width.unit == SR_LEN_AUTO) {
				if (n->width > 0) {
					n->style.width = sr_len_px((float)n->width);
				} else {
					const char *wa = sr_doc_get_attr(doc, n->id, "width");
					float wv = (wa && *wa) ? strtof(wa, NULL) : 300.0f;
					n->style.width = sr_len_px(wv > 0.0f ? wv : 300.0f);
				}
			}
			if (n->style.height.unit == SR_LEN_AUTO) {
				if (n->height > 0) {
					n->style.height = sr_len_px((float)n->height);
				} else {
					const char *ha = sr_doc_get_attr(doc, n->id, "height");
					float hv = (ha && *ha) ? strtof(ha, NULL) : 150.0f;
					n->style.height = sr_len_px(hv > 0.0f ? hv : 150.0f);
				}
			}
		}
	} else {
		sr_style_default(&n->style, NULL, parent_style);
	}
	n->style_dirty = false;
	for (uint32_t cid = n->first_child; cid != 0;) {
		sr_node *c = sr_doc_find(doc, cid);
		if (!c) break;
		uint32_t next = c->next_sibling;
		resolve_subtree(doc, cid, &n->style);
		cid = next;
	}
}

void sr_doc_resolve_styles(sr_doc *doc) {
	if (!doc) return;
	uint32_t start = doc->root_id ? doc->root_id : (doc->node_count > 0 ? doc->nodes[0].id : 0);
	if (start == 0) return;
	resolve_subtree(doc, start, NULL);
}

/* ---- HTML5-subset parser (raw text script/style, entities, meta charset, implicit close) ---- */
static bool is_void_tag(const char *tag) {
	static const char *const voids[] = {
		"area", "base", "br", "col", "embed", "hr", "img", "input",
		"link", "meta", "param", "source", "track", "wbr", NULL
	};
	for (int i = 0; voids[i]; i++) {
		if (strcmp(tag, voids[i]) == 0) return true;
	}
	return false;
}

static bool is_raw_text_tag(const char *tag) {
	return strcmp(tag, "script") == 0 || strcmp(tag, "style") == 0 || strcmp(tag, "title") == 0;
}

static bool is_block_closes_p(const char *tag) {
	static const char *const blocks[] = {
		"address", "article", "aside", "blockquote", "div", "dl", "fieldset",
		"figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5",
		"h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section",
		"table", "ul", NULL
	};
	for (int i = 0; blocks[i]; i++) {
		if (strcmp(tag, blocks[i]) == 0) return true;
	}
	return false;
}

static size_t encode_utf8(uint32_t cp, char *dst) {
	if (cp == 0 || cp > 0x10FFFF) return 0;
	if (cp < 0x80) {
		dst[0] = (char)cp;
		return 1;
	}
	if (cp < 0x800) {
		dst[0] = (char)(0xC0 | (cp >> 6));
		dst[1] = (char)(0x80 | (cp & 0x3F));
		return 2;
	}
	if (cp < 0x10000) {
		dst[0] = (char)(0xE0 | (cp >> 12));
		dst[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
		dst[2] = (char)(0x80 | (cp & 0x3F));
		return 3;
	}
	dst[0] = (char)(0xF0 | (cp >> 18));
	dst[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
	dst[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
	dst[3] = (char)(0x80 | (cp & 0x3F));
	return 4;
}

static size_t decode_entities(const char *src, size_t len, char *dst) {
	size_t o = 0;
	for (size_t i = 0; i < len; ) {
		if (src[i] == '&') {
			size_t j = i + 1;
			while (j < len && j - i < 16 && src[j] != ';' && src[j] != '&' &&
			       !isspace((unsigned char)src[j])) {
				j++;
			}
			if (j < len && src[j] == ';') {
				size_t elen = j - (i + 1);
				const char *e = src + i + 1;
				if (elen == 3 && strncmp(e, "amp", 3) == 0) { dst[o++] = '&'; i = j + 1; continue; }
				if (elen == 2 && strncmp(e, "lt", 2) == 0) { dst[o++] = '<'; i = j + 1; continue; }
				if (elen == 2 && strncmp(e, "gt", 2) == 0) { dst[o++] = '>'; i = j + 1; continue; }
				if (elen == 4 && strncmp(e, "quot", 4) == 0) { dst[o++] = '"'; i = j + 1; continue; }
				if (elen == 4 && strncmp(e, "apos", 4) == 0) { dst[o++] = '\''; i = j + 1; continue; }
				if (elen == 4 && strncmp(e, "nbsp", 4) == 0) { dst[o++] = ' '; i = j + 1; continue; }
				if (elen == 5 && strncmp(e, "ndash", 5) == 0) { dst[o++] = '-'; i = j + 1; continue; }
				if (elen == 5 && strncmp(e, "mdash", 5) == 0) { dst[o++] = '-'; i = j + 1; continue; }
				if (elen == 6 && strncmp(e, "hellip", 6) == 0) {
					dst[o++] = '.'; dst[o++] = '.'; dst[o++] = '.';
					i = j + 1; continue;
				}
				if (elen == 4 && strncmp(e, "copy", 4) == 0) { o += encode_utf8(0xA9, dst + o); i = j + 1; continue; }
				if (elen == 3 && strncmp(e, "reg", 3) == 0) { o += encode_utf8(0xAE, dst + o); i = j + 1; continue; }
				if (elen == 5 && strncmp(e, "trade", 5) == 0) { o += encode_utf8(0x2122, dst + o); i = j + 1; continue; }
				if (elen == 6 && strncmp(e, "middot", 6) == 0) { o += encode_utf8(0xB7, dst + o); i = j + 1; continue; }
				if (elen == 4 && strncmp(e, "bull", 4) == 0) { o += encode_utf8(0x2022, dst + o); i = j + 1; continue; }
				if (elen == 5 && strncmp(e, "laquo", 5) == 0) { o += encode_utf8(0xAB, dst + o); i = j + 1; continue; }
				if (elen == 5 && strncmp(e, "raquo", 5) == 0) { o += encode_utf8(0xBB, dst + o); i = j + 1; continue; }
				if (elen == 3 && strncmp(e, "#39", 3) == 0) { dst[o++] = '\''; i = j + 1; continue; }
				if (elen >= 2 && e[0] == '#') {
					long cp = (e[1] == 'x' || e[1] == 'X') ? strtol(e + 2, NULL, 16) : strtol(e + 1, NULL, 10);
					if (cp > 0 && cp <= 0x10FFFF) {
						o += encode_utf8((uint32_t)cp, dst + o);
						i = j + 1;
						continue;
					}
				}
			}
		}
		dst[o++] = src[i++];
	}
	return o;
}

static bool is_latin1_charset(const char *cs) {
	return cs && (strcasecmp(cs, "iso-8859-1") == 0 ||
	              strcasecmp(cs, "latin1") == 0 ||
	              strcasecmp(cs, "latin-1") == 0 ||
	              strcasecmp(cs, "windows-1252") == 0 ||
	              strcasecmp(cs, "cp1252") == 0);
}

static char *decode_text_bytes(const char *src, size_t len, const char *charset, size_t *out_len) {
	bool latin1 = is_latin1_charset(charset);
	size_t cap = len * 2 + 4;
	char *buf = (char *)malloc(cap);
	if (!buf) { *out_len = 0; return NULL; }
	if (!latin1) {
		size_t dl = decode_entities(src, len, buf);
		buf[dl] = '\0';
		*out_len = dl;
		return buf;
	}
	/* Transcode ISO-8859-1 bytes >= 0x80 to UTF-8 first, then decode entities */
	char *utf8 = (char *)malloc(len * 2 + 1);
	if (!utf8) { free(buf); *out_len = 0; return NULL; }
	size_t ulen = 0;
	for (size_t i = 0; i < len; i++) {
		unsigned char b = (unsigned char)src[i];
		if (b < 0x80) utf8[ulen++] = (char)b;
		else ulen += encode_utf8((uint32_t)b, utf8 + ulen);
	}
	size_t dl = decode_entities(utf8, ulen, buf);
	free(utf8);
	buf[dl] = '\0';
	*out_len = dl;
	return buf;
}

static void extract_meta_charset(sr_doc *doc, const sr_node *el) {
	const char *cs = sr_doc_get_attr(doc, el->id, "charset");
	if (cs && *cs) {
		snprintf(doc->charset, sizeof(doc->charset), "%s", cs);
		return;
	}
	const char *he = sr_doc_get_attr(doc, el->id, "http-equiv");
	const char *content = sr_doc_get_attr(doc, el->id, "content");
	if (he && content && strcasecmp(he, "content-type") == 0) {
		const char *p = strcasestr(content, "charset=");
		if (p) {
			p += 8;
			while (*p && (isspace((unsigned char)*p) || *p == '"' || *p == '\'')) p++;
			size_t k = 0;
			while (p[k] && k < sizeof(doc->charset) - 1 &&
			       !isspace((unsigned char)p[k]) && p[k] != ';' && p[k] != '"' && p[k] != '\'') {
				doc->charset[k] = p[k];
				k++;
			}
			doc->charset[k] = '\0';
		}
	}
}

/* Case-insensitive search for </tagname> inside raw text HTML elements. */
static size_t find_raw_close(const char *html, size_t start, size_t len, const char *tag) {
	size_t tlen = strlen(tag);
	for (size_t i = start; i + 2 + tlen < len; i++) {
		if (html[i] == '<' && html[i + 1] == '/' &&
		    strncasecmp(html + i + 2, tag, tlen) == 0) {
			char next = html[i + 2 + tlen];
			if (next == '>' || isspace((unsigned char)next) || next == '/') {
				return i;
			}
		}
	}
	return len;
}

int sr_doc_load_html(sr_doc *doc, const char *html, size_t len) {
	if (!doc || !html) return -1;
	sr_doc_clear(doc);

	sr_node *root = sr_doc_create_element(doc, 0, "html");
	doc->root_id = root->id;

	uint32_t stack[256];
	int sp = 0;
	stack[sp++] = root->id;

	size_t i = 0;
	while (i < len) {
		if (html[i] == '<') {
			/* Comment */
			if (i + 4 <= len && memcmp(html + i, "<!--", 4) == 0) {
				i += 4;
				while (i + 3 <= len && memcmp(html + i, "-->", 3) != 0) i++;
				i = (i + 3 <= len) ? i + 3 : len;
				continue;
			}
			/* Doctype or declaration */
			if (i + 2 <= len && html[i + 1] == '!') {
				while (i < len && html[i] != '>') i++;
				if (i < len) i++;
				continue;
			}
			/* Closing tag */
			if (i + 2 <= len && html[i + 1] == '/') {
				i += 2;
				size_t ts = i;
				while (i < len && html[i] != '>' && !isspace((unsigned char)html[i])) i++;
				char *tname = sr_strdup_lower(html + ts, i - ts);
				while (i < len && html[i] != '>') i++;
				if (i < len) i++;
				for (int k = sp - 1; k >= 1; k--) {
					sr_node *sn = sr_doc_find(doc, stack[k]);
					if (sn && sn->tag && strcmp(sn->tag, tname) == 0) {
						sp = k;
						break;
					}
				}
				free(tname);
				continue;
			}
			/* Opening tag */
			size_t lt_pos = i;
			i++;
			size_t ts = i;
			while (i < len && (isalnum((unsigned char)html[i]) || html[i] == '-' ||
			                   html[i] == '_' || html[i] == ':')) {
				i++;
			}
			if (i == ts) {
				/* Stray '<' in text; emit it as a text node and advance to avoid stalling. */
				sr_node *tn = sr_doc_create_text(doc, 0, html + lt_pos, 1);
				sr_doc_append_child(doc, stack[sp - 1], tn->id);
				continue;
			}
			char *tname = sr_strdup_lower(html + ts, i - ts);

			/* Implicit closing for common HTML5 tags */
			if (sp > 1) {
				sr_node *top = sr_doc_find(doc, stack[sp - 1]);
				if (top && top->tag) {
					if (strcmp(top->tag, "p") == 0 && is_block_closes_p(tname)) sp--;
					else if (strcmp(top->tag, "li") == 0 && strcmp(tname, "li") == 0) sp--;
					else if ((strcmp(top->tag, "td") == 0 || strcmp(top->tag, "th") == 0) &&
					         (strcmp(tname, "td") == 0 || strcmp(tname, "th") == 0 || strcmp(tname, "tr") == 0)) sp--;
					else if (strcmp(top->tag, "tr") == 0 && strcmp(tname, "tr") == 0) sp--;
					else if (strcmp(top->tag, "option") == 0 && strcmp(tname, "option") == 0) sp--;
				}
			}

			sr_node *el = NULL;
			if (strcmp(tname, "html") == 0) {
				el = sr_doc_find(doc, doc->root_id);
			} else {
				el = sr_doc_create_element(doc, 0, tname);
				sr_doc_append_child(doc, stack[sp - 1], el->id);
			}

			bool self_close = false;
			while (i < len) {
				while (i < len && isspace((unsigned char)html[i])) i++;
				if (i >= len) break;
				if (html[i] == '>') { i++; break; }
				if (html[i] == '/' && i + 1 < len && html[i + 1] == '>') {
					self_close = true;
					i += 2;
					break;
				}
				size_t as = i;
				while (i < len && html[i] != '=' && html[i] != '>' && !isspace((unsigned char)html[i])) i++;
				if (i == as) { i++; continue; }
				char *aname = sr_strdup_lower(html + as, i - as);
				while (i < len && isspace((unsigned char)html[i])) i++;
				char *aval = NULL;
				if (i < len && html[i] == '=') {
					i++;
					while (i < len && isspace((unsigned char)html[i])) i++;
					if (i < len && (html[i] == '"' || html[i] == '\'')) {
						char q = html[i++];
						size_t vs = i;
						while (i < len && html[i] != q) i++;
						size_t dl = 0;
						aval = decode_text_bytes(html + vs, i - vs, doc->charset, &dl);
						if (!aval) aval = sr_strndup_raw("", 0);
						if (i < len) i++;
					} else {
						size_t vs = i;
						while (i < len && !isspace((unsigned char)html[i]) && html[i] != '>') i++;
						size_t vlen = i - vs;
						size_t dl = 0;
						aval = decode_text_bytes(html + vs, vlen, doc->charset, &dl);
						if (!aval) aval = sr_strndup_raw("", 0);
					}
				} else {
					aval = sr_strndup_raw("", 0);
				}
				sr_doc_set_attr(doc, el->id, aname, aval);
				free(aname);
				free(aval);
			}

			if (strcmp(tname, "meta") == 0) {
				extract_meta_charset(doc, el);
			}
			if (strcmp(tname, "body") == 0) {
				doc->body_id = el->id;
			}

			/* Raw text mode for script, style, title */
			if (!self_close && is_raw_text_tag(tname)) {
				size_t raw_start = i;
				size_t raw_end = find_raw_close(html, i, len, tname);
				if (strcmp(tname, "style") == 0 && raw_end > raw_start) {
					sr_doc_add_stylesheet(doc, html + raw_start, raw_end - raw_start);
				}
				i = raw_end;
				if (i < len) {
					while (i < len && html[i] != '>') i++;
					if (i < len) i++;
				}
				free(tname);
				continue;
			}

			if (!self_close && !is_void_tag(tname) && strcmp(tname, "html") != 0 && sp < 256) {
				stack[sp++] = el->id;
			}
			free(tname);
		} else {
			size_t ts = i;
			while (i < len && html[i] != '<') i++;
			size_t raw_len = i - ts;
			size_t dl = 0;
			char *dec = decode_text_bytes(html + ts, raw_len, doc->charset, &dl);
			if (dec) {
				bool all_ws = true;
				for (size_t k = 0; k < dl; k++) {
					if (!isspace((unsigned char)dec[k])) { all_ws = false; break; }
				}
				if (!all_ws) {
					sr_node *tn = sr_doc_create_text(doc, 0, dec, dl);
					sr_doc_append_child(doc, stack[sp - 1], tn->id);
				}
				free(dec);
			}
		}
	}

	if (doc->body_id == 0) doc->body_id = doc->root_id;
	doc->dirty = true;
	return 0;
}
