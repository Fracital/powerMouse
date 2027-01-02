//! HTTP/1.1 + HTTPS (rustls) fetcher with mandatory SSRF egress checking before connect,
//! keep-alive connection pooling, DNS caching, Brotli decoding/pass-through, and deadline
//! enforcement, plus a clean `Fetcher` trait for deterministic unit testing.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flate2::read::{DeflateDecoder, MultiGzDecoder, ZlibDecoder};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use url::Url;

const DNS_CACHE_TTL: Duration = Duration::from_secs(45);
const DNS_CACHE_MAX_ENTRIES: usize = 512;
const POOL_IDLE_TTL: Duration = Duration::from_secs(30);
const POOL_MAX_IDLE_PER_KEY: usize = 8;
const POOL_MAX_IDLE_TOTAL: usize = 128;
const MAX_HEADER_LINE_BYTES: usize = 16 * 1024;
const MAX_RESPONSE_HEADERS: usize = 256;
const MAX_TRAILER_LINES: usize = 64;

fn proto_err(prefix: &str, e: &dyn std::fmt::Display) -> String {
    use std::fmt::Write as _;
    let mut msg = String::with_capacity(prefix.len() + 2 + 48);
    msg.push_str(prefix);
    msg.push_str(": ");
    let _ = write!(msg, "{e}");
    msg
}

fn host_err(prefix: &str, host: &str, suffix: &str) -> String {
    let mut msg = String::with_capacity(prefix.len() + host.len() + suffix.len());
    msg.push_str(prefix);
    msg.push_str(host);
    msg.push_str(suffix);
    msg
}

#[derive(Debug, Clone)]
pub struct FetchRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub deadline: Option<Instant>,
}

#[derive(Debug, Clone)]
pub struct FetchResponse {
    pub status: u16,
    pub final_url: String,
    pub content_type: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone)]
pub enum FetchError {
    InvalidUrl(String),
    EgressBlocked(String),
    ConnectFailed(String),
    ProtocolError(String),
    TooManyRedirects,
    BodyTooLarge,
}

impl fmt::Display for FetchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FetchError::InvalidUrl(s) => write!(f, "invalid url: {s}"),
            FetchError::EgressBlocked(s) => write!(f, "egress blocked: {s}"),
            FetchError::ConnectFailed(s) => write!(f, "connect failed: {s}"),
            FetchError::ProtocolError(s) => write!(f, "http protocol error: {s}"),
            FetchError::TooManyRedirects => write!(f, "too many redirects"),
            FetchError::BodyTooLarge => write!(f, "response body exceeds limit"),
        }
    }
}

impl std::error::Error for FetchError {}

pub trait Fetcher: Send + Sync {
    fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError>;

    /// Optional hook allowing callers to keep upstream `Content-Encoding: br` bytes
    /// untouched without a decompress -> recompress cycle.
    fn fetch_with_passthrough(
        &self,
        req: &FetchRequest,
        allow_raw_br: bool,
    ) -> Result<FetchResponse, FetchError> {
        let _ = allow_raw_br;
        self.fetch(req)
    }
}

/// Callback for SSRF egress validation: returns `true` if connecting to `ip` is permitted.
pub type EgressCheckFn = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// Built-in fallback SSRF check when no host `egress_check_addr` callback is installed.
pub fn is_public_unicast_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            if v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
            {
                return false;
            }
            // CGNAT 100.64.0.0/10
            if o[0] == 100 && (o[1] & 0b1100_0000) == 64 {
                return false;
            }
            // 0.0.0.0/8 or reserved >= 240.0.0.0/4
            if o[0] == 0 || o[0] >= 240 {
                return false;
            }
            true
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                return false;
            }
            let seg = v6.segments();
            // Unique local fc00::/7 or link-local fe80::/10
            if (seg[0] & 0xfe00) == 0xfc00 || (seg[0] & 0xffc0) == 0xfe80 {
                return false;
            }
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_unicast_ip(IpAddr::V4(v4));
            }
            true
        }
    }
}

pub(crate) fn shared_tls_config() -> Arc<ClientConfig> {
    static TLS_CFG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    TLS_CFG
        .get_or_init(|| {
            let mut roots = RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let mut cfg = ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .expect("valid default TLS versions")
                .with_root_certificates(roots)
                .with_no_client_auth();
            cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
            Arc::new(cfg)
        })
        .clone()
}

type DnsKey = (String, u16);
type PoolKey = (String, String, u16);

struct PooledEntry {
    conn: PooledConn,
    peer_addr: SocketAddr,
    idle_since: Instant,
}

enum PooledConn {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl PooledConn {
    fn set_timeouts(&self, timeout: Duration) {
        let tcp = match self {
            PooledConn::Plain(t) => t,
            PooledConn::Tls(s) => &s.sock,
        };
        let _ = tcp.set_read_timeout(Some(timeout));
        let _ = tcp.set_write_timeout(Some(timeout));
        let _ = tcp.set_nodelay(true);
    }
}

impl Read for PooledConn {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            PooledConn::Plain(t) => t.read(buf),
            PooledConn::Tls(s) => s.read(buf),
        }
    }
}

impl Write for PooledConn {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            PooledConn::Plain(t) => t.write(buf),
            PooledConn::Tls(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            PooledConn::Plain(t) => t.flush(),
            PooledConn::Tls(s) => s.flush(),
        }
    }
}

