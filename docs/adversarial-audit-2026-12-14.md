# Adversarial security, JIT, and performance audit (2026-12-14)

Scope:

- `src/realm/{StompRealm.ts,StompVM.ts,membrane.ts,environment.ts,BytecodeEngine.ts}`
- `src/vdom/{VirtualDOM.ts,SelectorEngine.ts,ScopedCSS.ts,MutationRing.ts,ViewportHost.ts,WorkerPool.ts,OfflineBrowser.ts}`
- `src/devtools/{CDPBridge.ts,domains/*.ts}`

Executable PoC and regression suite: `test/adversarial/stompAdversarial.test.mjs` (26/26 tests passing against `dist/{realm,vdom,devtools}.mjs` on 2026-12-15).

## Verified passing defenses

- `CallableMembrane` (`src/realm/membrane.ts:147-182, 256-354`): blocks raw object returns and arguments across `StompRealm` boundaries, wraps cross-realm errors as host `TypeError` instances without leaking prototypes, and rejects calls after `dispose()`.
- `StompRealm.dispose()` (`src/realm/StompRealm.ts:1165-1174`) and `RealmEnvironment.dispose()` (`src/realm/environment.ts:863-905`): cancels active timers, intervals, animation frames, in-flight `AbortController` fetches, and queued microtasks.
- `deserializeEstg()` header validation (`src/realm/BytecodeEngine.ts:2835-2880`): rejects truncated headers (< 56 bytes), invalid `ESTG` magic, mismatched version, source length mismatch, SHA-256 source mismatch, and single-bit payload tampering via the trailing FNV32 checksum.
- `VirtualNode.assertSameDocument()` (`src/vdom/VirtualDOM.ts:538-562`): blocks cross-document node insertion and ancestor cycles.
- `ViewportHost` baseline guards (`src/vdom/ViewportHost.ts:400-447`): remaps `script`, `iframe`, `object`, `embed` to `<template>`, strips `on*` event handler attributes, and blocks overwriting `data-stomp-nid`.

---

## CRITICAL findings

### CRIT-1: `BytecodeEngine` allocates host-realm objects, enabling full host sandbox escape in `StompVM`

- **Location:** `src/realm/BytecodeEngine.ts:3053-3061, 3226, 3233, 3251`; `src/realm/StompVM.ts:371-386`
- **Root cause:** In `StompVM.Script.runInContext()`, default `executionMode: 'tiered'` (and `'bytecode'`) runs guest code inside `BytecodeEngine` on the host JS engine, passing `record.vmGlobalThis` as `env`. `OP.MAKE_OBJECT` (`{}`), `OP.MAKE_ARRAY` (`new Array`), `OP.MAKE_CLOSURE` (host arrow function), and Tier 2 `#tryPromoteJit()` (`new Function(...)`) all allocate objects and functions in the **host** realm instead of the `node:vm` context.
- **Repro:** `StompVM.runInContext('var f = ({}).constructor.constructor; f("return typeof process")();', createContext(Object.create(null), { isolationMode: 'vm' }))` returns `'object'` (full host `process` access).
- **Fix:** Allocate `MAKE_OBJECT`, `MAKE_ARRAY`, `MAKE_CLOSURE`, and errors using the target realm's intrinsics (`env.Object`, `env.Array`, `env.TypeError`), and compile Tier 2 JIT functions inside the target `vm` context (`new vm.Script` / `env.Function`) rather than host `new Function`.

### CRIT-2: Crafted ESTG v1 `cachedData` injects arbitrary host JS via `jitSource` on Tier 2 promotion

