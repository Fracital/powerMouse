//! Per-entry Brotli and Gzip compression for Page Bundle frames.
//!
//! Compression runs before the XOR mask (masked bytes do not compress) and per
//! entry, so every frame stays self-contained and the edge keeps streaming
//! entries as they finish. The edge negotiates `ENCODING_BROTLI` when
//! `FLAG_BROTLI` is set, else `ENCODING_GZIP` when `FLAG_GZIP` is set; the
//! frame's `encoding` byte says which entries are packed.

use std::io::{Read, Write};

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;

use crate::wire::{
    BundleEntry, ENCODING_BROTLI, ENCODING_GZIP, ENCODING_RAW, ENTRY_CSS, ENTRY_DOM_SNAPSHOT,
    ENTRY_FONT, ENTRY_HTML, ENTRY_ICON, ENTRY_JS, ENTRY_STATE_HYDRATE,
};

/// Brotli quality used when the config does not say (5 is the measured knee:
/// within 4 percent of q9 on JS at about a quarter of its CPU).
pub const DEFAULT_BROTLI_QUALITY: u32 = 5;
/// Gzip compression level used when `FLAG_GZIP` is negotiated without Brotli.
pub const DEFAULT_GZIP_LEVEL: u32 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryCodec {
    Raw,
    Gzip(u32),
    Brotli(u32),
}
/// Payloads below this size stay raw: the frame header costs more than it saves.
pub const MIN_COMPRESS_BYTES: usize = 256;
/// Upper bound a decoder accepts for one entry after decompression
/// (matches the largest `max_entry_bytes` the config allows).
pub const MAX_DECODED_ENTRY_BYTES: usize = 32 * 1024 * 1024;
/// Brotli window (log2): 4 MiB, which keeps the browser decoder's memory modest.
const LGWIN: i32 = 22;

/// True when a payload starting with `head` is a format that is already
/// entropy coded (woff, woff2, png, jpeg, gif, webp, gzip, zip, brotli-less).
pub fn looks_precompressed(head: &[u8]) -> bool {
    if head.len() < 4 {
        return false;
    }
    head.starts_with(b"wOF2")
        || head.starts_with(b"wOFF")
        || head.starts_with(&[0x89, b'P', b'N', b'G'])
        || head.starts_with(&[0xFF, 0xD8, 0xFF])
        || head.starts_with(b"GIF8")
        || (head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP")
        || head.starts_with(&[0x1F, 0x8B])
        || head.starts_with(b"PK\x03\x04")
        || head.starts_with(b"OggS")
        || (head.len() >= 8 && &head[4..8] == b"ftyp")
}

/// Entry types whose payload is text and always worth a try.
fn is_text_type(entry_type: u8) -> bool {
    matches!(
        entry_type,
        ENTRY_HTML | ENTRY_CSS | ENTRY_JS | ENTRY_DOM_SNAPSHOT | ENTRY_STATE_HYDRATE
    )
}

fn brotli_lgwin(len: usize) -> u32 {
    len.max(1)
        .next_power_of_two()
        .trailing_zeros()
        .clamp(10, LGWIN as u32)
}

pub fn brotli_compress(data: &[u8], quality: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() / 3 + 64);
    {
        let mut w = brotli::CompressorWriter::new(
            &mut out,
            32 * 1024,
            quality.clamp(0, 11),
            brotli_lgwin(data.len()),
        );
        // Writing to a Vec cannot fail.
        let _ = w.write_all(data);
        let _ = w.flush();
    }
    out
}

pub fn gzip_compress(data: &[u8], level: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() / 3 + 64);
    let mut w = GzEncoder::new(&mut out, Compression::new(level.clamp(1, 9)));
    let _ = w.write_all(data);
    let _ = w.finish();
    out
}

fn read_capped<R: Read>(
    mut reader: R,
    cap: usize,
    hint: usize,
    err_msg: &'static str,
    cap_msg: &'static str,
) -> Result<Vec<u8>, &'static str> {
    let mut out = Vec::with_capacity(hint);
    let mut limited = reader.by_ref().take(cap as u64 + 1);
    limited.read_to_end(&mut out).map_err(|_| err_msg)?;
    if out.len() > cap {
        return Err(cap_msg);
    }
    Ok(out)
}

/// Decompress a Gzip stream, failing when it would expand past `cap` bytes.
pub fn gzip_decompress_capped(data: &[u8], cap: usize) -> Result<Vec<u8>, &'static str> {
    let hint = data.len().saturating_mul(3).min(cap).max(256);
    read_capped(
        GzDecoder::new(data),
        cap,
        hint,
        "invalid gzip stream",
        "gzip entry exceeds decoded size cap",
    )
}

