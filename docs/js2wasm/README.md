# @sysce/js2wasm

<div align="center">
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/v/@sysce/js2wasm.svg?maxAge=3600&label=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/v/@sysce/js2wasm/nightly.svg?maxAge=3600&label=npm%20nightly" alt="npm nightly version" /></a>
  <a href="https://github.com/Fracital/powerMouse/issues"><img src="https://img.shields.io/github/issues/Fracital/powerMouse?style=flat&color=orange" alt="GitHub issues" /></a>
  <a href="https://github.com/Fracital/powerMouse/stargazers"><img src="https://img.shields.io/github/stars/Fracital/powerMouse?style=flat&color=orange" alt="GitHub stars" /></a>
</div>

`js2wasm` is a standalone JavaScript engine written in Rust. It parses JavaScript with OXC (`oxc 0.158.0`), compiles it ahead of time to an MVP WebAssembly binary, and lowers that WebAssembly directly to native machine code with Cranelift JIT (`cranelift-jit 0.138.1`). It has zero V8 and zero `libnode` dependencies.

This manual explains how every layer of the engine works from scratch. If you want to embed the engine or run scripts right away, jump to:

- [Integration guide](./INTEGRATION.md): complete C, Rust, and CLI recipes, custom host functions, async coroutine round-trips, and troubleshooting.
- [Examples gallery](./EXAMPLES.md): runnable JavaScript snippets with line-by-line explanations and real outputs.
- [Node.js compatibility matrix](./NODE-COMPATIBILITY.md): per-module status of the `node:*` APIs in `js2wasm_cli`.
- [FAQ](./FAQ.md): why not V8, performance numbers, memory usage, ESM, regex, running tests, and contributing.

## What problem this solves

Embedding V8 or `libnode` in a native host (like a C/C++ worker daemon, a proxy runtime, or a lightweight CLI) pulls in hundreds of megabytes of C++ code, complex GN/Ninja builds, and an isolate model that stalls a worker thread whenever JavaScript waits on an asynchronous host round-trip. `js2wasm` compiles JavaScript straight to a minimal MVP WebAssembly module and runs it on a small Cranelift JIT with stackful green-thread coroutines, a flat C ABI, and an explicit host binding table. You get fast native execution, deterministic termination of infinite loops, and a small static library (`libjs2wasm_runner.a`) or standalone binary (`js2wasm`) that builds offline with Cargo.

## When not to use it

Do not use `js2wasm` when you need:

- Full ECMAScript specification compliance (arbitrary `eval()`, dynamic `new Function()`, full `Proxy`/`Reflect` traps, ES modules graph evaluation, or every `String.prototype` / `Array.prototype` method).
- Browser Web APIs out of the box without supplying host bindings (the engine provides `env::vdom_*` hooks, not a full browser layout engine).
- Long-running, peak-throughput server workloads where a multi-tier optimizing JIT like V8 TurboFan or SpiderMonkey IonMonkey pays off its startup and memory cost.
- Native TLS (`node:https`, `node:tls`) or RSA/EC keypair generation (`crypto.generateKeyPairSync`) inside `js2wasm_cli`, which are not compiled into the offline build.

## End-to-end architecture

Every script passes through five stages from source text to host side effects:

```mermaid
flowchart LR
  src["1. JS source text"] --> oxc["2. OXC parser\n(AST)"]
  oxc --> wasm["3. js2wasm compiler\n(MVP WASM binary)"]
  wasm --> jit["4. Cranelift JIT\n(native machine code)"]
  jit --> mem["5. Linear memory\n+ 64-bit NaN-boxed values"]
  mem <--> host["6. Host bindings\n(__rw_*, env::vdom_*, coroutines)"]
```

The workspace splits these stages across three standalone Rust crates:

| Crate            | Path                  | Role                                                                                                                                                                                                                |
| ---------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `js2wasm`        | `rust/js2wasm`        | OXC parser to MVP WebAssembly binary compiler (`compile_js_to_wasm`) and AST scope-lifter (`lift_scopes_for_suspend`).                                                                                              |
| `js2wasm_runner` | `rust/js2wasm_runner` | MVP WASM binary parser (`wasm.rs`), Cranelift JIT lowerer (`jit.rs`), linear memory and host binding runtime (`runtime.rs`), persistent session and C ABI (`lib.rs`), and stackful coroutine scheduler (`coro.rs`). |
| `js2wasm_cli`    | `rust/js2wasm_cli`    | Node-compatible interactive REPL, script runner (`js2wasm`), and Rust implementations of 34 `node:*` core modules (`src/node/`).                                                                                    |

