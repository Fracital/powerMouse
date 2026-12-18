//! Core Page Bundler orchestration: HTML fetch -> immediate emit -> parallel subresource
//! discovery/fetch (with client cache-hash skipping & optional edge Redis) -> trailer.

use std::collections::{HashSet, VecDeque};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
#[cfg(feature = "ready")]
use std::time::{SystemTime, UNIX_EPOCH};

use crate::compress::{
    compress_entry_with, EntryCodec, DEFAULT_BROTLI_QUALITY, DEFAULT_GZIP_LEVEL,
};
use crate::discord_qr::{pre_dial_discord_qr, DiscordQrSession};
use crate::discover::{
    discover_css_subresources, discover_html_subresources_with_viewport, parse_viewport_hints,
    DiscoveredResource,
};
use crate::fetch::{EgressCheckFn, FetchRequest, FetchResponse, Fetcher};
#[cfg(feature = "ready")]
use crate::ready;
use crate::wire::{
    decode_request, encode_response_frame, encode_trailer_payload, fnv1a_64_url, response_key,
    BundleEntry, TrailerStats, ENCODING_RAW, ENTRY_CACHE_HIT_ACK, ENTRY_CSS,
    ENTRY_FONT, ENTRY_HTML, ENTRY_ICON, ENTRY_JS, ENTRY_TRAILER, ENTRY_WS_HANDOFF, FLAG_BROTLI,
    FLAG_CSS, FLAG_FONTS, FLAG_GZIP, FLAG_ICONS, FLAG_SSR,
};
#[cfg(feature = "ready")]
use crate::wire::ENTRY_DOM_SNAPSHOT;
use crate::ws_handoff::{
    pre_dial_targets_for_url, WsHandoffAnnouncement, WsHandoffPool, DEFAULT_DIAL_TIMEOUT,
    FIRST_FRAME_WAIT,
};

#[derive(Debug, Clone)]
pub struct BundlerConfig {
    pub max_subresources: usize,
    pub max_workers: usize,
    pub timeout_ms: u64,
    pub subresource_timeout_ms: u64,
    pub max_entry_bytes: usize,
    pub max_bundle_bytes: usize,
    pub redis_ttl_ms: u64,
    /// Brotli quality for entries when the client sets `FLAG_BROTLI` (0 turns it off).
    pub brotli_quality: u32,
    /// Gzip level for entries when `FLAG_GZIP` is negotiated without Brotli (0 turns it off).
    pub gzip_level: u32,
}

impl Default for BundlerConfig {
    fn default() -> Self {
        Self {
            max_subresources: 128,
            max_workers: 24,
            timeout_ms: 8000,
            subresource_timeout_ms: 4000,
            max_entry_bytes: 4 * 1024 * 1024,
            max_bundle_bytes: 16 * 1024 * 1024,
            redis_ttl_ms: 300_000,
            brotli_quality: DEFAULT_BROTLI_QUALITY,
            gzip_level: DEFAULT_GZIP_LEVEL,
        }
    }
}

impl BundlerConfig {
    /// Lightweight JSON integer field extraction so we don't need serde_json in the cdylib.
    pub fn from_json_str(json: &str) -> Self {
        let mut cfg = Self::default();
        if let Some(v) = extract_json_u64(json, "max_subresources") {
            cfg.max_subresources = (v as usize).clamp(1, 512);
        }
        if let Some(v) = extract_json_u64(json, "max_workers") {
            cfg.max_workers = (v as usize).clamp(1, 32);
        }
        if let Some(v) = extract_json_u64(json, "timeout_ms") {
            cfg.timeout_ms = v.clamp(250, 60_000);
        }
        if let Some(v) = extract_json_u64(json, "subresource_timeout_ms") {
            cfg.subresource_timeout_ms = v.clamp(250, 60_000);
        }
        if let Some(v) = extract_json_u64(json, "max_entry_bytes") {
            cfg.max_entry_bytes = (v as usize).clamp(4096, 32 * 1024 * 1024);
        }
        if let Some(v) = extract_json_u64(json, "max_bundle_bytes") {
            cfg.max_bundle_bytes = (v as usize).clamp(64 * 1024, 64 * 1024 * 1024);
        }
        if let Some(v) = extract_json_u64(json, "redis_ttl_ms") {
            cfg.redis_ttl_ms = v.clamp(1000, 86_400_000);
        }
        if let Some(v) = extract_json_u64(json, "brotli_quality") {
            cfg.brotli_quality = (v as u32).min(11);
        }
        if let Some(v) = extract_json_u64(json, "gzip_level") {
            cfg.gzip_level = (v as u32).min(9);
        }
        cfg
    }
}

