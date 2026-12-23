#include "rw_tls.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>

#define RW_TLS_SESSION_CACHE_MAX 64

typedef struct rw_tls_sess_entry {
	char host[256];
	int port;
	SSL_SESSION *sess;
	uint64_t last_used;
} rw_tls_sess_entry;

struct rw_tls_ctx {
	SSL_CTX *ssl_ctx;
	rw_tls_config cfg;
	pthread_mutex_t cache_mu;
	rw_tls_sess_entry cache[RW_TLS_SESSION_CACHE_MAX];
	uint64_t cache_seq;
};

struct rw_tls_conn {
	rw_tls_ctx *ctx;
	SSL *ssl;
	int fd;
	int timeout_ms;
	char host[256];
	int port;
	char alpn[32];
};

static void rw_tls_set_err(char *err, size_t cap, const char *msg) {
	if (!err || cap == 0) return;
	snprintf(err, cap, "%s", msg ? msg : "unknown TLS error");
}

static void rw_tls_set_ssl_err(char *err, size_t cap, const char *prefix) {
	if (!err || cap == 0) return;
	unsigned long e = ERR_get_error();
	if (e != 0) {
		char buf[256];
		ERR_error_string_n(e, buf, sizeof(buf));
		snprintf(err, cap, "%s: %s", prefix, buf);
	} else {
		snprintf(err, cap, "%s", prefix);
	}
}

void rw_tls_config_chrome_default(rw_tls_config *cfg) {
	if (!cfg) return;
	memset(cfg, 0, sizeof(*cfg));
	cfg->tls13_only = 1;
	cfg->ciphersuites = RW_TLS_CHROME_CIPHERSUITES;
	cfg->groups = RW_TLS_CHROME_GROUPS;
	cfg->sigalgs = RW_TLS_CHROME_SIGALGS;
	cfg->alpn_h2 = 1;
	cfg->num_tickets = 2;
	cfg->enable_session_cache = 1;
	cfg->insecure_skip_verify = 0;
	cfg->enable_cert_compression = 1;
	cfg->middlebox_compat = 1;
	cfg->ca_file = NULL;
}

static int rw_tls_wait_fd(int fd, short events, int timeout_ms) {
	struct pollfd pfd;
	pfd.fd = fd;
	pfd.events = events;
	pfd.revents = 0;
	for (;;) {
		int r = poll(&pfd, 1, timeout_ms);
		if (r < 0 && errno == EINTR) continue;
		return r;
	}
}

static int rw_tls_set_nonblock(int fd, int nb) {
	int flags = fcntl(fd, F_GETFL, 0);
	if (flags < 0) return -1;
	if (nb)
		flags |= O_NONBLOCK;
	else
		flags &= ~O_NONBLOCK;
	return fcntl(fd, F_SETFL, flags);
}

static SSL_SESSION *rw_tls_cache_get(rw_tls_ctx *ctx, const char *host, int port) {
	if (!ctx || !ctx->cfg.enable_session_cache || !host || !*host) return NULL;
	SSL_SESSION *out = NULL;
	pthread_mutex_lock(&ctx->cache_mu);
	for (size_t i = 0; i < RW_TLS_SESSION_CACHE_MAX; i++) {
		rw_tls_sess_entry *e = &ctx->cache[i];
		if (e->sess && e->port == port && strcasecmp(e->host, host) == 0) {
			if (SSL_SESSION_up_ref(e->sess) == 1) {
				e->last_used = ++ctx->cache_seq;
				out = e->sess;
			}
			break;
		}
	}
	pthread_mutex_unlock(&ctx->cache_mu);
	return out;
}

