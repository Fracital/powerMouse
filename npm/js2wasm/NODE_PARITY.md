# Node.js parity report (`js2wasm_cli`)

Generated for the `js2wasm` CLI/REPL crate backed by `js2wasm` (OXC -> MVP WASM) and Cranelift JIT (`cranelift-jit 0.138.1`). No V8 and no `libnode`.

## Persistent session engine note

`rust/js2wasm_runner` exposes one-shot `run_js` (Phase 2 C ABI `js2wasm_session_*` not yet in `js2wasm_runner`). `rust/js2wasm_cli/src/session.rs` implements the matching `Session` shape (`create`, `eval`, `call_global`, `terminate`, `destroy`) on top of `js2wasm::compile_js_to_wasm`, `js2wasm_runner::wasm::parse_module`, and `jit_host::jit_execute_with_callbacks`.

## REPL and CLI parity

| Feature | Status | Notes |
| --- | --- | --- |
| Prompts (`> `, `... `) | Implemented | Exact Node prompts |
| Raw-mode line editor | Implemented | `libc` termios when `isatty(0)`, arrows, Home/End, Ctrl-A/E/K/U/W/C/D/L, Tab |
| Piped stdin fallback | Implemented | Clean non-TTY line reader |
| History persistence | Implemented | `~/.js2wasm_repl_history` or `NODE_REPL_HISTORY` |
| Multiline detection | Implemented | Delimiter balance + OXC parser diagnostic check |
| Dot-commands | Implemented | `.exit`, `.help`, `.break`, `.clear`, `.editor`, `.history`, `.load`, `.save` |
| `_` last result | Implemented | Updated by final expression statement via `__node_set_last` |
| `global` / `globalThis` | Implemented | Backed by session globals map |
| `process.exit` codes | Implemented | Propagates exit code to process |
| Flag / env tolerance | Implemented | Ignores `--experimental-*`, `--no-warnings`, `--trace-*`, `--inspect*`, `--max-old-space-size`, reads `NODE_OPTIONS` / `NODE_PATH` / `NODE_REPL_HISTORY` |
| `console.*` | Implemented | `log`, `info`, `warn`, `error`, `debug`, `trace`, `dir`, `table`, `group`, `groupCollapsed`, `groupEnd`, `time`, `timeLog`, `timeEnd`, `count`, `countReset`, `assert`, `clear` |

## Core modules (`node:` and bare specifiers)

