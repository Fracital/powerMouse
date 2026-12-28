#include "rw_fetch.h"
#include "rw_cache.h"

#include <arpa/inet.h>
#include <ctype.h>
#include <curl/curl.h>
#include <netdb.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>

static _Atomic long long g_proxy_down_until_ms = 0;

/* Shared libcurl DNS cache across all rw_fetch handles.
 * Do NOT share CURL_LOCK_DATA_SSL_SESSION across g_curlm (curl_multi_perform)
 * and concurrent rw_fetch_stream (curl_easy_perform) threads: OpenSSL 3
 * SSL_SESSION/SSL_CTX lifetimes across independent multi/easy handles race and
 * corrupt the heap (free(): invalid pointer in SSL_CTX_free/X509_STORE_free).
 * Handles inside g_curlm already share g_curlm's single-threaded TLS session
 * cache, DNS cache, and HTTP/2 connection pool natively. */
static pthread_once_t g_curl_share_once = PTHREAD_ONCE_INIT;
static CURLSH *g_curl_share = NULL;
static pthread_mutex_t g_curl_share_locks[CURL_LOCK_DATA_LAST];

static _Atomic int g_curl_global_init_rc = -1;

__attribute__((constructor))
static void rw_curl_global_init_ctor(void) {
	CURLcode rc = curl_global_init(CURL_GLOBAL_DEFAULT);
	atomic_store(&g_curl_global_init_rc, (int)rc);
}

static void rw_curl_share_lock_cb(CURL *handle,
                                  curl_lock_data data,
                                  curl_lock_access access,
                                  void *userptr) {
	(void)handle;
	(void)access;
	(void)userptr;
	if ((int)data >= 0 && data < CURL_LOCK_DATA_LAST) {
		pthread_mutex_lock(&g_curl_share_locks[data]);
	}
}

static void rw_curl_share_unlock_cb(CURL *handle,
                                    curl_lock_data data,
                                    void *userptr) {
	(void)handle;
	(void)userptr;
	if ((int)data >= 0 && data < CURL_LOCK_DATA_LAST) {
		pthread_mutex_unlock(&g_curl_share_locks[data]);
	}
}

static void rw_curl_share_init_once(void) {
	if (atomic_load(&g_curl_global_init_rc) != CURLE_OK) return;
	for (int i = 0; i < CURL_LOCK_DATA_LAST; i++) {
		pthread_mutex_init(&g_curl_share_locks[i], NULL);
	}
	CURLSH *sh = curl_share_init();
	if (!sh) return;
	curl_share_setopt(sh, CURLSHOPT_LOCKFUNC, rw_curl_share_lock_cb);
	curl_share_setopt(sh, CURLSHOPT_UNLOCKFUNC, rw_curl_share_unlock_cb);
	curl_share_setopt(sh, CURLSHOPT_SHARE, CURL_LOCK_DATA_DNS);
	g_curl_share = sh;
}

static CURLSH *rw_get_curl_share(void) {
	pthread_once(&g_curl_share_once, rw_curl_share_init_once);
	return g_curl_share;
}

/* Process-wide persistent CURLM event loop for true HTTP/2 multiplexing
 * across concurrent rw_fetch() calls (all easy handles share one CURLM
 * connection pool with CURLPIPE_MULTIPLEX + CURLOPT_PIPEWAIT). */
typedef struct rw_multi_job {
	CURL *easy;
	CURLcode rc;
	int done;
	pthread_mutex_t mu;
	pthread_cond_t cv;
	struct rw_multi_job *next;
	struct rw_multi_job *active_prev;
	struct rw_multi_job *active_next;
} rw_multi_job;

static pthread_once_t g_multi_once = PTHREAD_ONCE_INIT;
static CURLM *g_curlm = NULL;
static pthread_mutex_t g_multi_mu = PTHREAD_MUTEX_INITIALIZER;
static rw_multi_job *g_multi_head = NULL;
static rw_multi_job *g_multi_tail = NULL;
static int g_multi_ready = 0;
static pthread_t g_multi_tid;
static _Atomic int g_multi_stop = 0;

static void *rw_multi_thread_fn(void *arg) {
	(void)arg;
	rw_multi_job *active_head = NULL;

	while (!atomic_load(&g_multi_stop)) {
		rw_multi_job *batch = NULL;
		pthread_mutex_lock(&g_multi_mu);
		batch = g_multi_head;
		g_multi_head = NULL;
		g_multi_tail = NULL;
		pthread_mutex_unlock(&g_multi_mu);

		while (batch) {
			rw_multi_job *next = batch->next;
			batch->next = NULL;
			CURLMcode mc = curl_multi_add_handle(g_curlm, batch->easy);
			if (mc != CURLM_OK) {
				curl_easy_setopt(batch->easy, CURLOPT_PRIVATE, NULL);
				pthread_mutex_lock(&batch->mu);
				batch->rc = CURLE_FAILED_INIT;
				batch->done = 1;
				pthread_cond_signal(&batch->cv);
				pthread_mutex_unlock(&batch->mu);
			} else {
				batch->active_prev = NULL;
				batch->active_next = active_head;
				if (active_head) active_head->active_prev = batch;
				active_head = batch;
			}
			batch = next;
		}

		int still_running = 0;
		curl_multi_perform(g_curlm, &still_running);

		int msgs_left = 0;
		CURLMsg *msg;
		while ((msg = curl_multi_info_read(g_curlm, &msgs_left)) != NULL) {
			if (msg->msg == CURLMSG_DONE) {
				CURL *e = msg->easy_handle;
				CURLcode res = msg->data.result;
				rw_multi_job *job = NULL;
				curl_easy_getinfo(e, CURLINFO_PRIVATE, &job);
				curl_multi_remove_handle(g_curlm, e);
				curl_easy_setopt(e, CURLOPT_PRIVATE, NULL);
				if (job) {
					if (job->active_prev) job->active_prev->active_next = job->active_next;
					else if (active_head == job) active_head = job->active_next;
					if (job->active_next) job->active_next->active_prev = job->active_prev;
					job->active_prev = NULL;
					job->active_next = NULL;
					pthread_mutex_lock(&job->mu);
					job->rc = res;
					job->done = 1;
					pthread_cond_signal(&job->cv);
					pthread_mutex_unlock(&job->mu);
				}
			}
		}

		if (atomic_load(&g_multi_stop)) break;
		int numfds = 0;
		curl_multi_poll(g_curlm, NULL, 0, 500, &numfds);
	}

	/* Drain any active transfers still registered on g_curlm. */
	while (active_head) {
		rw_multi_job *act = active_head;
		active_head = act->active_next;
		if (active_head) active_head->active_prev = NULL;
		act->active_prev = NULL;
		act->active_next = NULL;
		CURL *e = act->easy;
		rw_multi_job *job = NULL;
		curl_easy_getinfo(e, CURLINFO_PRIVATE, &job);
		curl_multi_remove_handle(g_curlm, e);
		curl_easy_setopt(e, CURLOPT_PRIVATE, NULL);
		if (!job) job = act;
		pthread_mutex_lock(&job->mu);
		job->rc = CURLE_ABORTED_BY_CALLBACK;
		job->done = 1;
		pthread_cond_signal(&job->cv);
		pthread_mutex_unlock(&job->mu);
	}

	/* Drain any pending jobs so callers never hang on shutdown. */
	pthread_mutex_lock(&g_multi_mu);
	rw_multi_job *pending = g_multi_head;
	g_multi_head = NULL;
	g_multi_tail = NULL;
	pthread_mutex_unlock(&g_multi_mu);
	while (pending) {
		rw_multi_job *next = pending->next;
		pending->next = NULL;
		curl_easy_setopt(pending->easy, CURLOPT_PRIVATE, NULL);
		pthread_mutex_lock(&pending->mu);
		pending->rc = CURLE_ABORTED_BY_CALLBACK;
		pending->done = 1;
		pthread_cond_signal(&pending->cv);
		pthread_mutex_unlock(&pending->mu);
		pending = next;
	}
	return NULL;
}

static void rw_multi_init_once(void) {
	if (atomic_load(&g_curl_global_init_rc) != CURLE_OK) return;
	(void)rw_get_curl_share();
	pthread_mutex_lock(&g_multi_mu);
	if (atomic_load(&g_multi_stop)) {
		pthread_mutex_unlock(&g_multi_mu);
		return;
	}
	CURLM *m = curl_multi_init();
	if (!m) {
		pthread_mutex_unlock(&g_multi_mu);
		return;
	}
	curl_multi_setopt(m, CURLMOPT_PIPELINING, (long)CURLPIPE_MULTIPLEX);
	curl_multi_setopt(m, CURLMOPT_MAX_HOST_CONNECTIONS, 6L);
	curl_multi_setopt(m, CURLMOPT_MAX_TOTAL_CONNECTIONS, 128L);
	curl_multi_setopt(m, CURLMOPT_MAXCONNECTS, 128L);
	g_curlm = m;

	if (pthread_create(&g_multi_tid, NULL, rw_multi_thread_fn, NULL) == 0) {
		g_multi_ready = 1;
	} else {
		curl_multi_cleanup(g_curlm);
		g_curlm = NULL;
	}
	pthread_mutex_unlock(&g_multi_mu);
}

__attribute__((destructor))
static void rw_multi_shutdown_dtor(void) {
	pthread_mutex_lock(&g_multi_mu);
	atomic_store(&g_multi_stop, 1);
	if (!g_multi_ready || !g_curlm) {
		pthread_mutex_unlock(&g_multi_mu);
		return;
	}
	CURLM *m = g_curlm;
	pthread_t tid = g_multi_tid;
	g_multi_ready = 0;
	pthread_mutex_unlock(&g_multi_mu);

	curl_multi_wakeup(m);
	pthread_join(tid, NULL);

	pthread_mutex_lock(&g_multi_mu);
	g_curlm = NULL;
	pthread_mutex_unlock(&g_multi_mu);

	curl_multi_cleanup(m);
}

static CURLcode rw_multi_perform(CURL *easy) {
	pthread_once(&g_multi_once, rw_multi_init_once);
	if (atomic_load(&g_multi_stop)) {
		return curl_easy_perform(easy);
	}
	rw_multi_job job;
	memset(&job, 0, sizeof(job));
	job.easy = easy;
	job.rc = CURLE_OK;
	job.done = 0;
	pthread_mutex_init(&job.mu, NULL);
	pthread_cond_init(&job.cv, NULL);
	curl_easy_setopt(easy, CURLOPT_PRIVATE, &job);

	pthread_mutex_lock(&g_multi_mu);
	if (!g_multi_ready || !g_curlm || atomic_load(&g_multi_stop)) {
		pthread_mutex_unlock(&g_multi_mu);
		curl_easy_setopt(easy, CURLOPT_PRIVATE, NULL);
		pthread_cond_destroy(&job.cv);
		pthread_mutex_destroy(&job.mu);
		return curl_easy_perform(easy);
	}
	if (g_multi_tail) {
		g_multi_tail->next = &job;
		g_multi_tail = &job;
	} else {
		g_multi_head = &job;
		g_multi_tail = &job;
	}
	curl_multi_wakeup(g_curlm);
	pthread_mutex_unlock(&g_multi_mu);

	pthread_mutex_lock(&job.mu);
	while (!job.done) {
		pthread_cond_wait(&job.cv, &job.mu);
	}
	CURLcode rc = job.rc;
	pthread_mutex_unlock(&job.mu);

	curl_easy_setopt(easy, CURLOPT_PRIVATE, NULL);
	pthread_cond_destroy(&job.cv);
	pthread_mutex_destroy(&job.mu);
	return rc;
}

/* Thread-safe 60s TTL cache for hairpin DNS resolution so we avoid calling
 * synchronous getaddrinfo() on every request/redirect hop. */
#define RW_HAIRPIN_CACHE_CAP 64
#define RW_HAIRPIN_CACHE_TTL_MS 60000LL

typedef struct rw_hairpin_cache_entry {
	char host[256];
	int is_hairpin;
	long long expires_ms;
} rw_hairpin_cache_entry;

