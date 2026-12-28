#include "holywisp/app.h"
#include "rw_fetch.h"
#include "rw_session.h"

#include <ctype.h>
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>

#define RW_MAX_WS_PAYLOAD       (32 * 1024 * 1024)
#define RW_MAX_QUEUE_MSGS       2048
#define RW_MAX_QUEUE_BYTES      (64 * 1024 * 1024)
#define RW_SESSION_IDLE_TTL_SEC 300
#define RW_MAX_SESSIONS         256
#define RW_REAP_INTERVAL_SEC    10
#define RW_DRAIN_MS             5000
#define RW_MAX_URL_LEN          16384

/* STomp WireProtocol v1 constants (src/vdom/WireProtocol.ts). */
#define WIRE_MAGIC_0      0x53 /* 'S' */
#define WIRE_MAGIC_1      0x57 /* 'W' */
#define WIRE_VERSION      1
#define WIRE_HEADER_BYTES 12
#define WIRE_OP_PING      0x0f
#define WIRE_OP_PONG      0x10
#define WIRE_OP_DISPOSE   0x11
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

typedef struct rw_session_entry {
	char id[128];
	rw_session_store *store;
	int active_conns;
	time_t last_active;
	struct rw_session_entry *next;
} rw_session_entry;

typedef struct rw_ws_msg {
	uint8_t *data;
	size_t len;
	struct rw_ws_msg *next;
} rw_ws_msg;

typedef struct rw_hw_state {
	pthread_mutex_t mu;
	pthread_cond_t workers_cv;
	rw_session_entry *sessions;
	size_t session_count;
	size_t max_sessions;
	size_t active_conns;
	size_t live_workers;
	size_t max_conns;
	size_t max_queue_msgs;
	size_t max_queue_bytes;
	time_t session_ttl_sec;
	time_t last_reap;
	time_t start_time;
	char native_dir[512];
	char dist_dir[512];
	int shutting_down;
	/* Live connections (linked under mu) and the lifetime count: 1 for the
	 * module instance + 1 per rw_hw_conn_ctx. Atomic: the last drop frees mu. */
	struct rw_hw_conn_ctx *conns;
	int refs;
} rw_hw_state;

typedef struct rw_hw_conn_ctx {
	rw_hw_state *state;
	rw_session_entry *session;
	rw_session *v8;

	/* Guards conn pointer and send/close invocations so HW_APP_WS_CLOSE can
	 * clear conn synchronously before the host frees hw_app_ws_conn. */
	pthread_mutex_t send_mu;
	hw_app_ws_conn *conn;

	/* Guards frame queue, byte/count bounds, closing flag, and refcount. */
	pthread_mutex_t mu;
	pthread_cond_t cv;
	rw_ws_msg *q_head;
	rw_ws_msg *q_tail;
	size_t q_count;
	size_t q_bytes;
	int closing;
	int refs;

	/* Linked in state->conns under state->mu. */
	struct rw_hw_conn_ctx *conn_next;
	struct rw_hw_conn_ctx *conn_prev;
	int linked;
} rw_hw_conn_ctx;

/* Provided by rw_js2wasm_backend.c; thread-safe, does not destroy sess. */
extern void rw_session_abort(rw_session *sess);

static void free_session_list(rw_session_entry *list);

static void rw_hw_state_unref(rw_hw_state *st) {
	if (!st) return;
	if (__atomic_sub_fetch(&st->refs, 1, __ATOMIC_ACQ_REL) != 0) return;
	/* Last reference: no worker or connection can touch st any more. */
	rw_session_entry *rest = st->sessions;
	st->sessions = NULL;
	st->session_count = 0;
	free_session_list(rest);
	pthread_cond_destroy(&st->workers_cv);
	pthread_mutex_destroy(&st->mu);
	free(st);
}

/* Must be called with st->mu held. */
static void conn_link_locked(rw_hw_state *st, rw_hw_conn_ctx *ctx) {
	ctx->conn_prev = NULL;
	ctx->conn_next = st->conns;
	if (st->conns) st->conns->conn_prev = ctx;
	st->conns = ctx;
	ctx->linked = 1;
}

static void conn_unlink_locked(rw_hw_state *st, rw_hw_conn_ctx *ctx) {
	if (!ctx->linked) return;
	if (ctx->conn_prev) ctx->conn_prev->conn_next = ctx->conn_next;
	else st->conns = ctx->conn_next;
	if (ctx->conn_next) ctx->conn_next->conn_prev = ctx->conn_prev;
	ctx->conn_next = ctx->conn_prev = NULL;
	ctx->linked = 0;
}

static char *rw_sdup(const char *s) {
	if (!s) return NULL;
	size_t n = strlen(s);
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	memcpy(p, s, n + 1);
	return p;
}

static int file_exists_at(const char *dir, const char *filename) {
	if (!dir || !*dir || !filename || !*filename) return 0;
	char path[1024];
	int n = snprintf(path, sizeof(path), "%s/%s", dir, filename);
	if (n <= 0 || (size_t)n >= sizeof(path)) return 0;
	return access(path, R_OK) == 0;
}

