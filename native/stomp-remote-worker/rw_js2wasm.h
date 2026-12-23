#ifndef STOMP_RW_JS2WASM_H
#define STOMP_RW_JS2WASM_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Rust/OXC staticlib exports from rust/js2wasm (libjs2wasm.a). */
int32_t js2wasm_compile_c(const uint8_t *src,
                          size_t src_len,
                          const uint8_t *url,
                          size_t url_len,
                          uint8_t **out_ptr,
                          size_t *out_len);
void js2wasm_free_buf(uint8_t *ptr, size_t len);

/* Compile UTF-8 JS source to MVP WebAssembly bytes. Caller frees via rw_js2wasm_free(). */
int rw_js2wasm_compile(const char *src,
                       size_t src_len,
                       const char *url,
                       uint8_t **out_wasm,
                       size_t *out_len);

void rw_js2wasm_free(uint8_t *wasm, size_t len);

#ifdef __cplusplus
}
#endif

#endif /* STOMP_RW_JS2WASM_H */