static pthread_mutex_t g_hairpin_mu = PTHREAD_MUTEX_INITIALIZER;
static rw_hairpin_cache_entry g_hairpin_cache[RW_HAIRPIN_CACHE_CAP];
static size_t g_hairpin_next_slot = 0;

static long long rw_now_ms(void) {
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (long long)ts.tv_sec * 1000LL + (long long)(ts.tv_nsec / 1000000LL);
}

static int rw_parse_host_port(const char *url, char *host, size_t host_cap, int *port_out) {
	if (!url || !host || host_cap == 0 || !port_out) return -1;
	const char *p = strstr(url, "://");
	int is_https = 0;
	if (p) {
		if (strncasecmp(url, "https://", 8) == 0) is_https = 1;
		p += 3;
	} else {
		p = url;
	}
	const char *slash = strpbrk(p, "/?#");
	size_t auth_len = slash ? (size_t)(slash - p) : strlen(p);
	const char *at = memrchr(p, '@', auth_len);
	if (at) {
		auth_len -= (size_t)((at + 1) - p);
		p = at + 1;
	}
	if (auth_len == 0) return -1;
	if (p[0] == '[') {
		const char *rb = memchr(p, ']', auth_len);
		if (!rb) return -1;
		size_t hlen = (size_t)(rb - (p + 1));
		if (hlen >= host_cap) return -1;
		memcpy(host, p + 1, hlen);
		host[hlen] = '\0';
		*port_out = (rb + 1 < p + auth_len && rb[1] == ':') ? atoi(rb + 2) : (is_https ? 443 : 80);
		return 0;
	}
	const char *colon = memchr(p, ':', auth_len);
	size_t hlen = colon ? (size_t)(colon - p) : auth_len;
	if (hlen == 0 || hlen >= host_cap) return -1;
	memcpy(host, p, hlen);
	host[hlen] = '\0';
	*port_out = colon ? atoi(colon + 1) : (is_https ? 443 : 80);
	if (*port_out <= 0 || *port_out > 65535) *port_out = is_https ? 443 : 80;
	return 0;
}

typedef struct rw_internal_route {
	char pattern[256];
	int match_port;
	char target_host[128];
} rw_internal_route;

#define RW_MAX_INTERNAL_ROUTES 64
static rw_internal_route g_internal_routes[RW_MAX_INTERNAL_ROUTES];
static size_t g_internal_route_count = 0;
static int g_internal_routes_loaded = 0;

static void rw_load_internal_routes_locked(void) {
	if (g_internal_routes_loaded) return;
	g_internal_routes_loaded = 1;
	const char *conf = getenv("STOMP_REMOTE_HOLYWISP_CONF");
	if (!conf || !*conf) conf = "/etc/abulxt/holywisp.conf";
	FILE *fp = fopen(conf, "r");
	if (!fp) return;
	char line[512];
	while (fgets(line, sizeof(line), fp) && g_internal_route_count < RW_MAX_INTERNAL_ROUTES) {
		char *p = line;
		while (*p == ' ' || *p == '\t') p++;
		if (strncmp(p, "internal-route", 14) != 0) continue;
		p += 14;
		while (*p == ' ' || *p == '\t') p++;
		if (*p != '=') continue;
		p++;
		while (*p == ' ' || *p == '\t') p++;
		char *arrow = strstr(p, "->");
		if (!arrow) continue;
		char *lhs_end = arrow;
		while (lhs_end > p && (lhs_end[-1] == ' ' || lhs_end[-1] == '\t')) lhs_end--;
		size_t lhs_len = (size_t)(lhs_end - p);
		if (lhs_len == 0 || lhs_len >= 256) continue;
		char lhs[256];
		memcpy(lhs, p, lhs_len);
		lhs[lhs_len] = '\0';

		char *rhs = arrow + 2;
		while (*rhs == ' ' || *rhs == '\t') rhs++;
		char *rhs_end = rhs + strlen(rhs);
		while (rhs_end > rhs && (rhs_end[-1] == ' ' || rhs_end[-1] == '\t' || rhs_end[-1] == '\r' || rhs_end[-1] == '\n')) rhs_end--;
		size_t rhs_len = (size_t)(rhs_end - rhs);
		if (rhs_len == 0 || rhs_len >= 128) continue;
		char rhs_buf[128];
		memcpy(rhs_buf, rhs, rhs_len);
		rhs_buf[rhs_len] = '\0';

		int match_port = 0;
		char *lcol = strrchr(lhs, ':');
		if (lcol && lcol[1] != '\0') {
			match_port = atoi(lcol + 1);
			*lcol = '\0';
		}
		char *rcol = strrchr(rhs_buf, ':');
		if (rcol) *rcol = '\0';
		if (!lhs[0] || !rhs_buf[0]) continue;

		rw_internal_route *rt = &g_internal_routes[g_internal_route_count++];
		snprintf(rt->pattern, sizeof(rt->pattern), "%s", lhs);
		rt->match_port = match_port;
		snprintf(rt->target_host, sizeof(rt->target_host), "%s", rhs_buf);
	}
	fclose(fp);
}

static int rw_match_internal_route(const char *host, int port, char *target_out, size_t target_cap) {
	int found = 0;
	size_t host_len = strlen(host);
	pthread_mutex_lock(&g_hairpin_mu);
	rw_load_internal_routes_locked();
	for (size_t i = 0; i < g_internal_route_count; i++) {
		const rw_internal_route *rt = &g_internal_routes[i];
		if (rt->match_port != 0 && rt->match_port != port) continue;
		int match = 0;
		if (rt->pattern[0] == '*' && rt->pattern[1] == '.') {
			const char *suffix = rt->pattern + 1; /* includes leading '.' */
			size_t slen = strlen(suffix);
			if (host_len > slen && strcasecmp(host + host_len - slen, suffix) == 0) {
				match = 1;
			}
		} else if (strcasecmp(host, rt->pattern) == 0) {
			match = 1;
		}
		if (match) {
			snprintf(target_out, target_cap, "%s", rt->target_host);
			found = 1;
			break;
		}
	}
	pthread_mutex_unlock(&g_hairpin_mu);
	return found;
}

static struct curl_slist *rw_build_hairpin_resolve(const char *url) {
	char host[256];
	int port = 443;
	if (rw_parse_host_port(url, host, sizeof(host), &port) != 0) return NULL;

	/* Honor holyWisp internal-route entries (for example roblox.in.net -> 127.0.0.1)
	 * so Remote mode can reach local-only edge sites without public DNS. */
	char target_ip[128];
	if (rw_match_internal_route(host, port, target_ip, sizeof(target_ip))) {
		char entry[400];
		snprintf(entry, sizeof(entry), "%s:%d:%s", host, port, target_ip);
		return curl_slist_append(NULL, entry);
	}

	const char *hp_env = getenv("STOMP_REMOTE_HAIRPIN_IP");
	if (!hp_env || !*hp_env) return NULL;

	long long now = rw_now_ms();
	int cached_hit = 0;
	int match = 0;
	pthread_mutex_lock(&g_hairpin_mu);
	for (size_t i = 0; i < RW_HAIRPIN_CACHE_CAP; i++) {
		if (g_hairpin_cache[i].expires_ms > now &&
		    g_hairpin_cache[i].host[0] &&
		    strcasecmp(g_hairpin_cache[i].host, host) == 0) {
			match = g_hairpin_cache[i].is_hairpin;
			cached_hit = 1;
			break;
		}
	}
	pthread_mutex_unlock(&g_hairpin_mu);

	if (!cached_hit) {
		struct addrinfo hints, *res = NULL;
		memset(&hints, 0, sizeof(hints));
		hints.ai_family = AF_INET;
		hints.ai_socktype = SOCK_STREAM;
		if (getaddrinfo(host, NULL, &hints, &res) != 0 || !res) return NULL;
		for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
			char ipbuf[INET_ADDRSTRLEN];
			struct sockaddr_in *sin = (struct sockaddr_in *)ai->ai_addr;
			if (inet_ntop(AF_INET, &sin->sin_addr, ipbuf, sizeof(ipbuf))) {
				const char *tok = hp_env;
				while (*tok) {
					while (*tok == ',' || *tok == ' ') tok++;
					const char *end = tok;
					while (*end && *end != ',' && *end != ' ') end++;
					size_t tlen = (size_t)(end - tok);
					if (tlen > 0 && strlen(ipbuf) == tlen && strncmp(ipbuf, tok, tlen) == 0) {
						match = 1;
						break;
					}
					tok = end;
				}
				if (match) break;
			}
		}
		freeaddrinfo(res);

		pthread_mutex_lock(&g_hairpin_mu);
		size_t slot = RW_HAIRPIN_CACHE_CAP;
		for (size_t i = 0; i < RW_HAIRPIN_CACHE_CAP; i++) {
			if (g_hairpin_cache[i].host[0] &&
			    strcasecmp(g_hairpin_cache[i].host, host) == 0) {
				slot = i;
				break;
			}
		}
		if (slot == RW_HAIRPIN_CACHE_CAP) {
			slot = g_hairpin_next_slot;
			g_hairpin_next_slot = (g_hairpin_next_slot + 1) % RW_HAIRPIN_CACHE_CAP;
		}
		snprintf(g_hairpin_cache[slot].host, sizeof(g_hairpin_cache[slot].host), "%s", host);
		g_hairpin_cache[slot].is_hairpin = match;
		g_hairpin_cache[slot].expires_ms = now + RW_HAIRPIN_CACHE_TTL_MS;
		pthread_mutex_unlock(&g_hairpin_mu);
	}

	if (!match) return NULL;
	char entry[320];
	snprintf(entry, sizeof(entry), "%s:%d:127.0.0.1", host, port);
	return curl_slist_append(NULL, entry);
}

typedef struct rw_cookie {
	char *name;
	char *value;
	char *domain; /* lower-case, no leading dot */
	char *path;
	int http_only;
	int secure;
	int host_only;
	int same_site;   /* 0 = unspecified, 1 = Lax, 2 = Strict, 3 = None */
	int partitioned; /* 0 or 1 */
	long long expires; /* unix epoch seconds; 0 = session cookie */
} rw_cookie;

typedef struct rw_kv_entry {
	char *origin;
	char *key;
	char *value;
} rw_kv_entry;

struct rw_session_store {
	pthread_mutex_t mu;
	rw_cookie *cookies;
	size_t cookie_count;
	size_t cookie_cap;
	rw_kv_entry *local_storage;
	size_t local_count;
	size_t local_cap;
	rw_kv_entry *session_storage;
	size_t session_count;
	size_t session_cap;
};

static char *rw_strdup(const char *s) {
	if (!s) return NULL;
	size_t len = strlen(s);
	char *out = (char *)malloc(len + 1);
	if (!out) return NULL;
	memcpy(out, s, len + 1);
	return out;
}

static char *rw_strndup(const char *s, size_t n) {
	if (!s) return NULL;
	char *out = (char *)malloc(n + 1);
	if (!out) return NULL;
	memcpy(out, s, n);
	out[n] = '\0';
	return out;
}

static char *rw_encode_url_spaces(const char *url) {
	if (!url) return NULL;
	const char *sp = strchr(url, ' ');
	if (!sp) return rw_strdup(url);
	size_t spaces = 0;
	for (const char *p = sp; *p; p++) {
		if (*p == ' ') spaces++;
	}
	size_t len = strlen(url);
	char *out = (char *)malloc(len + spaces * 2 + 1);
	if (!out) return NULL;
	char *dst = out;
	for (const char *p = url; *p; p++) {
		if (*p == ' ') {
			dst[0] = '%';
			dst[1] = '2';
			dst[2] = '0';
			dst += 3;
		} else {
			*dst++ = *p;
		}
	}
	*dst = '\0';
	return out;
}

static void rw_str_lower(char *s) {
	if (!s) return;
	for (; *s; s++) {
		*s = (char)tolower((unsigned char)*s);
	}
}

static char *rw_trim(char *s) {
	while (*s && isspace((unsigned char)*s)) s++;
	size_t len = strlen(s);
	while (len > 0 && isspace((unsigned char)s[len - 1])) {
		s[--len] = '\0';
	}
	return s;
}