### Stage 1 and 2: Source text to OXC AST

`compile_js_to_wasm(source, script_url)` in `rust/js2wasm/src/compiler.rs` parses the UTF-8 JavaScript string using `oxc::parser::Parser` (`oxc 0.158.0`) in script mode. If OXC reports a syntax error, compilation stops and returns the diagnostic string. Alongside bytecode emission, the compiler builds a `LineIndex` and records `DebugFunctionInfo` (including verbatim function source slices for `fn.toString()`) and `DebugLocation` entries for stack traces.

### Stage 3: OXC AST to MVP WebAssembly

The compiler walks the OXC AST and writes a standard WebAssembly 1.0 (MVP) binary starting with `\0asm\x01\0\0\0`. Every module contains:

- **Imports (`env.*`)**: 13 fixed host imports (`vdom_get_by_id` through `log`).
- **Runtime helpers emitted inside WASM**: memory allocator (`__alloc`), string builder, closure call dispatcher, object/array helpers, and shadow stack bookkeeping.
- **Compiled JS functions**: placed in a `funcref` table so closures can invoke any JS function indirectly via `call_indirect`.
- **Exports**: `memory`, `__vdom_main`, `__vdom_invoke`, `__vdom_invoke_val`, `__vdom_invoke_val_n`, `__vdom_get_heap_top`, `__vdom_set_heap_top`, and `__vdom_alloc_str`.
- **Data segments**: segment 0 initializes the 20-byte memory header at offset `0`; segment 1 lays out interned static strings starting at `STATIC_DATA_START` (`1024`, or the current heap top when linking a subsequent script into an existing `Js2wasmSession`).

**Why MVP WebAssembly?**

Targeting WebAssembly 1.0 MVP (only `i32`, `i64`, `f32`, `f64`, structured control flow, one linear memory, and one `funcref` table) avoids GC reference types, SIMD, exception handling, and multi-memory proposals. That keeps the binary parser (`rust/js2wasm_runner/src/wasm.rs`, 410 lines) and the Cranelift lowerer (`rust/js2wasm_runner/src/jit.rs`) small, auditable, and easy to validate. The same `js2wasm` compiler also builds as a `wasm32-unknown-unknown` `cdylib` (`js2wasm.wasm`) so browsers can compile scripts without shipping a second compiler.

### Stage 4: MVP WebAssembly to Cranelift JIT native code

`rust/js2wasm_runner/src/wasm.rs` decodes the MVP WASM sections into a `WasmModule`. `compile_into_jit` in `rust/js2wasm_runner/src/jit.rs` lowers each WASM function into Cranelift IR using `cranelift-jit 0.138.1`, prepending a hidden argument 0 (`vmctx: *mut VmContext`) to every function signature.

Two safety checks are lowered inline into the generated machine code:

- Every WASM `memory.load` / `memory.store` bounds-checks against `vmctx.mem_len` and calls `rt_trap(vmctx, 2)` on out-of-bounds access.
- Every WASM `loop` header and every function call checks `vmctx.trapped` (an `AtomicI32`) so `js2wasm_session_terminate` or `js2wasm_session_kill_coro` aborts infinite loops (`while (true) {}`) promptly.

**Why Cranelift instead of LLVM?**

Cranelift (`cranelift-jit 0.138.1`) compiles small WASM modules to x86_64 or aarch64 machine code in milliseconds with no LLVM C++ toolchain, no multi-gigabyte build directory, and a pure-Rust offline Cargo dependency graph. For short-lived scripts, REPL lines, and per-request worker scripts, fast compile time matters more than LLVM's late-stage loop vectorization.

### Stage 5: Linear memory and 64-bit NaN-boxed values

Every JavaScript value in `js2wasm` fits in a single 64-bit integer (`i64` in WASM, `int64_t` in C). IEEE 754 double-precision floats (`f64`) are stored directly as their raw 64-bit bit patterns. All other JavaScript types are packed into the quiet-NaN bit space (`0xfff8_0001_xxxx_xxxx` through `0xfff8_0009_xxxx_xxxx`): the upper 32 bits (`hi`) hold the type tag, and the lower 32 bits (`lo`) hold either an immediate payload or a 32-bit byte offset into WASM linear memory.

