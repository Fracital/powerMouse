#include "rw_webapi.h"
#include "sr_style.h"

#include <curl/curl.h>
#include <errno.h>
#include <fcntl.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/random.h>
#include <time.h>
#include <unistd.h>

/* Child Js2wasmSession FFI (linked from libjs2wasm_runner.a). */
typedef struct Js2wasmSession Js2wasmSession;
typedef void (*rw_j2w_send_cb)(void *user_data, const uint8_t *ptr, size_t len);
typedef void (*rw_j2w_log_cb)(void *user_data, int32_t level, const uint8_t *ptr, size_t len);
typedef int32_t (*rw_j2w_call_args_fn)(void *user_data,
                                       const uint8_t *name_ptr,
                                       size_t name_len,
                                       const uint8_t *args_json,
                                       size_t args_len,
                                       uint8_t **out_json,
                                       size_t *out_len);

extern Js2wasmSession *js2wasm_session_create(rw_j2w_send_cb send_cb,
                                              rw_j2w_log_cb log_cb,
                                              void *user_data);
extern int32_t js2wasm_session_set_call_handler(Js2wasmSession *sess,
                                                rw_j2w_call_args_fn handler);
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
extern int32_t js2wasm_session_drain_promises(Js2wasmSession *sess);
extern void js2wasm_session_terminate(Js2wasmSession *sess);
extern void js2wasm_session_destroy(Js2wasmSession *sess);
extern int32_t js2wasm_session_take_error(Js2wasmSession *sess,
                                          uint8_t **out_ptr,
                                          size_t *out_len);
extern void js2wasm_session_free(uint8_t *ptr, size_t len);

static char *wa_strdup(const char *s) {
	if (!s) return NULL;
	size_t n = strlen(s);
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	memcpy(p, s, n + 1);
	return p;
}

static char *wa_read_file(const char *path, size_t *out_len) {
	if (!path) return NULL;
	FILE *f = fopen(path, "rb");
	if (!f) return NULL;
	if (fseek(f, 0, SEEK_END) != 0) {
		fclose(f);
		return NULL;
	}
	long sz = ftell(f);
	if (sz < 0 || sz > 16 * 1024 * 1024) {
		fclose(f);
		return NULL;
	}
	fseek(f, 0, SEEK_SET);
	char *buf = (char *)malloc((size_t)sz + 1);
	if (!buf) {
		fclose(f);
		return NULL;
	}
	size_t rd = sz > 0 ? fread(buf, 1, (size_t)sz, f) : 0;
	buf[rd] = '\0';
	fclose(f);
	if (out_len) *out_len = rd;
	return buf;
}

/* =========================================================================
 * 1. Real WebSocket client over libcurl (ws:// and wss://)
 * ========================================================================= */

typedef struct rw_ws_conn_entry {
	int64_t id;
	char *url;
	char *protocols;
	char *origin;
	char *user_agent;
	CURL *curl;
	pthread_t thread;
	pthread_mutex_t send_mu;
	_Atomic int closing;
	_Atomic int closed;
	struct rw_ws_manager *mgr;
	struct rw_ws_conn_entry *next;
} rw_ws_conn_entry;

struct rw_ws_manager {
	rw_session_store *store;
	rw_ws_event_cb cb;
	void *user_data;
	pthread_mutex_t mu;
	rw_ws_conn_entry *list;
	_Atomic uint64_t open_count;
	_Atomic uint64_t send_count;
	_Atomic uint64_t close_count;
};

rw_ws_manager *rw_ws_manager_create(rw_session_store *store,
                                    rw_ws_event_cb cb,
                                    void *user_data) {
	rw_ws_manager *m = (rw_ws_manager *)calloc(1, sizeof(*m));
	if (!m) return NULL;
	m->store = store;
	m->cb = cb;
	m->user_data = user_data;
	pthread_mutex_init(&m->mu, NULL);
	return m;
}

static void ws_entry_detach_and_free(rw_ws_conn_entry *e) {
	if (!e) return;
	if (e->curl) {
		curl_easy_cleanup(e->curl);
		e->curl = NULL;
	}
	free(e->url);
	free(e->protocols);
	free(e->origin);
	free(e->user_agent);
	pthread_mutex_destroy(&e->send_mu);
	free(e);
}

void rw_ws_manager_destroy(rw_ws_manager *mgr) {
	if (!mgr) return;
	pthread_mutex_lock(&mgr->mu);
	rw_ws_conn_entry *cur = mgr->list;
	mgr->list = NULL;
	pthread_mutex_unlock(&mgr->mu);

	while (cur) {
		rw_ws_conn_entry *next = cur->next;
		atomic_store(&cur->closing, 1);
		pthread_join(cur->thread, NULL);
		ws_entry_detach_and_free(cur);
		cur = next;
	}
	pthread_mutex_destroy(&mgr->mu);
	free(mgr);
}

static char *ws_derive_origin(const char *url) {
	if (!url) return NULL;
	const char *scheme = NULL;
	const char *rest = NULL;
	if (strncasecmp(url, "wss://", 6) == 0) {
		scheme = "https://";
		rest = url + 6;
	} else if (strncasecmp(url, "ws://", 5) == 0) {
		scheme = "http://";
		rest = url + 5;
	} else {
		return NULL;
	}
	const char *end = rest;
	while (*end && *end != '/' && *end != '?' && *end != '#') end++;
	size_t auth_len = (size_t)(end - rest);
	if (auth_len == 0) return NULL;
	size_t slen = strlen(scheme);
	char *out = (char *)malloc(slen + auth_len + 1);
	if (!out) return NULL;
	memcpy(out, scheme, slen);
	memcpy(out + slen, rest, auth_len);
	out[slen + auth_len] = '\0';
	return out;
}

static void *ws_reader_thread(void *arg) {
	rw_ws_conn_entry *e = (rw_ws_conn_entry *)arg;
	rw_ws_manager *mgr = e->mgr;

	CURL *curl = curl_easy_init();
	if (!curl) {
		if (mgr->cb) {
			const char *err = "curl_easy_init failed";
			mgr->cb(mgr->user_data, e->id, "error", 1006,
			        (const uint8_t *)err, strlen(err), 0);
			mgr->cb(mgr->user_data, e->id, "close", 1006, NULL, 0, 0);
		}
		atomic_store(&e->closed, 1);
		return NULL;
	}

	curl_easy_setopt(curl, CURLOPT_URL, e->url);
	curl_easy_setopt(curl, CURLOPT_CONNECT_ONLY, 2L); /* WebSocket mode */
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 15L);

	const char *proxy_url = getenv("STOMP_REMOTE_PROXY");
	if (proxy_url && *proxy_url) {
		curl_easy_setopt(curl, CURLOPT_PROXY, proxy_url);
	}

	struct curl_slist *hdrs = NULL;
	static const char *kDefaultWsUa =
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
		"(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
	const char *ua = (e->user_agent && *e->user_agent) ? e->user_agent : kDefaultWsUa;
	{
		size_t ulen = strlen("User-Agent: ") + strlen(ua) + 1;
		char *line = (char *)malloc(ulen);
		if (line) {
			snprintf(line, ulen, "User-Agent: %s", ua);
			hdrs = curl_slist_append(hdrs, line);
			free(line);
		}
	}
	char *derived_origin = NULL;
	const char *origin = (e->origin && *e->origin) ? e->origin : NULL;
	if (!origin) {
		derived_origin = ws_derive_origin(e->url);
		origin = derived_origin;
	}
	if (origin && *origin) {
		size_t olen = strlen("Origin: ") + strlen(origin) + 1;
		char *line = (char *)malloc(olen);
		if (line) {
			snprintf(line, olen, "Origin: %s", origin);
			hdrs = curl_slist_append(hdrs, line);
			free(line);
		}
	}
	free(derived_origin);
	if (e->protocols && *e->protocols) {
		size_t plen = strlen("Sec-WebSocket-Protocol: ") + strlen(e->protocols) + 1;
		char *line = (char *)malloc(plen);
		if (line) {
			snprintf(line, plen, "Sec-WebSocket-Protocol: %s", e->protocols);
			hdrs = curl_slist_append(hdrs, line);
			free(line);
		}
	}
	if (mgr->store) {
		char *cookie = rw_session_store_build_cookie_header(mgr->store, e->url, NULL);
		if (cookie && *cookie) {
			size_t clen = strlen("Cookie: ") + strlen(cookie) + 1;
			char *line = (char *)malloc(clen);
			if (line) {
				snprintf(line, clen, "Cookie: %s", cookie);
				hdrs = curl_slist_append(hdrs, line);
				free(line);
			}
		}
		free(cookie);
	}
	if (hdrs) {
		curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
	}

	CURLcode rc = curl_easy_perform(curl);
	if (hdrs) {
		curl_easy_setopt(curl, CURLOPT_HTTPHEADER, NULL);
		curl_slist_free_all(hdrs);
	}
	if (rc != CURLE_OK) {
		const char *err = curl_easy_strerror(rc);
		fprintf(stderr, "[rw-webapi] ws_open_err id=%lld url=%s err=%s\n",
		        (long long)e->id, e->url, err);
		if (mgr->cb) {
			mgr->cb(mgr->user_data, e->id, "error", 1006,
			        (const uint8_t *)err, strlen(err), 0);
			mgr->cb(mgr->user_data, e->id, "close", 1006, NULL, 0, 0);
		}
		curl_easy_cleanup(curl);
		atomic_store(&e->closed, 1);
		return NULL;
	}

	pthread_mutex_lock(&e->send_mu);
	e->curl = curl;
	pthread_mutex_unlock(&e->send_mu);

	if (mgr->cb) {
		mgr->cb(mgr->user_data, e->id, "open", 0, NULL, 0, 0);
	}

	curl_socket_t sockfd = CURL_SOCKET_BAD;
	curl_easy_getinfo(curl, CURLINFO_ACTIVESOCKET, &sockfd);

	uint8_t *msg_buf = NULL;
	size_t msg_len = 0;
	size_t msg_cap = 0;
	int msg_is_bin = 0;
	int close_code = 1000;
	uint8_t tmp[16384];

	while (!atomic_load(&e->closing)) {
		if (sockfd != CURL_SOCKET_BAD) {
			struct pollfd pfd;
			pfd.fd = sockfd;
			pfd.events = POLLIN;
			pfd.revents = 0;
			int pr = poll(&pfd, 1, 50);
			if (pr == 0) continue;
			if (pr < 0 && errno == EINTR) continue;
		} else {
			struct timespec ts = {0, 20000000L};
			nanosleep(&ts, NULL);
		}

		size_t rlen = 0;
		const struct curl_ws_frame *meta = NULL;
		pthread_mutex_lock(&e->send_mu);
		rc = curl_ws_recv(curl, tmp, sizeof(tmp), &rlen, &meta);
		pthread_mutex_unlock(&e->send_mu);

		if (rc == CURLE_AGAIN) continue;
		if (rc != CURLE_OK) {
			if (!atomic_load(&e->closing)) close_code = 1006;
			break;
		}
		if (!meta) continue;

		if (meta->flags & CURLWS_CLOSE) {
			if (rlen >= 2) {
				close_code = ((int)tmp[0] << 8) | (int)tmp[1];
			}
			break;
		}
		if (meta->flags & CURLWS_PING) {
			size_t sent = 0;
			pthread_mutex_lock(&e->send_mu);
			(void)curl_ws_send(curl, tmp, rlen, &sent, 0, CURLWS_PONG);
			pthread_mutex_unlock(&e->send_mu);
			continue;
		}
		if (meta->flags & CURLWS_PONG) continue;

		if (msg_len == 0) {
			msg_is_bin = (meta->flags & CURLWS_BINARY) ? 1 : 0;
		}
		if (rlen > 0) {
			if (msg_len + rlen > msg_cap) {
				size_t ncap = msg_cap ? msg_cap * 2 : 4096;
				while (ncap < msg_len + rlen) ncap *= 2;
				if (ncap > 16 * 1024 * 1024) break;
				uint8_t *nb = (uint8_t *)realloc(msg_buf, ncap);
				if (!nb) break;
				msg_buf = nb;
				msg_cap = ncap;
			}
			memcpy(msg_buf + msg_len, tmp, rlen);
			msg_len += rlen;
		}
		if (meta->bytesleft == 0 && !(meta->flags & CURLWS_CONT)) {
			if (mgr->cb) {
				mgr->cb(mgr->user_data, e->id, "message", 0,
				        msg_buf, msg_len, msg_is_bin);
			}
			msg_len = 0;
		}
	}

	free(msg_buf);
	atomic_store(&e->closed, 1);
	if (mgr->cb) {
		mgr->cb(mgr->user_data, e->id, "close", close_code, NULL, 0, 0);
	}
	return NULL;
}

