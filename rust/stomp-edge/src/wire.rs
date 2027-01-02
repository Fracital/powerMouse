//! Page Bundle v1 binary wire format (little-endian, 16-byte XOR obfuscation).

use std::fmt;

pub const WIRE_VERSION: u8 = 1;
pub const KEY_LEN: usize = 16;
pub const RESP_XOR_MASK: u8 = 0x5A;
pub const MAX_REQ_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_URL_BYTES: usize = 8192;
pub const MAX_METHOD_BYTES: usize = 32;
pub const MAX_HEADERS: usize = 256;
pub const MAX_CACHE_HASHES: usize = 4096;

pub const FLAG_JS: u8 = 1 << 0;
pub const FLAG_CSS: u8 = 1 << 1;
pub const FLAG_FONTS: u8 = 1 << 2;
pub const FLAG_ICONS: u8 = 1 << 3;
pub const FLAG_SCOPE_CSS: u8 = 1 << 4;
pub const FLAG_SSR: u8 = 1 << 5;
/// Client can decode `ENCODING_BROTLI` entries; the edge compresses only when set.
pub const FLAG_BROTLI: u8 = 1 << 6;
/// Client can decode `ENCODING_GZIP` entries when Brotli is unavailable.
pub const FLAG_GZIP: u8 = 1 << 7;

pub const ENTRY_HTML: u8 = 0x01;
pub const ENTRY_CSS: u8 = 0x02;
pub const ENTRY_JS: u8 = 0x03;
pub const ENTRY_FONT: u8 = 0x04;
pub const ENTRY_ICON: u8 = 0x05;
pub const ENTRY_CACHE_HIT_ACK: u8 = 0x06;
pub const ENTRY_MANIFEST: u8 = 0x07;
pub const ENTRY_DOM_SNAPSHOT: u8 = 0x09;
pub const ENTRY_STATE_HYDRATE: u8 = 0x0A;
pub const ENTRY_WASM_HEAP: u8 = 0x0B;
pub const ENTRY_WS_HANDOFF: u8 = 0x0C;
/// Ready-state marker: which predicate fired and when (see docs/page-bundle-ready-state.md).
pub const ENTRY_READY_STATE: u8 = 0x0D;
pub const ENTRY_TRAILER: u8 = 0xFF;

pub const ENCODING_RAW: u8 = 0;
/// Payload is a gzip stream; decoded length is capped by the receiver.
pub const ENCODING_GZIP: u8 = 1;
/// Payload is a Brotli stream; decoded length is capped by the receiver.
pub const ENCODING_BROTLI: u8 = 2;

pub const FNV1A_64_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
pub const FNV1A_64_PRIME: u64 = 0x0000_0100_0000_01b3;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireError {
    Truncated,
    Oversized,
    UnsupportedVersion(u8),
    InvalidField(&'static str),
    InvalidUtf8,
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WireError::Truncated => write!(f, "truncated page bundle frame"),
            WireError::Oversized => write!(f, "page bundle exceeds max size"),
            WireError::UnsupportedVersion(v) => write!(f, "unsupported wire version {v}"),
            WireError::InvalidField(name) => write!(f, "invalid wire field: {name}"),
            WireError::InvalidUtf8 => write!(f, "invalid utf-8 in wire string"),
        }
    }
}

impl std::error::Error for WireError {}

/// Standard FNV-1a 64-bit hash of UTF-8 URL bytes.
#[inline]
pub fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash = FNV1A_64_OFFSET_BASIS;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(FNV1A_64_PRIME);
    }
    hash
}

#[inline]
pub fn fnv1a_64_url(url: &str) -> u64 {
    fnv1a_64(url.as_bytes())
}

/// Strip `#fragment` from a URL before manifest indexing or comparison.
#[inline]
pub fn strip_url_hash(url: &str) -> &str {
    url.split('#').next().unwrap_or(url)
}

/// Encode `ENTRY_MANIFEST` payload as UTF-8 newline-separated normalized URLs.
pub fn encode_manifest_payload(urls: &[String]) -> Vec<u8> {
    let cap = urls.iter().map(|u| u.len() + 1).sum();
    let mut out = Vec::with_capacity(cap);
    for raw in urls {
        let norm = strip_url_hash(raw.trim());
        if norm.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push(b'\n');
        }
        out.extend_from_slice(norm.as_bytes());
    }
    out
}

