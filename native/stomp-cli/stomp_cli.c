/*
 * native/stomp-cli/stomp_cli.c - Pure C11 standalone CLI for STomp.
 *
 * Zero Node/V8/npm dependencies. Implements HTTP/HTTPS (dynamic libssl.so.3 /
 * libcrypto.so.3 with SNI and TLS 1.3), holyWisp /_hw/ control, runtime
 * discovery, hosts management, listeners, fetch with timing breakdown,
 * rw-probe for HTTP/WS endpoints, multi-threaded bench, and check.
 */
#define _POSIX_C_SOURCE 200809L

#include <arpa/inet.h>
#include <ctype.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <netdb.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#define STOMP_CLI_VERSION "4.3.0"
#define MAX_HOSTS         512
#define MAX_RESP_BYTES    (4u * 1024u * 1024u)

/* OpenSSL 3 constants (no compile-time OpenSSL header dependency). */
#define STOMP_SSL_VERIFY_NONE             0x00
#define STOMP_SSL_VERIFY_PEER             0x01
#define STOMP_SSL_CTRL_SET_TLSEXT_HOST    55
#define STOMP_SSL_CTRL_SET_MIN_PROTO_VER  123
#define STOMP_TLSEXT_NAMETYPE_HOST_NAME   0
#define STOMP_TLS1_2_VERSION              0x0303
#define STOMP_TLS1_3_VERSION              0x0304

/* ---- Timing helpers ------------------------------------------------------------------------ */

static void now_mono(struct timespec *ts) {
	if (clock_gettime(CLOCK_MONOTONIC, ts) != 0) {
		ts->tv_sec = 0;
		ts->tv_nsec = 0;
	}
}

static double elapsed_ms(const struct timespec *a, const struct timespec *b) {
	double s = (double)(b->tv_sec - a->tv_sec);
	double ns = (double)(b->tv_nsec - a->tv_nsec);
	double ms = s * 1000.0 + ns / 1000000.0;
	return ms < 0.0 ? 0.0 : ms;
}

/* ---- String & JSON helpers ----------------------------------------------------------------- */

static void trim_copy(const char *src, size_t len, char *dst, size_t cap) {
	if (!dst || cap == 0) return;
	size_t s = 0, e = len;
	while (s < e && isspace((unsigned char)src[s])) s++;
	while (e > s && isspace((unsigned char)src[e - 1])) e--;
	size_t n = e - s;
	if (n >= cap) n = cap - 1;
	if (n > 0) memcpy(dst, src + s, n);
	dst[n] = '\0';
}

static void json_print_escaped(FILE *fp, const char *s) {
	fputc('"', fp);
	for (const unsigned char *p = (const unsigned char *)(s ? s : ""); *p; p++) {
		if (*p == '"' || *p == '\\') {
			fputc('\\', fp);
			fputc((int)*p, fp);
		} else if (*p == '\n') {
			fputs("\\n", fp);
		} else if (*p == '\r') {
			fputs("\\r", fp);
		} else if (*p == '\t') {
			fputs("\\t", fp);
		} else if (*p < 0x20) {
			fprintf(fp, "\\u%04x", *p);
		} else {
			fputc((int)*p, fp);
		}
	}
	fputc('"', fp);
}

static void url_encode_component(const char *src, char *dst, size_t cap) {
	static const char hex[] = "0123456789ABCDEF";
	size_t o = 0;
	for (const unsigned char *p = (const unsigned char *)(src ? src : ""); *p && o + 4 < cap; p++) {
		if (isalnum(*p) || *p == '-' || *p == '_' || *p == '.' || *p == '~') {
			dst[o++] = (char)*p;
		} else {
			dst[o++] = '%';
			dst[o++] = hex[*p >> 4];
			dst[o++] = hex[*p & 0x0fu];
		}
	}
	dst[o] = '\0';
}

static int json_skip_ws(const char **pp, const char *end) {
	while (*pp < end && isspace((unsigned char)**pp)) (*pp)++;
	return *pp < end;
}

static int json_read_str(const char **pp, const char *end, char *out, size_t cap) {
	if (!json_skip_ws(pp, end) || **pp != '"') return -1;
	(*pp)++;
	size_t o = 0;
	if (out && cap > 0) out[0] = '\0';
	while (*pp < end) {
		unsigned char c = (unsigned char)*(*pp)++;
		if (c == '"') return 0;
		if (c == '\\' && *pp < end) {
			char e = *(*pp)++;
			if (out && cap > 0 && o + 1 < cap) {
				if (e == 'n')
					out[o++] = '\n';
				else if (e == 'r')
					out[o++] = '\r';
				else if (e == 't')
					out[o++] = '\t';
				else
					out[o++] = e;
				out[o] = '\0';
			}
			continue;
		}
		if (out && cap > 0 && o + 1 < cap) {
			out[o++] = (char)c;
			out[o] = '\0';
		}
	}
	return -1;
}

static int json_find_scalar(const char *obj, const char *end, const char *key, char *out, size_t cap) {
	const char *p = obj;
	if (!json_skip_ws(&p, end) || *p != '{') return 0;
	p++;
	while (json_skip_ws(&p, end) && *p != '}') {
		char k[128];
		if (json_read_str(&p, end, k, sizeof(k)) != 0) return 0;
		if (!json_skip_ws(&p, end) || *p != ':') return 0;
		p++;
		if (!json_skip_ws(&p, end)) return 0;
		if (strcmp(k, key) == 0) {
			if (*p == '"') return json_read_str(&p, end, out, cap) == 0;
			size_t o = 0;
			while (p < end && *p != ',' && *p != '}' && !isspace((unsigned char)*p)) {
				if (o + 1 < cap) out[o++] = *p;
				p++;
			}
			if (cap > 0) out[o] = '\0';
			return o > 0;
		}
		if (*p == '"') {
			if (json_read_str(&p, end, NULL, 0) != 0) return 0;
		} else if (*p == '{' || *p == '[') {
			int depth = 1;
			char open = *p++, close = (open == '{') ? '}' : ']';
			while (p < end && depth > 0) {
				if (*p == '"') {
					if (json_read_str(&p, end, NULL, 0) != 0) return 0;
					continue;
				}
				if (*p == open)
					depth++;
				else if (*p == close)
					depth--;
				p++;
			}
		} else {
			while (p < end && *p != ',' && *p != '}') p++;
		}
		if (json_skip_ws(&p, end) && *p == ',') p++;
	}
	return 0;
}

/* ---- Dynamic OpenSSL 3 TLS loader ---------------------------------------------------------- */

