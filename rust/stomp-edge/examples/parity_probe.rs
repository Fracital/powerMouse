//! Cross-language wire parity probe for `test/vdom/edgeBundle.test.mjs`.
//! Reads raw Page Bundle v1 request bytes from stdin, runs `bundle_page` against a deterministic
//! mock site, and writes raw streamed response frames to stdout.
//! With `--hashes`, reads newline-delimited URLs from stdin and prints `u64` decimal hashes.

use std::collections::HashMap;
use std::io::{self, Read, Write};

use stomp_edge::bundler::{bundle_page, BundlerConfig};
use stomp_edge::fetch::{FetchError, FetchRequest, FetchResponse, Fetcher};
use stomp_edge::wire::fnv1a_64_url;

struct StaticSiteFetcher {
    routes: HashMap<String, FetchResponse>,
}

impl Fetcher for StaticSiteFetcher {
    fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
        self.routes
            .get(&req.url)
            .cloned()
            .ok_or_else(|| FetchError::ConnectFailed(format!("missing route: {}", req.url)))
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--hashes") {
        let mut input = String::new();
        io::stdin().read_to_string(&mut input).unwrap();
        let mut out = io::stdout().lock();
        for line in input.lines() {
            writeln!(out, "{}", fnv1a_64_url(line)).unwrap();
        }
        return;
    }

    let mut req_bytes = Vec::new();
    io::stdin().read_to_end(&mut req_bytes).unwrap();

    let mut routes = HashMap::new();
    routes.insert(
        "https://edge.test/app".into(),
        FetchResponse {
            status: 200,
            final_url: "https://edge.test/app".into(),
            content_type: "text/html; charset=utf-8".into(),
            headers: vec![("Content-Type".into(), "text/html; charset=utf-8".into())],
            body: br#"<!doctype html><html><head>
                <link rel="stylesheet" href="/style.css">
                <script src="/cached.js"></script>
                <script src="/bundle.js"></script>
                <link rel="icon" href="/fav.png">
            </head><body><h1>Edge 1-RTT</h1></body></html>"#
                .to_vec(),
        },
    );
    routes.insert(
        "https://edge.test/style.css".into(),
        FetchResponse {
            status: 200,
            final_url: "https://edge.test/style.css".into(),
            content_type: "text/css".into(),
            headers: vec![("Content-Type".into(), "text/css".into())],
            body: b"@font-face{src:url('/inter.woff2')} body{margin:0}".to_vec(),
        },
    );
    routes.insert(
        "https://edge.test/bundle.js".into(),
        FetchResponse {
            status: 200,
            final_url: "https://edge.test/bundle.js".into(),
            content_type: "application/javascript".into(),
            headers: vec![],
            body: b"window.__hydrated=true;".to_vec(),
        },
    );
    routes.insert(
        "https://edge.test/fav.png".into(),
        FetchResponse {
            status: 200,
            final_url: "https://edge.test/fav.png".into(),
            content_type: "image/png".into(),
            headers: vec![],
            body: vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
        },
    );
    routes.insert(
        "https://edge.test/inter.woff2".into(),
        FetchResponse {
            status: 200,
            final_url: "https://edge.test/inter.woff2".into(),
            content_type: "font/woff2".into(),
            headers: vec![],
            body: b"wOF2-parity-font".to_vec(),
        },
    );

    let fetcher = StaticSiteFetcher { routes };
    let mut all_frames = Vec::new();
    bundle_page(
        &req_bytes,
        &BundlerConfig::default(),
        &fetcher,
        None,
        Some("198.51.100.42"),
        |chunk, _is_final| {
            all_frames.extend_from_slice(chunk);
            0
        },
    )
    .expect("bundle_page failed");

    let mut out = io::stdout().lock();
    out.write_all(&all_frames).unwrap();
}
