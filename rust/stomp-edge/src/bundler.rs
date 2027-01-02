//! Core Page Bundler orchestration: HTML fetch -> immediate emit -> single shared priority
//! queue subresource discovery/fetch (CSS/font > JS > icon, incremental manifest & CSS @import
//! depth <= 2, client cache-hash skipping & optional edge Redis) -> trailer.

use std::cmp::Ordering as CmpOrdering;
use std::collections::{BinaryHeap, HashSet};
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
#[cfg(feature = "ready")]
use std::time::{SystemTime, UNIX_EPOCH};

use url::Url;

use crate::compress::{
    compress_entry_with, EntryCodec, DEFAULT_BROTLI_QUALITY, DEFAULT_GZIP_LEVEL,
};
use crate::discover::{
    discover_css_subresources, discover_html_subresources_with_options,
    discover_link_header_subresources, parse_color_scheme_hint, parse_viewport_hints,
    CrossOriginMode, DiscoveredResource,
};
use crate::fetch::{
    merge_set_cookies_into_cookie_header, EgressCheckFn, FetchRequest, FetchResponse, Fetcher,
};
#[cfg(feature = "ready")]
use crate::ready;
#[cfg(feature = "ready-js")]
use crate::ready_js;
use crate::wire::{
    decode_request, encode_manifest_payload, encode_response_frame, encode_trailer_payload,
    fnv1a_64_url, response_key, strip_url_hash, BundleEntry, TrailerStats, ENCODING_BROTLI,
    ENCODING_RAW, ENTRY_CACHE_HIT_ACK, ENTRY_CSS, ENTRY_FONT, ENTRY_HTML, ENTRY_ICON, ENTRY_JS,
    ENTRY_MANIFEST, ENTRY_TRAILER, ENTRY_WS_HANDOFF, FLAG_BROTLI, FLAG_CSS, FLAG_FONTS, FLAG_GZIP,
    FLAG_ICONS, FLAG_SSR,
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
            max_subresources: 640,
            max_workers: 24,
            timeout_ms: 8000,
            subresource_timeout_ms: 4000,
            max_entry_bytes: 4 * 1024 * 1024,
            max_bundle_bytes: 32 * 1024 * 1024,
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
            cfg.max_subresources = (v as usize).clamp(1, 1024);
        }
        if let Some(v) = extract_json_u64(json, "max_workers") {
            cfg.max_workers = (v as usize).clamp(1, 64);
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
    let jb = json.as_bytes();
    let kb = key.as_bytes();
    let need = kb.len() + 2;
    let mut start = 0usize;
    let pos = loop {
        if start + need > jb.len() {
            return None;
        }
        let rel = json[start..].find(key)?;
        let idx = start + rel;
        if idx > 0
            && jb[idx - 1] == b'"'
            && idx + kb.len() < jb.len()
            && jb[idx + kb.len()] == b'"'
        {
            break idx - 1;
        }
        let step = json[idx..].chars().next().map_or(1, char::len_utf8);
        start = idx + step;
    };
    let rest = &json[pos + need..];
    let colon = rest.as_bytes().iter().position(|&b| b == b':')?;
    let after = rest[colon + 1..].trim_ascii_start().as_bytes();
    let mut val = 0u64;
    let mut digits = 0usize;
    for &b in after {
        if !b.is_ascii_digit() {
            break;
        }
        val = val.checked_mul(10)?.checked_add((b - b'0') as u64)?;
        digits += 1;
    }
    (digits > 0).then_some(val)
}

pub trait EdgeCache: Send + Sync {
    fn get(&self, key: &str) -> Option<Vec<u8>>;
    fn set(&self, key: &str, val: &[u8], ttl_ms: u64);
}

const CACHED_SUBRESOURCE_MAGIC: &[u8; 6] = b"STPB2\0";
const MAX_CSS_IMPORT_DEPTH: u8 = 2;
#[cfg(feature = "ready")]
const READY_INLINE_BUDGET_MS: u64 = 90;

fn is_cache_preserved_header(name: &str) -> bool {
    match name.len() {
        4 => name.eq_ignore_ascii_case("vary") || name.eq_ignore_ascii_case("etag"),
        13 => {
            name.eq_ignore_ascii_case("cache-control")
                || name.eq_ignore_ascii_case("last-modified")
        }
        27 => name.eq_ignore_ascii_case("access-control-allow-origin"),
        28 => name.eq_ignore_ascii_case("cross-origin-resource-policy"),
        32 => name.eq_ignore_ascii_case("access-control-allow-credentials"),
        _ => false,
    }
}

/// Check Cache-Control / Vary headers and compute the effective Redis TTL clamped to
/// `min(default_ttl_ms, s-maxage / max-age)`. Returns `None` when not safely cacheable.
fn compute_redis_cache_ttl_ms(headers: &[(String, String)], default_ttl_ms: u64) -> Option<u64> {
    let mut s_maxage_secs: Option<u64> = None;
    let mut max_age_secs: Option<u64> = None;

    for (k, v) in headers {
        if k.eq_ignore_ascii_case("vary") {
            for part in v.split(',') {
                if part.trim() == "*" {
                    return None;
                }
            }
        } else if k.eq_ignore_ascii_case("cache-control") {
            for raw_dir in v.split(',') {
                let dir = raw_dir.trim();
                let db = dir.as_bytes();
                match db.len() {
                    7 if db.eq_ignore_ascii_case(b"private") => return None,
                    8 if db.eq_ignore_ascii_case(b"no-store")
                        || db.eq_ignore_ascii_case(b"no-cache") =>
                    {
                        return None;
                    }
                    15 if db.eq_ignore_ascii_case(b"must-revalidate") => return None,
                    _ => {}
                }
                if (db.len() >= 8 && db[..8].eq_ignore_ascii_case(b"private="))
                    || (db.len() >= 9 && db[..9].eq_ignore_ascii_case(b"no-cache="))
                {
                    return None;
                }
                if db.len() >= 9 && db[..9].eq_ignore_ascii_case(b"s-maxage=") {
                    let secs = parse_age_secs(&dir[9..])?;
                    if secs == 0 {
                        return None;
                    }
                    s_maxage_secs = Some(s_maxage_secs.map_or(secs, |p| p.min(secs)));
                } else if db.len() >= 8 && db[..8].eq_ignore_ascii_case(b"max-age=") {
                    let secs = parse_age_secs(&dir[8..])?;
                    if secs == 0 {
                        return None;
                    }
                    max_age_secs = Some(max_age_secs.map_or(secs, |p| p.min(secs)));
                }
            }
        }
    }

    let eff_ttl = if let Some(secs) = s_maxage_secs.or(max_age_secs) {
        default_ttl_ms.min(secs.saturating_mul(1000))
    } else {
        default_ttl_ms
    };
    (eff_ttl > 0).then_some(eff_ttl)
}

#[inline]
fn parse_age_secs(raw: &str) -> Option<u64> {
    let mut b = raw.trim_ascii().as_bytes();
    while b.first() == Some(&b'"') {
        b = &b[1..];
    }
    while b.last() == Some(&b'"') {
        b = &b[..b.len() - 1];
    }
    if b.is_empty() {
        return None;
    }
    let mut val = 0u64;
    for &ch in b {
        let d = ch.wrapping_sub(b'0');
        if d > 9 {
            return None;
        }
        val = val.checked_mul(10)?.checked_add(d as u64)?;
    }
    Some(val)
}