typedef struct tls_api {
	pthread_mutex_t mu;
	int initialized;
	int available;
	void *libcrypto;
	void *libssl;
	void *ctx_verify;
	void *ctx_insecure;
	const void *(*TLS_client_method)(void);
	void *(*SSL_CTX_new)(const void *method);
	void (*SSL_CTX_free)(void *ctx);
	int (*SSL_CTX_set_default_verify_paths)(void *ctx);
	void (*SSL_CTX_set_verify)(void *ctx, int mode, void *cb);
	long (*SSL_CTX_ctrl)(void *ctx, int cmd, long larg, void *parg);
	void *(*SSL_new)(void *ctx);
	void (*SSL_free)(void *ssl);
	int (*SSL_set_fd)(void *ssl, int fd);
	int (*SSL_connect)(void *ssl);
	int (*SSL_shutdown)(void *ssl);
	int (*SSL_read)(void *ssl, void *buf, int num);
	int (*SSL_write)(void *ssl, const void *buf, int num);
	long (*SSL_ctrl)(void *ssl, int cmd, long larg, void *parg);
	const char *(*SSL_get_version)(const void *ssl);
	int (*SSL_set1_host)(void *ssl, const char *hostname);
} tls_api;

static tls_api g_tls = {PTHREAD_MUTEX_INITIALIZER, 0, 0, NULL, NULL, NULL, NULL,
                        NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
                        NULL, NULL, NULL, NULL, NULL, NULL, NULL};

static int tls_load_sym(void *handle, const char *name, void *out_fn, size_t sz) {
	void *sym = dlsym(handle, name);
	if (!sym) return -1;
	memcpy(out_fn, &sym, sz);
	return 0;
}

static void *tls_create_ctx_locked(int insecure) {
	const void *method = g_tls.TLS_client_method();
	if (!method) return NULL;
	void *ctx = g_tls.SSL_CTX_new(method);
	if (!ctx) return NULL;
	/* Enable TLS 1.3 (max by default in OpenSSL 3) with TLS 1.2 floor. */
	(void)g_tls.SSL_CTX_ctrl(ctx, STOMP_SSL_CTRL_SET_MIN_PROTO_VER, STOMP_TLS1_2_VERSION, NULL);
	if (insecure) {
		g_tls.SSL_CTX_set_verify(ctx, STOMP_SSL_VERIFY_NONE, NULL);
	} else {
		(void)g_tls.SSL_CTX_set_default_verify_paths(ctx);
		g_tls.SSL_CTX_set_verify(ctx, STOMP_SSL_VERIFY_PEER, NULL);
	}
	return ctx;
}

static int tls_ensure_init(int insecure, void **out_ctx) {
	pthread_mutex_lock(&g_tls.mu);
	if (!g_tls.initialized) {
		g_tls.initialized = 1;
		g_tls.libcrypto = dlopen("libcrypto.so.3", RTLD_LAZY | RTLD_GLOBAL);
		g_tls.libssl = dlopen("libssl.so.3", RTLD_LAZY | RTLD_LOCAL);
		if (g_tls.libssl) {
			int ok = 1;
			ok &= (tls_load_sym(g_tls.libssl, "TLS_client_method", &g_tls.TLS_client_method,
			                    sizeof(g_tls.TLS_client_method)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_CTX_new", &g_tls.SSL_CTX_new,
			                    sizeof(g_tls.SSL_CTX_new)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_CTX_free", &g_tls.SSL_CTX_free,
			                    sizeof(g_tls.SSL_CTX_free)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_CTX_set_default_verify_paths",
			                    &g_tls.SSL_CTX_set_default_verify_paths,
			                    sizeof(g_tls.SSL_CTX_set_default_verify_paths)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_CTX_set_verify", &g_tls.SSL_CTX_set_verify,
			                    sizeof(g_tls.SSL_CTX_set_verify)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_CTX_ctrl", &g_tls.SSL_CTX_ctrl,
			                    sizeof(g_tls.SSL_CTX_ctrl)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_new", &g_tls.SSL_new,
			                    sizeof(g_tls.SSL_new)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_free", &g_tls.SSL_free,
			                    sizeof(g_tls.SSL_free)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_set_fd", &g_tls.SSL_set_fd,
			                    sizeof(g_tls.SSL_set_fd)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_connect", &g_tls.SSL_connect,
			                    sizeof(g_tls.SSL_connect)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_shutdown", &g_tls.SSL_shutdown,
			                    sizeof(g_tls.SSL_shutdown)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_read", &g_tls.SSL_read,
			                    sizeof(g_tls.SSL_read)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_write", &g_tls.SSL_write,
			                    sizeof(g_tls.SSL_write)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_ctrl", &g_tls.SSL_ctrl,
			                    sizeof(g_tls.SSL_ctrl)) == 0);
			ok &= (tls_load_sym(g_tls.libssl, "SSL_get_version", &g_tls.SSL_get_version,
			                    sizeof(g_tls.SSL_get_version)) == 0);
			/* Optional hostname verification symbol. */
			(void)tls_load_sym(g_tls.libssl, "SSL_set1_host", &g_tls.SSL_set1_host,
			                   sizeof(g_tls.SSL_set1_host));
			if (ok) g_tls.available = 1;
		}
	}
	if (!g_tls.available) {
		pthread_mutex_unlock(&g_tls.mu);
		return -1;
	}
	void **slot = insecure ? &g_tls.ctx_insecure : &g_tls.ctx_verify;
	if (!*slot) {
		*slot = tls_create_ctx_locked(insecure);
	}
	void *ctx = *slot;
	pthread_mutex_unlock(&g_tls.mu);
	if (!ctx) return -1;
	*out_ctx = ctx;
	return 0;
}

static int is_ip_literal(const char *host) {
	struct in_addr v4;
	struct in6_addr v6;
	if (inet_pton(AF_INET, host, &v4) == 1) return 1;
	if (inet_pton(AF_INET6, host, &v6) == 1) return 1;
	return 0;
}

/* ---- URL parser & HTTP/1.1 + TLS client ---------------------------------------------------- */

typedef struct http_url {
	int is_https;
	int is_ws;
	char host[256];
	char host_hdr[272];
	int port;
	char path[1024];
} http_url;