| Module | Implemented | Not yet implemented |
| --- | --- | --- |
| `fs` | `readFileSync`/`readFile`, `writeFileSync`/`writeFile`, `appendFileSync`/`appendFile`, `existsSync`, `statSync`/`stat`, `lstatSync`/`lstat`, `readdirSync`/`readdir` (incl. `withFileTypes`), `readdirWithFileTypes`, `mkdirSync`/`mkdir` (recursive), `rmSync`/`rm` (recursive/force), `rmdirSync`, `unlinkSync`, `renameSync`, `copyFileSync`, `realpathSync`, `accessSync`, `openSync`, `readSync`, `writeSync`, `closeSync`, `createReadStream`, `createWriteStream`, `pipeStream`, `watchPoll` | Async callback event loop, `inotify` watcher |
| `path` | `join`, `resolve`, `normalize`, `basename`, `dirname`, `extname`, `isAbsolute`, `relative`, `parse`, `format`, `sep`, `delimiter` | `win32` / `posix` sub-namespaces |
| `os` | `platform`, `arch`, `machine`, `homedir`, `tmpdir`, `hostname`, `totalmem`, `freemem`, `uptime`, `loadavg`, `cpus`, `networkInterfaces` (real `libc::getifaddrs` IPv4/IPv6), `userInfo`, `endianness`, `type`, `release`, `EOL`, `devNull`, `constants` (POSIX `signals`/`errno`) | MAC/netmask/CIDR fields in `networkInterfaces` |
| `util` | `inspect`, `format` (`%s`/`%d`/`%i`/`%f`/`%j`/`%o`/`%O`/`%%`), `isDeepStrictEqual`, `types.is*`, `TextEncoder.encode`, `TextDecoder.decode` | `promisify`, `callbackify`, `inherits`, `deprecate`, ANSI colors in `inspect` |
| `events` | `create`, `on`/`addListener`, `once`, `prependListener`, `off`/`removeListener`, `removeAllListeners`, `emit` (throws unhandled `'error'` event), `listeners`, `listenerCount`, `eventNames`, `setMaxListeners`, `getMaxListeners`, `defaultMaxListeners` | Rust-to-JS closure invocation inside `emit` |
| `buffer` | `poolSize`, `from`, `alloc`, `allocUnsafe`, `concat`, `byteLength`, `isBuffer`, `compare`, `toString`, `equals`, `slice`/`subarray`, `indexOf`, `includes`, `swap16`, `swap32`, `swap64`, `readUInt8`, `readUInt16LE`/`BE`, `readUInt32LE`/`BE`, `readFloatLE`/`BE`, `readDoubleLE`/`BE`, `writeUInt8`, `writeUInt16LE`, `writeUInt32LE` | `writeUInt16BE`/`writeUInt32BE`/`writeFloat*` dispatch arms |
| `crypto` | `randomUUID` (RFC 4122 v4), `randomBytes`, `randomInt`, `timingSafeEqual`, `getHashes`, `createHash`/`createHmac` streaming handles (`update`/`digest`), `hash` (`md5`, `sha1`, `sha256`, `sha384`, `sha512`), `hmac`, `pbkdf2Sync` (RFC 2898), pure-Rust FIPS 197 `aes-128-cbc` / `aes-256-cbc` (`createCipheriv`/`createDecipheriv`), pure-Rust NIST SP 800-38D `aes-256-gcm` (`aes_256_gcm_encrypt`/`decrypt`, ciphertext + auth tag verified byte-for-byte vs Node OpenSSL) | `generateKeyPairSync` (no RSA/EC crate in offline cache; returns explicit error) |
| `string_decoder` | `create`, `write`, `end` (multi-byte UTF-8 buffering) | Non-UTF-8 encodings |
| `querystring` | `parse`/`decode`, `stringify`/`encode`, `escape`, `unescape` | Custom maxKeys |
| `url` | `parse` (full `URL` fields), `URLSearchParams` store (`create_search_params`, `params_append`/`set`/`get`/`get_all`/`delete`/`sort`/`to_string`), `fileURLToPath`, `pathToFileURL`, `domainToASCII` | `URL.searchParams` JS object wiring, IDNA punycode |
| `zlib` | `gzipSync`/`gzip`/`createGzip`, `gunzipSync`/`gunzip`/`createGunzip`, `deflateSync`/`deflate`/`createDeflate`, `inflateSync`/`inflate`/`createInflate`, `deflateRawSync`, `inflateRawSync`, `brotliCompressSync`/`brotliCompress`, `brotliDecompressSync`/`brotliDecompress`, `constants` | Streaming chunk transform piping |
| `assert` | `ok`/`assert`, `strictEqual`, `notStrictEqual`, `equal`, `notEqual`, `deepStrictEqual`/`deepEqual`, `notDeepStrictEqual`/`notDeepEqual`, `match`, `doesNotMatch`, `fail`, `ifError` | `throws`/`doesNotThrow`/`rejects`/`doesNotReject`, JS `AssertionError` class |
| `timers` | `setTimeout`, `setInterval`, `setImmediate`, `clearTimeout`, `clearInterval`, `clearImmediate`, `sleepSync` | Event-loop callback drain |
| `process` | `cwd`, `chdir`, `env`, `argv`, `execPath`, `pid`, `ppid`, `platform`, `arch`, `version`, `versions`, `uptime`, `hrtime`, `memoryUsage`, `title`, `exit` | `nextTick`, `umask`, `cpuUsage`, stream objects |
| `tty` | `isatty` | `ReadStream`, `WriteStream` |
| `readline` | `cursorTo`, `clearLine`, `clearScreenDown`, `moveCursor` | `createInterface` async iterator |
| `module` | `builtinModules`, `isBuiltin`, `resolve` (`.js`/`.cjs`/`.mjs`/`.json`, `package.json` `main`/`exports`, `node_modules` walk, `NODE_PATH`), `paths`/`resolvePaths`, `createRequire`, `parseEsmImports` (OXC), local CJS `require` with `require.cache` | Static ESM module graph evaluation, `require.main`, `module.parent` |
| `vm` | `createContext` (with `microtaskMode`), `isContext`, `runInContext`, `runInNewContext`, `runInThisContext`, `createScript`/`Script`, `scriptRunInContext`, `scriptRunInNewContext`, `scriptRunInThisContext`, `scriptCreateCachedData` (real WASM bytes), `compileFunction`, `createSourceTextModule`, `createSyntheticModule`, `moduleLink`, `moduleEvaluate`, `moduleSetExport`, `moduleGetExport`, `moduleGetStatus`, `constants` | Cross-module ESM import linking inside `SourceTextModule` |
| `v8` | `getHeapStatistics`, `getHeapSpaceStatistics`, `getHeapCodeStatistics`, `serialize`/`deserialize` (binary structured clone), `setFlagsFromString`, `getHeapSnapshot`/`writeHeapSnapshot` (writes real JSON snapshot), `cachedDataVersionTag`, `isolate` | Full V8 node/edge heap graph |
| `child_process` | `spawn` (async handle + `readStdout` + `wait`), `spawnSync`, `execFileSync`, `execSync`/`exec` (real `std::process::Command` with pipes, shell, cwd, stdin, encoding) | `fork` IPC channel, `stderr` streaming, `timeout` kill |
| `worker_threads` | `isMainThread`, `threadId`, `createChannel`, `postMessage`, `receiveMessageOnPort`, `spawnWorker`, `joinWorker` (real OS threads + `mpsc`) | `Worker` EventEmitter wrapper, `SHARE_ENV` |
| `http` | `METHODS`, `STATUS_CODES`, `decode_chunked`, `get`, `request` (real `TcpStream` HTTP/1.1 client with chunked decoding), `serve_once`, `start_server_background` (persistent `TcpListener` accept loop running JS handler in isolated `js2wasm` `Session`) | `res.writeHead`/`res.write` streaming API, keep-alive pool |
| `https` | Explicit error reporting missing TLS backend | No TLS crate (`rustls`/`native-tls`/`openssl`/`webpki`) in offline cache |
| `net` | `isIP`, `isIPv4`, `isIPv6` | `Socket`, `Server`, `createConnection` |
| `tls` | `DEFAULT_ECDH_CURVE`, `DEFAULT_MIN_VERSION`, `DEFAULT_MAX_VERSION`, `rootCertificates` | No TLS crate in offline cache |
| `async_hooks` | `executionAsyncId`, `triggerAsyncId` | `AsyncLocalStorage`, `AsyncResource`, `createHook` |
| `diagnostics_channel` | `channel`, `hasSubscribers`, `subscribe` (callback slot), `unsubscribe`, `publish` (real JS closure dispatch) | `tracingChannel` |
| `perf_hooks` | `now`, `timeOrigin`, `mark`, `measure`, `getEntries`, `getEntriesByName`, `getEntriesByType`, `clearMarks`, `clearMeasures` | `PerformanceObserver` |
| `repl` | `builtinModules`, `REPL_MODE_SLOPPY`, `REPL_MODE_STRICT` | Programmatic `repl.start()` |
| `inspector` | `url`, `close`, `waitForDebugger` | CDP `Session` |
| `cluster` | `isPrimary`, `isMaster`, `isWorker`, `workers` | Multi-process `fork` |
| `dgram` | `bind`, `send`, `recv`, `close` (real `std::net::UdpSocket`) | EventEmitter message callbacks |
| `dns` | `lookup`, `resolve`, `resolve4`, `resolve6`, `reverse` (`libc::getnameinfo`), `getServers` (real OS `ToSocketAddrs` + `/etc/resolv.conf`) | TXT/MX/SRV/NS/CNAME queries |

## Offline crate dependencies

All dependencies resolve from `~/.cargo/registry/cache` with `--offline`:

- `js2wasm` (path `../js2wasm`)
- `js2wasm_runner` (path `../js2wasm_runner`)
- `cranelift-codegen`, `cranelift-frontend`, `cranelift-jit`, `cranelift-module`, `cranelift-native` (`=0.138.1`)
- `oxc` (`=0.158.0`, features `["ast_visit"]`)
- `libc = "0.2"`
- `serde = { version = "1.0", features = ["derive"] }`
- `serde_json = "1.0"`
- `sha2 = "0.10.9"`, `hmac = "0.12.1"`, `digest = "0.10.7"`
- `flate2 = "1.1.11"`, `brotli = "=7.0.0"`
- `base64 = "0.22.1"`, `hex = "0.4.3"`
- `getrandom = "=0.2.17"`, `uuid` omitted (RFC 4122 v4 implemented directly in `crypto.rs`)
- `percent-encoding = "=2.3.2"`
- `regex = "=1.13.2"`