static void rw_tls_cache_put(rw_tls_ctx *ctx, const char *host, int port, SSL_SESSION *sess) {
	if (!ctx || !ctx->cfg.enable_session_cache || !host || !*host || !sess) return;
	pthread_mutex_lock(&ctx->cache_mu);
	size_t slot = 0;
	uint64_t oldest = UINT64_MAX;
	for (size_t i = 0; i < RW_TLS_SESSION_CACHE_MAX; i++) {
		rw_tls_sess_entry *e = &ctx->cache[i];
		if (e->sess && e->port == port && strcasecmp(e->host, host) == 0) {
			slot = i;
			break;
		}
		if (!e->sess) {
			slot = i;
			break;
		}
		if (e->last_used < oldest) {
			oldest = e->last_used;
			slot = i;
		}
	}
	rw_tls_sess_entry *dst = &ctx->cache[slot];
	if (dst->sess) SSL_SESSION_free(dst->sess);
	if (SSL_SESSION_up_ref(sess) == 1) {
		snprintf(dst->host, sizeof(dst->host), "%s", host);
		dst->port = port;
		dst->sess = sess;
		dst->last_used = ++ctx->cache_seq;
	} else {
		dst->sess = NULL;
		dst->host[0] = '\0';
		dst->port = 0;
	}
	pthread_mutex_unlock(&ctx->cache_mu);
}

