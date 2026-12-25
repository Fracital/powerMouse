#ifndef RW_SESSION_H
#define RW_SESSION_H

#include <stddef.h>
#include <stdint.h>

#include "rw_fetch.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*rw_send_fn)(void *user_data, const uint8_t *data, size_t len);
typedef void (*rw_log_fn)(void *user_data, int level, const char *msg);

typedef struct rw_session rw_session;

/* Initialize/shutdown the process-wide js2wasm runtime backend (idempotent). */
int rw_init(void);
void rw_shutdown(void);

/* Create/destroy an isolated js2wasm session bound to a session store. */
rw_session *rw_session_create(rw_session_store *store,
                              rw_send_fn send_fn,
                              rw_log_fn log_fn,
                              void *user_data);
void rw_session_destroy(rw_session *sess);

/* Update the send/log callback target when a WebSocket reconnects. */
void rw_session_set_callbacks(rw_session *sess,
                              rw_send_fn send_fn,
                              rw_log_fn log_fn,
                              void *user_data);

/* Evaluate JavaScript inside the session runtime. Returns 0 on success. */
int rw_eval_script(rw_session *sess,
                   const char *code,
                   const char *filename,
                   char *err_buf,
                   size_t err_buf_len);

/* Dispatch an incoming binary frame to globalThis.__rw_on_binary if set.
 * Sets *handled = 1 if a JS handler was present and accepted the frame. */
int rw_dispatch_binary(rw_session *sess,
                       const uint8_t *data,
                       size_t len,
                       int *handled);

#ifdef __cplusplus
}
#endif

#endif /* RW_SESSION_H */
