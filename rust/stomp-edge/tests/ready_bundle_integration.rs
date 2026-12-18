//! End-to-end integration tests for FLAG_SSR ready-state snapshots,
//! header forwarding/sanitization, and Brotli compression.

use std::collections::HashMap;
use std::sync::Mutex;

use stomp_edge::bundler::{bundle_page, BundlerConfig};
use stomp_edge::compress::decompress_entry;
use stomp_edge::fetch::{FetchError, FetchRequest, FetchResponse, Fetcher};
use stomp_edge::wire::{
    decode_response_frame, encode_request, response_key, BundleEntry, PageBundleRequest,
    ENTRY_DOM_SNAPSHOT, ENTRY_HTML, ENTRY_READY_STATE, ENTRY_STATE_HYDRATE, ENTRY_TRAILER,
    FLAG_BROTLI, FLAG_CSS, FLAG_FONTS, FLAG_ICONS, FLAG_JS, FLAG_SSR, WIRE_VERSION,
};

struct RecordingFetcher {
    routes: HashMap<String, FetchResponse>,
    recorded_headers: Mutex<Vec<(String, Vec<(String, String)>)>>,
}

impl Fetcher for RecordingFetcher {
    fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
        self.recorded_headers
            .lock()
            .unwrap()
            .push((req.url.clone(), req.headers.clone()));
        self.routes
            .get(&req.url)
            .cloned()
            .ok_or_else(|| FetchError::ConnectFailed(format!("not mocked: {}", req.url)))
    }
}

fn route(url: &str, ct: &str, body: Vec<u8>, headers: Vec<(&str, &str)>) -> (String, FetchResponse) {
    (
        url.to_string(),
        FetchResponse {
            status: 200,
            final_url: url.to_string(),
            content_type: ct.to_string(),
            headers: headers
                .into_iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            body,
        },
    )
}

fn run_bundle(
    url: &str,
    headers: Vec<(&str, &str)>,
    routes: HashMap<String, FetchResponse>,
) -> (Vec<BundleEntry>, Vec<(String, Vec<(String, String)>)>) {
    let key = [0x42u8; 16];
    let req = PageBundleRequest {
        key,
        version: WIRE_VERSION,
        flags: FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS | FLAG_SSR | FLAG_BROTLI,
        url: url.to_string(),
        method: "GET".into(),
        headers: headers
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        cache_hashes: vec![],
        body: vec![],
    };
    let wire = encode_request(&req).unwrap();
    let cfg = BundlerConfig::default();
    let fetcher = RecordingFetcher {
        routes,
        recorded_headers: Mutex::new(Vec::new()),
    };
    let mut chunks = Vec::new();
    bundle_page(&wire, &cfg, &fetcher, None, None, |c, _| {
        chunks.push(c.to_vec());
        0
    })
    .expect("bundle_page");

    let rkey = response_key(&key);
    let entries = chunks
        .into_iter()
        .map(|c| {
            let e = decode_response_frame(&c, &rkey).unwrap().0;
            decompress_entry(&e).unwrap()
        })
        .collect();
    let recorded = fetcher.recorded_headers.into_inner().unwrap();
    (entries, recorded)
}