#[allow(dead_code)]
fn is_redis_cacheable_headers(headers: &[(String, String)]) -> bool {
    compute_redis_cache_ttl_ms(headers, 300_000).is_some()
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
        .filter(|(k, _)| is_cache_preserved_header(k))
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
        let final_url = std::str::from_utf8(&raw[pos..pos + url_len]).ok()?.to_owned();
        pos += url_len;
        let ctl = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
        pos += 2;
        if raw.len() < pos + ctl + 2 {
            return None;
        }
        let ct = std::str::from_utf8(&raw[pos..pos + ctl]).ok()?.to_owned();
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
            let k = std::str::from_utf8(&raw[pos..pos + kl]).ok()?.to_owned();
            pos += kl;
            let vl = u16::from_le_bytes([raw[pos], raw[pos + 1]]) as usize;
            pos += 2;
            if raw.len() < pos + vl {
                return None;
            }
            let v = std::str::from_utf8(&raw[pos..pos + vl]).ok()?.to_owned();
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
    let ct = std::str::from_utf8(&raw[2..2 + ctl]).ok()?.to_owned();
    let body = raw[2 + ctl..].to_vec();
    Some((fallback_url.to_owned(), ct, Vec::new(), body))
}

fn is_spoofable_ip_header(name: &str) -> bool {
    match name.len() {
        9 => {
            name.eq_ignore_ascii_case("x-real-ip")
                || name.eq_ignore_ascii_case("forwarded")
        }
        14 => name.eq_ignore_ascii_case("true-client-ip"),
        15 => name.eq_ignore_ascii_case("x-forwarded-for"),
        16 => {
            name.eq_ignore_ascii_case("x-forwarded-host")
                || name.eq_ignore_ascii_case("x-forwarded-port")
                || name.eq_ignore_ascii_case("cf-connecting-ip")
        }
        17 => name.eq_ignore_ascii_case("x-forwarded-proto"),
        _ => false,
    }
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
fn starts_ci_word(s: &str, word: &[u8]) -> bool {
    let b = s.as_bytes();
    let n = word.len();
    b.len() >= n && b[..n].eq_ignore_ascii_case(word) && (b.len() == n || b[n] == b' ')
}

#[cfg(feature = "ready")]
fn has_strict_inline_style_csp(headers: &[(String, String)]) -> bool {
    for (k, v) in headers {
        if !k.eq_ignore_ascii_case("content-security-policy") {
            continue;
        }
        let mut style_elem_dir: Option<&str> = None;
        let mut style_dir: Option<&str> = None;
        let mut default_dir: Option<&str> = None;
        for dir in v.split(';') {
            let trimmed = dir.trim();
            if starts_ci_word(trimmed, b"style-src-elem") {
                style_elem_dir = Some(trimmed);
            } else if starts_ci_word(trimmed, b"style-src") {
                style_dir = Some(trimmed);
            } else if starts_ci_word(trimmed, b"default-src") {
                default_dir = Some(trimmed);
            }
        }
        if let Some(active) = style_elem_dir.or(style_dir).or(default_dir) {
            const UNSAFE_INLINE: &[u8] = b"'unsafe-inline'";
            let ab = active.as_bytes();
            let has_unsafe_inline = if ab.len() >= UNSAFE_INLINE.len() {
                let mut found = false;
                let mut off = 0usize;
                while let Some(rel) = active[off..].find('\'') {
                    let i = off + rel;
                    if i + UNSAFE_INLINE.len() <= ab.len()
                        && ab[i + 1..i + UNSAFE_INLINE.len()]
                            .eq_ignore_ascii_case(&UNSAFE_INLINE[1..])
                    {
                        found = true;
                        break;
                    }
                    off = i + 1;
                }
                found
            } else {
                false
            };
            if !has_unsafe_inline {
                return true;
            }
        }
    }
    false
}

#[cfg(feature = "ready")]
fn has_strict_img_data_csp(headers: &[(String, String)]) -> bool {
    for (k, v) in headers {
        if !k.eq_ignore_ascii_case("content-security-policy") {
            continue;
        }
        let mut img_dir: Option<&str> = None;
        let mut default_dir: Option<&str> = None;
        for dir in v.split(';') {
            let trimmed = dir.trim();
            if starts_ci_word(trimmed, b"img-src") {
                img_dir = Some(trimmed);
            } else if starts_ci_word(trimmed, b"default-src") {
                default_dir = Some(trimmed);
            }
        }
        if let Some(active) = img_dir.or(default_dir) {
            if !active
                .split_ascii_whitespace()
                .skip(1)
                .any(|t| (t.len() == 5 && t.eq_ignore_ascii_case("data:")) || t == "*")
            {
                return true;
            }
        }
    }
    false
}

fn ascii_lower_cow(s: &str) -> std::borrow::Cow<'_, str> {
    if s.bytes().any(|b| b.is_ascii_uppercase()) {
        std::borrow::Cow::Owned(s.to_ascii_lowercase())
    } else {
        std::borrow::Cow::Borrowed(s)
    }
}

const AUTH_STOP: [bool; 256] = {
    let mut t = [false; 256];
    t[b'/' as usize] = true;
    t[b'?' as usize] = true;
    t[b'#' as usize] = true;
    t
};

fn origin_of(url: &str) -> Option<(&'static str, std::borrow::Cow<'_, str>, u16)> {
    let rest = url
        .strip_prefix("https://")
        .map(|r| ("https", 443u16, r))
        .or_else(|| url.strip_prefix("http://").map(|r| ("http", 80u16, r)))?;
    let authority_end = rest
        .2
        .as_bytes()
        .iter()
        .position(|&c| AUTH_STOP[c as usize])
        .unwrap_or(rest.2.len());
    let authority = &rest.2[..authority_end];
    let hostport = authority
        .rsplit_once('@')
        .map_or(authority, |(_, hp)| hp);
    let (host, port) = if let Some(after_open) = hostport.strip_prefix('[') {
        let end = after_open.find(']')?;
        let h = &after_open[..end];
        let p = after_open[end + 1..]
            .strip_prefix(':')
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(rest.1);
        (ascii_lower_cow(h), p)
    } else if let Some((h, p_str)) = hostport.rsplit_once(':') {
        let p = p_str.parse::<u16>().unwrap_or(rest.1);
        (ascii_lower_cow(h), p)
    } else {
        (ascii_lower_cow(hostport), rest.1)
    };
    Some((rest.0, host, port))
}

fn origin_header_with_slash(scheme: &str, host: &str, port: u16, trailing_slash: bool) -> String {
    let default_port = if scheme == "https" { 443 } else { 80 };
    let mut out = String::with_capacity(scheme.len() + 3 + host.len() + 9);
    out.push_str(scheme);
    out.push_str("://");
    if host.contains(':') {
        out.push('[');
        out.push_str(host);
        out.push(']');
    } else {
        out.push_str(host);
    }
    if port != default_port {
        out.push(':');
        let mut buf = [0u8; 5];
        let mut i = buf.len();
        let mut v = port;
        if v == 0 {
            i -= 1;
            buf[i] = b'0';
        } else {
            while v > 0 {
                i -= 1;
                buf[i] = b'0' + (v % 10) as u8;
                v /= 10;
            }
        }
        // SAFETY: buf[i..5] contains only ASCII digits.
        out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..]) });
    }
    if trailing_slash {
        out.push('/');
    }
    out
}

fn origin_header_value(url: &str) -> Option<String> {
    let (scheme, host, port) = origin_of(url)?;
    Some(origin_header_with_slash(scheme, &host, port, false))
}

