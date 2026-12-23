# Google verification fidelity audit

Date: 2026-12-22
Scope: STomp proxy stack in `/home/dev/src/powerMouse` (live at `https://stomp.fracit.al/`) against `https://www.google.com/` and `https://www.google.com/search?q=weather`.
Purpose: Diagnose fidelity gaps between a native Chrome request and a STomp-proxied request. No CAPTCHA solver, challenge-token extractor, proof-of-work computer, or bot-detection evasion tooling is included.

## 1. Request-shape diff

Measured against `https://www.google.com/` and `https://www.google.com/search?q=weather`. STomp's service worker (`src/server/headerOrder.ts`) constructs headers in Chrome order for the browser-side hop, while the native remote worker (`native/stomp-remote-worker/rw_fetch.c`) sends the final upstream request through `libcurl` (`CURL_HTTP_VERSION_2_0`).

| Field / attribute      | Native Chrome (expected wire shape)                                                                                                                                                                                | STomp via `rw_fetch.c` (`libcurl`)                                                                                                                                                                                                                                                                                   | Delta / impact                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| HTTP version           | `h2` or `h3` (`alt-svc: h3=":443"; ma=2592000,h3-29=":443"; ma=2592000`)                                                                                                                                           | `h2` only (`CURLOPT_HTTP_VERSION = CURL_HTTP_VERSION_2_0`, `rw_fetch.c:833`)                                                                                                                                                                                                                                         | No HTTP/3 upgrade attempted                                                               |
| H2 pseudo-header order | `:method, :authority, :scheme, :path` (`m,a,s,p`)                                                                                                                                                                  | `:method, :scheme, :authority, :path` (`m,s,a,p`)                                                                                                                                                                                                                                                                    | Mismatches Chrome H2 fingerprint                                                          |
| Header order           | `NAVIGATION_FIRST` (client hints, `upgrade-insecure-requests`, `user-agent`, `accept`, `sec-fetch-*`, `referer`, `accept-encoding`, `accept-language`, `cookie`, `priority`) per `src/server/headerOrder.ts:52-73` | Preserves caller order for `req_headers`, appends `Cookie:` last (`rw_fetch.c:815-824`), suppressing `Accept:`/`Expect:` if absent (`rw_fetch.c:812-813`)                                                                                                                                                            | `Cookie` always placed after `Priority`, whereas Chrome places `Cookie` before `Priority` |
| `user-agent`           | Chrome UA                                                                                                                                                                                                          | Passed through from caller; if absent in a direct `rw_fetch` call, none is injected                                                                                                                                                                                                                                  | Matches when browser sends it                                                             |
| `sec-ch-ua*`           | Sent per `Accept-CH` and `Critical-CH` (`src/server/clientHints.ts`)                                                                                                                                               | Passed through if provided by SW; Google `/search` responds with 12 `accept-ch` headers including `Sec-CH-UA-Form-Factors`, `Sec-CH-UA-Platform`, `Sec-CH-UA-Platform-Version`, `Sec-CH-UA-Full-Version`, `Sec-CH-UA-Arch`, `Sec-CH-UA-Model`, `Sec-CH-UA-Bitness`, `Sec-CH-UA-Full-Version-List`, `Sec-CH-UA-WoW64` | Handled by SW `clientHints.ts`, not persisted in `rw_fetch.c`                             |
| `accept-encoding`      | `gzip, deflate, br, zstd` (`src/server/headerOrder.ts:96`)                                                                                                                                                         | `CURLOPT_ACCEPT_ENCODING = ""` (`rw_fetch.c:839`), advertising whatever encodings local `libcurl` was compiled with                                                                                                                                                                                                  | May omit `zstd` or differ from `CHROME_ACCEPT_ENCODING`                                   |
| `priority`             | `u=0, i` for navigation (`src/server/headerOrder.ts:109`)                                                                                                                                                          | Passed through if caller sets it                                                                                                                                                                                                                                                                                     | Matches when SW sets it                                                                   |
| `cookie`               | Merged by path length and creation order, enforcing `SameSite` and `Partitioned` (`src/server/Cookies.ts:1-11`)                                                                                                    | Merged in `rw_session_store_build_cookie_header` (`rw_fetch.c:494-548`) with no `SameSite` or `Partitioned` attribute                                                                                                                                                                                                | `SameSite` and `Partitioned` dropped on the `libcurl` hop                                 |

Note: `RemoteTransport.ts` (`src/transport/RemoteTransport.ts:179-211`) is a MessagePort RPC forwarder; it does not inject or strip HTTP headers itself.

## 2. Transport fingerprint

Measured directly from devbox (`curl/8.14.1` against `https://tls.peet.ws/api/all`) and `ipinfo.io`:

