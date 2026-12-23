#include "sr_dom.h"
#include "sr_font.h"
#include "sr_layout.h"
#include "sr_paint.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static const char *DEMO_HTML =
	"<html><body style=\"background:#f1f5f9; padding:18px; color:#0f172a; font-size:15px;\">"
	"  <div style=\"position:relative; background:#ffffff; border:1px solid #cbd5e1; border-radius:10px; padding:20px;\">"
	"    <div style=\"position:absolute; top:18px; right:20px; z-index:10; background:#2563eb; color:#ffffff; padding:6px 12px; border-radius:6px; font-size:12px; font-weight:700;\">"
	"      SERVER-SIDE RGBA8"
	"    </div>"
	"    <h1 style=\"margin:0 0 6px 0; color:#0f172a; font-size:30px;\">STomp Server-Side Renderer</h1>"
	"    <p style=\"margin:0 0 16px 0; color:#475569; font-size:15px;\">"
	"      Assembled DOM, laid out in C11, rasterized directly to RGBA8 pixels on the server with zero browser process."
	"    </p>"
	"    <hr style=\"background:#e2e8f0; margin:12px 0 18px 0;\" />"
	"    <div style=\"display:flex; flex-direction:row; gap:16px; justify-content:space-between; align-items:stretch; margin-bottom:18px;\">"
	"      <div style=\"flex-grow:1; background:#eff6ff; border:2px solid #3b82f6; border-radius:8px; padding:14px;\">"
	"        <h3 style=\"margin:0 0 6px 0; color:#1d4ed8;\">Layout Engine</h3>"
	"        <p style=\"margin:0; font-size:13px; color:#1e3a8a;\">"
	"          Box model, block/inline flow, flex row and column with grow, basis, gap, justify, align, and absolute positioning."
	"        </p>"
	"      </div>"
	"      <div style=\"flex-grow:1; background:#f0fdf4; border:2px solid #22c55e; border-radius:8px; padding:14px;\">"
	"        <h3 style=\"margin:0 0 6px 0; color:#15803d;\">Software Rasterizer</h3>"
	"        <p style=\"margin:0; font-size:13px; color:#14532d;\">"
	"          Solid fills, per-side borders, SDF rounded corners, clipping stack, z-index ordering, and glyph alpha blitting."
	"        </p>"
	"      </div>"
	"      <div style=\"flex-grow:1; background:#fefce8; border:2px solid #eab308; border-radius:8px; padding:14px;\">"
	"        <h3 style=\"margin:0 0 6px 0; color:#a16207;\">Wire Protocol</h3>"
	"        <p style=\"margin:0; font-size:13px; color:#713f12;\">"
	"          Emits PAINT_FRAME over SW v1 WIRE_OP_CUSTOM (0x7f) with dirty rects and zlib or PNG compressed pixel payloads."
	"        </p>"
	"      </div>"
	"    </div>"
	"    <div style=\"background:#f8fafc; border:1px solid #cbd5e1; border-left:4px solid #6366f1; padding:14px 16px; border-radius:6px; margin-bottom:16px;\">"
	"      <h2 style=\"margin:0 0 8px 0; font-size:19px; color:#312e81;\">Implemented Primitives</h2>"
	"      <ul style=\"margin:0; color:#334155;\">"
	"        <li>Block, inline, inline-block, list-item, and <code>display: none</code></li>"
	"        <li>Flexbox row and column with <code>flex-grow</code>, <code>flex-basis</code>, <code>gap</code>, <code>justify-content</code>, <code>align-items</code></li>"
	"        <li><code>position: absolute</code> with top/left/right/bottom and <code>z-index</code> stacking order</li>"
	"        <li>Whitespace line breaking, font-size, font-weight, line-height, and text-align</li>"
	"      </ul>"
	"    </div>"
	"    <div style=\"display:flex; flex-direction:row; gap:16px; margin-bottom:14px;\">"
	"      <div style=\"flex-grow:2; background:#ffffff; border:1px solid #e2e8f0; border-radius:6px; padding:12px;\">"
	"        <h3 style=\"margin:0 0 6px 0;\">Ordered Steps</h3>"
	"        <ol style=\"margin:0; color:#475569; font-size:14px;\">"
	"          <li>Remote worker applies VDOM mutations to <code>sr_doc</code></li>"
	"          <li><code>sr_layout_doc</code> resolves box coordinates and text runs</li>"
	"          <li><code>sr_paint_doc</code> blits RGBA8 pixels and tracks dirty rects</li>"
	"        </ol>"
	"      </div>"
	"      <div style=\"flex-grow:1; background:#0f172a; color:#e2e8f0; border-radius:6px; padding:12px;\">"
	"        <p style=\"margin:0 0 4px 0; font-weight:700; color:#38bdf8;\">Frame Surface</p>"
	"        <p style=\"margin:0; font-size:12px; color:#cbd5e1;\">960x640 RGBA8 (stride 3840 bytes). Output verified by real zlib PNG writer.</p>"
	"      </div>"
	"    </div>"
	"    <p style=\"margin:8px 0 0 0; text-align:center; font-size:12px; color:#64748b;\">"
	"      STomp native/stomp-render demo page | pure C11 | zero GPU | zero browser"
	"    </p>"
	"  </div>"
	"</body></html>";

