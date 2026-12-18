//! Prints a Tier 0 ready bundle for the login fixture as hex fields, so
//! test/vdom/readyStateBundle.test.mjs can verify the Rust output with the
//! TypeScript client check. Usage: `cargo run --example ready_fixture`.

use stomp_edge::fetch::{FetchError, FetchRequest, FetchResponse, Fetcher};
use stomp_edge::ready::{capture_tier0, CaptureInput, CaptureOutcome, DEFAULT_RULES};

struct Css;

impl Fetcher for Css {
    fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
        if req.url.ends_with("/app.css") {
            Ok(FetchResponse {
                status: 200,
                final_url: req.url.clone(),
                content_type: "text/css".into(),
                headers: vec![],
                body: b"body{background:#111;color:#eee}.qr-box{width:200px}".to_vec(),
            })
        } else {
            Err(FetchError::ConnectFailed("no route".into()))
        }
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn main() {
    let html = include_bytes!("../tests/fixtures/ready_login.html");
    let rule = DEFAULT_RULES
        .iter()
        .find(|r| r.name == "static-dom-loaded")
        .expect("static-dom-loaded rule");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let out = capture_tier0(&CaptureInput {
        url: "https://login.static.example/login",
        html,
        rule,
        fetcher: &Css,
        viewport_width: 1440,
        user_agent: "Chrome/130",
        now_ms: now,
    });
    match out {
        CaptureOutcome::Ready(b) => println!(
            "{{\"marker\":\"{}\",\"snapshot\":\"{}\",\"state\":\"{}\",\"elapsedMs\":{}}}",
            hex(&b.ready_json),
            hex(&b.snapshot_json),
            hex(&b.state_json),
            b.meta.elapsed_ms
        ),
        CaptureOutcome::Fallback { reason, .. } => {
            eprintln!("fallback: {reason:?}");
            std::process::exit(1);
        }
    }
}
