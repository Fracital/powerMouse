//! HTTP/1.1 + HTTPS (rustls) fetcher with mandatory SSRF egress checking before connect,
//! plus a clean `Fetcher` trait for deterministic unit testing.

use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use flate2::read::{DeflateDecoder, MultiGzDecoder, ZlibDecoder};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use url::Url;

#[derive(Debug, Clone)]
pub struct FetchRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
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
        let ip_str = addr.ip().to_string();
        if let Some(cb) = &self.egress_check {
            cb(&ip_str)
        } else {
            is_public_unicast_ip(addr.ip())
        }
    }

    fn fetch_once(&self, url: &Url, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
        let scheme = url.scheme();
        if scheme != "http" && scheme != "https" {
            return Err(FetchError::InvalidUrl(format!("unsupported scheme {scheme}")));
        }
        let host = url
            .host_str()
            .ok_or_else(|| FetchError::InvalidUrl("missing host".into()))?;
        let port = url
            .port_or_known_default()
            .ok_or_else(|| FetchError::InvalidUrl("missing port".into()))?;

        let addrs: Vec<SocketAddr> = (host, port)
            .to_socket_addrs()
            .map_err(|e| FetchError::ConnectFailed(format!("dns {host}: {e}")))?
            .collect();
        if addrs.is_empty() {
            return Err(FetchError::ConnectFailed(format!("no addresses for {host}")));
        }

        let mut allowed_addrs: Vec<SocketAddr> = addrs
            .into_iter()
            .filter(|addr| self.check_egress(addr))
            .collect();
        if allowed_addrs.is_empty() {
            return Err(FetchError::EgressBlocked(format!(
                "{host} resolved only to blocked addresses"
            )));
        }
        // Prefer IPv4 addresses first so broken/blackholed IPv6 on dual-stack hosts
        // does not stall or fail primary fetches before trying IPv4.
        allowed_addrs.sort_by_key(|addr| if addr.is_ipv4() { 0u8 } else { 1u8 });

        let mut last_err = None;
        let mut connected = None;
        let per_addr_timeout = if allowed_addrs.len() > 1 {
            (self.timeout / 2).max(Duration::from_millis(2500))
        } else {
            self.timeout
        };
        for target in &allowed_addrs {
            match TcpStream::connect_timeout(target, per_addr_timeout) {
                Ok(tcp) => {
                    connected = Some(tcp);
                    break;
                }
                Err(e) => {
                    last_err = Some(format!("{target}: {e}"));
                }
            }
        }
        let tcp = connected.ok_or_else(|| {
            FetchError::ConnectFailed(last_err.unwrap_or_else(|| format!("connect {host} failed")))
        })?;
        let _ = tcp.set_read_timeout(Some(self.timeout));
        let _ = tcp.set_write_timeout(Some(self.timeout));
        let _ = tcp.set_nodelay(true);

        let wire_req = build_http1_request(url, req);
        let method = if req.method.is_empty() {
            "GET"
        } else {
            req.method.as_str()
        };

        if scheme == "https" {
            let server_name = ServerName::try_from(host.to_owned())
                .map_err(|_| FetchError::InvalidUrl(format!("invalid TLS SNI {host}")))?;
            let conn = ClientConnection::new(shared_tls_config(), server_name)
                .map_err(|e| FetchError::ConnectFailed(format!("tls init: {e}")))?;
            let mut stream = StreamOwned::new(conn, tcp);
            stream
                .write_all(&wire_req)
                .map_err(|e| FetchError::ConnectFailed(format!("tls write: {e}")))?;
            stream
                .flush()
                .map_err(|e| FetchError::ConnectFailed(format!("tls flush: {e}")))?;
            read_http1_response(stream, url.as_str(), method, self.max_body_bytes)
        } else {
            let mut stream = tcp;
            stream
                .write_all(&wire_req)
                .map_err(|e| FetchError::ConnectFailed(format!("tcp write: {e}")))?;
            stream
                .flush()
                .map_err(|e| FetchError::ConnectFailed(format!("tcp flush: {e}")))?;
            read_http1_response(stream, url.as_str(), method, self.max_body_bytes)
        }
    }
}

