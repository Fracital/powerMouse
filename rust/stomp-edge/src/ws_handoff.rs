//! Server-side WebSocket pre-dial, keepalive buffer, and live socket handoff
//! into holyWisp via `hw_stomp_edge_ws_take_v1`.
//!
//! Wire framing over the handoff Unix socket (`*out_fd`, bidirectional):
//!   `[opcode: u8][len: u32 LE][payload: len bytes]`
//!   where opcode:
//!     1 = text (UTF-8)
//!     2 = binary
//!     8 = close (`[code: u16 BE][reason UTF-8]`, or empty)
//!     9 = ping
//!    10 = pong

use std::cell::Cell;
use std::collections::{HashMap, VecDeque};
use std::ffi::{c_int, c_short, c_ulong, c_void};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::os::unix::io::{AsRawFd, RawFd};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rustls::pki_types::ServerName;
use rustls::ClientConnection;
use url::Url;

use crate::fetch::{is_public_unicast_ip, shared_tls_config, EgressCheckFn};

pub const HANDOFF_TTL: Duration = Duration::from_secs(30);
pub const HANDOFF_TTL_MS: u64 = 30_000;
pub const MAX_HANDOFF_ENTRIES: usize = 256;
pub const MAX_BUFFERED_FRAMES: usize = 32;
pub const MAX_BUFFERED_BYTES: usize = 64 * 1024;
pub const MAX_WIRE_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const DEFAULT_DIAL_TIMEOUT: Duration = Duration::from_secs(4);
pub const FIRST_FRAME_WAIT: Duration = Duration::from_millis(350);

const WS_GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

pub const WS_OP_CONT: u8 = 0;
pub const WS_OP_TEXT: u8 = 1;
pub const WS_OP_BINARY: u8 = 2;
pub const WS_OP_CLOSE: u8 = 8;
pub const WS_OP_PING: u8 = 9;
pub const WS_OP_PONG: u8 = 10;

// Linux AF_UNIX / SOCK_STREAM / SOCK_NONBLOCK / SOCK_CLOEXEC / poll constants.
const AF_UNIX: c_int = 1;
const SOCK_STREAM: c_int = 1;
const SOCK_NONBLOCK: c_int = 0o4000;
const SOCK_CLOEXEC: c_int = 0o2000000;
const POLLIN: c_short = 0x0001;
const POLLOUT: c_short = 0x0004;
const POLLERR: c_short = 0x0008;
const POLLHUP: c_short = 0x0010;
const POLLNVAL: c_short = 0x0020;

#[repr(C)]
struct PollFd {
    fd: c_int,
    events: c_short,
    revents: c_short,
}

const EFD_NONBLOCK: c_int = 0o4000;
const EFD_CLOEXEC: c_int = 0o2000000;

extern "C" {
    fn socketpair(domain: c_int, ty: c_int, protocol: c_int, sv: *mut c_int) -> c_int;
    fn eventfd(initval: u32, flags: c_int) -> c_int;
    fn poll(fds: *mut PollFd, nfds: c_ulong, timeout: c_int) -> c_int;
    fn read(fd: c_int, buf: *mut c_void, count: usize) -> isize;
    fn write(fd: c_int, buf: *const c_void, count: usize) -> isize;
    fn close(fd: c_int) -> c_int;
}

struct WakeFd(OwnedFd);

impl WakeFd {
    fn new() -> io::Result<Self> {
        let fd = unsafe { eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(OwnedFd(fd)))
    }

    fn raw(&self) -> RawFd {
        self.0.raw()
    }

    fn signal(&self) {
        let val: u64 = 1;
        unsafe {
            let _ = write(self.0.raw(), &val as *const u64 as *const c_void, 8);
        }
    }

    fn drain(&self) {
        let mut buf = [0u8; 8];
        unsafe {
            let _ = read(self.0.raw(), buf.as_mut_ptr() as *mut c_void, 8);
        }
    }
}

struct OwnedFd(RawFd);

impl OwnedFd {
    fn raw(&self) -> RawFd {
        self.0
    }
    fn into_raw(self) -> RawFd {
        let fd = self.0;
        std::mem::forget(self);
        fd
    }
}

impl Drop for OwnedFd {
    fn drop(&mut self) {
        if self.0 >= 0 {
            unsafe {
                let _ = close(self.0);
            }
        }
    }
}

fn create_nonblocking_socketpair() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut sv = [-1 as c_int; 2];
    let rc = unsafe {
        socketpair(
            AF_UNIX,
            SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC,
            0,
            sv.as_mut_ptr(),
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((OwnedFd(sv[0]), OwnedFd(sv[1])))
}

fn seed_prng_state() -> [u64; 2] {
    let mut seed = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        if f.read_exact(&mut seed).is_ok() {
            let s0 = u64::from_le_bytes([
                seed[0], seed[1], seed[2], seed[3], seed[4], seed[5], seed[6], seed[7],
            ]);
            let s1 = u64::from_le_bytes([
                seed[8], seed[9], seed[10], seed[11], seed[12], seed[13], seed[14], seed[15],
            ]);
            if (s0 | s1) != 0 {
                return [s0, s1];
            }
        }
    }
    static COUNTER: AtomicU64 = AtomicU64::new(0x9e37_79b9_7f4a_7c15);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let pid = std::process::id() as u64;
    let c = COUNTER.fetch_add(1, Ordering::Relaxed);
    let s0 = nanos ^ pid.rotate_left(17) ^ c;
    let s1 = nanos.wrapping_mul(0xbf58_476d_1ce4_e5b9) ^ c.rotate_left(31) ^ 0x94d0_49bb_1331_11eb;
    [s0 | 1, s1 | 1]
}

fn next_prng_u64() -> u64 {
    thread_local! {
        static STATE: Cell<[u64; 2]> = Cell::new(seed_prng_state());
    }
    STATE.with(|st| {
        // xorshift128+ seeded once per thread from /dev/urandom.
        let mut s = st.get();
        let mut x = s[0];
        let y = s[1];
        s[0] = y;
        x ^= x << 23;
        s[1] = x ^ y ^ (x >> 17) ^ (y >> 26);
        let out = s[1].wrapping_add(y);
        st.set(s);
        out
    })
}

/// Fast random bytes from a thread-local PRNG seeded once per thread from `/dev/urandom`.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    let mut i = 0;
    while i < N {
        let bytes = next_prng_u64().to_le_bytes();
        let take = (N - i).min(8);
        out[i..i + take].copy_from_slice(&bytes[..take]);
        i += take;
    }
    out
}

pub fn generate_token() -> String {
    let bytes = random_bytes::<16>();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0u8; 32];
    for (i, b) in bytes.iter().enumerate() {
        out[i * 2] = HEX[(b >> 4) as usize];
        out[i * 2 + 1] = HEX[(b & 0x0f) as usize];
    }
    // SAFETY: HEX contains only ASCII hex digits.
    unsafe { String::from_utf8_unchecked(out.to_vec()) }
}

const LOWER_HEX_LUT: [bool; 256] = {
    let mut t = [false; 256];
    let mut i = b'0';
    while i <= b'9' {
        t[i as usize] = true;
        i += 1;
    }
    let mut i = b'a';
    while i <= b'f' {
        t[i as usize] = true;
        i += 1;
    }
    t
};

pub fn is_valid_token(token: &str) -> bool {
    token.len() == 32 && token.as_bytes().iter().all(|&b| LOWER_HEX_LUT[b as usize])
}

/// Pure-Rust SHA-1 (RFC 3174) for RFC 6455 `Sec-WebSocket-Accept` verification.
pub fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    for chunk in msg.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::with_capacity(((input.len() + 2) / 3) * 4);
    let mut chunks = input.chunks_exact(3);
    for chunk in &mut chunks {
        let triple = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(TABLE[((triple >> 18) & 0x3f) as usize]);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize]);
        out.push(TABLE[((triple >> 6) & 0x3f) as usize]);
        out.push(TABLE[(triple & 0x3f) as usize]);
    }
    let rem = chunks.remainder();
    if !rem.is_empty() {
        let b0 = rem[0] as u32;
        let b1 = if rem.len() > 1 { rem[1] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8);
        out.push(TABLE[((triple >> 18) & 0x3f) as usize]);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize]);
        if rem.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize]);
        } else {
            out.push(b'=');
        }
        out.push(b'=');
    }
    // SAFETY: TABLE and b'=' are valid ASCII bytes.
    unsafe { String::from_utf8_unchecked(out) }
}

