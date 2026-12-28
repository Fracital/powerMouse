#include "rw_session.h"
#include "rw_render.h"
#include "rw_webapi.h"
#include "rw_gl.h"

#include <ctype.h>
#include <errno.h>
#include <malloc.h>
#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/ec.h>
#include <openssl/ecdsa.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/param_build.h>
#include <openssl/rand.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <zlib.h>

__attribute__((weak)) int rw_render_set_canvas_pixels(rw_render_ctx *ctx,
                                                      uint32_t node_id,
                                                      uint32_t width,
                                                      uint32_t height,
                                                      const uint8_t *rgba,
                                                      size_t len);

/* Expose the 7 host WebGL entry points as real JS closures so
 * `typeof g.__rw_gl_* === "function"` in rw_gl_polyfill.js succeeds.
 * Shared between run_loop() and run_cache_prewarm() so MODULE_CACHE
 * keys (data_base, table_base) match across prewarm and real sessions. */
static const char *kCryptoShim =
    "(function(g){"
    "for(const name of ["
    "\"__rw_crypto_rsa_keygen\",\"__rw_crypto_rsa_oaep_encrypt\",\"__rw_crypto_rsa_oaep_decrypt\","
    "\"__rw_crypto_aes_crypt\",\"__rw_crypto_ec_keygen\",\"__rw_crypto_sign\",\"__rw_crypto_verify\","
    "\"__rw_crypto_ecdh_derive\",\"__rw_crypto_jwk_import\",\"__rw_crypto_jwk_export\","
    "\"__rw_fetch_stream\",\"__rw_fetch_abort\""
    "]){"
    "const fn=function(...args){return __rw_call_n(name,args);};"
    "g[name]=fn;"
    "}"
    "})(globalThis);";
static const char *kCryptoShimUrl = "__rw_crypto_bindings.js";

static const char *kGlShim =
    "(function(g){"
    "for(const name of ["
    "\"__rw_gl_create_ctx\",\"__rw_gl_resize\",\"__rw_gl_destroy_ctx\","
    "\"__rw_gl_exec_batch\",\"__rw_gl_query\",\"__rw_gl_present\",\"__rw_gl_readback\""
    "]){"
    "const fn=function(...args){return __rw_call_n(name,args);};"
    "g[name]=fn;"
    "}"
    "})(globalThis);";
static const char *kGlShimUrl = "__rw_gl_bindings.js";

/* Opaque handle exported by rust/js2wasm_runner (libjs2wasm_runner.a).
 * CoroSession is unified with Js2wasmSession. */
typedef struct Js2wasmSession Js2wasmSession;

typedef void (*js2wasm_session_send_cb)(void *user_data, const uint8_t *ptr, size_t len);
typedef void (*js2wasm_session_log_cb)(void *user_data, int32_t level, const uint8_t *ptr, size_t len);
typedef int32_t (*js2wasm_rw_call_fn)(void *user_data,
                                      const uint8_t *arg0_json,
                                      size_t arg0_len,
                                      const uint8_t *arg1_json,
                                      size_t arg1_len,
                                      uint8_t **out_json,
                                      size_t *out_len);
typedef int32_t (*js2wasm_rw_call_args_fn)(void *user_data,
                                           const uint8_t *name_ptr,
                                           size_t name_len,
                                           const uint8_t *args_json,
                                           size_t args_len,
                                           uint8_t **out_json,
                                           size_t *out_len);
typedef void (*js2wasm_free_buf_fn)(uint8_t *ptr, size_t len);

typedef int32_t (*js2wasm_vdom_str_to_i32_fn)(void *user_data, const uint8_t *ptr, size_t len);
typedef int32_t (*js2wasm_vdom_two_i32_to_i32_fn)(void *user_data, int32_t a, int32_t b);
typedef void (*js2wasm_vdom_set_text_fn)(void *user_data, int32_t node_id, const uint8_t *ptr, size_t len);
typedef int32_t (*js2wasm_vdom_get_text_fn)(void *user_data, int32_t node_id, uint8_t *out_ptr, size_t max_len);
typedef void (*js2wasm_vdom_set_attr_fn)(void *user_data,
                                         int32_t node_id,
                                         const uint8_t *k_ptr,
                                         size_t k_len,
                                         const uint8_t *v_ptr,
                                         size_t v_len);
typedef int32_t (*js2wasm_vdom_get_attr_fn)(void *user_data,
                                            int32_t node_id,
                                            const uint8_t *k_ptr,
                                            size_t k_len,
                                            uint8_t *out_ptr,
                                            size_t max_len);
typedef void (*js2wasm_vdom_add_listener_fn)(void *user_data,
                                             int32_t node_id,
                                             const uint8_t *ev_ptr,
                                             size_t ev_len,
                                             int32_t cb_idx);

/* Field-for-field match with rust/js2wasm_runner/src/runtime.rs Js2wasmHostBindings. */
typedef struct Js2wasmHostBindings {
	void *user_data;
	js2wasm_free_buf_fn free_buf;

	/* __rw_* globals (17) */
	js2wasm_session_log_cb rw_log;
	js2wasm_session_send_cb rw_send_binary;
	js2wasm_rw_call_fn rw_fetch_async;
	js2wasm_rw_call_fn rw_set_timer;
	js2wasm_rw_call_fn rw_clear_timer;
	js2wasm_rw_call_fn rw_now_ms;
	js2wasm_rw_call_fn rw_read_file;
	js2wasm_rw_call_fn rw_random_bytes;
	js2wasm_rw_call_fn rw_cookie_get;
	js2wasm_rw_call_fn rw_cookie_set;
	js2wasm_rw_call_fn rw_storage_get;
	js2wasm_rw_call_fn rw_storage_set;
	js2wasm_rw_call_fn rw_storage_remove;
	js2wasm_rw_call_fn rw_storage_clear;
	js2wasm_rw_call_fn rw_crypto_digest;
	js2wasm_rw_call_fn rw_crypto_hmac;
	js2wasm_rw_call_fn rw_zlib;

	/* env::vdom_* imports (8) */
	js2wasm_vdom_str_to_i32_fn vdom_get_by_id;
	js2wasm_vdom_str_to_i32_fn vdom_create_el;
	js2wasm_vdom_two_i32_to_i32_fn vdom_append_child;
	js2wasm_vdom_set_text_fn vdom_set_text;
	js2wasm_vdom_get_text_fn vdom_get_text;
	js2wasm_vdom_set_attr_fn vdom_set_attr;
	js2wasm_vdom_get_attr_fn vdom_get_attr;
	js2wasm_vdom_add_listener_fn vdom_add_listener;
} Js2wasmHostBindings;

/* Persistent session API (rust/js2wasm_runner/src/lib.rs). */
extern Js2wasmSession *js2wasm_session_create(js2wasm_session_send_cb send_cb,
                                              js2wasm_session_log_cb log_cb,
                                              void *user_data);
extern int32_t js2wasm_session_set_bindings(Js2wasmSession *sess, const Js2wasmHostBindings *bindings);
extern int32_t js2wasm_session_set_call_handler(Js2wasmSession *sess, js2wasm_rw_call_args_fn handler);
extern int32_t js2wasm_session_eval(Js2wasmSession *sess,
                                    const uint8_t *src,
                                    size_t src_len,
                                    const uint8_t *url,
                                    size_t url_len);
extern int32_t js2wasm_session_call_global(Js2wasmSession *sess,
                                           const uint8_t *name,
                                           size_t name_len,
                                           const uint8_t *args_json,
                                           size_t args_len,
                                           uint8_t **out_json,
                                           size_t *out_len);
extern uint64_t js2wasm_session_stage_bytes(Js2wasmSession *sess,
                                            const uint8_t *ptr,
                                            size_t len);
extern void js2wasm_session_drop_staged_bytes(Js2wasmSession *sess, uint64_t id);
extern size_t js2wasm_session_memory_bytes(Js2wasmSession *sess);
extern int32_t js2wasm_session_is_oom_poisoned(const Js2wasmSession *sess);
extern void js2wasm_session_terminate(Js2wasmSession *sess);
extern void js2wasm_session_clear_trap(Js2wasmSession *sess);
extern void js2wasm_session_destroy(Js2wasmSession *sess);
extern int32_t js2wasm_session_take_logs(Js2wasmSession *sess, uint8_t **out_ptr, size_t *out_len);
extern int32_t js2wasm_session_take_error(Js2wasmSession *sess, uint8_t **out_ptr, size_t *out_len);
extern void js2wasm_session_free(uint8_t *ptr, size_t len);

/* Coroutine scheduler API (rust/js2wasm_runner/src/coro.rs, unified on Js2wasmSession). */
extern uint64_t js2wasm_session_spawn_coro(Js2wasmSession *sess,
                                           const uint8_t *src_ptr,
                                           size_t src_len,
                                           const uint8_t *url_ptr,
                                           size_t url_len);
extern int32_t js2wasm_session_resume_coro(Js2wasmSession *sess, uint64_t handle);
extern int32_t js2wasm_session_poll_coro(Js2wasmSession *sess,
                                         uint64_t handle,
                                         int32_t *out_status,
                                         char **out_value_json);
extern int32_t js2wasm_session_kill_coro(Js2wasmSession *sess, uint64_t handle);
extern int32_t js2wasm_session_answer_host_call(Js2wasmSession *sess,
                                                uint64_t call_id,
                                                const uint8_t *payload_json,
                                                size_t payload_len);
extern int32_t js2wasm_session_drain_outbound_calls(Js2wasmSession *sess,
                                                    uint8_t *out_buf,
                                                    size_t out_cap,
                                                    size_t *out_len);
extern int32_t js2wasm_session_step_coros(Js2wasmSession *sess);
extern uint64_t js2wasm_session_call_global_coro(Js2wasmSession *sess,
                                                 const uint8_t *name,
                                                 size_t name_len,
                                                 const uint8_t *args_json,
                                                 size_t args_len);
extern int32_t js2wasm_session_drain_promises(Js2wasmSession *sess);
extern int32_t js2wasm_session_take_unhandled(Js2wasmSession *sess,
                                              uint8_t **out_ptr,
                                              size_t *out_len);
extern int64_t js2wasm_session_next_coro_wait_ms(Js2wasmSession *sess);
extern void js2wasm_coro_free_cstr(char *ptr);

/* =========================================================================
 * Small C11 helpers: growable byte buffer, strings, time, files
 * ========================================================================= */

typedef struct rw_buf {
	uint8_t *data;
	size_t len;
	size_t cap;
} rw_buf;

static void rw_buf_free(rw_buf *b) {
	if (!b) return;
	free(b->data);
	b->data = NULL;
	b->len = 0;
	b->cap = 0;
}

static bool rw_buf_reserve(rw_buf *b, size_t need) {
	if (need <= b->cap) return true;
	size_t ncap = b->cap ? b->cap : 64;
	while (ncap < need) {
		if (ncap > ((size_t)-1) / 2) return false;
		ncap *= 2;
	}
	uint8_t *p = (uint8_t *)realloc(b->data, ncap);
	if (!p) return false;
	b->data = p;
	b->cap = ncap;
	return true;
}

static bool rw_buf_push(rw_buf *b, uint8_t c) {
	if (!rw_buf_reserve(b, b->len + 1)) return false;
	b->data[b->len++] = c;
	return true;
}

static bool rw_buf_append(rw_buf *b, const void *ptr, size_t n) {
	if (n == 0) return true;
	if (!rw_buf_reserve(b, b->len + n)) return false;
	memcpy(b->data + b->len, ptr, n);
	b->len += n;
	return true;
}

static bool rw_buf_append_cstr(rw_buf *b, const char *s) {
	return s ? rw_buf_append(b, s, strlen(s)) : true;
}

static bool rw_buf_append_nul(rw_buf *b) {
	if (!rw_buf_reserve(b, b->len + 1)) return false;
	b->data[b->len] = '\0';
	return true;
}

static char *rw_strdup_len(const char *s, size_t n) {
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	if (n > 0 && s) memcpy(p, s, n);
	p[n] = '\0';
	return p;
}

static char *rw_strdup_c(const char *s) {
	if (!s) return rw_strdup_len("", 0);
	return rw_strdup_len(s, strlen(s));
}

static int64_t monotonic_ms(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000LL);
}

static double monotonic_ms_f(int64_t start_ns) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	int64_t now_ns = (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
	return (double)(now_ns - start_ns) / 1000000.0;
}

