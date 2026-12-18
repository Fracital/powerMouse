# Page bundle ready-state capture

Status 2026-12-18: Tier 0 static capture (`rust/stomp-edge/src/ready.rs`) and
client verification (`src/readyStateWire.ts`, `src/vdom/ShadowFrame.ts`) are
implemented and tested. Tier 1 embedded JavaScript execution (`ready-js` feature
flag in `rust/stomp-edge/Cargo.toml`) is specified here for the next phase.

## Goal and runtime constraint

Standard 1-RTT Page Bundles (`POST /_pb`) ship raw HTML plus discovered
subresources while the client executes scripts from scratch. Ready-state bundles
advance a page on the edge until a declared predicate holds (for example,
"DOM parsed with critical CSS inlined" or "Discord login QR `<svg>` rendered"),
then emit a verified `ENTRY_DOM_SNAPSHOT` (0x09) + `ENTRY_STATE_HYDRATE` (0x0a)

- `ENTRY_READY_STATE` (0x0d) so the client paints on first frame.

All server-side capture runs inside `rust/stomp-edge` (`libstomp_edge.so`) and
`holyWisp` in pure Rust and C. No Node process runs on the edge capture path.

## Declarative ready-state predicate table

Sites opt in through a static ordered rule list (`DEFAULT_RULES` in
`rust/stomp-edge/src/ready.rs`). The first matching `ReadyRule` governs capture:

| Field             | Type                      | Purpose                                                                                                                                       |
| ----------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`            | `&'static str`            | Rule label placed in `READY_STATE` markers and cache keys (max 64 chars, no URL or visitor data).                                             |
| `host`            | `&'static str`            | Exact host (`discord.com`) or suffix wildcard (`*.static.example`).                                                                           |
| `path_prefix`     | `&'static str`            | ASCII path prefix (`/login`, `/`).                                                                                                            |
| `tier`            | `Tier`                    | `Tier::Static` (no guest JS) or `Tier::Js` (requires embedded JS runtime).                                                                    |
| `ready_selector`  | `Option<&'static str>`    | Selector that must match before snapshot capture (`tag`, `#id`, `.class`, `[attr]`, `[attr=val]`, `[attr*=val]`, descendant combinator, `,`). |
| `ready_expr`      | `Option<&'static str>`    | Guest JS expression that must evaluate truthy (Tier 1 only).                                                                                  |
| `network_idle_ms` | `Option<u32>`             | Quiet window with zero active subresource fetches (Tier 0 reaches idle once synchronous stylesheet fetches settle).                           |
| `max_wait_ms`     | `u32`                     | Hard wall-clock deadline before emitting `Fallback::Deadline`.                                                                                |
| `capture_cookies` | `bool`                    | Include script-set cookies and storage in `STATE_HYDRATE`. Off by default.                                                                    |
| `single_use`      | `bool`                    | Marks snapshots carrying one-time tokens (QR challenges, WS handoffs). Never cached or shared.                                                |
| `ttl_ms`          | `u32`                     | Client acceptance lifetime and maximum shared cache TTL when cacheable.                                                                       |
| `egress_hosts`    | `&'static [&'static str]` | Extra hosts `GuardedFetcher` allows beyond the page's own host.                                                                               |

Current table entries in `DEFAULT_RULES`:

1. `discord-login-qr`: `host = "discord.com"`, `path_prefix = "/login"`,
   `tier = Tier::Js`, `ready_selector = Some("svg[data-ready-qr], [class*=qrCode] svg")`,
   `network_idle_ms = Some(50)`, `max_wait_ms = 1500`, `capture_cookies = false`,
   `single_use = true`, `ttl_ms = 20_000`, `egress_hosts = &["discord.com", "discordapp.com", "discordapp.net"]`.
2. `static-dom-loaded`: `host = "*.static.example"`, `path_prefix = "/"`,
   `tier = Tier::Static`, `ready_selector = Some("body")`,
   `network_idle_ms = Some(0)`, `max_wait_ms = 800`, `capture_cookies = false`,
   `single_use = false`, `ttl_ms = 300_000`, `egress_hosts = &[]`.

