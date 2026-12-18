//! Core Page Bundler orchestration: HTML fetch -> immediate emit -> parallel subresource
//! discovery/fetch (with client cache-hash skipping & optional edge Redis) -> trailer.

use std::collections::{HashSet, VecDeque};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
#[cfg(feature = "ready")]
use std::time::{SystemTime, UNIX_EPOCH};

use crate::compress::{
    compress_entry_with, EntryCodec, DEFAULT_BROTLI_QUALITY, DEFAULT_GZIP_LEVEL,
};
use crate::discord_qr::{pre_dial_discord_qr, DiscordQrSession};
use crate::discover::{
    discover_css_subresources, discover_html_subresources_with_viewport, parse_color_scheme_hint,
    parse_viewport_hints, CrossOriginMode, DiscoveredResource,
};
use crate::fetch::{EgressCheckFn, FetchRequest, FetchResponse, Fetcher};
#[cfg(feature = "ready")]
use crate::ready;
use crate::wire::{
    decode_request, encode_manifest_payload, encode_response_frame, encode_trailer_payload,
    fnv1a_64_url, response_key, strip_url_hash, BundleEntry, TrailerStats, ENCODING_RAW,
    ENTRY_CACHE_HIT_ACK, ENTRY_CSS, ENTRY_FONT, ENTRY_HTML, ENTRY_ICON, ENTRY_JS, ENTRY_MANIFEST,
    ENTRY_TRAILER, ENTRY_WS_HANDOFF, FLAG_BROTLI, FLAG_CSS, FLAG_FONTS, FLAG_GZIP, FLAG_ICONS,
    FLAG_SSR,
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

const CACHED_SUBRESOURCE_MAGIC: &[u8; 6] = b"STPB2\0";
#[cfg(feature = "ready")]
const READY_INLINE_BUDGET_MS: u64 = 225;

fn is_cache_preserved_header(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "access-control-allow-origin"
            | "access-control-allow-credentials"
            | "cross-origin-resource-policy"
            | "cache-control"
            | "vary"
            | "etag"
            | "last-modified"
    )
}

fn is_redis_cacheable_headers(headers: &[(String, String)]) -> bool {
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("cache-control") {
            let l = v.to_ascii_lowercase();
            if l.contains("no-store") || l.contains("private") {
                return false;
            }
        }
    }
    true
}

/// Serialize/deserialize a cached subresource `(final_url, content_type, headers, body)` in edge Redis.
fn encode_cached_subresource(
    final_url: &str,
    ct: &str,
    headers: &[(String, String)],
    body: &[u8],
) -> Vec<u8> {
    let preserved: Vec<(&str, &str)> = headers
        .iter()
        .filter(|(k, _)| is_cache_preserved_header(&k.to_ascii_lowercase()))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .take(u16::MAX as usize)
        .collect();
    let url_b = final_url.as_bytes();
    let url_l = url_b.len().min(u16::MAX as usize);
    let ctb = ct.as_bytes();
    let ctl = ctb.len().min(u16::MAX as usize);

    let mut out = Vec::with_capacity(12 + url_l + ctl + preserved.len() * 32 + body.len());
    out.extend_from_slice(CACHED_SUBRESOURCE_MAGIC);
    out.extend_from_slice(&(url_l as u16).to_le_bytes());
    out.extend_from_slice(&url_b[..url_l]);
    out.extend_from_slice(&(ctl as u16).to_le_bytes());
    out.extend_from_slice(&ctb[..ctl]);
    out.extend_from_slice(&(preserved.len() as u16).to_le_bytes());
    for (k, v) in preserved {
        let kb = k.as_bytes();
        let vb = v.as_bytes();
        let kl = kb.len().min(u16::MAX as usize);
        let vl = vb.len().min(u16::MAX as usize);
        out.extend_from_slice(&(kl as u16).to_le_bytes());
        out.extend_from_slice(&kb[..kl]);
        out.extend_from_slice(&(vl as u16).to_le_bytes());
        out.extend_from_slice(&vb[..vl]);
    }
    out.extend_from_slice(body);
    out
}