fn dns_cache() -> &'static Mutex<HashMap<DnsKey, (Instant, Vec<SocketAddr>)>> {
    static CACHE: OnceLock<Mutex<HashMap<DnsKey, (Instant, Vec<SocketAddr>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn conn_pool() -> &'static Mutex<HashMap<PoolKey, VecDeque<PooledEntry>>> {
    static POOL: OnceLock<Mutex<HashMap<PoolKey, VecDeque<PooledEntry>>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pool_take(
    key: &PoolKey,
    check_egress: impl Fn(&SocketAddr) -> bool,
) -> Option<(PooledConn, SocketAddr)> {
    let now = Instant::now();
    let mut pool = conn_pool().lock().unwrap_or_else(|e| e.into_inner());
    let bucket = pool.get_mut(key)?;
    while let Some(entry) = bucket.pop_back() {
        if now.saturating_duration_since(entry.idle_since) >= POOL_IDLE_TTL {
            continue;
        }
        if !check_egress(&entry.peer_addr) {
            continue;
        }
        if bucket.is_empty() {
            pool.remove(key);
        }
        return Some((entry.conn, entry.peer_addr));
    }
    pool.remove(key);
    None
}

fn pool_put(key: PoolKey, conn: PooledConn, peer_addr: SocketAddr) {
    let now = Instant::now();
    let mut pool = conn_pool().lock().unwrap_or_else(|e| e.into_inner());
    pool.retain(|_, bucket| {
        bucket.retain(|e| now.saturating_duration_since(e.idle_since) < POOL_IDLE_TTL);
        !bucket.is_empty()
    });
    let total: usize = pool.values().map(|b| b.len()).sum();
    if total >= POOL_MAX_IDLE_TOTAL {
        if let Some(evict_key) = pool
            .iter()
            .filter_map(|(k, b)| b.front().map(|e| (k, e.idle_since)))
            .min_by_key(|(_, ts)| *ts)
            .map(|(k, _)| k.clone())
        {
            if let Some(b) = pool.get_mut(&evict_key) {
                b.pop_front();
                if b.is_empty() {
                    pool.remove(&evict_key);
                }
            }
        }
    }
    let bucket = pool.entry(key).or_default();
    while bucket.len() >= POOL_MAX_IDLE_PER_KEY {
        bucket.pop_front();
    }
    bucket.push_back(PooledEntry {
        conn,
        peer_addr,
        idle_since: now,
    });
}

fn remaining_timeout(base: Duration, deadline: Option<Instant>) -> Result<Duration, FetchError> {
    let Some(dl) = deadline else {
        return Ok(base);
    };
    let now = Instant::now();
    if now >= dl {
        return Err(FetchError::ConnectFailed("request deadline exceeded".into()));
    }
    Ok(base.min(dl.saturating_duration_since(now)))
}

#[inline]
fn contains_ci(haystack: &str, needle: &[u8]) -> bool {
    let h = haystack.as_bytes();
    let nlen = needle.len();
    if nlen == 0 {
        return true;
    }
    if nlen > h.len() {
        return false;
    }
    let end = h.len() - nlen;
    let n0 = needle[0];
    let mut i = 0usize;
    while i <= end {
        if h[i].to_ascii_lowercase() == n0 {
            let mut matched = true;
            for j in 1..nlen {
                if h[i + j].to_ascii_lowercase() != needle[j] {
                    matched = false;
                    break;
                }
            }
            if matched {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn is_stale_conn_error(err: &FetchError) -> bool {
    match err {
        FetchError::ProtocolError(s) => {
            contains_ci(s, b"empty response")
                || contains_ci(s, b"close_notify")
                || contains_ci(s, b"unexpectedeof")
                || contains_ci(s, b"unexpected eof")
                || contains_ci(s, b"connection reset")
                || contains_ci(s, b"broken pipe")
                || contains_ci(s, b"connection aborted")
        }
        FetchError::ConnectFailed(s) => {
            contains_ci(s, b"broken pipe")
                || contains_ci(s, b"connection reset")
                || contains_ci(s, b"connection aborted")
                || contains_ci(s, b"eof")
        }
        _ => false,
    }
}

fn parse_http_month(mon: &str) -> Option<u32> {
    let b = mon.as_bytes();
    if b.len() != 3 {
        return None;
    }
    match &[b[0] | 32, b[1] | 32, b[2] | 32] {
        b"jan" => Some(1),
        b"feb" => Some(2),
        b"mar" => Some(3),
        b"apr" => Some(4),
        b"may" => Some(5),
        b"jun" => Some(6),
        b"jul" => Some(7),
        b"aug" => Some(8),
        b"sep" => Some(9),
        b"oct" => Some(10),
        b"nov" => Some(11),
        b"dec" => Some(12),
        _ => None,
    }
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let m = m as i64;
    let d = d as i64;
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn parse_hms(s: &str) -> Option<(i64, i64, i64)> {
    let b = s.as_bytes();
    if b.len() == 8 && b[2] == b':' && b[5] == b':' {
        let h0 = b[0].wrapping_sub(b'0');
        let h1 = b[1].wrapping_sub(b'0');
        let m0 = b[3].wrapping_sub(b'0');
        let m1 = b[4].wrapping_sub(b'0');
        let s0 = b[6].wrapping_sub(b'0');
        let s1 = b[7].wrapping_sub(b'0');
        if h0 < 10 && h1 < 10 && m0 < 10 && m1 < 10 && s0 < 10 && s1 < 10 {
            let hh = (h0 * 10 + h1) as i64;
            let mm = (m0 * 10 + m1) as i64;
            let ss = (s0 * 10 + s1) as i64;
            if hh <= 23 && mm <= 59 && ss <= 60 {
                return Some((hh, mm, ss));
            }
            return None;
        }
    }
    let mut parts = s.split(':');
    let hh = parts.next()?.parse::<i64>().ok()?;
    let mm = parts.next()?.parse::<i64>().ok()?;
    let ss = parts.next()?.parse::<i64>().ok()?;
    if parts.next().is_some() || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    Some((hh, mm, ss))
}

fn parse_http_date_unix_secs(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let b = s.as_bytes();
    if b.len() == 29
        && b[3] == b','
        && b[4] == b' '
        && b[7] == b' '
        && b[11] == b' '
        && b[16] == b' '
        && b[19] == b':'
        && b[22] == b':'
        && b[25] == b' '
        && b[26..29].eq_ignore_ascii_case(b"GMT")
    {
        let d0 = b[5].wrapping_sub(b'0');
        let d1 = b[6].wrapping_sub(b'0');
        let y0 = b[12].wrapping_sub(b'0');
        let y1 = b[13].wrapping_sub(b'0');
        let y2 = b[14].wrapping_sub(b'0');
        let y3 = b[15].wrapping_sub(b'0');
        let h0 = b[17].wrapping_sub(b'0');
        let h1 = b[18].wrapping_sub(b'0');
        let m0 = b[20].wrapping_sub(b'0');
        let m1 = b[21].wrapping_sub(b'0');
        let s0 = b[23].wrapping_sub(b'0');
        let s1 = b[24].wrapping_sub(b'0');
        if d0 < 10
            && d1 < 10
            && y0 < 10
            && y1 < 10
            && y2 < 10
            && y3 < 10
            && h0 < 10
            && h1 < 10
            && m0 < 10
            && m1 < 10
            && s0 < 10
            && s1 < 10
        {
            let day = (d0 * 10 + d1) as u32;
            let month = parse_http_month(&s[8..11])?;
            let year = (y0 as i64) * 1000 + (y1 as i64) * 100 + (y2 as i64) * 10 + (y3 as i64);
            let hh = (h0 * 10 + h1) as i64;
            let mm = (m0 * 10 + m1) as i64;
            let ss = (s0 * 10 + s1) as i64;
            if (1..=31).contains(&day) && hh <= 23 && mm <= 59 && ss <= 60 {
                let days = days_from_civil(year, month, day);
                return Some(days * 86_400 + hh * 3_600 + mm * 60 + ss);
            }
            return None;
        }
    }
    let mut tokens = [""; 5];
    let mut n = 0usize;
    for tok in s.split_ascii_whitespace() {
        tokens[n] = tok;
        n += 1;
        if n == 5 {
            break;
        }
    }
    let (day, month, year, hms) = if n >= 5 {
        let tok1 = tokens[1];
        if tok1.contains('-') {
            // RFC 850: Sunday, 06-Nov-94 08:49:37 GMT
            let mut dmy = tok1.split('-');
            let d = dmy.next()?.parse::<u32>().ok()?;
            let m = parse_http_month(dmy.next()?)?;
            let mut y = dmy.next()?.parse::<i64>().ok()?;
            if y < 100 {
                y += if y >= 70 { 1900 } else { 2000 };
            }
            (d, m, y, tokens[2])
        } else if tok1.bytes().all(|b| b.is_ascii_digit()) {
            // IMF-fixdate: Sun, 06 Nov 1994 08:49:37 GMT
            let d = tok1.parse::<u32>().ok()?;
            let m = parse_http_month(tokens[2])?;
            let y = tokens[3].parse::<i64>().ok()?;
            (d, m, y, tokens[4])
        } else {
            // asctime: Sun Nov  6 08:49:37 1994
            let m = parse_http_month(tok1)?;
            let d = tokens[2].parse::<u32>().ok()?;
            let y = tokens[4].parse::<i64>().ok()?;
            (d, m, y, tokens[3])
        }
    } else if n == 4 {
        // IMF-fixdate without weekday or compact variant: 06 Nov 1994 08:49:37
        if let Ok(d) = tokens[0].parse::<u32>() {
            let m = parse_http_month(tokens[1])?;
            let y = tokens[2].parse::<i64>().ok()?;
            (d, m, y, tokens[3])
        } else {
            return None;
        }
    } else {
        return None;
    };
    if !(1..=31).contains(&day) || !(1..=12).contains(&month) {
        return None;
    }
    let (hh, mm, ss) = parse_hms(hms)?;
    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hh * 3_600 + mm * 60 + ss)
}

fn is_http_date_expired(raw: &str, now_unix_secs: i64) -> bool {
    let Some(ts) = parse_http_date_unix_secs(raw) else {
        return false;
    };
    ts <= now_unix_secs
}

/// Merge `Set-Cookie` headers into an existing `Cookie` header value for a same-origin hop.
pub(crate) fn merge_set_cookies_into_cookie_header(
    existing: Option<&str>,
    set_cookies: &[String],
    target_url: &Url,
) -> Option<String> {
    if set_cookies.is_empty() {
        return existing.map(|s| s.to_owned());
    }
    let mut pairs: Vec<(&str, &str)> = Vec::new();
    if let Some(raw) = existing {
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                let name = k.trim();
                if !name.is_empty() {
                    pairs.push((name, v.trim()));
                }
            }
        }
    }
    let req_path = target_url.path();
    let raw_req_host = target_url.host_str().unwrap_or("");
    let req_host: std::borrow::Cow<'_, str> = if raw_req_host.bytes().any(|b| b.is_ascii_uppercase())
    {
        std::borrow::Cow::Owned(raw_req_host.to_ascii_lowercase())
    } else {
        std::borrow::Cow::Borrowed(raw_req_host)
    };
    let is_https = target_url.scheme() == "https";
    let now_unix_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;

    for sc in set_cookies {
        let mut segments = sc.split(';');
        let Some(first) = segments.next() else { continue };
        let Some((name_raw, val_raw)) = first.split_once('=') else { continue };
        let name = name_raw.trim();
        let val = val_raw.trim();
        if name.is_empty() {
            continue;
        }
        let mut max_age_expired: Option<bool> = None;
        let mut expires_expired = false;
        let mut secure = false;
        let mut domain_ok = true;
        let mut path_ok = true;
        for attr in segments {
            let a = attr.trim();
            if a.eq_ignore_ascii_case("secure") {
                secure = true;
            } else if let Some((ak, av)) = a.split_once('=') {
                let ak = ak.trim();
                let av = av.trim();
                match ak.len() {
                    7 if ak.eq_ignore_ascii_case("max-age") => {
                        if let Ok(secs) = av.parse::<i64>() {
                            max_age_expired = Some(secs <= 0);
                        }
                    }
                    7 if ak.eq_ignore_ascii_case("expires") => {
                        if is_http_date_expired(av, now_unix_secs) {
                            expires_expired = true;
                        }
                    }
                    6 if ak.eq_ignore_ascii_case("domain") => {
                        let dom = av.trim_start_matches('.');
                        if !dom.is_empty() && !req_host.eq_ignore_ascii_case(dom) {
                            let h_len = req_host.len();
                            let d_len = dom.len();
                            let suffix_ok = h_len > d_len
                                && req_host.as_bytes()[h_len - d_len - 1] == b'.'
                                && req_host[h_len - d_len..].eq_ignore_ascii_case(dom);
                            if !suffix_ok {
                                domain_ok = false;
                            }
                        }
                    }
                    4 if ak.eq_ignore_ascii_case("path") => {
                        if av.starts_with('/') {
                            let path_match = req_path == av
                                || (av.ends_with('/') && req_path.starts_with(av))
                                || (req_path.starts_with(av)
                                    && req_path.as_bytes().get(av.len()) == Some(&b'/'));
                            if !path_match {
                                path_ok = false;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        let expired = max_age_expired.unwrap_or(expires_expired);
        if !domain_ok || !path_ok || (secure && !is_https) {
            continue;
        }
        if expired {
            pairs.retain(|(k, _)| *k != name);
        } else if let Some(slot) = pairs.iter_mut().find(|(k, _)| *k == name) {
            slot.1 = val;
        } else {
            pairs.push((name, val));
        }
    }

    if pairs.is_empty() {
        None
    } else {
        let cap = pairs.iter().map(|(k, v)| k.len() + v.len() + 3).sum::<usize>().saturating_sub(2);
        let mut out = String::with_capacity(cap);
        for (i, (k, v)) in pairs.iter().enumerate() {
            if i > 0 {
                out.push_str("; ");
            }
            out.push_str(k);
            out.push('=');
            out.push_str(v);
        }
        Some(out)
    }
}

pub struct HttpFetcher {
    pub timeout: Duration,
    pub max_body_bytes: usize,
    pub max_redirects: usize,
    pub egress_check: Option<EgressCheckFn>,
}

impl Default for HttpFetcher {
    fn default() -> Self {
        Self {
            timeout: Duration::from_millis(8000),
            max_body_bytes: 4 * 1024 * 1024,
            max_redirects: 10,
            egress_check: None,
        }
    }
}

impl HttpFetcher {
    fn check_egress(&self, addr: &SocketAddr) -> bool {
        if let Some(cb) = &self.egress_check {
            let ip_str = addr.ip().to_string();
            cb(&ip_str)
        } else {
            is_public_unicast_ip(addr.ip())
        }
    }

    fn resolve_allowed_addrs(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, FetchError> {
        let hb = host.as_bytes();
        if !hb.is_empty() && (hb[hb.len() - 1].is_ascii_digit() || hb.contains(&b':')) {
            if let Ok(ip) = host.parse::<IpAddr>() {
                let addr = SocketAddr::new(ip, port);
                if !self.check_egress(&addr) {
                    return Err(FetchError::EgressBlocked(host_err(
                        "",
                        host,
                        " is a blocked address",
                    )));
                }
                return Ok(vec![addr]);
            }
        }

        let host_lower = if host.bytes().any(|b| b.is_ascii_uppercase()) {
            host.to_ascii_lowercase()
        } else {
            host.to_owned()
        };
        let key = (host_lower, port);
        let now = Instant::now();

        {
            let mut cache = dns_cache().lock().unwrap_or_else(|e| e.into_inner());
            if let Some((expires_at, cached)) = cache.get(&key) {
                if now < *expires_at {
                    let allowed: Vec<SocketAddr> = cached
                        .iter()
                        .copied()
                        .filter(|addr| self.check_egress(addr))
                        .collect();
                    if !allowed.is_empty() {
                        return Ok(allowed);
                    }
                } else {
                    cache.remove(&key);
                }
            }
        }

        let addrs: Vec<SocketAddr> = (host, port)
            .to_socket_addrs()
            .map_err(|e| {
                use std::fmt::Write as _;
                let mut msg = String::with_capacity(6 + host.len() + 48);
                msg.push_str("dns ");
                msg.push_str(host);
                msg.push_str(": ");
                let _ = write!(msg, "{e}");
                FetchError::ConnectFailed(msg)
            })?
            .collect();
        if addrs.is_empty() {
            return Err(FetchError::ConnectFailed(host_err("no addresses for ", host, "")));
        }

        let mut allowed_addrs: Vec<SocketAddr> = addrs
            .into_iter()
            .filter(|addr| self.check_egress(addr))
            .collect();
        if allowed_addrs.is_empty() {
            return Err(FetchError::EgressBlocked(host_err(
                "",
                host,
                " resolved only to blocked addresses",
            )));
        }
        // Prefer IPv4 addresses first so broken/blackholed IPv6 on dual-stack hosts
        // does not stall or fail primary fetches before trying IPv4.
        allowed_addrs.sort_by_key(|addr| if addr.is_ipv4() { 0u8 } else { 1u8 });

        {
            let mut cache = dns_cache().lock().unwrap_or_else(|e| e.into_inner());
            cache.retain(|_, (exp, _)| now < *exp);
            if cache.len() >= DNS_CACHE_MAX_ENTRIES {
                if let Some(evict_key) = cache
                    .iter()
                    .min_by_key(|(_, (exp, _))| *exp)
                    .map(|(k, _)| k.clone())
                {
                    cache.remove(&evict_key);
                }
            }
            cache.insert(key, (now + DNS_CACHE_TTL, allowed_addrs.clone()));
        }

        Ok(allowed_addrs)
    }

    fn dial_conn(
        &self,
        scheme: &str,
        host: &str,
        port: u16,
        deadline: Option<Instant>,
    ) -> Result<(PooledConn, SocketAddr), FetchError> {
        let allowed_addrs = self.resolve_allowed_addrs(host, port)?;
        let mut last_err = None;
        let mut connected = None;
        for target in &allowed_addrs {
            let rem = remaining_timeout(self.timeout, deadline)?;
            let per_addr_timeout = if allowed_addrs.len() > 1 {
                rem.min((self.timeout / 2).max(Duration::from_millis(2500)))
            } else {
                rem
            };
            match TcpStream::connect_timeout(target, per_addr_timeout) {
                Ok(tcp) => {
                    connected = Some((tcp, *target));
                    break;
                }
                Err(e) => {
                    use std::fmt::Write as _;
                    let mut msg = String::with_capacity(64);
                    let _ = write!(msg, "{target}: {e}");
                    last_err = Some(msg);
                }
            }
        }
        let (tcp, peer_addr) = connected.ok_or_else(|| {
            FetchError::ConnectFailed(
                last_err.unwrap_or_else(|| host_err("connect ", host, " failed")),
            )
        })?;
        let io_timeout = remaining_timeout(self.timeout, deadline)?;
        let _ = tcp.set_read_timeout(Some(io_timeout));
        let _ = tcp.set_write_timeout(Some(io_timeout));
        let _ = tcp.set_nodelay(true);

        if scheme == "https" {
            let server_name = ServerName::try_from(host.to_owned())
                .map_err(|_| FetchError::InvalidUrl(host_err("invalid TLS SNI ", host, "")))?;
            let conn = ClientConnection::new(shared_tls_config(), server_name)
                .map_err(|e| FetchError::ConnectFailed(proto_err("tls init", &e)))?;
            Ok((PooledConn::Tls(Box::new(StreamOwned::new(conn, tcp))), peer_addr))
        } else {
            Ok((PooledConn::Plain(tcp), peer_addr))
        }
    }

    fn fetch_once_inner(
        &self,
        url: &Url,
        req: &FetchRequest,
        allow_raw_br: bool,
    ) -> Result<FetchResponse, FetchError> {
        let scheme = url.scheme();
        if scheme != "http" && scheme != "https" {
            let mut msg = String::with_capacity(19 + scheme.len());
            msg.push_str("unsupported scheme ");
            msg.push_str(scheme);
            return Err(FetchError::InvalidUrl(msg));
        }
        let host = url
            .host_str()
            .ok_or_else(|| FetchError::InvalidUrl("missing host".into()))?;
        let port = url
            .port_or_known_default()
            .ok_or_else(|| FetchError::InvalidUrl("missing port".into()))?;

        let pool_host = if host.bytes().any(|b| b.is_ascii_uppercase()) {
            host.to_ascii_lowercase()
        } else {
            host.to_owned()
        };
        let pool_key = (scheme.to_owned(), pool_host, port);
        let method = if req.method.is_empty() {
            "GET"
        } else {
            req.method.as_str()
        };
        let can_retry_stale =
            method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD");
        let wire_req = build_http1_request(url, req);

        for attempt in 0..2 {
            let pooled = if attempt == 0 {
                pool_take(&pool_key, |addr| self.check_egress(addr))
            } else {
                None
            };
            let reused = pooled.is_some();
            let (mut conn, peer_addr) = match pooled {
                Some(pair) => {
                    let io_timeout = remaining_timeout(self.timeout, req.deadline)?;
                    pair.0.set_timeouts(io_timeout);
                    pair
                }
                None => self.dial_conn(scheme, host, port, req.deadline)?,
            };

            let write_res = conn.write_all(&wire_req).and_then(|_| conn.flush());
            if let Err(e) = write_res {
                let err = FetchError::ConnectFailed(proto_err("write", &e));
                if reused && can_retry_stale && attempt == 0 && is_stale_conn_error(&err) {
                    continue;
                }
                return Err(err);
            }

            let io_timeout = remaining_timeout(self.timeout, req.deadline)?;
            conn.set_timeouts(io_timeout);

            match read_http1_response_inner(
                conn,
                url.as_str(),
                method,
                self.max_body_bytes,
                allow_raw_br,
            ) {
                Ok((resp, keep_conn)) => {
                    if let Some(c) = keep_conn {
                        pool_put(pool_key, c, peer_addr);
                    }
                    return Ok(resp);
                }
                Err(err) => {
                    if reused && can_retry_stale && attempt == 0 && is_stale_conn_error(&err) {
                        continue;
                    }
                    return Err(err);
                }
            }
        }

        Err(FetchError::ConnectFailed(host_err("connect ", host, " failed")))
    }

    fn fetch_with_mode(
        &self,
        req: &FetchRequest,
        allow_raw_br: bool,
    ) -> Result<FetchResponse, FetchError> {
        let mut current_url =
            Url::parse(&req.url).map_err(|e| FetchError::InvalidUrl(e.to_string()))?;
        let mut current_req = req.clone();
        let is_primary_nav = current_req.headers.iter().any(|(k, v)| {
            k.eq_ignore_ascii_case("sec-fetch-dest") && v.eq_ignore_ascii_case("document")
        });
        let mut redirect_cookies: Vec<(url::Origin, String)> = Vec::new();

        for _ in 0..=self.max_redirects {
            let mut resp = self.fetch_once_inner(&current_url, &current_req, allow_raw_br)?;
            if matches!(resp.status, 301 | 302 | 303 | 307 | 308) {
                if let Some((_, loc)) = resp
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("location"))
                {
                    let hop_origin = current_url.origin();
                    let next_url = current_url
                        .join(loc.trim())
                        .map_err(|e| FetchError::InvalidUrl(e.to_string()))?;
                    let same_origin = next_url.origin() == hop_origin;

                    // On primary navigation cross-origin redirects, return the 3xx directly
                    // so the SW/browser fetches the destination origin with its real cookies.
                    if is_primary_nav && !same_origin {
                        if !redirect_cookies.is_empty() {
                            let mut carried: Vec<(String, String)> = redirect_cookies
                                .into_iter()
                                .filter(|(origin, _)| *origin == hop_origin)
                                .map(|(_, v)| ("Set-Cookie".to_owned(), v))
                                .collect();
                            if !carried.is_empty() {
                                carried.extend(resp.headers);
                                resp.headers = carried;
                            }
                        }
                        return Ok(resp);
                    }

                    let hop_set_cookies: Vec<String> = resp
                        .headers
                        .iter()
                        .filter(|(k, _)| k.eq_ignore_ascii_case("set-cookie"))
                        .map(|(_, v)| v.clone())
                        .collect();
                    for v in &hop_set_cookies {
                        redirect_cookies.push((hop_origin.clone(), v.clone()));
                    }

                    if !same_origin {
                        // Never leak Cookie or Authorization across a cross-origin redirect.
                        current_req.headers.retain(|(k, _)| {
                            !k.eq_ignore_ascii_case("cookie")
                                && !k.eq_ignore_ascii_case("authorization")
                        });
                    } else if !hop_set_cookies.is_empty() {
                        let existing_cookie = current_req
                            .headers
                            .iter()
                            .find(|(k, _)| k.eq_ignore_ascii_case("cookie"))
                            .map(|(_, v)| v.clone());
                        current_req
                            .headers
                            .retain(|(k, _)| !k.eq_ignore_ascii_case("cookie"));
                        if let Some(merged) = merge_set_cookies_into_cookie_header(
                            existing_cookie.as_deref(),
                            &hop_set_cookies,
                            &next_url,
                        ) {
                            current_req.headers.push(("Cookie".into(), merged));
                        }
                    }

                    // Recompute Sec-Fetch-Site for the redirect hop.
                    let next_site = crate::bundler::compute_sec_fetch_site(
                        Some(current_url.as_str()),
                        next_url.as_str(),
                    );
                    let mut updated_site = false;
                    for (k, v) in &mut current_req.headers {
                        if k.eq_ignore_ascii_case("sec-fetch-site") {
                            *v = next_site.to_owned();
                            updated_site = true;
                        }
                    }
                    if !updated_site {
                        current_req
                            .headers
                            .push(("Sec-Fetch-Site".into(), next_site.to_owned()));
                    }

                    if resp.status == 303
                        || ((resp.status == 301 || resp.status == 302)
                            && current_req.method.eq_ignore_ascii_case("POST"))
                    {
                        current_req.method = "GET".into();
                        current_req.body.clear();
                        current_req.headers.retain(|(k, _)| {
                            !k.eq_ignore_ascii_case("content-length")
                                && !k.eq_ignore_ascii_case("content-type")
                        });
                    }
                    current_req.url = next_url.as_str().to_owned();
                    current_url = next_url;
                    continue;
                }
            }
            if !redirect_cookies.is_empty() {
                let final_origin = current_url.origin();
                let mut carried: Vec<(String, String)> = redirect_cookies
                    .into_iter()
                    .filter(|(origin, _)| *origin == final_origin)
                    .map(|(_, v)| ("Set-Cookie".to_owned(), v))
                    .collect();
                if !carried.is_empty() {
                    carried.extend(resp.headers);
                    resp.headers = carried;
                }
            }
            return Ok(resp);
        }

        Err(FetchError::TooManyRedirects)
    }
}

impl Fetcher for HttpFetcher {
    fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
        self.fetch_with_mode(req, false)
    }

    fn fetch_with_passthrough(
        &self,
        req: &FetchRequest,
        allow_raw_br: bool,
    ) -> Result<FetchResponse, FetchError> {
        self.fetch_with_mode(req, allow_raw_br)
    }
}

#[inline]
fn push_no_crlf(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    if !bytes.iter().any(|&b| b == b'\r' || b == b'\n') {
        out.extend_from_slice(bytes);
        return;
    }
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\r' || b == b'\n' {
            if start < i {
                out.extend_from_slice(&bytes[start..i]);
            }
            start = i + 1;
        }
    }
    if start < bytes.len() {
        out.extend_from_slice(&bytes[start..]);
    }
}

pub(crate) fn build_http1_request(url: &Url, req: &FetchRequest) -> Vec<u8> {
    let hdr_bytes: usize = req.headers.iter().map(|(k, v)| k.len() + v.len() + 4).sum();
    let mut out = Vec::with_capacity(192 + hdr_bytes + req.body.len());
    let method = if req.method.is_empty() {
        "GET"
    } else {
        req.method.as_str()
    };
    out.extend_from_slice(method.as_bytes());
    out.push(b' ');
    let path = url.path();
    if path.is_empty() {
        out.push(b'/');
    } else {
        out.extend_from_slice(path.as_bytes());
    }
    if let Some(q) = url.query() {
        out.push(b'?');
        out.extend_from_slice(q.as_bytes());
    }
    out.extend_from_slice(b" HTTP/1.1\r\nHost: ");
    out.extend_from_slice(url.host_str().unwrap_or("").as_bytes());
    if let Some(p) = url.port() {
        out.push(b':');
        let mut buf = [0u8; 5];
        let mut i = buf.len();
        let mut v = p;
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
        out.extend_from_slice(&buf[i..]);
    }
    out.extend_from_slice(b"\r\nConnection: keep-alive\r\n");

    let mut has_ua = false;
    let mut has_content_len = false;
    for (k, v) in &req.headers {
        // Always control hop-by-hop headers and Accept-Encoding so upstream sends only
        // encodings we can decode or pass through (br, gzip, deflate, identity).
        match k.len() {
            4 if k.eq_ignore_ascii_case("host") => continue,
            10 if k.eq_ignore_ascii_case("connection") => continue,
            17 if k.eq_ignore_ascii_case("transfer-encoding") => continue,
            15 if k.eq_ignore_ascii_case("accept-encoding") => continue,
            10 if k.eq_ignore_ascii_case("user-agent") => has_ua = true,
            14 if k.eq_ignore_ascii_case("content-length") => has_content_len = true,
            _ => {}
        }
        // Strip CR/LF to prevent header injection.
        push_no_crlf(&mut out, k);
        out.extend_from_slice(b": ");
        push_no_crlf(&mut out, v);
        out.extend_from_slice(b"\r\n");
    }
    if !has_ua {
        out.extend_from_slice(
            b"User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36\r\n",
        );
    }
    out.extend_from_slice(b"Accept-Encoding: br, gzip, deflate, identity\r\n");
    if !req.body.is_empty() && !has_content_len {
        out.extend_from_slice(b"Content-Length: ");
        let mut buf = [0u8; 20];
        let mut i = buf.len();
        let mut v = req.body.len();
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
        out.extend_from_slice(&buf[i..]);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(&req.body);
    out
}

/// Read a single `\n`-terminated line up to `max_bytes` into `buf` without UTF-8 decoding.
/// Returns `Ok(false)` on clean EOF with no bytes read.
fn read_line_bytes_capped<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<bool, FetchError> {
    buf.clear();
    loop {
        let available = reader
            .fill_buf()
            .map_err(|e| FetchError::ProtocolError(proto_err("read line", &e)))?;
        if available.is_empty() {
            return Ok(!buf.is_empty());
        }
        let nl_pos = available.iter().position(|&b| b == b'\n');
        let take = match nl_pos {
            Some(pos) => pos + 1,
            None => available.len(),
        };
        if buf.len().saturating_add(take) > max_bytes {
            return Err(FetchError::ProtocolError("header line exceeds limit".into()));
        }
        buf.extend_from_slice(&available[..take]);
        reader.consume(take);
        if nl_pos.is_some() {
            return Ok(true);
        }
    }
}

#[inline]
fn trim_crlf(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut e = bytes.len();
    while e > 0 && (bytes[e - 1] == b'\n' || bytes[e - 1] == b'\r') {
        e -= 1;
    }
    &line[..e]
}

/// Read a single `\n`-terminated line up to `max_bytes`, tolerating non-UTF-8 (ISO-8859-1 / obs-text) bytes.
fn read_line_lossy_capped<R: BufRead>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<Option<String>, FetchError> {
    if !read_line_bytes_capped(reader, buf, max_bytes)? {
        return Ok(None);
    }
    Ok(Some(match std::str::from_utf8(buf) {
        Ok(s) => s.to_owned(),
        Err(_) => String::from_utf8_lossy(buf).into_owned(),
    }))
}

#[cfg(test)]
pub(crate) fn read_http1_response<R: Read>(
    stream: R,
    final_url: &str,
    method: &str,
    max_body_bytes: usize,
) -> Result<FetchResponse, FetchError> {
    let (resp, _) = read_http1_response_inner(stream, final_url, method, max_body_bytes, false)?;
    Ok(resp)
}

fn read_http1_response_inner<R: Read>(
    stream: R,
    final_url: &str,
    method: &str,
    max_body_bytes: usize,
    allow_raw_br: bool,
) -> Result<(FetchResponse, Option<R>), FetchError> {
    let mut reader = BufReader::new(stream);
    let mut line_buf = Vec::with_capacity(256);

    let (
        http_is_11,
        status,
        mut headers,
        content_type,
        content_length,
        is_chunked,
        content_encoding,
        conn_close,
        conn_keep_alive,
    ) = loop {
        let status_line = loop {
            let Some(line) = read_line_lossy_capped(&mut reader, &mut line_buf, MAX_HEADER_LINE_BYTES)?
            else {
                return Err(FetchError::ProtocolError("empty response".into()));
            };
            let trimmed = trim_crlf(&line);
            if !trimmed.is_empty() {
                break line;
            }
        };
        let sb = status_line.as_bytes();
        let (http_is_11, fast_status) = if sb.len() >= 12
            && (sb[0] | 32) == b'h'
            && (sb[1] | 32) == b't'
            && (sb[2] | 32) == b't'
            && (sb[3] | 32) == b'p'
            && sb[4] == b'/'
            && sb[5] == b'1'
            && sb[6] == b'.'
            && (sb[7] == b'1' || sb[7] == b'0')
            && sb[8] == b' '
            && (sb.len() == 12 || sb[12].is_ascii_whitespace())
        {
            let c0 = sb[9].wrapping_sub(b'0');
            let c1 = sb[10].wrapping_sub(b'0');
            let c2 = sb[11].wrapping_sub(b'0');
            if c0 < 10 && c1 < 10 && c2 < 10 {
                (sb[7] == b'1', Some((c0 as u16) * 100 + (c1 as u16) * 10 + (c2 as u16)))
            } else {
                (sb[7] == b'1', None)
            }
        } else {
            (false, None)
        };
        let (http_is_11, status): (bool, u16) = if let Some(code) = fast_status {
            (http_is_11, code)
        } else {
            let mut status_parts = status_line.split_ascii_whitespace();
            let http_ver = status_parts.next().unwrap_or("");
            let is_11 = http_ver.eq_ignore_ascii_case("HTTP/1.1");
            let code: u16 = status_parts
                .next()
                .and_then(|s| {
                    let sb = s.as_bytes();
                    if sb.len() == 3 {
                        let c0 = sb[0].wrapping_sub(b'0');
                        let c1 = sb[1].wrapping_sub(b'0');
                        let c2 = sb[2].wrapping_sub(b'0');
                        if c0 < 10 && c1 < 10 && c2 < 10 {
                            return Some((c0 as u16) * 100 + (c1 as u16) * 10 + (c2 as u16));
                        }
                    }
                    s.parse().ok()
                })
                .ok_or_else(|| {
                    let mut msg = String::with_capacity(17 + status_line.len());
                    msg.push_str("bad status line: ");
                    msg.push_str(&status_line);
                    FetchError::ProtocolError(msg)
                })?;
            (is_11, code)
        };

        let mut headers = Vec::with_capacity(16);
        let mut content_type = String::new();
        let mut content_length: Option<usize> = None;
        let mut is_chunked = false;
        let mut content_encoding = String::new();
        let mut conn_close = false;
        let mut conn_keep_alive = false;

        loop {
            let Some(line) = read_line_lossy_capped(&mut reader, &mut line_buf, MAX_HEADER_LINE_BYTES)?
            else {
                break;
            };
            let trimmed = trim_crlf(&line);
            if trimmed.is_empty() {
                break;
            }
            if headers.len() >= MAX_RESPONSE_HEADERS {
                return Err(FetchError::ProtocolError("too many response headers".into()));
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let k = k.trim().to_owned();
                let v = v.trim().to_owned();
                match k.len() {
                    12 if k.eq_ignore_ascii_case("content-type") => {
                        content_type = v.clone();
                    }
                    14 if k.eq_ignore_ascii_case("content-length") => {
                        let vb = v.as_bytes();
                        if !vb.is_empty() {
                            let mut cl = 0usize;
                            let mut ok = true;
                            for &ch in vb {
                                let d = ch.wrapping_sub(b'0');
                                if d > 9 {
                                    ok = false;
                                    break;
                                }
                                match cl.checked_mul(10).and_then(|x| x.checked_add(d as usize)) {
                                    Some(next) => cl = next,
                                    None => {
                                        ok = false;
                                        break;
                                    }
                                }
                            }
                            if ok {
                                content_length = Some(cl);
                            }
                        }
                    }
                    17 if k.eq_ignore_ascii_case("transfer-encoding") => {
                        let vb = v.as_bytes();
                        if (vb.len() == 7 && vb.eq_ignore_ascii_case(b"chunked"))
                            || (vb.len() > 7
                                && (0..=vb.len() - 7).any(|i| {
                                    (vb[i] | 32) == b'c'
                                        && vb[i..i + 7].eq_ignore_ascii_case(b"chunked")
                                }))
                        {
                            is_chunked = true;
                        }
                    }
                    16 if k.eq_ignore_ascii_case("content-encoding") => {
                        if !v.is_empty() {
                            if !content_encoding.is_empty() {
                                content_encoding.push_str(", ");
                            }
                            let start = content_encoding.len();
                            content_encoding.push_str(v);
                            if v.bytes().any(|b| b.is_ascii_uppercase()) {
                                content_encoding[start..].make_ascii_lowercase();
                            }
                        }
                    }
                    10 if k.eq_ignore_ascii_case("connection") => {
                        let vb = v.as_bytes();
                        if vb.len() == 10 && vb.eq_ignore_ascii_case(b"keep-alive") {
                            conn_keep_alive = true;
                        } else if vb.len() == 5 && vb.eq_ignore_ascii_case(b"close") {
                            conn_close = true;
                        } else {
                            for i in 0..vb.len() {
                                let rem = &vb[i..];
                                match vb[i] | 32 {
                                    b'c' if rem.len() >= 5
                                        && rem[..5].eq_ignore_ascii_case(b"close") =>
                                    {
                                        conn_close = true;
                                    }
                                    b'k' if rem.len() >= 10
                                        && rem[..10].eq_ignore_ascii_case(b"keep-alive") =>
                                    {
                                        conn_keep_alive = true;
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    _ => {}
                }
                headers.push((k, v));
            }
        }

        // Skip 1xx informational responses (e.g. 100 Continue, 103 Early Hints)
        // and read the actual final response headers.
        if (100..200).contains(&status) && status != 101 {
            continue;
        }
        break (
            http_is_11,
            status,
            headers,
            content_type,
            content_length,
            is_chunked,
            content_encoding,
            conn_close,
            conn_keep_alive,
        );
    };

    let no_body = method.eq_ignore_ascii_case("HEAD")
        || status == 204
        || status == 304
        || (100..200).contains(&status);

    let (raw_body, body_framed_cleanly) = if no_body {
        (Vec::new(), true)
    } else if is_chunked {
        read_chunked_body(&mut reader, max_body_bytes)?
    } else if let Some(cl) = content_length {
        if cl > max_body_bytes {
            return Err(FetchError::BodyTooLarge);
        }
        let body = read_exact_incremental(&mut reader, cl)?;
        (body, true)
    } else {
        (read_eof_body(&mut reader, max_body_bytes)?, false)
    };

    let has_redirect_loc = matches!(status, 301 | 302 | 303 | 307 | 308)
        && headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("location"));

    let pass_through_br =
        allow_raw_br && !raw_body.is_empty() && content_encoding.trim() == "br";
    let body = if pass_through_br {
        raw_body
    } else {
        // Strip Content-Encoding when we decompress below (bundler also cleans it).
        match decompress_body(raw_body, &content_encoding, max_body_bytes) {
            Ok(b) => b,
            Err(_) if has_redirect_loc => Vec::new(),
            Err(e) => return Err(e),
        }
    };
    if !pass_through_br && !content_encoding.is_empty() {
        headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-encoding"));
    }

    let can_keep_alive = status != 101
        && body_framed_cleanly
        && !conn_close
        && (http_is_11 || conn_keep_alive)
        && reader.buffer().is_empty();
    let keep_conn = if can_keep_alive {
        Some(reader.into_inner())
    } else {
        None
    };

    Ok((
        FetchResponse {
            status,
            final_url: final_url.to_owned(),
            content_type,
            headers,
            body,
        },
        keep_conn,
    ))
}

/// Grow body buffer incrementally directly into `out` so an untrusted `Content-Length`
/// never triggers a huge upfront allocation before bytes actually arrive.
fn read_exact_incremental_into<R: Read>(
    reader: &mut R,
    out: &mut Vec<u8>,
    len: usize,
) -> Result<(), FetchError> {
    if len == 0 {
        return Ok(());
    }
    let start_len = out.len();
    let target_len = start_len.saturating_add(len);
    out.reserve(len.min(64 * 1024));
    let mut written = start_len;
    while written < target_len {
        let want = (target_len - written).min(16 * 1024);
        out.resize(written + want, 0);
        match reader.read(&mut out[written..written + want]) {
            Ok(0) => {
                out.truncate(written);
                return Err(FetchError::ProtocolError("read body: unexpected eof".into()));
            }
            Ok(n) => {
                written += n;
                out.truncate(written);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                out.truncate(written);
                continue;
            }
            Err(e) => {
                out.truncate(written);
                return Err(FetchError::ProtocolError(proto_err("read body", &e)));
            }
        }
    }
    Ok(())
}

/// Grow body buffer incrementally so an untrusted `Content-Length` never triggers a huge
/// upfront allocation before bytes actually arrive.
fn read_exact_incremental<R: Read>(reader: &mut R, len: usize) -> Result<Vec<u8>, FetchError> {
    if len == 0 {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(len.min(64 * 1024));
    read_exact_incremental_into(reader, &mut out, len)?;
    Ok(out)
}

fn parse_hex_chunk_len(raw: &[u8]) -> Result<Option<usize>, FetchError> {
    let mut s = 0usize;
    let mut e = raw.len();
    while s < e && raw[s].is_ascii_whitespace() {
        s += 1;
    }
    while e > s && raw[e - 1].is_ascii_whitespace() {
        e -= 1;
    }
    if s == e {
        return Ok(None);
    }
    let line = &raw[s..e];
    let hex_end = line.iter().position(|&b| b == b';').unwrap_or(line.len());
    let mut he = hex_end;
    while he > 0 && line[he - 1].is_ascii_whitespace() {
        he -= 1;
    }
    let hex = &line[..he];
    let bad = || {
        let hs = String::from_utf8_lossy(hex);
        let mut msg = String::with_capacity(15 + hs.len());
        msg.push_str("bad chunk len: ");
        msg.push_str(&hs);
        FetchError::ProtocolError(msg)
    };
    if hex.is_empty() {
        return Err(bad());
    }
    let mut val = 0usize;
    for &b in hex {
        let digit = match b {
            b'0'..=b'9' => (b - b'0') as usize,
            b'a'..=b'f' => (b - b'a' + 10) as usize,
            b'A'..=b'F' => (b - b'A' + 10) as usize,
            _ => return Err(bad()),
        };
        val = val
            .checked_mul(16)
            .and_then(|v| v.checked_add(digit))
            .ok_or_else(bad)?;
    }
    Ok(Some(val))
}

/// Read an EOF-delimited HTTP/1.0 or Connection: close body, tolerating TLS peers that
/// close TCP without sending a TLS `close_notify` alert (`UnexpectedEof`).
fn read_eof_body<R: Read>(reader: &mut R, max_body_bytes: usize) -> Result<Vec<u8>, FetchError> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len().saturating_add(n) > max_body_bytes {
                    return Err(FetchError::BodyTooLarge);
                }
                out.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(FetchError::ProtocolError(proto_err("read eof body", &e))),
        }
    }
    Ok(out)
}

fn read_chunked_body<R: BufRead>(
    reader: &mut R,
    max_body_bytes: usize,
) -> Result<(Vec<u8>, bool), FetchError> {
    let mut out = Vec::new();
    let mut line_buf = Vec::with_capacity(64);
    let mut clean_end = false;
    loop {
        if !read_line_bytes_capped(reader, &mut line_buf, MAX_HEADER_LINE_BYTES)? {
            return Err(FetchError::ProtocolError(
                "chunked body truncated: unexpected eof before terminating chunk".into(),
            ));
        }
        let Some(chunk_len) = parse_hex_chunk_len(&line_buf)? else {
            continue;
        };
        if chunk_len == 0 {
            // Drain optional trailer headers and final CRLF so keep-alive connections stay aligned.
            for _ in 0..=MAX_TRAILER_LINES {
                match read_line_bytes_capped(reader, &mut line_buf, MAX_HEADER_LINE_BYTES) {
                    Ok(true) => {
                        let mut end = line_buf.len();
                        while end > 0 && (line_buf[end - 1] == b'\r' || line_buf[end - 1] == b'\n')
                        {
                            end -= 1;
                        }
                        if end == 0 {
                            clean_end = true;
                            break;
                        }
                    }
                    Ok(false) | Err(_) => {
                        break;
                    }
                }
            }
            break;
        }
        if out.len().saturating_add(chunk_len) > max_body_bytes {
            return Err(FetchError::BodyTooLarge);
        }
        read_exact_incremental_into(reader, &mut out, chunk_len)?;
        // Consume the trailing CRLF (or bare LF) after the chunk payload.
        if !read_line_bytes_capped(reader, &mut line_buf, 64)? {
            return Err(FetchError::ProtocolError(
                "chunked body truncated: unexpected eof after chunk payload".into(),
            ));
        }
    }
    Ok((out, clean_end))
}

fn decompress_single_layer(
    raw: Vec<u8>,
    layer: &str,
    max_body_bytes: usize,
) -> Result<Vec<u8>, FetchError> {
    if layer == "br" {
        let mut dec =
            brotli::Decompressor::new(&raw[..], 32 * 1024).take((max_body_bytes + 1) as u64);
        let mut out = Vec::new();
        dec.read_to_end(&mut out)
            .map_err(|e| FetchError::ProtocolError(proto_err("brotli decode", &e)))?;
        if out.len() > max_body_bytes {
            return Err(FetchError::BodyTooLarge);
        }
        Ok(out)
    } else if layer == "gzip" || layer == "x-gzip" {
        let mut dec = MultiGzDecoder::new(&raw[..]).take((max_body_bytes + 1) as u64);
        let mut out = Vec::new();
        dec.read_to_end(&mut out)
            .map_err(|e| FetchError::ProtocolError(proto_err("gzip decode", &e)))?;
        if out.len() > max_body_bytes {
            return Err(FetchError::BodyTooLarge);
        }
        Ok(out)
    } else if layer == "deflate" {
        // RFC 9110 §8.4.2 specifies zlib-wrapped deflate; fall back to raw RFC 1951 deflate
        // for legacy servers that omit the zlib header.
        let mut zlib_out = Vec::new();
        let zlib_res = ZlibDecoder::new(&raw[..])
            .take((max_body_bytes + 1) as u64)
            .read_to_end(&mut zlib_out);
        match zlib_res {
            Ok(_) => {
                if zlib_out.len() > max_body_bytes {
                    return Err(FetchError::BodyTooLarge);
                }
                Ok(zlib_out)
            }
            Err(_) => {
                let mut dec = DeflateDecoder::new(&raw[..]).take((max_body_bytes + 1) as u64);
                let mut out = Vec::new();
                dec.read_to_end(&mut out)
                    .map_err(|e| FetchError::ProtocolError(format!("deflate decode: {e}")))?;
                if out.len() > max_body_bytes {
                    return Err(FetchError::BodyTooLarge);
                }
                Ok(out)
            }
        }
    } else {
        Ok(raw)
    }
}

fn decompress_body(
    raw: Vec<u8>,
    encoding: &str,
    max_body_bytes: usize,
) -> Result<Vec<u8>, FetchError> {
    if raw.is_empty() {
        return Ok(raw);
    }
    let layers: Vec<&str> = encoding
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && *s != "identity")
        .collect();
    let mut data = raw;
    for layer in layers.into_iter().rev() {
        data = decompress_single_layer(data, layer, max_body_bytes)?;
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn decodes_brotli_and_passes_through_raw_br_when_requested() {
        let raw_js = b"console.log('brotli hello world!'.repeat(20));";
        let compressed = crate::compress::brotli_compress(raw_js, 5);
        let mut wire = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/javascript\r\nContent-Encoding: br\r\nContent-Length: {}\r\n\r\n",
            compressed.len()
        )
        .into_bytes();
        wire.extend_from_slice(&compressed);

        let (decoded, _) =
            read_http1_response_inner(io::Cursor::new(&wire), "https://example.com/a.js", "GET", 1024 * 1024, false)
                .unwrap();
        assert_eq!(decoded.body, raw_js);
        assert!(!decoded
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("content-encoding")));

        let (passthrough, _) =
            read_http1_response_inner(io::Cursor::new(&wire), "https://example.com/a.js", "GET", 1024 * 1024, true)
                .unwrap();
        assert_eq!(passthrough.body, compressed);
        assert!(passthrough
            .headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("content-encoding") && v.eq_ignore_ascii_case("br")));
    }

    #[test]
    fn keep_alive_pool_reuses_connection_and_drains_chunked_trailers() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let _ = sock.set_read_timeout(Some(Duration::from_secs(2)));
            let mut reader = BufReader::new(sock.try_clone().unwrap());
            for idx in 0..2 {
                let mut line = String::new();
                loop {
                    line.clear();
                    let n = reader.read_line(&mut line).unwrap();
                    if n == 0 || line == "\r\n" || line == "\n" {
                        break;
                    }
                }
                let body = if idx == 0 { "first" } else { "second" };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n{:x}\r\n{body}\r\n0\r\nX-Trailer: ok\r\n\r\n",
                    body.len()
                );
                sock.write_all(resp.as_bytes()).unwrap();
                sock.flush().unwrap();
            }
        });

        let fetcher = HttpFetcher {
            timeout: Duration::from_secs(2),
            max_body_bytes: 1024 * 1024,
            max_redirects: 3,
            egress_check: Some(Arc::new(|_| true)),
        };
        let url = format!("http://127.0.0.1:{}/item", addr.port());
        let r1 = fetcher
            .fetch(&FetchRequest {
                url: url.clone(),
                method: "GET".into(),
                headers: vec![],
                body: vec![],
                deadline: None,
            })
            .unwrap();
        assert_eq!(r1.body, b"first");
        let r2 = fetcher
            .fetch(&FetchRequest {
                url,
                method: "GET".into(),
                headers: vec![],
                body: vec![],
                deadline: None,
            })
            .unwrap();
        assert_eq!(r2.body, b"second");
        server.join().unwrap();
    }

    #[test]
    fn primary_nav_stops_on_cross_origin_redirect_and_merges_same_origin_cookies() {
        let target_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_url = format!("http://127.0.0.1:{}/dest", target_addr.port());

        let origin_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin_listener.local_addr().unwrap();
        let dest_clone = target_url.clone();
        let server = std::thread::spawn(move || {
            // Hop 1: same-origin redirect setting sid=hop1
            let (mut s1, _) = origin_listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = s1.read(&mut buf).unwrap();
            s1.write_all(
                b"HTTP/1.1 302 Found\r\nLocation: /step2\r\nSet-Cookie: sid=hop1; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .unwrap();
            // Hop 2: verify merged Cookie: sid=hop1 and redirect cross-origin to target_addr
            let (mut s2, _) = origin_listener.accept().unwrap();
            let n2 = s2.read(&mut buf).unwrap();
            let req2 = String::from_utf8_lossy(&buf[..n2]);
            assert!(
                req2.contains("Cookie:") && req2.contains("sid=hop1"),
                "same-origin redirect must merge Set-Cookie into next hop: {req2}"
            );
            let resp2 = format!(
                "HTTP/1.1 302 Found\r\nLocation: {dest_clone}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            s2.write_all(resp2.as_bytes()).unwrap();
        });

        let fetcher = HttpFetcher {
            timeout: Duration::from_secs(2),
            max_body_bytes: 1024 * 1024,
            max_redirects: 5,
            egress_check: Some(Arc::new(|_| true)),
        };
        let resp = fetcher
            .fetch(&FetchRequest {
                url: format!("http://127.0.0.1:{}/start", origin_addr.port()),
                method: "GET".into(),
                headers: vec![("Sec-Fetch-Dest".into(), "document".into())],
                body: vec![],
                deadline: None,
            })
            .unwrap();
        assert_eq!(resp.status, 302);
        let loc = resp
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("location"))
            .map(|(_, v)| v.as_str());
        assert_eq!(loc, Some(target_url.as_str()));
        server.join().unwrap();
    }

    #[test]
    fn enforces_header_line_cap_and_header_count_cap() {
        let long_line = format!(
            "HTTP/1.1 200 OK\r\nX-Big: {}\r\n\r\n",
            "a".repeat(MAX_HEADER_LINE_BYTES + 16)
        );
        assert!(read_http1_response(
            io::Cursor::new(long_line.into_bytes()),
            "https://example.com/",
            "GET",
            1024
        )
        .is_err());

        let mut many_hdrs = String::from("HTTP/1.1 200 OK\r\n");
        for i in 0..=MAX_RESPONSE_HEADERS {
            many_hdrs.push_str(&format!("X-H{i}: v\r\n"));
        }
        many_hdrs.push_str("\r\n");
        assert!(read_http1_response(
            io::Cursor::new(many_hdrs.into_bytes()),
            "https://example.com/",
            "GET",
            1024
        )
        .is_err());
    }

    #[test]
    fn chunked_decoder_rejects_truncation_and_marks_excess_trailers_unclean() {
        // EOF before terminating 0 chunk must error instead of returning a truncated 200 OK.
        let truncated = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n";
        assert!(read_http1_response_inner(
            io::Cursor::new(&truncated[..]),
            "https://example.com/",
            "GET",
            1024,
            false
        )
        .is_err());

        // Excess trailers (> MAX_TRAILER_LINES) without empty terminator line must not keep-alive.
        let mut excess = String::from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n");
        for i in 0..=(MAX_TRAILER_LINES + 2) {
            excess.push_str(&format!("X-T{i}: v\r\n"));
        }
        let (resp, keep_conn) = read_http1_response_inner(
            io::Cursor::new(excess.into_bytes()),
            "https://example.com/",
            "GET",
            1024,
            false,
        )
        .unwrap();
        assert_eq!(resp.body, b"hello");
        assert!(keep_conn.is_none());

        // Clean terminating CRLF allows keep-alive.
        let clean = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\nX-End: ok\r\n\r\n";
        let (resp2, keep_conn2) = read_http1_response_inner(
            io::Cursor::new(&clean[..]),
            "https://example.com/",
            "GET",
            1024,
            false,
        )
        .unwrap();
        assert_eq!(resp2.body, b"hello");
        assert!(keep_conn2.is_some());
    }

    #[test]
    fn decodes_stacked_content_encodings_in_reverse_order() {
        let plain = b"stacked encoding payload ".repeat(16);
        let mut gz_buf = Vec::new();
        {
            let mut enc = flate2::write::GzEncoder::new(&mut gz_buf, flate2::Compression::default());
            enc.write_all(&plain).unwrap();
            enc.finish().unwrap();
        }
        let double_packed = crate::compress::brotli_compress(&gz_buf, 4);
        let mut wire = format!(
            "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Encoding: br\r\nContent-Length: {}\r\n\r\n",
            double_packed.len()
        )
        .into_bytes();
        wire.extend_from_slice(&double_packed);

        let (resp, _) = read_http1_response_inner(
            io::Cursor::new(&wire),
            "https://example.com/data",
            "GET",
            1024 * 1024,
            true,
        )
        .unwrap();
        assert_eq!(resp.body, plain);
        assert!(!resp
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("content-encoding")));
    }

    #[test]
    fn cookie_merge_enforces_path_boundary_and_expires() {
        let target_api2 = Url::parse("https://example.com/api2").unwrap();
        let target_api_sub = Url::parse("https://example.com/api/items").unwrap();
        let sc = vec![
            "p=1; Path=/api".to_owned(),
            "old=bye; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT".to_owned(),
            "keep=ok; Path=/; Expires=Wed, 01 Jan 2099 00:00:00 GMT".to_owned(),
            "override=yes; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=3600".to_owned(),
        ];

        let merged_api2 = merge_set_cookies_into_cookie_header(Some("old=1"), &sc, &target_api2)
            .unwrap_or_default();
        assert!(!merged_api2.contains("p=1"), "Path=/api must not match /api2: {merged_api2}");
        assert!(!merged_api2.contains("old="), "expired cookie must be dropped: {merged_api2}");
        assert!(merged_api2.contains("keep=ok"));
        assert!(merged_api2.contains("override=yes"));

        let merged_sub = merge_set_cookies_into_cookie_header(None, &sc, &target_api_sub)
            .unwrap_or_default();
        assert!(merged_sub.contains("p=1"), "Path=/api must match /api/items: {merged_sub}");
        assert!(merged_sub.contains("keep=ok"));
    }

    #[test]
    fn stale_conn_error_matches_case_insensitive_patterns() {
        assert!(is_stale_conn_error(&FetchError::ProtocolError("TLS CLOSE_NOTIFY".into())));
        assert!(is_stale_conn_error(&FetchError::ProtocolError("Connection Reset by peer".into())));
        assert!(is_stale_conn_error(&FetchError::ProtocolError("Broken Pipe".into())));
        assert!(is_stale_conn_error(&FetchError::ProtocolError("Connection Aborted".into())));
        assert!(is_stale_conn_error(&FetchError::ProtocolError("read body: Unexpected EOF".into())));
        assert!(!is_stale_conn_error(&FetchError::ProtocolError("bad status line".into())));
    }
}