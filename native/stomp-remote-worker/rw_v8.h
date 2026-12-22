#ifndef RW_V8_H
#define RW_V8_H

#include <stddef.h>
#include <stdint.h>

#include "rw_fetch.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*rw_v8_send_fn)(void *user_data, const uint8_t *data, size_t len);
typedef void (*rw_v8_log_fn)(void *user_data, int level, const char *msg);

typedef struct rw_v8_session rw_v8_session;

/* Initialize/shutdown the process-wide V8 platform (idempotent). */
int rw_v8_init(void);
void rw_v8_shutdown(void);

/* Create/destroy an isolated V8 runtime bound to a session store. */
rw_v8_session *rw_v8_session_create(rw_session_store *store,
                                    rw_v8_send_fn send_fn,
                                    rw_v8_log_fn log_fn,
                                    void *user_data);
void rw_v8_session_destroy(rw_v8_session *sess);

/* Update the send/log callback target when a WebSocket reconnects. */
void rw_v8_session_set_callbacks(rw_v8_session *sess,
                                 rw_v8_send_fn send_fn,
                                 rw_v8_log_fn log_fn,
                                 void *user_data);

/* Evaluate JavaScript inside the session isolate. Returns 0 on success. */
int rw_v8_eval_script(rw_v8_session *sess,
                      const char *code,
                      const char *filename,
                      char *err_buf,
                      size_t err_buf_len);

/* Dispatch an incoming binary frame to globalThis.__rw_on_binary if set.
 * Sets *handled = 1 if a JS handler was present and returned truthy. */
int rw_v8_dispatch_binary(rw_v8_session *sess,
                          const uint8_t *data,
                          size_t len,
                          int *handled);

#ifdef __cplusplus
}
#endif

#endif /* RW_V8_H */