static void rw_cookie_free(rw_cookie *c) {
	free(c->name);
	free(c->value);
	free(c->domain);
	free(c->path);
	memset(c, 0, sizeof(*c));
}

static void rw_kv_free(rw_kv_entry *e) {
	free(e->origin);
	free(e->key);
	free(e->value);
	memset(e, 0, sizeof(*e));
}

static int rw_parse_url_parts(const char *url,
                              char **out_scheme,
                              char **out_host,
                              char **out_path) {
	*out_scheme = NULL;
	*out_host = NULL;
	*out_path = NULL;
	if (!url) return -1;

	const char *sep = strstr(url, "://");
	if (!sep) return -1;
	*out_scheme = rw_strndup(url, (size_t)(sep - url));
	if (!*out_scheme) return -1;
	rw_str_lower(*out_scheme);

	const char *host_start = sep + 3;
	const char *path_start = strpbrk(host_start, "/?#");
	const char *host_end = path_start ? path_start : host_start + strlen(host_start);

	/* Strip userinfo if present. */
	const char *at = memchr(host_start, '@', (size_t)(host_end - host_start));
	if (at) host_start = at + 1;

	/* Strip port (handling IPv6 brackets). */
	const char *name_end = host_end;
	if (host_start < host_end && *host_start == '[') {
		const char *rb = memchr(host_start, ']', (size_t)(host_end - host_start));
		if (rb) name_end = rb + 1;
	} else {
		const char *colon = memchr(host_start, ':', (size_t)(host_end - host_start));
		if (colon) name_end = colon;
	}

	*out_host = rw_strndup(host_start, (size_t)(name_end - host_start));
	if (!*out_host) {
		free(*out_scheme);
		*out_scheme = NULL;
		return -1;
	}
	rw_str_lower(*out_host);

	if (path_start && *path_start == '/') {
		const char *end = strpbrk(path_start, "?#");
		size_t plen = end ? (size_t)(end - path_start) : strlen(path_start);
		*out_path = rw_strndup(path_start, plen);
	} else {
		*out_path = rw_strdup("/");
	}
	if (!*out_path) {
		free(*out_scheme);
		free(*out_host);
		*out_scheme = NULL;
		*out_host = NULL;
		return -1;
	}
	return 0;
}

static char *rw_default_cookie_path(const char *req_path) {
	if (!req_path || req_path[0] != '/') return rw_strdup("/");
	const char *last_slash = strrchr(req_path, '/');
	if (!last_slash || last_slash == req_path) return rw_strdup("/");
	return rw_strndup(req_path, (size_t)(last_slash - req_path));
}

static int rw_domain_matches(const char *host, const char *domain, int host_only) {
	if (!host || !domain || !domain[0]) return 0;
	if (strcmp(host, domain) == 0) return 1;
	if (host_only) return 0;
	size_t hlen = strlen(host);
	size_t dlen = strlen(domain);
	if (hlen <= dlen) return 0;
	if (host[hlen - dlen - 1] != '.') return 0;
	return strcmp(host + (hlen - dlen), domain) == 0;
}

static int rw_path_matches(const char *req_path, const char *cookie_path) {
	if (!req_path || !cookie_path) return 0;
	size_t rlen = strlen(req_path);
	size_t clen = strlen(cookie_path);
	if (rlen < clen) return 0;
	if (strncmp(req_path, cookie_path, clen) != 0) return 0;
	if (rlen == clen) return 1;
	if (clen > 0 && cookie_path[clen - 1] == '/') return 1;
	return req_path[clen] == '/';
}

static long long rw_parse_http_date(const char *s) {
	if (!s || !*s) return 0;
	const char *fmts[] = {
		"%a, %d %b %Y %H:%M:%S GMT",
		"%a, %d-%b-%Y %H:%M:%S GMT",
		"%A, %d-%b-%y %H:%M:%S GMT",
		"%a %b %d %H:%M:%S %Y",
	};
	for (size_t i = 0; i < sizeof(fmts) / sizeof(fmts[0]); i++) {
		struct tm tmv;
		memset(&tmv, 0, sizeof(tmv));
		char *end = strptime(s, fmts[i], &tmv);
		if (end) {
			return (long long)timegm(&tmv);
		}
	}
	return 0;
}

rw_session_store *rw_session_store_create(void) {
	rw_session_store *s = (rw_session_store *)calloc(1, sizeof(*s));
	if (!s) return NULL;
	pthread_mutex_init(&s->mu, NULL);
	return s;
}

void rw_session_store_free(rw_session_store *store) {
	if (!store) return;
	pthread_mutex_lock(&store->mu);
	for (size_t i = 0; i < store->cookie_count; i++) {
		rw_cookie_free(&store->cookies[i]);
	}
	free(store->cookies);
	for (size_t i = 0; i < store->local_count; i++) {
		rw_kv_free(&store->local_storage[i]);
	}
	free(store->local_storage);
	for (size_t i = 0; i < store->session_count; i++) {
		rw_kv_free(&store->session_storage[i]);
	}
	free(store->session_storage);
	pthread_mutex_unlock(&store->mu);
	pthread_mutex_destroy(&store->mu);
	free(store);
}

int rw_session_store_set_cookie_header(rw_session_store *store,
                                       const char *url,
                                       const char *set_cookie) {
	if (!store || !url || !set_cookie) return -1;

	char *scheme = NULL, *host = NULL, *req_path = NULL;
	if (rw_parse_url_parts(url, &scheme, &host, &req_path) != 0) {
		return -1;
	}

	char *copy = rw_strdup(set_cookie);
	if (!copy) {
		free(scheme);
		free(host);
		free(req_path);
		return -1;
	}

	char *save = NULL;
	char *part = strtok_r(copy, ";", &save);
	if (!part) {
		free(copy);
		free(scheme);
		free(host);
		free(req_path);
		return -1;
	}

	part = rw_trim(part);
	char *eq = strchr(part, '=');
	if (!eq || eq == part) {
		free(copy);
		free(scheme);
		free(host);
		free(req_path);
		return -1;
	}
	*eq = '\0';
	char *name = rw_trim(part);
	char *value = rw_trim(eq + 1);
	if (!*name) {
		free(copy);
		free(scheme);
		free(host);
		free(req_path);
		return -1;
	}

	rw_cookie c;
	memset(&c, 0, sizeof(c));
	c.name = rw_strdup(name);
	c.value = rw_strdup(value);
	c.domain = rw_strdup(host);
	c.path = rw_default_cookie_path(req_path);
	c.host_only = 1;

	int has_max_age = 0;
	long long now = (long long)time(NULL);

	while ((part = strtok_r(NULL, ";", &save)) != NULL) {
		part = rw_trim(part);
		if (!*part) continue;
		char *aeq = strchr(part, '=');
		char *aname = part;
		char *aval = NULL;
		if (aeq) {
			*aeq = '\0';
			aname = rw_trim(part);
			aval = rw_trim(aeq + 1);
		}
		if (strcasecmp(aname, "httponly") == 0) {
			c.http_only = 1;
		} else if (strcasecmp(aname, "secure") == 0) {
			c.secure = 1;
		} else if (strcasecmp(aname, "domain") == 0 && aval && *aval) {
			const char *d = aval;
			while (*d == '.') d++;
			char *dl = rw_strdup(d);
			if (dl) {
				rw_str_lower(dl);
				if (rw_domain_matches(host, dl, 0)) {
					free(c.domain);
					c.domain = dl;
					c.host_only = 0;
				} else {
					free(dl);
					/* Reject cookies for unrelated domains. */
					rw_cookie_free(&c);
					free(copy);
					free(scheme);
					free(host);
					free(req_path);
					return -1;
				}
			}
		} else if (strcasecmp(aname, "path") == 0 && aval && aval[0] == '/') {
			free(c.path);
			c.path = rw_strdup(aval);
		} else if (strcasecmp(aname, "max-age") == 0 && aval && *aval) {
			long long ma = strtoll(aval, NULL, 10);
			has_max_age = 1;
			if (ma <= 0) {
				c.expires = 1; /* expired immediately */
			} else {
				c.expires = now + ma;
			}
		} else if (strcasecmp(aname, "expires") == 0 && aval && !has_max_age) {
			long long exp = rw_parse_http_date(aval);
			if (exp > 0) c.expires = exp;
		} else if (strcasecmp(aname, "samesite") == 0 && aval && *aval) {
			if (strcasecmp(aval, "lax") == 0) {
				c.same_site = 1;
			} else if (strcasecmp(aval, "strict") == 0) {
				c.same_site = 2;
			} else if (strcasecmp(aval, "none") == 0) {
				c.same_site = 3;
			}
		} else if (strcasecmp(aname, "partitioned") == 0) {
			c.partitioned = 1;
		}
	}

	free(copy);
	free(scheme);
	free(host);
	free(req_path);

	/* Chrome rejects SameSite=None and Partitioned cookies without Secure. */
	if ((c.same_site == 3 || c.partitioned) && !c.secure) {
		rw_cookie_free(&c);
		return -1;
	}

	int expired = (c.expires > 0 && c.expires <= now);

	pthread_mutex_lock(&store->mu);
	size_t found = store->cookie_count;
	for (size_t i = 0; i < store->cookie_count; i++) {
		rw_cookie *e = &store->cookies[i];
		if (strcmp(e->name, c.name) == 0 &&
		    strcmp(e->domain, c.domain) == 0 &&
		    strcmp(e->path, c.path) == 0) {
			found = i;
			break;
		}
	}

	if (expired) {
		if (found < store->cookie_count) {
			rw_cookie_free(&store->cookies[found]);
			if (found + 1 < store->cookie_count) {
				store->cookies[found] = store->cookies[store->cookie_count - 1];
			}
			store->cookie_count--;
		}
		rw_cookie_free(&c);
	} else if (found < store->cookie_count) {
		rw_cookie_free(&store->cookies[found]);
		store->cookies[found] = c;
	} else {
		if (store->cookie_count == store->cookie_cap) {
			size_t ncap = store->cookie_cap ? store->cookie_cap * 2 : 16;
			rw_cookie *nc = (rw_cookie *)realloc(store->cookies, ncap * sizeof(*nc));
			if (!nc) {
				rw_cookie_free(&c);
				pthread_mutex_unlock(&store->mu);
				return -1;
			}
			store->cookies = nc;
			store->cookie_cap = ncap;
		}
		store->cookies[store->cookie_count++] = c;
	}
	pthread_mutex_unlock(&store->mu);
	return 0;
}

static int rw_cookie_header_contains_name(const char *cookie_hdr, const char *name) {
	if (!cookie_hdr || !*cookie_hdr || !name || !*name) return 0;
	size_t nlen = strlen(name);
	const char *p = cookie_hdr;
	while (*p) {
		while (*p && (isspace((unsigned char)*p) || *p == ';')) p++;
		if (!*p) break;
		const char *eq = strchr(p, '=');
		const char *semi = strchr(p, ';');
		if (!semi) semi = p + strlen(p);
		if (eq && eq < semi) {
			size_t klen = (size_t)(eq - p);
			while (klen > 0 && isspace((unsigned char)p[klen - 1])) klen--;
			if (klen == nlen && strncmp(p, name, nlen) == 0) {
				return 1;
			}
		}
		p = semi;
	}
	return 0;
}