pub fn compute_ws_accept(ws_key: &str) -> String {
    let key = ws_key.trim().as_bytes();
    let total = key.len() + WS_GUID.len();
    if total <= 64 {
        let mut buf = [0u8; 64];
        buf[..key.len()].copy_from_slice(key);
        buf[key.len()..total].copy_from_slice(WS_GUID);
        return base64_encode(&sha1_digest(&buf[..total]));
    }
    let mut combined = Vec::with_capacity(total);
    combined.extend_from_slice(key);
    combined.extend_from_slice(WS_GUID);
    base64_encode(&sha1_digest(&combined))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WsFrame {
    pub opcode: u8,
    pub payload: Vec<u8>,
}

/// Encode a client-to-server RFC 6455 masked frame.
pub fn encode_rfc6455_client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mask = random_bytes::<4>();
    let len = payload.len();
    let header_len = 2 + if len < 126 {
        0
    } else if len <= u16::MAX as usize {
        2
    } else {
        8
    } + 4;
    let mut out = Vec::with_capacity(header_len + len);
    out.push(0x80 | (opcode & 0x0f));
    if len < 126 {
        out.push(0x80 | (len as u8));
    } else if len <= u16::MAX as usize {
        out.push(0x80 | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    out.extend_from_slice(&mask);
    for (i, &b) in payload.iter().enumerate() {
        out.push(b ^ mask[i & 3]);
    }
    out
}

/// Encode a 5-byte-header wire frame for `*out_fd`: `[opcode: u8][len: u32 LE][payload]`.
pub fn encode_handoff_wire_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + payload.len());
    out.push(opcode);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

/// Stateful incremental decoder for `[opcode: u8][len: u32 LE][payload]` frames from `edge_fd`.
struct HandoffWireDecoder {
    buf: Vec<u8>,
    offset: usize,
}

impl HandoffWireDecoder {
    fn new() -> Self {
        Self {
            buf: Vec::new(),
            offset: 0,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        if self.offset > 0 && self.offset == self.buf.len() {
            self.buf.clear();
            self.offset = 0;
        } else if self.offset > 64 * 1024 {
            self.buf.drain(..self.offset);
            self.offset = 0;
        }
        self.buf.extend_from_slice(bytes);
    }

    fn next_frame(&mut self) -> Result<Option<WsFrame>, &'static str> {
        let avail = self.buf.len() - self.offset;
        if avail < 5 {
            return Ok(None);
        }
        let head = &self.buf[self.offset..self.offset + 5];
        let opcode = head[0];
        let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
        if len > MAX_WIRE_FRAME_BYTES {
            return Err("wire frame exceeds max size");
        }
        if avail < 5 + len {
            return Ok(None);
        }
        let payload = self.buf[self.offset + 5..self.offset + 5 + len].to_vec();
        self.offset += 5 + len;
        if self.offset == self.buf.len() {
            self.buf.clear();
            self.offset = 0;
        }
        Ok(Some(WsFrame { opcode, payload }))
    }
}

/// Stateful incremental RFC 6455 server-to-client frame decoder (handles fragmentation).
struct Rfc6455Decoder {
    buf: Vec<u8>,
    offset: usize,
    frag_opcode: Option<u8>,
    frag_buf: Vec<u8>,
}

impl Rfc6455Decoder {
    fn new(initial: Vec<u8>) -> Self {
        Self {
            buf: initial,
            offset: 0,
            frag_opcode: None,
            frag_buf: Vec::new(),
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        if self.offset > 0 && self.offset == self.buf.len() {
            self.buf.clear();
            self.offset = 0;
        } else if self.offset > 64 * 1024 {
            self.buf.drain(..self.offset);
            self.offset = 0;
        }
        self.buf.extend_from_slice(bytes);
    }

    fn next_frame(&mut self) -> Result<Option<WsFrame>, &'static str> {
        loop {
            let slice = &self.buf[self.offset..];
            if slice.len() < 2 {
                return Ok(None);
            }
            let b0 = slice[0];
            let b1 = slice[1];
            let fin = (b0 & 0x80) != 0;
            let opcode = b0 & 0x0f;
            let masked = (b1 & 0x80) != 0;
            let mut pos = 2usize;
            let len7 = (b1 & 0x7f) as usize;
            let payload_len = if len7 < 126 {
                len7
            } else if len7 == 126 {
                if slice.len() < pos + 2 {
                    return Ok(None);
                }
                let n = u16::from_be_bytes([slice[pos], slice[pos + 1]]) as usize;
                pos += 2;
                n
            } else {
                if slice.len() < pos + 8 {
                    return Ok(None);
                }
                let mut arr = [0u8; 8];
                arr.copy_from_slice(&slice[pos..pos + 8]);
                pos += 8;
                let n = u64::from_be_bytes(arr);
                if n > MAX_WIRE_FRAME_BYTES as u64 {
                    return Err("upstream ws frame too large");
                }
                n as usize
            };
            if payload_len > MAX_WIRE_FRAME_BYTES {
                return Err("upstream ws frame too large");
            }
            let mask_len = if masked { 4 } else { 0 };
            if slice.len() < pos + mask_len + payload_len {
                return Ok(None);
            }
            let mut payload = slice[pos + mask_len..pos + mask_len + payload_len].to_vec();
            if masked {
                let mask = &slice[pos..pos + 4];
                let k = u64::from_ne_bytes([
                    mask[0], mask[1], mask[2], mask[3], mask[0], mask[1], mask[2], mask[3],
                ]);
                let mut chunks = payload.chunks_exact_mut(8);
                for chunk in &mut chunks {
                    let w = u64::from_ne_bytes([
                        chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6],
                        chunk[7],
                    ]) ^ k;
                    chunk.copy_from_slice(&w.to_ne_bytes());
                }
                for (i, b) in chunks.into_remainder().iter_mut().enumerate() {
                    *b ^= mask[i & 3];
                }
            }
            self.offset += pos + mask_len + payload_len;
            if self.offset == self.buf.len() {
                self.buf.clear();
                self.offset = 0;
            }

            // Control frames (8..=15) may arrive interleaved inside fragmented data frames.
            if opcode >= 8 {
                return Ok(Some(WsFrame { opcode, payload }));
            }

            if opcode == WS_OP_CONT {
                let Some(orig_op) = self.frag_opcode else {
                    return Err("unexpected continuation frame");
                };
                if self.frag_buf.len() + payload.len() > MAX_WIRE_FRAME_BYTES {
                    return Err("fragmented ws message too large");
                }
                self.frag_buf.extend_from_slice(&payload);
                if fin {
                    self.frag_opcode = None;
                    let full = std::mem::take(&mut self.frag_buf);
                    return Ok(Some(WsFrame {
                        opcode: orig_op,
                        payload: full,
                    }));
                }
            } else if fin {
                return Ok(Some(WsFrame { opcode, payload }));
            } else {
                self.frag_opcode = Some(opcode);
                self.frag_buf.clear();
                self.frag_buf.extend_from_slice(&payload);
            }
        }
    }
}

/// Non-blocking upstream stream abstraction supporting both `wss://` (rustls) and `ws://` (tests).
enum UpstreamStream {
    Plain {
        tcp: TcpStream,
        write_buf: VecDeque<u8>,
    },
    Tls {
        tcp: TcpStream,
        conn: ClientConnection,
    },
}

impl UpstreamStream {
    fn raw_fd(&self) -> RawFd {
        match self {
            UpstreamStream::Plain { tcp, .. } => tcp.as_raw_fd(),
            UpstreamStream::Tls { tcp, .. } => tcp.as_raw_fd(),
        }
    }

    fn set_nonblocking(&self, nb: bool) -> io::Result<()> {
        match self {
            UpstreamStream::Plain { tcp, .. } => tcp.set_nonblocking(nb),
            UpstreamStream::Tls { tcp, .. } => tcp.set_nonblocking(nb),
        }
    }

    fn wants_write(&self) -> bool {
        match self {
            UpstreamStream::Plain { write_buf, .. } => !write_buf.is_empty(),
            UpstreamStream::Tls { conn, .. } => conn.wants_write(),
        }
    }

