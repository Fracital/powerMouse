# Node.js compatibility matrix (`js2wasm_cli`)

Last updated: 2026-12-22.

This matrix tracks Node.js API parity in `rust/js2wasm_cli` (backed by `js2wasm` OXC-to-MVP-WASM and `cranelift-jit 0.138.1`, with zero V8 and zero `libnode`). Both `node:<name>` and bare `<name>` specifiers are accepted by `require()`.

Status key:

- **Works**: core use cases run end to end against real Rust/OS implementations.
- **Partial**: key functions work, but some Node.js APIs or async/streaming surfaces are not yet wired.
- **Not yet**: stubbed or returns an explicit error because a required backend is absent from the offline build.

## REPL and CLI surface

| Feature | Status | Notes |
| --- | --- | --- |
| Interactive prompts (`> `, `... `) | Works | Exact Node prompts with delimiter + OXC multiline detection. |
| Raw-mode line editor | Works | `libc` termios when `isatty(0)`: arrows, Home/End, Ctrl-A/E/K/U/W/C/D/L, Tab; clean piped stdin fallback. |
| History persistence | Works | Saved to `~/.js2wasm_repl_history` or `$NODE_REPL_HISTORY`. |
| Dot-commands | Works | `.exit`, `.help`, `.break`, `.clear`, `.editor`, `.history`, `.load`, `.save`. |
| `_` last result & `globalThis` | Works | Updated on each expression statement; shared session globals map. |
| Node CLI flag & env tolerance | Works | Ignores `--experimental-*`, `--no-warnings`, `--trace-*`, `--inspect*`, `--max-old-space-size`; reads `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_HISTORY`. |
| `console.*` | Works | `log`, `info`, `warn`, `error`, `debug`, `trace`, `dir`, `table`, `group`, `groupCollapsed`, `groupEnd`, `time`, `timeLog`, `timeEnd`, `count`, `countReset`, `assert`, `clear`. |

## Core modules

