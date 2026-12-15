# Stomp final stage architecture

Date: 2026-12-14
Repository: `powerMouse` (`~/src/powermouse`)
Related specs: `~/src/vibeos/docs/stomp-realm-integration.md`, `~/src/holyWisp/docs/stomp-native-integration.md`, `~/src/infra/docs/stomp-final-stage.md`

## Goals

1. Expose a TC39 ShadowRealm-compliant execution primitive (`StompRealm`) plus a `node:vm`-compatible context API (`StompVM`) that gives callers full control over networking, storage, origin, CSP, timers, and module loading.
2. Guarantee zero overhead for implementors (such as `vibeOS`, `Fracital`, `SystemYA`, `abstractv2`): tree-shakeable entrypoints, lazy initialization, zero background timers or workers until a realm or viewport is created, and zero global prototype pollution on the host page.
3. Eliminate `<iframe>` nesting in favor of closed Shadow DOM containers (`<stomp-viewport>`) with strictly scoped CSS and a Virtual DOM running in a Chromium-style SiteInstance Worker Pool.
4. Support both in-browser rendering (browser native compositor and GPU pipeline via Shadow DOM) and offline/headless native execution (`createVirtualPage(url)` with `querySelector`, full DOM API, and native screenshot/layout equivalents).
5. Expose a Chrome DevTools Protocol (CDP) bridge so developers can inspect virtual DOM, scoped CSS, holyWisp network traffic, virtual Service Workers, and powerMouse extensions from Chrome DevTools.

## Architecture overview

```
Host Page / Implementor (powerMouse, vibeOS, CLI)
  |
  +-- StompRealm / StompVM (Phase 1)
  |     |-- TC39 ShadowRealm API (evaluate, importValue, callable membrane)
  |     |-- vm API (Script, createContext, runInContext, runInNewContext)
  |     |-- Virtualized host hooks (fetch/holyWisp, WS, WT, cookies, storage, timers)
  |     +-- Zero host global mutation; lazy init
  |
  +-- Virtual DOM + Scoped Viewport (Phase 2)
  |     |-- Worker-side Virtual DOM + selector engine (stomp-dom)
  |     |-- SharedArrayBuffer (SAB) mutation ring buffer (Worker -> Main)
  |     |-- Main-thread <stomp-viewport> (closed ShadowRoot + adoptedStyleSheets + CSS containment)
  |     |-- SiteInstance Worker Pool (foreground dedicated, background frozen/multiplexed)
  |     +-- Offline jsdom-compatible API (fetch + parse + querySelector + script eval)
  |
  +-- Chrome DevTools Protocol Bridge (Phase 3)
  |     |-- CDP domains: Target, DOM, CSS, Network, Runtime, Page, Storage, ServiceWorker, Extensions
  |     |-- Extension manager bridge (powermouse/src/extensions)
  |     +-- Virtual Service Worker lifecycle + fetch interception inspector
  |
  +-- Native Offline Runtime & Renderer (Phase 4)
        |-- Native C/Rust runtime + Estrogen AOT/bytecode (shared memory with holyWisp)
        +-- Offline layout + rasterizer (CSS cascade, bounding boxes, PNG screenshots)
```

## Phase 1: `StompRealm` (TC39 ShadowRealm) and `StompVM`

### Public API

Location: `src/realm/` (`index.ts`, `StompRealm.ts`, `StompVM.ts`, `membrane.ts`, `environment.ts`)

1. **`StompRealm` (TC39 ShadowRealm compatible):**
   - `new StompRealm(options?: StompRealmOptions)`
   - `evaluate(sourceText: string): Primitive | WrappedFunction`
   - `importValue(specifier: string, bindingName: string): Promise<Primitive | WrappedFunction>`
   - Strict callable boundary: only primitives and wrapped callable functions cross the boundary; objects, prototypes, and errors are never leaked raw across realms (thrown cross-realm errors become host `TypeError` per the TC39 spec, with optional debug stack forwarding when CDP is attached).
   - `options.network`: custom `fetch`, `WebSocket`, `WebTransport`, `EventSource`, or a `holyWisp` transport instance.
   - `options.origin`: virtual origin string (e.g. `https://example.com`), virtual `location`, `document.cookie` jar, `localStorage`/`sessionStorage` partition.
   - `options.csp`: virtual CSP policy enforcer (reusing `src/cspJudge.ts`).
   - `options.rewriter`: optional JS/module rewriter hook (default: Estrogen / `rust/rwjs` when network-loaded, direct fast path when trusted/local).
   - `dispose()`: deterministic teardown that cancels all realm timers, aborts in-flight fetches, and releases references for immediate GC.

