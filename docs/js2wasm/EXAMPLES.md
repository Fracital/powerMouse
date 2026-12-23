# `@sysce/js2wasm` examples gallery

Every snippet below was executed on 2026-12-22 against `rust/js2wasm_cli/target/debug/js2wasm` (and `cargo test --manifest-path rust/js2wasm_cli/Cargo.toml --offline` for Rust-side server/GCM APIs). Every output block is verbatim.

## 1. Arithmetic and NaN-boxed values

```js
const a = 20 + 22;
const b = 0.1 + 0.2;
const ok = a === 42;
const empty = null;
let unset;
console.log(
	'int:',
	a,
	'float:',
	b,
	'bool:',
	ok,
	'null:',
	empty,
	'undef:',
	unset,
);
```

Line by line:

- `const a = 20 + 22;` and `const b = 0.1 + 0.2;` store IEEE 754 `f64` bit patterns directly in 64-bit WASM `i64` locals.
- `const ok = a === 42;` produces `VAL_TRUE` (`0xfff8_0003_0000_0001`).
- `const empty = null;` produces `VAL_NULL` (`0xfff8_0002_0000_0000`).
- `let unset;` initializes to `VAL_UNDEF` (`0xfff8_0001_0000_0000`).
- `console.log(...)` decodes each 64-bit NaN-boxed value through `js2wasm_cli::value::decode_wasm_val`.

Command and real output:

```sh
js2wasm -e 'const a = 20 + 22; const b = 0.1 + 0.2; const ok = a === 42; const empty = null; let unset; console.log("int:", a, "float:", b, "bool:", ok, "null:", empty, "undef:", unset);'
```

```text
int: 42 float: 0.3 bool: true null: null undef: undefined
```

## 2. Strings and string helpers

In `js2wasm`, string primitives carry `.length`, `+` concatenation, and template literals directly in WASM linear memory (`HEAP_TAG_STR`). For byte-level search, encoding conversion, and multi-byte UTF-8 streaming, use `Buffer` and `node:string_decoder`.

```js
const name = 'js2wasm';
const msg = `hello, ${name}!`;
console.log('msg:', msg, 'len:', msg.length);
const buf = Buffer.from(msg, 'utf8');
console.log('hex:', Buffer.toString(buf, 'hex'));
console.log('indexOf wasm:', Buffer.indexOf(buf, 'wasm', 0));
const sd = require('node:string_decoder');
const dec = sd.create('utf8');
console.log(
	'decoded:',
	sd.write(dec, [0xf0, 0x9f]) + sd.write(dec, [0x92, 0x9c]) + sd.end(dec),
);
```

Line by line:

- ``const msg = `hello, ${name}!`;`` builds a new `HEAP_TAG_STR` in linear memory via the compiler's string builder.
- `msg.length` reads the `u32` byte length at `addr + 4`.
- `Buffer.from(msg, "utf8")` encodes the string to a byte array; `Buffer.toString(buf, "hex")` formats it as hex; `Buffer.indexOf(buf, "wasm", 0)` returns the byte offset (`10`).
- `sd.create("utf8")` buffers incomplete UTF-8 sequences (`[0xf0, 0x9f]` followed by `[0x92, 0x9c]`) until a full 4-byte code point completes.

Real output:

```text
msg: hello, js2wasm! len: 15
hex: 68656c6c6f2c206a73327761736d21
indexOf wasm: 10
decoded: 💜
```

## 3. Closures and callbacks

```js
function makeCounter(start) {
	let n = start;
	return function (step) {
		n = n + step;
		return n;
	};
}
const inc = makeCounter(10);
console.log(inc(1), inc(5), inc(26));
```

Line by line:

- `makeCounter` allocates a `HEAP_TAG_ENV` object on the linear-memory heap holding `n = 10`.
- The returned inner function is a `HEAP_TAG_CLOSURE` pointing to its `funcref` table slot and the captured `HEAP_TAG_ENV`.
- Each call `inc(step)` mutates `n` inside the shared environment and returns the updated `f64`.

Real output:

```text
11 16 42
```

## 4. `require()` of a local CommonJS module and JSON

Create `math_helper.js`:

```js
module.exports = { base: 40, label: 'from-local-cjs' };
```

Create `config.json`:

```json
{ "engine": "js2wasm", "version": "0.6.9" }
```

Create `main_req.js`:

```js
const helper = require('./math_helper');
const cfg = require('./config.json');
console.log('label:', helper.label, 'sum:', helper.base + 2);
console.log('engine:', cfg.engine, 'version:', cfg.version);
```

Line by line:

- `require('./math_helper')` resolves `.js` relative to the script's directory (`Session::set_base_dir`), compiles and evaluates it once, and caches `module.exports` in `require_cache`.
- `require('./config.json')` parses the JSON file directly into a JS object.

Command and real output:

```sh
js2wasm run main_req.js
```

```text
label: from-local-cjs sum: 42
engine: js2wasm version: 0.6.9
```

## 5. `node:fs` sync and async