static void trim_copy(const char *src, char *out, size_t cap) {
	if (!out || cap == 0) return;
	out[0] = '\0';
	if (!src) return;
	while (*src && isspace((unsigned char)*src)) src++;
	size_t n = strlen(src);
	while (n > 0 && isspace((unsigned char)src[n - 1])) n--;
	if (n >= cap) n = cap - 1;
	memcpy(out, src, n);
	out[n] = '\0';
}

static void configure_asset_dirs(const hw_app_host_ctx *host, rw_hw_state *st) {
	char arg_native[512] = {0};
	char arg_dist[512] = {0};

	if (host && host->arg && *host->arg) {
		char buf[1024];
		trim_copy(host->arg, buf, sizeof(buf));
		/* Accept either "<native_dir>" or "<native_dir> <dist_dir>". */
		char *sep = NULL;
		for (char *p = buf; *p; p++) {
			if (*p == ' ' || *p == '\t' || *p == ',') {
				sep = p;
				break;
			}
		}
		if (sep) {
			*sep = '\0';
			trim_copy(buf, arg_native, sizeof(arg_native));
			trim_copy(sep + 1, arg_dist, sizeof(arg_dist));
		} else {
			trim_copy(buf, arg_native, sizeof(arg_native));
		}
	}

	const char *env_native = getenv("STOMP_RW_NATIVE_DIR");
	const char *env_dist = getenv("STOMP_RW_DIST_DIR");

	const char *native_candidates[] = {
	    (env_native && *env_native) ? env_native : NULL,
	    arg_native[0] ? arg_native : NULL,
	    "/opt/stomp-remote-worker",
	    ".",
	    "native/stomp-remote-worker",
	};

	const char *chosen_native = NULL;
	for (size_t i = 0; i < sizeof(native_candidates) / sizeof(native_candidates[0]); i++) {
		const char *cand = native_candidates[i];
		if (!cand || !*cand) continue;
		if (file_exists_at(cand, "rw_bootstrap.js")) {
			chosen_native = cand;
			break;
		}
	}
	if (!chosen_native) {
		if (arg_native[0]) chosen_native = arg_native;
		else if (env_native && *env_native) chosen_native = env_native;
		else chosen_native = "/opt/stomp-remote-worker";
	}
	snprintf(st->native_dir, sizeof(st->native_dir), "%s", chosen_native);
	setenv("STOMP_RW_NATIVE_DIR", st->native_dir, 1);

	char native_dist[600];
	snprintf(native_dist, sizeof(native_dist), "%s/dist", st->native_dir);

	const char *dist_candidates[] = {
	    (env_dist && *env_dist) ? env_dist : NULL,
	    arg_dist[0] ? arg_dist : NULL,
	    native_dist,
	    st->native_dir,
	    "/opt/stomp-remote-worker/dist",
	    "/srv/edge-sites/powermouse/current/runtime",
	    "/srv/edge-sites/powermouse/current/dist",
	    "./dist",
	    "../../dist",
	};

	const char *chosen_dist = NULL;
	for (size_t i = 0; i < sizeof(dist_candidates) / sizeof(dist_candidates[0]); i++) {
		const char *cand = dist_candidates[i];
		if (!cand || !*cand) continue;
		if (file_exists_at(cand, "vdomWorker.js")) {
			chosen_dist = cand;
			break;
		}
	}
	if (!chosen_dist) {
		if (arg_dist[0]) chosen_dist = arg_dist;
		else if (env_dist && *env_dist) chosen_dist = env_dist;
		else chosen_dist = "/srv/edge-sites/powermouse/current/runtime";
	}
	snprintf(st->dist_dir, sizeof(st->dist_dir), "%s", chosen_dist);
	setenv("STOMP_RW_DIST_DIR", st->dist_dir, 1);
}

static void ctx_unref(rw_hw_conn_ctx *ctx) {
	if (!ctx) return;
	int drop = 0;
	pthread_mutex_lock(&ctx->mu);
	ctx->refs--;
	if (ctx->refs == 0) drop = 1;
	pthread_mutex_unlock(&ctx->mu);
	if (!drop) return;

	rw_ws_msg *m = ctx->q_head;
	while (m) {
		rw_ws_msg *next = m->next;
		free(m->data);
		free(m);
		m = next;
	}
	ctx->q_head = NULL;
	ctx->q_tail = NULL;
	ctx->q_count = 0;
	ctx->q_bytes = 0;
	pthread_cond_destroy(&ctx->cv);
	pthread_mutex_destroy(&ctx->mu);
	pthread_mutex_destroy(&ctx->send_mu);
	rw_hw_state *owner = ctx->state;
	free(ctx);
	rw_hw_state_unref(owner);
}

static int ctx_send_binary(rw_hw_conn_ctx *ctx, const uint8_t *data, size_t len) {
	if (!ctx || (!data && len > 0)) return -1;
	int rc = -1;
	pthread_mutex_lock(&ctx->send_mu);
	if (ctx->conn && ctx->conn->send) {
		rc = ctx->conn->send(ctx->conn, HW_APP_WS_BINARY, data, len);
	}
	pthread_mutex_unlock(&ctx->send_mu);
	return rc;
}

