# rw_gl Wiring Manifest for `rw_js2wasm_backend.cpp`

Owner of `rw_js2wasm_backend.cpp`: Main Worker (`3104811a-71e0-49c4-b92a-65eac0f2182f`).

## 1. Header and Session Lifecycle

1. Include `"rw_gl.h"` near the top of `rw_js2wasm_backend.cpp`.
2. Add `rw_gl_mgr *gl_mgr = nullptr;` to `Js2wasmWorkerSession`.
3. Create it alongside `webapi` / `ws_mgr`:
   `gl_mgr = rw_gl_mgr_create();` (lazy EGL init, zero cost if the page never creates a WebGL context).
4. Destroy it on session teardown (before `rw_render_destroy` / `js2wasm_session_destroy`):
   `if (gl_mgr) { rw_gl_mgr_destroy(gl_mgr); gl_mgr = nullptr; }`
5. Eval `native_dir + "/rw_gl_polyfill.js"` immediately after `rw_polyfills.js` and before `vdomWorker.js` (and include it in `run_cache_prewarm()` if desired).

## 2. Seven Host Bindings in `b_rw_call_args`

All seven follow the existing `split_json_array` / `arg_to_i64` / `arg_to_str` / `parse_json_bytes_array` / `write_json_out` pattern in `b_rw_call_args`:

| Binding name          | JS args                           | C call                                                                                                     | JSON return                                                                          | Notes                                                                                 |
| --------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `__rw_gl_create_ctx`  | `(version, width, height, flags)` | `rw_gl_create_ctx(sess->gl_mgr, (int)v, (int)w, (int)h, (uint32_t)flags)`                                  | `std::to_string(ctx_id)`                                                             | Returns `-1` on failure.                                                              |
| `__rw_gl_resize`      | `(ctxId, width, height)`          | `rw_gl_resize(sess->gl_mgr, (int32_t)id, (int)w, (int)h)`                                                  | `rc == 0 ? "true" : "false"`                                                         | Resizes offscreen FBO attachments.                                                    |
| `__rw_gl_destroy_ctx` | `(ctxId)`                         | `rw_gl_destroy_ctx(sess->gl_mgr, (int32_t)id)`                                                             | `"true"`                                                                             | Frees GL handles and EGLContext.                                                      |
| `__rw_gl_exec_batch`  | `(ctxId, u8Bytes)`                | `parse_json_bytes_array(arg(1), buf); rw_gl_exec_batch(sess->gl_mgr, (int32_t)id, buf.data(), buf.size())` | `rc == 0 ? "true" : "false"`                                                         | Executes RWGL v1 binary command stream.                                               |
| `__rw_gl_query`       | `(ctxId, queryOp, argsJson)`      | `rw_gl_query(sess->gl_mgr, (int32_t)id, (uint32_t)op, (const uint8_t *)s.data(), s.size(), &out, &olen)`   | `out` (then `free(out)`), or `"null"` on error                                       | Synchronous GL queries.                                                               |
| `__rw_gl_present`     | `(ctxId, nodeId)`                 | `rw_gl_present_to_render(sess->gl_mgr, (int32_t)id, sess->render.load(), (uint64_t)nodeId)`                | `rc == 0 ? "true" : "false"`                                                         | **MUST set `sess->render_dirty.store(true); sess->cv.notify_one();` when `rc == 0`.** |
| `__rw_gl_readback`    | `(ctxId)`                         | `rw_gl_readback(sess->gl_mgr, (int32_t)id, &rgba, &w, &h)`                                                 | `{"width":w,"height":h,"data":"<base64>"}` (then `free(rgba)`), or `"null"` on error | Used by `transferToImageBitmap()` / `toDataURL()`.                                    |

## 3. Dependency Note

- `rw_gl.c` declares `rw_render_set_canvas_pixels` as `__attribute__((weak))`. Because `rw_render.o` already defines `rw_render_set_canvas_pixels` strongly in `native/stomp-remote-worker/rw_render.c`, linking `stomp-remote-worker` resolves it automatically.
- `Makefile` already compiles and links `rw_gl.o` and `$(GL_LIBS)` into both `stomp-remote-worker` and `stomp-remote-worker-v8`.