int rw_ws_open_with_headers(rw_ws_manager *mgr,
                            int64_t ws_id,
                            const char *url,
                            const char *protocols_csv,
                            const char *origin,
                            const char *user_agent) {
	if (!mgr || !url || !*url) return -1;
	if (strncasecmp(url, "ws://", 5) != 0 && strncasecmp(url, "wss://", 6) != 0) {
		return -1;
	}
	uint64_t n = atomic_fetch_add(&mgr->open_count, 1) + 1;
	fprintf(stderr, "[rw-webapi] ws_open #%llu id=%lld url=%s\n",
	        (unsigned long long)n, (long long)ws_id, url);

	rw_ws_conn_entry *e = (rw_ws_conn_entry *)calloc(1, sizeof(*e));
	if (!e) return -1;
	e->id = ws_id;
	e->url = wa_strdup(url);
	e->protocols = protocols_csv ? wa_strdup(protocols_csv) : NULL;
	e->origin = (origin && *origin) ? wa_strdup(origin) : NULL;
	e->user_agent = (user_agent && *user_agent) ? wa_strdup(user_agent) : NULL;
	e->mgr = mgr;
	pthread_mutex_init(&e->send_mu, NULL);

	pthread_mutex_lock(&mgr->mu);
	e->next = mgr->list;
	mgr->list = e;
	pthread_mutex_unlock(&mgr->mu);

	if (pthread_create(&e->thread, NULL, ws_reader_thread, e) != 0) {
		pthread_mutex_lock(&mgr->mu);
		rw_ws_conn_entry **pp = &mgr->list;
		while (*pp) {
			if (*pp == e) {
				*pp = e->next;
				break;
			}
			pp = &(*pp)->next;
		}
		pthread_mutex_unlock(&mgr->mu);
		ws_entry_detach_and_free(e);
		return -1;
	}
	return 0;
}

int rw_ws_open(rw_ws_manager *mgr,
               int64_t ws_id,
               const char *url,
               const char *protocols_csv) {
	return rw_ws_open_with_headers(mgr, ws_id, url, protocols_csv, NULL, NULL);
}

int rw_ws_send(rw_ws_manager *mgr,
               int64_t ws_id,
               const uint8_t *data,
               size_t len,
               int is_binary) {
	if (!mgr) return -1;
	pthread_mutex_lock(&mgr->mu);
	rw_ws_conn_entry *e = mgr->list;
	while (e && e->id != ws_id) e = e->next;
	pthread_mutex_unlock(&mgr->mu);
	if (!e || atomic_load(&e->closed)) return -1;

	pthread_mutex_lock(&e->send_mu);
	CURL *curl = e->curl;
	CURLcode rc = CURLE_SEND_ERROR;
	if (curl) {
		size_t sent = 0;
		unsigned int flags = is_binary ? CURLWS_BINARY : CURLWS_TEXT;
		rc = curl_ws_send(curl, data ? data : (const uint8_t *)"", len, &sent, 0, flags);
	}
	pthread_mutex_unlock(&e->send_mu);
	if (rc == CURLE_OK) {
		uint64_t n = atomic_fetch_add(&mgr->send_count, 1) + 1;
		fprintf(stderr, "[rw-webapi] ws_send #%llu id=%lld bytes=%zu bin=%d\n",
		        (unsigned long long)n, (long long)ws_id, len, is_binary);
		return 0;
	}
	return -1;
}

int rw_ws_close(rw_ws_manager *mgr,
                int64_t ws_id,
                int code,
                const char *reason) {
	if (!mgr) return -1;
	pthread_mutex_lock(&mgr->mu);
	rw_ws_conn_entry *e = mgr->list;
	while (e && e->id != ws_id) e = e->next;
	pthread_mutex_unlock(&mgr->mu);
	if (!e) return -1;

	uint64_t n = atomic_fetch_add(&mgr->close_count, 1) + 1;
	fprintf(stderr, "[rw-webapi] ws_close #%llu id=%lld code=%d\n",
	        (unsigned long long)n, (long long)ws_id, code);

	atomic_store(&e->closing, 1);
	pthread_mutex_lock(&e->send_mu);
	if (e->curl) {
		uint8_t payload[128];
		int c = (code >= 1000 && code <= 4999) ? code : 1000;
		payload[0] = (uint8_t)((c >> 8) & 0xff);
		payload[1] = (uint8_t)(c & 0xff);
		size_t rlen = reason ? strlen(reason) : 0;
		if (rlen > 123) rlen = 123;
		if (rlen > 0) memcpy(payload + 2, reason, rlen);
		size_t sent = 0;
		(void)curl_ws_send(e->curl, payload, 2 + rlen, &sent, 0, CURLWS_CLOSE);
	}
	pthread_mutex_unlock(&e->send_mu);
	return 0;
}

/* =========================================================================
 * 2. Real Dedicated Web Worker threads backed by child Js2wasmSession
 * ========================================================================= */

typedef struct rw_worker_msg_node {
	char *json;
	struct rw_worker_msg_node *next;
} rw_worker_msg_node;

typedef struct rw_worker_entry {
	int64_t id;
	char *url;
	char *inline_code;
	struct rw_worker_manager *mgr;
	Js2wasmSession *sess;
	pthread_t thread;
	pthread_mutex_t qmu;
	pthread_cond_t qcv;
	rw_worker_msg_node *qhead;
	rw_worker_msg_node *qtail;
	_Atomic int stop;
	struct rw_worker_entry *next;
} rw_worker_entry;

struct rw_worker_manager {
	rw_session_store *store;
	char *native_dir;
	rw_worker_msg_cb cb;
	void *user_data;
	pthread_mutex_t mu;
	rw_worker_entry *list;
	_Atomic uint64_t spawn_count;
	_Atomic uint64_t post_count;
};

static int32_t worker_child_call_args(void *ud,
                                      const uint8_t *name_ptr,
                                      size_t name_len,
                                      const uint8_t *args_json,
                                      size_t args_len,
                                      uint8_t **out_json,
                                      size_t *out_len) {
	rw_worker_entry *w = (rw_worker_entry *)ud;
	if (!w || !name_ptr || name_len == 0) return -1;
	(void)out_json;
	(void)out_len;
	if (name_len == 22 && memcmp(name_ptr, "__rw_worker_post_up_js", 22) == 0) {
		char *copy = (char *)malloc(args_len + 1);
		if (!copy) return -1;
		memcpy(copy, args_json, args_len);
		copy[args_len] = '\0';
		if (w->mgr->cb) {
			w->mgr->cb(w->mgr->user_data, w->id, "message", copy);
		}
		free(copy);
		return 0;
	}
	return 0;
}

static void worker_child_log_cb(void *ud, int32_t level, const uint8_t *ptr, size_t len) {
	rw_worker_entry *w = (rw_worker_entry *)ud;
	fprintf(stderr, "[rw-worker:%lld:%d] %.*s\n",
	        w ? (long long)w->id : 0LL, level, (int)len, ptr ? (const char *)ptr : "");
}

static void *worker_thread_main(void *arg) {
	rw_worker_entry *w = (rw_worker_entry *)arg;
	rw_worker_manager *mgr = w->mgr;

	Js2wasmSession *s = js2wasm_session_create(NULL, worker_child_log_cb, w);
	if (!s) {
		if (mgr->cb) mgr->cb(mgr->user_data, w->id, "error", "\"failed to create worker session\"");
		return NULL;
	}
	js2wasm_session_set_call_handler(s, worker_child_call_args);
	w->sess = s;

	/* Minimal DedicatedWorkerGlobalScope prelude with real postMessage bridge. */
	const char *prelude =
	    "globalThis.self = globalThis;\n"
	    "globalThis.postMessage = function(data) { __rw_worker_post_up_js(JSON.stringify(data)); };\n"
	    "globalThis.close = function() {};\n"
	    "globalThis.__rw_worker_deliver = function(jsonStr) {\n"
	    "  var data = JSON.parse(jsonStr);\n"
	    "  if (typeof globalThis.onmessage === 'function') globalThis.onmessage({ type: 'message', data: data });\n"
	    "};\n";
	js2wasm_session_eval(s, (const uint8_t *)prelude, strlen(prelude),
	                     (const uint8_t *)"worker-prelude.js", 17);

	char *src = NULL;
	size_t src_len = 0;
	if (w->inline_code && *w->inline_code) {
		src = wa_strdup(w->inline_code);
		src_len = src ? strlen(src) : 0;
	} else if (w->url && (strncasecmp(w->url, "http://", 7) == 0 ||
	                      strncasecmp(w->url, "https://", 8) == 0)) {
		rw_fetch_result res;
		memset(&res, 0, sizeof(res));
		if (rw_fetch(mgr->store, "GET", w->url, NULL, 0, NULL, 0, &res) == 0 &&
		    res.status >= 200 && res.status < 300 && res.body) {
			src = (char *)malloc(res.body_len + 1);
			if (src) {
				memcpy(src, res.body, res.body_len);
				src[res.body_len] = '\0';
				src_len = res.body_len;
			}
		}
		rw_fetch_result_free(&res);
	} else if (mgr->native_dir && w->url) {
		src = wa_read_file(w->url, &src_len);
	}

	if (!src) {
		if (mgr->cb) mgr->cb(mgr->user_data, w->id, "error", "\"failed to load worker script\"");
	} else {
		const char *label = w->url ? w->url : "worker.js";
		int32_t rc = js2wasm_session_eval(s, (const uint8_t *)src, src_len,
		                                  (const uint8_t *)label, strlen(label));
		free(src);
		js2wasm_session_drain_promises(s);
		if (rc != 0 && mgr->cb) {
			uint8_t *ep = NULL;
			size_t el = 0;
			js2wasm_session_take_error(s, &ep, &el);
			mgr->cb(mgr->user_data, w->id, "error", "\"worker script error\"");
			if (ep) js2wasm_session_free(ep, el);
		}
	}

	while (!atomic_load(&w->stop)) {
		pthread_mutex_lock(&w->qmu);
		while (!atomic_load(&w->stop) && !w->qhead) {
			pthread_cond_wait(&w->qcv, &w->qmu);
		}
		rw_worker_msg_node *node = w->qhead;
		if (node) {
			w->qhead = node->next;
			if (!w->qhead) w->qtail = NULL;
		}
		pthread_mutex_unlock(&w->qmu);

		if (atomic_load(&w->stop)) {
			if (node) {
				free(node->json);
				free(node);
			}
			break;
		}
		if (node) {
			uint8_t *out_p = NULL;
			size_t out_l = 0;
			js2wasm_session_call_global(s, (const uint8_t *)"__rw_worker_deliver", 19,
			                            (const uint8_t *)node->json, strlen(node->json),
			                            &out_p, &out_l);
			if (out_p) js2wasm_session_free(out_p, out_l);
			js2wasm_session_drain_promises(s);
			free(node->json);
			free(node);
		}
	}

	w->sess = NULL;
	js2wasm_session_destroy(s);
#ifdef __GLIBC__
	malloc_trim(0);
#endif
	return NULL;
}