char *rw_session_store_build_cookie_header(rw_session_store *store,
                                           const char *url,
                                           const char *caller_cookie) {
	size_t cap = (caller_cookie ? strlen(caller_cookie) : 0) + 256;
	char *buf = (char *)malloc(cap);
	if (!buf) return NULL;
	size_t len = 0;
	buf[0] = '\0';

	if (caller_cookie && *caller_cookie) {
		size_t clen = strlen(caller_cookie);
		memcpy(buf, caller_cookie, clen + 1);
		len = clen;
	}

	if (!store || !url) return buf;

	char *scheme = NULL, *host = NULL, *req_path = NULL;
	if (rw_parse_url_parts(url, &scheme, &host, &req_path) != 0) {
		return buf;
	}
	int is_https = (strcmp(scheme, "https") == 0);
	long long now = (long long)time(NULL);

	pthread_mutex_lock(&store->mu);
	size_t match_count = 0;
	size_t *matches = store->cookie_count
	                      ? (size_t *)malloc(store->cookie_count * sizeof(*matches))
	                      : NULL;
	for (size_t i = 0; i < store->cookie_count; i++) {
		rw_cookie *c = &store->cookies[i];
		if (c->expires > 0 && c->expires <= now) continue;
		if (c->secure && !is_https) continue;
		if (!rw_domain_matches(host, c->domain, c->host_only)) continue;
		if (!rw_path_matches(req_path, c->path)) continue;
		if (rw_cookie_header_contains_name(caller_cookie, c->name)) continue;
		if (matches) matches[match_count++] = i;
	}
	/* RFC 6265 section 5.4: longer cookie paths come first. */
	for (size_t i = 1; i < match_count; i++) {
		size_t key_idx = matches[i];
		size_t key_plen = strlen(store->cookies[key_idx].path);
		size_t j = i;
		while (j > 0 && strlen(store->cookies[matches[j - 1]].path) < key_plen) {
			matches[j] = matches[j - 1];
			j--;
		}
		matches[j] = key_idx;
	}
	for (size_t m = 0; m < match_count; m++) {
		rw_cookie *c = &store->cookies[matches[m]];
		size_t add_len = (len > 0 ? 2 : 0) + strlen(c->name) + 1 + strlen(c->value);
		if (len + add_len + 1 > cap) {
			size_t ncap = (cap * 2 > len + add_len + 1) ? cap * 2 : (len + add_len + 64);
			char *nb = (char *)realloc(buf, ncap);
			if (!nb) break;
			buf = nb;
			cap = ncap;
		}
		if (len > 0) {
			buf[len++] = ';';
			buf[len++] = ' ';
		}
		int n = snprintf(buf + len, cap - len, "%s=%s", c->name, c->value);
		if (n > 0) len += (size_t)n;
	}
	free(matches);
	pthread_mutex_unlock(&store->mu);

	free(scheme);
	free(host);
	free(req_path);
	return buf;
}

static rw_kv_entry **rw_pick_storage(rw_session_store *s,
                                     int is_session,
                                     size_t **count,
                                     size_t **cap) {
	if (is_session) {
		*count = &s->session_count;
		*cap = &s->session_cap;
		return &s->session_storage;
	}
	*count = &s->local_count;
	*cap = &s->local_cap;
	return &s->local_storage;
}

static _Atomic uint64_t g_storage_ops = 0;

char *rw_session_store_storage_keys_json(rw_session_store *store,
                                         int is_session,
                                         const char *origin) {
	if (!store || !origin) return rw_strdup("[]");
	pthread_mutex_lock(&store->mu);
	size_t *count, *cap;
	rw_kv_entry **arr = rw_pick_storage(store, is_session, &count, &cap);
	size_t bcap = 64;
	size_t blen = 0;
	char *buf = (char *)malloc(bcap);
	if (!buf) {
		pthread_mutex_unlock(&store->mu);
		return NULL;
	}
	buf[blen++] = '[';
	int first = 1;
	for (size_t i = 0; i < *count; i++) {
		if (strcmp((*arr)[i].origin, origin) != 0) continue;
		const char *k = (*arr)[i].key ? (*arr)[i].key : "";
		size_t klen = strlen(k);
		/* Worst-case JSON escape: 6 chars per byte + quotes + comma + ']'. */
		size_t need = blen + (klen * 6) + 8;
		if (need > bcap) {
			size_t ncap = bcap * 2;
			while (ncap < need) ncap *= 2;
			char *nb = (char *)realloc(buf, ncap);
			if (!nb) break;
			buf = nb;
			bcap = ncap;
		}
		if (!first) buf[blen++] = ',';
		first = 0;
		buf[blen++] = '"';
		for (size_t j = 0; j < klen; j++) {
			unsigned char c = (unsigned char)k[j];
			if (c == '"' || c == '\\') {
				buf[blen++] = '\\';
				buf[blen++] = (char)c;
			} else if (c == '\n') {
				buf[blen++] = '\\';
				buf[blen++] = 'n';
			} else if (c == '\r') {
				buf[blen++] = '\\';
				buf[blen++] = 'r';
			} else if (c == '\t') {
				buf[blen++] = '\\';
				buf[blen++] = 't';
			} else if (c < 0x20) {
				blen += (size_t)snprintf(buf + blen, bcap - blen, "\\u%04x", c);
			} else {
				buf[blen++] = (char)c;
			}
		}
		buf[blen++] = '"';
	}
	buf[blen++] = ']';
	buf[blen] = '\0';
	pthread_mutex_unlock(&store->mu);
	return buf;
}

int rw_session_store_storage_set(rw_session_store *store,
                                 int is_session,
                                 const char *origin,
                                 const char *key,
                                 const char *value) {
	if (!store || !origin || !key || !value) return -1;
	uint64_t op = atomic_fetch_add(&g_storage_ops, 1) + 1;
	const char *dbg = getenv("STOMP_RW_DEBUG_FETCH");
	if (dbg && *dbg) {
		fprintf(stderr, "[rw-webapi] storage_set #%llu kind=%s origin=%s key=%s\n",
		        (unsigned long long)op, is_session ? "session" : "local", origin, key);
	}
	pthread_mutex_lock(&store->mu);
	size_t *count, *cap;
	rw_kv_entry **arr = rw_pick_storage(store, is_session, &count, &cap);
	for (size_t i = 0; i < *count; i++) {
		if (strcmp((*arr)[i].origin, origin) == 0 &&
		    strcmp((*arr)[i].key, key) == 0) {
			free((*arr)[i].value);
			(*arr)[i].value = rw_strdup(value);
			pthread_mutex_unlock(&store->mu);
			return (*arr)[i].value ? 0 : -1;
		}
	}
	if (*count == *cap) {
		size_t ncap = *cap ? (*cap * 2) : 16;
		rw_kv_entry *na = (rw_kv_entry *)realloc(*arr, ncap * sizeof(*na));
		if (!na) {
			pthread_mutex_unlock(&store->mu);
			return -1;
		}
		*arr = na;
		*cap = ncap;
	}
	(*arr)[*count].origin = rw_strdup(origin);
	(*arr)[*count].key = rw_strdup(key);
	(*arr)[*count].value = rw_strdup(value);
	(*count)++;
	pthread_mutex_unlock(&store->mu);
	return 0;
}

char *rw_session_store_storage_get(rw_session_store *store,
                                   int is_session,
                                   const char *origin,
                                   const char *key) {
	if (!store || !origin || !key) return NULL;
	if (strcmp(key, "\x01__rw_storage_keys__") == 0) {
		return rw_session_store_storage_keys_json(store, is_session, origin);
	}
	pthread_mutex_lock(&store->mu);
	size_t *count, *cap;
	rw_kv_entry **arr = rw_pick_storage(store, is_session, &count, &cap);
	char *res = NULL;
	for (size_t i = 0; i < *count; i++) {
		if (strcmp((*arr)[i].origin, origin) == 0 &&
		    strcmp((*arr)[i].key, key) == 0) {
			res = rw_strdup((*arr)[i].value);
			break;
		}
	}
	pthread_mutex_unlock(&store->mu);
	return res;
}

int rw_session_store_storage_remove(rw_session_store *store,
                                    int is_session,
                                    const char *origin,
                                    const char *key) {
	if (!store || !origin || !key) return -1;
	pthread_mutex_lock(&store->mu);
	size_t *count, *cap;
	rw_kv_entry **arr = rw_pick_storage(store, is_session, &count, &cap);
	for (size_t i = 0; i < *count; i++) {
		if (strcmp((*arr)[i].origin, origin) == 0 &&
		    strcmp((*arr)[i].key, key) == 0) {
			rw_kv_free(&(*arr)[i]);
			if (i + 1 < *count) {
				(*arr)[i] = (*arr)[*count - 1];
			}
			(*count)--;
			pthread_mutex_unlock(&store->mu);
			return 0;
		}
	}
	pthread_mutex_unlock(&store->mu);
	return -1;
}

void rw_session_store_storage_clear(rw_session_store *store,
                                    int is_session,
                                    const char *origin) {
	if (!store || !origin) return;
	pthread_mutex_lock(&store->mu);
	size_t *count, *cap;
	rw_kv_entry **arr = rw_pick_storage(store, is_session, &count, &cap);
	size_t i = 0;
	while (i < *count) {
		if (strcmp((*arr)[i].origin, origin) == 0) {
			rw_kv_free(&(*arr)[i]);
			if (i + 1 < *count) {
				(*arr)[i] = (*arr)[*count - 1];
			}
			(*count)--;
		} else {
			i++;
		}
	}
	pthread_mutex_unlock(&store->mu);
}

typedef struct rw_buf_acc {
	uint8_t *data;
	size_t len;
	size_t cap;
} rw_buf_acc;

static size_t rw_write_body_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
	rw_buf_acc *acc = (rw_buf_acc *)userdata;
	size_t n = size * nmemb;
	if (acc->len + n + 1 > acc->cap) {
		size_t ncap = acc->cap ? acc->cap * 2 : 4096;
		while (ncap < acc->len + n + 1) ncap *= 2;
		uint8_t *nd = (uint8_t *)realloc(acc->data, ncap);
		if (!nd) return 0;
		acc->data = nd;
		acc->cap = ncap;
	}
	memcpy(acc->data + acc->len, ptr, n);
	acc->len += n;
	acc->data[acc->len] = '\0';
	return n;
}

typedef struct rw_hdr_acc {
	rw_fetch_result *res;
	rw_session_store *store;
	const char *url;
	char *location;
	size_t cap;
} rw_hdr_acc;

/**
 * The headers of a response whose body curl already decoded.
 *
 * curl decompresses the body when CURLOPT_ACCEPT_ENCODING asked for it, so
 * what the body holds is the decoded bytes. The origin's Content-Encoding
 * then lies about them (the browser would try to decode plain bytes and
 * drop the response), and the origin's Content-Length counts the compressed
 * bytes, so the browser reads only the first few kilobytes of a large file.
 * Both headers are corrected here, once, where the decode happened.
 *
 * A body curl did not decode keeps its headers: a 206 partial is a
 * fragment of the coded stream and must stay coded, and an encoding curl
 * does not know leaves the body as it came.
 */
static void rw_fix_decoded_body_headers(rw_fetch_result *res, size_t body_len,
                                         int decoded) {
	/* The decoded body no longer carries the encoding the origin named. */
	if (decoded) {
		for (size_t i = 0; i < res->header_count; i++) {
			const char *hn = res->headers[i].name;
			if (!hn) continue;
			if (strcasecmp(hn, "content-encoding") != 0) continue;
			free(res->headers[i].name);
			free(res->headers[i].value);
			res->headers[i].name = rw_strdup("content-encoding");
			res->headers[i].value = rw_strdup("identity");
			break;
		}
	}
	/* The length must count what the body holds, not what was compressed.
	 * A HEAD has no body, so the length of the GET's body is what it says
	 * and it stays. */
	if (body_len > 0) {
		for (size_t i = 0; i < res->header_count; i++) {
			const char *hn = res->headers[i].name;
			if (!hn) continue;
			if (strcasecmp(hn, "content-length") != 0) continue;
			char num[32];
			snprintf(num, sizeof(num), "%zu", body_len);
			free(res->headers[i].value);
			res->headers[i].value = rw_strdup(num);
			return;
		}
	}
}

static void rw_clear_response_headers(rw_fetch_result *res) {
	for (size_t i = 0; i < res->header_count; i++) {
		free(res->headers[i].name);
		free(res->headers[i].value);
	}
	res->header_count = 0;
	free(res->status_text);
	res->status_text = NULL;
}