#[test]
fn youtube_home_bundles_ready_snapshot_strips_internal_headers_and_keeps_cookies() {
    let routes: HashMap<_, _> = [
        route(
            "https://www.youtube.com/",
            "text/html; charset=utf-8",
            br#"<!doctype html><html><head><title>YouTube</title><link rel="stylesheet" href="/yt.css"></head><body><img src="/logo.png" loading="eager"><script src="/app.js"></script></body></html>"#.to_vec(),
            vec![("set-cookie", "VISITOR_INFO1_LIVE=xyz; Path=/; HttpOnly")],
        ),
        route(
            "https://www.youtube.com/yt.css",
            "text/css",
            b"body{background:#0f0f0f;color:#fff}".repeat(10),
            vec![],
        ),
        route(
            "https://www.youtube.com/logo.png",
            "image/png",
            b"\x89PNG\r\n\x1a\nYT".to_vec(),
            vec![],
        ),
        route(
            "https://www.youtube.com/app.js",
            "application/javascript",
            b"console.log('yt');".repeat(40),
            vec![],
        ),
    ]
    .into_iter()
    .collect();

    let req_headers = vec![
        ("User-Agent", "Mozilla/5.0 CustomBrowser/134"),
        ("x-stomp-viewport", "1920x1080;dpr=2;sw=2560;sh=1440"),
        ("x-stomp-screen", "2560x1440"),
        ("Sec-CH-Viewport-Width", "1920"),
        ("Sec-CH-Viewport-Height", "1080"),
        ("Sec-CH-DPR", "2"),
    ];

    let (entries, recorded) = run_bundle("https://www.youtube.com/", req_headers, routes);

    // Internal x-stomp-viewport / x-stomp-screen must never reach upstream hosts,
    // while User-Agent and Sec-CH-* viewport headers are forwarded faithfully.
    for (_url, hdrs) in &recorded {
        assert!(
            !hdrs
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("x-stomp-viewport")
                    || k.eq_ignore_ascii_case("x-stomp-screen")),
            "internal header leaked upstream: {hdrs:?}"
        );
        assert!(hdrs.iter().any(|(k, v)| k.eq_ignore_ascii_case("user-agent") && v == "Mozilla/5.0 CustomBrowser/134"));
        assert!(hdrs.iter().any(|(k, v)| k.eq_ignore_ascii_case("sec-ch-viewport-width") && v == "1920"));
        assert!(hdrs.iter().any(|(k, v)| k.eq_ignore_ascii_case("sec-ch-viewport-height") && v == "1080"));
    }

    let types: Vec<u8> = entries.iter().map(|e| e.entry_type).collect();
    let idx_ready = types.iter().position(|&t| t == ENTRY_READY_STATE).expect("READY_STATE");
    let idx_hydrate = types.iter().position(|&t| t == ENTRY_STATE_HYDRATE).expect("STATE_HYDRATE");
    let idx_snap = types.iter().position(|&t| t == ENTRY_DOM_SNAPSHOT).expect("DOM_SNAPSHOT");
    let idx_html = types.iter().position(|&t| t == ENTRY_HTML).expect("HTML fallback");
    assert!(idx_ready < idx_hydrate && idx_hydrate < idx_snap && idx_snap < idx_html);
    assert_eq!(types.last().copied(), Some(ENTRY_TRAILER));

    let snap_entry = &entries[idx_snap];
    assert!(snap_entry
        .headers
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case("set-cookie") && v.contains("VISITOR_INFO1_LIVE")));
    let snap_json = String::from_utf8(snap_entry.payload.clone()).unwrap();
    assert!(snap_json.contains("data-ready-src"));
    assert!(!snap_json.contains("stomp-yt-ready-shell"));
    assert!(entries.iter().any(|e| e.entry_type == stomp_edge::wire::ENTRY_ICON && e.status == 200));
}

#[test]
fn discord_login_runs_tier1_quickjs_state_without_fake_shell_and_preserves_wave2_fonts() {
    let mut links = String::new();
    for i in 0..140 {
        links.push_str(&format!("<link rel=\"stylesheet\" href=\"/assets/{i}.css\">"));
    }
    let html = format!(
        "<!doctype html><html><head><title>Discord</title>\
         <script>window.GLOBAL_ENV = {{ API_ENDPOINT: \"//discord.com/api\", API_VERSION: 9 }};</script>\
         {links}</head><body><div id=\"app-mount\"></div>\
         <script defer src=\"/assets/web.js\"></script></body></html>"
    );
    let mut routes: HashMap<String, FetchResponse> = HashMap::new();
    routes.insert(
        "https://discord.com/login".into(),
        FetchResponse {
            status: 200,
            final_url: "https://discord.com/login".into(),
            content_type: "text/html; charset=utf-8".into(),
            headers: vec![],
            body: html.into_bytes(),
        },
    );
    for i in 0..140 {
        let body = if i == 139 {
            b"@font-face{font-family:gg sans;src:url('/assets/ggsans.woff2') format('woff2')}".to_vec()
        } else {
            b"body{margin:0}".to_vec()
        };
        routes.insert(
            format!("https://discord.com/assets/{i}.css"),
            FetchResponse {
                status: 200,
                final_url: format!("https://discord.com/assets/{i}.css"),
                content_type: "text/css".into(),
                headers: vec![],
                body,
            },
        );
    }
    routes.insert(
        "https://discord.com/assets/ggsans.woff2".into(),
        FetchResponse {
            status: 200,
            final_url: "https://discord.com/assets/ggsans.woff2".into(),
            content_type: "font/woff2".into(),
            headers: vec![],
            body: b"wOF2MOCKFONT".to_vec(),
        },
    );
    routes.insert(
        "https://discord.com/assets/web.js".into(),
        FetchResponse {
            status: 200,
                final_url: "https://discord.com/assets/web.js".into(),
            content_type: "application/javascript".into(),
            headers: vec![],
            body: b"window.__webpack__ = true;".to_vec(),
        },
    );

    let (entries, _) = run_bundle("https://discord.com/login", vec![], routes);
    let snap = entries
        .iter()
        .find(|e| e.entry_type == ENTRY_DOM_SNAPSHOT)
        .expect("discord DOM_SNAPSHOT");
    let snap_str = String::from_utf8(snap.payload.clone()).unwrap();
    assert!(!snap_str.contains("stomp-ready-qr-root"), "must not inject fake QR overlay");
    assert!(snap_str.contains("gg sans"), "must inline @font-face CSS from past index 128");

    let hydrate = entries
        .iter()
        .find(|e| e.entry_type == ENTRY_STATE_HYDRATE)
        .expect("discord STATE_HYDRATE");
    let hyd_str = String::from_utf8(hydrate.payload.clone()).unwrap();
    assert!(hyd_str.contains("GLOBAL_ENV"));
    assert!(hyd_str.contains("//discord.com/api"));
    assert!(hyd_str.contains("inline:"), "executedScripts must include GLOBAL_ENV inline script");

    assert!(
        entries
            .iter()
            .any(|e| e.final_url == "https://discord.com/assets/ggsans.woff2"),
        "Wave 2 font must not be starved past 128 Wave 1 entries"
    );
}

