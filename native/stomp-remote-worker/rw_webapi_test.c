#include "rw_webapi.h"

#include <arpa/inet.h>
#include <dlfcn.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "/home/dev/src/holyWisp/include/holywisp/app.h"

#define CHECK(cond, msg)                                                       \
	do {                                                                       \
		if (!(cond)) {                                                         \
			fprintf(stderr, "FAIL: %s (%s:%d)\n", (msg), __FILE__, __LINE__); \
			return 1;                                                          \
		}                                                                      \
	} while (0)

static int test_btoa_atob(void) {
	char *out = NULL;
	size_t olen = 0;

	/* Empty */
	CHECK(rw_webapi_btoa("", 0, &out, &olen) == 0 && olen == 0 && strcmp(out, "") == 0, "btoa empty");
	free(out);
	CHECK(rw_webapi_atob("", 0, &out, &olen) == 0 && olen == 0 && strcmp(out, "") == 0, "atob empty");
	free(out);

	/* ASCII + padding */
	CHECK(rw_webapi_btoa("f", 1, &out, &olen) == 0 && strcmp(out, "Zg==") == 0, "btoa f");
	free(out);
	CHECK(rw_webapi_btoa("fo", 2, &out, &olen) == 0 && strcmp(out, "Zm8=") == 0, "btoa fo");
	free(out);
	CHECK(rw_webapi_btoa("foo", 3, &out, &olen) == 0 && strcmp(out, "Zm9v") == 0, "btoa foo");
	free(out);
	CHECK(rw_webapi_btoa("foobar", 6, &out, &olen) == 0 && strcmp(out, "Zm9vYmFy") == 0, "btoa foobar");
	free(out);

	/* Latin-1 U+00E9 (UTF-8: C3 A9) */
	CHECK(rw_webapi_btoa("\xC3\xA9", 2, &out, &olen) == 0 && strcmp(out, "6Q==") == 0, "btoa latin1 e-acute");
	free(out);
	CHECK(rw_webapi_atob("6Q==", 4, &out, &olen) == 0 && olen == 2 &&
	          memcmp(out, "\xC3\xA9", 2) == 0,
	      "atob latin1 e-acute");
	free(out);

	/* Reject > U+00FF (U+0100 = C4 80) */
	CHECK(rw_webapi_btoa("\xC4\x80", 2, &out, &olen) == -1, "btoa rejects > 0xFF");

	/* Whitespace stripping & unpadded atob */
	CHECK(rw_webapi_atob(" Zm 9v\nYm\tFy ", 12, &out, &olen) == 0 && strcmp(out, "foobar") == 0,
	      "atob strips whitespace");
	free(out);
	CHECK(rw_webapi_atob("Zg", 2, &out, &olen) == 0 && strcmp(out, "f") == 0, "atob unpadded 2");
	free(out);
	CHECK(rw_webapi_atob("Zm8", 3, &out, &olen) == 0 && strcmp(out, "fo") == 0, "atob unpadded 3");
	free(out);

	/* Invalid base64 */
	CHECK(rw_webapi_atob("abcde", 5, &out, &olen) == -1, "atob rejects len%4==1");
	CHECK(rw_webapi_atob("Z$==", 4, &out, &olen) == -1, "atob rejects invalid char");

	printf("[PASS] rw_webapi_{btoa,atob}\n");
	return 0;
}

static int test_text_codec(void) {
	uint8_t *eb = NULL;
	size_t elen = 0;
	char *ds = NULL;
	size_t dlen = 0;

	/* ASCII + multibyte UTF-8 */
	const char *sample = "hi \xE2\x9C\x93 \xF0\x9F\x98\x80";
	size_t slen = strlen(sample);
	CHECK(rw_webapi_text_encode(sample, slen, &eb, &elen) == 0 &&
	          elen == slen && memcmp(eb, sample, slen) == 0,
	      "text_encode valid utf8");
	CHECK(rw_webapi_text_decode(eb, elen, 0, &ds, &dlen) == 0 &&
	          dlen == slen && memcmp(ds, sample, slen) == 0,
	      "text_decode valid utf8");
	free(eb);
	free(ds);

	/* BOM handling */
	const uint8_t with_bom[] = {0xEF, 0xBB, 0xBF, 'o', 'k'};
	CHECK(rw_webapi_text_decode(with_bom, sizeof(with_bom), 0, &ds, &dlen) == 0 &&
	          dlen == 2 && strcmp(ds, "ok") == 0,
	      "text_decode strips BOM when ignoreBOM=0");
	free(ds);
	CHECK(rw_webapi_text_decode(with_bom, sizeof(with_bom), 1, &ds, &dlen) == 0 &&
	          dlen == 5 && memcmp(ds, with_bom, 5) == 0,
	      "text_decode keeps BOM when ignoreBOM=1");
	free(ds);

	/* Invalid UTF-8: replacement vs fatal */
	const uint8_t bad[] = {'a', 0xFF, 'b'};
	CHECK(rw_webapi_text_decode(bad, sizeof(bad), 0, &ds, &dlen) == 0 &&
	          dlen == 5 && memcmp(ds, "a\xEF\xBF\xBD" "b", 5) == 0,
	      "text_decode replaces invalid byte with U+FFFD");
	free(ds);
	CHECK(rw_webapi_text_decode(bad, sizeof(bad), 2, &ds, &dlen) == -1,
	      "text_decode fatal rejects invalid byte");

	printf("[PASS] rw_webapi_{text_encode,text_decode}\n");
	return 0;
}

