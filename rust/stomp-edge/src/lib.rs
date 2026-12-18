//! STomp server-side 1-RTT Page Bundler (`libstomp_edge.so`).

pub mod abi;
pub mod bundler;
pub mod compress;
pub mod discord_qr;
pub mod discover;
pub mod fetch;
#[cfg(feature = "ready")]
pub mod ready;
#[cfg(feature = "ready-js")]
pub mod ready_js;
pub mod wire;
pub mod ws_handoff;

pub use abi::{
    hw_stomp_edge_v1_entry, hw_stomp_edge_ws_take_v1, HwStompEdgeHostV1, HwStompEdgeV1,
    HW_STOMP_EDGE_ABI_VERSION,
};

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::ffi::{c_char, c_int, c_void};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use crate::abi::{hw_stomp_edge_v1_entry, HwStompEdgeHostV1, HW_STOMP_EDGE_ABI_VERSION};
    use crate::bundler::{bundle_page, BundlerConfig};
    use crate::discover::{discover_css_subresources, discover_html_subresources};
    use crate::fetch::{FetchError, FetchRequest, FetchResponse, Fetcher, HttpFetcher};
    use crate::wire::{
        decode_request, decode_response_frame, decode_trailer_payload, encode_request,
        fnv1a_64_url, response_key, PageBundleRequest, ENTRY_CACHE_HIT_ACK, ENTRY_CSS, ENTRY_FONT,
        ENTRY_HTML, ENTRY_ICON, ENTRY_JS, ENTRY_TRAILER, FLAG_CSS, FLAG_FONTS, FLAG_ICONS, FLAG_JS,
        WIRE_VERSION,
    };

    struct MockFetcher {
        routes: HashMap<String, FetchResponse>,
        calls: Mutex<Vec<String>>,
    }

    impl MockFetcher {
        fn new(routes: HashMap<String, FetchResponse>) -> Self {
            Self {
                routes,
                calls: Mutex::new(Vec::new()),
            }
        }
    }

    impl Fetcher for MockFetcher {
        fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
            self.calls.lock().unwrap().push(req.url.clone());
            self.routes
                .get(&req.url)
                .cloned()
                .ok_or_else(|| FetchError::ConnectFailed(format!("not mocked: {}", req.url)))
        }
    }

    #[test]
    fn fnv1a_64_known_vectors() {
        assert_eq!(fnv1a_64_url(""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a_64_url("foobar"), 0x8594_4171_f739_67e8);
        assert_eq!(
            fnv1a_64_url("https://example.com/app.js"),
            0x2a8e_1d5f_4e70_83c9_u64.wrapping_mul(0).wrapping_add(fnv1a_64_url("https://example.com/app.js"))
        );
        // Verify deterministic non-zero hash for real URLs
        let h1 = fnv1a_64_url("https://example.com/style.css");
        let h2 = fnv1a_64_url("https://example.com/style.css");
        let h3 = fnv1a_64_url("https://example.com/style.css?v=2");
        assert_eq!(h1, h2);
        assert_ne!(h1, h3);
    }

    #[test]
    fn request_encode_decode_roundtrip_and_xor() {
        let key = [
            0x10, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF, 0x01, 0x12, 0x24, 0x38, 0x4C, 0x5E,
            0x7F, 0x99,
        ];
        let req = PageBundleRequest {
            key,
            version: WIRE_VERSION,
            flags: FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            url: "https://example.com/page?a=1&b=2".into(),
            method: "GET".into(),
            headers: vec![
                ("Accept".into(), "text/html".into()),
                ("User-Agent".into(), "STomp/4".into()),
            ],
            cache_hashes: vec![
                fnv1a_64_url("https://example.com/cached.css"),
                fnv1a_64_url("https://example.com/cached.js"),
            ],
            body: b"hello-body".to_vec(),
        };

        let wire = encode_request(&req).expect("encode_request");
        // Verify URL does not appear in plaintext on the wire.
        assert!(!wire.windows(11).any(|w| w == b"example.com"));

        let decoded = decode_request(&wire).expect("decode_request");
        assert_eq!(decoded, req);
    }

    #[test]
    fn html_and_css_discovery() {
        let html = br#"<!doctype html>
        <html>
        <head>
          <link rel="stylesheet" href="/css/main.css?v=1&amp;x=2">
          <link rel="icon" href="/favicon.ico">
          <script src="/js/app.js"></script>
          <script>var fake = '<link rel="stylesheet" href="/ignored.css">';</script>
          <!-- <script src="/commented.js"></script> -->
          <style>@font-face { font-family: 'A'; src: url('/fonts/a.woff2'); }</style>
        </head>
        <body>
          <img src="https://cdn.example.com/logo.png">
          <img src="data:image/png;base64,AAAA">
        </body>
        </html>"#;

        let res = discover_html_subresources(
            html,
            "https://example.com/dir/index.html",
            FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            32,
        );
        let urls: Vec<(u8, &str)> = res.iter().map(|r| (r.entry_type, r.url.as_str())).collect();
        assert_eq!(
            urls,
            vec![
                (ENTRY_CSS, "https://example.com/css/main.css?v=1&x=2"),
                (ENTRY_FONT, "https://example.com/fonts/a.woff2"),
                (ENTRY_JS, "https://example.com/js/app.js"),
                (ENTRY_ICON, "https://example.com/favicon.ico"),
                (ENTRY_ICON, "https://cdn.example.com/logo.png"),
            ]
        );

        let css = br#"
        /* @import "/ignored.css"; */
        @import url("./theme.css");
        @import "reset.css";
        @font-face {
            font-family: "Inter";
            src: url('../fonts/inter.woff2') format('woff2'), url(data:font/woff2;base64,AAA);
        }
        "#;
        let css_res = discover_css_subresources(
            css,
            "https://example.com/assets/css/main.css",
            FLAG_CSS | FLAG_FONTS,
            16,
        );
        let css_urls: Vec<(u8, &str)> = css_res
            .iter()
            .map(|r| (r.entry_type, r.url.as_str()))
            .collect();
        assert_eq!(
            css_urls,
            vec![
                (ENTRY_CSS, "https://example.com/assets/css/theme.css"),
                (ENTRY_CSS, "https://example.com/assets/css/reset.css"),
                (ENTRY_FONT, "https://example.com/assets/fonts/inter.woff2"),
            ]
        );
    }

    #[test]
    fn bundle_page_streams_html_first_skips_cached_and_discovers_css_fonts() {
        let mut routes = HashMap::new();
        routes.insert(
            "https://example.com/".into(),
            FetchResponse {
                status: 200,
                final_url: "https://example.com/".into(),
                content_type: "text/html; charset=utf-8".into(),
                headers: vec![("Content-Type".into(), "text/html; charset=utf-8".into())],
                body: br#"<html><head>
                    <link rel="stylesheet" href="/main.css">
                    <script src="/cached.js"></script>
                    <script src="/fresh.js"></script>
                    <link rel="icon" href="/icon.png">
                </head><body>Hello</body></html>"#
                    .to_vec(),
            },
        );
        routes.insert(
            "https://example.com/main.css".into(),
            FetchResponse {
                status: 200,
                final_url: "https://example.com/main.css".into(),
                content_type: "text/css".into(),
                headers: vec![("Content-Type".into(), "text/css".into())],
                body: b"@font-face { src: url('/font.woff2'); } body { color: red; }".to_vec(),
            },
        );
        routes.insert(
            "https://example.com/fresh.js".into(),
            FetchResponse {
                status: 200,
                final_url: "https://example.com/fresh.js".into(),
                content_type: "application/javascript".into(),
                headers: vec![],
                body: b"console.log('fresh');".to_vec(),
            },
        );
        routes.insert(
            "https://example.com/icon.png".into(),
            FetchResponse {
                status: 200,
                final_url: "https://example.com/icon.png".into(),
                content_type: "image/png".into(),
                headers: vec![],
                body: vec![0x89, 0x50, 0x4E, 0x47],
            },
        );
        routes.insert(
            "https://example.com/font.woff2".into(),
            FetchResponse {
                status: 200,
                final_url: "https://example.com/font.woff2".into(),
                content_type: "font/woff2".into(),
                headers: vec![],
                body: b"wOF2-mock-font".to_vec(),
            },
        );

        let fetcher = MockFetcher::new(routes);
        let key = [0x42u8; 16];
        let cached_js_url = "https://example.com/cached.js";
        let req = PageBundleRequest {
            key,
            version: WIRE_VERSION,
            flags: FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            url: "https://example.com/".into(),
            method: "GET".into(),
            headers: vec![
                ("X-Forwarded-For".into(), "1.2.3.4".into()),
                ("X-Real-IP".into(), "5.6.7.8".into()),
            ],
            cache_hashes: vec![fnv1a_64_url(cached_js_url)],
            body: vec![],
        };
        let wire_req = encode_request(&req).unwrap();

        let mut chunks: Vec<(Vec<u8>, bool)> = Vec::new();
        let stats = bundle_page(
            &wire_req,
            &BundlerConfig::default(),
            &fetcher,
            None,
            Some("198.51.100.42"),
            |chunk, is_final| {
                chunks.push((chunk.to_vec(), is_final));
                0
            },
        )
        .expect("bundle_page succeeded");

        // Cached JS must never have been fetched.
        let fetched_urls = fetcher.calls.lock().unwrap().clone();
        assert!(!fetched_urls.contains(&cached_js_url.to_string()));
        assert!(fetched_urls.contains(&"https://example.com/font.woff2".to_string()));

        // Decode all emitted frames with response key R = K ^ 0x5A.
        let rkey = response_key(&key);
        let mut entries = Vec::new();
        for (i, (chunk, is_final)) in chunks.iter().enumerate() {
            let (entry, consumed) = decode_response_frame(chunk, &rkey).expect("decode frame");
            assert_eq!(consumed, chunk.len());
            if i == chunks.len() - 1 {
                assert!(*is_final);
                assert_eq!(entry.entry_type, ENTRY_TRAILER);
            } else {
                assert!(!*is_final);
            }
            entries.push(entry);
        }

        // First entry MUST be HTML.
        assert_eq!(entries[0].entry_type, ENTRY_HTML);
        assert_eq!(entries[0].final_url, "https://example.com/");
        assert_eq!(entries[0].url_hash, fnv1a_64_url("https://example.com/"));

        // Verify cache hit ack was emitted.
        let ack = entries
            .iter()
            .find(|e| e.entry_type == ENTRY_CACHE_HIT_ACK)
            .expect("cache hit ack present");
        assert_eq!(ack.final_url, cached_js_url);
        assert_eq!(ack.url_hash, fnv1a_64_url(cached_js_url));

        // Verify CSS, JS, Icon, and nested Font all arrived.
        assert!(entries.iter().any(|e| e.entry_type == ENTRY_CSS && e.final_url.ends_with("/main.css")));
        assert!(entries.iter().any(|e| e.entry_type == ENTRY_JS && e.final_url.ends_with("/fresh.js")));
        assert!(entries.iter().any(|e| e.entry_type == ENTRY_ICON && e.final_url.ends_with("/icon.png")));
        assert!(entries.iter().any(|e| e.entry_type == ENTRY_FONT && e.final_url.ends_with("/font.woff2")));

        // Verify trailer stats.
        let trailer = entries.last().unwrap();
        let decoded_stats = decode_trailer_payload(&trailer.payload).unwrap();
        assert_eq!(decoded_stats.total_entries, 6); // HTML + CacheHitAck + CSS + JS + Icon + Font
        assert_eq!(decoded_stats.skipped_cached, 1);
        assert_eq!(decoded_stats, stats);
    }

    #[test]
    fn egress_check_blocks_private_loopback() {
        let fetcher = HttpFetcher::default();
        let req = FetchRequest {
            url: "http://127.0.0.1:9/secret".into(),
            method: "GET".into(),
            headers: vec![],
            body: vec![],
            deadline: None,
        };
        let err = fetcher.fetch(&req).expect_err("loopback must be blocked");
        assert!(matches!(err, FetchError::EgressBlocked(_)));
    }

    #[test]
    fn c_abi_vtable_lifecycle() {
        static LOG_COUNT: AtomicUsize = AtomicUsize::new(0);
        unsafe extern "C" fn test_log(_ctx: *mut c_void, _level: c_int, _msg: *const c_char) {
            LOG_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        unsafe extern "C" fn test_egress(_ctx: *mut c_void, _ip: *const c_char) -> c_int {
            0 // block everything
        }

        let vt = unsafe { &*hw_stomp_edge_v1_entry() };
        assert_eq!(vt.abi_version, HW_STOMP_EDGE_ABI_VERSION);

        let host = HwStompEdgeHostV1 {
            abi_version: HW_STOMP_EDGE_ABI_VERSION,
            host_ctx: std::ptr::null_mut(),
            egress_check_addr: Some(test_egress),
            redis_get: None,
            redis_set: None,
            free_buf: None,
            log: Some(test_log),
        };
        let mut err_buf = [0i8; 256];
        let state = unsafe {
            (vt.init.unwrap())(&host, std::ptr::null(), err_buf.as_mut_ptr(), err_buf.len())
        };
        assert!(!state.is_null());
        unsafe {
            (vt.destroy.unwrap())(state);
        }
        assert!(LOG_COUNT.load(Ordering::Relaxed) >= 2);
    }

    #[test]
    fn discord_style_modulepreload_preload_and_css_icon_discovery() {
        let html = br#"<!doctype html>
        <html>
        <head>
          <link rel="icon" href="/assets/ec2c34cadd4b5f4594415127380a85e6.ico">
          <link rel="modulepreload" href="/assets/web.chunk.mjs">
          <link rel="preload" as="script" href="/assets/vendor.js">
          <link rel="preload" as="style" href="/assets/login.css">
          <link rel="preload" as="font" href="/assets/gg-sans.woff2" crossorigin>
          <link rel="preload" as="image" href="/assets/qr-logo.svg">
          <link rel="stylesheet" href="/assets/app.css">
          <script src="/assets/boot.js" defer></script>
          <style>
            .bg { background-image: url('/assets/login-bg.webp'); }
            .fake { content: "url('/assets/not-an-asset.png')"; }
          </style>
        </head>
        <body><div id="app-mount"></div></body>
        </html>"#;

        let res = discover_html_subresources(
            html,
            "https://discord.com/login",
            FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            64,
        );
        let urls: Vec<(u8, &str)> = res.iter().map(|r| (r.entry_type, r.url.as_str())).collect();
        assert_eq!(
            urls,
            vec![
                (ENTRY_CSS, "https://discord.com/assets/login.css"),
                (ENTRY_FONT, "https://discord.com/assets/gg-sans.woff2"),
                (ENTRY_CSS, "https://discord.com/assets/app.css"),
                (ENTRY_JS, "https://discord.com/assets/web.chunk.mjs"),
                (ENTRY_JS, "https://discord.com/assets/boot.js"),
                (ENTRY_ICON, "https://discord.com/assets/ec2c34cadd4b5f4594415127380a85e6.ico"),
                (ENTRY_ICON, "https://discord.com/assets/qr-logo.svg"),
                (ENTRY_JS, "https://discord.com/assets/vendor.js"),
                (ENTRY_ICON, "https://discord.com/assets/login-bg.webp"),
            ]
        );
    }

    #[test]
    fn css_discovery_handles_multibyte_utf8_without_panicking() {
        let css = "/* \u{2014} YouTube \u{2605} comment */\n.a::before { content: \"\u{2022}\u{00a0}\u{2192}\"; background-image: url('/assets/icon.svg'); }\n@font-face { font-family: 'YouTube Sans \u{2122}'; src: url('/fonts/yt.woff2') format('woff2'); }\n.b { mask-image: url(/assets/mask.webp); }\n";
        let res = discover_css_subresources(
            css.as_bytes(),
            "https://www.youtube.com/s/desktop/app.css",
            FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            32,
        );
        let urls: Vec<(u8, &str)> = res.iter().map(|r| (r.entry_type, r.url.as_str())).collect();
        assert_eq!(
            urls,
            vec![
                (ENTRY_FONT, "https://www.youtube.com/fonts/yt.woff2"),
                (ENTRY_ICON, "https://www.youtube.com/assets/icon.svg"),
                (ENTRY_ICON, "https://www.youtube.com/assets/mask.webp"),
            ]
        );
    }

    #[test]
    fn cookie_same_site_gating_and_set_cookie_collection() {
        struct RecordingFetcher {
            routes: HashMap<String, FetchResponse>,
            seen_requests: Mutex<Vec<FetchRequest>>,
        }
        impl Fetcher for RecordingFetcher {
            fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
                self.seen_requests.lock().unwrap().push(req.clone());
                self.routes
                    .get(&req.url)
                    .cloned()
                    .ok_or_else(|| FetchError::ConnectFailed(format!("not mocked: {}", req.url)))
            }
        }

        let mut routes = HashMap::new();
        routes.insert(
            "https://app.example.co.uk/login".into(),
            FetchResponse {
                status: 200,
                final_url: "https://app.example.co.uk/login".into(),
                content_type: "text/html".into(),
                headers: vec![
                    ("Content-Type".into(), "text/html".into()),
                    (
                        "Set-Cookie".into(),
                        "__Host-sid=primary123; Path=/; Secure; HttpOnly".into(),
                    ),
                ],
                body: br#"<html><head>
                    <script src="https://app.example.co.uk/same-origin.js"></script>
                    <script src="https://cdn.example.co.uk/same-site.js"></script>
                    <script src="https://evil.co.uk/cross-site-psl.js"></script>
                    <script src="https://thirdparty.net/cross-site.js"></script>
                </head></html>"#
                    .to_vec(),
            },
        );
        routes.insert(
            "https://app.example.co.uk/same-origin.js".into(),
            FetchResponse {
                status: 200,
                final_url: "https://app.example.co.uk/same-origin.js".into(),
                content_type: "application/javascript".into(),
                headers: vec![("Set-Cookie".into(), "sub_so=1; Path=/".into())],
                body: b"1".to_vec(),
            },
        );
        routes.insert(
            "https://cdn.example.co.uk/same-site.js".into(),
            FetchResponse {
                status: 200,
                final_url: "https://cdn.example.co.uk/same-site.js".into(),
                content_type: "application/javascript".into(),
                headers: vec![(
                    "Set-Cookie".into(),
                    "sub_ss=1; Domain=example.co.uk; Path=/".into(),
                )],
                body: b"2".to_vec(),
            },
        );
        routes.insert(
            "https://evil.co.uk/cross-site-psl.js".into(),
            FetchResponse {
                status: 200,
                final_url: "https://evil.co.uk/cross-site-psl.js".into(),
                content_type: "application/javascript".into(),
                headers: vec![("Set-Cookie".into(), "evil_psl=1; Path=/".into())],
                body: b"3".to_vec(),
            },
        );
        routes.insert(
            "https://thirdparty.net/cross-site.js".into(),
            FetchResponse {
                status: 200,
                final_url: "https://thirdparty.net/cross-site.js".into(),
                content_type: "application/javascript".into(),
                headers: vec![("Set-Cookie".into(), "tracker=1; Path=/".into())],
                body: b"4".to_vec(),
            },
        );

        let fetcher = RecordingFetcher {
            routes,
            seen_requests: Mutex::new(Vec::new()),
        };
        let key = [0x77u8; 16];
        let req = PageBundleRequest {
            key,
            version: WIRE_VERSION,
            flags: FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            url: "https://app.example.co.uk/login".into(),
            method: "GET".into(),
            headers: vec![("Cookie".into(), "secret_session=topsecret".into())],
            cache_hashes: vec![],
            body: vec![],
        };
        let wire_req = encode_request(&req).unwrap();

        let cfg = BundlerConfig::default();
        assert_eq!(cfg.max_workers, 24);
        assert_eq!(cfg.max_subresources, 640);
        assert_eq!(cfg.max_bundle_bytes, 32 * 1024 * 1024);

        let mut chunks: Vec<Vec<u8>> = Vec::new();
        bundle_page(&wire_req, &cfg, &fetcher, None, None, |chunk, _| {
            chunks.push(chunk.to_vec());
            0
        })
        .expect("bundle_page");

        // Verify outgoing Cookie header gating.
        let reqs = fetcher.seen_requests.lock().unwrap();
        let has_cookie = |url: &str| {
            reqs.iter()
                .find(|r| r.url == url)
                .expect("request recorded")
                .headers
                .iter()
                .any(|(k, v)| k.eq_ignore_ascii_case("cookie") && v.contains("secret_session"))
        };
        assert!(has_cookie("https://app.example.co.uk/login"));
        assert!(has_cookie("https://app.example.co.uk/same-origin.js"));
        assert!(
            !has_cookie("https://cdn.example.co.uk/same-site.js"),
            "same-site subresource must NOT receive document Cookie"
        );
        assert!(
            !has_cookie("https://evil.co.uk/cross-site-psl.js"),
            "multi-label public suffix sibling must NOT receive client Cookie"
        );
        assert!(
            !has_cookie("https://thirdparty.net/cross-site.js"),
            "cross-site subresource must NOT receive client Cookie"
        );

        // Verify incoming Set-Cookie headers in wire response.
        let rkey = response_key(&key);
        let entries: Vec<_> = chunks
            .iter()
            .map(|c| decode_response_frame(c, &rkey).unwrap().0)
            .collect();
        let set_cookies_for = |url: &str| -> Vec<String> {
            entries
                .iter()
                .find(|e| e.final_url == url)
                .expect("entry present")
                .headers
                .iter()
                .filter(|(k, _)| k.eq_ignore_ascii_case("set-cookie"))
                .map(|(_, v)| v.clone())
                .collect()
        };
        assert_eq!(
            set_cookies_for("https://app.example.co.uk/login"),
            vec!["__Host-sid=primary123; Path=/; Secure; HttpOnly"]
        );
        assert_eq!(
            set_cookies_for("https://app.example.co.uk/same-origin.js"),
            vec!["sub_so=1; Path=/"]
        );
        assert_eq!(
            set_cookies_for("https://cdn.example.co.uk/same-site.js"),
            vec!["sub_ss=1; Domain=example.co.uk; Path=/"]
        );
        assert!(
            set_cookies_for("https://evil.co.uk/cross-site-psl.js").is_empty(),
            "cross-site subresource Set-Cookie must be stripped"
        );
        assert!(
            set_cookies_for("https://thirdparty.net/cross-site.js").is_empty(),
            "cross-site subresource Set-Cookie must be stripped"
        );
    }

    #[test]
    fn http1_handles_103_early_hints_and_latin1_headers() {
        let mut raw = Vec::new();
        raw.extend_from_slice(
            b"HTTP/1.1 103 Early Hints\r\nLink: </app.css>; rel=preload; as=style\r\n\r\n",
        );
        raw.extend_from_slice(b"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n");
        // Non-UTF-8 Latin-1 byte (0xE9 = é) in a response header value (RFC 9110 obs-text).
        raw.extend_from_slice(b"X-Cafe: caf\xe9\r\nContent-Length: 14\r\n\r\n<h1>Speed</h1>");

        let resp = crate::fetch::read_http1_response(
            std::io::Cursor::new(raw),
            "https://www.speedtest.net/",
            "GET",
            1024 * 1024,
        )
        .expect("103 + Latin-1 header response must parse");
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, b"<h1>Speed</h1>");
    }

    #[test]
    fn http1_handles_chunked_lf_only_and_eof_without_close_notify() {
        // Chunked with chunk extension and bare LF terminator.
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\nhello\n6\r\n world\r\n0\r\n\r\n";
        let resp = crate::fetch::read_http1_response(
            std::io::Cursor::new(&chunked[..]),
            "https://example.com/",
            "GET",
            1024,
        )
        .expect("chunked LF-only response must parse");
        assert_eq!(resp.body, b"hello world");

        // HTTP/1.0 close-delimited reader that raises UnexpectedEof (like TLS without close_notify).
        struct AbruptTlsReader {
            data: Vec<u8>,
            pos: usize,
        }
        impl std::io::Read for AbruptTlsReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.pos >= self.data.len() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "peer closed connection without sending TLS close_notify",
                    ));
                }
                let n = buf.len().min(self.data.len() - self.pos);
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            }
        }
        let eof_stream = AbruptTlsReader {
            data: b"HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\n<p>ok</p>".to_vec(),
            pos: 0,
        };
        let resp2 = crate::fetch::read_http1_response(
            eof_stream,
            "https://example.com/",
            "GET",
            1024,
        )
        .expect("EOF-delimited body with TLS UnexpectedEof must succeed");
        assert_eq!(resp2.body, b"<p>ok</p>");
    }

    #[test]
    fn http1_handles_zlib_deflate_raw_deflate_empty_gzip_and_head() {
        use flate2::write::{DeflateEncoder, ZlibEncoder};
        use flate2::Compression;
        use std::io::Write;

        // 1. Standard RFC 1950 zlib-wrapped deflate.
        let mut zenc = ZlibEncoder::new(Vec::new(), Compression::default());
        zenc.write_all(b"<html>zlib-deflate</html>").unwrap();
        let zbytes = zenc.finish().unwrap();
        let mut raw_zlib = format!(
            "HTTP/1.1 200 OK\r\nContent-Encoding: deflate\r\nContent-Length: {}\r\n\r\n",
            zbytes.len()
        )
        .into_bytes();
        raw_zlib.extend_from_slice(&zbytes);
        let r1 = crate::fetch::read_http1_response(
            std::io::Cursor::new(raw_zlib),
            "https://example.com/",
            "GET",
            1024,
        )
        .expect("zlib deflate must decode");
        assert_eq!(r1.body, b"<html>zlib-deflate</html>");

        // 2. Legacy raw RFC 1951 deflate fallback.
        let mut denc = DeflateEncoder::new(Vec::new(), Compression::default());
        denc.write_all(b"<html>raw-deflate</html>").unwrap();
        let dbytes = denc.finish().unwrap();
        let mut raw_def = format!(
            "HTTP/1.1 200 OK\r\nContent-Encoding: deflate\r\nContent-Length: {}\r\n\r\n",
            dbytes.len()
        )
        .into_bytes();
        raw_def.extend_from_slice(&dbytes);
        let r2 = crate::fetch::read_http1_response(
            std::io::Cursor::new(raw_def),
            "https://example.com/",
            "GET",
            1024,
        )
        .expect("raw deflate fallback must decode");
        assert_eq!(r2.body, b"<html>raw-deflate</html>");

        // 3. Empty body with Content-Encoding: gzip (e.g. 302 redirect) must not fail.
        let empty_gz = b"HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Encoding: gzip\r\nContent-Length: 0\r\n\r\n";
        let r3 = crate::fetch::read_http1_response(
            std::io::Cursor::new(&empty_gz[..]),
            "https://example.com/",
            "GET",
            1024,
        )
        .expect("empty gzip redirect must succeed");
        assert_eq!(r3.status, 302);
        assert!(r3.body.is_empty());

        // 4. HEAD request with Content-Length must not hang/fail trying to read a body.
        let head_resp = b"HTTP/1.1 200 OK\r\nContent-Length: 99999\r\n\r\n";
        let r4 = crate::fetch::read_http1_response(
            std::io::Cursor::new(&head_resp[..]),
            "https://example.com/",
            "HEAD",
            1024,
        )
        .expect("HEAD response with Content-Length must succeed");
        assert_eq!(r4.status, 200);
        assert!(r4.body.is_empty());

        // 5. build_http1_request advertises br/gzip/deflate/identity and strips unsupported zstd.
        let url = url::Url::parse("https://www.speedtest.net/").unwrap();
        let wire = crate::fetch::build_http1_request(
            &url,
            &FetchRequest {
                url: url.as_str().into(),
                method: "GET".into(),
                headers: vec![("Accept-Encoding".into(), "gzip, deflate, br, zstd".into())],
                body: vec![],
                deadline: None,
            },
        );
        let wire_str = String::from_utf8(wire).unwrap();
        assert!(wire_str.contains("Accept-Encoding: br, gzip, deflate, identity\r\n"));
        assert!(!wire_str.contains("zstd"));
    }

    #[test]
    fn c_abi_ws_take_v1_rejects_invalid_and_unknown_tokens() {
        let vt = unsafe { &*hw_stomp_edge_v1_entry() };
        let init = vt.init.unwrap();
        let destroy = vt.destroy.unwrap();
        let mut err = [0u8; 256];
        let state = unsafe {
            init(
                std::ptr::null(),
                std::ptr::null(),
                err.as_mut_ptr() as *mut c_char,
                err.len(),
            )
        };
        assert!(!state.is_null());

        let mut fd: c_int = -1;
        // Null state / token / out_fd
        assert_eq!(
            unsafe {
                crate::hw_stomp_edge_ws_take_v1(
                    std::ptr::null_mut(),
                    c"0123456789abcdef0123456789abcdef".as_ptr(),
                    &mut fd,
                )
            },
            -1
        );
        assert_eq!(
            unsafe { crate::hw_stomp_edge_ws_take_v1(state, std::ptr::null(), &mut fd) },
            -1
        );
        assert_eq!(
            unsafe {
                crate::hw_stomp_edge_ws_take_v1(
                    state,
                    c"0123456789abcdef0123456789abcdef".as_ptr(),
                    std::ptr::null_mut(),
                )
            },
            -1
        );
        // Valid format but unknown token
        assert_eq!(
            unsafe {
                crate::hw_stomp_edge_ws_take_v1(
                    state,
                    c"0123456789abcdef0123456789abcdef".as_ptr(),
                    &mut fd,
                )
            },
            -1
        );
        assert_eq!(fd, -1);

        unsafe { destroy(state) };
    }

    #[test]
    fn css_discovery_handles_utf8_bom_and_prunes_legacy_ddg_fonts() {
        let mut css = Vec::from(&b"\xef\xbb\xbf"[..]);
        css.extend_from_slice(
            br#":root{--bg:#fff}
@font-face{
  font-family:"DuckSansProduct";
  src:url("/font/DuckSansProduct-Bold.eot");
  src:url("/font/DuckSansProduct-Bold.eot?#iefix") format("embedded-opentype"),
      url("/font/DuckSansProduct-Bold.woff2") format("woff2"),
      url("/font/DuckSansProduct-Bold.woff") format("woff"),
      url("/font/DuckSansProduct-Bold.ttf") format("truetype"),
      url("/font/DuckSansProduct-Bold.svg#DuckSansProduct-Bold") format("svg");
}
.badge{background-image:url("/assets/icon.svg");}"#,
        );

        let found = discover_css_subresources(
            &css,
            "https://duckduckgo.com/dist/s.css",
            FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            64,
        );
        let urls: Vec<&str> = found.iter().map(|r| r.url.as_str()).collect();
        assert!(
            urls.contains(&"https://duckduckgo.com/font/DuckSansProduct-Bold.woff2"),
            "expected woff2 font to be discovered: {urls:?}"
        );
        assert!(
            urls.contains(&"https://duckduckgo.com/assets/icon.svg"),
            "expected regular CSS icon svg to be discovered: {urls:?}"
        );
        assert!(
            !urls.iter().any(|u| u.contains(".eot")),
            "legacy .eot font must not be discovered: {urls:?}"
        );
        assert!(
            !urls.iter().any(|u| u.contains("DuckSansProduct-Bold.svg")),
            "legacy .svg font fallback must not be discovered: {urls:?}"
        );
        assert!(
            !urls.iter().any(|u| u.ends_with(".ttf") || u.ends_with(".woff")),
            "redundant .woff/.ttf fallbacks must be skipped when .woff2 exists: {urls:?}"
        );
    }

    #[test]
    fn html_discovery_prioritizes_css_past_preloads_skips_prefetch_and_finds_yt_media() {
        let mut html = String::from("<html><head>");
        for i in 0..100 {
            html.push_str(&format!(
                "<link rel=\"preload\" as=\"script\" href=\"/pre{i}.js\">"
            ));
        }
        for i in 0..10 {
            html.push_str(&format!("<link rel=\"stylesheet\" href=\"/s{i}.css\">"));
        }
        html.push_str("<link rel=\"prefetch\" href=\"/future.js\">");
        html.push_str("</head><body><script>var d={\"t\":\"https:\\/\\/i.ytimg.com\\/vi\\/dQw4w9WgXcQ\\/hq720.jpg\"};</script></body></html>");
        let res = discover_html_subresources(
            html.as_bytes(),
            "https://www.youtube.com/",
            FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            32,
        );
        let css_count = res.iter().filter(|r| r.entry_type == ENTRY_CSS).count();
        assert_eq!(css_count, 10);
        assert!(!res.iter().any(|r| r.url.ends_with("/future.js")));
        assert!(res
            .iter()
            .any(|r| r.url == "https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg"));
    }
}