- **Location:** `src/realm/BytecodeEngine.ts:2880, 2927, 3053-3058`
- **Root cause:** `deserializeEstg(raw, expectedSource)` checks SHA-256 of `expectedSource` and a non-cryptographic FNV32 trailer over `rawPayload` (which any attacker can recompute). It then trusts `jitSource = r.str()` from the binary payload without verifying it was derived from `expectedSource` or the bytecode. When `rt.hotness >= hotThreshold`, `#tryPromoteJit()` runs `new Function('__stomp_env__', rt.fn.jitSource)` in the host realm.
- **Repro:** Take a valid ESTG buffer for `var a = 1; a + 1;`, replace `functions[0].jitSource` with `'return "PWNED:" + typeof process;'`, re-serialize with `serializeEstg`, pass to `deserializeEstg(crafted, 'var a = 1; a + 1;')`, and call `engine.execute(env)` twice. Call 1 returns `2`; call 2 returns `'PWNED:object'`.
- **Fix:** Never deserialize executable `jitSource` from untrusted `cachedData`. Regenerate `jitSource` deterministically from validated bytecode/AST at promotion time (or HMAC-sign ESTG buffers with a per-process secret key and execute JIT code inside the target realm).

### CRIT-3: `StompRealm` `vm` mode `fetch().arrayBuffer()` leaks host `ArrayBuffer` into guest realm

- **Location:** `src/realm/StompRealm.ts:347-349, 500-505`
- **Root cause:** `createEnvironmentBridge().fetchAsync` passes the host `ArrayBuffer` from `resp.arrayBuffer()` directly into the realm's `resolve` callback. Guest code receives a host-realm `ArrayBuffer` whose `ab.constructor.constructor` is the host `Function` constructor.
- **Repro:** Inside a `vm`-mode `StompRealm`, call `fetch(url).then(r => r.arrayBuffer()).then(ab => ab.constructor.constructor('return typeof process')())` -> returns `'object'`.
- **Fix:** Copy bytes into a realm-allocated `ArrayBuffer` inside `REALM_ENV_INSTALLER_SOURCE` (e.g. copy via primitive byte reads or construct `new RealmUint8Array(len)` inside the realm and copy from a host-side byte-copy helper that only exchanges numbers/primitives).

### CRIT-4: `StompVM.createContext({})` passes a host-prototype sandbox to `node:vm`

- **Location:** `src/realm/StompVM.ts:101-114`; `src/realm/StompRealm.ts:593-594`
- **Root cause:** Default `sandbox = {}` has `Object.prototype` from the host realm. Passing a host-prototype object to `vm.createContext(sandbox)` exposes host `Object.prototype` on the context's global object (`this.constructor.constructor` -> host `Function`), even in `executionMode: 'native'`.
- **Repro:** `StompVM.runInContext('this.constructor.constructor("return typeof process")()', createContext({}, { isolationMode: 'vm' }), { executionMode: 'native' })` returns `'object'`.
- **Fix:** Default `sandbox` to `Object.create(null)`, and when callers pass an object with a non-null prototype, clone own properties onto a null-prototype backing object or warn/reject host-prototype sandboxes.

### CRIT-5: `StompRealm` `compartment` mode leaks host `globalThis` and allows host prototype pollution

- **Location:** `src/realm/StompRealm.ts:696-824`
- **Root cause:** `compartment` mode exposes direct host intrinsics (`Object`, `Function`, `eval`, `Array`, `Error`, `Promise`) in `intrinsics` and executes via `new Function('__scope__', 'with (__scope__) { return eval(...); }')`.
- **Repro:** Three independent escapes in `compartment` mode:
  1. Sloppy-mode `this`: `(function() { return typeof this.process; })()` -> `'object'`.
  2. Indirect eval: `(0, eval)('typeof process')` -> `'object'`.
  3. Constructor chain: `({}).constructor.constructor('return typeof process')()` -> `'object'`.
  4. Mutating `Object.prototype` or `Error.prepareStackTrace` mutates the host realm.
- **Fix:** Document `compartment` mode explicitly as non-adversarial namespace isolation only, or isolate untrusted Worker code in a dedicated Worker / iframe / WASM JS engine, and wrap/remove `eval` and `Function` from `intrinsics` while enforcing `'use strict'` and blocking `constructor` access on wrapped host objects.