rw_worker_manager *rw_worker_manager_create(rw_session_store *store,
                                            const char *native_dir,
                                            rw_worker_msg_cb cb,
                                            void *user_data) {
	rw_worker_manager *m = (rw_worker_manager *)calloc(1, sizeof(*m));
	if (!m) return NULL;
	m->store = store;
	m->native_dir = native_dir ? wa_strdup(native_dir) : NULL;
	m->cb = cb;
	m->user_data = user_data;
	pthread_mutex_init(&m->mu, NULL);
	return m;
}

static void worker_entry_free(rw_worker_entry *w) {
	if (!w) return;
	rw_worker_msg_node *n = w->qhead;
	while (n) {
		rw_worker_msg_node *nx = n->next;
		free(n->json);
		free(n);
		n = nx;
	}
	free(w->url);
	free(w->inline_code);
	pthread_mutex_destroy(&w->qmu);
	pthread_cond_destroy(&w->qcv);
	free(w);
}

void rw_worker_manager_destroy(rw_worker_manager *mgr) {
	if (!mgr) return;
	pthread_mutex_lock(&mgr->mu);
	rw_worker_entry *cur = mgr->list;
	mgr->list = NULL;
	pthread_mutex_unlock(&mgr->mu);
	while (cur) {
		rw_worker_entry *next = cur->next;
		atomic_store(&cur->stop, 1);
		if (cur->sess) js2wasm_session_terminate(cur->sess);
		pthread_mutex_lock(&cur->qmu);
		pthread_cond_broadcast(&cur->qcv);
		pthread_mutex_unlock(&cur->qmu);
		pthread_join(cur->thread, NULL);
		worker_entry_free(cur);
		cur = next;
	}
	free(mgr->native_dir);
	pthread_mutex_destroy(&mgr->mu);
	free(mgr);
}

int rw_worker_spawn(rw_worker_manager *mgr,
                    int64_t worker_id,
                    const char *url,
                    const char *inline_code) {
	if (!mgr) return -1;
	uint64_t n = atomic_fetch_add(&mgr->spawn_count, 1) + 1;
	fprintf(stderr, "[rw-webapi] worker_spawn #%llu id=%lld url=%s\n",
	        (unsigned long long)n, (long long)worker_id, url ? url : "(inline)");

	rw_worker_entry *w = (rw_worker_entry *)calloc(1, sizeof(*w));
	if (!w) return -1;
	w->id = worker_id;
	w->url = url ? wa_strdup(url) : NULL;
	w->inline_code = inline_code ? wa_strdup(inline_code) : NULL;
	w->mgr = mgr;
	pthread_mutex_init(&w->qmu, NULL);
	pthread_cond_init(&w->qcv, NULL);

	pthread_mutex_lock(&mgr->mu);
	w->next = mgr->list;
	mgr->list = w;
	pthread_mutex_unlock(&mgr->mu);

	if (pthread_create(&w->thread, NULL, worker_thread_main, w) != 0) {
		pthread_mutex_lock(&mgr->mu);
		rw_worker_entry **pp = &mgr->list;
		while (*pp) {
			if (*pp == w) {
				*pp = w->next;
				break;
			}
			pp = &(*pp)->next;
		}
		pthread_mutex_unlock(&mgr->mu);
		worker_entry_free(w);
		return -1;
	}
	return 0;
}

int rw_worker_post_message(rw_worker_manager *mgr,
                           int64_t worker_id,
                           const char *msg_json) {
	if (!mgr || !msg_json) return -1;
	pthread_mutex_lock(&mgr->mu);
	rw_worker_entry *w = mgr->list;
	while (w && w->id != worker_id) w = w->next;
	pthread_mutex_unlock(&mgr->mu);
	if (!w || atomic_load(&w->stop)) return -1;

	rw_worker_msg_node *node = (rw_worker_msg_node *)calloc(1, sizeof(*node));
	if (!node) return -1;
	node->json = wa_strdup(msg_json);
	if (!node->json) {
		free(node);
		return -1;
	}

	uint64_t n = atomic_fetch_add(&mgr->post_count, 1) + 1;
	fprintf(stderr, "[rw-webapi] worker_post #%llu id=%lld\n",
	        (unsigned long long)n, (long long)worker_id);

	pthread_mutex_lock(&w->qmu);
	if (w->qtail) w->qtail->next = node;
	else w->qhead = node;
	w->qtail = node;
	pthread_cond_signal(&w->qcv);
	pthread_mutex_unlock(&w->qmu);
	return 0;
}

int rw_worker_terminate(rw_worker_manager *mgr, int64_t worker_id) {
	if (!mgr) return -1;
	pthread_mutex_lock(&mgr->mu);
	rw_worker_entry **pp = &mgr->list;
	rw_worker_entry *w = NULL;
	while (*pp) {
		if ((*pp)->id == worker_id) {
			w = *pp;
			*pp = w->next;
			break;
		}
		pp = &(*pp)->next;
	}
	pthread_mutex_unlock(&mgr->mu);
	if (!w) return -1;

	fprintf(stderr, "[rw-webapi] worker_terminate id=%lld\n", (long long)worker_id);
	atomic_store(&w->stop, 1);
	if (w->sess) js2wasm_session_terminate(w->sess);
	pthread_mutex_lock(&w->qmu);
	pthread_cond_broadcast(&w->qcv);
	pthread_mutex_unlock(&w->qmu);
	pthread_join(w->thread, NULL);
	worker_entry_free(w);
	return 0;
}

/* =========================================================================
 * 3. Viewport Geometry, Paint-Paced RAF, and Real-Idle RIC
 * ========================================================================= */

typedef struct rw_ric_item {
	int64_t id;
	int64_t deadline_ms;
	int has_timeout;
} rw_ric_item;

struct rw_webapi_state {
	pthread_mutex_t mu;
	int32_t vp_width;
	int32_t vp_height;
	double vp_dpr;
	uint32_t vp_fps;

	int64_t last_raf_ms;
	int64_t *raf_ids;
	size_t raf_count;
	size_t raf_cap;

	rw_ric_item *ric_items;
	size_t ric_count;
	size_t ric_cap;

	_Atomic uint64_t raf_req_count;
	_Atomic uint64_t ric_req_count;
	_Atomic uint64_t vp_get_count;
};

rw_webapi_state *rw_webapi_state_create(void) {
	rw_webapi_state *st = (rw_webapi_state *)calloc(1, sizeof(*st));
	if (!st) return NULL;
	pthread_mutex_init(&st->mu, NULL);
	st->vp_width = 1280;
	st->vp_height = 720;
	st->vp_dpr = 1.0;
	st->vp_fps = 60;
	return st;
}

void rw_webapi_state_destroy(rw_webapi_state *st) {
	if (!st) return;
	free(st->raf_ids);
	free(st->ric_items);
	pthread_mutex_destroy(&st->mu);
	free(st);
}

void rw_webapi_set_viewport(rw_webapi_state *st,
                            int32_t width,
                            int32_t height,
                            double dpr,
                            uint32_t fps) {
	if (!st) return;
	pthread_mutex_lock(&st->mu);
	if (width >= 16) st->vp_width = width;
	if (height >= 16) st->vp_height = height;
	if (dpr > 0.0 && dpr <= 8.0) st->vp_dpr = dpr;
	if (fps >= 1 && fps <= 120) st->vp_fps = fps;
	pthread_mutex_unlock(&st->mu);
	fprintf(stderr, "[rw-webapi] viewport_set %dx%d dpr=%.2f fps=%u\n",
	        width, height, dpr, fps);
}

int rw_webapi_viewport_json(const rw_webapi_state *st, char *buf, size_t cap) {
	if (!st || !buf || cap == 0) return -1;
	rw_webapi_state *mst = (rw_webapi_state *)st;
	uint64_t n = atomic_fetch_add(&mst->vp_get_count, 1) + 1;
	pthread_mutex_lock(&mst->mu);
	int w = st->vp_width;
	int h = st->vp_height;
	double dpr = st->vp_dpr;
	unsigned fps = st->vp_fps;
	pthread_mutex_unlock(&mst->mu);
	fprintf(stderr, "[rw-webapi] viewport_get #%llu %dx%d dpr=%.2f fps=%u\n",
	        (unsigned long long)n, w, h, dpr, fps);
	int written = snprintf(buf, cap,
	                       "{\"width\":%d,\"height\":%d,\"dpr\":%.3f,\"fps\":%u}",
	                       w, h, dpr, fps);
	return (written > 0 && (size_t)written < cap) ? written : -1;
}

int rw_webapi_raf_request(rw_webapi_state *st, int64_t id) {
	if (!st || id <= 0) return -1;
	uint64_t n = atomic_fetch_add(&st->raf_req_count, 1) + 1;
	const char *dbg = getenv("STOMP_RW_DEBUG_WEBAPI");
	if (dbg && *dbg) {
		fprintf(stderr, "[rw-webapi] raf_request #%llu id=%lld\n",
		        (unsigned long long)n, (long long)id);
	}
	pthread_mutex_lock(&st->mu);
	if (st->raf_count == st->raf_cap) {
		size_t ncap = st->raf_cap ? st->raf_cap * 2 : 16;
		int64_t *na = (int64_t *)realloc(st->raf_ids, ncap * sizeof(*na));
		if (!na) {
			pthread_mutex_unlock(&st->mu);
			return -1;
		}
		st->raf_ids = na;
		st->raf_cap = ncap;
	}
	st->raf_ids[st->raf_count++] = id;
	pthread_mutex_unlock(&st->mu);
	return 0;
}

int rw_webapi_raf_cancel(rw_webapi_state *st, int64_t id) {
	if (!st) return -1;
	pthread_mutex_lock(&st->mu);
	for (size_t i = 0; i < st->raf_count; i++) {
		if (st->raf_ids[i] == id) {
			memmove(&st->raf_ids[i], &st->raf_ids[i + 1],
			        (st->raf_count - i - 1) * sizeof(int64_t));
			st->raf_count--;
			pthread_mutex_unlock(&st->mu);
			return 0;
		}
	}
	pthread_mutex_unlock(&st->mu);
	return -1;
}

int64_t rw_webapi_raf_next_due_ms(const rw_webapi_state *st, int64_t now_ms) {
	if (!st) return -1;
	rw_webapi_state *mst = (rw_webapi_state *)st;
	pthread_mutex_lock(&mst->mu);
	if (st->raf_count == 0) {
		pthread_mutex_unlock(&mst->mu);
		return -1;
	}
	int64_t interval = 1000 / (int64_t)(st->vp_fps > 0 ? st->vp_fps : 60);
	if (interval < 1) interval = 1;
	int64_t due = st->last_raf_ms > 0 ? (st->last_raf_ms + interval) : now_ms;
	pthread_mutex_unlock(&mst->mu);
	return due <= now_ms ? now_ms : due;
}

size_t rw_webapi_raf_drain_due(rw_webapi_state *st,
                               int64_t now_ms,
                               int64_t *out_ids,
                               size_t max_ids) {
	if (!st || !out_ids || max_ids == 0) return 0;
	pthread_mutex_lock(&st->mu);
	if (st->raf_count == 0) {
		pthread_mutex_unlock(&st->mu);
		return 0;
	}
	int64_t interval = 1000 / (int64_t)(st->vp_fps > 0 ? st->vp_fps : 60);
	if (interval < 1) interval = 1;
	if (st->last_raf_ms > 0 && (now_ms - st->last_raf_ms) < interval) {
		pthread_mutex_unlock(&st->mu);
		return 0;
	}
	size_t n = st->raf_count < max_ids ? st->raf_count : max_ids;
	memcpy(out_ids, st->raf_ids, n * sizeof(int64_t));
	if (n < st->raf_count) {
		memmove(st->raf_ids, st->raf_ids + n, (st->raf_count - n) * sizeof(int64_t));
	}
	st->raf_count -= n;
	if (st->last_raf_ms <= 0) {
		st->last_raf_ms = now_ms;
	} else {
		int64_t next_ms = st->last_raf_ms + interval;
		if (now_ms - next_ms >= interval) {
			st->last_raf_ms = now_ms;
		} else {
			st->last_raf_ms = next_ms <= now_ms ? next_ms : now_ms;
		}
	}
	pthread_mutex_unlock(&st->mu);
	return n;
}