rw_tls_ctx *rw_tls_ctx_create(const rw_tls_config *cfg_in, char *err, size_t err_cap) {
	rw_tls_config cfg;
	if (cfg_in) {
		cfg = *cfg_in;
	} else {
		rw_tls_config_chrome_default(&cfg);
	}

	rw_tls_ctx *ctx = (rw_tls_ctx *)calloc(1, sizeof(*ctx));
	if (!ctx) {
		rw_tls_set_err(err, err_cap, "out of memory allocating rw_tls_ctx");
		return NULL;
	}
	ctx->cfg = cfg;
	pthread_mutex_init(&ctx->cache_mu, NULL);

	ctx->ssl_ctx = SSL_CTX_new(TLS_client_method());
	if (!ctx->ssl_ctx) {
		rw_tls_set_ssl_err(err, err_cap, "SSL_CTX_new failed");
		rw_tls_ctx_free(ctx);
		return NULL;
	}

	/* Protocol versions: Chrome 131/133 default is TLS 1.3 only here. */
	int min_ver = cfg.tls13_only ? TLS1_3_VERSION : TLS1_2_VERSION;
	if (!SSL_CTX_set_min_proto_version(ctx->ssl_ctx, min_ver) ||
	    !SSL_CTX_set_max_proto_version(ctx->ssl_ctx, TLS1_3_VERSION)) {
		rw_tls_set_ssl_err(err, err_cap, "failed to set TLS protocol version range");
		rw_tls_ctx_free(ctx);
		return NULL;
	}

	/* Options matching Chrome: no legacy protocols, no compression, no renegotiation. */
	uint64_t opts = SSL_OP_NO_SSLv2 | SSL_OP_NO_SSLv3 | SSL_OP_NO_TLSv1 |
	                SSL_OP_NO_TLSv1_1 | SSL_OP_NO_COMPRESSION |
	                SSL_OP_NO_RENEGOTIATION;
	if (cfg.tls13_only) opts |= SSL_OP_NO_TLSv1_2;
	if (cfg.middlebox_compat) {
		opts |= SSL_OP_ENABLE_MIDDLEBOX_COMPAT;
	} else {
		SSL_CTX_clear_options(ctx->ssl_ctx, SSL_OP_ENABLE_MIDDLEBOX_COMPAT);
	}
	SSL_CTX_set_options(ctx->ssl_ctx, opts);
	SSL_CTX_clear_options(ctx->ssl_ctx, SSL_OP_LEGACY_SERVER_CONNECT);

	/*
	 * Disable encrypt-then-mac / renegotiation_info mismatches where possible.
	 * Note: OpenSSL 3.5 always emits extended_master_secret/renegotiation_info/
	 * ec_point_formats when TLS 1.2 ciphers are enabled; in TLS 1.3-only mode
	 * OpenSSL omits TLS 1.2-only ciphers and extensions.
	 */
	if (cfg.ciphersuites && *cfg.ciphersuites) {
		if (!SSL_CTX_set_ciphersuites(ctx->ssl_ctx, cfg.ciphersuites)) {
			rw_tls_set_ssl_err(err, err_cap, "SSL_CTX_set_ciphersuites failed");
			rw_tls_ctx_free(ctx);
			return NULL;
		}
	}

	/* Supported groups in Chrome's exact order (default: X25519:P-256:P-384). */
	const char *groups = (cfg.groups && *cfg.groups) ? cfg.groups : RW_TLS_CHROME_GROUPS;
	if (!SSL_CTX_set1_groups_list(ctx->ssl_ctx, groups)) {
		rw_tls_set_ssl_err(err, err_cap, "SSL_CTX_set1_groups_list failed");
		rw_tls_ctx_free(ctx);
		return NULL;
	}

	/* Signature algorithms in Chrome's exact order. */
	const char *sigalgs = (cfg.sigalgs && *cfg.sigalgs) ? cfg.sigalgs : RW_TLS_CHROME_SIGALGS;
	if (!SSL_CTX_set1_sigalgs_list(ctx->ssl_ctx, sigalgs)) {
		rw_tls_set_ssl_err(err, err_cap, "SSL_CTX_set1_sigalgs_list failed");
		rw_tls_ctx_free(ctx);
		return NULL;
	}

	/* ALPN: h2,http/1.1 (or http/1.1 only). */
	if (cfg.alpn_h2) {
		static const unsigned char alpn_protos[] = {
			2, 'h', '2',
			8, 'h', 't', 't', 'p', '/', '1', '.', '1'
		};
		if (SSL_CTX_set_alpn_protos(ctx->ssl_ctx, alpn_protos, sizeof(alpn_protos)) != 0) {
			rw_tls_set_ssl_err(err, err_cap, "SSL_CTX_set_alpn_protos(h2,http/1.1) failed");
			rw_tls_ctx_free(ctx);
			return NULL;
		}
	} else {
		static const unsigned char alpn_h1[] = {
			8, 'h', 't', 't', 'p', '/', '1', '.', '1'
		};
		if (SSL_CTX_set_alpn_protos(ctx->ssl_ctx, alpn_h1, sizeof(alpn_h1)) != 0) {
			rw_tls_set_ssl_err(err, err_cap, "SSL_CTX_set_alpn_protos(http/1.1) failed");
			rw_tls_ctx_free(ctx);
			return NULL;
		}
	}

	/*
	 * Session cache & TLS 1.3 tickets.
	 * Chrome enables client session caching and typically receives 2 tickets
	 * per connection. We also maintain a per-host cache in rw_tls_ctx so
	 * subsequent connections to the same origin can resume cleanly.
	 */
	if (cfg.enable_session_cache) {
		SSL_CTX_set_session_cache_mode(ctx->ssl_ctx, SSL_SESS_CACHE_CLIENT);
	} else {
		SSL_CTX_set_session_cache_mode(ctx->ssl_ctx, SSL_SESS_CACHE_OFF);
	}
	SSL_CTX_set_num_tickets(ctx->ssl_ctx, cfg.num_tickets > 0 ? cfg.num_tickets : 2);

	/*
	 * Disable automatic certificate compression only if caller asked;
	 * otherwise keep OpenSSL 3.5's default (zlib/zstd when compiled in).
	 */
#ifdef SSL_OP_NO_TX_CERTIFICATE_COMPRESSION
	if (!cfg.enable_cert_compression) {
		SSL_CTX_set_options(ctx->ssl_ctx,
		                    SSL_OP_NO_TX_CERTIFICATE_COMPRESSION |
		                        SSL_OP_NO_RX_CERTIFICATE_COMPRESSION);
	}
#endif

	/* Certificate verification. */
	if (cfg.insecure_skip_verify) {
		SSL_CTX_set_verify(ctx->ssl_ctx, SSL_VERIFY_NONE, NULL);
	} else {
		SSL_CTX_set_verify(ctx->ssl_ctx, SSL_VERIFY_PEER, NULL);
		if (cfg.ca_file && *cfg.ca_file) {
			if (!SSL_CTX_load_verify_locations(ctx->ssl_ctx, cfg.ca_file, NULL)) {
				rw_tls_set_ssl_err(err, err_cap, "SSL_CTX_load_verify_locations failed");
				rw_tls_ctx_free(ctx);
				return NULL;
			}
		} else {
			if (!SSL_CTX_set_default_verify_paths(ctx->ssl_ctx)) {
				rw_tls_set_ssl_err(err, err_cap, "SSL_CTX_set_default_verify_paths failed");
				rw_tls_ctx_free(ctx);
				return NULL;
			}
		}
	}

	return ctx;
}