fn extract_json_u64(json: &str, key: &str) -> Option<u64> {
    let needle = format!("\"{key}\"");
    let pos = json.find(&needle)?;
    let rest = &json[pos + needle.len()..];
    let colon = rest.find(':')?;
    let after = rest[colon + 1..].trim_start();
    let end = after
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(after.len());
    after[..end].parse::<u64>().ok()
}

pub trait EdgeCache: Send + Sync {
    fn get(&self, key: &str) -> Option<Vec<u8>>;
    fn set(&self, key: &str, val: &[u8], ttl_ms: u64);
}

/// Serialize/deserialize a cached subresource `(content_type, body)` in edge Redis.
fn encode_cached_subresource(ct: &str, body: &[u8]) -> Vec<u8> {
    let ctb = ct.as_bytes();
    let ctl = ctb.len().min(u16::MAX as usize);
    let mut out = Vec::with_capacity(2 + ctl + body.len());
    out.extend_from_slice(&(ctl as u16).to_le_bytes());
    out.extend_from_slice(&ctb[..ctl]);
    out.extend_from_slice(body);
    out
}

fn decode_cached_subresource(raw: &[u8]) -> Option<(String, Vec<u8>)> {
    if raw.len() < 2 {
        return None;
    }
    let ctl = u16::from_le_bytes([raw[0], raw[1]]) as usize;
    if raw.len() < 2 + ctl {
        return None;
    }
    let ct = String::from_utf8(raw[2..2 + ctl].to_vec()).ok()?;
    let body = raw[2 + ctl..].to_vec();
    Some((ct, body))
}

fn is_spoofable_ip_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "x-real-ip"
            | "x-forwarded-for"
            | "x-forwarded-proto"
            | "forwarded"
            | "cf-connecting-ip"
            | "true-client-ip"
    )
}

fn has_header(headers: &[(String, String)], lower_name: &str) -> bool {
    headers
        .iter()
        .any(|(k, _)| k.eq_ignore_ascii_case(lower_name))
}

fn origin_of(url: &str) -> Option<(String, String, u16)> {
    let rest = url
        .strip_prefix("https://")
        .map(|r| ("https", 443u16, r))
        .or_else(|| url.strip_prefix("http://").map(|r| ("http", 80u16, r)))?;
    let authority = rest.2.split(['/', '?', '#']).next()?;
    let hostport = authority.rsplit('@').next()?;
    let (host, port) = if let Some(after_open) = hostport.strip_prefix('[') {
        let end = after_open.find(']')?;
        let h = &after_open[..end];
        let p = after_open[end + 1..]
            .strip_prefix(':')
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(rest.1);
        (h.to_ascii_lowercase(), p)
    } else if let Some((h, p_str)) = hostport.rsplit_once(':') {
        let p = p_str.parse::<u16>().unwrap_or(rest.1);
        (h.to_ascii_lowercase(), p)
    } else {
        (hostport.to_ascii_lowercase(), rest.1)
    };
    Some((rest.0.to_owned(), host, port))
}

fn origin_header_value(url: &str) -> Option<String> {
    let (scheme, host, port) = origin_of(url)?;
    let default_port = if scheme == "https" { 443 } else { 80 };
    let host_fmt = if host.contains(':') {
        format!("[{host}]")
    } else {
        host
    };
    if port == default_port {
        Some(format!("{scheme}://{host_fmt}"))
    } else {
        Some(format!("{scheme}://{host_fmt}:{port}"))
    }
}

fn is_two_label_public_suffix(s: &str) -> bool {
    matches!(
        s,
        "co.uk"
            | "org.uk"
            | "ac.uk"
            | "gov.uk"
            | "com.au"
            | "net.au"
            | "org.au"
            | "co.jp"
            | "ne.jp"
            | "or.jp"
            | "com.br"
            | "com.cn"
            | "com.mx"
            | "co.in"
            | "co.kr"
            | "co.nz"
            | "co.za"
            | "github.io"
            | "gitlab.io"
            | "pages.dev"
            | "workers.dev"
            | "vercel.app"
            | "netlify.app"
            | "herokuapp.com"
            | "appspot.com"
            | "cloudfront.net"
            | "amazonaws.com"
            | "azurewebsites.net"
            | "googleapis.com"
    )
}

fn registrable_site(host: &str) -> String {
    let trimmed = host.trim_end_matches('.');
    if trimmed.contains(':') || trimmed.parse::<IpAddr>().is_ok() {
        return trimmed.to_owned();
    }
    let parts: Vec<&str> = trimmed.split('.').filter(|p| !p.is_empty()).collect();
    if parts.len() <= 2 {
        return trimmed.to_owned();
    }
    let last_two = format!("{}.{}", parts[parts.len() - 2], parts[parts.len() - 1]);
    if parts.len() >= 3 && is_two_label_public_suffix(&last_two) {
        format!("{}.{}", parts[parts.len() - 3], last_two)
    } else {
        last_two
    }
}

