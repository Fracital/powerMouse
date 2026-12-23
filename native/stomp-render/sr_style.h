#ifndef SR_STYLE_H
#define SR_STYLE_H

#include "sr_types.h"

#ifdef __cplusplus
extern "C" {
#endif

struct sr_doc;

typedef struct sr_stylesheet sr_stylesheet;

sr_stylesheet *sr_stylesheet_create(void);
void sr_stylesheet_destroy(sr_stylesheet *ss);
void sr_stylesheet_clear(sr_stylesheet *ss);
int sr_stylesheet_parse(sr_stylesheet *ss, const char *css, size_t len);
size_t sr_stylesheet_rule_count(const sr_stylesheet *ss);
void sr_stylesheet_apply(const sr_stylesheet *ss,
                         const struct sr_doc *doc,
                         sr_node *node,
                         sr_style *st,
                         const sr_style *parent);

void sr_style_default(sr_style *st, const char *tag, const sr_style *parent);
void sr_style_apply_inline(sr_style *st, const char *css, const sr_style *parent);
bool sr_parse_color(const char *s, sr_color *out);
sr_length sr_parse_length(const char *s, float font_size, float root_font_size);

#ifdef __cplusplus
}
#endif

#endif /* SR_STYLE_H */