static int64_t monotonic_ns(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

static bool file_exists(const char *path) {
	if (!path || !*path) return false;
	FILE *f = fopen(path, "rb");
	if (!f) return false;
	fclose(f);
	return true;
}

static char *path_join(const char *a, const char *b) {
	size_t la = strlen(a);
	size_t lb = strlen(b);
	char *out = (char *)malloc(la + 1 + lb + 1);
	if (!out) return NULL;
	memcpy(out, a, la);
	out[la] = '/';
	memcpy(out + la + 1, b, lb + 1);
	return out;
}

static char *resolve_native_dir(void) {
	const char *env = getenv("STOMP_RW_NATIVE_DIR");
	if (env && *env) return rw_strdup_c(env);

	char exe[4096];
	ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
	char *exe_dir = NULL;
	if (n > 0) {
		exe[n] = '\0';
		char *slash = strrchr(exe, '/');
		if (slash) {
			*slash = '\0';
			exe_dir = rw_strdup_c(exe);
			char *probe = path_join(exe_dir, "rw_bootstrap.js");
			bool ok = probe && file_exists(probe);
			free(probe);
			if (ok) return exe_dir;
		}
	}
	if (file_exists("./rw_bootstrap.js")) {
		free(exe_dir);
		return rw_strdup_c(".");
	}
	if (file_exists("native/stomp-remote-worker/rw_bootstrap.js")) {
		free(exe_dir);
		return rw_strdup_c("native/stomp-remote-worker");
	}
	return exe_dir ? exe_dir : rw_strdup_c(".");
}

static char *resolve_dist_dir(const char *native_dir) {
	const char *env = getenv("STOMP_RW_DIST_DIR");
	if (env && *env) return rw_strdup_c(env);
	if (file_exists("./dist/vdomWorker.js")) return rw_strdup_c("./dist");
	char *rel = path_join(native_dir, "../../dist");
	if (rel) {
		char *probe = path_join(rel, "vdomWorker.js");
		bool ok = probe && file_exists(probe);
		free(probe);
		if (ok) return rel;
		free(rel);
	}
	char *sib = path_join(native_dir, "dist");
	if (sib) {
		char *probe = path_join(sib, "vdomWorker.js");
		bool ok = probe && file_exists(probe);
		free(probe);
		if (ok) return sib;
		free(sib);
	}
	return rw_strdup_c("./dist");
}

static bool read_file_bytes(const char *path, uint8_t **out_ptr, size_t *out_len) {
	*out_ptr = NULL;
	*out_len = 0;
	FILE *f = fopen(path, "rb");
	if (!f) return false;
	if (fseek(f, 0, SEEK_END) != 0) {
		fclose(f);
		return false;
	}
	long sz = ftell(f);
	if (sz < 0 || sz > 64L * 1024L * 1024L) {
		fclose(f);
		return false;
	}
	fseek(f, 0, SEEK_SET);
	uint8_t *buf = (uint8_t *)malloc((size_t)sz + 1);
	if (!buf) {
		fclose(f);
		return false;
	}
	size_t rd = sz > 0 ? fread(buf, 1, (size_t)sz, f) : 0;
	fclose(f);
	if (sz > 0 && rd != (size_t)sz) {
		free(buf);
		return false;
	}
	buf[rd] = '\0';
	*out_ptr = buf;
	*out_len = rd;
	return true;
}

/* Process-wide in-memory cache of boot JS bundles (with stat mtime/size check)
 * so new sessions avoid re-reading 1.56 MB from disk on every WS connection. */
#define RW_BUNDLE_CACHE_CAP 8

typedef struct rw_cached_file {
	_Atomic int refs;
	char *path;
	uint8_t *bytes;
	size_t len;
	int64_t mtime_sec;
	int64_t mtime_nsec;
	int64_t file_size;
} rw_cached_file;

static pthread_mutex_t g_bundle_cache_mu = PTHREAD_MUTEX_INITIALIZER;
static rw_cached_file *g_bundle_cache[RW_BUNDLE_CACHE_CAP];

static void rw_cached_file_unref(rw_cached_file *e) {
	if (!e) return;
	if (atomic_fetch_sub(&e->refs, 1) == 1) {
		free(e->path);
		free(e->bytes);
		free(e);
	}
}

static rw_cached_file *read_file_bytes_cached(const char *path) {
	if (!path || !*path) return NULL;
	struct stat st;
	if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return NULL;
	int64_t msec = (int64_t)st.st_mtim.tv_sec;
	int64_t mnsec = (int64_t)st.st_mtim.tv_nsec;
	int64_t fsz = (int64_t)st.st_size;

	pthread_mutex_lock(&g_bundle_cache_mu);
	for (size_t i = 0; i < RW_BUNDLE_CACHE_CAP; i++) {
		rw_cached_file *e = g_bundle_cache[i];
		if (e && strcmp(e->path, path) == 0 &&
		    e->mtime_sec == msec && e->mtime_nsec == mnsec && e->file_size == fsz) {
			atomic_fetch_add(&e->refs, 1);
			pthread_mutex_unlock(&g_bundle_cache_mu);
			return e;
		}
	}
	pthread_mutex_unlock(&g_bundle_cache_mu);

	uint8_t *bytes = NULL;
	size_t len = 0;
	if (!read_file_bytes(path, &bytes, &len)) return NULL;

	rw_cached_file *ne = (rw_cached_file *)calloc(1, sizeof(*ne));
	if (!ne) {
		free(bytes);
		return NULL;
	}
	atomic_init(&ne->refs, 2); /* 1 for cache slot + 1 for caller */
	ne->path = rw_strdup_c(path);
	ne->bytes = bytes;
	ne->len = len;
	ne->mtime_sec = msec;
	ne->mtime_nsec = mnsec;
	ne->file_size = fsz;

	rw_cached_file *evicted = NULL;
	pthread_mutex_lock(&g_bundle_cache_mu);
	size_t slot = RW_BUNDLE_CACHE_CAP;
	for (size_t i = 0; i < RW_BUNDLE_CACHE_CAP; i++) {
		if (!g_bundle_cache[i]) {
			slot = i;
			break;
		}
		if (strcmp(g_bundle_cache[i]->path, path) == 0) {
			slot = i;
			break;
		}
	}
	if (slot == RW_BUNDLE_CACHE_CAP) {
		slot = 0;
	}
	evicted = g_bundle_cache[slot];
	g_bundle_cache[slot] = ne;
	pthread_mutex_unlock(&g_bundle_cache_mu);

	if (evicted) rw_cached_file_unref(evicted);
	return ne;
}

static bool is_safe_rel_path(const char *rel, size_t len) {
	if (!rel || len == 0) return false;
	if (rel[0] == '/' || rel[0] == '\\') return false;
	for (size_t i = 0; i < len; i++) {
		if (rel[i] == '\0') return false;
		if (i + 1 < len && rel[i] == '.' && rel[i + 1] == '.') return false;
	}
	return true;
}

static void write_json_out(const char *json, size_t len, uint8_t **out_json, size_t *out_len) {
	if (!out_json || !out_len) return;
	*out_json = NULL;
	*out_len = 0;
	if (!json || len == 0) return;
	uint8_t *buf = (uint8_t *)malloc(len);
	if (!buf) return;
	memcpy(buf, json, len);
	*out_json = buf;
	*out_len = len;
}

static void write_json_cstr(const char *json, uint8_t **out_json, size_t *out_len) {
	if (!json) {
		write_json_out(NULL, 0, out_json, out_len);
		return;
	}
	write_json_out(json, strlen(json), out_json, out_len);
}

static void rw_free_buf(uint8_t *ptr, size_t len) {
	(void)len;
	free(ptr);
}

static bool buf_append_json_quote(rw_buf *out, const char *s, size_t len) {
	if (!rw_buf_push(out, '"')) return false;
	for (size_t i = 0; i < len; i++) {
		unsigned char c = (unsigned char)s[i];
		switch (c) {
			case '"': if (!rw_buf_append_cstr(out, "\\\"")) return false; break;
			case '\\': if (!rw_buf_append_cstr(out, "\\\\")) return false; break;
			case '\b': if (!rw_buf_append_cstr(out, "\\b")) return false; break;
			case '\f': if (!rw_buf_append_cstr(out, "\\f")) return false; break;
			case '\n': if (!rw_buf_append_cstr(out, "\\n")) return false; break;
			case '\r': if (!rw_buf_append_cstr(out, "\\r")) return false; break;
			case '\t': if (!rw_buf_append_cstr(out, "\\t")) return false; break;
			default:
				if (c < 0x20) {
					char esc[8];
					snprintf(esc, sizeof(esc), "\\u%04x", c);
					if (!rw_buf_append_cstr(out, esc)) return false;
				} else {
					if (!rw_buf_push(out, c)) return false;
				}
				break;
		}
	}
	return rw_buf_push(out, '"');
}

static bool buf_append_bytes_json_array(rw_buf *out, const uint8_t *data, size_t len) {
	if (!rw_buf_reserve(out, out->len + len * 4 + 2)) return false;
	if (!rw_buf_push(out, '[')) return false;
	for (size_t i = 0; i < len; i++) {
		if (i > 0 && !rw_buf_push(out, ',')) return false;
		char num[8];
		int n = snprintf(num, sizeof(num), "%u", (unsigned)data[i]);
		if (n > 0 && !rw_buf_append(out, num, (size_t)n)) return false;
	}
	return rw_buf_push(out, ']');
}

static void write_bytes_json_out(const uint8_t *data, size_t len, uint8_t **out_json, size_t *out_len) {
	rw_buf b = {0};
	if (buf_append_bytes_json_array(&b, data, len)) {
		write_json_out((const char *)b.data, b.len, out_json, out_len);
	}
	rw_buf_free(&b);
}

/* Encode raw bytes as a quoted Base64 JSON string to avoid huge JS number arrays. */
static void write_bytes_b64_json_out(const uint8_t *data, size_t len, uint8_t **out_json, size_t *out_len) {
	static const char kB64[] =
	    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	size_t enc_len = ((len + 2) / 3) * 4;
	size_t total = enc_len + 2;
	char *out = (char *)malloc(total + 1);
	if (!out) {
		write_json_cstr("null", out_json, out_len);
		return;
	}
	size_t o = 0;
	out[o++] = '"';
	for (size_t i = 0; i < len; i += 3) {
		uint32_t b0 = data[i];
		uint32_t b1 = (i + 1 < len) ? data[i + 1] : 0;
		uint32_t b2 = (i + 2 < len) ? data[i + 2] : 0;
		uint32_t n = (b0 << 16) | (b1 << 8) | b2;
		out[o++] = kB64[(n >> 18) & 63];
		out[o++] = kB64[(n >> 12) & 63];
		out[o++] = (i + 1 < len) ? kB64[(n >> 6) & 63] : '=';
		out[o++] = (i + 2 < len) ? kB64[n & 63] : '=';
	}
	out[o++] = '"';
	out[o] = '\0';
	write_json_out(out, o, out_json, out_len);
	free(out);
}

static int b64_val(unsigned char c) {
	if (c >= 'A' && c <= 'Z') return c - 'A';
	if (c >= 'a' && c <= 'z') return c - 'a' + 26;
	if (c >= '0' && c <= '9') return c - '0' + 52;
	if (c == '+') return 62;
	if (c == '/') return 63;
	return -1;
}

static bool parse_json_bytes_array(const uint8_t *ptr, size_t len, rw_buf *out);

/* Decode a quoted Base64 JSON string into raw bytes, falling back to JSON byte arrays. */
static bool parse_json_b64_or_bytes_array(const uint8_t *ptr, size_t len, rw_buf *out) {
	if (!ptr || len == 0 || !out) return false;
	size_t s = 0, e = len;
	while (s < e && isspace((unsigned char)ptr[s])) s++;
	while (e > s && isspace((unsigned char)ptr[e - 1])) e--;
	if (e - s >= 2 && ptr[s] == '"' && ptr[e - 1] == '"') {
		s++;
		e--;
		size_t max_bytes = ((e - s) / 4) * 3 + 3;
		if (!rw_buf_reserve(out, max_bytes)) return false;
		uint32_t acc = 0;
		int bits = 0;
		for (size_t i = s; i < e; i++) {
			unsigned char c = ptr[i];
			if (c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\f') continue;
			if (c == '=') break;
			int v = b64_val(c);
			if (v < 0) return false;
			acc = (acc << 6) | (uint32_t)v;
			bits += 6;
			if (bits >= 8) {
				bits -= 8;
				if (!rw_buf_push(out, (char)((acc >> bits) & 0xFF))) return false;
			}
		}
		return true;
	}
	return parse_json_bytes_array(ptr, len, out);
}

static void write_quoted_json_out(const char *s, size_t len, uint8_t **out_json, size_t *out_len) {
	rw_buf b = {0};
	if (buf_append_json_quote(&b, s, len)) {
		write_json_out((const char *)b.data, b.len, out_json, out_len);
	}
	rw_buf_free(&b);
}

/* Decode JSON string or trim unquoted token into a newly allocated NUL-terminated string. */
static char *arg_to_str(const uint8_t *ptr, size_t len, size_t *out_len) {
	if (!ptr || len == 0) {
		if (out_len) *out_len = 0;
		return rw_strdup_len("", 0);
	}
	size_t s = 0, e = len;
	while (s < e && isspace((unsigned char)ptr[s])) s++;
	while (e > s && isspace((unsigned char)ptr[e - 1])) e--;
	size_t slen = e - s;
	if (slen >= 2 && ptr[s] == '"' && ptr[e - 1] == '"') {
		rw_buf b = {0};
		for (size_t i = s + 1; i + 1 < e; i++) {
			if (ptr[i] == '\\' && i + 2 < e) {
				uint8_t esc = ptr[++i];
				if (esc == 'n') rw_buf_push(&b, '\n');
				else if (esc == 'r') rw_buf_push(&b, '\r');
				else if (esc == 't') rw_buf_push(&b, '\t');
				else if (esc == 'b') rw_buf_push(&b, '\b');
				else if (esc == 'f') rw_buf_push(&b, '\f');
				else if (esc == 'u' && i + 4 < e) {
					unsigned int code = 0;
					char hex[5];
					memcpy(hex, ptr + i + 1, 4);
					hex[4] = '\0';
					if (sscanf(hex, "%4x", &code) == 1) {
						i += 4;
						if (code < 0x80) {
							rw_buf_push(&b, (uint8_t)code);
						} else if (code < 0x800) {
							rw_buf_push(&b, (uint8_t)(0xC0 | (code >> 6)));
							rw_buf_push(&b, (uint8_t)(0x80 | (code & 0x3F)));
						} else {
							rw_buf_push(&b, (uint8_t)(0xE0 | (code >> 12)));
							rw_buf_push(&b, (uint8_t)(0x80 | ((code >> 6) & 0x3F)));
							rw_buf_push(&b, (uint8_t)(0x80 | (code & 0x3F)));
						}
					} else {
						rw_buf_push(&b, esc);
					}
				} else {
					rw_buf_push(&b, esc);
				}
			} else {
				rw_buf_push(&b, ptr[i]);
			}
		}
		rw_buf_append_nul(&b);
		if (out_len) *out_len = b.len;
		return (char *)b.data;
	}
	if ((slen == 4 && memcmp(ptr + s, "null", 4) == 0) ||
	    (slen == 9 && memcmp(ptr + s, "undefined", 9) == 0)) {
		if (out_len) *out_len = 0;
		return rw_strdup_len("", 0);
	}
	if (out_len) *out_len = slen;
	return rw_strdup_len((const char *)(ptr + s), slen);
}

static int64_t arg_to_i64(const uint8_t *ptr, size_t len, int64_t fallback) {
	char *s = arg_to_str(ptr, len, NULL);
	if (!s || !*s) {
		free(s);
		return fallback;
	}
	char *end = NULL;
	long long v = strtoll(s, &end, 10);
	int64_t out = (end == s) ? fallback : (int64_t)v;
	free(s);
	return out;
}

static bool arg_to_bool(const uint8_t *ptr, size_t len, bool fallback) {
	if (!ptr || len == 0) return fallback;
	if (len == 4 && memcmp(ptr, "true", 4) == 0) return true;
	if (len == 5 && memcmp(ptr, "false", 5) == 0) return false;
	if (len == 1 && ptr[0] == '1') return true;
	if (len == 1 && ptr[0] == '0') return false;
	char *s = arg_to_str(ptr, len, NULL);
	if (!s) return fallback;
	bool out = fallback;
	if (strcmp(s, "true") == 0 || strcmp(s, "1") == 0) out = true;
	else if (strcmp(s, "false") == 0 || strcmp(s, "0") == 0) out = false;
	free(s);
	return out;
}

static double arg_to_f64(const uint8_t *ptr, size_t len, double fallback) {
	char *s = arg_to_str(ptr, len, NULL);
	if (!s || !*s) {
		free(s);
		return fallback;
	}
	char *end = NULL;
	double v = strtod(s, &end);
	double out = (end == s) ? fallback : v;
	free(s);
	return out;
}

static bool parse_json_bytes_array(const uint8_t *ptr, size_t len, rw_buf *out) {
	out->len = 0;
	if (!ptr || len == 0) return false;
	size_t i = 0;
	while (i < len && isspace((unsigned char)ptr[i])) i++;
	if (i < len && ptr[i] == '[') {
		i++;
		while (i < len) {
			while (i < len && isspace((unsigned char)ptr[i])) i++;
			if (i < len && ptr[i] == ']') return true;
			char tmp[32];
			size_t t = 0;
			while (i < len && t + 1 < sizeof(tmp) && (ptr[i] == '-' || isdigit((unsigned char)ptr[i]))) {
				tmp[t++] = (char)ptr[i++];
			}
			tmp[t] = '\0';
			if (t == 0) return false;
			long v = strtol(tmp, NULL, 10);
			if (!rw_buf_push(out, (uint8_t)(v & 0xff))) return false;
			while (i < len && isspace((unsigned char)ptr[i])) i++;
			if (i < len && ptr[i] == ',') {
				i++;
				continue;
			}
			if (i < len && ptr[i] == ']') return true;
			break;
		}
		return false;
	}
	size_t slen = 0;
	char *s = arg_to_str(ptr, len, &slen);
	if (!s) return false;
	bool ok = rw_buf_append(out, s, slen);
	free(s);
	return ok;
}

static const EVP_MD *resolve_evp_md(const char *alg) {
	if (!alg) return NULL;
	char u[32];
	size_t n = 0;
	for (size_t i = 0; alg[i] && n + 1 < sizeof(u); i++) {
		unsigned char c = (unsigned char)alg[i];
		if (c == '-' || c == '_') continue;
		u[n++] = (char)toupper(c);
	}
	u[n] = '\0';
	if (strcmp(u, "SHA1") == 0) return EVP_sha1();
	if (strcmp(u, "SHA256") == 0) return EVP_sha256();
	if (strcmp(u, "SHA384") == 0) return EVP_sha384();
	if (strcmp(u, "SHA512") == 0) return EVP_sha512();
	return NULL;
}

/* =========================================================================
 * WireProtocol v1 constants & minimal reader/encoder
 * ========================================================================= */

#define K_WIRE_MAGIC0 0x53 /* 'S' */
#define K_WIRE_MAGIC1 0x57 /* 'W' */
#define K_WIRE_VERSION 1
#define K_WIRE_HEADER_BYTES 12
#define K_WIRE_FLAG_LZ4 (1 << 2)
#define K_WIRE_OP_INIT 0x01
#define K_WIRE_OP_MUTATIONS 0x06
#define K_WIRE_OP_CANVAS_FRAME 0x18
#define K_WIRE_OP_CUSTOM 0x7f
#define K_WIRE_TAG_UNDEFINED 0x00
#define K_WIRE_TAG_NULL 0x01
#define K_WIRE_TAG_FALSE 0x02
#define K_WIRE_TAG_TRUE 0x03
#define K_WIRE_TAG_INT32 0x04
#define K_WIRE_TAG_FLOAT64 0x05
#define K_WIRE_TAG_STRING 0x06
#define K_WIRE_TAG_STR_REF 0x07
#define K_WIRE_TAG_BYTES 0x08
#define K_WIRE_TAG_ARRAY 0x09
#define K_WIRE_TAG_OBJECT 0x0a

typedef struct wire_str {
	const char *ptr;
	size_t len;
} wire_str;

typedef struct wire_reader {
	const uint8_t *data;
	size_t len;
	size_t pos;
	wire_str *strs;
	size_t str_count;
	size_t str_cap;
} wire_reader;

static void wire_reader_free(wire_reader *r) {
	free(r->strs);
	r->strs = NULL;
	r->str_count = 0;
	r->str_cap = 0;
}

static bool wire_reader_push_str(wire_reader *r, const char *p, size_t n) {
	if (r->str_count == r->str_cap) {
		size_t ncap = r->str_cap ? r->str_cap * 2 : 16;
		wire_str *ns = (wire_str *)realloc(r->strs, ncap * sizeof(*ns));
		if (!ns) return false;
		r->strs = ns;
		r->str_cap = ncap;
	}
	r->strs[r->str_count].ptr = p;
	r->strs[r->str_count].len = n;
	r->str_count++;
	return true;
}

static bool wire_read_varuint(wire_reader *r, uint32_t *out) {
	uint32_t v = 0;
	int shift = 0;
	while (r->pos < r->len && shift < 35) {
		uint8_t b = r->data[r->pos++];
		v |= (uint32_t)(b & 0x7f) << shift;
		if ((b & 0x80) == 0) {
			*out = v;
			return true;
		}
		shift += 7;
	}
	return false;
}

static bool wire_read_str(wire_reader *r, wire_str *out) {
	if (r->pos >= r->len) return false;
	uint8_t tag = r->data[r->pos++];
	if (tag == K_WIRE_TAG_STRING) {
		uint32_t n = 0;
		if (!wire_read_varuint(r, &n) || r->pos + n > r->len) return false;
		out->ptr = (const char *)(r->data + r->pos);
		out->len = n;
		r->pos += n;
		return wire_reader_push_str(r, out->ptr, out->len);
	}
	if (tag == K_WIRE_TAG_STR_REF) {
		uint32_t idx = 0;
		if (!wire_read_varuint(r, &idx) || idx >= r->str_count) return false;
		*out = r->strs[idx];
		return true;
	}
	return false;
}

static bool wire_skip_value(wire_reader *r, int depth) {
	if (depth > 16 || r->pos >= r->len) return false;
	uint8_t tag = r->data[r->pos++];
	switch (tag) {
		case K_WIRE_TAG_UNDEFINED:
		case K_WIRE_TAG_NULL:
		case K_WIRE_TAG_FALSE:
		case K_WIRE_TAG_TRUE:
			return true;
		case K_WIRE_TAG_INT32: {
			uint32_t zz = 0;
			return wire_read_varuint(r, &zz);
		}
		case K_WIRE_TAG_FLOAT64:
			if (r->pos + 8 > r->len) return false;
			r->pos += 8;
			return true;
		case K_WIRE_TAG_STRING: {
			uint32_t n = 0;
			if (!wire_read_varuint(r, &n) || r->pos + n > r->len) return false;
			if (!wire_reader_push_str(r, (const char *)(r->data + r->pos), n)) return false;
			r->pos += n;
			return true;
		}
		case K_WIRE_TAG_STR_REF: {
			uint32_t idx = 0;
			return wire_read_varuint(r, &idx);
		}
		case K_WIRE_TAG_BYTES: {
			uint32_t n = 0;
			if (!wire_read_varuint(r, &n) || r->pos + n > r->len) return false;
			r->pos += n;
			return true;
		}
		case K_WIRE_TAG_ARRAY: {
			uint32_t count = 0;
			if (!wire_read_varuint(r, &count)) return false;
			for (uint32_t i = 0; i < count; i++) {
				if (!wire_skip_value(r, depth + 1)) return false;
			}
			return true;
		}
		case K_WIRE_TAG_OBJECT: {
			uint32_t count = 0;
			if (!wire_read_varuint(r, &count)) return false;
			for (uint32_t i = 0; i < count; i++) {
				wire_str k;
				if (!wire_read_str(r, &k)) return false;
				if (!wire_skip_value(r, depth + 1)) return false;
			}
			return true;
		}
		default:
			return false;
	}
}

static bool wire_str_eq(wire_str s, const char *lit) {
	size_t n = strlen(lit);
	return s.len == n && memcmp(s.ptr, lit, n) == 0;
}

typedef struct paint_init_caps {
	bool found_init;
	bool has_paint_frames;
	bool paint_frames;
	char codec[32];
	int32_t fps;
	int32_t bitrate;
	int32_t width;
	int32_t height;
} paint_init_caps;

static paint_init_caps parse_init_paint_caps(const uint8_t *data, size_t len) {
	paint_init_caps caps;
	memset(&caps, 0, sizeof(caps));
	if (!data || len < K_WIRE_HEADER_BYTES + 2) return caps;
	if (data[0] != K_WIRE_MAGIC0 || data[1] != K_WIRE_MAGIC1 || data[2] != K_WIRE_VERSION) return caps;
	if (data[4] != K_WIRE_OP_INIT || data[3] != 0) return caps;
	caps.found_init = true;

	wire_reader r = {data, len, K_WIRE_HEADER_BYTES, NULL, 0, 0};
	if (r.pos >= r.len || r.data[r.pos++] != K_WIRE_TAG_OBJECT) return caps;
	uint32_t count = 0;
	if (!wire_read_varuint(&r, &count)) return caps;
	for (uint32_t i = 0; i < count && r.pos < r.len; i++) {
		wire_str key;
		if (!wire_read_str(&r, &key) || r.pos >= r.len) break;
		uint8_t vtag = r.data[r.pos];
		if (wire_str_eq(key, "paintFrames") && (vtag == K_WIRE_TAG_TRUE || vtag == K_WIRE_TAG_FALSE)) {
			r.pos++;
			caps.has_paint_frames = true;
			caps.paint_frames = (vtag == K_WIRE_TAG_TRUE);
		} else if (wire_str_eq(key, "paintFrameCodec") && (vtag == K_WIRE_TAG_STRING || vtag == K_WIRE_TAG_STR_REF)) {
			wire_str cv;
			if (!wire_read_str(&r, &cv)) break;
			size_t cn = cv.len < sizeof(caps.codec) - 1 ? cv.len : sizeof(caps.codec) - 1;
			memcpy(caps.codec, cv.ptr, cn);
			caps.codec[cn] = '\0';
		} else if ((wire_str_eq(key, "paintFrameFps") || wire_str_eq(key, "paintFrameBitrate") ||
		            wire_str_eq(key, "viewportWidth") || wire_str_eq(key, "viewportHeight")) &&
		           (vtag == K_WIRE_TAG_INT32 || vtag == K_WIRE_TAG_FLOAT64)) {
			int32_t val = 0;
			r.pos++;
			if (vtag == K_WIRE_TAG_INT32) {
				uint32_t zz = 0;
				if (!wire_read_varuint(&r, &zz)) break;
				val = (int32_t)((zz >> 1) ^ (uint32_t)(-(int32_t)(zz & 1)));
			} else {
				if (r.pos + 8 > r.len) break;
				double dv = 0.0;
				memcpy(&dv, r.data + r.pos, 8);
				r.pos += 8;
				val = (int32_t)dv;
			}
			if (wire_str_eq(key, "paintFrameFps")) caps.fps = val;
			else if (wire_str_eq(key, "paintFrameBitrate")) caps.bitrate = val;
			else if (wire_str_eq(key, "viewportWidth")) caps.width = val;
			else if (wire_str_eq(key, "viewportHeight")) caps.height = val;
		} else {
			if (!wire_skip_value(&r, 0)) break;
		}
	}
	wire_reader_free(&r);
	return caps;
}

static void wb_varuint(rw_buf *b, size_t v) {
	do {
		uint8_t byte = (uint8_t)(v & 0x7f);
		v >>= 7;
		if (v) byte |= 0x80;
		rw_buf_push(b, byte);
	} while (v);
}

static void wb_str(rw_buf *b, const char *s, size_t n) {
	rw_buf_push(b, K_WIRE_TAG_STRING);
	wb_varuint(b, n);
	rw_buf_append(b, s, n);
}

static void wb_cstr(rw_buf *b, const char *s) {
	wb_str(b, s ? s : "", s ? strlen(s) : 0);
}

static void wb_i32(rw_buf *b, int32_t v) {
	rw_buf_push(b, K_WIRE_TAG_INT32);
	uint32_t zz = ((uint32_t)v << 1) ^ (uint32_t)(v >> 31);
	wb_varuint(b, zz);
}

static void wb_finish(rw_buf *b, uint8_t opcode, uint16_t seq) {
	uint32_t raw_len = (uint32_t)(b->len - K_WIRE_HEADER_BYTES);
	b->data[0] = K_WIRE_MAGIC0;
	b->data[1] = K_WIRE_MAGIC1;
	b->data[2] = K_WIRE_VERSION;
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

/* =========================================================================
 * Session data structures
 * ========================================================================= */

typedef struct timer_entry {
	int64_t id;
	int64_t due_ms;
	int64_t interval_ms;
	bool repeat;
} timer_entry;

typedef enum task_kind {
	TASK_BINARY = 0,
	TASK_FETCH_DONE,
	TASK_FETCH_STREAM_START,
	TASK_FETCH_STREAM_CHUNK,
	TASK_FETCH_STREAM_END,
	TASK_EVAL_CODE,
	TASK_WS_EVENT,
	TASK_WORKER_EVENT,
} task_kind;

typedef struct rw_task {
	task_kind kind;
	uint8_t *bytes;
	size_t bytes_len;
	int64_t req_id;
	int fetch_rc;
	rw_fetch_result fetch_res;
	char *code;
	char *filename;
	int64_t target_id;
	char *ev_type;
	int close_code;
	bool is_binary;
	char *payload_json;
	struct rw_task *next;
} rw_task;

static void task_free(rw_task *t) {
	if (!t) return;
	free(t->bytes);
	if (t->kind == TASK_FETCH_DONE || t->kind == TASK_FETCH_STREAM_START) {
		rw_fetch_result_free(&t->fetch_res);
	}
	free(t->code);
	free(t->filename);
	free(t->ev_type);
	free(t->payload_json);
	free(t);
}

#define K_MAX_CONCURRENT_FETCHES 48
#define K_MAX_QUEUED_FETCHES 1024
#define K_MAX_ACTIVE_STREAMS 16

typedef struct active_stream {
	int64_t req_id;
	volatile int abort_flag;
	struct active_stream *next;
} active_stream;

typedef struct pending_fetch {
	int64_t req_id;
	char *url;
	char *method;
	char *hdr_json;
	uint8_t *body;
	size_t body_len;
	struct pending_fetch *next;
} pending_fetch;

static void pending_fetch_free(pending_fetch *pf) {
	if (!pf) return;
	free(pf->url);
	free(pf->method);
	free(pf->hdr_json);
	free(pf->body);
	free(pf);
}

typedef struct vdom_kv {
	char *key;
	char *val;
} vdom_kv;

typedef struct vdom_listener {
	char *ev;
	int32_t cb_idx;
} vdom_listener;

typedef struct vdom_node {
	int32_t id;
	char *tag;
	char *text;
	vdom_kv *attrs;
	size_t attr_count;
	size_t attr_cap;
	int32_t *children;
	size_t child_count;
	size_t child_cap;
	vdom_listener *listeners;
	size_t listener_count;
	size_t listener_cap;
} vdom_node;

struct rw_session {
	rw_session_store *store;
	pthread_mutex_t cb_mu;
	rw_send_fn send_fn;
	rw_log_fn log_fn;
	void *user_data;

	pthread_mutex_t mu;
	pthread_cond_t cv;
	rw_task *qhead;
	rw_task *qtail;
	timer_entry *timers;
	size_t timer_count;
	size_t timer_cap;
	_Atomic bool stop;

	pthread_mutex_t fetch_mu;
	pending_fetch *pf_head;
	pending_fetch *pf_tail;
	size_t pf_count;
	_Atomic int inflight_fetches;
	_Atomic int refcount;
	active_stream *streams;
	size_t stream_count;

	_Atomic bool has_binary_handler;
	_Atomic uint16_t wire_seq;
	pthread_t thread;

	pthread_mutex_t vdom_mu;
	int32_t next_node_id;
	vdom_node *nodes;
	size_t node_count;
	size_t node_cap;

	pthread_mutex_t coro_mu;
	_Atomic(Js2wasmSession *) js_sess;
	_Atomic int64_t active_timer_id;
	_Atomic int64_t active_timer_start_ms;
	_Atomic int64_t active_timer_deadline_ms;
	_Atomic uint64_t active_timer_gen;
	_Atomic bool watchdog_tripped;
	_Atomic(rw_render_ctx *) render;

	rw_webapi_state *webapi;
	rw_ws_manager *ws_mgr;
	rw_worker_manager *worker_mgr;
	rw_gl_mgr *gl_mgr;

	_Atomic bool render_dirty;
	_Atomic bool paint_frames_enabled;
	uint32_t render_target_fps;
	uint32_t render_target_bitrate;
	int64_t last_render_flush_ms;

	uint64_t unhandled_rej_suppressed;
	int64_t unhandled_rej_window_start_ms;
	uint32_t unhandled_rej_in_window;

	int64_t start_ns;
	char *dist_dir;
	char *native_dir;
};

static void sess_enqueue(rw_session *sess, rw_task *t) {
	pthread_mutex_lock(&sess->mu);
	if (atomic_load(&sess->stop)) {
		pthread_mutex_unlock(&sess->mu);
		task_free(t);
		return;
	}
	t->next = NULL;
	if (sess->qtail) sess->qtail->next = t;
	else sess->qhead = t;
	sess->qtail = t;
	pthread_cond_signal(&sess->cv);
	pthread_mutex_unlock(&sess->mu);
}

static void sess_log(rw_session *sess, int level, const char *msg) {
	rw_log_fn fn = NULL;
	void *ud = NULL;
	pthread_mutex_lock(&sess->cb_mu);
	fn = sess->log_fn;
	ud = sess->user_data;
	pthread_mutex_unlock(&sess->cb_mu);
	if (fn) fn(ud, level, msg ? msg : "");
	else fprintf(stderr, "[rw-js2wasm:%d] %s\n", level, msg ? msg : "");
}

static void sess_send_bytes(rw_session *sess, const uint8_t *ptr, size_t len) {
	if (!ptr || len == 0) return;
	rw_send_fn fn = NULL;
	void *ud = NULL;
	pthread_mutex_lock(&sess->cb_mu);
	fn = sess->send_fn;
	ud = sess->user_data;
	pthread_mutex_unlock(&sess->cb_mu);
	if (fn) fn(ud, ptr, len);
}

static void sess_emit_vdom_mutation(rw_session *sess,
                                    const char *op,
                                    int32_t node_id,
                                    const char *a,
                                    size_t a_len,
                                    const char *b,
                                    size_t b_len,
                                    int32_t extra) {
	rw_render_ctx *rc = atomic_load(&sess->render);
	if (rc) {
		if (strcmp(op, "createElement") == 0) {
			rw_render_create_element(rc, (uint32_t)node_id, a ? a : "div");
			atomic_store(&sess->render_dirty, true);
		} else if (strcmp(op, "appendChild") == 0) {
			rw_render_append_child(rc, (uint32_t)node_id, (uint32_t)extra);
			atomic_store(&sess->render_dirty, true);
		} else if (strcmp(op, "setText") == 0) {
			rw_render_set_text(rc, (uint32_t)node_id, a ? a : "", a_len);
			atomic_store(&sess->render_dirty, true);
		} else if (strcmp(op, "setAttr") == 0) {
			rw_render_set_attr(rc, (uint32_t)node_id, a ? a : "", b ? b : "");
			atomic_store(&sess->render_dirty, true);
		}
	}
	rw_buf wb = {0};
	if (!rw_buf_reserve(&wb, 128 + a_len + b_len)) return;
	wb.len = K_WIRE_HEADER_BYTES;
	memset(wb.data, 0, K_WIRE_HEADER_BYTES);
	rw_buf_push(&wb, K_WIRE_TAG_OBJECT);
	wb_varuint(&wb, 6);
	wb_cstr(&wb, "kind");
	wb_cstr(&wb, "MUTATIONS");
	wb_cstr(&wb, "op");
	wb_cstr(&wb, op);
	wb_cstr(&wb, "nodeId");
	wb_i32(&wb, node_id);
	wb_cstr(&wb, "a");
	wb_str(&wb, a ? a : "", a_len);
	wb_cstr(&wb, "b");
	wb_str(&wb, b ? b : "", b_len);
	wb_cstr(&wb, "extra");
	wb_i32(&wb, extra);
	wb_finish(&wb, K_WIRE_OP_CUSTOM, atomic_fetch_add(&sess->wire_seq, 1));
	sess_send_bytes(sess, wb.data, wb.len);
	rw_buf_free(&wb);
}

static void sess_drain_outbound_coro_calls(rw_session *sess) {
	Js2wasmSession *s = atomic_load(&sess->js_sess);
	if (!s) return;
	size_t cap = 4096;
	uint8_t *buf = (uint8_t *)malloc(cap);
	if (!buf) return;
	size_t out_len = 0;
	int32_t rc = js2wasm_session_drain_outbound_calls(s, buf, cap, &out_len);
	if (rc == -2 && out_len > 0) {
		uint8_t *nb = (uint8_t *)realloc(buf, out_len);
		if (!nb) {
			free(buf);
			return;
		}
		buf = nb;
		cap = out_len;
		rc = js2wasm_session_drain_outbound_calls(s, buf, cap, &out_len);
	}
	if (rc == 0 && out_len > 2) {
		rw_buf wb = {0};
		if (rw_buf_reserve(&wb, K_WIRE_HEADER_BYTES + 64 + out_len)) {
			wb.len = K_WIRE_HEADER_BYTES;
			memset(wb.data, 0, K_WIRE_HEADER_BYTES);
			rw_buf_push(&wb, K_WIRE_TAG_OBJECT);
			wb_varuint(&wb, 2);
			wb_cstr(&wb, "kind");
			wb_cstr(&wb, "CORO_HOST_CALL");
			wb_cstr(&wb, "calls");
			wb_str(&wb, (const char *)buf, out_len);
			wb_finish(&wb, K_WIRE_OP_CUSTOM, atomic_fetch_add(&sess->wire_seq, 1));
			sess_send_bytes(sess, wb.data, wb.len);
			rw_buf_free(&wb);
		}
	}
	free(buf);
}

static void render_send_trampoline(void *ud, const uint8_t *data, size_t len);

static rw_render_ctx *sess_ensure_render_ctx(rw_session *sess, uint32_t w, uint32_t h) {
	rw_render_ctx *rc = atomic_load(&sess->render);
	if (rc) return rc;
	if (w < 16) w = 1280;
	if (h < 16) h = 720;
	rw_render_ctx *created = rw_render_create(w, h, render_send_trampoline, sess);
	if (!created) return NULL;
	rw_render_set_codec(created, RW_RENDER_CODEC_H264);
	rw_render_set_video_options(created, sess->render_target_fps, sess->render_target_bitrate);
	pthread_mutex_lock(&sess->coro_mu);
	rc = atomic_load(&sess->render);
	if (!rc) {
		atomic_store(&sess->render, created);
		rc = created;
		created = NULL;
	}
	pthread_mutex_unlock(&sess->coro_mu);
	if (created) rw_render_destroy(created);
	return rc;
}

static void sess_apply_paint_init_caps(rw_session *sess, const uint8_t *data, size_t len) {
	paint_init_caps caps = parse_init_paint_caps(data, len);
	if (!caps.found_init) return;
	if (sess->webapi && (caps.width >= 16 || caps.height >= 16 || caps.fps > 0)) {
		int32_t vw = caps.width >= 16 ? caps.width : 1280;
		int32_t vh = caps.height >= 16 ? caps.height : 720;
		uint32_t vfps = sess->render_target_fps;
		if (caps.fps > 0) {
			int32_t f = caps.fps < 1 ? 1 : (caps.fps > 60 ? 60 : caps.fps);
			vfps = (uint32_t)f;
		}
		rw_webapi_set_viewport(sess->webapi, vw, vh, 1.0, vfps);
	}
	if (caps.fps > 0) {
		int32_t f = caps.fps < 1 ? 1 : (caps.fps > 60 ? 60 : caps.fps);
		sess->render_target_fps = (uint32_t)f;
	}
	if (caps.bitrate >= 100000) {
		sess->render_target_bitrate = (uint32_t)caps.bitrate;
	}
	if (caps.has_paint_frames) {
		atomic_store(&sess->paint_frames_enabled, caps.paint_frames);
	}
	rw_render_ctx *rc = atomic_load(&sess->render);
	if (!rc && atomic_load(&sess->paint_frames_enabled)) {
		uint32_t rw = caps.width >= 16 ? (uint32_t)caps.width : 1280;
		uint32_t rh = caps.height >= 16 ? (uint32_t)caps.height : 720;
		rc = sess_ensure_render_ctx(sess, rw, rh);
	}
	if (!rc) return;
	if (caps.width >= 16 && caps.height >= 16) {
		rw_render_resize(rc, (uint32_t)caps.width, (uint32_t)caps.height);
	}
	if (caps.codec[0]) {
		if (strcmp(caps.codec, "h264") == 0) rw_render_set_codec(rc, RW_RENDER_CODEC_H264);
		else if (strcmp(caps.codec, "png") == 0) rw_render_set_codec(rc, RW_RENDER_CODEC_PNG);
		else if (strcmp(caps.codec, "zlib") == 0) rw_render_set_codec(rc, RW_RENDER_CODEC_ZLIB);
		else if (strcmp(caps.codec, "raw") == 0) rw_render_set_codec(rc, RW_RENDER_CODEC_RAW);
	} else if (caps.paint_frames) {
		rw_render_set_codec(rc, RW_RENDER_CODEC_H264);
	}
	rw_render_set_video_options(rc, sess->render_target_fps, sess->render_target_bitrate);
	if (atomic_load(&sess->paint_frames_enabled)) {
		rw_render_request_keyframe(rc);
		atomic_store(&sess->render_dirty, true);
	}
}

static int64_t sess_next_render_due_ms(const rw_session *sess, int64_t now) {
	if (!atomic_load(&sess->paint_frames_enabled) || !atomic_load(&sess->render_dirty)) return -1;
	uint32_t fps = sess->render_target_fps > 0 ? sess->render_target_fps : 1;
	int64_t interval_ms = 1000 / (int64_t)fps;
	if (interval_ms < 1) interval_ms = 1;
	int64_t due = sess->last_render_flush_ms + interval_ms;
	return due <= now ? now : due;
}

static void sess_flush_render_if_dirty(rw_session *sess) {
	if (!atomic_load(&sess->paint_frames_enabled) || !atomic_load(&sess->render_dirty)) return;
	int64_t now = monotonic_ms();
	uint32_t fps = sess->render_target_fps > 0 ? sess->render_target_fps : 1;
	int64_t interval_ms = 1000 / (int64_t)fps;
	if (interval_ms < 1) interval_ms = 1;
	if (sess->last_render_flush_ms > 0 && (now - sess->last_render_flush_ms) < interval_ms) return;
	if (!atomic_exchange(&sess->render_dirty, false)) return;
	rw_render_ctx *rc = atomic_load(&sess->render);
	if (!rc) return;
	sess->last_render_flush_ms = now;
	size_t flen = 0;
	(void)rw_render_flush_frame(rc, 0.0f, &flen);
}

static void sess_drain_logs(rw_session *sess) {
	Js2wasmSession *s = atomic_load(&sess->js_sess);
	if (!s) return;
	uint8_t *ptr = NULL;
	size_t len = 0;
	(void)js2wasm_session_take_logs(s, &ptr, &len);
	if (ptr) js2wasm_session_free(ptr, len);
}

static char *sess_take_error(rw_session *sess) {
	Js2wasmSession *s = atomic_load(&sess->js_sess);
	if (!s) return NULL;
	uint8_t *ptr = NULL;
	size_t len = 0;
	char *err = NULL;
	if (js2wasm_session_take_error(s, &ptr, &len) == 0 && ptr && len > 0) {
		err = rw_strdup_len((const char *)ptr, len);
	}
	if (ptr) js2wasm_session_free(ptr, len);
	return err;
}

static bool sess_eval_source(rw_session *sess, const char *src, size_t src_len, const char *label) {
	Js2wasmSession *s = atomic_load(&sess->js_sess);
	if (!s) return false;
	int64_t t_start = monotonic_ms();
	int32_t rc = js2wasm_session_eval(
	    s,
	    (const uint8_t *)src,
	    src_len,
	    (const uint8_t *)label,
	    strlen(label));
	int64_t elapsed = monotonic_ms() - t_start;
	sess_drain_logs(sess);
	if (rc != 0) {
		char *err = sess_take_error(sess);
		char msg[1024];
		if (err && *err) {
			snprintf(msg, sizeof(msg), "%s (%lldms): %s", label, (long long)elapsed, err);
		} else {
			snprintf(msg, sizeof(msg), "%s (%lldms): js2wasm eval exited with code %d",
			         label, (long long)elapsed, rc);
		}
		free(err);
		sess_log(sess, 3, msg);
		return false;
	}
	char msg[512];
	snprintf(msg, sizeof(msg), "loaded %s (%zuB) in %lldms", label, src_len, (long long)elapsed);
	sess_log(sess, 1, msg);
	if (src && memmem(src, src_len, "__rw_on_binary", 14) != NULL) {
		atomic_store(&sess->has_binary_handler, true);
	}
	return true;
}

static bool sess_eval_file(rw_session *sess, const char *path, const char *label) {
	rw_cached_file *cf = read_file_bytes_cached(path);
	if (!cf) {
		char msg[512];
		snprintf(msg, sizeof(msg), "failed to read %s", path);
		sess_log(sess, 3, msg);
		return false;
	}
	bool ok = sess_eval_source(sess, (const char *)cf->bytes, cf->len, label ? label : path);
	rw_cached_file_unref(cf);
	return ok;
}

static bool sess_call_global(rw_session *sess, const char *name, const char *arg_json, size_t arg_len, const char *ctx_label) {
	Js2wasmSession *s = atomic_load(&sess->js_sess);
	if (!s || !name) return false;
	uint8_t *out_ptr = NULL;
	size_t out_len = 0;
	int32_t rc = js2wasm_session_call_global(
	    s,
	    (const uint8_t *)name,
	    strlen(name),
	    (const uint8_t *)arg_json,
	    arg_len,
	    &out_ptr,
	    &out_len);
	if (out_ptr) js2wasm_session_free(out_ptr, out_len);
	sess_drain_logs(sess);
	if (rc != 0) {
		char *err = sess_take_error(sess);
		char msg[1024];
		if (err && *err) {
			snprintf(msg, sizeof(msg), "%s (%s): %s", ctx_label, name, err);
			if (strcmp(name, "__rw_on_binary") == 0 && strstr(err, "is not defined") != NULL) {
				atomic_store(&sess->has_binary_handler, false);
			}
		} else {
			snprintf(msg, sizeof(msg), "%s (%s): rc=%d", ctx_label, name, rc);
		}
		free(err);
		sess_log(sess, 3, msg);
		return false;
	}
	return true;
}

static void sess_pump_coros(rw_session *sess, Js2wasmSession *s) {
	if (!s) return;
	js2wasm_session_drain_promises(s);
	js2wasm_session_step_coros(s);
	js2wasm_session_drain_promises(s);
	sess_drain_outbound_coro_calls(sess);

	static const int64_t kRejWindowMs = 1000;
	static const uint32_t kRejMaxPerWindow = 50;
	static const size_t kRejMaxMsgLen = 2048;
	static const uint32_t kRejMaxDrainPerPump = 4096;
	uint8_t *rej_ptr = NULL;
	size_t rej_len = 0;
	uint32_t drained = 0;
	while (drained < kRejMaxDrainPerPump &&
	       js2wasm_session_take_unhandled(s, &rej_ptr, &rej_len) == 1) {
		drained++;
		int64_t now = monotonic_ms();
		if (sess->unhandled_rej_window_start_ms == 0 ||
		    now - sess->unhandled_rej_window_start_ms >= kRejWindowMs) {
			if (sess->unhandled_rej_suppressed > 0) {
				char smsg[256];
				snprintf(smsg, sizeof(smsg),
				         "unhandled promise rejection: suppressed %llu additional rejection(s) in previous %lldms window",
				         (unsigned long long)sess->unhandled_rej_suppressed, (long long)kRejWindowMs);
				sess_log(sess, 3, smsg);
				sess->unhandled_rej_suppressed = 0;
			}
			sess->unhandled_rej_window_start_ms = now;
			sess->unhandled_rej_in_window = 0;
		}
		if (sess->unhandled_rej_in_window < kRejMaxPerWindow) {
			sess->unhandled_rej_in_window++;
			size_t show_len = rej_len;
			bool truncated = false;
			if (show_len > kRejMaxMsgLen) {
				show_len = kRejMaxMsgLen;
				truncated = true;
			}
			rw_buf m = {0};
			rw_buf_append_cstr(&m, "unhandled promise rejection: ");
			if (rej_ptr && show_len > 0) rw_buf_append(&m, rej_ptr, show_len);
			else rw_buf_append_cstr(&m, "undefined");
			if (truncated) rw_buf_append_cstr(&m, "...[truncated]");
			rw_buf_append_nul(&m);
			if (m.data) sess_log(sess, 3, (const char *)m.data);
			rw_buf_free(&m);
			if (sess->unhandled_rej_in_window == kRejMaxPerWindow) {
				char lmsg[256];
				snprintf(lmsg, sizeof(lmsg),
				         "unhandled promise rejection: rate limit reached (%u/%lldms); suppressing further logs",
				         kRejMaxPerWindow, (long long)kRejWindowMs);
				sess_log(sess, 3, lmsg);
			}
		} else {
			sess->unhandled_rej_suppressed++;
		}
		if (rej_ptr) js2wasm_session_free(rej_ptr, rej_len);
		rej_ptr = NULL;
		rej_len = 0;
	}
}

/* =========================================================================
 * Process-wide per-timer watchdog
 * ========================================================================= */

static pthread_mutex_t g_watchdog_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_watchdog_cv = PTHREAD_COND_INITIALIZER;
static rw_session **g_watchdog_sessions = NULL;
static size_t g_watchdog_count = 0;
static size_t g_watchdog_cap = 0;
static pthread_t g_watchdog_thread;
static bool g_watchdog_started = false;
static bool g_watchdog_stop = false;

static void *watchdog_thread_fn(void *arg) {
	(void)arg;
	pthread_mutex_lock(&g_watchdog_mu);
	while (!g_watchdog_stop) {
		struct timespec ts;
		clock_gettime(CLOCK_REALTIME, &ts);
		ts.tv_nsec += 250000000L;
		if (ts.tv_nsec >= 1000000000L) {
			ts.tv_sec += 1;
			ts.tv_nsec -= 1000000000L;
		}
		pthread_cond_timedwait(&g_watchdog_cv, &g_watchdog_mu, &ts);
		if (g_watchdog_stop) break;
		int64_t now = monotonic_ms();
		for (size_t i = 0; i < g_watchdog_count; i++) {
			rw_session *s = g_watchdog_sessions[i];
			if (!s) continue;
			uint64_t gen = atomic_load(&s->active_timer_gen);
			int64_t deadline = atomic_load(&s->active_timer_deadline_ms);
			if (deadline > 0 && now > deadline && !atomic_exchange(&s->watchdog_tripped, true)) {
				int64_t tid = atomic_load(&s->active_timer_id);
				int64_t started = atomic_load(&s->active_timer_start_ms);
				pthread_mutex_lock(&s->coro_mu);
				if (atomic_load(&s->active_timer_gen) == gen &&
				    atomic_load(&s->active_timer_deadline_ms) > 0) {
					char msg[256];
					snprintf(msg, sizeof(msg),
					         "[rw-watchdog] aborting runaway %s id=%lld after %lldms",
					         tid < 0 ? "fetch" : "timer",
					         (long long)(tid < 0 ? -tid : tid),
					         (long long)(now - started));
					sess_log(s, 3, msg);
					Js2wasmSession *js = atomic_load(&s->js_sess);
					if (js) js2wasm_session_terminate(js);
				}
				pthread_mutex_unlock(&s->coro_mu);
			}
		}
	}
	pthread_mutex_unlock(&g_watchdog_mu);
	return NULL;
}

static void watchdog_register(rw_session *s) {
	if (!s) return;
	pthread_mutex_lock(&g_watchdog_mu);
	if (!g_watchdog_started) {
		g_watchdog_stop = false;
		if (pthread_create(&g_watchdog_thread, NULL, watchdog_thread_fn, NULL) == 0) {
			g_watchdog_started = true;
		}
	}
	for (size_t i = 0; i < g_watchdog_count; i++) {
		if (g_watchdog_sessions[i] == s) {
			pthread_mutex_unlock(&g_watchdog_mu);
			return;
		}
	}
	if (g_watchdog_count == g_watchdog_cap) {
		size_t ncap = g_watchdog_cap ? g_watchdog_cap * 2 : 8;
		rw_session **ns = (rw_session **)realloc(g_watchdog_sessions, ncap * sizeof(*ns));
		if (ns) {
			g_watchdog_sessions = ns;
			g_watchdog_cap = ncap;
		}
	}
	if (g_watchdog_count < g_watchdog_cap) {
		g_watchdog_sessions[g_watchdog_count++] = s;
	}
	pthread_mutex_unlock(&g_watchdog_mu);
}

static void watchdog_unregister(rw_session *s) {
	if (!s) return;
	pthread_mutex_lock(&g_watchdog_mu);
	for (size_t i = 0; i < g_watchdog_count; i++) {
		if (g_watchdog_sessions[i] == s) {
			g_watchdog_sessions[i] = g_watchdog_sessions[g_watchdog_count - 1];
			g_watchdog_count--;
			break;
		}
	}
	pthread_mutex_unlock(&g_watchdog_mu);
}

static void watchdog_shutdown(void) {
	pthread_t th;
	bool join = false;
	pthread_mutex_lock(&g_watchdog_mu);
	if (g_watchdog_started) {
		g_watchdog_stop = true;
		th = g_watchdog_thread;
		g_watchdog_started = false;
		join = true;
		pthread_cond_broadcast(&g_watchdog_cv);
	}
	pthread_mutex_unlock(&g_watchdog_mu);
	if (join) pthread_join(th, NULL);
}

/* =========================================================================
 * MUTATIONS / CANVAS_FRAME interceptors + LZ4 decompressor
 * ========================================================================= */

static uint32_t read_u32_le(const uint8_t *p) {
	return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static bool lz4_decompress_block(const uint8_t *src, size_t src_len, uint32_t raw_len, rw_buf *out) {
	static const size_t kMaxRaw = 64U * 1024U * 1024U;
	if (raw_len > kMaxRaw) return false;
	out->len = 0;
	if (!rw_buf_reserve(out, raw_len ? raw_len : 1)) return false;
	size_t sp = 0, dp = 0;
	while (sp < src_len) {
		uint8_t token = src[sp++];
		size_t lit_len = token >> 4;
		if (lit_len == 15) {
			uint8_t b = 0;
			do {
				if (sp >= src_len) return false;
				b = src[sp++];
				lit_len += b;
			} while (b == 255);
		}
		if (sp + lit_len > src_len || dp + lit_len > raw_len) return false;
		if (lit_len > 0) {
			memcpy(out->data + dp, src + sp, lit_len);
			sp += lit_len;
			dp += lit_len;
		}
		if (sp >= src_len) break;
		if (sp + 2 > src_len) return false;
		size_t offset = (size_t)src[sp] | ((size_t)src[sp + 1] << 8);
		sp += 2;
		if (offset == 0 || offset > dp) return false;
		size_t match_len = (token & 0x0f) + 4;
		if ((token & 0x0f) == 15) {
			uint8_t b = 0;
			do {
				if (sp >= src_len) return false;
				b = src[sp++];
				match_len += b;
			} while (b == 255);
		}
		if (dp + match_len > raw_len) return false;
		for (size_t i = 0; i < match_len; i++) {
			out->data[dp + i] = out->data[dp + i - offset];
		}
		dp += match_len;
	}
	out->len = dp;
	return dp == raw_len;
}

static bool wire_read_num_i32(wire_reader *r, int32_t *out) {
	if (r->pos >= r->len) return false;
	uint8_t tag = r->data[r->pos++];
	if (tag == K_WIRE_TAG_INT32) {
		uint32_t zz = 0;
		if (!wire_read_varuint(r, &zz)) return false;
		*out = (int32_t)((zz >> 1) ^ (uint32_t)(-(int32_t)(zz & 1)));
		return true;
	}
	if (tag == K_WIRE_TAG_FLOAT64) {
		if (r->pos + 8 > r->len) return false;
		double dv = 0.0;
		memcpy(&dv, r->data + r->pos, 8);
		r->pos += 8;
		*out = (int32_t)dv;
		return true;
	}
	r->pos--;
	return wire_skip_value(r, 0);
}

static void handle_canvas_frame_intercept(rw_session *sess, const uint8_t *data, size_t len) {
	if (!sess || !data || len < K_WIRE_HEADER_BYTES + 2) return;
	if (data[0] != K_WIRE_MAGIC0 || data[1] != K_WIRE_MAGIC1 || data[2] != K_WIRE_VERSION) return;
	if (data[3] != 0 || data[4] != K_WIRE_OP_CANVAS_FRAME) return;
	rw_render_ctx *rc = atomic_load(&sess->render);
	if (!rc || !rw_render_set_canvas_pixels) return;

	wire_reader r = {data, len, K_WIRE_HEADER_BYTES, NULL, 0, 0};
	if (r.pos >= r.len || r.data[r.pos++] != K_WIRE_TAG_OBJECT) return;
	uint32_t count = 0;
	if (!wire_read_varuint(&r, &count)) return;
	int64_t node_id = -1;
	int32_t width = 0, height = 0;
	const uint8_t *pixels = NULL;
	size_t pixels_len = 0;
	for (uint32_t i = 0; i < count && r.pos < r.len; i++) {
		wire_str key;
		if (!wire_read_str(&r, &key)) break;
		if (wire_str_eq(key, "nodeId")) {
			int32_t v = -1;
			if (!wire_read_num_i32(&r, &v)) break;
			node_id = v;
		} else if (wire_str_eq(key, "width")) {
			if (!wire_read_num_i32(&r, &width)) break;
		} else if (wire_str_eq(key, "height")) {
			if (!wire_read_num_i32(&r, &height)) break;
		} else if (wire_str_eq(key, "pixels") && r.pos < r.len && r.data[r.pos] == K_WIRE_TAG_BYTES) {
			r.pos++;
			uint32_t n = 0;
			if (!wire_read_varuint(&r, &n) || r.pos + n > r.len) break;
			pixels = r.data + r.pos;
			pixels_len = n;
			r.pos += n;
		} else {
			if (!wire_skip_value(&r, 0)) break;
		}
	}
	wire_reader_free(&r);
	if (node_id >= 0 && width > 0 && height > 0 && pixels && pixels_len > 0) {
		if (rw_render_set_canvas_pixels(rc, (uint32_t)node_id, (uint32_t)width, (uint32_t)height,
		                                pixels, pixels_len) == 0) {
			atomic_store(&sess->render_dirty, true);
			pthread_cond_signal(&sess->cv);
		}
	}
}

static void handle_mutations_intercept(rw_session *sess, const uint8_t *data, size_t len) {
	if (!sess || !data || len < K_WIRE_HEADER_BYTES + 4) return;
	if (data[0] != K_WIRE_MAGIC0 || data[1] != K_WIRE_MAGIC1 || data[2] != K_WIRE_VERSION) return;
	if (data[4] != K_WIRE_OP_MUTATIONS) return;
	rw_render_ctx *rc = atomic_load(&sess->render);
	if (!rc) return;

	uint8_t flags = data[3];
	const uint8_t *payload = data + K_WIRE_HEADER_BYTES;
	size_t payload_len = len - K_WIRE_HEADER_BYTES;
	rw_buf dec = {0};
	if (flags & K_WIRE_FLAG_LZ4) {
		uint32_t raw_len = read_u32_le(data + 8);
		if (!lz4_decompress_block(payload, payload_len, raw_len, &dec)) {
			fprintf(stderr, "[rw-render] failed to LZ4-decompress MUTATIONS frame (%zu -> %u B)\n",
			        payload_len, raw_len);
			rw_buf_free(&dec);
			return;
		}
		payload = dec.data;
		payload_len = dec.len;
	}
	if (payload_len < 4) {
		rw_buf_free(&dec);
		return;
	}
	uint32_t count = read_u32_le(payload);
	size_t off = 4;
	uint32_t applied = 0;
	for (uint32_t i = 0; i < count && off + 4 <= payload_len; i++) {
		uint32_t cmd_len = read_u32_le(payload + off);
		off += 4;
		if (cmd_len > payload_len - off) break;
		const uint8_t *cmd = payload + off;
		off += cmd_len;
		if (cmd_len < 1) continue;
		uint8_t op = cmd[0];
		switch (op) {
			case 1: { /* CREATE_EL */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t tag_len = read_u32_le(cmd + 5);
				if (9U + tag_len > cmd_len) break;
				char *tag = rw_strdup_len((const char *)(cmd + 9), tag_len);
				if (tag && rw_render_create_element(rc, node_id, tag) == 0) applied++;
				free(tag);
				break;
			}
			case 2: { /* CREATE_TEXT */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t text_len = read_u32_le(cmd + 5);
				if (9U + text_len > cmd_len) break;
				if (rw_render_create_text(rc, node_id, (const char *)(cmd + 9), text_len) == 0) applied++;
				break;
			}
			case 3: { /* SET_ATTR */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t name_len = read_u32_le(cmd + 5);
				if (9U + name_len + 4U > cmd_len) break;
				size_t voff = 9U + name_len;
				uint32_t val_len = read_u32_le(cmd + voff);
				if (voff + 4U + val_len > cmd_len) break;
				char *name = rw_strdup_len((const char *)(cmd + 9), name_len);
				char *val = rw_strdup_len((const char *)(cmd + voff + 4), val_len);
				if (name && val && rw_render_set_attr(rc, node_id, name, val) == 0) applied++;
				free(name);
				free(val);
				break;
			}
			case 4: { /* REMOVE_ATTR */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t name_len = read_u32_le(cmd + 5);
				if (9U + name_len > cmd_len) break;
				char *name = rw_strdup_len((const char *)(cmd + 9), name_len);
				if (name && rw_render_set_attr(rc, node_id, name, "") == 0) applied++;
				free(name);
				break;
			}
			case 5: { /* APPEND */
				if (cmd_len < 9) break;
				if (rw_render_append_child(rc, read_u32_le(cmd + 1), read_u32_le(cmd + 5)) == 0) applied++;
				break;
			}
			case 6: { /* INSERT_BEFORE */
				if (cmd_len < 13) break;
				if (rw_render_insert_before(rc, read_u32_le(cmd + 1), read_u32_le(cmd + 5), read_u32_le(cmd + 9)) == 0) applied++;
				break;
			}
			case 7: { /* REMOVE */
				if (cmd_len < 9) break;
				if (rw_render_remove_child(rc, read_u32_le(cmd + 1), read_u32_le(cmd + 5)) == 0) applied++;
				break;
			}
			case 8: { /* SET_TEXT */
				if (cmd_len < 9) break;
				uint32_t node_id = read_u32_le(cmd + 1);
				uint32_t text_len = read_u32_le(cmd + 5);
				if (9U + text_len > cmd_len) break;
				if (rw_render_set_text(rc, node_id, (const char *)(cmd + 9), text_len) == 0) applied++;
				break;
			}
			case 10: { /* SET_SHEET */
				if (cmd_len < 9) break;
				uint32_t css_len = read_u32_le(cmd + 5);
				if (9U + css_len > cmd_len) break;
				if (rw_render_add_stylesheet(rc, (const char *)(cmd + 9), css_len) == 0) applied++;
				break;
			}
			default:
				break;
		}
	}
	rw_buf_free(&dec);
	if (applied > 0) {
		atomic_store(&sess->render_dirty, true);
		pthread_cond_signal(&sess->cv);
	}
}

/* =========================================================================
 * Timer & Fetch helpers
 * ========================================================================= */

static void sess_set_timer(rw_session *sess, int64_t id, int64_t delay_ms, bool repeat) {
	if (delay_ms < 0) delay_ms = 0;
	timer_entry te;
	te.id = id;
	te.due_ms = monotonic_ms() + delay_ms;
	te.interval_ms = delay_ms > 0 ? delay_ms : 1;
	te.repeat = repeat;

	pthread_mutex_lock(&sess->mu);
	for (size_t i = 0; i < sess->timer_count; i++) {
		if (sess->timers[i].id == id) {
			sess->timers[i] = te;
			pthread_cond_signal(&sess->cv);
			pthread_mutex_unlock(&sess->mu);
			return;
		}
	}
	if (sess->timer_count == sess->timer_cap) {
		size_t ncap = sess->timer_cap ? sess->timer_cap * 2 : 16;
		timer_entry *nt = (timer_entry *)realloc(sess->timers, ncap * sizeof(*nt));
		if (nt) {
			sess->timers = nt;
			sess->timer_cap = ncap;
		}
	}
	if (sess->timer_count < sess->timer_cap) {
		sess->timers[sess->timer_count++] = te;
	}
	pthread_cond_signal(&sess->cv);
	pthread_mutex_unlock(&sess->mu);
}

static bool parse_fetch_headers_json(const char *json, rw_header **out_hdrs, size_t *out_count) {
	*out_hdrs = NULL;
	*out_count = 0;
	if (!json || !*json) return false;
	size_t len = strlen(json);
	size_t i = 0;
	while (i < len && isspace((unsigned char)json[i])) i++;
	if (i >= len || json[i] != '[') return false;
	i++;
	while (i < len && isspace((unsigned char)json[i])) i++;
	if (i < len && json[i] == ']') return true;

	rw_header *hdrs = NULL;
	size_t count = 0, cap = 0;
	while (i < len) {
		while (i < len && isspace((unsigned char)json[i])) i++;
		if (i >= len || json[i] != '[') break;
		i++;
		while (i < len && isspace((unsigned char)json[i])) i++;
		if (i >= len || json[i] != '"') break;
		size_t ks = i;
		i++;
		while (i < len) {
			if (json[i] == '\\' && i + 1 < len) { i += 2; continue; }
			if (json[i] == '"') { i++; break; }
			i++;
		}
		char *k = arg_to_str((const uint8_t *)(json + ks), i - ks, NULL);
		while (i < len && isspace((unsigned char)json[i])) i++;
		if (i >= len || json[i] != ',') { free(k); break; }
		i++;
		while (i < len && isspace((unsigned char)json[i])) i++;
		if (i >= len || json[i] != '"') { free(k); break; }
		size_t vs = i;
		i++;
		while (i < len) {
			if (json[i] == '\\' && i + 1 < len) { i += 2; continue; }
			if (json[i] == '"') { i++; break; }
			i++;
		}
		char *v = arg_to_str((const uint8_t *)(json + vs), i - vs, NULL);
		while (i < len && isspace((unsigned char)json[i])) i++;
		if (i >= len || json[i] != ']') { free(k); free(v); break; }
		i++;

		if (count == cap) {
			size_t ncap = cap ? cap * 2 : 8;
			rw_header *nh = (rw_header *)realloc(hdrs, ncap * sizeof(*nh));
			if (!nh) { free(k); free(v); break; }
			hdrs = nh;
			cap = ncap;
		}
		hdrs[count].name = k;
		hdrs[count].value = v;
		count++;

		while (i < len && isspace((unsigned char)json[i])) i++;
		if (i < len && json[i] == ',') { i++; continue; }
		break;
	}
	*out_hdrs = hdrs;
	*out_count = count;
	return true;
}

static void free_fetch_headers(rw_header *hdrs, size_t count) {
	for (size_t i = 0; i < count; i++) {
		free((void *)hdrs[i].name);
		free((void *)hdrs[i].value);
	}
	free(hdrs);
}

typedef struct fetch_worker_arg {
	rw_session *sess;
	pending_fetch *pf;
} fetch_worker_arg;

static inline void rw_session_retain(rw_session *sess) {
	if (sess) atomic_fetch_add_explicit(&sess->refcount, 1, memory_order_relaxed);
}

static void rw_session_release(rw_session *sess);

static void *fetch_worker_thread(void *arg) {
	fetch_worker_arg *fa = (fetch_worker_arg *)arg;
	rw_session *sess = fa->sess;
	pending_fetch *cur = fa->pf;
	free(fa);

	for (;;) {
		rw_header *req_hdrs = NULL;
		size_t req_hdr_count = 0;
		if (cur->hdr_json && cur->hdr_json[0]) {
			parse_fetch_headers_json(cur->hdr_json, &req_hdrs, &req_hdr_count);
		}
		rw_fetch_result res;
		memset(&res, 0, sizeof(res));
		int rc = rw_fetch(sess->store, cur->method ? cur->method : "GET", cur->url,
		                  req_hdrs, req_hdr_count, cur->body, cur->body_len, &res);
		free_fetch_headers(req_hdrs, req_hdr_count);

		if (!atomic_load(&sess->stop)) {
			rw_task *t = (rw_task *)calloc(1, sizeof(*t));
			if (t) {
				t->kind = TASK_FETCH_DONE;
				t->req_id = cur->req_id;
				t->fetch_rc = rc;
				t->fetch_res = res;
				sess_enqueue(sess, t);
			} else {
				rw_fetch_result_free(&res);
			}
		} else {
			rw_fetch_result_free(&res);
		}
		pending_fetch_free(cur);

		pthread_mutex_lock(&sess->fetch_mu);
		if (atomic_load(&sess->stop) || !sess->pf_head) {
			pthread_mutex_unlock(&sess->fetch_mu);
			atomic_fetch_sub(&sess->inflight_fetches, 1);
			rw_session_release(sess);
			return NULL;
		}
		cur = sess->pf_head;
		sess->pf_head = cur->next;
		if (!sess->pf_head) sess->pf_tail = NULL;
		sess->pf_count--;
		pthread_mutex_unlock(&sess->fetch_mu);
	}
}

static bool enqueue_async_fetch(rw_session *sess,
                                int64_t req_id,
                                char *url,
                                char *method,
                                char *hdr_json,
                                uint8_t *body,
                                size_t body_len) {
	if (!sess || !url || !*url) {
		free(url);
		free(method);
		free(hdr_json);
		free(body);
		return false;
	}
	pending_fetch *pf = (pending_fetch *)calloc(1, sizeof(*pf));
	if (!pf) {
		free(url);
		free(method);
		free(hdr_json);
		free(body);
		return false;
	}
	pf->req_id = req_id;
	pf->url = url;
	pf->method = (method && *method) ? method : (free(method), rw_strdup_c("GET"));
	pf->hdr_json = hdr_json;
	pf->body = body;
	pf->body_len = body_len;

	pthread_mutex_lock(&sess->fetch_mu);
	if (atomic_load(&sess->stop)) {
		pthread_mutex_unlock(&sess->fetch_mu);
		pending_fetch_free(pf);
		return false;
	}
	if (atomic_load(&sess->inflight_fetches) >= K_MAX_CONCURRENT_FETCHES) {
		if (sess->pf_count >= K_MAX_QUEUED_FETCHES) {
			pthread_mutex_unlock(&sess->fetch_mu);
			rw_task *ft = (rw_task *)calloc(1, sizeof(*ft));
			if (ft) {
				ft->kind = TASK_FETCH_DONE;
				ft->req_id = req_id;
				ft->fetch_rc = -1;
				ft->fetch_res.error = rw_strdup_c("fetch queue full");
				sess_enqueue(sess, ft);
			}
			pending_fetch_free(pf);
			return false;
		}
		if (sess->pf_tail) sess->pf_tail->next = pf;
		else sess->pf_head = pf;
		sess->pf_tail = pf;
		sess->pf_count++;
		pthread_mutex_unlock(&sess->fetch_mu);
		return true;
	}
	atomic_fetch_add(&sess->inflight_fetches, 1);
	rw_session_retain(sess);
	pthread_mutex_unlock(&sess->fetch_mu);

	fetch_worker_arg *fa = (fetch_worker_arg *)malloc(sizeof(*fa));
	if (!fa) {
		atomic_fetch_sub(&sess->inflight_fetches, 1);
		rw_session_release(sess);
		pending_fetch_free(pf);
		return false;
	}
	fa->sess = sess;
	fa->pf = pf;
	pthread_t th;
	pthread_attr_t attr;
	pthread_attr_init(&attr);
	pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
	pthread_attr_setstacksize(&attr, 256 * 1024);
	if (pthread_create(&th, &attr, fetch_worker_thread, fa) != 0) {
		pthread_attr_destroy(&attr);
		atomic_fetch_sub(&sess->inflight_fetches, 1);
		rw_session_release(sess);
		free(fa);
		pending_fetch_free(pf);
		return false;
	}
	pthread_attr_destroy(&attr);
	return true;
}

typedef struct stream_worker_arg {
	rw_session *sess;
	active_stream *slot;
	pending_fetch *pf;
} stream_worker_arg;

static void stream_on_headers_cb(void *ud,
                                 long status,
                                 const char *status_text,
                                 const char *final_url,
                                 const rw_header *headers,
                                 size_t header_count) {
	stream_worker_arg *sa = (stream_worker_arg *)ud;
	if (!sa || !sa->sess || atomic_load(&sa->sess->stop)) return;
	rw_task *t = (rw_task *)calloc(1, sizeof(*t));
	if (!t) return;
	t->kind = TASK_FETCH_STREAM_START;
	t->req_id = sa->slot->req_id;
	t->fetch_res.status = status;
	t->fetch_res.status_text = rw_strdup_c(status_text ? status_text : "");
	t->fetch_res.final_url = rw_strdup_c(final_url ? final_url : "");
	if (header_count > 0 && headers) {
		t->fetch_res.headers = (rw_header *)calloc(header_count, sizeof(rw_header));
		if (t->fetch_res.headers) {
			t->fetch_res.header_count = header_count;
			for (size_t i = 0; i < header_count; i++) {
				t->fetch_res.headers[i].name = rw_strdup_c(headers[i].name ? headers[i].name : "");
				t->fetch_res.headers[i].value = rw_strdup_c(headers[i].value ? headers[i].value : "");
			}
		}
	}
	sess_enqueue(sa->sess, t);
}

static int stream_on_chunk_cb(void *ud, const uint8_t *data, size_t len) {
	stream_worker_arg *sa = (stream_worker_arg *)ud;
	if (!sa || !sa->sess || atomic_load(&sa->sess->stop) || sa->slot->abort_flag) {
		return -1;
	}
	if (!data || len == 0) return 0;
	rw_task *t = (rw_task *)calloc(1, sizeof(*t));
	if (!t) return -1;
	t->kind = TASK_FETCH_STREAM_CHUNK;
	t->req_id = sa->slot->req_id;
	t->bytes = (uint8_t *)malloc(len);
	if (!t->bytes) {
		free(t);
		return -1;
	}
	memcpy(t->bytes, data, len);
	t->bytes_len = len;
	sess_enqueue(sa->sess, t);
	return 0;
}

static void *stream_worker_thread(void *arg) {
	stream_worker_arg *sa = (stream_worker_arg *)arg;
	rw_session *sess = sa->sess;
	active_stream *slot = sa->slot;
	pending_fetch *pf = sa->pf;

	rw_header *req_hdrs = NULL;
	size_t req_hdr_count = 0;
	if (pf->hdr_json && pf->hdr_json[0]) {
		parse_fetch_headers_json(pf->hdr_json, &req_hdrs, &req_hdr_count);
	}
	rw_fetch_stream_cbs cbs;
	cbs.on_headers = stream_on_headers_cb;
	cbs.on_chunk = stream_on_chunk_cb;
	cbs.user_data = sa;
	cbs.abort_flag = &slot->abort_flag;

	char *err = NULL;
	int rc = rw_fetch_stream(sess->store, pf->method ? pf->method : "GET", pf->url,
	                         req_hdrs, req_hdr_count, pf->body, pf->body_len,
	                         &cbs, &err);
	free_fetch_headers(req_hdrs, req_hdr_count);

	if (!atomic_load(&sess->stop)) {
		rw_task *t = (rw_task *)calloc(1, sizeof(*t));
		if (t) {
			t->kind = TASK_FETCH_STREAM_END;
			t->req_id = slot->req_id;
			t->fetch_rc = rc;
			t->payload_json = err ? err : rw_strdup_c("");
			err = NULL;
			sess_enqueue(sess, t);
		}
	}
	free(err);

	pthread_mutex_lock(&sess->fetch_mu);
	active_stream **pp = &sess->streams;
	while (*pp) {
		if (*pp == slot) {
			*pp = slot->next;
			if (sess->stream_count > 0) sess->stream_count--;
			break;
		}
		pp = &(*pp)->next;
	}
	pthread_mutex_unlock(&sess->fetch_mu);
	atomic_fetch_sub(&sess->inflight_fetches, 1);

	pending_fetch_free(pf);
	free(slot);
	free(sa);
	rw_session_release(sess);
	return NULL;
}

static bool enqueue_stream_fetch(rw_session *sess,
                                 int64_t req_id,
                                 char *url,
                                 char *method,
                                 char *hdr_json,
                                 uint8_t *body,
                                 size_t body_len) {
	if (!sess || !url || !*url) {
		free(url); free(method); free(hdr_json); free(body);
		return false;
	}
	pthread_mutex_lock(&sess->fetch_mu);
	if (atomic_load(&sess->stop) || sess->stream_count >= K_MAX_ACTIVE_STREAMS) {
		pthread_mutex_unlock(&sess->fetch_mu);
		free(url); free(method); free(hdr_json); free(body);
		return false;
	}
	active_stream *slot = (active_stream *)calloc(1, sizeof(*slot));
	pending_fetch *pf = (pending_fetch *)calloc(1, sizeof(*pf));
	stream_worker_arg *sa = (stream_worker_arg *)calloc(1, sizeof(*sa));
	if (!slot || !pf || !sa) {
		pthread_mutex_unlock(&sess->fetch_mu);
		free(slot); free(pf); free(sa);
		free(url); free(method); free(hdr_json); free(body);
		return false;
	}
	slot->req_id = req_id;
	slot->abort_flag = 0;
	slot->next = sess->streams;
	sess->streams = slot;
	sess->stream_count++;
	atomic_fetch_add(&sess->inflight_fetches, 1);
	rw_session_retain(sess);
	pthread_mutex_unlock(&sess->fetch_mu);

	pf->req_id = req_id;
	pf->url = url;
	pf->method = (method && *method) ? method : (free(method), rw_strdup_c("GET"));
	pf->hdr_json = hdr_json;
	pf->body = body;
	pf->body_len = body_len;

	sa->sess = sess;
	sa->slot = slot;
	sa->pf = pf;

	pthread_t th;
	pthread_attr_t attr;
	pthread_attr_init(&attr);
	pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
	pthread_attr_setstacksize(&attr, 256 * 1024);
	if (pthread_create(&th, &attr, stream_worker_thread, sa) != 0) {
		pthread_attr_destroy(&attr);
		pthread_mutex_lock(&sess->fetch_mu);
		active_stream **pp = &sess->streams;
		while (*pp) {
			if (*pp == slot) {
				*pp = slot->next;
				if (sess->stream_count > 0) sess->stream_count--;
				break;
			}
			pp = &(*pp)->next;
		}
		pthread_mutex_unlock(&sess->fetch_mu);
		atomic_fetch_sub(&sess->inflight_fetches, 1);
		rw_session_release(sess);
		pending_fetch_free(pf);
		free(slot);
		free(sa);
		return false;
	}
	pthread_attr_destroy(&attr);
	return true;
}

static void abort_stream_fetch(rw_session *sess, int64_t req_id) {
	if (!sess) return;
	pthread_mutex_lock(&sess->fetch_mu);
	for (active_stream *cur = sess->streams; cur; cur = cur->next) {
		if (cur->req_id == req_id) {
			cur->abort_flag = 1;
			break;
		}
	}
	pthread_mutex_unlock(&sess->fetch_mu);
}

/* =========================================================================
 * 17 __rw_* host callbacks bound into Js2wasmHostBindings
 * ========================================================================= */

static void b_rw_log(void *ud, int32_t level, const uint8_t *ptr, size_t len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess) return;
	char *msg = rw_strdup_len((const char *)ptr, len);
	if (msg) {
		sess_log(sess, level, msg);
		free(msg);
	}
}

static void on_ws_event_cb(void *ud,
                           int64_t ws_id,
                           const char *event_type,
                           int close_code,
                           const uint8_t *data,
                           size_t data_len,
                           int is_binary) {
	rw_session *sess = (rw_session *)ud;
	if (!sess) return;
	rw_task *t = (rw_task *)calloc(1, sizeof(*t));
	if (!t) return;
	t->kind = TASK_WS_EVENT;
	t->target_id = ws_id;
	t->ev_type = rw_strdup_c(event_type);
	t->close_code = close_code;
	t->is_binary = (is_binary != 0);
	if (data && data_len > 0) {
		t->bytes = (uint8_t *)malloc(data_len);
		if (t->bytes) {
			memcpy(t->bytes, data, data_len);
			t->bytes_len = data_len;
		}
	}
	sess_enqueue(sess, t);
}

static void on_worker_event_cb(void *ud,
                               int64_t worker_id,
                               const char *event_type,
                               const char *payload_json) {
	rw_session *sess = (rw_session *)ud;
	if (!sess) return;
	rw_task *t = (rw_task *)calloc(1, sizeof(*t));
	if (!t) return;
	t->kind = TASK_WORKER_EVENT;
	t->target_id = worker_id;
	t->ev_type = rw_strdup_c(event_type);
	t->payload_json = rw_strdup_c(payload_json);
	sess_enqueue(sess, t);
}

/* Standard LZ4 raw block compressor matching lz4_decompress_block() and
 * src/vdom/WireProtocol.ts (lz4DecompressWasm). Returns compressed length, or
 * 0 if dst_cap would be exceeded. */
static size_t lz4_compress_block(const uint8_t *src, size_t src_len,
                                 uint8_t *dst, size_t dst_cap) {
	if (!src || !dst || src_len == 0 || dst_cap == 0) return 0;
	static const size_t kHashLog = 12;
	static const size_t kHashSize = 1U << 12;
	static const size_t kMinMatch = 4;
	static const size_t kLastLiterals = 5;
	static const size_t kMfLimit = 12;

	uint32_t htab[1U << 12];
	memset(htab, 0, sizeof(htab));

	size_t ip = 0;
	size_t anchor = 0;
	size_t op = 0;
	size_t mflimit = src_len > kMfLimit ? src_len - kMfLimit : 0;
	size_t matchlimit = src_len > kLastLiterals ? src_len - kLastLiterals : 0;

	if (src_len >= kMfLimit) {
		uint32_t v0 = read_u32_le(src);
		htab[(v0 * 2654435761U) >> (32 - kHashLog)] = 0;
		ip = 1;

		while (ip <= mflimit) {
			size_t ref = 0;
			size_t step = 1;
			size_t search_miss = 1U << 6;
			bool found = false;
			while (ip <= mflimit) {
				uint32_t v = read_u32_le(src + ip);
				uint32_t h = (v * 2654435761U) >> (32 - kHashLog);
				ref = (size_t)htab[h];
				htab[h] = (uint32_t)ip;
				if (ip > ref && (ip - ref) <= 65535U &&
				    read_u32_le(src + ref) == v) {
					found = true;
					break;
				}
				ip += step;
				step = search_miss++ >> 6;
			}
			if (!found) break;

			/* Emit literals [anchor, ip). */
			size_t lit_len = ip - anchor;
			size_t token_pos = op;
			if (op + 1 >= dst_cap) return 0;
			op++;
			if (lit_len >= 15) {
				dst[token_pos] = 15U << 4;
				size_t rem = lit_len - 15;
				while (rem >= 255) {
					if (op >= dst_cap) return 0;
					dst[op++] = 255;
					rem -= 255;
				}
				if (op >= dst_cap) return 0;
				dst[op++] = (uint8_t)rem;
			} else {
				dst[token_pos] = (uint8_t)(lit_len << 4);
			}
			if (lit_len > 0) {
				if (op + lit_len > dst_cap) return 0;
				memcpy(dst + op, src + anchor, lit_len);
				op += lit_len;
			}

			/* Emit match offset & length. */
			uint16_t offset = (uint16_t)(ip - ref);
			if (op + 2 > dst_cap) return 0;
			dst[op++] = (uint8_t)(offset & 0xff);
			dst[op++] = (uint8_t)((offset >> 8) & 0xff);

			ip += kMinMatch;
			ref += kMinMatch;
			size_t match_start = ip;
			while (ip < matchlimit && src[ip] == src[ref]) {
				ip++;
				ref++;
			}
			size_t match_len = ip - match_start; /* excluding kMinMatch */
			if (match_len >= 15) {
				dst[token_pos] |= 15U;
				size_t rem = match_len - 15;
				while (rem >= 255) {
					if (op >= dst_cap) return 0;
					dst[op++] = 255;
					rem -= 255;
				}
				if (op >= dst_cap) return 0;
				dst[op++] = (uint8_t)rem;
			} else {
				dst[token_pos] |= (uint8_t)match_len;
			}

			anchor = ip;
			if (ip > mflimit) break;
			/* Update hash table at ip - 2 for better ratio. */
			if (ip >= 2) {
				uint32_t vp = read_u32_le(src + ip - 2);
				htab[(vp * 2654435761U) >> (32 - kHashLog)] = (uint32_t)(ip - 2);
			}
		}
	}

	/* Emit trailing literals [anchor, src_len). */
	size_t last_lit = src_len - anchor;
	if (op + 1 >= dst_cap) return 0;
	if (last_lit >= 15) {
		dst[op++] = 15U << 4;
		size_t rem = last_lit - 15;
		while (rem >= 255) {
			if (op >= dst_cap) return 0;
			dst[op++] = 255;
			rem -= 255;
		}
		if (op >= dst_cap) return 0;
		dst[op++] = (uint8_t)rem;
	} else {
		dst[op++] = (uint8_t)(last_lit << 4);
	}
	if (last_lit > 0) {
		if (op + last_lit > dst_cap) return 0;
		memcpy(dst + op, src + anchor, last_lit);
		op += last_lit;
	}
	(void)kHashSize;
	return op;
}

static void b_rw_send_binary(void *ud, const uint8_t *ptr, size_t len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess) return;
	if (atomic_load(&sess->paint_frames_enabled)) {
		handle_mutations_intercept(sess, ptr, len);
		handle_canvas_frame_intercept(sess, ptr, len);
	}
	/* Native C-side LZ4 block compression for large uncompressed wire frames
	 * (>= 1024 B payload) when compression saves >= 10%. */
	if (ptr && len >= K_WIRE_HEADER_BYTES + 1024 &&
	    ptr[0] == K_WIRE_MAGIC0 && ptr[1] == K_WIRE_MAGIC1 &&
	    ptr[2] == K_WIRE_VERSION && (ptr[3] & K_WIRE_FLAG_LZ4) == 0) {
		size_t raw_len = len - K_WIRE_HEADER_BYTES;
		size_t max_comp = (raw_len * 9) / 10;
		if (max_comp > 0 && raw_len <= 0xffffffffU) {
			uint8_t *out = (uint8_t *)malloc(K_WIRE_HEADER_BYTES + max_comp);
			if (out) {
				size_t comp_len = lz4_compress_block(
				    ptr + K_WIRE_HEADER_BYTES, raw_len,
				    out + K_WIRE_HEADER_BYTES, max_comp);
				if (comp_len > 0 && comp_len < max_comp) {
					memcpy(out, ptr, K_WIRE_HEADER_BYTES);
					out[3] = (uint8_t)(ptr[3] | K_WIRE_FLAG_LZ4);
					uint32_t rl = (uint32_t)raw_len;
					out[8] = (uint8_t)(rl & 0xff);
					out[9] = (uint8_t)((rl >> 8) & 0xff);
					out[10] = (uint8_t)((rl >> 16) & 0xff);
					out[11] = (uint8_t)((rl >> 24) & 0xff);
					sess_send_bytes(sess, out, K_WIRE_HEADER_BYTES + comp_len);
					free(out);
					return;
				}
				free(out);
			}
		}
	}
	sess_send_bytes(sess, ptr, len);
}

static int32_t b_rw_now_ms(void *ud,
                           const uint8_t *a0, size_t a0_len,
                           const uint8_t *a1, size_t a1_len,
                           uint8_t **out_json, size_t *out_len) {
	(void)a0; (void)a0_len; (void)a1; (void)a1_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess) return -1;
	double ms = monotonic_ms_f(sess->start_ns);
	char buf[64];
	int n = snprintf(buf, sizeof(buf), "%.3f", ms);
	if (n > 0) write_json_out(buf, (size_t)n, out_json, out_len);
	return 0;
}

static int32_t b_rw_date_now_ms(void *ud,
                                const uint8_t *a0, size_t a0_len,
                                const uint8_t *a1, size_t a1_len,
                                uint8_t **out_json, size_t *out_len) {
	(void)ud; (void)a0; (void)a0_len; (void)a1; (void)a1_len;
	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	double ms = (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
	char buf[64];
	int n = snprintf(buf, sizeof(buf), "%.3f", ms);
	if (n > 0) write_json_out(buf, (size_t)n, out_json, out_len);
	return 0;
}

static int32_t b_rw_set_timer(void *ud,
                              const uint8_t *a0, size_t a0_len,
                              const uint8_t *a1, size_t a1_len,
                              uint8_t **out_json, size_t *out_len) {
	(void)out_json; (void)out_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess) return -1;
	sess_set_timer(sess, arg_to_i64(a0, a0_len, 0), arg_to_i64(a1, a1_len, 0), false);
	return 0;
}

static void sess_clear_timer(rw_session *sess, int64_t id) {
	if (!sess) return;
	pthread_mutex_lock(&sess->mu);
	for (size_t i = 0; i < sess->timer_count;) {
		if (sess->timers[i].id == id) {
			sess->timers[i] = sess->timers[--sess->timer_count];
		} else {
			i++;
		}
	}
	pthread_mutex_unlock(&sess->mu);
}

static int32_t b_rw_clear_timer(void *ud,
                                const uint8_t *a0, size_t a0_len,
                                const uint8_t *a1, size_t a1_len,
                                uint8_t **out_json, size_t *out_len) {
	(void)a1; (void)a1_len; (void)out_json; (void)out_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess) return -1;
	int64_t id = arg_to_i64(a0, a0_len, 0);
	sess_clear_timer(sess, id);
	return 0;
}