impl Fetcher for HttpFetcher {
    fn fetch(&self, req: &FetchRequest) -> Result<FetchResponse, FetchError> {
        let mut current_url =
            Url::parse(&req.url).map_err(|e| FetchError::InvalidUrl(e.to_string()))?;
        let mut current_req = req.clone();
        // Collect Set-Cookie headers across redirects, tagged with each hop's origin
        // so we only carry over cookies belonging to the final origin (never cross-origin).
        let mut redirect_cookies: Vec<(url::Origin, String)> = Vec::new();

        for _ in 0..=self.max_redirects {
            let mut resp = self.fetch_once(&current_url, &current_req)?;
            if matches!(resp.status, 301 | 302 | 303 | 307 | 308) {
                if let Some((_, loc)) = resp
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("location"))
                {
                    let hop_origin = current_url.origin();
                    for (k, v) in &resp.headers {
                        if k.eq_ignore_ascii_case("set-cookie") {
                            redirect_cookies.push((hop_origin.clone(), v.clone()));
                        }
                    }
                    let next_url = current_url
                        .join(loc.trim())
                        .map_err(|e| FetchError::InvalidUrl(e.to_string()))?;
                    // Never leak Cookie or Authorization across a cross-origin redirect.
                    if next_url.origin() != hop_origin {
                        current_req.headers.retain(|(k, _)| {
                            !k.eq_ignore_ascii_case("cookie")
                                && !k.eq_ignore_ascii_case("authorization")
                        });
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

pub(crate) fn build_http1_request(url: &Url, req: &FetchRequest) -> Vec<u8> {
    let mut path = url.path().to_owned();
    if path.is_empty() {
        path.push('/');
    }
    if let Some(q) = url.query() {
        path.push('?');
        path.push_str(q);
    }
    let host_hdr = match url.port() {
        Some(p) => format!("{}:{}", url.host_str().unwrap_or(""), p),
        None => url.host_str().unwrap_or("").to_owned(),
    };

    let mut out = Vec::with_capacity(256 + req.body.len());
    let method = if req.method.is_empty() {
        "GET"
    } else {
        req.method.as_str()
    };
    let _ = write!(out, "{method} {path} HTTP/1.1\r\n");
    let _ = write!(out, "Host: {host_hdr}\r\n");
    let _ = write!(out, "Connection: close\r\n");

    let mut has_ua = false;
    let mut has_content_len = false;
    for (k, v) in &req.headers {
        let lower = k.to_ascii_lowercase();
        // Always control hop-by-hop headers and Accept-Encoding so upstream never sends
        // unsupported encodings (e.g. br/zstd) that we cannot decompress.
        if lower == "host"
            || lower == "connection"
            || lower == "transfer-encoding"
            || lower == "accept-encoding"
        {
            continue;
        }
        if lower == "user-agent" {
            has_ua = true;
        } else if lower == "content-length" {
            has_content_len = true;
        }
        // Strip CR/LF to prevent header injection.
        let clean_k: String = k.chars().filter(|&c| c != '\r' && c != '\n').collect();
        let clean_v: String = v.chars().filter(|&c| c != '\r' && c != '\n').collect();
        let _ = write!(out, "{clean_k}: {clean_v}\r\n");
    }
    if !has_ua {
        let _ = write!(
            out,
            "User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36\r\n"
        );
    }
    let _ = write!(out, "Accept-Encoding: gzip, deflate, identity\r\n");
    if !req.body.is_empty() && !has_content_len {
        let _ = write!(out, "Content-Length: {}\r\n", req.body.len());
    }
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(&req.body);
    out
}

/// Read a single `\n`-terminated line tolerating non-UTF-8 (ISO-8859-1 / obs-text) bytes.
fn read_line_lossy<R: BufRead>(reader: &mut R, buf: &mut Vec<u8>) -> io::Result<Option<String>> {
    buf.clear();
    let n = reader.read_until(b'\n', buf)?;
    if n == 0 {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(buf).into_owned()))
}

pub(crate) fn read_http1_response<R: Read>(
    stream: R,
    final_url: &str,
    method: &str,
    max_body_bytes: usize,
) -> Result<FetchResponse, FetchError> {
    let mut reader = BufReader::new(stream);
    let mut line_buf = Vec::with_capacity(256);

    let (status, headers, content_type, content_length, is_chunked, content_encoding) = loop {
        let status_line = loop {
            let Some(line) = read_line_lossy(&mut reader, &mut line_buf)
                .map_err(|e| FetchError::ProtocolError(format!("read status: {e}")))?
            else {
                return Err(FetchError::ProtocolError("empty response".into()));
            };
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if !trimmed.is_empty() {
                break line;
            }
        };
        let status: u16 = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| FetchError::ProtocolError(format!("bad status line: {status_line}")))?;

        let mut headers = Vec::new();
        let mut content_type = String::new();
        let mut content_length: Option<usize> = None;
        let mut is_chunked = false;
        let mut content_encoding = String::new();

        loop {
            let Some(line) = read_line_lossy(&mut reader, &mut line_buf)
                .map_err(|e| FetchError::ProtocolError(format!("read header: {e}")))?
            else {
                break;
            };
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let k = k.trim().to_owned();
                let v = v.trim().to_owned();
                let lower = k.to_ascii_lowercase();
                if lower == "content-type" {
                    content_type = v.clone();
                } else if lower == "content-length" {
                    if let Ok(cl) = v.trim().parse::<usize>() {
                        content_length = Some(cl);
                    }
                } else if lower == "transfer-encoding"
                    && v.to_ascii_lowercase().contains("chunked")
                {
                    is_chunked = true;
                } else if lower == "content-encoding" {
                    content_encoding = v.to_ascii_lowercase();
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
            status,
            headers,
            content_type,
            content_length,
            is_chunked,
            content_encoding,
        );
    };

    let no_body = method.eq_ignore_ascii_case("HEAD")
        || status == 204
        || status == 304
        || (100..200).contains(&status);

    let raw_body = if no_body {
        Vec::new()
    } else if is_chunked {
        read_chunked_body(&mut reader, max_body_bytes)?
    } else if let Some(cl) = content_length {
        if cl > max_body_bytes {
            return Err(FetchError::BodyTooLarge);
        }
        let mut buf = vec![0u8; cl];
        if cl > 0 {
            reader
                .read_exact(&mut buf)
                .map_err(|e| FetchError::ProtocolError(format!("read body: {e}")))?;
        }
        buf
    } else {
        read_eof_body(&mut reader, max_body_bytes)?
    };

    let has_redirect_loc = matches!(status, 301 | 302 | 303 | 307 | 308)
        && headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("location"));

    let body = match decompress_body(raw_body, &content_encoding, max_body_bytes) {
        Ok(b) => b,
        Err(_) if has_redirect_loc => Vec::new(),
        Err(e) => return Err(e),
    };

    Ok(FetchResponse {
        status,
        final_url: final_url.to_owned(),
        content_type,
        headers,
        body,
    })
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
            Err(e) => return Err(FetchError::ProtocolError(format!("read eof body: {e}"))),
        }
    }
    Ok(out)
}

fn read_chunked_body<R: BufRead>(
    reader: &mut R,
    max_body_bytes: usize,
) -> Result<Vec<u8>, FetchError> {
    let mut out = Vec::new();
    let mut line_buf = Vec::with_capacity(64);
    loop {
        let size_line = match read_line_lossy(reader, &mut line_buf) {
            Ok(Some(l)) => l,
            Ok(None) => break,
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) => return Err(FetchError::ProtocolError(format!("chunk size: {e}"))),
        };
        let trimmed = size_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let hex = trimmed.split(';').next().unwrap_or("").trim();
        let chunk_len = usize::from_str_radix(hex, 16)
            .map_err(|_| FetchError::ProtocolError(format!("bad chunk len: {hex}")))?;
        if chunk_len == 0 {
            break;
        }
        if out.len().saturating_add(chunk_len) > max_body_bytes {
            return Err(FetchError::BodyTooLarge);
        }
        let old_len = out.len();
        out.resize(old_len + chunk_len, 0);
        reader
            .read_exact(&mut out[old_len..])
            .map_err(|e| FetchError::ProtocolError(format!("chunk data: {e}")))?;
        // Consume the trailing CRLF (or bare LF) after the chunk payload.
        line_buf.clear();
        let _ = reader.read_until(b'\n', &mut line_buf);
    }
    Ok(out)
}

fn decompress_body(
    raw: Vec<u8>,
    encoding: &str,
    max_body_bytes: usize,
) -> Result<Vec<u8>, FetchError> {
    if raw.is_empty() {
        return Ok(raw);
    }
    if encoding.contains("gzip") {
        let mut dec = MultiGzDecoder::new(&raw[..]).take((max_body_bytes + 1) as u64);
        let mut out = Vec::new();
        dec.read_to_end(&mut out)
            .map_err(|e| FetchError::ProtocolError(format!("gzip decode: {e}")))?;
        if out.len() > max_body_bytes {
            return Err(FetchError::BodyTooLarge);
        }
        Ok(out)
    } else if encoding.contains("deflate") {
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