    fn queue_write(&mut self, data: &[u8]) -> io::Result<()> {
        match self {
            UpstreamStream::Plain { write_buf, .. } => {
                write_buf.extend(data);
                Ok(())
            }
            UpstreamStream::Tls { conn, .. } => conn.writer().write_all(data),
        }
    }

    fn flush_nonblocking(&mut self) -> io::Result<()> {
        match self {
            UpstreamStream::Plain { tcp, write_buf } => {
                while !write_buf.is_empty() {
                    let (first, _) = write_buf.as_slices();
                    match tcp.write(first) {
                        Ok(0) => {
                            return Err(io::Error::new(
                                io::ErrorKind::WriteZero,
                                "upstream closed on write",
                            ));
                        }
                        Ok(n) => {
                            write_buf.drain(..n);
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => return Err(e),
                    }
                }
                Ok(())
            }
            UpstreamStream::Tls { tcp, conn } => {
                while conn.wants_write() {
                    match conn.write_tls(tcp) {
                        Ok(0) => {
                            return Err(io::Error::new(
                                io::ErrorKind::WriteZero,
                                "tls upstream closed on write",
                            ));
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => return Err(e),
                    }
                }
                Ok(())
            }
        }
    }

    /// Reads any immediately available decrypted bytes into `out`.
    /// Returns `Ok(true)` if EOF reached, `Ok(false)` otherwise.
    fn read_available(&mut self, out: &mut Vec<u8>) -> io::Result<bool> {
        let mut tmp = [0u8; 8192];
        match self {
            UpstreamStream::Plain { tcp, .. } => loop {
                match tcp.read(&mut tmp) {
                    Ok(0) => return Ok(true),
                    Ok(n) => out.extend_from_slice(&tmp[..n]),
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(false),
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => return Err(e),
                }
            },
            UpstreamStream::Tls { tcp, conn } => {
                let mut eof = false;
                loop {
                    match conn.read_tls(tcp) {
                        Ok(0) => {
                            eof = true;
                            break;
                        }
                        Ok(_) => {
                            conn.process_new_packets()
                                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
                        }
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => return Err(e),
                    }
                }
                loop {
                    match conn.reader().read(&mut tmp) {
                        Ok(0) => {
                            eof = true;
                            break;
                        }
                        Ok(n) => out.extend_from_slice(&tmp[..n]),
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => break,
                        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                            eof = true;
                            break;
                        }
                        Err(e) => return Err(e),
                    }
                }
                Ok(eof)
            }
        }
    }
}

struct SessionShared {
    buffered: Vec<WsFrame>,
    buffered_bytes: usize,
    delivered_cursor: usize,
    attached_fd: Option<OwnedFd>,
    closed: bool,
}

/// One live pre-dialed WebSocket session owned by `WsHandoffPool`.
struct HandoffSession {
    expires_at: Instant,
    shared: Arc<(Mutex<SessionShared>, Condvar)>,
    shutdown: Arc<AtomicBool>,
    wake: Option<Arc<WakeFd>>,
}

impl HandoffSession {
    fn snapshot_buffered_frames(&self, wait: Duration) -> Vec<WsFrame> {
        let (mu, cv) = &*self.shared;
        let mut guard = mu.lock().unwrap_or_else(|e| e.into_inner());
        if guard.buffered.is_empty() && !guard.closed && !wait.is_zero() {
            let deadline = Instant::now() + wait;
            while guard.buffered.is_empty() && !guard.closed {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    break;
                }
                let (g, _) = cv
                    .wait_timeout(guard, rem)
                    .unwrap_or_else(|e| e.into_inner());
                guard = g;
            }
        }
        guard.delivered_cursor = guard.buffered.len();
        guard.buffered.clone()
    }

    fn attach_fd(&self, edge_fd: OwnedFd) -> Result<(), ()> {
        let (mu, cv) = &*self.shared;
        let mut guard = mu.lock().unwrap_or_else(|e| e.into_inner());
        if guard.attached_fd.is_some() {
            return Err(());
        }
        guard.attached_fd = Some(edge_fd);
        cv.notify_all();
        drop(guard);
        if let Some(ref w) = self.wake {
            w.signal();
        }
        Ok(())
    }

    fn signal_shutdown(&self) {
        self.shutdown.store(true, Ordering::Release);
        let (_, cv) = &*self.shared;
        cv.notify_all();
        if let Some(ref w) = self.wake {
            w.signal();
        }
    }
}

/// Information emitted in `ENTRY_WS_HANDOFF = 12` JSON payload.
#[derive(Debug, Clone)]
pub struct WsHandoffAnnouncement {
    pub token: String,
    pub url: String,
    pub origin: String,
    pub protocol: String,
    pub buffered_frames: Vec<WsFrame>,
    pub ttl_ms: u64,
}

impl WsHandoffAnnouncement {
    pub fn to_json_bytes(&self) -> Vec<u8> {
        let mut out = String::with_capacity(256 + self.buffered_frames.len() * 64);
        let push_u64 = |buf: &mut String, mut n: u64| {
            if n == 0 {
                buf.push('0');
                return;
            }
            let mut tmp = [0u8; 20];
            let mut pos = 20usize;
            while n > 0 {
                pos -= 1;
                tmp[pos] = b'0' + (n % 10) as u8;
                n /= 10;
            }
            // SAFETY: tmp[pos..20] contains only ASCII digits.
            buf.push_str(unsafe { std::str::from_utf8_unchecked(&tmp[pos..20]) });
        };
        out.push_str("{\"token\":\"");
        push_json_escaped(&mut out, &self.token);
        out.push_str("\",\"url\":\"");
        push_json_escaped(&mut out, &self.url);
        out.push_str("\",\"origin\":\"");
        push_json_escaped(&mut out, &self.origin);
        out.push_str("\",\"protocol\":\"");
        push_json_escaped(&mut out, &self.protocol);
        out.push_str("\",\"ttlMs\":");
        push_u64(&mut out, self.ttl_ms);
        out.push_str(",\"bufferedFrames\":[");
        for (idx, frame) in self.buffered_frames.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            out.push_str("{\"opcode\":");
            push_u64(&mut out, frame.opcode as u64);
            match frame.opcode {
                WS_OP_TEXT => {
                    let text = match std::str::from_utf8(&frame.payload) {
                        Ok(s) => std::borrow::Cow::Borrowed(s),
                        Err(_) => String::from_utf8_lossy(&frame.payload),
                    };
                    out.push_str(",\"data\":\"");
                    push_json_escaped(&mut out, &text);
                    out.push('"');
                }
                WS_OP_CLOSE => {
                    if frame.payload.len() >= 2 {
                        let code = u16::from_be_bytes([frame.payload[0], frame.payload[1]]);
                        let reason = match std::str::from_utf8(&frame.payload[2..]) {
                            Ok(s) => std::borrow::Cow::Borrowed(s),
                            Err(_) => String::from_utf8_lossy(&frame.payload[2..]),
                        };
                        out.push_str(",\"code\":");
                        push_u64(&mut out, code as u64);
                        out.push_str(",\"reason\":\"");
                        push_json_escaped(&mut out, &reason);
                        out.push('"');
                    }
                }
                _ => {
                    out.push_str(",\"encoding\":\"base64\",\"data\":\"");
                    out.push_str(&base64_encode(&frame.payload));
                    out.push('"');
                }
            }
            out.push('}');
        }
        out.push_str("]}");
        out.into_bytes()
    }
}

fn push_json_escaped(out: &mut String, s: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let bytes = s.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc = match b {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            b'\n' => "\\n",
            b'\r' => "\\r",
            b'\t' => "\\t",
            0x08 => "\\b",
            0x0c => "\\f",
            0x00..=0x1f => "",
            _ => continue,
        };
        if start < i {
            out.push_str(&s[start..i]);
        }
        if !esc.is_empty() {
            out.push_str(esc);
        } else {
            let buf = [b'\\', b'u', b'0', b'0', HEX[(b >> 4) as usize], HEX[(b & 0x0f) as usize]];
            // SAFETY: buf is pure ASCII bytes.
            out.push_str(unsafe { std::str::from_utf8_unchecked(&buf) });
        }
        start = i + 1;
    }
    if start < bytes.len() {
        out.push_str(&s[start..]);
    }
}

