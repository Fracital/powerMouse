#include "sr_dom.h"
#include "sr_font.h"
#include "sr_layout.h"
#include "sr_paint.h"
#include "sr_style.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static double now_ms(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static char *read_file(const char *path, size_t *out_len) {
	FILE *fp = fopen(path, "rb");
	if (!fp) return NULL;
	fseek(fp, 0, SEEK_END);
	long sz = ftell(fp);
	fseek(fp, 0, SEEK_SET);
	if (sz < 0) { fclose(fp); return NULL; }
	char *buf = (char *)malloc((size_t)sz + 1);
	if (!buf) { fclose(fp); return NULL; }
	size_t rd = fread(buf, 1, (size_t)sz, fp);
	fclose(fp);
	buf[rd] = '\0';
	if (out_len) *out_len = rd;
	return buf;
}

int main(int argc, char **argv) {
	const char *html_path = NULL;
	const char *css_path = NULL;
	const char *out_path = "/tmp/sr-page.png";
	uint32_t width = 1024;
	uint32_t height = 768;
	float scroll_y = 0.0f;

	for (int i = 1; i < argc; i++) {
		if (strcmp(argv[i], "--html") == 0 && i + 1 < argc) html_path = argv[++i];
		else if (strcmp(argv[i], "--css") == 0 && i + 1 < argc) css_path = argv[++i];
		else if (strcmp(argv[i], "--out") == 0 && i + 1 < argc) out_path = argv[++i];
		else if (strcmp(argv[i], "--width") == 0 && i + 1 < argc) width = (uint32_t)atoi(argv[++i]);
		else if (strcmp(argv[i], "--height") == 0 && i + 1 < argc) height = (uint32_t)atoi(argv[++i]);
		else if (strcmp(argv[i], "--scroll") == 0 && i + 1 < argc) scroll_y = strtof(argv[++i], NULL);
		else if (!html_path) html_path = argv[i];
	}

	if (!html_path) {
		fprintf(stderr, "Usage: %s --html <file> [--css <file>] [--out <png>] [--width W] [--height H] [--scroll Y]\n", argv[0]);
		return 1;
	}

	size_t html_len = 0;
	char *html = read_file(html_path, &html_len);
	if (!html) {
		fprintf(stderr, "Failed to read HTML file: %s\n", html_path);
		return 1;
	}

	char *css = NULL;
	size_t css_len = 0;
	if (css_path) {
		css = read_file(css_path, &css_len);
		if (!css) {
			fprintf(stderr, "Failed to read CSS file: %s\n", css_path);
			free(html);
			return 1;
		}
	}

	sr_doc *doc = sr_doc_create();
	sr_font_ctx *font = sr_font_create();
	sr_fb *fb = sr_fb_create(width, height);
	if (!doc || !font || !fb) {
		fprintf(stderr, "Allocation failed\n");
		return 1;
	}

	double t0 = now_ms();
	sr_doc_load_html(doc, html, html_len);
	if (css && css_len > 0) {
		sr_doc_add_stylesheet(doc, css, css_len);
	}
	double parse_ms = now_ms() - t0;

	sr_layout_stats lstats = {0};
	sr_layout_doc(doc, font, (float)width, (float)height, &lstats);

	sr_paint_stats pstats = {0};
	sr_paint_doc(doc, font, fb, scroll_y, &pstats);

	double te0 = now_ms();
	uint8_t *png = NULL;
	size_t png_len = 0;
	if (sr_encode_png_region(fb->pixels, fb->stride, 0, 0, fb->width, fb->height, &png, &png_len) != 0) {
		fprintf(stderr, "PNG encode failed\n");
		return 1;
	}
	double encode_ms = now_ms() - te0;

	FILE *fp = fopen(out_path, "wb");
	if (!fp || fwrite(png, 1, png_len, fp) != png_len) {
		fprintf(stderr, "Failed to write %s\n", out_path);
		if (fp) fclose(fp);
		free(png);
		return 1;
	}
	fclose(fp);
	free(png);

	printf("{\"html\":\"%s\",\"htmlBytes\":%zu,\"cssBytes\":%zu,\"out\":\"%s\","
	       "\"width\":%u,\"height\":%u,\"charset\":\"%s\","
	       "\"nodes\":%zu,\"textBytes\":%zu,\"cssRules\":%zu,"
	       "\"boxesLaidOut\":%u,\"lines\":%u,\"contentHeight\":%.1f,"
	       "\"boxesPainted\":%u,\"glyphsBlitted\":%u,"
	       "\"parseMs\":%.3f,\"layoutMs\":%.3f,\"paintMs\":%.3f,\"encodeMs\":%.3f,"
	       "\"pngBytes\":%zu,\"freetype\":%s}\n",
	       html_path, html_len, css_len, out_path,
	       width, height, doc->charset,
	       doc->node_count, doc->text_bytes, sr_stylesheet_rule_count(doc->stylesheet),
	       lstats.boxes_laid_out, lstats.lines_created, lstats.content_height,
	       pstats.boxes_painted, pstats.glyphs_blitted,
	       parse_ms, lstats.layout_ms, pstats.paint_ms, encode_ms,
	       png_len, sr_font_is_freetype(font) ? "true" : "false");

	sr_fb_destroy(fb);
	sr_font_destroy(font);
	sr_doc_destroy(doc);
	free(css);
	free(html);
	return 0;
}