int rw_webapi_ric_request(rw_webapi_state *st,
                          int64_t id,
                          int64_t timeout_ms,
                          int64_t now_ms) {
	if (!st || id <= 0) return -1;
	uint64_t n = atomic_fetch_add(&st->ric_req_count, 1) + 1;
	fprintf(stderr, "[rw-webapi] ric_request #%llu id=%lld timeout=%lld\n",
	        (unsigned long long)n, (long long)id, (long long)timeout_ms);
	pthread_mutex_lock(&st->mu);
	if (st->ric_count == st->ric_cap) {
		size_t ncap = st->ric_cap ? st->ric_cap * 2 : 16;
		rw_ric_item *na = (rw_ric_item *)realloc(st->ric_items, ncap * sizeof(*na));
		if (!na) {
			pthread_mutex_unlock(&st->mu);
			return -1;
		}
		st->ric_items = na;
		st->ric_cap = ncap;
	}
	rw_ric_item item;
	item.id = id;
	item.has_timeout = timeout_ms > 0 ? 1 : 0;
	item.deadline_ms = item.has_timeout ? (now_ms + timeout_ms) : 0;
	st->ric_items[st->ric_count++] = item;
	pthread_mutex_unlock(&st->mu);
	return 0;
}

int rw_webapi_ric_cancel(rw_webapi_state *st, int64_t id) {
	if (!st) return -1;
	pthread_mutex_lock(&st->mu);
	for (size_t i = 0; i < st->ric_count; i++) {
		if (st->ric_items[i].id == id) {
			memmove(&st->ric_items[i], &st->ric_items[i + 1],
			        (st->ric_count - i - 1) * sizeof(rw_ric_item));
			st->ric_count--;
			pthread_mutex_unlock(&st->mu);
			return 0;
		}
	}
	pthread_mutex_unlock(&st->mu);
	return -1;
}

int rw_webapi_ric_take_idle(rw_webapi_state *st,
                            int64_t now_ms,
                            int64_t *out_id,
                            int *out_did_timeout) {
	if (!st || !out_id || !out_did_timeout) return 0;
	pthread_mutex_lock(&st->mu);
	if (st->ric_count == 0) {
		pthread_mutex_unlock(&st->mu);
		return 0;
	}
	rw_ric_item item = st->ric_items[0];
	memmove(&st->ric_items[0], &st->ric_items[1],
	        (st->ric_count - 1) * sizeof(rw_ric_item));
	st->ric_count--;
	pthread_mutex_unlock(&st->mu);
	*out_id = item.id;
	*out_did_timeout = (item.has_timeout && now_ms >= item.deadline_ms) ? 1 : 0;
	return 1;
}

int64_t rw_webapi_ric_next_timeout_ms(const rw_webapi_state *st, int64_t now_ms) {
	if (!st) return -1;
	rw_webapi_state *mst = (rw_webapi_state *)st;
	int64_t best = -1;
	pthread_mutex_lock(&mst->mu);
	for (size_t i = 0; i < st->ric_count; i++) {
		if (!st->ric_items[i].has_timeout) continue;
		int64_t d = st->ric_items[i].deadline_ms;
		if (d <= now_ms) {
			best = now_ms;
			break;
		}
		if (best < 0 || d < best) best = d;
	}
	pthread_mutex_unlock(&mst->mu);
	return best;
}

void rw_webapi_log_stats(const rw_webapi_state *st) {
	if (!st) return;
	fprintf(stderr,
	        "[rw-webapi] stats raf_reqs=%llu ric_reqs=%llu vp_gets=%llu\n",
	        (unsigned long long)atomic_load(&st->raf_req_count),
	        (unsigned long long)atomic_load(&st->ric_req_count),
	        (unsigned long long)atomic_load(&st->vp_get_count));
}

/* =========================================================================
 * 4. Native Base64 (btoa/atob), UTF-8 TextEncoder/TextDecoder, ScopedCSS
 * ========================================================================= */

static int wa_b64_val(unsigned char c) {
	if (c >= 'A' && c <= 'Z') return (int)(c - 'A');
	if (c >= 'a' && c <= 'z') return (int)(c - 'a') + 26;
	if (c >= '0' && c <= '9') return (int)(c - '0') + 52;
	if (c == '+') return 62;
	if (c == '/') return 63;
	return -1;
}

static int wa_is_ascii_ws(unsigned char c) {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f';
}

int rw_webapi_btoa(const char *latin1_utf8, size_t len, char **out_b64, size_t *out_len) {
	static const char kB64[] =
	    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	if (!out_b64 || !out_len) return -1;
	*out_b64 = NULL;
	*out_len = 0;

	/* Convert UTF-8 code points (must be <= U+00FF) to raw Latin-1 bytes. */
	uint8_t *raw = (uint8_t *)malloc(len ? len : 1);
	if (!raw) return -1;
	size_t rlen = 0;
	for (size_t i = 0; i < len;) {
		unsigned char c0 = (unsigned char)latin1_utf8[i];
		if (c0 < 0x80) {
			raw[rlen++] = c0;
			i++;
		} else if ((c0 & 0xE0) == 0xC0 && i + 1 < len) {
			unsigned char c1 = (unsigned char)latin1_utf8[i + 1];
			if ((c1 & 0xC0) != 0x80) {
				free(raw);
				return -1;
			}
			uint32_t cp = ((uint32_t)(c0 & 0x1F) << 6) | (uint32_t)(c1 & 0x3F);
			if (cp > 0xFF) {
				free(raw);
				return -1;
			}
			raw[rlen++] = (uint8_t)cp;
			i += 2;
		} else {
			free(raw);
			return -1;
		}
	}

	size_t enc_len = ((rlen + 2) / 3) * 4;
	char *out = (char *)malloc(enc_len + 1);
	if (!out) {
		free(raw);
		return -1;
	}
	size_t o = 0;
	for (size_t i = 0; i < rlen; i += 3) {
		uint32_t b0 = raw[i];
		uint32_t b1 = (i + 1 < rlen) ? raw[i + 1] : 0;
		uint32_t b2 = (i + 2 < rlen) ? raw[i + 2] : 0;
		uint32_t tri = (b0 << 16) | (b1 << 8) | b2;
		out[o++] = kB64[(tri >> 18) & 0x3F];
		out[o++] = kB64[(tri >> 12) & 0x3F];
		out[o++] = (i + 1 < rlen) ? kB64[(tri >> 6) & 0x3F] : '=';
		out[o++] = (i + 2 < rlen) ? kB64[tri & 0x3F] : '=';
	}
	out[o] = '\0';
	free(raw);
	*out_b64 = out;
	*out_len = o;
	return 0;
}

int rw_webapi_atob(const char *b64, size_t len, char **out_utf8, size_t *out_len) {
	if (!out_utf8 || !out_len) return -1;
	*out_utf8 = NULL;
	*out_len = 0;

	/* Strip ASCII whitespace. */
	char *clean = (char *)malloc(len ? len : 1);
	if (!clean) return -1;
	size_t clen = 0;
	for (size_t i = 0; i < len; i++) {
		unsigned char c = (unsigned char)b64[i];
		if (!wa_is_ascii_ws(c)) clean[clen++] = (char)c;
	}
	/* Trim trailing '=' padding only when length % 4 == 0. */
	if (clen % 4 == 0) {
		if (clen >= 1 && clean[clen - 1] == '=') clen--;
		if (clen >= 1 && clean[clen - 1] == '=') clen--;
	}
	if (clen % 4 == 1) {
		free(clean);
		return -1;
	}

	size_t max_bytes = (clen / 4) * 3 + (clen % 4 ? (clen % 4) - 1 : 0);
	/* Each Latin-1 byte encodes to at most 2 UTF-8 bytes. */
	char *out = (char *)malloc(max_bytes * 2 + 1);
	if (!out) {
		free(clean);
		return -1;
	}
	size_t o = 0;
	for (size_t i = 0; i < clen;) {
		size_t rem = clen - i;
		int v0 = wa_b64_val((unsigned char)clean[i]);
		int v1 = (rem >= 2) ? wa_b64_val((unsigned char)clean[i + 1]) : -1;
		if (v0 < 0 || v1 < 0) {
			free(clean);
			free(out);
			return -1;
		}
		if (rem == 2) {
			uint8_t b0 = (uint8_t)((v0 << 2) | (v1 >> 4));
			if (b0 < 0x80) out[o++] = (char)b0;
			else {
				out[o++] = (char)(0xC0 | (b0 >> 6));
				out[o++] = (char)(0x80 | (b0 & 0x3F));
			}
			i += 2;
		} else if (rem == 3) {
			int v2 = wa_b64_val((unsigned char)clean[i + 2]);
			if (v2 < 0) {
				free(clean);
				free(out);
				return -1;
			}
			uint8_t b0 = (uint8_t)((v0 << 2) | (v1 >> 4));
			uint8_t b1 = (uint8_t)(((v1 & 0x0F) << 4) | (v2 >> 2));
			if (b0 < 0x80) out[o++] = (char)b0;
			else {
				out[o++] = (char)(0xC0 | (b0 >> 6));
				out[o++] = (char)(0x80 | (b0 & 0x3F));
			}
			if (b1 < 0x80) out[o++] = (char)b1;
			else {
				out[o++] = (char)(0xC0 | (b1 >> 6));
				out[o++] = (char)(0x80 | (b1 & 0x3F));
			}
			i += 3;
		} else {
			int v2 = wa_b64_val((unsigned char)clean[i + 2]);
			int v3 = wa_b64_val((unsigned char)clean[i + 3]);
			if (v2 < 0 || v3 < 0) {
				free(clean);
				free(out);
				return -1;
			}
			uint8_t b[3] = {
			    (uint8_t)((v0 << 2) | (v1 >> 4)),
			    (uint8_t)(((v1 & 0x0F) << 4) | (v2 >> 2)),
			    (uint8_t)(((v2 & 0x03) << 6) | v3),
			};
			for (int k = 0; k < 3; k++) {
				if (b[k] < 0x80) out[o++] = (char)b[k];
				else {
					out[o++] = (char)(0xC0 | (b[k] >> 6));
					out[o++] = (char)(0x80 | (b[k] & 0x3F));
				}
			}
			i += 4;
		}
	}
	out[o] = '\0';
	free(clean);
	*out_utf8 = out;
	*out_len = o;
	return 0;
}

