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

int rw_ws_open_with_headers(rw_ws_manager *mgr,
                            int64_t ws_id,
                            const char *url,
                            const char *protocols_csv,
                            const char *origin,
                            const char *user_agent);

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

/* ---- Native Base64 (btoa/atob), UTF-8 TextEncoder/TextDecoder, ScopedCSS ---- */

/* Encode UTF-8 string containing Latin-1 code points (U+0000..U+00FF) to Base64.
 * Returns 0 on success, -1 on invalid code point (>0xFF) or OOM. */
int rw_webapi_btoa(const char *latin1_utf8, size_t len, char **out_b64, size_t *out_len);

/* Decode ASCII Base64 (ignoring ASCII whitespace, optional padding) to UTF-8
 * encoding of Latin-1 bytes (0x00..0xFF). Returns 0 on success, -1 on invalid input. */
int rw_webapi_atob(const char *b64, size_t len, char **out_utf8, size_t *out_len);

/* Copy/normalize UTF-8 string to raw UTF-8 byte buffer (U+FFFD on invalid bytes). */
int rw_webapi_text_encode(const char *utf8, size_t len, uint8_t **out_bytes, size_t *out_len);

/* Decode UTF-8 byte buffer to valid UTF-8 string.
 * flags: bit 0 = ignoreBOM, bit 1 = fatal (return -1 on invalid sequence). */
int rw_webapi_text_decode(const uint8_t *bytes, size_t len, int flags, char **out_utf8, size_t *out_len);

/* Native ScopedCSS (sr_style.c) parser hook: parse CSS stylesheet and write
 * {"rules":N,"bytes":M} JSON into out_json. */
int rw_webapi_css_parse_stats(const char *css, size_t len, char *out_json, size_t out_cap);

/* Optional native compartment lowerer hook registration. */
extern int32_t rw_lower_compartment_script_c(const uint8_t *src,
                                             size_t src_len,
                                             uint32_t flags,
                                             uint8_t **out_ptr,
                                             size_t *out_len);
extern void rw_lower_free_buf(uint8_t *ptr, size_t len);

/* Native Rust VDOM core & scoped CSS C ABI symbols (js2wasm_runner). */
extern int32_t rw_vdom_tokenize_html_c(const uint8_t *ptr,
                                       size_t len,
                                       uint8_t **out_ptr,
                                       size_t *out_len);
extern int32_t rw_vdom_lz4_compress_c(const uint8_t *ptr,
                                      size_t len,
                                      uint8_t **out_ptr,
                                      size_t *out_len);
extern int32_t rw_vdom_lz4_decompress_c(const uint8_t *ptr,
                                        size_t len,
                                        size_t max_out,
                                        uint8_t **out_ptr,
                                        size_t *out_len);
extern int32_t rw_scoped_css_scope_c(const uint8_t *req_ptr,
                                     size_t req_len,
                                     uint8_t **out_ptr,
                                     size_t *out_len);
extern int32_t rw_scoped_css_eval_media_c(const uint8_t *query_ptr,
                                          size_t query_len,
                                          double width,
                                          double height,
                                          double dpr,
                                          int32_t dark_mode,
                                          int32_t reduced_motion,
                                          int32_t pointer_coarse,
                                          int32_t hover_none);
extern int32_t rw_codec_seal_c(const uint8_t *in_ptr,
                               size_t in_len,
                               uint32_t at,
                               uint32_t a,
                               uint32_t b,
                               uint8_t **out_ptr,
                               size_t *out_len);
extern int32_t rw_codec_open_c(const uint8_t *in_ptr,
                               size_t in_len,
                               uint32_t at,
                               uint32_t a,
                               uint32_t b,
                               uint8_t **out_ptr,
                               size_t *out_len);
extern int32_t rw_brotli_decompress_c(const uint8_t *in_ptr,
                                      size_t in_len,
                                      size_t max_out,
                                      uint8_t **out_ptr,
                                      size_t *out_len);
extern void rw_native_free_buf(uint8_t *ptr, size_t len);

/* Pure-C11 RFC 4122 v4 UUID generator via getrandom() / /dev/urandom.
 * Writes 36 lowercase hex/hyphen chars + NUL into out[37].
 * Returns 0 on success, -1 on error. */
int rw_webapi_random_uuid(char out[37]);

/* Pure-C11 HTML5 entity decoder (decimal, hex, and named entities) to valid UTF-8.
 * Emits U+FFFD for invalid surrogates (0xD800..0xDFFF), zero, or > 0x10FFFF.
 * Caller frees *out with free(). Returns 0 on success, -1 on error/OOM. */
int rw_webapi_html_decode_entities(const char *in,
                                   size_t in_len,
                                   char **out,
                                   size_t *out_len);

/* Pure-C11 STomp WireProtocol v1 frame pack/unpack.
 * Header (12 bytes): magic 0x53 0x57 ('SW'), version 1, flags (bit 2 = LZ4),
 * opcode, reserved (0), seq (u16 LE), raw_len (u32 LE).
 * Uses rw_vdom_lz4_compress_c / rw_vdom_lz4_decompress_c when LZ4 flag is set.
 * Caller frees *out_frame / *out_payload with free().
 * Returns 0 on success, -1 on error. */
#define RW_WIRE_MAGIC_0 0x53
#define RW_WIRE_MAGIC_1 0x57
#define RW_WIRE_VERSION 1
#define RW_WIRE_HEADER_BYTES 12
#define RW_WIRE_FLAG_LZ4 (1u << 2)

int rw_webapi_wire_frame_pack(uint8_t opcode,
                              uint16_t seq,
                              uint8_t flags,
                              const uint8_t *payload,
                              size_t payload_len,
                              int compress,
                              uint8_t **out_frame,
                              size_t *out_len);
int rw_webapi_wire_frame_unpack(const uint8_t *frame,
                                size_t frame_len,
                                uint8_t *out_opcode,
                                uint16_t *out_seq,
                                uint8_t *out_flags,
                                uint8_t **out_payload,
                                size_t *out_payload_len);

/* Pure-C11 RFC 3986 URI codec.
 * component != 0: encodeURIComponent / decodeURIComponent
 * component == 0: encodeURI / decodeURI (preserves ;/?:@&=+$,#)
 * Returns 0 on success, -1 on malformed escape/UTF-8 or OOM. */
int rw_webapi_uri_encode(const char *src,
                         size_t len,
                         int component,
                         char **out_str,
                         size_t *out_len);
int rw_webapi_uri_decode(const char *src,
                         size_t len,
                         int component,
                         char **out_str,
                         size_t *out_len);

/* Pure-C11 WHATWG URL parser/resolver.
 * Returns 0 on success and writes JSON object
 * {href,origin,protocol,username,password,host,hostname,port,pathname,search,hash}
 * into *out_json (caller frees with free()). Returns -1 on invalid URL or OOM. */
int rw_webapi_url_parse(const char *input,
                        size_t input_len,
                        const char *base,
                        size_t base_len,
                        char **out_json,
                        size_t *out_len);

typedef int (*rw_compartment_lower_fn)(const char *src,
                                       size_t src_len,
                                       const char *url,
                                       char **out_js,
                                       size_t *out_len);
void rw_webapi_set_compartment_lowerer(rw_compartment_lower_fn fn);
int rw_webapi_compartment_lower(const char *src,
                                size_t src_len,
                                const char *url,
                                char **out_js,
                                size_t *out_len);

#ifdef __cplusplus
}
#endif

#endif /* RW_WEBAPI_H */