static void ctx_request_close(rw_hw_conn_ctx *ctx, uint16_t code, const char *reason) {
	if (!ctx) return;
	pthread_mutex_lock(&ctx->send_mu);
	if (ctx->conn && ctx->conn->close) {
		ctx->conn->close(ctx->conn, code, reason);
	}
	pthread_mutex_unlock(&ctx->send_mu);
}

static void v8_send_cb(void *user_data, const uint8_t *data, size_t len) {
	rw_hw_conn_ctx *ctx = (rw_hw_conn_ctx *)user_data;
	if (!ctx || !data || len == 0) return;
	(void)ctx_send_binary(ctx, data, len);
}

static void v8_log_cb(void *user_data, int level, const char *msg) {
	(void)user_data;
	fprintf(stderr, "[rw-hw:%d] %s\n", level, msg ? msg : "");
}

/* Must be called with st->mu held. Unlinks idle sessions and returns them to
 * be freed outside the lock. */
static rw_session_entry *unlink_idle_sessions_locked(rw_hw_state *st, time_t now, int force) {
	if (!st) return NULL;
	if (!force && st->session_ttl_sec <= 0) return NULL;
	if (!force && st->last_reap != 0 && now >= st->last_reap &&
	    (now - st->last_reap) < RW_REAP_INTERVAL_SEC) {
		return NULL;
	}
	st->last_reap = now;

	rw_session_entry *reaped = NULL;
	rw_session_entry **pp = &st->sessions;
	while (*pp) {
		rw_session_entry *cur = *pp;
		if (cur->active_conns == 0 &&
		    (force || (now >= cur->last_active &&
		               (now - cur->last_active) >= st->session_ttl_sec))) {
			*pp = cur->next;
			cur->next = reaped;
			reaped = cur;
			if (st->session_count > 0) st->session_count--;
		} else {
			pp = &cur->next;
		}
	}
	return reaped;
}

static void free_session_list(rw_session_entry *list) {
	while (list) {
		rw_session_entry *next = list->next;
		if (list->store) rw_session_store_free(list->store);
		free(list);
		list = next;
	}
}

static rw_session_entry *session_acquire(rw_hw_state *st, const char *id) {
	if (!st || !id || !*id) return NULL;
	time_t now = time(NULL);

	pthread_mutex_lock(&st->mu);
	rw_session_entry *reaped = unlink_idle_sessions_locked(st, now, 0);
	rw_session_entry *e = st->sessions;
	while (e) {
		if (strcmp(e->id, id) == 0) {
			e->active_conns++;
			e->last_active = now;
			pthread_mutex_unlock(&st->mu);
			free_session_list(reaped);
			return e;
		}
		e = e->next;
	}
	pthread_mutex_unlock(&st->mu);
	free_session_list(reaped);

	rw_session_store *store = rw_session_store_create();
	if (!store) return NULL;

	e = (rw_session_entry *)calloc(1, sizeof(*e));
	if (!e) {
		rw_session_store_free(store);
		return NULL;
	}
	snprintf(e->id, sizeof(e->id), "%s", id);
	e->store = store;
	e->active_conns = 1;
	e->last_active = now;

	pthread_mutex_lock(&st->mu);
	/* Re-check in case another thread created the same session id concurrently. */
	for (rw_session_entry *cur = st->sessions; cur; cur = cur->next) {
		if (strcmp(cur->id, id) == 0) {
			cur->active_conns++;
			cur->last_active = now;
			pthread_mutex_unlock(&st->mu);
			rw_session_store_free(store);
			free(e);
			return cur;
		}
	}
	rw_session_entry *evicted = NULL;
	size_t evicted_count = 0;
	while (st->max_sessions > 0 && st->session_count >= st->max_sessions) {
		rw_session_entry **oldest_pp = NULL;
		time_t oldest_ts = 0;
		for (rw_session_entry **pp = &st->sessions; *pp; pp = &(*pp)->next) {
			if ((*pp)->active_conns == 0 && (!oldest_pp || (*pp)->last_active < oldest_ts)) {
				oldest_pp = pp;
				oldest_ts = (*pp)->last_active;
			}
		}
		if (!oldest_pp) break;
		rw_session_entry *victim = *oldest_pp;
		*oldest_pp = victim->next;
		victim->next = evicted;
		evicted = victim;
		if (st->session_count > 0) st->session_count--;
		evicted_count++;
	}
	if (evicted_count > 0) {
		fprintf(stderr, "[rw-hw] evicted %zu idle session(s) at session_count=%zu cap=%zu\n",
		        evicted_count, st->session_count, st->max_sessions);
	}
	if (st->max_sessions > 0 && st->session_count >= st->max_sessions) {
		size_t cur_sessions = st->session_count;
		size_t cap_sessions = st->max_sessions;
		pthread_mutex_unlock(&st->mu);
		fprintf(stderr, "[rw-hw] session table full (sessions=%zu cap=%zu, all active)\n",
		        cur_sessions, cap_sessions);
		free_session_list(evicted);
		rw_session_store_free(store);
		free(e);
		return NULL;
	}
	e->next = st->sessions;
	st->sessions = e;
	st->session_count++;
	pthread_mutex_unlock(&st->mu);
	free_session_list(evicted);
	return e;
}