Non-HTTP(S) URLs and unmatched paths skip ready capture and serve plain `HTML`
(0x01) entries.

## Tiered Rust-native capture architecture

### Tier 0: Pure Rust static DOM and CSS (`src/ready.rs`, implemented)

Tier 0 executes zero guest JavaScript. `capture_tier0` parses the upstream HTML
(capped at `MAX_INPUT_HTML_BYTES = 4 MiB`, `MAX_DOM_NODES = 200_000`) with
`html5ever` into `RcDom`, walks up to `MAX_STYLESHEETS = 24` external
`<link rel="stylesheet">` elements, fetches them through `GuardedFetcher` with
visitor-free headers (only `Accept: text/css,*/*;q=0.1`, capped at
`MAX_STYLESHEET_BYTES = 1 MiB`), skips any response carrying `Set-Cookie` or
non-2xx status, and replaces fetched links with `<style data-ready-src="...">`
nodes (escaping `</style`). Failed or blocked stylesheets remain as `<link>`
tags so the browser fetches them normally if needed.

Next, `capture_tier0` verifies `ready_selector`, runs `sanitize_tree`, stamps
`<html data-stomp-ssr="1">`, serializes the snapshot JSON and `STATE_HYDRATE`
JSON, checks `MAX_SNAPSHOT_BYTES = 2 MiB` and `MAX_STATE_BYTES = 1 MiB`, and
computes `SHA-256(snapshot || 0x00 || state)`. On the login fixture (`ready_fixture`
example), Tier 0 capture completes in under 1 ms (reported `0 ms`, `1279` byte
snapshot JSON).

Next optimization inside Tier 0: pass inlined stylesheets through
`rust/scoped_css` on the edge so Worker mode receives pre-scoped rules in the
snapshot (`data-stomp-scoped="1"`) and skips client CSS scoping during first
paint.

### Tier 1: Embedded JS runtime in Rust (`ready-js` feature, comparison)

Rules with `Tier::Js` or `ready_expr` currently return `Fallback::NeedsJs` from
Tier 0. Running SPA bundles like `discord.com/login` on the edge requires a
JavaScript engine inside `rust/stomp-edge`. Four Rust-native options exist:

| Runtime                                                                            | Footprint & startup                                                                  | JS spec / JIT                                                                  | Rust integration                                                                               | Tradeoffs                                                                                                                  |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `rquickjs` (QuickJS-NG, already declared optional in `rust/stomp-edge/Cargo.toml`) | ~1.5 MB code, ~150 us context spawn, bytecode snapshot support                       | ES2023 interpreter, no JIT                                                     | Safe Rust bindings (`Context`, `Function`, `AsyncContext`), trivial C/Rust callbacks           | CPU-bound tight loops are slower than V8, though DOM setup scripts run in 5-40 ms within a 1500 ms cap                     |
| `boa_engine`                                                                       | ~4 MB, pure Rust, ~1-2 ms context init                                               | High ES coverage, slower interpreter                                           | Direct Rust trait objects, zero C FFI                                                          | Roughly 3-6x slower execution than QuickJS on complex minified SPAs and higher per-isolate allocation                      |
| `rusty_v8` (V8)                                                                    | ~35 MB binary size, ~5-15 ms isolate startup (or snapshotted), heavy RAM per isolate | Full V8 JIT + TurboFan                                                         | Large `v8` crate build dep inside `holyWisp`, complex isolate pooling and `ArrayBuffer` limits | Huge binary and memory footprint inside `cdylib` loaded by `holyWisp`; hardest to sandbox per request                      |
| `rust/js2wasm` + `wasmtime` / `wasmi`                                              | Reuses repo's OXC->WASM compiler                                                     | Experimental subset; `eval`/dynamic `Function`/DOM closures still need JS glue | Requires executing compiled WASM against a host-side object/DOM runtime                        | Dynamic frameworks (Webpack chunk loaders, `discord.com` webpack runtime) rely on full JS reflection and closure semantics |