/// Decode `ENTRY_MANIFEST` UTF-8 newline-separated URLs with `#fragment` stripped.
pub fn decode_manifest_payload(bytes: &[u8]) -> Result<Vec<String>, WireError> {
    let text = std::str::from_utf8(bytes).map_err(|_| WireError::InvalidUtf8)?;
    let mut out = Vec::with_capacity(text.len() / 48 + 4);
    for line in text.lines() {
        let norm = strip_url_hash(line.trim());
        if !norm.is_empty() {
            out.push(norm.to_owned());
        }
    }
    Ok(out)
}

/// Derive the per-response XOR key `R[j] = K[j] ^ 0x5A`.
#[inline]
pub fn response_key(req_key: &[u8; KEY_LEN]) -> [u8; KEY_LEN] {
    let mut out = [0u8; KEY_LEN];
    for i in 0..KEY_LEN {
        out[i] = req_key[i] ^ RESP_XOR_MASK;
    }
    out
}

#[inline]
pub fn xor_mask_in_place(data: &mut [u8], key: &[u8; KEY_LEN]) {
    let k0 = u64::from_ne_bytes([
        key[0], key[1], key[2], key[3], key[4], key[5], key[6], key[7],
    ]);
    let k1 = u64::from_ne_bytes([
        key[8], key[9], key[10], key[11], key[12], key[13], key[14], key[15],
    ]);
    let mut chunks = data.chunks_exact_mut(16);
    for chunk in &mut chunks {
        let w0 = u64::from_ne_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]) ^ k0;
        let w1 = u64::from_ne_bytes([
            chunk[8], chunk[9], chunk[10], chunk[11], chunk[12], chunk[13], chunk[14], chunk[15],
        ]) ^ k1;
        chunk[0..8].copy_from_slice(&w0.to_ne_bytes());
        chunk[8..16].copy_from_slice(&w1.to_ne_bytes());
    }
    for (i, b) in chunks.into_remainder().iter_mut().enumerate() {
        *b ^= key[i];
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageBundleRequest {
    pub key: [u8; KEY_LEN],
    pub version: u8,
    pub flags: u8,
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub cache_hashes: Vec<u64>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleEntry {
    pub entry_type: u8,
    pub encoding: u8,
    pub status: u16,
    pub url_hash: u64,
    pub final_url: String,
    pub content_type: String,
    pub headers: Vec<(String, String)>,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrailerStats {
    pub total_entries: u16,
    pub edge_elapsed_ms: u32,
    pub skipped_cached: u16,
}

struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn read_u8(&mut self) -> Result<u8, WireError> {
        if self.pos + 1 > self.buf.len() {
            return Err(WireError::Truncated);
        }
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    fn read_u16(&mut self) -> Result<u16, WireError> {
        if self.pos + 2 > self.buf.len() {
            return Err(WireError::Truncated);
        }
        let v = u16::from_le_bytes([self.buf[self.pos], self.buf[self.pos + 1]]);
        self.pos += 2;
        Ok(v)
    }

    fn read_u32(&mut self) -> Result<u32, WireError> {
        if self.pos + 4 > self.buf.len() {
            return Err(WireError::Truncated);
        }
        let v = u32::from_le_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
        ]);
        self.pos += 4;
        Ok(v)
    }

    fn read_u64(&mut self) -> Result<u64, WireError> {
        if self.pos + 8 > self.buf.len() {
            return Err(WireError::Truncated);
        }
        let mut arr = [0u8; 8];
        arr.copy_from_slice(&self.buf[self.pos..self.pos + 8]);
        self.pos += 8;
        Ok(u64::from_le_bytes(arr))
    }

    fn read_bytes(&mut self, len: usize) -> Result<&'a [u8], WireError> {
        if self.pos.checked_add(len).map_or(true, |end| end > self.buf.len()) {
            return Err(WireError::Truncated);
        }
        let slice = &self.buf[self.pos..self.pos + len];
        self.pos += len;
        Ok(slice)
    }

    fn read_string(&mut self, len: usize) -> Result<String, WireError> {
        let bytes = self.read_bytes(len)?;
        std::str::from_utf8(bytes)
            .map(|s| s.to_owned())
            .map_err(|_| WireError::InvalidUtf8)
    }
}