static void session_release(rw_hw_state *st, rw_session_entry *e) {
	if (!st || !e) return;
	time_t now = time(NULL);
	pthread_mutex_lock(&st->mu);
	if (e->active_conns > 0) e->active_conns--;
	e->last_active = now;
	rw_session_entry *reaped = unlink_idle_sessions_locked(st, now, 0);
	pthread_mutex_unlock(&st->mu);
	free_session_list(reaped);
}

static void extract_query_param_raw(const char *query, const char *key, char *out, size_t out_cap) {
	if (!out || out_cap == 0) return;
	out[0] = '\0';
	if (!query || !*query || !key || !*key) return;
	const char *q = query[0] == '?' ? query + 1 : query;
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

static void run_bootstrap_if_set(rw_session *v8) {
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
			if (rw_eval_script(v8, code, bootstrap, err, sizeof(err)) != 0) {
				fprintf(stderr, "[rw-hw] bootstrap error: %s\n", err);
			}
			free(code);
		}
	}
	fclose(fp);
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
	if (req->header_count >= 256) {
		free(name);
		free(value);
		return;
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
	if (!req) return;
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
	if (!json || len == 0) return -1;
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
	if (n > 0 && data && wp_reserve(b, n) == 0) {
		memcpy(b->data + b->len, data, n);
		b->len += n;
	}
}

static void wp_write_header(wp_buf *b, uint8_t opcode, uint16_t seq) {
	if (!b || !b->data || b->len < WIRE_HEADER_BYTES) return;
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
	if (slen > 0) memcpy(s, r->buf + r->pos, slen);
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
	if (wpr_varuint(r, &count) != 0 || count > 256) return -1;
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
				if (wpr_varuint(r, &hc) != 0 || hc > 256) { free(key); return -1; }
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

static void handle_navigate(rw_hw_conn_ctx *ctx, rw_nav_req *req, int as_wire, uint16_t seq) {
	if (!ctx || !ctx->session || !ctx->session->store || !req || !req->url || !*req->url) return;
	if (strlen(req->url) > RW_MAX_URL_LEN) return;
	if (!req->has_sec_fetch_mode) {
		nav_req_add_header(req, rw_sdup("Sec-Fetch-Mode"), rw_sdup("navigate"));
	}
	rw_fetch_result res;
	memset(&res, 0, sizeof(res));
	int rc = rw_fetch(ctx->session->store,
	                  req->method ? req->method : "GET",
	                  req->url,
	                  req->headers,
	                  req->header_count,
	                  NULL,
	                  0,
	                  &res);

	if (as_wire) {
		wp_buf b = {0};
		if (wp_reserve(&b, WIRE_HEADER_BYTES + 256) == 0) {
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

			if (b.data && b.len >= WIRE_HEADER_BYTES) {
				wp_write_header(&b, WIRE_OP_CUSTOM, seq);
				(void)ctx_send_binary(ctx, b.data, b.len);
			}
			free(b.data);
		}
	} else {
		char *json = build_nav_result_json(&res, rc);
		if (json) {
			(void)ctx_send_binary(ctx, (const uint8_t *)json, strlen(json));
			free(json);
		}
	}

	rw_fetch_result_free(&res);
}

static int process_worker_message(rw_hw_conn_ctx *ctx, const uint8_t *data, size_t len) {
	if (!ctx || (!data && len > 0) || len == 0) return 0;

	if (len >= WIRE_HEADER_BYTES &&
	    data[0] == WIRE_MAGIC_0 &&
	    data[1] == WIRE_MAGIC_1 &&
	    data[2] == WIRE_VERSION) {
		uint8_t opcode = data[4];
		if (opcode == WIRE_OP_DISPOSE) {
			if (ctx->v8) {
				int ignored = 0;
				rw_dispatch_binary(ctx->v8, data, len, &ignored);
			}
			ctx_request_close(ctx, 1000, "disposed");
			return 1;
		}
	}

	int handled = 0;
	if (ctx->v8) {
		rw_dispatch_binary(ctx->v8, data, len, &handled);
		if (handled) return 0;
	}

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
				handle_navigate(ctx, &req, 1, seq);
			}
			nav_req_free(&req);
			wpr_free(&r);
			return 0;
		}
	}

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
			handle_navigate(ctx, &req, 0, 0);
		}
		nav_req_free(&req);
	}
	return 0;
}