```js
const fs = require('node:fs');
fs.writeFileSync('demo.txt', 'line1\nline2\n');
const text = fs.readFileSync('demo.txt', 'utf8');
const st = fs.statSync('demo.txt');
console.log('sync size:', st.size, 'exists:', fs.existsSync('demo.txt'));
fs.readFile('demo.txt', 'utf8', (err, data) =>
	console.log('async err:', err, 'bytes:', data.length),
);
fs.unlinkSync('demo.txt');
console.log('after unlink:', fs.existsSync('demo.txt'));
```

Line by line:

- `writeFileSync`, `readFileSync`, `statSync`, and `existsSync` execute synchronously against `std::fs`.
- `fs.readFile(..., callback)` reads the file immediately and queues the JS arrow closure onto `Session`'s pending callback queue, which drains right after the top-level script finishes (so `after unlink: false` prints before `async err: null bytes: 12`).

Real output:

```text
sync size: 12 exists: true
after unlink: false
async err: null bytes: 12
```

## 6. `node:path`

```js
const path = require('node:path');
const full = path.join('/srv', 'app', '..', 'js2wasm', 'index.js');
console.log('join:', full);
console.log('dirname:', path.dirname(full));
console.log('basename:', path.basename(full, '.js'));
console.log('extname:', path.extname(full));
console.log('relative:', path.relative('/srv/js2wasm', '/srv/docs/README.md'));
```

Line by line:

- `path.join` normalizes `..` segments and joins with `/`.
- `dirname`, `basename` (with optional suffix stripping), `extname`, and `relative` follow POSIX path rules in `rust/js2wasm_cli/src/node/path.rs`.

Real output:

```text
join: /srv/js2wasm/index.js
dirname: /srv/js2wasm
basename: index
extname: .js
relative: ../docs/README.md
```

## 7. `node:crypto` hashing and AES-CBC / AES-256-GCM

```js
const crypto = require('node:crypto');
console.log('sha256:', crypto.hash('sha256', 'hello', 'hex'));
console.log('hmac:', crypto.hmac('sha256', 'key', 'hello', 'hex'));

const key128 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const iv = Buffer.from('a0a1a2a3a4a5a6a7a8a9aaabacadaeaf', 'hex');
const ct128 = crypto.createCipheriv(
	'aes-128-cbc',
	key128,
	iv,
	'hello js2wasm aes!',
);
console.log('ct_hex:', Buffer.toString(ct128, 'hex'));
const pt128 = crypto.createDecipheriv('aes-128-cbc', key128, iv, ct128);
console.log('pt:', Buffer.toString(pt128, 'utf8'));
```

Line by line:

- `crypto.hash` and `crypto.hmac` run pure-Rust SHA-256 / HMAC-SHA256 (`sha2` and `hmac` crates).
- `crypto.createCipheriv` and `crypto.createDecipheriv` run the pure-Rust FIPS 197 AES-128-CBC and AES-256-CBC implementation with PKCS#7 padding (`rust/js2wasm_cli/src/node/crypto.rs`).

Real output (AES-128-CBC):

```text
sha256: 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
hmac: 9307b3b915efb5171ff14d8cb55fbcc798c6c0ef1456d66ded1a6aa723a58b7b
ct_hex: b682e362ec522337bf54a41bc09f085368514b3eb378ba4bee6a6580ce4ca1eb
pt: hello js2wasm aes!
```

Real output for `aes-256-cbc` (with 32-byte key `0001..1f`):

```text
aes256_ct: e8cae4a68bcd9f727f9c9b10e294a5e50691f5eaad3256769679374869564b1b
aes256_pt: hello js2wasm aes!
```

**AES-256-GCM note**: pure-Rust NIST SP 800-38D AES-256-GCM is implemented in `js2wasm_cli::node::crypto::{aes_256_gcm_encrypt, aes_256_gcm_decrypt}` and verified byte-for-byte against Node OpenSSL in `rust/js2wasm_cli/tests/node_parity.rs` (`batch_aes_256_gcm_http_bg_server_and_cp_exec_cb`: ciphertext `8e7d10412aeb68cc5012e6a06a5aa7bd1d8d`, tag `3ad30514d378019e855f2a29fbb14f57`), though it does not yet have a JS `crypto.call` dispatch arm.

## 8. `node:child_process`

```js
const cp = require('node:child_process');
const res = cp.spawnSync('/bin/echo', ['hello', 'from', 'spawnSync'], {
	encoding: 'utf8',
});
console.log('status:', res.status, 'stdout:', res.stdout);
cp.exec('/bin/echo hello-from-exec', (err, stdout) =>
	console.log('exec err:', err, 'out:', stdout),
);
```

Line by line:

- `cp.spawnSync` runs `/bin/echo` via `std::process::Command` and returns `{ status, stdout, stderr, pid }`.
- `cp.exec` runs the command via `/bin/sh -c` and invokes the JS callback with `(err, stdout, stderr)`.

Real output:

```text
status: 0 stdout: hello from spawnSync

exec err: null out: hello-from-exec

```

## 9. `node:events`