/// Bounded, TTL-enforced, single-use handoff registry owned by `PluginState`.
pub struct WsHandoffPool {
    entries: Mutex<HashMap<String, Arc<HandoffSession>>>,
    active_threads: Mutex<Vec<(Arc<HandoffSession>, std::thread::JoinHandle<()>)>>,
    ttl: Duration,
    max_entries: usize,
}

impl Default for WsHandoffPool {
    fn default() -> Self {
        Self::new(HANDOFF_TTL, MAX_HANDOFF_ENTRIES)
    }
}

impl WsHandoffPool {
    pub fn new(ttl: Duration, max_entries: usize) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            active_threads: Mutex::new(Vec::new()),
            ttl,
            max_entries: max_entries.max(1),
        }
    }

    fn track_thread(&self, session: Arc<HandoffSession>, handle: Option<std::thread::JoinHandle<()>>) {
        let Some(h) = handle else { return };
        let mut list = self.active_threads.lock().unwrap_or_else(|e| e.into_inner());
        list.retain(|(_, existing)| !existing.is_finished());
        list.push((session, h));
    }

    pub fn len(&self) -> usize {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Self::evict_expired_locked(&mut map);
        map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn evict_expired_locked(map: &mut HashMap<String, Arc<HandoffSession>>) {
        let now = Instant::now();
        map.retain(|_, sess| {
            let expired = now >= sess.expires_at;
            if expired {
                sess.signal_shutdown();
            }
            !expired
        });
    }

    fn insert_session(&self, session: Arc<HandoffSession>) -> Option<String> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        Self::evict_expired_locked(&mut map);
        if map.len() >= self.max_entries {
            // Evict the soonest-to-expire session so the pool never leaks FDs.
            if let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, s)| s.expires_at)
                .map(|(k, _)| k.clone())
            {
                if let Some(evicted) = map.remove(&oldest_key) {
                    evicted.signal_shutdown();
                }
            }
        }
        for _ in 0..8 {
            let token = generate_token();
            if !map.contains_key(&token) {
                map.insert(token.clone(), session);
                return Some(token);
            }
        }
        None
    }

    /// Dial upstream WebSocket, spawn its keepalive/pump thread, register it in the pool,
    /// wait up to `first_frame_wait` for initial frames (e.g. Discord `hello`), and return
    /// the announcement payload for `ENTRY_WS_HANDOFF`.
    pub fn pre_dial(
        &self,
        ws_url: &str,
        origin: &str,
        user_agent: Option<&str>,
        egress_check: Option<&EgressCheckFn>,
        dial_timeout: Duration,
        first_frame_wait: Duration,
    ) -> Result<WsHandoffAnnouncement, String> {
        let (stream, protocol, leftover) =
            dial_upstream_ws(ws_url, origin, user_agent, egress_check, dial_timeout)?;
        let (session, handle) =
            spawn_session(self.ttl, stream, Rfc6455Decoder::new(leftover), Vec::new());
        self.track_thread(session.clone(), handle);
        let token = self
            .insert_session(session.clone())
            .ok_or_else(|| "handoff pool token allocation failed".to_owned())?;
        let buffered_frames = session.snapshot_buffered_frames(first_frame_wait);
        Ok(WsHandoffAnnouncement {
            token,
            url: ws_url.to_owned(),
            origin: origin.to_owned(),
            protocol,
            buffered_frames,
            ttl_ms: self.ttl.as_millis().min(u64::MAX as u128) as u64,
        })
    }

    /// Register an already-dialed and partially-handshaken upstream WebSocket
    /// (for example Discord Remote Auth v2 after receiving `pending_remote_init`),
    /// seeding `buffered_frames` for immediate replay upon client adoption.
    pub fn register_live_ws(
        &self,
        conn: LiveWsConn,
        ws_url: &str,
        origin: &str,
        buffered_frames: Vec<WsFrame>,
    ) -> Result<WsHandoffAnnouncement, String> {
        let protocol = conn.protocol;
        let (session, handle) =
            spawn_session(self.ttl, conn.stream, conn.rfc_dec, buffered_frames.clone());
        self.track_thread(session.clone(), handle);
        let token = self
            .insert_session(session)
            .ok_or_else(|| "handoff pool token allocation failed".to_owned())?;
        Ok(WsHandoffAnnouncement {
            token,
            url: ws_url.to_owned(),
            origin: origin.to_owned(),
            protocol,
            buffered_frames,
            ttl_ms: self.ttl.as_millis().min(u64::MAX as u128) as u64,
        })
    }

    /// Atomically claim a live handoff session by 32-hex-char lowercase token.
    /// Returns a non-blocking `AF_UNIX` `SOCK_STREAM` fd owned by the caller (holyWisp).
    pub fn take_fd(&self, token: &str) -> Result<RawFd, ()> {
        if !is_valid_token(token) {
            return Err(());
        }
        let session = {
            let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            Self::evict_expired_locked(&mut map);
            map.remove(token)
        }
        .ok_or(())?;

        if Instant::now() >= session.expires_at {
            session.signal_shutdown();
            return Err(());
        }

        let (edge_fd, hw_fd) = create_nonblocking_socketpair().map_err(|_| {
            session.signal_shutdown();
        })?;
        if session.attach_fd(edge_fd).is_err() {
            session.signal_shutdown();
            return Err(());
        }
        Ok(hw_fd.into_raw())
    }

    pub fn shutdown_all(&self) {
        {
            let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            for (_, sess) in map.drain() {
                sess.signal_shutdown();
            }
        }
        let active: Vec<(Arc<HandoffSession>, std::thread::JoinHandle<()>)> = {
            let mut list = self.active_threads.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *list)
        };
        for (sess, _) in &active {
            sess.signal_shutdown();
        }
        for (_, handle) in active {
            let _ = handle.join();
        }
    }
}

impl Drop for WsHandoffPool {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

/// Handshaken upstream WebSocket held open prior to inserting into `WsHandoffPool`.
pub struct LiveWsConn {
    stream: UpstreamStream,
    rfc_dec: Rfc6455Decoder,
    protocol: String,
}

impl LiveWsConn {
    pub fn dial(
        ws_url: &str,
        origin: &str,
        user_agent: Option<&str>,
        egress_check: Option<&EgressCheckFn>,
        timeout: Duration,
    ) -> Result<Self, String> {
        let (stream, protocol, leftover) =
            dial_upstream_ws(ws_url, origin, user_agent, egress_check, timeout)?;
        let _ = stream.set_nonblocking(true);
        Ok(Self {
            stream,
            rfc_dec: Rfc6455Decoder::new(leftover),
            protocol,
        })
    }

    pub fn send_text(&mut self, text: &str) -> Result<(), String> {
        let frame = encode_rfc6455_client_frame(WS_OP_TEXT, text.as_bytes());
        self.stream
            .queue_write(&frame)
            .map_err(|e| {
                let mut msg = String::with_capacity(16 + e.len());
                msg.push_str("ws queue write: ");
                msg.push_str(&e);
                msg
            })?;
        let deadline = Instant::now() + Duration::from_secs(2);
        while self.stream.wants_write() {
            self.stream
                .flush_nonblocking()
                .map_err(|e| {
                    let mut msg = String::with_capacity(10 + e.len());
                    msg.push_str("ws flush: ");
                    msg.push_str(&e);
                    msg
                })?;
            if !self.stream.wants_write() {
                break;
            }
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err("ws write timed out".into());
            }
            let mut pfd = [PollFd {
                fd: self.stream.raw_fd(),
                events: POLLOUT,
                revents: 0,
            }];
            let _ = unsafe { poll(pfd.as_mut_ptr(), 1, rem.as_millis().min(100) as c_int) };
        }
        Ok(())
    }

