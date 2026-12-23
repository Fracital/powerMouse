#include "rw_fetch.h"
#include "rw_v8.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <openssl/evp.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

#define RW_MAX_HTTP_HDR   16384
#define RW_MAX_WS_PAYLOAD (32 * 1024 * 1024)
#define RW_WS_GUID        "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

/* STomp WireProtocol v1 constants (src/vdom/WireProtocol.ts). */
#define WIRE_MAGIC_0      0x53 /* 'S' */
#define WIRE_MAGIC_1      0x57 /* 'W' */
#define WIRE_VERSION      1
#define WIRE_HEADER_BYTES 12
#define WIRE_OP_PING      0x0f
#define WIRE_OP_PONG      0x10
#define WIRE_OP_CUSTOM    0x7f

#define WIRE_TAG_UNDEFINED 0x00
#define WIRE_TAG_NULL      0x01
#define WIRE_TAG_FALSE     0x02
#define WIRE_TAG_TRUE      0x03
#define WIRE_TAG_INT32     0x04
#define WIRE_TAG_FLOAT64   0x05
#define WIRE_TAG_STRING    0x06
#define WIRE_TAG_STR_REF   0x07
#define WIRE_TAG_BYTES     0x08
#define WIRE_TAG_ARRAY     0x09
#define WIRE_TAG_OBJECT    0x0a

static volatile sig_atomic_t g_stop = 0;
static int g_listen_fd = -1;

typedef struct rw_session_entry {
	char id[128];
	rw_session_store *store;
	int active_conns;
	struct rw_session_entry *next;
} rw_session_entry;

static pthread_mutex_t g_sessions_mu = PTHREAD_MUTEX_INITIALIZER;
static rw_session_entry *g_sessions = NULL;
static size_t g_session_count = 0;
static size_t g_active_conns = 0;
static time_t g_start_time = 0;
static size_t g_max_conns = 48;

typedef struct rw_active_fd {
	int fd;
	struct rw_active_fd *next;
} rw_active_fd;

static pthread_mutex_t g_fds_mu = PTHREAD_MUTEX_INITIALIZER;
static rw_active_fd *g_active_fds = NULL;
static size_t g_live_threads = 0;
static pthread_cond_t g_threads_cv = PTHREAD_COND_INITIALIZER;

static void active_fd_add(int fd) {
	rw_active_fd *n = (rw_active_fd *)malloc(sizeof(*n));
	if (!n) return;
	n->fd = fd;
	pthread_mutex_lock(&g_fds_mu);
	n->next = g_active_fds;
	g_active_fds = n;
	g_live_threads++;
	pthread_mutex_unlock(&g_fds_mu);
}

static void active_fd_remove(int fd) {
	pthread_mutex_lock(&g_fds_mu);
	rw_active_fd **pp = &g_active_fds;
	while (*pp) {
		if ((*pp)->fd == fd) {
			rw_active_fd *victim = *pp;
			*pp = victim->next;
			free(victim);
			break;
		}
		pp = &(*pp)->next;
	}
	if (g_live_threads > 0) g_live_threads--;
	if (g_live_threads == 0) pthread_cond_broadcast(&g_threads_cv);
	pthread_mutex_unlock(&g_fds_mu);
}

static void shutdown_and_drain_conns(int timeout_ms) {
	pthread_mutex_lock(&g_fds_mu);
	for (rw_active_fd *cur = g_active_fds; cur; cur = cur->next) {
		shutdown(cur->fd, SHUT_RDWR);
	}
	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	ts.tv_sec += timeout_ms / 1000;
	ts.tv_nsec += (long)(timeout_ms % 1000) * 1000000L;
	if (ts.tv_nsec >= 1000000000L) {
		ts.tv_sec++;
		ts.tv_nsec -= 1000000000L;
	}
	while (g_live_threads > 0) {
		if (pthread_cond_timedwait(&g_threads_cv, &g_fds_mu, &ts) == ETIMEDOUT) {
			break;
		}
	}
	pthread_mutex_unlock(&g_fds_mu);
}

typedef struct rw_ws_conn {
	int fd;
	pthread_mutex_t send_mu;
	rw_session_entry *session;
	rw_v8_session *v8;
	int should_close;
} rw_ws_conn;

static void handle_signal(int sig) {
	(void)sig;
	g_stop = 1;
	if (g_listen_fd >= 0) {
		shutdown(g_listen_fd, SHUT_RDWR);
	}
}

static char *rw_sdup(const char *s) {
	if (!s) return NULL;
	size_t n = strlen(s);
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	memcpy(p, s, n + 1);
	return p;
}

