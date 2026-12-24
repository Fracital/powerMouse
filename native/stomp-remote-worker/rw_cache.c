#include "rw_cache.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <openssl/evp.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#define RW_CACHE_MAGIC                0x52574331U /* "RWC1" */
#define RW_CACHE_VERSION              1U
#define RW_CACHE_DEFAULT_MAX_BYTES    (512ULL * 1024ULL * 1024ULL) /* 512 MiB */
#define RW_CACHE_DEFAULT_MAX_ENTRY    (64ULL * 1024ULL * 1024ULL)  /* 64 MiB */
#define RW_CACHE_IMMUTABLE_TTL        31536000LL                   /* 1 year */
#define RW_CACHE_PATH_MAX             1024

typedef struct rw_cache_disk_hdr {
	uint32_t magic;
	uint32_t version;
	uint32_t status;
	uint32_t flags;
	int64_t stored_at;
	int64_t expires_at;
	uint32_t url_len;
	uint32_t final_url_len;
	uint32_t status_text_len;
	uint32_t etag_len;
	uint32_t last_modified_len;
	uint32_t header_count;
	uint64_t body_len;
} rw_cache_disk_hdr;

typedef struct rw_cache_index_entry {
	char key_hex[65];
	uint64_t disk_bytes;
	int64_t last_used_ns;
} rw_cache_index_entry;

static pthread_once_t g_cache_once = PTHREAD_ONCE_INIT;
static pthread_mutex_t g_cache_mu = PTHREAD_MUTEX_INITIALIZER;

static char g_cache_dir[RW_CACHE_PATH_MAX];
static int g_cache_ready = 0;
static int g_allow_html = 0;
static uint64_t g_max_bytes = RW_CACHE_DEFAULT_MAX_BYTES;
static uint64_t g_max_entry_bytes = RW_CACHE_DEFAULT_MAX_ENTRY;

static rw_cache_index_entry *g_entries = NULL;
static size_t g_entry_count = 0;
static size_t g_entry_cap = 0;
static uint64_t g_total_bytes = 0;

static _Atomic uint64_t g_stat_hits = 0;
static _Atomic uint64_t g_stat_misses = 0;
static _Atomic uint64_t g_stat_stores = 0;
static _Atomic uint64_t g_stat_revalidates = 0;
static _Atomic uint64_t g_stat_evictions = 0;
static _Atomic uint64_t g_stat_html_excluded = 0;
static _Atomic uint64_t g_tmp_seq = 0;

static char *cache_strdup(const char *s) {
	if (!s) return NULL;
	size_t n = strlen(s);
	char *p = (char *)malloc(n + 1);
	if (!p) return NULL;
	memcpy(p, s, n + 1);
	return p;
}

static int64_t cache_now_ns(void) {
	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
}

static int64_t cache_parse_http_date(const char *s) {
	if (!s || !*s) return 0;
	while (*s && isspace((unsigned char)*s)) s++;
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
			return (int64_t)timegm(&tmv);
		}
	}
	return 0;
}

static int cache_mkdir_p(const char *dir) {
	char tmp[RW_CACHE_PATH_MAX];
	size_t len = strlen(dir);
	if (len == 0 || len >= sizeof(tmp)) return -1;
	memcpy(tmp, dir, len + 1);
	while (len > 1 && tmp[len - 1] == '/') {
		tmp[--len] = '\0';
	}
	for (char *p = tmp + 1; *p; p++) {
		if (*p == '/') {
			*p = '\0';
			if (mkdir(tmp, 0700) != 0 && errno != EEXIST) return -1;
			*p = '/';
		}
	}
	if (mkdir(tmp, 0700) != 0 && errno != EEXIST) return -1;
	return 0;
}

static void cache_key_for(const char *method, const char *url, char out_hex[65]) {
	char m_up[16];
	size_t mlen = 0;
	if (method) {
		while (method[mlen] && mlen < sizeof(m_up) - 1) {
			m_up[mlen] = (char)toupper((unsigned char)method[mlen]);
			mlen++;
		}
	}
	m_up[mlen] = '\0';

	unsigned char digest[EVP_MAX_MD_SIZE];
	unsigned int dlen = 0;
	EVP_MD_CTX *ctx = EVP_MD_CTX_new();
	if (ctx && EVP_DigestInit_ex(ctx, EVP_sha256(), NULL) == 1) {
		EVP_DigestUpdate(ctx, m_up, mlen);
		EVP_DigestUpdate(ctx, "\n", 1);
		EVP_DigestUpdate(ctx, url, strlen(url));
		EVP_DigestFinal_ex(ctx, digest, &dlen);
	}
	if (ctx) EVP_MD_CTX_free(ctx);

	static const char hex[] = "0123456789abcdef";
	for (unsigned int i = 0; i < 32 && i < dlen; i++) {
		out_hex[i * 2] = hex[(digest[i] >> 4) & 0x0f];
		out_hex[i * 2 + 1] = hex[digest[i] & 0x0f];
	}
	out_hex[64] = '\0';
}

static int cache_entry_path(const char *key_hex, char *buf, size_t cap) {
	int n = snprintf(buf, cap, "%s/%s.rwc", g_cache_dir, key_hex);
	return (n > 0 && (size_t)n < cap) ? 0 : -1;
}

static int cache_is_hex64_rwc(const char *name, char out_hex[65]) {
	if (strlen(name) != 68) return 0;
	if (strcmp(name + 64, ".rwc") != 0) return 0;
	for (int i = 0; i < 64; i++) {
		char c = name[i];
		if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
	}
	memcpy(out_hex, name, 64);
	out_hex[64] = '\0';
	return 1;
}