### CRIT-6: `ViewportHost` XSS and CSS isolation bypasses via URL control chars, `xlink:href`, `data:` URLs, and raw `<style>`/`<link>`/`<base>` tags

- **Location:** `src/vdom/ViewportHost.ts:400-455, 506-522`
- **Root cause:**
  1. Line 444 checks `/^\s*javascript:/i.test(cmd.value)`. HTML URL parsing strips ASCII tabs (`\t`), newlines (`\n`, `\r`), and C0 control characters (`\x00-\x1f`) inside schemes, so `java\tscript:alert(1)` bypasses the filter.
  2. Lines 439-443 check only `href`, `src`, `action`, `formaction`, missing `xlink:href`, `srcdoc`, `data`, `poster`, `srcset`, `ping`, and missing `data:text/html` / `vbscript:` schemes.
  3. Lines 400-410 remap only `script`, `iframe`, `object`, `embed` to `<template>`. Raw `<style>`, `<link>`, `<base>`, `<meta>`, `<svg>`, `<math>`, `<foreignObject>`, `<use>`, `<animate>`, `<set>` are created directly in the ShadowRoot. A guest `<style>` or `<link rel="stylesheet">` bypasses `scopeCSS()` and the virtual network.
  4. `SET_ATTR('style', ...)` and `SET_STYLE` pass raw CSS values (including `url(https://...)` and `url(javascript:...)`) straight to the host DOM without `rewriteCssUrls()`.
  5. `CREATE_EL` does not guard against `cmd.nodeId === 0`, allowing a corrupted command stream to overwrite `rootEl` in `this.nodes`.
- **Repro:** Verified in `test/adversarial/stompAdversarial.test.mjs` test `[GAP / CRITICAL] ViewportHost XSS bypasses`.
- **Fix:**
  - Strip `[\x00-\x20]` before scheme matching, use an allowlist of safe schemes (`http:`, `https:`, `mailto:`, `tel:`, `#`, relative paths), and check all URL-bearing attributes (`href`, `xlink:href`, `src`, `action`, `formaction`, `poster`, `data`, `ping`, `srcset`, `srcdoc`).
  - Remap `style`, `link`, `base`, `meta`, `noscript`, `frame`, `frameset`, `applet`, `portal` to inert `<template>` (and block SVG `<script>`/`<animate>`/`<set>`/`<foreignObject>`/`<use>`).
  - Run `rewriteCssUrls()` on `SET_STYLE` and `SET_ATTR('style', ...)`.
  - Reject `CREATE_EL`/`CREATE_TEXT` when `cmd.nodeId === 0`.

---

## HIGH findings

### HIGH-1: Tier 2 JIT top-level `var` and `function` declarations crash or read `undefined`

- **Location:** `src/realm/BytecodeEngine.ts:2616-2632, 1722-1725, 1793-1794, 1829-1835`
- **Root cause:** `compileToBytecode()` only inserts `let`/`const` declarations into `topLocals`. Top-level `var x = 10;` and `function f() {}` are emitted as local declarations inside `new Function('__stomp_env__', ...)` while references to `x` and `f` are emitted as `__stomp_env__["x"]` and `__stomp_env__["f"]`.
- **Repro:** `var x = 10; x + 5;` returns `15` in Tier 1 and `NaN` in Tier 2. `function f() { return 7; } f();` returns `7` in Tier 1 and throws `TypeError: __stomp_env__.f is not a function` in Tier 2.
- **Fix:** Emit top-level `var` declarations as `__stomp_env__["x"] = ...;` and top-level `FuncDecl` as `__stomp_env__["f"] = function f(...) { ... };` (hoisted before statements) so Tier 2 matches Tier 1's `STORE_GLOBAL` semantics.

### HIGH-2: Tier 1 vs Tier 2 JIT semantic divergences (`??`, `NaN`/`Infinity`/`-0`, `try/finally`, `this`, AOT `* 1`)

