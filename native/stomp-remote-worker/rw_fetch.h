#ifndef RW_FETCH_H
#define RW_FETCH_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct rw_header {
	char *name;
	char *value;
} rw_header;

typedef struct rw_fetch_result {
	long status;
	char *status_text;
	char *final_url;
	rw_header *headers;
	size_t header_count;
	uint8_t *body;
	size_t body_len;
	char *error;
} rw_fetch_result;

typedef struct rw_session_store rw_session_store;

rw_session_store *rw_session_store_create(void);
void rw_session_store_free(rw_session_store *store);

/* Cookie jar API (thread-safe). */
int rw_session_store_set_cookie_header(rw_session_store *store,
                                       const char *url,
                                       const char *set_cookie);
char *rw_session_store_build_cookie_header(rw_session_store *store,
                                           const char *url,
                                           const char *caller_cookie);

/* Per-origin localStorage / sessionStorage API (thread-safe). */
int rw_session_store_storage_set(rw_session_store *store,
                                 int is_session,
                                 const char *origin,
                                 const char *key,
                                 const char *value);
char *rw_session_store_storage_get(rw_session_store *store,
                                   int is_session,
                                   const char *origin,
                                   const char *key);
int rw_session_store_storage_remove(rw_session_store *store,
                                    int is_session,
                                    const char *origin,
                                    const char *key);
void rw_session_store_storage_clear(rw_session_store *store,
                                    int is_session,
                                    const char *origin);
char *rw_session_store_storage_keys_json(rw_session_store *store,
                                         int is_session,
                                         const char *origin);

/* Real libcurl HTTP/1.1 + HTTP/2 fetch with unmodified browser headers. */
int rw_fetch(rw_session_store *store,
             const char *method,
             const char *url,
             const rw_header *req_headers,
             size_t req_header_count,
             const uint8_t *req_body,
             size_t req_body_len,
             rw_fetch_result *out);

typedef void (*rw_stream_headers_cb)(void *user_data,
                                     long status,
                                     const char *status_text,
                                     const char *final_url,
                                     const rw_header *headers,
                                     size_t header_count);
typedef int (*rw_stream_chunk_cb)(void *user_data,
                                  const uint8_t *data,
                                  size_t len);

typedef struct rw_fetch_stream_cbs {
	rw_stream_headers_cb on_headers;
	rw_stream_chunk_cb on_chunk;
	void *user_data;
	const volatile int *abort_flag;
} rw_fetch_stream_cbs;

/* Streaming libcurl fetch (no 30s total timeout) for SSE / Response.body readers. */
int rw_fetch_stream(rw_session_store *store,
                    const char *method,
                    const char *url,
                    const rw_header *req_headers,
                    size_t req_header_count,
                    const uint8_t *req_body,
                    size_t req_body_len,
                    const rw_fetch_stream_cbs *cbs,
                    char **err_out);

void rw_fetch_result_free(rw_fetch_result *res);

/* Return current process RSS in MiB (0 if unavailable). */
size_t rw_fetch_get_rss_mb(void);

#ifdef __cplusplus
}
#endif

#endif /* RW_FETCH_H */