fn decode_cached_subresource(
    raw: &[u8],
    fallback_url: &str,
) -> Option<(String, String, Vec<(String, String)>, Vec<u8>)> {
    if raw.starts_with(CACHED_SUBRESOURCE_MAGIC) {
        let mut pos = CACHED_SUBRESOURCE_MAGIC.len();
        if raw.len() < pos + 6 {
            return None;
        }
        let url_len = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
        pos += 2;
        if raw.len() < pos + url_len + 4 {
            return None;
        }
        let final_url = String::from_utf8(raw[pos..pos + url_len].to_vec()).ok()?;
        pos += url_len;
        let ctl = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
        pos += 2;
        if raw.len() < pos + ctl + 2 {
            return None;
        }
        let ct = String::from_utf8(raw[pos..pos + ctl].to_vec()).ok()?;
        pos += ctl;
        let hdr_cnt = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
        pos += 2;
        let mut headers = Vec::with_capacity(hdr_cnt.min(64));
        for _ in 0..hdr_cnt {
            if raw.len() < pos + 2 {
                return None;
            }
            let kl = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
            pos += 2;
            if raw.len() < pos + kl + 2 {
                return None;
            }
            let k = String::from_utf8(raw[pos..pos + kl].to_vec()).ok()?;
            pos += kl;
            let vl = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
            pos += 2;
            if raw.len() < pos + vl {
                return None;
            }
            let v = String::from_utf8(raw[pos..pos + vl].to_vec()).ok()?;
            pos += vl;
            headers.push((k, v));
        }
        let body = raw[pos..].to_vec();
        return Some((final_url, ct, headers, body));
    }

    if raw.len() < 2 {
        return None;
    }
    let ctl = u16::from_le_bytes([raw[0], raw[1]]) as usize;
    if raw.len() < 2 + ctl {
        return None;
    }
    let ct = String::from_utf8(raw[2..2 + ctl].to_vec()).ok()?;
    let body = raw[2 + ctl..].to_vec();
    Some((fallback_url.to_owned(), ct, Vec::new(), body))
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

fn header_value<'a>(headers: &'a [(String, String)], lower_name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(lower_name))
        .map(|(_, v)| v.as_str())
}