pub fn decode_request(buf: &[u8]) -> Result<PageBundleRequest, WireError> {
    if buf.len() > MAX_REQ_BYTES {
        return Err(WireError::Oversized);
    }
    if buf.len() < KEY_LEN + 2 {
        return Err(WireError::Truncated);
    }

    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&buf[..KEY_LEN]);
    let version = buf[KEY_LEN] ^ key[0];
    if version != WIRE_VERSION {
        return Err(WireError::UnsupportedVersion(version));
    }

    let mut unmasked = buf[KEY_LEN..].to_vec();
    xor_mask_in_place(&mut unmasked, &key);
    decode_request_unmasked(key, &unmasked)
}

pub fn decode_request_in_place(buf: &mut [u8]) -> Result<PageBundleRequest, WireError> {
    if buf.len() > MAX_REQ_BYTES {
        return Err(WireError::Oversized);
    }
    if buf.len() < KEY_LEN + 2 {
        return Err(WireError::Truncated);
    }

    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&buf[..KEY_LEN]);
    let version = buf[KEY_LEN] ^ key[0];
    if version != WIRE_VERSION {
        return Err(WireError::UnsupportedVersion(version));
    }

    let payload = &mut buf[KEY_LEN..];
    xor_mask_in_place(payload, &key);
    decode_request_unmasked(key, payload)
}

fn decode_request_unmasked(key: [u8; KEY_LEN], unmasked: &[u8]) -> Result<PageBundleRequest, WireError> {
    let mut cur = Cursor::new(unmasked);
    let version = cur.read_u8()?;
    if version != WIRE_VERSION {
        return Err(WireError::UnsupportedVersion(version));
    }
    let flags = cur.read_u8()?;

    let url_len = cur.read_u16()? as usize;
    if url_len == 0 || url_len > MAX_URL_BYTES {
        return Err(WireError::InvalidField("url_len"));
    }
    let url = cur.read_string(url_len)?;

    let method_len = cur.read_u16()? as usize;
    if method_len == 0 || method_len > MAX_METHOD_BYTES {
        return Err(WireError::InvalidField("method_len"));
    }
    let method = cur.read_string(method_len)?;

    let headers_count = cur.read_u16()? as usize;
    if headers_count > MAX_HEADERS {
        return Err(WireError::InvalidField("headers_count"));
    }
    let mut headers = Vec::with_capacity(headers_count);
    for _ in 0..headers_count {
        let k_len = cur.read_u16()? as usize;
        let k = cur.read_string(k_len)?;
        let v_len = cur.read_u16()? as usize;
        let v = cur.read_string(v_len)?;
        headers.push((k, v));
    }

    let cache_hash_count = cur.read_u16()? as usize;
    if cache_hash_count > MAX_CACHE_HASHES {
        return Err(WireError::InvalidField("cache_hash_count"));
    }
    let mut cache_hashes = Vec::with_capacity(cache_hash_count);
    for _ in 0..cache_hash_count {
        cache_hashes.push(cur.read_u64()?);
    }

    let body_len = cur.read_u32()? as usize;
    if body_len > MAX_REQ_BYTES {
        return Err(WireError::Oversized);
    }
    let body = cur.read_bytes(body_len)?.to_vec();

    Ok(PageBundleRequest {
        key,
        version,
        flags,
        url,
        method,
        headers,
        cache_hashes,
        body,
    })
}

