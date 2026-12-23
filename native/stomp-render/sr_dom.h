#ifndef SR_DOM_H
#define SR_DOM_H

#include "sr_types.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct sr_id_slot {
	uint32_t id;
	uint32_t index; /* index into nodes[]; UINT32_MAX = empty */
} sr_id_slot;

struct sr_stylesheet;

typedef struct sr_doc {
	sr_node *nodes;
	size_t node_count;
	size_t node_cap;

	sr_id_slot *id_map;
	size_t id_map_cap;

	uint32_t root_id;
	uint32_t body_id;
	uint32_t next_auto_id;

	size_t text_bytes;
	bool dirty;
	char charset[32];
	struct sr_stylesheet *stylesheet;

	/* Line runs populated by sr_layout_doc */
	sr_line_run *runs;
	size_t run_count;
	size_t run_cap;
} sr_doc;

sr_doc *sr_doc_create(void);
void sr_doc_destroy(sr_doc *doc);
void sr_doc_clear(sr_doc *doc);

sr_node *sr_doc_find(sr_doc *doc, uint32_t id);
const sr_node *sr_doc_find_const(const sr_doc *doc, uint32_t id);

sr_node *sr_doc_create_element(sr_doc *doc, uint32_t id, const char *tag);
sr_node *sr_doc_create_text(sr_doc *doc, uint32_t id, const char *text, size_t len);
int sr_doc_set_attr(sr_doc *doc, uint32_t id, const char *name, const char *value);
const char *sr_doc_get_attr(const sr_doc *doc, uint32_t id, const char *name);
int sr_doc_set_text(sr_doc *doc, uint32_t id, const char *text, size_t len);
int sr_doc_append_child(sr_doc *doc, uint32_t parent_id, uint32_t child_id);
int sr_doc_insert_before(sr_doc *doc, uint32_t parent_id, uint32_t child_id, uint32_t ref_id);
int sr_doc_remove_child(sr_doc *doc, uint32_t parent_id, uint32_t child_id);
int sr_doc_add_listener(sr_doc *doc, uint32_t id);
int sr_doc_set_canvas_pixels(sr_doc *doc,
                             uint32_t id,
                             int width,
                             int height,
                             const uint8_t *rgba,
                             size_t len);

/* HTML5-subset parser for initial document loading and demos. */
int sr_doc_load_html(sr_doc *doc, const char *html, size_t len);

/* Parse and append CSS rules to the document stylesheet. */
int sr_doc_add_stylesheet(sr_doc *doc, const char *css, size_t len);

/* Resolve styles for the entire tree (UA defaults + stylesheet rules + inline style). */
void sr_doc_resolve_styles(sr_doc *doc);

#ifdef __cplusplus
}
#endif

#endif /* SR_DOM_H */