- **Location:** `src/realm/BytecodeEngine.ts:1527-1534, 1718-1725, 2141-2165, 2285-2298, 3251`
- **Root cause:**
  1. **Nullish coalescing (`??`)** (`line 2288-2292`): emits `OP.JUMP_IF_TRUE` for `??`, making `0 ?? 42` evaluate to `42` in Tier 1 vs `0` in Tier 2.
  2. **`NaN`, `Infinity`, `-0` in Tier 2** (`line 1719-1721`): `emitJitExpr` uses `JSON.stringify(expr.value)` on AOT-folded literals. `JSON.stringify(NaN)` -> `'null'`, `JSON.stringify(Infinity)` -> `'null'`, `JSON.stringify(-0)` -> `'0'`.
  3. **`try/finally` in Tier 1** (`line 2141-2165`): `finalizer` is emitted sequentially after `afterCatch`, so `return` inside `try` skips `finally`, and an uncaught `throw` with `finally` (no `catch`) is silently swallowed.
  4. **`this` binding** (`line 1722, 3251`): `this` is parsed as `Ident('this')` -> `LOAD_GLOBAL('this')` / `__stomp_env__['this']`, so `o.get()` returns `undefined` instead of `o.v` in both tiers.
  5. **AOT `* 1` folding** (`line 1527-1534`): folds `expr * 1` -> `expr` for any `expr`, breaking `ToNumber` coercion (`"5" * 1` returns `"5"` instead of `5`).
- **Fix:**
  1. Add `OP.JUMP_IF_NOT_NULLISH` for `??`.
  2. Serialize numeric literals with `Object.is(v, -0) ? '(-0)' : Number.isNaN(v) ? 'NaN' : v === Infinity ? 'Infinity' : v === -Infinity ? '-Infinity' : String(v)`.
  3. Track pending completion records (normal/return/throw) across `try/finally` blocks.
  4. Add a `ThisExpr` AST node and pass `thisArg` into `#invokeRuntime()`.
  5. Restrict `x * 1` folding to expressions statically known to be `number`.

### HIGH-3: Infinite loop / DoS in Tier 1 `BytecodeEngine` and ignored `timeout` in `StompVM`

- **Location:** `src/realm/BytecodeEngine.ts:3148, 3405-3426`; `src/realm/StompVM.ts:371-386`
- **Root cause:** `while (pc < code.length)` has no instruction/fuel budget, no `timeout` check, and no bounds validation on `pc` jump targets (`OP.JUMP`, `OP.LOOP_BACKEDGE`, `OP.TRY_ENTER`). `StompVM.Script.runInContext(ctx, { timeout })` ignores `options.timeout` whenever `#bytecodeEngine` runs.
- **Fix:** Add an optional `maxInstructions` / `deadlineMs` budget checked at `OP.LOOP_BACKEDGE` and `OP.CALL` (and validate all jump targets `0 <= target <= code.length` during `deserializeEstg()`). Forward `options?.timeout` from `StompVM.Script.runInContext()` to `BytecodeEngine.execute()`.

### HIGH-4: Crafted ESTG binary causes fatal V8 OOM crash (`icSiteCount`) and `fnCount = 0` crash

- **Location:** `src/realm/BytecodeEngine.ts:2890-2940, 3010-3016, 3106`
- **Root cause:** `deserializeEstg()` reads `icSiteCount` (and `fnCount`, `paramCount`, `localCount`, `upCount`, `gCount`, `cCount`, `smCount`) as unbounded `u32` values. Setting `icSiteCount = 0xffffffff` in a ~100-byte binary passes `deserializeEstg()` and causes `new Array(0xffffffff).fill(null)` in `new BytecodeEngine()` to fatally OOM-crash the V8 process (`FATAL ERROR: invalid table size Allocation failed`). Setting `fnCount = 0` passes `deserializeEstg()` and crashes `execute()` with `TypeError: Cannot read properties of undefined (reading 'fn')`.
- **Fix:** Enforce strict upper bounds in `deserializeEstg()` (e.g., `fnCount >= 1 && fnCount <= 65536`, `icSiteCount <= code.length`, `paramCount/localCount/upCount/gCount/cCount <= 65536`) and verify bytecode operand indices (`constants`, `locals`, `upvalues`, `freeGlobals`, `functions`) before returning the module.