pub(crate) fn compute_sec_fetch_site(initiator_url: Option<&str>, target_url: &str) -> &'static str {
    let Some(init_url) = initiator_url.filter(|s| !s.is_empty()) else {
        return "none";
    };
    let (Some(a), Some(b)) = (origin_of(init_url), origin_of(target_url)) else {
        return "cross-site";
    };
    if a == b {
        "same-origin"
    } else if a.0 == b.0 && registrable_site(&a.1) == registrable_site(&b.1) {
        "same-site"
    } else {
        "cross-site"
    }
}

fn is_internal_bundle_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("x-stomp-viewport") || name.eq_ignore_ascii_case("x-stomp-screen")
}

fn is_discord_login_url(raw_url: &str) -> bool {
    let Ok(u) = url::Url::parse(raw_url) else {
        return false;
    };
    (u.scheme() == "https" || u.scheme() == "http")
        && u.host_str().is_some_and(|h| h.eq_ignore_ascii_case("discord.com"))
        && u.path().starts_with("/login")
}

enum PreDialOutcome {
    Qr(DiscordQrSession),
    Raw(WsHandoffAnnouncement),
}

fn spawn_ws_pre_dial(
    target_url: &str,
    want_qr_handshake: bool,
    pool: &Arc<WsHandoffPool>,
    req_ua: Option<&str>,
    ws_egress_check: Option<&EgressCheckFn>,
    dial_timeout: Duration,
) -> Vec<std::thread::JoinHandle<Option<PreDialOutcome>>> {
    let mut handles = Vec::new();
    let targets = pre_dial_targets_for_url(target_url);
    for target in targets {
        let p = pool.clone();
        let ws_url = target.ws_url;
        let origin = target.origin;
        let ua = req_ua.map(str::to_owned);
        let egress = ws_egress_check.cloned();
        let use_qr = want_qr_handshake
            && is_discord_login_url(target_url)
            && ws_url.contains("remote-auth-gateway.discord.gg");
        handles.push(std::thread::spawn(move || {
            if use_qr {
                if let Ok(sess) =
                    pre_dial_discord_qr(&p, &origin, ua.as_deref(), egress.as_ref(), dial_timeout)
                {
                    return Some(PreDialOutcome::Qr(sess));
                }
            }
            p.pre_dial(
                &ws_url,
                &origin,
                ua.as_deref(),
                egress.as_ref(),
                dial_timeout,
                FIRST_FRAME_WAIT,
            )
            .ok()
            .map(PreDialOutcome::Raw)
        }));
    }
    handles
}

fn sanitize_and_stamp_request_headers(
    headers: &[(String, String)],
    target_url: &str,
    client_ip: Option<&str>,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = headers
        .iter()
        .filter(|(k, _)| !is_spoofable_ip_header(k) && !is_internal_bundle_header(k))
        .cloned()
        .collect();
    let referer = out
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("referer"))
        .map(|(_, v)| v.clone());
    if !has_header(&out, "accept") {
        out.push((
            "Accept".into(),
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8".into(),
        ));
    }
    if !has_header(&out, "sec-fetch-dest") {
        out.push(("Sec-Fetch-Dest".into(), "document".into()));
    }
    if !has_header(&out, "sec-fetch-mode") {
        out.push(("Sec-Fetch-Mode".into(), "navigate".into()));
    }
    if !has_header(&out, "sec-fetch-site") {
        let site = compute_sec_fetch_site(referer.as_deref(), target_url);
        out.push(("Sec-Fetch-Site".into(), site.into()));
    }
    if !has_header(&out, "sec-fetch-user") {
        out.push(("Sec-Fetch-User".into(), "?1".into()));
    }
    if !has_header(&out, "upgrade-insecure-requests") {
        out.push(("Upgrade-Insecure-Requests".into(), "1".into()));
    }
    if let Some(ip) = client_ip.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(("X-Real-IP".into(), ip.to_owned()));
        out.push(("X-Forwarded-For".into(), ip.to_owned()));
        out.push(("X-Forwarded-Proto".into(), "https".into()));
    }
    out
}

