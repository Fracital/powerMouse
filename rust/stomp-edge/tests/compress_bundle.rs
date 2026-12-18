//! Bundle-level checks for per-entry Brotli: gated on FLAG_BROTLI, frames
//! self-contained, already-compressed entries untouched.

use std::collections::HashMap;

use stomp_edge::bundler::{bundle_page, BundlerConfig};
use stomp_edge::compress::decompress_entry;
use stomp_edge::fetch::{FetchError, FetchRequest, FetchResponse, Fetcher};
use stomp_edge::wire::{
    decode_response_frame, encode_request, response_key, BundleEntry, PageBundleRequest,
    ENCODING_BROTLI, ENCODING_GZIP, ENCODING_RAW, ENTRY_FONT, ENTRY_HTML, ENTRY_JS,
    ENTRY_TRAILER, FLAG_BROTLI, FLAG_CSS, FLAG_FONTS, FLAG_GZIP, FLAG_ICONS, FLAG_JS,
    WIRE_VERSION,
};

struct Mock(HashMap<String, FetchResponse>);

impl Fetcher for Mock {
    fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
        self.0
            .get(&req.url)
            .cloned()
            .ok_or_else(|| FetchError::ConnectFailed(format!("not mocked: {}", req.url)))
    }
}

fn route(url: &str, ct: &str, body: Vec<u8>) -> (String, FetchResponse) {
    (
        url.to_string(),
        FetchResponse {
            status: 200,
            final_url: url.to_string(),
            content_type: ct.to_string(),
            headers: vec![],
            body,
        },
    )
}

fn js_blob(n: usize) -> Vec<u8> {
    let mut s = String::new();
    let mut i = 0;
    while s.len() < n {
        s.push_str(&format!("export function f{i}(a,b){{return a+b*{i};}}\n"));
        i += 1;
    }
    s.into_bytes()
}

fn run_with(flags: u8, brotli_quality: u32, gzip_level: u32) -> (Vec<BundleEntry>, Vec<Vec<u8>>) {
    let mut font = b"wOF2".to_vec();
    font.extend(std::iter::repeat(7u8).take(6000));
    let html = format!(
        "<html><head><script src=\"/app.js\"></script><link rel=\"stylesheet\" href=\"/a.css\"></head><body>{}</body></html>",
        "<p>hello</p>".repeat(200)
    );
    let routes: HashMap<_, _> = [
        route("https://example.com/", "text/html", html.into_bytes()),
        route("https://example.com/app.js", "application/javascript", js_blob(40_000)),
        route(
            "https://example.com/a.css",
            "text/css",
            b"@font-face{src:url('/f.woff2')} body{color:red}".repeat(30),
        ),
        route("https://example.com/f.woff2", "font/woff2", font),
    ]
    .into_iter()
    .collect();
    let key = [0x11u8; 16];
    let req = PageBundleRequest {
        key,
        version: WIRE_VERSION,
        flags,
        url: "https://example.com/".into(),
        method: "GET".into(),
        headers: vec![],
        cache_hashes: vec![],
        body: vec![],
    };
    let wire = encode_request(&req).unwrap();
    let cfg = BundlerConfig {
        brotli_quality,
        gzip_level,
        ..BundlerConfig::default()
    };
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    bundle_page(&wire, &cfg, &Mock(routes), None, None, |c, _| {
        chunks.push(c.to_vec());
        0
    })
    .expect("bundle");
    let rkey = response_key(&key);
    let entries = chunks
        .iter()
        .map(|c| decode_response_frame(c, &rkey).unwrap().0)
        .collect();
    (entries, chunks)
}

fn run(flags: u8, quality: u32) -> (Vec<BundleEntry>, Vec<Vec<u8>>) {
    run_with(flags, quality, 6)
}

const BASE: u8 = FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS;

#[test]
fn old_client_without_flag_gets_raw_entries() {
    let (entries, _) = run(BASE, 5);
    assert!(entries.iter().all(|e| e.encoding == ENCODING_RAW));
}