```js
const events = require('node:events');
const em = events.create();
events.on(em, 'tick', (v) => console.log('on tick:', v));
events.once(em, 'tick', (v) => console.log('once tick:', v));
console.log('count before:', events.listenerCount(em, 'tick'));
events.emit(em, 'tick', 'first');
events.emit(em, 'tick', 'second');
console.log('count after:', events.listenerCount(em, 'tick'));
```

Line by line:

- `events.create()` returns an integer emitter ID stored in `node::events`.
- `events.on` registers a persistent listener; `events.once` removes itself after the first `emit`.
- `listenerCount` drops from `2` to `1` after `"first"` fires; the queued callbacks execute in emission order.

Real output:

```text
count before: 2
count after: 1
on tick: first
once tick: first
on tick: second
```

## 10. `node:vm` with a sandboxed context

```js
const vm = require('node:vm');
const ctx = vm.createContext({ base: 40 });
const r1 = vm.runInContext('base + 2', ctx, 'calc.js');
const r2 = vm.runInNewContext('x * 6', { x: 7 }, 'new.js');
const sc = vm.createScript('base * 2', 'double.js');
const r3 = vm.scriptRunInContext(sc, ctx);
console.log('isContext:', vm.isContext(ctx), 'r1:', r1, 'r2:', r2, 'r3:', r3);
```

Line by line:

- `vm.createContext({ base: 40 })` allocates an isolated `Session` seeded with `base = 40`.
- `vm.runInContext` evaluates inside that isolated context without leaking into the caller's globals.
- `vm.createScript` stores the script source (and can emit raw `\0asm` cached bytes via `vm.scriptCreateCachedData(sc)`) and runs it against `ctx`.

Real output:

```text
isContext: true r1: 42 r2: 42 r3: 80
```

## 11. `node:worker_threads`

```js
const wt = require('node:worker_threads');
console.log('isMainThread:', wt.isMainThread(), 'threadId:', wt.threadId());
const ch = wt.createChannel();
wt.postMessage(ch.port1, 'ping-from-main');
const msg = wt.receiveMessageOnPort(ch.port2);
console.log('channel msg:', msg.message);
const wid = wt.spawnWorker('6 * 7');
const out = wt.joinWorker(wid);
console.log('worker result:', out);
```

Line by line:

- `wt.createChannel()` creates a paired Rust `mpsc` channel (`port1`, `port2`).
- `wt.postMessage` / `wt.receiveMessageOnPort` pass structured `JsVal` messages across ports.
- `wt.spawnWorker("6 * 7")` spawns a real OS thread running an isolated `js2wasm` `Session`, and `wt.joinWorker(wid)` blocks for its return value (`42`).

Real output:

```text
isMainThread: true threadId: 0
channel msg: ping-from-main
worker result: 42
```

## 12. `node:http` with a real HTTP/1.1 server

`node:http` in `js2wasm_cli` provides a real `TcpStream` HTTP/1.1 client (`http.get` / `http.request`) callable from JS, plus a persistent `TcpListener` server (`js2wasm_cli::node::http::start_server_background`) in Rust that runs a JS request handler inside an isolated `js2wasm` `Session`.

Client call from JS against a local HTTP/1.1 server listening on `127.0.0.1:<port>`:

```js
const http = require('node:http');
const res = http.get('http://127.0.0.1:42207/ping');
console.log('status:', res.statusCode, 'body:', res.body);
```

Real output (tested against a live loopback HTTP/1.1 server responding `hello from GET /ping`):

```text
status: 200 body: hello from GET /ping
```

In Rust (`rust/js2wasm_cli/tests/node_parity.rs:575-586`), `start_server_background` binds a real `TcpListener` and executes a JS closure per request inside `js2wasm`:

```rust
let (addr, stop, handle) = node::http::start_server_background(
    "127.0.0.1:0",
    "(method, path) => method + ' ' + path + ' => ok'".to_owned(),
)?;
let r1 = node::http::http_request_sync("GET", &format!("http://{addr}/first"))?;
// r1.get("statusCode") == 200, r1.get("body") == "GET /first => ok"
stop.store(true, std::sync::atomic::Ordering::SeqCst);
handle.join().unwrap();
```

## 13. Interactive `js2wasm` REPL commands

Piping commands into `js2wasm` exercises persistent session state, `_` last-result tracking, and dot-commands:

```sh
printf 'const x = 21\nx * 2\n_ + 8\n.help\n.clear\n.exit\n' | js2wasm
```

Real output:

```text
> undefined
> 42
> 50
> .break    Sometimes you get stuck, this gets you out
.clear    Alias for .break (and resets context)
.editor   Enter editor mode (Ctrl+D to finish, Ctrl+C to cancel)
.exit     Exit the REPL
.help     Print this help message
.history  Show command history
.load     Load JS from a file into the REPL session
.save     Save all evaluated commands in this REPL session to a file

> Clearing context...
>
```

## 14. Running a script from the CLI

Create `hello.js`:

```js
const who = 'world';
console.log('hello, ' + who + '!');
```

Run with `js2wasm run` (or `js2wasm hello.js`) and evaluate inline expressions with `-p`:

```sh
js2wasm -p "6 * 7"
js2wasm run hello.js
```

Real output:

```text
42
hello, world!
```