pub fn encode_request(req: &PageBundleRequest) -> Result<Vec<u8>, WireError> {
    if req.url.is_empty() || req.url.len() > MAX_URL_BYTES {
        return Err(WireError::InvalidField("url_len"));
    }
    if req.method.is_empty() || req.method.len() > MAX_METHOD_BYTES {
        return Err(WireError::InvalidField("method_len"));
    }
    if req.headers.len() > MAX_HEADERS {
        return Err(WireError::InvalidField("headers_count"));
    }
    if req.cache_hashes.len() > MAX_CACHE_HASHES {
        return Err(WireError::InvalidField("cache_hash_count"));
    }

    if req.body.len() > MAX_REQ_BYTES {
        return Err(WireError::Oversized);
    }
    let mut out = Vec::with_capacity(
        KEY_LEN + 64 + req.url.len() + req.method.len() + req.cache_hashes.len() * 8 + req.body.len(),
    );
    out.extend_from_slice(&req.key);
    out.push(req.version);
    out.push(req.flags);
    out.extend_from_slice(&(req.url.len() as u16).to_le_bytes());
    out.extend_from_slice(req.url.as_bytes());
    out.extend_from_slice(&(req.method.len() as u16).to_le_bytes());
    out.extend_from_slice(req.method.as_bytes());
    out.extend_from_slice(&(req.headers.len() as u16).to_le_bytes());
    for (k, v) in &req.headers {
        let kb = k.as_bytes();
        let vb = v.as_bytes();
        if kb.len() > u16::MAX as usize || vb.len() > u16::MAX as usize {
            return Err(WireError::InvalidField("header_len"));
        }
        out.extend_from_slice(&(kb.len() as u16).to_le_bytes());
        out.extend_from_slice(kb);
        out.extend_from_slice(&(vb.len() as u16).to_le_bytes());
        out.extend_from_slice(vb);
    }
    out.extend_from_slice(&(req.cache_hashes.len() as u16).to_le_bytes());
    for &h in &req.cache_hashes {
        out.extend_from_slice(&h.to_le_bytes());
    }
    out.extend_from_slice(&(req.body.len() as u32).to_le_bytes());
    out.extend_from_slice(&req.body);

    if out.len() > MAX_REQ_BYTES {
        return Err(WireError::Oversized);
    }

    xor_mask_in_place(&mut out[KEY_LEN..], &req.key);
    Ok(out)
}

pub fn encode_trailer_payload(stats: TrailerStats) -> Vec<u8> {
    let mut out = Vec::with_capacity(8);
    out.extend_from_slice(&stats.total_entries.to_le_bytes());
    out.extend_from_slice(&stats.edge_elapsed_ms.to_le_bytes());
    out.extend_from_slice(&stats.skipped_cached.to_le_bytes());
    out
}

pub fn decode_trailer_payload(bytes: &[u8]) -> Result<TrailerStats, WireError> {
    if bytes.len() < 8 {
        return Err(WireError::Truncated);
    }
    let total_entries = u16::from_le_bytes([bytes[0], bytes[1]]);
    let edge_elapsed_ms = u32::from_le_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]);
    let skipped_cached = u16::from_le_bytes([bytes[6], bytes[7]]);
    Ok(TrailerStats {
        total_entries,
        edge_elapsed_ms,
        skipped_cached,
    })
}

/// Encode one response frame into `out` as `u32 frame_len (LE) + masked_frame`,
/// where `masked_frame` is XORed from byte 0 with `resp_key[i % 16]`.
pub fn encode_response_frame_into(out: &mut Vec<u8>, entry: &BundleEntry, resp_key: &[u8; KEY_LEN]) {
    let url_bytes = entry.final_url.as_bytes();
    let url_len = url_bytes.len().min(u16::MAX as usize);
    let ct_bytes = entry.content_type.as_bytes();
    let ct_len = ct_bytes.len().min(u16::MAX as usize);
    let hdr_cnt = entry.headers.len().min(u16::MAX as usize);

    let mut hdr_bytes_len = 0usize;
    for (k, v) in entry.headers.iter().take(hdr_cnt) {
        let kl = k.len().min(u16::MAX as usize);
        let vl = v.len().min(u16::MAX as usize);
        hdr_bytes_len += 4 + kl + vl;
    }
    let frame_len =
        1 + 1 + 2 + 8 + 2 + url_len + 2 + ct_len + 2 + hdr_bytes_len + 4 + entry.payload.len();

    let start = out.len();
    out.reserve(4 + frame_len);
    out.extend_from_slice(&(frame_len as u32).to_le_bytes());
    out.push(entry.entry_type);
    out.push(entry.encoding);
    out.extend_from_slice(&entry.status.to_le_bytes());
    out.extend_from_slice(&entry.url_hash.to_le_bytes());
    out.extend_from_slice(&(url_len as u16).to_le_bytes());
    out.extend_from_slice(&url_bytes[..url_len]);
    out.extend_from_slice(&(ct_len as u16).to_le_bytes());
    out.extend_from_slice(&ct_bytes[..ct_len]);
    out.extend_from_slice(&(hdr_cnt as u16).to_le_bytes());
    for (k, v) in entry.headers.iter().take(hdr_cnt) {
        let kb = k.as_bytes();
        let vb = v.as_bytes();
        let kl = kb.len().min(u16::MAX as usize);
        let vl = vb.len().min(u16::MAX as usize);
        out.extend_from_slice(&(kl as u16).to_le_bytes());
        out.extend_from_slice(&kb[..kl]);
        out.extend_from_slice(&(vl as u16).to_le_bytes());
        out.extend_from_slice(&vb[..vl]);
    }
    out.extend_from_slice(&(entry.payload.len() as u32).to_le_bytes());
    out.extend_from_slice(&entry.payload);

    xor_mask_in_place(&mut out[start + 4..], resp_key);
}