#[cfg(feature = "ready")]
fn has_strict_inline_style_csp(headers: &[(String, String)]) -> bool {
    for (k, v) in headers {
        if !k.eq_ignore_ascii_case("content-security-policy") {
            continue;
        }
        let mut style_dir: Option<&str> = None;
        let mut default_dir: Option<&str> = None;
        for dir in v.split(';') {
            let trimmed = dir.trim();
            let lower = trimmed.to_ascii_lowercase();
            if lower.starts_with("style-src ") || lower == "style-src" {
                style_dir = Some(trimmed);
            } else if lower.starts_with("default-src ") || lower == "default-src" {
                default_dir = Some(trimmed);
            }
        }
        if let Some(active) = style_dir.or(default_dir) {
            if !active.to_ascii_lowercase().contains("'unsafe-inline'") {
                return true;
            }
        }
    }
    false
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
        } else if lower == "cookie" {
            let allow_cookie = match res.crossorigin {
                CrossOriginMode::Anonymous => site == "same-origin",
                CrossOriginMode::UseCredentials | CrossOriginMode::None => site != "cross-site",
            };
            if allow_cookie {
                out.push((k.clone(), v.clone()));
            }
        }
    }
    let (dest, default_mode, accept) = match res.entry_type {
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
    let mode = if default_mode == "cors"
        || res.is_module
        || res.crossorigin != CrossOriginMode::None
    {
        "cors"
    } else {
        default_mode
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
                && l != "x-stomp-request-url"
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
    let color_scheme = parse_color_scheme_hint(&req.headers).unwrap_or("");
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
        if entry.entry_type != ENTRY_TRAILER && entry.entry_type != ENTRY_MANIFEST {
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

    let emit_manifest = |urls: &[String]| -> bool {
        if urls.is_empty() {
            return true;
        }
        let payload = encode_manifest_payload(urls);
        if payload.is_empty() {
            return true;
        }
        let entry = BundleEntry {
            entry_type: ENTRY_MANIFEST,
            encoding: ENCODING_RAW,
            status: 200,
            url_hash: fnv1a_64_url(&doc_final_url),
            final_url: doc_final_url.clone(),
            content_type: "text/plain; charset=utf-8".into(),
            headers: Vec::new(),
            payload,
        };
        emit_entry(&entry, false)
    };

    let is_html = doc_resp.content_type.is_empty()
        || doc_resp.content_type.to_ascii_lowercase().contains("html");

    // If the primary request redirected to a page with WS pre-dial targets (e.g. `/` -> `/login`)
    // that weren't started for `req.url`, kick them off now in parallel with discovery.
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

    // 2. Discover subresources from HTML (only if primary response looks like HTML or 2xx/3xx).
    let mut seen_urls: HashSet<String> = HashSet::new();
    seen_urls.insert(doc_final_url.clone());

    let mut to_fetch: Vec<DiscoveredResource> = Vec::new();
    let mut cache_hit_acks: Vec<BundleEntry> = Vec::new();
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
                cache_hit_acks.push(BundleEntry {
                    entry_type: ENTRY_CACHE_HIT_ACK,
                    encoding: ENCODING_RAW,
                    status: 304,
                    url_hash: h,
                    final_url: res.url,
                    content_type: String::new(),
                    headers: Vec::new(),
                    payload: Vec::new(),
                });
                skipped_cached.fetch_add(1, Ordering::Relaxed);
            } else {
                to_fetch.push(res);
            }
        }
    }

    #[cfg(feature = "ready")]
    let ready_rule: Option<&'static ready::ReadyRule> =
        if want_ssr && is_html && (200..300).contains(&doc_resp.status) {
            ready::match_exact_ready_rule(ready::DEFAULT_RULES, &doc_final_url).or_else(|| {
                let has_css_or_icon = to_fetch
                    .iter()
                    .any(|r| r.entry_type == ENTRY_CSS || r.entry_type == ENTRY_ICON);
                if has_css_or_icon && !has_strict_inline_style_csp(&doc_clean_headers) {
                    ready::general_ready_rule(&doc_final_url)
                } else {
                    None
                }
            })
        } else {
            None
        };
    #[cfg(not(feature = "ready"))]
    let ready_rule: Option<()> = None;

    let wave1_manifest_urls: Vec<String> = to_fetch.iter().map(|r| r.url.clone()).collect();

    let mut _qr_session: Option<DiscordQrSession> = None;
    let mut ws_joined = false;
    let emit_ws_handoffs = |handles: Vec<std::thread::JoinHandle<Option<PreDialOutcome>>>,
                                qr_out: &mut Option<DiscordQrSession>| {
        if handles.is_empty() || aborted.load(Ordering::Relaxed) {
            return;
        }
        for handle in handles {
            if let Ok(Some(outcome)) = handle.join() {
                let ann = match outcome {
                    PreDialOutcome::Qr(sess) => {
                        let a = sess.announcement.clone();
                        *qr_out = Some(sess);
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
    };

    #[cfg(feature = "ready")]
    let is_discord_qr_rule = ready_rule.is_some_and(|r| r.name == "discord-login-qr");
    #[cfg(not(feature = "ready"))]
    let is_discord_qr_rule = false;

    // Emit HTML + manifest immediately for non-ready routes, and emit WS_HANDOFF + QR shell
    // immediately for discord-login-qr without waiting for Wave-1/Wave-2 JS chunks.
    if ready_rule.is_none() {
        if !emit_entry(&doc_entry, false) {
            return Err("client aborted during HTML emit".into());
        }
        let _ = emit_manifest(&wave1_manifest_urls);
        for ack in &cache_hit_acks {
            if !emit_entry(ack, false) {
                break;
            }
        }
    } else if is_discord_qr_rule {
        ws_joined = true;
        emit_ws_handoffs(std::mem::take(&mut ws_handles), &mut _qr_session);
        #[cfg(feature = "ready")]
        if !aborted.load(Ordering::Relaxed) {
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let ua_str = req_ua.as_deref().unwrap_or("");
            if let Some(bundle) = _qr_session.as_ref().and_then(|sess| {
                ready::discord_qr_ready_bundle(
                    &doc_final_url,
                    &doc_resp.body,
                    sess,
                    viewport.width,
                    ua_str,
                    now_ms,
                )
            }) {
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
        }
        if !aborted.load(Ordering::Relaxed) {
            let _ = emit_entry(&doc_entry, false);
            let _ = emit_manifest(&wave1_manifest_urls);
            for ack in &cache_hit_acks {
                if !emit_entry(ack, false) {
                    break;
                }
            }
        }
    }

    // 3. Parallel fetch of discovered subresources, collecting nested CSS resources
    //    and (when a CSS/icon ready rule applies) holding HTML at most 225ms for critical CSS/icons.
    let nested_css_resources: Mutex<Vec<DiscoveredResource>> = Mutex::new(Vec::new());
    let ready_css: Mutex<Vec<(String, String, Vec<u8>)>> = Mutex::new(Vec::new());
    let ready_imgs: Mutex<Vec<(String, String, Vec<u8>)>> = Mutex::new(Vec::new());
    let collect_ready_assets = ready_rule.is_some() && !is_discord_qr_rule;
    let collect_asset = |req_url: &str, entry: &BundleEntry| {
        if !collect_ready_assets || !(200..300).contains(&entry.status) || entry.payload.is_empty() {
            return;
        }
        if entry.entry_type == ENTRY_CSS && entry.payload.len() <= 256 * 1024 {
            let mut g = ready_css.lock().unwrap_or_else(|e| e.into_inner());
            if g.len() < 24 {
                g.push((req_url.to_owned(), entry.final_url.clone(), entry.payload.clone()));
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
                    g.push((entry.final_url.clone(), mime.clone(), entry.payload.clone()));
                    if req_url != entry.final_url && g.len() < 48 {
                        g.push((req_url.to_owned(), mime, entry.payload.clone()));
                    }
                }
            }
        }
    };

    if collect_ready_assets {
        let mut ready_batch: Vec<DiscoveredResource> = Vec::new();
        let mut other_batch: Vec<DiscoveredResource> = Vec::new();
        for r in to_fetch {
            if r.entry_type == ENTRY_CSS || r.entry_type == ENTRY_ICON {
                ready_batch.push(r);
            } else {
                other_batch.push(r);
            }
        }
        let pending_ready_count = ready_batch.len();
        ready_batch.extend(other_batch);
        let ordered_fetch = ready_batch;

        struct ReadyGate {
            pending_ready: usize,
            html_emitted: bool,
            buffered: Vec<BundleEntry>,
        }
        let gate_pair = (
            Mutex::new(ReadyGate {
                pending_ready: pending_ready_count,
                html_emitted: false,
                buffered: Vec::new(),
            }),
            Condvar::new(),
        );

        let emit_ready_and_html = |css_snapshot: &[(String, String, Vec<u8>)],
                                   img_snapshot: &[(String, String, Vec<u8>)]| {
            #[cfg(feature = "ready")]
            if let Some(rule) = ready_rule {
                if !aborted.load(Ordering::Relaxed) {
                    let now_ms = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis() as u64;
                    let ua_str = req_ua.as_deref().unwrap_or("");
                    if let ready::CaptureOutcome::Ready(bundle) =
                        ready::capture_bundled_ready_with_scheme(
                            rule,
                            &doc_final_url,
                            &doc_resp.body,
                            css_snapshot,
                            img_snapshot,
                            viewport.width,
                            ua_str,
                            color_scheme,
                            now_ms,
                        )
                    {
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
                }
            }
            if !aborted.load(Ordering::Relaxed) {
                let _ = emit_entry(&doc_entry, false);
                let _ = emit_manifest(&wave1_manifest_urls);
                for ack in &cache_hit_acks {
                    if !emit_entry(ack, false) {
                        break;
                    }
                }
            }
        };

        if ordered_fetch.is_empty() {
            if !ws_joined {
                ws_joined = true;
                emit_ws_handoffs(std::mem::take(&mut ws_handles), &mut _qr_session);
            }
            emit_ready_and_html(&[], &[]);
        } else {
            let worker_count = config.max_workers.min(ordered_fetch.len()).max(1);
            let queue = Mutex::new(VecDeque::from(ordered_fetch));
            let ready_deadline =
                (Instant::now() + Duration::from_millis(READY_INLINE_BUDGET_MS)).min(sub_deadline);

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
                    let gate_ref = &gate_pair;

                    s.spawn(move || loop {
                        if aborted_ref.load(Ordering::Relaxed)
                            || Instant::now() >= sub_deadline
                            || bundle_bytes_ref.load(Ordering::Relaxed) >= config.max_bundle_bytes
                        {
                            let (mu, cv) = gate_ref;
                            let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                            if g.pending_ready > 0 {
                                g.pending_ready = 0;
                                cv.notify_all();
                            }
                            break;
                        }
                        let item = {
                            let mut q = queue_ref.lock().unwrap_or_else(|e| e.into_inner());
                            q.pop_front()
                        };
                        let Some(res) = item else { break };
                        let is_ready_item =
                            res.entry_type == ENTRY_CSS || res.entry_type == ENTRY_ICON;

                        let sub_headers = subresource_request_headers_for(
                            doc_headers_ref,
                            doc_url_ref,
                            &res,
                            client_ip,
                        );
                        let fetched = fetch_or_cache_subresource(
                            &res,
                            doc_url_ref,
                            &sub_headers,
                            fetcher,
                            cache,
                            config,
                            bundle_bytes_ref,
                        );
                        if let Some(ref entry) = fetched {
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
                            collect_ref(&res.url, entry);
                        }

                        let mut emit_now = None;
                        {
                            let (mu, cv) = gate_ref;
                            let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                            if is_ready_item && g.pending_ready > 0 {
                                g.pending_ready -= 1;
                                if g.pending_ready == 0 {
                                    cv.notify_all();
                                }
                            }
                            if let Some(entry) = fetched {
                                if g.html_emitted {
                                    emit_now = Some(entry);
                                } else {
                                    g.buffered.push(entry);
                                }
                            }
                        }
                        if let Some(entry) = emit_now {
                            if !emit_ref(&entry, false) {
                                break;
                            }
                        }
                    });
                }

                // Wait at most READY_INLINE_BUDGET_MS (225ms) for critical CSS/icons,
                // then immediately emit ready snapshot + HTML + manifest so page load never stalls.
                {
                    let (mu, cv) = &gate_pair;
                    let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                    while g.pending_ready > 0 && !aborted.load(Ordering::Relaxed) {
                        let now = Instant::now();
                        if now >= ready_deadline {
                            break;
                        }
                        let wait_for = ready_deadline.saturating_duration_since(now);
                        let (next_g, _) = cv
                            .wait_timeout(g, wait_for)
                            .unwrap_or_else(|e| e.into_inner());
                        g = next_g;
                    }
                }

                let css_snap = ready_css.lock().unwrap_or_else(|e| e.into_inner()).clone();
                let img_snap = ready_imgs.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if !ws_joined {
                    ws_joined = true;
                    emit_ws_handoffs(std::mem::take(&mut ws_handles), &mut _qr_session);
                }
                emit_ready_and_html(&css_snap, &img_snap);

                let buffered = {
                    let (mu, _) = &gate_pair;
                    let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                    g.html_emitted = true;
                    std::mem::take(&mut g.buffered)
                };
                for entry in buffered {
                    if !emit_entry(&entry, false) {
                        break;
                    }
                }
            });
        }
    } else if !to_fetch.is_empty() && !aborted.load(Ordering::Relaxed) {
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
        let wave2_manifest_urls: Vec<String> = wave2.iter().map(|r| r.url.clone()).collect();
        let _ = emit_manifest(&wave2_manifest_urls);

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
                        if !emit_ref(&entry, false) {
                            break;
                        }
                    }
                });
            }
        });
    }

    // 4.5. Emit any remaining server-side WebSocket handoff announcements if not already emitted.
    if !ws_joined && !ws_handles.is_empty() && !aborted.load(Ordering::Relaxed) {
        emit_ws_handoffs(ws_handles, &mut _qr_session);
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
    let cache_key = if let Some(origin) = header_value(headers, "origin") {
        format!("stomp:pb:v2:{url_hash:016x}:{:016x}", fnv1a_64_url(origin))
    } else {
        format!("stomp:pb:v2:{url_hash:016x}")
    };
    let req_had_cookie = has_header(headers, "cookie");

    if !req_had_cookie {
        if let Some(c) = cache {
            if let Some(raw) = c.get(&cache_key) {
                if let Some((final_url, ct, mut cached_headers, body)) =
                    decode_cached_subresource(&raw, &res.url)
                {
                    if body.len() > config.max_entry_bytes {
                        return None;
                    }
                    let prev = total_bundle_bytes.fetch_add(body.len(), Ordering::Relaxed);
                    if prev.saturating_add(body.len()) > config.max_bundle_bytes {
                        total_bundle_bytes.fetch_sub(body.len(), Ordering::Relaxed);
                        return None;
                    }
                    if strip_url_hash(&res.url) != strip_url_hash(&final_url) {
                        cached_headers.push(("x-stomp-request-url".into(), res.url.clone()));
                    }
                    return Some(BundleEntry {
                        entry_type: res.entry_type,
                        encoding: ENCODING_RAW,
                        status: 200,
                        url_hash: fnv1a_64_url(&final_url),
                        final_url,
                        content_type: ct,
                        headers: cached_headers,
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

    // Only forward Set-Cookie headers on same-origin / same-site subresource responses.
    let final_site = compute_sec_fetch_site(Some(doc_url), &resp.final_url);
    let allow_set_cookie = final_site != "cross-site";
    let mut cleaned_headers = clean_response_headers(&resp.headers, allow_set_cookie);

    if resp.status == 200
        && !req_had_cookie
        && !resp_has_set_cookie
        && is_redis_cacheable_headers(&cleaned_headers)
    {
        if let Some(c) = cache {
            let encoded = encode_cached_subresource(
                &resp.final_url,
                &resp.content_type,
                &cleaned_headers,
                &resp.body,
            );
            c.set(&cache_key, &encoded, config.redis_ttl_ms);
        }
    }

    if strip_url_hash(&res.url) != strip_url_hash(&resp.final_url) {
        cleaned_headers.push(("x-stomp-request-url".into(), res.url.clone()));
    }

    Some(BundleEntry {
        entry_type: res.entry_type,
        encoding: ENCODING_RAW,
        status: resp.status,
        url_hash: final_hash,
        final_url: resp.final_url,
        content_type: resp.content_type,
        headers: cleaned_headers,
        payload: resp.body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fetch::FetchError;
    use crate::wire::{decode_manifest_payload, decode_response_frame, encode_request, PageBundleRequest, FLAG_JS, WIRE_VERSION};
    use std::collections::HashMap;

    struct MapCache(Mutex<HashMap<String, Vec<u8>>>);

    impl EdgeCache for MapCache {
        fn get(&self, key: &str) -> Option<Vec<u8>> {
            self.0.lock().unwrap().get(key).cloned()
        }
        fn set(&self, key: &str, val: &[u8], _ttl_ms: u64) {
            self.0.lock().unwrap().insert(key.to_owned(), val.to_vec());
        }
    }

    #[test]
    fn subresource_cors_headers_cache_preservation_and_redirect_request_url() {
        struct Mock {
            reqs: Mutex<Vec<FetchRequest>>,
        }
        impl Fetcher for Mock {
            fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
                self.reqs.lock().unwrap().push(req.clone());
                match req.url.as_str() {
                    "https://app.example/page" => Ok(FetchResponse {
                        status: 200,
                        final_url: "https://app.example/page".into(),
                        content_type: "text/html".into(),
                        headers: vec![],
                        body: br#"<html><head>
                            <script type="module" src="https://cdn.example/mod.mjs"></script>
                            <link rel="stylesheet" href="https://app.example/redir.css" crossorigin="anonymous">
                        </head><body>ok</body></html>"#
                            .to_vec(),
                    }),
                    "https://cdn.example/mod.mjs" => Ok(FetchResponse {
                        status: 200,
                        final_url: "https://cdn.example/mod.mjs".into(),
                        content_type: "application/javascript".into(),
                        headers: vec![
                            ("Access-Control-Allow-Origin".into(), "https://app.example".into()),
                            ("Access-Control-Allow-Credentials".into(), "true".into()),
                            ("Cross-Origin-Resource-Policy".into(), "cross-origin".into()),
                            ("Cache-Control".into(), "public, max-age=600".into()),
                            ("Vary".into(), "Origin".into()),
                            ("ETag".into(), "\"v1\"".into()),
                            ("Last-Modified".into(), "Wed, 21 Oct 2015 07:28:00 GMT".into()),
                        ],
                        body: b"export const x = 1;".to_vec(),
                    }),
                    "https://app.example/redir.css" => Ok(FetchResponse {
                        status: 200,
                        final_url: "https://cdn.example/final.css".into(),
                        content_type: "text/css".into(),
                        headers: vec![("Access-Control-Allow-Origin".into(), "*".into())],
                        body: b"body{margin:0}".to_vec(),
                    }),
                    _ => Err(FetchError::ConnectFailed("not mocked".into())),
                }
            }
        }

        let cache = MapCache(Mutex::new(HashMap::new()));
        let fetcher = Mock { reqs: Mutex::new(Vec::new()) };
        let key = [0x55u8; 16];
        let req = PageBundleRequest {
            key,
            version: WIRE_VERSION,
            flags: FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS,
            url: "https://app.example/page".into(),
            method: "GET".into(),
            headers: vec![],
            cache_hashes: vec![],
            body: vec![],
        };
        let wire_req = encode_request(&req).unwrap();

        let mut frames1 = Vec::new();
        bundle_page(&wire_req, &BundlerConfig::default(), &fetcher, Some(&cache), None, |c, _| {
            frames1.push(c.to_vec());
            0
        })
        .unwrap();

        // Module and crossorigin CSS must have been fetched with Sec-Fetch-Mode: cors and Origin.
        let reqs = fetcher.reqs.lock().unwrap();
        let mod_req = reqs.iter().find(|r| r.url == "https://cdn.example/mod.mjs").unwrap();
        assert!(mod_req.headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("sec-fetch-mode") && v == "cors"));
        assert!(mod_req.headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("origin") && v == "https://app.example"));
        drop(reqs);

        let rkey = response_key(&key);
        let entries1: Vec<_> = frames1.iter().map(|f| decode_response_frame(f, &rkey).unwrap().0).collect();
        // ENTRY_MANIFEST emitted right after ENTRY_HTML.
        assert_eq!(entries1[0].entry_type, ENTRY_HTML);
        assert_eq!(entries1[1].entry_type, ENTRY_MANIFEST);
        let manifest_urls = decode_manifest_payload(&entries1[1].payload).unwrap();
        assert!(manifest_urls.contains(&"https://cdn.example/mod.mjs".to_string()));
        assert!(manifest_urls.contains(&"https://app.example/redir.css".to_string()));

        // Redirected CSS carries x-stomp-request-url.
        let css_entry = entries1.iter().find(|e| e.entry_type == ENTRY_CSS).unwrap();
        assert_eq!(css_entry.final_url, "https://cdn.example/final.css");
        assert!(css_entry
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-stomp-request-url") && v == "https://app.example/redir.css"));

        // Second bundle hits Redis cache and still preserves ACAO/ACAW/CORP/Cache-Control/Vary/ETag/Last-Modified.
        let fetcher2 = Mock { reqs: Mutex::new(Vec::new()) };
        let mut frames2 = Vec::new();
        bundle_page(&wire_req, &BundlerConfig::default(), &fetcher2, Some(&cache), None, |c, _| {
            frames2.push(c.to_vec());
            0
        })
        .unwrap();
        assert_eq!(fetcher2.reqs.lock().unwrap().len(), 1, "only HTML should hit network");
        let entries2: Vec<_> = frames2.iter().map(|f| decode_response_frame(f, &rkey).unwrap().0).collect();
        let mod2 = entries2.iter().find(|e| e.final_url == "https://cdn.example/mod.mjs").unwrap();
        for expected in [
            "access-control-allow-origin",
            "access-control-allow-credentials",
            "cross-origin-resource-policy",
            "cache-control",
            "vary",
            "etag",
            "last-modified",
        ] {
            assert!(
                mod2.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case(expected)),
                "missing preserved header {expected} from Redis cache"
            );
        }
        let css2 = entries2.iter().find(|e| e.entry_type == ENTRY_CSS).unwrap();
        assert_eq!(css2.final_url, "https://cdn.example/final.css");
        assert!(css2
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("x-stomp-request-url") && v == "https://app.example/redir.css"));
    }

    #[cfg(feature = "ready")]
    #[test]
    fn ready_state_inlining_respects_tight_budget_without_stalling_html() {
        struct SlowSubFetcher;
        impl Fetcher for SlowSubFetcher {
            fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
                if req.url == "https://duckduckgo.com/" {
                    return Ok(FetchResponse {
                        status: 200,
                        final_url: "https://duckduckgo.com/".into(),
                        content_type: "text/html".into(),
                        headers: vec![],
                        body: br#"<html><head><link rel="stylesheet" href="/fast.css"><link rel="stylesheet" href="/slow.css"></head><body><main>Search</main></body></html>"#.to_vec(),
                    });
                }
                if req.url == "https://duckduckgo.com/fast.css" {
                    return Ok(FetchResponse {
                        status: 200,
                        final_url: "https://duckduckgo.com/fast.css".into(),
                        content_type: "text/css".into(),
                        headers: vec![],
                        body: b"body{background:#111}".to_vec(),
                    });
                }
                std::thread::sleep(Duration::from_millis(650));
                Ok(FetchResponse {
                    status: 200,
                    final_url: req.url.clone(),
                    content_type: "text/css".into(),
                    headers: vec![],
                    body: b"body{color:#fff}".to_vec(),
                })
            }
        }

        let key = [0x33u8; 16];
        let req = PageBundleRequest {
            key,
            version: WIRE_VERSION,
            flags: FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS | FLAG_SSR,
            url: "https://duckduckgo.com/".into(),
            method: "GET".into(),
            headers: vec![],
            cache_hashes: vec![],
            body: vec![],
        };
        let wire_req = encode_request(&req).unwrap();
        let rkey = response_key(&key);
        let started = Instant::now();
        let html_at_ms = Mutex::new(None::<u128>);
        let mut frames = Vec::new();
        bundle_page(
            &wire_req,
            &BundlerConfig::default(),
            &SlowSubFetcher,
            None,
            None,
            |c, _| {
                let (e, _) = decode_response_frame(c, &rkey).unwrap();
                if e.entry_type == ENTRY_HTML {
                    *html_at_ms.lock().unwrap() = Some(started.elapsed().as_millis());
                }
                frames.push(e);
                0
            },
        )
        .unwrap();

        let elapsed = html_at_ms.lock().unwrap().expect("ENTRY_HTML emitted");
        assert!(elapsed < 450, "ENTRY_HTML stalled for {elapsed}ms");
        assert!(frames.iter().any(|e| e.entry_type == ENTRY_DOM_SNAPSHOT));
        assert!(frames.iter().any(|e| e.entry_type == ENTRY_MANIFEST));
    }
}
