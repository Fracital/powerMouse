#include "rw_js2wasm.h"

#include <string.h>

int rw_js2wasm_compile(const char *src,
                       size_t src_len,
                       const char *url,
                       uint8_t **out_wasm,
                       size_t *out_len) {
	if (!src || !out_wasm || !out_len) return -1;
	*out_wasm = NULL;
	*out_len = 0;
	const char *u = url ? url : "inline.js";
	return (int)js2wasm_compile_c((const uint8_t *)src,
	                              src_len,
	                              (const uint8_t *)u,
	                              strlen(u),
	                              out_wasm,
	                              out_len);
}

void rw_js2wasm_free(uint8_t *wasm, size_t len) {
	if (!wasm || len == 0) return;
	js2wasm_free_buf(wasm, len);
}