static ssize_t read_all(int fd, void *buf, size_t n) {
	uint8_t *p = (uint8_t *)buf;
	size_t got = 0;
	while (got < n) {
		ssize_t r = recv(fd, p + got, n - got, 0);
		if (r < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (r == 0) return -1;
		got += (size_t)r;
	}
	return (ssize_t)got;
}

static int write_all(int fd, const void *buf, size_t n) {
	const uint8_t *p = (const uint8_t *)buf;
	size_t sent = 0;
	while (sent < n) {
		ssize_t w = send(fd, p + sent, n - sent, MSG_NOSIGNAL);
		if (w < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (w == 0) return -1;
		sent += (size_t)w;
	}
	return 0;
}

static int ws_send_frame(rw_ws_conn *conn, uint8_t opcode, const uint8_t *data, size_t len) {
	uint8_t hdr[10];
	size_t hlen = 0;
	hdr[0] = (uint8_t)(0x80 | (opcode & 0x0f));
	if (len < 126) {
		hdr[1] = (uint8_t)len;
		hlen = 2;
	} else if (len <= 0xffff) {
		hdr[1] = 126;
		hdr[2] = (uint8_t)((len >> 8) & 0xff);
		hdr[3] = (uint8_t)(len & 0xff);
		hlen = 4;
	} else {
		hdr[1] = 127;
		for (int i = 0; i < 8; i++) {
			hdr[2 + i] = (uint8_t)((len >> (56 - 8 * i)) & 0xff);
		}
		hlen = 10;
	}

	pthread_mutex_lock(&conn->send_mu);
	int rc = write_all(conn->fd, hdr, hlen);
	if (rc == 0 && len > 0) {
		rc = write_all(conn->fd, data, len);
	}
	pthread_mutex_unlock(&conn->send_mu);
	return rc;
}

static void v8_send_cb(void *user_data, const uint8_t *data, size_t len) {
	rw_ws_conn *conn = (rw_ws_conn *)user_data;
	if (!conn || !data) return;
	ws_send_frame(conn, 0x02, data, len);
}

static void v8_log_cb(void *user_data, int level, const char *msg) {
	(void)user_data;
	fprintf(stderr, "[rw-v8:%d] %s\n", level, msg ? msg : "");
}

static rw_session_entry *session_acquire(const char *id) {
	pthread_mutex_lock(&g_sessions_mu);
	rw_session_entry *e = g_sessions;
	while (e) {
		if (strcmp(e->id, id) == 0) {
			e->active_conns++;
			pthread_mutex_unlock(&g_sessions_mu);
			return e;
		}
		e = e->next;
	}

	e = (rw_session_entry *)calloc(1, sizeof(*e));
	if (!e) {
		pthread_mutex_unlock(&g_sessions_mu);
		return NULL;
	}
	snprintf(e->id, sizeof(e->id), "%s", id);
	e->store = rw_session_store_create();
	e->active_conns = 1;
	e->next = g_sessions;
	g_sessions = e;
	g_session_count++;
	pthread_mutex_unlock(&g_sessions_mu);
	return e;
}

static void session_release(rw_session_entry *e) {
	if (!e) return;
	pthread_mutex_lock(&g_sessions_mu);
	if (e->active_conns > 0) e->active_conns--;
	pthread_mutex_unlock(&g_sessions_mu);
}

static void run_bootstrap_if_set(rw_v8_session *v8) {
	if (!v8) return;
	const char *bootstrap = getenv("RW_BOOTSTRAP");
	if (!bootstrap || !*bootstrap) return;
	FILE *fp = fopen(bootstrap, "rb");
	if (!fp) return;
	fseek(fp, 0, SEEK_END);
	long fsz = ftell(fp);
	fseek(fp, 0, SEEK_SET);
	if (fsz > 0 && fsz < 16 * 1024 * 1024) {
		char *code = (char *)malloc((size_t)fsz + 1);
		if (code) {
			size_t rd = fread(code, 1, (size_t)fsz, fp);
			code[rd] = '\0';
			char err[512];
			if (rw_v8_eval_script(v8, code, bootstrap, err, sizeof(err)) != 0) {
				fprintf(stderr, "[rw-server] bootstrap error: %s\n", err);
			}
			free(code);
		}
	}
	fclose(fp);
}

static void sessions_destroy_all(void) {
	pthread_mutex_lock(&g_sessions_mu);
	rw_session_entry *e = g_sessions;
	g_sessions = NULL;
	g_session_count = 0;
	pthread_mutex_unlock(&g_sessions_mu);

	while (e) {
		rw_session_entry *next = e->next;
		rw_session_store_free(e->store);
		free(e);
		e = next;
	}
}

/* --- Minimal JSON helpers for RW_CTRL REMOTE_NAVIGATE --- */

typedef struct rw_strbuf {
	char *data;
	size_t len;
	size_t cap;
} rw_strbuf;

static int sb_reserve(rw_strbuf *sb, size_t add) {
	if (sb->len + add + 1 <= sb->cap) return 0;
	size_t ncap = sb->cap ? sb->cap * 2 : 512;
	while (ncap < sb->len + add + 1) ncap *= 2;
	char *nd = (char *)realloc(sb->data, ncap);
	if (!nd) return -1;
	sb->data = nd;
	sb->cap = ncap;
	return 0;
}

static int sb_append_mem(rw_strbuf *sb, const char *s, size_t n) {
	if (sb_reserve(sb, n) != 0) return -1;
	memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
	return 0;
}

static int sb_append_str(rw_strbuf *sb, const char *s) {
	return s ? sb_append_mem(sb, s, strlen(s)) : 0;
}

static int sb_append_json_str(rw_strbuf *sb, const char *s) {
	if (sb_append_mem(sb, "\"", 1) != 0) return -1;
	if (s) {
		for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
			if (*p == '"') sb_append_mem(sb, "\\\"", 2);
			else if (*p == '\\') sb_append_mem(sb, "\\\\", 2);
			else if (*p == '\b') sb_append_mem(sb, "\\b", 2);
			else if (*p == '\f') sb_append_mem(sb, "\\f", 2);
			else if (*p == '\n') sb_append_mem(sb, "\\n", 2);
			else if (*p == '\r') sb_append_mem(sb, "\\r", 2);
			else if (*p == '\t') sb_append_mem(sb, "\\t", 2);
			else if (*p < 0x20) {
				char esc[8];
				snprintf(esc, sizeof(esc), "\\u%04x", *p);
				sb_append_str(sb, esc);
			} else {
				sb_append_mem(sb, (const char *)p, 1);
			}
		}
	}
	return sb_append_mem(sb, "\"", 1);
}

static void json_skip_ws(const char **p, const char *end) {
	while (*p < end && isspace((unsigned char)**p)) (*p)++;
}

static char *json_parse_string(const char **p, const char *end) {
	json_skip_ws(p, end);
	if (*p >= end || **p != '"') return NULL;
	(*p)++;
	rw_strbuf sb = {0};
	while (*p < end && **p != '"') {
		if (**p == '\\' && *p + 1 < end) {
			(*p)++;
			char c = **p;
			if (c == 'n') sb_append_mem(&sb, "\n", 1);
			else if (c == 'r') sb_append_mem(&sb, "\r", 1);
			else if (c == 't') sb_append_mem(&sb, "\t", 1);
			else if (c == 'b') sb_append_mem(&sb, "\b", 1);
			else if (c == 'f') sb_append_mem(&sb, "\f", 1);
			else sb_append_mem(&sb, &c, 1);
			(*p)++;
		} else {
			sb_append_mem(&sb, *p, 1);
			(*p)++;
		}
	}
	if (*p < end && **p == '"') (*p)++;
	if (!sb.data) return rw_sdup("");
	return sb.data;
}

static void json_skip_value(const char **p, const char *end) {
	json_skip_ws(p, end);
	if (*p >= end) return;
	if (**p == '"') {
		free(json_parse_string(p, end));
	} else if (**p == '{') {
		(*p)++;
		json_skip_ws(p, end);
		while (*p < end && **p != '}') {
			free(json_parse_string(p, end));
			json_skip_ws(p, end);
			if (*p < end && **p == ':') (*p)++;
			json_skip_value(p, end);
			json_skip_ws(p, end);
			if (*p < end && **p == ',') (*p)++;
			json_skip_ws(p, end);
		}
		if (*p < end && **p == '}') (*p)++;
	} else if (**p == '[') {
		(*p)++;
		json_skip_ws(p, end);
		while (*p < end && **p != ']') {
			json_skip_value(p, end);
			json_skip_ws(p, end);
			if (*p < end && **p == ',') (*p)++;
			json_skip_ws(p, end);
		}
		if (*p < end && **p == ']') (*p)++;
	} else {
		while (*p < end && **p != ',' && **p != '}' && **p != ']' && !isspace((unsigned char)**p)) {
			(*p)++;
		}
	}
}

typedef struct rw_nav_req {
	char *kind;
	char *url;
	char *method;
	rw_header *headers;
	size_t header_count;
	size_t header_cap;
	int has_sec_fetch_mode;
} rw_nav_req;

static void nav_req_add_header(rw_nav_req *req, char *name, char *value) {
	if (!name) {
		free(value);
		return;
	}
	if (strcasecmp(name, "sec-fetch-mode") == 0) {
		req->has_sec_fetch_mode = 1;
	}
	if (req->header_count == req->header_cap) {
		size_t ncap = req->header_cap ? req->header_cap * 2 : 16;
		rw_header *nh = (rw_header *)realloc(req->headers, ncap * sizeof(*nh));
		if (!nh) {
			free(name);
			free(value);
			return;
		}
		req->headers = nh;
		req->header_cap = ncap;
	}
	req->headers[req->header_count].name = name;
	req->headers[req->header_count].value = value ? value : rw_sdup("");
	req->header_count++;
}

static void nav_req_free(rw_nav_req *req) {
	free(req->kind);
	free(req->url);
	free(req->method);
	for (size_t i = 0; i < req->header_count; i++) {
		free(req->headers[i].name);
		free(req->headers[i].value);
	}
	free(req->headers);
	memset(req, 0, sizeof(*req));
}

static int parse_nav_json(const char *json, size_t len, rw_nav_req *req) {
	memset(req, 0, sizeof(*req));
	const char *p = json;
	const char *end = json + len;
	json_skip_ws(&p, end);
	if (p >= end || *p != '{') return -1;
	p++;
	json_skip_ws(&p, end);
	while (p < end && *p != '}') {
		char *key = json_parse_string(&p, end);
		if (!key) break;
		json_skip_ws(&p, end);
		if (p < end && *p == ':') p++;
		json_skip_ws(&p, end);

		if (strcmp(key, "kind") == 0 || strcmp(key, "type") == 0) {
			char *val = json_parse_string(&p, end);
			if (val && !req->kind) req->kind = val;
			else free(val);
		} else if (strcmp(key, "url") == 0) {
			free(req->url);
			req->url = json_parse_string(&p, end);
		} else if (strcmp(key, "method") == 0) {
			free(req->method);
			req->method = json_parse_string(&p, end);
		} else if (strcmp(key, "userAgent") == 0) {
			char *ua = json_parse_string(&p, end);
			if (ua && *ua) nav_req_add_header(req, rw_sdup("User-Agent"), ua);
			else free(ua);
		} else if (strcmp(key, "headers") == 0 && p < end && *p == '{') {
			p++;
			json_skip_ws(&p, end);
			while (p < end && *p != '}') {
				char *hk = json_parse_string(&p, end);
				json_skip_ws(&p, end);
				if (p < end && *p == ':') p++;
				json_skip_ws(&p, end);
				if (p < end && *p == '"') {
					char *hv = json_parse_string(&p, end);
					nav_req_add_header(req, hk, hv);
				} else {
					free(hk);
					json_skip_value(&p, end);
				}
				json_skip_ws(&p, end);
				if (p < end && *p == ',') p++;
				json_skip_ws(&p, end);
			}
			if (p < end && *p == '}') p++;
		} else {
			json_skip_value(&p, end);
		}
		free(key);
		json_skip_ws(&p, end);
		if (p < end && *p == ',') p++;
		json_skip_ws(&p, end);
	}
	return 0;
}

static char *build_nav_result_json(const rw_fetch_result *res, int rc) {
	rw_strbuf sb = {0};
	sb_append_str(&sb, "{\"kind\":\"REMOTE_NAVIGATE_RESULT\",\"ok\":");
	sb_append_str(&sb, (rc == 0 && res->status >= 200 && res->status < 300) ? "true" : "false");
	char num[64];
	snprintf(num, sizeof(num), ",\"status\":%ld,\"statusText\":", res->status);
	sb_append_str(&sb, num);
	sb_append_json_str(&sb, res->status_text ? res->status_text : "");
	sb_append_str(&sb, ",\"finalUrl\":");
	sb_append_json_str(&sb, res->final_url ? res->final_url : "");
	sb_append_str(&sb, ",\"headers\":{");
	for (size_t i = 0; i < res->header_count; i++) {
		if (i > 0) sb_append_mem(&sb, ",", 1);
		sb_append_json_str(&sb, res->headers[i].name ? res->headers[i].name : "");
		sb_append_mem(&sb, ":", 1);
		sb_append_json_str(&sb, res->headers[i].value ? res->headers[i].value : "");
	}
	sb_append_str(&sb, "},\"body\":");
	if (res->body && res->body_len > 0) {
		char *bcopy = (char *)malloc(res->body_len + 1);
		if (bcopy) {
			memcpy(bcopy, res->body, res->body_len);
			bcopy[res->body_len] = '\0';
			sb_append_json_str(&sb, bcopy);
			free(bcopy);
		} else {
			sb_append_str(&sb, "\"\"");
		}
	} else {
		sb_append_str(&sb, "\"\"");
	}
	sb_append_str(&sb, ",\"error\":");
	if (res->error) sb_append_json_str(&sb, res->error);
	else sb_append_str(&sb, "null");
	sb_append_mem(&sb, "}", 1);
	return sb.data;
}

/* --- Minimal WireProtocol v1 (SW\x01) encoder/decoder --- */

typedef struct wp_buf {
	uint8_t *data;
	size_t len;
	size_t cap;
} wp_buf;

static int wp_reserve(wp_buf *b, size_t add) {
	if (b->len + add <= b->cap) return 0;
	size_t ncap = b->cap ? b->cap * 2 : 256;
	while (ncap < b->len + add) ncap *= 2;
	uint8_t *nd = (uint8_t *)realloc(b->data, ncap);
	if (!nd) return -1;
	b->data = nd;
	b->cap = ncap;
	return 0;
}

static void wp_u8(wp_buf *b, uint8_t v) {
	if (wp_reserve(b, 1) == 0) b->data[b->len++] = v;
}

static void wp_varuint(wp_buf *b, size_t v) {
	do {
		uint8_t byte = (uint8_t)(v & 0x7f);
		v >>= 7;
		if (v) byte |= 0x80;
		wp_u8(b, byte);
	} while (v);
}

static void wp_zigzag(wp_buf *b, int32_t v) {
	uint32_t zz = (uint32_t)((v << 1) ^ (v >> 31));
	wp_varuint(b, zz);
}

static void wp_str_tagged(wp_buf *b, const char *s) {
	size_t n = s ? strlen(s) : 0;
	wp_u8(b, WIRE_TAG_STRING);
	wp_varuint(b, n);
	if (n > 0 && wp_reserve(b, n) == 0) {
		memcpy(b->data + b->len, s, n);
		b->len += n;
	}
}

static void wp_bytes_tagged(wp_buf *b, const uint8_t *data, size_t n) {
	wp_u8(b, WIRE_TAG_BYTES);
	wp_varuint(b, n);
	if (n > 0 && wp_reserve(b, n) == 0) {
		memcpy(b->data + b->len, data, n);
		b->len += n;
	}
}

static void wp_write_header(wp_buf *b, uint8_t opcode, uint16_t seq) {
	uint32_t raw_len = (uint32_t)(b->len - WIRE_HEADER_BYTES);
	b->data[0] = WIRE_MAGIC_0;
	b->data[1] = WIRE_MAGIC_1;
	b->data[2] = WIRE_VERSION;
	b->data[3] = 0;
	b->data[4] = opcode;
	b->data[5] = 0;
	b->data[6] = (uint8_t)(seq & 0xff);
	b->data[7] = (uint8_t)((seq >> 8) & 0xff);
	b->data[8] = (uint8_t)(raw_len & 0xff);
	b->data[9] = (uint8_t)((raw_len >> 8) & 0xff);
	b->data[10] = (uint8_t)((raw_len >> 16) & 0xff);
	b->data[11] = (uint8_t)((raw_len >> 24) & 0xff);
}

typedef struct wp_reader {
	const uint8_t *buf;
	size_t len;
	size_t pos;
	char **strings;
	size_t str_count;
	size_t str_cap;
} wp_reader;

static void wpr_free(wp_reader *r) {
	for (size_t i = 0; i < r->str_count; i++) free(r->strings[i]);
	free(r->strings);
	memset(r, 0, sizeof(*r));
}

static int wpr_u8(wp_reader *r, uint8_t *out) {
	if (r->pos >= r->len) return -1;
	*out = r->buf[r->pos++];
	return 0;
}

static int wpr_varuint(wp_reader *r, size_t *out) {
	size_t result = 0;
	unsigned shift = 0;
	while (shift < 35) {
		uint8_t b = 0;
		if (wpr_u8(r, &b) != 0) return -1;
		result |= ((size_t)(b & 0x7f)) << shift;
		if ((b & 0x80) == 0) {
			*out = result;
			return 0;
		}
		shift += 7;
	}
	return -1;
}

static char *wpr_string_after_tag(wp_reader *r, uint8_t tag) {
	if (tag == WIRE_TAG_STR_REF) {
		size_t id = 0;
		if (wpr_varuint(r, &id) != 0 || id >= r->str_count) return NULL;
		return rw_sdup(r->strings[id]);
	}
	if (tag != WIRE_TAG_STRING) return NULL;
	size_t slen = 0;
	if (wpr_varuint(r, &slen) != 0 || slen > r->len - r->pos) return NULL;
	char *s = (char *)malloc(slen + 1);
	if (!s) return NULL;
	memcpy(s, r->buf + r->pos, slen);
	s[slen] = '\0';
	r->pos += slen;
	if (slen <= 256) {
		if (r->str_count == r->str_cap) {
			size_t ncap = r->str_cap ? r->str_cap * 2 : 16;
			char **ns = (char **)realloc(r->strings, ncap * sizeof(*ns));
			if (ns) {
				r->strings = ns;
				r->str_cap = ncap;
			}
		}
		if (r->str_count < r->str_cap) {
			r->strings[r->str_count++] = rw_sdup(s);
		}
	}
	return s;
}

static int wpr_skip_value(wp_reader *r) {
	uint8_t tag = 0;
	if (wpr_u8(r, &tag) != 0) return -1;
	switch (tag) {
		case WIRE_TAG_UNDEFINED:
		case WIRE_TAG_NULL:
		case WIRE_TAG_FALSE:
		case WIRE_TAG_TRUE:
			return 0;
		case WIRE_TAG_INT32: {
			size_t v = 0;
			return wpr_varuint(r, &v);
		}
		case WIRE_TAG_FLOAT64:
			if (r->len - r->pos < 8) return -1;
			r->pos += 8;
			return 0;
		case WIRE_TAG_STRING:
		case WIRE_TAG_STR_REF: {
			char *s = wpr_string_after_tag(r, tag);
			if (!s) return -1;
			free(s);
			return 0;
		}
		case WIRE_TAG_BYTES: {
			size_t n = 0;
			if (wpr_varuint(r, &n) != 0 || n > r->len - r->pos) return -1;
			r->pos += n;
			return 0;
		}
		case WIRE_TAG_ARRAY: {
			size_t n = 0;
			if (wpr_varuint(r, &n) != 0) return -1;
			for (size_t i = 0; i < n; i++) {
				if (wpr_skip_value(r) != 0) return -1;
			}
			return 0;
		}
		case WIRE_TAG_OBJECT: {
			size_t n = 0;
			if (wpr_varuint(r, &n) != 0) return -1;
			for (size_t i = 0; i < n; i++) {
				uint8_t kt = 0;
				if (wpr_u8(r, &kt) != 0) return -1;
				char *k = wpr_string_after_tag(r, kt);
				if (!k) return -1;
				free(k);
				if (wpr_skip_value(r) != 0) return -1;
			}
			return 0;
		}
		default:
			return -1;
	}
}

static int parse_nav_wire(wp_reader *r, rw_nav_req *req) {
	memset(req, 0, sizeof(*req));
	uint8_t tag = 0;
	if (wpr_u8(r, &tag) != 0 || tag != WIRE_TAG_OBJECT) return -1;
	size_t count = 0;
	if (wpr_varuint(r, &count) != 0) return -1;
	for (size_t i = 0; i < count; i++) {
		uint8_t kt = 0;
		if (wpr_u8(r, &kt) != 0) return -1;
		char *key = wpr_string_after_tag(r, kt);
		if (!key) return -1;

		if (strcmp(key, "kind") == 0 || strcmp(key, "type") == 0) {
			uint8_t vt = 0;
			if (wpr_u8(r, &vt) != 0) { free(key); return -1; }
			if (vt == WIRE_TAG_STRING || vt == WIRE_TAG_STR_REF) {
				char *v = wpr_string_after_tag(r, vt);
				if (v && !req->kind) req->kind = v;
				else free(v);
			}
		} else if (strcmp(key, "url") == 0) {
			uint8_t vt = 0;
			if (wpr_u8(r, &vt) != 0) { free(key); return -1; }
			free(req->url);
			req->url = wpr_string_after_tag(r, vt);
		} else if (strcmp(key, "method") == 0) {
			uint8_t vt = 0;
			if (wpr_u8(r, &vt) != 0) { free(key); return -1; }
			free(req->method);
			req->method = wpr_string_after_tag(r, vt);
		} else if (strcmp(key, "userAgent") == 0) {
			uint8_t vt = 0;
			if (wpr_u8(r, &vt) != 0) { free(key); return -1; }
			char *ua = wpr_string_after_tag(r, vt);
			if (ua && *ua) nav_req_add_header(req, rw_sdup("User-Agent"), ua);
			else free(ua);
		} else if (strcmp(key, "headers") == 0) {
			uint8_t vt = 0;
			if (wpr_u8(r, &vt) != 0) { free(key); return -1; }
			if (vt == WIRE_TAG_OBJECT) {
				size_t hc = 0;
				if (wpr_varuint(r, &hc) != 0) { free(key); return -1; }
				for (size_t j = 0; j < hc; j++) {
					uint8_t hkt = 0;
					if (wpr_u8(r, &hkt) != 0) { free(key); return -1; }
					char *hk = wpr_string_after_tag(r, hkt);
					uint8_t hvt = 0;
					if (wpr_u8(r, &hvt) != 0) { free(hk); free(key); return -1; }
					if (hvt == WIRE_TAG_STRING || hvt == WIRE_TAG_STR_REF) {
						char *hv = wpr_string_after_tag(r, hvt);
						nav_req_add_header(req, hk, hv);
					} else {
						free(hk);
					}
				}
			}
		} else {
			if (wpr_skip_value(r) != 0) { free(key); return -1; }
		}
		free(key);
	}
	return 0;
}

static void handle_navigate(rw_ws_conn *conn,
                            rw_nav_req *req,
                            int as_wire,
                            uint16_t seq) {
	if (!req->has_sec_fetch_mode) {
		nav_req_add_header(req, rw_sdup("Sec-Fetch-Mode"), rw_sdup("navigate"));
	}
	rw_fetch_result res;
	int rc = rw_fetch(conn->session->store,
	                  req->method ? req->method : "GET",
	                  req->url,
	                  req->headers,
	                  req->header_count,
	                  NULL,
	                  0,
	                  &res);

	if (as_wire) {
		wp_buf b = {0};
		wp_reserve(&b, WIRE_HEADER_BYTES + 256);
		b.len = WIRE_HEADER_BYTES;
		wp_u8(&b, WIRE_TAG_OBJECT);
		wp_varuint(&b, 8);

		wp_str_tagged(&b, "kind");
		wp_str_tagged(&b, "REMOTE_NAVIGATE_RESULT");

		wp_str_tagged(&b, "ok");
		wp_u8(&b, (rc == 0 && res.status >= 200 && res.status < 300) ? WIRE_TAG_TRUE : WIRE_TAG_FALSE);

		wp_str_tagged(&b, "status");
		wp_u8(&b, WIRE_TAG_INT32);
		wp_zigzag(&b, (int32_t)res.status);

		wp_str_tagged(&b, "statusText");
		wp_str_tagged(&b, res.status_text ? res.status_text : "");

		wp_str_tagged(&b, "finalUrl");
		wp_str_tagged(&b, res.final_url ? res.final_url : "");

		wp_str_tagged(&b, "headers");
		wp_u8(&b, WIRE_TAG_OBJECT);
		wp_varuint(&b, res.header_count);
		for (size_t i = 0; i < res.header_count; i++) {
			wp_str_tagged(&b, res.headers[i].name ? res.headers[i].name : "");
			wp_str_tagged(&b, res.headers[i].value ? res.headers[i].value : "");
		}

		wp_str_tagged(&b, "body");
		wp_bytes_tagged(&b, res.body, res.body_len);

		wp_str_tagged(&b, "error");
		if (res.error) wp_str_tagged(&b, res.error);
		else wp_u8(&b, WIRE_TAG_NULL);

		wp_write_header(&b, WIRE_OP_CUSTOM, seq);
		ws_send_frame(conn, 0x02, b.data, b.len);
		free(b.data);
	} else {
		char *json = build_nav_result_json(&res, rc);
		if (json) {
			ws_send_frame(conn, 0x02, (const uint8_t *)json, strlen(json));
			free(json);
		}
	}

	rw_fetch_result_free(&res);
}

static void handle_binary_message(rw_ws_conn *conn, const uint8_t *data, size_t len) {
	/* Fast-path WireProtocol PING and DISPOSE directly on the WS I/O thread
	 * so heartbeats stay sub-ms while V8 executes heavy page bundles, and
	 * DISPOSE immediately tears down the WebSocket and its V8 isolate. */
	if (len >= WIRE_HEADER_BYTES &&
	    data[0] == WIRE_MAGIC_0 &&
	    data[1] == WIRE_MAGIC_1 &&
	    data[2] == WIRE_VERSION) {
		uint8_t opcode = data[4];
		uint16_t seq = (uint16_t)(data[6] | ((uint16_t)data[7] << 8));
		if (opcode == WIRE_OP_PING) {
			wp_buf b = {0};
			wp_reserve(&b, WIRE_HEADER_BYTES + 1);
			b.len = WIRE_HEADER_BYTES;
			wp_u8(&b, WIRE_TAG_NULL);
			wp_write_header(&b, WIRE_OP_PONG, seq);
			ws_send_frame(conn, 0x02, b.data, b.len);
			free(b.data);
			return;
		}
		if (opcode == 0x11) { /* WIRE_OP_DISPOSE */
			if (conn->v8) {
				int ignored = 0;
				rw_v8_dispatch_binary(conn->v8, data, len, &ignored);
			}
			uint8_t close_body[2] = {0x03, 0xe8};
			ws_send_frame(conn, 0x08, close_body, 2);
			conn->should_close = 1;
			return;
		}
	}

	int handled = 0;
	if (conn->v8) {
		rw_v8_dispatch_binary(conn->v8, data, len, &handled);
		if (handled) return;
	}

	/* Check WireProtocol v1 (SW\x01). */
	if (len >= WIRE_HEADER_BYTES &&
	    data[0] == WIRE_MAGIC_0 &&
	    data[1] == WIRE_MAGIC_1 &&
	    data[2] == WIRE_VERSION) {
		uint8_t opcode = data[4];
		uint16_t seq = (uint16_t)(data[6] | ((uint16_t)data[7] << 8));
		if (opcode == WIRE_OP_CUSTOM) {
			wp_reader r = {.buf = data, .len = len, .pos = WIRE_HEADER_BYTES};
			rw_nav_req req;
			if (parse_nav_wire(&r, &req) == 0 &&
			    req.kind &&
			    strcmp(req.kind, "REMOTE_NAVIGATE") == 0 &&
			    req.url && *req.url) {
				handle_navigate(conn, &req, 1, seq);
			}
			nav_req_free(&req);
			wpr_free(&r);
			return;
		}
	}

	/* Check RW_CTRL: JSON or raw JSON object. */
	const char *json = NULL;
	size_t jlen = 0;
	if (len > 8 && memcmp(data, "RW_CTRL:", 8) == 0) {
		json = (const char *)(data + 8);
		jlen = len - 8;
	} else if (len > 1 && data[0] == '{') {
		json = (const char *)data;
		jlen = len;
	}

	if (json) {
		rw_nav_req req;
		if (parse_nav_json(json, jlen, &req) == 0 &&
		    req.kind &&
		    strcmp(req.kind, "REMOTE_NAVIGATE") == 0 &&
		    req.url && *req.url) {
			handle_navigate(conn, &req, 0, 0);
		}
		nav_req_free(&req);
	}
}

static int compute_ws_accept(const char *client_key, char *out, size_t out_cap) {
	if (!client_key || out_cap < 32) return -1;
	size_t klen = strlen(client_key);
	size_t glen = strlen(RW_WS_GUID);
	char *combined = (char *)malloc(klen + glen + 1);
	if (!combined) return -1;
	memcpy(combined, client_key, klen);
	memcpy(combined + klen, RW_WS_GUID, glen + 1);

	unsigned char digest[EVP_MAX_MD_SIZE];
	unsigned int dlen = 0;
	int ok = EVP_Digest(combined, klen + glen, digest, &dlen, EVP_sha1(), NULL);
	free(combined);
	if (!ok || dlen != 20) return -1;

	int n = EVP_EncodeBlock((unsigned char *)out, digest, (int)dlen);
	if (n < 0 || (size_t)n >= out_cap) return -1;
	out[n] = '\0';
	return 0;
}

static void extract_header(const char *hdrs, const char *name, char *out, size_t out_cap) {
	out[0] = '\0';
	size_t nlen = strlen(name);
	const char *line = hdrs;
	while (line && *line) {
		const char *eol = strstr(line, "\r\n");
		size_t llen = eol ? (size_t)(eol - line) : strlen(line);
		if (llen > nlen && strncasecmp(line, name, nlen) == 0 && line[nlen] == ':') {
			const char *val = line + nlen + 1;
			while (val < line + llen && (*val == ' ' || *val == '\t')) val++;
			size_t vlen = (size_t)((line + llen) - val);
			while (vlen > 0 && (val[vlen - 1] == ' ' || val[vlen - 1] == '\t')) vlen--;
			if (vlen >= out_cap) vlen = out_cap - 1;
			memcpy(out, val, vlen);
			out[vlen] = '\0';
			return;
		}
		if (!eol) break;
		line = eol + 2;
	}
}

static void extract_query_param(const char *target, const char *key, char *out, size_t out_cap) {
	out[0] = '\0';
	const char *q = strchr(target, '?');
	if (!q) return;
	q++;
	size_t klen = strlen(key);
	while (*q) {
		const char *amp = strchr(q, '&');
		size_t plen = amp ? (size_t)(amp - q) : strlen(q);
		if (plen > klen + 1 && strncmp(q, key, klen) == 0 && q[klen] == '=') {
			const char *val = q + klen + 1;
			size_t vlen = plen - klen - 1;
			if (vlen >= out_cap) vlen = out_cap - 1;
			memcpy(out, val, vlen);
			out[vlen] = '\0';
			return;
		}
		if (!amp) break;
		q = amp + 1;
	}
}

static void send_http_json(int fd, int status, const char *status_text, const char *json) {
	char hdr[512];
	size_t blen = strlen(json);
	int hlen = snprintf(hdr, sizeof(hdr),
	                    "HTTP/1.1 %d %s\r\n"
	                    "Content-Type: application/json\r\n"
	                    "Content-Length: %zu\r\n"
	                    "Connection: close\r\n\r\n",
	                    status, status_text, blen);
	if (hlen > 0) {
		write_all(fd, hdr, (size_t)hlen);
		write_all(fd, json, blen);
	}
}

static void run_ws_loop(rw_ws_conn *conn) {
	uint8_t *frag_buf = NULL;
	size_t frag_len = 0;
	uint8_t frag_op = 0;

	for (;;) {
		if (g_stop) break;
		uint8_t hdr[2];
		if (read_all(conn->fd, hdr, 2) < 0) break;

		uint8_t fin = (hdr[0] >> 7) & 1;
		uint8_t opcode = hdr[0] & 0x0f;
		uint8_t masked = (hdr[1] >> 7) & 1;
		uint64_t plen = hdr[1] & 0x7f;

		if (plen == 126) {
			uint8_t ext[2];
			if (read_all(conn->fd, ext, 2) < 0) break;
			plen = ((uint64_t)ext[0] << 8) | (uint64_t)ext[1];
		} else if (plen == 127) {
			uint8_t ext[8];
			if (read_all(conn->fd, ext, 8) < 0) break;
			plen = 0;
			for (int i = 0; i < 8; i++) {
				plen = (plen << 8) | (uint64_t)ext[i];
			}
		}

		if (plen > RW_MAX_WS_PAYLOAD) break;

		uint8_t mask[4] = {0};
		if (masked) {
			if (read_all(conn->fd, mask, 4) < 0) break;
		}

		uint8_t *payload = NULL;
		if (plen > 0) {
			payload = (uint8_t *)malloc((size_t)plen);
			if (!payload) break;
			if (read_all(conn->fd, payload, (size_t)plen) < 0) {
				free(payload);
				break;
			}
			if (masked) {
				for (uint64_t i = 0; i < plen; i++) {
					payload[i] ^= mask[i & 3];
				}
			}
		}

		if (opcode == 0x08) { /* CLOSE */
			uint8_t close_body[2] = {0x03, 0xe8}; /* 1000 normal */
			ws_send_frame(conn, 0x08, close_body, 2);
			free(payload);
			break;
		} else if (opcode == 0x09) { /* PING */
			ws_send_frame(conn, 0x0a, payload, (size_t)plen);
			free(payload);
		} else if (opcode == 0x0a) { /* PONG */
			free(payload);
		} else if (opcode == 0x00 || opcode == 0x01 || opcode == 0x02) {
			if (opcode != 0x00) {
				free(frag_buf);
				frag_buf = payload;
				frag_len = (size_t)plen;
				frag_op = opcode;
				payload = NULL;
			} else if (plen > 0) {
				uint8_t *nb = (uint8_t *)realloc(frag_buf, frag_len + (size_t)plen);
				if (!nb) {
					free(payload);
					break;
				}
				frag_buf = nb;
				memcpy(frag_buf + frag_len, payload, (size_t)plen);
				frag_len += (size_t)plen;
				free(payload);
			}

			if (fin) {
				if (frag_op == 0x02 || frag_op == 0x01) {
					handle_binary_message(conn, frag_buf, frag_len);
				}
				free(frag_buf);
				frag_buf = NULL;
				frag_len = 0;
				frag_op = 0;
				if (conn->should_close) break;
			}
		} else {
			free(payload);
		}
	}

	free(frag_buf);
}

static void *conn_thread(void *arg) {
	int fd = *(int *)arg;
	free(arg);
	active_fd_add(fd);

	int one = 1;
	setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));

	char buf[RW_MAX_HTTP_HDR + 1];
	size_t used = 0;
	const char *hdr_end = NULL;
	while (used < RW_MAX_HTTP_HDR) {
		ssize_t r = recv(fd, buf + used, RW_MAX_HTTP_HDR - used, 0);
		if (r <= 0) {
			close(fd);
			active_fd_remove(fd);
			return NULL;
		}
		used += (size_t)r;
		buf[used] = '\0';
		hdr_end = strstr(buf, "\r\n\r\n");
		if (hdr_end) break;
	}
	if (!hdr_end) {
		close(fd);
		active_fd_remove(fd);
		return NULL;
	}

	char method[16] = {0}, target[1024] = {0};
	if (sscanf(buf, "%15s %1023s", method, target) != 2) {
		send_http_json(fd, 400, "Bad Request", "{\"ok\":false,\"error\":\"bad request\"}");
		close(fd);
		active_fd_remove(fd);
		return NULL;
	}

	char path[1024];
	snprintf(path, sizeof(path), "%s", target);
	char *qmark = strchr(path, '?');
	if (qmark) *qmark = '\0';

	if (strcmp(method, "GET") == 0 &&
	    (strcmp(path, "/health") == 0 || strcmp(path, "/_rw/health") == 0)) {
		char json[256];
		pthread_mutex_lock(&g_sessions_mu);
		size_t active = g_active_conns;
		size_t sess_n = g_session_count;
		pthread_mutex_unlock(&g_sessions_mu);
		long up = g_start_time ? (long)(time(NULL) - g_start_time) : 0;
		const char *eng = getenv("STOMP_RW_ENGINE");
		const char *eng_name = (eng && strcmp(eng, "v8") == 0) ? "c11-v8" : "c11-js2wasm";
		snprintf(json, sizeof(json),
		         "{\"ok\":true,\"engine\":\"%s\",\"sessions\":%zu,\"activeConnections\":%zu,\"rssMb\":%zu,\"uptimeSec\":%ld}",
		         eng_name, sess_n, active, rw_fetch_get_rss_mb(), up);
		send_http_json(fd, 200, "OK", json);
		close(fd);
		active_fd_remove(fd);
		return NULL;
	}

	if (strcmp(method, "GET") == 0 && strcmp(path, "/_rw") == 0) {
		char upgrade[128], ws_key[256];
		extract_header(buf, "Upgrade", upgrade, sizeof(upgrade));
		extract_header(buf, "Sec-WebSocket-Key", ws_key, sizeof(ws_key));
		if (strcasecmp(upgrade, "websocket") != 0 || !*ws_key) {
			send_http_json(fd, 426, "Upgrade Required",
			               "{\"ok\":false,\"error\":\"websocket upgrade required\"}");
			close(fd);
			active_fd_remove(fd);
			return NULL;
		}

		char accept[64];
		if (compute_ws_accept(ws_key, accept, sizeof(accept)) != 0) {
			send_http_json(fd, 400, "Bad Request",
			               "{\"ok\":false,\"error\":\"invalid Sec-WebSocket-Key\"}");
			close(fd);
			active_fd_remove(fd);
			return NULL;
		}

		pthread_mutex_lock(&g_sessions_mu);
		if (g_active_conns >= g_max_conns) {
			pthread_mutex_unlock(&g_sessions_mu);
			send_http_json(fd, 503, "Service Unavailable",
			               "{\"ok\":false,\"error\":\"max connections reached\"}");
			close(fd);
			active_fd_remove(fd);
			return NULL;
		}
		g_active_conns++;
		pthread_mutex_unlock(&g_sessions_mu);

		char resp[512];
		int rlen = snprintf(resp, sizeof(resp),
		                    "HTTP/1.1 101 Switching Protocols\r\n"
		                    "Upgrade: websocket\r\n"
		                    "Connection: Upgrade\r\n"
		                    "Sec-WebSocket-Accept: %s\r\n\r\n",
		                    accept);
		if (rlen <= 0 || write_all(fd, resp, (size_t)rlen) != 0) {
			pthread_mutex_lock(&g_sessions_mu);
			if (g_active_conns > 0) g_active_conns--;
			pthread_mutex_unlock(&g_sessions_mu);
			close(fd);
			active_fd_remove(fd);
			return NULL;
		}

		char session_id[128];
		extract_query_param(target, "session", session_id, sizeof(session_id));
		if (!*session_id) snprintf(session_id, sizeof(session_id), "default");

		rw_ws_conn conn;
		memset(&conn, 0, sizeof(conn));
		conn.fd = fd;
		pthread_mutex_init(&conn.send_mu, NULL);
		conn.session = session_acquire(session_id);

		if (conn.session) {
			conn.v8 = rw_v8_session_create(conn.session->store, v8_send_cb, v8_log_cb, &conn);
			run_bootstrap_if_set(conn.v8);
			run_ws_loop(&conn);
			if (conn.v8) {
				rw_v8_session_destroy(conn.v8);
				conn.v8 = NULL;
			}
			session_release(conn.session);
		}
		pthread_mutex_lock(&g_sessions_mu);
		if (g_active_conns > 0) g_active_conns--;
		pthread_mutex_unlock(&g_sessions_mu);
		pthread_mutex_destroy(&conn.send_mu);
		close(fd);
		active_fd_remove(fd);
		return NULL;
	}

	send_http_json(fd, 404, "Not Found", "{\"ok\":false,\"error\":\"not found\"}");
	close(fd);
	active_fd_remove(fd);
	return NULL;
}