| Module | Status | What works today | Missing / not yet |
| --- | --- | --- | --- |
| `node:assert` | Partial | `ok`/`assert`, `strictEqual`, `notStrictEqual`, `equal`, `notEqual`, `deepStrictEqual`/`deepEqual`, `notDeepStrictEqual`/`notDeepEqual`, `match`, `doesNotMatch`, `fail`, `ifError`. | `throws`, `doesNotThrow`, `rejects`, `doesNotReject`, JS `AssertionError` class. |
| `node:async_hooks` | Partial | `executionAsyncId`, `triggerAsyncId`. | `AsyncLocalStorage`, `AsyncResource`, `createHook`. |
| `node:buffer` | Works | `poolSize`, `from`, `alloc`, `allocUnsafe`, `concat`, `byteLength`, `isBuffer`, `compare`, `toString`, `equals`, `slice`/`subarray`, `indexOf`, `includes`, `swap16`/`32`/`64`, `readUInt8`/`16LE`/`16BE`/`32LE`/`32BE`, `readFloatLE`/`BE`, `readDoubleLE`/`BE`, `writeUInt8`/`16LE`/`32LE`. | `writeUInt16BE`, `writeUInt32BE`, `writeFloat*` dispatch arms. |
| `node:child_process` | Partial | `spawn` (async handle + `readStdout` + `wait`), `spawnSync`, `execFileSync`, `execSync`/`exec` (real `std::process::Command` with pipes, shell, cwd, stdin, encoding, JS callback). | `fork` IPC channel, `stderr` streaming, `timeout` kill. |
| `node:cluster` | Partial | `isPrimary`, `isMaster`, `isWorker`, `workers`. | Multi-process `fork`. |
| `node:crypto` | Works | `randomUUID` (RFC 4122 v4), `randomBytes`, `randomInt`, `timingSafeEqual`, `getHashes`, `createHash`/`createHmac` (`update`/`digest`), `hash` (`md5`, `sha1`, `sha256`, `sha384`, `sha512`), `hmac`, `pbkdf2Sync`, pure-Rust `aes-128-cbc` / `aes-256-cbc` (`createCipheriv`/`createDecipheriv`), pure-Rust `aes-256-gcm` (Rust API verified byte-for-byte vs Node OpenSSL). | `generateKeyPairSync` (no RSA/EC crate in offline cache; returns explicit error); JS dispatch arm for `aes-256-gcm`. |
| `node:dgram` | Partial | `bind`, `send`, `recv`, `close` backed by real `std::net::UdpSocket`. | EventEmitter message callbacks. |
| `node:diagnostics_channel` | Works | `channel`, `hasSubscribers`, `subscribe`, `unsubscribe`, `publish` (invokes real JS closures). | `tracingChannel`. |
| `node:dns` | Partial | `lookup`, `resolve`, `resolve4`, `resolve6`, `reverse` (`libc::getnameinfo`), `getServers` (real OS `ToSocketAddrs` + `/etc/resolv.conf`). | `TXT`, `MX`, `SRV`, `NS`, `CNAME` record queries. |
| `node:events` | Works | `create`, `on`/`addListener`, `once`, `prependListener`, `off`/`removeListener`, `removeAllListeners`, `emit` (invokes JS arrow/function callbacks; throws on unhandled `'error'`), `listeners`, `listenerCount`, `eventNames`, `setMaxListeners`, `getMaxListeners`, `defaultMaxListeners`. | Class-based `new EventEmitter()` subclassing. |
| `node:fs` | Partial | `readFileSync`/`readFile`, `writeFileSync`/`writeFile`, `appendFileSync`/`appendFile`, `existsSync`, `statSync`/`stat`, `lstatSync`/`lstat`, `readdirSync`/`readdir` (`withFileTypes`), `readdirWithFileTypes`, `mkdirSync`/`mkdir` (`recursive`), `rmSync`/`rm` (`recursive`/`force`), `rmdirSync`, `unlinkSync`/`unlink`, `renameSync`, `copyFileSync`, `realpathSync`, `accessSync`, `openSync`, `readSync`, `writeSync`, `closeSync`, `createReadStream`, `createWriteStream`, `pipeStream`, `watchPoll`. | True non-blocking OS async I/O loop, `inotify` watcher. |
| `node:http` | Partial | `METHODS`, `STATUS_CODES`, `decode_chunked`, `get`, `request` (real `TcpStream` HTTP/1.1 client with chunked decoding); Rust API `serve_once` and `start_server_background` (persistent `TcpListener` running JS handlers in isolated `Session`s). | JS `http.createServer`, `res.writeHead`/`res.write` streaming API, keep-alive pool. |
| `node:https` | Not yet | Returns an explicit error stating that no TLS backend is compiled in. | No TLS crate (`rustls`/`native-tls`/`openssl`) in offline cache. |
| `node:inspector` | Partial | `url`, `close`, `waitForDebugger`. | Chrome DevTools Protocol `Session`. |
| `node:module` | Partial | `builtinModules`, `isBuiltin`, `resolve` (`.js`/`.cjs`/`.mjs`/`.json`, `package.json` `main`/`exports`, `node_modules` walk, `NODE_PATH`), `paths`/`resolvePaths`, `createRequire`, `parseEsmImports` (OXC), local CJS `require` with `require.cache`. | Static ESM module graph evaluation, `require.main`, `module.parent`. |
| `node:net` | Partial | `isIP`, `isIPv4`, `isIPv6`. | `Socket`, `Server`, `createConnection`. |
| `node:os` | Works | `platform`, `arch`, `machine`, `homedir`, `tmpdir`, `hostname`, `totalmem`, `freemem`, `uptime`, `loadavg`, `cpus`, `networkInterfaces` (`libc::getifaddrs` IPv4/IPv6), `userInfo`, `endianness`, `type`, `release`, `EOL`, `devNull`, `constants` (POSIX `signals`/`errno`). | MAC, netmask, and CIDR fields in `networkInterfaces`. |
| `node:path` | Works | `join`, `resolve`, `normalize`, `basename`, `dirname`, `extname`, `isAbsolute`, `relative`, `parse`, `format`, `sep`, `delimiter`. | `path.win32` / `path.posix` sub-namespaces. |
| `node:perf_hooks` | Works | `now`, `timeOrigin`, `mark`, `measure`, `getEntries`, `getEntriesByName`, `getEntriesByType`, `clearMarks`, `clearMeasures`. | `PerformanceObserver`. |
| `node:process` | Partial | `cwd`, `chdir`, `env`, `argv`, `execPath`, `pid`, `ppid`, `platform`, `arch`, `version`, `versions`, `uptime`, `hrtime`, `memoryUsage`, `title`, `exit`. | `nextTick`, `umask`, `cpuUsage`, stdio stream objects. |
| `node:querystring` | Works | `parse`/`decode`, `stringify`/`encode`, `escape`, `unescape`. | Custom `maxKeys`. |
| `node:readline` | Partial | `cursorTo`, `clearLine`, `clearScreenDown`, `moveCursor`. | `createInterface` async iterator. |
| `node:repl` | Partial | `builtinModules`, `REPL_MODE_SLOPPY`, `REPL_MODE_STRICT`. | Programmatic `repl.start()`. |
| `node:string_decoder` | Works | `create`, `write`, `end` (multi-byte UTF-8 buffering across chunks). | Non-UTF-8 encodings. |
| `node:timers` | Partial | `setTimeout`, `setInterval`, `setImmediate`, `clearTimeout`, `clearInterval`, `clearImmediate`, `queueMicrotask`, `sleepSync` (drains via `Session::run_event_loop`). | Automatic CLI exit-time event-loop drain for background timers. |
| `node:tls` | Not yet | Constants only: `DEFAULT_ECDH_CURVE`, `DEFAULT_MIN_VERSION`, `DEFAULT_MAX_VERSION`, `rootCertificates`. | TLS sockets (no TLS crate in offline cache). |
| `node:tty` | Partial | `isatty`. | `ReadStream`, `WriteStream`. |
| `node:url` | Partial | `parse` (full `URL` fields), `URLSearchParams` store (`create_search_params`, `params_append`/`set`/`get`/`get_all`/`delete`/`sort`/`to_string`), `fileURLToPath`, `pathToFileURL`, `domainToASCII`. | `URL.searchParams` JS object wiring, IDNA punycode. |
| `node:util` | Partial | `inspect` (with ANSI colors in `inspect_with_colors`), `format` (`%s`/`%d`/`%i`/`%f`/`%j`/`%o`/`%O`/`%%`), `isDeepStrictEqual`, `types.is*`, `TextEncoder.encode`, `TextDecoder.decode`. | `promisify`, `callbackify`, `inherits`, `deprecate`. |
| `node:v8` | Partial | `getHeapStatistics`, `getHeapSpaceStatistics`, `getHeapCodeStatistics`, `serialize`/`deserialize` (binary structured clone), `setFlagsFromString`, `getHeapSnapshot`/`writeHeapSnapshot` (writes JSON snapshot), `cachedDataVersionTag`, `isolate`. | Full V8 node/edge heap graph. |
| `node:vm` | Works | `createContext` (with `microtaskMode`), `isContext`, `runInContext`, `runInNewContext`, `runInThisContext`, `createScript`/`Script`, `scriptRunInContext`, `scriptRunInNewContext`, `scriptRunInThisContext`, `scriptCreateCachedData` (real `\0asm` WASM bytes), `compileFunction`, `createSourceTextModule`, `createSyntheticModule`, `moduleLink`, `moduleEvaluate`, `moduleSetExport`, `moduleGetExport`, `moduleGetStatus`, `constants`. | Cross-module ESM import linking inside `SourceTextModule`. |
| `node:worker_threads` | Partial | `isMainThread`, `threadId`, `createChannel`, `postMessage`, `receiveMessageOnPort`, `spawnWorker`, `joinWorker` (real OS threads + `mpsc`). | `Worker` EventEmitter class wrapper, `SHARE_ENV`. |
| `node:zlib` | Works | `gzipSync`/`gzip`/`createGzip`, `gunzipSync`/`gunzip`/`createGunzip`, `deflateSync`/`deflate`/`createDeflate`, `inflateSync`/`inflate`/`createInflate`, `deflateRawSync`, `inflateRawSync`, `brotliCompressSync`/`brotliCompress`, `brotliDecompressSync`/`brotliDecompress`, `constants`. | Streaming chunk transform piping. |