static int32_t b_rw_read_file(void *ud,
                              const uint8_t *a0, size_t a0_len,
                              const uint8_t *a1, size_t a1_len,
                              uint8_t **out_json, size_t *out_len) {
	(void)a1; (void)a1_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess) return -1;
	size_t rlen = 0;
	char *rel = arg_to_str(a0, a0_len, &rlen);
	if (!rel || !is_safe_rel_path(rel, rlen)) {
		free(rel);
		write_json_cstr("null", out_json, out_len);
		return 0;
	}
	char *full = path_join(sess->dist_dir, rel);
	free(rel);
	uint8_t *bytes = NULL;
	size_t blen = 0;
	if (!full || !read_file_bytes(full, &bytes, &blen)) {
		free(full);
		write_json_cstr("null", out_json, out_len);
		return 0;
	}
	free(full);
	write_bytes_json_out(bytes, blen, out_json, out_len);
	free(bytes);
	return 0;
}

static int32_t b_rw_random_bytes(void *ud,
                                 const uint8_t *a0, size_t a0_len,
                                 const uint8_t *a1, size_t a1_len,
                                 uint8_t **out_json, size_t *out_len) {
	(void)ud; (void)a1; (void)a1_len;
	int64_t n = arg_to_i64(a0, a0_len, 0);
	if (n <= 0 || n > 65536) {
		write_json_cstr("[]", out_json, out_len);
		return 0;
	}
	uint8_t *buf = (uint8_t *)malloc((size_t)n);
	if (!buf) return -1;
	RAND_bytes(buf, (int)n);
	write_bytes_json_out(buf, (size_t)n, out_json, out_len);
	free(buf);
	return 0;
}