    pub fn recv_frame(&mut self, deadline: Instant) -> Result<WsFrame, String> {
        let mut scratch = Vec::with_capacity(4096);
        loop {
            while let Some(frame) = self
                .rfc_dec
                .next_frame()
                .map_err(|e| {
                    let mut msg = String::with_capacity(11 + e.len());
                    msg.push_str("ws decode: ");
                    msg.push_str(&e);
                    msg
                })?
            {
                if frame.opcode == WS_OP_PING {
                    let pong = encode_rfc6455_client_frame(WS_OP_PONG, &frame.payload);
                    let _ = self.stream.queue_write(&pong);
                    let _ = self.stream.flush_nonblocking();
                    continue;
                }
                if frame.opcode == WS_OP_CLOSE {
                    return Err("ws closed by upstream".into());
                }
                return Ok(frame);
            }
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err("ws frame read timed out".into());
            }
            let mut pfd = [PollFd {
                fd: self.stream.raw_fd(),
                events: POLLIN,
                revents: 0,
            }];
            let rc = unsafe { poll(pfd.as_mut_ptr(), 1, rem.as_millis().min(50) as c_int) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                let es = err.to_string();
                let mut msg = String::with_capacity(9 + es.len());
                msg.push_str("ws poll: ");
                msg.push_str(&es);
                return Err(msg);
            }
            if rc > 0 {
                scratch.clear();
                let eof = self
                    .stream
                    .read_available(&mut scratch)
                    .map_err(|e| {
                        let mut msg = String::with_capacity(9 + e.len());
                        msg.push_str("ws read: ");
                        msg.push_str(&e);
                        msg
                    })?;
                if !scratch.is_empty() {
                    self.rfc_dec.push(&scratch);
                }
                if eof && scratch.is_empty() {
                    return Err("ws eof during handshake".into());
                }
            }
        }
    }
}

fn spawn_session(
    ttl: Duration,
    stream: UpstreamStream,
    rfc_dec: Rfc6455Decoder,
    seeded: Vec<WsFrame>,
) -> (Arc<HandoffSession>, Option<std::thread::JoinHandle<()>>) {
    let expires_at = Instant::now() + ttl;
    let buffered_bytes = seeded.iter().map(|f| f.payload.len()).sum();
    let delivered_cursor = seeded.len();
    let shared = Arc::new((
        Mutex::new(SessionShared {
            buffered: seeded,
            buffered_bytes,
            delivered_cursor,
            attached_fd: None,
            closed: false,
        }),
        Condvar::new(),
    ));
    let shutdown = Arc::new(AtomicBool::new(false));
    let wake = WakeFd::new().ok().map(Arc::new);
    let session = Arc::new(HandoffSession {
        expires_at,
        shared: shared.clone(),
        shutdown: shutdown.clone(),
        wake: wake.clone(),
    });

    let handle = std::thread::Builder::new()
        .name("stomp-ws-handoff".into())
        .spawn(move || {
            run_session_loop(stream, rfc_dec, expires_at, shared, shutdown, wake);
        })
        .ok();

    (session, handle)
}

