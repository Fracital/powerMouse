//! Pure-Rust Discord Remote Auth v2 QR handshake, ISO 18004 Version 5-L SVG
//! encoder, and single-use instant login shell injector.
//!
//! Never caches keys or QR sessions across requests (`single_use = true`).

use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine as _;
use pkcs8::{EncodePrivateKey, EncodePublicKey};
use rsa::{Oaep, RsaPrivateKey};
use rsa::sha2::{Digest, Sha256};

use crate::fetch::EgressCheckFn;
use crate::ws_handoff::{LiveWsConn, WsFrame, WsHandoffAnnouncement, WsHandoffPool, WS_OP_TEXT};

const DISCORD_RA_WS: &str = "wss://remote-auth-gateway.discord.gg/?v=2";
const RSA_POOL_CAP: usize = 4;
const KEY_BITS: usize = 2048;

#[derive(Clone)]
struct EphemeralRsaKey {
    priv_key: Arc<RsaPrivateKey>,
    spki_b64: String,
    pkcs8_b64: String,
}

fn qr_err(prefix: &str, e: impl std::fmt::Display) -> String {
    use std::fmt::Write as _;
    let mut msg = String::with_capacity(prefix.len() + 2 + 48);
    msg.push_str(prefix);
    msg.push_str(": ");
    let _ = write!(msg, "{e}");
    msg
}

fn generate_rsa_key() -> Result<EphemeralRsaKey, String> {
    let mut rng = rand::thread_rng();
    let priv_key = RsaPrivateKey::new(&mut rng, KEY_BITS)
        .map_err(|e| qr_err("rsa keygen failed", e))?;
    let spki = priv_key
        .to_public_key()
        .to_public_key_der()
        .map_err(|e| qr_err("spki der failed", e))?;
    let pkcs8 = priv_key
        .to_pkcs8_der()
        .map_err(|e| qr_err("pkcs8 der failed", e))?;
    Ok(EphemeralRsaKey {
        priv_key: Arc::new(priv_key),
        spki_b64: B64_STD.encode(spki.as_bytes()),
        pkcs8_b64: B64_STD.encode(pkcs8.as_bytes()),
    })
}

struct RsaKeyPool {
    mu: Arc<(Mutex<VecDeque<EphemeralRsaKey>>, Condvar)>,
}

impl RsaKeyPool {
    fn global() -> &'static Self {
        static POOL: OnceLock<RsaKeyPool> = OnceLock::new();
        POOL.get_or_init(|| {
            let mu = Arc::new((Mutex::new(VecDeque::with_capacity(RSA_POOL_CAP)), Condvar::new()));
            let bg = mu.clone();
            let _ = std::thread::Builder::new()
                .name("stomp-rsa-pool".into())
                .spawn(move || {
                    let (lock, cv) = &*bg;
                    loop {
                        let need = {
                            let mut q = lock.lock().unwrap_or_else(|e| e.into_inner());
                            while q.len() >= RSA_POOL_CAP {
                                q = cv.wait(q).unwrap_or_else(|e| e.into_inner());
                            }
                            q.len() < RSA_POOL_CAP
                        };
                        if !need {
                            continue;
                        }
                        if let Ok(key) = generate_rsa_key() {
                            let mut q = lock.lock().unwrap_or_else(|e| e.into_inner());
                            if q.len() < RSA_POOL_CAP {
                                q.push_back(key);
                            }
                        } else {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                });
            Self { mu }
        })
    }

    fn pop(&self) -> Result<EphemeralRsaKey, String> {
        let (lock, cv) = &*self.mu;
        let maybe = {
            let mut q = lock.lock().unwrap_or_else(|e| e.into_inner());
            let k = q.pop_front();
            cv.notify_one();
            k
        };
        match maybe {
            Some(k) => Ok(k),
            None => generate_rsa_key(),
        }
    }
}

/// Kick off background ephemeral RSA-2048 generation early (during library init).
pub fn warm_rsa_pool() {
    let _ = RsaKeyPool::global();
}

// ---------------------------------------------------------------------------
// Minimal JSON string / integer extractors (zero serde dependency)
// ---------------------------------------------------------------------------

fn find_json_key_value<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let hb = json.as_bytes();
    let kb = key.as_bytes();
    let klen = kb.len();
    let pat_len = klen + 2;
    if hb.len() < pat_len {
        return None;
    }
    let mut i = 0usize;
    let end = hb.len() - pat_len;
    let pos = loop {
        if i > end {
            return None;
        }
        if hb[i] == b'"' && hb[i + 1 + klen] == b'"' && &hb[i + 1..i + 1 + klen] == kb {
            break i;
        }
        i += 1;
    };
    let rest = &json[pos + pat_len..];
    let colon = rest.find(':')?;
    Some(rest[colon + 1..].trim_ascii_start())
}

fn json_extract_str(json: &str, key: &str) -> Option<String> {
    let after = find_json_key_value(json, key)?;
    if !after.starts_with('"') {
        return None;
    }
    let bytes = after.as_bytes();
    let mut i = 1usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Some(after[1..i].to_owned());
        }
        if b == b'\\' {
            break;
        }
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    let mut out = String::with_capacity(i + 16);
    out.push_str(&after[1..i]);
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Some(out);
        }
        if b == b'\\' && i + 1 < bytes.len() {
            let esc = bytes[i + 1];
            match esc {
                b'"' => out.push('"'),
                b'\\' => out.push('\\'),
                b'/' => out.push('/'),
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                _ => out.push(esc as char),
            }
            i += 2;
        } else {
            let ch = after[i..].chars().next()?;
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    None
}

fn json_extract_u64(json: &str, key: &str) -> Option<u64> {
    let after = find_json_key_value(json, key)?;
    let end = after
        .as_bytes()
        .iter()
        .position(|b| !b.is_ascii_digit())
        .unwrap_or(after.len());
    after[..end].parse::<u64>().ok()
}

// ---------------------------------------------------------------------------
// Live Discord Remote Auth v2 Pre-Dial Handshake
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct DiscordQrSession {
    pub announcement: WsHandoffAnnouncement,
    pub fingerprint: String,
    pub pkcs8_b64: String,
    pub qr_svg: String,
    pub heartbeat_ms: u64,
    pub timeout_ms: u64,
}

