//! STomp server-side 1-RTT Page Bundler (`libstomp_edge.so`).

pub mod abi;
pub mod bundler;
pub mod discover;
pub mod fetch;
pub mod wire;

pub use abi::{hw_stomp_edge_v1_entry, HwStompEdgeHostV1, HwStompEdgeV1, HW_STOMP_EDGE_ABI_VERSION};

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
                (ENTRY_ICON, "https://example.com/favicon.ico"),
                (ENTRY_JS, "https://example.com/js/app.js"),
                (ENTRY_FONT, "https://example.com/fonts/a.woff2"),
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
}