fn subresource_request_headers_for(
    doc_headers: &[(String, String)],
    doc_url: &str,
    res: &DiscoveredResource,
    client_ip: Option<&str>,
) -> Vec<(String, String)> {
    let site = compute_sec_fetch_site(Some(doc_url), &res.url);
    let mut out = Vec::with_capacity(14);
    for (k, v) in doc_headers {
        let lower = k.to_ascii_lowercase();
        if lower == "user-agent"
            || lower == "accept-language"
            || lower == "sec-ch-ua"
            || lower == "sec-ch-ua-mobile"
            || lower == "sec-ch-ua-platform"
            || lower == "sec-ch-viewport-width"
            || lower == "sec-ch-viewport-height"
            || lower == "sec-ch-dpr"
            || lower == "sec-ch-prefers-color-scheme"
        {
            out.push((k.clone(), v.clone()));
        } else if lower == "cookie" && site != "cross-site" {
            out.push((k.clone(), v.clone()));
        }
    }
    let (dest, mode, accept) = match res.entry_type {
        ENTRY_CSS => ("style", "no-cors", "text/css,*/*;q=0.1"),
        ENTRY_JS => ("script", "no-cors", "*/*"),
        ENTRY_FONT => ("font", "cors", "*/*"),
        ENTRY_ICON => (
            "image",
            "no-cors",
            "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        ),
        _ => ("empty", "cors", "*/*"),
    };
    out.push(("Accept".into(), accept.into()));
    out.push(("Sec-Fetch-Dest".into(), dest.into()));
    out.push(("Sec-Fetch-Mode".into(), mode.into()));
    out.push(("Sec-Fetch-Site".into(), site.into()));
    if mode == "cors" {
        if let Some(origin) = origin_header_value(doc_url) {
            out.push(("Origin".into(), origin));
        }
    }
    out.push(("Referer".into(), doc_url.to_owned()));
    if let Some(ip) = client_ip.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(("X-Real-IP".into(), ip.to_owned()));
        out.push(("X-Forwarded-For".into(), ip.to_owned()));
        out.push(("X-Forwarded-Proto".into(), "https".into()));
    }
    out
}

/// Filter response headers to avoid hop-by-hop / stale encoding headers after decompression.
fn clean_response_headers(
    headers: &[(String, String)],
    allow_set_cookie: bool,
) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(k, _)| {
            let l = k.to_ascii_lowercase();
            if !allow_set_cookie && l == "set-cookie" {
                return false;
            }
            l != "content-encoding"
                && l != "transfer-encoding"
                && l != "connection"
                && l != "keep-alive"
                && l != "content-length"
        })
        .cloned()
        .collect()
}

pub fn bundle_page<F, E>(
    req_buf: &[u8],
    config: &BundlerConfig,
    fetcher: &F,
    cache: Option<&dyn EdgeCache>,
    client_ip: Option<&str>,
    emit_chunk: E,
) -> Result<TrailerStats, String>
where
    F: Fetcher,
    E: FnMut(&[u8], bool) -> i32 + Send,
{
    bundle_page_with_ws(req_buf, config, fetcher, cache, client_ip, None, None, emit_chunk)
}