static int parse_http_url(const char *raw, int allow_ws, http_url *out) {
	if (!raw || !out) return -1;
	memset(out, 0, sizeof(*out));
	const char *p = NULL;
	if (strncasecmp(raw, "http://", 7) == 0) {
		out->is_https = 0;
		out->port = 80;
		p = raw + 7;
	} else if (strncasecmp(raw, "https://", 8) == 0) {
		out->is_https = 1;
		out->port = 443;
		p = raw + 8;
	} else if (allow_ws && strncasecmp(raw, "ws://", 5) == 0) {
		out->is_https = 0;
		out->is_ws = 1;
		out->port = 80;
		p = raw + 5;
	} else if (allow_ws && strncasecmp(raw, "wss://", 6) == 0) {
		out->is_https = 1;
		out->is_ws = 1;
		out->port = 443;
		p = raw + 6;
	} else {
		return -1;
	}
	const char *slash = strchr(p, '/');
	const char *qmark = strchr(p, '?');
	const char *auth_end = p + strlen(p);
	if (slash && slash < auth_end) auth_end = slash;
	if (qmark && qmark < auth_end) auth_end = qmark;
	size_t auth_len = (size_t)(auth_end - p);
	if (auth_len == 0 || auth_len >= sizeof(out->host_hdr)) return -1;
	memcpy(out->host_hdr, p, auth_len);
	out->host_hdr[auth_len] = '\0';

	if (out->host_hdr[0] == '[') {
		const char *rb = strchr(out->host_hdr, ']');
		if (!rb) return -1;
		size_t hlen = (size_t)(rb - (out->host_hdr + 1));
		if (hlen == 0 || hlen >= sizeof(out->host)) return -1;
		memcpy(out->host, out->host_hdr + 1, hlen);
		out->host[hlen] = '\0';
		if (rb[1] == ':') {
			out->port = (int)strtol(rb + 2, NULL, 10);
			if (out->port < 1 || out->port > 65535) return -1;
		}
	} else {
		const char *colon = strrchr(out->host_hdr, ':');
		if (colon) {
			size_t hlen = (size_t)(colon - out->host_hdr);
			if (hlen == 0 || hlen >= sizeof(out->host)) return -1;
			memcpy(out->host, out->host_hdr, hlen);
			out->host[hlen] = '\0';
			out->port = (int)strtol(colon + 1, NULL, 10);
			if (out->port < 1 || out->port > 65535) return -1;
		} else {
			if (auth_len >= sizeof(out->host)) return -1;
			memcpy(out->host, out->host_hdr, auth_len);
			out->host[auth_len] = '\0';
		}
	}
	if (*auth_end == '/') {
		snprintf(out->path, sizeof(out->path), "%s", auth_end);
	} else if (*auth_end == '?') {
		snprintf(out->path, sizeof(out->path), "/%s", auth_end);
	} else {
		snprintf(out->path, sizeof(out->path), "/");
	}
	return 0;
}

static int tcp_connect_timed(const char *host, int port, int timeout_ms, double *dns_ms, double *connect_ms) {
	struct timespec t0, t_dns, t_conn;
	now_mono(&t0);

	char pstr[16];
	snprintf(pstr, sizeof(pstr), "%d", port);
	struct addrinfo hints;
	memset(&hints, 0, sizeof(hints));
	hints.ai_family = AF_UNSPEC;
	hints.ai_socktype = SOCK_STREAM;
	struct addrinfo *res = NULL;
	int gai_rc = getaddrinfo(host, pstr, &hints, &res);
	now_mono(&t_dns);
	if (dns_ms) *dns_ms = elapsed_ms(&t0, &t_dns);
	if (gai_rc != 0 || !res) return -1;

	int fd = -1;
	for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
		fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
		if (fd < 0) continue;
		int flags = fcntl(fd, F_GETFL, 0);
		if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
		if (connect(fd, ai->ai_addr, ai->ai_addrlen) == 0) {
			if (flags >= 0) fcntl(fd, F_SETFL, flags);
			break;
		}
		if (errno == EINPROGRESS) {
			struct pollfd pfd = {fd, POLLOUT, 0};
			if (poll(&pfd, 1, timeout_ms) > 0) {
				int err = 0;
				socklen_t elen = sizeof(err);
				if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &elen) == 0 && err == 0) {
					if (flags >= 0) fcntl(fd, F_SETFL, flags);
					break;
				}
			}
		}
		close(fd);
		fd = -1;
	}
	freeaddrinfo(res);
	now_mono(&t_conn);
	if (connect_ms) *connect_ms = elapsed_ms(&t_dns, &t_conn);
	if (fd >= 0) {
		struct timeval tv = {timeout_ms / 1000, (timeout_ms % 1000) * 1000};
		setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
		setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
	}
	return fd;
}

typedef struct http_timing {
	double dns_ms;
	double connect_ms;
	double tls_ms;
	double ttfb_ms;
	double total_ms;
	int status;
	size_t bytes;
	char tls_version[32];
} http_timing;

typedef struct http_response {
	int status;
	char *headers;
	size_t headers_len;
	char *body;
	size_t body_len;
	char location[1024];
	char upgrade[128];
	char connection[128];
	char ws_accept[128];
	char server[128];
	char content_type[128];
} http_response;

static void http_resp_free(http_response *r) {
	free(r->headers);
	r->headers = NULL;
	r->headers_len = 0;
	free(r->body);
	r->body = NULL;
	r->body_len = 0;
}

static int http_send_all(int fd, void *ssl, const char *buf, size_t len) {
	size_t sent = 0;
	while (sent < len) {
		ssize_t n;
		if (ssl) {
			n = (ssize_t)g_tls.SSL_write(ssl, buf + sent, (int)(len - sent));
		} else {
			n = send(fd, buf + sent, len - sent, 0);
		}
		if (n <= 0) return -1;
		sent += (size_t)n;
	}
	return 0;
}

static ssize_t http_recv_some(int fd, void *ssl, char *buf, size_t cap) {
	if (ssl) {
		return (ssize_t)g_tls.SSL_read(ssl, buf, (int)cap);
	}
	return recv(fd, buf, cap, 0);
}