2. **`StompVM` (`node:vm` and V8 `cachedData` semantics):**
   - `createContext(sandbox?, options?)`: creates a virtualized realm-backed context with isolated intrinsics (`Object`, `Array`, `Promise`, `Uint8Array`, etc.).
   - `isContext(obj)`: checks whether an object is a StompVM context.
   - `new Script(code, options?)`: parses/compiles once (caching rewritten output + compiled handles keyed by pre-rewrite content hash) and supports `runInContext(ctx)`, `runInNewContext(sandbox)`, `runInThisContext()`, `createCachedData(): Uint8Array`, `cachedDataProduced`, `cachedDataRejected`, and `stats()`.
   - Options: `{ filename, rewriter, cachedData, produceCachedData, hotThreshold, executionMode }` where `executionMode` is `'tiered'` (default), `'bytecode'` (zero `eval` / strict CSP safe), or `'native'`.
   - `runInNewContext(code, sandbox?, options?)` / `runInContext(code, ctx, options?)`.

3. **Bytecode engine (`src/realm/BytecodeEngine.ts`): `ESTG` v1 `cachedData`, AOT optimizer, Tier 1 IC VM, and Tier 2 JIT:**
   - **`ESTG` v1 binary envelope (`56`-byte O(1) header + binary payload, aligned with `estrogen` `9c3cf47`):**
     - Bytes `0..4`: ASCII magic `"ESTG"` (`0x45 0x53 0x54 0x47`), bytes `4..8`: `u32 LE` version (`1`), bytes `8..12`: `u32 LE` flags (`HAS_V8_CACHE`, `HAS_BYTECODE`, `HAS_AOT_HEADER`), bytes `12..16`: `u32 LE` payload length, bytes `16..24`: `u64 LE` source byte length, bytes `24..56`: raw 32-byte SHA-256 of source, bytes `56..`: payload + 4-byte FNV-1a trailer.
     - Payload holds AOT optimization counters, function table (params, locals, upvalues, free-global slots, tagged constant pool, compact opcode stream, IC site count, source map, AOT-lowered JIT source), and optional embedded Node V8 `vm.Script.createCachedData()` bytes.
     - Any magic, version, length, checksum, or SHA-256 mismatch rejects the buffer (`cachedDataRejected === true`) and falls back cleanly to a fresh compile.
   - **AOT optimization passes (`compileToBytecode`):** constant folding, algebraic/boolean simplification, dead-branch and unreachable-code elimination, and lexical local/upvalue/free-global slot resolution.
   - **Tier 1 bytecode VM (`BytecodeEngine`):** stack-based interpreter executing `ESTG` v1 opcodes with zero `eval`/`new Function` requirement, per-site Inline Cache (`GET_PROP_IC` / `CALL_METHOD`) tracking `icHits` and `icMisses`, and per-function call + `LOOP_BACKEDGE` hotness counters.
   - **Tier 2 JIT promotion:** once a function crosses `hotThreshold` calls or loop backedges (default `20`), `BytecodeEngine` promotes it just-in-time from its AOT-optimized, `with`-free IR (`__stomp_env__.<name>`) into a specialized native function compiled by host V8 Maglev/TurboFan, tracking `jitPromotions` and `tier: 'jit'`. Under strict CSP where `new Function` is blocked, it stays on Tier 1 bytecode without throwing.

### Execution speed rule (in-browser vs offline)

- **In-browser:** Execute inside native browser realms (Worker global scope or isolated compartment backed by host V8/SpiderMonkey JIT). Do not interpret JS bytecode in WASM on the hot path, because WASM cannot emit native JIT machine code (W^X). Use Estrogen and `rust/rwjs` to rewrite once and cache, letting V8 Maglev/TurboFan compile hot functions natively.
- **Offline / native:** Compile JS with Estrogen AOT/bytecode or embed a native C/Rust JS engine in the same address space as `holyWisp` and `stomp-dom`.

## Phase 2: Full DOM virtualization, scoped CSS, and no-iframe containers

Location: `src/vdom/` (`VirtualDOM.ts`, `SelectorEngine.ts`, `ScopedCSS.ts`, `MutationRing.ts`, `ViewportHost.ts`, `WorkerPool.ts`, `OfflineBrowser.ts`) and planned `rust/stomp-dom/` (optional WASM/native accelerator in Phase 4).

### Complete separation between instances

