#ifndef SR_LAYOUT_H
#define SR_LAYOUT_H

#include "sr_dom.h"
#include "sr_font.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct sr_layout_stats {
	double layout_ms;
	uint32_t boxes_laid_out;
	uint32_t lines_created;
	float content_height;
} sr_layout_stats;

int sr_layout_doc(sr_doc *doc,
                  sr_font_ctx *font,
                  float viewport_w,
                  float viewport_h,
                  sr_layout_stats *stats);

#ifdef __cplusplus
}
#endif

#endif /* SR_LAYOUT_H */
