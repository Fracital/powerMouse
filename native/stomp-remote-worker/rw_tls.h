#ifndef RW_TLS_H
#define RW_TLS_H

#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Chrome 131/133 TLS profile defaults. */
#define RW_TLS_CHROME_CIPHERSUITES \
	"TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256"

#define RW_TLS_CHROME_GROUPS \
	"X25519:P-256:P-384"

#define RW_TLS_CHROME_GROUPS_PQ \
	"X25519MLKEM768:X25519:P-256:P-384"

#define RW_TLS_CHROME_SIGALGS \
	"ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256:rsa_pkcs1_sha256:" \
	"ecdsa_secp384r1_sha384:rsa_pss_rsae_sha384:rsa_pkcs1_sha384:" \
	"rsa_pss_rsae_sha512:rsa_pkcs1_sha512"

typedef struct rw_tls_config {
	/* 1 = TLS 1.3 only (default Chrome profile), 0 = allow TLS 1.2 fallback. */
	int tls13_only;
	/* TLS 1.3 ciphersuites in preference order (OpenSSL colon-separated). */
	const char *ciphersuites;
	/* Supported groups in preference order (OpenSSL colon-separated). */
	const char *groups;
	/* Signature algorithms in preference order (OpenSSL colon-separated). */
	const char *sigalgs;
	/* 1 = advertise h2,http/1.1 (default), 0 = http/1.1 only. */
	int alpn_h2;
	/* Number of TLS 1.3 session tickets requested (Chrome default: 2). */
	size_t num_tickets;
	/* 1 = enable client session cache / resumption, 0 = disable. */
	int enable_session_cache;
	/* 1 = skip certificate verification (local test servers ONLY). */
	int insecure_skip_verify;
	/* 1 = request RFC 8879 certificate compression (zlib/zstd when OpenSSL has it). */
	int enable_cert_compression;
	/* 1 = send TLS 1.3 middlebox compatibility session ID (Chrome does this). */
	int middlebox_compat;
	/* Optional path to CA bundle; NULL uses system default verify paths. */
	const char *ca_file;
} rw_tls_config;

typedef struct rw_tls_ctx rw_tls_ctx;
typedef struct rw_tls_conn rw_tls_conn;

/* Populate cfg with the default Chrome 131/133 TLS 1.3 profile. */
void rw_tls_config_chrome_default(rw_tls_config *cfg);

/* Create/destroy a reusable SSL_CTX with an internal per-host session cache. */
rw_tls_ctx *rw_tls_ctx_create(const rw_tls_config *cfg, char *err, size_t err_cap);
void rw_tls_ctx_free(rw_tls_ctx *ctx);

/*
 * Open a TCP connection to host:port and complete a Chrome-profile TLS handshake.
 * Returns 0 on success and populates *out. On failure returns -1 and writes err.
 */
int rw_tls_connect(rw_tls_ctx *ctx,
                   const char *host,
                   int port,
                   int timeout_ms,
                   rw_tls_conn **out,
                   char *err,
                   size_t err_cap);

/* Wrap an already-connected TCP fd (takes ownership of fd on success). */
int rw_tls_handshake_fd(rw_tls_ctx *ctx,
                        int fd,
                        const char *sni_host,
                        int timeout_ms,
                        rw_tls_conn **out,
                        char *err,
                        size_t err_cap);

/* Read up to cap bytes. Returns bytes read (>0), 0 on clean EOF, -1 on error. */
ssize_t rw_tls_read(rw_tls_conn *conn, void *buf, size_t cap);

/* Write up to len bytes. Returns bytes written (>0) or -1 on error. */
ssize_t rw_tls_write(rw_tls_conn *conn, const void *buf, size_t len);

/* Write exactly len bytes. Returns 0 on success, -1 on error. */
int rw_tls_write_all(rw_tls_conn *conn, const void *buf, size_t len);

/* Cleanly shut down TLS and close the underlying socket. Safe to pass NULL. */
void rw_tls_close(rw_tls_conn *conn);

/* Accessors for diagnostics and protocol dispatch. */
const char *rw_tls_alpn(const rw_tls_conn *conn);
const char *rw_tls_version_name(const rw_tls_conn *conn);
const char *rw_tls_cipher_name(const rw_tls_conn *conn);
int rw_tls_session_reused(const rw_tls_conn *conn);

#ifdef __cplusplus
}
#endif

#endif /* RW_TLS_H */