static int http_request_ex(const char *method, const char *url_str, int allow_ws, const char *extra_headers,
                           const char *auth_token, const char *req_body, const char *content_type,
                           int timeout_ms, int insecure, int headers_only, http_response *out,
                           http_timing *timing) {
	memset(out, 0, sizeof(*out));
	if (timing) memset(timing, 0, sizeof(*timing));

	struct timespec t0, t_tls_s, t_tls_e, t_sent, t_first, t_end;
	now_mono(&t0);

	http_url u;
	if (parse_http_url(url_str, allow_ws, &u) != 0) return -1;

	double dns_ms = 0.0, connect_ms = 0.0;
	int fd = tcp_connect_timed(u.host, u.port, timeout_ms, &dns_ms, &connect_ms);
	if (fd < 0) return -1;
	if (timing) {
		timing->dns_ms = dns_ms;
		timing->connect_ms = connect_ms;
	}

	void *ssl = NULL;
	if (u.is_https) {
		void *ctx = NULL;
		if (tls_ensure_init(insecure, &ctx) != 0) {
			close(fd);
			fprintf(stderr, "stomp-cli: failed to load libssl.so.3 / libcrypto.so.3 for https://\n");
			return -1;
		}
		now_mono(&t_tls_s);
		ssl = g_tls.SSL_new(ctx);
		if (!ssl) {
			close(fd);
			return -1;
		}
		if (g_tls.SSL_set_fd(ssl, fd) != 1) {
			g_tls.SSL_free(ssl);
			close(fd);
			return -1;
		}
		if (!is_ip_literal(u.host)) {
			(void)g_tls.SSL_ctrl(ssl, STOMP_SSL_CTRL_SET_TLSEXT_HOST, STOMP_TLSEXT_NAMETYPE_HOST_NAME,
			                     (void *)u.host);
			if (!insecure && g_tls.SSL_set1_host) {
				(void)g_tls.SSL_set1_host(ssl, u.host);
			}
		}
		if (g_tls.SSL_connect(ssl) != 1) {
			g_tls.SSL_free(ssl);
			close(fd);
			return -1;
		}
		now_mono(&t_tls_e);
		if (timing) {
			timing->tls_ms = elapsed_ms(&t_tls_s, &t_tls_e);
			const char *ver = g_tls.SSL_get_version(ssl);
			if (ver) snprintf(timing->tls_version, sizeof(timing->tls_version), "%s", ver);
		}
	}

	char req[4096];
	size_t rblen = req_body ? strlen(req_body) : 0;
	int off = snprintf(req, sizeof(req),
	                   "%s %s HTTP/1.1\r\n"
	                   "Host: %s\r\n"
	                   "Accept: */*\r\n",
	                   method, u.path, u.host_hdr);
	if (extra_headers && *extra_headers) {
		off += snprintf(req + off, sizeof(req) - (size_t)off, "%s", extra_headers);
	} else {
		off += snprintf(req + off, sizeof(req) - (size_t)off, "Connection: close\r\n");
	}
	if (auth_token && *auth_token) {
		off += snprintf(req + off, sizeof(req) - (size_t)off, "Authorization: Bearer %s\r\n", auth_token);
	}
	if (rblen > 0) {
		off += snprintf(req + off, sizeof(req) - (size_t)off,
		                "Content-Type: %s\r\nContent-Length: %zu\r\n",
		                content_type ? content_type : "application/json", rblen);
	}
	off += snprintf(req + off, sizeof(req) - (size_t)off, "\r\n");

	if (off < 0 || (size_t)off >= sizeof(req) || http_send_all(fd, ssl, req, (size_t)off) != 0 ||
	    (rblen > 0 && http_send_all(fd, ssl, req_body, rblen) != 0)) {
		if (ssl) {
			g_tls.SSL_shutdown(ssl);
			g_tls.SSL_free(ssl);
		}
		close(fd);
		return -1;
	}
	now_mono(&t_sent);

	size_t cap = 8192, total = 0;
	char *raw = malloc(cap);
	if (!raw) {
		if (ssl) {
			g_tls.SSL_shutdown(ssl);
			g_tls.SSL_free(ssl);
		}
		close(fd);
		return -1;
	}
	int got_first = 0;
	for (;;) {
		if (total + 4096 + 1 > cap) {
			if (cap >= MAX_RESP_BYTES) break;
			size_t ncap = cap * 2;
			char *nr = realloc(raw, ncap);
			if (!nr) break;
			raw = nr;
			cap = ncap;
		}
		ssize_t n = http_recv_some(fd, ssl, raw + total, cap - total - 1);
		if (n <= 0) break;
		if (!got_first) {
			now_mono(&t_first);
			got_first = 1;
			if (timing) timing->ttfb_ms = elapsed_ms(&t_sent, &t_first);
		}
		total += (size_t)n;
		raw[total] = '\0';
		if (headers_only && strstr(raw, "\r\n\r\n") != NULL) {
			break;
		}
	}
	now_mono(&t_end);
	if (ssl) {
		g_tls.SSL_shutdown(ssl);
		g_tls.SSL_free(ssl);
	}
	close(fd);

	if (timing) timing->total_ms = elapsed_ms(&t0, &t_end);
	raw[total] = '\0';
	char *sep = strstr(raw, "\r\n\r\n");
	if (!sep) {
		free(raw);
		return -1;
	}
	const char *sp = strchr(raw, ' ');
	if (sp && sp < sep) out->status = (int)strtol(sp + 1, NULL, 10);

	size_t hlen = (size_t)((sep + 2) - raw);
	out->headers = malloc(hlen + 1);
	if (out->headers) {
		memcpy(out->headers, raw, hlen);
		out->headers[hlen] = '\0';
		out->headers_len = hlen;
	}

	const char *line = raw;
	while (line < sep) {
		const char *nl = strstr(line, "\r\n");
		if (!nl || nl > sep) nl = sep;
		size_t llen = (size_t)(nl - line);
		if (llen > 9 && strncasecmp(line, "Location:", 9) == 0) {
			trim_copy(line + 9, llen - 9, out->location, sizeof(out->location));
		} else if (llen > 8 && strncasecmp(line, "Upgrade:", 8) == 0) {
			trim_copy(line + 8, llen - 8, out->upgrade, sizeof(out->upgrade));
		} else if (llen > 11 && strncasecmp(line, "Connection:", 11) == 0) {
			trim_copy(line + 11, llen - 11, out->connection, sizeof(out->connection));
		} else if (llen > 21 && strncasecmp(line, "Sec-WebSocket-Accept:", 21) == 0) {
			trim_copy(line + 21, llen - 21, out->ws_accept, sizeof(out->ws_accept));
		} else if (llen > 7 && strncasecmp(line, "Server:", 7) == 0) {
			trim_copy(line + 7, llen - 7, out->server, sizeof(out->server));
		} else if (llen > 13 && strncasecmp(line, "Content-Type:", 13) == 0) {
			trim_copy(line + 13, llen - 13, out->content_type, sizeof(out->content_type));
		}
		line = nl + 2;
	}

	size_t blen = headers_only ? 0 : (total - (size_t)((sep + 4) - raw));
	out->body = malloc(blen + 1);
	if (!out->body) {
		http_resp_free(out);
		free(raw);
		return -1;
	}
	if (blen > 0) memcpy(out->body, sep + 4, blen);
	out->body[blen] = '\0';
	out->body_len = blen;
	if (timing) {
		timing->status = out->status;
		timing->bytes = blen;
	}
	free(raw);
	return 0;
}

static int http_request(const char *method, const char *url_str, const char *auth_token, const char *req_body,
                        const char *content_type, int timeout_ms, http_response *out) {
	return http_request_ex(method, url_str, 0, NULL, auth_token, req_body, content_type, timeout_ms, 0, 0, out,
	                       NULL);
}

static int resolve_redirect_url(const char *current, const char *location, char *out, size_t cap) {
	if (strncasecmp(location, "http://", 7) == 0 || strncasecmp(location, "https://", 8) == 0) {
		int n = snprintf(out, cap, "%s", location);
		return (n >= 0 && (size_t)n < cap) ? 0 : -1;
	}
	http_url u;
	if (parse_http_url(current, 0, &u) == 0 && location[0] == '/') {
		int n = snprintf(out, cap, "%s://%s%s", u.is_https ? "https" : "http", u.host_hdr, location);
		return (n >= 0 && (size_t)n < cap) ? 0 : -1;
	}
	int n = snprintf(out, cap, "%s", location);
	return (n >= 0 && (size_t)n < cap) ? 0 : -1;
}