/// Decompress a Brotli stream, failing when it would expand past `cap` bytes.
pub fn brotli_decompress_capped(data: &[u8], cap: usize) -> Result<Vec<u8>, &'static str> {
    let hint = data.len().saturating_mul(3).min(cap).max(256);
    read_capped(
        brotli::Decompressor::new(data, 32 * 1024),
        cap,
        hint,
        "invalid brotli stream",
        "brotli entry exceeds decoded size cap",
    )
}

/// Return a copy of `entry` packed with `codec` when that is worth it, or
/// `None` to send it raw. Never touches entries that already carry an
/// encoding, tiny payloads, or formats that are already compressed.
pub fn compress_entry_with(entry: &BundleEntry, codec: EntryCodec) -> Option<BundleEntry> {
    let encoding = match codec {
        EntryCodec::Raw => return None,
        EntryCodec::Gzip(lvl) if lvl == 0 => return None,
        EntryCodec::Brotli(q) if q == 0 => return None,
        EntryCodec::Gzip(_) => ENCODING_GZIP,
        EntryCodec::Brotli(_) => ENCODING_BROTLI,
    };
    if entry.encoding != ENCODING_RAW || entry.payload.len() < MIN_COMPRESS_BYTES {
        return None;
    }
    let text = is_text_type(entry.entry_type);
    if !text && !matches!(entry.entry_type, ENTRY_FONT | ENTRY_ICON) {
        return None;
    }
    if looks_precompressed(&entry.payload) {
        return None;
    }
    let packed = match codec {
        EntryCodec::Brotli(q) => brotli_compress(&entry.payload, q),
        EntryCodec::Gzip(lvl) => gzip_compress(&entry.payload, lvl),
        EntryCodec::Raw => return None,
    };
    // Text must save 5 percent, binary font and icon payloads 10 percent
    // (a decoder pass over a barely smaller frame is wasted client CPU).
    let min_saving_pct = if text { 5 } else { 10 };
    if packed.len() * 100 > entry.payload.len() * (100 - min_saving_pct) {
        return None;
    }
    Some(BundleEntry {
        entry_type: entry.entry_type,
        encoding,
        status: entry.status,
        url_hash: entry.url_hash,
        final_url: entry.final_url.clone(),
        content_type: entry.content_type.clone(),
        headers: entry.headers.clone(),
        payload: packed,
    })
}

/// Return a copy of `entry` with its payload Brotli-packed when that is worth
/// it, or `None` to send it as it is.
pub fn compress_entry(entry: &BundleEntry, quality: u32) -> Option<BundleEntry> {
    compress_entry_with(entry, EntryCodec::Brotli(quality))
}