pub fn pre_dial_discord_qr(
    pool: &WsHandoffPool,
    origin: &str,
    user_agent: Option<&str>,
    egress_check: Option<&EgressCheckFn>,
    timeout: Duration,
) -> Result<DiscordQrSession, String> {
    let deadline = Instant::now() + timeout;
    let key = RsaKeyPool::global().pop()?;

    let rem = deadline.saturating_duration_since(Instant::now());
    let mut conn = LiveWsConn::dial(DISCORD_RA_WS, origin, user_agent, egress_check, rem)?;

    // 1. Read hello
    let hello = conn.recv_frame(deadline)?;
    let hello_str = match std::str::from_utf8(&hello.payload) {
        Ok(s) => std::borrow::Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(&hello.payload),
    };
    if json_extract_str(&hello_str, "op").as_deref() != Some("hello") {
        return Err("expected discord remote-auth hello".into());
    }
    let heartbeat_ms = json_extract_u64(&hello_str, "heartbeat_interval").unwrap_or(41_250);
    let timeout_ms = json_extract_u64(&hello_str, "timeout_ms").unwrap_or(120_000);

    // 2. Send init with ephemeral SPKI public key
    const INIT_PREFIX: &str = "{\"op\":\"init\",\"encoded_public_key\":\"";
    const INIT_SUFFIX: &str = "\"}";
    let mut init_msg = String::with_capacity(INIT_PREFIX.len() + key.spki_b64.len() + INIT_SUFFIX.len());
    init_msg.push_str(INIT_PREFIX);
    init_msg.push_str(&key.spki_b64);
    init_msg.push_str(INIT_SUFFIX);
    conn.send_text(&init_msg)?;

    // 3. Read nonce_proof -> RSA-OAEP-SHA256 decrypt -> base64url(SHA256(nonce))
    let nonce_frame = conn.recv_frame(deadline)?;
    let nonce_str = match std::str::from_utf8(&nonce_frame.payload) {
        Ok(s) => std::borrow::Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(&nonce_frame.payload),
    };
    if json_extract_str(&nonce_str, "op").as_deref() != Some("nonce_proof") {
        return Err("expected discord remote-auth nonce_proof".into());
    }
    let enc_nonce_b64 = json_extract_str(&nonce_str, "encrypted_nonce")
        .ok_or_else(|| "missing encrypted_nonce".to_owned())?;
    let enc_nonce = B64_STD
        .decode(enc_nonce_b64.as_bytes())
        .map_err(|e| qr_err("bad encrypted_nonce b64", e))?;
    let decrypted = key
        .priv_key
        .decrypt(Oaep::new::<Sha256>(), &enc_nonce)
        .map_err(|e| qr_err("rsa oaep decrypt failed", e))?;
    let digest = Sha256::digest(&decrypted);
    let proof = B64_URL.encode(digest);
    let mut proof_msg = String::with_capacity(32 + proof.len());
    proof_msg.push_str("{\"op\":\"nonce_proof\",\"proof\":\"");
    proof_msg.push_str(&proof);
    proof_msg.push_str("\"}");
    conn.send_text(&proof_msg)?;

    // 4. Read pending_remote_init -> fingerprint
    let pending_frame = conn.recv_frame(deadline)?;
    let pending_str = match std::str::from_utf8(&pending_frame.payload) {
        Ok(s) => std::borrow::Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(&pending_frame.payload),
    };
    if json_extract_str(&pending_str, "op").as_deref() != Some("pending_remote_init") {
        return Err("expected discord remote-auth pending_remote_init".into());
    }
    let fingerprint = json_extract_str(&pending_str, "fingerprint")
        .filter(|s| !s.is_empty() && s.len() <= 80)
        .ok_or_else(|| "missing fingerprint".to_owned())?;

    let mut ra_url = String::with_capacity(23 + fingerprint.len());
    ra_url.push_str("https://discord.com/ra/");
    ra_url.push_str(&fingerprint);
    let qr_svg =
        encode_qr_svg(&ra_url).ok_or_else(|| "failed to encode QR version 5-L".to_owned())?;

    let mut preauth_frame = String::with_capacity(112 + fingerprint.len());
    preauth_frame.push_str("{\"op\":\"pending_remote_init\",\"fingerprint\":\"");
    preauth_frame.push_str(&fingerprint);
    preauth_frame.push_str("\",\"heartbeat_interval\":");
    {
        let mut n = heartbeat_ms;
        if n == 0 {
            preauth_frame.push('0');
        } else {
            let mut buf = [0u8; 20];
            let mut pos = 20usize;
            while n > 0 {
                pos -= 1;
                buf[pos] = b'0' + (n % 10) as u8;
                n /= 10;
            }
            // SAFETY: buf[pos..20] contains only ASCII digits.
            preauth_frame.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..20]) });
        }
    }
    preauth_frame.push_str(",\"stomp_preauth\":true}");
    let seeded = vec![WsFrame {
        opcode: WS_OP_TEXT,
        payload: preauth_frame.into_bytes(),
    }];

    let announcement = pool.register_live_ws(conn, DISCORD_RA_WS, origin, seeded)?;
    Ok(DiscordQrSession {
        announcement,
        fingerprint,
        pkcs8_b64: key.pkcs8_b64,
        qr_svg,
        heartbeat_ms,
        timeout_ms,
    })
}

// ---------------------------------------------------------------------------
// Pure-Rust ISO 18004 QR Code Version 5-L (37x37) Byte-Mode Encoder
// ---------------------------------------------------------------------------

const QR_SIZE: usize = 37;
const QR_DATA_CW: usize = 108;
const QR_ECC_CW: usize = 26;
const QR_TOTAL_CW: usize = QR_DATA_CW + QR_ECC_CW;

#[inline]
fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut r = 0u8;
    while b != 0 {
        if (b & 1) != 0 {
            r ^= a;
        }
        let hi = a & 0x80;
        a <<= 1;
        if hi != 0 {
            a ^= 0x1d;
        }
        b >>= 1;
    }
    r
}

fn gf_pow2(exp: usize) -> u8 {
    let mut v = 1u8;
    for _ in 0..exp {
        v = gf_mul(v, 2);
    }
    v
}

fn rs_generator(degree: usize) -> Vec<u8> {
    let mut g = vec![1u8];
    for i in 0..degree {
        let root = gf_pow2(i);
        let mut next = vec![0u8; g.len() + 1];
        for (idx, &coeff) in g.iter().enumerate() {
            next[idx] ^= coeff;
            next[idx + 1] ^= gf_mul(coeff, root);
        }
        g = next;
    }
    g
}

fn rs_encode(data: &[u8], ecc_len: usize) -> Vec<u8> {
    let gen = rs_generator(ecc_len);
    let mut rem = vec![0u8; ecc_len];
    for &b in data {
        let factor = b ^ rem[0];
        rem.rotate_left(1);
        rem[ecc_len - 1] = 0;
        for j in 0..ecc_len {
            rem[j] ^= gf_mul(gen[j + 1], factor);
        }
    }
    rem
}

fn encode_data_codewords_v5l(payload: &[u8]) -> Option<Vec<u8>> {
    if payload.len() > 106 {
        return None;
    }
    let mut bits: Vec<bool> = Vec::with_capacity(QR_DATA_CW * 8);
    let push_bits = |bits: &mut Vec<bool>, val: u32, width: usize| {
        for shift in (0..width).rev() {
            bits.push(((val >> shift) & 1) != 0);
        }
    };
    // Byte mode indicator (0100) + 8-bit character count.
    push_bits(&mut bits, 0b0100, 4);
    push_bits(&mut bits, payload.len() as u32, 8);
    for &b in payload {
        push_bits(&mut bits, b as u32, 8);
    }
    // Terminator (up to 4 zero bits) and byte alignment.
    let term = (QR_DATA_CW * 8 - bits.len()).min(4);
    push_bits(&mut bits, 0, term);
    while bits.len() % 8 != 0 {
        bits.push(false);
    }
    let mut codewords = Vec::with_capacity(QR_DATA_CW);
    for chunk in bits.chunks_exact(8) {
        let mut cw = 0u8;
        for &bit in chunk {
            cw = (cw << 1) | (bit as u8);
        }
        codewords.push(cw);
    }
    let pads = [0xec, 0x11];
    let mut p = 0usize;
    while codewords.len() < QR_DATA_CW {
        codewords.push(pads[p & 1]);
        p ^= 1;
    }
    Some(codewords)
}