/* ---- Runtime manifest discovery ------------------------------------------------------------ */

typedef struct hw_runtime {
	int found;
	char source[32];
	char manifest_path[512];
	int pid;
	char version[64];
	char ws_url[256];
	char wt_url[256];
	char http_url[256];
	char control_url[256];
	char auth_token[256];
} hw_runtime;

static int load_runtime_file(const char *path, hw_runtime *rt, const char *source) {
	FILE *fp = fopen(path, "r");
	if (!fp) return 0;
	char buf[8192];
	size_t n = fread(buf, 1, sizeof(buf) - 1, fp);
	fclose(fp);
	buf[n] = '\0';
	const char *end = buf + n;

	char pid_str[32] = "";
	if (!json_find_scalar(buf, end, "pid", pid_str, sizeof(pid_str))) return 0;
	int pid = (int)strtol(pid_str, NULL, 10);
	if (pid <= 0) return 0;
	if (kill((pid_t)pid, 0) != 0 && errno != EPERM) return 0;

	memset(rt, 0, sizeof(*rt));
	rt->found = 1;
	rt->pid = pid;
	snprintf(rt->source, sizeof(rt->source), "%s", source);
	snprintf(rt->manifest_path, sizeof(rt->manifest_path), "%s", path);
	json_find_scalar(buf, end, "version", rt->version, sizeof(rt->version));
	json_find_scalar(buf, end, "ws_url", rt->ws_url, sizeof(rt->ws_url));
	json_find_scalar(buf, end, "wt_url", rt->wt_url, sizeof(rt->wt_url));
	json_find_scalar(buf, end, "http_url", rt->http_url, sizeof(rt->http_url));
	json_find_scalar(buf, end, "control_url", rt->control_url, sizeof(rt->control_url));
	json_find_scalar(buf, end, "auth_token", rt->auth_token, sizeof(rt->auth_token));
	return 1;
}

static void discover_runtime(hw_runtime *rt) {
	memset(rt, 0, sizeof(*rt));
	const char *env_url = getenv("HOLYWISP_RUNTIME_URL");
	if (env_url && *env_url) {
		rt->found = 1;
		snprintf(rt->source, sizeof(rt->source), "env-url");
		snprintf(rt->control_url, sizeof(rt->control_url), "%s", env_url);
		const char *tok = getenv("HOLYWISP_AUTH_TOKEN");
		if (tok) snprintf(rt->auth_token, sizeof(rt->auth_token), "%s", tok);
		return;
	}
	const char *env_file = getenv("HOLYWISP_RUNTIME_FILE");
	if (env_file && *env_file && load_runtime_file(env_file, rt, "env-file")) return;

	char cand[512];
	const char *xdg = getenv("XDG_RUNTIME_DIR");
	if (xdg && *xdg) {
		snprintf(cand, sizeof(cand), "%s/holywisp/runtime.json", xdg);
		if (load_runtime_file(cand, rt, "runtime-file")) return;
	}
	const char *home = getenv("HOME");
	if (home && *home) {
		snprintf(cand, sizeof(cand), "%s/.local/state/holywisp/runtime.json", home);
		if (load_runtime_file(cand, rt, "runtime-file")) return;
	}
	snprintf(cand, sizeof(cand), "/tmp/holywisp-%lu/runtime.json", (unsigned long)getuid());
	(void)load_runtime_file(cand, rt, "runtime-file");
}

/* ---- Subcommands --------------------------------------------------------------------------- */

static void print_help(void) {
	printf("stomp-cli v%s - Pure C11 STomp CLI (zero Node/V8/npm)\n\n"
	       "Usage:\n"
	       "  stomp-cli runtime [--json]\n"
	       "  stomp-cli hosts [list | add <host> <ip> | remove <host>] [--json]\n"
	       "  stomp-cli listeners [--json]\n"
	       "  stomp-cli fetch <http(s)://url> [--head] [--html] [--json] [--insecure]\n"
	       "  stomp-cli rw-probe <http(s)|ws(s)://url> [--json] [--insecure]\n"
	       "  stomp-cli bench <http(s)://url> [-n N] [-c C] [--json] [--insecure]\n"
	       "  stomp-cli check [--json]\n\n"
	       "Options:\n"
	       "  -h, --help             Show this help message\n"
	       "  -v, --version [--json] Show CLI version\n"
	       "  -I, --head             Use HTTP HEAD for fetch\n"
	       "  -k, --insecure         Skip TLS certificate verification\n",
	       STOMP_CLI_VERSION);
}

static int cmd_version(int as_json) {
	if (as_json) {
		printf("{\"name\":\"@sysce/stomp\",\"version\":\"%s\",\"runtime\":\"c11\"}\n", STOMP_CLI_VERSION);
	} else {
		printf("%s\n", STOMP_CLI_VERSION);
	}
	return 0;
}

static int cmd_runtime(int as_json) {
	hw_runtime rt;
	discover_runtime(&rt);
	if (!rt.found) {
		if (as_json) {
			printf("{\"running\":false}\n");
		} else {
			printf("holyWisp runtime: not running\n");
		}
		return 0;
	}
	if (as_json) {
		printf("{\"running\":true,\"source\":");
		json_print_escaped(stdout, rt.source);
		printf(",\"manifest_path\":");
		if (rt.manifest_path[0])
			json_print_escaped(stdout, rt.manifest_path);
		else
			printf("null");
		printf(",\"pid\":%d,\"version\":", rt.pid);
		json_print_escaped(stdout, rt.version);
		printf(",\"control_url\":");
		if (rt.control_url[0])
			json_print_escaped(stdout, rt.control_url);
		else
			printf("null");
		printf("}\n");
		return 0;
	}
	printf("holyWisp runtime: running (%s)\n", rt.source);
	if (rt.manifest_path[0]) printf("  manifest:     %s\n", rt.manifest_path);
	if (rt.pid > 0) printf("  pid:          %d\n", rt.pid);
	if (rt.version[0]) printf("  version:      %s\n", rt.version);
	if (rt.ws_url[0]) printf("  ws_url:       %s\n", rt.ws_url);
	if (rt.wt_url[0]) printf("  wt_url:       %s\n", rt.wt_url);
	if (rt.http_url[0]) printf("  http_url:     %s\n", rt.http_url);
	if (rt.control_url[0]) printf("  control_url:  %s\n", rt.control_url);
	return 0;
}