void rw_tls_ctx_free(rw_tls_ctx *ctx) {
	if (!ctx) return;
	pthread_mutex_lock(&ctx->cache_mu);
	for (size_t i = 0; i < RW_TLS_SESSION_CACHE_MAX; i++) {
		if (ctx->cache[i].sess) {
			SSL_SESSION_free(ctx->cache[i].sess);
			ctx->cache[i].sess = NULL;
		}
	}
	pthread_mutex_unlock(&ctx->cache_mu);
	pthread_mutex_destroy(&ctx->cache_mu);
	if (ctx->ssl_ctx) SSL_CTX_free(ctx->ssl_ctx);
	free(ctx);
}

static int rw_tls_tcp_connect(const char *host, int port, int timeout_ms, char *err, size_t err_cap) {
	char port_str[16];
	snprintf(port_str, sizeof(port_str), "%d", port);

	struct addrinfo hints, *res = NULL;
	memset(&hints, 0, sizeof(hints));
	hints.ai_family = AF_UNSPEC;
	hints.ai_socktype = SOCK_STREAM;

	int gai = getaddrinfo(host, port_str, &hints, &res);
	if (gai != 0 || !res) {
		if (err && err_cap > 0)
			snprintf(err, err_cap, "getaddrinfo(%s:%d): %s", host, port, gai_strerror(gai));
		return -1;
	}

	int fd = -1;
	int last_errno = 0;
	for (struct addrinfo *ai = res; ai; ai = ai->ai_next) {
		int s = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
		if (s < 0) {
			last_errno = errno;
			continue;
		}
		rw_tls_set_nonblock(s, 1);
		int rc = connect(s, ai->ai_addr, ai->ai_addrlen);
		if (rc == 0) {
			fd = s;
			break;
		}
		if (errno == EINPROGRESS) {
			int pr = rw_tls_wait_fd(s, POLLOUT, timeout_ms > 0 ? timeout_ms : 15000);
			if (pr > 0) {
				int so_err = 0;
				socklen_t so_len = sizeof(so_err);
				if (getsockopt(s, SOL_SOCKET, SO_ERROR, &so_err, &so_len) == 0 && so_err == 0) {
					fd = s;
					break;
				}
				last_errno = so_err ? so_err : errno;
			} else {
				last_errno = (pr == 0) ? ETIMEDOUT : errno;
			}
		} else {
			last_errno = errno;
		}
		close(s);
	}
	freeaddrinfo(res);

	if (fd < 0 && err && err_cap > 0) {
		snprintf(err, err_cap, "connect(%s:%d): %s", host, port, strerror(last_errno));
	}
	return fd;
}

