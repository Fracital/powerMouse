# Green-thread coroutine runtime (`js2wasm_runner/src/coro.rs`)

## Why stackful coroutines

When server-side JS waits on a browser round-trip (permission prompts,
notification permission, modal `alert`/`confirm`/`prompt`, `beforeunload`,
file pickers, or async fetches), a blocking call stalls the worker thread and
leaves the CPU idle. A stackful green-thread coroutine suspends the live
Cranelift JIT call stack in place and resumes it later on the exact same
instruction and local frame when the host reply arrives.

There is no nested interpreter and no CPS rewrite. Each coroutine is a real
x86_64 execution stack.

## Stack layout and frame save/restore

Each coroutine allocates a dedicated stack via POSIX `mmap`
(`PROT_READ | PROT_WRITE`, `MAP_PRIVATE | MAP_ANONYMOUS`) in `CoroStack::new`
(`src/coro.rs`):

- Default usable size: `DEFAULT_STACK_SIZE = 512 * 1024` bytes (demand-paged,
  so idle coroutines only back the pages they touch).
- Guard page: bottom `4096` bytes protected with `mprotect(..., PROT_NONE)` so
  a stack overflow faults instead of corrupting the heap.
- Cleanup: `Drop` calls `munmap`.

Register state is stored in `SavedRegs` (`#[repr(C)]`, 64 bytes):

| Offset | Field   | Purpose                                                 |
| ------ | ------- | ------------------------------------------------------- |
| 0      | `rsp`   | Native stack pointer (points at saved return address)   |
| 8      | `rbx`   | SysV callee-saved                                       |
| 16     | `rbp`   | SysV callee-saved frame pointer                         |
| 24     | `r12`   | SysV callee-saved (holds `CoroInner*` on initial entry) |
| 32     | `r13`   | SysV callee-saved                                       |
| 40     | `r14`   | SysV callee-saved                                       |
| 48     | `r15`   | SysV callee-saved                                       |
| 56     | `mxcsr` | SSE rounding and exception flags                        |
| 60     | `fcw`   | x87 FPU control word                                    |

`js2wasm_coro_switch(from: *mut SavedRegs, to: *const SavedRegs)` saves those
fields from the active context, loads the target context, restores `rsp`, and
executes `ret`. On entry to a fresh coroutine, `usable_top - 16` holds the
address of `js2wasm_coro_trampoline`, which moves `r12` into `rdi` and uses
`jmp js2wasm_coro_entry` (not `call`) so `rsp % 16 == 8` matches the System V
AMD64 ABI on entry to Rust code.

## Scheduler design (`CoroScheduler`)

`CoroScheduler` in `src/coro.rs` owns three queues:

1. `ready: VecDeque<CoroId>`
   FIFO run queue of runnable coroutines. Cooperative yields (`coro_yield`)
   push the coroutine to the back of `ready`.
2. `timer_wheel: BinaryHeap<Reverse<(Instant, CoroId)>>`
   Min-heap ordered by wake deadline for `coro_sleep_ms`. `next_timer_wait()`
   exposes the remaining sleep until the earliest entry so the C11 event loop
   can pass an exact timeout to its condition variable wait instead of busy
   polling.
3. `pending_io: HashMap<CallId, CoroId>` + `completions: CompletionQueue`
   `CompletionQueue` wraps `Arc<Mutex<VecDeque<(CallId, String)>>>` so any
   thread (HTTP worker, browser WebSocket thread, or C11 callback) can push a
   reply via `answer_host_call` / `js2wasm_session_answer_host_call` while the
   scheduler thread keeps running other coroutines.

`pump_events()` drains `completions` and expired `timer_wheel` entries into
`ready` before each `step()` and `coro_resume()`.

## Host round-trip mapping (suspend/resume)

1. Guest JS calls a host primitive such as
   `__rw_coro_await_host("notification.requestPermission", "ask")`.
2. `runtime::host_global_call` (`src/runtime.rs:730`) forwards any
   `__rw_coro_*` call to `coro::maybe_handle_coro_call`.
   Supported names:
   - `__rw_coro_current()` -> current `CoroId` as f64 (`0` outside a coro)
   - `__rw_coro_yield()` -> cooperative yield
   - `__rw_coro_sleep_ms(ms)` -> park on `timer_wheel`
   - `__rw_coro_await_host(kind, arg)` -> park on `pending_io`, return decoded JSON reply
   - `__rw_coro_spawn(src, url)` -> enqueue a child JS coroutine
3. `coro_await_host` allocates a monotonic `CallId` and calls
   `coro_yield(SuspendReason::HostCall { call_id, kind, arg_json })`.
4. `js2wasm_coro_switch` saves the Cranelift JIT frame and returns control to
   the scheduler. The scheduler records `(call_id -> coro_id)` in `pending_io`
   and appends a `PendingHostCall` to `outbound_calls`.
5. The worker thread immediately runs other ready coroutines (or waits on the
   timer wheel / condition variable). It never blocks inside the host call.
6. When the browser replies, the host calls
   `js2wasm_session_answer_host_call(sess, call_id, payload_json, payload_len)`.
7. On the next `pump_events()`, the coroutine returns to `ready` with
   `resume_payload = Some(Ok(payload_json))`.
8. `coro_resume` switches back to the saved `rsp` and callee-saved registers;
   `maybe_handle_coro_call` decodes the JSON reply into a NaN-boxed `i64` via
   `decode_json_to_val` and returns directly into the JITted caller frame.

## Termination (`coro_kill` and `TrapHandle`)