static int test_native_compartment_lower(const char *src,
                                         size_t src_len,
                                         const char *url,
                                         char **out_js,
                                         size_t *out_len) {
	(void)url;
	if (!out_js || !out_len) return -1;
	*out_js = NULL;
	*out_len = 0;
	uint8_t *rptr = NULL;
	size_t rlen = 0;
	int32_t rc = rw_lower_compartment_script_c((const uint8_t *)src, src_len, 0, &rptr, &rlen);
	if (rc != 0) {
		if (rptr) rw_lower_free_buf(rptr, rlen);
		return -1;
	}
	char *copy = (char *)malloc(rlen + 1);
	if (!copy) {
		if (rptr) rw_lower_free_buf(rptr, rlen);
		return -1;
	}
	if (rlen > 0 && rptr) memcpy(copy, rptr, rlen);
	copy[rlen] = '\0';
	if (rptr) rw_lower_free_buf(rptr, rlen);
	*out_js = copy;
	*out_len = rlen;
	return 0;
}

static int test_css_and_lowerer(void) {
	char jbuf[128];
	const char *css = "body { color: #fff; } .box > p { margin: 4px; }";
	int n = rw_webapi_css_parse_stats(css, strlen(css), jbuf, sizeof(jbuf));
	CHECK(n > 0 && strstr(jbuf, "\"rules\":2") != NULL, "css_parse_stats rules==2");
	CHECK(rw_webapi_css_parse_stats("", 0, jbuf, sizeof(jbuf)) > 0 &&
	          strstr(jbuf, "\"rules\":0") != NULL,
	      "css_parse_stats empty rules==0");

	char *lowered = NULL;
	size_t llen = 0;
	CHECK(rw_webapi_compartment_lower("const x = 1;", 12, "test.js", &lowered, &llen) == -1,
	      "compartment_lower returns -1 when unregistered");

	/* Register real Rust lowerer and verify actual OXC lowering */
	rw_webapi_set_compartment_lowerer(test_native_compartment_lower);
	const char *src = "const x = 1; console.log(x);";
	CHECK(rw_webapi_compartment_lower(src, strlen(src), "test.js", &lowered, &llen) == 0,
	      "compartment_lower succeeds when registered");
	CHECK(lowered != NULL && llen > 0, "compartment_lower produced non-empty output");
	CHECK(strstr(lowered, "__vdom_env__") != NULL || strstr(lowered, "__vdom_lex__") != NULL,
	      "compartment_lower output contains real lowered globals");
	CHECK(strcmp(lowered, src) != 0, "compartment_lower actually transformed source");
	free(lowered);
	lowered = NULL;
	llen = 0;

	/* Verify bailout returns -1 without crashing or returning stub output */
	const char *bail = "with (obj) { x = 1; }";
	CHECK(rw_webapi_compartment_lower(bail, strlen(bail), "bail.js", &lowered, &llen) == -1 &&
	          lowered == NULL,
	      "compartment_lower bails out on with statement");

	printf("[PASS] rw_webapi_css_parse_stats (%s) & rw_webapi_compartment_lower (real OXC)\n", jbuf);
	return 0;
}

static void append_u32_le(uint8_t **buf, size_t *len, size_t *cap, uint32_t v) {
	if (*len + 4 > *cap) {
		size_t ncap = *cap ? *cap * 2 : 256;
		while (ncap < *len + 4) ncap *= 2;
		*buf = (uint8_t *)realloc(*buf, ncap);
		*cap = ncap;
	}
	(*buf)[(*len)++] = (uint8_t)(v & 0xFF);
	(*buf)[(*len)++] = (uint8_t)((v >> 8) & 0xFF);
	(*buf)[(*len)++] = (uint8_t)((v >> 16) & 0xFF);
	(*buf)[(*len)++] = (uint8_t)((v >> 24) & 0xFF);
}

static void append_str_le(uint8_t **buf, size_t *len, size_t *cap, const char *s) {
	uint32_t slen = (uint32_t)strlen(s);
	append_u32_le(buf, len, cap, slen);
	if (*len + slen > *cap) {
		size_t ncap = *cap ? *cap * 2 : 256;
		while (ncap < *len + slen) ncap *= 2;
		*buf = (uint8_t *)realloc(*buf, ncap);
		*cap = ncap;
	}
	if (slen > 0) memcpy(*buf + *len, s, slen);
	*len += slen;
}