int rw_tls_handshake_fd(rw_tls_ctx *ctx,
                        int fd,
                        const char *sni_host,
                        int timeout_ms,
                        rw_tls_conn **out,
                        char *err,
                        size_t err_cap) {
	if (!ctx || fd < 0 || !out) {
		rw_tls_set_err(err, err_cap, "invalid arguments to rw_tls_handshake_fd");
		return -1;
	}
	*out = NULL;
	if (timeout_ms <= 0) timeout_ms = 15000;

	rw_tls_set_nonblock(fd, 1);

	SSL *ssl = SSL_new(ctx->ssl_ctx);
	if (!ssl) {
		rw_tls_set_ssl_err(err, err_cap, "SSL_new failed");
		return -1;
	}

	int is_ip = 0;
	if (sni_host && *sni_host) {
		struct in_addr v4;
		struct in6_addr v6;
		if (inet_pton(AF_INET, sni_host, &v4) == 1 ||
		    inet_pton(AF_INET6, sni_host, &v6) == 1) {
			is_ip = 1;
		}
		if (!is_ip) {
			SSL_set_tlsext_host_name(ssl, sni_host);
		}
		if (!ctx->cfg.insecure_skip_verify) {
			if (!is_ip) {
				SSL_set1_host(ssl, sni_host);
			} else {
				X509_VERIFY_PARAM *param = SSL_get0_param(ssl);
				X509_VERIFY_PARAM_set1_ip_asc(param, sni_host);
			}
		}
	}

	/* Attempt session resumption when cached. */
	if (sni_host && *sni_host && ctx->cfg.enable_session_cache) {
		SSL_SESSION *cached = rw_tls_cache_get(ctx, sni_host, 443);
		if (cached) {
			SSL_set_session(ssl, cached);
			SSL_SESSION_free(cached);
		}
	}

	SSL_set_fd(ssl, fd);
	SSL_set_connect_state(ssl);

	for (;;) {
		int rc = SSL_connect(ssl);
		if (rc == 1) break;
		int ssl_err = SSL_get_error(ssl, rc);
		if (ssl_err == SSL_ERROR_WANT_READ) {
			int pr = rw_tls_wait_fd(fd, POLLIN, timeout_ms);
			if (pr <= 0) {
				rw_tls_set_err(err, err_cap, pr == 0 ? "TLS handshake timed out (read)" : "poll failed during TLS handshake");
				SSL_free(ssl);
				return -1;
			}
		} else if (ssl_err == SSL_ERROR_WANT_WRITE) {
			int pr = rw_tls_wait_fd(fd, POLLOUT, timeout_ms);
			if (pr <= 0) {
				rw_tls_set_err(err, err_cap, pr == 0 ? "TLS handshake timed out (write)" : "poll failed during TLS handshake");
				SSL_free(ssl);
				return -1;
			}
		} else {
			rw_tls_set_ssl_err(err, err_cap, "SSL_connect failed");
			SSL_free(ssl);
			return -1;
		}
	}

	rw_tls_conn *conn = (rw_tls_conn *)calloc(1, sizeof(*conn));
	if (!conn) {
		rw_tls_set_err(err, err_cap, "out of memory allocating rw_tls_conn");
		SSL_free(ssl);
		return -1;
	}
	conn->ctx = ctx;
	conn->ssl = ssl;
	conn->fd = fd;
	conn->timeout_ms = timeout_ms;
	conn->port = 443;
	if (sni_host) snprintf(conn->host, sizeof(conn->host), "%s", sni_host);

	const unsigned char *alpn_data = NULL;
	unsigned int alpn_len = 0;
	SSL_get0_alpn_selected(ssl, &alpn_data, &alpn_len);
	if (alpn_data && alpn_len > 0) {
		size_t copy = alpn_len < sizeof(conn->alpn) - 1 ? alpn_len : sizeof(conn->alpn) - 1;
		memcpy(conn->alpn, alpn_data, copy);
		conn->alpn[copy] = '\0';
	}

	if (ctx->cfg.enable_session_cache && sni_host && *sni_host) {
		SSL_SESSION *sess = SSL_get1_session(ssl);
		if (sess) {
			rw_tls_cache_put(ctx, sni_host, conn->port, sess);
			SSL_SESSION_free(sess);
		}
	}

	*out = conn;
	return 0;
}

