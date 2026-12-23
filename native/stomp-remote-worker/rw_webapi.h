#ifndef RW_WEBAPI_H
#define RW_WEBAPI_H

#include <stddef.h>
#include <stdint.h>

#include "rw_fetch.h"

#ifdef __cplusplus
extern "C" {
#endif

/* ---- Real WebSocket client over libcurl (same transport/proxy/cookies as rw_fetch) ---- */

typedef void (*rw_ws_event_cb)(void *user_data,
                               int64_t ws_id,
                               const char *event_type, /* "open" | "message" | "error" | "close" */
                               int close_code,
                               const uint8_t *data,
                               size_t data_len,
                               int is_binary);

typedef struct rw_ws_manager rw_ws_manager;

rw_ws_manager *rw_ws_manager_create(rw_session_store *store,
                                    rw_ws_event_cb cb,
                                    void *user_data);
void rw_ws_manager_destroy(rw_ws_manager *mgr);

/* Open a real ws:// or wss:// connection on a dedicated reader thread. */
int rw_ws_open(rw_ws_manager *mgr,
               int64_t ws_id,
               const char *url,
               const char *protocols_csv);

/* Send a text (is_binary=0) or binary (is_binary=1) WebSocket frame. */
int rw_ws_send(rw_ws_manager *mgr,
               int64_t ws_id,
               const uint8_t *data,
               size_t len,
               int is_binary);

/* Initiate a clean RFC 6455 close handshake. */
int rw_ws_close(rw_ws_manager *mgr,
                int64_t ws_id,
                int code,
                const char *reason);

/* ---- Real Dedicated Web Worker threads backed by child Js2wasmSession ---- */

typedef void (*rw_worker_msg_cb)(void *user_data,
                                 int64_t worker_id,
                                 const char *event_type, /* "message" | "error" */
                                 const char *payload_json);

typedef struct rw_worker_manager rw_worker_manager;

rw_worker_manager *rw_worker_manager_create(rw_session_store *store,
                                            const char *native_dir,
                                            rw_worker_msg_cb cb,
                                            void *user_data);
void rw_worker_manager_destroy(rw_worker_manager *mgr);

int rw_worker_spawn(rw_worker_manager *mgr,
                    int64_t worker_id,
                    const char *url,
                    const char *inline_code);
int rw_worker_post_message(rw_worker_manager *mgr,
                           int64_t worker_id,
                           const char *msg_json);
int rw_worker_terminate(rw_worker_manager *mgr, int64_t worker_id);

/* ---- Real Viewport Geometry, Paint-Paced RAF, and Real-Idle RIC ---- */

typedef struct rw_webapi_state rw_webapi_state;

rw_webapi_state *rw_webapi_state_create(void);
void rw_webapi_state_destroy(rw_webapi_state *st);

void rw_webapi_set_viewport(rw_webapi_state *st,
                            int32_t width,
                            int32_t height,
                            double dpr,
                            uint32_t fps);
int rw_webapi_viewport_json(const rw_webapi_state *st, char *buf, size_t cap);

int rw_webapi_raf_request(rw_webapi_state *st, int64_t id);
int rw_webapi_raf_cancel(rw_webapi_state *st, int64_t id);
int64_t rw_webapi_raf_next_due_ms(const rw_webapi_state *st, int64_t now_ms);
size_t rw_webapi_raf_drain_due(rw_webapi_state *st,
                               int64_t now_ms,
                               int64_t *out_ids,
                               size_t max_ids);

int rw_webapi_ric_request(rw_webapi_state *st,
                          int64_t id,
                          int64_t timeout_ms,
                          int64_t now_ms);
int rw_webapi_ric_cancel(rw_webapi_state *st, int64_t id);
int rw_webapi_ric_take_idle(rw_webapi_state *st,
                            int64_t now_ms,
                            int64_t *out_id,
                            int *out_did_timeout);
int64_t rw_webapi_ric_next_timeout_ms(const rw_webapi_state *st, int64_t now_ms);

/* Counter diagnostics for host hook verification. */
void rw_webapi_log_stats(const rw_webapi_state *st);

#ifdef __cplusplus
}
#endif

#endif /* RW_WEBAPI_H */