static size_t cache_index_lower_bound_locked(const char *key_hex) {
	size_t lo = 0;
	size_t hi = g_entry_count;
	while (lo < hi) {
		size_t mid = lo + (hi - lo) / 2;
		if (memcmp(g_entries[mid].key_hex, key_hex, 64) < 0) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

static ssize_t cache_index_find_locked(const char *key_hex) {
	size_t pos = cache_index_lower_bound_locked(key_hex);
	if (pos < g_entry_count &&
	    memcmp(g_entries[pos].key_hex, key_hex, 64) == 0) {
		return (ssize_t)pos;
	}
	return -1;
}

static int cache_index_key_cmp(const void *a, const void *b) {
	const rw_cache_index_entry *ea = (const rw_cache_index_entry *)a;
	const rw_cache_index_entry *eb = (const rw_cache_index_entry *)b;
	return memcmp(ea->key_hex, eb->key_hex, 64);
}

/* Startup directory entries have unique filenames; append then sort once. */
static void cache_index_append_locked(const char *key_hex, uint64_t disk_bytes, int64_t now_ns) {
	if (g_entry_count == g_entry_cap) {
		size_t ncap = g_entry_cap ? g_entry_cap * 2 : 64;
		rw_cache_index_entry *ne =
		    (rw_cache_index_entry *)realloc(g_entries, ncap * sizeof(*ne));
		if (!ne) return;
		g_entries = ne;
		g_entry_cap = ncap;
	}
	memcpy(g_entries[g_entry_count].key_hex, key_hex, 65);
	g_entries[g_entry_count].disk_bytes = disk_bytes;
	g_entries[g_entry_count].last_used_ns = now_ns;
	g_entry_count++;
	g_total_bytes += disk_bytes;
}

static void cache_index_remove_locked(size_t idx) {
	if (idx >= g_entry_count) return;
	if (g_total_bytes >= g_entries[idx].disk_bytes) {
		g_total_bytes -= g_entries[idx].disk_bytes;
	} else {
		g_total_bytes = 0;
	}
	if (idx + 1 < g_entry_count) {
		memmove(&g_entries[idx], &g_entries[idx + 1],
		        (g_entry_count - idx - 1) * sizeof(*g_entries));
	}
	g_entry_count--;
}

static void cache_index_upsert_locked(const char *key_hex, uint64_t disk_bytes, int64_t now_ns) {
	size_t pos = cache_index_lower_bound_locked(key_hex);
	if (pos < g_entry_count &&
	    memcmp(g_entries[pos].key_hex, key_hex, 64) == 0) {
		if (g_total_bytes >= g_entries[pos].disk_bytes) {
			g_total_bytes -= g_entries[pos].disk_bytes;
		} else {
			g_total_bytes = 0;
		}
		g_entries[pos].disk_bytes = disk_bytes;
		g_entries[pos].last_used_ns = now_ns;
		g_total_bytes += disk_bytes;
		return;
	}
	if (g_entry_count == g_entry_cap) {
		size_t ncap = g_entry_cap ? g_entry_cap * 2 : 64;
		rw_cache_index_entry *ne =
		    (rw_cache_index_entry *)realloc(g_entries, ncap * sizeof(*ne));
		if (!ne) return;
		g_entries = ne;
		g_entry_cap = ncap;
	}
	if (pos < g_entry_count) {
		memmove(&g_entries[pos + 1], &g_entries[pos],
		        (g_entry_count - pos) * sizeof(*g_entries));
	}
	memcpy(g_entries[pos].key_hex, key_hex, 65);
	g_entries[pos].disk_bytes = disk_bytes;
	g_entries[pos].last_used_ns = now_ns;
	g_entry_count++;
	g_total_bytes += disk_bytes;
}

static void cache_evict_lru_locked(uint64_t target_bytes, const char *protect_key) {
	size_t evicted = 0;
	uint64_t freed = 0;
	while (g_total_bytes > target_bytes && g_entry_count > 0) {
		ssize_t victim = -1;
		int64_t oldest_ns = INT64_MAX;
		for (size_t i = 0; i < g_entry_count; i++) {
			if (protect_key && strcmp(g_entries[i].key_hex, protect_key) == 0) {
				continue;
			}
			if (g_entries[i].last_used_ns < oldest_ns) {
				oldest_ns = g_entries[i].last_used_ns;
				victim = (ssize_t)i;
			}
		}
		if (victim < 0) break;

		char path[RW_CACHE_PATH_MAX];
		if (cache_entry_path(g_entries[victim].key_hex, path, sizeof(path)) == 0) {
			unlink(path);
		}
		uint64_t sz = g_entries[victim].disk_bytes;
		cache_index_remove_locked((size_t)victim);
		evicted++;
		freed += sz;
	}
	if (evicted > 0) {
		atomic_fetch_add(&g_stat_evictions, evicted);
		fprintf(stderr,
		        "[rw-cache] EVICT count=%zu freed=%lluB disk=%lluB/%lluB entries=%zu\n",
		        evicted,
		        (unsigned long long)freed,
		        (unsigned long long)g_total_bytes,
		        (unsigned long long)g_max_bytes,
		        g_entry_count);
		fflush(stderr);
	}
}

static void cache_init_once(void) {
	const char *env_dir = getenv("STOMP_RW_CACHE_DIR");
	const char *rt_dir = getenv("RUNTIME_DIRECTORY");
	const char *xdg_dir = getenv("XDG_RUNTIME_DIR");

	if (env_dir && *env_dir) {
		snprintf(g_cache_dir, sizeof(g_cache_dir), "%s", env_dir);
	} else if (rt_dir && *rt_dir) {
		snprintf(g_cache_dir, sizeof(g_cache_dir), "%s/http-cache", rt_dir);
	} else if (xdg_dir && *xdg_dir) {
		snprintf(g_cache_dir, sizeof(g_cache_dir), "%s/stomp-remote-worker/http-cache", xdg_dir);
	} else {
		snprintf(g_cache_dir, sizeof(g_cache_dir), "/tmp/stomp-remote-worker-http-cache");
	}

	const char *env_max = getenv("STOMP_RW_CACHE_MAX_BYTES");
	if (env_max && *env_max) {
		unsigned long long v = strtoull(env_max, NULL, 10);
		if (v >= 4096ULL) g_max_bytes = (uint64_t)v;
	}
	const char *env_entry = getenv("STOMP_RW_CACHE_MAX_ENTRY_BYTES");
	if (env_entry && *env_entry) {
		unsigned long long v = strtoull(env_entry, NULL, 10);
		if (v >= 1024ULL) g_max_entry_bytes = (uint64_t)v;
	}
	if (g_max_entry_bytes > g_max_bytes) {
		g_max_entry_bytes = g_max_bytes;
	}

	const char *env_allow_html = getenv("STOMP_RW_CACHE_ALLOW_HTML");
	if (env_allow_html && strcmp(env_allow_html, "1") == 0) {
		g_allow_html = 1;
	}

	if (cache_mkdir_p(g_cache_dir) != 0) {
		fprintf(stderr, "[rw-cache] INIT failed to create dir=%s: %s\n",
		        g_cache_dir, strerror(errno));
		fflush(stderr);
		return;
	}

	pthread_mutex_lock(&g_cache_mu);
	DIR *d = opendir(g_cache_dir);
	if (d) {
		struct dirent *de;
		while ((de = readdir(d)) != NULL) {
			if (de->d_name[0] == '.') {
				/* Remove any leftover temp files from a prior crash. */
				if (strncmp(de->d_name, ".tmp.", 5) == 0) {
					char tpath[RW_CACHE_PATH_MAX];
					int n = snprintf(tpath, sizeof(tpath), "%s/%s", g_cache_dir, de->d_name);
					if (n > 0 && (size_t)n < sizeof(tpath)) unlink(tpath);
				}
				continue;
			}
			char key_hex[65];
			if (!cache_is_hex64_rwc(de->d_name, key_hex)) continue;
			char fpath[RW_CACHE_PATH_MAX];
			if (cache_entry_path(key_hex, fpath, sizeof(fpath)) != 0) continue;
			struct stat st;
			if (stat(fpath, &st) != 0 || !S_ISREG(st.st_mode)) continue;
			int64_t mtime_ns = (int64_t)st.st_mtim.tv_sec * 1000000000LL +
			                   (int64_t)st.st_mtim.tv_nsec;
			cache_index_append_locked(key_hex, (uint64_t)st.st_size, mtime_ns);
		}
		closedir(d);
	}
	if (g_entry_count > 1) {
		qsort(g_entries, g_entry_count, sizeof(*g_entries), cache_index_key_cmp);
	}
	if (g_total_bytes > g_max_bytes) {
		cache_evict_lru_locked(g_max_bytes, NULL);
	}
	g_cache_ready = 1;
	fprintf(stderr,
	        "[rw-cache] INIT dir=%s max_bytes=%llu max_entry=%llu allow_html=%d restored_entries=%zu restored_bytes=%llu\n",
	        g_cache_dir,
	        (unsigned long long)g_max_bytes,
	        (unsigned long long)g_max_entry_bytes,
	        g_allow_html,
	        g_entry_count,
	        (unsigned long long)g_total_bytes);
	fflush(stderr);
	pthread_mutex_unlock(&g_cache_mu);
}

static void cache_ensure_init(void) {
	pthread_once(&g_cache_once, cache_init_once);
}

/* Parse Cache-Control directive list (RFC 9111 Section 5.2). */
typedef struct rw_cc_parsed {
	int has_cc;
	int no_store;
	int is_private;
	int is_public;
	int no_cache;
	int must_revalidate;
	int immutable;
	int has_max_age;
	int64_t max_age;
	int has_s_maxage;
	int64_t s_maxage;
} rw_cc_parsed;

static void cache_parse_cc_value(const char *val, rw_cc_parsed *cc) {
	if (!val || !*val) return;
	cc->has_cc = 1;
	const char *p = val;
	while (*p) {
		while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
		if (!*p) break;

		const char *tok_start = p;
		while (*p && !isspace((unsigned char)*p) && *p != ',' && *p != '=') p++;
		size_t tok_len = (size_t)(p - tok_start);

		while (*p && isspace((unsigned char)*p)) p++;
		const char *arg_start = NULL;
		size_t arg_len = 0;
		if (*p == '=') {
			p++;
			while (*p && isspace((unsigned char)*p)) p++;
			if (*p == '"') {
				p++;
				arg_start = p;
				while (*p && *p != '"') {
					if (*p == '\\' && p[1]) p++;
					p++;
				}
				arg_len = (size_t)(p - arg_start);
				if (*p == '"') p++;
			} else {
				arg_start = p;
				while (*p && *p != ',' && !isspace((unsigned char)*p)) p++;
				arg_len = (size_t)(p - arg_start);
			}
		}
		while (*p && *p != ',') p++;
		if (*p == ',') p++;

		if (tok_len == 8 && strncasecmp(tok_start, "no-store", 8) == 0) {
			cc->no_store = 1;
		} else if (tok_len == 7 && strncasecmp(tok_start, "private", 7) == 0) {
			cc->is_private = 1;
		} else if (tok_len == 6 && strncasecmp(tok_start, "public", 6) == 0) {
			cc->is_public = 1;
		} else if (tok_len == 8 && strncasecmp(tok_start, "no-cache", 8) == 0) {
			cc->no_cache = 1;
		} else if (tok_len == 15 && strncasecmp(tok_start, "must-revalidate", 15) == 0) {
			cc->must_revalidate = 1;
		} else if (tok_len == 9 && strncasecmp(tok_start, "immutable", 9) == 0) {
			cc->immutable = 1;
		} else if (tok_len == 7 && strncasecmp(tok_start, "max-age", 7) == 0 && arg_start && arg_len > 0) {
			char numbuf[32];
			size_t clen = arg_len < sizeof(numbuf) - 1 ? arg_len : sizeof(numbuf) - 1;
			memcpy(numbuf, arg_start, clen);
			numbuf[clen] = '\0';
			char *endp = NULL;
			long long v = strtoll(numbuf, &endp, 10);
			if (endp && endp != numbuf) {
				cc->has_max_age = 1;
				cc->max_age = (int64_t)v;
			}
		} else if (tok_len == 8 && strncasecmp(tok_start, "s-maxage", 8) == 0 && arg_start && arg_len > 0) {
			char numbuf[32];
			size_t clen = arg_len < sizeof(numbuf) - 1 ? arg_len : sizeof(numbuf) - 1;
			memcpy(numbuf, arg_start, clen);
			numbuf[clen] = '\0';
			char *endp = NULL;
			long long v = strtoll(numbuf, &endp, 10);
			if (endp && endp != numbuf) {
				cc->has_s_maxage = 1;
				cc->s_maxage = (int64_t)v;
			}
		}
	}
}

static int cache_vary_is_unsafe(const char *val) {
	if (!val || !*val) return 0;
	const char *p = val;
	while (*p) {
		while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
		if (!*p) break;
		const char *start = p;
		while (*p && *p != ',' && !isspace((unsigned char)*p)) p++;
		size_t len = (size_t)(p - start);
		if ((len == 1 && start[0] == '*') ||
		    (len == 6 && strncasecmp(start, "cookie", 6) == 0) ||
		    (len == 13 && strncasecmp(start, "authorization", 13) == 0)) {
			return 1;
		}
		while (*p && *p != ',') p++;
		if (*p == ',') p++;
	}
	return 0;
}

static int cache_has_static_asset_ext(const char *fname, size_t flen) {
	static const char *exts[] = {
		".js", ".mjs", ".css", ".wasm", ".woff2", ".woff", ".ttf", ".otf",
		".png", ".jpg", ".jpeg", ".webp", ".avif", ".svg", ".ico", ".gif",
		".mp4", ".webm"
	};
	for (size_t i = 0; i < sizeof(exts) / sizeof(exts[0]); i++) {
		size_t elen = strlen(exts[i]);
		if (flen > elen && strncasecmp(fname + flen - elen, exts[i], elen) == 0) {
			return 1;
		}
	}
	return 0;
}

/* Detect content-hashed static asset paths such as:
 *   /assets/web.620ac19e7fa507e5.js
 *   /assets/6b8598a30326ba84.module.wasm
 *   /static/app-a1b2c3d4e5f6.css */
static int cache_is_hashed_asset_path(const char *url) {
	if (!url || !*url) return 0;
	const char *sep = strstr(url, "://");
	const char *p = sep ? sep + 3 : url;
	const char *path_start = strchr(p, '/');
	if (!path_start) return 0;
	const char *path_end = strpbrk(path_start, "?#");
	size_t plen = path_end ? (size_t)(path_end - path_start) : strlen(path_start);
	if (plen == 0) return 0;

	const char *last_slash = NULL;
	for (size_t i = 0; i < plen; i++) {
		if (path_start[i] == '/') last_slash = path_start + i;
	}
	const char *fname = last_slash ? last_slash + 1 : path_start;
	size_t flen = (size_t)((path_start + plen) - fname);
	if (flen < 12) return 0;
	if (!cache_has_static_asset_ext(fname, flen)) return 0;

	/* Scan '.', '-', and '_' delimited tokens for a hex hash >= 8 chars. */
	size_t i = 0;
	while (i < flen) {
		while (i < flen && (fname[i] == '.' || fname[i] == '-' || fname[i] == '_')) i++;
		size_t seg_start = i;
		while (i < flen && fname[i] != '.' && fname[i] != '-' && fname[i] != '_') i++;
		size_t seg_len = i - seg_start;
		if (seg_len >= 8 && seg_len <= 64) {
			int all_hex = 1;
			int has_digit = 0;
			int has_alpha = 0;
			for (size_t j = 0; j < seg_len; j++) {
				char c = fname[seg_start + j];
				if (c >= '0' && c <= '9') {
					has_digit = 1;
				} else if ((c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
					has_alpha = 1;
				} else {
					all_hex = 0;
					break;
				}
			}
			if (all_hex && ((has_digit && has_alpha) || seg_len >= 16)) {
				return 1;
			}
		}
	}
	return 0;
}

static int cache_is_html_mime(const char *ct) {
	if (!ct || !*ct) return 0;
	while (*ct && isspace((unsigned char)*ct)) ct++;
	const char *end = ct;
	while (*end && *end != ';' && !isspace((unsigned char)*end)) end++;
	size_t len = (size_t)(end - ct);
	return (len == 9 && strncasecmp(ct, "text/html", 9) == 0) ||
	       (len == 21 && strncasecmp(ct, "application/xhtml+xml", 21) == 0);
}

static int cache_accept_wants_html(const char *accept) {
	if (!accept || !*accept) return 0;
	const char *p = accept;
	while (*p) {
		while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
		if (!*p) break;
		const char *start = p;
		while (*p && *p != ',' && *p != ';') p++;
		const char *end = p;
		while (end > start && isspace((unsigned char)end[-1])) end--;
		size_t len = (size_t)(end - start);
		if ((len == 9 && strncasecmp(start, "text/html", 9) == 0) ||
		    (len == 21 && strncasecmp(start, "application/xhtml+xml", 21) == 0)) {
			return 1;
		}
		while (*p && *p != ',') p++;
		if (*p == ',') p++;
	}
	return 0;
}

static int cache_response_is_html(const rw_fetch_result *res) {
	if (!res) return 0;
	for (size_t i = 0; i < res->header_count; i++) {
		const char *hn = res->headers[i].name;
		const char *hv = res->headers[i].value;
		if (hn && strcasecmp(hn, "content-type") == 0 && cache_is_html_mime(hv)) {
			return 1;
		}
	}
	return 0;
}

void rw_cache_eval_request(const char *method,
                           const rw_header *req_headers,
                           size_t req_header_count,
                           size_t req_body_len,
                           const char *merged_cookie,
                           rw_cache_req_policy *out) {
	cache_ensure_init();
	memset(out, 0, sizeof(*out));
	if (!method || !*method) method = "GET";
	if (strcasecmp(method, "GET") != 0 && strcasecmp(method, "HEAD") != 0) {
		return;
	}
	if (req_body_len > 0) {
		return;
	}
	if (merged_cookie && *merged_cookie) {
		out->has_auth_or_cookie = 1;
	}

	rw_cc_parsed req_cc;
	memset(&req_cc, 0, sizeof(req_cc));
	int pragma_no_cache = 0;

	for (size_t i = 0; i < req_header_count; i++) {
		const char *hn = req_headers[i].name;
		const char *hv = req_headers[i].value ? req_headers[i].value : "";
		if (!hn || !*hn) continue;
		if (strcasecmp(hn, "range") == 0 ||
		    strcasecmp(hn, "if-none-match") == 0 ||
		    strcasecmp(hn, "if-modified-since") == 0 ||
		    strcasecmp(hn, "if-match") == 0 ||
		    strcasecmp(hn, "if-unmodified-since") == 0) {
			return;
		}
		if (!g_allow_html) {
			if ((strcasecmp(hn, "sec-fetch-mode") == 0 && strcasecmp(hv, "navigate") == 0) ||
			    (strcasecmp(hn, "accept") == 0 && cache_accept_wants_html(hv))) {
				out->html_excluded = 1;
				return;
			}
		}
		if (strcasecmp(hn, "authorization") == 0 && *hv) {
			out->has_auth_or_cookie = 1;
		} else if (strcasecmp(hn, "cookie") == 0 && *hv) {
			out->has_auth_or_cookie = 1;
		} else if (strcasecmp(hn, "cache-control") == 0) {
			cache_parse_cc_value(hv, &req_cc);
		} else if (strcasecmp(hn, "pragma") == 0 && strcasestr(hv, "no-cache") != NULL) {
			pragma_no_cache = 1;
		}
	}

	if (req_cc.no_store) {
		return;
	}
	if (req_cc.no_cache || (req_cc.has_max_age && req_cc.max_age <= 0) ||
	    (!req_cc.has_cc && pragma_no_cache)) {
		out->force_revalidate = 1;
	}
	out->eligible = 1;
}

static int read_exact(int fd, void *buf, size_t n) {
	uint8_t *p = (uint8_t *)buf;
	size_t got = 0;
	while (got < n) {
		ssize_t r = read(fd, p + got, n - got);
		if (r < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (r == 0) return -1;
		got += (size_t)r;
	}
	return 0;
}

static int write_exact(int fd, const void *buf, size_t n) {
	const uint8_t *p = (const uint8_t *)buf;
	size_t sent = 0;
	while (sent < n) {
		ssize_t w = write(fd, p + sent, n - sent);
		if (w < 0) {
			if (errno == EINTR) continue;
			return -1;
		}
		if (w == 0) return -1;
		sent += (size_t)w;
	}
	return 0;
}

static char *read_len_string(int fd, uint32_t len) {
	char *s = (char *)malloc((size_t)len + 1);
	if (!s) return NULL;
	if (len > 0 && read_exact(fd, s, len) != 0) {
		free(s);
		return NULL;
	}
	s[len] = '\0';
	return s;
}

typedef struct rw_cache_disk_entry {
	rw_cache_disk_hdr hdr;
	char *url;
	char *etag;
	char *last_modified;
	rw_fetch_result res;
} rw_cache_disk_entry;

static void cache_disk_entry_free(rw_cache_disk_entry *e) {
	free(e->url);
	free(e->etag);
	free(e->last_modified);
	rw_fetch_result_free(&e->res);
	memset(e, 0, sizeof(*e));
}

static int cache_read_file(const char *path, const char *expected_url, rw_cache_disk_entry *out) {
	memset(out, 0, sizeof(*out));
	int fd = open(path, O_RDONLY);
	if (fd < 0) return -1;

	struct stat st;
	if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
		close(fd);
		return -1;
	}

	if (read_exact(fd, &out->hdr, sizeof(out->hdr)) != 0 ||
	    out->hdr.magic != RW_CACHE_MAGIC ||
	    out->hdr.version != RW_CACHE_VERSION ||
	    out->hdr.url_len > 65536 ||
	    out->hdr.final_url_len > 65536 ||
	    out->hdr.status_text_len > 1024 ||
	    out->hdr.etag_len > 4096 ||
	    out->hdr.last_modified_len > 256 ||
	    out->hdr.header_count > 1024 ||
	    out->hdr.body_len > (uint64_t)st.st_size) {
		close(fd);
		return -1;
	}

	out->url = read_len_string(fd, out->hdr.url_len);
	out->res.final_url = read_len_string(fd, out->hdr.final_url_len);
	out->res.status_text = read_len_string(fd, out->hdr.status_text_len);
	out->etag = read_len_string(fd, out->hdr.etag_len);
	out->last_modified = read_len_string(fd, out->hdr.last_modified_len);
	if (!out->url || !out->res.final_url || !out->res.status_text ||
	    !out->etag || !out->last_modified) {
		close(fd);
		cache_disk_entry_free(out);
		return -1;
	}
	if (expected_url && strcmp(out->url, expected_url) != 0) {
		close(fd);
		cache_disk_entry_free(out);
		return -1;
	}

	out->res.status = (long)out->hdr.status;
	if (out->hdr.header_count > 0) {
		out->res.headers = (rw_header *)calloc(out->hdr.header_count, sizeof(rw_header));
		if (!out->res.headers) {
			close(fd);
			cache_disk_entry_free(out);
			return -1;
		}
		for (uint32_t i = 0; i < out->hdr.header_count; i++) {
			uint32_t lens[2];
			if (read_exact(fd, lens, sizeof(lens)) != 0 ||
			    lens[0] > 8192 || lens[1] > 65536) {
				close(fd);
				cache_disk_entry_free(out);
				return -1;
			}
			out->res.headers[i].name = read_len_string(fd, lens[0]);
			out->res.headers[i].value = read_len_string(fd, lens[1]);
			if (!out->res.headers[i].name || !out->res.headers[i].value) {
				out->res.header_count = i + 1;
				close(fd);
				cache_disk_entry_free(out);
				return -1;
			}
			out->res.header_count = i + 1;
		}
	}

	size_t blen = (size_t)out->hdr.body_len;
	out->res.body = (uint8_t *)malloc(blen + 1);
	if (!out->res.body) {
		close(fd);
		cache_disk_entry_free(out);
		return -1;
	}
	if (blen > 0 && read_exact(fd, out->res.body, blen) != 0) {
		close(fd);
		cache_disk_entry_free(out);
		return -1;
	}
	out->res.body[blen] = '\0';
	out->res.body_len = blen;

	close(fd);
	return 0;
}

static int cache_write_atomic(const char *key_hex,
                              const char *url,
                              uint32_t flags,
                              int64_t stored_at,
                              int64_t expires_at,
                              const char *etag,
                              const char *last_modified,
                              const rw_fetch_result *res,
                              uint64_t *written_bytes_out) {
	const char *final_url = res->final_url ? res->final_url : url;
	const char *status_text = res->status_text ? res->status_text : "";
	const char *et = etag ? etag : "";
	const char *lm = last_modified ? last_modified : "";

	rw_cache_disk_hdr hdr;
	memset(&hdr, 0, sizeof(hdr));
	hdr.magic = RW_CACHE_MAGIC;
	hdr.version = RW_CACHE_VERSION;
	hdr.status = (uint32_t)res->status;
	hdr.flags = flags;
	hdr.stored_at = stored_at;
	hdr.expires_at = expires_at;
	hdr.url_len = (uint32_t)strlen(url);
	hdr.final_url_len = (uint32_t)strlen(final_url);
	hdr.status_text_len = (uint32_t)strlen(status_text);
	hdr.etag_len = (uint32_t)strlen(et);
	hdr.last_modified_len = (uint32_t)strlen(lm);
	hdr.header_count = (uint32_t)res->header_count;
	hdr.body_len = (uint64_t)res->body_len;

	uint64_t total_size = (uint64_t)sizeof(hdr) +
	                      hdr.url_len + hdr.final_url_len + hdr.status_text_len +
	                      hdr.etag_len + hdr.last_modified_len + hdr.body_len;
	for (size_t i = 0; i < res->header_count; i++) {
		const char *hn = res->headers[i].name ? res->headers[i].name : "";
		const char *hv = res->headers[i].value ? res->headers[i].value : "";
		total_size += 8ULL + (uint64_t)strlen(hn) + (uint64_t)strlen(hv);
	}
	if (total_size > g_max_entry_bytes || total_size > g_max_bytes) {
		return -1;
	}

	uint64_t seq = atomic_fetch_add(&g_tmp_seq, 1);
	char tmp_path[RW_CACHE_PATH_MAX];
	char final_path[RW_CACHE_PATH_MAX];
	int tn = snprintf(tmp_path, sizeof(tmp_path), "%s/.tmp.%ld.%llu.%s",
	                  g_cache_dir, (long)getpid(), (unsigned long long)seq, key_hex);
	if (tn <= 0 || (size_t)tn >= sizeof(tmp_path)) return -1;
	if (cache_entry_path(key_hex, final_path, sizeof(final_path)) != 0) return -1;

	int fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL, 0600);
	if (fd < 0) return -1;

	int ok = 1;
	if (write_exact(fd, &hdr, sizeof(hdr)) != 0) ok = 0;
	if (ok && hdr.url_len > 0 && write_exact(fd, url, hdr.url_len) != 0) ok = 0;
	if (ok && hdr.final_url_len > 0 && write_exact(fd, final_url, hdr.final_url_len) != 0) ok = 0;
	if (ok && hdr.status_text_len > 0 && write_exact(fd, status_text, hdr.status_text_len) != 0) ok = 0;
	if (ok && hdr.etag_len > 0 && write_exact(fd, et, hdr.etag_len) != 0) ok = 0;
	if (ok && hdr.last_modified_len > 0 && write_exact(fd, lm, hdr.last_modified_len) != 0) ok = 0;

	for (size_t i = 0; ok && i < res->header_count; i++) {
		const char *hn = res->headers[i].name ? res->headers[i].name : "";
		const char *hv = res->headers[i].value ? res->headers[i].value : "";
		uint32_t lens[2] = {(uint32_t)strlen(hn), (uint32_t)strlen(hv)};
		if (write_exact(fd, lens, sizeof(lens)) != 0) {
			ok = 0;
			break;
		}
		if (lens[0] > 0 && write_exact(fd, hn, lens[0]) != 0) {
			ok = 0;
			break;
		}
		if (lens[1] > 0 && write_exact(fd, hv, lens[1]) != 0) {
			ok = 0;
			break;
		}
	}
	if (ok && res->body && res->body_len > 0) {
		if (write_exact(fd, res->body, res->body_len) != 0) ok = 0;
	}
	if (close(fd) != 0) ok = 0;

	if (!ok) {
		unlink(tmp_path);
		return -1;
	}
	if (rename(tmp_path, final_path) != 0) {
		unlink(tmp_path);
		return -1;
	}

	int64_t now_ns = cache_now_ns();
	pthread_mutex_lock(&g_cache_mu);
	cache_index_upsert_locked(key_hex, total_size, now_ns);
	if (g_total_bytes > g_max_bytes) {
		cache_evict_lru_locked(g_max_bytes, key_hex);
	}
	pthread_mutex_unlock(&g_cache_mu);

	if (written_bytes_out) *written_bytes_out = total_size;
	return 0;
}

static void cache_touch_lru(const char *key_hex, const char *path) {
	int64_t now_ns = cache_now_ns();
	pthread_mutex_lock(&g_cache_mu);
	ssize_t idx = cache_index_find_locked(key_hex);
	if (idx >= 0) {
		g_entries[idx].last_used_ns = now_ns;
	}
	pthread_mutex_unlock(&g_cache_mu);
	utimensat(AT_FDCWD, path, NULL, 0);
}

static void cache_remove_entry(const char *key_hex, const char *path) {
	unlink(path);
	pthread_mutex_lock(&g_cache_mu);
	ssize_t idx = cache_index_find_locked(key_hex);
	if (idx >= 0) cache_index_remove_locked((size_t)idx);
	pthread_mutex_unlock(&g_cache_mu);
}

rw_cache_lookup_status rw_cache_lookup(const char *method,
                                       const char *url,
                                       const rw_cache_req_policy *policy,
                                       rw_fetch_result *hit_out,
                                       rw_cache_reval_entry *reval_out) {
	cache_ensure_init();
	if (!g_cache_ready || !policy || !url || !*url) {
		return RW_CACHE_MISS;
	}
	if (policy->html_excluded) {
		uint64_t misses = atomic_fetch_add(&g_stat_misses, 1) + 1;
		uint64_t hexcl = atomic_fetch_add(&g_stat_html_excluded, 1) + 1;
		fprintf(stderr,
		        "[rw-cache] MISS url=%s reason=html_excluded hits=%llu misses=%llu stores=%llu reval=%llu html_excluded=%llu\n",
		        url,
		        (unsigned long long)atomic_load(&g_stat_hits),
		        (unsigned long long)misses,
		        (unsigned long long)atomic_load(&g_stat_stores),
		        (unsigned long long)atomic_load(&g_stat_revalidates),
		        (unsigned long long)hexcl);
		fflush(stderr);
		return RW_CACHE_MISS;
	}
	if (!policy->eligible) {
		return RW_CACHE_MISS;
	}

	char key_hex[65];
	cache_key_for(method, url, key_hex);
	char path[RW_CACHE_PATH_MAX];
	if (cache_entry_path(key_hex, path, sizeof(path)) != 0) {
		return RW_CACHE_MISS;
	}

	rw_cache_disk_entry entry;
	if (cache_read_file(path, url, &entry) != 0) {
		uint64_t misses = atomic_fetch_add(&g_stat_misses, 1) + 1;
		fprintf(stderr,
		        "[rw-cache] MISS url=%s reason=not_found hits=%llu misses=%llu stores=%llu reval=%llu html_excluded=%llu\n",
		        url,
		        (unsigned long long)atomic_load(&g_stat_hits),
		        (unsigned long long)misses,
		        (unsigned long long)atomic_load(&g_stat_stores),
		        (unsigned long long)atomic_load(&g_stat_revalidates),
		        (unsigned long long)atomic_load(&g_stat_html_excluded));
		fflush(stderr);
		return RW_CACHE_MISS;
	}

	/* Defensive lookup-side guard: never serve an HTML entry when HTML caching is disabled. */
	if (!g_allow_html && cache_response_is_html(&entry.res)) {
		cache_disk_entry_free(&entry);
		uint64_t misses = atomic_fetch_add(&g_stat_misses, 1) + 1;
		uint64_t hexcl = atomic_fetch_add(&g_stat_html_excluded, 1) + 1;
		fprintf(stderr,
		        "[rw-cache] MISS url=%s reason=html_excluded hits=%llu misses=%llu stores=%llu reval=%llu html_excluded=%llu\n",
		        url,
		        (unsigned long long)atomic_load(&g_stat_hits),
		        (unsigned long long)misses,
		        (unsigned long long)atomic_load(&g_stat_stores),
		        (unsigned long long)atomic_load(&g_stat_revalidates),
		        (unsigned long long)hexcl);
		fflush(stderr);
		return RW_CACHE_MISS;
	}

	/* Hard multi-tenant rule: never serve a cached entry for a request with
	 * Authorization or Cookie unless the response explicitly declared itself public. */
	if (policy->has_auth_or_cookie && !(entry.hdr.flags & RW_CACHE_FLAG_PUBLIC)) {
		cache_disk_entry_free(&entry);
		uint64_t misses = atomic_fetch_add(&g_stat_misses, 1) + 1;
		fprintf(stderr,
		        "[rw-cache] MISS url=%s reason=auth_cookie_not_public hits=%llu misses=%llu stores=%llu reval=%llu html_excluded=%llu\n",
		        url,
		        (unsigned long long)atomic_load(&g_stat_hits),
		        (unsigned long long)misses,
		        (unsigned long long)atomic_load(&g_stat_stores),
		        (unsigned long long)atomic_load(&g_stat_revalidates),
		        (unsigned long long)atomic_load(&g_stat_html_excluded));
		fflush(stderr);
		return RW_CACHE_MISS;
	}

	int64_t now = (int64_t)time(NULL);
	int is_immutable = (entry.hdr.flags & RW_CACHE_FLAG_IMMUTABLE) != 0;
	int is_fresh = 0;

	if (!policy->force_revalidate) {
		if (is_immutable) {
			/* Immutable assets bypass expiry check and revalidation. */
			is_fresh = 1;
		} else if (entry.hdr.expires_at > 0 && now < entry.hdr.expires_at) {
			is_fresh = 1;
		}
	}

	if (is_fresh) {
		*hit_out = entry.res;
		memset(&entry.res, 0, sizeof(entry.res));
		cache_disk_entry_free(&entry);
		cache_touch_lru(key_hex, path);

		uint64_t hits = atomic_fetch_add(&g_stat_hits, 1) + 1;
		pthread_mutex_lock(&g_cache_mu);
		uint64_t disk_b = g_total_bytes;
		pthread_mutex_unlock(&g_cache_mu);
		fprintf(stderr,
		        "[rw-cache] HIT url=%s bytes=%zu immutable=%d hits=%llu misses=%llu stores=%llu reval=%llu html_excluded=%llu disk=%lluB\n",
		        url,
		        hit_out->body_len,
		        is_immutable,
		        (unsigned long long)hits,
		        (unsigned long long)atomic_load(&g_stat_misses),
		        (unsigned long long)atomic_load(&g_stat_stores),
		        (unsigned long long)atomic_load(&g_stat_revalidates),
		        (unsigned long long)atomic_load(&g_stat_html_excluded),
		        (unsigned long long)disk_b);
		fflush(stderr);
		return RW_CACHE_HIT;
	}

	/* Stale or force_revalidate: if we have ETag or Last-Modified, return for 304 revalidation. */
	int has_etag = (entry.etag && entry.etag[0] != '\0');
	int has_lm = (entry.last_modified && entry.last_modified[0] != '\0');
	if ((has_etag || has_lm) && reval_out) {
		memset(reval_out, 0, sizeof(*reval_out));
		memcpy(reval_out->key_hex, key_hex, 65);
		reval_out->flags = entry.hdr.flags;
		reval_out->etag = has_etag ? entry.etag : NULL;
		reval_out->last_modified = has_lm ? entry.last_modified : NULL;
		if (!has_etag) free(entry.etag);
		if (!has_lm) free(entry.last_modified);
		entry.etag = NULL;
		entry.last_modified = NULL;
		reval_out->cached = entry.res;
		memset(&entry.res, 0, sizeof(entry.res));
		cache_disk_entry_free(&entry);
		return RW_CACHE_REVALIDATE;
	}

	cache_disk_entry_free(&entry);
	uint64_t misses = atomic_fetch_add(&g_stat_misses, 1) + 1;
	fprintf(stderr,
	        "[rw-cache] MISS url=%s reason=stale_no_validator hits=%llu misses=%llu stores=%llu reval=%llu\n",
	        url,
	        (unsigned long long)atomic_load(&g_stat_hits),
	        (unsigned long long)misses,
	        (unsigned long long)atomic_load(&g_stat_stores),
	        (unsigned long long)atomic_load(&g_stat_revalidates));
	fflush(stderr);
	return RW_CACHE_MISS;
}

typedef struct rw_resp_meta {
	int cacheable;
	uint32_t flags;
	int64_t stored_at;
	int64_t expires_at;
	int64_t ttl;
	const char *etag;
	const char *last_modified;
	const char *reject_reason;
} rw_resp_meta;

static void cache_analyze_response(const char *url,
                                   int req_has_auth_or_cookie,
                                   const rw_fetch_result *res,
                                   rw_resp_meta *meta) {
	memset(meta, 0, sizeof(*meta));
	int64_t now = (int64_t)time(NULL);
	meta->stored_at = now;

	if (!res || (res->status != 200 && res->status != 203)) {
		meta->reject_reason = "status_not_cacheable";
		return;
	}
	if (!g_allow_html && cache_response_is_html(res)) {
		meta->reject_reason = "html_excluded";
		return;
	}

	rw_cc_parsed cc;
	memset(&cc, 0, sizeof(cc));
	int has_set_cookie = 0;
	int vary_unsafe = 0;
	int pragma_no_cache = 0;
	int has_expires = 0;
	int64_t expires_val = 0;
	int64_t date_val = now;
	int64_t age_val = 0;

	for (size_t i = 0; i < res->header_count; i++) {
		const char *hn = res->headers[i].name;
		const char *hv = res->headers[i].value ? res->headers[i].value : "";
		if (!hn || !*hn) continue;
		if (strcasecmp(hn, "set-cookie") == 0) {
			has_set_cookie = 1;
		} else if (strcasecmp(hn, "vary") == 0) {
			if (cache_vary_is_unsafe(hv)) vary_unsafe = 1;
		} else if (strcasecmp(hn, "cache-control") == 0) {
			cache_parse_cc_value(hv, &cc);
		} else if (strcasecmp(hn, "pragma") == 0 && strcasestr(hv, "no-cache") != NULL) {
			pragma_no_cache = 1;
		} else if (strcasecmp(hn, "expires") == 0) {
			has_expires = 1;
			expires_val = cache_parse_http_date(hv);
		} else if (strcasecmp(hn, "date") == 0) {
			int64_t d = cache_parse_http_date(hv);
			if (d > 0) date_val = d;
		} else if (strcasecmp(hn, "age") == 0 && *hv) {
			long long a = strtoll(hv, NULL, 10);
			if (a > 0) age_val = (int64_t)a;
		} else if (strcasecmp(hn, "etag") == 0 && *hv) {
			meta->etag = hv;
		} else if (strcasecmp(hn, "last-modified") == 0 && *hv) {
			meta->last_modified = hv;
		}
	}

	if (cc.no_store) {
		meta->reject_reason = "no_store";
		return;
	}
	if (cc.is_private) {
		meta->reject_reason = "private";
		return;
	}
	if (has_set_cookie) {
		meta->reject_reason = "set_cookie";
		return;
	}
	if (vary_unsafe) {
		meta->reject_reason = "vary_unsafe";
		return;
	}
	if (req_has_auth_or_cookie && !cc.is_public) {
		meta->reject_reason = "auth_cookie_not_public";
		return;
	}

	int has_validator = (meta->etag && *meta->etag) || (meta->last_modified && *meta->last_modified);
	int no_cache = cc.no_cache || (!cc.has_cc && pragma_no_cache);
	int hashed_path = cache_is_hashed_asset_path(url);

	if (cc.is_public) meta->flags |= RW_CACHE_FLAG_PUBLIC;
	if (cc.must_revalidate || no_cache) meta->flags |= RW_CACHE_FLAG_MUST_REVAL;

	int64_t ttl = 0;
	int explicit_freshness = 0;
	if (no_cache) {
		ttl = 0;
		explicit_freshness = 1;
	} else if (cc.has_s_maxage) {
		ttl = cc.s_maxage - age_val;
		explicit_freshness = 1;
	} else if (cc.has_max_age) {
		ttl = cc.max_age - age_val;
		explicit_freshness = 1;
	} else if (has_expires) {
		ttl = (expires_val > 0) ? (expires_val - date_val - age_val) : 0;
		explicit_freshness = 1;
	}

	if (!no_cache &&
	    !(cc.has_max_age && cc.max_age <= 0) &&
	    !(cc.has_s_maxage && cc.s_maxage <= 0)) {
		if (cc.immutable && ttl > 0) {
			meta->flags |= RW_CACHE_FLAG_IMMUTABLE;
		} else if (hashed_path && (!explicit_freshness || ttl >= 86400)) {
			meta->flags |= RW_CACHE_FLAG_IMMUTABLE;
			if (!explicit_freshness) ttl = RW_CACHE_IMMUTABLE_TTL;
		}
	}

	if (meta->flags & RW_CACHE_FLAG_IMMUTABLE) {
		meta->ttl = (ttl > 0) ? ttl : RW_CACHE_IMMUTABLE_TTL;
		meta->expires_at = now + meta->ttl;
		meta->cacheable = 1;
		return;
	}

	if (ttl > 0) {
		meta->ttl = ttl;
		meta->expires_at = now + ttl;
		meta->cacheable = 1;
		return;
	}

	if (has_validator) {
		/* Store with expires_at = 0 so next request revalidates with 304. */
		meta->ttl = 0;
		meta->expires_at = 0;
		meta->flags |= RW_CACHE_FLAG_MUST_REVAL;
		meta->cacheable = 1;
		return;
	}

	meta->reject_reason = "not_fresh_no_validator";
}

void rw_cache_store(const char *method,
                    const char *url,
                    int req_has_auth_or_cookie,
                    const rw_fetch_result *res) {
	cache_ensure_init();
	if (!g_cache_ready || !url || !*url || !res) return;

	rw_resp_meta meta;
	cache_analyze_response(url, req_has_auth_or_cookie, res, &meta);
	if (!meta.cacheable) {
		if (meta.reject_reason && strcmp(meta.reject_reason, "html_excluded") == 0) {
			uint64_t hexcl = atomic_fetch_add(&g_stat_html_excluded, 1) + 1;
			fprintf(stderr,
			        "[rw-cache] SKIP url=%s reason=html_excluded hits=%llu misses=%llu stores=%llu reval=%llu html_excluded=%llu\n",
			        url,
			        (unsigned long long)atomic_load(&g_stat_hits),
			        (unsigned long long)atomic_load(&g_stat_misses),
			        (unsigned long long)atomic_load(&g_stat_stores),
			        (unsigned long long)atomic_load(&g_stat_revalidates),
			        (unsigned long long)hexcl);
			fflush(stderr);
		}
		return;
	}

	char key_hex[65];
	cache_key_for(method, url, key_hex);

	uint64_t written = 0;
	if (cache_write_atomic(key_hex, url, meta.flags, meta.stored_at, meta.expires_at,
	                       meta.etag, meta.last_modified, res, &written) == 0) {
		uint64_t stores = atomic_fetch_add(&g_stat_stores, 1) + 1;
		pthread_mutex_lock(&g_cache_mu);
		uint64_t disk_b = g_total_bytes;
		pthread_mutex_unlock(&g_cache_mu);
		fprintf(stderr,
		        "[rw-cache] STORE url=%s bytes=%zu disk_entry=%lluB immutable=%d public=%d ttl=%llds hits=%llu misses=%llu stores=%llu reval=%llu html_excluded=%llu disk=%lluB\n",
		        url,
		        res->body_len,
		        (unsigned long long)written,
		        (meta.flags & RW_CACHE_FLAG_IMMUTABLE) ? 1 : 0,
		        (meta.flags & RW_CACHE_FLAG_PUBLIC) ? 1 : 0,
		        (long long)meta.ttl,
		        (unsigned long long)atomic_load(&g_stat_hits),
		        (unsigned long long)atomic_load(&g_stat_misses),
		        (unsigned long long)stores,
		        (unsigned long long)atomic_load(&g_stat_revalidates),
		        (unsigned long long)atomic_load(&g_stat_html_excluded),
		        (unsigned long long)disk_b);
		fflush(stderr);
	}
}

static int cache_merge_headers_304(rw_fetch_result *cached, const rw_fetch_result *resp_304) {
	if (!cached || !resp_304) return 0;
	for (size_t i = 0; i < resp_304->header_count; i++) {
		const char *hn = resp_304->headers[i].name;
		const char *hv = resp_304->headers[i].value ? resp_304->headers[i].value : "";
		if (!hn || !*hn) continue;
		/* Never copy session Set-Cookie into the shared cached headers. */
		if (strcasecmp(hn, "set-cookie") == 0) continue;

		int replaced = 0;
		for (size_t j = 0; j < cached->header_count; j++) {
			if (cached->headers[j].name && strcasecmp(cached->headers[j].name, hn) == 0) {
				char *nv = cache_strdup(hv);
				if (nv) {
					free(cached->headers[j].value);
					cached->headers[j].value = nv;
				}
				replaced = 1;
				break;
			}
		}
		if (!replaced) {
			rw_header *nh = (rw_header *)realloc(
			    cached->headers, (cached->header_count + 1) * sizeof(*nh));
			if (!nh) return -1;
			cached->headers = nh;
			cached->headers[cached->header_count].name = cache_strdup(hn);
			cached->headers[cached->header_count].value = cache_strdup(hv);
			cached->header_count++;
		}
	}
	return 0;
}

int rw_cache_apply_not_modified(const char *method,
                                const char *url,
                                rw_cache_reval_entry *reval,
                                const rw_fetch_result *resp_304,
                                rw_fetch_result *out) {
	if (!reval || !out) return -1;

	cache_merge_headers_304(&reval->cached, resp_304);

	char path[RW_CACHE_PATH_MAX];
	int have_path = (cache_entry_path(reval->key_hex, path, sizeof(path)) == 0);

	rw_resp_meta meta;
	cache_analyze_response(url, 0, &reval->cached, &meta);
	if (!meta.cacheable) {
		if (have_path) cache_remove_entry(reval->key_hex, path);
	} else {
		/* Preserve public flag only if merged response still permits it. */
		uint64_t written = 0;
		(void)cache_write_atomic(reval->key_hex, url, meta.flags, meta.stored_at,
		                         meta.expires_at,
		                         meta.etag ? meta.etag : reval->etag,
		                         meta.last_modified ? meta.last_modified : reval->last_modified,
		                         &reval->cached, &written);
	}
	(void)method;

	size_t saved_bytes = reval->cached.body_len;
	rw_fetch_result_free(out);
	*out = reval->cached;
	memset(&reval->cached, 0, sizeof(reval->cached));

	uint64_t revals = atomic_fetch_add(&g_stat_revalidates, 1) + 1;
	pthread_mutex_lock(&g_cache_mu);
	uint64_t disk_b = g_total_bytes;
	pthread_mutex_unlock(&g_cache_mu);
	fprintf(stderr,
	        "[rw-cache] REVALIDATE (304) url=%s saved=%zuB hits=%llu misses=%llu stores=%llu reval=%llu html_excluded=%llu disk=%lluB\n",
	        url,
	        saved_bytes,
	        (unsigned long long)atomic_load(&g_stat_hits),
	        (unsigned long long)atomic_load(&g_stat_misses),
	        (unsigned long long)atomic_load(&g_stat_stores),
	        (unsigned long long)revals,
	        (unsigned long long)atomic_load(&g_stat_html_excluded),
	        (unsigned long long)disk_b);
	fflush(stderr);
	return 0;
}

void rw_cache_note_reval_miss(const char *url, long status) {
	uint64_t misses = atomic_fetch_add(&g_stat_misses, 1) + 1;
	fprintf(stderr,
	        "[rw-cache] MISS url=%s reason=reval_status_%ld hits=%llu misses=%llu stores=%llu reval=%llu\n",
	        url ? url : "",
	        status,
	        (unsigned long long)atomic_load(&g_stat_hits),
	        (unsigned long long)misses,
	        (unsigned long long)atomic_load(&g_stat_stores),
	        (unsigned long long)atomic_load(&g_stat_revalidates));
	fflush(stderr);
}

void rw_cache_reval_free(rw_cache_reval_entry *reval) {
	if (!reval) return;
	free(reval->etag);
	free(reval->last_modified);
	rw_fetch_result_free(&reval->cached);
	memset(reval, 0, sizeof(*reval));
}