fn build_qr_v5l_matrix(data: &str) -> Option<[[bool; QR_SIZE]; QR_SIZE]> {
    let data_cw = encode_data_codewords_v5l(data.as_bytes())?;
    let ecc_cw = rs_encode(&data_cw, QR_ECC_CW);
    let mut all_cw = Vec::with_capacity(QR_TOTAL_CW);
    all_cw.extend_from_slice(&data_cw);
    all_cw.extend_from_slice(&ecc_cw);

    // Function module reservation grid.
    let mut fixed = [[false; QR_SIZE]; QR_SIZE];
    let mut base = [[false; QR_SIZE]; QR_SIZE];

    let mut set_fixed = |x: usize, y: usize, val: bool| {
        if x < QR_SIZE && y < QR_SIZE {
            fixed[y][x] = true;
            base[y][x] = val;
        }
    };

    // Finder patterns (7x7) + 1-module white separators at 3 corners.
    for &(ox, oy) in &[(0isize, 0isize), (QR_SIZE as isize - 7, 0), (0, QR_SIZE as isize - 7)] {
        for dy in -1..=7 {
            for dx in -1..=7 {
                let x = ox + dx;
                let y = oy + dy;
                if x < 0 || y < 0 || x >= QR_SIZE as isize || y >= QR_SIZE as isize {
                    continue;
                }
                let in_finder = (0..=6).contains(&dx) && (0..=6).contains(&dy);
                let dark = if in_finder {
                    dx == 0
                        || dx == 6
                        || dy == 0
                        || dy == 6
                        || ((2..=4).contains(&dx) && (2..=4).contains(&dy))
                } else {
                    false
                };
                set_fixed(x as usize, y as usize, dark);
            }
        }
    }

    // Single Version 5 alignment pattern centered at (30, 30).
    for dy in -2isize..=2 {
        for dx in -2isize..=2 {
            let dark = dx.abs() == 2 || dy.abs() == 2 || (dx == 0 && dy == 0);
            set_fixed((30 + dx) as usize, (30 + dy) as usize, dark);
        }
    }

    // Timing patterns.
    for i in 8..(QR_SIZE - 8) {
        let dark = (i & 1) == 0;
        set_fixed(i, 6, dark);
        set_fixed(6, i, dark);
    }

    // Reserve format information cells + always-dark module at (8, 4*5+9 = 29).
    for i in 0..=8 {
        if i != 6 {
            set_fixed(8, i, false);
            set_fixed(i, 8, false);
        }
    }
    for i in (QR_SIZE - 8)..QR_SIZE {
        set_fixed(i, 8, false);
    }
    for i in (QR_SIZE - 7)..QR_SIZE {
        set_fixed(8, i, false);
    }
    set_fixed(8, 29, true);

    // Place data + ECC bits (plus 7 remainder zero bits) in upward/downward 2-column zigzags.
    let total_bits = QR_TOTAL_CW * 8 + 7;
    let bit_at = |idx: usize| -> bool {
        if idx >= QR_TOTAL_CW * 8 {
            return false;
        }
        ((all_cw[idx >> 3] >> (7 - (idx & 7))) & 1) != 0
    };
    let mut data_modules = [[false; QR_SIZE]; QR_SIZE];
    let mut bi = 0usize;
    let mut col = (QR_SIZE - 1) as isize;
    let mut upward = true;
    while col > 0 {
        if col == 6 {
            col -= 1;
        }
        for step in 0..QR_SIZE {
            let y = if upward { QR_SIZE - 1 - step } else { step };
            for dx in 0..2 {
                let x = (col - dx) as usize;
                if !fixed[y][x] {
                    if bi < total_bits {
                        data_modules[y][x] = bit_at(bi);
                        bi += 1;
                    }
                }
            }
        }
        upward = !upward;
        col -= 2;
    }

    let mask_bit = |mask: u8, x: usize, y: usize| -> bool {
        match mask {
            0 => (x + y) % 2 == 0,
            1 => y % 2 == 0,
            2 => x % 3 == 0,
            3 => (x + y) % 3 == 0,
            4 => ((y / 2) + (x / 3)) % 2 == 0,
            5 => ((x * y) % 2) + ((x * y) % 3) == 0,
            6 => (((x * y) % 2) + ((x * y) % 3)) % 2 == 0,
            _ => (((x + y) % 2) + ((x * y) % 3)) % 2 == 0,
        }
    };

    let format_bits = |mask: u8| -> u16 {
        // Error correction level L = 0b01
        let data5 = (0b01u16 << 3) | (mask as u16 & 7);
        let mut d = data5 << 10;
        for shift in (10..=14).rev() {
            if (d & (1 << shift)) != 0 {
                d ^= 0x537 << (shift - 10);
            }
        }
        ((data5 << 10) | d) ^ 0x5412
    };

    let apply_mask = |mask: u8| -> [[bool; QR_SIZE]; QR_SIZE] {
        let mut m = base;
        for y in 0..QR_SIZE {
            for x in 0..QR_SIZE {
                if !fixed[y][x] {
                    m[y][x] = data_modules[y][x] ^ mask_bit(mask, x, y);
                }
            }
        }
        let fmt = format_bits(mask);
        let fb = |bit: usize| -> bool { ((fmt >> bit) & 1) != 0 };
        // Top-left format strip (bit 14 MSB down to bit 0 LSB).
        let tl_coords: [(usize, usize); 15] = [
            (8, 0),
            (8, 1),
            (8, 2),
            (8, 3),
            (8, 4),
            (8, 5),
            (8, 7),
            (8, 8),
            (7, 8),
            (5, 8),
            (4, 8),
            (3, 8),
            (2, 8),
            (1, 8),
            (0, 8),
        ];
        for (bit, &(x, y)) in tl_coords.iter().enumerate() {
            m[y][x] = fb(bit);
        }
        // Bottom-left (bits 14..=8) and top-right (bits 7..=0).
        for bit in 8..=14 {
            m[QR_SIZE - 1 - (14 - bit)][8] = fb(bit);
        }
        for bit in 0..=7 {
            m[8][QR_SIZE - 1 - bit] = fb(bit);
        }
        m
    };

    let mut best_mask = 0u8;
    let mut best_score = u32::MAX;
    let mut best_mat = apply_mask(0);
    for mask in 0..8u8 {
        let candidate = apply_mask(mask);
        let score = qr_penalty(&candidate);
        if score < best_score {
            best_score = score;
            best_mask = mask;
            best_mat = candidate;
        }
    }
    let _ = best_mask;
    Some(best_mat)
}

fn qr_penalty(m: &[[bool; QR_SIZE]; QR_SIZE]) -> u32 {
    let mut score = 0u32;
    let mut dark = 0u32;
    // Rule 1: 5+ consecutive same-color modules in rows/cols + count dark modules.
    for r in 0..QR_SIZE {
        let mut run_c = m[r][0];
        let mut run_len = 0u32;
        for c in 0..QR_SIZE {
            let v = m[r][c];
            if v {
                dark += 1;
            }
            if v == run_c {
                run_len += 1;
            } else {
                if run_len >= 5 {
                    score += 3 + (run_len - 5);
                }
                run_c = v;
                run_len = 1;
            }
        }
        if run_len >= 5 {
            score += 3 + (run_len - 5);
        }
    }
    for c in 0..QR_SIZE {
        let mut run_c = m[0][c];
        let mut run_len = 0u32;
        for r in 0..QR_SIZE {
            let v = m[r][c];
            if v == run_c {
                run_len += 1;
            } else {
                if run_len >= 5 {
                    score += 3 + (run_len - 5);
                }
                run_c = v;
                run_len = 1;
            }
        }
        if run_len >= 5 {
            score += 3 + (run_len - 5);
        }
    }
    // Rule 2: 2x2 blocks of identical color.
    for r in 0..(QR_SIZE - 1) {
        for c in 0..(QR_SIZE - 1) {
            let v = m[r][c];
            if v == m[r][c + 1] && v == m[r + 1][c] && v == m[r + 1][c + 1] {
                score += 3;
            }
        }
    }
    // Rule 3: 1:1:3:1:1 finder-like ratio with 4 light modules on one side.
    const P1: [bool; 11] = [
        true, false, true, true, true, false, true, false, false, false, false,
    ];
    const P2: [bool; 11] = [
        false, false, false, false, true, false, true, true, true, false, true,
    ];
    for r in 0..QR_SIZE {
        for c in 0..=(QR_SIZE - 11) {
            if (0..11).all(|k| m[r][c + k] == P1[k]) || (0..11).all(|k| m[r][c + k] == P2[k]) {
                score += 40;
            }
            if (0..11).all(|k| m[c + k][r] == P1[k]) || (0..11).all(|k| m[c + k][r] == P2[k]) {
                score += 40;
            }
        }
    }
    // Rule 4: dark ratio deviation from 50%.
    let pct = (dark * 100) / (QR_SIZE * QR_SIZE) as u32;
    let prev5 = (pct / 5) * 5;
    let next5 = prev5 + 5;
    let diff = (prev5 as i32 - 50).abs().min((next5 as i32 - 50).abs()) as u32;
    score += (diff / 5) * 10;
    score
}

