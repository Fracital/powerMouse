# Integrating `@sysce/js2wasm`

This guide shows how to integrate `js2wasm` into C/C++, Rust, and shell workflows. Every code example below has been compiled and executed against the repository on 2026-12-22, and every output block is verbatim.

## Your first program (CLI)

Install the package from npm (stable `0.6.9` or `nightly`), or build the standalone binary from source with Cargo:

```sh
# From npm (stable or nightly)
# npm install -g @sysce/js2wasm@0.6.9
# npm install -g @sysce/js2wasm@nightly

# Or build directly from this repository (offline)
cargo build --manifest-path rust/js2wasm_cli/Cargo.toml --offline --release
```

Create `hello.js`:

```js
const who = 'world';
console.log('hello, ' + who + '!');
```

Run it with `js2wasm`:

```sh
js2wasm run hello.js
```

Expected output:

```text
hello, world!
```

You can also evaluate a one-liner and print its final expression value with `-p`:

```sh
js2wasm -p "6 * 7"
```

Output:

```text
42
```

## Recipe 1: Embed in C or C++

`rust/js2wasm_runner` builds a static library (`libjs2wasm_runner.a`) exporting a flat C ABI.

Build the static library first:

```sh
cargo build --manifest-path rust/js2wasm_runner/Cargo.toml --offline --release
```

The persistent session lifecycle uses six core calls:

1. `js2wasm_session_create(send_cb, log_cb, user_data)` allocates a `Js2wasmSession` with shared linear memory, a `funcref` table, and a `CoroScheduler`.
2. `js2wasm_session_set_bindings(sess, &bindings)` installs the `Js2wasmHostBindings` table (17 `__rw_*` callbacks + 8 `env::vdom_*` callbacks + `free_buf`).
3. `js2wasm_session_set_call_handler(sess, handler)` (optional) installs an N-argument fallback dispatcher for custom host function names outside the 17 built-in `__rw_*` slots.
4. `js2wasm_session_eval(sess, src, src_len, url, url_len)` compiles and runs JS inside the shared session. Returns `0` on success, `> 0` on uncaught JS error or trap (including `99` for `TRAP_TERMINATED`), `-1` on invalid input, or `-2` on compile/JIT error.
5. `js2wasm_session_call_global(sess, name, name_len, args_json, args_len, &out_json, &out_len)` invokes a JS closure stored on `globalThis` and returns its JSON-encoded result (free with `js2wasm_session_free`). A top-level JSON array such as `"[a,b,c]"` is unpacked as an argument list (`argc = 3`, up to 6 arguments via `__vdom_invoke_val_n`), not as a single array value. Never pass a binary frame payload through `call_global` as a bare top-level array; wrap it in an object such as `{"payload":[...]}`.
6. `js2wasm_session_terminate(sess)` sets `TRAP_TERMINATED` atomically from another thread to abort an infinite loop; `js2wasm_session_destroy(sess)` frees all JIT memory and session state.

### Complete C program (`embed_c.c`)

This program creates a session, registers a `rw_log` callback, overrides `__rw_now_ms`, registers a custom host function `host_add2(a, b)`, evaluates JS that calls both, and then calls the JS function `globalThis.greet("world")` back from C:

```c
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct Js2wasmSession Js2wasmSession;
typedef void (*js2wasm_session_send_cb)(void *user_data, const uint8_t *ptr, size_t len);
typedef void (*js2wasm_session_log_cb)(void *user_data, int32_t level, const uint8_t *ptr, size_t len);
typedef int32_t (*js2wasm_rw_call_fn)(void *user_data,
                                      const uint8_t *arg0_json, size_t arg0_len,
                                      const uint8_t *arg1_json, size_t arg1_len,
                                      uint8_t **out_json, size_t *out_len);
typedef void (*js2wasm_free_buf_fn)(uint8_t *ptr, size_t len);
typedef int32_t (*js2wasm_rw_call_args_fn)(void *user_data,
                                           const uint8_t *name_ptr, size_t name_len,
                                           const uint8_t *args_json, size_t args_len,
                                           uint8_t **out_json, size_t *out_len);

/* Must match rust/js2wasm_runner/src/runtime.rs Js2wasmHostBindings field for field. */
typedef struct Js2wasmHostBindings {
    void *user_data;
    js2wasm_free_buf_fn free_buf;
    js2wasm_session_log_cb rw_log;
    js2wasm_session_send_cb rw_send_binary;
    js2wasm_rw_call_fn rw_fetch_async;
    js2wasm_rw_call_fn rw_set_timer;
    js2wasm_rw_call_fn rw_clear_timer;
    js2wasm_rw_call_fn rw_now_ms;
    js2wasm_rw_call_fn rw_read_file;
    js2wasm_rw_call_fn rw_random_bytes;
    js2wasm_rw_call_fn rw_cookie_get;
    js2wasm_rw_call_fn rw_cookie_set;
    js2wasm_rw_call_fn rw_storage_get;
    js2wasm_rw_call_fn rw_storage_set;
    js2wasm_rw_call_fn rw_storage_remove;
    js2wasm_rw_call_fn rw_storage_clear;
    js2wasm_rw_call_fn rw_crypto_digest;
    js2wasm_rw_call_fn rw_crypto_hmac;
    js2wasm_rw_call_fn rw_zlib;
    void *vdom_get_by_id;
    void *vdom_create_el;
    void *vdom_append_child;
    void *vdom_set_text;
    void *vdom_get_text;
    void *vdom_set_attr;
    void *vdom_get_attr;
    void *vdom_add_listener;
} Js2wasmHostBindings;

extern Js2wasmSession *js2wasm_session_create(js2wasm_session_send_cb send_cb,
                                              js2wasm_session_log_cb log_cb,
                                              void *user_data);
extern int32_t js2wasm_session_set_bindings(Js2wasmSession *sess, const Js2wasmHostBindings *bindings);
extern int32_t js2wasm_session_set_call_handler(Js2wasmSession *sess, js2wasm_rw_call_args_fn handler);
extern int32_t js2wasm_session_eval(Js2wasmSession *sess,
                                    const uint8_t *src, size_t src_len,
                                    const uint8_t *url, size_t url_len);
extern int32_t js2wasm_session_call_global(Js2wasmSession *sess,
                                           const uint8_t *name, size_t name_len,
                                           const uint8_t *args_json, size_t args_len,
                                           uint8_t **out_json, size_t *out_len);
extern void js2wasm_session_terminate(Js2wasmSession *sess);
extern void js2wasm_session_destroy(Js2wasmSession *sess);
extern void js2wasm_session_free(uint8_t *ptr, size_t len);

static void on_log(void *ud, int32_t level, const uint8_t *ptr, size_t len) {
    (void)ud;
    printf("[js lvl=%d] %.*s\n", level, (int)len, (const char *)ptr);
}

static void host_free(uint8_t *ptr, size_t len) {
    (void)len;
    free(ptr);
}

static int32_t on_now_ms(void *ud,
                         const uint8_t *a0, size_t a0_len,
                         const uint8_t *a1, size_t a1_len,
                         uint8_t **out_json, size_t *out_len) {
    (void)ud; (void)a0; (void)a0_len; (void)a1; (void)a1_len;
    const char *ts = "1734900000000";
    size_t n = strlen(ts);
    uint8_t *buf = (uint8_t *)malloc(n);
    memcpy(buf, ts, n);
    *out_json = buf;
    *out_len = n;
    return 0;
}

static int32_t on_custom_call(void *ud,
                              const uint8_t *name, size_t name_len,
                              const uint8_t *args_json, size_t args_len,
                              uint8_t **out_json, size_t *out_len) {
    (void)ud;
    if (name_len == 9 && memcmp(name, "host_add2", 9) == 0) {
        long a = 0, b = 0;
        char tmp[128];
        size_t copy_len = args_len < sizeof(tmp) - 1 ? args_len : sizeof(tmp) - 1;
        memcpy(tmp, args_json, copy_len);
        tmp[copy_len] = '\0';
        sscanf(tmp, "[%ld,%ld]", &a, &b);
        char res[64];
        int n = snprintf(res, sizeof(res), "%ld", a + b);
        uint8_t *buf = (uint8_t *)malloc((size_t)n);
        memcpy(buf, res, (size_t)n);
        *out_json = buf;
        *out_len = (size_t)n;
        return 0;
    }
    return -1;
}

int main(void) {
    Js2wasmSession *sess = js2wasm_session_create(NULL, on_log, NULL);
    Js2wasmHostBindings bindings;
    memset(&bindings, 0, sizeof(bindings));
    bindings.free_buf = host_free;
    bindings.rw_log = on_log;
    bindings.rw_now_ms = on_now_ms;
    js2wasm_session_set_bindings(sess, &bindings);
    js2wasm_session_set_call_handler(sess, on_custom_call);

    const char *src =
        "const now = __rw_now_ms();\n"
        "const sum = host_add2(19, 23);\n"
        "console.log('now=' + now + ' sum=' + sum);\n"
        "globalThis.greet = function(who) { return 'hello, ' + who + '!'; };\n";
    int32_t rc = js2wasm_session_eval(sess, (const uint8_t *)src, strlen(src),
                                      (const uint8_t *)"embed.js", 8);
    printf("eval rc=%d\n", rc);

    uint8_t *out = NULL;
    size_t out_len = 0;
    const char *arg = "\"world\"";
    rc = js2wasm_session_call_global(sess, (const uint8_t *)"greet", 5,
                                     (const uint8_t *)arg, strlen(arg),
                                     &out, &out_len);
    printf("call_global rc=%d result=%.*s\n", rc, (int)out_len, (const char *)out);
    js2wasm_session_free(out, out_len);

    js2wasm_session_destroy(sess);
    return 0;
}
```