static int cmd_hosts(const char *action, const char *arg1, const char *arg2, int as_json) {
	hw_runtime rt;
	discover_runtime(&rt);

	if (strcmp(action, "list") == 0 || strcmp(action, "ls") == 0) {
		FILE *fp = fopen("/etc/hosts", "r");
		char ips[MAX_HOSTS][64];
		char hosts[MAX_HOSTS][128];
		size_t count = 0;
		if (fp) {
			char line[1024];
			while (fgets(line, sizeof(line), fp) && count < MAX_HOSTS) {
				char *hash = strchr(line, '#');
				if (hash) *hash = '\0';
				char *tok = strtok(line, " \t\r\n");
				if (!tok) continue;
				char ip[64];
				snprintf(ip, sizeof(ip), "%s", tok);
				while ((tok = strtok(NULL, " \t\r\n")) != NULL && count < MAX_HOSTS) {
					snprintf(ips[count], sizeof(ips[0]), "%s", ip);
					snprintf(hosts[count], sizeof(hosts[0]), "%s", tok);
					count++;
				}
			}
			fclose(fp);
		}

		if (rt.found && rt.control_url[0]) {
			char url[512];
			snprintf(url, sizeof(url), "%s/_hw/hosts", rt.control_url);
			http_response resp;
			if (http_request("GET", url, rt.auth_token, NULL, NULL, 3000, &resp) == 0 && resp.status == 200) {
				if (as_json) {
					printf("{\"source\":\"unified\",\"readonly\":false,\"raw_control\":%s}\n",
					       resp.body && resp.body[0] ? resp.body : "[]");
					http_resp_free(&resp);
					return 0;
				}
				http_resp_free(&resp);
			}
		}

		if (as_json) {
			printf("{\"source\":\"os\",\"readonly\":true,\"hosts\":[");
			for (size_t i = 0; i < count; i++) {
				if (i > 0) fputc(',', stdout);
				printf("{\"ip\":");
				json_print_escaped(stdout, ips[i]);
				printf(",\"host\":");
				json_print_escaped(stdout, hosts[i]);
				printf(",\"source\":\"os\"}");
			}
			printf("]}\n");
			return 0;
		}
		if (count == 0) {
			printf("No host entries found.\n");
			return 0;
		}
		for (size_t i = 0; i < count; i++) {
			printf("%-18s %-32s (os)\n", ips[i], hosts[i]);
		}
		return 0;
	}

	if (strcmp(action, "add") == 0 || strcmp(action, "set") == 0) {
		if (!arg1 || !arg2) {
			fprintf(stderr, "Usage: stomp-cli hosts add <host> <ip> [--json]\n");
			return 1;
		}
		if (!rt.found || !rt.control_url[0]) {
			fprintf(stderr,
			        "holyWisp runtime is not running; cannot add host entry without /_hw/ control API.\n");
			return 1;
		}
		char url[512], body[512];
		snprintf(url, sizeof(url), "%s/_hw/hosts", rt.control_url);
		snprintf(body, sizeof(body), "{\"host\":\"%s\",\"ip\":\"%s\",\"source\":\"stomp\"}", arg1, arg2);
		http_response resp;
		if (http_request("POST", url, rt.auth_token, body, "application/json", 3000, &resp) != 0 ||
		    resp.status < 200 || resp.status >= 300) {
			fprintf(stderr, "Failed to add host %s -> %s (http %d)\n", arg1, arg2, resp.status);
			http_resp_free(&resp);
			return 1;
		}
		if (as_json) {
			printf("{\"ok\":true,\"host\":");
			json_print_escaped(stdout, arg1);
			printf(",\"ip\":");
			json_print_escaped(stdout, arg2);
			printf("}\n");
		} else {
			printf("Added host %s -> %s\n", arg1, arg2);
		}
		http_resp_free(&resp);
		return 0;
	}

	if (strcmp(action, "remove") == 0 || strcmp(action, "rm") == 0 || strcmp(action, "delete") == 0) {
		if (!arg1) {
			fprintf(stderr, "Usage: stomp-cli hosts remove <host> [--json]\n");
			return 1;
		}
		if (!rt.found || !rt.control_url[0]) {
			fprintf(stderr,
			        "holyWisp runtime is not running; cannot remove host entry without /_hw/ control API.\n");
			return 1;
		}
		char enc[256], url[768];
		url_encode_component(arg1, enc, sizeof(enc));
		snprintf(url, sizeof(url), "%s/_hw/hosts/%s", rt.control_url, enc);
		http_response resp;
		if (http_request("DELETE", url, rt.auth_token, NULL, NULL, 3000, &resp) != 0 || resp.status < 200 ||
		    resp.status >= 300) {
			fprintf(stderr, "Failed to remove host %s (http %d)\n", arg1, resp.status);
			http_resp_free(&resp);
			return 1;
		}
		if (as_json) {
			printf("{\"ok\":true,\"host\":");
			json_print_escaped(stdout, arg1);
			printf("}\n");
		} else {
			printf("Removed host %s\n", arg1);
		}
		http_resp_free(&resp);
		return 0;
	}

	fprintf(stderr, "Unknown hosts action \"%s\". Expected list, add, or remove.\n", action);
	return 1;
}

static int cmd_listeners(int as_json) {
	hw_runtime rt;
	discover_runtime(&rt);
	if (!rt.found || !rt.control_url[0]) {
		if (as_json) {
			printf("{\"running\":false,\"listeners\":[]}\n");
		} else {
			printf("holyWisp runtime: not running (no active listeners)\n");
		}
		return 0;
	}
	char url[512];
	snprintf(url, sizeof(url), "%s/_hw/listeners", rt.control_url);
	http_response resp;
	if (http_request("GET", url, rt.auth_token, NULL, NULL, 3000, &resp) != 0 || resp.status != 200) {
		fprintf(stderr, "Failed to query /_hw/listeners (http %d)\n", resp.status);
		http_resp_free(&resp);
		return 1;
	}
	if (as_json) {
		printf("{\"running\":true,\"listeners\":%s}\n", resp.body && resp.body[0] ? resp.body : "[]");
	} else {
		printf("%s\n", resp.body ? resp.body : "");
	}
	http_resp_free(&resp);
	return 0;
}