/// Render a crisp SVG for `data` (<= 106 UTF-8 bytes) with 4-module white quiet zone.
pub fn encode_qr_svg(data: &str) -> Option<String> {
    #[inline]
    fn push_lt100(out: &mut String, n: usize) {
        if n >= 10 {
            out.push((b'0' + (n / 10) as u8) as char);
        }
        out.push((b'0' + (n % 10) as u8) as char);
    }
    let m = build_qr_v5l_matrix(data)?;
    let mut out = String::with_capacity(5120);
    out.push_str("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"-4 -4 45 45\" width=\"176\" height=\"176\" shape-rendering=\"crispEdges\" data-ready-qr=\"1\" role=\"img\" aria-label=\"Scan with Discord mobile app\"><rect x=\"-4\" y=\"-4\" width=\"45\" height=\"45\" rx=\"2\" fill=\"#ffffff\"/><path d=\"");
    for (y, row) in m.iter().enumerate() {
        let mut x = 0usize;
        while x < QR_SIZE {
            if row[x] {
                let start = x;
                while x < QR_SIZE && row[x] {
                    x += 1;
                }
                let w = x - start;
                out.push('M');
                push_lt100(&mut out, start);
                out.push(',');
                push_lt100(&mut out, y);
                out.push('h');
                push_lt100(&mut out, w);
                out.push_str("v1h-");
                push_lt100(&mut out, w);
                out.push('z');
            } else {
                x += 1;
            }
        }
    }
    out.push_str("\" fill=\"#111214\"/></svg>");
    Some(out)
}

// ---------------------------------------------------------------------------
// Instant Discord /login QR Shell Injector
// ---------------------------------------------------------------------------

fn escape_js_str(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let repl = match bytes[i] {
            b'\\' => "\\\\",
            b'"' => "\\\"",
            b'\'' => "\\'",
            b'<' => "\\u003c",
            b'>' => "\\u003e",
            b'&' => "\\u0026",
            b'\n' => "\\n",
            b'\r' => "\\r",
            _ => {
                i += 1;
                continue;
            }
        };
        if i > start {
            out.push_str(&s[start..i]);
        }
        out.push_str(repl);
        i += 1;
        start = i;
    }
    if start < bytes.len() {
        out.push_str(&s[start..]);
    }
    out
}

fn escape_html_attr(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let repl = match bytes[i] {
            b'&' => "&amp;",
            b'"' => "&quot;",
            b'<' => "&lt;",
            b'>' => "&gt;",
            b'\'' => "&#39;",
            _ => {
                i += 1;
                continue;
            }
        };
        if i > start {
            out.push_str(&s[start..i]);
        }
        out.push_str(repl);
        i += 1;
        start = i;
    }
    if start < bytes.len() {
        out.push_str(&s[start..]);
    }
    out
}

