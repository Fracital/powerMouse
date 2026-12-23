# @sysce/js2wasm

<div align="center">
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/v/@sysce/js2wasm?maxAge=3600&label=npm" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/v/@sysce/js2wasm/nightly?maxAge=3600&label=npm%20nightly" alt="npm nightly version" /></a>
  <a href="https://www.npmjs.com/package/@sysce/js2wasm"><img src="https://img.shields.io/npm/dm/@sysce/js2wasm?maxAge=3600" alt="npm downloads" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--only-blue.svg" alt="license: GPL-3.0-only" /></a>
  <a href="https://github.com/Fracital/powerMouse/issues"><img src="https://img.shields.io/github/issues/Fracital/powerMouse?style=flat&color=orange" alt="GitHub issues" /></a>
  <a href="https://github.com/Fracital/powerMouse/stargazers"><img src="https://img.shields.io/github/stars/Fracital/powerMouse?style=flat&color=orange" alt="GitHub stars" /></a>
</div>

Node-compatible JavaScript runtime, interactive REPL, and script runner built in
Rust on [OXC](https://oxc.rs), an in-repo JavaScript-to-MVP-WebAssembly AOT
compiler (`js2wasm`), and [Cranelift](https://cranelift.dev) JIT
(`js2wasm_runner`). Zero V8 and zero `libnode`.

## Install

Install the CLI globally or as a project dependency from npm:

```sh
npm install -g @sysce/js2wasm
```

A nightly build of `master` is published under the `nightly` dist-tag, versioned
as `0.6.9-nightly.<YYYYMMDDHHMM>.g<sha>` (UTC timestamp and short commit hash):

```sh
npm install -g @sysce/js2wasm@nightly
```

The package ships a Node.js launcher (`bin/js2wasm.js`) and prebuilt native
binaries under `native/<platform>-<arch>/`. On platforms without a bundled
binary, set `JS2WASM_BINARY` to a locally built executable or build from source
with Cargo:

```sh
cargo install --path rust/js2wasm_cli --offline
```

## Usage

Run scripts, evaluate expressions, or start the interactive REPL:

```sh
js2wasm                      # Start interactive REPL (> / ... prompts, dot-commands, history)
js2wasm run script.js        # Execute a JavaScript file
js2wasm script.js            # Shorthand for executing an existing file
js2wasm eval "console.log(1 + 2)"
js2wasm -e "console.log('hello')"
js2wasm -p "6 * 7"
js2wasm --version
js2wasm --help
```

Example session:

```sh
$ js2wasm --version
v20.0.0-js2wasm-0.6.9

$ js2wasm -p "6 * 7"
42

$ js2wasm eval "console.log('hello from @sysce/js2wasm')"
hello from @sysce/js2wasm
```

Programmatic usage from Node.js:

```js
import { evalCode, resolveBinaryPath, runFile, version } from '@sysce/js2wasm';

console.log(version());
console.log(evalCode('6 * 7', { print: true }).trim());
console.log(runFile('./script.js'));
console.log(resolveBinaryPath());
```

## Features

| Area               | Implementation                                                                                                                                                                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parser             | OXC (`oxc` 0.158) with full ES syntax and diagnostics                                                                                                                                                                                                                  |
| AOT compiler       | `js2wasm` crate lowers JavaScript AST to valid MVP WebAssembly                                                                                                                                                                                                         |
| Native execution   | `js2wasm_runner` parses MVP WebAssembly and lowers to native code via `cranelift-jit` 0.138                                                                                                                                                                            |
| Interactive REPL   | Raw-mode `termios` editor on TTY, piped stdin fallback, multiline OXC detection, persistent history, dot-commands (`.exit`, `.help`, `.break`, `.clear`, `.editor`, `.history`, `.load`, `.save`), `_` last value                                                      |
| Node core modules  | `node:` and bare specifiers across `fs`, `path`, `os`, `util`, `events`, `buffer`, `crypto`, `zlib`, `url`, `querystring`, `assert`, `timers`, `process`, `tty`, `readline`, `module`, `vm`, `v8`, `child_process`, `worker_threads`, `http`, `dns`, `dgram`, and more |
| Offline Rust build | All crate dependencies resolve from the local Cargo cache with `--offline`                                                                                                                                                                                             |

## Architecture

```text
JavaScript source (.js / REPL / -e / -p)
  |
  v
OXC parser (oxc 0.158)
  |
  v
js2wasm (rust/js2wasm)
  AOT compiles JS AST to MVP WebAssembly binary + debug metadata
  |
  v
js2wasm_runner (rust/js2wasm_runner)
  Parses MVP WebAssembly and lowers to native machine code via Cranelift JIT
  |
  v
js2wasm_cli (rust/js2wasm_cli)
  Persistent Session, Node core module host bindings, and interactive REPL
```

## Reference

### CLI options and environment variables

| Flag or variable                        | Behavior                                                            |
| --------------------------------------- | ------------------------------------------------------------------- |
| `js2wasm`                               | Start the interactive REPL                                          |
| `js2wasm run <file>`                    | Execute a JavaScript file                                           |
| `js2wasm eval "<code>"` / `-e "<code>"` | Evaluate JavaScript                                                 |
| `js2wasm -p "<code>"`                   | Evaluate JavaScript and print the result                            |
| `js2wasm --version` / `-v`              | Print `v20.0.0-js2wasm-<version>`                                   |
| `js2wasm --help` / `-h`                 | Print CLI usage                                                     |
| `JS2WASM_BINARY`                        | Override the native binary path launched by `bin/js2wasm.js`        |
| `NODE_REPL_HISTORY`                     | Override REPL history file path (default `~/.js2wasm_repl_history`) |
| `NODE_PATH`                             | Additional module search directories for `require`                  |
| `NODE_OPTIONS`                          | Accepted for Node flag compatibility                                |

Node runtime flags `--experimental-*`, `--no-warnings`, `--trace-*`,
`--inspect*`, and `--max-old-space-size` are accepted and ignored before `--`.

### JavaScript API (`@sysce/js2wasm`)

| Export                                | Description                                                                  |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| `resolveBinaryPath(override?)`        | Return the resolved path to the native `js2wasm` executable                  |
| `resolveLaunchTarget(launcher, env?)` | Resolve the spawn target and child environment with launcher-loop protection |
| `bundledTargets()`                    | List `<platform>-<arch>` native binaries bundled in this install             |
| `version(options?)`                   | Run `js2wasm --version` and return the trimmed output                        |
| `evalCode(code, options?)`            | Evaluate code via `js2wasm eval` (or `-p` when `options.print` is `true`)    |
| `runFile(filePath, options?)`         | Execute a file via `js2wasm run`                                             |
| `spawnJs2Wasm(args?, options?)`       | Spawn the native binary directly and return the `ChildProcess`               |

### Rust crates

- `rust/js2wasm`: `compile_js_to_wasm(source, script_url)` and
  `lift_scopes_for_suspend(source, script_id)`, plus C ABI (`js2wasm_compile_c`)
  and `wasm32-unknown-unknown` cdylib exports.
- `rust/js2wasm_runner`: `wasm::parse_module`, Cranelift JIT compilation, and
  `runtime::VmContext` host dispatch.
- `rust/js2wasm_cli`: `Session` (`create`, `eval`, `call_global`, `terminate`,
  `destroy`), REPL driver, and `node::*` host bindings.

## Node.js parity

See [NODE_PARITY.md](NODE_PARITY.md) for the full implemented vs unimplemented
API matrix across REPL features and Node core modules. Surfaces that require a
TLS backend (`https`, `tls` sockets) return explicit errors because no TLS crate
is vendored in the offline build.

## Development

Build the release binary and run the Rust test suite offline:

```sh
cargo build --release --manifest-path rust/js2wasm_cli/Cargo.toml --offline
cargo test --manifest-path rust/js2wasm_cli/Cargo.toml --offline
```

Stage the built binary into `npm/js2wasm/` and pack a tarball:

```sh
node npm/js2wasm/scripts/stage-binary.mjs --target linux-x64 --from rust/js2wasm_cli/target/release/js2wasm
npm pack ./npm/js2wasm
```

Version numbers are sourced from `rust/js2wasm_cli/Cargo.toml` through
`npm/js2wasm/scripts/version.mjs`:

```sh
node npm/js2wasm/scripts/version.mjs                 # print base version
node npm/js2wasm/scripts/version.mjs --nightly       # print nightly prerelease version
node npm/js2wasm/scripts/version.mjs --sync <ver>    # sync Cargo.toml and package.json
```

## Contributing

Bug reports and pull requests belong in
[Fracital/powerMouse](https://github.com/Fracital/powerMouse). Run
`cargo test --manifest-path rust/js2wasm_cli/Cargo.toml --offline` and keep
`NODE_PARITY.md` accurate when adding or changing runtime APIs.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