static char *rw_resolve_redirect_url(const char *base_url, const char *location) {
	if (!location || !*location) return NULL;
	while (*location && isspace((unsigned char)*location)) location++;
	if (!*location) return NULL;

	/* Strip fragment for wire requests. */
	const char *frag = strchr(location, '#');
	size_t loc_len = frag ? (size_t)(frag - location) : strlen(location);
	if (loc_len == 0) {
		const char *bfrag = strchr(base_url, '#');
		return bfrag ? rw_strndup(base_url, (size_t)(bfrag - base_url)) : rw_strdup(base_url);
	}

	if (strncasecmp(location, "http://", 7) == 0 ||
	    strncasecmp(location, "https://", 8) == 0) {
		return rw_strndup(location, loc_len);
	}

	const char *sep = strstr(base_url, "://");
	if (!sep) return rw_strndup(location, loc_len);
	size_t scheme_len = (size_t)(sep - base_url);

	if (loc_len >= 2 && location[0] == '/' && location[1] == '/') {
		size_t total = scheme_len + 1 + loc_len;
		char *out = (char *)malloc(total + 1);
		if (!out) return NULL;
		memcpy(out, base_url, scheme_len);
		out[scheme_len] = ':';
		memcpy(out + scheme_len + 1, location, loc_len);
		out[total] = '\0';
		return out;
	}

	const char *host_start = sep + 3;
	const char *path_start = strpbrk(host_start, "/?#");
	size_t origin_len = path_start ? (size_t)(path_start - base_url) : strlen(base_url);

	if (location[0] == '/') {
		size_t total = origin_len + loc_len;
		char *out = (char *)malloc(total + 1);
		if (!out) return NULL;
		memcpy(out, base_url, origin_len);
		memcpy(out + origin_len, location, loc_len);
		out[total] = '\0';
		return out;
	}

	if (location[0] == '?') {
		const char *q_end = path_start ? strpbrk(path_start, "?#") : NULL;
		size_t base_noq_len = q_end ? (size_t)(q_end - base_url) : strlen(base_url);
		size_t total = base_noq_len + loc_len;
		char *out = (char *)malloc(total + 1);
		if (!out) return NULL;
		memcpy(out, base_url, base_noq_len);
		memcpy(out + base_noq_len, location, loc_len);
		out[total] = '\0';
		return out;
	}

	/* Relative path resolved against directory of base_url's path. */
	if (path_start && *path_start == '/') {
		const char *end = strpbrk(path_start, "?#");
		size_t plen = end ? (size_t)(end - path_start) : strlen(path_start);
		const char *last_slash = NULL;
		for (size_t i = 0; i < plen; i++) {
			if (path_start[i] == '/') last_slash = path_start + i;
		}
		size_t dir_len = last_slash ? (size_t)((last_slash + 1) - base_url) : origin_len;
		int need_slash = (!last_slash);
		size_t total = dir_len + (size_t)need_slash + loc_len;
		char *out = (char *)malloc(total + 1);
		if (!out) return NULL;
		memcpy(out, base_url, dir_len);
		if (need_slash) out[dir_len] = '/';
		memcpy(out + dir_len + (size_t)need_slash, location, loc_len);
		out[total] = '\0';
		return out;
	}

	size_t total = origin_len + 1 + loc_len;
	char *out = (char *)malloc(total + 1);
	if (!out) return NULL;
	memcpy(out, base_url, origin_len);
	out[origin_len] = '/';
	memcpy(out + origin_len + 1, location, loc_len);
	out[total] = '\0';
	return out;
}

/* ---- Direct-dial proxy bypass list (warp_bypass) ----
 * Loads host patterns from STOMP_REMOTE_BYPASS_FILE (default:
 * /etc/abulxt/edge-router.json "warp_bypass" array or newline text file) plus
 * optional comma-separated STOMP_REMOTE_DIRECT_BYPASS overrides. Hosts that
 * edge-router.py dials direct anyway skip the local Python SOCKS5 hop and dial
 * directly over g_curlm HTTP/2 (saving 15-121ms TTFB and ~5x throughput). */
typedef struct rw_bypass_list {
	char **exact;
	size_t exact_len;
	size_t exact_cap;
	char **suffix; /* stored with leading '.' e.g. ".youtube.com" */
	size_t suffix_len;
	size_t suffix_cap;
	int disabled;
} rw_bypass_list;

static pthread_once_t g_bypass_once = PTHREAD_ONCE_INIT;
static rw_bypass_list g_bypass = {0};

static void rw_bypass_add_pattern(rw_bypass_list *bl, const char *raw, size_t n) {
	while (n > 0 && isspace((unsigned char)raw[0])) { raw++; n--; }
	while (n > 0 && (isspace((unsigned char)raw[n - 1]) || raw[n - 1] == '.')) n--;
	if (n == 0 || n >= 256) return;
	char buf[260];
	for (size_t i = 0; i < n; i++) buf[i] = (char)tolower((unsigned char)raw[i]);
	buf[n] = '\0';
	const char *p = buf;
	if (p[0] == '*' && p[1] == '.') p += 1; /* "*.foo" -> ".foo" */
	if (strchr(p, '*') != NULL) return;
	if (p[0] == '.') {
		if (p[1] == '\0') return;
		if (bl->suffix_len == bl->suffix_cap) {
			size_t ncap = bl->suffix_cap ? bl->suffix_cap * 2 : 64;
			char **nv = (char **)realloc(bl->suffix, ncap * sizeof(*nv));
			if (!nv) return;
			bl->suffix = nv;
			bl->suffix_cap = ncap;
		}
		char *copy = rw_strdup(p);
		if (copy) bl->suffix[bl->suffix_len++] = copy;
	} else {
		if (bl->exact_len == bl->exact_cap) {
			size_t ncap = bl->exact_cap ? bl->exact_cap * 2 : 64;
			char **nv = (char **)realloc(bl->exact, ncap * sizeof(*nv));
			if (!nv) return;
			bl->exact = nv;
			bl->exact_cap = ncap;
		}
		char *copy = rw_strdup(p);
		if (copy) bl->exact[bl->exact_len++] = copy;
	}
}

static void rw_bypass_load_file(rw_bypass_list *bl, const char *path) {
	FILE *f = fopen(path, "rb");
	if (!f) return;
	if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return; }
	long sz = ftell(f);
	if (sz <= 0 || sz > 2 * 1024 * 1024) { fclose(f); return; }
	rewind(f);
	char *data = (char *)malloc((size_t)sz + 1);
	if (!data) { fclose(f); return; }
	size_t rd = fread(data, 1, (size_t)sz, f);
	fclose(f);
	data[rd] = '\0';

	const char *wb = strstr(data, "\"warp_bypass\"");
	if (wb) {
		const char *lb = strchr(wb, '[');
		if (lb) {
			const char *p = lb + 1;
			while (*p && *p != ']') {
				if (*p == '"') {
					const char *s = ++p;
					while (*p && *p != '"' && *p != '\n') {
						if (*p == '\\' && p[1]) p += 2;
						else p++;
					}
					if (*p == '"') {
						rw_bypass_add_pattern(bl, s, (size_t)(p - s));
						p++;
					}
				} else {
					p++;
				}
			}
		}
	} else {
		/* Plain newline-separated host/wildcard list. */
		const char *p = data;
		while (*p) {
			const char *nl = strchr(p, '\n');
			size_t len = nl ? (size_t)(nl - p) : strlen(p);
			if (len > 0 && p[0] != '#') rw_bypass_add_pattern(bl, p, len);
			if (!nl) break;
			p = nl + 1;
		}
	}
	free(data);
}

static void rw_bypass_init_once(void) {
	const char *disable = getenv("STOMP_REMOTE_NO_BYPASS");
	if (disable && (*disable == '1' || *disable == 't' || *disable == 'T')) {
		g_bypass.disabled = 1;
		return;
	}
	const char *file = getenv("STOMP_REMOTE_BYPASS_FILE");
	if (file && *file) {
		rw_bypass_load_file(&g_bypass, file);
	} else {
		rw_bypass_load_file(&g_bypass, "/etc/abulxt/edge-router.json");
	}
	const char *extra = getenv("STOMP_REMOTE_DIRECT_BYPASS");
	if (extra && *extra) {
		const char *p = extra;
		while (*p) {
			const char *comma = strchr(p, ',');
			size_t len = comma ? (size_t)(comma - p) : strlen(p);
			rw_bypass_add_pattern(&g_bypass, p, len);
			if (!comma) break;
			p = comma + 1;
		}
	}
}

static int rw_host_is_ipv6_literal(const char *host) {
	if (!host || !*host) return 0;
	return host[0] == '[' || strchr(host, ':') != NULL;
}

static int rw_host_is_ip_literal(const char *host) {
	if (!host || !*host) return 0;
	if (rw_host_is_ipv6_literal(host)) return 1;
	int dots = 0;
	for (const char *p = host; *p; p++) {
		if (*p == '.') dots++;
		else if (!isdigit((unsigned char)*p)) return 0;
	}
	return dots == 3;
}

/* Prefer IPv4 on direct-dialed hosts (e.g. warp_bypass hosts like google.com)
 * so datacenter IPv6 /64 egress does not trigger Google /sorry blocks. */
static long rw_ipresolve_for_url(const char *url) {
	const char *env = getenv("STOMP_REMOTE_IPRESOLVE");
	if (env && *env) {
		if (strcasecmp(env, "any") == 0 || strcasecmp(env, "whatever") == 0) {
			return (long)CURL_IPRESOLVE_WHATEVER;
		}
		if (strcasecmp(env, "6") == 0 || strcasecmp(env, "v6") == 0) {
			return (long)CURL_IPRESOLVE_V6;
		}
	}
	char *scheme = NULL, *host = NULL, *path = NULL;
	if (rw_parse_url_parts(url, &scheme, &host, &path) == 0) {
		int is_v6 = rw_host_is_ipv6_literal(host);
		free(scheme);
		free(host);
		free(path);
		if (is_v6) return (long)CURL_IPRESOLVE_WHATEVER;
	}
	return (long)CURL_IPRESOLVE_V4;
}

static int rw_url_bypasses_proxy(const char *url) {
	pthread_once(&g_bypass_once, rw_bypass_init_once);
	if (g_bypass.disabled || (g_bypass.exact_len == 0 && g_bypass.suffix_len == 0)) {
		return 0;
	}
	char *scheme = NULL, *host = NULL, *path = NULL;
	if (rw_parse_url_parts(url, &scheme, &host, &path) != 0) return 0;
	free(scheme);
	free(path);
	if (!host || !*host || rw_host_is_ip_literal(host)) {
		free(host);
		return 0;
	}
	size_t hlen = strlen(host);
	while (hlen > 0 && host[hlen - 1] == '.') host[--hlen] = '\0';
	int matched = 0;
	for (size_t i = 0; i < g_bypass.exact_len; i++) {
		if (strcmp(host, g_bypass.exact[i]) == 0) {
			matched = 1;
			break;
		}
	}
	if (!matched) {
		for (size_t i = 0; i < g_bypass.suffix_len; i++) {
			size_t slen = strlen(g_bypass.suffix[i]);
			if (hlen > slen &&
			    strcmp(host + (hlen - slen), g_bypass.suffix[i]) == 0) {
				matched = 1;
				break;
			}
		}
	}
	free(host);
	return matched;
}

static int rw_is_redirect_status(long status) {
	return status == 301 || status == 302 || status == 303 ||
	       status == 307 || status == 308;
}

static size_t rw_write_header_cb(char *buffer, size_t size, size_t nitems, void *userdata) {
	rw_hdr_acc *ha = (rw_hdr_acc *)userdata;
	size_t n = size * nitems;
	if (n == 0) return 0;

	char *line = rw_strndup(buffer, n);
	if (!line) return n;
	char *t = rw_trim(line);

	if (strncmp(t, "HTTP/", 5) == 0) {
		rw_clear_response_headers(ha->res);
		free(ha->location);
		ha->location = NULL;
		char *sp1 = strchr(t, ' ');
		if (sp1) {
			while (*sp1 == ' ') sp1++;
			char *sp2 = strchr(sp1, ' ');
			if (sp2) {
				while (*sp2 == ' ') sp2++;
				ha->res->status_text = rw_strdup(sp2);
			}
		}
		free(line);
		return n;
	}

	if (!*t) {
		free(line);
		return n;
	}

	char *colon = strchr(t, ':');
	if (!colon) {
		free(line);
		return n;
	}
	*colon = '\0';
	char *name = rw_trim(t);
	char *value = rw_trim(colon + 1);

	if (strcasecmp(name, "set-cookie") == 0 && ha->store) {
		rw_session_store_set_cookie_header(ha->store, ha->url, value);
	} else if (strcasecmp(name, "location") == 0 && *value) {
		free(ha->location);
		ha->location = rw_strdup(value);
	}

	if (ha->res->header_count == ha->cap) {
		size_t ncap = ha->cap ? ha->cap * 2 : 16;
		rw_header *nh = (rw_header *)realloc(ha->res->headers, ncap * sizeof(*nh));
		if (!nh) {
			free(line);
			return n;
		}
		ha->res->headers = nh;
		ha->cap = ncap;
	}
	ha->res->headers[ha->res->header_count].name = rw_strdup(name);
	ha->res->headers[ha->res->header_count].value = rw_strdup(value);
	ha->res->header_count++;

	free(line);
	return n;
}