static void *session_worker_thread(void *arg) {
	rw_hw_conn_ctx *ctx = (rw_hw_conn_ctx *)arg;
	rw_hw_state *st = ctx->state;

	if (ctx->session && ctx->session->store) {
		rw_session *v8 = rw_session_create(ctx->session->store, v8_send_cb, v8_log_cb, ctx);
		pthread_mutex_lock(&ctx->mu);
		ctx->v8 = v8;
		int was_closing = ctx->closing;
		pthread_mutex_unlock(&ctx->mu);
		if (v8 && !was_closing) run_bootstrap_if_set(v8);
	}

	for (;;) {
		rw_ws_msg *msg = NULL;
		pthread_mutex_lock(&ctx->mu);
		while (!ctx->closing && !ctx->q_head) {
			pthread_cond_wait(&ctx->cv, &ctx->mu);
		}
		if (ctx->closing) {
			pthread_mutex_unlock(&ctx->mu);
			break;
		}
		msg = ctx->q_head;
		ctx->q_head = msg->next;
		if (!ctx->q_head) ctx->q_tail = NULL;
		if (ctx->q_count > 0) ctx->q_count--;
		if (ctx->q_bytes >= msg->len) ctx->q_bytes -= msg->len;
		else ctx->q_bytes = 0;
		pthread_mutex_unlock(&ctx->mu);

		int should_close = process_worker_message(ctx, msg->data, msg->len);
		free(msg->data);
		free(msg);
		if (should_close) {
			pthread_mutex_lock(&ctx->mu);
			ctx->closing = 1;
			pthread_mutex_unlock(&ctx->mu);
			break;
		}
	}

	/* Detach v8 under ctx->mu so rw_hw_destroy's abort never sees it freed. */
	pthread_mutex_lock(&ctx->mu);
	ctx->closing = 1;
	rw_session *v8 = ctx->v8;
	ctx->v8 = NULL;
	pthread_mutex_unlock(&ctx->mu);
	if (v8) rw_session_destroy(v8);
	session_release(st, ctx->session);
	ctx->session = NULL;

	/* ctx still holds its st reference until ctx_unref frees it. */
	pthread_mutex_lock(&st->mu);
	conn_unlink_locked(st, ctx);
	if (st->live_workers > 0) st->live_workers--;
	if (st->live_workers == 0) pthread_cond_broadcast(&st->workers_cv);
	pthread_mutex_unlock(&st->mu);
	ctx_unref(ctx);
	return NULL;
}

static void set_inline_json_resp(hw_app_http_resp *resp, int status, const char *json) {
	if (!resp || !json) return;
	size_t n = strlen(json);
	resp->status = status;
	snprintf(resp->content_type, sizeof(resp->content_type), "application/json; charset=utf-8");
	if (n < HW_APP_INLINE_BODY) {
		resp->body = resp->inline_body;
		resp->body_cap = HW_APP_INLINE_BODY - 1;
		memcpy(resp->body, json, n);
		resp->body[n] = '\0';
		resp->body_len = n;
		return;
	}
	uint8_t *heap = (uint8_t *)malloc(n + 1);
	if (heap) {
		memcpy(heap, json, n);
		heap[n] = '\0';
		resp->body = heap;
		resp->body_cap = n;
		resp->body_len = n;
	}
}

static const char *active_engine_name(void) {
	const char *eng = getenv("STOMP_RW_ENGINE");
	return (eng && strcmp(eng, "v8") == 0) ? "c11-v8" : "c11-js2wasm";
}

static int state_health_status(rw_hw_state *st, size_t *active_out, size_t *sess_out, size_t *max_out) {
	if (!st) return -1;
	time_t now = time(NULL);
	pthread_mutex_lock(&st->mu);
	rw_session_entry *reaped = unlink_idle_sessions_locked(st, now, 0);
	int shutting_down = st->shutting_down;
	size_t active = st->active_conns;
	size_t sess_n = st->session_count;
	size_t max_c = st->max_conns;
	pthread_mutex_unlock(&st->mu);
	free_session_list(reaped);

	if (active_out) *active_out = active;
	if (sess_out) *sess_out = sess_n;
	if (max_out) *max_out = max_c;

	if (shutting_down) return -1;
	if (max_c > 0 && active * 10 >= max_c * 8) return 1;
	return 0;
}