static int32_t b_rw_cookie_get(void *ud,
                               const uint8_t *a0, size_t a0_len,
                               const uint8_t *a1, size_t a1_len,
                               uint8_t **out_json, size_t *out_len) {
	(void)a1; (void)a1_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess || !sess->store) return -1;
	char *url = arg_to_str(a0, a0_len, NULL);
	char *c = rw_session_store_build_cookie_header(sess->store, url ? url : "", NULL);
	free(url);
	write_quoted_json_out(c ? c : "", c ? strlen(c) : 0, out_json, out_len);
	free(c);
	return 0;
}

static int32_t b_rw_cookie_set(void *ud,
                               const uint8_t *a0, size_t a0_len,
                               const uint8_t *a1, size_t a1_len,
                               uint8_t **out_json, size_t *out_len) {
	(void)out_json; (void)out_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess || !sess->store) return -1;
	char *url = arg_to_str(a0, a0_len, NULL);
	char *hdr = arg_to_str(a1, a1_len, NULL);
	rw_session_store_set_cookie_header(sess->store, url ? url : "", hdr ? hdr : "");
	free(url);
	free(hdr);
	return 0;
}

static int32_t b_rw_storage_get(void *ud,
                                const uint8_t *a0, size_t a0_len,
                                const uint8_t *a1, size_t a1_len,
                                uint8_t **out_json, size_t *out_len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess || !sess->store) return -1;
	char *origin = arg_to_str(a0, a0_len, NULL);
	char *key = arg_to_str(a1, a1_len, NULL);
	char *v = rw_session_store_storage_get(sess->store, 0, origin ? origin : "", key ? key : "");
	free(origin);
	free(key);
	if (!v) write_json_cstr("null", out_json, out_len);
	else {
		write_quoted_json_out(v, strlen(v), out_json, out_len);
		free(v);
	}
	return 0;
}

static int32_t b_rw_storage_set(void *ud,
                                const uint8_t *a0, size_t a0_len,
                                const uint8_t *a1, size_t a1_len,
                                uint8_t **out_json, size_t *out_len) {
	(void)out_json; (void)out_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess || !sess->store) return -1;
	char *origin = arg_to_str(a0, a0_len, NULL);
	char *kv = arg_to_str(a1, a1_len, NULL);
	char *eq = kv ? strchr(kv, '=') : NULL;
	if (!eq) {
		free(origin);
		free(kv);
		return -1;
	}
	*eq = '\0';
	rw_session_store_storage_set(sess->store, 0, origin ? origin : "", kv, eq + 1);
	free(origin);
	free(kv);
	return 0;
}

static int32_t b_rw_storage_remove(void *ud,
                                   const uint8_t *a0, size_t a0_len,
                                   const uint8_t *a1, size_t a1_len,
                                   uint8_t **out_json, size_t *out_len) {
	(void)out_json; (void)out_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess || !sess->store) return -1;
	char *origin = arg_to_str(a0, a0_len, NULL);
	char *key = arg_to_str(a1, a1_len, NULL);
	rw_session_store_storage_remove(sess->store, 0, origin ? origin : "", key ? key : "");
	free(origin);
	free(key);
	return 0;
}

static int32_t b_rw_storage_clear(void *ud,
                                  const uint8_t *a0, size_t a0_len,
                                  const uint8_t *a1, size_t a1_len,
                                  uint8_t **out_json, size_t *out_len) {
	(void)out_json; (void)out_len;
	rw_session *sess = (rw_session *)ud;
	if (!sess || !sess->store) return -1;
	int is_sess = arg_to_i64(a0, a0_len, 0) != 0 ? 1 : 0;
	char *origin = arg_to_str(a1, a1_len, NULL);
	rw_session_store_storage_clear(sess->store, is_sess, origin ? origin : "");
	free(origin);
	return 0;
}

static int32_t b_rw_fetch_async(void *ud,
                                const uint8_t *a0, size_t a0_len,
                                const uint8_t *a1, size_t a1_len,
                                uint8_t **out_json, size_t *out_len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess) return -1;
	int64_t req_id = arg_to_i64(a0, a0_len, 0);
	char *url = arg_to_str(a1, a1_len, NULL);
	bool ok = enqueue_async_fetch(sess, req_id, url, rw_strdup_c("GET"), NULL, NULL, 0);
	write_json_cstr(ok ? "true" : "false", out_json, out_len);
	return 0;
}

static int32_t b_rw_crypto_digest(void *ud,
                                  const uint8_t *a0, size_t a0_len,
                                  const uint8_t *a1, size_t a1_len,
                                  uint8_t **out_json, size_t *out_len) {
	(void)ud;
	char *alg = arg_to_str(a0, a0_len, NULL);
	const EVP_MD *md = resolve_evp_md(alg);
	free(alg);
	if (!md) return -1;
	rw_buf data = {0};
	if (!parse_json_bytes_array(a1, a1_len, &data)) {
		rw_buf_free(&data);
		return -1;
	}
	uint8_t digest[EVP_MAX_MD_SIZE];
	unsigned int dlen = 0;
	int ok = EVP_Digest(data.data, data.len, digest, &dlen, md, NULL);
	rw_buf_free(&data);
	if (ok != 1) return -1;
	write_bytes_json_out(digest, dlen, out_json, out_len);
	return 0;
}

static int32_t b_rw_crypto_hmac(void *ud,
                                const uint8_t *a0, size_t a0_len,
                                const uint8_t *a1, size_t a1_len,
                                uint8_t **out_json, size_t *out_len) {
	(void)ud;
	char *alg = arg_to_str(a0, a0_len, NULL);
	const EVP_MD *md = resolve_evp_md(alg);
	free(alg);
	if (!md) return -1;
	char *combined = arg_to_str(a1, a1_len, NULL);
	char *sep = combined ? strchr(combined, ':') : NULL;
	if (!sep) {
		free(combined);
		return -1;
	}
	*sep = '\0';
	uint8_t mac[EVP_MAX_MD_SIZE];
	unsigned int mlen = 0;
	unsigned char *res = HMAC(md, combined, (int)strlen(combined),
	                          (const unsigned char *)(sep + 1), strlen(sep + 1), mac, &mlen);
	free(combined);
	if (!res) return -1;
	write_bytes_json_out(mac, mlen, out_json, out_len);
	return 0;
}

static int32_t run_zlib(bool decompress, int wbits, const uint8_t *in_ptr, size_t in_len,
                        uint8_t **out_json, size_t *out_len) {
	static const size_t kMaxOut = 64U * 1024U * 1024U;
	z_stream strm;
	memset(&strm, 0, sizeof(strm));
	strm.next_in = (in_len == 0) ? Z_NULL : (Bytef *)in_ptr;
	strm.avail_in = (uInt)in_len;
	int init_rc = decompress
	                  ? inflateInit2(&strm, wbits)
	                  : deflateInit2(&strm, Z_DEFAULT_COMPRESSION, Z_DEFLATED, wbits, 8, Z_DEFAULT_STRATEGY);
	if (init_rc != Z_OK) return -1;
	rw_buf out = {0};
	uint8_t chunk[32768];
	int rc = Z_OK;
	for (;;) {
		strm.next_out = chunk;
		strm.avail_out = sizeof(chunk);
		rc = decompress ? inflate(&strm, Z_FINISH) : deflate(&strm, Z_FINISH);
		size_t got = sizeof(chunk) - strm.avail_out;
		if (got > 0) {
			if (out.len + got > kMaxOut || !rw_buf_append(&out, chunk, got)) {
				if (decompress) inflateEnd(&strm);
				else deflateEnd(&strm);
				rw_buf_free(&out);
				return -1;
			}
		}
		if (rc == Z_STREAM_END) break;
		if (rc != Z_OK && rc != Z_BUF_ERROR) {
			if (decompress) inflateEnd(&strm);
			else deflateEnd(&strm);
			rw_buf_free(&out);
			return -1;
		}
		if (got == 0 && rc == Z_BUF_ERROR) break;
	}
	if (decompress) inflateEnd(&strm);
	else deflateEnd(&strm);
	write_bytes_json_out(out.data, out.len, out_json, out_len);
	rw_buf_free(&out);
	return 0;
}

static int32_t b_rw_zlib(void *ud,
                         const uint8_t *a0, size_t a0_len,
                         const uint8_t *a1, size_t a1_len,
                         uint8_t **out_json, size_t *out_len) {
	(void)ud;
	char *mode = arg_to_str(a0, a0_len, NULL);
	bool decompress = mode && (strcmp(mode, "true") == 0 || strcmp(mode, "1") == 0 || strcmp(mode, "decompress") == 0);
	free(mode);
	rw_buf in = {0};
	if (!parse_json_bytes_array(a1, a1_len, &in)) {
		rw_buf_free(&in);
		return -1;
	}
	int32_t rc = run_zlib(decompress, 15 + 16, in.data, in.len, out_json, out_len);
	rw_buf_free(&in);
	return rc;
}

/* =========================================================================
 * N-arg JSON dispatch handler (js2wasm_session_set_call_handler)
 * ========================================================================= */

typedef struct json_slice {
	const uint8_t *ptr;
	size_t len;
} json_slice;

static size_t split_json_array(const uint8_t *ptr, size_t len, json_slice **out_arr) {
	*out_arr = NULL;
	if (!ptr || len == 0) return 0;
	size_t i = 0;
	while (i < len && isspace((unsigned char)ptr[i])) i++;
	if (i >= len || ptr[i] != '[') return 0;
	i++;
	json_slice *arr = NULL;
	size_t count = 0, cap = 0;
	while (i < len) {
		while (i < len && isspace((unsigned char)ptr[i])) i++;
		if (i >= len || ptr[i] == ']') break;
		size_t start = i;
		int depth = 0;
		bool in_str = false;
		while (i < len) {
			uint8_t c = ptr[i];
			if (in_str) {
				if (c == '\\' && i + 1 < len) { i += 2; continue; }
				if (c == '"') in_str = false;
			} else {
				if (c == '"') in_str = true;
				else if (c == '[' || c == '{') depth++;
				else if (c == ']' || c == '}') {
					if (depth == 0) break;
					depth--;
				} else if (c == ',' && depth == 0) {
					break;
				}
			}
			i++;
		}
		size_t end = i;
		while (end > start && isspace((unsigned char)ptr[end - 1])) end--;
		if (count == cap) {
			size_t ncap = cap ? cap * 2 : 8;
			json_slice *na = (json_slice *)realloc(arr, ncap * sizeof(*na));
			if (!na) break;
			arr = na;
			cap = ncap;
		}
		arr[count].ptr = ptr + start;
		arr[count].len = end - start;
		count++;
		if (i < len && ptr[i] == ',') i++;
	}
	*out_arr = arr;
	return count;
}

static bool name_eq(const uint8_t *p, size_t n, const char *lit) {
	size_t l = strlen(lit);
	return n == l && memcmp(p, lit, l) == 0;
}

static char *base64_encode_bytes(const uint8_t *data, size_t len, size_t *out_len) {
	static const char kTbl[] =
	    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	size_t elen = ((len + 2) / 3) * 4;
	char *out = (char *)malloc(elen + 1);
	if (!out) return NULL;
	size_t o = 0;
	for (size_t i = 0; i < len; i += 3) {
		uint32_t b0 = data[i];
		uint32_t b1 = (i + 1 < len) ? data[i + 1] : 0;
		uint32_t b2 = (i + 2 < len) ? data[i + 2] : 0;
		uint32_t tri = (b0 << 16) | (b1 << 8) | b2;
		out[o++] = kTbl[(tri >> 18) & 0x3f];
		out[o++] = kTbl[(tri >> 12) & 0x3f];
		out[o++] = (i + 1 < len) ? kTbl[(tri >> 6) & 0x3f] : '=';
		out[o++] = (i + 2 < len) ? kTbl[tri & 0x3f] : '=';
	}
	out[o] = '\0';
	if (out_len) *out_len = o;
	return out;
}