/// Encode one response frame as `u32 frame_len (LE) + masked_frame`,
/// where `masked_frame` is XORed from byte 0 with `resp_key[i % 16]`.
pub fn encode_response_frame(entry: &BundleEntry, resp_key: &[u8; KEY_LEN]) -> Vec<u8> {
    let mut out = Vec::new();
    encode_response_frame_into(&mut out, entry, resp_key);
    out
}

/// Decode one length-prefixed response frame from `buf`, returning `(entry, bytes_consumed)`.
pub fn decode_response_frame(
    buf: &[u8],
    resp_key: &[u8; KEY_LEN],
) -> Result<(BundleEntry, usize), WireError> {
    if buf.len() < 4 {
        return Err(WireError::Truncated);
    }
    let frame_len = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    if buf.len() < 4 + frame_len {
        return Err(WireError::Truncated);
    }
    let mut raw = buf[4..4 + frame_len].to_vec();
    xor_mask_in_place(&mut raw, resp_key);

    let mut cur = Cursor::new(&raw);
    let entry_type = cur.read_u8()?;
    let encoding = cur.read_u8()?;
    let status = cur.read_u16()?;
    let url_hash = cur.read_u64()?;
    let url_len = cur.read_u16()? as usize;
    let final_url = cur.read_string(url_len)?;
    let ct_len = cur.read_u16()? as usize;
    let content_type = cur.read_string(ct_len)?;
    let hdr_cnt = cur.read_u16()? as usize;
    let mut headers = Vec::with_capacity(hdr_cnt);
    for _ in 0..hdr_cnt {
        let kl = cur.read_u16()? as usize;
        let k = cur.read_string(kl)?;
        let vl = cur.read_u16()? as usize;
        let v = cur.read_string(vl)?;
        headers.push((k, v));
    }
    let payload_len = cur.read_u32()? as usize;
    let payload = cur.read_bytes(payload_len)?.to_vec();

    Ok((
        BundleEntry {
            entry_type,
            encoding,
            status,
            url_hash,
            final_url,
            content_type,
            headers,
            payload,
        },
        4 + frame_len,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dom_snapshot_and_state_hydrate_wire_roundtrip() {
        let req_key = [0x42u8; KEY_LEN];
        let resp_key = response_key(&req_key);

        let snap = BundleEntry {
            entry_type: ENTRY_DOM_SNAPSHOT,
            encoding: ENCODING_RAW,
            status: 200,
            url_hash: fnv1a_64_url("https://example.com/"),
            final_url: "https://example.com/".to_string(),
            content_type: "application/json".to_string(),
            headers: vec![("x-stomp-ssr".to_string(), "1".to_string())],
            payload: br#"{"version":1,"html":"<html data-stomp-ssr=\"1\"></html>"}"#.to_vec(),
        };
        let state = BundleEntry {
            entry_type: ENTRY_STATE_HYDRATE,
            encoding: ENCODING_RAW,
            status: 200,
            url_hash: fnv1a_64_url("https://example.com/"),
            final_url: "https://example.com/".to_string(),
            content_type: "application/json".to_string(),
            headers: vec![],
            payload: br#"{"version":1,"executedScripts":["inline:abc"],"globals":{"__APP__":1}}"#
                .to_vec(),
        };

        let mut wire = encode_response_frame(&snap, &resp_key);
        encode_response_frame_into(&mut wire, &state, &resp_key);

        let (dec_snap, n1) = decode_response_frame(&wire, &resp_key).expect("decode snapshot");
        assert_eq!(dec_snap.entry_type, ENTRY_DOM_SNAPSHOT);
        assert_eq!(dec_snap, snap);

        let (dec_state, n2) =
            decode_response_frame(&wire[n1..], &resp_key).expect("decode state");
        assert_eq!(dec_state.entry_type, ENTRY_STATE_HYDRATE);
        assert_eq!(dec_state, state);
        assert_eq!(n1 + n2, wire.len());
    }

    #[test]
    fn wasm_heap_entry_wire_roundtrip() {
        let req_key = [0x99u8; KEY_LEN];
        let resp_key = response_key(&req_key);

        let wasm_heap = BundleEntry {
            entry_type: ENTRY_WASM_HEAP,
            encoding: ENCODING_RAW,
            status: 200,
            url_hash: fnv1a_64_url("https://example.com/app.js"),
            final_url: "https://example.com/app.js".to_string(),
            content_type: "application/octet-stream".to_string(),
            headers: vec![("x-stomp-wasm-heap".to_string(), "1".to_string())],
            payload: vec![1, 0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0xde, 0xad, 0xbe, 0xef],
        };

        let wire = encode_response_frame(&wasm_heap, &resp_key);
        let (decoded, consumed) =
            decode_response_frame(&wire, &resp_key).expect("decode wasm heap");
        assert_eq!(decoded.entry_type, ENTRY_WASM_HEAP);
        assert_eq!(ENTRY_WASM_HEAP, 11);
        assert_eq!(decoded, wasm_heap);
        assert_eq!(consumed, wire.len());
    }

    #[test]
    fn ws_handoff_entry_wire_roundtrip() {
        let req_key = [0xABu8; KEY_LEN];
        let resp_key = response_key(&req_key);

        let handoff = BundleEntry {
            entry_type: ENTRY_WS_HANDOFF,
            encoding: ENCODING_RAW,
            status: 101,
            url_hash: fnv1a_64_url("wss://remote-auth-gateway.discord.gg/?v=2"),
            final_url: "wss://remote-auth-gateway.discord.gg/?v=2".to_string(),
            content_type: "application/json".to_string(),
            headers: vec![],
            payload: br#"{"token":"0123456789abcdef0123456789abcdef","url":"wss://remote-auth-gateway.discord.gg/?v=2","origin":"https://discord.com","protocol":"","ttlMs":30000,"bufferedFrames":[{"opcode":1,"data":"{\"op\":\"hello\"}"}]}"#.to_vec(),
        };

        let wire = encode_response_frame(&handoff, &resp_key);
        let (decoded, consumed) =
            decode_response_frame(&wire, &resp_key).expect("decode ws handoff");
        assert_eq!(decoded.entry_type, ENTRY_WS_HANDOFF);
        assert_eq!(ENTRY_WS_HANDOFF, 12);
        assert_eq!(decoded, handoff);
        assert_eq!(consumed, wire.len());
    }

    #[test]
    fn manifest_entry_wire_roundtrip() {
        let req_key = [0xCDu8; KEY_LEN];
        let resp_key = response_key(&req_key);

        let urls = vec![
            "https://duckduckgo.com/dist/app.css#top".to_string(),
            "https://duckduckgo.com/dist/app.js".to_string(),
            "https://duckduckgo.com/favicon.ico#v2".to_string(),
        ];
        let payload = encode_manifest_payload(&urls);
        let manifest = BundleEntry {
            entry_type: ENTRY_MANIFEST,
            encoding: ENCODING_RAW,
            status: 200,
            url_hash: fnv1a_64_url("https://duckduckgo.com/"),
            final_url: "https://duckduckgo.com/".to_string(),
            content_type: "text/plain; charset=utf-8".to_string(),
            headers: vec![],
            payload,
        };

        let wire = encode_response_frame(&manifest, &resp_key);
        let (decoded, consumed) =
            decode_response_frame(&wire, &resp_key).expect("decode manifest");
        assert_eq!(decoded.entry_type, ENTRY_MANIFEST);
        assert_eq!(ENTRY_MANIFEST, 7);
        assert_eq!(consumed, wire.len());

        let decoded_urls = decode_manifest_payload(&decoded.payload).expect("manifest urls");
        assert_eq!(
            decoded_urls,
            vec![
                "https://duckduckgo.com/dist/app.css".to_string(),
                "https://duckduckgo.com/dist/app.js".to_string(),
                "https://duckduckgo.com/favicon.ico".to_string(),
            ]
        );
    }
}