| Type               | Upper 32 bits (`hi`)                               | Lower 32 bits (`lo`)                            | Constant in `compiler.rs` / `runtime.rs` |
| ------------------ | -------------------------------------------------- | ----------------------------------------------- | ---------------------------------------- |
| Number (`f64`)     | Any bit pattern not in `0xfff8_0001..=0xfff8_0009` | IEEE 754 `f64` low bits                         | Raw `f64::to_bits(n)`                    |
| `undefined`        | `0xfff8_0001`                                      | `0`                                             | `TAG_HI_UNDEF` (`VAL_UNDEF`)             |
| `null`             | `0xfff8_0002`                                      | `0`                                             | `TAG_HI_NULL` (`VAL_NULL`)               |
| Boolean            | `0xfff8_0003`                                      | `0` (`false`) or `1` (`true`)                   | `TAG_HI_BOOL` (`VAL_FALSE`, `VAL_TRUE`)  |
| String             | `0xfff8_0004`                                      | Linear memory byte offset of `HEAP_TAG_STR`     | `TAG_HI_STR`                             |
| Object             | `0xfff8_0005`                                      | Linear memory byte offset of `HEAP_TAG_OBJ`     | `TAG_HI_OBJ`                             |
| Array              | `0xfff8_0006`                                      | Linear memory byte offset of `HEAP_TAG_ARR`     | `TAG_HI_ARR`                             |
| Closure / Function | `0xfff8_0007`                                      | Linear memory byte offset of `HEAP_TAG_CLOSURE` | `TAG_HI_CLOSURE`                         |
| DOM node handle    | `0xfff8_0008`                                      | Host-assigned `i32` node ID (`0` = `document`)  | `TAG_HI_DOM` (`VAL_DOM_DOC`)             |
| BigInt             | `0xfff8_0009`                                      | Linear memory byte offset of `HEAP_TAG_BIGINT`  | `TAG_HI_BIGINT`                          |

#### How strings are stored

Every heap object starts with a 4-byte `i32` tag at offset `0`:

| Heap tag           | Value | Kind                                                         |
| ------------------ | ----- | ------------------------------------------------------------ |
| `HEAP_TAG_STR`     | `1`   | UTF-8 string                                                 |
| `HEAP_TAG_ENV`     | `2`   | Captured lexical scope environment                           |
| `HEAP_TAG_CLOSURE` | `3`   | Function table index + captured env pointer                  |
| `HEAP_TAG_OBJ`     | `4`   | Key-value JS object                                          |
| `HEAP_TAG_ARR`     | `5`   | Resizable JS array (`len` at `+4`, `items` pointer at `+12`) |
| `HEAP_TAG_BIGINT`  | `6`   | 64-bit signed integer payload                                |

A string at linear memory address `addr` has the layout:

- `addr + 0` (`u32`): `HEAP_TAG_STR` (`1`)
- `addr + 4` (`u32`): UTF-8 byte length `len`
- `addr + 8 .. addr + 8 + len`: raw UTF-8 bytes (no NUL terminator; padded to 8-byte alignment on allocation)

String literals in source code are interned at compile time into data segment 1 starting at offset `1024`. Runtime string allocations (from concatenation, template literals, or `alloc_js_str` on the host side) allocate from the linear memory heap.

#### How the heap and `__alloc` work

Linear memory starts at 1 page (`65,536` bytes) for small scripts (or enough pages to hold static data) and grows on demand via `memory.grow` up to `1024` pages (`64 MiB`).

Bytes `0..1023` are reserved for the runtime header and scratch buffers:

- `0`: `HDR_HEAP_PTR` (bump-allocation watermark, aligned to 8 bytes)
- `4`: `HDR_GLOBAL_ENV` (pointer to top-level scope environment)
- `8`: `HDR_LISTENER_COUNT`
- `16`: `HDR_STACK_DEPTH`, `24`: `HDR_THIS_VAL`
- `32..39`: `HDR_ARENA_PTR`, `HDR_ARENA_END` (32 KiB arena slab pointers)
- `40..55`: `HDR_FREE_HEAD_16`, `HDR_FREE_HEAD_32`, `HDR_FREE_HEAD_64`, `HDR_FREE_HEAD_LARGE`
- `128..511`: shadow call stack (`SHADOW_STACK_MAX = 48` frames for JS stack traces)
- `512..1023`: scratch buffers (`SCRATCH_BUF_OFFSET = 512`, `STR_CONCAT_SCRATCH_OFFSET = 640`, up to 64 concat parts)

`__alloc(size: i32) -> i32` in `rust/js2wasm/src/compiler.rs` combines a segregated free-list with a bump-heap fallback:

1. Rounds `size` up to an 8-byte boundary with a 16-byte minimum payload.
2. For requests up to 16, 32, or 64 bytes, pops from the matching exact small free-list bin (`HDR_FREE_HEAD_16`, `HDR_FREE_HEAD_32`, `HDR_FREE_HEAD_64`) in O(1) time.
3. For requests larger than 64 bytes, performs a first-fit scan (bounded to 16 nodes) on the doubly-linked `HDR_FREE_HEAD_LARGE` bin and splits any block whose remainder is at least 96 bytes.
4. If no free block fits, bumps `HDR_HEAP_PTR` forward (writing an 8-byte boundary-tag header and 8-byte footer around the payload) and calls `memory.grow` when `next > current_memory_bytes`.