pub fn bundle_page_with_ws<F, E>(
    req_buf: &[u8],
    config: &BundlerConfig,
    fetcher: &F,
    cache: Option<&dyn EdgeCache>,
    client_ip: Option<&str>,
    ws_pool: Option<Arc<WsHandoffPool>>,
    ws_egress_check: Option<EgressCheckFn>,
    emit_chunk: E,
) -> Result<TrailerStats, String>
where
    F: Fetcher,
    E: FnMut(&[u8], bool) -> i32 + Send,
{
    let started = Instant::now();
    let req = decode_request(req_buf).map_err(|e| format!("decode request failed: {e}"))?;
    let resp_key = response_key(&req.key);
    let client_cache: HashSet<u64> = req.cache_hashes.iter().copied().collect();

    // 0. Kick off server-side WebSocket pre-dialing in parallel with the primary HTML
    //    fetch (e.g. Discord `/login` -> `wss://remote-auth-gateway.discord.gg/?v=2`)
    //    so TLS + WS Upgrade + initial `hello` frame overlap with HTML/JS/CSS bundling.
    let req_ua: Option<String> = req
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
        .map(|(_, v)| v.clone());
    let viewport = parse_viewport_hints(&req.headers);
    let want_ssr = (req.flags & FLAG_SSR) != 0;
    let mut ws_handles: Vec<std::thread::JoinHandle<Option<PreDialOutcome>>> = Vec::new();
    if let Some(pool) = ws_pool.as_ref() {
        let dial_timeout = Duration::from_millis(config.subresource_timeout_ms.min(4000))
            .max(Duration::from_millis(1000))
            .min(DEFAULT_DIAL_TIMEOUT);
        ws_handles = spawn_ws_pre_dial(
            &req.url,
            want_ssr,
            pool,
            req_ua.as_deref(),
            ws_egress_check.as_ref(),
            dial_timeout,
        );
    }

    // Negotiate entry codec: prefer Brotli when both are offered, fall back
    // to Gzip when only FLAG_GZIP is set, else Raw.
    let entry_codec = if (req.flags & FLAG_BROTLI) != 0 && config.brotli_quality > 0 {
        EntryCodec::Brotli(config.brotli_quality)
    } else if (req.flags & FLAG_GZIP) != 0 && config.gzip_level > 0 {
        EntryCodec::Gzip(config.gzip_level)
    } else {
        EntryCodec::Raw
    };
    let emit_mu = Mutex::new(emit_chunk);
    let aborted = AtomicBool::new(false);
    let total_entries = AtomicU16::new(0);
    let skipped_cached = AtomicU16::new(0);
    let total_bundle_bytes = AtomicUsize::new(0);
    let sub_deadline = started + Duration::from_millis(config.subresource_timeout_ms.min(config.timeout_ms));

    let emit_entry = |entry: &BundleEntry, is_final: bool| -> bool {
        if aborted.load(Ordering::Relaxed) && !is_final {
            return false;
        }
        // Compress before masking, outside the emit lock, so entries pack in parallel.
        let packed = compress_entry_with(entry, entry_codec);
        let frame = encode_response_frame(packed.as_ref().unwrap_or(entry), &resp_key);
        let rc = {
            let mut guard = emit_mu.lock().unwrap_or_else(|e| e.into_inner());
            (*guard)(&frame, is_final)
        };
        if rc != 0 {
            aborted.store(true, Ordering::Relaxed);
            return false;
        }
        if entry.entry_type != ENTRY_TRAILER {
            total_entries.fetch_add(1, Ordering::Relaxed);
        }
        true
    };

    // 1. Fetch primary HTML document (strip client-supplied IP headers, stamp Fetch Metadata & verified client_ip).
    let doc_fetch = FetchRequest {
        url: req.url.clone(),
        method: req.method.clone(),
        headers: sanitize_and_stamp_request_headers(&req.headers, &req.url, client_ip),
        body: req.body.clone(),
    };
    let doc_resp = fetcher
        .fetch(&doc_fetch)
        .map_err(|e| format!("primary fetch failed: {e}"))?;

    let doc_final_url = doc_resp.final_url.clone();
    total_bundle_bytes.fetch_add(doc_resp.body.len(), Ordering::Relaxed);
    let doc_clean_headers = clean_response_headers(&doc_resp.headers, true);
    let doc_entry = BundleEntry {
        entry_type: ENTRY_HTML,
        encoding: ENCODING_RAW,
        status: doc_resp.status,
        url_hash: fnv1a_64_url(&doc_final_url),
        final_url: doc_final_url.clone(),
        content_type: doc_resp.content_type.clone(),
        headers: doc_clean_headers.clone(),
        payload: doc_resp.body.clone(),
    };

    let is_html = doc_resp.content_type.is_empty()
        || doc_resp.content_type.to_ascii_lowercase().contains("html");
    #[cfg(feature = "ready")]
    let ready_rule = if want_ssr && is_html && (200..300).contains(&doc_resp.status) {
        ready::match_exact_ready_rule(ready::DEFAULT_RULES, &doc_final_url)
    } else {
        None
    };
    #[cfg(not(feature = "ready"))]
    let ready_rule: Option<()> = None;

    // Emit HTML immediately for non-ready routes so the browser starts hydrating on RTT 1;
    // ready routes wait until collected CSS/images/QR complete and emit WS_HANDOFF -> READY -> HTML fallback.
    if ready_rule.is_none() && !emit_entry(&doc_entry, false) {
        return Err("client aborted during HTML emit".into());
    }

    // If the primary request redirected to a page with WS pre-dial targets (e.g. `/` -> `/login`)
    // that weren't started for `req.url`, kick them off now in parallel with subresources.
    if ws_handles.is_empty() && doc_final_url != req.url {
        if let Some(pool) = ws_pool.as_ref() {
            let dial_timeout = Duration::from_millis(config.subresource_timeout_ms.min(4000))
                .max(Duration::from_millis(1000))
                .min(DEFAULT_DIAL_TIMEOUT);
            ws_handles = spawn_ws_pre_dial(
                &doc_final_url,
                want_ssr,
                pool,
                req_ua.as_deref(),
                ws_egress_check.as_ref(),
                dial_timeout,
            );
        }
    }

    // 2. Discover subresources from HTML (only if primary response looks like HTML or 2xx).
    let mut seen_urls: HashSet<String> = HashSet::new();
    seen_urls.insert(doc_final_url.clone());

    let mut to_fetch: Vec<DiscoveredResource> = Vec::new();
    if is_html && (200..400).contains(&doc_resp.status) && req.flags != 0 {
        let mut discovered = discover_html_subresources_with_viewport(
            &doc_resp.body,
            &doc_final_url,
            req.flags,
            config.max_subresources,
            viewport,
        );
        // Prioritize critical render-blocking resources (CSS -> FONT -> JS -> ICON/image)
        // for concurrent worker scheduling while preserving document order within each tier.
        discovered.sort_by_key(|r| match r.entry_type {
            ENTRY_CSS => 0u8,
            ENTRY_FONT => 1u8,
            ENTRY_JS => 2u8,
            _ => 3u8,
        });
        for res in discovered {
            if !seen_urls.insert(res.url.clone()) {
                continue;
            }
            let h = fnv1a_64_url(&res.url);
            if client_cache.contains(&h) {
                let ack = BundleEntry {
                    entry_type: ENTRY_CACHE_HIT_ACK,
                    encoding: ENCODING_RAW,
                    status: 304,
                    url_hash: h,
                    final_url: res.url,
                    content_type: String::new(),
                    headers: Vec::new(),
                    payload: Vec::new(),
                };
                if !emit_entry(&ack, false) {
                    break;
                }
                skipped_cached.fetch_add(1, Ordering::Relaxed);
            } else {
                to_fetch.push(res);
            }
        }
    }

    // 3. Parallel fetch of discovered subresources, collecting nested CSS resources
    //    and (when a ready-state rule applies) small CSS/image assets for instant frame-0 inlining.
    let nested_css_resources: Mutex<Vec<DiscoveredResource>> = Mutex::new(Vec::new());
    let ready_css: Mutex<Vec<(String, Vec<u8>)>> = Mutex::new(Vec::new());
    let ready_imgs: Mutex<Vec<(String, String, Vec<u8>)>> = Mutex::new(Vec::new());
    let collect_ready_assets = ready_rule.is_some();
    let collect_asset = |entry: &BundleEntry| {
        if !collect_ready_assets || !(200..300).contains(&entry.status) || entry.payload.is_empty() {
            return;
        }
        if entry.entry_type == ENTRY_CSS && entry.payload.len() <= 256 * 1024 {
            let mut g = ready_css.lock().unwrap_or_else(|e| e.into_inner());
            if g.len() < 24 {
                g.push((entry.final_url.clone(), entry.payload.clone()));
            }
        } else if entry.entry_type == ENTRY_ICON && entry.payload.len() <= 96 * 1024 {
            let mime = entry
                .content_type
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if mime.starts_with("image/") {
                let mut g = ready_imgs.lock().unwrap_or_else(|e| e.into_inner());
                if g.len() < 48 {
                    g.push((entry.final_url.clone(), mime, entry.payload.clone()));
                }
            }
        }
    };

    if !to_fetch.is_empty() && !aborted.load(Ordering::Relaxed) {
        let worker_count = config.max_workers.min(to_fetch.len()).max(1);
        let queue = Mutex::new(VecDeque::from(to_fetch));

        std::thread::scope(|s| {
            for _ in 0..worker_count {
                let queue_ref = &queue;
                let doc_headers_ref = &req.headers;
                let doc_url_ref = &doc_final_url;
                let nested_ref = &nested_css_resources;
                let emit_ref = &emit_entry;
                let aborted_ref = &aborted;
                let bundle_bytes_ref = &total_bundle_bytes;
                let collect_ref = &collect_asset;

                s.spawn(move || loop {
                    if aborted_ref.load(Ordering::Relaxed)
                        || Instant::now() >= sub_deadline
                        || bundle_bytes_ref.load(Ordering::Relaxed) >= config.max_bundle_bytes
                    {
                        break;
                    }
                    let item = {
                        let mut q = queue_ref.lock().unwrap_or_else(|e| e.into_inner());
                        q.pop_front()
                    };
                    let Some(res) = item else { break };

                    let sub_headers =
                        subresource_request_headers_for(doc_headers_ref, doc_url_ref, &res, client_ip);
                    if let Some(entry) = fetch_or_cache_subresource(
                        &res,
                        doc_url_ref,
                        &sub_headers,
                        fetcher,
                        cache,
                        config,
                        bundle_bytes_ref,
                    ) {
                        // Discover 1-level deep CSS @import, @font-face url(...), and critical icons
                        if res.entry_type == ENTRY_CSS
                            && (req.flags & (FLAG_CSS | FLAG_FONTS | FLAG_ICONS)) != 0
                            && (200..400).contains(&entry.status)
                        {
                            let css_subs = discover_css_subresources(
                                &entry.payload,
                                &entry.final_url,
                                req.flags,
                                config.max_subresources,
                            );
                            if !css_subs.is_empty() {
                                let mut n = nested_ref.lock().unwrap_or_else(|e| e.into_inner());
                                n.extend(css_subs);
                            }
                        }
                        collect_ref(&entry);
                        if !emit_ref(&entry, false) {
                            break;
                        }
                    }
                });
            }
        });
    }

    // 4. Second wave: CSS @import and @font-face subresources.
    let mut wave2: Vec<DiscoveredResource> = Vec::new();
    let remaining_budget = config
        .max_subresources
        .saturating_sub(seen_urls.len().saturating_sub(1));
    if remaining_budget > 0 && !aborted.load(Ordering::Relaxed) {
        let nested = nested_css_resources
            .into_inner()
            .unwrap_or_else(|e| e.into_inner());
        for res in nested {
            if wave2.len() >= remaining_budget {
                break;
            }
            if !seen_urls.insert(res.url.clone()) {
                continue;
            }
            let h = fnv1a_64_url(&res.url);
            if client_cache.contains(&h) {
                let ack = BundleEntry {
                    entry_type: ENTRY_CACHE_HIT_ACK,
                    encoding: ENCODING_RAW,
                    status: 304,
                    url_hash: h,
                    final_url: res.url,
                    content_type: String::new(),
                    headers: Vec::new(),
                    payload: Vec::new(),
                };
                if !emit_entry(&ack, false) {
                    break;
                }
                skipped_cached.fetch_add(1, Ordering::Relaxed);
            } else {
                wave2.push(res);
            }
        }
    }

    if !wave2.is_empty() && !aborted.load(Ordering::Relaxed) {
        let worker_count = config.max_workers.min(wave2.len()).max(1);
        let queue = Mutex::new(VecDeque::from(wave2));

        std::thread::scope(|s| {
            for _ in 0..worker_count {
                let queue_ref = &queue;
                let doc_headers_ref = &req.headers;
                let doc_url_ref = &doc_final_url;
                let emit_ref = &emit_entry;
                let aborted_ref = &aborted;
                let bundle_bytes_ref = &total_bundle_bytes;
                let collect_ref = &collect_asset;

                s.spawn(move || loop {
                    if aborted_ref.load(Ordering::Relaxed)
                        || Instant::now() >= sub_deadline
                        || bundle_bytes_ref.load(Ordering::Relaxed) >= config.max_bundle_bytes
                    {
                        break;
                    }
                    let item = {
                        let mut q = queue_ref.lock().unwrap_or_else(|e| e.into_inner());
                        q.pop_front()
                    };
                    let Some(res) = item else { break };

                    let sub_headers =
                        subresource_request_headers_for(doc_headers_ref, doc_url_ref, &res, client_ip);
                    if let Some(entry) = fetch_or_cache_subresource(
                        &res,
                        doc_url_ref,
                        &sub_headers,
                        fetcher,
                        cache,
                        config,
                        bundle_bytes_ref,
                    ) {
                        collect_ref(&entry);
                        if !emit_ref(&entry, false) {
                            break;
                        }
                    }
                });
            }
        });
    }

    // 4.5. Emit any completed server-side WebSocket handoff announcements (ENTRY_WS_HANDOFF = 12)
    //      BEFORE any ready snapshot so inline scripts adopting a pre-dialed socket find it registered.
    let mut _qr_session: Option<DiscordQrSession> = None;
    if !ws_handles.is_empty() && !aborted.load(Ordering::Relaxed) {
        for handle in ws_handles {
            if let Ok(Some(outcome)) = handle.join() {
                let ann = match outcome {
                    PreDialOutcome::Qr(sess) => {
                        let a = sess.announcement.clone();
                        _qr_session = Some(sess);
                        a
                    }
                    PreDialOutcome::Raw(ann) => ann,
                };
                let payload = ann.to_json_bytes();
                let entry = BundleEntry {
                    entry_type: ENTRY_WS_HANDOFF,
                    encoding: ENCODING_RAW,
                    status: 101,
                    url_hash: fnv1a_64_url(&ann.url),
                    final_url: ann.url,
                    content_type: "application/json".to_owned(),
                    headers: Vec::new(),
                    payload,
                };
                if !emit_entry(&entry, false) {
                    break;
                }
            }
        }
    }

    // 4.6. Emit Ready-State snapshot (READY_STATE -> STATE_HYDRATE -> DOM_SNAPSHOT) when matched,
    //      preserving Set-Cookie and primary status/headers on DOM_SNAPSHOT, then emit HTML fallback.
    #[cfg(feature = "ready")]
    if let Some(rule) = ready_rule {
        if !aborted.load(Ordering::Relaxed) {
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let ua_str = req_ua.as_deref().unwrap_or("");
            let ready_bundle = if rule.name == "discord-login-qr" {
                _qr_session.as_ref().and_then(|sess| {
                    ready::discord_qr_ready_bundle(
                        &doc_final_url,
                        &doc_resp.body,
                        sess,
                        viewport.width,
                        ua_str,
                        now_ms,
                    )
                })
            } else {
                let css_list = ready_css.into_inner().unwrap_or_else(|e| e.into_inner());
                let img_list = ready_imgs.into_inner().unwrap_or_else(|e| e.into_inner());
                match ready::capture_bundled_ready(
                    rule,
                    &doc_final_url,
                    &doc_resp.body,
                    &css_list,
                    &img_list,
                    viewport.width,
                    ua_str,
                    now_ms,
                ) {
                    ready::CaptureOutcome::Ready(b) => Some(*b),
                    ready::CaptureOutcome::Fallback { .. } => None,
                }
            };
            if let Some(bundle) = ready_bundle {
                for mut re in ready::bundle_entries(&doc_final_url, &bundle) {
                    if re.entry_type == ENTRY_DOM_SNAPSHOT {
                        re.status = doc_resp.status;
                        let mut merged_headers = doc_clean_headers.clone();
                        merged_headers.extend(re.headers);
                        re.headers = merged_headers;
                    }
                    if !emit_entry(&re, false) {
                        break;
                    }
                }
            }
            if !aborted.load(Ordering::Relaxed) {
                let _ = emit_entry(&doc_entry, false);
            }
        }
    }

    // 5. Emit final trailer frame.
    let stats = TrailerStats {
        total_entries: total_entries.load(Ordering::Relaxed),
        edge_elapsed_ms: started.elapsed().as_millis().min(u32::MAX as u128) as u32,
        skipped_cached: skipped_cached.load(Ordering::Relaxed),
    };
    let trailer = BundleEntry {
        entry_type: ENTRY_TRAILER,
        encoding: ENCODING_RAW,
        status: 200,
        url_hash: 0,
        final_url: String::new(),
        content_type: String::new(),
        headers: Vec::new(),
        payload: encode_trailer_payload(stats),
    };
    let _ = emit_entry(&trailer, true);

    Ok(stats)
}

