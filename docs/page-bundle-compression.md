# Page Bundle compression (Brotli and Gzip per entry)

Status 2026-12-18: implemented and enabled by default in both Worker mode
(`EdgeBundleClient`) and Service Worker mode (`SwEdgeBundleManager`), with
automatic fallback across native `DecompressionStream('brotli')`, a lazy-loaded
decode-only WASM Brotli module (`brotliDec.wasm`) for Chromium, and universal
`DecompressionStream('gzip')`.

## Why it is in band

`POST /_pb` returns frames XOR-masked with a 16-byte key, which turns any
payload into noise, so compression must run before masking. holyWisp's `/_pb`
handler (`holyWisp/src/apps/stomp.c`, read only) cannot help either:

- It collects every chunk into one buffer (`pb_http_collect_chunk`) and replies
  with `hw_app_http_resp_set_body`. The HTTP path is not streamed today.
- `add_hdr` could set `Content-Encoding: br`, but nothing in the handler
  compresses the body, and a body of masked bytes does not compress. Native
  Content-Encoding would need the edge to compress a whole unmasked stream and
  mask nothing, which drops the obfuscation. The Wisp stream (`0x05`/`0xE7`)
  has no HTTP headers at all.

So compression is per entry, inside each frame, before the mask. Every frame
stays self-contained, so the edge keeps streaming entries as they finish.

## Measurements

Corpus (captured with `POST https://stomp.fracit.al/_pb`, 2026-12-18): discord.com/login
(66 frames, 4.4 MB), google.com (10 frames, 1.8 MB), reddit.com, nytimes.com,
stackoverflow.com (2 to 3 frames each), plus youtube.com home HTML (913 KB) and
`base.js` (3.0 MB) fetched directly (the edge answered 502 for youtube, github and
wikipedia). Node 24 zlib (C brotli, lgwin 22, 24 for q11), one run, devbox under
other load, so times are indicative.

Size by entry type (all sites, KB and percent of raw):

| type               | n   | raw  | gzip 6       | gzip 9       | br q4        | br q5        | br q9        | br q11       |
| ------------------ | --- | ---- | ------------ | ------------ | ------------ | ------------ | ------------ | ------------ |
| html               | 6   | 1197 | 348 (29.1%)  | 346 (28.9%)  | 167 (14.0%)  | 160 (13.4%)  | 159 (13.3%)  | 147 (12.2%)  |
| js                 | 66  | 8651 | 2578 (29.8%) | 2565 (29.7%) | 2545 (29.4%) | 2349 (27.2%) | 2283 (26.4%) | 2065 (23.9%) |
| css                | 3   | 15   | 5 (30.7%)    | 5 (30.7%)    | 5 (30.6%)    | 4 (28.7%)    | 4 (28.5%)    | 4 (26.5%)    |
| font (woff2)       | 4   | 84   | 100.1%       | 100.1%       | 100.0%       | 100.0%       | 100.0%       | 100.0%       |
| icon (png)         | 2   | 5    | about 100%   | about 100%   | about 100%   | about 100%   | about 100%   | about 100%   |
| icon (ico, 5.4 KB) | 1   | 5    | not run      | not run      | not run      | 26.7%        | not run      | not run      |

Compress / decompress CPU, total ms for the same inputs:

| type          | gzip 6   | gzip 9   | br q4   | br q5    | br q9    | br q11    |
| ------------- | -------- | -------- | ------- | -------- | -------- | --------- |
| html (1.2 MB) | 15 / 2   | 35 / 2   | 6 / 1   | 9 / 1    | 62 / 1   | 463 / 2   |
| js (8.7 MB)   | 122 / 15 | 206 / 15 | 76 / 15 | 124 / 16 | 514 / 18 | 8814 / 20 |

The Rust `brotli` crate on YouTube `base.js` (3.0 MB, release build):

| quality | size    | percent | compress | decompress |
| ------- | ------- | ------- | -------- | ---------- |
| q4      | 1000038 | 33.1%   | 46 ms    | 11 ms      |
| q5      | 913745  | 30.2%   | 97 ms    | 8 ms       |
| q6      | 897309  | 29.7%   | 124 ms   | 9 ms       |
| q9      | 873281  | 28.9%   | 264 ms   | 9 ms       |

Node's C brotli q5 on the same file: 913435 bytes in 71 ms; gzip 6: 1021400 bytes
in 52 ms. The crate is about 1.4 times slower than C at q5 and byte-equivalent.