static struct curl_slist *rw_append_cookie_header(struct curl_slist *slist,
                                                  const char *merged_cookie) {
	if (!merged_cookie || !*merged_cookie) return slist;
	size_t line_len = strlen("Cookie: ") + strlen(merged_cookie) + 1;
	char *line = (char *)malloc(line_len);
	if (line) {
		snprintf(line, line_len, "Cookie: %s", merged_cookie);
		slist = curl_slist_append(slist, line);
		free(line);
	}
	return slist;
}

/* Modern Chrome header defaults used when callers omit browser headers.
 * Sites such as google.com serve legacy ES5/1990s table layouts when
 * User-Agent, Accept, or Client Hints are absent. */
static const char *RW_DEFAULT_UA =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
	"(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
static const char *RW_DEFAULT_ACCEPT_DOC =
	"text/html,application/xhtml+xml,application/xml;q=0.9,"
	"image/avif,image/webp,image/apng,*/*;q=0.8";
static const char *RW_DEFAULT_ACCEPT_CSS = "text/css,*/*;q=0.1";
static const char *RW_DEFAULT_ACCEPT_IMG =
	"image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
static const char *RW_DEFAULT_ACCEPT_ANY = "*/*";
static const char *RW_DEFAULT_ACCEPT_LANG = "en-US,en;q=0.9";

static int rw_url_is_https(const char *url) {
	return url && strncasecmp(url, "https://", 8) == 0;
}

static int rw_url_prefers_http11(const char *url) {
	char host[256];
	int port = 0;
	if (rw_parse_host_port(url, host, sizeof(host), &port) != 0) return 0;
	for (size_t i = 0; host[i]; i++) {
		if (host[i] >= 'A' && host[i] <= 'Z') {
			host[i] = (char)(host[i] - 'A' + 'a');
		}
	}
	return rw_domain_matches(host, "reddit.com", 0) ||
	       rw_domain_matches(host, "redd.it", 0);
}

static int rw_ext_eq(const char *ext, size_t len, const char *lit) {
	size_t llen = strlen(lit);
	return len == llen && strncasecmp(ext, lit, len) == 0;
}

static const char *rw_pick_default_accept(const char *url,
                                          const char *method,
                                          int is_navigate) {
	if (is_navigate) return RW_DEFAULT_ACCEPT_DOC;
	if (!method || (strcasecmp(method, "GET") != 0 && strcasecmp(method, "HEAD") != 0)) {
		return RW_DEFAULT_ACCEPT_ANY;
	}
	if (!url) return RW_DEFAULT_ACCEPT_DOC;
	const char *sep = strstr(url, "://");
	const char *p = sep ? sep + 3 : url;
	const char *path = strchr(p, '/');
	if (!path) return RW_DEFAULT_ACCEPT_DOC;
	const char *q = strpbrk(path, "?#");
	const char *end = q ? q : path + strlen(path);
	const char *last_slash = path;
	const char *last_dot = NULL;
	for (const char *c = path; c < end; c++) {
		if (*c == '/') {
			last_slash = c;
			last_dot = NULL;
		} else if (*c == '.') {
			last_dot = c;
		}
	}
	if (!last_dot || last_dot <= last_slash + 1) return RW_DEFAULT_ACCEPT_DOC;
	const char *ext = last_dot + 1;
	size_t elen = (size_t)(end - ext);
	if (elen == 0 || elen > 8) return RW_DEFAULT_ACCEPT_DOC;
	if (rw_ext_eq(ext, elen, "css")) return RW_DEFAULT_ACCEPT_CSS;
	if (rw_ext_eq(ext, elen, "png") || rw_ext_eq(ext, elen, "jpg") ||
	    rw_ext_eq(ext, elen, "jpeg") || rw_ext_eq(ext, elen, "gif") ||
	    rw_ext_eq(ext, elen, "webp") || rw_ext_eq(ext, elen, "avif") ||
	    rw_ext_eq(ext, elen, "svg") || rw_ext_eq(ext, elen, "ico") ||
	    rw_ext_eq(ext, elen, "bmp")) {
		return RW_DEFAULT_ACCEPT_IMG;
	}
	if (rw_ext_eq(ext, elen, "js") || rw_ext_eq(ext, elen, "mjs") ||
	    rw_ext_eq(ext, elen, "cjs") || rw_ext_eq(ext, elen, "json") ||
	    rw_ext_eq(ext, elen, "woff") || rw_ext_eq(ext, elen, "woff2") ||
	    rw_ext_eq(ext, elen, "ttf") || rw_ext_eq(ext, elen, "otf") ||
	    rw_ext_eq(ext, elen, "eot") || rw_ext_eq(ext, elen, "wasm") ||
	    rw_ext_eq(ext, elen, "mp4") || rw_ext_eq(ext, elen, "webm") ||
	    rw_ext_eq(ext, elen, "mp3") || rw_ext_eq(ext, elen, "ogg") ||
	    rw_ext_eq(ext, elen, "wav") || rw_ext_eq(ext, elen, "m3u8") ||
	    rw_ext_eq(ext, elen, "ts") || rw_ext_eq(ext, elen, "map") ||
	    rw_ext_eq(ext, elen, "txt") || rw_ext_eq(ext, elen, "xml")) {
		return RW_DEFAULT_ACCEPT_ANY;
	}
	return RW_DEFAULT_ACCEPT_DOC;
}

static int rw_extract_chrome_major(const char *ua, char *major_out, size_t cap) {
	if (!ua || !major_out || cap < 2) return 0;
	const char *p = strstr(ua, "Chrome/");
	if (!p) return 0;
	p += 7;
	size_t n = 0;
	while (isdigit((unsigned char)p[n]) && n + 1 < cap) {
		major_out[n] = p[n];
		n++;
	}
	if (n == 0) return 0;
	major_out[n] = '\0';
	return 1;
}

static const char *rw_derive_sec_ch_platform(const char *ua) {
	if (!ua) return "Linux";
	if (strstr(ua, "Android")) return "Android";
	if (strstr(ua, "Windows")) return "Windows";
	if (strstr(ua, "Macintosh") || strstr(ua, "Mac OS X")) return "macOS";
	if (strstr(ua, "CrOS")) return "Chrome OS";
	return "Linux";
}

static int rw_ua_is_mobile(const char *ua) {
	if (!ua) return 0;
	return strstr(ua, "Mobile") != NULL || strstr(ua, "Android") != NULL;
}

static struct curl_slist *rw_append_hdr(struct curl_slist *slist,
                                        const char *name,
                                        const char *value) {
	if (!name || !*name || !value) return slist;
	size_t line_len = strlen(name) + 2 + strlen(value) + 1;
	char *line = (char *)malloc(line_len);
	if (line) {
		snprintf(line, line_len, "%s: %s", name, value);
		slist = curl_slist_append(slist, line);
		free(line);
	}
	return slist;
}

