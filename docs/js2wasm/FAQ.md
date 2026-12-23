# `@sysce/js2wasm` FAQ

## Why not V8?

V8 is a great general-purpose browser engine, but embedding it into a custom native worker or CLI has three real costs:

1. **Build and binary weight**: V8 requires a large C++ build toolchain (GN/Ninja) and tens of megabytes of runtime code, whereas `js2wasm` + `cranelift-jit 0.138.1` compiles offline with Cargo into a self-contained static library (`libjs2wasm_runner.a`) or single binary (`js2wasm`).
2. **Thread blocking on host round-trips**: A V8 isolate owns its stack while running JS. When server-side JS waits on a remote browser round-trip (permission prompt, modal dialog, network call), blocking the isolate stalls the worker thread. `js2wasm_runner` uses stackful green-thread coroutines (`rust/js2wasm_runner/src/coro.rs`) that suspend the live Cranelift JIT frame in place and run sibling coroutines immediately.
3. **Explicit host boundary**: Every host capability in `js2wasm` goes through the 13 `"env"` WASM imports and `Js2wasmHostBindings`, keeping the sandbox surface small and easy to audit.

## Why not a browser?

A headless browser (Chromium/Firefox) runs a multi-process renderer, compositor, GPU stack, and full Blink/Gecko DOM for every worker. `js2wasm` compiles scripts directly to native code with a 64 KiB starting heap and zero browser processes, which fits lightweight server-side VDOM workers, CLI tooling, and embedded C/Rust hosts.

## How fast is it?

Measured on devbox (x86_64, 2026-12-22) against Node.js `v24.22.3`:

| Benchmark      | `js2wasm` (Cranelift JIT) | Node.js `v24.22.3` | Ratio                   |
| -------------- | ------------------------- | ------------------ | ----------------------- |
| `int_loop_10m` | `27.5 ms`                 | `64.8 ms`          | 2.3x faster             |
| `int_i32_10m`  | `3.8-8.2 ms`              | `16.3 ms`          | 2.0-4.3x faster         |
| `bitwise_10m`  | `0.7-6.9 ms`              | `21.7 ms`          | 3.1x faster (at 6.9 ms) |
| `helper_5m`    | `23.2 ms`                 | `32.4 ms`          | 1.4x faster             |
| `rem_loop_10m` | `34.8 ms`                 | `20.4 ms`          | 1.7x slower             |
| `arr_sum_1m`   | `86.2 ms`                 | `44.0 ms`          | 1.96x slower            |

The win is on tight integer, bitwise, and loop paths lowered directly to native Cranelift machine code. The loss is on dynamically typed array access (`arr_sum_1m`), because array elements are still NaN-boxed `i64` values read through `__arr_get`.

Coroutine and JIT test timings (devbox x86_64, 2026-12-22, via `cargo test --manifest-path rust/js2wasm_runner/Cargo.toml --offline -- --nocapture`, recorded in `rust/js2wasm_runner/COROUTINES.md`):

- 8 concurrent host round-trips (80 ms delay each): **81.0 ms** wall time (vs 640 ms serial; 7.9x overlap).
- Compute sibling (50,000 loop iterations across 5 cooperative yields) while a waiter coroutine is suspended on an 80 ms host call: **0.66 ms** for the compute coroutine (**85.1 ms** total).
- 4 concurrent 40 ms timer-wheel sleeps: **43.7 ms** wall time (vs 160 ms serial).
- Infinite `while (true) {}` JIT loop terminated from another thread via `TrapHandle::set_terminated()`: **101.5 ms** (includes JIT compile + 30 ms sleep before signaling trap).
- All 50 unit and integration tests across the three crates finish in **1.44 s** total (`0.00s` for `js2wasm`, `0.49s` for `js2wasm_runner`, `0.95s` for `js2wasm_cli`).

## How much memory does it use?

- **Measured per-session RSS**: `js2wasm` measured `~25 MB/session` against V8's `~409 MB/session` (16x lower). On a 14 GiB swapless host, the deployed V8 backend reached `2165 MB` RSS, which triggered cgroupv2 direct-reclaim throttling and a white viewport in the browser; `js2wasm` removes that memory pressure.
- **WASM linear memory per `Js2wasmSession`**: starts at **1 page (64 KiB)** for small scripts (or enough pages to hold static strings) and grows on demand via `memory.grow` up to **1024 pages (64 MiB)** by default.
- **Per coroutine stack**: `512 KiB` virtual reservation via `mmap` (`MAP_PRIVATE | MAP_ANONYMOUS`) plus a `4 KiB` `PROT_NONE` guard page. Because it is demand-paged, idle coroutines only consume physical RAM for the pages they actually touch.
- **Binary size**: the release `js2wasm_smoke` binary is ~8.3 MB and release `libjs2wasm_runner.a` is ~54.6 MB on Linux x86_64 (static archive before dead-code stripping by the final linker).