static void *rw_hw_init(const hw_app_host_ctx *host, char *err, size_t err_cap) {
	rw_hw_state *st = (rw_hw_state *)calloc(1, sizeof(*st));
	if (!st) {
		if (err && err_cap > 0) snprintf(err, err_cap, "out of memory");
		return NULL;
	}
	configure_asset_dirs(host, st);

	if (rw_init() != 0) {
		free(st);
		if (err && err_cap > 0) snprintf(err, err_cap, "rw_init failed");
		return NULL;
	}

	pthread_mutex_init(&st->mu, NULL);
	pthread_cond_init(&st->workers_cv, NULL);
	st->refs = 1;
	st->start_time = time(NULL);
	st->max_conns = 48;
	st->max_sessions = RW_MAX_SESSIONS;
	st->max_queue_msgs = RW_MAX_QUEUE_MSGS;
	st->max_queue_bytes = RW_MAX_QUEUE_BYTES;
	st->session_ttl_sec = RW_SESSION_IDLE_TTL_SEC;

	const char *mc_env = getenv("STOMP_RW_MAX_CONNECTIONS");
	if (mc_env && *mc_env && atoi(mc_env) > 0) st->max_conns = (size_t)atoi(mc_env);
	const char *ms_env = getenv("STOMP_RW_MAX_SESSIONS");
	if (ms_env && *ms_env && atoi(ms_env) > 0) st->max_sessions = (size_t)atoi(ms_env);
	const char *qm_env = getenv("STOMP_RW_MAX_QUEUE_MSGS");
	if (qm_env && *qm_env && atoi(qm_env) > 0) st->max_queue_msgs = (size_t)atoi(qm_env);
	const char *qb_env = getenv("STOMP_RW_MAX_QUEUE_BYTES");
	if (qb_env && *qb_env && strtoul(qb_env, NULL, 10) > 0) st->max_queue_bytes = (size_t)strtoul(qb_env, NULL, 10);
	const char *ttl_env = getenv("STOMP_RW_SESSION_TTL_SEC");
	if (ttl_env && *ttl_env && atoi(ttl_env) >= 0) st->session_ttl_sec = (time_t)atoi(ttl_env);
	return st;
}

static int rw_hw_on_http(void *state, const hw_app_http_req *req, hw_app_http_resp *resp) {
	rw_hw_state *st = (rw_hw_state *)state;
	if (!st || !req || !resp || !req->method || !req->path) return 0;

	if (strcmp(req->method, "GET") == 0 &&
	    (strcmp(req->path, "/_rw/health") == 0 || strcmp(req->path, "/health") == 0)) {
		size_t active = 0, sess_n = 0, max_c = 0;
		int hrc = state_health_status(st, &active, &sess_n, &max_c);
		const char *status_str = hrc == 0 ? "ok" : (hrc > 0 ? "degraded" : "shutting_down");
		long up = st->start_time ? (long)(time(NULL) - st->start_time) : 0;
		char json[384];
		snprintf(json, sizeof(json),
		         "{\"ok\":%s,\"status\":\"%s\",\"engine\":\"%s\",\"sessions\":%zu,\"activeConnections\":%zu,\"maxConnections\":%zu,\"rssMb\":%zu,\"uptimeSec\":%ld}",
		         hrc >= 0 ? "true" : "false", status_str, active_engine_name(), sess_n, active, max_c,
		         rw_fetch_get_rss_mb(), up);
		set_inline_json_resp(resp, hrc >= 0 ? 200 : 503, json);
		return 1;
	}
	return 0;
}

static int data_is_wire_ping(const uint8_t *data, size_t len) {
	return data && len >= WIRE_HEADER_BYTES &&
	       data[0] == WIRE_MAGIC_0 &&
	       data[1] == WIRE_MAGIC_1 &&
	       data[2] == WIRE_VERSION &&
	       data[4] == WIRE_OP_PING;
}

static void send_wire_pong(hw_app_ws_conn *conn, uint16_t seq) {
	if (!conn || !conn->send) return;
	uint8_t frame[WIRE_HEADER_BYTES + 1];
	frame[0] = WIRE_MAGIC_0;
	frame[1] = WIRE_MAGIC_1;
	frame[2] = WIRE_VERSION;
	frame[3] = 0;
	frame[4] = WIRE_OP_PONG;
	frame[5] = 0;
	frame[6] = (uint8_t)(seq & 0xff);
	frame[7] = (uint8_t)((seq >> 8) & 0xff);
	frame[8] = 1;
	frame[9] = 0;
	frame[10] = 0;
	frame[11] = 0;
	frame[12] = WIRE_TAG_NULL;
	(void)conn->send(conn, HW_APP_WS_BINARY, frame, sizeof(frame));
}

