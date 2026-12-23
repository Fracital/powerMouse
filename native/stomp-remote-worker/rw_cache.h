#ifndef RW_CACHE_H
#define RW_CACHE_H

#include "rw_fetch.h"

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* On-disk shared HTTP cache for stomp-remote-worker (RFC 9111).
 *
 * Environment variables:
 * - STOMP_RW_CACHE_DIR: cache directory (default: $RUNTIME_DIRECTORY/http-cache,
 *   else $XDG_RUNTIME_DIR/stomp-remote-worker/http-cache, else /tmp/stomp-remote-worker-http-cache).
 * - STOMP_RW_CACHE_MAX_BYTES: total disk cap in bytes (default: 536870912 = 512 MiB).
 * - STOMP_RW_CACHE_MAX_ENTRY_BYTES: per-entry cap in bytes (default: 67108864 = 64 MiB).
 * - STOMP_RW_CACHE_ALLOW_HTML: set to "1" to opt in to caching text/html,
 *   application/xhtml+xml, and top-level document navigations (default: 0 / off).
 */

/* Cache entry flags stored in on-disk header. */
#define RW_CACHE_FLAG_PUBLIC     (1u << 0)
#define RW_CACHE_FLAG_IMMUTABLE  (1u << 1)
#define RW_CACHE_FLAG_MUST_REVAL (1u << 2)

/* Lookup result status. */
typedef enum rw_cache_lookup_status {
	RW_CACHE_MISS = 0,
	RW_CACHE_HIT = 1,
	RW_CACHE_REVALIDATE = 2
} rw_cache_lookup_status;

/* Revalidation candidate returned when lookup finds a stale entry with validators. */
typedef struct rw_cache_reval_entry {
	char key_hex[65];
	uint32_t flags;
	char *etag;
	char *last_modified;
	rw_fetch_result cached;
} rw_cache_reval_entry;

/* Request-level cache directives parsed from caller headers. */
typedef struct rw_cache_req_policy {
	int eligible;              /* 1 if GET/HEAD, no body, no Range/conditional/no-store/nav */
	int force_revalidate;      /* 1 if request had Cache-Control: no-cache or max-age=0 */
	int has_auth_or_cookie;    /* 1 if request carried Authorization or Cookie */
	int html_excluded;         /* 1 if excluded as top-level navigation or Accept: text/html */
} rw_cache_req_policy;

/* Evaluate whether a request may use the shared HTTP cache. */
void rw_cache_eval_request(const char *method,
                           const rw_header *req_headers,
                           size_t req_header_count,
                           size_t req_body_len,
                           const char *merged_cookie,
                           rw_cache_req_policy *out);

/* Look up (method, url) in the on-disk HTTP cache.
 * - On RW_CACHE_HIT: populates *hit_out and logs HIT.
 * - On RW_CACHE_REVALIDATE: populates *reval_out (caller must free with rw_cache_reval_free).
 * - On RW_CACHE_MISS: logs MISS with reason. */
rw_cache_lookup_status rw_cache_lookup(const char *method,
                                       const char *url,
                                       const rw_cache_req_policy *policy,
                                       rw_fetch_result *hit_out,
                                       rw_cache_reval_entry *reval_out);

/* Handle a 304 Not Modified response for a revalidation candidate:
 * merges updated headers, persists refreshed metadata atomically,
 * populates *out with the 200 response + cached body, and logs REVALIDATE (304). */
int rw_cache_apply_not_modified(const char *method,
                                const char *url,
                                rw_cache_reval_entry *reval,
                                const rw_fetch_result *resp_304,
                                rw_fetch_result *out);

/* Attempt to store a fetched response in the on-disk cache according to RFC 9111
 * and multi-tenant isolation rules. Logs STORE (and EVICT if cap engaged). */
void rw_cache_store(const char *method,
                    const char *url,
                    int req_has_auth_or_cookie,
                    const rw_fetch_result *res);

/* Record a MISS when a conditional revalidation returned a full response (not 304). */
void rw_cache_note_reval_miss(const char *url, long status);

/* Free a revalidation entry returned by rw_cache_lookup. */
void rw_cache_reval_free(rw_cache_reval_entry *reval);

#ifdef __cplusplus
}
#endif

#endif /* RW_CACHE_H */