Each JS coroutine installs its `VmContext` pointer into a thread-safe
`TrapHandle` (`Arc<AtomicI32>` + `Arc<AtomicU64>`) before entering
`__vdom_main`. Calling `coro_kill` (or `TrapHandle::set_terminated()` from
another thread) writes `TRAP_TERMINATED` (`99`) to `vmctx.trapped`. Because
`jit.rs:453` emits `emit_trap_check` at every WASM `loop` header (and after
calls at `jit.rs:622`/`678`), tight `while (true) {}` loops exit promptly and
return `Err("terminated")`.

## C ABI

Exported from `src/coro.rs` (linked via `crate-type = ["rlib", "staticlib"]`):

```c
typedef struct CoroSession CoroSession;

/* CoroStatus values */
/* 0 = Ready, 1 = Running, 2 = Suspended, 3 = Done, 4 = Error, 5 = Killed */

CoroSession *js2wasm_coro_session_create(void);
void js2wasm_coro_session_destroy(CoroSession *sess);

uint64_t js2wasm_session_spawn_coro(
    CoroSession *sess,
    const uint8_t *src_ptr, size_t src_len,
    const uint8_t *url_ptr, size_t url_len);

int32_t js2wasm_session_resume_coro(CoroSession *sess, uint64_t handle);

int32_t js2wasm_session_poll_coro(
    CoroSession *sess,
    uint64_t handle,
    int32_t *out_status,
    char **out_value_json);

int32_t js2wasm_session_kill_coro(CoroSession *sess, uint64_t handle);

int32_t js2wasm_session_answer_host_call(
    CoroSession *sess,
    uint64_t call_id,
    const uint8_t *payload_json,
    size_t payload_len);

int32_t js2wasm_session_step_coros(CoroSession *sess);
void js2wasm_coro_free_cstr(char *ptr);
```

## Measured proofs (2026-12-22, devbox x86_64)

Command:

```sh
cargo test --manifest-path rust/js2wasm_runner/Cargo.toml --offline -- --nocapture
```

Result: `17 passed; 0 failed; finished in 0.21s`.

Measured timings printed by the tests:

- `coro_parallel_host_roundtrips_overlap_wall_time`: 8 concurrent host
  round-trips (80 ms delay each) finished in **81.0 ms** (serial would be
  640 ms; 7.9x speedup, ~1.0x of one round-trip).
- `coro_computes_while_sibling_awaits_host`: compute sibling (50,000 loop
  iterations across 5 cooperative yields) finished in **0.66 ms** while the
  waiter coroutine stayed suspended on an 80 ms host call (total **85.1 ms**).
- `coro_timer_wheel_sleeps_concurrently`: 4 concurrent 40 ms timer sleeps
  finished in **43.7 ms** (serial would be 160 ms).
- `coro_terminate_infinite_js_loop`: `while (true) {}` JIT coroutine terminated
  via `TrapHandle::set_terminated()` from another thread in **101.5 ms**
  (includes JIT compile + 30 ms sleep before signaling trap) and returned
  `Error("terminated")`.
- `coro_js_jit_frame_suspends_and_resumes_on_host_call`: JS waiter compiled to
  WASM and JITted by Cranelift kept `let x = 20` on its native stack, called
  `__rw_coro_await_host("notification.requestPermission", "ask")`, suspended
  while sibling `compute.js` ran to `compute=5050`, then resumed with
  `"granted"` and logged `ans=granted,sum=42` in **204.2 ms** total.

## Changes required in `native/stomp-remote-worker/rw_v8.cpp`

`native/stomp-remote-worker/rw_v8.cpp` was not modified by this task. To move
its event loop onto `CoroSession` instead of V8 blocking calls:

1. **Session state (`rw_v8.cpp:186-207`)**:
   Replace `isolate`, `allocator`, `live_isolate`, and `context` (lines
   201-204) with `CoroSession *coro_sess = nullptr;` when running under the
   `js2wasm` backend. Keep `mu` and `cv` (lines 193-194) to wake the worker
   when new tasks or browser replies arrive.
2. **Host binding registration (`rw_v8.cpp:759-775`)**:
   No `ObjectTemplate` setup is needed for `__rw_coro_*`; `runtime::host_global_call`
   already dispatches `__rw_coro_*`. Wire browser reply handling (permission
   prompts, notification permission, dialogs, `beforeunload`, file pickers) to
   call `js2wasm_session_answer_host_call(coro_sess, call_id, json, len)` and
   then `cv.notify_one()`.
3. **Timer entries (`rw_v8.cpp:308-343`, `726-738`, `792-838`)**:
   Coroutines sleeping on `coro_sleep_ms` live in `CoroScheduler`'s
   `timer_wheel`. In the wait loop (`rw_v8.cpp:791-809`), combine the earliest
   V8 `timers[i].due_ms` with `CoroScheduler::next_timer_wait()` so `cv.wait_for`
   wakes at the earliest deadline.
4. **Main event loop (`rw_v8.cpp:785-839`)**:
   After draining inbound `Task`s (`rw_v8.cpp:811-834`), call
   `js2wasm_session_step_coros(coro_sess)` to run every ready coroutine without
   blocking on any suspended host call. Forward outbound `PendingHostCall`s to
   the browser wire channel (same callback path as `b_send_binary`,
   `rw_v8.cpp:271-297`).
5. **Eval and dispatch (`rw_v8.cpp:925-950`)**:
   Route `rw_v8_eval_script` (`rw_v8.cpp:925-938`) to
   `js2wasm_session_spawn_coro` and `cv.notify_one()` so each script runs in
   its own coroutine rather than blocking the single isolate.
6. **Shutdown and termination (`rw_v8.cpp:893-912`)**:
   Replace `iso->TerminateExecution()` (`rw_v8.cpp:903`) with
   `js2wasm_session_kill_coro` over active handles, then join `sess->thread`
   and call `js2wasm_coro_session_destroy(coro_sess)`.