| Metric                 | STomp remote worker (`libcurl` / OpenSSL)                                                                                                                                                                                           | Native Chrome (reference)                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Egress IP              | `91.199.82.174`                                                                                                                                                                                                                     | User's residential/local IP                                                                      |
| Egress ASN / Org       | `AS199524 G-Core Labs S.A.` (Manassas, Virginia, US)                                                                                                                                                                                | Residential ISP                                                                                  |
| TLS version negotiated | TLS 1.3 (`772`)                                                                                                                                                                                                                     | TLS 1.3                                                                                          |
| Cipher count           | 30                                                                                                                                                                                                                                  | ~15-17 (with GREASE)                                                                             |
| First 3 ciphers        | `TLS_AES_256_GCM_SHA384`, `TLS_CHACHA20_POLY1305_SHA256`, `TLS_AES_128_GCM_SHA256`                                                                                                                                                  | `TLS_AES_128_GCM_SHA256`, `TLS_AES_256_GCM_SHA384`, `TLS_CHACHA20_POLY1305_SHA256`               |
| JA3                    | `771,4866-4867-4865-49196-49200-159-52393-52392-52394-49195-49199-158-49188-49192-107-49187-49191-103-49162-49172-57-49161-49171-51-157-156-61-60-53-47,65281-0-11-10-16-22-23-49-13-43-45-51-27,4588-29-23-30-24-25-256-257,0-1-2` | Differs (GREASE + cipher/extension order)                                                        |
| JA3 hash               | `32e4b8812cda0c0d50783b438492a769`                                                                                                                                                                                                  | Differs                                                                                          |
| JA4                    | `t13d3013h2_1d37bd780c83_8537cf56674e`                                                                                                                                                                                              | Differs                                                                                          |
| Peetprint hash         | `02df6b5136d60208cb9c138793f899ba`                                                                                                                                                                                                  | Differs                                                                                          |
| H2 Akamai fingerprint  | `3:100;4:65536;2:0\|1048510465\|0\|m,s,a,p`                                                                                                                                                                                         | `1:65536;2:0;4:6291456;6:262144\|15663105\|0\|m,a,s,p`                                           |
| H2 SETTINGS            | `MAX_CONCURRENT_STREAMS=100`, `INITIAL_WINDOW_SIZE=65536`, `ENABLE_PUSH=0`                                                                                                                                                          | Includes `HEADER_TABLE_SIZE=65536`, `INITIAL_WINDOW_SIZE=6291456`, `MAX_HEADER_LIST_SIZE=262144` |
| H2 WINDOW_UPDATE       | `1048510465`                                                                                                                                                                                                                        | `15663105`                                                                                       |

Blunt assessment: the proxy egresses from a datacenter IP (`91.199.82.174`, `AS199524 G-Core Labs S.A.`), not a residential IP. Even if TLS and HTTP/2 were identical to Chrome, datacenter egress reputation is a primary driver of Google's `/sorry/index` interstitial under load.

## 3. Cookie and session fidelity

Observed `Set-Cookie` headers from `https://www.google.com/` and `https://www.google.com/search?q=weather` on 2026-12-22:

| Hop                                           | Status | Cookies set                               | Attributes                                                                                                                    |
| --------------------------------------------- | ------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET https://www.google.com/`                 | `200`  | `__Secure-STRP`, `AEC`, `NID`             | `path=/; domain=.google.com; Secure; HttpOnly; SameSite=strict` (`__Secure-STRP`), `SameSite=lax` (`AEC`), `HttpOnly` (`NID`) |
| `GET https://www.google.com/search?q=weather` | `200`  | `__Secure-STRP`, `SEARCH_SAMESITE`, `AEC` | `SEARCH_SAMESITE=CgQIyaIB; path=/; domain=.google.com; SameSite=strict`                                                       |

Key code findings:

1. **Service worker jar (`src/server/Cookies.ts:52-96`)**: Models `domain`, `hostOnly`, `path`, `secure`, `httpOnly`, `sameSite`, `sameSiteDefault`, `partitioned`, `partitionKey`, `expires`, and `created`. When requests flow through the SW, `SameSite` and `Partitioned` are preserved.
2. **Native remote worker jar (`native/stomp-remote-worker/rw_fetch.c:99-108`)**: `struct rw_cookie` only stores `name`, `value`, `domain`, `path`, `http_only`, `secure`, `host_only`, `expires`. It has no `same_site` or `partitioned` fields, and `rw_session_store_set_cookie_header` (`rw_fetch.c:370-421`) ignores `SameSite` and `Partitioned` attributes.
3. **Cross-hop redirect cookie capture (`rw_fetch.c:744-746`, `rw_fetch.c:834`)**: With `CURLOPT_FOLLOWLOCATION = 1L`, `rw_write_header_cb` passes `ha->url` (the original request URL) instead of `CURLINFO_EFFECTIVE_URL` when calling `rw_session_store_set_cookie_header`. If a request redirects from `consent.google.com` to `www.google.com` (or vice versa), a host-only `Set-Cookie` on the redirect hop would be stored against the initial URL's host rather than the hop that issued it.
4. **Cookie header position (`rw_fetch.c:815-824`)**: `Cookie:` is appended after all caller headers, placing it after `Priority:` instead of before `Priority:`.

For a human-completed challenge to survive through STomp, the proxy must keep `.google.com` domain cookies (`NID`, `AEC`, `SOCS`, `CONSENT`, `SEARCH_SAMESITE`, `__Secure-STRP`, and any clearance cookie) scoped consistently across `www.google.com` and `consent.google.com`, with `HttpOnly`/`Secure` intact and accurate host matching on redirect hops.

