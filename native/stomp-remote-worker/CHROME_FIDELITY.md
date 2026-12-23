# Chrome-fidelity server-side transport

This directory adds a standalone Chrome-profile TLS 1.3 and HTTP/2 client:

- `rw_tls.h` / `rw_tls.c`: OpenSSL 3.5 TLS client configured with Chrome 131/133 TLS 1.3 ciphersuites, groups, signature algorithms, ALPN, middlebox compatibility, and session cache/tickets.
- `rw_h2.h` / `rw_h2.c`: Self-contained C11 HTTP/2 client (RFC 9113 + RFC 7541 HPACK with exact RFC 7541 Appendix B Huffman coding) sending Chrome's SETTINGS order/values, connection WINDOW_UPDATE, `m,a,s,p` pseudo-header order, and canonical Chrome header ordering.

## Measured fingerprints (2026-12-22, devbox `91.199.82.174`)

Measured live against `https://tls.peet.ws/api/all` from the same host and egress IP:

| Metric               | `curl/8.14.1` (libcurl/OpenSSL 3.5.10)                                                                    | `rw_tls` + `rw_h2` (Chrome 133 profile)                                | Chrome 131/133 target                                          |
| -------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------- |
| TLS protocol         | TLS 1.3 + TLS 1.2                                                                                         | TLS 1.3 only (`tls13_only = 1`)                                        | TLS 1.3 (+ 1.2 fallback)                                       |
| JA3 hash             | `32e4b8812cda0c0d50783b438492a769`                                                                        | `b5077a6aae4074318e01d0ff5d6c5a9e`                                     | Varies per session (GREASE + extension shuffle)                |
| JA3 string           | `771,4866-4867-4865-49196-...,65281-0-11-10-16-22-23-49-13-43-45-51-27,4588-29-23-30-24-25-256-257,0-1-2` | `771,4865-4866-4867,0-11-10-35-16-22-23-13-43-45-51-27,29-23-24,0-1-2` | `771,GREASE-4865-4866-4867-...,...,GREASE-4588-29-23-24,0`     |
| JA4                  | `t13d3013h2_1d37bd780c83_8537cf56674e`                                                                    | `t13d312h2_55b375c5d22e_a81fec636609`                                  | `t13d1516h2_8daaf6152771_...`                                  |
| TLS 1.3 ciphersuites | `4866-4867-4865` (AES-256 first)                                                                          | `4865-4866-4867` (`1301,1302,1303`)                                    | `4865-4866-4867` (exact match)                                 |
| Supported groups     | `4588-29-23-30-24-25-256-257`                                                                             | `29-23-24` (`X25519:P-256:P-384`)                                      | `X25519:P-256:P-384` (PQ opt-in via `RW_TLS_CHROME_GROUPS_PQ`) |
| Sigalgs              | 26 OpenSSL defaults incl. `0x905`, brainpool, SHA-1                                                       | `0403,0804,0401,0503,0805,0501,0806,0601`                              | Exact match                                                    |
| ALPN                 | `h2,http/1.1`                                                                                             | `h2,http/1.1`                                                          | `h2,http/1.1` (exact match)                                    |
| Akamai h2 hash       | `55cb2bd667724e6d46cc3c8dd15d50de`                                                                        | `7fd5b1390af9ae50572fa317695b0ec1`                                     | Matches 5-setting Chrome profile                               |
| Akamai h2 string     | `3:100;4:65536;2:0\|1048510465\|0\|m,s,a,p`                                                               | `1:65536;2:0;3:1000;4:6291456;5:16384\|15663105\|0\|m,a,s,p`           | `1:65536;2:0;3:1000;4:6291456;5:16384\|15663105\|0\|m,a,s,p`   |

## What OpenSSL 3.5 cannot match

OpenSSL 3.5.10 does not expose public APIs to control the following Chrome BoringSSL behaviors:

- **GREASE** values in cipher suites, supported groups, supported versions, and extensions.
- **Arbitrary ClientHello extension ordering** or Chrome's per-connection extension permutation.
- **`application_settings` (ALPS, ext 17513 / 17613)**.
- **`signed_certificate_timestamp` (ext 18)** and **`encrypted_client_hello` (ECH, ext 65037)**.
- **`compress_certificate` (ext 27)** brotli algorithm: Debian's OpenSSL 3.5.10 is compiled with `-DZLIB -DZSTD` only (no brotli).
- **TLS 1.2-free extension suppression**: even with `tls13_only = 1` (`SSL_OP_NO_TLSv1_2`), OpenSSL 3.5 still emits `ec_point_formats (11)`, `encrypt_then_mac (22)`, and `extended_master_secret (23)` on the wire.

Matching those remaining TLS items requires linking BoringSSL (or a patched TLS stack) instead of OpenSSL 3.5.

## Measured HTTP/2 header order

Observed on `tls.peet.ws/api/all` from `rw_h2_build_chrome_nav_headers`:

1. `:method`
2. `:authority`
3. `:scheme`
4. `:path`
5. `sec-ch-ua`
6. `sec-ch-ua-mobile`
7. `sec-ch-ua-platform`
8. `sec-ch-ua-full-version-list` (when `include_high_entropy_hints = 1`)
9. `sec-ch-ua-arch`
10. `sec-ch-ua-bitness`
11. `sec-ch-ua-form-factor`
12. `sec-ch-ua-model`
13. `sec-ch-ua-platform-version`
14. `sec-ch-ua-wow64`
15. `upgrade-insecure-requests`
16. `user-agent`
17. `accept`
18. `origin` (subresource only, when present)
19. `sec-fetch-site`
20. `sec-fetch-mode`
21. `sec-fetch-user` (navigation only)
22. `sec-fetch-dest`
23. `referer` (when present)
24. `accept-encoding` (`gzip, deflate, br, zstd` by default)
25. `accept-language` (from caller's locale, default `en-US,en;q=0.9`)
26. `cookie` (when present)

Note: `rw_h2_request` also sorts arbitrary caller-supplied headers into this exact rank order and strips HTTP/1.1 hop-by-hop headers (`connection`, `keep-alive`, `proxy-connection`, `transfer-encoding`, `upgrade`, `host`, `te`).

## Google responses from the same egress IP (`91.199.82.174`, AS199524)

Side-by-side comparison run from devbox:

| URL                                       | Transport          | HTTP status | Body size                         | Encoding        | `SG_SS` / `enablejs`                | Redirect to `/sorry/index`                                        |
| ----------------------------------------- | ------------------ | ----------- | --------------------------------- | --------------- | ----------------------------------- | ----------------------------------------------------------------- |
| `https://www.google.com/`                 | `curl/8.14.1`      | 200         | 90,370 bytes                      | ISO-8859-1, raw | No                                  | No                                                                |
| `https://www.google.com/`                 | `rw_tls` + `rw_h2` | 200         | 67,678 bytes br (229,468 decoded) | UTF-8, `br`     | No                                  | No (string `/sorry/index` only appears inside Google's client JS) |
| `https://www.google.com/search?q=weather` | `curl/8.14.1`      | 200         | 93,039 bytes                      | ISO-8859-1, raw | Yes (`sei=yvsqa9P1HLzm5NoPk_eBqAY`) | No                                                                |
| `https://www.google.com/search?q=weather` | `rw_tls` + `rw_h2` | 200         | 47,613 bytes br (94,666 decoded)  | UTF-8, `br`     | Yes (`sei=v_sqa8bFL7fZ5NoPtt74uAQ`) | No                                                                |

Conclusion: matching Chrome's TLS 1.3 cipher/group/sigalg order, HTTP/2 SETTINGS/WINDOW_UPDATE, pseudo-header order, and full Chrome 133 header set changes Google's homepage variant (`229 KB` modern desktop HTML with `SEARCH_SAMESITE` cookie vs `90 KB` legacy HTML), but does NOT remove the SearchGuard (`SG_SS`) JS challenge on `/search`. Both `curl` and `rw_tls`+`rw_h2` receive the same ~94 KB SearchGuard page.

## SearchGuard (`SG_SS`) note

In the decoded `chrome-search` HTML (5 `<script>` tags), the inline SearchGuard script writes `document.cookie = "SG_SS=..."` and navigates via `location.replace`/`location.assign`/`location.href`. Executing that script inside the server-side JS engine (`rw_js2wasm_backend` / `rw_v8`) with a working `document.cookie` jar and `location` redirect handler can satisfy the first `SG_SS` hop without a human; however, per the earlier native Chromium measurement from `91.199.82.174`, the follow-up `/search?q=weather&sei=...` request from this datacenter IP still hits `429 /sorry/index` (reCAPTCHA enterprise) due to egress IP reputation.

## Integration points for `rw_fetch.c` and `Makefile`

To adopt this transport inside `rw_fetch.c`:

1. **`Makefile`**:
   - Add `rw_tls.o rw_h2.o` to `OBJS` and `V8_OBJS`.
   - Add `-lssl` next to `-lcrypto` in `LDLIBS` and `V8_LIBS`.
   - Add rules:
     ```makefile
     rw_tls.o: rw_tls.c rw_tls.h
     	$(CC) $(CFLAGS) -c -o $@ $<

     rw_h2.o: rw_h2.c rw_h2.h rw_tls.h
     	$(CC) $(CFLAGS) -c -o $@ $<
     ```
2. **`rw_fetch.c`**:
   - Initialize a process-wide `rw_tls_ctx *` once with `rw_tls_config_chrome_default(&tcfg)` and `rw_tls_ctx_create(&tcfg, err, sizeof(err))` (plus `rw_h2_settings_chrome_default(&h2s)`).
   - For `https://` requests (when `STOMP_REMOTE_HAIRPIN_IP` does not override and no upstream proxy is configured), map `req_headers` to `rw_h2_header[]`, append the merged cookie header from `rw_session_store_build_cookie_header(store, url, caller_cookie)` as `"cookie"` (so `rw_h2_request` places it in Chrome's exact position), and call:
     ```c
     rw_h2_fetch_url(g_tls_ctx, &g_h2_settings, method, url,
                     h2_req_headers, h2_req_count,
                     req_body, req_body_len, 15000, &h2_res);
     ```
   - Feed every `set-cookie` response header into `rw_session_store_set_cookie_header(store, url, value)`.
   - Decompress response `body` when `content-encoding` is `gzip`, `deflate`, `br`, or `zstd` (since `rw_h2_fetch_url` returns raw wire bytes; `zlib`, `brotli`, and `zstd` are already installed on devbox).
   - Handle `301`/`302`/`303`/`307`/`308` redirects using `rw_resolve_redirect_url` and `rw_is_redirect_status` (already present in `rw_fetch.c`).
   - Copy status/headers/body into `rw_fetch_result *out` and call `rw_h2_response_free(&h2_res)`.
   - Keep the existing libcurl path as a fallback for `http://` URLs, HTTP/1.1-only origins (when ALPN is not `"h2"`), or when a proxy URL is active.