fn is_two_label_public_suffix(s: &str) -> bool {
    matches!(
        s,
        "co.uk"
            | "org.uk"
            | "ac.uk"
            | "gov.uk"
            | "me.uk"
            | "ltd.uk"
            | "plc.uk"
            | "net.uk"
            | "com.au"
            | "net.au"
            | "org.au"
            | "edu.au"
            | "gov.au"
            | "co.jp"
            | "ne.jp"
            | "or.jp"
            | "ac.jp"
            | "go.jp"
            | "ad.jp"
            | "ed.jp"
            | "com.br"
            | "net.br"
            | "org.br"
            | "gov.br"
            | "com.cn"
            | "net.cn"
            | "org.cn"
            | "gov.cn"
            | "com.mx"
            | "org.mx"
            | "com.ar"
            | "com.co"
            | "com.sg"
            | "com.hk"
            | "com.tw"
            | "com.tr"
            | "com.pl"
            | "com.ua"
            | "com.vn"
            | "com.my"
            | "com.ph"
            | "com.pk"
            | "com.eg"
            | "com.ng"
            | "com.sa"
            | "com.ae"
            | "co.in"
            | "net.in"
            | "org.in"
            | "co.id"
            | "or.id"
            | "co.th"
            | "co.kr"
            | "or.kr"
            | "co.nz"
            | "net.nz"
            | "org.nz"
            | "co.za"
            | "org.za"
            | "co.il"
            | "co.ke"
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
            | "firebaseapp.com"
            | "web.app"
            | "fly.dev"
            | "onrender.com"
            | "railway.app"
            | "r2.dev"
            | "b-cdn.net"
    )
}

