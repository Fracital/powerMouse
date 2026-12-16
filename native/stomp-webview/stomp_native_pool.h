#ifndef STOMP_NATIVE_POOL_H
#define STOMP_NATIVE_POOL_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct StompNativePool StompNativePool;

typedef struct {
    char *name;
    char *value;
} StompFetchHeader;

typedef struct {
    char *url;
    char *method;
    StompFetchHeader *headers;
    size_t header_count;
    uint8_t *body;
    size_t body_len;
    int timeout_ms;
} StompFetchRequest;

typedef struct {
    int ok;
    long status;
    char *final_url;
    char *content_type;
    char *headers_json;
    char *body_base64;
    double elapsed_ms;
    uint64_t worker_tid;
    char *error;
} StompFetchResult;

typedef struct {
    int threads;
    int active;
    int queued;
    uint64_t completed;
    uint64_t failed;
    uint64_t rss_kb;
    uint64_t uptime_ms;
} StompPoolStats;

// Callback invoked on a worker thread when an async job completes.
// Ownership of json_result and error_msg transfers to the callback (free with free()).
typedef void (*StompPoolJsonCallback)(char *json_result, char *error_msg, void *userdata);

// Create a bounded OS pthread worker pool.
// If thread_count <= 0, uses STOMP_NATIVE_THREADS env var (clamped 1..64),
// or defaults to clamp(nproc, 2, 16).
StompNativePool *stomp_pool_create(int thread_count);

// Gracefully drain/stop the pool and join all worker pthreads.
void stomp_pool_destroy(StompNativePool *pool);

// Free helper for StompFetchRequest (frees internal strings/arrays, not req itself).
void stomp_fetch_request_free(StompFetchRequest *req);

// Free helper for StompFetchResult (frees internal strings, not res itself).
void stomp_fetch_result_free(StompFetchResult *res);

// Decode base64 into newly allocated bytes. Returns 1 on success, 0 on error.
int stomp_base64_decode(const char *b64, uint8_t **out_data, size_t *out_len);

// Encode bytes to a newly allocated null-terminated base64 string.
char *stomp_base64_encode(const uint8_t *data, size_t len);

// Read current pool telemetry + process RSS synchronously.
void stomp_pool_stats(StompNativePool *pool, StompPoolStats *out);

// Format StompPoolStats as a newly allocated JSON string.
char *stomp_pool_stats_json(StompNativePool *pool);

// Enqueue a single native HTTP/HTTPS/loopback fetch on a worker pthread.
// Ownership of req's heap members is taken by the pool on success (returns 1).
int stomp_pool_fetch(StompNativePool *pool, StompFetchRequest *req, StompPoolJsonCallback cb, void *userdata);

// Fan out N fetch requests concurrently across worker pthreads and join into one JSON array.
// Ownership of reqs[0..count-1] heap members is taken by the pool on success (returns 1).
int stomp_pool_batch_fetch(StompNativePool *pool, StompFetchRequest *reqs, size_t count, StompPoolJsonCallback cb,
                           void *userdata);

// Read local holyWisp runtime.json on a worker pthread and return its JSON (or "null").
int stomp_pool_holywisp_runtime(StompNativePool *pool, StompPoolJsonCallback cb, void *userdata);

#ifdef __cplusplus
}
#endif

#endif // STOMP_NATIVE_POOL_H