## 4. Interstitial trigger mapping

Neither `GET https://www.google.com/` nor a single `GET https://www.google.com/search?q=weather` from `91.199.82.174` triggered `/sorry/index` or `consent.google.com` on 2026-12-22; both returned `HTTP/2 200` with `server: gws`.

In this stack, the likely triggers for intermittent Google interstitials are:

1. **Datacenter egress IP (`91.199.82.174`, `AS199524 G-Core Labs S.A.`)**: Shared datacenter IPs trip rate/reputation thresholds far faster than residential IPs.
2. **TLS/H2 mismatch in `rw_fetch.c`**: `curl/8.14.1` OpenSSL JA3/JA4 and nghttp2 `SETTINGS`/`WINDOW_UPDATE`/pseudo-header order differ cleanly from Chrome's.
3. **Redirect-hop cookie host attribution bug in `rw_fetch.c:744-746`**: Host-only cookies set during a cross-host redirect chain are stored under the initial `ha->url` host instead of the hop that returned `Set-Cookie`.

## 5. Actionable gap list

### Fixable in the proxy (STomp-side)

1. **P1: Fix redirect-hop `Set-Cookie` host attribution in `native/stomp-remote-worker/rw_fetch.c:744-746` and `:828`**
   - Issue: `rw_write_header_cb` passes the initial `ha->url` into `rw_session_store_set_cookie_header` even when `CURLOPT_FOLLOWLOCATION` follows a redirect to another host.
   - Proposed patch: Track the current effective URL per redirect (or disable `CURLOPT_FOLLOWLOCATION` and follow redirects in a loop so each hop's URL is exact when parsing `Set-Cookie`).
   - Expected effect: Host-only cookies set on redirect hops (for example, `consent.google.com` <-> `www.google.com`) are stored against the correct host.
   - Risk: Low.

2. **P2: Preserve `Cookie:` header position in `native/stomp-remote-worker/rw_fetch.c:815-824`**
   - Issue: `Cookie:` is always appended at the end of `slist`, after `Priority:`, contradicting `src/server/headerOrder.ts:71-72`.
   - Proposed patch: Insert `Cookie:` before `Priority:` when building `slist` so it matches Chrome's order.
   - Expected effect: Restores header-order parity (`JA4H`) on `rw_fetch.c` requests.
   - Risk: Low.

3. **P3: Add `same_site` tracking to `struct rw_cookie` in `native/stomp-remote-worker/rw_fetch.c:99-108` and `:370-421`**
   - Issue: `SameSite` and `Partitioned` are dropped in the native remote worker jar.
   - Proposed patch: Parse `samesite=` and `partitioned` in `rw_session_store_set_cookie_header` and enforce matching rules consistent with `src/server/Cookies.ts`.
   - Expected effect: Reduces cross-site cookie drift between the SW jar and the native worker jar.
   - Risk: Medium (requires testing against cross-origin auth and redirect flows).

4. **P4: Align `Accept-Encoding` in `native/stomp-remote-worker/rw_fetch.c:839`**
   - Issue: `CURLOPT_ACCEPT_ENCODING = ""` relies on libcurl compile-time defaults instead of matching `CHROME_ACCEPT_ENCODING` (`gzip, deflate, br, zstd` in `src/server/headerOrder.ts:96`).
   - Proposed patch: Explicitly pass the supported encoding list (verify `zstd` support in the linked libcurl before advertising it).
   - Expected effect: Eliminates `Accept-Encoding` mismatch when libcurl supports the same codecs.
   - Risk: Low.

### Not fixable in the proxy (or outside header/cookie rewriting)

1. **Datacenter egress IP reputation (`91.199.82.174`, `AS199524 G-Core Labs S.A.`)**: A proxy running on a datacenter VPS cannot change the ASN reputation of its egress IP without routing traffic through a different egress (for example, the user's own residential network).
2. **OpenSSL/libcurl TLS and H2 wire fingerprint**: `rw_fetch.c` links standard `libcurl`/OpenSSL. Matching Chrome's exact JA3/JA4, GREASE, cipher order, and nghttp2 `SETTINGS`/`WINDOW_UPDATE`/pseudo-header order is not achievable via header tweaks in `RemoteTransport.ts` or `headerOrder.ts`.
3. **Human-verification challenges**: Where Google serves a human challenge, the user completes it in the visible browser UI. STomp's job is to preserve the resulting cookies and session state cleanly across subsequent requests.

## Verdict

A single Google homepage load and search through devbox egress (`91.199.82.174`) currently return `HTTP/2 200` without triggering `/sorry/index`. However, sustained automated Google search through this proxy is constrained by two structural gaps: the datacenter egress IP (`AS199524 G-Core Labs S.A.`) and the `libcurl`/OpenSSL TLS+H2 fingerprint in `rw_fetch.c`. Fixing the cookie redirect-hop attribution, `Cookie:` ordering, and `SameSite` handling in `rw_fetch.c` will improve session fidelity and ensure human-completed clearances survive reliably.