fn registrable_site(host: &str) -> std::borrow::Cow<'_, str> {
    let trimmed = host.trim_end_matches('.');
    let tb = trimmed.as_bytes();
    if tb.contains(&b':')
        || (!tb.is_empty()
            && tb[tb.len() - 1].is_ascii_digit()
            && trimmed.parse::<std::net::Ipv4Addr>().is_ok())
    {
        return std::borrow::Cow::Borrowed(trimmed);
    }
    if trimmed.starts_with('.') || trimmed.contains("..") {
        let mut rev = trimmed.rsplit('.').filter(|p| !p.is_empty());
        let (Some(p2), Some(p1), Some(p0)) = (rev.next(), rev.next(), rev.next()) else {
            return std::borrow::Cow::Borrowed(trimmed);
        };
        let mut last_two = String::with_capacity(p1.len() + 1 + p2.len());
        last_two.push_str(p1);
        last_two.push('.');
        last_two.push_str(p2);
        return if is_two_label_public_suffix(&last_two) {
            let mut site = String::with_capacity(p0.len() + 1 + last_two.len());
            site.push_str(p0);
            site.push('.');
            site.push_str(&last_two);
            std::borrow::Cow::Owned(site)
        } else {
            std::borrow::Cow::Owned(last_two)
        };
    }
    let Some(last_dot) = trimmed.rfind('.') else {
        return std::borrow::Cow::Borrowed(trimmed);
    };
    let Some(second_dot) = trimmed[..last_dot].rfind('.') else {
        return std::borrow::Cow::Borrowed(trimmed);
    };
    let last_two = &trimmed[second_dot + 1..];
    if is_two_label_public_suffix(last_two) {
        if let Some(third_dot) = trimmed[..second_dot].rfind('.') {
            std::borrow::Cow::Borrowed(&trimmed[third_dot + 1..])
        } else {
            std::borrow::Cow::Borrowed(trimmed)
        }
    } else {
        std::borrow::Cow::Borrowed(last_two)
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

fn strict_origin_when_cross_origin_referer(doc_url: &str, target_url: &str) -> Option<String> {
    let (doc_scheme, doc_host, doc_port) = origin_of(doc_url)?;
    let (target_scheme, target_host, target_port) = origin_of(target_url)?;
    if doc_scheme == target_scheme && doc_host == target_host && doc_port == target_port {
        return Some(strip_url_hash(doc_url).to_owned());
    }
    // Never send Referer on HTTPS -> HTTP downgrade.
    if doc_scheme == "https" && target_scheme == "http" {
        return None;
    }
    Some(origin_header_with_slash(doc_scheme, &doc_host, doc_port, true))
}

fn is_internal_bundle_header(name: &str) -> bool {
    name.eq_ignore_ascii_case("x-stomp-viewport") || name.eq_ignore_ascii_case("x-stomp-screen")
}

const WS_POST_SUB_GRACE_MS: u64 = 150;

fn spawn_ws_pre_dial(
    target_url: &str,
    pool: &Arc<WsHandoffPool>,
    req_ua: Option<&str>,
    ws_egress_check: Option<&EgressCheckFn>,
    dial_timeout: Duration,
    tx: &mpsc::Sender<Option<WsHandoffAnnouncement>>,
) -> usize {
    let mut spawned = 0usize;
    let targets = pre_dial_targets_for_url(target_url);
    for target in targets {
        let p = pool.clone();
        let ws_url = target.ws_url;
        let origin = target.origin;
        let ua = req_ua.map(str::to_owned);
        let egress = ws_egress_check.cloned();
        let tx = tx.clone();
        std::thread::spawn(move || {
            let res = p
                .pre_dial(
                    &ws_url,
                    &origin,
                    ua.as_deref(),
                    egress.as_ref(),
                    dial_timeout,
                    FIRST_FRAME_WAIT,
                )
                .ok();
            let _ = tx.send(res);
        });
        spawned += 1;
    }
    spawned
}

fn sanitize_and_stamp_request_headers(
    headers: &[(String, String)],
    target_url: &str,
    _client_ip: Option<&str>,
) -> Vec<(String, String)> {
    // Always strip X-Real-IP / X-Forwarded-* on outbound external fetches.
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
    out
}

fn subresource_request_headers_for(
    doc_headers: &[(String, String)],
    doc_set_cookies: &[String],
    doc_url: &str,
    res: &DiscoveredResource,
    _client_ip: Option<&str>,
) -> Vec<(String, String)> {
    let site = compute_sec_fetch_site(Some(doc_url), &res.url);
    let mut out = Vec::with_capacity(14);
    let mut existing_cookie: Option<String> = None;

    for (k, v) in doc_headers {
        let forward = match k.len() {
            6 if k.eq_ignore_ascii_case("cookie") => {
                if site == "same-origin" {
                    // Forward the document Cookie header ONLY to same-origin subresources.
                    existing_cookie = Some(v.clone());
                }
                false
            }
            9 => k.eq_ignore_ascii_case("sec-ch-ua"),
            10 => {
                k.eq_ignore_ascii_case("user-agent")
                    || k.eq_ignore_ascii_case("sec-ch-dpr")
            }
            15 => k.eq_ignore_ascii_case("accept-language"),
            16 => k.eq_ignore_ascii_case("sec-ch-ua-mobile"),
            18 => k.eq_ignore_ascii_case("sec-ch-ua-platform"),
            21 => k.eq_ignore_ascii_case("sec-ch-viewport-width"),
            22 => k.eq_ignore_ascii_case("sec-ch-viewport-height"),
            27 => k.eq_ignore_ascii_case("sec-ch-prefers-color-scheme"),
            _ => false,
        };
        if forward {
            out.push((k.clone(), v.clone()));
        }
    }

    if site == "same-origin" {
        let merged = if let Ok(target_parsed) = Url::parse(&res.url) {
            merge_set_cookies_into_cookie_header(
                existing_cookie.as_deref(),
                doc_set_cookies,
                &target_parsed,
            )
        } else {
            existing_cookie
        };
        if let Some(cookie_val) = merged {
            out.push(("Cookie".into(), cookie_val));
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
    if let Some(referer) = strict_origin_when_cross_origin_referer(doc_url, &res.url) {
        out.push(("Referer".into(), referer));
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
        .filter(|(k, _)| match k.len() {
            10 => {
                (!allow_set_cookie && k.eq_ignore_ascii_case("set-cookie"))
                    .then_some(false)
                    .unwrap_or_else(|| {
                        !k.eq_ignore_ascii_case("connection")
                            && !k.eq_ignore_ascii_case("keep-alive")
                    })
            }
            14 => !k.eq_ignore_ascii_case("content-length"),
            16 => !k.eq_ignore_ascii_case("content-encoding"),
            17 => !k.eq_ignore_ascii_case("transfer-encoding"),
            19 => !k.eq_ignore_ascii_case("x-stomp-request-url"),
            _ => true,
        })
        .cloned()
        .collect()
}

fn resource_priority(entry_type: u8) -> u8 {
    match entry_type {
        ENTRY_CSS | ENTRY_FONT => 0,
        ENTRY_JS => 1,
        _ => 2,
    }
}

struct QueueItem {
    priority: u8,
    seq: usize,
    depth: u8,
    res: DiscoveredResource,
}

impl PartialEq for QueueItem {
    fn eq(&self, other: &Self) -> bool {
        self.priority == other.priority && self.seq == other.seq
    }
}

impl Eq for QueueItem {}

impl PartialOrd for QueueItem {
    fn partial_cmp(&self, other: &Self) -> Option<CmpOrdering> {
        Some(self.cmp(other))
    }
}

impl Ord for QueueItem {
    fn cmp(&self, other: &Self) -> CmpOrdering {
        // Reverse order so BinaryHeap pops smallest priority, then smallest seq first.
        other
            .priority
            .cmp(&self.priority)
            .then_with(|| other.seq.cmp(&self.seq))
    }
}

struct SharedQueue {
    heap: BinaryHeap<QueueItem>,
    next_seq: usize,
    in_flight: usize,
    seen_urls: HashSet<String>,
    total_queued: usize,
    nested_queued: usize,
}

fn make_miss_entry(res: &DiscoveredResource, status: u16) -> BundleEntry {
    BundleEntry {
        entry_type: res.entry_type,
        encoding: ENCODING_RAW,
        status,
        url_hash: fnv1a_64_url(&res.url),
        final_url: res.url.clone(),
        content_type: String::new(),
        headers: Vec::new(),
        payload: Vec::new(),
    }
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
    let req = decode_request(req_buf).map_err(|e| {
        let mut msg = String::with_capacity(23 + e.len());
        msg.push_str("decode request failed: ");
        msg.push_str(&e);
        msg
    })?;
    let resp_key = response_key(&req.key);
    enum CacheLookup<'a> {
        Slice(&'a [u64]),
        Set(HashSet<u64>),
    }
    impl<'a> CacheLookup<'a> {
        #[inline]
        fn contains(&self, h: &u64) -> bool {
            match self {
                CacheLookup::Slice(s) => s.contains(h),
                CacheLookup::Set(set) => set.contains(h),
            }
        }
    }
    let client_cache = if req.cache_hashes.len() <= 16 {
        CacheLookup::Slice(&req.cache_hashes)
    } else {
        CacheLookup::Set(req.cache_hashes.iter().copied().collect())
    };

    // 0. Kick off server-side WebSocket pre-dialing in parallel with the primary HTML fetch.
    let req_ua: Option<&str> = req
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
        .map(|(_, v)| v.as_str());
    let viewport = parse_viewport_hints(&req.headers);
    let color_scheme = parse_color_scheme_hint(&req.headers).unwrap_or("");
    let want_ssr = (req.flags & FLAG_SSR) != 0;
    let (ws_tx, ws_rx) = mpsc::channel::<Option<WsHandoffAnnouncement>>();
    let mut ws_pending: usize = 0;
    if let Some(pool) = ws_pool.as_ref() {
        let dial_timeout = Duration::from_millis(config.subresource_timeout_ms.min(4000))
            .max(Duration::from_millis(1000))
            .min(DEFAULT_DIAL_TIMEOUT);
        ws_pending = spawn_ws_pre_dial(
            &req.url,
            pool,
            req_ua,
            ws_egress_check.as_ref(),
            dial_timeout,
            &ws_tx,
        );
    }

    // Negotiate entry codec: prefer Brotli when both are offered, fall back to Gzip, else Raw.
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
    let doc_deadline = started + Duration::from_millis(config.timeout_ms);
    let sub_deadline =
        started + Duration::from_millis(config.subresource_timeout_ms.min(config.timeout_ms));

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

    // 1. Fetch primary HTML document (strip IP headers, enforce deadline).
    let doc_fetch = FetchRequest {
        url: req.url.clone(),
        method: req.method.clone(),
        headers: sanitize_and_stamp_request_headers(&req.headers, &req.url, client_ip),
        body: req.body.clone(),
        deadline: Some(doc_deadline),
    };
    let doc_resp = fetcher
        .fetch(&doc_fetch)
        .map_err(|e| {
            let mut msg = String::with_capacity(22 + e.len());
            msg.push_str("primary fetch failed: ");
            msg.push_str(&e);
            msg
        })?;

    let doc_final_url = doc_resp.final_url.clone();
    let doc_set_cookies: Vec<String> = doc_resp
        .headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case("set-cookie"))
        .map(|(_, v)| v.clone())
        .collect();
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

    let emit_ws_announcement = |ann: WsHandoffAnnouncement| -> bool {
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
        emit_entry(&entry, false)
    };

    let is_html = if doc_resp.content_type.is_empty() {
        true
    } else {
        const HTML_U32: u32 = u32::from_le_bytes(*b"html");
        let cb = doc_resp.content_type.as_bytes();
        cb.windows(4)
            .any(|w| (u32::from_le_bytes([w[0], w[1], w[2], w[3]]) | 0x2020_2020) == HTML_U32)
    };

    if ws_pending == 0 && doc_final_url != req.url {
        if let Some(pool) = ws_pool.as_ref() {
            let dial_timeout = Duration::from_millis(config.subresource_timeout_ms.min(4000))
                .max(Duration::from_millis(1000))
                .min(DEFAULT_DIAL_TIMEOUT);
            ws_pending = spawn_ws_pre_dial(
                &doc_final_url,
                pool,
                req_ua,
                ws_egress_check.as_ref(),
                dial_timeout,
                &ws_tx,
            );
        }
    }
    drop(ws_tx);

    // 2. Discover subresources from HTTP Link headers + HTML.
    let mut seen_urls: HashSet<String> = HashSet::new();
    seen_urls.insert(doc_final_url.clone());

    let mut to_fetch: Vec<DiscoveredResource> = Vec::new();
    let mut cache_hit_acks: Vec<BundleEntry> = Vec::new();
    if is_html && (200..400).contains(&doc_resp.status) && req.flags != 0 {
        let mut discovered = discover_link_header_subresources(
            &doc_resp.headers,
            &doc_final_url,
            req.flags,
            config.max_subresources,
        );
        let html_discovered = discover_html_subresources_with_options(
            &doc_resp.body,
            &doc_final_url,
            req.flags,
            config.max_subresources,
            viewport,
            color_scheme,
        );
        discovered.extend(html_discovered);
        discovered.sort_by_key(|r| resource_priority(r.entry_type));
        for res in discovered {
            if to_fetch.len() >= config.max_subresources {
                break;
            }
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
    let style_csp_blocked = has_strict_inline_style_csp(&doc_clean_headers);
    #[cfg(feature = "ready")]
    let img_data_csp_blocked = has_strict_img_data_csp(&doc_clean_headers);

    #[cfg(feature = "ready")]
    let ready_rule: Option<&'static ready::ReadyRule> =
        if want_ssr && is_html && (200..300).contains(&doc_resp.status) && !style_csp_blocked {
            ready::match_exact_ready_rule(ready::DEFAULT_RULES, &doc_final_url).or_else(|| {
                let has_css_or_icon = to_fetch
                    .iter()
                    .any(|r| r.entry_type == ENTRY_CSS || r.entry_type == ENTRY_ICON);
                if has_css_or_icon {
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
    let html_emitted_gate = (Mutex::new(false), Condvar::new());
    let signal_html_emitted = || {
        let (mu, cv) = &html_emitted_gate;
        let mut emitted = mu.lock().unwrap_or_else(|e| e.into_inner());
        *emitted = true;
        cv.notify_all();
    };

    // Emit HTML + immediately-ready WS handoffs + manifest for non-ready routes.
    if ready_rule.is_none() {
        if !emit_entry(&doc_entry, false) {
            return Err("client aborted during HTML emit".into());
        }
        // Emit any already-completed WS handoff immediately after HTML without waiting.
        while ws_pending > 0 {
            match ws_rx.try_recv() {
                Ok(maybe_ann) => {
                    ws_pending -= 1;
                    if let Some(ann) = maybe_ann {
                        let _ = emit_ws_announcement(ann);
                    }
                }
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    ws_pending = 0;
                    break;
                }
            }
        }
        let _ = emit_manifest(&wave1_manifest_urls);
        for ack in &cache_hit_acks {
            if !emit_entry(ack, false) {
                break;
            }
        }
        signal_html_emitted();
    }

    // 3. Single shared priority queue (CSS/font > JS > icon) across worker threads.
    //    No Wave 1 -> Wave 2 barrier: CSS @import (depth <= 2) and @font-face start
    //    immediately as each stylesheet completes, emitting incremental ENTRY_MANIFEST.
    let nested_budget = config.max_subresources.min(128).max(64);
    let ready_css: Mutex<Vec<(String, String, Vec<u8>)>> = Mutex::new(Vec::new());
    let ready_imgs: Mutex<Vec<(String, String, Vec<u8>)>> = Mutex::new(Vec::new());
    let ready_js_files: Mutex<Vec<(String, String, Vec<u8>)>> = Mutex::new(Vec::new());
    let collect_ready_assets = ready_rule.is_some();
    let ready_collecting = AtomicBool::new(collect_ready_assets);
    #[cfg(feature = "ready")]
    let collect_ready_imgs = collect_ready_assets && !img_data_csp_blocked;
    #[cfg(not(feature = "ready"))]
    let collect_ready_imgs = false;

    let collect_asset = |req_url: &str, entry: &BundleEntry| {
        if !ready_collecting.load(Ordering::Relaxed)
            || !(200..300).contains(&entry.status)
            || entry.payload.is_empty()
            || entry.encoding != ENCODING_RAW
        {
            return;
        }
        if entry.entry_type == ENTRY_CSS && entry.payload.len() <= 1024 * 1024 {
            let mut g = ready_css.lock().unwrap_or_else(|e| e.into_inner());
            if g.len() < 320 {
                g.push((
                    req_url.to_owned(),
                    entry.final_url.clone(),
                    entry.payload.clone(),
                ));
            }
        } else if entry.entry_type == ENTRY_JS && entry.payload.len() <= 256 * 1024 {
            let mut g = ready_js_files.lock().unwrap_or_else(|e| e.into_inner());
            if g.len() < 24 {
                g.push((
                    req_url.to_owned(),
                    entry.final_url.clone(),
                    entry.payload.clone(),
                ));
            }
        } else if collect_ready_imgs
            && entry.entry_type == ENTRY_ICON
            && entry.payload.len() <= 96 * 1024
        {
            let mime_raw = entry
                .content_type
                .split(';')
                .next()
                .unwrap_or("")
                .trim();
            if mime_raw.len() >= 6 && mime_raw.as_bytes()[..6].eq_ignore_ascii_case(b"image/") {
                let mime: std::borrow::Cow<'_, str> =
                    if mime_raw.bytes().any(|b| b.is_ascii_uppercase()) {
                        std::borrow::Cow::Owned(mime_raw.to_ascii_lowercase())
                    } else {
                        std::borrow::Cow::Borrowed(mime_raw)
                    };
                let mut g = ready_imgs.lock().unwrap_or_else(|e| e.into_inner());
                if g.len() < 48 {
                    if req_url != entry.final_url && g.len() < 47 {
                        g.push((
                            entry.final_url.clone(),
                            mime.clone().into_owned(),
                            entry.payload.clone(),
                        ));
                        g.push((req_url.to_owned(), mime.into_owned(), entry.payload.clone()));
                    } else {
                        g.push((entry.final_url.clone(), mime.into_owned(), entry.payload.clone()));
                    }
                }
            }
        }
    };

    let emit_ready_and_html = |css_snapshot: &[(String, String, Vec<u8>)],
                               img_snapshot: &[(String, String, Vec<u8>)],
                               js_snapshot: &[(String, String, Vec<u8>)]| {
        #[cfg(feature = "ready")]
        if let Some(rule) = ready_rule {
            if !aborted.load(Ordering::Relaxed) {
                let now_ms = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64;
                let ua_str = req_ua.unwrap_or("");
                #[cfg(feature = "ready-js")]
                let outcome = ready_js::capture_tier1_bundled(
                    rule,
                    &doc_final_url,
                    &doc_resp.body,
                    css_snapshot,
                    img_snapshot,
                    js_snapshot,
                    viewport.width,
                    viewport.height,
                    viewport.dpr as f64,
                    ua_str,
                    color_scheme,
                    now_ms,
                );
                #[cfg(not(feature = "ready-js"))]
                let outcome = {
                    let _ = js_snapshot;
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
                };
                if let ready::CaptureOutcome::Ready(bundle) = outcome {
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
        signal_html_emitted();
    };

    // Ready gate waits only for render-blocking CSS (60-100ms cap), never body images.
    let initial_css_count = if collect_ready_assets {
        to_fetch
            .iter()
            .filter(|r| r.entry_type == ENTRY_CSS)
            .count()
    } else {
        0
    };
    struct ReadyGate {
        pending_css: usize,
        html_emitted: bool,
        buffered: Vec<BundleEntry>,
    }
    let gate_pair = (
        Mutex::new(ReadyGate {
            pending_css: initial_css_count,
            html_emitted: !collect_ready_assets,
            buffered: Vec::new(),
        }),
        Condvar::new(),
    );

    let initial_total = to_fetch.len();
    let mut initial_heap = BinaryHeap::with_capacity(initial_total);
    let mut seq = 0usize;
    for res in to_fetch {
        let priority = resource_priority(res.entry_type);
        initial_heap.push(QueueItem {
            priority,
            seq,
            depth: 0,
            res,
        });
        seq += 1;
    }

    let queue_pair = (
        Mutex::new(SharedQueue {
            heap: initial_heap,
            next_seq: seq,
            in_flight: 0,
            seen_urls,
            total_queued: initial_total,
            nested_queued: 0,
        }),
        Condvar::new(),
    );

    let sub_done = AtomicBool::new(false);
    std::thread::scope(|s| {
        // Forward in-flight WS handoffs immediately once HTML is emitted without letting a slow
        // dial hold ENTRY_TRAILER open past a short post-subresource grace or client abort.
        let ws_forwarder = if ws_pending > 0 {
            let gate_ref = &html_emitted_gate;
            let emit_ws_ref = &emit_ws_announcement;
            let aborted_ref = &aborted;
            let sub_done_ref = &sub_done;
            Some(s.spawn(move || {
                let mut remaining = ws_pending;
                {
                    let (mu, cv) = gate_ref;
                    let mut emitted = mu.lock().unwrap_or_else(|e| e.into_inner());
                    while !*emitted && !aborted_ref.load(Ordering::Relaxed) {
                        let (next, _) = cv
                            .wait_timeout(emitted, Duration::from_millis(25))
                            .unwrap_or_else(|e| e.into_inner());
                        emitted = next;
                        if sub_done_ref.load(Ordering::Acquire) {
                            break;
                        }
                    }
                }
                let mut grace_deadline: Option<Instant> = None;
                while remaining > 0 && !aborted_ref.load(Ordering::Relaxed) {
                    if sub_done_ref.load(Ordering::Acquire) {
                        let dl = *grace_deadline.get_or_insert_with(|| {
                            (Instant::now() + Duration::from_millis(WS_POST_SUB_GRACE_MS))
                                .min(sub_deadline)
                        });
                        if Instant::now() >= dl {
                            while remaining > 0 {
                                match ws_rx.try_recv() {
                                    Ok(maybe_ann) => {
                                        remaining -= 1;
                                        if let Some(ann) = maybe_ann {
                                            let _ = emit_ws_ref(ann);
                                        }
                                    }
                                    Err(_) => break,
                                }
                            }
                            break;
                        }
                    }
                    match ws_rx.recv_timeout(Duration::from_millis(25)) {
                        Ok(maybe_ann) => {
                            remaining -= 1;
                            if let Some(ann) = maybe_ann {
                                let _ = emit_ws_ref(ann);
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            }))
        } else {
            None
        };

        if initial_total == 0 {
            if collect_ready_assets {
                ready_collecting.store(false, Ordering::Release);
                emit_ready_and_html(&[], &[], &[]);
            }
        } else {
            let worker_count = config.max_workers.min(initial_total.max(1)).max(1);
            let ready_deadline =
                (Instant::now() + Duration::from_millis(READY_INLINE_BUDGET_MS)).min(sub_deadline);
            let mut worker_handles = Vec::with_capacity(worker_count);

            for _ in 0..worker_count {
                let queue_pair_ref = &queue_pair;
                let doc_headers_ref = &req.headers;
                let doc_set_cookies_ref = &doc_set_cookies;
                let doc_url_ref = &doc_final_url;
                let emit_ref = &emit_entry;
                let aborted_ref = &aborted;
                let bundle_bytes_ref = &total_bundle_bytes;
                let collect_ref = &collect_asset;
                let ready_collecting_ref = &ready_collecting;
                let gate_ref = &gate_pair;
                let client_cache_ref = &client_cache;
                let skipped_cached_ref = &skipped_cached;

                worker_handles.push(s.spawn(move || loop {
                    if aborted_ref.load(Ordering::Relaxed)
                        || Instant::now() >= sub_deadline
                        || bundle_bytes_ref.load(Ordering::Relaxed) >= config.max_bundle_bytes
                    {
                        let (mu, cv) = gate_ref;
                        let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                        if g.pending_css > 0 {
                            g.pending_css = 0;
                            cv.notify_all();
                        }
                        let (_, qcv) = queue_pair_ref;
                        qcv.notify_all();
                        break;
                    }

                    let item = {
                        let (qmu, qcv) = queue_pair_ref;
                        let mut q = qmu.lock().unwrap_or_else(|e| e.into_inner());
                        loop {
                            if aborted_ref.load(Ordering::Relaxed)
                                || Instant::now() >= sub_deadline
                                || bundle_bytes_ref.load(Ordering::Relaxed)
                                    >= config.max_bundle_bytes
                            {
                                qcv.notify_all();
                                break None;
                            }
                            if let Some(next) = q.heap.pop() {
                                q.in_flight += 1;
                                break Some(next);
                            }
                            if q.in_flight == 0 {
                                break None;
                            }
                            let rem = sub_deadline
                                .saturating_duration_since(Instant::now())
                                .min(Duration::from_millis(50));
                            let (next_q, _) = qcv
                                .wait_timeout(q, rem)
                                .unwrap_or_else(|e| e.into_inner());
                            q = next_q;
                        }
                    };
                    let Some(QueueItem { depth, res, .. }) = item else {
                        break;
                    };
                    let is_ready_css = collect_ready_assets && res.entry_type == ENTRY_CSS;

                    let sub_headers = subresource_request_headers_for(
                        doc_headers_ref,
                        doc_set_cookies_ref,
                        doc_url_ref,
                        &res,
                        client_ip,
                    );
                    let entry = fetch_or_cache_subresource(
                        &res,
                        doc_url_ref,
                        &sub_headers,
                        fetcher,
                        cache,
                        config,
                        entry_codec,
                        Some(sub_deadline),
                        bundle_bytes_ref,
                        ready_collecting_ref.load(Ordering::Acquire),
                    );

                    // Discover nested CSS @import (depth <= 2), @font-face, and CSS icons immediately.
                    let mut new_manifest_urls = Vec::new();
                    let mut new_cache_acks = Vec::new();
                    if res.entry_type == ENTRY_CSS
                        && depth < MAX_CSS_IMPORT_DEPTH
                        && (req.flags & (FLAG_CSS | FLAG_FONTS | FLAG_ICONS)) != 0
                        && (200..400).contains(&entry.status)
                        && !entry.payload.is_empty()
                    {
                        let css_subs = discover_css_subresources(
                            &entry.payload,
                            &entry.final_url,
                            req.flags,
                            config.max_subresources,
                        );
                        if !css_subs.is_empty() {
                            let (qmu, qcv) = queue_pair_ref;
                            let mut q = qmu.lock().unwrap_or_else(|e| e.into_inner());
                            for sub in css_subs {
                                if q.nested_queued >= nested_budget {
                                    break;
                                }
                                if !q.seen_urls.insert(sub.url.clone()) {
                                    continue;
                                }
                                let h = fnv1a_64_url(&sub.url);
                                if client_cache_ref.contains(&h) {
                                    new_cache_acks.push(BundleEntry {
                                        entry_type: ENTRY_CACHE_HIT_ACK,
                                        encoding: ENCODING_RAW,
                                        status: 304,
                                        url_hash: h,
                                        final_url: sub.url,
                                        content_type: String::new(),
                                        headers: Vec::new(),
                                        payload: Vec::new(),
                                    });
                                    skipped_cached_ref.fetch_add(1, Ordering::Relaxed);
                                } else {
                                    let seq_id = q.next_seq;
                                    q.next_seq += 1;
                                    q.total_queued += 1;
                                    q.nested_queued += 1;
                                    new_manifest_urls.push(sub.url.clone());
                                    q.heap.push(QueueItem {
                                        priority: resource_priority(sub.entry_type),
                                        seq: seq_id,
                                        depth: depth + 1,
                                        res: sub,
                                    });
                                }
                            }
                            if !new_manifest_urls.is_empty() {
                                qcv.notify_all();
                            }
                        }
                    }

                    {
                        let (qmu, qcv) = queue_pair_ref;
                        let mut q = qmu.lock().unwrap_or_else(|e| e.into_inner());
                        q.in_flight = q.in_flight.saturating_sub(1);
                        if q.heap.is_empty() && q.in_flight == 0 {
                            qcv.notify_all();
                        }
                    }

                    if !new_manifest_urls.is_empty() {
                        let payload = encode_manifest_payload(&new_manifest_urls);
                        if !payload.is_empty() {
                            let manifest_entry = BundleEntry {
                                entry_type: ENTRY_MANIFEST,
                                encoding: ENCODING_RAW,
                                status: 200,
                                url_hash: fnv1a_64_url(doc_url_ref),
                                final_url: doc_url_ref.to_owned(),
                                content_type: "text/plain; charset=utf-8".into(),
                                headers: Vec::new(),
                                payload,
                            };
                            let emit_now = {
                                let (mu, _) = gate_ref;
                                let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                                if g.html_emitted {
                                    Some(manifest_entry)
                                } else {
                                    g.buffered.push(manifest_entry);
                                    None
                                }
                            };
                            if let Some(m) = emit_now {
                                let _ = emit_ref(&m, false);
                            }
                        }
                    }
                    for ack in new_cache_acks {
                        let emit_now = {
                            let (mu, _) = gate_ref;
                            let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                            if g.html_emitted {
                                Some(ack)
                            } else {
                                g.buffered.push(ack);
                                None
                            }
                        };
                        if let Some(a) = emit_now {
                            if !emit_ref(&a, false) {
                                break;
                            }
                        }
                    }

                    collect_ref(&res.url, &entry);

                    let emit_now = {
                        let (mu, cv) = gate_ref;
                        let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                        if is_ready_css && g.pending_css > 0 {
                            g.pending_css -= 1;
                            if g.pending_css == 0 {
                                cv.notify_all();
                            }
                        }
                        if g.html_emitted {
                            Some(entry)
                        } else {
                            g.buffered.push(entry);
                            None
                        }
                    };
                    if let Some(e) = emit_now {
                        if !emit_ref(&e, false) {
                            break;
                        }
                    }
                }));
            }

            if collect_ready_assets {
                // Wait only for render-blocking CSS up to READY_INLINE_BUDGET_MS (90ms).
                {
                    let (mu, cv) = &gate_pair;
                    let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                    while g.pending_css > 0 && !aborted.load(Ordering::Relaxed) {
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

                // Stop post-Ready asset collection before taking snapshots.
                ready_collecting.store(false, Ordering::Release);
                // Use std::mem::take to avoid cloning collected CSS/image/JS payloads.
                let css_snap = std::mem::take(&mut *ready_css.lock().unwrap_or_else(|e| e.into_inner()));
                let img_snap = std::mem::take(&mut *ready_imgs.lock().unwrap_or_else(|e| e.into_inner()));
                let js_snap = std::mem::take(&mut *ready_js_files.lock().unwrap_or_else(|e| e.into_inner()));
                emit_ready_and_html(&css_snap, &img_snap, &js_snap);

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
            }

            for wh in worker_handles {
                let _ = wh.join();
            }
        }

        sub_done.store(true, Ordering::Release);
        if let Some(wf) = ws_forwarder {
            let _ = wf.join();
        }
    });

    // Drain any unstarted manifest items as lightweight 502 miss entries AFTER all workers exit
    // so SW waiters wake in 0ms instead of stalling.
    if !aborted.load(Ordering::Relaxed) {
        let leftover: Vec<QueueItem> = {
            let (qmu, _) = &queue_pair;
            let mut q = qmu.lock().unwrap_or_else(|e| e.into_inner());
            q.heap.drain().collect()
        };
        for item in leftover {
            if !emit_entry(&make_miss_entry(&item.res, 502), false) {
                break;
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

#[allow(clippy::too_many_arguments)]
fn fetch_or_cache_subresource<F: Fetcher>(
    res: &DiscoveredResource,
    doc_url: &str,
    headers: &[(String, String)],
    fetcher: &F,
    cache: Option<&dyn EdgeCache>,
    config: &BundlerConfig,
    entry_codec: EntryCodec,
    deadline: Option<Instant>,
    total_bundle_bytes: &AtomicUsize,
    ready_collecting_now: bool,
) -> BundleEntry {
    let url_hash = fnv1a_64_url(&res.url);
    let cache_key = {
        const HEX_PAIRS: [[u8; 2]; 256] = {
            const HEX: &[u8; 16] = b"0123456789abcdef";
            let mut t = [[0u8; 2]; 256];
            let mut i = 0usize;
            while i < 256 {
                t[i] = [HEX[i >> 4], HEX[i & 0x0f]];
                i += 1;
            }
            t
        };
        #[inline]
        fn write_hex16(dst: &mut [u8], v: u64) {
            let bytes = v.to_be_bytes();
            for (i, &b) in bytes.iter().enumerate() {
                let p = HEX_PAIRS[b as usize];
                dst[i * 2] = p[0];
                dst[i * 2 + 1] = p[1];
            }
        }
        if let Some(origin) = header_value(headers, "origin") {
            let mut buf = [0u8; 45];
            buf[..12].copy_from_slice(b"stomp:pb:v2:");
            write_hex16(&mut buf[12..28], url_hash);
            buf[28] = b':';
            write_hex16(&mut buf[29..45], fnv1a_64_url(origin));
            // SAFETY: buf contains only ASCII bytes.
            unsafe { String::from_utf8_unchecked(buf.to_vec()) }
        } else {
            let mut buf = [0u8; 28];
            buf[..12].copy_from_slice(b"stomp:pb:v2:");
            write_hex16(&mut buf[12..28], url_hash);
            // SAFETY: buf contains only ASCII bytes.
            unsafe { String::from_utf8_unchecked(buf.to_vec()) }
        }
    };
    let req_had_cookie = has_header(headers, "cookie");

    if !req_had_cookie {
        if let Some(c) = cache {
            if let Some(raw) = c.get(&cache_key) {
                if let Some((final_url, ct, mut cached_headers, body)) =
                    decode_cached_subresource(&raw, &res.url)
                {
                    if body.len() > config.max_entry_bytes {
                        return make_miss_entry(res, 502);
                    }
                    let prev = total_bundle_bytes.fetch_add(body.len(), Ordering::Relaxed);
                    if prev.saturating_add(body.len()) > config.max_bundle_bytes {
                        total_bundle_bytes.fetch_sub(body.len(), Ordering::Relaxed);
                        return make_miss_entry(res, 502);
                    }
                    if strip_url_hash(&res.url) != strip_url_hash(&final_url) {
                        cached_headers.push(("x-stomp-request-url".into(), res.url.clone()));
                    }
                    return BundleEntry {
                        entry_type: res.entry_type,
                        encoding: ENCODING_RAW,
                        status: 200,
                        url_hash: fnv1a_64_url(&final_url),
                        final_url,
                        content_type: ct,
                        headers: cached_headers,
                        payload: body,
                    };
                }
            }
        }
    }

    let allow_raw_br = matches!(entry_codec, EntryCodec::Brotli(_))
        && (res.entry_type == ENTRY_FONT
            || (!ready_collecting_now && matches!(res.entry_type, ENTRY_JS | ENTRY_ICON)));
    let req = FetchRequest {
        url: res.url.clone(),
        method: "GET".into(),
        headers: headers.to_vec(),
        body: Vec::new(),
        deadline,
    };
    let resp: FetchResponse = match fetcher.fetch_with_passthrough(&req, allow_raw_br) {
        Ok(r) => r,
        Err(_) => return make_miss_entry(res, 502),
    };
    if resp.status >= 400 {
        return make_miss_entry(res, resp.status);
    }
    if resp.body.len() > config.max_entry_bytes {
        return make_miss_entry(res, 502);
    }
    let prev = total_bundle_bytes.fetch_add(resp.body.len(), Ordering::Relaxed);
    if prev.saturating_add(resp.body.len()) > config.max_bundle_bytes {
        total_bundle_bytes.fetch_sub(resp.body.len(), Ordering::Relaxed);
        return make_miss_entry(res, 502);
    }

    let is_raw_br = allow_raw_br
        && resp
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("content-encoding") && v.trim().eq_ignore_ascii_case("br"));
    let final_hash = fnv1a_64_url(&resp.final_url);
    let resp_has_set_cookie = has_header(&resp.headers, "set-cookie");

    // Only forward Set-Cookie headers on same-origin / same-site subresource responses.
    let final_site = compute_sec_fetch_site(Some(doc_url), &resp.final_url);
    let allow_set_cookie = final_site != "cross-site";
    let mut cleaned_headers = clean_response_headers(&resp.headers, allow_set_cookie);

    if resp.status == 200
        && !is_raw_br
        && !req_had_cookie
        && !resp_has_set_cookie
    {
        if let Some(ttl_ms) = compute_redis_cache_ttl_ms(&cleaned_headers, config.redis_ttl_ms) {
            if let Some(c) = cache {
                let encoded = encode_cached_subresource(
                    &resp.final_url,
                    &resp.content_type,
                    &cleaned_headers,
                    &resp.body,
                );
                c.set(&cache_key, &encoded, ttl_ms);
            }
        }
    }

    if strip_url_hash(&res.url) != strip_url_hash(&resp.final_url) {
        cleaned_headers.push(("x-stomp-request-url".into(), res.url.clone()));
    }

    BundleEntry {
        entry_type: res.entry_type,
        encoding: if is_raw_br {
            ENCODING_BROTLI
        } else {
            ENCODING_RAW
        },
        status: resp.status,
        url_hash: final_hash,
        final_url: resp.final_url,
        content_type: resp.content_type,
        headers: cleaned_headers,
        payload: resp.body,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fetch::FetchError;
    use crate::wire::{
        decode_manifest_payload, decode_response_frame, encode_request, PageBundleRequest, FLAG_JS,
        WIRE_VERSION,
    };
    use std::collections::HashMap;

    struct MapCache(Mutex<HashMap<String, (Vec<u8>, u64)>>);

    impl EdgeCache for MapCache {
        fn get(&self, key: &str) -> Option<Vec<u8>> {
            self.0.lock().unwrap().get(key).map(|(v, _)| v.clone())
        }
        fn set(&self, key: &str, val: &[u8], ttl_ms: u64) {
            self.0
                .lock()
                .unwrap()
                .insert(key.to_owned(), (val.to_vec(), ttl_ms));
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
                            ("Cache-Control".into(), "public, max-age=120".into()),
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
        // Referer uses strict-origin-when-cross-origin.
        assert!(mod_req.headers.iter().any(|(k, v)| k.eq_ignore_ascii_case("referer") && v == "https://app.example/"));
        drop(reqs);

        // Redis TTL must be clamped to max-age=120 (120_000 ms).
        let mod_ttl = cache
            .0
            .lock()
            .unwrap()
            .values()
            .find_map(|(v, ttl)| v.windows(7).any(|w| w == b"mod.mjs").then_some(*ttl))
            .unwrap();
        assert_eq!(mod_ttl, 120_000);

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

        // Second bundle hits Redis cache and still preserves headers.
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
    }

    #[test]
    fn failed_subresource_emits_502_miss_and_redis_rejects_uncacheable_directives() {
        assert!(compute_redis_cache_ttl_ms(&[("Cache-Control".into(), "no-cache".into())], 300_000).is_none());
        assert!(compute_redis_cache_ttl_ms(&[("Cache-Control".into(), "must-revalidate, max-age=60".into())], 300_000).is_none());
        assert!(compute_redis_cache_ttl_ms(&[("Cache-Control".into(), "max-age=0".into())], 300_000).is_none());
        assert!(compute_redis_cache_ttl_ms(&[("Vary".into(), "*".into())], 300_000).is_none());
        assert_eq!(
            compute_redis_cache_ttl_ms(&[("Cache-Control".into(), "public, max-age=600, s-maxage=30".into())], 300_000),
            Some(30_000)
        );

        struct FailingSub;
        impl Fetcher for FailingSub {
            fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
                if req.url == "https://example.com/" {
                    return Ok(FetchResponse {
                        status: 200,
                        final_url: "https://example.com/".into(),
                        content_type: "text/html".into(),
                        headers: vec![],
                        body: br#"<html><head><script src="/boom.js"></script><script src="/404.js"></script></head></html>"#.to_vec(),
                    });
                }
                if req.url.ends_with("/404.js") {
                    return Ok(FetchResponse {
                        status: 404,
                        final_url: req.url.clone(),
                        content_type: "text/plain".into(),
                        headers: vec![],
                        body: b"not found".to_vec(),
                    });
                }
                Err(FetchError::ConnectFailed("boom".into()))
            }
        }
        let key = [0x11u8; 16];
        let req = PageBundleRequest {
            key,
            version: WIRE_VERSION,
            flags: FLAG_JS,
            url: "https://example.com/".into(),
            method: "GET".into(),
            headers: vec![],
            cache_hashes: vec![],
            body: vec![],
        };
        let wire_req = encode_request(&req).unwrap();
        let rkey = response_key(&key);
        let mut entries = Vec::new();
        bundle_page(&wire_req, &BundlerConfig::default(), &FailingSub, None, None, |c, _| {
            entries.push(decode_response_frame(c, &rkey).unwrap().0);
            0
        })
        .unwrap();
        let boom = entries.iter().find(|e| e.final_url.ends_with("/boom.js")).unwrap();
        assert_eq!(boom.status, 502);
        assert!(boom.payload.is_empty());
        let nf = entries.iter().find(|e| e.final_url.ends_with("/404.js")).unwrap();
        assert_eq!(nf.status, 404);
        assert!(nf.payload.is_empty());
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
        assert!(elapsed < 250, "ENTRY_HTML stalled for {elapsed}ms");
        assert!(frames.iter().any(|e| e.entry_type == ENTRY_DOM_SNAPSHOT));
        assert!(frames.iter().any(|e| e.entry_type == ENTRY_MANIFEST));
    }

    #[test]
    fn ready_buffers_nested_css_manifest_and_acks_and_decodes_js_for_ready() {
        struct NestedCssFetcher {
            js_passthrough_flags: Mutex<Vec<bool>>,
        }
        impl Fetcher for NestedCssFetcher {
            fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
                self.fetch_with_passthrough(req, false)
            }
            fn fetch_with_passthrough(
                &self,
                req: &FetchRequest,
                allow_raw_br: bool,
            ) -> Result<FetchResponse, FetchError> {
                if req.url.ends_with("/app.js") {
                    self.js_passthrough_flags.lock().unwrap().push(allow_raw_br);
                    return Ok(FetchResponse {
                        status: 200,
                        final_url: req.url.clone(),
                        content_type: "application/javascript".into(),
                        headers: vec![],
                        body: b"window.__ready_js = 1;".to_vec(),
                    });
                }
                if req.url == "https://duckduckgo.com/" {
                    return Ok(FetchResponse {
                        status: 200,
                        final_url: req.url.clone(),
                        content_type: "text/html".into(),
                        headers: vec![],
                        body: br#"<html><head>
                            <link rel="stylesheet" href="https://duckduckgo.com/base.css">
                            <script src="https://duckduckgo.com/app.js"></script>
                        </head><body>ok</body></html>"#
                            .to_vec(),
                    });
                }
                if req.url.ends_with("/base.css") {
                    std::thread::sleep(Duration::from_millis(40));
                    return Ok(FetchResponse {
                        status: 200,
                        final_url: req.url.clone(),
                        content_type: "text/css".into(),
                        headers: vec![],
                        body: br#"@import url("/nested.css"); @font-face { font-family: "F"; src: url("/cached.woff2"); }"#.to_vec(),
                    });
                }
                Ok(FetchResponse {
                    status: 200,
                    final_url: req.url.clone(),
                    content_type: "text/css".into(),
                    headers: vec![],
                    body: b"body{color:#222}".to_vec(),
                })
            }
        }

        let cached_font_hash = fnv1a_64_url("https://duckduckgo.com/cached.woff2");
        let key = [0x44u8; 16];
        let req = PageBundleRequest {
            key,
            version: WIRE_VERSION,
            flags: FLAG_JS | FLAG_CSS | FLAG_FONTS | FLAG_ICONS | FLAG_SSR | FLAG_BROTLI,
            url: "https://duckduckgo.com/".into(),
            method: "GET".into(),
            headers: vec![],
            cache_hashes: vec![cached_font_hash],
            body: vec![],
        };
        let wire_req = encode_request(&req).unwrap();
        let rkey = response_key(&key);
        let fetcher = NestedCssFetcher {
            js_passthrough_flags: Mutex::new(Vec::new()),
        };
        let mut manifest_urls = Vec::new();
        let mut ack_hashes = Vec::new();
        bundle_page(
            &wire_req,
            &BundlerConfig::default(),
            &fetcher,
            None,
            None,
            |c, _| {
                let (e, _) = decode_response_frame(c, &rkey).unwrap();
                if e.entry_type == ENTRY_MANIFEST {
                    manifest_urls.extend(decode_manifest_payload(&e.payload).unwrap());
                } else if e.entry_type == ENTRY_CACHE_HIT_ACK {
                    ack_hashes.push(e.url_hash);
                }
                0
            },
        )
        .unwrap();

        assert!(
            manifest_urls.iter().any(|u| u.ends_with("/nested.css")),
            "nested @import must be emitted in buffered ENTRY_MANIFEST: {manifest_urls:?}"
        );
        assert!(
            ack_hashes.contains(&cached_font_hash),
            "nested @font-face cache hit ack must be buffered and emitted: {ack_hashes:?}"
        );
        let js_flags = fetcher.js_passthrough_flags.lock().unwrap();
        assert_eq!(js_flags.as_slice(), &[false], "ENTRY_JS must not pass through raw brotli during ready collection");
    }
}