static uint32_t read_u32_le(const uint8_t *p) {
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int test_vdom_core_native(void) {
	/* HTML5 tokenization */
	const char *html = "<!DOCTYPE html><div id=\"app\"><span>hi</span><script>if(a<b){}</script></div>";
	uint8_t *tok = NULL;
	size_t tok_len = 0;
	CHECK(rw_vdom_tokenize_html_c((const uint8_t *)html, strlen(html), &tok, &tok_len) == 0,
	      "rw_vdom_tokenize_html_c rc==0");
	CHECK(tok != NULL && tok_len > 4, "tokenize_html produced non-empty buffer");
	uint32_t tok_count = read_u32_le(tok);
	CHECK(tok_count >= 6, "tokenize_html token count >= 6");
	rw_native_free_buf(tok, tok_len);

	/* LZ4 compress / decompress round-trip */
	const char *unit = "{\"op\":\"SET_ATTR\",\"id\":42,\"v\":\"https://example.com/a/b/c\"}";
	size_t ulen = strlen(unit);
	size_t raw_len = ulen * 40;
	uint8_t *raw = (uint8_t *)malloc(raw_len);
	CHECK(raw != NULL, "malloc raw lz4 sample");
	for (size_t i = 0; i < 40; i++) memcpy(raw + i * ulen, unit, ulen);

	uint8_t *comp = NULL;
	size_t comp_len = 0;
	CHECK(rw_vdom_lz4_compress_c(raw, raw_len, &comp, &comp_len) == 0 && comp != NULL && comp_len > 0,
	      "rw_vdom_lz4_compress_c rc==0");
	CHECK(comp_len < raw_len, "lz4 compressed repetitive input");

	uint8_t *dec = NULL;
	size_t dec_len = 0;
	CHECK(rw_vdom_lz4_decompress_c(comp, comp_len, raw_len, &dec, &dec_len) == 0,
	      "rw_vdom_lz4_decompress_c rc==0");
	CHECK(dec_len == raw_len && memcmp(dec, raw, raw_len) == 0,
	      "lz4 round-trip matches original");
	rw_native_free_buf(dec, dec_len);

	/* Overflow rejection */
	CHECK(rw_vdom_lz4_decompress_c(comp, comp_len, 16, &dec, &dec_len) != 0,
	      "lz4 rejects output exceeding max_out");
	rw_native_free_buf(comp, comp_len);
	free(raw);

	printf("[PASS] rw_vdom_{tokenize_html,lz4_compress,lz4_decompress}_c (tokens=%u, %zu -> %zu bytes)\n",
	       tok_count, raw_len, comp_len);
	return 0;
}

static int test_scoped_css_native(void) {
	uint8_t *req = NULL;
	size_t rlen = 0, rcap = 0;
	append_u32_le(&req, &rlen, &rcap, 4 /* scope_rem_units */);
	append_str_le(&req, &rlen, &rcap, "vdom-nat");
	append_str_le(&req, &rlen, &rcap, "vdom-html");
	append_str_le(&req, &rlen, &rcap, "vdom-body");
	append_u32_le(&req, &rlen, &rcap, 0); /* keyframes count */
	append_u32_le(&req, &rlen, &rcap, 0); /* fonts count */
	append_str_le(&req, &rlen, &rcap,
	              "body { margin: 0; } .title { font-size: 2rem; } @keyframes spin { from { opacity: 0; } to { opacity: 1; } }");

	uint8_t *out = NULL;
	size_t olen = 0;
	CHECK(rw_scoped_css_scope_c(req, rlen, &out, &olen) == 0 && out != NULL && olen > 8,
	      "rw_scoped_css_scope_c rc==0");
	free(req);

	uint32_t css_len = read_u32_le(out + 4);
	CHECK(8 + css_len <= olen, "scoped_css output length valid");
	char *css = (char *)malloc(css_len + 1);
	CHECK(css != NULL, "malloc scoped css copy");
	memcpy(css, out + 8, css_len);
	css[css_len] = '\0';
	CHECK(strstr(css, "div:where(.vdom-body)") != NULL, "scoped body selector");
	CHECK(strstr(css, "var(--vdom-rem, 16px)") != NULL, "scoped rem unit");
	CHECK(strstr(css, "@keyframes vdom-nat-spin") != NULL, "scoped keyframes name");
	free(css);
	rw_native_free_buf(out, olen);

	/* @media evaluation */
	const char *q1 = "(min-width: 600px) and (prefers-color-scheme: dark)";
	CHECK(rw_scoped_css_eval_media_c((const uint8_t *)q1, strlen(q1),
	                                 800.0, 600.0, 2.0, 1, 0, 0, 0) == 1,
	      "eval_media matches dark >= 600px");
	CHECK(rw_scoped_css_eval_media_c((const uint8_t *)q1, strlen(q1),
	                                 400.0, 600.0, 2.0, 1, 0, 0, 0) == 0,
	      "eval_media rejects width 400px");
	const char *q2 = "(pointer: coarse) and (hover: none)";
	CHECK(rw_scoped_css_eval_media_c((const uint8_t *)q2, strlen(q2),
	                                 390.0, 844.0, 3.0, 0, 0, 1, 1) == 1,
	      "eval_media matches coarse+hover:none");

	printf("[PASS] rw_scoped_css_{scope,eval_media}_c\n");
	return 0;
}

static int test_uri_and_url_c11(void) {
	char *enc = NULL, *dec = NULL;
	size_t elen = 0, dlen = 0;

	/* encodeURIComponent / decodeURIComponent */
	const char *s1 = "a b/c?d=1&e=hello!~*'()";
	CHECK(rw_webapi_uri_encode(s1, strlen(s1), 1, &enc, &elen) == 0 &&
	          strcmp(enc, "a%20b%2Fc%3Fd%3D1%26e%3Dhello!~*'()") == 0,
	      "uri_encode component");
	CHECK(rw_webapi_uri_decode(enc, elen, 1, &dec, &dlen) == 0 && strcmp(dec, s1) == 0,
	      "uri_decode component round-trip");
	free(enc);
	free(dec);

	/* encodeURI / decodeURI preserves reserved chars */
	const char *s2 = "https://example.com/a b?x=1&y=2#top";
	CHECK(rw_webapi_uri_encode(s2, strlen(s2), 0, &enc, &elen) == 0 &&
	          strcmp(enc, "https://example.com/a%20b?x=1&y=2#top") == 0,
	      "uri_encode full URI");
	free(enc);
	const char *s3 = "https://example.com/a%20b%2Fc%3Fd=1";
	CHECK(rw_webapi_uri_decode(s3, strlen(s3), 0, &dec, &dlen) == 0 &&
	          strcmp(dec, "https://example.com/a b%2Fc%3Fd=1") == 0,
	      "uri_decode full URI keeps reserved %2F/%3F");
	free(dec);

	/* Malformed escape rejected */
	CHECK(rw_webapi_uri_decode("bad%ZZ", 6, 1, &dec, &dlen) == -1, "uri_decode rejects bad hex");
	CHECK(rw_webapi_uri_decode("bad%2", 5, 1, &dec, &dlen) == -1, "uri_decode rejects truncated %");

	/* WHATWG URL parser & relative resolution */
	char *uj = NULL;
	size_t ujlen = 0;
	const char *u1 = "https://user:pass@EXAMPLE.COM:443/a/./b/../c?k=v#h";
	CHECK(rw_webapi_url_parse(u1, strlen(u1), NULL, 0, &uj, &ujlen) == 0 && uj != NULL,
	      "url_parse absolute");
	CHECK(strstr(uj, "\"origin\":\"https://example.com\"") != NULL, "url origin default port stripped");
	CHECK(strstr(uj, "\"pathname\":\"/a/c\"") != NULL, "url pathname normalized");
	CHECK(strstr(uj, "\"username\":\"user\"") != NULL && strstr(uj, "\"password\":\"pass\"") != NULL,
	      "url userinfo parsed");
	CHECK(strstr(uj, "\"search\":\"?k=v\"") != NULL && strstr(uj, "\"hash\":\"#h\"") != NULL,
	      "url search & hash parsed");
	free(uj);

	CHECK(rw_webapi_url_parse("../api/v1?x=1", 13,
	                          "https://example.com:8443/app/page.html", 38,
	                          &uj, &ujlen) == 0 && uj != NULL,
	      "url_parse relative");
	CHECK(strstr(uj, "\"href\":\"https://example.com:8443/api/v1?x=1\"") != NULL,
	      "url relative href resolved");
	free(uj);

	CHECK(rw_webapi_url_parse("//cdn.example.com/lib.js", 24,
	                          "https://example.com/index.html", 30,
	                          &uj, &ujlen) == 0 && uj != NULL,
	      "url_parse protocol-relative");
	CHECK(strstr(uj, "\"href\":\"https://cdn.example.com/lib.js\"") != NULL,
	      "url protocol-relative href resolved");
	free(uj);

	CHECK(rw_webapi_url_parse("http://[::1]:8080/ok", 20, NULL, 0, &uj, &ujlen) == 0 &&
	          strstr(uj, "\"hostname\":\"[::1]\"") != NULL && strstr(uj, "\"port\":\"8080\"") != NULL,
	      "url_parse IPv6");
	free(uj);

	CHECK(rw_webapi_url_parse("not a url", 9, NULL, 0, &uj, &ujlen) == -1,
	      "url_parse rejects invalid relative without base");

	printf("[PASS] rw_webapi_{uri_encode,uri_decode,url_parse}\n");
	return 0;
}

static int test_codec_native(void) {
	const char *input = "https://example.com/";
	size_t in_len = strlen(input);
	uint8_t *sealed = NULL;
	size_t sealed_len = 0;
	CHECK(rw_codec_seal_c((const uint8_t *)input, in_len, 0,
	                      0x01234567u, 0x89ABCDEFu, &sealed, &sealed_len) == 0,
	      "rw_codec_seal_c rc==0");
	CHECK(sealed != NULL && sealed_len == 27 &&
	          memcmp(sealed, "E8EuL-DkzJlw9kj1zVTg6Zz6YJM", 27) == 0,
	      "rw_codec_seal_c matches reference vector");

	uint8_t *opened = NULL;
	size_t opened_len = 0;
	CHECK(rw_codec_open_c(sealed, sealed_len, 0,
	                      0x01234567u, 0x89ABCDEFu, &opened, &opened_len) == 0,
	      "rw_codec_open_c rc==0");
	CHECK(opened != NULL && opened_len == in_len &&
	          memcmp(opened, input, in_len) == 0,
	      "rw_codec_open_c round-trip matches input");
	rw_native_free_buf(opened, opened_len);
	rw_native_free_buf(sealed, sealed_len);

	/* Reject invalid seal characters */
	const char *bad = "Z$==";
	CHECK(rw_codec_open_c((const uint8_t *)bad, 4, 0, 1, 2, &opened, &opened_len) != 0,
	      "rw_codec_open_c rejects invalid chars");

	printf("[PASS] rw_codec_{seal,open}_c\n");
	return 0;
}

static int test_brotli_native(void) {
	const uint8_t br_empty[] = {0x06};
	const uint8_t br_32_a[] = {0x1b, 0x1f, 0x00, 0xf8, 0x25, 0x82, 0x82, 0x8c, 0x00, 0xc0};
	uint8_t *out = NULL;
	size_t olen = 0;

	CHECK(rw_brotli_decompress_c(br_empty, sizeof(br_empty), 1024, &out, &olen) == 0 && olen == 0,
	      "rw_brotli_decompress_c empty stream");
	rw_native_free_buf(out, olen);

	CHECK(rw_brotli_decompress_c(br_32_a, sizeof(br_32_a), 64, &out, &olen) == 0 && olen == 32,
	      "rw_brotli_decompress_c 32xA rc==0");
	for (size_t i = 0; i < 32; i++) {
		CHECK(out[i] == 'A', "rw_brotli_decompress_c 32xA byte mismatch");
	}
	rw_native_free_buf(out, olen);

	/* Corrupt & oversized rejection */
	const uint8_t corrupt[] = {0xff, 0xff, 0xff};
	CHECK(rw_brotli_decompress_c(corrupt, sizeof(corrupt), 4096, &out, &olen) == -1,
	      "rw_brotli_decompress_c rejects corrupt stream");
	CHECK(rw_brotli_decompress_c(br_32_a, sizeof(br_32_a), 16, &out, &olen) == -2,
	      "rw_brotli_decompress_c rejects oversized stream");

	printf("[PASS] rw_brotli_decompress_c\n");
	return 0;
}

static int is_lower_hex(char c) {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
}

static int test_uuid_v4_c11(void) {
	char u1[37], u2[37];
	CHECK(rw_webapi_random_uuid(u1) == 0, "random_uuid u1 rc==0");
	CHECK(rw_webapi_random_uuid(u2) == 0, "random_uuid u2 rc==0");
	CHECK(strlen(u1) == 36 && strlen(u2) == 36, "uuid length == 36");
	for (size_t i = 0; i < 36; i++) {
		if (i == 8 || i == 13 || i == 18 || i == 23) {
			CHECK(u1[i] == '-' && u2[i] == '-', "uuid hyphen position");
		} else {
			CHECK(is_lower_hex(u1[i]) && is_lower_hex(u2[i]), "uuid lowercase hex");
		}
	}
	CHECK(u1[14] == '4' && u2[14] == '4', "uuid version == 4");
	CHECK((u1[19] == '8' || u1[19] == '9' || u1[19] == 'a' || u1[19] == 'b'), "uuid v4 variant");
	CHECK(strcmp(u1, u2) != 0, "two uuids differ");

	printf("[PASS] rw_webapi_random_uuid (%s)\n", u1);
	return 0;
}

static int test_html_entities_c11(void) {
	char *out = NULL;
	size_t olen = 0;

	const char *in1 = "&amp;&lt;&gt;&quot;&apos;&nbsp;&copy;&mdash;&ndash;&hellip;&laquo;&raquo;&times;&divide;&euro;&trade;&reg;&deg;&plusmn;";
	const char *exp1 = "&<>\"'\xC2\xA0\xC2\xA9\xE2\x80\x94\xE2\x80\x93\xE2\x80\xA6\xC2\xAB\xC2\xBB\xC3\x97\xC3\xB7\xE2\x82\xAC\xE2\x84\xA2\xC2\xAE\xC2\xB0\xC2\xB1";
	CHECK(rw_webapi_html_decode_entities(in1, strlen(in1), &out, &olen) == 0 &&
	          olen == strlen(exp1) && memcmp(out, exp1, olen) == 0,
	      "html_decode_entities named entities");
	free(out);

	const char *in2 = "&#65; &#x42; &#x1F600; &#0; &#xD800; &unknown;";
	const char *exp2 = "A B \xF0\x9F\x98\x80 \xEF\xBF\xBD \xEF\xBF\xBD &unknown;";
	CHECK(rw_webapi_html_decode_entities(in2, strlen(in2), &out, &olen) == 0 &&
	          olen == strlen(exp2) && memcmp(out, exp2, olen) == 0,
	      "html_decode_entities decimal, hex, astral emoji, invalid surrogates/zero");
	free(out);

	printf("[PASS] rw_webapi_html_decode_entities\n");
	return 0;
}

static int test_wire_protocol_v1_c11(void) {
	/* Raw frame round-trip */
	const uint8_t raw_msg[] = "hello-wire";
	uint8_t *frame = NULL;
	size_t flen = 0;
	CHECK(rw_webapi_wire_frame_pack(0x06, 42, 0x02, raw_msg, 10, 0, &frame, &flen) == 0,
	      "wire_frame_pack raw rc==0");
	CHECK(flen == RW_WIRE_HEADER_BYTES + 10, "wire raw frame size");
	CHECK(frame[0] == 0x53 && frame[1] == 0x57 && frame[2] == 1, "wire magic 0x53 0x57 v1");

	uint8_t op = 0, flags = 0;
	uint16_t seq = 0;
	uint8_t *payload = NULL;
	size_t plen = 0;
	CHECK(rw_webapi_wire_frame_unpack(frame, flen, &op, &seq, &flags, &payload, &plen) == 0,
	      "wire_frame_unpack raw rc==0");
	CHECK(op == 0x06 && seq == 42 && flags == 0x02 && plen == 10 &&
	          memcmp(payload, raw_msg, 10) == 0,
	      "wire raw unpack matches");
	free(payload);
	free(frame);

	/* LZ4 compressed frame round-trip */
	const char *unit = "{\"op\":\"SET_ATTR\",\"id\":9,\"v\":\"https://example.com/wire\"}";
	size_t ulen = strlen(unit);
	size_t big_len = ulen * 32;
	uint8_t *big = (uint8_t *)malloc(big_len);
	CHECK(big != NULL, "malloc wire lz4 input");
	for (size_t i = 0; i < 32; i++) memcpy(big + i * ulen, unit, ulen);

	CHECK(rw_webapi_wire_frame_pack(0x06, 99, 0, big, big_len, 1, &frame, &flen) == 0,
	      "wire_frame_pack lz4 rc==0");
	CHECK((frame[3] & RW_WIRE_FLAG_LZ4) != 0 && flen < RW_WIRE_HEADER_BYTES + big_len,
	      "wire lz4 compressed frame smaller than raw");
	CHECK(rw_webapi_wire_frame_unpack(frame, flen, &op, &seq, &flags, &payload, &plen) == 0,
	      "wire_frame_unpack lz4 rc==0");
	CHECK(op == 0x06 && seq == 99 && (flags & RW_WIRE_FLAG_LZ4) != 0 &&
	          plen == big_len && memcmp(payload, big, big_len) == 0,
	      "wire lz4 unpack matches original");
	free(payload);

	/* Reject bad magic / version / truncated */
	frame[0] = 0x00;
	CHECK(rw_webapi_wire_frame_unpack(frame, flen, &op, &seq, &flags, &payload, &plen) == -1,
	      "wire rejects bad magic");
	frame[0] = 0x53;
	frame[2] = 99;
	CHECK(rw_webapi_wire_frame_unpack(frame, flen, &op, &seq, &flags, &payload, &plen) == -1,
	      "wire rejects bad version");
	CHECK(rw_webapi_wire_frame_unpack(frame, 4, &op, &seq, &flags, &payload, &plen) == -1,
	      "wire rejects truncated header");
	free(frame);
	free(big);

	printf("[PASS] rw_webapi_wire_frame_{pack,unpack} (raw + LZ4)\n");
	return 0;
}

static int test_dlopen_hw_app_abi(void) {
	const char *so_path = "./libhw_stomp_rw.so";
	void *h = dlopen(so_path, RTLD_NOW | RTLD_LOCAL);
	if (!h) {
		fprintf(stderr, "FAIL: dlopen(%s): %s\n", so_path, dlerror());
		return 1;
	}

	typedef const hw_app_module *(*mod_fn_t)(void);
	mod_fn_t mod_fn = (mod_fn_t)dlsym(h, "hw_app_module_v1");
	CHECK(mod_fn != NULL, "hw_app_module_v1 symbol present");
	CHECK(dlsym(h, "hw_app_health_v1") != NULL, "hw_app_health_v1 symbol present");

	const hw_app_module *m = mod_fn();
	CHECK(m != NULL, "hw_app_module_v1() non-NULL");
	CHECK(m->abi_version == HW_APP_ABI_VERSION, "abi_version == HW_APP_ABI_VERSION");
	CHECK(m->name && strcmp(m->name, "stomp_rw") == 0, "name == stomp_rw");
	CHECK(m->default_mount_count == 1 && m->default_mounts[0] &&
	          strcmp(m->default_mounts[0], "/_rw") == 0,
	      "default_mounts[0] == /_rw");
	CHECK(m->init && m->on_http && m->on_ws && m->destroy, "module callbacks non-NULL");

	CHECK(dlsym(h, "rw_webapi_btoa") != NULL, "dlsym rw_webapi_btoa");
	CHECK(dlsym(h, "rw_webapi_atob") != NULL, "dlsym rw_webapi_atob");
	CHECK(dlsym(h, "rw_webapi_text_encode") != NULL, "dlsym rw_webapi_text_encode");
	CHECK(dlsym(h, "rw_webapi_text_decode") != NULL, "dlsym rw_webapi_text_decode");
	CHECK(dlsym(h, "rw_webapi_css_parse_stats") != NULL, "dlsym rw_webapi_css_parse_stats");
	CHECK(dlsym(h, "rw_webapi_compartment_lower") != NULL, "dlsym rw_webapi_compartment_lower");
	CHECK(dlsym(h, "rw_lower_compartment_script_c") != NULL, "dlsym rw_lower_compartment_script_c");
	CHECK(dlsym(h, "rw_lower_free_buf") != NULL, "dlsym rw_lower_free_buf");
	CHECK(dlsym(h, "rw_vdom_tokenize_html_c") != NULL, "dlsym rw_vdom_tokenize_html_c");
	CHECK(dlsym(h, "rw_vdom_lz4_compress_c") != NULL, "dlsym rw_vdom_lz4_compress_c");
	CHECK(dlsym(h, "rw_vdom_lz4_decompress_c") != NULL, "dlsym rw_vdom_lz4_decompress_c");
	CHECK(dlsym(h, "rw_scoped_css_scope_c") != NULL, "dlsym rw_scoped_css_scope_c");
	CHECK(dlsym(h, "rw_scoped_css_eval_media_c") != NULL, "dlsym rw_scoped_css_eval_media_c");
	CHECK(dlsym(h, "rw_codec_seal_c") != NULL, "dlsym rw_codec_seal_c");
	CHECK(dlsym(h, "rw_codec_open_c") != NULL, "dlsym rw_codec_open_c");
	CHECK(dlsym(h, "rw_brotli_decompress_c") != NULL, "dlsym rw_brotli_decompress_c");
	CHECK(dlsym(h, "rw_native_free_buf") != NULL, "dlsym rw_native_free_buf");
	CHECK(dlsym(h, "rw_webapi_uri_encode") != NULL, "dlsym rw_webapi_uri_encode");
	CHECK(dlsym(h, "rw_webapi_uri_decode") != NULL, "dlsym rw_webapi_uri_decode");
	CHECK(dlsym(h, "rw_webapi_url_parse") != NULL, "dlsym rw_webapi_url_parse");
	CHECK(dlsym(h, "rw_webapi_random_uuid") != NULL, "dlsym rw_webapi_random_uuid");
	CHECK(dlsym(h, "rw_webapi_html_decode_entities") != NULL, "dlsym rw_webapi_html_decode_entities");
	CHECK(dlsym(h, "rw_webapi_wire_frame_pack") != NULL, "dlsym rw_webapi_wire_frame_pack");
	CHECK(dlsym(h, "rw_webapi_wire_frame_unpack") != NULL, "dlsym rw_webapi_wire_frame_unpack");

	printf("[PASS] dlopen %s: hw_app_module_v1 abi=%u name=%s mount=%s\n",
	       so_path, m->abi_version, m->name, m->default_mounts[0]);
	dlclose(h);
	return 0;
}

typedef struct {
	int listen_fd;
	uint8_t body[64];
	size_t body_len;
	int got_req;
} post_echo_srv;

static void *post_echo_thread(void *arg) {
	post_echo_srv *s = (post_echo_srv *)arg;
	int cfd = accept(s->listen_fd, NULL, NULL);
	if (cfd < 0) return NULL;
	char buf[4096];
	size_t total = 0;
	size_t hdr_end = 0;
	size_t content_len = 0;
	while (total + 1 < sizeof(buf)) {
		ssize_t r = read(cfd, buf + total, sizeof(buf) - 1 - total);
		if (r <= 0) break;
		total += (size_t)r;
		buf[total] = '\0';
		if (hdr_end == 0) {
			char *sep = strstr(buf, "\r\n\r\n");
			if (sep) {
				hdr_end = (size_t)(sep - buf) + 4;
				const char *cl = strcasestr(buf, "Content-Length:");
				if (cl && cl < sep) {
					content_len = (size_t)strtoul(cl + 15, NULL, 10);
				}
			}
		}
		if (hdr_end > 0 && total >= hdr_end + content_len) break;
	}
	if (hdr_end > 0) {
		size_t avail = total - hdr_end;
		if (avail > content_len && content_len > 0) avail = content_len;
		if (avail > sizeof(s->body)) avail = sizeof(s->body);
		memcpy(s->body, buf + hdr_end, avail);
		s->body_len = avail;
		s->got_req = 1;
	}
	const char *resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
	ssize_t w = write(cfd, resp, strlen(resp));
	(void)w;
	close(cfd);
	return NULL;
}

static int test_raf_60fps_no_drift(void) {
	rw_webapi_state *st = rw_webapi_state_create();
	CHECK(st != NULL, "rw_webapi_state_create");

	char vbuf[256];
	CHECK(rw_webapi_viewport_json(st, vbuf, sizeof(vbuf)) > 0, "viewport_json");
	CHECK(strstr(vbuf, "\"fps\":60") != NULL, "default vp_fps is 60");

	int64_t out[4];
	CHECK(rw_webapi_raf_request(st, 1) == 0, "raf_request 1");
	CHECK(rw_webapi_raf_drain_due(st, 1000, out, 4) == 1 && out[0] == 1, "raf drain first frame");

	CHECK(rw_webapi_raf_request(st, 2) == 0, "raf_request 2");
	CHECK(rw_webapi_raf_next_due_ms(st, 1005) == 1016, "raf next due is 16ms");
	CHECK(rw_webapi_raf_drain_due(st, 1015, out, 4) == 0, "raf not due at 15ms");
	/* Drain 3ms late (jitter): next due should still be 1016 + 16 = 1032 (zero drift). */
	CHECK(rw_webapi_raf_drain_due(st, 1019, out, 4) == 1 && out[0] == 2, "raf drain with jitter");
	CHECK(rw_webapi_raf_request(st, 3) == 0, "raf_request 3");
	CHECK(rw_webapi_raf_next_due_ms(st, 1020) == 1032, "raf zero-drift next due");

	/* Stall > 1 frame: last_raf_ms clamps to now_ms so we do not burst. */
	CHECK(rw_webapi_raf_drain_due(st, 1200, out, 4) == 1 && out[0] == 3, "raf drain after stall");
	CHECK(rw_webapi_raf_request(st, 4) == 0, "raf_request 4");
	CHECK(rw_webapi_raf_next_due_ms(st, 1201) == 1216, "raf clamped after stall");

	rw_webapi_state_destroy(st);
	printf("[PASS] rw_webapi_raf 60 FPS zero-drift pacing\n");
	return 0;
}

static int test_fetch_post_raw_bytes_roundtrip(void) {
	int lfd = socket(AF_INET, SOCK_STREAM, 0);
	CHECK(lfd >= 0, "socket");
	int opt = 1;
	setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));
	struct sockaddr_in addr;
	memset(&addr, 0, sizeof(addr));
	addr.sin_family = AF_INET;
	addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	addr.sin_port = 0;
	CHECK(bind(lfd, (struct sockaddr *)&addr, sizeof(addr)) == 0, "bind");
	CHECK(listen(lfd, 4) == 0, "listen");
	socklen_t alen = sizeof(addr);
	CHECK(getsockname(lfd, (struct sockaddr *)&addr, &alen) == 0, "getsockname");
	unsigned short port = ntohs(addr.sin_port);

	post_echo_srv srv;
	memset(&srv, 0, sizeof(srv));
	srv.listen_fd = lfd;
	pthread_t tid;
	CHECK(pthread_create(&tid, NULL, post_echo_thread, &srv) == 0, "pthread_create");

	/* Roundtrip via rw_webapi_atob (Base64 "AQIDBA==") -> exact raw bytes [1,2,3,4]. */
	char *dec = NULL;
	size_t dlen = 0;
	CHECK(rw_webapi_atob("AQIDBA==", 8, &dec, &dlen) == 0 && dlen == 4, "atob AQIDBA==");
	const uint8_t expected[4] = {1, 2, 3, 4};
	CHECK(memcmp(dec, expected, 4) == 0, "decoded bytes match [1,2,3,4]");

	char url[128];
	snprintf(url, sizeof(url), "http://127.0.0.1:%u/post", port);
	const char *saved_proxy = getenv("STOMP_REMOTE_PROXY");
	char *proxy_copy = saved_proxy ? strdup(saved_proxy) : NULL;
	unsetenv("STOMP_REMOTE_PROXY");

	rw_fetch_result res;
	int rc = rw_fetch(NULL, "POST", url, NULL, 0, (const uint8_t *)dec, dlen, &res);
	if (proxy_copy) {
		setenv("STOMP_REMOTE_PROXY", proxy_copy, 1);
		free(proxy_copy);
	}
	free(dec);
	pthread_join(tid, NULL);
	close(lfd);

	CHECK(rc == 0 && res.status == 200, "rw_fetch POST 200");
	CHECK(srv.got_req == 1 && srv.body_len == 4 && memcmp(srv.body, expected, 4) == 0,
	      "server received exact raw bytes [1,2,3,4]");
	rw_fetch_result_free(&res);

	printf("[PASS] rw_fetch POST raw bytes [1,2,3,4] roundtrip\n");
	return 0;
}

int main(void) {
	if (test_btoa_atob() != 0) return 1;
	if (test_text_codec() != 0) return 1;
	if (test_css_and_lowerer() != 0) return 1;
	if (test_vdom_core_native() != 0) return 1;
	if (test_scoped_css_native() != 0) return 1;
	if (test_uri_and_url_c11() != 0) return 1;
	if (test_codec_native() != 0) return 1;
	if (test_brotli_native() != 0) return 1;
	if (test_uuid_v4_c11() != 0) return 1;
	if (test_html_entities_c11() != 0) return 1;
	if (test_wire_protocol_v1_c11() != 0) return 1;
	if (test_raf_60fps_no_drift() != 0) return 1;
	if (test_fetch_post_raw_bytes_roundtrip() != 0) return 1;
	if (test_dlopen_hw_app_abi() != 0) return 1;
	printf("rw_webapi_test: ALL PASSED\n");
	return 0;
}