int rw_webapi_text_decode(const uint8_t *bytes, size_t len, int flags, char **out_utf8, size_t *out_len) {
	if (!out_utf8 || !out_len) return -1;
	*out_utf8 = NULL;
	*out_len = 0;
	int ignore_bom = (flags & 1) != 0;
	int fatal = (flags & 2) != 0;
	size_t i = 0;
	if (!ignore_bom && len >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF) {
		i = 3;
	}
	size_t cap = len * 3 + 1;
	char *out = (char *)malloc(cap ? cap : 1);
	if (!out) return -1;
	size_t o = 0;
	while (i < len) {
		uint8_t c = bytes[i];
		if (c < 0x80) {
			out[o++] = (char)c;
			i++;
		} else if (c >= 0xC2 && c <= 0xDF) {
			if (i + 1 < len && (bytes[i + 1] & 0xC0) == 0x80) {
				out[o++] = (char)c;
				out[o++] = (char)bytes[i + 1];
				i += 2;
			} else {
				if (fatal) { free(out); return -1; }
				out[o++] = (char)0xEF; out[o++] = (char)0xBF; out[o++] = (char)0xBD;
				i++;
			}
		} else if (c >= 0xE0 && c <= 0xEF) {
			if (i + 2 < len && (bytes[i + 1] & 0xC0) == 0x80 && (bytes[i + 2] & 0xC0) == 0x80) {
				uint32_t cp = ((uint32_t)(c & 0x0F) << 12) |
				              ((uint32_t)(bytes[i + 1] & 0x3F) << 6) |
				              (uint32_t)(bytes[i + 2] & 0x3F);
				if (cp >= 0x800 && !(cp >= 0xD800 && cp <= 0xDFFF)) {
					out[o++] = (char)c;
					out[o++] = (char)bytes[i + 1];
					out[o++] = (char)bytes[i + 2];
					i += 3;
					continue;
				}
			}
			if (fatal) { free(out); return -1; }
			out[o++] = (char)0xEF; out[o++] = (char)0xBF; out[o++] = (char)0xBD;
			i++;
		} else if (c >= 0xF0 && c <= 0xF4) {
			if (i + 3 < len &&
			    (bytes[i + 1] & 0xC0) == 0x80 &&
			    (bytes[i + 2] & 0xC0) == 0x80 &&
			    (bytes[i + 3] & 0xC0) == 0x80) {
				uint32_t cp = ((uint32_t)(c & 0x07) << 18) |
				              ((uint32_t)(bytes[i + 1] & 0x3F) << 12) |
				              ((uint32_t)(bytes[i + 2] & 0x3F) << 6) |
				              (uint32_t)(bytes[i + 3] & 0x3F);
				if (cp >= 0x10000 && cp <= 0x10FFFF) {
					out[o++] = (char)c;
					out[o++] = (char)bytes[i + 1];
					out[o++] = (char)bytes[i + 2];
					out[o++] = (char)bytes[i + 3];
					i += 4;
					continue;
				}
			}
			if (fatal) { free(out); return -1; }
			out[o++] = (char)0xEF; out[o++] = (char)0xBF; out[o++] = (char)0xBD;
			i++;
		} else {
			if (fatal) { free(out); return -1; }
			out[o++] = (char)0xEF; out[o++] = (char)0xBF; out[o++] = (char)0xBD;
			i++;
		}
	}
	out[o] = '\0';
	*out_utf8 = out;
	*out_len = o;
	return 0;
}

int rw_webapi_text_encode(const char *utf8, size_t len, uint8_t **out_bytes, size_t *out_len) {
	char *norm = NULL;
	size_t nlen = 0;
	if (!out_bytes || !out_len) return -1;
	int rc = rw_webapi_text_decode((const uint8_t *)utf8, len, 1 /* ignoreBOM */, &norm, &nlen);
	if (rc != 0) return -1;
	*out_bytes = (uint8_t *)norm;
	*out_len = nlen;
	return 0;
}

int rw_webapi_css_parse_stats(const char *css, size_t len, char *out_json, size_t out_cap) {
	if (!out_json || out_cap == 0) return -1;
	sr_stylesheet *ss = sr_stylesheet_create();
	if (!ss) return -1;
	int rc = (css && len > 0) ? sr_stylesheet_parse(ss, css, len) : 0;
	size_t rules = sr_stylesheet_rule_count(ss);
	sr_stylesheet_destroy(ss);
	if (rc != 0) return -1;
	int n = snprintf(out_json, out_cap, "{\"rules\":%zu,\"bytes\":%zu}", rules, len);
	return (n > 0 && (size_t)n < out_cap) ? n : -1;
}

static _Atomic(rw_compartment_lower_fn) g_lowerer_fn = NULL;

void rw_webapi_set_compartment_lowerer(rw_compartment_lower_fn fn) {
	atomic_store(&g_lowerer_fn, fn);
}

int rw_webapi_compartment_lower(const char *src,
                                size_t src_len,
                                const char *url,
                                char **out_js,
                                size_t *out_len) {
	rw_compartment_lower_fn fn = atomic_load(&g_lowerer_fn);
	if (!fn) return -1;
	return fn(src, src_len, url, out_js, out_len);
}

/* ---- Pure-C11 RFC 3986 URI Codec ---- */

static int wa_hex_val(unsigned char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'A' && c <= 'F') return c - 'A' + 10;
	if (c >= 'a' && c <= 'f') return c - 'a' + 10;
	return -1;
}

static int wa_is_uri_reserved(unsigned char b) {
	switch (b) {
		case ';': case '/': case '?': case ':': case '@':
		case '&': case '=': case '+': case '$': case ',': case '#':
			return 1;
		default:
			return 0;
	}
}

