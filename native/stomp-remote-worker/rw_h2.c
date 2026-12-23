#include "rw_h2.h"

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

/* ============================================================================
 * HTTP/2 constants (RFC 9113)
 * ============================================================================ */

static const char RW_H2_PREFACE[24] = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";

#define RW_H2_FRAME_DATA          0x0u
#define RW_H2_FRAME_HEADERS       0x1u
#define RW_H2_FRAME_PRIORITY      0x2u
#define RW_H2_FRAME_RST_STREAM    0x3u
#define RW_H2_FRAME_SETTINGS      0x4u
#define RW_H2_FRAME_PUSH_PROMISE  0x5u
#define RW_H2_FRAME_PING          0x6u
#define RW_H2_FRAME_GOAWAY        0x7u
#define RW_H2_FRAME_WINDOW_UPDATE 0x8u
#define RW_H2_FRAME_CONTINUATION  0x9u

#define RW_H2_FLAG_ACK         0x01u
#define RW_H2_FLAG_END_STREAM  0x01u
#define RW_H2_FLAG_END_HEADERS 0x04u
#define RW_H2_FLAG_PADDED      0x08u
#define RW_H2_FLAG_PRIORITY    0x20u

#define RW_H2_SETTINGS_HEADER_TABLE_SIZE      0x1u
#define RW_H2_SETTINGS_ENABLE_PUSH            0x2u
#define RW_H2_SETTINGS_MAX_CONCURRENT_STREAMS 0x3u
#define RW_H2_SETTINGS_INITIAL_WINDOW_SIZE    0x4u
#define RW_H2_SETTINGS_MAX_FRAME_SIZE         0x5u
#define RW_H2_SETTINGS_MAX_HEADER_LIST_SIZE   0x6u

#define RW_H2_DEFAULT_WINDOW 65535
#define RW_H2_DEFAULT_MAX_FRAME 16384u
#define RW_H2_HEADER_TABLE_DEFAULT 4096u

/* ============================================================================
 * Small helpers & growable byte buffer
 * ============================================================================ */

static char *h2_strdup(const char *s) {
	if (!s) return NULL;
	size_t n = strlen(s);
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	memcpy(p, s, n + 1);
	return p;
}

static char *h2_strndup_lower(const char *s, size_t n) {
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	for (size_t i = 0; i < n; i++) p[i] = (char)tolower((unsigned char)s[i]);
	p[n] = '\0';
	return p;
}

typedef struct h2_buf {
	uint8_t *data;
	size_t len;
	size_t cap;
} h2_buf;

static void h2_buf_free(h2_buf *b) {
	free(b->data);
	b->data = NULL;
	b->len = 0;
	b->cap = 0;
}

static int h2_buf_reserve(h2_buf *b, size_t extra) {
	if (b->len + extra <= b->cap) return 0;
	size_t ncap = b->cap ? b->cap * 2 : 256;
	while (ncap < b->len + extra) ncap *= 2;
	uint8_t *p = (uint8_t *)realloc(b->data, ncap);
	if (!p) return -1;
	b->data = p;
	b->cap = ncap;
	return 0;
}

static int h2_buf_push(h2_buf *b, uint8_t c) {
	if (h2_buf_reserve(b, 1) != 0) return -1;
	b->data[b->len++] = c;
	return 0;
}

static int h2_buf_append(h2_buf *b, const void *src, size_t n) {
	if (n == 0) return 0;
	if (h2_buf_reserve(b, n) != 0) return -1;
	memcpy(b->data + b->len, src, n);
	b->len += n;
	return 0;
}

static void h2_set_err(char *err, size_t cap, const char *msg) {
	if (!err || cap == 0) return;
	snprintf(err, cap, "%s", msg ? msg : "http2 error");
}

static uint32_t read_u24_be(const uint8_t *p) {
	return ((uint32_t)p[0] << 16) | ((uint32_t)p[1] << 8) | (uint32_t)p[2];
}