int rw_fetch(rw_session_store *store,
             const char *method,
             const char *url,
             const rw_header *req_headers,
             size_t req_header_count,
             const uint8_t *req_body,
             size_t req_body_len,
             rw_fetch_result *out) {
	if (!out) return -1;
	memset(out, 0, sizeof(*out));
	if (!url || !*url) {
		out->error = rw_strdup("missing url");
		return -1;
	}
	if (!method || !*method) method = "GET";

	const char *caller_cookie = NULL;
	for (size_t i = 0; i < req_header_count; i++) {
		const char *hn = req_headers[i].name;
		const char *hv = req_headers[i].value ? req_headers[i].value : "";
		if (hn && strcasecmp(hn, "cookie") == 0) {
			caller_cookie = hv;
		}
	}

	/* Check shared on-disk HTTP cache before touching libcurl. */
	char *init_cookie = rw_session_store_build_cookie_header(store, url, caller_cookie);
	rw_cache_req_policy cache_pol;
	rw_cache_eval_request(method, req_headers, req_header_count, req_body_len,
	                      init_cookie, &cache_pol);
	free(init_cookie);

	rw_cache_reval_entry reval_entry;
	memset(&reval_entry, 0, sizeof(reval_entry));
	int has_reval = 0;

	if (cache_pol.eligible || cache_pol.html_excluded) {
		rw_cache_lookup_status lstat = rw_cache_lookup(
		    method, url, &cache_pol, out, &reval_entry);
		if (lstat == RW_CACHE_HIT) {
			return 0;
		}
		if (lstat == RW_CACHE_REVALIDATE) {
			has_reval = 1;
		}
	}

	if (atomic_load(&g_curl_global_init_rc) != CURLE_OK) {
		if (has_reval) rw_cache_reval_free(&reval_entry);
		out->error = rw_strdup("curl_global_init failed");
		return -1;
	}
	CURL *curl = curl_easy_init();
	if (!curl) {
		if (has_reval) rw_cache_reval_free(&reval_entry);
		out->error = rw_strdup("curl_easy_init failed");
		return -1;
	}
	CURLSH *share = rw_get_curl_share();
	if (share) {
		curl_easy_setopt(curl, CURLOPT_SHARE, share);
	}
	curl_easy_setopt(curl, CURLOPT_TCP_KEEPALIVE, 1L);
	curl_easy_setopt(curl, CURLOPT_PIPEWAIT, 1L);
	curl_easy_setopt(curl, CURLOPT_BUFFERSIZE, 131072L);

	char *cur_url = rw_encode_url_spaces(url);
	char *cur_method = rw_strdup(method);
	if (!cur_url || !cur_method) {
		if (has_reval) rw_cache_reval_free(&reval_entry);
		free(cur_url);
		free(cur_method);
		curl_easy_cleanup(curl);
		out->error = rw_strdup("out of memory");
		return -1;
	}

	int any_hop_auth_or_cookie = cache_pol.has_auth_or_cookie;

	const uint8_t *cur_body = req_body;
	size_t cur_body_len = req_body_len;
	int drop_body_headers = 0;
	int debug_fetch = (getenv("STOMP_RW_DEBUG_FETCH") != NULL &&
	                   *getenv("STOMP_RW_DEBUG_FETCH") != '\0');
	const int max_redirs = 10;

	rw_buf_acc body_acc = {0};
	rw_hdr_acc hdr_acc = {.res = out, .store = store, .url = cur_url, .location = NULL, .cap = 0};

	curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 10L);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT, 30L);
	int is_nav_fetch = 0;
	int64_t fetch_start_ms = rw_now_ms();
	curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "gzip, deflate, br, zstd");
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, rw_write_body_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &body_acc);
	curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, rw_write_header_cb);
	curl_easy_setopt(curl, CURLOPT_HEADERDATA, &hdr_acc);

	CURLcode rc = CURLE_OK;
	for (int hop = 0; hop <= max_redirs; hop++) {
		char *merged_cookie = rw_session_store_build_cookie_header(
		    store, cur_url, hop == 0 ? caller_cookie : NULL);
		if (merged_cookie && *merged_cookie) {
			any_hop_auth_or_cookie = 1;
		}
		if (debug_fetch) {
			fprintf(stderr, "[rw-fetch] hop=%d %s %s cookie=%s\n",
			        hop, cur_method, cur_url,
			        (merged_cookie && *merged_cookie) ? merged_cookie : "(none)");
		}

		struct curl_slist *slist = NULL;
		int has_ua = 0;
		const char *caller_ua = NULL;
		int has_accept = 0;
		int has_accept_lang = 0;
		int has_expect = 0;
		int has_content_type = 0;
		int has_sec_ch_ua = 0;
		int has_sec_ch_ua_mobile = 0;
		int has_sec_ch_ua_platform = 0;
		int is_navigate = 0;
		int cookie_emitted = 0;

		for (size_t i = 0; i < req_header_count; i++) {
			const char *hn = req_headers[i].name;
			const char *hv = req_headers[i].value ? req_headers[i].value : "";
			if (!hn || !*hn) continue;
			if (strcasecmp(hn, "cookie") == 0) continue;
			if (hop > 0 && strcasecmp(hn, "host") == 0) continue;
			if (drop_body_headers &&
			    (strcasecmp(hn, "content-length") == 0 ||
			     strcasecmp(hn, "content-type") == 0 ||
			     strcasecmp(hn, "content-encoding") == 0 ||
			     strcasecmp(hn, "transfer-encoding") == 0)) {
				continue;
			}
			/* Chrome sends Cookie before Priority. */
			if (!cookie_emitted && strcasecmp(hn, "priority") == 0) {
				slist = rw_append_cookie_header(slist, merged_cookie);
				cookie_emitted = 1;
			}
			if (strcasecmp(hn, "user-agent") == 0 && *hv) {
				has_ua = 1;
				caller_ua = hv;
			} else if (strcasecmp(hn, "accept") == 0) {
				has_accept = 1;
			} else if (strcasecmp(hn, "accept-language") == 0) {
				has_accept_lang = 1;
			} else if (strcasecmp(hn, "expect") == 0) {
				has_expect = 1;
			} else if (strcasecmp(hn, "content-type") == 0) {
				has_content_type = 1;
			} else if (strcasecmp(hn, "sec-ch-ua") == 0) {
				has_sec_ch_ua = 1;
			} else if (strcasecmp(hn, "sec-ch-ua-mobile") == 0) {
				has_sec_ch_ua_mobile = 1;
			} else if (strcasecmp(hn, "sec-ch-ua-platform") == 0) {
				has_sec_ch_ua_platform = 1;
			} else if ((strcasecmp(hn, "sec-fetch-mode") == 0 &&
			            strcasecmp(hv, "navigate") == 0) ||
			           (strcasecmp(hn, "sec-fetch-dest") == 0 &&
			            strcasecmp(hv, "document") == 0)) {
				is_navigate = 1;
				is_nav_fetch = 1;
			}
			size_t line_len = strlen(hn) + 2 + strlen(hv) + 1;
			char *line = (char *)malloc(line_len);
			if (!line) continue;
			snprintf(line, line_len, "%s: %s", hn, hv);
			slist = curl_slist_append(slist, line);
			free(line);
		}
		if (!cookie_emitted) {
			slist = rw_append_cookie_header(slist, merged_cookie);
		}
		free(merged_cookie);

		/* Supply modern Chrome defaults when callers omit them so sites do
		 * not downgrade to legacy ES5/table fallbacks. */
		const char *effective_ua = has_ua ? caller_ua : RW_DEFAULT_UA;
		if (!has_ua) {
			slist = rw_append_hdr(slist, "User-Agent", RW_DEFAULT_UA);
		}
		if (!has_accept) {
			slist = rw_append_hdr(
			    slist, "Accept",
			    rw_pick_default_accept(cur_url, cur_method, is_navigate));
		}
		if (!has_accept_lang) {
			slist = rw_append_hdr(slist, "Accept-Language", RW_DEFAULT_ACCEPT_LANG);
		}
		if (rw_url_is_https(cur_url)) {
			char major[16];
			if (rw_extract_chrome_major(effective_ua, major, sizeof(major))) {
				if (!has_sec_ch_ua) {
					char brands[160];
					snprintf(brands, sizeof(brands),
					         "\"Chromium\";v=\"%s\", \"Google Chrome\";v=\"%s\", \"Not.A/Brand\";v=\"99\"",
					         major, major);
					slist = rw_append_hdr(slist, "Sec-CH-UA", brands);
				}
				if (!has_sec_ch_ua_mobile) {
					slist = rw_append_hdr(slist, "Sec-CH-UA-Mobile",
					                      rw_ua_is_mobile(effective_ua) ? "?1" : "?0");
				}
				if (!has_sec_ch_ua_platform) {
					char plat[48];
					snprintf(plat, sizeof(plat), "\"%s\"",
					         rw_derive_sec_ch_platform(effective_ua));
					slist = rw_append_hdr(slist, "Sec-CH-UA-Platform", plat);
				}
			}
		}
		/* Suppress libcurl's Expect: 100-continue unless caller sent Expect. */
		if (!has_expect) slist = curl_slist_append(slist, "Expect:");
		int is_empty_body_method =
		    (!cur_body || cur_body_len == 0) &&
		    (strcasecmp(cur_method, "POST") == 0 ||
		     strcasecmp(cur_method, "PUT") == 0 ||
		     strcasecmp(cur_method, "PATCH") == 0);
		/* Suppress libcurl's implicit Content-Type: application/x-www-form-urlencoded
		 * when CURLOPT_POSTFIELDS is used without an explicit caller Content-Type
		 * (e.g. binary Uint8Array / ArrayBuffer POSTs like AWS WAF mp_verify, or
		 * empty POST/PUT/PATCH requests that only need Content-Length: 0). */
		if (!has_content_type && ((cur_body && cur_body_len > 0) || is_empty_body_method)) {
			slist = curl_slist_append(slist, "Content-Type:");
		}

		/* Attach conditional validators on hop 0 when revalidating a stale cache entry. */
		if (hop == 0 && has_reval) {
			if (reval_entry.etag && *reval_entry.etag) {
				size_t len = strlen("If-None-Match: ") + strlen(reval_entry.etag) + 1;
				char *line = (char *)malloc(len);
				if (line) {
					snprintf(line, len, "If-None-Match: %s", reval_entry.etag);
					slist = curl_slist_append(slist, line);
					free(line);
				}
			}
			if (reval_entry.last_modified && *reval_entry.last_modified) {
				size_t len = strlen("If-Modified-Since: ") + strlen(reval_entry.last_modified) + 1;
				char *line = (char *)malloc(len);
				if (line) {
					snprintf(line, len, "If-Modified-Since: %s", reval_entry.last_modified);
					slist = curl_slist_append(slist, line);
					free(line);
				}
			}
		}

		rw_clear_response_headers(out);
		free(hdr_acc.location);
		hdr_acc.location = NULL;
		hdr_acc.url = cur_url;
		body_acc.len = 0;
		if (body_acc.data) body_acc.data[0] = '\0';

		int is_reddit_compat = rw_url_prefers_http11(cur_url);
		curl_easy_setopt(curl, CURLOPT_HTTP_VERSION,
		                 is_reddit_compat
		                     ? (long)CURL_HTTP_VERSION_1_1
		                     : (long)CURL_HTTP_VERSION_2_0);
		curl_easy_setopt(curl, CURLOPT_SSLVERSION,
		                 is_reddit_compat
		                     ? (long)(CURL_SSLVERSION_TLSv1_2 | CURL_SSLVERSION_MAX_TLSv1_2)
		                     : (long)CURL_SSLVERSION_DEFAULT);
		curl_easy_setopt(curl, CURLOPT_URL, cur_url);
		curl_easy_setopt(curl, CURLOPT_IPRESOLVE, rw_ipresolve_for_url(cur_url));
		curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, cur_method);
		curl_easy_setopt(curl, CURLOPT_HTTPHEADER, slist);

		struct curl_slist *resolve_list = rw_build_hairpin_resolve(cur_url);
		curl_easy_setopt(curl, CURLOPT_RESOLVE, resolve_list);

		const char *proxy_url = getenv("STOMP_REMOTE_PROXY");
		int used_proxy = 0;
		if (!resolve_list && proxy_url && *proxy_url && !rw_url_bypasses_proxy(cur_url)) {
			long long down_until = atomic_load(&g_proxy_down_until_ms);
			if (rw_now_ms() >= down_until) {
				curl_easy_setopt(curl, CURLOPT_PROXY, proxy_url);
				used_proxy = 1;
			} else {
				curl_easy_setopt(curl, CURLOPT_PROXY, "");
			}
		} else {
			curl_easy_setopt(curl, CURLOPT_PROXY, "");
		}

		if (cur_body && cur_body_len > 0) {
			curl_easy_setopt(curl, CURLOPT_HTTPGET, 0L);
			curl_easy_setopt(curl, CURLOPT_NOBODY, 0L);
			curl_easy_setopt(curl, CURLOPT_POSTFIELDS, cur_body);
			curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)cur_body_len);
		} else if (is_empty_body_method) {
			/* Send Content-Length: 0 for bodyless POST/PUT/PATCH (RFC 9110);
			 * IIS/Bing return 411 Length Required without it. */
			curl_easy_setopt(curl, CURLOPT_HTTPGET, 0L);
			curl_easy_setopt(curl, CURLOPT_NOBODY, 0L);
			curl_easy_setopt(curl, CURLOPT_POSTFIELDS, "");
			curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)0);
			curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, cur_method);
		} else if (strcasecmp(cur_method, "HEAD") == 0) {
			curl_easy_setopt(curl, CURLOPT_POSTFIELDS, NULL);
			curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)-1);
			curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
		} else {
			curl_easy_setopt(curl, CURLOPT_POSTFIELDS, NULL);
			curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)-1);
			curl_easy_setopt(curl, CURLOPT_NOBODY, 0L);
			if (strcasecmp(cur_method, "GET") == 0) {
				curl_easy_setopt(curl, CURLOPT_HTTPGET, 1L);
			}
			curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, cur_method);
		}

		rc = rw_multi_perform(curl);
		if (rc != CURLE_OK && used_proxy) {
			/* Trip 30s circuit breaker on dead proxy and retry direct once. */
			atomic_store(&g_proxy_down_until_ms, rw_now_ms() + 30000LL);
			curl_easy_setopt(curl, CURLOPT_PROXY, "");
			rw_clear_response_headers(out);
			free(hdr_acc.location);
			hdr_acc.location = NULL;
			body_acc.len = 0;
			if (body_acc.data) body_acc.data[0] = '\0';
			rc = rw_multi_perform(curl);
		}

		curl_easy_setopt(curl, CURLOPT_HTTPHEADER, NULL);
		curl_easy_setopt(curl, CURLOPT_RESOLVE, NULL);
		if (resolve_list) curl_slist_free_all(resolve_list);
		curl_slist_free_all(slist);

		if (rc != CURLE_OK) break;

		curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &out->status);
		if (debug_fetch) {
			fprintf(stderr, "[rw-fetch] hop=%d status=%ld location=%s\n",
			        hop, out->status, hdr_acc.location ? hdr_acc.location : "(none)");
		}

		/* Handle 304 Not Modified for conditional cache revalidation. */
		if (hop == 0 && has_reval && out->status == 304) {
			rw_cache_apply_not_modified(method, url, &reval_entry, out, out);
			rw_cache_reval_free(&reval_entry);
			free(hdr_acc.location);
			free(cur_method);
			free(cur_url);
			free(body_acc.data);
			curl_easy_cleanup(curl);
			return 0;
		}

		if (hop < max_redirs && rw_is_redirect_status(out->status) && hdr_acc.location) {
			char *raw_next = rw_resolve_redirect_url(cur_url, hdr_acc.location);
			if (!raw_next) break;
			char *next_url = rw_encode_url_spaces(raw_next);
			free(raw_next);
			if (!next_url) break;
			if (out->status == 303 &&
			    strcasecmp(cur_method, "GET") != 0 &&
			    strcasecmp(cur_method, "HEAD") != 0) {
				free(cur_method);
				cur_method = rw_strdup("GET");
				cur_body = NULL;
				cur_body_len = 0;
				drop_body_headers = 1;
			} else if ((out->status == 301 || out->status == 302) &&
			           strcasecmp(cur_method, "POST") == 0) {
				free(cur_method);
				cur_method = rw_strdup("GET");
				cur_body = NULL;
				cur_body_len = 0;
				drop_body_headers = 1;
			}
			free(cur_url);
			cur_url = next_url;
			continue;
		}
		break;
	}

	free(hdr_acc.location);
	free(cur_method);

	if (rc != CURLE_OK) {
		if (is_nav_fetch || rc == CURLE_OPERATION_TIMEDOUT) {
			fprintf(stderr, "[rw-fetch] error%s %s %s rc=%d (%s) elapsed=%lldms\n",
			        is_nav_fetch ? " nav" : "",
			        method, cur_url, (int)rc, curl_easy_strerror(rc),
			        (long long)(rw_now_ms() - fetch_start_ms));
		}
		if (has_reval) rw_cache_reval_free(&reval_entry);
		out->error = rw_strdup(curl_easy_strerror(rc));
		free(cur_url);
		free(body_acc.data);
		curl_easy_cleanup(curl);
		return -1;
	}

	curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &out->status);
	if (is_nav_fetch) {
		int64_t elapsed_ms = rw_now_ms() - fetch_start_ms;
		if (out->status >= 400 || elapsed_ms >= 5000LL) {
			fprintf(stderr, "[rw-fetch] nav %s %s status=%ld elapsed=%lldms\n",
			        method, cur_url, out->status, (long long)elapsed_ms);
		}
	}
	out->final_url = cur_url;
	out->body = body_acc.data;
	out->body_len = body_acc.len;
	if (!out->status_text) out->status_text = rw_strdup("");

	/* curl decoded the body, so the origin's encoding and length no longer
	 * describe it: the browser would try to decode plain bytes and would read
	 * only the compressed length of a larger file. A 206 partial stays as it
	 * came: it is a fragment of the coded stream. */
	rw_fix_decoded_body_headers(out, out->body_len,
	                            out->status != 206 && out->status != 304);

	if (has_reval) {
		rw_cache_note_reval_miss(url, out->status);
		rw_cache_reval_free(&reval_entry);
	}
	if (cache_pol.eligible) {
		rw_cache_store(method, url, any_hop_auth_or_cookie, out);
	}

	curl_easy_cleanup(curl);
	return 0;
}