int rw_tls_connect(rw_tls_ctx *ctx,
                   const char *host,
                   int port,
                   int timeout_ms,
                   rw_tls_conn **out,
                   char *err,
                   size_t err_cap) {
	if (!ctx || !host || !*host || port <= 0 || port > 65535 || !out) {
		rw_tls_set_err(err, err_cap, "invalid arguments to rw_tls_connect");
		return -1;
	}
	if (timeout_ms <= 0) timeout_ms = 15000;
	int fd = rw_tls_tcp_connect(host, port, timeout_ms, err, err_cap);
	if (fd < 0) return -1;
	int rc = rw_tls_handshake_fd(ctx, fd, host, timeout_ms, out, err, err_cap);
	if (rc != 0) {
		close(fd);
		return -1;
	}
	(*out)->port = port;
	return 0;
}

ssize_t rw_tls_read(rw_tls_conn *conn, void *buf, size_t cap) {
	if (!conn || !conn->ssl || !buf || cap == 0) return -1;
	for (;;) {
		int n = SSL_read(conn->ssl, buf, (int)(cap > 65536 ? 65536 : cap));
		if (n > 0) return (ssize_t)n;
		int ssl_err = SSL_get_error(conn->ssl, n);
		if (ssl_err == SSL_ERROR_ZERO_RETURN) return 0;
		if (ssl_err == SSL_ERROR_WANT_READ) {
			int pr = rw_tls_wait_fd(conn->fd, POLLIN, conn->timeout_ms);
			if (pr <= 0) return -1;
			continue;
		}
		if (ssl_err == SSL_ERROR_WANT_WRITE) {
			int pr = rw_tls_wait_fd(conn->fd, POLLOUT, conn->timeout_ms);
			if (pr <= 0) return -1;
			continue;
		}
		return -1;
	}
}

ssize_t rw_tls_write(rw_tls_conn *conn, const void *buf, size_t len) {
	if (!conn || !conn->ssl || !buf || len == 0) return -1;
	for (;;) {
		int n = SSL_write(conn->ssl, buf, (int)(len > 65536 ? 65536 : len));
		if (n > 0) return (ssize_t)n;
		int ssl_err = SSL_get_error(conn->ssl, n);
		if (ssl_err == SSL_ERROR_WANT_READ) {
			int pr = rw_tls_wait_fd(conn->fd, POLLIN, conn->timeout_ms);
			if (pr <= 0) return -1;
			continue;
		}
		if (ssl_err == SSL_ERROR_WANT_WRITE) {
			int pr = rw_tls_wait_fd(conn->fd, POLLOUT, conn->timeout_ms);
			if (pr <= 0) return -1;
			continue;
		}
		return -1;
	}
}

int rw_tls_write_all(rw_tls_conn *conn, const void *buf, size_t len) {
	const uint8_t *p = (const uint8_t *)buf;
	size_t off = 0;
	while (off < len) {
		ssize_t n = rw_tls_write(conn, p + off, len - off);
		if (n <= 0) return -1;
		off += (size_t)n;
	}
	return 0;
}

void rw_tls_close(rw_tls_conn *conn) {
	if (!conn) return;
	if (conn->ssl) {
		SSL_shutdown(conn->ssl);
		SSL_free(conn->ssl);
	}
	if (conn->fd >= 0) close(conn->fd);
	free(conn);
}

const char *rw_tls_alpn(const rw_tls_conn *conn) {
	return conn ? conn->alpn : "";
}

const char *rw_tls_version_name(const rw_tls_conn *conn) {
	return (conn && conn->ssl) ? SSL_get_version(conn->ssl) : "";
}

const char *rw_tls_cipher_name(const rw_tls_conn *conn) {
	return (conn && conn->ssl) ? SSL_get_cipher_name(conn->ssl) : "";
}

int rw_tls_session_reused(const rw_tls_conn *conn) {
	return (conn && conn->ssl) ? SSL_session_reused(conn->ssl) : 0;
}