In a persistent `Js2wasmSession`, subsequent `eval()` calls link new static strings starting at `current_heap_ptr()` and preserve `HDR_GLOBAL_ENV` so previous globals and closures remain intact.

## Host binding system (`Js2wasmHostBindings`)

Compiled WASM modules cannot touch the operating system directly. Instead, every module imports 13 functions from `"env"`, and `rust/js2wasm_runner/src/runtime.rs` routes them through `Js2wasmHostBindings` (a `#[repr(C)]` struct of C function pointers) and an optional N-argument fallback handler (`js2wasm_session_set_call_handler`).

To wire bindings from C or C++, zero-initialize a `Js2wasmHostBindings` struct, assign `user_data`, `free_buf`, and the callbacks you want, and pass a pointer to `js2wasm_session_set_bindings(sess, &bindings)`. Any field left `NULL` returns `undefined` (for `__rw_*`) or `0` / no-op (for `env::vdom_*`).

### The 17 `__rw_*` host globals

Dispatched through `env::global_call` in `rust/js2wasm_runner/src/runtime.rs`. All `RwCallFn` slots receive JSON-encoded `arg0` and `arg1` slices and return a heap-allocated JSON slice freed via `free_buf`.

| JS global name        | Struct field        | Description                                                                                                   |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------- |
| `__rw_log`            | `rw_log`            | Emit a log message with an integer level (`SessionLogCb`); also used by `console.log`.                        |
| `__rw_send_binary`    | `rw_send_binary`    | Send raw bytes (from a JS array of byte numbers or string) to the host (`SessionSendCb`); returns byte count. |
| `__rw_fetch_async`    | `rw_fetch_async`    | Start an asynchronous HTTP/network fetch handled by the host.                                                 |
| `__rw_set_timer`      | `rw_set_timer`      | Schedule a host-managed timer callback.                                                                       |
| `__rw_clear_timer`    | `rw_clear_timer`    | Cancel a host-managed timer by ID.                                                                            |
| `__rw_now_ms`         | `rw_now_ms`         | Return the current host wall-clock timestamp in milliseconds.                                                 |
| `__rw_read_file`      | `rw_read_file`      | Read a file from the host filesystem or virtual bundle.                                                       |
| `__rw_random_bytes`   | `rw_random_bytes`   | Fill/return cryptographically random bytes from the host.                                                     |
| `__rw_cookie_get`     | `rw_cookie_get`     | Read cookies for the current origin from the host jar.                                                        |
| `__rw_cookie_set`     | `rw_cookie_set`     | Write a `Set-Cookie` / `document.cookie` entry to the host jar.                                               |
| `__rw_storage_get`    | `rw_storage_get`    | Read a key from host-backed `localStorage` / `sessionStorage`.                                                |
| `__rw_storage_set`    | `rw_storage_set`    | Write a key/value pair to host-backed web storage.                                                            |
| `__rw_storage_remove` | `rw_storage_remove` | Delete a key from host-backed web storage.                                                                    |
| `__rw_storage_clear`  | `rw_storage_clear`  | Clear all keys in host-backed web storage.                                                                    |
| `__rw_crypto_digest`  | `rw_crypto_digest`  | Compute a cryptographic hash digest via the host.                                                             |
| `__rw_crypto_hmac`    | `rw_crypto_hmac`    | Compute an HMAC tag via the host.                                                                             |
| `__rw_zlib`           | `rw_zlib`           | Compress or decompress a payload via host zlib.                                                               |

Custom host functions outside those 17 names can be handled by registering a single N-argument dispatcher via `js2wasm_session_set_call_handler` (`RwCallArgsFn`), which receives `(user_data, name, args_json_array, &out_json, &out_len)`.

### The 8 `env::vdom_*` imports

Direct WASM imports for virtual DOM manipulation when running browser-like scripts:

| WASM import              | Struct field        | Description                                                                                       |
| ------------------------ | ------------------- | ------------------------------------------------------------------------------------------------- |
| `env::vdom_get_by_id`    | `vdom_get_by_id`    | Look up a DOM node by UTF-8 `id` string; returns `i32` node ID (`0` if not found).                |
| `env::vdom_create_el`    | `vdom_create_el`    | Create a new DOM element for the given tag name; returns its `i32` node ID.                       |
| `env::vdom_append_child` | `vdom_append_child` | Append `child_id` under `parent_id`; returns `child_id` (or `0` on failure).                      |
| `env::vdom_set_text`     | `vdom_set_text`     | Set the `textContent` of `node_id` from a UTF-8 byte slice.                                       |
| `env::vdom_get_text`     | `vdom_get_text`     | Copy `node_id`'s `textContent` into WASM linear memory up to `max_len`; returns bytes written.    |
| `env::vdom_set_attr`     | `vdom_set_attr`     | Set attribute `(key, value)` on `node_id`.                                                        |
| `env::vdom_get_attr`     | `vdom_get_attr`     | Copy attribute `key` of `node_id` into WASM linear memory up to `max_len`; returns bytes written. |
| `env::vdom_add_listener` | `vdom_add_listener` | Register JS closure index `cb_idx` as an event listener on `node_id` for event name `ev`.         |

The remaining 5 `"env"` imports (`global_get`, `global_set`, `global_call`, `throw_error`, `log`) are handled internally by `runtime.rs` using `HostState` and the callbacks above.

## Coroutine model (`rust/js2wasm_runner/src/coro.rs`)

When JavaScript waits on a slow host round-trip (network fetch, permission prompt, modal dialog, or timer), blocking the OS thread stalls every other script on that worker. `js2wasm_runner` solves this with stackful green-thread coroutines: each coroutine gets its own 512 KiB `mmap`-allocated native stack (with a 4 KiB `PROT_NONE` guard page at the bottom) and saves/restores the x86_64 System V callee-saved registers (`rsp`, `rbx`, `rbp`, `r12`..`r15`, `mxcsr`, `fcw`) in a 64-byte `SavedRegs` struct via `js2wasm_coro_switch`. There is no CPS transform and no nested interpreter; the live Cranelift JIT call stack suspends in place and resumes on the exact instruction where it paused.

### Scheduler queues

`CoroScheduler` manages three queues:

1. `ready: VecDeque<CoroId>`: FIFO run queue of runnable coroutines. Cooperative yields push to the back of `ready`.
2. `timer_wheel: BinaryHeap<Reverse<(Instant, CoroId)>>`: min-heap ordered by wake deadline for `__rw_coro_sleep_ms(ms)`. `next_timer_wait()` tells the host event loop how long it can sleep without busy polling.
3. `pending_io: HashMap<CallId, CoroId>` + `completions: Arc<Mutex<VecDeque<(CallId, String)>>>`: maps in-flight host call IDs to suspended coroutines. Any OS thread can push an answer via `answer_host_call` / `js2wasm_session_answer_host_call`; `pump_events()` moves completed coroutines back into `ready`.

### Suspend and resume across a host round-trip

From JavaScript, a coroutine interacts with the scheduler through five built-in `__rw_coro_*` calls (intercepted in `runtime::host_global_call`):

- `__rw_coro_current()`: returns the active `CoroId` as a number (`0` outside a coroutine).
- `__rw_coro_yield()`: cooperatively yields to the next ready coroutine.
- `__rw_coro_sleep_ms(ms)`: parks the coroutine on `timer_wheel` for `ms` milliseconds.
- `__rw_coro_await_host(kind, arg)`: allocates a monotonic `CallId`, records a `PendingHostCall`, suspends the JIT stack onto `pending_io`, and returns the host's decoded JSON reply when resumed.
- `__rw_coro_spawn(src, url)`: spawns a child JS coroutine in the same session.

The lifecycle of a host round-trip:

1. The host spawns a JS script with `js2wasm_session_spawn_coro` and steps the scheduler with `js2wasm_session_step_coros`.
2. Guest JS runs until it calls `__rw_coro_await_host("permission.ask", "notifications")`. The JIT stack suspends and returns control to the scheduler, which immediately runs any other ready coroutines.
3. The host drains pending requests with `js2wasm_session_drain_outbound_calls` (returning JSON `[{"call_id":1,"coro_id":1,"kind":"permission.ask","arg_json":"notifications"}]`).
4. When the answer arrives (from any thread), the host calls `js2wasm_session_answer_host_call(sess, 1, "\"granted\"", 9)`.
5. On the next `js2wasm_session_step_coros`, `pump_events()` wakes coroutine 1, `js2wasm_coro_switch` restores its native stack and registers, `decode_json_to_val` turns `"granted"` into a NaN-boxed JS string, and guest JS continues on the line after `__rw_coro_await_host`.

See [Integration guide: Async and host round-trips](./INTEGRATION.md#async-and-host-round-trips) for a complete, compiled C example.