#[test]
fn quality_zero_disables_compression_even_with_flag() {
    let (entries, _) = run(BASE | FLAG_BROTLI, 0);
    assert!(entries.iter().all(|e| e.encoding == ENCODING_RAW));
}

#[test]
fn brotli_client_gets_packed_text_and_raw_woff2() {
    let (raw, raw_chunks) = run(BASE, 5);
    let (packed, packed_chunks) = run(BASE | FLAG_BROTLI, 5);
    assert_eq!(raw.len(), packed.len());
    let mut saw_js = false;
    let raw_by_key: HashMap<_, _> = raw
        .iter()
        .filter(|e| e.entry_type != stomp_edge::wire::ENTRY_MANIFEST)
        .map(|e| ((e.entry_type, e.final_url.as_str()), e))
        .collect();
    for p in &packed {
        if p.entry_type == stomp_edge::wire::ENTRY_MANIFEST {
            continue;
        }
        let r = raw_by_key
            .get(&(p.entry_type, p.final_url.as_str()))
            .copied()
            .expect("matching raw entry");
        match p.entry_type {
            ENTRY_HTML | ENTRY_JS => {
                assert_eq!(p.encoding, ENCODING_BROTLI, "type {}", p.entry_type);
                assert!(p.payload.len() < r.payload.len() / 2);
                saw_js |= p.entry_type == ENTRY_JS;
            }
            ENTRY_FONT => assert_eq!(p.encoding, ENCODING_RAW, "woff2 stays raw"),
            ENTRY_TRAILER => assert_eq!(p.encoding, ENCODING_RAW),
            _ => {}
        }
        // Self-contained frames: each one decodes on its own back to the raw entry
        // (the trailer carries the edge's elapsed time, which differs per run).
        if p.entry_type != ENTRY_TRAILER {
            assert_eq!(&decompress_entry(p).unwrap(), r);
        }
    }
    assert!(saw_js);
    let total = |c: &[Vec<u8>]| c.iter().map(|x| x.len()).sum::<usize>();
    assert!(total(&packed_chunks) * 2 < total(&raw_chunks));
}

#[test]
fn gzip_flag_packs_when_brotli_unset_and_brotli_wins_when_both_set() {
    let (raw, raw_chunks) = run_with(BASE, 5, 6);
    let (gz, gz_chunks) = run_with(BASE | FLAG_GZIP, 5, 6);
    assert_eq!(raw.len(), gz.len());
    let raw_by_key: HashMap<_, _> = raw
        .iter()
        .filter(|e| e.entry_type != stomp_edge::wire::ENTRY_MANIFEST)
        .map(|e| ((e.entry_type, e.final_url.as_str()), e))
        .collect();
    for p in &gz {
        if p.entry_type == stomp_edge::wire::ENTRY_MANIFEST {
            continue;
        }
        let r = raw_by_key
            .get(&(p.entry_type, p.final_url.as_str()))
            .copied()
            .expect("matching raw entry");
        match p.entry_type {
            ENTRY_HTML | ENTRY_JS => assert_eq!(p.encoding, ENCODING_GZIP),
            ENTRY_FONT | ENTRY_TRAILER => assert_eq!(p.encoding, ENCODING_RAW),
            _ => {}
        }
        if p.entry_type != ENTRY_TRAILER {
            assert_eq!(&decompress_entry(p).unwrap(), r);
        }
    }
    let total = |c: &[Vec<u8>]| c.iter().map(|x| x.len()).sum::<usize>();
    assert!(total(&gz_chunks) * 2 < total(&raw_chunks));

    // When client offers both, Brotli wins.
    let (both, _) = run_with(BASE | FLAG_BROTLI | FLAG_GZIP, 5, 6);
    assert!(both
        .iter()
        .any(|e| e.entry_type == ENTRY_JS && e.encoding == ENCODING_BROTLI));

    // Setting gzip_level = 0 disables Gzip even with FLAG_GZIP.
    let (off, _) = run_with(BASE | FLAG_GZIP, 5, 0);
    assert!(off.iter().all(|e| e.encoding == ENCODING_RAW));
}