static int rw_hw_on_ws(void *state, hw_app_ws_conn *conn, const hw_app_ws_frame *frame) {
	rw_hw_state *st = (rw_hw_state *)state;
	if (!st || !conn || !frame) return 0;

	switch (frame->opcode) {
		case HW_APP_WS_OPEN: {
			pthread_mutex_lock(&st->mu);
			if (st->shutting_down || st->active_conns >= st->max_conns || st->live_workers >= st->max_conns) {
				size_t cur_active = st->active_conns;
				size_t cur_workers = st->live_workers;
				size_t cap = st->max_conns;
				pthread_mutex_unlock(&st->mu);
				fprintf(stderr, "[rw-hw] rejecting WS open at capacity (active=%zu live_workers=%zu max=%zu)\n",
				        cur_active, cur_workers, cap);
				if (conn->close) conn->close(conn, 1013, "at capacity");
				return 1;
			}
			st->active_conns++;
			pthread_mutex_unlock(&st->mu);

			char session_id[128];
			extract_query_param_raw(conn->query, "session", session_id, sizeof(session_id));
			if (!*session_id) snprintf(session_id, sizeof(session_id), "default");

			rw_hw_conn_ctx *ctx = (rw_hw_conn_ctx *)calloc(1, sizeof(*ctx));
			if (!ctx) {
				pthread_mutex_lock(&st->mu);
				if (st->active_conns > 0) st->active_conns--;
				pthread_mutex_unlock(&st->mu);
				if (conn->close) conn->close(conn, 1013, "at capacity");
				return 1;
			}
			ctx->state = st;
			__atomic_add_fetch(&st->refs, 1, __ATOMIC_ACQ_REL);
			ctx->conn = conn;
			ctx->refs = 2;
			pthread_mutex_init(&ctx->send_mu, NULL);
			pthread_mutex_init(&ctx->mu, NULL);
			pthread_cond_init(&ctx->cv, NULL);

			ctx->session = session_acquire(st, session_id);
			if (!ctx->session) {
				pthread_cond_destroy(&ctx->cv);
				pthread_mutex_destroy(&ctx->mu);
				pthread_mutex_destroy(&ctx->send_mu);
				free(ctx);
				pthread_mutex_lock(&st->mu);
				if (st->active_conns > 0) st->active_conns--;
				pthread_mutex_unlock(&st->mu);
				rw_hw_state_unref(st);
				if (conn->close) conn->close(conn, 1013, "at capacity");
				return 1;
			}

			pthread_mutex_lock(&st->mu);
			if (st->shutting_down) {
				if (st->active_conns > 0) st->active_conns--;
				pthread_mutex_unlock(&st->mu);
				session_release(st, ctx->session);
				pthread_cond_destroy(&ctx->cv);
				pthread_mutex_destroy(&ctx->mu);
				pthread_mutex_destroy(&ctx->send_mu);
				free(ctx);
				rw_hw_state_unref(st);
				if (conn->close) conn->close(conn, 1001, "reloading");
				return 1;
			}
			st->live_workers++;
			conn_link_locked(st, ctx);
			pthread_mutex_unlock(&st->mu);

			pthread_t tid;
			pthread_attr_t attr;
			pthread_attr_init(&attr);
			pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
			if (pthread_create(&tid, &attr, session_worker_thread, ctx) != 0) {
				pthread_attr_destroy(&attr);
				pthread_mutex_lock(&st->mu);
				conn_unlink_locked(st, ctx);
				if (st->live_workers > 0) st->live_workers--;
				if (st->live_workers == 0) pthread_cond_broadcast(&st->workers_cv);
				if (st->active_conns > 0) st->active_conns--;
				pthread_mutex_unlock(&st->mu);
				session_release(st, ctx->session);
				pthread_cond_destroy(&ctx->cv);
				pthread_mutex_destroy(&ctx->mu);
				pthread_mutex_destroy(&ctx->send_mu);
				free(ctx);
				rw_hw_state_unref(st);
				if (conn->close) conn->close(conn, 1013, "at capacity");
				return 1;
			}
			pthread_attr_destroy(&attr);
			conn->app_ud = ctx;
			return 1;
		}

		case HW_APP_WS_TEXT:
		case HW_APP_WS_BINARY: {
			rw_hw_conn_ctx *ctx = (rw_hw_conn_ctx *)conn->app_ud;
			if (!ctx) return 1;
			if (frame->len > RW_MAX_WS_PAYLOAD) {
				if (conn->close) conn->close(conn, 1009, "frame too large");
				return 1;
			}
			if (frame->len > 0 && !frame->data) {
				return 1;
			}

			/* Fast-path WireProtocol PING directly without blocking behind JS work. */
			if (frame->data &&
			    frame->len >= WIRE_HEADER_BYTES &&
			    data_is_wire_ping(frame->data, frame->len)) {
				uint16_t seq = (uint16_t)(frame->data[6] | ((uint16_t)frame->data[7] << 8));
				send_wire_pong(conn, seq);
				return 1;
			}

			rw_ws_msg *msg = (rw_ws_msg *)malloc(sizeof(*msg));
			if (!msg) return 1;
			msg->len = frame->len;
			msg->next = NULL;
			msg->data = NULL;
			if (frame->len > 0) {
				msg->data = (uint8_t *)malloc(frame->len);
				if (!msg->data) {
					free(msg);
					return 1;
				}
				memcpy(msg->data, frame->data, frame->len);
			}

			int queue_full = 0;
			pthread_mutex_lock(&ctx->mu);
			if (ctx->closing) {
				pthread_mutex_unlock(&ctx->mu);
				free(msg->data);
				free(msg);
				return 1;
			}
			if (ctx->q_count >= st->max_queue_msgs ||
			    msg->len > st->max_queue_bytes ||
			    ctx->q_bytes > st->max_queue_bytes - msg->len) {
				queue_full = 1;
			} else {
				if (ctx->q_tail) ctx->q_tail->next = msg;
				else ctx->q_head = msg;
				ctx->q_tail = msg;
				ctx->q_count++;
				ctx->q_bytes += msg->len;
				pthread_cond_signal(&ctx->cv);
			}
			pthread_mutex_unlock(&ctx->mu);

			if (queue_full) {
				free(msg->data);
				free(msg);
				fprintf(stderr, "[rw-hw] inbound queue full (msgs_cap=%zu bytes_cap=%zu), closing conn\n",
				        st->max_queue_msgs, st->max_queue_bytes);
				if (conn->close) conn->close(conn, 1013, "queue full");
			}
			return 1;
		}

		case HW_APP_WS_CLOSE: {
			rw_hw_conn_ctx *ctx = (rw_hw_conn_ctx *)conn->app_ud;
			conn->app_ud = NULL;
			if (!ctx) return 1;

			/* Clear conn under send_mu before returning so the worker thread
			 * cannot dereference conn after the host tears it down, and abort
			 * any in-flight JS/WASM execution so backing memory frees promptly. */
			pthread_mutex_lock(&ctx->send_mu);
			ctx->conn = NULL;
			pthread_mutex_lock(&ctx->mu);
			ctx->closing = 1;
			if (ctx->v8) rw_session_abort(ctx->v8);
			pthread_cond_signal(&ctx->cv);
			pthread_mutex_unlock(&ctx->mu);
			pthread_mutex_unlock(&ctx->send_mu);

			pthread_mutex_lock(&st->mu);
			if (st->active_conns > 0) st->active_conns--;
			pthread_mutex_unlock(&st->mu);

			ctx_unref(ctx);
			return 1;
		}

		default:
			return 0;
	}
}

