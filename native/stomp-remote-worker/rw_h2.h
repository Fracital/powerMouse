#ifndef RW_H2_H
#define RW_H2_H

#include "rw_tls.h"

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Chrome 131/133 HTTP/2 connection settings (exact order and values). */
#define RW_H2_CHROME_HEADER_TABLE_SIZE      65536u
#define RW_H2_CHROME_ENABLE_PUSH            0u
#define RW_H2_CHROME_MAX_CONCURRENT_STREAMS 1000u
#define RW_H2_CHROME_INITIAL_WINDOW_SIZE    6291456u
#define RW_H2_CHROME_MAX_FRAME_SIZE         16384u
#define RW_H2_CHROME_MAX_HEADER_LIST_SIZE   262144u
/* Chrome initial connection-level WINDOW_UPDATE: 15728640 - 65535. */
#define RW_H2_CHROME_WINDOW_UPDATE_INCR     15663105u

typedef struct rw_h2_header {
	char *name;
	char *value;
} rw_h2_header;

typedef struct rw_h2_response {
	long status;
	rw_h2_header *headers;
	size_t header_count;
	uint8_t *body;
	size_t body_len;
	char *error;
} rw_h2_response;

typedef struct rw_h2_settings {
	uint32_t header_table_size;
	uint32_t enable_push;
	uint32_t max_concurrent_streams;
	uint32_t initial_window_size;
	uint32_t max_frame_size;
	/* 0 = omit MAX_HEADER_LIST_SIZE (5-setting profile); >0 = include it. */
	uint32_t max_header_list_size;
	/* Initial connection-level WINDOW_UPDATE increment. */
	uint32_t conn_window_update;
} rw_h2_settings;

typedef struct rw_h2_conn rw_h2_conn;

/*
 * Chrome client request profile used to build navigation and subresource
 * headers in Chrome's exact wire order.
 */
typedef struct rw_chrome_profile {
	const char *major_version;     /* e.g. "133" */
	const char *full_version;      /* e.g. "133.0.6943.127" */
	const char *not_a_brand;       /* e.g. "Not(A:Brand" */
	const char *not_a_brand_ver;   /* e.g. "99" */
	const char *not_a_brand_full;  /* e.g. "99.0.0.0" */
	const char *platform;          /* e.g. "Linux", "Windows", "macOS" */
	const char *platform_version;  /* e.g. "6.12.0" or "15.0.0" */
	const char *arch;              /* e.g. "x86" */
	const char *bitness;           /* e.g. "64" */
	const char *model;             /* e.g. "" */
	const char *wow64;             /* "?0" or "?1" */
	const char *form_factor;       /* e.g. "Desktop" */
	int mobile;                    /* 0 = desktop (?0), 1 = mobile (?1) */
	const char *user_agent;        /* Full UA string matching version/platform */
	const char *accept_language;   /* From user's real locale, e.g. "en-US,en;q=0.9" */
	const char *accept_encoding;   /* Default: "gzip, deflate, br, zstd" */
} rw_chrome_profile;

/* Fill s with Chrome 133 defaults (5 settings, WINDOW_UPDATE 15663105). */
void rw_h2_settings_chrome_default(rw_h2_settings *s);

/* Fill p with Chrome 133 Linux desktop defaults. */
void rw_chrome_profile_default(rw_chrome_profile *p);

/*
 * Initialize an HTTP/2 client connection over an already-established rw_tls_conn
 * (ALPN must be "h2"). Sends connection preface, SETTINGS in Chrome order, and
 * connection-level WINDOW_UPDATE.
 * Takes ownership of tls on success.
 */
int rw_h2_connect(rw_tls_conn *tls,
                  const rw_h2_settings *settings,
                  rw_h2_conn **out,
                  char *err,
                  size_t err_cap);

/* Send GOAWAY and close the HTTP/2 and underlying TLS connection. */
void rw_h2_close(rw_h2_conn *conn);

/*
 * Execute a single HTTP/2 request.
 * Pseudo-headers are always emitted in Chrome order: :method, :authority, :scheme, :path.
 * Regular headers are reordered to Chrome's canonical order unless already ordered,
 * and hop-by-hop headers (connection, keep-alive, transfer-encoding, upgrade, host)
 * are stripped.
 * Returns 0 on success (response status/headers/body in out), -1 on transport/protocol error.
 */
int rw_h2_request(rw_h2_conn *conn,
                  const char *method,
                  const char *scheme,
                  const char *authority,
                  const char *path,
                  const rw_h2_header *req_headers,
                  size_t req_header_count,
                  const uint8_t *req_body,
                  size_t req_body_len,
                  rw_h2_response *out);

void rw_h2_response_free(rw_h2_response *res);

/*
 * Build Chrome-ordered headers for a top-level document navigation.
 * Caller owns returned array and frees it with rw_h2_headers_free().
 */
int rw_h2_build_chrome_nav_headers(const rw_chrome_profile *profile,
                                   const char *sec_fetch_site,
                                   const char *referer,
                                   const char *cookie,
                                   int include_high_entropy_hints,
                                   rw_h2_header **out_headers,
                                   size_t *out_count);

/*
 * Build Chrome-ordered headers for a subresource request (fetch, script, style, image, etc.).
 * Caller owns returned array and frees it with rw_h2_headers_free().
 */
int rw_h2_build_chrome_subresource_headers(const rw_chrome_profile *profile,
                                           const char *accept,
                                           const char *sec_fetch_site,
                                           const char *sec_fetch_mode,
                                           const char *sec_fetch_dest,
                                           const char *origin,
                                           const char *referer,
                                           const char *cookie,
                                           int include_high_entropy_hints,
                                           rw_h2_header **out_headers,
                                           size_t *out_count);

void rw_h2_headers_free(rw_h2_header *headers, size_t count);

/*
 * One-shot convenience helper: open a Chrome-profile TLS+H2 connection to
 * https://<authority><path>, send the request, read the response, and close.
 */
int rw_h2_fetch_url(rw_tls_ctx *tls_ctx,
                    const rw_h2_settings *settings,
                    const char *method,
                    const char *url,
                    const rw_h2_header *req_headers,
                    size_t req_header_count,
                    const uint8_t *req_body,
                    size_t req_body_len,
                    int timeout_ms,
                    rw_h2_response *out);

#ifdef __cplusplus
}
#endif

#endif /* RW_H2_H */