static int32_t b_rw_call_args(void *ud,
                              const uint8_t *name_ptr, size_t name_len,
                              const uint8_t *args_json, size_t args_len,
                              uint8_t **out_json, size_t *out_len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess || !name_ptr || name_len == 0) return -1;
	json_slice *args = NULL;
	size_t argc = split_json_array(args_json, args_len, &args);
	json_slice empty = {NULL, 0};
#define ARG(i) ((i) < argc ? args[i] : empty)

	int32_t rc = 0;
	/* ---- Native Web API hooks routed through rw_webapi.c ---- */
	if (name_eq(name_ptr, name_len, "__rw_btoa") && argc >= 1) {
		size_t slen = 0;
		char *s = arg_to_str(ARG(0).ptr, ARG(0).len, &slen);
		char *b64 = NULL;
		size_t blen = 0;
		if (s && rw_webapi_btoa(s, slen, &b64, &blen) == 0 && b64) {
			write_quoted_json_out(b64, blen, out_json, out_len);
			free(b64);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(s);
	} else if (name_eq(name_ptr, name_len, "__rw_atob") && argc >= 1) {
		size_t slen = 0;
		char *s = arg_to_str(ARG(0).ptr, ARG(0).len, &slen);
		char *dec = NULL;
		size_t dlen = 0;
		if (s && rw_webapi_atob(s, slen, &dec, &dlen) == 0 && dec) {
			write_quoted_json_out(dec, dlen, out_json, out_len);
			free(dec);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(s);
	} else if (name_eq(name_ptr, name_len, "__rw_text_encode") && argc >= 1) {
		size_t slen = 0;
		char *s = arg_to_str(ARG(0).ptr, ARG(0).len, &slen);
		uint8_t *bytes = NULL;
		size_t blen = 0;
		if (s && rw_webapi_text_encode(s, slen, &bytes, &blen) == 0) {
			write_bytes_json_out(bytes, blen, out_json, out_len);
			free(bytes);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(s);
	} else if (name_eq(name_ptr, name_len, "__rw_text_decode") && argc >= 1) {
		rw_buf in = {0};
		int flags = argc >= 2 ? (int)arg_to_i64(ARG(1).ptr, ARG(1).len, 0) : 0;
		if (parse_json_bytes_array(ARG(0).ptr, ARG(0).len, &in)) {
			char *dec = NULL;
			size_t dlen = 0;
			if (rw_webapi_text_decode(in.data, in.len, flags, &dec, &dlen) == 0 && dec) {
				write_quoted_json_out(dec, dlen, out_json, out_len);
				free(dec);
			} else {
				write_json_cstr("null", out_json, out_len);
			}
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		rw_buf_free(&in);
	} else if (name_eq(name_ptr, name_len, "__rw_css_parse_stats") && argc >= 1) {
		size_t clen = 0;
		char *css = arg_to_str(ARG(0).ptr, ARG(0).len, &clen);
		char jbuf[128];
		if (css && rw_webapi_css_parse_stats(css, clen, jbuf, sizeof(jbuf)) > 0) {
			write_json_cstr(jbuf, out_json, out_len);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(css);
	} else if (name_eq(name_ptr, name_len, "__rw_compartment_lower") && argc >= 1) {
		size_t slen = 0;
		char *src = arg_to_str(ARG(0).ptr, ARG(0).len, &slen);
		char *url = argc >= 2 ? arg_to_str(ARG(1).ptr, ARG(1).len, NULL) : NULL;
		char *lowered = NULL;
		size_t llen = 0;
		if (src && rw_webapi_compartment_lower(src, slen, url ? url : "", &lowered, &llen) == 0 && lowered) {
			write_quoted_json_out(lowered, llen, out_json, out_len);
			free(lowered);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(src);
		free(url);
	} else if (name_eq(name_ptr, name_len, "__rw_vdom_tokenize_html") && argc >= 1) {
		size_t hlen = 0;
		char *html = arg_to_str(ARG(0).ptr, ARG(0).len, &hlen);
		uint8_t *tok_ptr = NULL;
		size_t tok_len = 0;
		if (html && rw_vdom_tokenize_html_c((const uint8_t *)html, hlen, &tok_ptr, &tok_len) == 0) {
			write_bytes_b64_json_out(tok_ptr, tok_len, out_json, out_len);
			rw_native_free_buf(tok_ptr, tok_len);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(html);
	} else if (name_eq(name_ptr, name_len, "__rw_vdom_lz4_compress") && argc >= 1) {
		rw_buf in = {0};
		if (parse_json_b64_or_bytes_array(ARG(0).ptr, ARG(0).len, &in)) {
			uint8_t *cptr = NULL;
			size_t clen = 0;
			if (rw_vdom_lz4_compress_c(in.data, in.len, &cptr, &clen) == 0) {
				write_bytes_b64_json_out(cptr, clen, out_json, out_len);
				rw_native_free_buf(cptr, clen);
			} else {
				write_json_cstr("null", out_json, out_len);
			}
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		rw_buf_free(&in);
	} else if (name_eq(name_ptr, name_len, "__rw_vdom_lz4_decompress") && argc >= 1) {
		rw_buf in = {0};
		int64_t max_out = argc >= 2 ? arg_to_i64(ARG(1).ptr, ARG(1).len, 32 * 1024 * 1024) : 32 * 1024 * 1024;
		if (max_out < 0) max_out = 0;
		if (parse_json_b64_or_bytes_array(ARG(0).ptr, ARG(0).len, &in)) {
			uint8_t *dptr = NULL;
			size_t dlen = 0;
			if (rw_vdom_lz4_decompress_c(in.data, in.len, (size_t)max_out, &dptr, &dlen) == 0) {
				write_bytes_b64_json_out(dptr, dlen, out_json, out_len);
				rw_native_free_buf(dptr, dlen);
			} else {
				write_json_cstr("null", out_json, out_len);
			}
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		rw_buf_free(&in);
	} else if (name_eq(name_ptr, name_len, "__rw_scoped_css_scope") && argc >= 1) {
		rw_buf in = {0};
		if (parse_json_b64_or_bytes_array(ARG(0).ptr, ARG(0).len, &in)) {
			uint8_t *optr = NULL;
			size_t olen = 0;
			if (rw_scoped_css_scope_c(in.data, in.len, &optr, &olen) == 0) {
				write_bytes_b64_json_out(optr, olen, out_json, out_len);
				rw_native_free_buf(optr, olen);
			} else {
				write_json_cstr("null", out_json, out_len);
			}
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		rw_buf_free(&in);
	} else if (name_eq(name_ptr, name_len, "__rw_scoped_css_eval_media") && argc >= 1) {
		size_t qlen = 0;
		char *q = arg_to_str(ARG(0).ptr, ARG(0).len, &qlen);
		double width = argc >= 2 ? arg_to_f64(ARG(1).ptr, ARG(1).len, 1280.0) : 1280.0;
		double height = argc >= 3 ? arg_to_f64(ARG(2).ptr, ARG(2).len, 720.0) : 720.0;
		double dpr = argc >= 4 ? arg_to_f64(ARG(3).ptr, ARG(3).len, 1.0) : 1.0;
		int32_t dark_mode = argc >= 5 ? (int32_t)arg_to_i64(ARG(4).ptr, ARG(4).len, 0) : 0;
		int32_t reduced_motion = argc >= 6 ? (int32_t)arg_to_i64(ARG(5).ptr, ARG(5).len, 0) : 0;
		int32_t pointer_coarse = argc >= 7 ? (int32_t)arg_to_i64(ARG(6).ptr, ARG(6).len, 0) : 0;
		int32_t hover_none = argc >= 8 ? (int32_t)arg_to_i64(ARG(7).ptr, ARG(7).len, 0) : 0;
		if (q) {
			int32_t m = rw_scoped_css_eval_media_c((const uint8_t *)q, qlen,
			                                       width, height, dpr,
			                                       dark_mode, reduced_motion,
			                                       pointer_coarse, hover_none);
			if (m == 1) write_json_cstr("true", out_json, out_len);
			else if (m == 0) write_json_cstr("false", out_json, out_len);
			else write_json_cstr("null", out_json, out_len);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(q);
	} else if (name_eq(name_ptr, name_len, "__rw_uri_encode") && argc >= 1) {
		size_t slen = 0;
		char *s = arg_to_str(ARG(0).ptr, ARG(0).len, &slen);
		int component = argc >= 2 ? (int)arg_to_i64(ARG(1).ptr, ARG(1).len, 1) : 1;
		char *enc = NULL;
		size_t elen = 0;
		if (s && rw_webapi_uri_encode(s, slen, component, &enc, &elen) == 0 && enc) {
			write_quoted_json_out(enc, elen, out_json, out_len);
			free(enc);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(s);
	} else if (name_eq(name_ptr, name_len, "__rw_uri_decode") && argc >= 1) {
		size_t slen = 0;
		char *s = arg_to_str(ARG(0).ptr, ARG(0).len, &slen);
		int component = argc >= 2 ? (int)arg_to_i64(ARG(1).ptr, ARG(1).len, 1) : 1;
		char *dec = NULL;
		size_t dlen = 0;
		if (s && rw_webapi_uri_decode(s, slen, component, &dec, &dlen) == 0 && dec) {
			write_quoted_json_out(dec, dlen, out_json, out_len);
			free(dec);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(s);
	} else if (name_eq(name_ptr, name_len, "__rw_url_parse") && argc >= 1) {
		size_t ilen = 0;
		char *input = arg_to_str(ARG(0).ptr, ARG(0).len, &ilen);
		size_t blen = 0;
		char *base = argc >= 2 ? arg_to_str(ARG(1).ptr, ARG(1).len, &blen) : NULL;
		if (base && (strcmp(base, "null") == 0 || strcmp(base, "undefined") == 0)) {
			free(base);
			base = NULL;
			blen = 0;
		}
		char *jout = NULL;
		size_t jlen = 0;
		if (input && rw_webapi_url_parse(input, ilen, base, blen, &jout, &jlen) == 0 && jout) {
			write_json_out(jout, jlen, out_json, out_len);
			free(jout);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(input);
		free(base);
	} else if (name_eq(name_ptr, name_len, "__rw_codec_seal") && argc >= 4) {
		rw_buf in = {0};
		uint32_t at = (uint32_t)arg_to_i64(ARG(1).ptr, ARG(1).len, 0);
		uint32_t a = (uint32_t)arg_to_i64(ARG(2).ptr, ARG(2).len, 0);
		uint32_t b = (uint32_t)arg_to_i64(ARG(3).ptr, ARG(3).len, 0);
		if (parse_json_bytes_array(ARG(0).ptr, ARG(0).len, &in)) {
			uint8_t *sptr = NULL;
			size_t slen = 0;
			if (rw_codec_seal_c(in.data, in.len, at, a, b, &sptr, &slen) == 0) {
				write_bytes_json_out(sptr, slen, out_json, out_len);
				rw_native_free_buf(sptr, slen);
			} else {
				write_json_cstr("null", out_json, out_len);
			}
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		rw_buf_free(&in);
	} else if (name_eq(name_ptr, name_len, "__rw_codec_open") && argc >= 4) {
		rw_buf in = {0};
		uint32_t at = (uint32_t)arg_to_i64(ARG(1).ptr, ARG(1).len, 0);
		uint32_t a = (uint32_t)arg_to_i64(ARG(2).ptr, ARG(2).len, 0);
		uint32_t b = (uint32_t)arg_to_i64(ARG(3).ptr, ARG(3).len, 0);
		if (parse_json_bytes_array(ARG(0).ptr, ARG(0).len, &in)) {
			uint8_t *optr = NULL;
			size_t olen = 0;
			if (rw_codec_open_c(in.data, in.len, at, a, b, &optr, &olen) == 0) {
				write_bytes_json_out(optr, olen, out_json, out_len);
				rw_native_free_buf(optr, olen);
			} else {
				write_json_cstr("null", out_json, out_len);
			}
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		rw_buf_free(&in);
	} else if (name_eq(name_ptr, name_len, "__rw_brotli_decompress") && argc >= 1) {
		rw_buf in = {0};
		int64_t max_out = argc >= 2 ? arg_to_i64(ARG(1).ptr, ARG(1).len, 32 * 1024 * 1024) : 32 * 1024 * 1024;
		if (max_out < 0) max_out = 0;
		if (parse_json_bytes_array(ARG(0).ptr, ARG(0).len, &in)) {
			uint8_t *dptr = NULL;
			size_t dlen = 0;
			if (rw_brotli_decompress_c(in.data, in.len, (size_t)max_out, &dptr, &dlen) == 0) {
				write_bytes_json_out(dptr, dlen, out_json, out_len);
				rw_native_free_buf(dptr, dlen);
			} else {
				write_json_cstr("null", out_json, out_len);
			}
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		rw_buf_free(&in);
	} else if (name_eq(name_ptr, name_len, "__rw_random_uuid")) {
		char uuid[37];
		if (rw_webapi_random_uuid(uuid) == 0) {
			write_quoted_json_out(uuid, 36, out_json, out_len);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
	} else if (name_eq(name_ptr, name_len, "__rw_html_decode_entities") && argc >= 1) {
		size_t slen = 0;
		char *s = arg_to_str(ARG(0).ptr, ARG(0).len, &slen);
		char *dec = NULL;
		size_t dlen = 0;
		if (s && rw_webapi_html_decode_entities(s, slen, &dec, &dlen) == 0 && dec) {
			write_quoted_json_out(dec, dlen, out_json, out_len);
			free(dec);
		} else {
			write_json_cstr("null", out_json, out_len);
		}
		free(s);
	} else if (name_eq(name_ptr, name_len, "__rw_set_timer") && argc >= 2) {
		int64_t id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		int64_t delay_ms = arg_to_i64(ARG(1).ptr, ARG(1).len, 0);
		char *rep_s = arg_to_str(ARG(2).ptr, ARG(2).len, NULL);
		bool repeat = rep_s && (strcmp(rep_s, "true") == 0 || strcmp(rep_s, "1") == 0);
		free(rep_s);
		sess_set_timer(sess, id, delay_ms, repeat);
	} else if (name_eq(name_ptr, name_len, "__rw_fetch_async") && argc >= 2) {
		int64_t req_id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		char *url = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		char *method = argc >= 3 ? arg_to_str(ARG(2).ptr, ARG(2).len, NULL) : rw_strdup_c("GET");
		char *hdr_json = argc >= 4 ? arg_to_str(ARG(3).ptr, ARG(3).len, NULL) : NULL;
		rw_buf body = {0};
		if (argc >= 5 && ARG(4).len > 0 &&
		    !(ARG(4).len == 4 && memcmp(ARG(4).ptr, "null", 4) == 0) &&
		    !(ARG(4).len == 9 && memcmp(ARG(4).ptr, "undefined", 9) == 0)) {
			parse_json_b64_or_bytes_array(ARG(4).ptr, ARG(4).len, &body);
		}
		bool ok = enqueue_async_fetch(sess, req_id, url, method, hdr_json, body.data, body.len);
		write_json_cstr(ok ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_storage_set") && argc >= 3) {
		if (!sess->store) { rc = -1; goto done; }
		char *origin = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		char *key = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		char *val = arg_to_str(ARG(2).ptr, ARG(2).len, NULL);
		char *iss = argc >= 4 ? arg_to_str(ARG(3).ptr, ARG(3).len, NULL) : NULL;
		int is_sess = (iss && strcmp(iss, "true") == 0) ? 1 : 0;
		rw_session_store_storage_set(sess->store, is_sess, origin ? origin : "", key ? key : "", val ? val : "");
		free(origin); free(key); free(val); free(iss);
	} else if (name_eq(name_ptr, name_len, "__rw_storage_keys") && argc >= 1) {
		if (!sess->store) { rc = -1; goto done; }
		char *origin = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		char *iss = argc >= 2 ? arg_to_str(ARG(1).ptr, ARG(1).len, NULL) : NULL;
		int is_sess = (iss && strcmp(iss, "true") == 0) ? 1 : 0;
		char *kj = rw_session_store_storage_keys_json(sess->store, is_sess, origin ? origin : "");
		if (!kj) write_json_cstr("[]", out_json, out_len);
		else { write_json_cstr(kj, out_json, out_len); free(kj); }
		free(origin); free(iss);
	} else if (name_eq(name_ptr, name_len, "__rw_storage_get") && argc >= 2) {
		if (!sess->store) { rc = -1; goto done; }
		char *origin = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		char *key = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		char *iss = argc >= 3 ? arg_to_str(ARG(2).ptr, ARG(2).len, NULL) : NULL;
		int is_sess = (iss && strcmp(iss, "true") == 0) ? 1 : 0;
		if (key && strcmp(key, "\x01__rw_storage_keys__") == 0) {
			char *kj = rw_session_store_storage_keys_json(sess->store, is_sess, origin ? origin : "");
			write_quoted_json_out(kj ? kj : "[]", kj ? strlen(kj) : 2, out_json, out_len);
			free(kj);
		} else {
			char *v = rw_session_store_storage_get(sess->store, is_sess, origin ? origin : "", key ? key : "");
			if (!v) write_json_cstr("null", out_json, out_len);
			else { write_quoted_json_out(v, strlen(v), out_json, out_len); free(v); }
		}
		free(origin); free(key); free(iss);
	} else if (name_eq(name_ptr, name_len, "__rw_storage_remove") && argc >= 2) {
		if (!sess->store) { rc = -1; goto done; }
		char *origin = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		char *key = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		char *iss = argc >= 3 ? arg_to_str(ARG(2).ptr, ARG(2).len, NULL) : NULL;
		int is_sess = (iss && strcmp(iss, "true") == 0) ? 1 : 0;
		rw_session_store_storage_remove(sess->store, is_sess, origin ? origin : "", key ? key : "");
		free(origin); free(key); free(iss);
	} else if (name_eq(name_ptr, name_len, "__rw_storage_clear") && argc >= 1) {
		if (!sess->store) { rc = -1; goto done; }
		char *origin = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		char *iss = argc >= 2 ? arg_to_str(ARG(1).ptr, ARG(1).len, NULL) : NULL;
		int is_sess = (iss && strcmp(iss, "true") == 0) ? 1 : 0;
		rw_session_store_storage_clear(sess->store, is_sess, origin ? origin : "");
		free(origin); free(iss);
	} else if (name_eq(name_ptr, name_len, "__rw_viewport_get")) {
		if (!sess->webapi) { rc = -1; goto done; }
		char buf[256];
		int n = rw_webapi_viewport_json(sess->webapi, buf, sizeof(buf));
		if (n > 0) write_json_out(buf, (size_t)n, out_json, out_len);
		else write_json_cstr("{}", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_raf_request") && argc >= 1) {
		if (!sess->webapi) { rc = -1; goto done; }
		int r = rw_webapi_raf_request(sess->webapi, arg_to_i64(ARG(0).ptr, ARG(0).len, 0));
		pthread_cond_signal(&sess->cv);
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_raf_cancel") && argc >= 1) {
		if (!sess->webapi) { rc = -1; goto done; }
		rw_webapi_raf_cancel(sess->webapi, arg_to_i64(ARG(0).ptr, ARG(0).len, 0));
	} else if (name_eq(name_ptr, name_len, "__rw_ric_request") && argc >= 1) {
		if (!sess->webapi) { rc = -1; goto done; }
		int64_t id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		int64_t tmo = argc >= 2 ? arg_to_i64(ARG(1).ptr, ARG(1).len, -1) : -1;
		int r = rw_webapi_ric_request(sess->webapi, id, tmo, monotonic_ms());
		pthread_cond_signal(&sess->cv);
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_ric_cancel") && argc >= 1) {
		if (!sess->webapi) { rc = -1; goto done; }
		rw_webapi_ric_cancel(sess->webapi, arg_to_i64(ARG(0).ptr, ARG(0).len, 0));
	} else if (name_eq(name_ptr, name_len, "__rw_ws_open") && argc >= 2) {
		if (!sess->ws_mgr) { rc = -1; goto done; }
		int64_t id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		char *url = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		char *protos = argc >= 3 ? arg_to_str(ARG(2).ptr, ARG(2).len, NULL) : NULL;
		char *origin = argc >= 4 ? arg_to_str(ARG(3).ptr, ARG(3).len, NULL) : NULL;
		char *ua = argc >= 5 ? arg_to_str(ARG(4).ptr, ARG(4).len, NULL) : NULL;
		int r = rw_ws_open_with_headers(sess->ws_mgr, id, url ? url : "",
		                                (protos && *protos) ? protos : NULL,
		                                (origin && *origin) ? origin : NULL,
		                                (ua && *ua) ? ua : NULL);
		free(url); free(protos); free(origin); free(ua);
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_ws_send") && argc >= 3) {
		if (!sess->ws_mgr) { rc = -1; goto done; }
		int64_t id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		char *bs = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		bool is_bin = bs && (strcmp(bs, "true") == 0 || strcmp(bs, "1") == 0);
		free(bs);
		int r = -1;
		if (is_bin) {
			rw_buf b = {0};
			parse_json_b64_or_bytes_array(ARG(2).ptr, ARG(2).len, &b);
			r = rw_ws_send(sess->ws_mgr, id, b.data, b.len, 1);
			rw_buf_free(&b);
		} else {
			size_t tlen = 0;
			char *txt = arg_to_str(ARG(2).ptr, ARG(2).len, &tlen);
			r = rw_ws_send(sess->ws_mgr, id, (const uint8_t *)(txt ? txt : ""), tlen, 0);
			free(txt);
		}
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_ws_close") && argc >= 1) {
		if (!sess->ws_mgr) { rc = -1; goto done; }
		int64_t id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		int code = argc >= 2 ? (int)arg_to_i64(ARG(1).ptr, ARG(1).len, 1000) : 1000;
		char *reason = argc >= 3 ? arg_to_str(ARG(2).ptr, ARG(2).len, NULL) : NULL;
		int r = rw_ws_close(sess->ws_mgr, id, code, (reason && *reason) ? reason : NULL);
		free(reason);
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_worker_spawn") && argc >= 2) {
		if (!sess->worker_mgr) { rc = -1; goto done; }
		int64_t id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		char *url = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		char *code = argc >= 3 ? arg_to_str(ARG(2).ptr, ARG(2).len, NULL) : NULL;
		int r = rw_worker_spawn(sess->worker_mgr, id,
		                        (url && *url) ? url : NULL,
		                        (code && *code) ? code : NULL);
		free(url); free(code);
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_worker_post") && argc >= 2) {
		if (!sess->worker_mgr) { rc = -1; goto done; }
		int64_t id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		char *mj = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		int r = rw_worker_post_message(sess->worker_mgr, id, mj ? mj : "null");
		free(mj);
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_worker_terminate") && argc >= 1) {
		if (!sess->worker_mgr) { rc = -1; goto done; }
		int r = rw_worker_terminate(sess->worker_mgr, arg_to_i64(ARG(0).ptr, ARG(0).len, 0));
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_gl_create_ctx") && argc >= 4) {
		if (!sess->gl_mgr) { rc = -1; goto done; }
		int32_t cid = rw_gl_create_ctx(sess->gl_mgr,
		                               (int)arg_to_i64(ARG(0).ptr, ARG(0).len, 1),
		                               (int)arg_to_i64(ARG(1).ptr, ARG(1).len, 300),
		                               (int)arg_to_i64(ARG(2).ptr, ARG(2).len, 150),
		                               (uint32_t)arg_to_i64(ARG(3).ptr, ARG(3).len, 0));
		char nbuf[32];
		snprintf(nbuf, sizeof(nbuf), "%d", cid);
		write_json_cstr(nbuf, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_gl_resize") && argc >= 3) {
		if (!sess->gl_mgr) { rc = -1; goto done; }
		int r = rw_gl_resize(sess->gl_mgr,
		                     (int32_t)arg_to_i64(ARG(0).ptr, ARG(0).len, 0),
		                     (int)arg_to_i64(ARG(1).ptr, ARG(1).len, 0),
		                     (int)arg_to_i64(ARG(2).ptr, ARG(2).len, 0));
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_gl_destroy_ctx") && argc >= 1) {
		if (!sess->gl_mgr) { rc = -1; goto done; }
		rw_gl_destroy_ctx(sess->gl_mgr, (int32_t)arg_to_i64(ARG(0).ptr, ARG(0).len, 0));
		write_json_cstr("true", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_gl_exec_batch") && argc >= 2) {
		if (!sess->gl_mgr) { rc = -1; goto done; }
		int32_t id = (int32_t)arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		rw_buf buf = {0};
		if (!parse_json_b64_or_bytes_array(ARG(1).ptr, ARG(1).len, &buf)) {
			fprintf(stderr, "[rw-gl] exec_batch bad json len=%zu\n", ARG(1).len);
			write_json_cstr("false", out_json, out_len);
		} else {
			int r = rw_gl_exec_batch(sess->gl_mgr, id, buf.data, buf.len);
			if (r != 0) {
				fprintf(stderr, "[rw-gl] exec_batch failed ctx=%d bytes=%zu rc=%d\n", id, buf.len, r);
			}
			write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
		}
		rw_buf_free(&buf);
	} else if (name_eq(name_ptr, name_len, "__rw_gl_query") && argc >= 3) {
		if (!sess->gl_mgr) { rc = -1; goto done; }
		int32_t id = (int32_t)arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		uint32_t op = (uint32_t)arg_to_i64(ARG(1).ptr, ARG(1).len, 0);
		size_t qalen = 0;
		char *qargs = arg_to_str(ARG(2).ptr, ARG(2).len, &qalen);
		char *qout = NULL;
		size_t qlen = 0;
		int r = rw_gl_query(sess->gl_mgr, id, op, (const uint8_t *)(qargs ? qargs : ""), qalen, &qout, &qlen);
		free(qargs);
		if (r == 0 && qout && qlen > 0) write_json_out(qout, qlen, out_json, out_len);
		else write_json_cstr("null", out_json, out_len);
		free(qout);
	} else if (name_eq(name_ptr, name_len, "__rw_gl_present") && argc >= 2) {
		if (!sess->gl_mgr) { rc = -1; goto done; }
		int32_t id = (int32_t)arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		uint64_t node_id = (uint64_t)arg_to_i64(ARG(1).ptr, ARG(1).len, 0);
		int r = rw_gl_present_to_render(sess->gl_mgr, id, atomic_load(&sess->render), node_id);
		if (r == 0) {
			atomic_store(&sess->render_dirty, true);
			pthread_cond_signal(&sess->cv);
		}
		write_json_cstr(r == 0 ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_gl_readback") && argc >= 1) {
		if (!sess->gl_mgr) { rc = -1; goto done; }
		int32_t id = (int32_t)arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		uint8_t *rgba = NULL;
		int w = 0, h = 0;
		int r = rw_gl_readback(sess->gl_mgr, id, &rgba, &w, &h);
		if (r == 0 && rgba && w > 0 && h > 0) {
			size_t nbytes = (size_t)w * (size_t)h * 4U;
			size_t b64_len = 0;
			char *b64 = base64_encode_bytes(rgba, nbytes, &b64_len);
			free(rgba);
			if (b64) {
				rw_buf jb = {0};
				char hdr[128];
				snprintf(hdr, sizeof(hdr), "{\"width\":%d,\"height\":%d,\"data\":\"", w, h);
				rw_buf_append_cstr(&jb, hdr);
				rw_buf_append(&jb, b64, b64_len);
				rw_buf_append_cstr(&jb, "\"}");
				write_json_out((const char *)jb.data, jb.len, out_json, out_len);
				rw_buf_free(&jb);
				free(b64);
			} else {
				write_json_cstr("null", out_json, out_len);
			}
		} else {
			free(rgba);
			write_json_cstr("null", out_json, out_len);
		}
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_hmac") && argc >= 3) {
		char *alg = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		const EVP_MD *md = resolve_evp_md(alg);
		free(alg);
		if (!md) { rc = -1; goto done; }
		rw_buf key = {0}, data = {0};
		if (!parse_json_bytes_array(ARG(1).ptr, ARG(1).len, &key) ||
		    !parse_json_bytes_array(ARG(2).ptr, ARG(2).len, &data)) {
			rw_buf_free(&key); rw_buf_free(&data);
			rc = -1; goto done;
		}
		uint8_t mac[EVP_MAX_MD_SIZE];
		unsigned int mlen = 0;
		unsigned char *ok = HMAC(md, key.data, (int)key.len, data.data, data.len, mac, &mlen);
		rw_buf_free(&key); rw_buf_free(&data);
		if (!ok) { rc = -1; goto done; }
		write_bytes_json_out(mac, mlen, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_rsa_keygen")) {
		int bits = (int)(argc >= 1 ? arg_to_i64(ARG(0).ptr, ARG(0).len, 2048) : 2048);
		if (bits < 512 || bits > 8192) { rc = -1; goto done; }
		int64_t exp_val = argc >= 2 ? arg_to_i64(ARG(1).ptr, ARG(1).len, 65537) : 65537;
		unsigned long pubexp = (exp_val >= 3 && exp_val <= 4294967295LL) ? (unsigned long)exp_val : 65537UL;
		EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_id(EVP_PKEY_RSA, NULL);
		if (!ctx) { rc = -1; goto done; }
		EVP_PKEY *pkey = NULL;
		BIGNUM *e = BN_new();
		bool ok = e && BN_set_word(e, pubexp) == 1 &&
		          EVP_PKEY_keygen_init(ctx) == 1 &&
		          EVP_PKEY_CTX_set_rsa_keygen_bits(ctx, bits) == 1 &&
		          EVP_PKEY_CTX_set1_rsa_keygen_pubexp(ctx, e) == 1 &&
		          EVP_PKEY_keygen(ctx, &pkey) == 1 && pkey;
		BN_free(e);
		EVP_PKEY_CTX_free(ctx);
		if (!ok) { EVP_PKEY_free(pkey); rc = -1; goto done; }
		unsigned char *spki_der = NULL;
		int spki_len = i2d_PUBKEY(pkey, &spki_der);
		PKCS8_PRIV_KEY_INFO *p8 = EVP_PKEY2PKCS8(pkey);
		unsigned char *p8_der = NULL;
		int p8_len = p8 ? i2d_PKCS8_PRIV_KEY_INFO(p8, &p8_der) : -1;
		PKCS8_PRIV_KEY_INFO_free(p8);
		EVP_PKEY_free(pkey);
		if (spki_len > 0 && spki_der && p8_len > 0 && p8_der) {
			rw_buf jb = {0};
			rw_buf_append_cstr(&jb, "{\"spki\":");
			buf_append_bytes_json_array(&jb, spki_der, (size_t)spki_len);
			rw_buf_append_cstr(&jb, ",\"pkcs8\":");
			buf_append_bytes_json_array(&jb, p8_der, (size_t)p8_len);
			rw_buf_push(&jb, '}');
			write_json_out((const char *)jb.data, jb.len, out_json, out_len);
			rw_buf_free(&jb);
		} else {
			rc = -1;
		}
		OPENSSL_free(spki_der);
		OPENSSL_free(p8_der);
	} else if ((name_eq(name_ptr, name_len, "__rw_crypto_rsa_oaep_decrypt") ||
	            name_eq(name_ptr, name_len, "__rw_crypto_rsa_oaep_encrypt")) && argc >= 3) {
		bool is_dec = name_eq(name_ptr, name_len, "__rw_crypto_rsa_oaep_decrypt");
		char *alg = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		const EVP_MD *md = resolve_evp_md(alg);
		free(alg);
		if (!md) { rc = -1; goto done; }
		rw_buf key = {0}, payload = {0}, label = {0};
		if (!parse_json_bytes_array(ARG(1).ptr, ARG(1).len, &key) ||
		    !parse_json_bytes_array(ARG(2).ptr, ARG(2).len, &payload)) {
			rw_buf_free(&key); rw_buf_free(&payload); rw_buf_free(&label);
			rc = -1; goto done;
		}
		if (argc >= 4) parse_json_bytes_array(ARG(3).ptr, ARG(3).len, &label);
		const unsigned char *p = key.data;
		EVP_PKEY *pkey = NULL;
		if (is_dec) {
			PKCS8_PRIV_KEY_INFO *p8 = d2i_PKCS8_PRIV_KEY_INFO(NULL, &p, (long)key.len);
			if (p8) {
				pkey = EVP_PKCS82PKEY(p8);
				PKCS8_PRIV_KEY_INFO_free(p8);
			}
		} else {
			pkey = d2i_PUBKEY(NULL, &p, (long)key.len);
		}
		rw_buf_free(&key);
		if (!pkey) { rw_buf_free(&payload); rw_buf_free(&label); rc = -1; goto done; }
		EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new(pkey, NULL);
		EVP_PKEY_free(pkey);
		if (!ctx) { rw_buf_free(&payload); rw_buf_free(&label); rc = -1; goto done; }
		bool ok = (is_dec ? EVP_PKEY_decrypt_init(ctx) : EVP_PKEY_encrypt_init(ctx)) == 1 &&
		          EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_OAEP_PADDING) == 1 &&
		          EVP_PKEY_CTX_set_rsa_oaep_md(ctx, md) == 1 &&
		          EVP_PKEY_CTX_set_rsa_mgf1_md(ctx, md) == 1;
		if (ok && label.len > 0) {
			unsigned char *lcopy = (unsigned char *)OPENSSL_malloc(label.len);
			if (!lcopy) ok = false;
			else {
				memcpy(lcopy, label.data, label.len);
				if (EVP_PKEY_CTX_set0_rsa_oaep_label(ctx, lcopy, (int)label.len) != 1) {
					OPENSSL_free(lcopy);
					ok = false;
				}
			}
		}
		size_t outlen = 0;
		uint8_t *outb = NULL;
		if (ok && (is_dec ? EVP_PKEY_decrypt(ctx, NULL, &outlen, payload.data, payload.len)
		                  : EVP_PKEY_encrypt(ctx, NULL, &outlen, payload.data, payload.len)) == 1) {
			outb = (uint8_t *)malloc(outlen ? outlen : 1);
			if (outb && (is_dec ? EVP_PKEY_decrypt(ctx, outb, &outlen, payload.data, payload.len)
			                    : EVP_PKEY_encrypt(ctx, outb, &outlen, payload.data, payload.len)) == 1) {
				write_bytes_json_out(outb, outlen, out_json, out_len);
			} else {
				ok = false;
			}
			free(outb);
		} else {
			ok = false;
		}
		EVP_PKEY_CTX_free(ctx);
		rw_buf_free(&payload);
		rw_buf_free(&label);
		if (!ok) rc = -1;
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_aes_crypt") && argc >= 5) {
		/* Args: mode ("AES-GCM"|"AES-CBC"|"AES-CTR"), isDec (bool), key[], iv[], data[], [aad[], tagBits] */
		char *mode = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		bool is_dec = arg_to_bool(ARG(1).ptr, ARG(1).len, false);
		rw_buf key = {0}, iv = {0}, data = {0}, aad = {0};
		int tag_bits = 128;
		bool parsed = mode &&
		              parse_json_bytes_array(ARG(2).ptr, ARG(2).len, &key) &&
		              parse_json_bytes_array(ARG(3).ptr, ARG(3).len, &iv) &&
		              parse_json_bytes_array(ARG(4).ptr, ARG(4).len, &data);
		if (parsed && argc >= 6 && ARG(5).len > 0 && ARG(5).ptr[0] == '[') {
			parse_json_bytes_array(ARG(5).ptr, ARG(5).len, &aad);
		}
		if (parsed && argc >= 7) {
			tag_bits = (int)arg_to_i64(ARG(6).ptr, ARG(6).len, 128);
		}
		const EVP_CIPHER *cipher = NULL;
		bool is_gcm = false;
		if (parsed) {
			if (strcmp(mode, "AES-GCM") == 0) {
				is_gcm = true;
				if (key.len == 16) cipher = EVP_aes_128_gcm();
				else if (key.len == 24) cipher = EVP_aes_192_gcm();
				else if (key.len == 32) cipher = EVP_aes_256_gcm();
			} else if (strcmp(mode, "AES-CBC") == 0) {
				if (key.len == 16) cipher = EVP_aes_128_cbc();
				else if (key.len == 24) cipher = EVP_aes_192_cbc();
				else if (key.len == 32) cipher = EVP_aes_256_cbc();
			} else if (strcmp(mode, "AES-CTR") == 0) {
				if (key.len == 16) cipher = EVP_aes_128_ctr();
				else if (key.len == 24) cipher = EVP_aes_192_ctr();
				else if (key.len == 32) cipher = EVP_aes_256_ctr();
			}
		}
		int tag_len = tag_bits / 8;
		if (!cipher || (is_gcm && (tag_len < 4 || tag_len > 16 || (is_dec && data.len < (size_t)tag_len))) ||
		    (!is_gcm && iv.len != 16)) {
			free(mode);
			rw_buf_free(&key); rw_buf_free(&iv); rw_buf_free(&data); rw_buf_free(&aad);
			rc = -1; goto done;
		}
		EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
		size_t in_len = (is_gcm && is_dec) ? (data.len - (size_t)tag_len) : data.len;
		size_t out_cap = in_len + 32 + (is_gcm && !is_dec ? (size_t)tag_len : 0);
		uint8_t *outb = (uint8_t *)malloc(out_cap ? out_cap : 1);
		bool ok = ctx != NULL && outb != NULL;
		int len1 = 0, len2 = 0;
		if (ok) {
			if (is_dec) {
				ok = EVP_DecryptInit_ex(ctx, cipher, NULL, NULL, NULL) == 1;
				if (ok && is_gcm) ok = EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, (int)iv.len, NULL) == 1;
				if (ok) ok = EVP_DecryptInit_ex(ctx, NULL, NULL, key.data, iv.data) == 1;
				if (ok && is_gcm && aad.len > 0) {
					int aad_out = 0;
					ok = EVP_DecryptUpdate(ctx, NULL, &aad_out, aad.data, (int)aad.len) == 1;
				}
				if (ok && in_len > 0) {
					ok = EVP_DecryptUpdate(ctx, outb, &len1, data.data, (int)in_len) == 1;
				}
				if (ok && is_gcm) {
					ok = EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, tag_len,
					                         (void *)(data.data + in_len)) == 1;
				}
				if (ok) ok = EVP_DecryptFinal_ex(ctx, outb + len1, &len2) == 1;
			} else {
				ok = EVP_EncryptInit_ex(ctx, cipher, NULL, NULL, NULL) == 1;
				if (ok && is_gcm) ok = EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, (int)iv.len, NULL) == 1;
				if (ok) ok = EVP_EncryptInit_ex(ctx, NULL, NULL, key.data, iv.data) == 1;
				if (ok && is_gcm && aad.len > 0) {
					int aad_out = 0;
					ok = EVP_EncryptUpdate(ctx, NULL, &aad_out, aad.data, (int)aad.len) == 1;
				}
				if (ok && in_len > 0) {
					ok = EVP_EncryptUpdate(ctx, outb, &len1, data.data, (int)in_len) == 1;
				}
				if (ok) ok = EVP_EncryptFinal_ex(ctx, outb + len1, &len2) == 1;
				if (ok && is_gcm) {
					ok = EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, tag_len, outb + len1 + len2) == 1;
					if (ok) len2 += tag_len;
				}
			}
		}
		if (ok) {
			write_bytes_json_out(outb, (size_t)(len1 + len2), out_json, out_len);
		} else {
			rc = -1;
		}
		free(outb);
		EVP_CIPHER_CTX_free(ctx);
		free(mode);
		rw_buf_free(&key); rw_buf_free(&iv); rw_buf_free(&data); rw_buf_free(&aad);
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_ec_keygen") && argc >= 1) {
		char *crv = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		int nid = NID_undef;
		if (crv) {
			if (strcmp(crv, "P-256") == 0) nid = NID_X9_62_prime256v1;
			else if (strcmp(crv, "P-384") == 0) nid = NID_secp384r1;
			else if (strcmp(crv, "P-521") == 0) nid = NID_secp521r1;
		}
		free(crv);
		if (nid == NID_undef) { rc = -1; goto done; }
		EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_id(EVP_PKEY_EC, NULL);
		EVP_PKEY *pkey = NULL;
		bool ok = ctx &&
		          EVP_PKEY_keygen_init(ctx) == 1 &&
		          EVP_PKEY_CTX_set_ec_paramgen_curve_nid(ctx, nid) == 1 &&
		          EVP_PKEY_keygen(ctx, &pkey) == 1 && pkey;
		EVP_PKEY_CTX_free(ctx);
		if (!ok) { EVP_PKEY_free(pkey); rc = -1; goto done; }
		unsigned char *spki_der = NULL;
		int spki_len = i2d_PUBKEY(pkey, &spki_der);
		PKCS8_PRIV_KEY_INFO *p8 = EVP_PKEY2PKCS8(pkey);
		unsigned char *p8_der = NULL;
		int p8_len = p8 ? i2d_PKCS8_PRIV_KEY_INFO(p8, &p8_der) : -1;
		PKCS8_PRIV_KEY_INFO_free(p8);
		EVP_PKEY_free(pkey);
		if (spki_len > 0 && spki_der && p8_len > 0 && p8_der) {
			rw_buf jb = {0};
			rw_buf_append_cstr(&jb, "{\"spki\":");
			buf_append_bytes_json_array(&jb, spki_der, (size_t)spki_len);
			rw_buf_append_cstr(&jb, ",\"pkcs8\":");
			buf_append_bytes_json_array(&jb, p8_der, (size_t)p8_len);
			rw_buf_push(&jb, '}');
			write_json_out((const char *)jb.data, jb.len, out_json, out_len);
			rw_buf_free(&jb);
		} else {
			rc = -1;
		}
		OPENSSL_free(spki_der);
		OPENSSL_free(p8_der);
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_sign") && argc >= 4) {
		/* Args: alg ("ECDSA"|"RSASSA-PKCS1-V1_5"|"RSA-PSS"), hash, pkcs8[], data[], [saltLength] */
		char *alg = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		char *hname = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		const EVP_MD *md = resolve_evp_md(hname);
		free(hname);
		rw_buf key = {0}, data = {0};
		int salt_len = argc >= 5 ? (int)arg_to_i64(ARG(4).ptr, ARG(4).len, 32) : 32;
		bool parsed = alg && md &&
		              parse_json_bytes_array(ARG(2).ptr, ARG(2).len, &key) &&
		              parse_json_bytes_array(ARG(3).ptr, ARG(3).len, &data);
		if (!parsed) {
			free(alg); rw_buf_free(&key); rw_buf_free(&data);
			rc = -1; goto done;
		}
		const unsigned char *p = key.data;
		PKCS8_PRIV_KEY_INFO *p8 = d2i_PKCS8_PRIV_KEY_INFO(NULL, &p, (long)key.len);
		EVP_PKEY *pkey = p8 ? EVP_PKCS82PKEY(p8) : NULL;
		PKCS8_PRIV_KEY_INFO_free(p8);
		rw_buf_free(&key);
		if (!pkey) { free(alg); rw_buf_free(&data); rc = -1; goto done; }

		EVP_MD_CTX *mctx = EVP_MD_CTX_new();
		EVP_PKEY_CTX *pctx = NULL;
		bool is_ecdsa = strcmp(alg, "ECDSA") == 0;
		bool is_pss = strcmp(alg, "RSA-PSS") == 0;
		bool ok = mctx && EVP_DigestSignInit(mctx, &pctx, md, NULL, pkey) == 1;
		if (ok && is_pss) {
			ok = EVP_PKEY_CTX_set_rsa_padding(pctx, RSA_PKCS1_PSS_PADDING) == 1 &&
			     EVP_PKEY_CTX_set_rsa_pss_saltlen(pctx, salt_len) == 1 &&
			     EVP_PKEY_CTX_set_rsa_mgf1_md(pctx, md) == 1;
		}
		size_t sig_len = 0;
		uint8_t *sig = NULL;
		if (ok && EVP_DigestSign(mctx, NULL, &sig_len, data.data, data.len) == 1) {
			sig = (uint8_t *)malloc(sig_len ? sig_len : 1);
			if (!sig || EVP_DigestSign(mctx, sig, &sig_len, data.data, data.len) != 1) {
				ok = false;
			}
		} else {
			ok = false;
		}
		if (ok && is_ecdsa) {
			/* Convert ASN.1 DER ECDSA_SIG to WebCrypto IEEE P1363 raw (r || s). */
			const unsigned char *sp = sig;
			ECDSA_SIG *esig = d2i_ECDSA_SIG(NULL, &sp, (long)sig_len);
			int coord = (EVP_PKEY_bits(pkey) + 7) / 8;
			if (esig && coord > 0 && coord <= 128) {
				const BIGNUM *r = NULL, *s = NULL;
				ECDSA_SIG_get0(esig, &r, &s);
				uint8_t raw[256];
				if (r && s &&
				    BN_bn2binpad(r, raw, coord) == coord &&
				    BN_bn2binpad(s, raw + coord, coord) == coord) {
					write_bytes_json_out(raw, (size_t)(coord * 2), out_json, out_len);
				} else {
					ok = false;
				}
			} else {
				ok = false;
			}
			ECDSA_SIG_free(esig);
		} else if (ok) {
			write_bytes_json_out(sig, sig_len, out_json, out_len);
		}
		free(sig);
		EVP_MD_CTX_free(mctx);
		EVP_PKEY_free(pkey);
		free(alg);
		rw_buf_free(&data);
		if (!ok) rc = -1;
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_verify") && argc >= 5) {
		/* Args: alg, hash, spki[], sig[], data[], [saltLength] */
		char *alg = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		char *hname = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		const EVP_MD *md = resolve_evp_md(hname);
		free(hname);
		rw_buf key = {0}, sig = {0}, data = {0};
		int salt_len = argc >= 6 ? (int)arg_to_i64(ARG(5).ptr, ARG(5).len, 32) : 32;
		bool parsed = alg && md &&
		              parse_json_bytes_array(ARG(2).ptr, ARG(2).len, &key) &&
		              parse_json_bytes_array(ARG(3).ptr, ARG(3).len, &sig) &&
		              parse_json_bytes_array(ARG(4).ptr, ARG(4).len, &data);
		if (!parsed) {
			free(alg); rw_buf_free(&key); rw_buf_free(&sig); rw_buf_free(&data);
			rc = -1; goto done;
		}
		const unsigned char *p = key.data;
		EVP_PKEY *pkey = d2i_PUBKEY(NULL, &p, (long)key.len);
		rw_buf_free(&key);
		if (!pkey) {
			free(alg); rw_buf_free(&sig); rw_buf_free(&data);
			rc = -1; goto done;
		}
		const uint8_t *ver_sig = sig.data;
		size_t ver_sig_len = sig.len;
		unsigned char *der_sig = NULL;
		bool is_ecdsa = strcmp(alg, "ECDSA") == 0;
		bool is_pss = strcmp(alg, "RSA-PSS") == 0;
		bool ok = true;
		if (is_ecdsa) {
			int coord = (EVP_PKEY_bits(pkey) + 7) / 8;
			if (coord <= 0 || sig.len != (size_t)(coord * 2)) {
				ok = false;
			} else {
				ECDSA_SIG *esig = ECDSA_SIG_new();
				BIGNUM *r = BN_bin2bn(sig.data, coord, NULL);
				BIGNUM *s = BN_bin2bn(sig.data + coord, coord, NULL);
				if (esig && r && s && ECDSA_SIG_set0(esig, r, s) == 1) {
					int dlen = i2d_ECDSA_SIG(esig, &der_sig);
					if (dlen > 0 && der_sig) {
						ver_sig = der_sig;
						ver_sig_len = (size_t)dlen;
					} else {
						ok = false;
					}
				} else {
					BN_free(r);
					BN_free(s);
					ok = false;
				}
				ECDSA_SIG_free(esig);
			}
		}
		int verified = 0;
		if (ok) {
			EVP_MD_CTX *mctx = EVP_MD_CTX_new();
			EVP_PKEY_CTX *pctx = NULL;
			bool init_ok = mctx && EVP_DigestVerifyInit(mctx, &pctx, md, NULL, pkey) == 1;
			if (init_ok && is_pss) {
				init_ok = EVP_PKEY_CTX_set_rsa_padding(pctx, RSA_PKCS1_PSS_PADDING) == 1 &&
				          EVP_PKEY_CTX_set_rsa_pss_saltlen(pctx, salt_len) == 1 &&
				          EVP_PKEY_CTX_set_rsa_mgf1_md(pctx, md) == 1;
			}
			if (init_ok) {
				verified = EVP_DigestVerify(mctx, ver_sig, ver_sig_len, data.data, data.len) == 1 ? 1 : 0;
			}
			EVP_MD_CTX_free(mctx);
		}
		OPENSSL_free(der_sig);
		EVP_PKEY_free(pkey);
		free(alg);
		rw_buf_free(&sig);
		rw_buf_free(&data);
		write_json_cstr(verified ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_ecdh_derive") && argc >= 2) {
		rw_buf priv = {0}, pub = {0};
		if (!parse_json_bytes_array(ARG(0).ptr, ARG(0).len, &priv) ||
		    !parse_json_bytes_array(ARG(1).ptr, ARG(1).len, &pub)) {
			rw_buf_free(&priv); rw_buf_free(&pub);
			rc = -1; goto done;
		}
		const unsigned char *p1 = priv.data;
		PKCS8_PRIV_KEY_INFO *p8 = d2i_PKCS8_PRIV_KEY_INFO(NULL, &p1, (long)priv.len);
		EVP_PKEY *priv_key = p8 ? EVP_PKCS82PKEY(p8) : NULL;
		PKCS8_PRIV_KEY_INFO_free(p8);
		const unsigned char *p2 = pub.data;
		EVP_PKEY *pub_key = d2i_PUBKEY(NULL, &p2, (long)pub.len);
		rw_buf_free(&priv);
		rw_buf_free(&pub);
		if (!priv_key || !pub_key) {
			EVP_PKEY_free(priv_key);
			EVP_PKEY_free(pub_key);
			rc = -1; goto done;
		}
		EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new(priv_key, NULL);
		size_t slen = 0;
		uint8_t *secret = NULL;
		bool ok = ctx &&
		          EVP_PKEY_derive_init(ctx) == 1 &&
		          EVP_PKEY_derive_set_peer(ctx, pub_key) == 1 &&
		          EVP_PKEY_derive(ctx, NULL, &slen) == 1 && slen > 0;
		if (ok) {
			secret = (uint8_t *)malloc(slen);
			if (!secret || EVP_PKEY_derive(ctx, secret, &slen) != 1) ok = false;
		}
		if (ok) {
			write_bytes_json_out(secret, slen, out_json, out_len);
		} else {
			rc = -1;
		}
		free(secret);
		EVP_PKEY_CTX_free(ctx);
		EVP_PKEY_free(priv_key);
		EVP_PKEY_free(pub_key);
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_jwk_import") && argc >= 3) {
		/* EC JWK import: ("EC", crv, x[], y[], [d[]]) -> {spki?, pkcs8?} */
		/* RSA JWK import: ("RSA", "", n[], e[], [d[], p[], q[], dp[], dq[], qi[]]) -> {spki?, pkcs8?} */
		char *kty = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		char *crv = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		EVP_PKEY *pkey = NULL;
		bool is_priv = false;
		if (kty && strcmp(kty, "EC") == 0 && argc >= 4) {
			const char *gname = NULL;
			size_t clen = 0;
			if (crv && strcmp(crv, "P-256") == 0) { gname = "prime256v1"; clen = 32; }
			else if (crv && strcmp(crv, "P-384") == 0) { gname = "secp384r1"; clen = 48; }
			else if (crv && strcmp(crv, "P-521") == 0) { gname = "secp521r1"; clen = 66; }
			rw_buf bx = {0}, by = {0}, bd = {0};
			bool ok = gname &&
			          parse_json_bytes_array(ARG(2).ptr, ARG(2).len, &bx) &&
			          parse_json_bytes_array(ARG(3).ptr, ARG(3).len, &by) &&
			          bx.len <= clen && by.len <= clen;
			if (ok && argc >= 5 && ARG(4).len > 0 && ARG(4).ptr[0] == '[') {
				if (parse_json_bytes_array(ARG(4).ptr, ARG(4).len, &bd) && bd.len > 0) {
					is_priv = true;
				}
			}
			if (ok) {
				uint8_t uncomp[1 + 66 * 2];
				memset(uncomp, 0, sizeof(uncomp));
				uncomp[0] = 0x04;
				memcpy(uncomp + 1 + (clen - bx.len), bx.data, bx.len);
				memcpy(uncomp + 1 + clen + (clen - by.len), by.data, by.len);
				OSSL_PARAM_BLD *bld = OSSL_PARAM_BLD_new();
				BIGNUM *priv_bn = is_priv ? BN_bin2bn(bd.data, (int)bd.len, NULL) : NULL;
				if (bld &&
				    OSSL_PARAM_BLD_push_utf8_string(bld, OSSL_PKEY_PARAM_GROUP_NAME, gname, 0) == 1 &&
				    OSSL_PARAM_BLD_push_octet_string(bld, OSSL_PKEY_PARAM_PUB_KEY, uncomp, 1 + clen * 2) == 1 &&
				    (!is_priv || (priv_bn && OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_PRIV_KEY, priv_bn) == 1))) {
					OSSL_PARAM *params = OSSL_PARAM_BLD_to_param(bld);
					EVP_PKEY_CTX *ctx = params ? EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL) : NULL;
					if (ctx && EVP_PKEY_fromdata_init(ctx) == 1) {
						(void)EVP_PKEY_fromdata(ctx, &pkey, is_priv ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY, params);
					}
					EVP_PKEY_CTX_free(ctx);
					OSSL_PARAM_free(params);
				}
				BN_free(priv_bn);
				OSSL_PARAM_BLD_free(bld);
			}
			rw_buf_free(&bx); rw_buf_free(&by); rw_buf_free(&bd);
		} else if (kty && strcmp(kty, "RSA") == 0 && argc >= 4) {
			rw_buf bn = {0}, be = {0}, bd = {0}, bp = {0}, bq = {0}, bdp = {0}, bdq = {0}, bqi = {0};
			bool ok = parse_json_bytes_array(ARG(2).ptr, ARG(2).len, &bn) &&
			          parse_json_bytes_array(ARG(3).ptr, ARG(3).len, &be) &&
			          bn.len > 0 && be.len > 0;
			if (ok && argc >= 5 && ARG(4).len > 0 && ARG(4).ptr[0] == '[') {
				if (parse_json_bytes_array(ARG(4).ptr, ARG(4).len, &bd) && bd.len > 0) is_priv = true;
			}
			if (is_priv && argc >= 10) {
				parse_json_bytes_array(ARG(5).ptr, ARG(5).len, &bp);
				parse_json_bytes_array(ARG(6).ptr, ARG(6).len, &bq);
				parse_json_bytes_array(ARG(7).ptr, ARG(7).len, &bdp);
				parse_json_bytes_array(ARG(8).ptr, ARG(8).len, &bdq);
				parse_json_bytes_array(ARG(9).ptr, ARG(9).len, &bqi);
			}
			if (ok) {
				OSSL_PARAM_BLD *bld = OSSL_PARAM_BLD_new();
				BIGNUM *n = BN_bin2bn(bn.data, (int)bn.len, NULL);
				BIGNUM *e = BN_bin2bn(be.data, (int)be.len, NULL);
				BIGNUM *d = is_priv ? BN_bin2bn(bd.data, (int)bd.len, NULL) : NULL;
				BIGNUM *p = bp.len ? BN_bin2bn(bp.data, (int)bp.len, NULL) : NULL;
				BIGNUM *q = bq.len ? BN_bin2bn(bq.data, (int)bq.len, NULL) : NULL;
				BIGNUM *dp = bdp.len ? BN_bin2bn(bdp.data, (int)bdp.len, NULL) : NULL;
				BIGNUM *dq = bdq.len ? BN_bin2bn(bdq.data, (int)bdq.len, NULL) : NULL;
				BIGNUM *qi = bqi.len ? BN_bin2bn(bqi.data, (int)bqi.len, NULL) : NULL;
				if (bld && n && e &&
				    OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_RSA_N, n) == 1 &&
				    OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_RSA_E, e) == 1 &&
				    (!is_priv || (d && OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_RSA_D, d) == 1))) {
					if (p) OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_RSA_FACTOR1, p);
					if (q) OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_RSA_FACTOR2, q);
					if (dp) OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_RSA_EXPONENT1, dp);
					if (dq) OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_RSA_EXPONENT2, dq);
					if (qi) OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_RSA_COEFFICIENT1, qi);
					OSSL_PARAM *params = OSSL_PARAM_BLD_to_param(bld);
					EVP_PKEY_CTX *ctx = params ? EVP_PKEY_CTX_new_from_name(NULL, "RSA", NULL) : NULL;
					if (ctx && EVP_PKEY_fromdata_init(ctx) == 1) {
						(void)EVP_PKEY_fromdata(ctx, &pkey, is_priv ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY, params);
					}
					EVP_PKEY_CTX_free(ctx);
					OSSL_PARAM_free(params);
				}
				BN_free(n); BN_free(e); BN_free(d); BN_free(p); BN_free(q); BN_free(dp); BN_free(dq); BN_free(qi);
				OSSL_PARAM_BLD_free(bld);
			}
			rw_buf_free(&bn); rw_buf_free(&be); rw_buf_free(&bd);
			rw_buf_free(&bp); rw_buf_free(&bq); rw_buf_free(&bdp); rw_buf_free(&bdq); rw_buf_free(&bqi);
		}
		free(kty);
		free(crv);
		if (!pkey) { rc = -1; goto done; }
		unsigned char *der = NULL;
		int dlen = -1;
		if (is_priv) {
			PKCS8_PRIV_KEY_INFO *p8 = EVP_PKEY2PKCS8(pkey);
			dlen = p8 ? i2d_PKCS8_PRIV_KEY_INFO(p8, &der) : -1;
			PKCS8_PRIV_KEY_INFO_free(p8);
		} else {
			dlen = i2d_PUBKEY(pkey, &der);
		}
		EVP_PKEY_free(pkey);
		if (dlen > 0 && der) {
			write_bytes_json_out(der, (size_t)dlen, out_json, out_len);
		} else {
			rc = -1;
		}
		OPENSSL_free(der);
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_jwk_export") && argc >= 2) {
		/* Args: isPrivate (bool), der[] -> JSON object with raw byte arrays */
		bool is_priv = arg_to_bool(ARG(0).ptr, ARG(0).len, false);
		rw_buf der = {0};
		if (!parse_json_bytes_array(ARG(1).ptr, ARG(1).len, &der)) {
			rw_buf_free(&der);
			rc = -1; goto done;
		}
		const unsigned char *p = der.data;
		EVP_PKEY *pkey = NULL;
		if (is_priv) {
			PKCS8_PRIV_KEY_INFO *p8 = d2i_PKCS8_PRIV_KEY_INFO(NULL, &p, (long)der.len);
			if (p8) { pkey = EVP_PKCS82PKEY(p8); PKCS8_PRIV_KEY_INFO_free(p8); }
		} else {
			pkey = d2i_PUBKEY(NULL, &p, (long)der.len);
		}
		rw_buf_free(&der);
		if (!pkey) { rc = -1; goto done; }
		int base_id = EVP_PKEY_base_id(pkey);
		rw_buf jb = {0};
		bool ok = false;
		if (base_id == EVP_PKEY_EC) {
			char gname[64] = {0};
			size_t g_len = 0;
			uint8_t pub[1 + 66 * 2];
			size_t pub_len = 0;
			if (EVP_PKEY_get_utf8_string_param(pkey, OSSL_PKEY_PARAM_GROUP_NAME, gname, sizeof(gname), &g_len) == 1 &&
			    EVP_PKEY_get_octet_string_param(pkey, OSSL_PKEY_PARAM_PUB_KEY, pub, sizeof(pub), &pub_len) == 1 &&
			    pub_len >= 65 && pub[0] == 0x04) {
				const char *crv = strcmp(gname, "prime256v1") == 0 ? "P-256" :
				                  strcmp(gname, "secp384r1") == 0 ? "P-384" :
				                  strcmp(gname, "secp521r1") == 0 ? "P-521" : gname;
				size_t clen = (pub_len - 1) / 2;
				rw_buf_append_cstr(&jb, "{\"kty\":\"EC\",\"crv\":\"");
				rw_buf_append_cstr(&jb, crv);
				rw_buf_append_cstr(&jb, "\",\"x\":");
				buf_append_bytes_json_array(&jb, pub + 1, clen);
				rw_buf_append_cstr(&jb, ",\"y\":");
				buf_append_bytes_json_array(&jb, pub + 1 + clen, clen);
				if (is_priv) {
					BIGNUM *d = NULL;
					if (EVP_PKEY_get_bn_param(pkey, OSSL_PKEY_PARAM_PRIV_KEY, &d) == 1 && d) {
						uint8_t dbuf[66];
						if (clen <= sizeof(dbuf) && BN_bn2binpad(d, dbuf, (int)clen) == (int)clen) {
							rw_buf_append_cstr(&jb, ",\"d\":");
							buf_append_bytes_json_array(&jb, dbuf, clen);
						}
						BN_free(d);
					}
				}
				rw_buf_push(&jb, '}');
				ok = true;
			}
		} else if (base_id == EVP_PKEY_RSA) {
			BIGNUM *n = NULL, *e = NULL;
			if (EVP_PKEY_get_bn_param(pkey, OSSL_PKEY_PARAM_RSA_N, &n) == 1 &&
			    EVP_PKEY_get_bn_param(pkey, OSSL_PKEY_PARAM_RSA_E, &e) == 1 && n && e) {
				rw_buf_append_cstr(&jb, "{\"kty\":\"RSA\"");
				const char *fnames[] = {
				    OSSL_PKEY_PARAM_RSA_N, OSSL_PKEY_PARAM_RSA_E,
				    OSSL_PKEY_PARAM_RSA_D, OSSL_PKEY_PARAM_RSA_FACTOR1,
				    OSSL_PKEY_PARAM_RSA_FACTOR2, OSSL_PKEY_PARAM_RSA_EXPONENT1,
				    OSSL_PKEY_PARAM_RSA_EXPONENT2, OSSL_PKEY_PARAM_RSA_COEFFICIENT1,
				};
				const char *jnames[] = {"n", "e", "d", "p", "q", "dp", "dq", "qi"};
				int count = is_priv ? 8 : 2;
				for (int fi = 0; fi < count; fi++) {
					BIGNUM *bn = (fi == 0) ? n : (fi == 1) ? e : NULL;
					bool own = (fi >= 2);
					if (own && EVP_PKEY_get_bn_param(pkey, fnames[fi], &bn) != 1) bn = NULL;
					if (bn) {
						int bl = BN_num_bytes(bn);
						uint8_t *tmp = (uint8_t *)malloc(bl ? (size_t)bl : 1);
						if (tmp) {
							BN_bn2bin(bn, tmp);
							rw_buf_append_cstr(&jb, ",\"");
							rw_buf_append_cstr(&jb, jnames[fi]);
							rw_buf_append_cstr(&jb, "\":");
							buf_append_bytes_json_array(&jb, tmp, (size_t)bl);
							free(tmp);
						}
						if (own) BN_free(bn);
					}
				}
				rw_buf_push(&jb, '}');
				ok = true;
			}
			BN_free(n);
			BN_free(e);
		}
		EVP_PKEY_free(pkey);
		if (ok) {
			write_json_out((const char *)jb.data, jb.len, out_json, out_len);
		} else {
			rc = -1;
		}
		rw_buf_free(&jb);
	} else if (name_eq(name_ptr, name_len, "__rw_fetch_stream") && argc >= 2) {
		int64_t req_id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		char *url = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		char *method = argc >= 3 ? arg_to_str(ARG(2).ptr, ARG(2).len, NULL) : rw_strdup_c("GET");
		char *hdr_json = argc >= 4 ? arg_to_str(ARG(3).ptr, ARG(3).len, NULL) : NULL;
		uint8_t *body = NULL;
		size_t body_len = 0;
		if (argc >= 5 && ARG(4).len > 0 &&
		    !(ARG(4).len == 4 && memcmp(ARG(4).ptr, "null", 4) == 0) &&
		    !(ARG(4).len == 9 && memcmp(ARG(4).ptr, "undefined", 9) == 0)) {
			rw_buf b = {0};
			if (parse_json_b64_or_bytes_array(ARG(4).ptr, ARG(4).len, &b)) {
				body = b.data;
				body_len = b.len;
			} else {
				rw_buf_free(&b);
			}
		}
		bool ok = enqueue_stream_fetch(sess, req_id, url, method, hdr_json, body, body_len);
		write_json_cstr(ok ? "true" : "false", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_fetch_abort") && argc >= 1) {
		int64_t req_id = arg_to_i64(ARG(0).ptr, ARG(0).len, 0);
		abort_stream_fetch(sess, req_id);
		write_json_cstr("true", out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_zlib") && argc >= 3) {
		char *ds = arg_to_str(ARG(0).ptr, ARG(0).len, NULL);
		bool decompress = ds && (strcmp(ds, "true") == 0 || strcmp(ds, "1") == 0);
		free(ds);
		char *fmt = arg_to_str(ARG(1).ptr, ARG(1).len, NULL);
		int wbits = 15 + 16;
		if (fmt && strcmp(fmt, "deflate") == 0) wbits = 15;
		else if (fmt && strcmp(fmt, "deflate-raw") == 0) wbits = -15;
		free(fmt);
		rw_buf in = {0};
		if (!parse_json_bytes_array(ARG(2).ptr, ARG(2).len, &in)) {
			rw_buf_free(&in);
			rc = -1; goto done;
		}
		rc = run_zlib(decompress, wbits, in.data, in.len, out_json, out_len);
		rw_buf_free(&in);
	} else if (name_eq(name_ptr, name_len, "__rw_date_now_ms")) {
		rc = b_rw_date_now_ms(ud, ARG(0).ptr, ARG(0).len, ARG(1).ptr, ARG(1).len, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_now_ms")) {
		rc = b_rw_now_ms(ud, ARG(0).ptr, ARG(0).len, ARG(1).ptr, ARG(1).len, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_clear_timer")) {
		rc = b_rw_clear_timer(ud, ARG(0).ptr, ARG(0).len, ARG(1).ptr, ARG(1).len, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_read_file")) {
		rc = b_rw_read_file(ud, ARG(0).ptr, ARG(0).len, ARG(1).ptr, ARG(1).len, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_random_bytes")) {
		rc = b_rw_random_bytes(ud, ARG(0).ptr, ARG(0).len, ARG(1).ptr, ARG(1).len, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_cookie_get")) {
		rc = b_rw_cookie_get(ud, ARG(0).ptr, ARG(0).len, ARG(1).ptr, ARG(1).len, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_cookie_set")) {
		rc = b_rw_cookie_set(ud, ARG(0).ptr, ARG(0).len, ARG(1).ptr, ARG(1).len, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_crypto_digest")) {
		rc = b_rw_crypto_digest(ud, ARG(0).ptr, ARG(0).len, ARG(1).ptr, ARG(1).len, out_json, out_len);
	} else if (name_eq(name_ptr, name_len, "__rw_log")) {
		int32_t lvl = (int32_t)arg_to_i64(ARG(0).ptr, ARG(0).len, 1);
		size_t mlen = 0;
		char *msg = arg_to_str(ARG(1).ptr, ARG(1).len, &mlen);
		b_rw_log(ud, lvl, (const uint8_t *)(msg ? msg : ""), mlen);
		free(msg);
	} else if (name_eq(name_ptr, name_len, "__rw_send_binary")) {
		rw_buf bytes = {0};
		parse_json_bytes_array(ARG(0).ptr, ARG(0).len, &bytes);
		b_rw_send_binary(ud, bytes.data, bytes.len);
		char nbuf[32];
		snprintf(nbuf, sizeof(nbuf), "%zu", bytes.len);
		write_json_cstr(nbuf, out_json, out_len);
		rw_buf_free(&bytes);
	}

#undef ARG
done:
	free(args);
	return rc;
}

/* =========================================================================
 * 8 env::vdom_* host callbacks backed by per-session VDOM registry
 * ========================================================================= */

static vdom_node *vdom_find_node(rw_session *sess, int32_t id) {
	for (size_t i = 0; i < sess->node_count; i++) {
		if (sess->nodes[i].id == id) return &sess->nodes[i];
	}
	return NULL;
}

static vdom_node *vdom_get_or_create_node(rw_session *sess, int32_t id, const char *default_tag) {
	vdom_node *n = vdom_find_node(sess, id);
	if (n) return n;
	if (sess->node_count == sess->node_cap) {
		size_t ncap = sess->node_cap ? sess->node_cap * 2 : 32;
		vdom_node *nn = (vdom_node *)realloc(sess->nodes, ncap * sizeof(*nn));
		if (!nn) return NULL;
		sess->nodes = nn;
		sess->node_cap = ncap;
	}
	n = &sess->nodes[sess->node_count++];
	memset(n, 0, sizeof(*n));
	n->id = id;
	n->tag = rw_strdup_c(default_tag ? default_tag : "div");
	return n;
}

static void vdom_nodes_free(rw_session *sess) {
	for (size_t i = 0; i < sess->node_count; i++) {
		vdom_node *n = &sess->nodes[i];
		free(n->tag);
		free(n->text);
		for (size_t j = 0; j < n->attr_count; j++) {
			free(n->attrs[j].key);
			free(n->attrs[j].val);
		}
		free(n->attrs);
		free(n->children);
		for (size_t j = 0; j < n->listener_count; j++) {
			free(n->listeners[j].ev);
		}
		free(n->listeners);
	}
	free(sess->nodes);
	sess->nodes = NULL;
	sess->node_count = 0;
	sess->node_cap = 0;
}

static int32_t b_vdom_get_by_id(void *ud, const uint8_t *ptr, size_t len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess || !ptr) return 0;
	int32_t found = 0;
	pthread_mutex_lock(&sess->vdom_mu);
	for (size_t i = 0; i < sess->node_count && !found; i++) {
		vdom_node *n = &sess->nodes[i];
		for (size_t j = 0; j < n->attr_count; j++) {
			if (strcmp(n->attrs[j].key, "id") == 0 &&
			    n->attrs[j].val &&
			    strlen(n->attrs[j].val) == len &&
			    memcmp(n->attrs[j].val, ptr, len) == 0) {
				found = n->id;
				break;
			}
		}
	}
	pthread_mutex_unlock(&sess->vdom_mu);
	return found;
}

static int32_t b_vdom_create_el(void *ud, const uint8_t *ptr, size_t len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess) return 0;
	char *tag = (ptr && len > 0) ? rw_strdup_len((const char *)ptr, len) : rw_strdup_c("div");
	int32_t id = 0;
	pthread_mutex_lock(&sess->vdom_mu);
	id = sess->next_node_id++;
	vdom_get_or_create_node(sess, id, tag ? tag : "div");
	pthread_mutex_unlock(&sess->vdom_mu);
	sess_emit_vdom_mutation(sess, "createElement", id, tag ? tag : "div", tag ? strlen(tag) : 3, "", 0, 0);
	free(tag);
	return id;
}

static int32_t b_vdom_append_child(void *ud, int32_t parent_id, int32_t child_id) {
	rw_session *sess = (rw_session *)ud;
	if (!sess) return 0;
	pthread_mutex_lock(&sess->vdom_mu);
	vdom_node *p = vdom_get_or_create_node(sess, parent_id, "root");
	if (p) {
		if (p->child_count == p->child_cap) {
			size_t ncap = p->child_cap ? p->child_cap * 2 : 8;
			int32_t *nc = (int32_t *)realloc(p->children, ncap * sizeof(*nc));
			if (nc) { p->children = nc; p->child_cap = ncap; }
		}
		if (p->child_count < p->child_cap) p->children[p->child_count++] = child_id;
	}
	pthread_mutex_unlock(&sess->vdom_mu);
	sess_emit_vdom_mutation(sess, "appendChild", parent_id, "", 0, "", 0, child_id);
	return child_id;
}

static void b_vdom_set_text(void *ud, int32_t node_id, const uint8_t *ptr, size_t len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess) return;
	char *text = (ptr && len > 0) ? rw_strdup_len((const char *)ptr, len) : rw_strdup_c("");
	pthread_mutex_lock(&sess->vdom_mu);
	vdom_node *n = vdom_get_or_create_node(sess, node_id, "div");
	if (n) {
		free(n->text);
		n->text = text ? rw_strdup_len(text, len) : NULL;
	}
	pthread_mutex_unlock(&sess->vdom_mu);
	sess_emit_vdom_mutation(sess, "setText", node_id, text ? text : "", len, "", 0, 0);
	free(text);
}

static int32_t b_vdom_get_text(void *ud, int32_t node_id, uint8_t *out_ptr, size_t max_len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess || !out_ptr || max_len == 0) return 0;
	int32_t copied = 0;
	pthread_mutex_lock(&sess->vdom_mu);
	vdom_node *n = vdom_find_node(sess, node_id);
	if (n && n->text) {
		size_t tlen = strlen(n->text);
		size_t c = tlen < max_len ? tlen : max_len;
		if (c > 0) memcpy(out_ptr, n->text, c);
		copied = (int32_t)c;
	}
	pthread_mutex_unlock(&sess->vdom_mu);
	return copied;
}

static void b_vdom_set_attr(void *ud,
                            int32_t node_id,
                            const uint8_t *k_ptr, size_t k_len,
                            const uint8_t *v_ptr, size_t v_len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess || !k_ptr) return;
	char *key = rw_strdup_len((const char *)k_ptr, k_len);
	char *val = (v_ptr && v_len > 0) ? rw_strdup_len((const char *)v_ptr, v_len) : rw_strdup_c("");
	if (!key || !val) {
		free(key); free(val);
		return;
	}
	pthread_mutex_lock(&sess->vdom_mu);
	vdom_node *n = vdom_get_or_create_node(sess, node_id, "div");
	if (n) {
		bool updated = false;
		for (size_t i = 0; i < n->attr_count; i++) {
			if (strcmp(n->attrs[i].key, key) == 0) {
				free(n->attrs[i].val);
				n->attrs[i].val = rw_strdup_len(val, v_len);
				updated = true;
				break;
			}
		}
		if (!updated) {
			if (n->attr_count == n->attr_cap) {
				size_t ncap = n->attr_cap ? n->attr_cap * 2 : 8;
				vdom_kv *na = (vdom_kv *)realloc(n->attrs, ncap * sizeof(*na));
				if (na) { n->attrs = na; n->attr_cap = ncap; }
			}
			if (n->attr_count < n->attr_cap) {
				n->attrs[n->attr_count].key = rw_strdup_len(key, k_len);
				n->attrs[n->attr_count].val = rw_strdup_len(val, v_len);
				n->attr_count++;
			}
		}
	}
	pthread_mutex_unlock(&sess->vdom_mu);
	sess_emit_vdom_mutation(sess, "setAttr", node_id, key, k_len, val, v_len, 0);
	free(key);
	free(val);
}

static int32_t b_vdom_get_attr(void *ud,
                               int32_t node_id,
                               const uint8_t *k_ptr, size_t k_len,
                               uint8_t *out_ptr, size_t max_len) {
	rw_session *sess = (rw_session *)ud;
	if (!sess || !k_ptr || !out_ptr || max_len == 0) return 0;
	int32_t copied = 0;
	pthread_mutex_lock(&sess->vdom_mu);
	vdom_node *n = vdom_find_node(sess, node_id);
	if (n) {
		for (size_t i = 0; i < n->attr_count; i++) {
			if (strlen(n->attrs[i].key) == k_len && memcmp(n->attrs[i].key, k_ptr, k_len) == 0 && n->attrs[i].val) {
				size_t vlen = strlen(n->attrs[i].val);
				size_t c = vlen < max_len ? vlen : max_len;
				if (c > 0) memcpy(out_ptr, n->attrs[i].val, c);
				copied = (int32_t)c;
				break;
			}
		}
	}
	pthread_mutex_unlock(&sess->vdom_mu);
	return copied;
}

static void b_vdom_add_listener(void *ud,
                                int32_t node_id,
                                const uint8_t *ev_ptr, size_t ev_len,
                                int32_t cb_idx) {
	rw_session *sess = (rw_session *)ud;
	if (!sess || !ev_ptr) return;
	pthread_mutex_lock(&sess->vdom_mu);
	vdom_node *n = vdom_get_or_create_node(sess, node_id, "div");
	if (n) {
		if (n->listener_count == n->listener_cap) {
			size_t ncap = n->listener_cap ? n->listener_cap * 2 : 4;
			vdom_listener *nl = (vdom_listener *)realloc(n->listeners, ncap * sizeof(*nl));
			if (nl) { n->listeners = nl; n->listener_cap = ncap; }
		}
		if (n->listener_count < n->listener_cap) {
			n->listeners[n->listener_count].ev = rw_strdup_len((const char *)ev_ptr, ev_len);
			n->listeners[n->listener_count].cb_idx = cb_idx;
			n->listener_count++;
		}
	}
	pthread_mutex_unlock(&sess->vdom_mu);
}

static void render_send_trampoline(void *ud, const uint8_t *data, size_t len) {
	rw_session *sess = (rw_session *)ud;
	if (sess) sess_send_bytes(sess, data, len);
}

/* =========================================================================
 * Session event loop
 * ========================================================================= */

static void sess_run_task(rw_session *sess, rw_task *t) {
	if (t->kind == TASK_BINARY) {
		sess_apply_paint_init_caps(sess, t->bytes, t->bytes_len);
		Js2wasmSession *s = atomic_load(&sess->js_sess);
		if (s) {
			uint64_t body_id = js2wasm_session_stage_bytes(s, t->bytes, t->bytes_len);
			char arg[64];
			int n = snprintf(arg, sizeof(arg), "[%llu]", (unsigned long long)body_id);
			const char *fn_name = "__rw_on_binary";
			js2wasm_session_call_global_coro(
			    s,
			    (const uint8_t *)fn_name,
			    strlen(fn_name),
			    (const uint8_t *)arg,
			    n > 0 ? (size_t)n : 0);
		}
	} else if (t->kind == TASK_FETCH_DONE) {
		rw_buf args = {0};
		char prefix[64];
		snprintf(prefix, sizeof(prefix), "[%lld,{\"ok\":%s,\"status\":%ld,\"statusText\":",
		         (long long)t->req_id, t->fetch_rc == 0 ? "true" : "false", t->fetch_res.status);
		rw_buf_append_cstr(&args, prefix);
		const char *st = t->fetch_res.status_text ? t->fetch_res.status_text : "";
		buf_append_json_quote(&args, st, strlen(st));
		rw_buf_append_cstr(&args, ",\"url\":");
		const char *fu = t->fetch_res.final_url ? t->fetch_res.final_url : "";
		buf_append_json_quote(&args, fu, strlen(fu));
		rw_buf_append_cstr(&args, ",\"error\":");
		const char *fe = t->fetch_res.error ? t->fetch_res.error : "";
		buf_append_json_quote(&args, fe, strlen(fe));
		rw_buf_append_cstr(&args, ",\"headers\":[");
		for (size_t i = 0; i < t->fetch_res.header_count; i++) {
			if (i > 0) rw_buf_push(&args, ',');
			rw_buf_push(&args, '[');
			const char *hn = t->fetch_res.headers[i].name ? t->fetch_res.headers[i].name : "";
			const char *hv = t->fetch_res.headers[i].value ? t->fetch_res.headers[i].value : "";
			buf_append_json_quote(&args, hn, strlen(hn));
			rw_buf_push(&args, ',');
			buf_append_json_quote(&args, hv, strlen(hv));
			rw_buf_push(&args, ']');
		}
		uint64_t body_id = 0;
		if (t->fetch_rc == 0 && t->fetch_res.body && t->fetch_res.body_len > 0) {
			Js2wasmSession *s = atomic_load(&sess->js_sess);
			if (s) body_id = js2wasm_session_stage_bytes(s, t->fetch_res.body, t->fetch_res.body_len);
		}
		char suffix[64];
		snprintf(suffix, sizeof(suffix), "],\"bodyId\":%llu}]", (unsigned long long)body_id);
		rw_buf_append_cstr(&args, suffix);
		char fetch_url[160];
		snprintf(fetch_url, sizeof(fetch_url), "%s", fu);
		rw_fetch_result_free(&t->fetch_res);
		static const int64_t kFetchWatchdogTimeoutMs = 45000;
		int64_t start_ms = monotonic_ms();
		pthread_mutex_lock(&sess->coro_mu);
		if (!atomic_load(&sess->stop)) {
			Js2wasmSession *s_clr = atomic_load(&sess->js_sess);
			if (s_clr) js2wasm_session_clear_trap(s_clr);
		}
		atomic_fetch_add(&sess->active_timer_gen, 1);
		atomic_store(&sess->active_timer_id, -(int64_t)t->req_id);
		atomic_store(&sess->active_timer_start_ms, start_ms);
		atomic_store(&sess->watchdog_tripped, false);
		atomic_store(&sess->active_timer_deadline_ms, start_ms + kFetchWatchdogTimeoutMs);
		pthread_mutex_unlock(&sess->coro_mu);
		bool ok = sess_call_global(sess, "__rw_on_fetch_done", (const char *)args.data, args.len, "on_fetch_done");
		pthread_mutex_lock(&sess->coro_mu);
		atomic_store(&sess->active_timer_deadline_ms, 0);
		atomic_fetch_add(&sess->active_timer_gen, 1);
		bool watchdog_hit = atomic_exchange(&sess->watchdog_tripped, false);
		pthread_mutex_unlock(&sess->coro_mu);
		if (watchdog_hit || !ok) {
			char wmsg[256];
			snprintf(wmsg, sizeof(wmsg),
			         "[fetch-watchdog] fetch_done aborted watchdog=%d url=%s",
			         watchdog_hit ? 1 : 0, fetch_url);
			sess_log(sess, 3, wmsg);
			Js2wasmSession *s = atomic_load(&sess->js_sess);
			if (s) {
				if (body_id != 0) js2wasm_session_drop_staged_bytes(s, body_id);
				js2wasm_session_clear_trap(s);
				sess_drain_logs(sess);
			}
		}
		rw_buf_free(&args);
	} else if (t->kind == TASK_FETCH_STREAM_START) {
		rw_buf args = {0};
		char prefix[64];
		snprintf(prefix, sizeof(prefix), "[%lld,{\"status\":%ld,\"statusText\":",
		         (long long)t->req_id, t->fetch_res.status);
		rw_buf_append_cstr(&args, prefix);
		const char *st = t->fetch_res.status_text ? t->fetch_res.status_text : "";
		buf_append_json_quote(&args, st, strlen(st));
		rw_buf_append_cstr(&args, ",\"url\":");
		const char *fu = t->fetch_res.final_url ? t->fetch_res.final_url : "";
		buf_append_json_quote(&args, fu, strlen(fu));
		rw_buf_append_cstr(&args, ",\"headers\":[");
		for (size_t i = 0; i < t->fetch_res.header_count; i++) {
			if (i > 0) rw_buf_push(&args, ',');
			rw_buf_push(&args, '[');
			const char *hn = t->fetch_res.headers[i].name ? t->fetch_res.headers[i].name : "";
			const char *hv = t->fetch_res.headers[i].value ? t->fetch_res.headers[i].value : "";
			buf_append_json_quote(&args, hn, strlen(hn));
			rw_buf_push(&args, ',');
			buf_append_json_quote(&args, hv, strlen(hv));
			rw_buf_push(&args, ']');
		}
		rw_buf_append_cstr(&args, "]}]");
		rw_fetch_result_free(&t->fetch_res);
		sess_call_global(sess, "__rw_on_fetch_stream_start", (const char *)args.data, args.len, "on_fetch_stream_start");
		rw_buf_free(&args);
	} else if (t->kind == TASK_FETCH_STREAM_CHUNK) {
		Js2wasmSession *s = atomic_load(&sess->js_sess);
		if (s && t->bytes && t->bytes_len > 0) {
			uint64_t chunk_id = js2wasm_session_stage_bytes(s, t->bytes, t->bytes_len);
			char arg[64];
			int n = snprintf(arg, sizeof(arg), "[%lld,%llu]",
			                 (long long)t->req_id, (unsigned long long)chunk_id);
			if (n > 0) {
				if (!sess_call_global(sess, "__rw_on_fetch_stream_chunk", arg, (size_t)n, "on_fetch_stream_chunk")) {
					js2wasm_session_drop_staged_bytes(s, chunk_id);
				}
			}
		}
	} else if (t->kind == TASK_FETCH_STREAM_END) {
		rw_buf args = {0};
		char prefix[64];
		snprintf(prefix, sizeof(prefix), "[%lld,%d,", (long long)t->req_id, t->fetch_rc);
		rw_buf_append_cstr(&args, prefix);
		const char *err = t->payload_json ? t->payload_json : "";
		buf_append_json_quote(&args, err, strlen(err));
		rw_buf_push(&args, ']');
		sess_call_global(sess, "__rw_on_fetch_stream_end", (const char *)args.data, args.len, "on_fetch_stream_end");
		rw_buf_free(&args);
	} else if (t->kind == TASK_EVAL_CODE) {
		sess_eval_source(sess, t->code ? t->code : "", t->code ? strlen(t->code) : 0,
		                 t->filename ? t->filename : "eval.js");
	} else if (t->kind == TASK_WS_EVENT) {
		rw_buf args = {0};
		char prefix[64];
		snprintf(prefix, sizeof(prefix), "[%lld,", (long long)t->target_id);
		rw_buf_append_cstr(&args, prefix);
		const char *ev = t->ev_type ? t->ev_type : "";
		buf_append_json_quote(&args, ev, strlen(ev));
		char mid[32];
		snprintf(mid, sizeof(mid), ",%d,", t->close_code);
		rw_buf_append_cstr(&args, mid);
		if (t->is_binary) {
			buf_append_bytes_json_array(&args, t->bytes, t->bytes_len);
		} else {
			buf_append_json_quote(&args, (const char *)t->bytes, t->bytes_len);
		}
		rw_buf_append_cstr(&args, t->is_binary ? ",true]" : ",false]");
		sess_call_global(sess, "__rw_on_ws_event", (const char *)args.data, args.len, "on_ws_event");
		rw_buf_free(&args);
	} else if (t->kind == TASK_WORKER_EVENT) {
		rw_buf args = {0};
		char prefix[64];
		snprintf(prefix, sizeof(prefix), "[%lld,", (long long)t->target_id);
		rw_buf_append_cstr(&args, prefix);
		const char *ev = t->ev_type ? t->ev_type : "";
		const char *pj = t->payload_json ? t->payload_json : "";
		buf_append_json_quote(&args, ev, strlen(ev));
		rw_buf_push(&args, ',');
		buf_append_json_quote(&args, pj, strlen(pj));
		rw_buf_push(&args, ']');
		sess_call_global(sess, "__rw_on_worker_event", (const char *)args.data, args.len, "on_worker_event");
		rw_buf_free(&args);
	}
	Js2wasmSession *s = atomic_load(&sess->js_sess);
	if (s) sess_pump_coros(sess, s);
	sess_flush_render_if_dirty(sess);
}

static void sess_run_timer(rw_session *sess, int64_t id) {
	static const int64_t kTimerWatchdogTimeoutMs = 45000;
	int64_t start_ms = monotonic_ms();
	pthread_mutex_lock(&sess->coro_mu);
	if (!atomic_load(&sess->stop)) {
		Js2wasmSession *s_clr = atomic_load(&sess->js_sess);
		if (s_clr) js2wasm_session_clear_trap(s_clr);
	}
	atomic_fetch_add(&sess->active_timer_gen, 1);
	atomic_store(&sess->active_timer_id, id);
	atomic_store(&sess->active_timer_start_ms, start_ms);
	atomic_store(&sess->watchdog_tripped, false);
	atomic_store(&sess->active_timer_deadline_ms, start_ms + kTimerWatchdogTimeoutMs);
	pthread_mutex_unlock(&sess->coro_mu);

	char idbuf[32];
	int n = snprintf(idbuf, sizeof(idbuf), "%lld", (long long)id);
	bool ok = sess_call_global(sess, "__rw_on_timer", idbuf, n > 0 ? (size_t)n : 0, "on_timer");

	pthread_mutex_lock(&sess->coro_mu);
	atomic_store(&sess->active_timer_deadline_ms, 0);
	atomic_fetch_add(&sess->active_timer_gen, 1);
	bool watchdog_hit = atomic_exchange(&sess->watchdog_tripped, false);
	pthread_mutex_unlock(&sess->coro_mu);
	if (watchdog_hit || !ok) {
		sess_clear_timer(sess, id);
		char dmsg[128];
		snprintf(dmsg, sizeof(dmsg),
		         "[timer-disarm] clearing trapping timer id=%lld watchdog=%d",
		         (long long)id, watchdog_hit ? 1 : 0);
		sess_log(sess, 3, dmsg);
		Js2wasmSession *s = atomic_load(&sess->js_sess);
		if (s) {
			js2wasm_session_clear_trap(s);
			char info_js[320];
			const char *tag = watchdog_hit ? "[rw-watchdog] runaway timer info: "
			                               : "[timer-trap] trapping timer info: ";
			int in = snprintf(
			    info_js, sizeof(info_js),
			    "try{if(globalThis.__rw_disarm_timer)globalThis.__rw_disarm_timer(%lld);"
			    "if(globalThis.__rw_active_timer_info)"
			    "__rw_log(3,'%s'+String(globalThis.__rw_active_timer_info));"
			    "}catch(_){}",
			    (long long)id, tag);
			if (in > 0 && (size_t)in < sizeof(info_js)) {
				js2wasm_session_eval(s, (const uint8_t *)info_js, (size_t)in,
				                     (const uint8_t *)"__rw_watchdog_info.js",
				                     sizeof("__rw_watchdog_info.js") - 1);
				sess_drain_logs(sess);
			}
		}
	}
	Js2wasmSession *s = atomic_load(&sess->js_sess);
	if (s) sess_pump_coros(sess, s);
	sess_flush_render_if_dirty(sess);
}

static void *sess_run_loop(void *arg) {
	rw_session *sess = (rw_session *)arg;
	sess->start_ns = monotonic_ns();

	Js2wasmSession *local_js = js2wasm_session_create(b_rw_send_binary, b_rw_log, sess);
	const char *fps_env = getenv("STOMP_RENDER_FPS");
	if (fps_env && *fps_env) {
		int v = atoi(fps_env);
		if (v >= 1 && v <= 60) sess->render_target_fps = (uint32_t)v;
	}
	const char *br_env = getenv("STOMP_RENDER_BITRATE");
	if (br_env && *br_env) {
		int v = atoi(br_env);
		if (v >= 100000) sess->render_target_bitrate = (uint32_t)v;
	}
	const char *force_env = getenv("STOMP_RENDER_FORCE_ENABLE");
	rw_render_ctx *local_render = NULL;
	if (force_env && strcmp(force_env, "1") == 0) {
		atomic_store(&sess->paint_frames_enabled, true);
		local_render = rw_render_create(1280, 720, render_send_trampoline, sess);
		if (local_render) {
			rw_render_set_codec(local_render, RW_RENDER_CODEC_H264);
			rw_render_set_video_options(local_render, sess->render_target_fps, sess->render_target_bitrate);
		}
	}
	sess->webapi = rw_webapi_state_create();
	if (sess->webapi) rw_webapi_set_viewport(sess->webapi, 1280, 720, 1.0, sess->render_target_fps);
	sess->ws_mgr = rw_ws_manager_create(sess->store, on_ws_event_cb, sess);
	sess->worker_mgr = rw_worker_manager_create(sess->store, sess->native_dir, on_worker_event_cb, sess);
	sess->gl_mgr = rw_gl_mgr_create();

	pthread_mutex_lock(&sess->coro_mu);
	atomic_store(&sess->js_sess, local_js);
	atomic_store(&sess->render, local_render);
	pthread_mutex_unlock(&sess->coro_mu);

	watchdog_register(sess);
	if (!local_js) {
		watchdog_unregister(sess);
		sess_log(sess, 3, "failed to create js2wasm session");
		return NULL;
	}

	Js2wasmHostBindings bindings;
	memset(&bindings, 0, sizeof(bindings));
	bindings.user_data = sess;
	bindings.free_buf = rw_free_buf;
	bindings.rw_log = b_rw_log;
	bindings.rw_send_binary = b_rw_send_binary;
	bindings.rw_fetch_async = b_rw_fetch_async;
	bindings.rw_set_timer = b_rw_set_timer;
	bindings.rw_clear_timer = b_rw_clear_timer;
	bindings.rw_now_ms = b_rw_now_ms;
	bindings.rw_read_file = b_rw_read_file;
	bindings.rw_random_bytes = b_rw_random_bytes;
	bindings.rw_cookie_get = b_rw_cookie_get;
	bindings.rw_cookie_set = b_rw_cookie_set;
	bindings.rw_storage_get = b_rw_storage_get;
	bindings.rw_storage_set = b_rw_storage_set;
	bindings.rw_storage_remove = b_rw_storage_remove;
	bindings.rw_storage_clear = b_rw_storage_clear;
	bindings.rw_crypto_digest = b_rw_crypto_digest;
	bindings.rw_crypto_hmac = b_rw_crypto_hmac;
	bindings.rw_zlib = b_rw_zlib;
	bindings.vdom_get_by_id = b_vdom_get_by_id;
	bindings.vdom_create_el = b_vdom_create_el;
	bindings.vdom_append_child = b_vdom_append_child;
	bindings.vdom_set_text = b_vdom_set_text;
	bindings.vdom_get_text = b_vdom_get_text;
	bindings.vdom_set_attr = b_vdom_set_attr;
	bindings.vdom_get_attr = b_vdom_get_attr;
	bindings.vdom_add_listener = b_vdom_add_listener;

	js2wasm_session_set_bindings(local_js, &bindings);
	js2wasm_session_set_call_handler(local_js, b_rw_call_args);

	const char *boot_labels[4] = {
	    "rw_bootstrap.js",
	    "rw_polyfills.js",
	    "rw_gl_polyfill.js",
	    "vdomWorker.js",
	};
	for (int i = 0; i < 4 && !atomic_load(&sess->stop); i++) {
		if (i == 2) {
			js2wasm_session_eval(local_js,
			                     (const uint8_t *)kCryptoShim, strlen(kCryptoShim),
			                     (const uint8_t *)kCryptoShimUrl, strlen(kCryptoShimUrl));
			if (sess->gl_mgr) {
				js2wasm_session_eval(local_js,
				                     (const uint8_t *)kGlShim, strlen(kGlShim),
				                     (const uint8_t *)kGlShimUrl, strlen(kGlShimUrl));
			}
		}
		char *p = path_join(i == 3 ? sess->dist_dir : sess->native_dir, boot_labels[i]);
		if (p) {
			sess_eval_file(sess, p, boot_labels[i]);
			free(p);
		}
	}
	sess_flush_render_if_dirty(sess);

	while (!atomic_load(&sess->stop)) {
		rw_task *task = NULL;
		size_t tasks_ran = 0;
		int64_t *due_timers = NULL;
		size_t due_count = 0, due_cap = 0;

		pthread_mutex_lock(&sess->mu);
		while (!atomic_load(&sess->stop) && !sess->qhead) {
			int64_t now = monotonic_ms();
			int64_t next_due = -1;
			for (size_t i = 0; i < sess->timer_count; i++) {
				if (sess->timers[i].due_ms <= now) {
					next_due = now;
					break;
				}
				if (next_due < 0 || sess->timers[i].due_ms < next_due) next_due = sess->timers[i].due_ms;
			}
			int64_t render_due = sess_next_render_due_ms(sess, now);
			if (render_due >= 0 && (next_due < 0 || render_due < next_due)) next_due = render_due;
			if (sess->webapi) {
				int64_t raf_due = rw_webapi_raf_next_due_ms(sess->webapi, now);
				if (raf_due >= 0 && (next_due < 0 || raf_due < next_due)) next_due = raf_due;
				int64_t ric_due = rw_webapi_ric_next_timeout_ms(sess->webapi, now);
				if (ric_due >= 0 && (next_due < 0 || ric_due < next_due)) next_due = ric_due;
			}
			Js2wasmSession *s = atomic_load(&sess->js_sess);
			if (s) {
				int64_t coro_wait = js2wasm_session_next_coro_wait_ms(s);
				if (coro_wait >= 0) {
					int64_t coro_due = now + coro_wait;
					if (next_due < 0 || coro_due < next_due) next_due = coro_due;
				}
			}
			if (next_due == now) break;
			if (next_due < 0) {
				pthread_cond_wait(&sess->cv, &sess->mu);
			} else {
				int64_t wait_ms = next_due - now;
				if (wait_ms > 100) wait_ms = 100;
				struct timespec ts;
				clock_gettime(CLOCK_REALTIME, &ts);
				ts.tv_sec += wait_ms / 1000;
				ts.tv_nsec += (wait_ms % 1000) * 1000000L;
				if (ts.tv_nsec >= 1000000000L) {
					ts.tv_sec += 1;
					ts.tv_nsec -= 1000000000L;
				}
				pthread_cond_timedwait(&sess->cv, &sess->mu, &ts);
			}
		}
		if (atomic_load(&sess->stop)) {
			pthread_mutex_unlock(&sess->mu);
			break;
		}
		if (sess->qhead) {
			task = sess->qhead;
			sess->qhead = task->next;
			if (!sess->qhead) sess->qtail = NULL;
			task->next = NULL;
		}
		pthread_mutex_unlock(&sess->mu);

		/* Drain ready queued tasks (especially completed TASK_FETCH_DONE
		 * responses) before collecting overdue due_timers so a long JS turn
		 * does not starve network completions behind timeout timers, while
		 * bounding both task count and wall-clock time per tick so overdue
		 * timers (such as the 350ms RENDER_GATE timeout) are never starved. */
		static const size_t kMaxTasksPerTick = 64;
		static const int64_t kMaxTaskBatchMs = 50;
		int64_t batch_start_ms = monotonic_ms();
		while (task && !atomic_load(&sess->stop)) {
			sess_run_task(sess, task);
			task_free(task);
			task = NULL;
			tasks_ran++;
			if (tasks_ran >= kMaxTasksPerTick) break;
			int64_t now_batch = monotonic_ms();
			if (now_batch - batch_start_ms >= kMaxTaskBatchMs) break;
			int has_overdue_timer = 0;
			pthread_mutex_lock(&sess->mu);
			for (size_t i = 0; i < sess->timer_count; i++) {
				if (sess->timers[i].due_ms <= now_batch) {
					has_overdue_timer = 1;
					break;
				}
			}
			if (!has_overdue_timer && sess->qhead) {
				task = sess->qhead;
				sess->qhead = task->next;
				if (!sess->qhead) sess->qtail = NULL;
				task->next = NULL;
			}
			pthread_mutex_unlock(&sess->mu);
			if (has_overdue_timer) break;
		}
		task_free(task);

		if (!atomic_load(&sess->stop)) {
			pthread_mutex_lock(&sess->mu);
			if (!atomic_load(&sess->stop) && sess->timer_count > 0) {
				int64_t now = monotonic_ms();
				for (size_t i = 0; i < sess->timer_count;) {
					if (sess->timers[i].due_ms <= now) {
						if (due_count == due_cap) {
							size_t ncap = due_cap ? due_cap * 2 : 8;
							int64_t *nd = (int64_t *)realloc(due_timers, ncap * sizeof(*nd));
							if (nd) { due_timers = nd; due_cap = ncap; }
						}
						if (due_count < due_cap) due_timers[due_count++] = sess->timers[i].id;
						if (sess->timers[i].repeat) {
							sess->timers[i].due_ms = now + sess->timers[i].interval_ms;
							i++;
						} else {
							sess->timers[i] = sess->timers[--sess->timer_count];
						}
					} else {
						i++;
					}
				}
			}
			pthread_mutex_unlock(&sess->mu);
		}

		for (size_t i = 0; i < due_count && !atomic_load(&sess->stop); i++) {
			sess_run_timer(sess, due_timers[i]);
		}
		free(due_timers);

		if (sess->webapi && !atomic_load(&sess->stop)) {
			int64_t now = monotonic_ms();
			int64_t raf_ids[64];
			size_t n_raf = rw_webapi_raf_drain_due(sess->webapi, now, raf_ids, 64);
			if (n_raf > 0) {
				double rel_ms = monotonic_ms_f(sess->start_ns);
				rw_buf rb = {0};
				char tbuf[64];
				snprintf(tbuf, sizeof(tbuf), "[%.3f,[", rel_ms);
				rw_buf_append_cstr(&rb, tbuf);
				for (size_t i = 0; i < n_raf; i++) {
					if (i > 0) rw_buf_push(&rb, ',');
					char nbuf[32];
					snprintf(nbuf, sizeof(nbuf), "%lld", (long long)raf_ids[i]);
					rw_buf_append_cstr(&rb, nbuf);
				}
				rw_buf_append_cstr(&rb, "]]");
				sess_call_global(sess, "__rw_on_raf", (const char *)rb.data, rb.len, "on_raf");
				rw_buf_free(&rb);
			} else if (tasks_ran == 0 && due_count == 0) {
				int64_t ric_id = 0;
				int did_timeout = 0;
				if (rw_webapi_ric_take_idle(sess->webapi, now, &ric_id, &did_timeout) == 1) {
					char rbuf[64];
					int rn = snprintf(rbuf, sizeof(rbuf), "[%lld,%s,16]",
					                  (long long)ric_id, did_timeout ? "true" : "false");
					if (rn > 0) sess_call_global(sess, "__rw_on_ric", rbuf, (size_t)rn, "on_ric");
				}
			}
		}
		Js2wasmSession *s = atomic_load(&sess->js_sess);
		if (s && !atomic_load(&sess->stop)) sess_pump_coros(sess, s);
		if (s && js2wasm_session_is_oom_poisoned(s)) {
			/* Dead OOM-poisoned sessions cannot run further JS; exit loop so
			 * js2wasm_session_destroy and malloc_trim reclaim backing memory immediately. */
			sess_log(sess, 3, "[rw-mem] session OOM-poisoned; exiting run loop");
			atomic_store(&sess->stop, true);
			break;
		}
		if (!atomic_load(&sess->stop)) sess_flush_render_if_dirty(sess);
	}

	if (sess->gl_mgr) { rw_gl_mgr_destroy(sess->gl_mgr); sess->gl_mgr = NULL; }
	if (sess->ws_mgr) { rw_ws_manager_destroy(sess->ws_mgr); sess->ws_mgr = NULL; }
	if (sess->worker_mgr) { rw_worker_manager_destroy(sess->worker_mgr); sess->worker_mgr = NULL; }
	if (sess->webapi) { rw_webapi_state_destroy(sess->webapi); sess->webapi = NULL; }

	watchdog_unregister(sess);
	pthread_mutex_lock(&sess->coro_mu);
	rw_render_ctx *rc = atomic_exchange(&sess->render, NULL);
	Js2wasmSession *js = atomic_exchange(&sess->js_sess, NULL);
	pthread_mutex_unlock(&sess->coro_mu);
	if (rc) rw_render_destroy(rc);
	if (js) js2wasm_session_destroy(js);
	malloc_trim(0);

	pthread_mutex_lock(&sess->mu);
	rw_task *cur = sess->qhead;
	sess->qhead = NULL;
	sess->qtail = NULL;
	pthread_mutex_unlock(&sess->mu);
	while (cur) {
		rw_task *nx = cur->next;
		task_free(cur);
		cur = nx;
	}
	return NULL;
}

/* =========================================================================
 * Module cache prewarm & public rw_session.h API
 * ========================================================================= */

static pthread_mutex_t g_warm_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_t g_warm_thread;
static bool g_warm_thread_valid = false;
static _Atomic bool g_warm_started = false;
static _Atomic(Js2wasmSession *) g_warm_sess = NULL;

static void *run_cache_prewarm(void *arg) {
	(void)arg;
	int64_t t0 = monotonic_ms();
	char *native_dir = resolve_native_dir();
	char *dist_dir = resolve_dist_dir(native_dir);
	Js2wasmSession *s = js2wasm_session_create(NULL, NULL, NULL);
	if (!s) {
		free(native_dir);
		free(dist_dir);
		return NULL;
	}
	atomic_store(&g_warm_sess, s);
	rw_gl_mgr *probe_gl = rw_gl_mgr_create();
	bool has_gl = (probe_gl != NULL);
	if (probe_gl) rw_gl_mgr_destroy(probe_gl);

	const char *labels[4] = {
	    "rw_bootstrap.js",
	    "rw_polyfills.js",
	    "rw_gl_polyfill.js",
	    "vdomWorker.js",
	};
	int warmed = 0;
	for (int i = 0; i < 4; i++) {
		if (i == 2) {
			js2wasm_session_eval(s,
			                     (const uint8_t *)kCryptoShim, strlen(kCryptoShim),
			                     (const uint8_t *)kCryptoShimUrl, strlen(kCryptoShimUrl));
			if (has_gl) {
				js2wasm_session_eval(s,
				                     (const uint8_t *)kGlShim, strlen(kGlShim),
				                     (const uint8_t *)kGlShimUrl, strlen(kGlShimUrl));
			}
		}
		char *p = path_join(i == 3 ? dist_dir : native_dir, labels[i]);
		if (!p) continue;
		rw_cached_file *cf = read_file_bytes_cached(p);
		free(p);
		if (!cf) continue;
		int64_t bt0 = monotonic_ms();
		int32_t rc = js2wasm_session_eval(s, cf->bytes, cf->len,
		                                  (const uint8_t *)labels[i], strlen(labels[i]));
		int64_t bms = monotonic_ms() - bt0;
		rw_cached_file_unref(cf);
		if (rc == 0) {
			warmed++;
			fprintf(stderr, "[rw-server] module cache warm: %d/4 %s (%lld ms)\n",
			        warmed, labels[i], (long long)bms);
			fflush(stderr);
		} else {
			uint8_t *eptr = NULL;
			size_t elen = 0;
			js2wasm_session_take_error(s, &eptr, &elen);
			fprintf(stderr, "[rw-server] module cache warm FAILED: %s rc=%d (%lld ms): %.*s\n",
			        labels[i], rc, (long long)bms,
			        (int)(elen < 512 ? elen : 512), eptr ? (const char *)eptr : "");
			if (eptr && elen > 0) js2wasm_session_free(eptr, elen);
			fflush(stderr);
			break;
		}
	}
	atomic_store(&g_warm_sess, NULL);
	js2wasm_session_destroy(s);
	free(native_dir);
	free(dist_dir);
	size_t rss_before = rw_fetch_get_rss_mb();
	malloc_trim(0);
	size_t rss_after = rw_fetch_get_rss_mb();
	int64_t elapsed = monotonic_ms() - t0;
	fprintf(stderr,
	        "[rw-server] module cache warm: %d/4 bundles, %lld ms (rss %zu MB -> %zu MB after malloc_trim)\n",
	        warmed, (long long)elapsed, rss_before, rss_after);
	fflush(stderr);
	return NULL;
}

static int rw_native_compartment_lower(const char *src,
                                       size_t src_len,
                                       const char *url,
                                       char **out_js,
                                       size_t *out_len) {
	(void)url;
	if (!out_js || !out_len) return -1;
	*out_js = NULL;
	*out_len = 0;
	if (!src && src_len > 0) return -1;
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

static int g_rw_init_refs = 0; /* guarded by g_warm_mu */

int rw_init(void) {
	rw_webapi_set_compartment_lowerer(rw_native_compartment_lower);
	pthread_mutex_lock(&g_warm_mu);
	g_rw_init_refs++;
	pthread_mutex_unlock(&g_warm_mu);
	bool expected = false;
	if (atomic_compare_exchange_strong(&g_warm_started, &expected, true)) {
		const char *skip = getenv("STOMP_RW_NO_PREWARM");
		if (!skip || strcmp(skip, "1") != 0) {
			pthread_mutex_lock(&g_warm_mu);
			if (pthread_create(&g_warm_thread, NULL, run_cache_prewarm, NULL) == 0) {
				g_warm_thread_valid = true;
			}
			pthread_mutex_unlock(&g_warm_mu);
		}
	}
	return 0;
}

void rw_shutdown(void) {
	/* Only the last module instance tears the shared warm session and
	 * watchdog down: on SIGHUP the new instance inits before the old one is
	 * destroyed. */
	pthread_mutex_lock(&g_warm_mu);
	if (g_rw_init_refs > 0) g_rw_init_refs--;
	int last = g_rw_init_refs == 0;
	pthread_mutex_unlock(&g_warm_mu);
	if (!last) return;
	Js2wasmSession *ws = atomic_load(&g_warm_sess);
	if (ws) js2wasm_session_terminate(ws);
	watchdog_shutdown();
	pthread_t th;
	bool join = false;
	pthread_mutex_lock(&g_warm_mu);
	if (g_warm_thread_valid) {
		th = g_warm_thread;
		g_warm_thread_valid = false;
		join = true;
	}
	pthread_mutex_unlock(&g_warm_mu);
	if (join) pthread_join(th, NULL);
}

static void rw_session_release(rw_session *sess) {
	if (!sess) return;
	if (atomic_fetch_sub_explicit(&sess->refcount, 1, memory_order_acq_rel) != 1) return;

	rw_task *t = sess->qhead;
	sess->qhead = NULL;
	sess->qtail = NULL;
	while (t) {
		rw_task *nx = t->next;
		task_free(t);
		t = nx;
	}

	vdom_nodes_free(sess);
	free(sess->timers);
	free(sess->native_dir);
	free(sess->dist_dir);

	pthread_mutex_destroy(&sess->cb_mu);
	pthread_mutex_destroy(&sess->mu);
	pthread_cond_destroy(&sess->cv);
	pthread_mutex_destroy(&sess->fetch_mu);
	pthread_mutex_destroy(&sess->vdom_mu);
	pthread_mutex_destroy(&sess->coro_mu);
	free(sess);
}

rw_session *rw_session_create(rw_session_store *store,
                              rw_send_fn send_fn,
                              rw_log_fn log_fn,
                              void *user_data) {
	rw_session *sess = (rw_session *)calloc(1, sizeof(*sess));
	if (!sess) return NULL;
	sess->store = store;
	sess->send_fn = send_fn;
	sess->log_fn = log_fn;
	sess->user_data = user_data;
	sess->next_node_id = 1;
	sess->render_target_fps = 30;
	sess->render_target_bitrate = 2000000;
	atomic_init(&sess->wire_seq, 1);
	atomic_init(&sess->refcount, 1);
	sess->native_dir = resolve_native_dir();
	sess->dist_dir = resolve_dist_dir(sess->native_dir);

	pthread_mutex_init(&sess->cb_mu, NULL);
	pthread_mutex_init(&sess->mu, NULL);
	pthread_cond_init(&sess->cv, NULL);
	pthread_mutex_init(&sess->fetch_mu, NULL);
	pthread_mutex_init(&sess->vdom_mu, NULL);
	pthread_mutex_init(&sess->coro_mu, NULL);

	if (pthread_create(&sess->thread, NULL, sess_run_loop, sess) != 0) {
		rw_session_destroy(sess);
		return NULL;
	}
	return sess;
}

/* Thread-safe: stops a running session without destroying it. The owner
 * still calls rw_session_destroy afterwards. */
void rw_session_abort(rw_session *sess) {
	if (!sess) return;
	atomic_store(&sess->stop, true);
	pthread_mutex_lock(&sess->fetch_mu);
	for (active_stream *cur = sess->streams; cur; cur = cur->next) {
		cur->abort_flag = 1;
	}
	pthread_mutex_unlock(&sess->fetch_mu);
	pthread_mutex_lock(&sess->coro_mu);
	Js2wasmSession *js = atomic_load(&sess->js_sess);
	if (js) js2wasm_session_terminate(js);
	pthread_mutex_unlock(&sess->coro_mu);
	pthread_mutex_lock(&sess->mu);
	pthread_cond_broadcast(&sess->cv);
	pthread_mutex_unlock(&sess->mu);
}

void rw_session_destroy(rw_session *sess) {
	if (!sess) return;
	pthread_mutex_lock(&sess->cb_mu);
	sess->send_fn = NULL;
	sess->log_fn = NULL;
	sess->user_data = NULL;
	pthread_mutex_unlock(&sess->cb_mu);

	atomic_store(&sess->stop, true);
	watchdog_unregister(sess);

	pthread_mutex_lock(&sess->fetch_mu);
	for (active_stream *cur = sess->streams; cur; cur = cur->next) {
		cur->abort_flag = 1;
	}
	pending_fetch *pf = sess->pf_head;
	sess->pf_head = NULL;
	sess->pf_tail = NULL;
	sess->pf_count = 0;
	pthread_mutex_unlock(&sess->fetch_mu);
	while (pf) {
		pending_fetch *nx = pf->next;
		pending_fetch_free(pf);
		pf = nx;
	}

	pthread_mutex_lock(&sess->coro_mu);
	Js2wasmSession *js = atomic_load(&sess->js_sess);
	if (js) js2wasm_session_terminate(js);
	pthread_mutex_unlock(&sess->coro_mu);

	pthread_mutex_lock(&sess->mu);
	pthread_cond_broadcast(&sess->cv);
	pthread_mutex_unlock(&sess->mu);

	if (sess->thread) pthread_join(sess->thread, NULL);

	for (int i = 0; i < 50 && atomic_load(&sess->inflight_fetches) > 0; i++) {
		struct timespec ts = {0, 20000000L};
		nanosleep(&ts, NULL);
	}

	rw_session_release(sess);
}

void rw_session_set_callbacks(rw_session *sess,
                              rw_send_fn send_fn,
                              rw_log_fn log_fn,
                              void *user_data) {
	if (!sess) return;
	pthread_mutex_lock(&sess->cb_mu);
	sess->send_fn = send_fn;
	sess->log_fn = log_fn;
	sess->user_data = user_data;
	pthread_mutex_unlock(&sess->cb_mu);
}

int rw_eval_script(rw_session *sess,
                   const char *code,
                   const char *filename,
                   char *err_buf,
                   size_t err_buf_len) {
	if (!sess || !code) return -1;
	if (err_buf && err_buf_len > 0) err_buf[0] = '\0';
	rw_task *t = (rw_task *)calloc(1, sizeof(*t));
	if (!t) return -1;
	t->kind = TASK_EVAL_CODE;
	t->code = rw_strdup_c(code);
	t->filename = rw_strdup_c(filename ? filename : "eval.js");
	sess_enqueue(sess, t);
	return 0;
}

int rw_dispatch_binary(rw_session *sess,
                       const uint8_t *data,
                       size_t len,
                       int *handled) {
	if (!sess) {
		if (handled) *handled = 0;
		return -1;
	}
	if (!atomic_load(&sess->has_binary_handler)) {
		char msg[128];
		snprintf(msg, sizeof(msg), "queued pre-ready binary frame (%zuB)", len);
		sess_log(sess, 1, msg);
	}
	if (handled) *handled = 1;
	rw_task *t = (rw_task *)calloc(1, sizeof(*t));
	if (!t) return -1;
	t->kind = TASK_BINARY;
	if (len > 0 && data) {
		t->bytes = (uint8_t *)malloc(len);
		if (!t->bytes) {
			free(t);
			return -1;
		}
		memcpy(t->bytes, data, len);
		t->bytes_len = len;
	}
	sess_enqueue(sess, t);
	return 0;
}