An important constraint comes from `src/vdom/`: the TypeScript VDOM surface is
large (`VirtualDOM.ts`: 6,900 lines; `mdnDomCore.ts`: 2,318 lines; `mdnEvents.ts`:
941 lines; `mdnHtmlElements.ts`: 4,791 lines; `mdnCssomObservers.ts`: 2,169 lines;
over 17,000 lines for the core DOM+HTML+CSSOM subset alone). Rewriting that
entire TS DOM layer into Rust upfront would duplicate months of browser parity
work and drift on every DOM fix.

Recommendation for Tier 1: use `rquickjs` (`ready-js`) with a two-part bridge:

1. **Pre-compiled QuickJS bytecode shim + `RcDom` binding:** Wrap `html5ever`
   `RcDom` node handles in thin Rust classes exposed to QuickJS (`Document`,
   `Element`, `Node`, `MutationObserver`, microtask/timer queue, `fetch`,
   `WebSocket` pre-dial via `rust/stomp-edge/src/ws_handoff.rs` `WsHandoffPool`),
   compiling the JS DOM prototype layer once into QuickJS bytecode at build time
   so context startup skips parsing ~15,000 lines of JS per request.
2. **Hot-path migration to Rust:** Keep DOM tree storage, selector matching,
   attribute storage, CSS parsing (`rust/scoped_css`), and serialization in
   Rust rather than executing JS objects for tree mutations. Network calls from
   guest JS go directly through `GuardedFetcher` and the existing `WsHandoffPool`
   so Discord gateway pre-dialed sockets (`ENTRY_WS_HANDOFF = 0x0c`) travel in
   the same ready bundle.

## Wire format and client acceptance

Wire entries reuse existing Page Bundle v1 framing (`src/edgeBundleWire.ts` and
`rust/stomp-edge/src/wire.rs`):

- `ENTRY_READY_STATE` (`0x0d`): small JSON marker (max `READY_MAX_PAYLOAD_BYTES = 4096`), leaving `0x07` and `0x08` unallocated.
- Send order (`bundle_entries` in `rust/stomp-edge/src/ready.rs`):
  1. `ENTRY_READY_STATE` (`0x0d`)
  2. `ENTRY_STATE_HYDRATE` (`0x0a`)
  3. `ENTRY_DOM_SNAPSHOT` (`0x09`)
  4. Optional `ENTRY_WS_HANDOFF` (`0x0c`) frames and subresource frames (`0x02`-`0x05`)
  5. Optional fallback `ENTRY_HTML` (`0x01`) if capture fell back

Each `READY_STATE` payload carries:

```json
{
	"version": 1,
	"rule": "static-dom-loaded",
	"firedBy": ["selector", "networkIdle"],
	"elapsedMs": 12,
	"nodeCount": 42,
	"singleUse": false,
	"capturedAt": 1797500000000,
	"ttlMs": 300000,
	"digest": "<64-char hex sha256>"
}
```

Verification in `src/readyStateWire.ts` (`verifyReadyBundle`) runs before
`ShadowFrame` (`src/vdom/ShadowFrame.ts`) or Service Worker navigation
(`src/server/edgeBundle.ts`) parses JSON or paints the snapshot:

1. Validate `version === 1`, `rule.length <= 64`, `firedBy` items in `{'selector', 'expr', 'networkIdle', 'load'}`, numeric bounds, and 64-hex `digest`.
2. Enforce `snapshotBytes.byteLength <= 2 MiB` (`READY_MAX_SNAPSHOT_BYTES`) and `stateBytes.byteLength <= 1 MiB` (`READY_MAX_STATE_BYTES`).
3. Reject stale snapshots (`now - meta.capturedAt > meta.ttlMs`).
4. Verify `SHA-256(rawSnapshotBytes || 0x00 || rawStateBytes) === meta.digest`.
   Notice the digest binds the uncompressed entry bytes after any per-entry
   Brotli or Gzip decompression (`inflatePageBundleEntry`) and before JSON decode.