static int cmd_fetch(const char *url, int raw_html, int head_only, int as_json, int insecure) {
	if (!url || !*url) {
		fprintf(stderr, "Usage: stomp-cli fetch <http(s)://url> [--head] [--html] [--json] [--insecure]\n");
		return 1;
	}
	const char *method = head_only ? "HEAD" : "GET";
	char current[1024];
	snprintf(current, sizeof(current), "%s", url);
	for (int hop = 0; hop < 5; hop++) {
		http_response resp;
		http_timing tm;
		if (http_request_ex(method, current, 0, NULL, NULL, NULL, NULL, 10000, insecure, head_only, &resp,
		                    &tm) != 0) {
			if (as_json) {
				printf("{\"ok\":false,\"url\":");
				json_print_escaped(stdout, current);
				printf(",\"error\":\"request_failed\"}\n");
			} else {
				fprintf(stderr, "stomp-cli fetch failed: %s\n", current);
			}
			return 1;
		}
		if (resp.status >= 300 && resp.status < 400 && resp.location[0]) {
			char next_url[1400];
			if (resolve_redirect_url(current, resp.location, next_url, sizeof(next_url)) != 0 ||
			    strlen(next_url) >= sizeof(current)) {
				http_resp_free(&resp);
				fprintf(stderr, "stomp-cli fetch: redirect URL too long\n");
				return 1;
			}
			snprintf(current, sizeof(current), "%s", next_url);
			http_resp_free(&resp);
			continue;
		}
		if (as_json) {
			printf("{\"ok\":true,\"url\":");
			json_print_escaped(stdout, current);
			printf(",\"method\":\"%s\",\"status\":%d,\"bytes\":%zu,"
			       "\"dns_ms\":%.3f,\"connect_ms\":%.3f,\"tls_ms\":%.3f,"
			       "\"ttfb_ms\":%.3f,\"total_ms\":%.3f",
			       method, resp.status, resp.body_len, tm.dns_ms, tm.connect_ms, tm.tls_ms,
			       tm.ttfb_ms, tm.total_ms);
			if (tm.tls_version[0]) {
				printf(",\"tls_version\":");
				json_print_escaped(stdout, tm.tls_version);
			}
			printf("}\n");
			http_resp_free(&resp);
			return 0;
		}
		if (!raw_html) {
			printf("URL: %s\nStatus: %d\n", current, resp.status);
		}
		if (head_only) {
			if (resp.headers && resp.headers_len > 0) {
				fwrite(resp.headers, 1, resp.headers_len, stdout);
			}
		} else if (resp.body && resp.body_len > 0) {
			fwrite(resp.body, 1, resp.body_len, stdout);
			if (resp.body[resp.body_len - 1] != '\n') fputc('\n', stdout);
		}
		http_resp_free(&resp);
		return 0;
	}
	fprintf(stderr, "stomp-cli fetch: too many redirects\n");
	return 1;
}

static int cmd_rw_probe(const char *url, int as_json, int insecure) {
	if (!url || !*url) {
		fprintf(stderr, "Usage: stomp-cli rw-probe <http(s)|ws(s)://url> [--json] [--insecure]\n");
		return 1;
	}
	static const char ws_headers[] =
	    "Connection: Upgrade\r\n"
	    "Upgrade: websocket\r\n"
	    "Sec-WebSocket-Version: 13\r\n"
	    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";

	http_response resp;
	http_timing tm;
	if (http_request_ex("GET", url, 1, ws_headers, NULL, NULL, NULL, 5000, insecure, 1, &resp, &tm) != 0) {
		if (as_json) {
			printf("{\"ok\":false,\"url\":");
			json_print_escaped(stdout, url);
			printf(",\"error\":\"probe_failed\"}\n");
		} else {
			fprintf(stderr, "stomp-cli rw-probe failed: %s\n", url);
		}
		return 1;
	}
	int ws_upgraded = (resp.status == 101 && strcasecmp(resp.upgrade, "websocket") == 0);
	if (as_json) {
		printf("{\"ok\":true,\"url\":");
		json_print_escaped(stdout, url);
		printf(",\"status\":%d,\"ws_upgraded\":%s,"
		       "\"latency_ms\":%.3f,\"dns_ms\":%.3f,\"connect_ms\":%.3f,"
		       "\"tls_ms\":%.3f,\"ttfb_ms\":%.3f,\"total_ms\":%.3f",
		       resp.status, ws_upgraded ? "true" : "false", tm.total_ms, tm.dns_ms, tm.connect_ms,
		       tm.tls_ms, tm.ttfb_ms, tm.total_ms);
		if (tm.tls_version[0]) {
			printf(",\"tls_version\":");
			json_print_escaped(stdout, tm.tls_version);
		}
		printf(",\"headers\":{\"upgrade\":");
		json_print_escaped(stdout, resp.upgrade);
		printf(",\"connection\":");
		json_print_escaped(stdout, resp.connection);
		printf(",\"sec-websocket-accept\":");
		json_print_escaped(stdout, resp.ws_accept);
		printf(",\"server\":");
		json_print_escaped(stdout, resp.server);
		printf(",\"content-type\":");
		json_print_escaped(stdout, resp.content_type);
		printf("}}\n");
	} else {
		printf("URL:         %s\n", url);
		printf("Status:      %d\n", resp.status);
		printf("WS Upgrade:  %s\n", ws_upgraded ? "yes" : "no");
		printf("Latency:     %.3f ms (dns=%.3f connect=%.3f tls=%.3f ttfb=%.3f)\n", tm.total_ms, tm.dns_ms,
		       tm.connect_ms, tm.tls_ms, tm.ttfb_ms);
		if (resp.upgrade[0]) printf("Upgrade:     %s\n", resp.upgrade);
		if (resp.connection[0]) printf("Connection:  %s\n", resp.connection);
		if (resp.ws_accept[0]) printf("WS-Accept:   %s\n", resp.ws_accept);
		if (resp.server[0]) printf("Server:      %s\n", resp.server);
	}
	http_resp_free(&resp);
	return 0;
}

typedef struct bench_state {
	const char *url;
	int insecure;
	size_t total_reqs;
	size_t next_idx;
	size_t ok_count;
	size_t err_count;
	double *latencies;
	pthread_mutex_t mu;
} bench_state;

static void *bench_worker(void *arg) {
	bench_state *st = (bench_state *)arg;
	for (;;) {
		pthread_mutex_lock(&st->mu);
		size_t idx = st->next_idx;
		if (idx >= st->total_reqs) {
			pthread_mutex_unlock(&st->mu);
			break;
		}
		st->next_idx = idx + 1;
		pthread_mutex_unlock(&st->mu);

		http_response resp;
		http_timing tm;
		int rc = http_request_ex("GET", st->url, 0, NULL, NULL, NULL, NULL, 10000, st->insecure, 0, &resp,
		                         &tm);
		int ok = (rc == 0 && resp.status >= 200 && resp.status < 400);
		if (rc == 0) http_resp_free(&resp);

		pthread_mutex_lock(&st->mu);
		if (ok) {
			st->latencies[st->ok_count++] = tm.total_ms;
		} else {
			st->err_count++;
		}
		pthread_mutex_unlock(&st->mu);
	}
	return NULL;
}

static int cmp_double(const void *a, const void *b) {
	double da = *(const double *)a;
	double db = *(const double *)b;
	if (da < db) return -1;
	if (da > db) return 1;
	return 0;
}

static double percentile_sorted(const double *vals, size_t n, double p) {
	if (n == 0) return 0.0;
	double rank = ceil(p * (double)n);
	size_t idx = (rank <= 1.0) ? 0 : (size_t)rank - 1;
	if (idx >= n) idx = n - 1;
	return vals[idx];
}

