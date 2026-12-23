# `js2wasm_cli` (Node-compatible REPL & CLI)

<div align="center">
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/v/@sysce/js2wasm.svg?maxAge=3600&label=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/v/@sysce/js2wasm/nightly.svg?maxAge=3600&label=npm%20nightly" alt="npm nightly version" /></a>
  <a href="https://github.com/Fracital/powerMouse/issues"><img src="https://img.shields.io/github/issues/Fracital/powerMouse?style=flat&color=orange" alt="GitHub issues" /></a>
  <a href="https://github.com/Fracital/powerMouse/stargazers"><img src="https://img.shields.io/github/stars/Fracital/powerMouse?style=flat&color=orange" alt="GitHub stars" /></a>
</div>

Node-compatible interactive REPL and script runner powered by the in-repo `js2wasm` OXC-to-MVP-WASM compiler and Cranelift JIT (`@sysce/js2wasm`). Zero V8, zero `libnode`.

## Install

```sh
# Install from npm (stable 0.6.9 or nightly)
# npm install -g @sysce/js2wasm@0.6.9
# npm install -g @sysce/js2wasm@nightly

# Or install from source offline with Cargo
cargo install --path rust/js2wasm_cli --offline
```

## Quick usage

```sh
js2wasm                  # Start interactive REPL (> / ... prompts, dot-commands, history)
js2wasm run script.js    # Execute a JavaScript file
js2wasm eval "code"      # Evaluate JavaScript
js2wasm -p "1 + 2"       # Evaluate and print result
js2wasm --version        # Print version
```

## Tests

```sh
cargo test --manifest-path rust/js2wasm_cli/Cargo.toml --offline
```

## Documentation

All documentation lives in [`docs/js2wasm/`](../../docs/js2wasm/README.md):

- [Main manual & architecture](../../docs/js2wasm/README.md)
- [Integration guide (C, Rust, CLI, host functions, coroutines)](../../docs/js2wasm/INTEGRATION.md)
- [Examples gallery](../../docs/js2wasm/EXAMPLES.md)
- [Node.js compatibility matrix](../../docs/js2wasm/NODE-COMPATIBILITY.md) (supersedes [NODE_PARITY.md](./NODE_PARITY.md))
- [FAQ](../../docs/js2wasm/FAQ.md)