Compile and run:

```sh
cc -O2 embed_c.c rust/js2wasm_runner/target/debug/libjs2wasm_runner.a -lpthread -ldl -lm -o embed_c
./embed_c
```

Real output:

```text
[js lvl=0] now=1734900000000 sum=42
eval rc=0
call_global rc=0 result="hello, world!"
```

## Recipe 2: Embed in Rust

Add `js2wasm_runner` as a path dependency in your `Cargo.toml`:

```toml
[dependencies]
js2wasm_runner = { path = "rust/js2wasm_runner" }
```

For one-shot scripts, use `js2wasm_runner::run_js(source, script_url)`. The repository ships a runnable example binary at `rust/js2wasm_runner/src/bin/js2wasm_smoke.rs`:

```rust
use js2wasm_runner::run_js;

fn main() {
	let script = r#"
		function encodePacket(base) {
			const arr = [0x53, 0x54, 0x4d, 0x50];
			arr.push(base + 1);
			arr.push(base + 2);
			return arr;
		}
		const pkt = encodePacket(40);
		console.log("smoke: packet ready, len=" + pkt.length);
		__rw_log(1, "smoke: sending binary frame");
		const n = __rw_send_binary(pkt);
		console.log("smoke: sink accepted " + n + " bytes");
		throw new RangeError("smoke-intentional-throw");
	"#;

	let res = run_js(script, "smoke_e2e.js").expect("compile + JIT execution failed");
	println!("wasm_bytes: {} (header={:02x?})", res.compiled.wasm_binary.len(), &res.compiled.wasm_binary[0..8]);
	println!("exit_code: {}", res.exit_code);
	println!("logs ({}):", res.logs.len());
	for (i, line) in res.logs.iter().enumerate() {
		println!("  [{i}] {line}");
	}
	println!("binary_frames ({}):", res.binary_frames.len());
	for (i, frame) in res.binary_frames.iter().enumerate() {
		println!("  [{i}] {:02x?}", frame);
	}
	if let Some(err) = &res.error {
		println!("error: {}: {} (loc_idx={})", err.name, err.message, err.loc_idx);
	}
}
```

Run it:

```sh
cargo run --manifest-path rust/js2wasm_runner/Cargo.toml --offline --release --bin js2wasm_smoke
```

Real output:

```text
wasm_bytes: 5160 (header=[00, 61, 73, 6d, 01, 00, 00, 00])
exit_code: 1
logs (3):
  [0] smoke: packet ready, len=6
  [1] [lvl=1] smoke: sending binary frame
  [2] smoke: sink accepted 6 bytes
binary_frames (1):
  [0] [53, 54, 4d, 50, 29, 2a]
error: RangeError: smoke-intentional-throw (loc_idx=7)
```

