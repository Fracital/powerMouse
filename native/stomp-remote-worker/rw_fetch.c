#include "rw_fetch.h"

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

static struct curl_slist *rw_build_hairpin_resolve(const char *url) {
	const char *hp_env = getenv("STOMP_REMOTE_HAIRPIN_IP");
	if (!hp_env || !*hp_env) return NULL;
	char host[256];
	int port = 443;
	if (rw_parse_host_port(url, host, sizeof(host), &port) != 0) return NULL;
	struct addrinfo hints, *res = NULL;
	memset(&hints, 0, sizeof(hints));
	hints.ai_family = AF_INET;
	hints.ai_socktype = SOCK_STREAM;
	if (getaddrinfo(host, NULL, &hints, &res) != 0 || !res) return NULL;
	int match = 0;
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
		}
	}

	free(copy);
	free(scheme);
	free(host);
	free(req_path);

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
	for (size_t i = 0; i < store->cookie_count; i++) {
		rw_cookie *c = &store->cookies[i];
		if (c->expires > 0 && c->expires <= now) continue;
		if (c->secure && !is_https) continue;
		if (!rw_domain_matches(host, c->domain, c->host_only)) continue;
		if (!rw_path_matches(req_path, c->path)) continue;
		if (rw_cookie_header_contains_name(caller_cookie, c->name)) continue;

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

int rw_session_store_storage_set(rw_session_store *store,
                                 int is_session,
                                 const char *origin,
                                 const char *key,
                                 const char *value) {
	if (!store || !origin || !key || !value) return -1;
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
	size_t cap;
} rw_hdr_acc;

static void rw_clear_response_headers(rw_fetch_result *res) {
	for (size_t i = 0; i < res->header_count; i++) {
		free(res->headers[i].name);
		free(res->headers[i].value);
	}
	res->header_count = 0;
	free(res->status_text);
	res->status_text = NULL;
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

	CURL *curl = curl_easy_init();
	if (!curl) {
		out->error = rw_strdup("curl_easy_init failed");
		return -1;
	}

	struct curl_slist *slist = NULL;
	int has_accept = 0;
	int has_expect = 0;
	const char *caller_cookie = NULL;

	for (size_t i = 0; i < req_header_count; i++) {
		const char *hn = req_headers[i].name;
		const char *hv = req_headers[i].value ? req_headers[i].value : "";
		if (!hn || !*hn) continue;
		if (strcasecmp(hn, "cookie") == 0) {
			caller_cookie = hv;
			continue;
		}
		if (strcasecmp(hn, "accept") == 0) has_accept = 1;
		if (strcasecmp(hn, "expect") == 0) has_expect = 1;
		size_t line_len = strlen(hn) + 2 + strlen(hv) + 1;
		char *line = (char *)malloc(line_len);
		if (!line) continue;
		snprintf(line, line_len, "%s: %s", hn, hv);
		slist = curl_slist_append(slist, line);
		free(line);
	}

	/* Suppress libcurl's synthetic defaults unless caller sent them. */
	if (!has_accept) slist = curl_slist_append(slist, "Accept:");
	if (!has_expect) slist = curl_slist_append(slist, "Expect:");

	char *merged_cookie = rw_session_store_build_cookie_header(store, url, caller_cookie);
	if (merged_cookie && *merged_cookie) {
		size_t line_len = strlen("Cookie: ") + strlen(merged_cookie) + 1;
		char *line = (char *)malloc(line_len);
		if (line) {
			snprintf(line, line_len, "Cookie: %s", merged_cookie);
			slist = curl_slist_append(slist, line);
			free(line);
		}
	}
	free(merged_cookie);

	rw_buf_acc body_acc = {0};
	rw_hdr_acc hdr_acc = {.res = out, .store = store, .url = url, .cap = 0};

	curl_easy_setopt(curl, CURLOPT_URL, url);
	curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
	curl_easy_setopt(curl, CURLOPT_HTTPHEADER, slist);
	curl_easy_setopt(curl, CURLOPT_HTTP_VERSION, (long)CURL_HTTP_VERSION_2_0);
	curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
	curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 10L);
	curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
	curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 15L);
	curl_easy_setopt(curl, CURLOPT_TIMEOUT, 30L);
	curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "");
	curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, rw_write_body_cb);
	curl_easy_setopt(curl, CURLOPT_WRITEDATA, &body_acc);
	curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, rw_write_header_cb);
	curl_easy_setopt(curl, CURLOPT_HEADERDATA, &hdr_acc);

	struct curl_slist *resolve_list = rw_build_hairpin_resolve(url);
	if (resolve_list) {
		curl_easy_setopt(curl, CURLOPT_RESOLVE, resolve_list);
	}

	const char *proxy_url = getenv("STOMP_REMOTE_PROXY");
	int used_proxy = 0;
	if (!resolve_list && proxy_url && *proxy_url) {
		long long down_until = atomic_load(&g_proxy_down_until_ms);
		if (rw_now_ms() >= down_until) {
			curl_easy_setopt(curl, CURLOPT_PROXY, proxy_url);
			used_proxy = 1;
		}
	}

	if (req_body && req_body_len > 0) {
		curl_easy_setopt(curl, CURLOPT_POSTFIELDS, req_body);
		curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)req_body_len);
	} else if (strcasecmp(method, "HEAD") == 0) {
		curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
	}

	CURLcode rc = curl_easy_perform(curl);
	if (rc != CURLE_OK && used_proxy) {
		/* Trip 30s circuit breaker on dead proxy and retry direct once. */
		atomic_store(&g_proxy_down_until_ms, rw_now_ms() + 30000LL);
		curl_easy_setopt(curl, CURLOPT_PROXY, "");
		rw_clear_response_headers(out);
		body_acc.len = 0;
		if (body_acc.data) body_acc.data[0] = '\0';
		rc = curl_easy_perform(curl);
	}
	if (rc != CURLE_OK) {
		out->error = rw_strdup(curl_easy_strerror(rc));
		free(body_acc.data);
		if (resolve_list) curl_slist_free_all(resolve_list);
		curl_slist_free_all(slist);
		curl_easy_cleanup(curl);
		return -1;
	}

	curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &out->status);
	char *eff_url = NULL;
	if (curl_easy_getinfo(curl, CURLINFO_EFFECTIVE_URL, &eff_url) == CURLE_OK && eff_url) {
		out->final_url = rw_strdup(eff_url);
	} else {
		out->final_url = rw_strdup(url);
	}

	out->body = body_acc.data;
	out->body_len = body_acc.len;
	if (!out->status_text) out->status_text = rw_strdup("");

	if (resolve_list) curl_slist_free_all(resolve_list);
	curl_slist_free_all(slist);
	curl_easy_cleanup(curl);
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