#[test]
fn ready_js_suspends_cyclic_globals_dom_refs_storage_and_executed_scripts() {
    let html = br#"<!doctype html><html><head><title>SSR App</title></head><body><div id="root"></div><script>
        var box = document.getElementById("root");
        box.textContent = "Hydrated On Edge";
        box.setAttribute("data-ready", "yes");
        var cyclic = { label: "v1", el: box };
        cyclic.self = cyclic;
        window.__STATE__ = cyclic;
        localStorage.setItem("theme", "night");
    </script></body></html>"#;
    let routes: HashMap<_, _> = [route(
        "https://discord.com/login",
        "text/html; charset=utf-8",
        html.to_vec(),
        vec![],
    )]
    .into_iter()
    .collect();

    let (entries, _) = run_bundle("https://discord.com/login", vec![], routes);
    let snap = entries
        .iter()
        .find(|e| e.entry_type == ENTRY_DOM_SNAPSHOT)
        .expect("DOM_SNAPSHOT");
    let snap_str = String::from_utf8(snap.payload.clone()).unwrap();
    assert!(snap_str.contains("Hydrated On Edge"));
    assert!(snap_str.contains("data-ready"));
    assert!(snap_str.contains("data-stomp-ssr-node"));

    let hyd = entries
        .iter()
        .find(|e| e.entry_type == ENTRY_STATE_HYDRATE)
        .expect("STATE_HYDRATE");
    let hyd_str = String::from_utf8(hyd.payload.clone()).unwrap();
    assert!(hyd_str.contains("__STATE__"));
    assert!(hyd_str.contains("\"$tag\":\"dom\""));
    assert!(hyd_str.contains("\"localStorage\":{\"theme\":\"night\"}"));
    assert!(hyd_str.contains("\"domContentLoaded\":true"));
}

#[test]
fn google_reddit_and_fracital_ad_frame_ready_rules() {
    // 1. Reddit js_challenge falls back cleanly without DOM_SNAPSHOT.
    let challenge_routes: HashMap<_, _> = [route(
        "https://www.reddit.com/",
        "text/html",
        b"<html><body><div>js_challenge</div></body></html>".to_vec(),
        vec![],
    )]
    .into_iter()
    .collect();
    let (chal_entries, _) = run_bundle("https://www.reddit.com/", vec![], challenge_routes);
    assert!(!chal_entries.iter().any(|e| e.entry_type == ENTRY_DOM_SNAPSHOT));
    assert!(chal_entries.iter().any(|e| e.entry_type == ENTRY_HTML));

    // 2. Fracital /_/v ad frame eagerly discovers and inlines data-lazy-src creative image.
    let ad_routes: HashMap<_, _> = [
        route(
            "https://fracit.al/_/v?slot=box",
            "text/html",
            b"<html><body><img loading=\"lazy\" data-lazy-src=\"https://rev.iq/creative.png\"></body></html>".to_vec(),
            vec![],
        ),
        route(
            "https://rev.iq/creative.png",
            "image/png",
            b"\x89PNG\r\n\x1a\nCREATIVE".to_vec(),
            vec![],
        ),
    ]
    .into_iter()
    .collect();
    let (ad_entries, _) = run_bundle("https://fracit.al/_/v?slot=box", vec![], ad_routes);
    let snap = ad_entries
        .iter()
        .find(|e| e.entry_type == ENTRY_DOM_SNAPSHOT)
        .expect("fracital ad DOM_SNAPSHOT");
    let snap_str = String::from_utf8(snap.payload.clone()).unwrap();
    assert!(snap_str.contains("data-stomp-ssr"));
    assert!(ad_entries
        .iter()
        .any(|e| e.final_url == "https://rev.iq/creative.png" && e.status == 200));
}