Whole stream against per entry (text entries only, KB):

| site    | codec  | raw  | per entry | whole stream |
| ------- | ------ | ---- | --------- | ------------ |
| discord | gzip 6 | 4298 | 1040      | 1030         |
| discord | br q5  | 4298 | 944       | 927          |
| discord | br q9  | 4298 | 926       | 903          |
| google  | gzip 6 | 1703 | 627       | 626          |
| google  | br q5  | 1703 | 591       | 571          |
| google  | br q9  | 1703 | 578       | 555          |

Whole-stream compression gains only 1.8 to 3.4 percent over per-entry (its
shared window is the upper bound for a shared static dictionary), and it would
hold every entry until the stream closes. Per entry wins on latency. A custom
shared dictionary is not available through `DecompressionStream`, which takes
only a format name, so it was not built; the gap above is the most it could
return, and only with a WASM decoder.

Findings:

- Brotli q5 saves 27 percent of JS and 87 percent of HTML against gzip's 70 and
  71 percent. Discord /login text drops from 4298 KB to 944 KB (gzip 1040 KB).
- q4 is not worth it for JS (29.4 percent, barely better than gzip). q5 is the
  knee: q9 is 3 points smaller for about 4 times the CPU, q11 costs 70 times.
- Decompression is 1 to 2 ms per MB for every setting.

Skip list (never recompressed): woff, woff2, png, jpeg, gif, webp, gzip, zip, ogg,
mp4 (magic-byte check), entries under 256 bytes, the trailer, cache-hit acks,
WS handoff, wasm heap and ready-state entries (type allowlist: html, css, js,
dom snapshot, state hydrate, plus font and icon bodies that are not already
compressed). A font or icon is kept packed only if it saves 10 percent
(uncompressed `.ico` does, 73 percent); text must save 5 percent.

## Wire change

- Request capability flags (`src/edgeBundleWire.ts`, `rust/stomp-edge/src/wire.rs`):
  - `FLAG_BROTLI` = `1 << 6` (`PB_FLAG.BROTLI`): client can decode `ENCODING_BROTLI`
    entries (native `DecompressionStream('brotli')` or `brotliDec.wasm`).
  - `FLAG_GZIP` = `1 << 7` (`PB_FLAG.GZIP`): client can decode `ENCODING_GZIP`
    entries via `DecompressionStream('gzip')`.
    Old edges ignore unknown flag bits (`decode_request` does not validate them), so
    a new client against an old edge gets raw frames.
- Entry `encoding` byte: `ENCODING_RAW` = 0, `ENCODING_GZIP` = 1,
  `ENCODING_BROTLI` = 2. The payload is the compressed stream; `payload_len` is
  the compressed length.
- Negotiation order on the edge (`bundler.rs`): if `FLAG_BROTLI` is set and
  `brotli_quality > 0`, pack with Brotli; else if `FLAG_GZIP` is set and
  `gzip_level > 0`, pack with Gzip; else emit raw.

## Edge (`rust/stomp-edge`)

- `src/compress.rs`: `EntryCodec`, `compress_entry_with`, `compress_entry`,
  `gzip_compress`, `gzip_decompress_capped`, `brotli_decompress_capped`,
  `decompress_entry`, skip rules, `DEFAULT_BROTLI_QUALITY` = 5 (window 22, 4 MiB),
  and `DEFAULT_GZIP_LEVEL` = 6 (`flate2`).
- `bundler.rs` `emit_entry` compresses before `encode_response_frame` (so before
  the mask), outside the emit lock, so entries pack in parallel on the fetch workers.
- Server-side switches (`BundlerConfig`): `brotli_quality` (0 disables, max 11,
  default 5) and `gzip_level` (0 disables, max 9, default 6).
- Tests: `compress.rs` unit tests (Brotli and Gzip round trip, skip small,
  precompressed and incompressible, bomb cap, tamper) and
  `tests/compress_bundle.rs` (old client raw, quality 0 raw, Brotli vs Gzip
  negotiation priority, `gzip_level = 0` raw, `woff2` left raw, every frame
  decodes alone).

## Lazy WASM Brotli decoder (`rust/brotli_dec/`)

Chromium lacks native `DecompressionStream('brotli')` (Firefox 147+ and Node 24
have it; Chromium does not). To give Chromium Brotli savings without shipping a
decoder ahead of need, `rust/brotli_dec/` builds a standalone decode-only WASM
module (`brotli-decompressor = "5.0.3"`) optimized with `opt-level = "z"`, LTO,
and `wasm-opt -Oz --strip-debug --strip-producers`:

- Size (`src/wasm/brotliDec.wasm`, copied to `dist/brotliDec.wasm` and included
  in `demo/server.js` `keptFiles`): 196,581 bytes raw, 94,103 bytes gzipped.
- Zero-canary ABI: exports `alloc`, `dealloc`, `decompress`, `out_ptr`, `out_len`,
  and `reset_out` with zero `stomp` or `powermouse` strings in symbols or binary.
- Lazy load: `pbBrotliSupported()` checks WebAssembly capability without fetching
  or compiling anything. `decompressBrotliWasm` fetches and compiles
  `brotliDec.wasm` on the first incoming `PB_ENCODING_BROTLI` frame when native
  `DecompressionStream('brotli')` is absent, enforces the 32 MiB cap inside WASM
  before allocating the full output buffer, and discards memory above 32 MiB.

Warm median decode timings (Node 24 on devbox, 2 warmups, 9 to 11 runs):

| input                       | raw     | br q5  | gz 6    | native br           | wasm (`brotliDec.wasm`) | native gzip         |
| --------------------------- | ------- | ------ | ------- | ------------------- | ----------------------- | ------------------- |
| `discord` (56 text entries) | 4296 KB | 943 KB | 1039 KB | 13.94 ms (301 MB/s) | 18.35 ms (229 MB/s)     | 15.65 ms (268 MB/s) |
| `yt/home.html`              | 892 KB  | 79 KB  | 258 KB  | 3.29 ms (265 MB/s)  | 1.58 ms (550 MB/s)      | 2.61 ms (334 MB/s)  |
| `yt/base.js`                | 2952 KB | 892 KB | 997 KB  | 10.93 ms (264 MB/s) | 15.18 ms (190 MB/s)     | 10.34 ms (279 MB/s) |

## Client and Service Worker (`src/edgeBundleWire.ts`, `EdgeBundleClient.ts`, `src/server/edgeBundle.ts`)

- `pbNativeBrotliSupported()` and `pbGzipSupported()` probe native
  `DecompressionStream`; `pbBrotliSupported()` returns true when native Brotli
  or WebAssembly (`brotliDec.wasm`) is available.
- `applyCompressionFlags` sets `PB_FLAG.BROTLI` and `PB_FLAG.GZIP` when enabled
  and decodable, clearing unsupported bits.
- `inflatePageBundleEntry(entry, maxBytes = 32 MiB)` inflates `PB_ENCODING_GZIP`
  via `DecompressionStream('gzip')` and `PB_ENCODING_BROTLI` via native
  `DecompressionStream('brotli')` when present or `decompressBrotliWasm` lazily
  otherwise, aborting on bomb overflow or corrupt/unknown encodings.
- `decodePageBundleStream` (Worker mode via `EdgeBundleClient`) and
  `SwEdgeBundleManager.fetchNavigation` (Service Worker mode in
  `src/server/edgeBundle.ts`) both enable `brotli` and `gzip` by default
  (opt-out via `{ brotli: false, gzip: false }`) and inflate every entry in
  arrival order.
- Tests: `test/vdom/edgeBundleBrotli.test.mjs` covers Brotli and Gzip round
  trips, split chunks, 32 MiB bomb caps, tamper rejection, Chromium simulation
  (native `DecompressionStream('brotli')` throwing -> `FLAG_BROTLI` still sent
  and decoded via `brotliDec.wasm`), SW navigation inflation, and opt-out flags.

## Recommendation

1. Keep per-entry in-band compression as the default in both Worker mode and
   Service Worker mode; do not use whole-stream or `Content-Encoding` (masking
   defeats it, and holyWisp buffers HTTP bundles).
2. Keep Brotli q5 (4 MiB window) primary with Gzip level 6 fallback and the lazy
   `brotliDec.wasm` decoder enabled. Every browser receives compressed entries:
   Firefox and Node use native `DecompressionStream('brotli')`, Chromium uses lazy
   `brotliDec.wasm` (around 15 to 18 ms for 3 to 4 MB bundles) or native Gzip
   when WebAssembly is disabled.
3. On Discord `/login`, total bundle wire bytes shrink from about 4.4 MB to
   about 1.1 MB (text entries shrink from 4,296 KB to 943 KB; `woff2` and `png`
   remain raw).