### HIGH-5: `ScopedCSS` allows `:host-context()` host probing, `</style>` breakout, `url(javascript:...)`, and CSS escape bypasses

- **Location:** `src/vdom/ScopedCSS.ts:280-283, 385-422, 428-526, 669-700`
- **Root cause:**
  1. `:host-context(...)` and `:host(...)` are left untouched, letting guest CSS probe classes/attributes on host document ancestors outside the ShadowRoot.
  2. `defaultResolveUrl()` passes `javascript:` and `data:` URLs through to `url("...")`, and unquoted `url(javascript:alert(1))` with inner parens is mangled or left raw.
  3. CSS hex escapes (`\68 tml`, `:\72 oot`, `u\72 l(...)`, `@\69 mport`) bypass literal string checks in `remapRootSelector()`, `rewriteCssUrls()`, and `parseStylesheet()`.
  4. `</style>` inside CSS strings or raw blocks is not escaped (breaking out if serialized into `<style>`).
  5. Unrecognized at-rule blocks (`@layer`, `@container`, `@scope`, `@counter-style`) emit `rule.rawBlock` without `rewriteCssUrls()`.
- **Fix:** Decode/normalize CSS escapes before matching selectors/at-rules/URLs, strip `:host-context(...)`, block `javascript:`/`vbscript:`/`data:text/html` in `rewriteCssUrls()`, escape `</style` as `<\/style`, and run `rewriteCssUrls()` on all at-rule raw blocks.

### HIGH-6: `StompRealm` L1 eval cache bypasses dynamic CSP and origin changes

- **Location:** `src/realm/StompRealm.ts:1020-1034, 1075-1084`
- **Root cause:** `#l1EvalCache` stores `{ compiled, cspApproved: true }` keyed only by `sourceText` (<= 4 KiB). Repeat `evaluate(sourceText)` calls skip `this.environment.checkCSP()` even if a dynamic CSP function or `location.origin` (`'self'`) has changed.
- **Fix:** Always invoke `this.environment.checkCSP()` before executing from `#l1EvalCache` when a CSP checker is configured, or clear `#l1EvalCache` on navigation and bypass L1 caching for function-based CSP checkers.

### HIGH-7: `StompVM` `SCRIPT_COMPILE_CACHE` ignores `executionMode`

- **Location:** `src/realm/StompVM.ts:182-224`
- **Root cause:** `cacheKey` hashes `filename`, `rewriterId`, and `originalHash`, omitting `executionMode`. A script first constructed with `executionMode: 'bytecode'` caches `vmScript: null, compiledFn: null`. A subsequent `new Script(code, { executionMode: 'native' })` hits that cache entry and falls back to `evalRaw()`, silently dropping `options.timeout`.
- **Fix:** Include `this.executionMode` in `cacheKey`, or lazily populate `entry.vmScript` / `entry.compiledFn` on cache hit when `executionMode !== 'bytecode'`.

### HIGH-8: `VirtualDOM.decodeEntities()` crashes on out-of-range numeric entities and `serializeNode()` allows comment/raw-text breakout

- **Location:** `src/vdom/VirtualDOM.ts:1970-1977, 2004-2017`
- **Root cause:** `String.fromCodePoint(cp)` throws `RangeError` for `cp > 0x10FFFF` (e.g., `&#99999999;` or `&#x110000;`). `serializeNode()` emits `<!--${node.data}-->` and raw `<script>`/`<style>` text without escaping `-->` or `</script>`/`</style>`.
- **Fix:** Validate `cp >= 0 && cp <= 0x10FFFF` (replacing invalid code points with `\uFFFD` per HTML5), and sanitize `-->` in comments and `</script`/`</style` in raw text serialization.

### HIGH-9: `MutationRing` lacks payload bounds checks and wedges SAB ring on corrupted frames