static uint32_t read_u32_be(const uint8_t *p) {
	return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
	       ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint16_t read_u16_be(const uint8_t *p) {
	return (uint16_t)(((uint16_t)p[0] << 8) | (uint16_t)p[1]);
}

static void write_u24_be(uint8_t *p, uint32_t v) {
	p[0] = (uint8_t)((v >> 16) & 0xffu);
	p[1] = (uint8_t)((v >> 8) & 0xffu);
	p[2] = (uint8_t)(v & 0xffu);
}

static void write_u32_be(uint8_t *p, uint32_t v) {
	p[0] = (uint8_t)((v >> 24) & 0xffu);
	p[1] = (uint8_t)((v >> 16) & 0xffu);
	p[2] = (uint8_t)((v >> 8) & 0xffu);
	p[3] = (uint8_t)(v & 0xffu);
}

static void write_u16_be(uint8_t *p, uint16_t v) {
	p[0] = (uint8_t)((v >> 8) & 0xffu);
	p[1] = (uint8_t)(v & 0xffu);
}

/* ============================================================================
 * HPACK static table (RFC 7541 Appendix A, indices 1..61)
 * ============================================================================ */

typedef struct hpack_kv {
	const char *name;
	const char *value;
} hpack_kv;

static const hpack_kv HPACK_STATIC[61] = {
	{":authority", ""},
	{":method", "GET"},
	{":method", "POST"},
	{":path", "/"},
	{":path", "/index.html"},
	{":scheme", "http"},
	{":scheme", "https"},
	{":status", "200"},
	{":status", "204"},
	{":status", "206"},
	{":status", "304"},
	{":status", "400"},
	{":status", "404"},
	{":status", "500"},
	{"accept-charset", ""},
	{"accept-encoding", "gzip, deflate"},
	{"accept-language", ""},
	{"accept-ranges", ""},
	{"accept", ""},
	{"access-control-allow-origin", ""},
	{"age", ""},
	{"allow", ""},
	{"authorization", ""},
	{"cache-control", ""},
	{"content-disposition", ""},
	{"content-encoding", ""},
	{"content-language", ""},
	{"content-length", ""},
	{"content-location", ""},
	{"content-range", ""},
	{"content-type", ""},
	{"cookie", ""},
	{"date", ""},
	{"etag", ""},
	{"expect", ""},
	{"expires", ""},
	{"from", ""},
	{"host", ""},
	{"if-match", ""},
	{"if-modified-since", ""},
	{"if-none-match", ""},
	{"if-range", ""},
	{"if-unmodified-since", ""},
	{"last-modified", ""},
	{"link", ""},
	{"location", ""},
	{"max-forwards", ""},
	{"proxy-authenticate", ""},
	{"proxy-authorization", ""},
	{"range", ""},
	{"referer", ""},
	{"refresh", ""},
	{"retry-after", ""},
	{"server", ""},
	{"set-cookie", ""},
	{"strict-transport-security", ""},
	{"transfer-encoding", ""},
	{"user-agent", ""},
	{"vary", ""},
	{"via", ""},
	{"www-authenticate", ""}
};

/* ============================================================================
 * HPACK Huffman code table (RFC 7541 Appendix B, exact Kraft sum 2^30)
 * ============================================================================ */

typedef struct hpack_huff_sym {
	uint32_t code;
	uint8_t nbits;
} hpack_huff_sym;

static const hpack_huff_sym HPACK_HUFF[257] = {
	{0x1ff8u,13}, {0x7fffd8u,23}, {0xfffffe2u,28}, {0xfffffe3u,28}, {0xfffffe4u,28}, {0xfffffe5u,28},
	{0xfffffe6u,28}, {0xfffffe7u,28}, {0xfffffe8u,28}, {0xffffeau,24}, {0x3ffffffcu,30}, {0xfffffe9u,28},
	{0xfffffeau,28}, {0x3ffffffdu,30}, {0xfffffebu,28}, {0xfffffecu,28}, {0xfffffedu,28}, {0xfffffeeu,28},
	{0xfffffefu,28}, {0xffffff0u,28}, {0xffffff1u,28}, {0xffffff2u,28}, {0x3ffffffeu,30}, {0xffffff3u,28},
	{0xffffff4u,28}, {0xffffff5u,28}, {0xffffff6u,28}, {0xffffff7u,28}, {0xffffff8u,28}, {0xffffff9u,28},
	{0xffffffau,28}, {0xffffffbu,28}, {0x14u,6}, {0x3f8u,10}, {0x3f9u,10}, {0xffau,12},
	{0x1ff9u,13}, {0x15u,6}, {0xf8u,8}, {0x7fau,11}, {0x3fau,10}, {0x3fbu,10},
	{0xf9u,8}, {0x7fbu,11}, {0xfau,8}, {0x16u,6}, {0x17u,6}, {0x18u,6},
	{0x0u,5}, {0x1u,5}, {0x2u,5}, {0x19u,6}, {0x1au,6}, {0x1bu,6},
	{0x1cu,6}, {0x1du,6}, {0x1eu,6}, {0x1fu,6}, {0x5cu,7}, {0xfbu,8},
	{0x7ffcu,15}, {0x20u,6}, {0xffbu,12}, {0x3fcu,10}, {0x1ffau,13}, {0x21u,6},
	{0x5du,7}, {0x5eu,7}, {0x5fu,7}, {0x60u,7}, {0x61u,7}, {0x62u,7},
	{0x63u,7}, {0x64u,7}, {0x65u,7}, {0x66u,7}, {0x67u,7}, {0x68u,7},
	{0x69u,7}, {0x6au,7}, {0x6bu,7}, {0x6cu,7}, {0x6du,7}, {0x6eu,7},
	{0x6fu,7}, {0x70u,7}, {0x71u,7}, {0x72u,7}, {0xfcu,8}, {0x73u,7},
	{0xfdu,8}, {0x1ffbu,13}, {0x7fff0u,19}, {0x1ffcu,13}, {0x3ffcu,14}, {0x22u,6},
	{0x7ffdu,15}, {0x3u,5}, {0x23u,6}, {0x4u,5}, {0x24u,6}, {0x5u,5},
	{0x25u,6}, {0x26u,6}, {0x27u,6}, {0x6u,5}, {0x74u,7}, {0x75u,7},
	{0x28u,6}, {0x29u,6}, {0x2au,6}, {0x7u,5}, {0x2bu,6}, {0x76u,7},
	{0x2cu,6}, {0x8u,5}, {0x9u,5}, {0x2du,6}, {0x77u,7}, {0x78u,7},
	{0x79u,7}, {0x7au,7}, {0x7bu,7}, {0x7ffeu,15}, {0x7fcu,11}, {0x3ffdu,14},
	{0x1ffdu,13}, {0xffffffcu,28}, {0xfffe6u,20}, {0x3fffd2u,22}, {0xfffe7u,20}, {0xfffe8u,20},
	{0x3fffd3u,22}, {0x3fffd4u,22}, {0x3fffd5u,22}, {0x7fffd9u,23}, {0x3fffd6u,22}, {0x7fffdau,23},
	{0x7fffdbu,23}, {0x7fffdcu,23}, {0x7fffddu,23}, {0x7fffdeu,23}, {0xffffebu,24}, {0x7fffdfu,23},
	{0xffffecu,24}, {0xffffedu,24}, {0x3fffd7u,22}, {0x7fffe0u,23}, {0xffffeeu,24}, {0x7fffe1u,23},
	{0x7fffe2u,23}, {0x7fffe3u,23}, {0x7fffe4u,23}, {0x1fffdcu,21}, {0x3fffd8u,22}, {0x7fffe5u,23},
	{0x3fffd9u,22}, {0x7fffe6u,23}, {0x7fffe7u,23}, {0xffffefu,24}, {0x3fffdau,22}, {0x1fffddu,21},
	{0xfffe9u,20}, {0x3fffdbu,22}, {0x3fffdcu,22}, {0x7fffe8u,23}, {0x7fffe9u,23}, {0x1fffdeu,21},
	{0x7fffeau,23}, {0x3fffddu,22}, {0x3fffdeu,22}, {0xfffff0u,24}, {0x1fffdfu,21}, {0x3fffdfu,22},
	{0x7fffebu,23}, {0x7fffecu,23}, {0x1fffe0u,21}, {0x1fffe1u,21}, {0x3fffe0u,22}, {0x1fffe2u,21},
	{0x7fffedu,23}, {0x3fffe1u,22}, {0x7fffeeu,23}, {0x7fffefu,23}, {0xfffeau,20}, {0x3fffe2u,22},
	{0x3fffe3u,22}, {0x3fffe4u,22}, {0x7ffff0u,23}, {0x3fffe5u,22}, {0x3fffe6u,22}, {0x7ffff1u,23},
	{0x3ffffe0u,26}, {0x3ffffe1u,26}, {0xfffebu,20}, {0x7fff1u,19}, {0x3fffe7u,22}, {0x7ffff2u,23},
	{0x3fffe8u,22}, {0x1ffffecu,25}, {0x3ffffe2u,26}, {0x3ffffe3u,26}, {0x3ffffe4u,26}, {0x7ffffdeu,27},
	{0x7ffffdfu,27}, {0x3ffffe5u,26}, {0xfffff1u,24}, {0x1ffffedu,25}, {0x7fff2u,19}, {0x1fffe3u,21},
	{0x3ffffe6u,26}, {0x7ffffe0u,27}, {0x7ffffe1u,27}, {0x3ffffe7u,26}, {0x7ffffe2u,27}, {0xfffff2u,24},
	{0x1fffe4u,21}, {0x1fffe5u,21}, {0x3ffffe8u,26}, {0x3ffffe9u,26}, {0xffffffdu,28}, {0x7ffffe3u,27},
	{0x7ffffe4u,27}, {0x7ffffe5u,27}, {0xfffecu,20}, {0xfffff3u,24}, {0xfffedu,20}, {0x1fffe6u,21},
	{0x3fffe9u,22}, {0x1fffe7u,21}, {0x1fffe8u,21}, {0x7ffff3u,23}, {0x3fffeau,22}, {0x3fffebu,22},
	{0x1ffffeeu,25}, {0x1ffffefu,25}, {0xfffff4u,24}, {0xfffff5u,24}, {0x3ffffeau,26}, {0x7ffff4u,23},
	{0x3ffffebu,26}, {0x7ffffe6u,27}, {0x3ffffecu,26}, {0x3ffffedu,26}, {0x7ffffe7u,27}, {0x7ffffe8u,27},
	{0x7ffffe9u,27}, {0x7ffffeau,27}, {0x7ffffebu,27}, {0xffffffeu,28}, {0x7ffffecu,27}, {0x7ffffedu,27},
	{0x7ffffeeu,27}, {0x7ffffefu,27}, {0x7fffff0u,27}, {0x3ffffeeu,26}, {0x3fffffffu,30}
};

/* Binary trie node for Huffman decoding (513 nodes max for 257 symbols). */
typedef struct huff_node {
	int16_t child[2];
	int16_t sym; /* -1 for internal node, 0..256 for leaf */
} huff_node;

static huff_node g_huff_trie[520];
static int g_huff_nodes = 0;

static void huff_trie_init(void) {
	if (g_huff_nodes > 0) return;
	g_huff_nodes = 1;
	g_huff_trie[0].child[0] = -1;
	g_huff_trie[0].child[1] = -1;
	g_huff_trie[0].sym = -1;
	for (int sym = 0; sym < 257; sym++) {
		uint32_t code = HPACK_HUFF[sym].code;
		int nbits = HPACK_HUFF[sym].nbits;
		int cur = 0;
		for (int b = nbits - 1; b >= 0; b--) {
			int bit = (int)((code >> b) & 1u);
			int nxt = g_huff_trie[cur].child[bit];
			if (nxt < 0) {
				nxt = g_huff_nodes++;
				g_huff_trie[nxt].child[0] = -1;
				g_huff_trie[nxt].child[1] = -1;
				g_huff_trie[nxt].sym = -1;
				g_huff_trie[cur].child[bit] = (int16_t)nxt;
			}
			cur = nxt;
		}
		g_huff_trie[cur].sym = (int16_t)sym;
	}
}

static size_t hpack_huff_encoded_len(const uint8_t *src, size_t len) {
	size_t bits = 0;
	for (size_t i = 0; i < len; i++) bits += HPACK_HUFF[src[i]].nbits;
	return (bits + 7) / 8;
}

static int hpack_huff_encode(const uint8_t *src, size_t len, h2_buf *out) {
	uint64_t acc = 0;
	int nbits = 0;
	for (size_t i = 0; i < len; i++) {
		hpack_huff_sym s = HPACK_HUFF[src[i]];
		acc = (acc << s.nbits) | s.code;
		nbits += s.nbits;
		while (nbits >= 8) {
			nbits -= 8;
			if (h2_buf_push(out, (uint8_t)((acc >> nbits) & 0xffu)) != 0) return -1;
		}
	}
	if (nbits > 0) {
		uint8_t pad = (uint8_t)((1u << (8 - nbits)) - 1u);
		uint8_t last = (uint8_t)(((acc << (8 - nbits)) | pad) & 0xffu);
		if (h2_buf_push(out, last) != 0) return -1;
	}
	return 0;
}

static int hpack_huff_decode(const uint8_t *src, size_t len, h2_buf *out) {
	huff_trie_init();
	int cur = 0;
	int bits_since_emit = 0;
	uint32_t tail_ones = 1;
	for (size_t i = 0; i < len; i++) {
		uint8_t byte = src[i];
		for (int b = 7; b >= 0; b--) {
			int bit = (byte >> b) & 1;
			cur = g_huff_trie[cur].child[bit];
			if (cur < 0) return -1;
			bits_since_emit++;
			if (!bit) tail_ones = 0;
			if (g_huff_trie[cur].sym >= 0) {
				if (g_huff_trie[cur].sym == 256) return -1; /* EOS in data */
				if (h2_buf_push(out, (uint8_t)g_huff_trie[cur].sym) != 0) return -1;
				cur = 0;
				bits_since_emit = 0;
				tail_ones = 1;
			}
		}
	}
	/* Padding must be <= 7 bits and all 1s. */
	if (cur != 0 && (bits_since_emit > 7 || !tail_ones)) return -1;
	return 0;
}

/* ============================================================================
 * HPACK dynamic table & encode/decode
 * ============================================================================ */

typedef struct hpack_dyn_entry {
	char *name;
	char *value;
	size_t size; /* len(name) + len(value) + 32 */
} hpack_dyn_entry;

typedef struct hpack_dyn_table {
	hpack_dyn_entry *entries;
	size_t count;
	size_t cap;
	size_t byte_size;
	size_t max_size;
} hpack_dyn_table;

static void hpack_dyn_init(hpack_dyn_table *t, size_t max_size) {
	memset(t, 0, sizeof(*t));
	t->max_size = max_size;
}

static void hpack_dyn_free(hpack_dyn_table *t) {
	for (size_t i = 0; i < t->count; i++) {
		free(t->entries[i].name);
		free(t->entries[i].value);
	}
	free(t->entries);
	memset(t, 0, sizeof(*t));
}

static void hpack_dyn_evict(hpack_dyn_table *t) {
	while (t->count > 0 && t->byte_size > t->max_size) {
		size_t last = t->count - 1;
		t->byte_size -= t->entries[last].size;
		free(t->entries[last].name);
		free(t->entries[last].value);
		t->count--;
	}
}

static void hpack_dyn_set_max(hpack_dyn_table *t, size_t max_size) {
	t->max_size = max_size;
	hpack_dyn_evict(t);
}

static int hpack_dyn_add(hpack_dyn_table *t, const char *name, const char *value) {
	size_t nlen = strlen(name);
	size_t vlen = strlen(value);
	size_t esz = nlen + vlen + 32;
	if (esz > t->max_size) {
		for (size_t i = 0; i < t->count; i++) {
			free(t->entries[i].name);
			free(t->entries[i].value);
		}
		t->count = 0;
		t->byte_size = 0;
		return 0;
	}
	if (t->count + 1 > t->cap) {
		size_t ncap = t->cap ? t->cap * 2 : 32;
		hpack_dyn_entry *p = (hpack_dyn_entry *)realloc(t->entries, ncap * sizeof(*p));
		if (!p) return -1;
		t->entries = p;
		t->cap = ncap;
	}
	/* Evict oldest entries first if adding exceeds max_size. */
	while (t->count > 0 && t->byte_size + esz > t->max_size) {
		size_t last = t->count - 1;
		t->byte_size -= t->entries[last].size;
		free(t->entries[last].name);
		free(t->entries[last].value);
		t->count--;
	}
	if (t->count > 0) {
		memmove(&t->entries[1], &t->entries[0], t->count * sizeof(hpack_dyn_entry));
	}
	t->entries[0].name = h2_strdup(name);
	t->entries[0].value = h2_strdup(value);
	t->entries[0].size = esz;
	t->count++;
	t->byte_size += esz;
	return 0;
}

static int hpack_lookup_index(const hpack_dyn_table *t, size_t idx, const char **name, const char **value) {
	if (idx == 0) return -1;
	if (idx <= 61) {
		*name = HPACK_STATIC[idx - 1].name;
		*value = HPACK_STATIC[idx - 1].value;
		return 0;
	}
	size_t di = idx - 62;
	if (di >= t->count) return -1;
	*name = t->entries[di].name;
	*value = t->entries[di].value;
	return 0;
}

static size_t hpack_find_exact(const hpack_dyn_table *t, const char *name, const char *value) {
	for (size_t i = 0; i < 61; i++) {
		if (strcmp(HPACK_STATIC[i].name, name) == 0 &&
		    strcmp(HPACK_STATIC[i].value, value) == 0)
			return i + 1;
	}
	for (size_t i = 0; i < t->count; i++) {
		if (strcmp(t->entries[i].name, name) == 0 &&
		    strcmp(t->entries[i].value, value) == 0)
			return 62 + i;
	}
	return 0;
}

static size_t hpack_find_name(const hpack_dyn_table *t, const char *name) {
	for (size_t i = 0; i < 61; i++) {
		if (strcmp(HPACK_STATIC[i].name, name) == 0) return i + 1;
	}
	for (size_t i = 0; i < t->count; i++) {
		if (strcmp(t->entries[i].name, name) == 0) return 62 + i;
	}
	return 0;
}

static int hpack_encode_int(h2_buf *out, uint8_t prefix_bits, uint8_t prefix_val, uint64_t val) {
	uint64_t max_prefix = (1u << prefix_bits) - 1u;
	if (val < max_prefix) {
		return h2_buf_push(out, (uint8_t)(prefix_val | (uint8_t)val));
	}
	if (h2_buf_push(out, (uint8_t)(prefix_val | (uint8_t)max_prefix)) != 0) return -1;
	val -= max_prefix;
	while (val >= 128) {
		if (h2_buf_push(out, (uint8_t)((val & 0x7fu) | 0x80u)) != 0) return -1;
		val >>= 7;
	}
	return h2_buf_push(out, (uint8_t)val);
}

static int hpack_encode_str(h2_buf *out, const char *s, int use_huffman) {
	size_t len = strlen(s);
	if (use_huffman && len > 0) {
		size_t hlen = hpack_huff_encoded_len((const uint8_t *)s, len);
		if (hlen < len) {
			if (hpack_encode_int(out, 7, 0x80u, hlen) != 0) return -1;
			return hpack_huff_encode((const uint8_t *)s, len, out);
		}
	}
	if (hpack_encode_int(out, 7, 0x00u, len) != 0) return -1;
	return h2_buf_append(out, s, len);
}

static int hpack_encode_header(hpack_dyn_table *dyn,
                               h2_buf *out,
                               const char *name,
                               const char *value,
                               int sensitive) {
	if (!sensitive) {
		size_t exact = hpack_find_exact(dyn, name, value);
		if (exact > 0) {
			return hpack_encode_int(out, 7, 0x80u, exact);
		}
	}
	size_t name_idx = hpack_find_name(dyn, name);
	if (sensitive) {
		/* Never indexed (0001xxxx) for sensitive headers like cookie/authorization. */
		if (name_idx > 0) {
			if (hpack_encode_int(out, 4, 0x10u, name_idx) != 0) return -1;
		} else {
			if (h2_buf_push(out, 0x10u) != 0) return -1;
			if (hpack_encode_str(out, name, 1) != 0) return -1;
		}
		return hpack_encode_str(out, value, 1);
	}
	/* Literal header with incremental indexing (01xxxxxx) matching Chrome. */
	if (name_idx > 0) {
		if (hpack_encode_int(out, 6, 0x40u, name_idx) != 0) return -1;
	} else {
		if (h2_buf_push(out, 0x40u) != 0) return -1;
		if (hpack_encode_str(out, name, 1) != 0) return -1;
	}
	if (hpack_encode_str(out, value, 1) != 0) return -1;
	return hpack_dyn_add(dyn, name, value);
}

static int hpack_decode_int(const uint8_t *buf, size_t len, size_t *pos, uint8_t prefix_bits, uint64_t *val_out) {
	if (*pos >= len) return -1;
	uint64_t mask = (1u << prefix_bits) - 1u;
	uint64_t v = buf[(*pos)++] & mask;
	if (v < mask) {
		*val_out = v;
		return 0;
	}
	uint64_t m = 0;
	for (;;) {
		if (*pos >= len) return -1;
		uint8_t b = buf[(*pos)++];
		v += (uint64_t)(b & 0x7fu) << m;
		if ((b & 0x80u) == 0) break;
		m += 7;
		if (m > 56) return -1;
	}
	*val_out = v;
	return 0;
}

static int hpack_decode_str(const uint8_t *buf, size_t len, size_t *pos, char **out_str) {
	if (*pos >= len) return -1;
	int huff = (buf[*pos] & 0x80u) != 0;
	uint64_t slen = 0;
	if (hpack_decode_int(buf, len, pos, 7, &slen) != 0) return -1;
	if (*pos + slen > len) return -1;
	h2_buf tmp = {0};
	if (huff) {
		if (hpack_huff_decode(buf + *pos, (size_t)slen, &tmp) != 0) {
			h2_buf_free(&tmp);
			return -1;
		}
	} else {
		if (h2_buf_append(&tmp, buf + *pos, (size_t)slen) != 0) {
			h2_buf_free(&tmp);
			return -1;
		}
	}
	*pos += (size_t)slen;
	if (h2_buf_push(&tmp, '\0') != 0) {
		h2_buf_free(&tmp);
		return -1;
	}
	*out_str = (char *)tmp.data;
	return 0;
}

static int hpack_decode_block(hpack_dyn_table *dyn,
                              const uint8_t *block,
                              size_t block_len,
                              rw_h2_response *res) {
	size_t pos = 0;
	while (pos < block_len) {
		uint8_t b = block[pos];
		char *name = NULL;
		char *value = NULL;
		int do_index = 0;

		if (b & 0x80u) {
			/* Indexed header field. */
			uint64_t idx = 0;
			if (hpack_decode_int(block, block_len, &pos, 7, &idx) != 0) return -1;
			const char *sn = NULL, *sv = NULL;
			if (hpack_lookup_index(dyn, (size_t)idx, &sn, &sv) != 0) return -1;
			name = h2_strdup(sn);
			value = h2_strdup(sv);
		} else if ((b & 0xc0u) == 0x40u) {
			/* Literal header with incremental indexing. */
			uint64_t idx = 0;
			if (hpack_decode_int(block, block_len, &pos, 6, &idx) != 0) return -1;
			if (idx > 0) {
				const char *sn = NULL, *sv = NULL;
				if (hpack_lookup_index(dyn, (size_t)idx, &sn, &sv) != 0) return -1;
				name = h2_strdup(sn);
			} else {
				if (hpack_decode_str(block, block_len, &pos, &name) != 0) return -1;
			}
			if (hpack_decode_str(block, block_len, &pos, &value) != 0) {
				free(name);
				return -1;
			}
			do_index = 1;
		} else if ((b & 0xe0u) == 0x20u) {
			/* Dynamic table size update. */
			uint64_t new_max = 0;
			if (hpack_decode_int(block, block_len, &pos, 5, &new_max) != 0) return -1;
			hpack_dyn_set_max(dyn, (size_t)new_max);
			continue;
		} else {
			/* Literal without indexing (0000xxxx) or never indexed (0001xxxx). */
			uint64_t idx = 0;
			if (hpack_decode_int(block, block_len, &pos, 4, &idx) != 0) return -1;
			if (idx > 0) {
				const char *sn = NULL, *sv = NULL;
				if (hpack_lookup_index(dyn, (size_t)idx, &sn, &sv) != 0) return -1;
				name = h2_strdup(sn);
			} else {
				if (hpack_decode_str(block, block_len, &pos, &name) != 0) return -1;
			}
			if (hpack_decode_str(block, block_len, &pos, &value) != 0) {
				free(name);
				return -1;
			}
		}

		if (!name || !value) {
			free(name);
			free(value);
			return -1;
		}
		if (do_index) {
			hpack_dyn_add(dyn, name, value);
		}
		if (strcmp(name, ":status") == 0) {
			res->status = strtol(value, NULL, 10);
			free(name);
			free(value);
		} else if (name[0] == ':') {
			/* Ignore any other pseudo-headers in response. */
			free(name);
			free(value);
		} else {
			rw_h2_header *nh = (rw_h2_header *)realloc(
				res->headers, (res->header_count + 1) * sizeof(*nh));
			if (!nh) {
				free(name);
				free(value);
				return -1;
			}
			res->headers = nh;
			res->headers[res->header_count].name = name;
			res->headers[res->header_count].value = value;
			res->header_count++;
		}
	}
	return 0;
}

/* ============================================================================
 * Connection state & framing
 * ============================================================================ */

struct rw_h2_conn {
	rw_tls_conn *tls;
	rw_h2_settings local_settings;
	uint32_t peer_max_frame_size;
	int64_t peer_initial_window;
	int64_t conn_send_window;
	int64_t conn_recv_window;
	uint32_t next_stream_id;
	hpack_dyn_table enc_dyn;
	hpack_dyn_table dec_dyn;
};

static int rw_h2_send_frame(rw_h2_conn *conn,
                            uint8_t type,
                            uint8_t flags,
                            uint32_t stream_id,
                            const void *payload,
                            uint32_t len) {
	uint8_t hdr[9];
	write_u24_be(hdr, len);
	hdr[3] = type;
	hdr[4] = flags;
	write_u32_be(hdr + 5, stream_id & 0x7fffffffu);
	if (rw_tls_write_all(conn->tls, hdr, 9) != 0) return -1;
	if (len > 0 && rw_tls_write_all(conn->tls, payload, len) != 0) return -1;
	return 0;
}

static int rw_h2_read_exact(rw_h2_conn *conn, uint8_t *buf, size_t len) {
	size_t off = 0;
	while (off < len) {
		ssize_t n = rw_tls_read(conn->tls, buf + off, len - off);
		if (n <= 0) return -1;
		off += (size_t)n;
	}
	return 0;
}

static int rw_h2_read_frame(rw_h2_conn *conn,
                            uint8_t *type_out,
                            uint8_t *flags_out,
                            uint32_t *stream_out,
                            h2_buf *payload) {
	uint8_t hdr[9];
	if (rw_h2_read_exact(conn, hdr, 9) != 0) return -1;
	uint32_t len = read_u24_be(hdr);
	*type_out = hdr[3];
	*flags_out = hdr[4];
	*stream_out = read_u32_be(hdr + 5) & 0x7fffffffu;
	payload->len = 0;
	if (len > 0) {
		if (len > 16 * 1024 * 1024) return -1;
		if (h2_buf_reserve(payload, len) != 0) return -1;
		if (rw_h2_read_exact(conn, payload->data, len) != 0) return -1;
		payload->len = len;
	}
	return 0;
}

static int rw_h2_handle_settings(rw_h2_conn *conn, uint8_t flags, const uint8_t *data, size_t len) {
	if (flags & RW_H2_FLAG_ACK) return 0;
	if (len % 6 != 0) return -1;
	for (size_t i = 0; i < len; i += 6) {
		uint16_t id = read_u16_be(data + i);
		uint32_t val = read_u32_be(data + i + 2);
		switch (id) {
			case RW_H2_SETTINGS_HEADER_TABLE_SIZE:
				hpack_dyn_set_max(&conn->enc_dyn, val);
				break;
			case RW_H2_SETTINGS_INITIAL_WINDOW_SIZE:
				if (val <= 0x7fffffffu) conn->peer_initial_window = (int64_t)val;
				break;
			case RW_H2_SETTINGS_MAX_FRAME_SIZE:
				if (val >= 16384u && val <= 16777215u) conn->peer_max_frame_size = val;
				break;
			default:
				break;
		}
	}
	return rw_h2_send_frame(conn, RW_H2_FRAME_SETTINGS, RW_H2_FLAG_ACK, 0, NULL, 0);
}

void rw_h2_settings_chrome_default(rw_h2_settings *s) {
	if (!s) return;
	s->header_table_size = RW_H2_CHROME_HEADER_TABLE_SIZE;
	s->enable_push = RW_H2_CHROME_ENABLE_PUSH;
	s->max_concurrent_streams = RW_H2_CHROME_MAX_CONCURRENT_STREAMS;
	s->initial_window_size = RW_H2_CHROME_INITIAL_WINDOW_SIZE;
	s->max_frame_size = RW_H2_CHROME_MAX_FRAME_SIZE;
	s->max_header_list_size = 0;
	s->conn_window_update = RW_H2_CHROME_WINDOW_UPDATE_INCR;
}

int rw_h2_connect(rw_tls_conn *tls,
                  const rw_h2_settings *settings,
                  rw_h2_conn **out,
                  char *err,
                  size_t err_cap) {
	if (!tls || !out) {
		h2_set_err(err, err_cap, "invalid arguments to rw_h2_connect");
		return -1;
	}
	*out = NULL;
	const char *alpn = rw_tls_alpn(tls);
	if (alpn && strcmp(alpn, "h2") != 0) {
		h2_set_err(err, err_cap, "TLS ALPN did not negotiate h2");
		return -1;
	}

	rw_h2_conn *conn = (rw_h2_conn *)calloc(1, sizeof(*conn));
	if (!conn) {
		h2_set_err(err, err_cap, "out of memory allocating rw_h2_conn");
		return -1;
	}
	conn->tls = tls;
	if (settings) {
		conn->local_settings = *settings;
	} else {
		rw_h2_settings_chrome_default(&conn->local_settings);
	}
	conn->peer_max_frame_size = RW_H2_DEFAULT_MAX_FRAME;
	conn->peer_initial_window = RW_H2_DEFAULT_WINDOW;
	conn->conn_send_window = RW_H2_DEFAULT_WINDOW;
	conn->conn_recv_window = RW_H2_DEFAULT_WINDOW + (int64_t)conn->local_settings.conn_window_update;
	conn->next_stream_id = 1;
	hpack_dyn_init(&conn->enc_dyn, RW_H2_HEADER_TABLE_DEFAULT);
	hpack_dyn_init(&conn->dec_dyn, conn->local_settings.header_table_size);

	/* 1. Client connection preface (24 bytes). */
	if (rw_tls_write_all(conn->tls, RW_H2_PREFACE, sizeof(RW_H2_PREFACE)) != 0) {
		h2_set_err(err, err_cap, "failed sending HTTP/2 preface");
		free(conn);
		return -1;
	}

	/*
	 * 2. Client SETTINGS frame in Chrome's exact order:
	 *    HEADER_TABLE_SIZE(1)=65536
	 *    ENABLE_PUSH(2)=0
	 *    MAX_CONCURRENT_STREAMS(3)=1000
	 *    INITIAL_WINDOW_SIZE(4)=6291456
	 *    MAX_FRAME_SIZE(5)=16384
	 *    [optional MAX_HEADER_LIST_SIZE(6)]
	 */
	uint8_t sp[36];
	uint32_t slen = 0;
	write_u16_be(sp + slen, RW_H2_SETTINGS_HEADER_TABLE_SIZE);
	write_u32_be(sp + slen + 2, conn->local_settings.header_table_size);
	slen += 6;
	write_u16_be(sp + slen, RW_H2_SETTINGS_ENABLE_PUSH);
	write_u32_be(sp + slen + 2, conn->local_settings.enable_push);
	slen += 6;
	write_u16_be(sp + slen, RW_H2_SETTINGS_MAX_CONCURRENT_STREAMS);
	write_u32_be(sp + slen + 2, conn->local_settings.max_concurrent_streams);
	slen += 6;
	write_u16_be(sp + slen, RW_H2_SETTINGS_INITIAL_WINDOW_SIZE);
	write_u32_be(sp + slen + 2, conn->local_settings.initial_window_size);
	slen += 6;
	write_u16_be(sp + slen, RW_H2_SETTINGS_MAX_FRAME_SIZE);
	write_u32_be(sp + slen + 2, conn->local_settings.max_frame_size);
	slen += 6;
	if (conn->local_settings.max_header_list_size > 0) {
		write_u16_be(sp + slen, RW_H2_SETTINGS_MAX_HEADER_LIST_SIZE);
		write_u32_be(sp + slen + 2, conn->local_settings.max_header_list_size);
		slen += 6;
	}
	if (rw_h2_send_frame(conn, RW_H2_FRAME_SETTINGS, 0, 0, sp, slen) != 0) {
		h2_set_err(err, err_cap, "failed sending HTTP/2 SETTINGS frame");
		hpack_dyn_free(&conn->enc_dyn);
		hpack_dyn_free(&conn->dec_dyn);
		free(conn);
		return -1;
	}

	/* 3. Connection-level WINDOW_UPDATE (Chrome: 15663105). */
	if (conn->local_settings.conn_window_update > 0) {
		uint8_t wu[4];
		write_u32_be(wu, conn->local_settings.conn_window_update & 0x7fffffffu);
		if (rw_h2_send_frame(conn, RW_H2_FRAME_WINDOW_UPDATE, 0, 0, wu, 4) != 0) {
			h2_set_err(err, err_cap, "failed sending HTTP/2 WINDOW_UPDATE frame");
			hpack_dyn_free(&conn->enc_dyn);
			hpack_dyn_free(&conn->dec_dyn);
			free(conn);
			return -1;
		}
	}

	*out = conn;
	return 0;
}

void rw_h2_close(rw_h2_conn *conn) {
	if (!conn) return;
	if (conn->tls) {
		uint8_t goaway[8] = {0};
		rw_h2_send_frame(conn, RW_H2_FRAME_GOAWAY, 0, 0, goaway, sizeof(goaway));
		rw_tls_close(conn->tls);
		conn->tls = NULL;
	}
	hpack_dyn_free(&conn->enc_dyn);
	hpack_dyn_free(&conn->dec_dyn);
	free(conn);
}

/* ============================================================================
 * Chrome canonical header ordering
 * ============================================================================ */

static int chrome_header_rank(const char *lower_name) {
	static const char *const ORDER[] = {
		"cache-control",
		"sec-ch-ua",
		"sec-ch-ua-mobile",
		"sec-ch-ua-platform",
		"sec-ch-ua-full-version-list",
		"sec-ch-ua-arch",
		"sec-ch-ua-bitness",
		"sec-ch-ua-form-factor",
		"sec-ch-ua-model",
		"sec-ch-ua-platform-version",
		"sec-ch-ua-wow64",
		"upgrade-insecure-requests",
		"user-agent",
		"accept",
		"origin",
		"sec-fetch-site",
		"sec-fetch-mode",
		"sec-fetch-user",
		"sec-fetch-dest",
		"referer",
		"accept-encoding",
		"accept-language",
		"cookie",
		"priority",
		NULL
	};
	for (int i = 0; ORDER[i]; i++) {
		if (strcmp(lower_name, ORDER[i]) == 0) return i;
	}
	return 1000;
}

static int is_hop_by_hop_header(const char *lower_name) {
	return strcmp(lower_name, "connection") == 0 ||
	       strcmp(lower_name, "keep-alive") == 0 ||
	       strcmp(lower_name, "proxy-connection") == 0 ||
	       strcmp(lower_name, "transfer-encoding") == 0 ||
	       strcmp(lower_name, "upgrade") == 0 ||
	       strcmp(lower_name, "host") == 0 ||
	       strcmp(lower_name, "te") == 0 ||
	       lower_name[0] == ':';
}

typedef struct ordered_hdr {
	char *name;
	char *value;
	int rank;
	size_t orig_idx;
} ordered_hdr;

static int cmp_ordered_hdr(const void *a, const void *b) {
	const ordered_hdr *ha = (const ordered_hdr *)a;
	const ordered_hdr *hb = (const ordered_hdr *)b;
	if (ha->rank != hb->rank) return ha->rank - hb->rank;
	if (ha->orig_idx < hb->orig_idx) return -1;
	if (ha->orig_idx > hb->orig_idx) return 1;
	return 0;
}

/* ============================================================================
 * HTTP/2 request execution
 * ============================================================================ */

int rw_h2_request(rw_h2_conn *conn,
                  const char *method,
                  const char *scheme,
                  const char *authority,
                  const char *path,
                  const rw_h2_header *req_headers,
                  size_t req_header_count,
                  const uint8_t *req_body,
                  size_t req_body_len,
                  rw_h2_response *out) {
	if (!conn || !method || !scheme || !authority || !path || !out) return -1;
	memset(out, 0, sizeof(*out));

	uint32_t stream_id = conn->next_stream_id;
	conn->next_stream_id += 2;

	h2_buf hblock = {0};

	/*
	 * Pseudo-headers in Chrome's exact order: m,a,s,p
	 * (:method, :authority, :scheme, :path)
	 */
	if (hpack_encode_header(&conn->enc_dyn, &hblock, ":method", method, 0) != 0 ||
	    hpack_encode_header(&conn->enc_dyn, &hblock, ":authority", authority, 0) != 0 ||
	    hpack_encode_header(&conn->enc_dyn, &hblock, ":scheme", scheme, 0) != 0 ||
	    hpack_encode_header(&conn->enc_dyn, &hblock, ":path", path, 0) != 0) {
		h2_buf_free(&hblock);
		out->error = h2_strdup("HPACK encode failed for pseudo-headers");
		return -1;
	}

	/* Sort regular headers into Chrome's canonical wire order. */
	ordered_hdr *sorted = NULL;
	size_t scount = 0;
	if (req_header_count > 0 && req_headers) {
		sorted = (ordered_hdr *)calloc(req_header_count, sizeof(*sorted));
		if (!sorted) {
			h2_buf_free(&hblock);
			out->error = h2_strdup("OOM sorting headers");
			return -1;
		}
		for (size_t i = 0; i < req_header_count; i++) {
			if (!req_headers[i].name || !req_headers[i].value) continue;
			char *lname = h2_strndup_lower(req_headers[i].name, strlen(req_headers[i].name));
			if (!lname) continue;
			if (is_hop_by_hop_header(lname)) {
				free(lname);
				continue;
			}
			sorted[scount].name = lname;
			sorted[scount].value = h2_strdup(req_headers[i].value);
			sorted[scount].rank = chrome_header_rank(lname);
			sorted[scount].orig_idx = i;
			scount++;
		}
		qsort(sorted, scount, sizeof(*sorted), cmp_ordered_hdr);
		for (size_t i = 0; i < scount; i++) {
			int sensitive = strcmp(sorted[i].name, "authorization") == 0 ||
			                strcmp(sorted[i].name, "proxy-authorization") == 0;
			int rc = hpack_encode_header(&conn->enc_dyn, &hblock, sorted[i].name, sorted[i].value, sensitive);
			free(sorted[i].name);
			free(sorted[i].value);
			if (rc != 0) {
				for (size_t j = i + 1; j < scount; j++) {
					free(sorted[j].name);
					free(sorted[j].value);
				}
				free(sorted);
				h2_buf_free(&hblock);
				out->error = h2_strdup("HPACK encode failed for regular header");
				return -1;
			}
		}
		free(sorted);
	}

	/* Send HEADERS (+ CONTINUATION if block > peer_max_frame_size). */
	size_t off = 0;
	uint32_t max_frame = conn->peer_max_frame_size ? conn->peer_max_frame_size : RW_H2_DEFAULT_MAX_FRAME;
	int first = 1;
	while (off < hblock.len || first) {
		size_t chunk = hblock.len - off;
		if (chunk > max_frame) chunk = max_frame;
		int last = (off + chunk == hblock.len);
		uint8_t flags = 0;
		if (last) flags |= RW_H2_FLAG_END_HEADERS;
		if (first && (!req_body || req_body_len == 0)) flags |= RW_H2_FLAG_END_STREAM;
		uint8_t ftype = first ? RW_H2_FRAME_HEADERS : RW_H2_FRAME_CONTINUATION;
		if (rw_h2_send_frame(conn, ftype, flags, stream_id, hblock.data + off, (uint32_t)chunk) != 0) {
			h2_buf_free(&hblock);
			out->error = h2_strdup("failed sending HEADERS frame");
			return -1;
		}
		off += chunk;
		first = 0;
	}
	h2_buf_free(&hblock);

	/* Send DATA frames if request has a body (respecting flow control). */
	int64_t stream_send_window = conn->peer_initial_window;
	size_t body_off = 0;
	h2_buf frame_payload = {0};
	while (req_body && body_off < req_body_len) {
		while (conn->conn_send_window <= 0 || stream_send_window <= 0) {
			uint8_t ftype = 0, fflags = 0;
			uint32_t fsid = 0;
			if (rw_h2_read_frame(conn, &ftype, &fflags, &fsid, &frame_payload) != 0) {
				h2_buf_free(&frame_payload);
				out->error = h2_strdup("connection closed waiting for WINDOW_UPDATE");
				return -1;
			}
			if (ftype == RW_H2_FRAME_SETTINGS) {
				rw_h2_handle_settings(conn, fflags, frame_payload.data, frame_payload.len);
			} else if (ftype == RW_H2_FRAME_PING && !(fflags & RW_H2_FLAG_ACK) && frame_payload.len == 8) {
				rw_h2_send_frame(conn, RW_H2_FRAME_PING, RW_H2_FLAG_ACK, 0, frame_payload.data, 8);
			} else if (ftype == RW_H2_FRAME_WINDOW_UPDATE && frame_payload.len == 4) {
				uint32_t inc = read_u32_be(frame_payload.data) & 0x7fffffffu;
				if (fsid == 0)
					conn->conn_send_window += (int64_t)inc;
				else if (fsid == stream_id)
					stream_send_window += (int64_t)inc;
			} else if (ftype == RW_H2_FRAME_GOAWAY) {
				h2_buf_free(&frame_payload);
				out->error = h2_strdup("received GOAWAY while sending body");
				return -1;
			}
		}
		size_t remain = req_body_len - body_off;
		uint32_t limit = conn->peer_max_frame_size ? conn->peer_max_frame_size : RW_H2_DEFAULT_MAX_FRAME;
		if ((int64_t)limit > conn->conn_send_window) limit = (uint32_t)conn->conn_send_window;
		if ((int64_t)limit > stream_send_window) limit = (uint32_t)stream_send_window;
		size_t send_n = remain < limit ? remain : limit;
		uint8_t dflags = (body_off + send_n == req_body_len) ? RW_H2_FLAG_END_STREAM : 0;
		if (rw_h2_send_frame(conn, RW_H2_FRAME_DATA, dflags, stream_id, req_body + body_off, (uint32_t)send_n) != 0) {
			h2_buf_free(&frame_payload);
			out->error = h2_strdup("failed sending DATA frame");
			return -1;
		}
		body_off += send_n;
		conn->conn_send_window -= (int64_t)send_n;
		stream_send_window -= (int64_t)send_n;
	}

	/* Read response frames until END_STREAM on our stream. */
	h2_buf resp_hblock = {0};
	h2_buf resp_body = {0};
	int in_headers = 0;
	int headers_end_stream = 0;
	int done = 0;
	uint32_t recv_unacked_conn = 0;
	uint32_t recv_unacked_stream = 0;

	while (!done) {
		uint8_t ftype = 0, fflags = 0;
		uint32_t fsid = 0;
		if (rw_h2_read_frame(conn, &ftype, &fflags, &fsid, &frame_payload) != 0) {
			if (resp_body.len > 0 || out->status > 0) break;
			h2_buf_free(&frame_payload);
			h2_buf_free(&resp_hblock);
			h2_buf_free(&resp_body);
			out->error = h2_strdup("connection closed before response completed");
			return -1;
		}

		switch (ftype) {
			case RW_H2_FRAME_SETTINGS:
				if (rw_h2_handle_settings(conn, fflags, frame_payload.data, frame_payload.len) != 0) {
					h2_buf_free(&frame_payload);
					h2_buf_free(&resp_hblock);
					h2_buf_free(&resp_body);
					out->error = h2_strdup("invalid server SETTINGS frame");
					return -1;
				}
				break;

			case RW_H2_FRAME_PING:
				if (!(fflags & RW_H2_FLAG_ACK) && frame_payload.len == 8) {
					rw_h2_send_frame(conn, RW_H2_FRAME_PING, RW_H2_FLAG_ACK, 0, frame_payload.data, 8);
				}
				break;

			case RW_H2_FRAME_WINDOW_UPDATE:
				if (frame_payload.len == 4) {
					uint32_t inc = read_u32_be(frame_payload.data) & 0x7fffffffu;
					if (fsid == 0) conn->conn_send_window += (int64_t)inc;
				}
				break;

			case RW_H2_FRAME_HEADERS:
				if (fsid != stream_id) break;
				{
					const uint8_t *p = frame_payload.data;
					size_t plen = frame_payload.len;
					uint8_t pad = 0;
					if (fflags & RW_H2_FLAG_PADDED) {
						if (plen < 1) break;
						pad = p[0];
						p++;
						plen--;
					}
					if (fflags & RW_H2_FLAG_PRIORITY) {
						if (plen < 5) break;
						p += 5;
						plen -= 5;
					}
					if (pad > plen) break;
					plen -= pad;
					resp_hblock.len = 0;
					h2_buf_append(&resp_hblock, p, plen);
					headers_end_stream = (fflags & RW_H2_FLAG_END_STREAM) != 0;
					if (fflags & RW_H2_FLAG_END_HEADERS) {
						if (hpack_decode_block(&conn->dec_dyn, resp_hblock.data, resp_hblock.len, out) != 0) {
							h2_buf_free(&frame_payload);
							h2_buf_free(&resp_hblock);
							h2_buf_free(&resp_body);
							out->error = h2_strdup("HPACK decode failed");
							return -1;
						}
						if (headers_end_stream) done = 1;
						in_headers = 0;
					} else {
						in_headers = 1;
					}
				}
				break;

			case RW_H2_FRAME_CONTINUATION:
				if (fsid != stream_id || !in_headers) break;
				h2_buf_append(&resp_hblock, frame_payload.data, frame_payload.len);
				if (fflags & RW_H2_FLAG_END_HEADERS) {
					if (hpack_decode_block(&conn->dec_dyn, resp_hblock.data, resp_hblock.len, out) != 0) {
						h2_buf_free(&frame_payload);
						h2_buf_free(&resp_hblock);
						h2_buf_free(&resp_body);
						out->error = h2_strdup("HPACK decode failed after CONTINUATION");
						return -1;
					}
					if (headers_end_stream) done = 1;
					in_headers = 0;
				}
				break;

			case RW_H2_FRAME_DATA:
				if (fsid != stream_id) break;
				{
					const uint8_t *p = frame_payload.data;
					size_t plen = frame_payload.len;
					size_t raw_len = plen;
					uint8_t pad = 0;
					if (fflags & RW_H2_FLAG_PADDED) {
						if (plen < 1) break;
						pad = p[0];
						p++;
						plen--;
					}
					if (pad > plen) break;
					plen -= pad;
					if (plen > 0) h2_buf_append(&resp_body, p, plen);
					recv_unacked_conn += (uint32_t)raw_len;
					recv_unacked_stream += (uint32_t)raw_len;
					if (fflags & RW_H2_FLAG_END_STREAM) {
						done = 1;
					} else {
						if (recv_unacked_conn >= 65536u) {
							uint8_t wu[4];
							write_u32_be(wu, recv_unacked_conn);
							rw_h2_send_frame(conn, RW_H2_FRAME_WINDOW_UPDATE, 0, 0, wu, 4);
							recv_unacked_conn = 0;
						}
						if (recv_unacked_stream >= 65536u) {
							uint8_t wu[4];
							write_u32_be(wu, recv_unacked_stream);
							rw_h2_send_frame(conn, RW_H2_FRAME_WINDOW_UPDATE, 0, stream_id, wu, 4);
							recv_unacked_stream = 0;
						}
					}
				}
				break;

			case RW_H2_FRAME_RST_STREAM:
				if (fsid == stream_id) {
					uint32_t ecode = frame_payload.len >= 4 ? read_u32_be(frame_payload.data) : 0;
					char msg[64];
					snprintf(msg, sizeof(msg), "stream reset (code %u)", ecode);
					h2_buf_free(&frame_payload);
					h2_buf_free(&resp_hblock);
					h2_buf_free(&resp_body);
					out->error = h2_strdup(msg);
					return -1;
				}
				break;

			case RW_H2_FRAME_GOAWAY:
				done = 1;
				break;

			default:
				break;
		}
	}

	h2_buf_free(&frame_payload);
	h2_buf_free(&resp_hblock);
	out->body = resp_body.data;
	out->body_len = resp_body.len;
	return 0;
}

void rw_h2_response_free(rw_h2_response *res) {
	if (!res) return;
	for (size_t i = 0; i < res->header_count; i++) {
		free(res->headers[i].name);
		free(res->headers[i].value);
	}
	free(res->headers);
	free(res->body);
	free(res->error);
	memset(res, 0, sizeof(*res));
}

/* ============================================================================
 * Chrome request profile builders
 * ============================================================================ */

void rw_chrome_profile_default(rw_chrome_profile *p) {
	if (!p) return;
	memset(p, 0, sizeof(*p));
	p->major_version = "133";
	p->full_version = "133.0.6943.127";
	p->not_a_brand = "Not(A:Brand";
	p->not_a_brand_ver = "99";
	p->not_a_brand_full = "99.0.0.0";
	p->platform = "Linux";
	p->platform_version = "6.12.0";
	p->arch = "x86";
	p->bitness = "64";
	p->model = "";
	p->wow64 = "?0";
	p->form_factor = "Desktop";
	p->mobile = 0;
	p->user_agent =
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
		"(KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";
	p->accept_language = "en-US,en;q=0.9";
	p->accept_encoding = "gzip, deflate, br, zstd";
}

typedef struct hdr_list {
	rw_h2_header *items;
	size_t count;
	size_t cap;
} hdr_list;

static int hdr_list_push(hdr_list *l, const char *name, const char *value) {
	if (!name || !value) return 0;
	if (l->count + 1 > l->cap) {
		size_t ncap = l->cap ? l->cap * 2 : 24;
		rw_h2_header *p = (rw_h2_header *)realloc(l->items, ncap * sizeof(*p));
		if (!p) return -1;
		l->items = p;
		l->cap = ncap;
	}
	l->items[l->count].name = h2_strdup(name);
	l->items[l->count].value = h2_strdup(value);
	l->count++;
	return 0;
}

static void hdr_list_free(hdr_list *l) {
	rw_h2_headers_free(l->items, l->count);
	l->items = NULL;
	l->count = 0;
	l->cap = 0;
}

static int push_chrome_client_hints(hdr_list *l, const rw_chrome_profile *p, int high_entropy) {
	char buf[256];
	snprintf(buf, sizeof(buf),
	         "\"%s\";v=\"%s\", \"Chromium\";v=\"%s\", \"Google Chrome\";v=\"%s\"",
	         p->not_a_brand ? p->not_a_brand : "Not(A:Brand",
	         p->not_a_brand_ver ? p->not_a_brand_ver : "99",
	         p->major_version ? p->major_version : "133",
	         p->major_version ? p->major_version : "133");
	if (hdr_list_push(l, "sec-ch-ua", buf) != 0) return -1;
	if (hdr_list_push(l, "sec-ch-ua-mobile", p->mobile ? "?1" : "?0") != 0) return -1;
	snprintf(buf, sizeof(buf), "\"%s\"", p->platform ? p->platform : "Linux");
	if (hdr_list_push(l, "sec-ch-ua-platform", buf) != 0) return -1;

	if (high_entropy) {
		snprintf(buf, sizeof(buf),
		         "\"%s\";v=\"%s\", \"Chromium\";v=\"%s\", \"Google Chrome\";v=\"%s\"",
		         p->not_a_brand ? p->not_a_brand : "Not(A:Brand",
		         p->not_a_brand_full ? p->not_a_brand_full : "99.0.0.0",
		         p->full_version ? p->full_version : "133.0.6943.127",
		         p->full_version ? p->full_version : "133.0.6943.127");
		if (hdr_list_push(l, "sec-ch-ua-full-version-list", buf) != 0) return -1;
		snprintf(buf, sizeof(buf), "\"%s\"", p->arch ? p->arch : "x86");
		if (hdr_list_push(l, "sec-ch-ua-arch", buf) != 0) return -1;
		snprintf(buf, sizeof(buf), "\"%s\"", p->bitness ? p->bitness : "64");
		if (hdr_list_push(l, "sec-ch-ua-bitness", buf) != 0) return -1;
		snprintf(buf, sizeof(buf), "\"%s\"", p->form_factor ? p->form_factor : "Desktop");
		if (hdr_list_push(l, "sec-ch-ua-form-factor", buf) != 0) return -1;
		snprintf(buf, sizeof(buf), "\"%s\"", p->model ? p->model : "");
		if (hdr_list_push(l, "sec-ch-ua-model", buf) != 0) return -1;
		snprintf(buf, sizeof(buf), "\"%s\"", p->platform_version ? p->platform_version : "6.12.0");
		if (hdr_list_push(l, "sec-ch-ua-platform-version", buf) != 0) return -1;
		if (hdr_list_push(l, "sec-ch-ua-wow64", p->wow64 ? p->wow64 : "?0") != 0) return -1;
	}
	return 0;
}

int rw_h2_build_chrome_nav_headers(const rw_chrome_profile *profile_in,
                                   const char *sec_fetch_site,
                                   const char *referer,
                                   const char *cookie,
                                   int include_high_entropy_hints,
                                   rw_h2_header **out_headers,
                                   size_t *out_count) {
	if (!out_headers || !out_count) return -1;
	*out_headers = NULL;
	*out_count = 0;

	rw_chrome_profile def;
	const rw_chrome_profile *p = profile_in;
	if (!p) {
		rw_chrome_profile_default(&def);
		p = &def;
	}

	hdr_list l = {0};
	if (push_chrome_client_hints(&l, p, include_high_entropy_hints) != 0) goto fail;
	if (hdr_list_push(&l, "upgrade-insecure-requests", "1") != 0) goto fail;
	if (hdr_list_push(&l, "user-agent", p->user_agent ? p->user_agent : "") != 0) goto fail;
	if (hdr_list_push(&l, "accept",
	                  "text/html,application/xhtml+xml,application/xml;q=0.9,"
	                  "image/avif,image/webp,image/apng,*/*;q=0.8,"
	                  "application/signed-exchange;v=b3;q=0.7") != 0) goto fail;
	if (hdr_list_push(&l, "sec-fetch-site", sec_fetch_site ? sec_fetch_site : "none") != 0) goto fail;
	if (hdr_list_push(&l, "sec-fetch-mode", "navigate") != 0) goto fail;
	if (hdr_list_push(&l, "sec-fetch-user", "?1") != 0) goto fail;
	if (hdr_list_push(&l, "sec-fetch-dest", "document") != 0) goto fail;
	if (referer && *referer) {
		if (hdr_list_push(&l, "referer", referer) != 0) goto fail;
	}
	if (hdr_list_push(&l, "accept-encoding",
	                  p->accept_encoding ? p->accept_encoding : "gzip, deflate, br, zstd") != 0) goto fail;
	if (hdr_list_push(&l, "accept-language",
	                  p->accept_language ? p->accept_language : "en-US,en;q=0.9") != 0) goto fail;
	if (cookie && *cookie) {
		if (hdr_list_push(&l, "cookie", cookie) != 0) goto fail;
	}

	*out_headers = l.items;
	*out_count = l.count;
	return 0;

fail:
	hdr_list_free(&l);
	return -1;
}

int rw_h2_build_chrome_subresource_headers(const rw_chrome_profile *profile_in,
                                           const char *accept,
                                           const char *sec_fetch_site,
                                           const char *sec_fetch_mode,
                                           const char *sec_fetch_dest,
                                           const char *origin,
                                           const char *referer,
                                           const char *cookie,
                                           int include_high_entropy_hints,
                                           rw_h2_header **out_headers,
                                           size_t *out_count) {
	if (!out_headers || !out_count) return -1;
	*out_headers = NULL;
	*out_count = 0;

	rw_chrome_profile def;
	const rw_chrome_profile *p = profile_in;
	if (!p) {
		rw_chrome_profile_default(&def);
		p = &def;
	}

	hdr_list l = {0};
	if (push_chrome_client_hints(&l, p, include_high_entropy_hints) != 0) goto fail;
	if (hdr_list_push(&l, "user-agent", p->user_agent ? p->user_agent : "") != 0) goto fail;
	if (hdr_list_push(&l, "accept", accept ? accept : "*/*") != 0) goto fail;
	if (origin && *origin) {
		if (hdr_list_push(&l, "origin", origin) != 0) goto fail;
	}
	if (hdr_list_push(&l, "sec-fetch-site", sec_fetch_site ? sec_fetch_site : "same-origin") != 0) goto fail;
	if (hdr_list_push(&l, "sec-fetch-mode", sec_fetch_mode ? sec_fetch_mode : "cors") != 0) goto fail;
	if (hdr_list_push(&l, "sec-fetch-dest", sec_fetch_dest ? sec_fetch_dest : "empty") != 0) goto fail;
	if (referer && *referer) {
		if (hdr_list_push(&l, "referer", referer) != 0) goto fail;
	}
	if (hdr_list_push(&l, "accept-encoding",
	                  p->accept_encoding ? p->accept_encoding : "gzip, deflate, br, zstd") != 0) goto fail;
	if (hdr_list_push(&l, "accept-language",
	                  p->accept_language ? p->accept_language : "en-US,en;q=0.9") != 0) goto fail;
	if (cookie && *cookie) {
		if (hdr_list_push(&l, "cookie", cookie) != 0) goto fail;
	}

	*out_headers = l.items;
	*out_count = l.count;
	return 0;

fail:
	hdr_list_free(&l);
	return -1;
}

void rw_h2_headers_free(rw_h2_header *headers, size_t count) {
	if (!headers) return;
	for (size_t i = 0; i < count; i++) {
		free(headers[i].name);
		free(headers[i].value);
	}
	free(headers);
}

/* ============================================================================
 * One-shot URL helper
 * ============================================================================ */

static int parse_https_url(const char *url,
                           char *host, size_t host_cap,
                           int *port_out,
                           char *authority, size_t auth_cap,
                           char *path, size_t path_cap) {
	if (!url || strncasecmp(url, "https://", 8) != 0) return -1;
	const char *p = url + 8;
	const char *slash = strpbrk(p, "/?#");
	size_t auth_len = slash ? (size_t)(slash - p) : strlen(p);
	if (auth_len == 0 || auth_len >= auth_cap) return -1;
	memcpy(authority, p, auth_len);
	authority[auth_len] = '\0';

	if (p[0] == '[') {
		const char *rb = memchr(p, ']', auth_len);
		if (!rb) return -1;
		size_t hlen = (size_t)(rb - (p + 1));
		if (hlen == 0 || hlen >= host_cap) return -1;
		memcpy(host, p + 1, hlen);
		host[hlen] = '\0';
		*port_out = (rb + 1 < p + auth_len && rb[1] == ':') ? atoi(rb + 2) : 443;
	} else {
		const char *colon = memchr(p, ':', auth_len);
		size_t hlen = colon ? (size_t)(colon - p) : auth_len;
		if (hlen == 0 || hlen >= host_cap) return -1;
		memcpy(host, p, hlen);
		host[hlen] = '\0';
		*port_out = colon ? atoi(colon + 1) : 443;
	}
	if (*port_out <= 0 || *port_out > 65535) *port_out = 443;

	if (slash && slash[0] == '/') {
		const char *hash = strchr(slash, '#');
		size_t plen = hash ? (size_t)(hash - slash) : strlen(slash);
		if (plen >= path_cap) return -1;
		memcpy(path, slash, plen);
		path[plen] = '\0';
	} else if (slash && slash[0] == '?') {
		const char *hash = strchr(slash, '#');
		size_t qlen = hash ? (size_t)(hash - slash) : strlen(slash);
		if (qlen + 1 >= path_cap) return -1;
		path[0] = '/';
		memcpy(path + 1, slash, qlen);
		path[qlen + 1] = '\0';
	} else {
		snprintf(path, path_cap, "/");
	}
	return 0;
}

int rw_h2_fetch_url(rw_tls_ctx *tls_ctx,
                    const rw_h2_settings *settings,
                    const char *method,
                    const char *url,
                    const rw_h2_header *req_headers,
                    size_t req_header_count,
                    const uint8_t *req_body,
                    size_t req_body_len,
                    int timeout_ms,
                    rw_h2_response *out) {
	if (!tls_ctx || !method || !url || !out) return -1;
	memset(out, 0, sizeof(*out));

	char host[256], authority[300], path[4096], err[256];
	int port = 443;
	if (parse_https_url(url, host, sizeof(host), &port, authority, sizeof(authority), path, sizeof(path)) != 0) {
		out->error = h2_strdup("only https:// URLs are supported by rw_h2_fetch_url");
		return -1;
	}

	rw_tls_conn *tls = NULL;
	if (rw_tls_connect(tls_ctx, host, port, timeout_ms, &tls, err, sizeof(err)) != 0) {
		out->error = h2_strdup(err);
		return -1;
	}

	rw_h2_conn *h2 = NULL;
	if (rw_h2_connect(tls, settings, &h2, err, sizeof(err)) != 0) {
		rw_tls_close(tls);
		out->error = h2_strdup(err);
		return -1;
	}

	int rc = rw_h2_request(h2, method, "https", authority, path,
	                       req_headers, req_header_count,
	                       req_body, req_body_len, out);
	rw_h2_close(h2);
	return rc;
}