int main(void) {
	signal(SIGPIPE, SIG_IGN);
	signal(SIGINT, handle_signal);
	signal(SIGTERM, handle_signal);

	g_start_time = time(NULL);
	const char *mc_env = getenv("STOMP_RW_MAX_CONNECTIONS");
	if (mc_env && *mc_env && atoi(mc_env) > 0) g_max_conns = (size_t)atoi(mc_env);

	const char *host = getenv("HOST");
	if (!host || !*host) host = "127.0.0.1";

	const char *port_env = getenv("STOMP_REMOTE_WORKER_PORT");
	if (!port_env || !*port_env) port_env = getenv("PORT");
	int port = (port_env && *port_env) ? atoi(port_env) : 8091;
	if (port <= 0 || port > 65535) port = 8091;

	if (rw_v8_init() != 0) {
		fprintf(stderr, "[rw-server] failed to initialize V8 platform\n");
		return 1;
	}

	struct addrinfo hints, *res = NULL;
	memset(&hints, 0, sizeof(hints));
	hints.ai_family = AF_UNSPEC;
	hints.ai_socktype = SOCK_STREAM;
	hints.ai_flags = AI_PASSIVE;

	char port_str[16];
	snprintf(port_str, sizeof(port_str), "%d", port);
	if (getaddrinfo(host, port_str, &hints, &res) != 0 || !res) {
		fprintf(stderr, "[rw-server] getaddrinfo failed for %s:%d\n", host, port);
		rw_v8_shutdown();
		return 1;
	}

	int lfd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
	if (lfd < 0) {
		perror("socket");
		freeaddrinfo(res);
		rw_v8_shutdown();
		return 1;
	}

	int opt = 1;
	setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

	if (bind(lfd, res->ai_addr, res->ai_addrlen) < 0) {
		perror("bind");
		close(lfd);
		freeaddrinfo(res);
		rw_v8_shutdown();
		return 1;
	}
	freeaddrinfo(res);

	if (listen(lfd, 128) < 0) {
		perror("listen");
		close(lfd);
		rw_v8_shutdown();
		return 1;
	}

	g_listen_fd = lfd;
	const char *eng = getenv("STOMP_RW_ENGINE");
	const char *eng_name = (eng && strcmp(eng, "v8") == 0) ? "v8" : "js2wasm";
	fprintf(stderr, "[rw-server] listening on http://%s:%d (engine=%s)\n", host, port, eng_name);
	fflush(stderr);

	while (!g_stop) {
		struct sockaddr_storage ss;
		socklen_t slen = sizeof(ss);
		int cfd = accept(lfd, (struct sockaddr *)&ss, &slen);
		if (cfd < 0) {
			if (errno == EINTR) continue;
			if (g_stop) break;
			continue;
		}
		int *pfd = (int *)malloc(sizeof(int));
		if (!pfd) {
			close(cfd);
			continue;
		}
		*pfd = cfd;
		pthread_t tid;
		pthread_attr_t attr;
		pthread_attr_init(&attr);
		pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
		if (pthread_create(&tid, &attr, conn_thread, pfd) != 0) {
			close(cfd);
			free(pfd);
		}
		pthread_attr_destroy(&attr);
	}

	close(lfd);
	g_listen_fd = -1;
	shutdown_and_drain_conns(10000);
	sessions_destroy_all();
	rw_v8_shutdown();
	return 0;
}