static void rw_hw_destroy(void *state) {
	rw_hw_state *st = (rw_hw_state *)state;
	if (!st) return;

	/* Collect the live connections (each with a ref) so they can be closed and
	 * their v8 aborted without st->mu held: conn->close may re-enter
	 * HW_APP_WS_CLOSE, which takes st->mu. A linked ctx still has its worker's
	 * ref, so it cannot be freed while st->mu is held here. */
	pthread_mutex_lock(&st->mu);
	st->shutting_down = 1;
	size_t n = 0;
	for (rw_hw_conn_ctx *c = st->conns; c; c = c->conn_next) n++;
	rw_hw_conn_ctx **list = n ? (rw_hw_conn_ctx **)malloc(n * sizeof(*list)) : NULL;
	size_t k = 0;
	if (list) {
		for (rw_hw_conn_ctx *c = st->conns; c && k < n; c = c->conn_next) {
			pthread_mutex_lock(&c->mu);
			c->refs++;
			pthread_mutex_unlock(&c->mu);
			list[k++] = c;
		}
	}
	pthread_mutex_unlock(&st->mu);

	for (size_t i = 0; i < k; i++) {
		rw_hw_conn_ctx *c = list[i];
		pthread_mutex_lock(&c->mu);
		c->closing = 1;
		pthread_cond_signal(&c->cv);
		if (c->v8) rw_session_abort(c->v8);
		pthread_mutex_unlock(&c->mu);
		ctx_request_close(c, 1001, "reloading");
		ctx_unref(c);
	}
	free(list);

	pthread_mutex_lock(&st->mu);
	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	ts.tv_sec += RW_DRAIN_MS / 1000;
	ts.tv_nsec += (long)(RW_DRAIN_MS % 1000) * 1000000L;
	if (ts.tv_nsec >= 1000000000L) {
		ts.tv_sec++;
		ts.tv_nsec -= 1000000000L;
	}
	while (st->live_workers > 0) {
		if (pthread_cond_timedwait(&st->workers_cv, &st->mu, &ts) == ETIMEDOUT) {
			break;
		}
	}
	rw_session_entry *idle = unlink_idle_sessions_locked(st, time(NULL), 1);
	pthread_mutex_unlock(&st->mu);

	free_session_list(idle);
	/* Frees st (and any session still in use by a late worker's ctx) only once
	 * the last worker/connection has dropped its reference. */
	rw_hw_state_unref(st);
	rw_shutdown();
}

static const hw_app_module K_STOMP_RW_MOD = {
    .abi_version = HW_APP_ABI_VERSION,
    .name = "stomp_rw",
    .default_mounts = {"/_rw"},
    .default_mount_count = 1,
    .init = rw_hw_init,
    .on_http = rw_hw_on_http,
    .on_ws = rw_hw_on_ws,
    .allow_domain = NULL,
    .on_reload = NULL,
    .destroy = rw_hw_destroy,
};

const hw_app_module *hw_app_module_v1(void) {
	return &K_STOMP_RW_MOD;
}

int hw_app_health_v1(void *state, char *detail, size_t detail_cap) {
	rw_hw_state *st = (rw_hw_state *)state;
	if (!st) {
		if (detail && detail_cap > 0) snprintf(detail, detail_cap, "uninitialized");
		return -1;
	}
	size_t active = 0, sess_n = 0, max_c = 0;
	int hrc = state_health_status(st, &active, &sess_n, &max_c);
	if (detail && detail_cap > 0) {
		snprintf(detail, detail_cap,
		         "status=%s engine=%s sessions=%zu active=%zu max=%zu rssMb=%zu native=%s dist=%s",
		         hrc == 0 ? "ok" : (hrc > 0 ? "degraded" : "shutting_down"),
		         active_engine_name(), sess_n, active, max_c, rw_fetch_get_rss_mb(),
		         st->native_dir, st->dist_dir);
	}
	return hrc;
}