If any check fails, the client sets `rejectedReadyReason`, discards the buffered
snapshot and hydration state, and falls through to the plain `HTML` entry or
standard `fetchHtml` navigation.

## Security model

- **Zero visitor leakage during capture:** `capture_tier0` takes no visitor
  `Cookie`, `Authorization`, `Referer`, or `X-Forwarded-For` headers and passes
  no visitor context into `cache_key`. Ready-state rules only pre-render public
  initial states (logged-out shells, QR login prompts), never authenticated user
  pages.
- **Egress isolation (`GuardedFetcher`):** Capture subresource fetches only
  contact `page_host` and the rule's `egress_hosts`, reject HTTP(S) credentials
  and non-HTTP schemes, re-check redirect targets after 3xx responses, and rely
  on the underlying `Fetcher` for connect-time IP checks against loopback/RFC1918
  ranges.
- **Single-use secrets and cookie guards:**
  - `single_use = true` rules (such as Discord login QR challenges and
    pre-dialed `WsHandoffPool` sockets) force `cacheable = false` so no edge cache
    ever replays one user's QR nonce to another user.
  - Rules with `capture_cookies = true` also force `cacheable = false`, and
    external stylesheets returning `Set-Cookie` are never inlined.
  - `looks_like_auth_key` filters storage keys containing `token`, `auth`,
    `session`, `secret`, `password`, `nonce`, `jwt`, or `login` before writing
    shared caches.
- **Snapshot sanitization:** `sanitize_tree` mirrors `ViewportHost` attribute
  rules on the edge: `srcdoc` attributes are stripped and `javascript:` /
  `vbscript:` URLs on `href`, `src`, `action`, `formaction`, `xlink:href`, and
  `poster` are rewritten to `data:,`.

## Caching, invalidation, fallbacks, and observability

- **Cache key (`cache_key`):**
  `rs1|<rule.name>|<viewport_class>|<ua_class>|<normalized_url>`, where
  `viewport_class` is `phone` (`<600`), `tablet` (`600-1023`), or `desktop`
  (`>=1024`), `ua_class` is `{gecko, chromium, webkit, other}`, and fragments
  plus userinfo are stripped while query parameters stay.
- **Invalidation:** Entries expire strictly by `ttl_ms`, or earlier if upstream
  returns `Cache-Control: no-store` or `Set-Cookie`. Cacheable keys never carry
  `single_use` or `capture_cookies` outputs.
- **Fallback taxonomy (`Fallback`):** `NeedsJs`, `Deadline`, `PredicateNotMet`,
  `InputTooLarge`, `SnapshotTooLarge`, `TooManyNodes`, `Unsupported(String)`.
  Every fallback leaves `htmlLoaded` false so plain `ENTRY_HTML` or direct proxy
  fetch loads without user-visible errors.
- **Observability:** Each `READY_STATE` marker records `rule`, `firedBy`,
  `elapsedMs`, and `nodeCount`; `ShadowFrame` exposes `getReadyStateMeta()` and
  `getReadyStateRejection()` for telemetry and verification tests.

## Phased rollout

1. **Phase 1 (shipped 2026-12-18):** Wire constants (`ENTRY_READY_STATE = 0x0d`),
   `rust/stomp-edge/src/ready.rs` Tier 0 static HTML/CSS capture + guarded
   fetcher + unit tests, `src/readyStateWire.ts` verification, `ShadowFrame.ts`
   and `src/server/edgeBundle.ts` ready-state acceptance and fallback, and
   `test/vdom/readyStateBundle.test.mjs`.
2. **Phase 2:** Enable Tier 0 for whitelisted static/documentation routes behind
   a `BundlerConfig` toggle and inline `rust/scoped_css` output during Tier 0
   capture.
3. **Phase 3:** Build `rust/stomp-edge/src/ready_js.rs` behind `--features ready-js`
   using `rquickjs`, wire `WsHandoffPool` + `GuardedFetcher` async host hooks,
   test against `tests/fixtures/ready_login.html` (`svg[data-ready-qr]`), then
   enable `discord-login-qr` (`single_use = true`) on edge canary nodes.