- **Location:** `src/vdom/MutationRing.ts:144-223, 295-306, 409-436`
- **Root cause:** `decodeMutationCommand()` does not validate `payload.byteLength` before `DataView.getUint32()` or check `9 + len <= payload.byteLength`. In `MutationRing.drain()`, if `decodeMutationCommand(payload)` throws on an unknown opcode or truncated frame, `Atomics.store(header, IDX_READ, read)` is skipped, permanently wedging the ring. Also `new MutationRing({ sharedBuffer })` trusts `IDX_CAPACITY` from shared memory without clamping to `this.ring.byteLength`.
- **Fix:** Validate minimum lengths and `offset + len <= payload.byteLength` in `decodeMutationCommand()`, clamp `existingCap` to `this.ring.byteLength`, validate `0 <= read, write < cap`, and advance `IDX_READ` (or reset/drop the bad frame) in a `try/finally` in `drain()`.

### HIGH-10: `OfflineBrowser.createVirtualPage()` defaults to host `globalThis.fetch` (SSRF risk)

- **Location:** `src/vdom/OfflineBrowser.ts:78-82, 111-169`
- **Root cause:** When `options.fetch` is omitted, `createVirtualPage(url, { html })` falls back to host `globalThis.fetch` and automatically fetches `<link rel="stylesheet">` and `@import` URLs from untrusted HTML with no scheme or IP/origin restrictions.
- **Fix:** Default `transport` to `null` (matching `RealmEnvironment`'s `allowHostNetwork: false` default) unless the caller explicitly provides `options.fetch` or opts into host networking.

---

## MEDIUM findings

### MED-1: `VirtualCookieJar` accepts public-suffix `Domain=com` and allows `http://` to overwrite `Secure` cookies

- **Location:** `src/realm/environment.ts:187-191, 232-276`
- **Fix:** Reject single-label/public-suffix domains (using `tldts`, already in `dependencies`), forbid non-HTTPS origins from setting `Secure` cookies, and prevent non-HTTPS origins from overwriting existing `Secure` cookies.

### MED-2: `RealmEnvironment.queueMicrotask()` and `requestAnimationFrame()` do not isolate guest exceptions

- **Location:** `src/realm/environment.ts:800-829`
- **Root cause:** Unlike `setTimeout`/`setInterval`, `queueMicrotask` and `requestAnimationFrame` invoke `callback()` outside `try/catch`, allowing a guest throw to crash the host event loop.
- **Fix:** Wrap `callback()` in `try/catch` (forwarding to an optional error hook).

### MED-3: `StompRealm.#isRealmSyntaxError()` triggers getters and misclassifies runtime `{ name: 'SyntaxError' }` throws in `evalRaw` path

- **Location:** `src/realm/StompRealm.ts:1098-1108, 1272-1281`
- **Fix:** Only map parse-time compilation errors to host `SyntaxError`; never inspect `.name` on arbitrary runtime-thrown objects in `evalRaw` mode.

### MED-4: `WorkerPool` multiplexes different origins into one worker under capacity and leaks stale `siteToSlot` entries

- **Location:** `src/vdom/WorkerPool.ts:313-328, 384-386`
- **Fix:** Track all `siteKey`s per slot so `detachFromSlot()` removes all stale entries from `siteToSlot`, and add an option (`strictSiteIsolation: true`) to queue/reject instead of sharing a worker across distinct origins.

### MED-5: `CDPBridge` / `networkRuntime.ts` unbounded `remoteObjects` map and unguarded property traps in `toRemoteObject()`

- **Location:** `src/devtools/domains/networkRuntime.ts:262, 336-381, 629-630`; `src/devtools/CDPBridge.ts:543`
- **Root cause:** `remoteObjects` never evicts entries (memory leak on repeated `console.log(obj)`). `toRemoteObject()` reads `obj.then`, `obj.constructor.name`, `obj.stack`, and `String(err)` without `try/catch`, crashing on Proxy/getter traps. Also `responseReceived`, `loadingFinished`, `loadingFailed`, `consoleAPICalled`, and `exceptionThrown` call `bridge.emitEvent()` instead of `bridge.emitTargetEvent()`, missing dynamically attached target sessions.
- **Fix:** Cap `remoteObjects` with FIFO eviction, wrap all property reads in `toRemoteObject()` and `CDPBridge.dispatch()` error formatting in `try/catch`, and use `bridge.emitTargetEvent()` consistently.

---

## Performance and V8 deopt cliffs

### PERF-1: O(N^3) `:nth-child` selector matching via `indexOf()` in `previousElementSibling`

- **Location:** `src/vdom/VirtualDOM.ts:1372-1394`; `src/vdom/SelectorEngine.ts:575-593`
- **Impact:** `previousElementSibling` calls `this.parentNode.childNodes.indexOf(this)` (`O(N)`). `SelectorEngine.elementIndexFromStart()` loops over `previousElementSibling` (`O(N^2)` per element). Running `querySelectorAll(':nth-child(odd)')` over `N` siblings takes `O(N^3)` operations (~166M scans for 1,000 siblings).
- **Fix:** Store intrusive doubly-linked sibling pointers (`_prevSibling`, `_nextSibling`) or cached child indices on `VirtualNode`, reducing `previousElementSibling` to `O(1)` and `:nth-child` matching to `O(N)`.

### PERF-2: O(N^2) HTML parsing on raw-text elements (`<style>`, `<script>`, `<textarea>`, `<title>`)

- **Location:** `src/vdom/VirtualDOM.ts:2128-2130`
- **Impact:** `const lower = html.toLowerCase();` executes inside the main `while (pos < len)` loop for every raw-text element, copying and lowercasing the entire HTML string `K` times (`O(N * K)`).
- **Fix:** Compute `lower` lazily once outside the loop (or search with a case-insensitive regex `sticky`/lastIndex scan).

### PERF-3: `BytecodeEngine.#getPropWithIC()` megamorphic overhead and per-access `Object.getPrototypeOf()`

- **Location:** `src/realm/BytecodeEngine.ts:3073-3098`
- **Impact:** Every `GET_PROP_IC` and `CALL_METHOD` calls `Object.getPrototypeOf(obj)`, allocates `{ proto, prop, own }` on misses, and still performs a megamorphic `target[prop]` keyed load on IC hits. Also, `compileBody` allocates a closure `{ value }` `UpvalueCell` for every local variable even when never captured by an inner closure (`line 3123-3126`), and `OP.CALL` allocates `new Array(argc)` on every call (`line 3429`).
- **Fix:** Eliminate uncaptured `UpvalueCell` boxing (keep locals in a flat array and only box variables marked `isCaptured` at compile time), remove the no-op `Object.getPrototypeOf()` IC check in Tier 1 (or cache shape-indexed slot getters), and use direct call fast paths for `argc <= 3`.

### PERF-4: Unbounded recursion in `SelectorEngine` and exponential backtracking on descendant combinators

- **Location:** `src/vdom/SelectorEngine.ts:282-290, 695-736`
- **Impact:** Deeply nested `:not(:not(...))` causes a stack overflow; repeated descendant combinators (`div div div ... div`) backtrack exponentially on deep trees.
- **Fix:** Cap selector nesting depth (e.g., 32) and memoize `(nodeId, compoundIndex)` negative matches during complex selector evaluation.

### PERF-5: Per-message `new TextDecoder()` and O(N) `shift`/`splice` allocations

- **Location:** `src/devtools/CDPBridge.ts:209, 212`; `src/vdom/ScopedCSS.ts:174-207, 428-526`
- **Impact:** `decodeRawMessage()` instantiates a new `TextDecoder` on every binary CDP frame. `stripComments()` and `remapRootSelector()` concatenate one character at a time (`out += ch`).
- **Fix:** Reuse a single module-level `TextDecoder` in `CDPBridge.ts`, and use slice-copy (`parts.push(input.slice(lastCopy, i))`) in `ScopedCSS.ts`.
