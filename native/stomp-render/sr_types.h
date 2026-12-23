#ifndef SR_TYPES_H
#define SR_TYPES_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct sr_color {
	uint8_t r;
	uint8_t g;
	uint8_t b;
	uint8_t a;
} sr_color;

typedef struct sr_rect {
	float x;
	float y;
	float w;
	float h;
} sr_rect;

typedef struct sr_irect {
	int32_t x;
	int32_t y;
	int32_t w;
	int32_t h;
} sr_irect;

typedef struct sr_edges {
	float top;
	float right;
	float bottom;
	float left;
} sr_edges;

typedef enum sr_display {
	SR_DISPLAY_BLOCK = 0,
	SR_DISPLAY_INLINE,
	SR_DISPLAY_INLINE_BLOCK,
	SR_DISPLAY_FLEX,
	SR_DISPLAY_LIST_ITEM,
	SR_DISPLAY_NONE,
} sr_display;

typedef enum sr_position {
	SR_POS_STATIC = 0,
	SR_POS_RELATIVE,
	SR_POS_ABSOLUTE,
} sr_position;

typedef enum sr_flex_dir {
	SR_FLEX_ROW = 0,
	SR_FLEX_COLUMN,
} sr_flex_dir;

typedef enum sr_justify {
	SR_JUSTIFY_START = 0,
	SR_JUSTIFY_CENTER,
	SR_JUSTIFY_END,
	SR_JUSTIFY_SPACE_BETWEEN,
	SR_JUSTIFY_SPACE_AROUND,
} sr_justify;

typedef enum sr_align {
	SR_ALIGN_STRETCH = 0,
	SR_ALIGN_START,
	SR_ALIGN_CENTER,
	SR_ALIGN_END,
} sr_align;

typedef enum sr_text_align {
	SR_TEXT_LEFT = 0,
	SR_TEXT_CENTER,
	SR_TEXT_RIGHT,
} sr_text_align;

typedef enum sr_overflow {
	SR_OVERFLOW_VISIBLE = 0,
	SR_OVERFLOW_HIDDEN,
} sr_overflow;

typedef enum sr_length_unit {
	SR_LEN_AUTO = 0,
	SR_LEN_PX,
	SR_LEN_PCT,
} sr_length_unit;

typedef struct sr_length {
	float value;
	sr_length_unit unit;
} sr_length;

typedef struct sr_style {
	sr_display display;
	sr_position position;
	sr_overflow overflow;

	sr_edges margin;
	sr_edges padding;
	sr_edges border_width;
	sr_color border_color[4]; /* top, right, bottom, left */
	float border_radius;

	sr_color background;
	sr_color color;

	sr_length width;
	sr_length height;
	sr_length min_width;
	sr_length max_width;
	sr_length top;
	sr_length right;
	sr_length bottom;
	sr_length left;

	int32_t z_index;
	bool has_z_index;

	sr_flex_dir flex_dir;
	sr_justify justify_content;
	sr_align align_items;
	float flex_grow;
	float flex_shrink;
	sr_length flex_basis;
	float gap;

	float font_size;
	int font_weight; /* 400 regular, 700 bold */
	float line_height; /* multiplier or resolved px when line_height_px=true */
	bool line_height_px;
	bool monospace;
	sr_text_align text_align;
} sr_style;

typedef enum sr_node_kind {
	SR_NODE_ELEMENT = 0,
	SR_NODE_TEXT,
} sr_node_kind;

typedef struct sr_attr {
	char *name;
	char *value;
} sr_attr;

typedef struct sr_line_run {
	uint32_t node_id;
	uint32_t text_offset;
	uint32_t text_len;
	float x;
	float y;
	float w;
	float h;
	float baseline;
} sr_line_run;

typedef struct sr_box {
	float x; /* border-box x in document coords */
	float y; /* border-box y in document coords */
	float w; /* border-box width */
	float h; /* border-box height */
	float content_x;
	float content_y;
	float content_w;
	float content_h;
	bool laid_out;
} sr_box;

typedef struct sr_node {
	uint32_t id;
	sr_node_kind kind;
	char *tag; /* lowercased tag name for element, NULL for text */
	char *text; /* UTF-8 text for text nodes */
	size_t text_len;

	sr_attr *attrs;
	size_t attr_count;
	size_t attr_cap;

	uint32_t parent_id; /* 0 = none */
	uint32_t first_child;
	uint32_t last_child;
	uint32_t prev_sibling;
	uint32_t next_sibling;
	uint32_t child_count;

	bool has_listener;
	bool style_dirty;
	sr_style style;
	sr_box box;

	/* For inline/text runs laid out inside this node */
	uint32_t run_start;
	uint32_t run_count;

	/* Per-node RGBA8 pixel buffer for <canvas> elements */
	uint8_t *pixels;
	int width;
	int height;
	int stride;
} sr_node;

static inline sr_color sr_rgba(uint8_t r, uint8_t g, uint8_t b, uint8_t a) {
	sr_color c = {r, g, b, a};
	return c;
}

static inline sr_length sr_len_auto(void) {
	sr_length l = {0.0f, SR_LEN_AUTO};
	return l;
}

static inline sr_length sr_len_px(float v) {
	sr_length l = {v, SR_LEN_PX};
	return l;
}

#ifdef __cplusplus
}
#endif

#endif /* SR_TYPES_H */