- Every virtual document lives in its own isolated `VirtualDocument` + `StompRealm` pair.
- **DOM separation:** No instance can reach another instance's nodes, `window`, `document`, `parent`, or `top` except through explicit `postMessage` channels governed by virtual origin checks.
- **CSS separation:**
  - Each `<stomp-viewport>` uses `attachShadow({ mode: 'closed' })` with `contain: layout style paint` and `isolation: isolate` on its root container.
  - All stylesheets are parsed and scoped (`:root` / `html` / `body` remapped to `:host` / `.stomp-html` / `.stomp-body`, `@font-face` / `@keyframes` namespaced by instance ID, `@import` resolved through the realm's virtual network) and attached via `shadowRoot.adoptedStyleSheets` (zero `<style>` tag leakage onto the main document).
  - Main-page CSS cannot bleed into `<stomp-viewport>` (reset via `all: initial` on the inner root), and viewport CSS cannot affect the main page or sibling viewports.

### Worker-per-frame and memory management (Chromium SiteInstance model)

- **Mutation transport:** Worker batches DOM mutations (`CREATE_EL`, `CREATE_TEXT`, `SET_ATTR`, `REMOVE_ATTR`, `APPEND`, `INSERT_BEFORE`, `REMOVE`, `SET_TEXT`, `SET_STYLE`, `SET_SHEET`) into a compact binary buffer (using `SharedArrayBuffer` ring buffer when `crossOriginIsolated` is true, falling back transparently to transferable `ArrayBuffer` `postMessage` when not). Main thread flushes once per `requestAnimationFrame`.
- **Sync layout reads:** Main thread writes layout geometry (`x, y, width, height, scrollTop, scrollLeft`) into a shared cache on resize/mutation commit so `getBoundingClientRect()` and `offsetWidth` avoid synchronous stalls whenever possible.
- **Worker Pool & tab freezing:**
  - Foreground active tab gets a dedicated Worker slot (capped at `maxActiveWorkers`, default `Math.min(4, navigator.hardwareConcurrency || 2)`).
  - Background tabs transition to `FROZEN` after an idle threshold: timers pause, animation frames stop, and state can be parked or multiplexed on a shared low-priority worker so 50 open tabs do not spawn 50 OS threads.
  - `dispose()` immediately frees the `VirtualDocument`, stylesheets, event listeners, and worker slot.

### Offline / headless jsdom-style API

- `createVirtualPage(url, options)` fetches HTML/CSS/scripts through the realm's network transport (or accepts raw HTML), builds the `VirtualDocument`, runs scripts inside its `StompRealm`, and exposes `document.querySelector`, `document.querySelectorAll`, `getElementById`, `getElementsByClassName`, `getElementsByTagName`, `MutationObserver`, `Event` / `CustomEvent` bubbling and capture, `innerHTML`, `textContent`, `classList`, `dataset`, and computed style lookup.

## Phase 3: Chrome DevTools Protocol (CDP), extensions, and Service Worker debugging

Location: `src/devtools/` (`index.ts`, `CDPBridge.ts`, `domains/domCss.ts`, `domains/networkRuntime.ts`, `domains/serviceWorker.ts`, `domains/extensions.ts`).

- Implements core CDP JSON-RPC domains over an in-process message channel or WebSocket:
  - `DOM`: `getDocument`, `querySelector`, `querySelectorAll`, `getOuterHTML`, `setAttributeValue`, `removeNode`, plus live `documentUpdated` / `childNodeInserted` events.
  - `CSS`: `getMatchedStylesForNode`, `getComputedStyleForNode`, `getStyleSheetText`, `setStyleTexts`.
  - `Network`: `enable`, `requestWillBeSent`, `responseReceived`, `loadingFinished`, `loadingFailed`, `getResponseBody` (including `holyWisp` Wisp/WebTransport stream metadata).
  - `Runtime`: `evaluate` (inside the target `StompRealm`), `consoleAPICalled`, `exceptionThrown`, `getProperties`.
  - `ServiceWorker`: `enable`, `inspectWorker`, `unregister`, `skipWaiting`, `updateRegistration`, `deliverPushMessage`, live virtual SW state/fetch log.
  - `Page` & `Storage`: navigation, cookies (`getCookies`, `setCookie`, `setCookies`), and origin storage clearing (`clearDataForOrigin`).
  - `Extensions` (powerMouse extension domain): list loaded extensions from `src/extensions/`, inspect/toggle permissions, open background realm console, reload extension.

## Phase 4: Native offline runtime and renderer

- Native C/Rust host links `stomp-dom` + `holyWisp` client/server directly in one address space.
- Offline layout engine computes box geometry from real Shadow CSS properties and renders headless screenshots for visual parity testing and vibeOS native apps.

## Zero-overhead implementor guarantees

1. **No side effects on import:** Importing `@sysce/stomp/realm`, `@sysce/stomp/vdom`, or `@sysce/stomp/devtools` executes zero timers, zero workers, zero `MutationObserver`s, and zero DOM writes.
2. **Modular subpaths:** Implementors that only need `StompRealm` + `StompVM` (e.g. `vibeOS` Node/Electron contexts) do not pay bundle or memory cost for `vdom`, `devtools`, or `extensions`.
3. **Explicit lifecycle:** Every `StompRealm`, `VirtualDocument`, `ViewportHost`, `WorkerPool`, and `CDPBridge` has a deterministic `.dispose()` method with leak tests verifying zero retained listeners or timers.