For multi-script state, custom bindings, and thread-safe termination, use `Js2wasmSession::new`, `sess.set_bindings(...)`, `sess.eval(...)`, `sess.call_global(...)`, and `sess.terminate_handle()`.

## Recipe 3: Use the CLI and REPL as a script runner

`js2wasm` accepts Node-style flags (`--experimental-*`, `--no-warnings`, `--trace-*`, `--inspect*`, `--max-old-space-size` are tolerated and ignored so existing scripts work):

```sh
js2wasm                  # Start interactive REPL (> / ... prompts, dot-commands, history)
js2wasm run script.js    # Execute a JavaScript file
js2wasm script.js        # Shorthand when script.js exists on disk
js2wasm eval "code"      # Evaluate JavaScript
js2wasm -e "code"        # Alias for eval
js2wasm -p "1 + 2"       # Evaluate and print result
js2wasm --version        # Print version (e.g. v20.0.0-js2wasm-0.1.0)
```

## Host functions walkthrough

There are two ways to expose a C function to JavaScript inside `Js2wasmSession`:

1. **Built-in `__rw_*` slot**: assign one of the 17 slots in `Js2wasmHostBindings` (such as `rw_now_ms`, `rw_read_file`, or `rw_crypto_digest`). The callback receives `(user_data, arg0_json, arg0_len, arg1_json, arg1_len, &out_json, &out_len)` and returns `0` on success.
2. **Custom named function**: register an `RwCallArgsFn` via `js2wasm_session_set_call_handler(sess, on_custom_call)`. Whenever JS calls any unbound global function like `host_add2(19, 23)`, the runtime encodes the arguments as a JSON array (`"[19,23]"`), invokes `on_custom_call`, decodes `*out_json` back into a NaN-boxed JS value (number, string, boolean, or `null`), and frees `*out_json` by calling `bindings.free_buf`.

In both cases, always set `bindings.free_buf` when your host callback allocates `*out_json` with `malloc`. If `bindings.free_buf` is `NULL`, the runtime cannot free the buffer you return. Look at `on_now_ms` and `on_custom_call` in Recipe 1 above for the exact memory ownership pattern.

## Async and host round-trips

`Js2wasmSession` owns the linear memory, host bindings, global table, and `CoroScheduler` in a single handle (`pub type CoroSession = Js2wasmSession;`). To suspend a JS script while waiting for an asynchronous host reply without blocking the worker thread, use the same `Js2wasmSession *` created by `js2wasm_session_create`:

1. Create the session with `js2wasm_session_create(send_fn, log_fn, user_data)`.
2. Install host callbacks with `js2wasm_session_set_bindings(sess, &bindings)`.
3. Spawn coroutines with `js2wasm_session_spawn_coro(sess, src, src_len, url, url_len)`.
4. Drive ready coroutines in your tick loop with `js2wasm_session_step_coros(sess)`.
5. Drain pending host calls with `js2wasm_session_drain_outbound_calls(sess, out_buf, out_cap, &out_len)`. If the buffer is too small, it returns `-2`, writes the required byte count into `*out_len`, and re-queues the pending calls at the front so you can resize and retry without dropping anything.
6. Deliver answers from any thread with `js2wasm_session_answer_host_call(sess, call_id, reply_ptr, reply_len)`, then signal your worker so the next `js2wasm_session_step_coros` resumes the parked coroutine.
7. On shutdown, call `js2wasm_session_terminate(sess)`, call `js2wasm_session_kill_coro(sess, h)` for each active coroutine, join your worker thread, and then call `js2wasm_session_destroy(sess)`.

### Complete C coroutine program (`coro_unified.c`)