fn run_session_loop(
    mut upstream: UpstreamStream,
    mut rfc_dec: Rfc6455Decoder,
    expires_at: Instant,
    shared: Arc<(Mutex<SessionShared>, Condvar)>,
    shutdown: Arc<AtomicBool>,
    wake: Option<Arc<WakeFd>>,
) {
    let _ = upstream.set_nonblocking(true);
    let mut wire_dec = HandoffWireDecoder::new();
    let mut edge_fd: Option<OwnedFd> = None;
    let mut edge_write_buf: VecDeque<u8> = VecDeque::new();
    let mut upstream_eof = false;
    let mut close_sent_upstream = false;
    let mut close_sent_edge = false;

    let mut read_scratch: Vec<u8> = Vec::with_capacity(8192);
    let mut edge_read_tmp = [0u8; 8192];

    loop {
        if shutdown.load(Ordering::Acquire) {
            break;
        }

        // Check if holyWisp has attached an edge_fd via take_fd().
        if edge_fd.is_none() {
            if Instant::now() >= expires_at {
                break;
            }
            let (mu, _) = &*shared;
            let mut guard = mu.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(fd) = guard.attached_fd.take() {
                // Flush only frames received AFTER the PBv1 snapshot cursor so frames
                // delivered in ENTRY_WS_HANDOFF.bufferedFrames are never duplicated.
                let start = guard.delivered_cursor.min(guard.buffered.len());
                for frame in &guard.buffered[start..] {
                    let encoded = encode_handoff_wire_frame(frame.opcode, &frame.payload);
                    edge_write_buf.extend(encoded);
                    if frame.opcode == WS_OP_CLOSE {
                        close_sent_edge = true;
                    }
                }
                guard.buffered.clear();
                guard.buffered_bytes = 0;
                edge_fd = Some(fd);
                if upstream_eof && !close_sent_edge {
                    let encoded = encode_handoff_wire_frame(WS_OP_CLOSE, &[]);
                    edge_write_buf.extend(encoded);
                    close_sent_edge = true;
                }
            }
        }

        // Decode any already-buffered upstream RFC 6455 frames first (including leftover bytes).
        loop {
            match rfc_dec.next_frame() {
                Ok(Some(frame)) => {
                    if frame.opcode == WS_OP_PING {
                        let pong = encode_rfc6455_client_frame(WS_OP_PONG, &frame.payload);
                        let _ = upstream.queue_write(&pong);
                        continue;
                    }
                    if frame.opcode == WS_OP_PONG {
                        if edge_fd.is_some() {
                            edge_write_buf
                                .extend(encode_handoff_wire_frame(WS_OP_PONG, &frame.payload));
                        }
                        continue;
                    }
                    if frame.opcode == WS_OP_CLOSE {
                        if !close_sent_upstream {
                            let reply = encode_rfc6455_client_frame(WS_OP_CLOSE, &frame.payload);
                            let _ = upstream.queue_write(&reply);
                            let _ = upstream.flush_nonblocking();
                            close_sent_upstream = true;
                        }
                        upstream_eof = true;
                    }
                    if edge_fd.is_some() {
                        edge_write_buf
                            .extend(encode_handoff_wire_frame(frame.opcode, &frame.payload));
                        if frame.opcode == WS_OP_CLOSE {
                            close_sent_edge = true;
                        }
                    } else {
                        let (mu, cv) = &*shared;
                        let mut guard = mu.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.buffered.len() < MAX_BUFFERED_FRAMES
                            && guard.buffered_bytes.saturating_add(frame.payload.len())
                                <= MAX_BUFFERED_BYTES
                        {
                            guard.buffered_bytes += frame.payload.len();
                            guard.buffered.push(frame);
                        }
                        if upstream_eof {
                            guard.closed = true;
                        }
                        cv.notify_all();
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    upstream_eof = true;
                    break;
                }
            }
        }

        // Flush any queued writes to upstream.
        if upstream.wants_write() {
            if upstream.flush_nonblocking().is_err() {
                upstream_eof = true;
            }
        }

        // Flush any queued writes to edge_fd.
        if let Some(ref fd) = edge_fd {
            let mut edge_broken = false;
            while !edge_write_buf.is_empty() {
                let (first, _) = edge_write_buf.as_slices();
                let n = unsafe { write(fd.raw(), first.as_ptr() as *const c_void, first.len()) };
                if n > 0 {
                    edge_write_buf.drain(..n as usize);
                } else if n == 0 {
                    edge_broken = true;
                    break;
                } else {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::WouldBlock {
                        break;
                    } else if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    } else {
                        edge_broken = true;
                        break;
                    }
                }
            }
            if edge_broken {
                break;
            }
        }

        if upstream_eof {
            if edge_fd.is_some() {
                if !close_sent_edge {
                    edge_write_buf.extend(encode_handoff_wire_frame(WS_OP_CLOSE, &[]));
                    close_sent_edge = true;
                    continue;
                }
                if edge_write_buf.is_empty() {
                    break;
                }
            } else {
                let (mu, cv) = &*shared;
                let mut guard = mu.lock().unwrap_or_else(|e| e.into_inner());
                guard.closed = true;
                cv.notify_all();
                // Keep buffered frames claimable until TTL expires if we already received frames.
                if guard.buffered.is_empty() || Instant::now() >= expires_at {
                    break;
                }
                let rem = expires_at
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(50));
                let _ = cv.wait_timeout(guard, rem);
                continue;
            }
        }

        // Poll upstream fd, wake eventfd (for zero-lag adoption/shutdown), and (if attached) edge_fd.
        let mut pfds = [
            PollFd {
                fd: upstream.raw_fd(),
                events: if upstream_eof { 0 } else { POLLIN }
                    | if upstream.wants_write() { POLLOUT } else { 0 },
                revents: 0,
            },
            PollFd {
                fd: wake.as_ref().map_or(-1, |w| w.raw()),
                events: if wake.is_some() { POLLIN } else { 0 },
                revents: 0,
            },
            PollFd {
                fd: edge_fd.as_ref().map_or(-1, |f| f.raw()),
                events: if edge_fd.is_some() {
                    POLLIN | if !edge_write_buf.is_empty() { POLLOUT } else { 0 }
                } else {
                    0
                },
                revents: 0,
            },
        ];
        let nfds = if edge_fd.is_some() { 3 } else { 2 };
        let poll_ms = if wake.is_some() { 250 } else { 40 };
        let rc = unsafe { poll(pfds.as_mut_ptr(), nfds, poll_ms) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if rc == 0 {
            continue;
        }

        if let Some(ref w) = wake {
            if (pfds[1].revents & POLLIN) != 0 {
                w.drain();
            }
        }

        // Handle upstream readability/errors.
        if !upstream_eof && (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) != 0 {
            read_scratch.clear();
            match upstream.read_available(&mut read_scratch) {
                Ok(eof) => {
                    if !read_scratch.is_empty() {
                        rfc_dec.push(&read_scratch);
                    }
                    if eof {
                        upstream_eof = true;
                    }
                }
                Err(_) => {
                    upstream_eof = true;
                }
            }
        }

        // Handle edge_fd readability/EOF from holyWisp.
        if let Some(ref fd) = edge_fd {
            if (pfds[2].revents & (POLLNVAL | POLLERR)) != 0 {
                break;
            }
            if (pfds[2].revents & (POLLIN | POLLHUP)) != 0 {
                let mut edge_eof = false;
                loop {
                    let n = unsafe {
                        read(
                            fd.raw(),
                            edge_read_tmp.as_mut_ptr() as *mut c_void,
                            edge_read_tmp.len(),
                        )
                    };
                    if n > 0 {
                        wire_dec.push(&edge_read_tmp[..n as usize]);
                    } else if n == 0 {
                        edge_eof = true;
                        break;
                    } else {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::WouldBlock {
                            break;
                        } else if err.kind() == io::ErrorKind::Interrupted {
                            continue;
                        } else {
                            edge_eof = true;
                            break;
                        }
                    }
                }

                loop {
                    match wire_dec.next_frame() {
                        Ok(Some(frame)) => {
                            let op = match frame.opcode {
                                WS_OP_TEXT | WS_OP_BINARY | WS_OP_CLOSE | WS_OP_PING
                                | WS_OP_PONG => frame.opcode,
                                _ => continue,
                            };
                            let encoded = encode_rfc6455_client_frame(op, &frame.payload);
                            if upstream.queue_write(&encoded).is_err() {
                                upstream_eof = true;
                                break;
                            }
                            if op == WS_OP_CLOSE {
                                close_sent_upstream = true;
                                let _ = upstream.flush_nonblocking();
                                edge_eof = true;
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(_) => {
                            edge_eof = true;
                            break;
                        }
                    }
                }

                if edge_eof {
                    if !close_sent_upstream && !upstream_eof {
                        let close_frame =
                            encode_rfc6455_client_frame(WS_OP_CLOSE, &1000u16.to_be_bytes());
                        let _ = upstream.queue_write(&close_frame);
                        let _ = upstream.flush_nonblocking();
                    }
                    break;
                }
            }
        }
    }

    let (mu, cv) = &*shared;
    let mut guard = mu.lock().unwrap_or_else(|e| e.into_inner());
    guard.closed = true;
    cv.notify_all();
}

/// Perform blocking TCP + optional rustls TLS + HTTP/1.1 WebSocket Upgrade.
fn dial_upstream_ws(
    ws_url: &str,
    origin: &str,
    user_agent: Option<&str>,
    egress_check: Option<&EgressCheckFn>,
    timeout: Duration,
) -> Result<(UpstreamStream, String, Vec<u8>), String> {
    let parsed = Url::parse(ws_url).map_err(|e| {
        let es = e.to_string();
        let mut msg = String::with_capacity(16 + es.len());
        msg.push_str("invalid ws url: ");
        msg.push_str(&es);
        msg
    })?;
    let scheme = parsed.scheme();
    let is_tls = match scheme {
        "wss" => true,
        "ws" => false,
        other => {
            let mut msg = String::with_capacity(23 + other.len());
            msg.push_str("unsupported ws scheme: ");
            msg.push_str(other);
            return Err(msg);
        }
    };
    let host = parsed
        .host_str()
        .ok_or_else(|| "missing ws host".to_owned())?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "missing ws port".to_owned())?;

    let addrs: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|e| {
            let es = e.to_string();
            let mut msg = String::with_capacity(9 + host.len() + es.len());
            msg.push_str("ws dns ");
            msg.push_str(host);
            msg.push_str(": ");
            msg.push_str(&es);
            msg
        })?
        .collect();
    let mut allowed: Vec<SocketAddr> = addrs
        .into_iter()
        .filter(|a| {
            if let Some(cb) = egress_check {
                cb(&a.ip().to_string())
            } else {
                is_public_unicast_ip(a.ip())
            }
        })
        .collect();
    if allowed.is_empty() {
        let mut msg = String::with_capacity(22 + host.len());
        msg.push_str("ws egress blocked for ");
        msg.push_str(host);
        return Err(msg);
    }
    allowed.sort_by_key(|a| if a.is_ipv4() { 0u8 } else { 1u8 });

    let mut tcp = None;
    let mut last_err = None;
    for addr in &allowed {
        match TcpStream::connect_timeout(addr, timeout) {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last_err = Some(e.to_string()),
        }
    }
    let tcp = tcp.ok_or_else(|| {
        last_err.unwrap_or_else(|| {
            let mut msg = String::with_capacity(18 + host.len());
            msg.push_str("ws connect ");
            msg.push_str(host);
            msg.push_str(" failed");
            msg
        })
    })?;
    let _ = tcp.set_read_timeout(Some(timeout));
    let _ = tcp.set_write_timeout(Some(timeout));
    let _ = tcp.set_nodelay(true);

    let ws_key = base64_encode(&random_bytes::<16>());
    let expected_accept = compute_ws_accept(&ws_key);
    let default_port = if is_tls { 443 } else { 80 };
    let ua = user_agent
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36");

    let q_len = parsed.query().map_or(0, |q| 1 + q.len());
    let mut req = String::with_capacity(140 + parsed.path().len() + q_len + host.len() + ws_key.len() + ua.len() + origin.len());
    req.push_str("GET ");
    req.push_str(parsed.path());
    if let Some(q) = parsed.query() {
        req.push('?');
        req.push_str(q);
    }
    req.push_str(" HTTP/1.1\r\nHost: ");
    if host.contains(':') {
        req.push('[');
        req.push_str(host);
        req.push(']');
    } else {
        req.push_str(host);
    }
    if port != default_port {
        req.push(':');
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
        req.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..]) });
    }
    req.push_str("\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ");
    req.push_str(&ws_key);
    req.push_str("\r\nSec-WebSocket-Version: 13\r\nUser-Agent: ");
    req.push_str(ua);
    req.push_str("\r\n");
    if !origin.is_empty() {
        req.push_str("Origin: ");
        req.push_str(origin);
        req.push_str("\r\n");
    }
    req.push_str("\r\n");

    if is_tls {
        let server_name = ServerName::try_from(host.to_owned())
            .map_err(|_| {
                let mut msg = String::with_capacity(16 + host.len());
                msg.push_str("invalid TLS SNI ");
                msg.push_str(host);
                msg
            })?;
        let mut conn = ClientConnection::new(shared_tls_config(), server_name)
            .map_err(|e| {
                let es = e.to_string();
                let mut msg = String::with_capacity(13 + es.len());
                msg.push_str("ws tls init: ");
                msg.push_str(&es);
                msg
            })?;
        let mut tcp = tcp;
        {
            let mut tls_stream = rustls::Stream::new(&mut conn, &mut tcp);
            tls_stream
                .write_all(req.as_bytes())
                .map_err(|e| {
                    let es = e.to_string();
                    let mut msg = String::with_capacity(14 + es.len());
                    msg.push_str("ws tls write: ");
                    msg.push_str(&es);
                    msg
                })?;
            tls_stream
                .flush()
                .map_err(|e| {
                    let es = e.to_string();
                    let mut msg = String::with_capacity(14 + es.len());
                    msg.push_str("ws tls flush: ");
                    msg.push_str(&es);
                    msg
                })?;
            let (protocol, leftover) = read_ws_upgrade_response(&mut tls_stream, &expected_accept)?;
            return Ok((UpstreamStream::Tls { tcp, conn }, protocol, leftover));
        }
    } else {
        let mut tcp = tcp;
        tcp.write_all(req.as_bytes())
            .map_err(|e| {
                let es = e.to_string();
                let mut msg = String::with_capacity(14 + es.len());
                msg.push_str("ws tcp write: ");
                msg.push_str(&es);
                msg
            })?;
        tcp.flush().map_err(|e| {
            let es = e.to_string();
            let mut msg = String::with_capacity(14 + es.len());
            msg.push_str("ws tcp flush: ");
            msg.push_str(&es);
            msg
        })?;
        let (protocol, leftover) = read_ws_upgrade_response(&mut tcp, &expected_accept)?;
        Ok((
            UpstreamStream::Plain {
                tcp,
                write_buf: VecDeque::new(),
            },
            protocol,
            leftover,
        ))
    }
}

