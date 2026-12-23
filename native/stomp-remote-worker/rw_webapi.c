#include "rw_webapi.h"

#include <curl/curl.h>
#include <errno.h>
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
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

int rw_ws_open(rw_ws_manager *mgr,
               int64_t ws_id,
               const char *url,
               const char *protocols_csv) {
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
	st->vp_fps = 30;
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
	fprintf(stderr, "[rw-webapi] raf_request #%llu id=%lld\n",
	        (unsigned long long)n, (long long)id);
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
	int64_t interval = 1000 / (int64_t)(st->vp_fps > 0 ? st->vp_fps : 30);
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
	int64_t interval = 1000 / (int64_t)(st->vp_fps > 0 ? st->vp_fps : 30);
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
	st->last_raf_ms = now_ms;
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