typedef struct rw_stream_state {
	const rw_fetch_stream_cbs *cbs;
	rw_hdr_acc *hdr_acc;
	CURL *curl;
	int headers_emitted;
} rw_stream_state;

static void rw_stream_emit_headers_once(rw_stream_state *st) {
	if (!st || st->headers_emitted) return;
	st->headers_emitted = 1;
	long status = 200;
	const char *eff_url = st->hdr_acc->url;
	curl_easy_getinfo(st->curl, CURLINFO_RESPONSE_CODE, &status);
	char *curl_url = NULL;
	if (curl_easy_getinfo(st->curl, CURLINFO_EFFECTIVE_URL, &curl_url) == CURLE_OK &&
	    curl_url && *curl_url) {
		eff_url = curl_url;
	}
	if (st->cbs && st->cbs->on_headers) {
		st->cbs->on_headers(st->cbs->user_data,
		                    status,
		                    st->hdr_acc->res->status_text ? st->hdr_acc->res->status_text : "",
		                    eff_url ? eff_url : "",
		                    st->hdr_acc->res->headers,
		                    st->hdr_acc->res->header_count);
	}
}

static size_t rw_stream_write_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
	rw_stream_state *st = (rw_stream_state *)userdata;
	size_t n = size * nmemb;
	if (st->cbs && st->cbs->abort_flag && *st->cbs->abort_flag) {
		return 0;
	}
	rw_stream_emit_headers_once(st);
	if (n > 0 && st->cbs && st->cbs->on_chunk) {
		if (st->cbs->on_chunk(st->cbs->user_data, (const uint8_t *)ptr, n) != 0) {
			return 0;
		}
	}
	return n;
}

static int rw_stream_xferinfo_cb(void *clientp,
                                 curl_off_t dltotal,
                                 curl_off_t dlnow,
                                 curl_off_t ultotal,
                                 curl_off_t ulnow) {
	(void)dltotal; (void)dlnow; (void)ultotal; (void)ulnow;
	rw_stream_state *st = (rw_stream_state *)clientp;
	if (st && st->cbs && st->cbs->abort_flag && *st->cbs->abort_flag) {
		return 1;
	}
	return 0;
}

int rw_fetch_stream(rw_session_store *store,
                    const char *method,
                    const char *url,
                    const rw_header *req_headers,
                    size_t req_header_count,
                    const uint8_t *req_body,
                    size_t req_body_len,
                    const rw_fetch_stream_cbs *cbs,
                    char **err_out) {
	if (err_out) *err_out = NULL;
	if (!url || !*url || !cbs) {
		if (err_out) *err_out = rw_strdup("missing url or callbacks");
		return -1;
	}
	if (!method || !*method) method = "GET";

	if (atomic_load(&g_curl_global_init_rc) != CURLE_OK) {
		if (err_out) *err_out = rw_strdup("curl_global_init failed");
		return -1;
	}
	CURL *curl = curl_easy_init();
	if (!curl) {
		if (err_out) *err_out = rw_strdup("curl_easy_init failed");
		return -1;
	}
	CURLSH *share = rw_get_curl_share();
	if (share) curl_easy_setopt(curl, CURLOPT_SHARE, share);
	curl_easy_setopt(curl, CURLOPT_TCP_KEEPALIVE, 1L);
	curl_easy_setopt(curl, CURLOPT_PIPEWAIT, 1L);
	curl_easy_setopt(curl, CURLOPT_BUFFERSIZE, 131072L);

	const char *caller_cookie = NULL;
	for (size_t i = 0; i < req_header_count; i++) {
		const char *hn = req_headers[i].name;
		const char *hv = req_headers[i].value ? req_headers[i].value : "";
		if (hn && strcasecmp(hn, "cookie") == 0) caller_cookie = hv;
	}
	char *merged_cookie = rw_session_store_build_cookie_header(store, url, caller_cookie);

	struct curl_slist *slist = NULL;
	int has_ua = 0, has_accept = 0, has_accept_lang = 0, has_expect = 0, has_content_type = 0;
	for (size_t i = 0; i < req_header_count; i++) {
		const char *hn = req_headers[i].name;
		const char *hv = req_headers[i].value ? req_headers[i].value : "";
		if (!hn || !*hn) continue;
		if (strcasecmp(hn, "cookie") == 0) continue;
		if (strcasecmp(hn, "user-agent") == 0 && *hv) has_ua = 1;
		else if (strcasecmp(hn, "accept") == 0) has_accept = 1;
		else if (strcasecmp(hn, "accept-language") == 0) has_accept_lang = 1;
		else if (strcasecmp(hn, "expect") == 0) has_expect = 1;
		else if (strcasecmp(hn, "content-type") == 0) has_content_type = 1;
		slist = rw_append_hdr(slist, hn, hv);
	}
	slist = rw_append_cookie_header(slist, merged_cookie);
	free(merged_cookie);
	if (!has_ua) slist = rw_append_hdr(slist, "User-Agent", RW_DEFAULT_UA);
	if (!has_accept) slist = rw_append_hdr(slist, "Accept", RW_DEFAULT_ACCEPT_ANY);
	if (!has_accept_lang) slist = rw_append_hdr(slist, "Accept-Language", RW_DEFAULT_ACCEPT_LANG);
	if (!has_expect) slist = curl_slist_append(slist, "Expect:");
	int is_empty_body_method =
	    (!req_body || req_body_len == 0) &&
	    (strcasecmp(method, "POST") == 0 ||
	     strcasecmp(method, "PUT") == 0 ||
	     strcasecmp(method, "PATCH") == 0);
	if (!has_content_type && ((req_body && req_body_len > 0) || is_empty_body_method)) {
		slist = curl_slist_append(slist, "Content-Type:");
	}

	char *req_url = rw_encode_url_spaces(url);
	if (!req_url) {
		curl_slist_free_all(slist);
		if (err_out) *err_out = rw_strdup("out of memory");
		curl_easy_cleanup(curl);
		return -1;
	}

	rw_fetch_result hdr_res;
	memset(&hdr_res, 0, sizeof(hdr_res));
	rw_hdr_acc hdr_acc = {.res = &hdr_res, .store = store, .url = req_url, .location = NULL, .cap = 0};
	rw_stream_state st = {.cbs = cbs, .hdr_acc = &hdr_acc, .curl = curl, .headers_emitted = 0};

	curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
	curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 10L);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 15L);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT, 0L);
	curl_easy_setopt(curl, CURLOPT_BUFFERSIZE, 131072L);
	curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "gzip, deflate, br, zstd");
	curl_easy_setopt(curl, CURLOPT_HTTP_VERSION, (long)CURL_HTTP_VERSION_2_0);
	curl_easy_setopt(curl, CURLOPT_URL, req_url);
	curl_easy_setopt(curl, CURLOPT_IPRESOLVE, rw_ipresolve_for_url(req_url));
	curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
	curl_easy_setopt(curl, CURLOPT_HTTPHEADER, slist);
	curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, rw_write_header_cb);
	curl_easy_setopt(curl, CURLOPT_HEADERDATA, &hdr_acc);
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, rw_stream_write_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &st);
	curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
	curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, rw_stream_xferinfo_cb);
	curl_easy_setopt(curl, CURLOPT_XFERINFODATA, &st);

	struct curl_slist *resolve_list = rw_build_hairpin_resolve(req_url);
	curl_easy_setopt(curl, CURLOPT_RESOLVE, resolve_list);

	const char *proxy_url = getenv("STOMP_REMOTE_PROXY");
	if (!resolve_list && proxy_url && *proxy_url &&
	    !rw_url_bypasses_proxy(req_url) &&
	    rw_now_ms() >= atomic_load(&g_proxy_down_until_ms)) {
		curl_easy_setopt(curl, CURLOPT_PROXY, proxy_url);
	} else {
		curl_easy_setopt(curl, CURLOPT_PROXY, "");
	}

	if (req_body && req_body_len > 0) {
		curl_easy_setopt(curl, CURLOPT_POSTFIELDS, req_body);
		curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)req_body_len);
	} else if (is_empty_body_method) {
		curl_easy_setopt(curl, CURLOPT_POSTFIELDS, "");
		curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)0);
		curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
	}

	CURLcode rc = curl_easy_perform(curl);
	if (rc == CURLE_OK) {
		rw_stream_emit_headers_once(&st);
	}

	curl_easy_setopt(curl, CURLOPT_HTTPHEADER, NULL);
	curl_easy_setopt(curl, CURLOPT_RESOLVE, NULL);
	if (resolve_list) curl_slist_free_all(resolve_list);
	curl_slist_free_all(slist);
	free(hdr_acc.location);
	free(req_url);
	rw_fetch_result_free(&hdr_res);
	curl_easy_cleanup(curl);

	if (rc != CURLE_OK) {
		if (cbs->abort_flag && *cbs->abort_flag) {
			if (err_out) *err_out = rw_strdup("The operation was aborted.");
			return -2;
		}
		if (err_out) *err_out = rw_strdup(curl_easy_strerror(rc));
		return -1;
	}
	return 0;
}

size_t rw_fetch_get_rss_mb(void) {
	FILE *f = fopen("/proc/self/statm", "r");
	if (!f) return 0;
	unsigned long size = 0, resident = 0;
	int ok = fscanf(f, "%lu %lu", &size, &resident);
	fclose(f);
	if (ok != 2) return 0;
	long page = 4096;
	return (size_t)(((unsigned long long)resident * (unsigned long long)page) / (1024ULL * 1024ULL));
}

void rw_fetch_result_free(rw_fetch_result *res) {
	if (!res) return;
	free(res->status_text);
	free(res->final_url);
	for (size_t i = 0; i < res->header_count; i++) {
		free(res->headers[i].name);
		free(res->headers[i].value);
	}
	free(res->headers);
	free(res->body);
	free(res->error);
	memset(res, 0, sizeof(*res));
}