fn read_ws_upgrade_response<R: Read>(
    reader: &mut R,
    expected_accept: &str,
) -> Result<(String, Vec<u8>), String> {
    let mut buf = Vec::with_capacity(1024);
    let mut tmp = [0u8; 1024];
    let header_end = loop {
        if let Some(pos) = find_crlfcrlf(&buf) {
            break pos;
        }
        if buf.len() > 16 * 1024 {
            return Err("ws upgrade response headers too large".into());
        }
        let n = reader
            .read(&mut tmp)
            .map_err(|e| {
                let es = e.to_string();
                let mut msg = String::with_capacity(17 + es.len());
                msg.push_str("ws upgrade read: ");
                msg.push_str(&es);
                msg
            })?;
        if n == 0 {
            return Err("ws upgrade unexpected eof".into());
        }
        buf.extend_from_slice(&tmp[..n]);
    };

    let head_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| "ws upgrade response not utf8".to_owned())?;
    let mut lines = head_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "missing ws status line".to_owned())?;
    let sb = status_line.as_bytes();
    let status_code = if sb.len() >= 12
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
        && sb[9].wrapping_sub(b'0') < 10
        && sb[10].wrapping_sub(b'0') < 10
        && sb[11].wrapping_sub(b'0') < 10
    {
        (sb[9] - b'0') as u16 * 100 + (sb[10] - b'0') as u16 * 10 + (sb[11] - b'0') as u16
    } else {
        let mut parts = status_line.split_ascii_whitespace();
        let _http_ver = parts.next();
        parts
            .next()
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0)
    };
    if status_code != 101 {
        let mut msg = String::with_capacity(35);
        msg.push_str("ws upgrade rejected with HTTP ");
        let mut buf = [0u8; 5];
        let mut i = buf.len();
        let mut v = status_code;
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
        msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
        return Err(msg);
    }

    let mut accept_ok = false;
    let mut protocol = String::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("sec-websocket-accept") {
                if val == expected_accept {
                    accept_ok = true;
                }
            } else if key.eq_ignore_ascii_case("sec-websocket-protocol") {
                protocol = val.to_owned();
            }
        }
    }
    if !accept_ok {
        return Err("ws upgrade invalid Sec-WebSocket-Accept".into());
    }

    let leftover = buf[header_end + 4..].to_vec();
    Ok((protocol, leftover))
}

fn find_crlfcrlf(buf: &[u8]) -> Option<usize> {
    if buf.len() < 4 {
        return None;
    }
    let limit = buf.len() - 4;
    let mut i = 0usize;
    while i <= limit {
        let Some(rel) = buf[i..=limit].iter().position(|&b| b == b'\r') else {
            return None;
        };
        let pos = i + rel;
        if buf[pos + 1] == b'\n' && buf[pos + 2] == b'\r' && buf[pos + 3] == b'\n' {
            return Some(pos);
        }
        i = pos + 1;
    }
    None
}

/// A pre-dial target derived from a page URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WsPreDialTarget {
    pub ws_url: String,
    pub origin: String,
}