static int wa_is_uri_unreserved(unsigned char b, int component) {
	if ((b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9'))
		return 1;
	switch (b) {
		case '-': case '_': case '.': case '!': case '~':
		case '*': case '\'': case '(': case ')':
			return 1;
		default:
			break;
	}
	return component ? 0 : wa_is_uri_reserved(b);
}

int rw_webapi_uri_encode(const char *src,
                         size_t len,
                         int component,
                         char **out_str,
                         size_t *out_len) {
	static const char kHex[] = "0123456789ABCDEF";
	if (!out_str || !out_len) return -1;
	*out_str = NULL;
	*out_len = 0;
	if (!src && len > 0) return -1;
	size_t cap = len * 3 + 1;
	char *out = (char *)malloc(cap);
	if (!out) return -1;
	size_t o = 0;
	for (size_t i = 0; i < len; i++) {
		unsigned char b = (unsigned char)src[i];
		if (wa_is_uri_unreserved(b, component)) {
			out[o++] = (char)b;
		} else {
			out[o++] = '%';
			out[o++] = kHex[(b >> 4) & 0x0F];
			out[o++] = kHex[b & 0x0F];
		}
	}
	out[o] = '\0';
	*out_str = out;
	*out_len = o;
	return 0;
}

static int wa_validate_utf8_seq(const uint8_t *buf, size_t len) {
	size_t i = 0;
	while (i < len) {
		uint8_t c = buf[i];
		if (c < 0x80) {
			i++;
		} else if (c >= 0xC2 && c <= 0xDF) {
			if (i + 1 >= len || (buf[i + 1] & 0xC0) != 0x80) return -1;
			i += 2;
		} else if (c >= 0xE0 && c <= 0xEF) {
			if (i + 2 >= len || (buf[i + 1] & 0xC0) != 0x80 || (buf[i + 2] & 0xC0) != 0x80)
				return -1;
			uint32_t cp = ((uint32_t)(c & 0x0F) << 12) |
			              ((uint32_t)(buf[i + 1] & 0x3F) << 6) |
			              (uint32_t)(buf[i + 2] & 0x3F);
			if (cp < 0x800 || (cp >= 0xD800 && cp <= 0xDFFF)) return -1;
			i += 3;
		} else if (c >= 0xF0 && c <= 0xF4) {
			if (i + 3 >= len ||
			    (buf[i + 1] & 0xC0) != 0x80 ||
			    (buf[i + 2] & 0xC0) != 0x80 ||
			    (buf[i + 3] & 0xC0) != 0x80)
				return -1;
			uint32_t cp = ((uint32_t)(c & 0x07) << 18) |
			              ((uint32_t)(buf[i + 1] & 0x3F) << 12) |
			              ((uint32_t)(buf[i + 2] & 0x3F) << 6) |
			              (uint32_t)(buf[i + 3] & 0x3F);
			if (cp < 0x10000 || cp > 0x10FFFF) return -1;
			i += 4;
		} else {
			return -1;
		}
	}
	return 0;
}

int rw_webapi_uri_decode(const char *src,
                         size_t len,
                         int component,
                         char **out_str,
                         size_t *out_len) {
	if (!out_str || !out_len) return -1;
	*out_str = NULL;
	*out_len = 0;
	if (!src && len > 0) return -1;
	char *out = (char *)malloc(len + 1);
	if (!out) return -1;
	size_t o = 0;
	for (size_t i = 0; i < len;) {
		unsigned char c = (unsigned char)src[i];
		if (c == '%') {
			if (i + 2 >= len) {
				free(out);
				return -1;
			}
			int hi = wa_hex_val((unsigned char)src[i + 1]);
			int lo = wa_hex_val((unsigned char)src[i + 2]);
			if (hi < 0 || lo < 0) {
				free(out);
				return -1;
			}
			unsigned char b = (unsigned char)((hi << 4) | lo);
			if (!component && wa_is_uri_reserved(b)) {
				out[o++] = src[i];
				out[o++] = src[i + 1];
				out[o++] = src[i + 2];
				i += 3;
				continue;
			}
			if (b < 0x80) {
				out[o++] = (char)b;
				i += 3;
			} else {
				/* Decode complete multi-byte UTF-8 percent-encoded sequence. */
				size_t seq_len = 0;
				if (b >= 0xC2 && b <= 0xDF) seq_len = 2;
				else if (b >= 0xE0 && b <= 0xEF) seq_len = 3;
				else if (b >= 0xF0 && b <= 0xF4) seq_len = 4;
				else {
					free(out);
					return -1;
				}
				uint8_t seq[4];
				seq[0] = b;
				i += 3;
				for (size_t k = 1; k < seq_len; k++) {
					if (i + 2 >= len || src[i] != '%') {
						free(out);
						return -1;
					}
					int h2 = wa_hex_val((unsigned char)src[i + 1]);
					int l2 = wa_hex_val((unsigned char)src[i + 2]);
					if (h2 < 0 || l2 < 0) {
						free(out);
						return -1;
					}
					seq[k] = (uint8_t)((h2 << 4) | l2);
					i += 3;
				}
				if (wa_validate_utf8_seq(seq, seq_len) != 0) {
					free(out);
					return -1;
				}
				for (size_t k = 0; k < seq_len; k++) out[o++] = (char)seq[k];
			}
		} else {
			out[o++] = (char)c;
			i++;
		}
	}
	out[o] = '\0';
	*out_str = out;
	*out_len = o;
	return 0;
}

/* ---- Pure-C11 WHATWG URL Parser & Resolver ---- */

typedef struct {
	char *data;
	size_t len;
	size_t cap;
} wa_strbuf;

static void wa_sb_free(wa_strbuf *sb) {
	free(sb->data);
	sb->data = NULL;
	sb->len = 0;
	sb->cap = 0;
}

static int wa_sb_reserve(wa_strbuf *sb, size_t need) {
	if (need <= sb->cap) return 0;
	size_t ncap = sb->cap ? sb->cap : 64;
	while (ncap < need) {
		if (ncap > ((size_t)-1) / 2) return -1;
		ncap *= 2;
	}
	char *p = (char *)realloc(sb->data, ncap);
	if (!p) return -1;
	sb->data = p;
	sb->cap = ncap;
	return 0;
}

static int wa_sb_append(wa_strbuf *sb, const char *s, size_t n) {
	if (wa_sb_reserve(sb, sb->len + n + 1) != 0) return -1;
	if (n > 0 && s) memcpy(sb->data + sb->len, s, n);
	sb->len += n;
	sb->data[sb->len] = '\0';
	return 0;
}

static int wa_sb_append_cstr(wa_strbuf *sb, const char *s) {
	return s ? wa_sb_append(sb, s, strlen(s)) : 0;
}

static int wa_sb_append_json_str(wa_strbuf *sb, const char *s, size_t n) {
	static const char kHex[] = "0123456789abcdef";
	if (wa_sb_append(sb, "\"", 1) != 0) return -1;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		if (c == '"') {
			if (wa_sb_append(sb, "\\\"", 2) != 0) return -1;
		} else if (c == '\\') {
			if (wa_sb_append(sb, "\\\\", 2) != 0) return -1;
		} else if (c == '\b') {
			if (wa_sb_append(sb, "\\b", 2) != 0) return -1;
		} else if (c == '\f') {
			if (wa_sb_append(sb, "\\f", 2) != 0) return -1;
		} else if (c == '\n') {
			if (wa_sb_append(sb, "\\n", 2) != 0) return -1;
		} else if (c == '\r') {
			if (wa_sb_append(sb, "\\r", 2) != 0) return -1;
		} else if (c == '\t') {
			if (wa_sb_append(sb, "\\t", 2) != 0) return -1;
		} else if (c < 0x20) {
			char esc[6] = {'\\', 'u', '0', '0', kHex[(c >> 4) & 0x0F], kHex[c & 0x0F]};
			if (wa_sb_append(sb, esc, 6) != 0) return -1;
		} else {
			char ch = (char)c;
			if (wa_sb_append(sb, &ch, 1) != 0) return -1;
		}
	}
	return wa_sb_append(sb, "\"", 1);
}

static char *wa_url_clean(const char *s, size_t len, size_t *out_len) {
	while (len > 0 && (unsigned char)s[0] <= 0x20) { s++; len--; }
	while (len > 0 && (unsigned char)s[len - 1] <= 0x20) { len--; }
	char *buf = (char *)malloc(len + 1);
	if (!buf) return NULL;
	size_t o = 0;
	for (size_t i = 0; i < len; i++) {
		char c = s[i];
		if (c == '\t' || c == '\n' || c == '\r') continue;
		buf[o++] = c;
	}
	buf[o] = '\0';
	*out_len = o;
	return buf;
}

static int wa_url_is_special(const char *proto) {
	return strcmp(proto, "http:") == 0 ||
	       strcmp(proto, "https:") == 0 ||
	       strcmp(proto, "ws:") == 0 ||
	       strcmp(proto, "wss:") == 0 ||
	       strcmp(proto, "ftp:") == 0;
}

static const char *wa_url_default_port(const char *proto) {
	if (strcmp(proto, "http:") == 0 || strcmp(proto, "ws:") == 0) return "80";
	if (strcmp(proto, "https:") == 0 || strcmp(proto, "wss:") == 0) return "443";
	if (strcmp(proto, "ftp:") == 0) return "21";
	return NULL;
}

static int wa_url_is_opaque_scheme(const char *proto) {
	return strcmp(proto, "about:") == 0 ||
	       strcmp(proto, "data:") == 0 ||
	       strcmp(proto, "blob:") == 0 ||
	       strcmp(proto, "javascript:") == 0 ||
	       strcmp(proto, "mailto:") == 0;
}

static char *wa_url_normalize_path(const char *path, size_t len, int is_special) {
	char *tmp = (char *)malloc(len + 2);
	if (!tmp) return NULL;
	size_t tlen = 0;
	if (len == 0 || (path[0] != '/' && !(is_special && path[0] == '\\'))) {
		tmp[tlen++] = '/';
	}
	for (size_t i = 0; i < len; i++) {
		char c = path[i];
		if (is_special && c == '\\') c = '/';
		tmp[tlen++] = c;
	}
	tmp[tlen] = '\0';

	size_t max_segs = tlen + 1;
	char **segs = (char **)malloc(max_segs * sizeof(char *));
	size_t *slens = (size_t *)malloc(max_segs * sizeof(size_t));
	if (!segs || !slens) {
		free(tmp);
		free(segs);
		free(slens);
		return NULL;
	}
	size_t nsegs = 0;
	size_t i = 1; /* skip leading '/' */
	int trailing_slash = (tlen > 1 && tmp[tlen - 1] == '/');
	while (i <= tlen) {
		size_t start = i;
		while (i < tlen && tmp[i] != '/') i++;
		size_t slen = i - start;
		if (slen == 1 && tmp[start] == '.') {
			if (i == tlen) trailing_slash = 1;
		} else if (slen == 2 && tmp[start] == '.' && tmp[start + 1] == '.') {
			if (nsegs > 0) nsegs--;
			if (i == tlen) trailing_slash = 1;
		} else if (slen > 0 || i < tlen) {
			segs[nsegs] = tmp + start;
			slens[nsegs] = slen;
			nsegs++;
		}
		i++;
	}

	wa_strbuf out = {0};
	if (wa_sb_append(&out, "/", 1) != 0) {
		free(tmp); free(segs); free(slens);
		return NULL;
	}
	for (size_t k = 0; k < nsegs; k++) {
		if (k > 0 && wa_sb_append(&out, "/", 1) != 0) {
			wa_sb_free(&out); free(tmp); free(segs); free(slens);
			return NULL;
		}
		if (wa_sb_append(&out, segs[k], slens[k]) != 0) {
			wa_sb_free(&out); free(tmp); free(segs); free(slens);
			return NULL;
		}
	}
	if (trailing_slash && (out.len == 0 || out.data[out.len - 1] != '/')) {
		if (wa_sb_append(&out, "/", 1) != 0) {
			wa_sb_free(&out); free(tmp); free(segs); free(slens);
			return NULL;
		}
	}
	free(tmp);
	free(segs);
	free(slens);
	return out.data;
}

typedef struct {
	char *protocol;
	char *username;
	char *password;
	char *hostname;
	char *port;
	char *host;
	char *pathname;
	char *search;
	char *hash;
	char *origin;
	char *href;
	int is_opaque;
} wa_url_parts;

static void wa_url_parts_free(wa_url_parts *u) {
	free(u->protocol);
	free(u->username);
	free(u->password);
	free(u->hostname);
	free(u->port);
	free(u->host);
	free(u->pathname);
	free(u->search);
	free(u->hash);
	free(u->origin);
	free(u->href);
	memset(u, 0, sizeof(*u));
}

static char *wa_dup_range(const char *s, size_t n) {
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	if (n > 0 && s) memcpy(p, s, n);
	p[n] = '\0';
	return p;
}

static char *wa_dup_lower(const char *s, size_t n) {
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	for (size_t i = 0; i < n; i++) {
		unsigned char c = (unsigned char)s[i];
		p[i] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : (char)c;
	}
	p[n] = '\0';
	return p;
}

static int wa_parse_authority(const char *auth,
                              size_t alen,
                              const char *proto,
                              int is_special,
                              wa_url_parts *out) {
	const char *at = NULL;
	for (size_t i = 0; i < alen; i++) {
		if (auth[i] == '@') at = auth + i;
	}
	const char *hostpart = auth;
	size_t hlen = alen;
	if (at) {
		size_t ulen = (size_t)(at - auth);
		const char *colon = (const char *)memchr(auth, ':', ulen);
		if (colon) {
			size_t nlen = (size_t)(colon - auth);
			out->username = wa_dup_range(auth, nlen);
			out->password = wa_dup_range(colon + 1, ulen - nlen - 1);
		} else {
			out->username = wa_dup_range(auth, ulen);
			out->password = wa_dup_range("", 0);
		}
		hostpart = at + 1;
		hlen = alen - ulen - 1;
	} else {
		out->username = wa_dup_range("", 0);
		out->password = wa_dup_range("", 0);
	}
	if (!out->username || !out->password) return -1;
	if (is_special && hlen == 0) return -1;

	const char *hn = hostpart;
	size_t hn_len = hlen;
	const char *pt = "";
	size_t pt_len = 0;
	if (hlen > 0 && hostpart[0] == '[') {
		const char *rb = (const char *)memchr(hostpart, ']', hlen);
		if (!rb) return -1;
		hn_len = (size_t)(rb - hostpart) + 1;
		if (hn_len < hlen) {
			if (rb[1] != ':') return -1;
			pt = rb + 2;
			pt_len = hlen - hn_len - 1;
		}
	} else {
		const char *colon = (const char *)memchr(hostpart, ':', hlen);
		if (colon) {
			hn_len = (size_t)(colon - hostpart);
			pt = colon + 1;
			pt_len = hlen - hn_len - 1;
		}
	}
	if (pt_len > 0) {
		uint32_t port_num = 0;
		for (size_t i = 0; i < pt_len; i++) {
			if (pt[i] < '0' || pt[i] > '9') return -1;
			port_num = port_num * 10 + (uint32_t)(pt[i] - '0');
			if (port_num > 65535) return -1;
		}
		const char *def = wa_url_default_port(proto);
		if (def && strlen(def) == pt_len && memcmp(def, pt, pt_len) == 0) {
			pt = "";
			pt_len = 0;
		}
	}
	out->hostname = wa_dup_lower(hn, hn_len);
	out->port = wa_dup_range(pt, pt_len);
	if (!out->hostname || !out->port) return -1;
	wa_strbuf hb = {0};
	if (wa_sb_append_cstr(&hb, out->hostname) != 0) return -1;
	if (pt_len > 0) {
		if (wa_sb_append(&hb, ":", 1) != 0 || wa_sb_append(&hb, out->port, pt_len) != 0) {
			wa_sb_free(&hb);
			return -1;
		}
	}
	out->host = hb.data;
	return 0;
}

static int wa_parse_url_parts(const char *raw_in,
                              size_t raw_in_len,
                              const wa_url_parts *base,
                              wa_url_parts *out) {
	memset(out, 0, sizeof(*out));
	size_t slen = 0;
	char *s = wa_url_clean(raw_in ? raw_in : "", raw_in_len, &slen);
	if (!s) return -1;

	/* Detect scheme: ALPHA *( ALPHA / DIGIT / "+" / "-" / "." ) ":" */
	size_t scheme_len = 0;
	if (slen > 0 && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z'))) {
		size_t i = 1;
		while (i < slen) {
			char c = s[i];
			if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
			    (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.') {
				i++;
			} else {
				break;
			}
		}
		if (i < slen && s[i] == ':') scheme_len = i;
	}

	if (scheme_len > 0) {
		out->protocol = (char *)malloc(scheme_len + 2);
		if (!out->protocol) { free(s); return -1; }
		for (size_t i = 0; i < scheme_len; i++) {
			unsigned char c = (unsigned char)s[i];
			out->protocol[i] = (c >= 'A' && c <= 'Z') ? (char)(c + 32) : (char)c;
		}
		out->protocol[scheme_len] = ':';
		out->protocol[scheme_len + 1] = '\0';

		const char *rest = s + scheme_len + 1;
		size_t rlen = slen - scheme_len - 1;
		int is_special = wa_url_is_special(out->protocol);
		int has_slashes = (rlen >= 2 && (rest[0] == '/' || (is_special && rest[0] == '\\')) &&
		                   (rest[1] == '/' || (is_special && rest[1] == '\\')));

		if (wa_url_is_opaque_scheme(out->protocol) && !has_slashes) {
			out->is_opaque = 1;
			out->username = wa_dup_range("", 0);
			out->password = wa_dup_range("", 0);
			out->hostname = wa_dup_range("", 0);
			out->port = wa_dup_range("", 0);
			out->host = wa_dup_range("", 0);
			const char *hp = (const char *)memchr(rest, '#', rlen);
			if (hp) {
				out->hash = wa_dup_range(hp, rlen - (size_t)(hp - rest));
				rlen = (size_t)(hp - rest);
			} else {
				out->hash = wa_dup_range("", 0);
			}
			const char *qp = (const char *)memchr(rest, '?', rlen);
			if (qp) {
				out->search = wa_dup_range(qp, rlen - (size_t)(qp - rest));
				rlen = (size_t)(qp - rest);
			} else {
				out->search = wa_dup_range("", 0);
			}
			out->pathname = wa_dup_range(rest, rlen);
		} else {
			const char *hp = (const char *)memchr(rest, '#', rlen);
			if (hp) {
				out->hash = wa_dup_range(hp, rlen - (size_t)(hp - rest));
				rlen = (size_t)(hp - rest);
			} else {
				out->hash = wa_dup_range("", 0);
			}
			const char *qp = (const char *)memchr(rest, '?', rlen);
			if (qp) {
				out->search = wa_dup_range(qp, rlen - (size_t)(qp - rest));
				rlen = (size_t)(qp - rest);
			} else {
				out->search = wa_dup_range("", 0);
			}
			if (has_slashes) {
				rest += 2;
				rlen -= 2;
				size_t sl = rlen;
				for (size_t i = 0; i < rlen; i++) {
					if (rest[i] == '/' || (is_special && rest[i] == '\\')) {
						sl = i;
						break;
					}
				}
				if (wa_parse_authority(rest, sl, out->protocol, is_special, out) != 0) {
					free(s); wa_url_parts_free(out); return -1;
				}
				out->pathname = wa_url_normalize_path(rest + sl, rlen - sl, is_special);
			} else {
				out->username = wa_dup_range("", 0);
				out->password = wa_dup_range("", 0);
				out->hostname = wa_dup_range("", 0);
				out->port = wa_dup_range("", 0);
				out->host = wa_dup_range("", 0);
				out->pathname = wa_dup_range(rest, rlen);
			}
		}
	} else if (base) {
		int is_special = wa_url_is_special(base->protocol);
		if (slen >= 2 && (s[0] == '/' || (is_special && s[0] == '\\')) &&
		    (s[1] == '/' || (is_special && s[1] == '\\'))) {
			wa_strbuf abs = {0};
			if (wa_sb_append_cstr(&abs, base->protocol) != 0 ||
			    wa_sb_append(&abs, s, slen) != 0) {
				wa_sb_free(&abs); free(s); return -1;
			}
			int rc = wa_parse_url_parts(abs.data, abs.len, NULL, out);
			wa_sb_free(&abs);
			free(s);
			return rc;
		}
		out->protocol = wa_dup_range(base->protocol, strlen(base->protocol));
		out->username = wa_dup_range(base->username, strlen(base->username));
		out->password = wa_dup_range(base->password, strlen(base->password));
		out->hostname = wa_dup_range(base->hostname, strlen(base->hostname));
		out->port = wa_dup_range(base->port, strlen(base->port));
		out->host = wa_dup_range(base->host, strlen(base->host));

		const char *rest = s;
		size_t rlen = slen;
		const char *hp = (const char *)memchr(rest, '#', rlen);
		if (hp) {
			out->hash = wa_dup_range(hp, rlen - (size_t)(hp - rest));
			rlen = (size_t)(hp - rest);
		} else {
			out->hash = wa_dup_range("", 0);
		}
		const char *qp = (const char *)memchr(rest, '?', rlen);
		if (qp) {
			out->search = wa_dup_range(qp, rlen - (size_t)(qp - rest));
			rlen = (size_t)(qp - rest);
		} else {
			out->search = wa_dup_range("", 0);
		}
		if (rlen == 0) {
			out->pathname = wa_dup_range(base->pathname, strlen(base->pathname));
			if (out->search && out->search[0] == '\0' && !qp) {
				free(out->search);
				out->search = wa_dup_range(base->search, strlen(base->search));
			}
		} else if (rest[0] == '/' || (is_special && rest[0] == '\\')) {
			out->pathname = wa_url_normalize_path(rest, rlen, is_special);
		} else {
			size_t bplen = strlen(base->pathname);
			size_t last_sl = 0;
			for (size_t i = 0; i < bplen; i++) {
				if (base->pathname[i] == '/') last_sl = i + 1;
			}
			wa_strbuf joined = {0};
			if (wa_sb_append(&joined, base->pathname, last_sl) != 0 ||
			    wa_sb_append(&joined, rest, rlen) != 0) {
				wa_sb_free(&joined); free(s); wa_url_parts_free(out); return -1;
			}
			out->pathname = wa_url_normalize_path(joined.data, joined.len, is_special);
			wa_sb_free(&joined);
		}
	} else {
		free(s);
		return -1;
	}
	free(s);

	if (!out->protocol || !out->username || !out->password || !out->hostname ||
	    !out->port || !out->host || !out->pathname || !out->search || !out->hash) {
		wa_url_parts_free(out);
		return -1;
	}

	int is_special = wa_url_is_special(out->protocol);
	if (is_special && !out->is_opaque) {
		wa_strbuf ob = {0};
		if (wa_sb_append_cstr(&ob, out->protocol) != 0 ||
		    wa_sb_append(&ob, "//", 2) != 0 ||
		    wa_sb_append_cstr(&ob, out->host) != 0) {
			wa_sb_free(&ob); wa_url_parts_free(out); return -1;
		}
		out->origin = ob.data;
	} else {
		out->origin = wa_dup_range("null", 4);
	}

	wa_strbuf hb = {0};
	if (out->is_opaque) {
		if (wa_sb_append_cstr(&hb, out->protocol) != 0 ||
		    wa_sb_append_cstr(&hb, out->pathname) != 0 ||
		    wa_sb_append_cstr(&hb, out->search) != 0 ||
		    wa_sb_append_cstr(&hb, out->hash) != 0) {
			wa_sb_free(&hb); wa_url_parts_free(out); return -1;
		}
	} else {
		if (wa_sb_append_cstr(&hb, out->protocol) != 0 ||
		    wa_sb_append(&hb, "//", 2) != 0) {
			wa_sb_free(&hb); wa_url_parts_free(out); return -1;
		}
		if (out->username[0] != '\0' || out->password[0] != '\0') {
			if (wa_sb_append_cstr(&hb, out->username) != 0) {
				wa_sb_free(&hb); wa_url_parts_free(out); return -1;
			}
			if (out->password[0] != '\0') {
				if (wa_sb_append(&hb, ":", 1) != 0 ||
				    wa_sb_append_cstr(&hb, out->password) != 0) {
					wa_sb_free(&hb); wa_url_parts_free(out); return -1;
				}
			}
			if (wa_sb_append(&hb, "@", 1) != 0) {
				wa_sb_free(&hb); wa_url_parts_free(out); return -1;
			}
		}
		if (wa_sb_append_cstr(&hb, out->host) != 0 ||
		    wa_sb_append_cstr(&hb, out->pathname) != 0 ||
		    wa_sb_append_cstr(&hb, out->search) != 0 ||
		    wa_sb_append_cstr(&hb, out->hash) != 0) {
			wa_sb_free(&hb); wa_url_parts_free(out); return -1;
		}
	}
	out->href = hb.data;
	return 0;
}

int rw_webapi_url_parse(const char *input,
                        size_t input_len,
                        const char *base,
                        size_t base_len,
                        char **out_json,
                        size_t *out_len) {
	if (!out_json || !out_len) return -1;
	*out_json = NULL;
	*out_len = 0;
	if (!input && input_len > 0) return -1;

	wa_url_parts base_parts;
	memset(&base_parts, 0, sizeof(base_parts));
	const wa_url_parts *base_ptr = NULL;
	if (base && base_len > 0) {
		if (wa_parse_url_parts(base, base_len, NULL, &base_parts) != 0) {
			return -1;
		}
		base_ptr = &base_parts;
	}

	wa_url_parts parts;
	int rc = wa_parse_url_parts(input ? input : "", input_len, base_ptr, &parts);
	if (base_ptr) wa_url_parts_free(&base_parts);
	if (rc != 0) return -1;

	wa_strbuf jb = {0};
	int ok = 0;
	ok |= wa_sb_append_cstr(&jb, "{\"href\":");
	ok |= wa_sb_append_json_str(&jb, parts.href, strlen(parts.href));
	ok |= wa_sb_append_cstr(&jb, ",\"origin\":");
	ok |= wa_sb_append_json_str(&jb, parts.origin, strlen(parts.origin));
	ok |= wa_sb_append_cstr(&jb, ",\"protocol\":");
	ok |= wa_sb_append_json_str(&jb, parts.protocol, strlen(parts.protocol));
	ok |= wa_sb_append_cstr(&jb, ",\"username\":");
	ok |= wa_sb_append_json_str(&jb, parts.username, strlen(parts.username));
	ok |= wa_sb_append_cstr(&jb, ",\"password\":");
	ok |= wa_sb_append_json_str(&jb, parts.password, strlen(parts.password));
	ok |= wa_sb_append_cstr(&jb, ",\"host\":");
	ok |= wa_sb_append_json_str(&jb, parts.host, strlen(parts.host));
	ok |= wa_sb_append_cstr(&jb, ",\"hostname\":");
	ok |= wa_sb_append_json_str(&jb, parts.hostname, strlen(parts.hostname));
	ok |= wa_sb_append_cstr(&jb, ",\"port\":");
	ok |= wa_sb_append_json_str(&jb, parts.port, strlen(parts.port));
	ok |= wa_sb_append_cstr(&jb, ",\"pathname\":");
	ok |= wa_sb_append_json_str(&jb, parts.pathname, strlen(parts.pathname));
	ok |= wa_sb_append_cstr(&jb, ",\"search\":");
	ok |= wa_sb_append_json_str(&jb, parts.search, strlen(parts.search));
	ok |= wa_sb_append_cstr(&jb, ",\"hash\":");
	ok |= wa_sb_append_json_str(&jb, parts.hash, strlen(parts.hash));
	ok |= wa_sb_append_cstr(&jb, "}");
	wa_url_parts_free(&parts);
	if (ok != 0) {
		wa_sb_free(&jb);
		return -1;
	}
	*out_json = jb.data;
	*out_len = jb.len;
	return 0;
}

/* =========================================================================
 * 7. Pure-C11 RFC 4122 v4 UUID, HTML5 Entity Decoder, WireProtocol v1
 * ========================================================================= */

static int wa_fill_random(uint8_t *buf, size_t len) {
	size_t off = 0;
	while (off < len) {
		ssize_t n = getrandom(buf + off, len - off, 0);
		if (n > 0) {
			off += (size_t)n;
			continue;
		}
		if (n < 0 && errno == EINTR) continue;
		break;
	}
	if (off == len) return 0;

	int fd = open("/dev/urandom", O_RDONLY);
	if (fd < 0) return -1;
	while (off < len) {
		ssize_t n = read(fd, buf + off, len - off);
		if (n > 0) {
			off += (size_t)n;
			continue;
		}
		if (n < 0 && errno == EINTR) continue;
		close(fd);
		return -1;
	}
	close(fd);
	return 0;
}

int rw_webapi_random_uuid(char out[37]) {
	if (!out) return -1;
	uint8_t b[16];
	if (wa_fill_random(b, sizeof(b)) != 0) return -1;
	b[6] = (uint8_t)((b[6] & 0x0f) | 0x40); /* version 4 */
	b[8] = (uint8_t)((b[8] & 0x3f) | 0x80); /* RFC 4122 variant */
	static const char hex[] = "0123456789abcdef";
	size_t p = 0;
	for (size_t i = 0; i < 16; i++) {
		if (i == 4 || i == 6 || i == 8 || i == 10) {
			out[p++] = '-';
		}
		out[p++] = hex[(b[i] >> 4) & 0x0f];
		out[p++] = hex[b[i] & 0x0f];
	}
	out[p] = '\0';
	return 0;
}

static int wa_sb_append_utf8_cp(wa_strbuf *sb, uint32_t cp) {
	if (cp == 0 || (cp >= 0xD800 && cp <= 0xDFFF) || cp > 0x10FFFF) {
		cp = 0xFFFD;
	}
	char u[4];
	if (cp < 0x80) {
		u[0] = (char)cp;
		return wa_sb_append(sb, u, 1);
	}
	if (cp < 0x800) {
		u[0] = (char)(0xC0 | (cp >> 6));
		u[1] = (char)(0x80 | (cp & 0x3F));
		return wa_sb_append(sb, u, 2);
	}
	if (cp < 0x10000) {
		u[0] = (char)(0xE0 | (cp >> 12));
		u[1] = (char)(0x80 | ((cp >> 6) & 0x3F));
		u[2] = (char)(0x80 | (cp & 0x3F));
		return wa_sb_append(sb, u, 3);
	}
	u[0] = (char)(0xF0 | (cp >> 18));
	u[1] = (char)(0x80 | ((cp >> 12) & 0x3F));
	u[2] = (char)(0x80 | ((cp >> 6) & 0x3F));
	u[3] = (char)(0x80 | (cp & 0x3F));
	return wa_sb_append(sb, u, 4);
}

typedef struct wa_html_entity {
	const char *name;
	uint32_t cp;
} wa_html_entity;

static const wa_html_entity k_html_entities[] = {
	{"amp", 0x0026},
	{"lt", 0x003C},
	{"gt", 0x003E},
	{"quot", 0x0022},
	{"apos", 0x0027},
	{"nbsp", 0x00A0},
	{"iexcl", 0x00A1},
	{"cent", 0x00A2},
	{"pound", 0x00A3},
	{"curren", 0x00A4},
	{"yen", 0x00A5},
	{"brvbar", 0x00A6},
	{"sect", 0x00A7},
	{"uml", 0x00A8},
	{"copy", 0x00A9},
	{"ordf", 0x00AA},
	{"laquo", 0x00AB},
	{"not", 0x00AC},
	{"shy", 0x00AD},
	{"reg", 0x00AE},
	{"macr", 0x00AF},
	{"deg", 0x00B0},
	{"plusmn", 0x00B1},
	{"sup2", 0x00B2},
	{"sup3", 0x00B3},
	{"acute", 0x00B4},
	{"micro", 0x00B5},
	{"para", 0x00B6},
	{"middot", 0x00B7},
	{"cedil", 0x00B8},
	{"sup1", 0x00B9},
	{"ordm", 0x00BA},
	{"raquo", 0x00BB},
	{"frac14", 0x00BC},
	{"frac12", 0x00BD},
	{"frac34", 0x00BE},
	{"iquest", 0x00BF},
	{"times", 0x00D7},
	{"divide", 0x00F7},
	{"ensp", 0x2002},
	{"emsp", 0x2003},
	{"thinsp", 0x2009},
	{"zwnj", 0x200C},
	{"zwj", 0x200D},
	{"lrm", 0x200E},
	{"rlm", 0x200F},
	{"ndash", 0x2013},
	{"mdash", 0x2014},
	{"lsquo", 0x2018},
	{"rsquo", 0x2019},
	{"sbquo", 0x201A},
	{"ldquo", 0x201C},
	{"rdquo", 0x201D},
	{"bdquo", 0x201E},
	{"dagger", 0x2020},
	{"Dagger", 0x2021},
	{"bull", 0x2022},
	{"hellip", 0x2026},
	{"permil", 0x2030},
	{"prime", 0x2032},
	{"Prime", 0x2033},
	{"lsaquo", 0x2039},
	{"rsaquo", 0x203A},
	{"euro", 0x20AC},
	{"trade", 0x2122},
	{"larr", 0x2190},
	{"uarr", 0x2191},
	{"rarr", 0x2192},
	{"darr", 0x2193},
	{"harr", 0x2194},
	{"minus", 0x2212},
	{"radic", 0x221A},
	{"infin", 0x221E},
	{"asymp", 0x2248},
	{"ne", 0x2260},
	{"le", 0x2264},
	{"ge", 0x2265},
	{"spades", 0x2660},
	{"clubs", 0x2663},
	{"hearts", 0x2665},
	{"diams", 0x2666},
};

static int wa_lookup_html_entity(const char *name, size_t len, uint32_t *out_cp) {
	size_t count = sizeof(k_html_entities) / sizeof(k_html_entities[0]);
	for (size_t i = 0; i < count; i++) {
		const char *n = k_html_entities[i].name;
		if (strlen(n) == len && memcmp(n, name, len) == 0) {
			*out_cp = k_html_entities[i].cp;
			return 1;
		}
	}
	return 0;
}

int rw_webapi_html_decode_entities(const char *in,
                                   size_t in_len,
                                   char **out,
                                   size_t *out_len) {
	if (!out || !out_len) return -1;
	*out = NULL;
	*out_len = 0;
	if (!in && in_len > 0) return -1;

	wa_strbuf sb = {0};
	if (wa_sb_reserve(&sb, in_len + 1) != 0) return -1;

	size_t i = 0;
	while (i < in_len) {
		if (in[i] == '&') {
			size_t semi = i + 1;
			size_t max_scan = i + 32;
			if (max_scan > in_len) max_scan = in_len;
			while (semi < max_scan && in[semi] != ';' && in[semi] != '&') {
				semi++;
			}
			if (semi < max_scan && in[semi] == ';' && semi > i + 1) {
				const char *tok = in + i + 1;
				size_t tlen = semi - (i + 1);
				if (tok[0] == '#' && tlen >= 2) {
					int is_hex = (tok[1] == 'x' || tok[1] == 'X');
					size_t dstart = is_hex ? 2 : 1;
					if (dstart < tlen) {
						uint64_t val = 0;
						int valid = 1;
						for (size_t k = dstart; k < tlen; k++) {
							unsigned char ch = (unsigned char)tok[k];
							int d = is_hex ? wa_hex_val(ch) : ((ch >= '0' && ch <= '9') ? (int)(ch - '0') : -1);
							if (d < 0) {
								valid = 0;
								break;
							}
							if (val <= 0x10FFFFu) {
								val = val * (is_hex ? 16u : 10u) + (uint64_t)d;
							}
						}
						if (valid) {
							uint32_t cp = (val > 0x10FFFFu) ? 0xFFFDu : (uint32_t)val;
							if (wa_sb_append_utf8_cp(&sb, cp) != 0) {
								wa_sb_free(&sb);
								return -1;
							}
							i = semi + 1;
							continue;
						}
					}
				} else {
					uint32_t cp = 0;
					if (wa_lookup_html_entity(tok, tlen, &cp)) {
						if (wa_sb_append_utf8_cp(&sb, cp) != 0) {
							wa_sb_free(&sb);
							return -1;
						}
						i = semi + 1;
						continue;
					}
				}
			}
		}
		if (wa_sb_append(&sb, in + i, 1) != 0) {
			wa_sb_free(&sb);
			return -1;
		}
		i++;
	}

	if (!sb.data) {
		sb.data = (char *)malloc(1);
		if (!sb.data) return -1;
		sb.data[0] = '\0';
		sb.len = 0;
	}
	*out = sb.data;
	*out_len = sb.len;
	return 0;
}

int rw_webapi_wire_frame_pack(uint8_t opcode,
                              uint16_t seq,
                              uint8_t flags,
                              const uint8_t *payload,
                              size_t payload_len,
                              int compress,
                              uint8_t **out_frame,
                              size_t *out_len) {
	if (!out_frame || !out_len) return -1;
	*out_frame = NULL;
	*out_len = 0;
	if (!payload && payload_len > 0) return -1;
	if (payload_len > 0xFFFFFFFFu) return -1;

	uint8_t out_flags = (uint8_t)(flags & (uint8_t)~RW_WIRE_FLAG_LZ4);
	const uint8_t *body = payload;
	size_t body_len = payload_len;
	uint8_t *comp = NULL;
	size_t comp_len = 0;
	int used_lz4 = 0;

	if (compress && payload_len > 0) {
		if (rw_vdom_lz4_compress_c(payload, payload_len, &comp, &comp_len) == 0 &&
		    comp != NULL && comp_len < payload_len) {
			body = comp;
			body_len = comp_len;
			out_flags |= (uint8_t)RW_WIRE_FLAG_LZ4;
			used_lz4 = 1;
		}
	}

	uint8_t *frame = (uint8_t *)malloc(RW_WIRE_HEADER_BYTES + body_len);
	if (!frame) {
		if (comp) rw_native_free_buf(comp, comp_len);
		return -1;
	}
	frame[0] = (uint8_t)RW_WIRE_MAGIC_0;
	frame[1] = (uint8_t)RW_WIRE_MAGIC_1;
	frame[2] = (uint8_t)RW_WIRE_VERSION;
	frame[3] = out_flags;
	frame[4] = opcode;
	frame[5] = 0;
	frame[6] = (uint8_t)(seq & 0xffu);
	frame[7] = (uint8_t)((seq >> 8) & 0xffu);
	uint32_t raw_len = (uint32_t)payload_len;
	frame[8] = (uint8_t)(raw_len & 0xffu);
	frame[9] = (uint8_t)((raw_len >> 8) & 0xffu);
	frame[10] = (uint8_t)((raw_len >> 16) & 0xffu);
	frame[11] = (uint8_t)((raw_len >> 24) & 0xffu);
	if (body_len > 0) {
		memcpy(frame + RW_WIRE_HEADER_BYTES, body, body_len);
	}
	if (used_lz4 || comp) {
		rw_native_free_buf(comp, comp_len);
	}

	*out_frame = frame;
	*out_len = RW_WIRE_HEADER_BYTES + body_len;
	return 0;
}

int rw_webapi_wire_frame_unpack(const uint8_t *frame,
                                size_t frame_len,
                                uint8_t *out_opcode,
                                uint16_t *out_seq,
                                uint8_t *out_flags,
                                uint8_t **out_payload,
                                size_t *out_payload_len) {
	if (!frame || !out_payload || !out_payload_len) return -1;
	*out_payload = NULL;
	*out_payload_len = 0;
	if (frame_len < RW_WIRE_HEADER_BYTES) return -1;
	if (frame[0] != RW_WIRE_MAGIC_0 || frame[1] != RW_WIRE_MAGIC_1) return -1;
	if (frame[2] != RW_WIRE_VERSION) return -1;

	uint8_t flags = frame[3];
	uint8_t opcode = frame[4];
	uint16_t seq = (uint16_t)((uint16_t)frame[6] | ((uint16_t)frame[7] << 8));
	uint32_t raw_len = (uint32_t)frame[8] |
	                   ((uint32_t)frame[9] << 8) |
	                   ((uint32_t)frame[10] << 16) |
	                   ((uint32_t)frame[11] << 24);
	const uint8_t *body = frame + RW_WIRE_HEADER_BYTES;
	size_t body_len = frame_len - RW_WIRE_HEADER_BYTES;

	uint8_t *decoded = NULL;
	if ((flags & RW_WIRE_FLAG_LZ4) != 0) {
		uint8_t *rptr = NULL;
		size_t rlen = 0;
		size_t max_out = raw_len > 0 ? (size_t)raw_len : 1024;
		if (rw_vdom_lz4_decompress_c(body, body_len, max_out, &rptr, &rlen) != 0) {
			return -1;
		}
		if (rlen != (size_t)raw_len) {
			rw_native_free_buf(rptr, rlen);
			return -1;
		}
		decoded = (uint8_t *)malloc(rlen > 0 ? rlen : 1);
		if (!decoded) {
			rw_native_free_buf(rptr, rlen);
			return -1;
		}
		if (rlen > 0 && rptr) memcpy(decoded, rptr, rlen);
		rw_native_free_buf(rptr, rlen);
		*out_payload_len = rlen;
	} else {
		if (body_len != (size_t)raw_len) return -1;
		decoded = (uint8_t *)malloc(body_len > 0 ? body_len : 1);
		if (!decoded) return -1;
		if (body_len > 0) memcpy(decoded, body, body_len);
		*out_payload_len = body_len;
	}

	if (out_opcode) *out_opcode = opcode;
	if (out_seq) *out_seq = seq;
	if (out_flags) *out_flags = flags;
	*out_payload = decoded;
	return 0;
}