## How the engine is deployed

In production on `edge`, the remote worker runs as a systemd unit with:

- `WorkingDirectory=/opt/stomp-remote-worker`
- `STOMP_RW_NATIVE_DIR=/opt/stomp-remote-worker`
- `STOMP_RW_DIST_DIR=/opt/stomp-remote-worker/dist`
- `HOST=127.0.0.1`
- `PORT=8091`
- `Restart=always`

At runtime, the engine loads the guest bundles (`rw_bootstrap.js`, `rw_polyfills.js`) and the compiled `dist/vdomWorker.js` through `__rw_read_file`, which resolves paths against `dist_dir`. The deployment contract is that those files sit under `STOMP_RW_DIST_DIR` (and the native worker assets under `STOMP_RW_NATIVE_DIR`) before the unit starts.

## Does it support ESM (`import` / `export`)?

Not for full module graph evaluation yet. `js2wasm_cli` uses CommonJS `require()` (with `module.exports`, `.js`/`.cjs`/`.json` resolution, `package.json` `main`/`exports`, `node_modules` lookup, and `require.cache`). `node:module` exposes `parseEsmImports` (via OXC) and `node:vm` exposes `createSourceTextModule` / `createSyntheticModule`, but static ESM `import`/`export` execution across files is not yet wired.

## Does it support regular expressions?

Partially. `rust/js2wasm/src/compiler.rs` parses `RegExpLiteral` nodes (`/.../flags`) and `rust/js2wasm_cli` links `regex = "=1.13.2"` for `node:assert` (`assert.match` / `assert.doesNotMatch`), but full ECMAScript `RegExp.prototype.exec` / `String.prototype.match` / `String.prototype.replace` runtime objects are not yet implemented inside the WASM compiler.

## What is the Node.js compatibility ceiling?

`js2wasm_cli` implements 34 `node:*` modules in Rust (`rust/js2wasm_cli/src/node/`). Pure-compute modules (`path`, `buffer`, `crypto` hashing/HMAC/AES-CBC/AES-GCM, `zlib` gzip/deflate/brotli, `os`, `querystring`, `string_decoder`, `events`, `vm`, `diagnostics_channel`, `perf_hooks`) are mostly complete. The current ceiling is set by three deliberate constraints:

1. **No TLS crate in the offline cache**: `node:https` and `node:tls` sockets return explicit errors.
2. **No asymmetric crypto crate in the offline cache**: `crypto.generateKeyPairSync` returns an explicit error.
3. **Synchronous CLI exit / simplified streams**: `node:http` exposes a real HTTP/1.1 client in JS and a multi-request `TcpListener` server in Rust, but full Node `Readable`/`Writable` stream piping and class-based `http.createServer` are not yet wired.

See [Node.js compatibility matrix](./NODE-COMPATIBILITY.md) for the full module-by-module breakdown.

## How do I run the existing test suite?

All three crates build and test offline with Cargo:

```sh
cargo test --manifest-path rust/js2wasm/Cargo.toml --offline
cargo test --manifest-path rust/js2wasm_runner/Cargo.toml --offline
cargo test --manifest-path rust/js2wasm_cli/Cargo.toml --offline
```

Observed results on 2026-12-22:

- `js2wasm`: 14 passed, 0 failed.
- `js2wasm_runner`: 19 passed, 0 failed.
- `js2wasm_cli`: 17 passed, 0 failed.

## How do I contribute?

1. Read the repository's `AGENTS.md` and `docs/js2wasm/README.md` before changing compiler or runtime internals.
2. Keep every crate buildable with `--offline` (do not add crates that are not present in the offline Cargo cache unless coordinated with the maintainer).
3. Add a unit or integration test in `rust/js2wasm/src/lib.rs`, `rust/js2wasm_runner/src/lib.rs` (or `src/coro.rs`), or `rust/js2wasm_cli/tests/node_parity.rs` for any new JS construct, host binding, or Node API.
4. Update `docs/js2wasm/NODE-COMPATIBILITY.md` whenever a `node:*` module's status changes, and re-run all three `cargo test --offline` commands before opening a PR.