```c
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct Js2wasmSession Js2wasmSession;
typedef void (*js2wasm_session_send_cb)(void *user_data, const uint8_t *ptr, size_t len);
typedef void (*js2wasm_session_log_cb)(void *user_data, int32_t level, const uint8_t *ptr, size_t len);

/* See Recipe 1 for the full 27-field Js2wasmHostBindings layout. */
typedef struct Js2wasmHostBindings {
    void *user_data;
    void *free_buf;
    js2wasm_session_log_cb rw_log;
    js2wasm_session_send_cb rw_send_binary;
    void *rw_slots[15];
    void *vdom_slots[8];
} Js2wasmHostBindings;

extern Js2wasmSession *js2wasm_session_create(js2wasm_session_send_cb send_cb,
                                              js2wasm_session_log_cb log_cb,
                                              void *user_data);
extern int32_t js2wasm_session_set_bindings(Js2wasmSession *sess, const Js2wasmHostBindings *bindings);
extern uint64_t js2wasm_session_spawn_coro(Js2wasmSession *sess,
                                           const uint8_t *src_ptr, size_t src_len,
                                           const uint8_t *url_ptr, size_t url_len);
extern int32_t js2wasm_session_step_coros(Js2wasmSession *sess);
extern int32_t js2wasm_session_drain_outbound_calls(Js2wasmSession *sess,
                                                    uint8_t *out_buf, size_t out_cap,
                                                    size_t *out_len);
extern int32_t js2wasm_session_answer_host_call(Js2wasmSession *sess,
                                                uint64_t call_id,
                                                const uint8_t *payload_json, size_t payload_len);
extern int32_t js2wasm_session_poll_coro(Js2wasmSession *sess,
                                         uint64_t handle,
                                         int32_t *out_status,
                                         char **out_value_json);
extern int32_t js2wasm_session_kill_coro(Js2wasmSession *sess, uint64_t handle);
extern void js2wasm_session_terminate(Js2wasmSession *sess);
extern void js2wasm_session_destroy(Js2wasmSession *sess);
extern void js2wasm_coro_free_cstr(char *ptr);

static void on_log(void *ud, int32_t level, const uint8_t *ptr, size_t len) {
    (void)ud;
    printf("[js lvl=%d] %.*s\n", level, (int)len, (const char *)ptr);
}

int main(void) {
    Js2wasmSession *sess = js2wasm_session_create(NULL, on_log, NULL);
    Js2wasmHostBindings bindings;
    memset(&bindings, 0, sizeof(bindings));
    bindings.rw_log = on_log;
    js2wasm_session_set_bindings(sess, &bindings);

    const char *src =
        "let x = 20;\n"
        "const ans = __rw_coro_await_host('permission.ask', 'notifications');\n"
        "console.log('resumed with ans=' + ans + ', total=' + (x + 22));\n";
    uint64_t h = js2wasm_session_spawn_coro(sess, (const uint8_t *)src, strlen(src),
                                            (const uint8_t *)"waiter.js", 9);

    /* Step 1: coroutine runs until __rw_coro_await_host and suspends. */
    int32_t steps = js2wasm_session_step_coros(sess);
    int32_t status = -1;
    js2wasm_session_poll_coro(sess, h, &status, NULL);
    printf("after step 1: steps=%d status=%d (2=Suspended)\n", steps, status);

    /* Drain outbound calls; handle -2 (buffer too small) by resizing and retrying. */
    size_t cap = 16;
    size_t out_len = 0;
    uint8_t *buf = (uint8_t *)malloc(cap);
    int32_t drc = js2wasm_session_drain_outbound_calls(sess, buf, cap, &out_len);
    if (drc == -2) {
        printf("drain returned -2 (need %zu bytes), resizing and retrying\n", out_len);
        buf = (uint8_t *)realloc(buf, out_len);
        cap = out_len;
        drc = js2wasm_session_drain_outbound_calls(sess, buf, cap, &out_len);
    }
    printf("outbound calls (rc=%d): %.*s\n", drc, (int)out_len, (const char *)buf);
    free(buf);

    /* Answer call_id=1 (thread-safe: may be called from any thread), then step again. */
    const char *reply = "\"granted\"";
    js2wasm_session_answer_host_call(sess, 1, (const uint8_t *)reply, strlen(reply));
    steps = js2wasm_session_step_coros(sess);

    char *val_json = NULL;
    js2wasm_session_poll_coro(sess, h, &status, &val_json);
    printf("after step 2: steps=%d status=%d (3=Done) value=%s\n",
           steps, status, val_json ? val_json : "null");
    if (val_json) js2wasm_coro_free_cstr(val_json);

    /* Shutdown order: terminate session, kill any active coros, then destroy session. */
    js2wasm_session_terminate(sess);
    js2wasm_session_kill_coro(sess, h);
    js2wasm_session_destroy(sess);
    return 0;
}
```

Compile and run:

```sh
cc -O2 coro_unified.c rust/js2wasm_runner/target/debug/libjs2wasm_runner.a -lpthread -ldl -lm -o coro_unified
./coro_unified
```

Real output:

```text
after step 1: steps=1 status=2 (2=Suspended)
drain returned -2 (need 78 bytes), resizing and retrying
outbound calls (rc=0): [{"call_id":1,"coro_id":1,"kind":"permission.ask","arg_json":"notifications"}]
[js lvl=0] resumed with ans=granted, total=42
after step 2: steps=1 status=3 (3=Done) value={"logs":["resumed with ans=granted, total=42"]}
```

`CoroStatus` values returned by `js2wasm_session_poll_coro`: `0 = Ready`, `1 = Running`, `2 = Suspended`, `3 = Done`, `4 = Error`, `5 = Killed`. Notice that `let x = 20;` stayed live on the coroutine's native x86_64 stack across the host round-trip.

## Troubleshooting

### `JsToWasm: unsupported statement node at offset N` (or `unsupported expression node at offset N`)

- **Cause**: OXC parsed valid JavaScript, but `rust/js2wasm/src/compiler.rs` does not yet emit WASM for that specific AST node (for example `with ({}) {}`, which prints `Uncaught SyntaxError: JsToWasm: unsupported statement node at offset 0`).
- **Fix**: Inspect byte offset `N` in your source string and rewrite the construct using supported JS syntax (standard `function`, arrow functions, `let`/`const`/`var`, `if`/`else`, `for`/`while`, `try`/`catch`, `switch`, objects, arrays).

### `TerminationError: execution terminated` / `TRAP_TERMINATED` (`99`)

- **Cause**: Another thread called `js2wasm_session_terminate(sess)` or `js2wasm_session_kill_coro(sess, handle)`, which wrote `TRAP_TERMINATED` (`99`) into `vmctx.trapped`. The JIT's loop-header trap check exited execution cleanly.
- **Fix**: This is expected when enforcing a watchdog timeout or shutting down a worker. If it triggers unexpectedly, check that your host is not reusing a terminated session without clearing its trap state (each new `eval()` clears `vmctx.trapped` before compiling, so do not call `terminate()` after starting the next `eval()`).

### `js2wasm_session_call_global` array arguments and `__vdom_invoke_val_n` arity

- **Cause**: `Js2wasmSession::call_global` uses the multi-argument WASM export `__vdom_invoke_val_n(closure_ptr: i32, argc: i32, a0..a5: i64) -> i64` (up to `MAX_CLOSURE_ARGS = 6` arguments), with the 2-argument `__vdom_invoke_val(i32, i64) -> i64` ABI kept intact as a fallback. A top-level JSON array such as `"[a,b,c]"` passed to `call_global` is unpacked as an argument list (`argc = 3`), not as a single array value, and `decode_json_to_val` does not allocate a `TAG_HI_ARR` for a nested JSON array.
- **Fix**: Pass multiple scalar arguments as a top-level JSON array (`"[19,23]"` -> `fn(19, 23)`). Never pass a binary frame payload through `call_global` as a bare top-level array; wrap it as an object (for example `{"payload":[...]}`) or pass it as a JSON/base64 string.

### `no loaded module exports __vdom_invoke_val`

- **Cause**: `js2wasm_session_call_global` was called before any script had been compiled and evaluated in the session.
- **Fix**: Run `js2wasm_session_eval` at least once to define the global function before calling `js2wasm_session_call_global`.

### `global '<name>' is not defined` or `global '<name>' is not a function`

- **Cause**: The script declared a local `const fn = ...` or `let fn = ...` instead of attaching it to `globalThis` (or `window`), or the stored value does not have `TAG_HI_CLOSURE` (`0xfff8_0007`).
- **Fix**: Assign `globalThis.myFn = function(arg) { ... };` in the evaluated script.

### `out of bounds memory access` (trap code `2`) or `invalid indirect call target` (trap code `3`)

- **Cause**: A host binding wrote past linear memory bounds, or a stale closure index was invoked after destroying its `JITModule`.
- **Fix**: Never invoke a closure from a destroyed session, and keep host writes to linear memory inside `max_len` (as `host_vdom_get_text` and `host_vdom_get_attr` do).