/// Undo `compress_entry` / `compress_entry_with` (reference decoder).
pub fn decompress_entry(entry: &BundleEntry) -> Result<BundleEntry, &'static str> {
    match entry.encoding {
        ENCODING_RAW => Ok(entry.clone()),
        ENCODING_GZIP => {
            let payload = gzip_decompress_capped(&entry.payload, MAX_DECODED_ENTRY_BYTES)?;
            Ok(BundleEntry {
                entry_type: entry.entry_type,
                encoding: ENCODING_RAW,
                status: entry.status,
                url_hash: entry.url_hash,
                final_url: entry.final_url.clone(),
                content_type: entry.content_type.clone(),
                headers: entry.headers.clone(),
                payload,
            })
        }
        ENCODING_BROTLI => {
            let payload = brotli_decompress_capped(&entry.payload, MAX_DECODED_ENTRY_BYTES)?;
            Ok(BundleEntry {
                entry_type: entry.entry_type,
                encoding: ENCODING_RAW,
                status: entry.status,
                url_hash: entry.url_hash,
                final_url: entry.final_url.clone(),
                content_type: entry.content_type.clone(),
                headers: entry.headers.clone(),
                payload,
            })
        }
        _ => Err("unsupported entry encoding"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::{ENTRY_TRAILER, ENTRY_WS_HANDOFF};

    fn entry(entry_type: u8, payload: Vec<u8>) -> BundleEntry {
        BundleEntry {
            entry_type,
            encoding: ENCODING_RAW,
            status: 200,
            url_hash: 7,
            final_url: "https://example.com/a.js".into(),
            content_type: "application/javascript".into(),
            headers: vec![],
            payload,
        }
    }

    fn js_blob(n: usize) -> Vec<u8> {
        let mut s = String::new();
        let mut i = 0;
        while s.len() < n {
            s.push_str(&format!("function f{i}(a,b){{return a+b*{i};}}\n"));
            i += 1;
        }
        s.into_bytes()
    }

    #[test]
    fn js_round_trip() {
        let raw = js_blob(50_000);
        let e = entry(ENTRY_JS, raw.clone());
        let packed = compress_entry(&e, 5).expect("compressible");
        assert_eq!(packed.encoding, ENCODING_BROTLI);
        assert!(packed.payload.len() * 4 < raw.len());
        let back = decompress_entry(&packed).unwrap();
        assert_eq!(back, e);
    }

    #[test]
    fn skips_small_precompressed_and_other_types() {
        assert!(compress_entry(&entry(ENTRY_JS, vec![b'a'; 100]), 5).is_none());
        let mut woff = b"wOF2".to_vec();
        woff.extend(std::iter::repeat(0u8).take(5000));
        assert!(compress_entry(&entry(ENTRY_FONT, woff), 5).is_none());
        let mut png = vec![0x89, b'P', b'N', b'G'];
        png.extend(std::iter::repeat(0u8).take(5000));
        assert!(compress_entry(&entry(ENTRY_ICON, png), 5).is_none());
        assert!(compress_entry(&entry(ENTRY_TRAILER, js_blob(4000)), 5).is_none());
        assert!(compress_entry(&entry(ENTRY_WS_HANDOFF, js_blob(4000)), 5).is_none());
        assert!(compress_entry(&entry(ENTRY_JS, js_blob(4000)), 0).is_none());
    }

    #[test]
    fn skips_incompressible_text_payload() {
        // xorshift noise: brotli output is larger than the saving floor.
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        let noise: Vec<u8> = (0..8192)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 24) as u8
            })
            .collect();
        assert!(compress_entry(&entry(ENTRY_JS, noise), 5).is_none());
    }

    #[test]
    fn already_encoded_entry_is_left_alone() {
        let mut e = entry(ENTRY_JS, js_blob(4000));
        e.encoding = ENCODING_BROTLI;
        assert!(compress_entry(&e, 5).is_none());
    }

    #[test]
    fn decoded_size_cap_stops_a_length_bomb() {
        let zeros = vec![0u8; 8 * 1024 * 1024];
        let bomb = brotli_compress(&zeros, 5);
        assert!(bomb.len() < 4096, "bomb is tiny on the wire: {}", bomb.len());
        assert!(brotli_decompress_capped(&bomb, 1024 * 1024).is_err());
        assert_eq!(brotli_decompress_capped(&bomb, 8 * 1024 * 1024).unwrap().len(), zeros.len());
    }

    #[test]
    fn tampered_stream_is_an_error_not_a_panic() {
        let mut packed = brotli_compress(&js_blob(20_000), 5);
        for i in (4..packed.len()).step_by(7) {
            packed[i] ^= 0xA5;
        }
        assert!(brotli_decompress_capped(&packed, 1 << 20).is_err());
        assert!(brotli_decompress_capped(&[0xFF, 0xFF, 0xFF], 1 << 20).is_err());
        let mut e = entry(ENTRY_JS, vec![]);
        e.encoding = 9;
        assert!(decompress_entry(&e).is_err());
    }

    #[test]
    fn gzip_round_trip_bomb_and_tamper() {
        let raw = js_blob(40_000);
        let e = entry(ENTRY_JS, raw.clone());
        let packed = compress_entry_with(&e, EntryCodec::Gzip(6)).expect("compressible gzip");
        assert_eq!(packed.encoding, ENCODING_GZIP);
        assert!(packed.payload.len() * 3 < raw.len());
        assert_eq!(decompress_entry(&packed).unwrap(), e);

        assert!(compress_entry_with(&entry(ENTRY_JS, vec![b'a'; 100]), EntryCodec::Gzip(6)).is_none());
        let zeros = vec![0u8; 4 * 1024 * 1024];
        let gz_bomb = gzip_compress(&zeros, 6);
        assert!(gzip_decompress_capped(&gz_bomb, 512 * 1024).is_err());
        assert_eq!(gzip_decompress_capped(&gz_bomb, zeros.len()).unwrap().len(), zeros.len());

        let mut bad = packed.payload.clone();
        for i in (4..bad.len()).step_by(7) {
            bad[i] ^= 0x5A;
        }
        assert!(gzip_decompress_capped(&bad, 1 << 20).is_err());
    }
}