fn find_ascii_ci(haystack: &[u8], start: usize, needle: &[u8]) -> Option<usize> {
    let nlen = needle.len();
    if nlen == 0 || start + nlen > haystack.len() {
        return None;
    }
    let end = haystack.len() - nlen;
    let n0 = needle[0];
    let mut i = start;
    if !n0.is_ascii_alphabetic() {
        while i <= end {
            let rel = haystack[i..=end].iter().position(|&b| b == n0)?;
            let pos = i + rel;
            if haystack[pos..pos + nlen].eq_ignore_ascii_case(needle) {
                return Some(pos);
            }
            i = pos + 1;
        }
        return None;
    }
    let n0_lo = n0 | 32;
    while i <= end {
        if (haystack[i] | 32) == n0_lo && haystack[i..i + nlen].eq_ignore_ascii_case(needle) {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// Extract the CSP `nonce` attribute value from the first `<script ... nonce="...">`
/// or `<style ... nonce="...">` element in the HTML document.
pub fn extract_csp_nonce(html: &str) -> Option<String> {
    let bytes = html.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let Some(rel_lt) = bytes[i..].iter().position(|&b| b == b'<') else {
            break;
        };
        let pos = i + rel_lt;
        let rem = &bytes[pos..];
        let mut is_script = false;
        let mut is_style = false;
        if rem.len() >= 7 && (rem[1] | 32) == b's' {
            if rem.len() >= 8
                && (rem[2] | 32) == b'c'
                && (rem[3] | 32) == b'r'
                && (rem[4] | 32) == b'i'
                && (rem[5] | 32) == b'p'
                && (rem[6] | 32) == b't'
                && (rem[7].is_ascii_whitespace() || rem[7] == b'>')
            {
                is_script = true;
            } else if (rem[2] | 32) == b't'
                && (rem[3] | 32) == b'y'
                && (rem[4] | 32) == b'l'
                && (rem[5] | 32) == b'e'
                && (rem[6].is_ascii_whitespace() || rem[6] == b'>')
            {
                is_style = true;
            }
        }
        if !is_script && !is_style {
            i = pos + 1;
            continue;
        }
        let mut cur = pos + if is_script { 7 } else { 6 };
        let mut quote: u8 = 0;
        let mut tag_end = None;
        while cur < bytes.len() {
            let b = bytes[cur];
            if quote != 0 {
                if b == quote {
                    quote = 0;
                }
            } else if b == b'"' || b == b'\'' {
                quote = b;
            } else if b == b'>' {
                tag_end = Some(cur);
                break;
            }
            cur += 1;
        }
        let Some(end) = tag_end else {
            break;
        };
        let attr_slice = &bytes[pos + if is_script { 7 } else { 6 }..end];
        let mut a = 0usize;
        while a < attr_slice.len() {
            while a < attr_slice.len() && (attr_slice[a].is_ascii_whitespace() || attr_slice[a] == b'/') {
                a += 1;
            }
            if a >= attr_slice.len() {
                break;
            }
            let name_start = a;
            while a < attr_slice.len()
                && !attr_slice[a].is_ascii_whitespace()
                && attr_slice[a] != b'='
                && attr_slice[a] != b'/'
            {
                a += 1;
            }
            let attr_name = &attr_slice[name_start..a];
            while a < attr_slice.len() && attr_slice[a].is_ascii_whitespace() {
                a += 1;
            }
            let mut val_span: Option<(usize, usize)> = None;
            if a < attr_slice.len() && attr_slice[a] == b'=' {
                a += 1;
                while a < attr_slice.len() && attr_slice[a].is_ascii_whitespace() {
                    a += 1;
                }
                if a < attr_slice.len() && (attr_slice[a] == b'"' || attr_slice[a] == b'\'') {
                    let q = attr_slice[a];
                    a += 1;
                    let v_start = a;
                    while a < attr_slice.len() && attr_slice[a] != q {
                        a += 1;
                    }
                    val_span = Some((v_start, a));
                    if a < attr_slice.len() {
                        a += 1;
                    }
                } else {
                    let v_start = a;
                    while a < attr_slice.len() && !attr_slice[a].is_ascii_whitespace() {
                        a += 1;
                    }
                    val_span = Some((v_start, a));
                }
            }
            if attr_name.len() == 5
                && (attr_name[0] | 32) == b'n'
                && (attr_name[1] | 32) == b'o'
                && (attr_name[2] | 32) == b'n'
                && (attr_name[3] | 32) == b'c'
                && (attr_name[4] | 32) == b'e'
            {
                if let Some((vs, ve)) = val_span {
                    let raw_slice = &attr_slice[vs..ve];
                    let raw_nonce = match std::str::from_utf8(raw_slice) {
                        Ok(s) => std::borrow::Cow::Borrowed(s),
                        Err(_) => String::from_utf8_lossy(raw_slice),
                    };
                    let bytes = raw_nonce.as_bytes();
                    let unescaped = if !bytes.contains(&b'&') {
                        raw_nonce.into_owned()
                    } else {
                        let mut out = String::with_capacity(raw_nonce.len());
                        let mut start = 0usize;
                        let mut idx = 0usize;
                        while idx < bytes.len() {
                            if bytes[idx] == b'&' {
                                let rest = &bytes[idx..];
                                let (len, repl): (usize, &str) = if rest.starts_with(b"&amp;") {
                                    (5, "&")
                                } else if rest.starts_with(b"&quot;") {
                                    (6, "\"")
                                } else if rest.starts_with(b"&#39;") {
                                    (5, "'")
                                } else if rest.starts_with(b"&apos;") {
                                    (6, "'")
                                } else {
                                    idx += 1;
                                    continue;
                                };
                                if idx > start {
                                    out.push_str(&raw_nonce[start..idx]);
                                }
                                out.push_str(repl);
                                idx += len;
                                start = idx;
                                continue;
                            }
                            idx += 1;
                        }
                        if start < bytes.len() {
                            out.push_str(&raw_nonce[start..]);
                        }
                        out
                    };
                    let trimmed = unescaped.trim();
                    if !trimmed.is_empty() {
                        return Some(trimmed.to_owned());
                    }
                }
            }
        }
        i = end + 1;
    }
    None
}

/// Build the instant Discord login overlay (`#313338` modal + live `<svg data-ready-qr="1">`)
/// and inject it right into `discord.com/login` HTML so first paint already shows a live QR code.
pub fn inject_discord_qr_shell(html: &[u8], session: &DiscordQrSession) -> Vec<u8> {
    let raw = match std::str::from_utf8(html) {
        Ok(s) => std::borrow::Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(html),
    };
    if raw.contains("stomp-ready-qr-root") {
        return html.to_vec();
    }
    let fp_esc = escape_js_str(&session.fingerprint);
    let pkcs8_esc = escape_js_str(&session.pkcs8_b64);
    let ws_esc = escape_js_str(DISCORD_RA_WS);
    let hb_ms = session.heartbeat_ms.clamp(5_000, 60_000);
    let nonce_attr = extract_csp_nonce(&raw)
        .map(|n| format!(" nonce=\"{}\"", escape_html_attr(&n)))
        .unwrap_or_default();

    let shell = format!(
        r##"<style id="stomp-ready-qr-css"{nonce_attr}>
#stomp-ready-qr-root{{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background-color:#1e2124;background-image:radial-gradient(circle at 20% 20%,#5865f2 0%,transparent 48%),radial-gradient(circle at 80% 80%,#404eed 0%,transparent 52%);font-family:gg sans,Noto Sans,Helvetica Neue,Helvetica,Arial,sans-serif;color:#dbdee1;padding:16px;box-sizing:border-box}}
#stomp-ready-qr-card{{width:min(784px,100%);background:#313338;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.45);padding:32px;display:flex;gap:32px;align-items:center;justify-content:space-between;box-sizing:border-box}}
#stomp-ready-qr-left{{flex:1 1 414px;min-width:0}}
#stomp-ready-qr-left h1{{margin:0 0 8px;font-size:24px;line-height:30px;font-weight:600;color:#f2f3f5;text-align:center}}
#stomp-ready-qr-left .sub{{margin:0 0 20px;font-size:16px;line-height:20px;color:#b5bac1;text-align:center}}
#stomp-ready-qr-left label{{display:block;font-size:12px;font-weight:700;letter-spacing:.02em;text-transform:uppercase;color:#b5bac1;margin:0 0 8px}}
#stomp-ready-qr-left input{{width:100%;height:40px;padding:10px;border:none;border-radius:3px;background:#1e1f22;color:#dbdee1;font-size:16px;margin-bottom:16px;box-sizing:border-box}}
#stomp-ready-qr-left button[type=submit]{{width:100%;height:44px;border:none;border-radius:3px;background:#5865f2;color:#fff;font-size:16px;font-weight:500;cursor:pointer}}
#stomp-ready-qr-right{{flex:0 0 240px;display:flex;flex-direction:column;align-items:center;text-align:center}}
#stomp-ready-qr-box{{width:176px;height:176px;background:#fff;border-radius:6px;padding:8px;display:flex;align-items:center;justify-content:center;margin-bottom:24px;position:relative}}
#stomp-ready-qr-box svg{{width:100%;height:100%;display:block}}
#stomp-ready-qr-right h2{{margin:0 0 8px;font-size:24px;line-height:30px;font-weight:600;color:#f2f3f5}}
#stomp-ready-qr-status{{margin:0;font-size:16px;line-height:20px;color:#b5bac1}}
@media(max-width:720px){{#stomp-ready-qr-right{{display:none}}}}
</style>
<div id="stomp-ready-qr-root" data-ready-qr-shell="1">
  <div id="stomp-ready-qr-card">
    <div id="stomp-ready-qr-left">
      <h1>Welcome back!</h1>
      <p class="sub">We're so excited to see you again!</p>
      <form id="stomp-ready-qr-form">
        <label>Email or Phone Number</label>
        <input type="text" autocomplete="username" />
        <label>Password</label>
        <input type="password" autocomplete="current-password" />
        <button type="submit">Log In</button>
      </form>
    </div>
    <div id="stomp-ready-qr-right">
      <div id="stomp-ready-qr-box">{qr_svg}</div>
      <h2>Log in with QR Code</h2>
      <p id="stomp-ready-qr-status">Scan this with the <strong>Discord mobile app</strong> to log in instantly.</p>
    </div>
  </div>
</div>
<script data-ready-qr-boot="1"{nonce_attr}>
(function(){{
  if(window.__stompDiscordQrBooted)return;
  window.__stompDiscordQrBooted=true;
  var roots=document.querySelectorAll("#stomp-ready-qr-root");
  for(var ri=1;ri<roots.length;ri++){{if(roots[ri].parentNode)roots[ri].parentNode.removeChild(roots[ri]);}}
  var root=roots[0]||null;
  if(!root)return;
  var FP="{fp_esc}",PK="{pkcs8_esc}",WS="{ws_esc}",HB={hb_ms};
  var statusEl=document.getElementById("stomp-ready-qr-status");
  var form=document.getElementById("stomp-ready-qr-form");
  var box=document.getElementById("stomp-ready-qr-box");
  var qrActive=false;
  var preauthAdopted=false;
  var hbTimer=null;
  var fallbackTimer=null;
  var ws=null;
  var wsHandedOff=false;
  var obs=null;
  function transferFormValues(mount){{
    if(!form||!mount)return;
    var srcUser=form.querySelector('input[type="text"],input[type="email"]');
    var srcPass=form.querySelector('input[type="password"]');
    var dstUser=mount.querySelector('form input[name="email"],form input[type="email"],form input[type="text"]');
    var dstPass=mount.querySelector('form input[name="password"],form input[type="password"]');
    var desc=window.HTMLInputElement?Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,"value"):null;
    var setter=desc&&desc.set;
    function fill(dst,src){{
      if(!dst||!src||!src.value)return;
      if(setter)setter.call(dst,src.value);
      else dst.value=src.value;
      try{{dst.dispatchEvent(new Event("input",{{bubbles:true}}));}}catch(e){{}}
      try{{dst.dispatchEvent(new Event("change",{{bubbles:true}}));}}catch(e){{}}
    }}
    fill(dstUser,srcUser);
    fill(dstPass,srcPass);
  }}
  function closeShell(){{
    if(hbTimer){{clearInterval(hbTimer);hbTimer=null;}}
    if(fallbackTimer){{clearTimeout(fallbackTimer);fallbackTimer=null;}}
    if(ws&&!wsHandedOff){{
      try{{if(ws.readyState===0||ws.readyState===1)ws.close(1000,"shell closed");}}catch(e){{}}
    }}
    if(obs){{try{{obs.disconnect();}}catch(e){{}}}}
    if(root&&root.parentNode)root.parentNode.removeChild(root);
    var st=document.getElementById("stomp-ready-qr-css");
    if(st&&st.parentNode)st.parentNode.removeChild(st);
  }}
  function mountReady(mount){{
    if(!mount)return false;
    if(mount.querySelector("form input"))return true;
    if(location&&location.pathname&&location.pathname.indexOf("/login")!==0&&mount.children.length>0)return true;
    if(mount.querySelector("[data-list-id=guildsnav],nav[aria-label]"))return true;
    return false;
  }}
  function tryDismiss(){{
    if(qrActive)return false;
    var mount=document.getElementById("app-mount");
    if(mountReady(mount)){{
      transferFormValues(mount);
      closeShell();
      return true;
    }}
    return false;
  }}
  form&&form.addEventListener("submit",function(e){{
    e.preventDefault();
    if(!tryDismiss())closeShell();
  }});
  var privKeyPromise=null;
  function b64ToBuf(s){{var bin=atob(s.replace(/-/g,"+").replace(/_/g,"/"));var a=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)a[i]=bin.charCodeAt(i);return a;}}
  function bufToB64Url(buf){{var a=new Uint8Array(buf),s="";for(var i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return btoa(s).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");}}
  function bufToB64(buf){{var a=new Uint8Array(buf),s="";for(var i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return btoa(s);}}
  function renderQrSvg(txt){{
    var b=[],d=[];
    for(var i=0;i<txt.length;i++){{var c=txt.charCodeAt(i);if(c<128)b.push(c);else if(c<2048)b.push(192|(c>>6),128|(c&63));else b.push(224|(c>>12),128|((c>>6)&63),128|(c&63));}}
    if(b.length>106)return"";
    var bits=[0,1,0,0];for(var s=7;s>=0;s--)bits.push((b.length>>s)&1);
    for(var i=0;i<b.length;i++)for(var s=7;s>=0;s--)bits.push((b[i]>>s)&1);
    while(bits.length<864&&bits.length%8)bits.push(0);
    for(var i=0;i<4&&bits.length<864;i++)bits.push(0);
    while(bits.length%8)bits.push(0);
    for(var i=0;i<bits.length;i+=8){{var w=0;for(var j=0;j<8;j++)w=(w<<1)|bits[i+j];d.push(w);}}
    for(var p=0;d.length<108;p^=1)d.push(p?17:236);
    var gm=function(a,x){{var r=0;while(x){{if(x&1)r^=a;var h=a&128;a=(a<<1)&255;if(h)a^=29;x>>=1;}}return r;}};
    var g=[1],pw=1;for(var i=0;i<26;i++){{var ng=new Array(g.length+1).fill(0);for(var j=0;j<g.length;j++){{ng[j]^=g[j];ng[j+1]^=gm(g[j],pw);}}g=ng;pw=gm(pw,2);}}
    var e=new Array(26).fill(0);for(var i=0;i<108;i++){{var f=d[i]^e[0];e.shift();e.push(0);for(var j=0;j<26;j++)e[j]^=gm(g[j+1],f);}}
    var cw=d.concat(e),N=37,fx=[],m=[];
    for(var y=0;y<N;y++){{fx.push(new Uint8Array(N));m.push(new Uint8Array(N));}}
    var set=function(x,y,v){{fx[y][x]=1;m[y][x]=v?1:0;}};
    var fnd=function(ox,oy){{for(var dy=-1;dy<=7;dy++)for(var dx=-1;dx<=7;dx++){{var x=ox+dx,y=oy+dy;if(x<0||y<0||x>=N||y>=N)continue;var k=dx>=0&&dx<=6&&dy>=0&&dy<=6&&(dx===0||dx===6||dy===0||dy===6||(dx>=2&&dx<=4&&dy>=2&&dy<=4));set(x,y,k);}}}};
    fnd(0,0);fnd(30,0);fnd(0,30);
    for(var dy=-2;dy<=2;dy++)for(var dx=-2;dx<=2;dx++)set(30+dx,30+dy,Math.max(Math.abs(dx),Math.abs(dy))!==1);
    for(var i=8;i<29;i++){{set(i,6,(i&1)===0);set(6,i,(i&1)===0);}}
    set(8,29,1);
    for(var i=0;i<9;i++){{if(i!==6){{fx[8][i]=1;fx[i][8]=1;}}}}
    for(var i=29;i<N;i++)fx[8][i]=1;for(var i=30;i<N;i++)fx[i][8]=1;
    var bi=0,up=1;
    for(var col=36;col>0;col-=2){{if(col===6)col=5;for(var row=0;row<N;row++){{var y=up?N-1-row:row;for(var c=0;c<2;c++){{var x=col-c;if(!fx[y][x]){{var bit=bi<cw.length*8?((cw[bi>>3]>>(7-(bi&7)))&1):0;m[y][x]=bit^(((y+x)&1)===0?1:0);bi++;}}}}}}up^=1;}}
    var fmt=0b011101111010010,tl=[[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]],tr=[[36,8],[35,8],[34,8],[33,8],[32,8],[31,8],[30,8],[29,8],[8,30],[8,31],[8,32],[8,33],[8,34],[8,35],[8,36]];
    for(var b=0;b<15;b++){{var v=(fmt>>b)&1;m[tl[b][1]][tl[b][0]]=v;m[tr[b][1]][tr[b][0]]=v;}}
    var path="";for(var y=0;y<N;y++){{for(var x=0;x<N;){{if(m[y][x]){{var sx=x;while(x<N&&m[y][x])x++;path+="M"+sx+","+y+"h"+(x-sx)+"v1h-"+(x-sx)+"z";}}else x++;}}}}
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 45 45" width="176" height="176" shape-rendering="crispEdges" data-ready-qr="1" role="img" aria-label="Scan with Discord mobile app"><rect x="-4" y="-4" width="45" height="45" rx="2" fill="#ffffff"/><path d="'+path+'" fill="#111214"/></svg>';
  }}
  function getKey(){{
    if(privKeyPromise)return privKeyPromise;
    privKeyPromise=crypto.subtle.importKey("pkcs8",b64ToBuf(PK),{{name:"RSA-OAEP",hash:"SHA-256"}},false,["decrypt"]);
    return privKeyPromise;
  }}
  async function rsaDecrypt(b64){{
    var k=await getKey();
    var out=await crypto.subtle.decrypt({{name:"RSA-OAEP"}},k,b64ToBuf(b64));
    return new Uint8Array(out);
  }}
  try{{
    ws=new WebSocket(WS);
    ws.onmessage=async function(ev){{
      try{{
        var msg=JSON.parse(String(ev.data||"{{}}"));
        if(msg.op==="pending_remote_init"){{
          if(msg.stomp_preauth)preauthAdopted=true;
          else if(msg.fingerprint&&box){{var s=renderQrSvg("https://discord.com/ra/"+msg.fingerprint);if(s)box.innerHTML=s;}}
          if(!hbTimer)hbTimer=setInterval(function(){{if(ws&&ws.readyState===1)ws.send('{{"op":"heartbeat"}}');}},HB);
        }}else if(msg.op==="hello"){{
          if(!preauthAdopted){{
            var kp=await crypto.subtle.generateKey({{name:"RSA-OAEP",modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:"SHA-256"}},true,["decrypt"]);
            privKeyPromise=Promise.resolve(kp.privateKey);
            var spki=await crypto.subtle.exportKey("spki",kp.publicKey);
            ws.send(JSON.stringify({{op:"init",encoded_public_key:bufToB64(spki)}}));
            var hbi=Number(msg.heartbeat_interval)||HB;
            if(!hbTimer)hbTimer=setInterval(function(){{if(ws&&ws.readyState===1)ws.send('{{"op":"heartbeat"}}');}},hbi);
          }}
        }}else if(msg.op==="nonce_proof"){{
          var dec=await rsaDecrypt(msg.encrypted_nonce);
          var hash=await crypto.subtle.digest("SHA-256",dec);
          ws.send(JSON.stringify({{op:"nonce_proof",proof:bufToB64Url(hash)}}));
        }}else if(msg.op==="pending_ticket"){{
          qrActive=true;
          var info=new TextDecoder().decode(await rsaDecrypt(msg.encrypted_user_payload));
          var parts=info.split(":");
          if(statusEl)statusEl.textContent="Check your phone! Logging in as "+(parts[3]||"Discord user")+"...";
          if(box)box.style.opacity="0.7";
        }}else if(msg.op==="pending_login"){{
          qrActive=true;
          wsHandedOff=true;
          var r=await fetch("https://discord.com/api/v9/users/@me/remote-auth/login",{{method:"POST",headers:{{"Content-Type":"application/json"}},body:JSON.stringify({{ticket:msg.ticket}})}});
          var j=await r.json();
          if(j&&j.encrypted_token){{
            var tok=new TextDecoder().decode(await rsaDecrypt(j.encrypted_token));
            localStorage.setItem("token",JSON.stringify(tok));
            location.replace("https://discord.com/channels/@me");
          }}
        }}else if(msg.op==="finish"){{
          qrActive=true;
          wsHandedOff=true;
        }}else if(msg.op==="cancel"){{
          qrActive=false;
          if(statusEl)statusEl.textContent="Login canceled on mobile. Waiting for full app...";
          setTimeout(closeShell,800);
        }}
      }}catch(err){{}}
    }};
  }}catch(e){{}}
  if(tryDismiss())return;
  obs=new MutationObserver(function(){{tryDismiss();}});
  if(document.body)obs.observe(document.body,{{childList:true,subtree:true}});
  fallbackTimer=setTimeout(function(){{
    if(qrActive)return;
    var mount=document.getElementById("app-mount");
    if(mount&&mount.querySelector("form input")){{
      transferFormValues(mount);
      closeShell();
    }}
  }},6000);
}})();
</script>"##,
        qr_svg = session.qr_svg,
    );

    let bytes = raw.as_bytes();
    if let Some(pos) = find_ascii_ci(bytes, 0, b"<body") {
        if bytes.get(pos + 5).is_some_and(|b| *b == b'>' || b.is_ascii_whitespace()) {
            if let Some(gt) = raw[pos..].find('>') {
                let idx = pos + gt + 1;
                let mut out = String::with_capacity(raw.len() + shell.len());
                out.push_str(&raw[..idx]);
                out.push_str(&shell);
                out.push_str(&raw[idx..]);
                return out.into_bytes();
            }
        }
    }
    let mut out = raw.into_owned();
    out.push_str(&shell);
    out.into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qr_v5l_encoder_builds_valid_37x37_svg() {
        let url = "https://discord.com/ra/testFingerprint123456789012345678901234";
        let m = build_qr_v5l_matrix(url).expect("matrix");
        // Verify top-left, top-right, and bottom-left 7x7 finder outer borders + center.
        for &(ox, oy) in &[(0usize, 0usize), (30, 0), (0, 30)] {
            for k in 0..7 {
                assert!(m[oy][ox + k]);
                assert!(m[oy + 6][ox + k]);
                assert!(m[oy + k][ox]);
                assert!(m[oy + k][ox + 6]);
            }
            assert!(m[oy + 3][ox + 3]);
            assert!(!m[oy + 1][ox + 1]);
        }
        // Dark module at (8, 29) and timing pattern at row/col 6.
        assert!(m[29][8]);
        for i in 8..29 {
            assert_eq!(m[6][i], (i & 1) == 0);
            assert_eq!(m[i][6], (i & 1) == 0);
        }
        // Alignment pattern at (30, 30).
        assert!(m[30][30]);
        assert!(!m[29][29]);
        assert!(m[28][28]);

        let svg = encode_qr_svg(url).expect("svg");
        assert!(svg.contains("data-ready-qr=\"1\""));
        assert!(svg.contains("viewBox=\"-4 -4 45 45\""));
        assert!(svg.len() > 500 && svg.len() < 12_000);
        // Deterministic for identical URL.
        assert_eq!(svg, encode_qr_svg(url).unwrap());
        // Rejects strings over Version 5-L byte capacity (106 bytes).
        assert!(encode_qr_svg(&"a".repeat(107)).is_none());
    }

    #[test]
    fn rs_generator_checks_known_remainder_invariance() {
        let data = encode_data_codewords_v5l(b"HELLO").unwrap();
        assert_eq!(data.len(), QR_DATA_CW);
        let ecc = rs_encode(&data, QR_ECC_CW);
        assert_eq!(ecc.len(), QR_ECC_CW);
        // Dividing data||ecc by generator yields all-zero remainder.
        let mut combined = data;
        combined.extend_from_slice(&ecc);
        assert!(rs_encode(&combined, QR_ECC_CW).iter().all(|&b| b == 0));
    }

    #[test]
    fn pre_dial_discord_qr_runs_full_handshake_against_mock_gateway() {
        use crate::ws_handoff::compute_ws_accept;
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let ws_url = format!("ws://127.0.0.1:{port}/?v=2");

        // Run a mock RFC 6455 Discord gateway speaking hello -> init -> nonce_proof -> pending_remote_init.
        let server_thread = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut req = Vec::new();
            let mut tmp = [0u8; 512];
            while {
                let mut found = false;
                if req.len() >= 4 {
                    let limit = req.len() - 4;
                    let mut pos = 0usize;
                    while pos <= limit {
                        let Some(rel) = req[pos..=limit].iter().position(|&b| b == b'\r') else {
                            break;
                        };
                        let at = pos + rel;
                        if req[at + 1] == b'\n' && req[at + 2] == b'\r' && req[at + 3] == b'\n' {
                            found = true;
                            break;
                        }
                        pos = at + 1;
                    }
                }
                !found
            } {
                let n = s.read(&mut tmp).unwrap();
                req.extend_from_slice(&tmp[..n]);
            }
            let req_str = String::from_utf8_lossy(&req);
            let key = req_str
                .lines()
                .find_map(|l| {
                    l.split_once(':')
                        .filter(|(k, _)| k.trim().eq_ignore_ascii_case("sec-websocket-key"))
                        .map(|(_, v)| v.trim().to_owned())
                })
                .unwrap();
            let accept = compute_ws_accept(&key);
            s.write_all(
                format!(
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                )
                .as_bytes(),
            )
            .unwrap();

            let send_ws = |stream: &mut std::net::TcpStream, msg: &str| {
                let b = msg.as_bytes();
                let mut f = vec![0x81];
                if b.len() < 126 {
                    f.push(b.len() as u8);
                } else {
                    f.push(126);
                    f.extend_from_slice(&(b.len() as u16).to_be_bytes());
                }
                f.extend_from_slice(b);
                stream.write_all(&f).unwrap();
                stream.flush().unwrap();
            };

            let read_ws = |stream: &mut std::net::TcpStream| -> String {
                let mut hdr = [0u8; 2];
                stream.read_exact(&mut hdr).unwrap();
                let len7 = (hdr[1] & 0x7f) as usize;
                let len = if len7 < 126 {
                    len7
                } else {
                    let mut l2 = [0u8; 2];
                    stream.read_exact(&mut l2).unwrap();
                    u16::from_be_bytes(l2) as usize
                };
                let mut mask = [0u8; 4];
                stream.read_exact(&mut mask).unwrap();
                let mut buf = vec![0u8; len];
                stream.read_exact(&mut buf).unwrap();
                let k = u64::from_ne_bytes([
                    mask[0], mask[1], mask[2], mask[3], mask[0], mask[1], mask[2], mask[3],
                ]);
                let mut chunks = buf.chunks_exact_mut(8);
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
                String::from_utf8(buf).unwrap()
            };

            send_ws(&mut s, r#"{"op":"hello","heartbeat_interval":41250,"timeout_ms":120000}"#);
            let init = read_ws(&mut s);
            let spki_b64 = json_extract_str(&init, "encoded_public_key").unwrap();
            let spki_der = B64_STD.decode(spki_b64).unwrap();
            let pub_key =
                <rsa::RsaPublicKey as pkcs8::DecodePublicKey>::from_public_key_der(&spki_der)
                    .unwrap();
            let secret_nonce = b"discord-mock-nonce-bytes";
            let mut rng = rand::thread_rng();
            let enc = pub_key
                .encrypt(&mut rng, Oaep::new::<Sha256>(), secret_nonce)
                .unwrap();
            send_ws(
                &mut s,
                &format!(
                    "{{\"op\":\"nonce_proof\",\"encrypted_nonce\":\"{}\"}}",
                    B64_STD.encode(enc)
                ),
            );
            let proof_msg = read_ws(&mut s);
            let got_proof = json_extract_str(&proof_msg, "proof").unwrap();
            assert_eq!(got_proof, B64_URL.encode(Sha256::digest(secret_nonce)));
            send_ws(
                &mut s,
                r#"{"op":"pending_remote_init","fingerprint":"AbCdEfGhIjKlMnOpQrStUvWxYz1234567890"}"#,
            );
        });

        let allow_loopback: EgressCheckFn = Arc::new(|_| true);
        let key = RsaKeyPool::global().pop().unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut conn = LiveWsConn::dial(
            &ws_url,
            "https://discord.com",
            None,
            Some(&allow_loopback),
            Duration::from_secs(2),
        )
        .unwrap();
        let hello = conn.recv_frame(deadline).unwrap();
        assert!(String::from_utf8_lossy(&hello.payload).contains("hello"));
        conn.send_text(&format!(
            "{{\"op\":\"init\",\"encoded_public_key\":\"{}\"}}",
            key.spki_b64
        ))
        .unwrap();
        let np = conn.recv_frame(deadline).unwrap();
        let np_s = String::from_utf8_lossy(&np.payload);
        let enc_b64 = json_extract_str(&np_s, "encrypted_nonce").unwrap();
        let dec = key
            .priv_key
            .decrypt(Oaep::new::<Sha256>(), &B64_STD.decode(enc_b64).unwrap())
            .unwrap();
        let proof = B64_URL.encode(Sha256::digest(&dec));
        let mut msg = String::with_capacity(proof.len() + 31);
        msg.push_str("{\"op\":\"nonce_proof\",\"proof\":\"");
        msg.push_str(&proof);
        msg.push_str("\"}");
        conn.send_text(&msg).unwrap();
        let pending = conn.recv_frame(deadline).unwrap();
        let fp = json_extract_str(&String::from_utf8_lossy(&pending.payload), "fingerprint")
            .unwrap();
        assert_eq!(fp, "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890");

        let pool = WsHandoffPool::default();
        let seeded = vec![WsFrame {
            opcode: WS_OP_TEXT,
            payload: format!(
                "{{\"op\":\"pending_remote_init\",\"fingerprint\":\"{fp}\",\"stomp_preauth\":true}}"
            )
            .into_bytes(),
        }];
        let ann = pool
            .register_live_ws(conn, &ws_url, "https://discord.com", seeded)
            .unwrap();
        assert_eq!(ann.buffered_frames.len(), 1);
        assert!(String::from_utf8_lossy(&ann.buffered_frames[0].payload).contains("stomp_preauth"));
        server_thread.join().unwrap();
    }

    #[test]
    fn discord_qr_shell_fixes_css_stamps_nonce_and_fixes_dismissal() {
        let session = DiscordQrSession {
            announcement: WsHandoffAnnouncement {
                token: "0123456789abcdef0123456789abcdef".into(),
                url: DISCORD_RA_WS.into(),
                origin: "https://discord.com".into(),
                protocol: String::new(),
                ttl_ms: 20_000,
                buffered_frames: vec![],
            },
            fingerprint: "fp123".into(),
            pkcs8_b64: "MIIBVQIBADAN".into(),
            qr_svg: encode_qr_svg("https://discord.com/ra/fp123").unwrap(),
            heartbeat_ms: 41_250,
            timeout_ms: 120_000,
        };
        let html = br#"<html><head><script nonce="abc&quot;123"></script></head><body><div id="app-mount"></div></body></html>"#;
        let injected = inject_discord_qr_shell(html, &session);
        let s = String::from_utf8(injected.clone()).unwrap();

        // Valid split background CSS (opaque #1e2124).
        assert!(s.contains("background-color:#1e2124;background-image:radial-gradient("));
        assert!(!s.contains("background:#1e2124 radial-gradient("));

        // Escaped CSP nonce stamped on both style and boot script.
        assert!(s.contains("<style id=\"stomp-ready-qr-css\" nonce=\"abc&quot;123\">"));
        assert!(s.contains("<script data-ready-qr-boot=\"1\" nonce=\"abc&quot;123\">"));

        // Idempotency guard, single-root guard, no preauthAdopted block, ws.close + clearInterval, form transfer.
        assert!(s.contains("window.__stompDiscordQrBooted"));
        assert!(s.contains("querySelectorAll(\"#stomp-ready-qr-root\")"));
        assert!(!s.contains("||preauthAdopted"));
        assert!(s.contains("if(qrActive)return"));
        assert!(s.contains("HTMLInputElement.prototype"));
        assert!(s.contains("clearInterval(hbTimer)"));
        assert!(s.contains("ws.close(1000"));
        assert!(s.contains("if(tryDismiss())return;"));
        assert!(s.contains("6000"));

        // Calling inject_discord_qr_shell a second time does not duplicate root.
        let injected_again = inject_discord_qr_shell(&injected, &session);
        let s2 = String::from_utf8(injected_again).unwrap();
        assert_eq!(s2.matches("stomp-ready-qr-root").count(), s.matches("stomp-ready-qr-root").count());
    }
}
