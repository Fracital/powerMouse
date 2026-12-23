# `js2wasm_runner` (Cranelift JIT runtime & coroutines)

<div align="center">
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/v/@sysce/js2wasm.svg?maxAge=3600&label=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/v/@sysce/js2wasm/nightly.svg?maxAge=3600&label=npm%20nightly" alt="npm nightly version" /></a>
  <a href="https://github.com/Fracital/powerMouse/issues"><img src="https://img.shields.io/github/issues/Fracital/powerMouse?style=flat&color=orange" alt="GitHub issues" /></a>
  <a href="https://github.com/Fracital/powerMouse/stargazers"><img src="https://img.shields.io/github/stars/Fracital/powerMouse?style=flat&color=orange" alt="GitHub stars" /></a>
</div>

Cranelift JIT (`cranelift-jit 0.138.1`) execution backend, persistent session C ABI (`js2wasm_session_*`), host binding table (`Js2wasmHostBindings`), and stackful green-thread coroutine scheduler (`CoroScheduler`) for `@sysce/js2wasm`.

## Install

```sh
# Package on npm (stable 0.6.9 or nightly)
# npm install @sysce/js2wasm@0.6.9
# npm install @sysce/js2wasm@nightly

# Build staticlib (libjs2wasm_runner.a) and run tests offline with Cargo
cargo test --manifest-path rust/js2wasm_runner/Cargo.toml --offline
```

## Documentation

All documentation lives in [`docs/js2wasm/`](../../docs/js2wasm/README.md):

- [Architecture, host bindings & coroutine model](../../docs/js2wasm/README.md)
- [Integration guide (C, Rust, CLI, host functions, coroutines)](../../docs/js2wasm/INTEGRATION.md)
- [Examples gallery](../../docs/js2wasm/EXAMPLES.md)
- [Node.js compatibility matrix](../../docs/js2wasm/NODE-COMPATIBILITY.md)
- [FAQ](../../docs/js2wasm/FAQ.md)
- [Coroutine internals & measured timings](./COROUTINES.md)