static void run_stress_bench(sr_font_ctx *font) {
	sr_doc *doc = sr_doc_create();
	sr_node *html = sr_doc_create_element(doc, 0, "html");
	sr_node *body = sr_doc_create_element(doc, 0, "body");
	sr_doc_set_attr(doc, body->id, "style", "padding:16px; background:#ffffff;");
	sr_doc_append_child(doc, html->id, body->id);

	const char *sample = "STomp server-side layout and software rasterizer stress paragraph with real text wrapping and glyph advance measurement across thousands of DOM nodes. ";
	size_t slen = strlen(sample);
	for (int i = 0; i < 1000; i++) {
		sr_node *card = sr_doc_create_element(doc, 0, "div");
		sr_doc_set_attr(doc, card->id, "style",
		                (i % 2 == 0)
		                    ? "border:1px solid #cbd5e1; padding:8px; margin-bottom:6px; background:#f8fafc;"
		                    : "border:1px solid #cbd5e1; padding:8px; margin-bottom:6px; background:#ffffff;");
		sr_node *h = sr_doc_create_element(doc, 0, "h4");
		sr_node *ht = sr_doc_create_text(doc, 0, "Section Item Header", 19);
		sr_node *p = sr_doc_create_element(doc, 0, "p");
		sr_node *pt = sr_doc_create_text(doc, 0, sample, slen);
		sr_doc_append_child(doc, h->id, ht->id);
		sr_doc_append_child(doc, p->id, pt->id);
		sr_doc_append_child(doc, card->id, h->id);
		sr_doc_append_child(doc, card->id, p->id);
		sr_doc_append_child(doc, body->id, card->id);
	}

	sr_fb *fb = sr_fb_create(960, 640);
	sr_layout_stats ls = {0};
	sr_paint_stats ps = {0};
	sr_layout_doc(doc, font, 960.0f, 640.0f, &ls);
	sr_paint_doc(doc, font, fb, 0.0f, &ps);

	printf("[stress] nodes=%zu text_bytes=%zu layout_ms=%.3f paint_ms=%.3f total_ms=%.3f content_h=%.0f\n",
	       doc->node_count, doc->text_bytes, ls.layout_ms, ps.paint_ms, ls.layout_ms + ps.paint_ms, ls.content_height);

	sr_fb_destroy(fb);
	sr_doc_destroy(doc);
}

int main(int argc, char **argv) {
	const char *out_path = (argc > 1) ? argv[1] : "/tmp/stomp-render-demo.png";
	uint32_t width = 960;
	uint32_t height = 640;

	sr_font_ctx *font = sr_font_create();
	sr_doc *doc = sr_doc_create();
	sr_doc_load_html(doc, DEMO_HTML, strlen(DEMO_HTML));

	sr_fb *fb = sr_fb_create(width, height);
	sr_layout_stats ls = {0};
	sr_paint_stats ps = {0};
	sr_layout_doc(doc, font, (float)width, (float)height, &ls);
	sr_paint_doc(doc, font, fb, 0.0f, &ps);

	if (sr_fb_write_png(fb, out_path) != 0) {
		fprintf(stderr, "Failed to write PNG to %s\n", out_path);
		return 1;
	}

	printf("[demo] font=%s out=%s dims=%ux%u nodes=%zu text_bytes=%zu layout_ms=%.3f paint_ms=%.3f total_ms=%.3f boxes=%u glyphs=%u lines=%u\n",
	       sr_font_is_freetype(font) ? "freetype-dejavu" : "builtin-5x7",
	       out_path, width, height, doc->node_count, doc->text_bytes,
	       ls.layout_ms, ps.paint_ms, ls.layout_ms + ps.paint_ms,
	       ps.boxes_painted, ps.glyphs_blitted, ls.lines_created);

	run_stress_bench(font);

	sr_fb_destroy(fb);
	sr_doc_destroy(doc);
	sr_font_destroy(font);
	return 0;
}