static int cmd_bench(const char *url, int total_reqs, int concurrency, int as_json, int insecure) {
	if (!url || !*url) {
		fprintf(stderr, "Usage: stomp-cli bench <http(s)://url> [-n N] [-c C] [--json] [--insecure]\n");
		return 1;
	}
	if (total_reqs < 1) total_reqs = 1;
	if (concurrency < 1) concurrency = 1;
	if (concurrency > total_reqs) concurrency = total_reqs;

	http_url u;
	if (parse_http_url(url, 0, &u) != 0) {
		fprintf(stderr, "stomp-cli bench: invalid URL: %s\n", url);
		return 1;
	}

	double *latencies = calloc((size_t)total_reqs, sizeof(double));
	pthread_t *threads = calloc((size_t)concurrency, sizeof(pthread_t));
	if (!latencies || !threads) {
		free(latencies);
		free(threads);
		fprintf(stderr, "stomp-cli bench: allocation failed\n");
		return 1;
	}

	bench_state st;
	memset(&st, 0, sizeof(st));
	st.url = url;
	st.insecure = insecure;
	st.total_reqs = (size_t)total_reqs;
	st.latencies = latencies;
	pthread_mutex_init(&st.mu, NULL);

	struct timespec t0, t1;
	now_mono(&t0);
	int spawned = 0;
	for (int i = 0; i < concurrency; i++) {
		if (pthread_create(&threads[i], NULL, bench_worker, &st) == 0) {
			spawned++;
		}
	}
	for (int i = 0; i < spawned; i++) {
		pthread_join(threads[i], NULL);
	}
	now_mono(&t1);
	pthread_mutex_destroy(&st.mu);
	free(threads);

	double total_ms = elapsed_ms(&t0, &t1);
	double rps = total_ms > 0.0 ? ((double)(st.ok_count + st.err_count) * 1000.0) / total_ms : 0.0;

	if (st.ok_count > 1) {
		qsort(latencies, st.ok_count, sizeof(double), cmp_double);
	}
	double lmin = st.ok_count > 0 ? latencies[0] : 0.0;
	double lp50 = percentile_sorted(latencies, st.ok_count, 0.50);
	double lp95 = percentile_sorted(latencies, st.ok_count, 0.95);
	double lp99 = percentile_sorted(latencies, st.ok_count, 0.99);
	double lmax = st.ok_count > 0 ? latencies[st.ok_count - 1] : 0.0;
	free(latencies);

	if (as_json) {
		printf("{\"url\":");
		json_print_escaped(stdout, url);
		printf(",\"requests\":%d,\"concurrency\":%d,\"ok\":%zu,\"err\":%zu,"
		       "\"elapsed_ms\":%.3f,\"rps\":%.2f,"
		       "\"latency_ms\":{\"min\":%.3f,\"p50\":%.3f,\"p95\":%.3f,\"p99\":%.3f,\"max\":%.3f}}\n",
		       total_reqs, concurrency, st.ok_count, st.err_count, total_ms, rps, lmin, lp50, lp95, lp99,
		       lmax);
	} else {
		printf("URL:          %s\n", url);
		printf("Requests:     %d (ok=%zu err=%zu, concurrency=%d)\n", total_reqs, st.ok_count, st.err_count,
		       concurrency);
		printf("Elapsed:      %.3f ms (%.2f req/s)\n", total_ms, rps);
		printf("Latency (ms): min=%.3f p50=%.3f p95=%.3f p99=%.3f max=%.3f\n", lmin, lp50, lp95, lp99, lmax);
	}
	return st.ok_count > 0 ? 0 : 1;
}

static int cmd_check(int as_json) {
	hw_runtime rt;
	discover_runtime(&rt);
	if (as_json) {
		printf("{\"ok\":true,\"version\":\"%s\",\"holywisp_running\":%s}\n", STOMP_CLI_VERSION,
		       rt.found ? "true" : "false");
	} else {
		printf("stomp-cli v%s: ok (holywisp=%s)\n", STOMP_CLI_VERSION, rt.found ? "running" : "not running");
	}
	return 0;
}

int main(int argc, char **argv) {
	int as_json = 0;
	int as_html = 0;
	int head_only = 0;
	int insecure = 0;
	int want_help = 0;
	int want_version = 0;
	int bench_n = 100;
	int bench_c = 4;
	const char *pos[8];
	int pos_count = 0;

	for (int i = 1; i < argc; i++) {
		const char *a = argv[i];
		if (strcmp(a, "-h") == 0 || strcmp(a, "--help") == 0) {
			want_help = 1;
		} else if (strcmp(a, "-v") == 0 || strcmp(a, "--version") == 0) {
			want_version = 1;
		} else if (strcmp(a, "--json") == 0) {
			as_json = 1;
		} else if (strcmp(a, "--html") == 0) {
			as_html = 1;
		} else if (strcmp(a, "-I") == 0 || strcmp(a, "--head") == 0) {
			head_only = 1;
		} else if (strcmp(a, "-k") == 0 || strcmp(a, "--insecure") == 0) {
			insecure = 1;
		} else if (strcmp(a, "-n") == 0 && i + 1 < argc) {
			bench_n = (int)strtol(argv[++i], NULL, 10);
		} else if (strncmp(a, "-n", 2) == 0 && isdigit((unsigned char)a[2])) {
			bench_n = (int)strtol(a + 2, NULL, 10);
		} else if (strcmp(a, "-c") == 0 && i + 1 < argc) {
			bench_c = (int)strtol(argv[++i], NULL, 10);
		} else if (strncmp(a, "-c", 2) == 0 && isdigit((unsigned char)a[2])) {
			bench_c = (int)strtol(a + 2, NULL, 10);
		} else if (pos_count < 8) {
			pos[pos_count++] = a;
		}
	}

	if (want_version) return cmd_version(as_json);
	if (want_help || pos_count == 0) {
		print_help();
		return 0;
	}

	const char *cmd = pos[0];
	if (strcmp(cmd, "version") == 0) return cmd_version(as_json);
	if (strcmp(cmd, "runtime") == 0) return cmd_runtime(as_json);
	if (strcmp(cmd, "hosts") == 0) {
		return cmd_hosts(pos_count > 1 ? pos[1] : "list", pos_count > 2 ? pos[2] : NULL,
		                 pos_count > 3 ? pos[3] : NULL, as_json);
	}
	if (strcmp(cmd, "listeners") == 0) return cmd_listeners(as_json);
	if (strcmp(cmd, "fetch") == 0) {
		return cmd_fetch(pos_count > 1 ? pos[1] : NULL, as_html, head_only, as_json, insecure);
	}
	if (strcmp(cmd, "rw-probe") == 0) {
		return cmd_rw_probe(pos_count > 1 ? pos[1] : NULL, as_json, insecure);
	}
	if (strcmp(cmd, "bench") == 0) {
		return cmd_bench(pos_count > 1 ? pos[1] : NULL, bench_n, bench_c, as_json, insecure);
	}
	if (strcmp(cmd, "check") == 0) return cmd_check(as_json);

	fprintf(stderr, "Unknown command: %s\n", cmd);
	print_help();
	return 1;
}