/// Site/URL table of known initial WebSockets to pre-dial in parallel with `/_pb`.
pub fn pre_dial_targets_for_url(page_url: &str) -> Vec<WsPreDialTarget> {
    let Ok(parsed) = Url::parse(page_url) else {
        return Vec::new();
    };
    if parsed.scheme() != "https" {
        return Vec::new();
    }
    let Some(host) = parsed.host_str() else {
        return Vec::new();
    };
    let path = parsed.path().trim_end_matches('/');

    // Discord login QR Remote Auth Gateway:
    // https://discord.com/login (plus ptb.discord.com / canary.discord.com)
    let discord_origin = match host.len() {
        11 if host.eq_ignore_ascii_case("discord.com") => Some("https://discord.com"),
        15 if host.eq_ignore_ascii_case("www.discord.com") => Some("https://www.discord.com"),
        15 if host.eq_ignore_ascii_case("ptb.discord.com") => Some("https://ptb.discord.com"),
        18 if host.eq_ignore_ascii_case("canary.discord.com") => {
            Some("https://canary.discord.com")
        }
        _ => None,
    };
    if let Some(origin) = discord_origin {
        if path == "/login" || path.starts_with("/login/") {
            return vec![WsPreDialTarget {
                ws_url: "wss://remote-auth-gateway.discord.gg/?v=2".to_owned(),
                origin: origin.to_owned(),
            }];
        }
    }

    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    /// Helper: accept one RFC 6455 WS client on `listener`, verify handshake, and run `handler`.
    fn spawn_mock_ws_server<F>(handler: F) -> (String, std::thread::JoinHandle<()>)
    where
        F: FnOnce(TcpStream) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let url = format!("ws://127.0.0.1:{}/?v=2", addr.port());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 1024];
            loop {
                let n = stream.read(&mut tmp).expect("read upgrade");
                assert!(n > 0);
                req_buf.extend_from_slice(&tmp[..n]);
                if find_crlfcrlf(&req_buf).is_some() {
                    break;
                }
            }
            let req_str = String::from_utf8_lossy(&req_buf);
            let mut ws_key = String::new();
            for line in req_str.split("\r\n") {
                if let Some((k, v)) = line.split_once(':') {
                    if k.trim().eq_ignore_ascii_case("sec-websocket-key") {
                        ws_key = v.trim().to_owned();
                    }
                }
            }
            assert!(!ws_key.is_empty(), "missing Sec-WebSocket-Key");
            let accept = compute_ws_accept(&ws_key);
            let resp = format!(
                "HTTP/1.1 101 Switching Protocols\r\n\
                 Upgrade: websocket\r\n\
                 Connection: Upgrade\r\n\
                 Sec-WebSocket-Accept: {accept}\r\n\r\n"
            );
            stream.write_all(resp.as_bytes()).expect("write 101");
            stream.flush().expect("flush 101");
            handler(stream);
        });
        (url, handle)
    }

    fn encode_server_ws_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(10 + payload.len());
        out.push(0x80 | (opcode & 0x0f));
        if payload.len() < 126 {
            out.push(payload.len() as u8);
        } else {
            out.push(126);
            out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        out.extend_from_slice(payload);
        out
    }

    fn read_client_ws_frame(stream: &mut TcpStream) -> WsFrame {
        let mut hdr = [0u8; 2];
        stream.read_exact(&mut hdr).expect("read hdr");
        let opcode = hdr[0] & 0x0f;
        assert_ne!(hdr[1] & 0x80, 0, "client frame must be masked");
        let len7 = (hdr[1] & 0x7f) as usize;
        let len = if len7 < 126 {
            len7
        } else if len7 == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).expect("read ext16");
            u16::from_be_bytes(ext) as usize
        } else {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).expect("read ext64");
            u64::from_be_bytes(ext) as usize
        };
        let mut mask = [0u8; 4];
        stream.read_exact(&mut mask).expect("read mask");
        let mut payload = vec![0u8; len];
        stream.read_exact(&mut payload).expect("read payload");
        let k = u64::from_ne_bytes([
            mask[0], mask[1], mask[2], mask[3], mask[0], mask[1], mask[2], mask[3],
        ]);
        let mut chunks = payload.chunks_exact_mut(8);
        for chunk in &mut chunks {
            let w = u64::from_ne_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]) ^ k;
            chunk.copy_from_slice(&w.to_ne_bytes());
        }
        for (i, b) in chunks.into_remainder().iter_mut().enumerate() {
            *b ^= mask[i & 3];
        }
        WsFrame { opcode, payload }
    }

    fn read_handoff_wire_frame(fd: RawFd) -> WsFrame {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if buf.len() >= 5 {
                let len = u32::from_le_bytes([buf[1], buf[2], buf[3], buf[4]]) as usize;
                if buf.len() >= 5 + len {
                    return WsFrame {
                        opcode: buf[0],
                        payload: buf[5..5 + len].to_vec(),
                    };
                }
            }
            assert!(Instant::now() < deadline, "timed out reading wire frame");
            let mut pfd = PollFd {
                fd,
                events: POLLIN,
                revents: 0,
            };
            let _ = unsafe { poll(&mut pfd, 1, 50) };
            let n = unsafe { read(fd, tmp.as_mut_ptr() as *mut c_void, tmp.len()) };
            if n > 0 {
                buf.extend_from_slice(&tmp[..n as usize]);
            }
        }
    }

    fn write_all_fd(fd: RawFd, data: &[u8]) {
        let mut off = 0;
        let deadline = Instant::now() + Duration::from_secs(3);
        while off < data.len() {
            assert!(Instant::now() < deadline, "timed out writing fd");
            let n = unsafe { write(fd, data[off..].as_ptr() as *const c_void, data.len() - off) };
            if n > 0 {
                off += n as usize;
            } else {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }

    #[test]
    fn rfc6455_sha1_and_accept_vector() {
        // RFC 6455 Section 1.3 test vector
        assert_eq!(
            compute_ws_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn token_generation_and_validation() {
        let t1 = generate_token();
        let t2 = generate_token();
        assert_eq!(t1.len(), 32);
        assert!(is_valid_token(&t1));
        assert!(is_valid_token(&t2));
        assert_ne!(t1, t2);
        assert!(!is_valid_token("too-short"));
        assert!(!is_valid_token("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")); // uppercase rejected
        assert!(!is_valid_token("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")); // non-hex rejected
    }

    #[test]
    fn discord_login_pre_dial_target_matching() {
        let targets = pre_dial_targets_for_url("https://discord.com/login?redirect_to=%2Fapp");
        assert_eq!(targets.len(), 1);
        assert_eq!(
            targets[0].ws_url,
            "wss://remote-auth-gateway.discord.gg/?v=2"
        );
        assert_eq!(targets[0].origin, "https://discord.com");

        assert_eq!(pre_dial_targets_for_url("https://ptb.discord.com/login").len(), 1);
        assert_eq!(pre_dial_targets_for_url("https://discord.com/channels/@me").len(), 0);
        assert_eq!(pre_dial_targets_for_url("https://example.com/login").len(), 0);
    }

    #[test]
    fn handoff_pool_pre_dial_ping_pong_take_and_bidirectional_pump() {
        let allow_all: EgressCheckFn = Arc::new(|_| true);
        let (ws_url, server_handle) = spawn_mock_ws_server(|mut stream| {
            // 1. Send Discord-like hello immediately + a Ping to verify auto-Pong!
            let hello = br#"{"op":"hello","timeout_ms":120000,"heartbeat_interval":41250}"#;
            stream
                .write_all(&encode_server_ws_frame(WS_OP_TEXT, hello))
                .unwrap();
            stream
                .write_all(&encode_server_ws_frame(WS_OP_PING, b"keepalive"))
                .unwrap();
            stream.flush().unwrap();

            // 2. Verify stomp-edge automatically replied with a masked Pong.
            let pong = read_client_ws_frame(&mut stream);
            assert_eq!(pong.opcode, WS_OP_PONG);
            assert_eq!(pong.payload, b"keepalive");

            // 3. Wait for client's `init` frame relayed through edge_fd.
            let init = read_client_ws_frame(&mut stream);
            assert_eq!(init.opcode, WS_OP_TEXT);
            assert_eq!(init.payload, br#"{"op":"init","encoded_public_key":"PUBKEY"}"#);

            // 4. Send `nonce_proof` back to client through edge_fd.
            let nonce = br#"{"op":"nonce_proof","encrypted_nonce":"NONCE123"}"#;
            stream
                .write_all(&encode_server_ws_frame(WS_OP_TEXT, nonce))
                .unwrap();
            stream.flush().unwrap();

            // 5. Expect clean close when client closes fd.
            let close_frame = read_client_ws_frame(&mut stream);
            assert_eq!(close_frame.opcode, WS_OP_CLOSE);
        });

        let pool = WsHandoffPool::default();
        let ann = pool
            .pre_dial(
                &ws_url,
                "https://discord.com",
                Some("TestUA/1.0"),
                Some(&allow_all),
                Duration::from_secs(2),
                Duration::from_millis(500),
            )
            .expect("pre_dial");

        assert!(is_valid_token(&ann.token));
        assert_eq!(ann.buffered_frames.len(), 1);
        assert_eq!(ann.buffered_frames[0].opcode, WS_OP_TEXT);
        assert!(String::from_utf8_lossy(&ann.buffered_frames[0].payload).contains("\"hello\""));

        // Verify JSON encoding includes expected fields.
        let json_str = String::from_utf8(ann.to_json_bytes()).unwrap();
        assert!(json_str.contains(&ann.token));
        assert!(json_str.contains("\"bufferedFrames\""));
        assert!(json_str.contains("\\\"hello\\\""));

        // Claim the live socket via take_fd (single-use).
        let fd = pool.take_fd(&ann.token).expect("first take_fd succeeds");
        assert!(pool.take_fd(&ann.token).is_err(), "second take_fd must fail");

        // Send `init` over the 5-byte wire framing into edge_fd.
        let init_msg = br#"{"op":"init","encoded_public_key":"PUBKEY"}"#;
        write_all_fd(fd, &encode_handoff_wire_frame(WS_OP_TEXT, init_msg));

        // Receive `nonce_proof` (and NOT a duplicate `hello`!).
        let reply = read_handoff_wire_frame(fd);
        assert_eq!(reply.opcode, WS_OP_TEXT);
        assert_eq!(
            reply.payload,
            br#"{"op":"nonce_proof","encrypted_nonce":"NONCE123"}"#
        );

        // Closing holyWisp's fd must cleanly close the upstream WS session.
        unsafe {
            let _ = close(fd);
        }
        server_handle.join().expect("server thread cleanly joined");
    }

    #[test]
    fn handoff_pool_ttl_expiry_and_cap() {
        let allow_all: EgressCheckFn = Arc::new(|_| true);

        // 1. TTL expiry test
        let (ws_url, server_handle) = spawn_mock_ws_server(|mut stream| {
            let _ = stream.write_all(&encode_server_ws_frame(WS_OP_TEXT, b"hi"));
            let _ = stream.flush();
            std::thread::sleep(Duration::from_millis(120));
        });
        let short_pool = WsHandoffPool::new(Duration::from_millis(40), 4);
        let ann = short_pool
            .pre_dial(
                &ws_url,
                "https://discord.com",
                None,
                Some(&allow_all),
                Duration::from_secs(2),
                Duration::from_millis(20),
            )
            .expect("pre_dial");
        std::thread::sleep(Duration::from_millis(60));
        assert!(
            short_pool.take_fd(&ann.token).is_err(),
            "expired token must fail"
        );
        server_handle.join().unwrap();

        // 2. Max entries cap test (cap = 2, insert 3 -> len stays <= 2)
        let capped_pool = WsHandoffPool::new(Duration::from_secs(10), 2);
        let mut servers = Vec::new();
        for _ in 0..3 {
            let (u, h) = spawn_mock_ws_server(|mut s| {
                let _ = s.write_all(&encode_server_ws_frame(WS_OP_TEXT, b"ok"));
                std::thread::sleep(Duration::from_millis(80));
            });
            let _ = capped_pool
                .pre_dial(
                    &u,
                    "https://discord.com",
                    None,
                    Some(&allow_all),
                    Duration::from_secs(2),
                    Duration::from_millis(20),
                )
                .expect("pre_dial");
            servers.push(h);
        }
        assert_eq!(capped_pool.len(), 2);
        capped_pool.shutdown_all();
        for h in servers {
            let _ = h.join();
        }
    }
}