fn fetch_or_cache_subresource<F: Fetcher>(
    res: &DiscoveredResource,
    doc_url: &str,
    headers: &[(String, String)],
    fetcher: &F,
    cache: Option<&dyn EdgeCache>,
    config: &BundlerConfig,
    total_bundle_bytes: &AtomicUsize,
) -> Option<BundleEntry> {
    let url_hash = fnv1a_64_url(&res.url);
    let cache_key = format!("stomp:pb:v1:{url_hash:016x}");
    let req_had_cookie = has_header(headers, "cookie");

    if !req_had_cookie {
        if let Some(c) = cache {
            if let Some(raw) = c.get(&cache_key) {
                if let Some((ct, body)) = decode_cached_subresource(&raw) {
                    if body.len() > config.max_entry_bytes {
                        return None;
                    }
                    let prev = total_bundle_bytes.fetch_add(body.len(), Ordering::Relaxed);
                    if prev.saturating_add(body.len()) > config.max_bundle_bytes {
                        total_bundle_bytes.fetch_sub(body.len(), Ordering::Relaxed);
                        return None;
                    }
                    return Some(BundleEntry {
                        entry_type: res.entry_type,
                        encoding: ENCODING_RAW,
                        status: 200,
                        url_hash,
                        final_url: res.url.clone(),
                        content_type: ct,
                        headers: Vec::new(),
                        payload: body,
                    });
                }
            }
        }
    }

    let req = FetchRequest {
        url: res.url.clone(),
        method: "GET".into(),
        headers: headers.to_vec(),
        body: Vec::new(),
    };
    let resp: FetchResponse = fetcher.fetch(&req).ok()?;
    if resp.body.len() > config.max_entry_bytes {
        return None;
    }
    let prev = total_bundle_bytes.fetch_add(resp.body.len(), Ordering::Relaxed);
    if prev.saturating_add(resp.body.len()) > config.max_bundle_bytes {
        total_bundle_bytes.fetch_sub(resp.body.len(), Ordering::Relaxed);
        return None;
    }
    let final_hash = fnv1a_64_url(&resp.final_url);
    let resp_has_set_cookie = has_header(&resp.headers, "set-cookie");

    if resp.status == 200 && !req_had_cookie && !resp_has_set_cookie {
        if let Some(c) = cache {
            let encoded = encode_cached_subresource(&resp.content_type, &resp.body);
            c.set(&cache_key, &encoded, config.redis_ttl_ms);
        }
    }

    // Only forward Set-Cookie headers on same-origin / same-site subresource responses.
    let final_site = compute_sec_fetch_site(Some(doc_url), &resp.final_url);
    let allow_set_cookie = final_site != "cross-site";

    Some(BundleEntry {
        entry_type: res.entry_type,
        encoding: ENCODING_RAW,
        status: resp.status,
        url_hash: final_hash,
        final_url: resp.final_url,
        content_type: resp.content_type,
        headers: clean_response_headers(&resp.headers, allow_set_cookie),
        payload: resp.body,
    })
}
