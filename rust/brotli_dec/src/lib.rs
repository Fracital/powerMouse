//! Minimal linear-memory WASM Brotli decoder with strict decoded-size cap.
//!
//! Exports:
//! - `alloc(len) -> *mut u8`
//! - `dealloc(ptr, len)`
//! - `decompress(in_ptr, in_len, max_out) -> i32`
//! - `out_ptr() -> *const u8`
//! - `out_len() -> usize`
//! - `reset_out()`

use std::io::{self, Write};

struct LimitedWriter<'a> {
    out: &'a mut Vec<u8>,
    max_out: usize,
    exceeded: bool,
}

impl Write for LimitedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let next_len = match self.out.len().checked_add(buf.len()) {
            Some(v) => v,
            None => {
                self.exceeded = true;
                return Err(io::Error::new(io::ErrorKind::Other, "max_out exceeded"));
            }
        };
        if next_len > self.max_out {
            self.exceeded = true;
            return Err(io::Error::new(io::ErrorKind::Other, "max_out exceeded"));
        }
        self.out.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Decompress Brotli bytes directly into `out`, clearing it first and reusing
/// its existing capacity while enforcing `max_out` before allocating past the
/// cap.
///
/// Error codes:
/// - `-1`: corrupt or truncated Brotli stream
/// - `-2`: decoded output exceeds `max_out`
pub fn decompress_into(input: &[u8], max_out: usize, out: &mut Vec<u8>) -> Result<(), i32> {
    out.clear();
    let mut reader = input;
    let mut writer = LimitedWriter {
        out,
        max_out,
        exceeded: false,
    };
    match brotli_decompressor::BrotliDecompress(&mut reader, &mut writer) {
        Ok(()) => Ok(()),
        Err(_) => {
            let code = if writer.exceeded { -2 } else { -1 };
            writer.out.clear();
            Err(code)
        }
    }
}

/// Decompress Brotli bytes into a new `Vec<u8>`, enforcing `max_out` before
/// allocating the full stream.
///
/// Error codes:
/// - `-1`: corrupt or truncated Brotli stream
/// - `-2`: decoded output exceeds `max_out`
pub fn decompress_slice(input: &[u8], max_out: usize) -> Result<Vec<u8>, i32> {
    let mut out = Vec::new();
    decompress_into(input, max_out, &mut out)?;
    Ok(out)
}

#[cfg(target_arch = "wasm32")]
mod wasm_abi {
    use super::decompress_into;
    use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
    use std::cell::RefCell;
    use std::slice;

    thread_local! {
        static OUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    const RETAINED_CAP: usize = 256 * 1024;

    #[no_mangle]
    pub extern "C" fn alloc(len: usize) -> *mut u8 {
        if len == 0 {
            return std::ptr::null_mut();
        }
        let Ok(layout) = Layout::from_size_align(len, 1) else {
            return std::ptr::null_mut();
        };
        unsafe { std_alloc(layout) }
    }

    #[no_mangle]
    pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
        if ptr.is_null() || len == 0 {
            return;
        }
        if let Ok(layout) = Layout::from_size_align(len, 1) {
            unsafe { std_dealloc(ptr, layout) };
        }
    }

    #[no_mangle]
    pub extern "C" fn out_ptr() -> *const u8 {
        OUT_BUF.with(|buf| buf.borrow().as_ptr())
    }

    #[no_mangle]
    pub extern "C" fn out_len() -> usize {
        OUT_BUF.with(|buf| buf.borrow().len())
    }

    #[no_mangle]
    pub extern "C" fn reset_out() {
        OUT_BUF.with(|buf| {
            let mut out = buf.borrow_mut();
            out.clear();
            if out.capacity() > RETAINED_CAP {
                out.shrink_to(0);
            }
        });
    }

    /// Decompress `in_len` Brotli bytes at `in_ptr` into `OUT_BUF`, enforcing
    /// `max_out` before allocating the full bomb.
    ///
    /// Return codes:
    /// - `0`: success (`out_ptr()` / `out_len()` hold the decoded bytes)
    /// - `-1`: corrupt or truncated Brotli stream
    /// - `-2`: decoded output exceeds `max_out`
    /// - `-3`: null `in_ptr` with non-zero `in_len`
    #[no_mangle]
    pub extern "C" fn decompress(in_ptr: *const u8, in_len: usize, max_out: usize) -> i32 {
        if in_ptr.is_null() && in_len > 0 {
            return -3;
        }
        let input = if in_len == 0 {
            &[][..]
        } else {
            unsafe { slice::from_raw_parts(in_ptr, in_len) }
        };

        OUT_BUF.with(|buf| {
            let mut out = buf.borrow_mut();
            match decompress_into(input, max_out, &mut out) {
                Ok(()) => 0,
                Err(code) => {
                    out.clear();
                    code
                }
            }
        })
    }
}

#[cfg(target_arch = "wasm32")]
pub use wasm_abi::{alloc, dealloc, decompress, out_len, out_ptr, reset_out};

#[cfg(test)]
mod tests {
    use super::*;

    const BROTLI_EMPTY: &[u8] = &[0x06];
    // 32 bytes of 'A' compressed with RFC 7932.
    const BROTLI_32_A: &[u8] = &[0x1b, 0x1f, 0x00, 0xf8, 0x25, 0x82, 0x82, 0x8c, 0x00, 0xc0];

    #[test]
    fn decompress_slice_decodes_valid_and_rejects_bad() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 1024), Ok(Vec::new()));
        assert_eq!(decompress_slice(&[], 1024), Err(-1));
        assert_eq!(decompress_slice(BROTLI_32_A, 64), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(&[0xff, 0xff, 0xff], 4096), Err(-1));
        assert_eq!(
            decompress_slice(&BROTLI_32_A[..BROTLI_32_A.len() - 2], 4096),
            Err(-1)
        );
        assert_eq!(decompress_slice(BROTLI_32_A, 16), Err(-2));
    }

    #[test]
    fn decompress_slice_survives_adversarial_fuzz() {
        let mut state: u32 = 0xbaad_f00d;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let mut buf = Vec::with_capacity(128);
        for _ in 0..5000 {
            buf.clear();
            let len = (next() % 96) as usize;
            for _ in 0..len {
                buf.push(next() as u8);
            }
            if let Ok(out) = decompress_slice(&buf, 4096) {
                assert!(out.len() <= 4096);
            }
        }
        // Every strict prefix truncation of a valid stream must fail with -1.
        for cut in 0..BROTLI_32_A.len() {
            assert_eq!(decompress_slice(&BROTLI_32_A[..cut], 4096), Err(-1));
        }
        // max_out == 0 still decodes empty stream and rejects non-empty stream with -2.
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 0), Err(-2));

        // Valid lgwin=10 compressed stream decodes exact 7000-byte repetitive payload.
        const BROTLI_LGWIN10: &[u8] = &[
            161, 184, 218, 192, 239, 72, 176, 113, 146, 219, 55, 22, 94, 139, 149, 161,
            201, 105, 144, 16, 54, 58, 201, 150, 246, 22, 15, 198, 3, 16, 76, 0,
            100, 134, 95, 2,
        ];
        let expected = b"hello brotli! ".repeat(500);
        assert_eq!(decompress_slice(BROTLI_LGWIN10, 8192), Ok(expected));
        assert_eq!(decompress_slice(BROTLI_LGWIN10, 6999), Err(-2));
        for cut in 0..BROTLI_LGWIN10.len() {
            assert_eq!(decompress_slice(&BROTLI_LGWIN10[..cut], 8192), Err(-1));
        }
    }

    #[test]
    fn deterministic_200_corrupt_truncated_and_q0_vector() {
        const Q0_VEC: &[u8] = &[
            139, 71, 0, 0, 128, 170, 170, 170, 234, 255, 116, 21, 59, 220, 212, 212,
            116, 189, 156, 85, 239, 10, 170, 34, 98, 0, 6, 96, 6, 98, 32, 38,
            96, 255, 119, 213, 191, 231, 222, 234, 158, 81, 93, 222, 198, 112, 87, 188,
            88, 88, 88, 216, 216, 88, 213, 203, 140, 234, 224, 195, 135, 31, 131, 193,
            96, 28, 103, 178, 170, 6, 131, 193, 96, 48, 24, 204, 161, 206, 136, 84,
            148, 70, 225, 176, 208, 78, 178, 247, 4, 223, 125, 235, 242, 188, 176, 84,
            236, 190, 6, 49, 194, 103, 162, 76, 240, 51, 154, 40, 184, 221, 31, 33,
            166, 92, 234, 92, 72, 124, 110, 45, 204, 227, 186, 1,
        ];
        let expected = b"STomp brotli_dec stored vector 0123456789abcdef!".repeat(3);
        assert_eq!(expected.len(), 144);
        assert_eq!(decompress_slice(Q0_VEC, 144), Ok(expected));
        assert_eq!(decompress_slice(Q0_VEC, 143), Err(-2));
        for cut in 0..Q0_VEC.len() {
            assert_eq!(decompress_slice(&Q0_VEC[..cut], 1024), Err(-1));
        }

        // Single-byte corruptions across the valid vector never panic.
        let mut flipped = Q0_VEC.to_vec();
        for i in 0..Q0_VEC.len() {
            flipped[i] ^= 0xff;
            if let Ok(out) = decompress_slice(&flipped, 512) {
                assert!(out.len() <= 512);
            }
            flipped[i] = Q0_VEC[i];
        }

        // 200 deterministic random buffers never panic and enforce max_out.
        let mut state: u32 = 0x1020_3040;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let mut buf = Vec::with_capacity(192);
        for _ in 0..200 {
            buf.clear();
            let len = (next() % 192) as usize;
            for _ in 0..len {
                buf.push(next() as u8);
            }
            if let Ok(out) = decompress_slice(&buf, 256) {
                assert!(out.len() <= 256);
            }
        }
    }

    #[test]
    fn deterministic_220_metablock_window_bits_distance_edge_fuzz() {
        let mut state: u32 = 0x7265_6471;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x0b],
            &[0x1b],
            &[0x21],
            &[0x81, 0x00],
            &[0x8f, 0xff],
            &[0x91, 0x10],
            &[0x0f, 0x00, 0x00],
            &[0x1f, 0xff, 0xff],
            &[0x03],
        ];
        let mut buf = Vec::with_capacity(96);
        for i in 0..220 {
            buf.clear();
            let pfx = prefixes[(next() as usize) % prefixes.len()];
            buf.extend_from_slice(pfx);
            let tail = (next() % 64) as usize;
            for _ in 0..tail {
                buf.push(next() as u8);
            }
            let cap = 16 + ((i % 8) * 32);
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_bitflip_and_truncated_valid_stream_fuzz() {
        let mut state: u32 = 0x9e37_79b9;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let bases: &[&[u8]] = &[BROTLI_EMPTY, BROTLI_32_A];
        for i in 0..200 {
            let base = bases[i % bases.len()];
            let mut mutated = base.to_vec();
            let mode = i % 3;
            if mode == 0 && !mutated.is_empty() {
                let idx = (next() as usize) % mutated.len();
                let bit = 1u8 << ((next() >> 4) & 7);
                mutated[idx] ^= bit;
            } else if mode == 1 && mutated.len() > 1 {
                let new_len = 1 + ((next() as usize) % (mutated.len() - 1));
                mutated.truncate(new_len);
            } else {
                let extra = 1 + ((next() as usize) % 16);
                for _ in 0..extra {
                    mutated.push(next() as u8);
                }
            }
            let cap = 16 + ((i % 6) * 32);
            if let Ok(out) = decompress_slice(&mutated, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_synthetic_metablock_context_distance_fuzz() {
        let mut state: u32 = 0x4b1d_7e2a;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let headers: &[&[u8]] = &[
            &[0x06],
            &[0x0b, 0x00, 0x00],
            &[0x1b, 0xff, 0x00],
            &[0x81, 0x01, 0x00],
            &[0x81, 0x03, 0x00],
            &[0xa1, 0x10, 0x20],
            &[0xc1, 0x00, 0xff],
            &[0x11, 0x00, 0x00, 0x00],
        ];
        let caps = [0usize, 1, 7, 16, 64, 256];
        let mut buf = Vec::with_capacity(64);
        for i in 0..200 {
            buf.clear();
            let hdr = headers[(next() as usize) % headers.len()];
            buf.extend_from_slice(hdr);
            let extra = (next() >> 4) as usize % 48;
            for _ in 0..extra {
                buf.push(next() as u8);
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_window_bits_huffman_distance_overflow_fuzz() {
        let mut state: u32 = 0x7369_6e63;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let win_prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x11],
            &[0x21],
            &[0x41],
            &[0x61],
            &[0x71],
            &[0x0f, 0x00],
            &[0x1f, 0x00],
            &[0x0b, 0x80],
            &[0x8b, 0xff],
        ];
        let caps = [0usize, 1, 16, 64, 512];
        let mut buf = Vec::with_capacity(80);
        for i in 0..200 {
            buf.clear();
            let pfx = win_prefixes[i % win_prefixes.len()];
            buf.extend_from_slice(pfx);
            let tail = (next() >> 4) as usize % 64;
            for _ in 0..tail {
                buf.push(next() as u8);
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_huffman_prefix_distance_multicap_fuzz() {
        let mut state: u32 = 0x517c_c1b7;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x03],
            &[0x06],
            &[0x1b, 0x00],
            &[0x3b, 0xff],
            &[0x51, 0x80],
            &[0x71, 0x7f],
            &[0x91, 0xff, 0xff],
            &[0xb1, 0x00, 0x00],
        ];
        let caps = [0usize, 1, 12, 48, 256];
        let mut buf = Vec::with_capacity(64);
        for i in 0..200 {
            buf.clear();
            let pfx = prefixes[i % prefixes.len()];
            buf.extend_from_slice(pfx);
            let tail = (next() >> 4) as usize % 48;
            for _ in 0..tail {
                buf.push(next() as u8);
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_context_map_huffman_distance_boundary_fuzz() {
        let mut state: u32 = 0x94d0_49bb;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x0b, 0x00],
            &[0x2b, 0xff],
            &[0x41, 0x01, 0x02],
            &[0x61, 0xfe, 0xfd],
            &[0x81, 0x80, 0x80],
            &[0xc1, 0x0f, 0xf0],
            &[0xe1, 0xff, 0xff],
        ];
        let caps = [0usize, 1, 16, 64, 512];
        let mut buf = Vec::with_capacity(80);
        for i in 0..200 {
            buf.clear();
            let pfx = prefixes[i % prefixes.len()];
            buf.extend_from_slice(pfx);
            let tail = (next() >> 4) as usize % 64;
            for _ in 0..tail {
                buf.push(next() as u8);
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave205_window_context_huffman_distance_fuzz() {
        let mut state: u32 = 0x2050_0205;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x03],
            &[0x06],
            &[0x0b, 0x00, 0x00],
            &[0x1b, 0xff, 0x00],
            &[0x31, 0x80, 0x01],
            &[0x51, 0x7f, 0xfe],
            &[0x91, 0xaa, 0x55],
            &[0xd1, 0xff, 0xff],
        ];
        let caps = [0usize, 1, 12, 48, 256];
        let mut buf = Vec::with_capacity(80);
        for i in 0..200 {
            buf.clear();
            let pfx = prefixes[i % prefixes.len()];
            buf.extend_from_slice(pfx);
            let tail = (next() >> 4) as usize % 64;
            for _ in 0..tail {
                buf.push(next() as u8);
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave211_window_metablock_ctx_huffman_ring_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 31), Err(-2));
        for cut in 0..BROTLI_32_A.len() {
            assert_eq!(decompress_slice(&BROTLI_32_A[..cut], 64), Err(-1));
        }

        let mut state: u32 = 0x2110_0211;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00],
            &[0x01],
            &[0x03],
            &[0x06],
            &[0x0b, 0x00, 0x00],
            &[0x11, 0x00, 0x01, 0x02],
            &[0x1b, 0xff, 0xff],
            &[0x21, 0x80, 0x00],
            &[0x31, 0xaa, 0x55],
            &[0x51, 0x7f, 0xfe],
            &[0x71, 0x0f, 0xf0],
            &[0x91, 0xde, 0xad],
            &[0xb1, 0xbe, 0xef],
            &[0xf1, 0xff, 0xff],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                let bit = 1u8 << (next() % 8);
                buf[idx] ^= bit;
                if i % 10 == 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % buf.len());
                    buf.truncate(cut);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave217_window_huffman_ctx_ring_bitflip_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 0), Err(-2));

        let mut state: u32 = 0x2170_0217;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x00],
            &[0x03],
            &[0x06],
            &[0x0b, 0x00, 0x01],
            &[0x15, 0xaa, 0x55],
            &[0x2b, 0xff, 0x00],
            &[0x41, 0x80, 0x7f],
            &[0x61, 0x12, 0x34],
            &[0x81, 0xff, 0xff],
            &[0xc1, 0x00, 0x00],
            &[0xe1, 0xde, 0xad],
        ];
        let caps = [0usize, 1, 16, 64, 256];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave223_window_metablock_huffman_ctx_ring_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 16), Err(-2));

        let mut state: u32 = 0x2230_0223;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x01, 0x00],
            &[0x03],
            &[0x06],
            &[0x0b, 0x02, 0x03],
            &[0x19, 0x55, 0xaa],
            &[0x2b, 0x00, 0xff],
            &[0x41, 0x7f, 0x80],
            &[0x61, 0x34, 0x12],
            &[0x81, 0x00, 0xff],
            &[0xc1, 0xff, 0x00],
            &[0xe1, 0xbe, 0xef],
        ];
        let caps = [0usize, 1, 12, 48, 192];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave229_window_metablock_huffman_ctx_ring_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 31), Err(-2));

        let mut state: u32 = 0x2290_0229;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x01],
            &[0x03],
            &[0x06],
            &[0x0b, 0x03, 0x04],
            &[0x1d, 0xaa, 0x55],
            &[0x2b, 0x01, 0xfe],
            &[0x41, 0x7e, 0x81],
            &[0x61, 0x56, 0x78],
            &[0x81, 0x02, 0xfd],
            &[0xc1, 0xfe, 0x01],
            &[0xe1, 0xca, 0xfe],
        ];
        let caps = [0usize, 1, 10, 40, 160];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave235_window_metablock_huffman_ctx_ring_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 30), Err(-2));

        let mut state: u32 = 0x2350_0235;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x02],
            &[0x03],
            &[0x06],
            &[0x0b, 0x04, 0x05],
            &[0x1f, 0x55, 0xaa],
            &[0x2b, 0x02, 0xfd],
            &[0x41, 0x7d, 0x82],
            &[0x61, 0x9a, 0xbc],
            &[0x81, 0x03, 0xfc],
            &[0xc1, 0xfd, 0x02],
            &[0xe1, 0xde, 0xaf],
        ];
        let caps = [0usize, 1, 14, 56, 224];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave241_window_metablock_huffman_ctx_ring_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 29), Err(-2));

        let mut state: u32 = 0x2410_0241;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x03],
            &[0x03],
            &[0x06],
            &[0x0b, 0x05, 0x06],
            &[0x17, 0xaa, 0x55],
            &[0x2b, 0x03, 0xfc],
            &[0x41, 0x7c, 0x83],
            &[0x61, 0xab, 0xcd],
            &[0x81, 0x04, 0xfb],
            &[0xc1, 0xfc, 0x03],
            &[0xe1, 0xfe, 0xed],
        ];
        let caps = [0usize, 1, 18, 72, 288];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave247_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 15), Err(-2));

        let mut state: u32 = 0x2470_0247;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x04],
            &[0x03],
            &[0x06],
            &[0x0b, 0x06, 0x07],
            &[0x13, 0x55, 0xaa],
            &[0x2b, 0x04, 0xfb],
            &[0x41, 0x7b, 0x84],
            &[0x61, 0xcd, 0xef],
            &[0x81, 0x05, 0xfa],
            &[0xc1, 0xfb, 0x04],
            &[0xe1, 0xba, 0xbe],
        ];
        let caps = [0usize, 1, 20, 80, 320];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave253_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 14), Err(-2));

        let mut state: u32 = 0x2530_0253;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x05],
            &[0x03],
            &[0x06],
            &[0x0b, 0x07, 0x08],
            &[0x11, 0xaa, 0x55],
            &[0x2b, 0x05, 0xfa],
            &[0x41, 0x7a, 0x85],
            &[0x61, 0xef, 0x01],
            &[0x81, 0x06, 0xf9],
            &[0xc1, 0xfa, 0x05],
            &[0xe1, 0xfa, 0xde],
        ];
        let caps = [0usize, 1, 24, 96, 384];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave259_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 13), Err(-2));

        let mut state: u32 = 0x2590_0259;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x06],
            &[0x03],
            &[0x06],
            &[0x0b, 0x08, 0x09],
            &[0x15, 0x55, 0xaa],
            &[0x2b, 0x06, 0xf9],
            &[0x41, 0x79, 0x86],
            &[0x61, 0x01, 0x23],
            &[0x81, 0x07, 0xf8],
            &[0xc1, 0xf9, 0x06],
            &[0xe1, 0xab, 0xcd],
        ];
        let caps = [0usize, 1, 28, 112, 448];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave265_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 12), Err(-2));

        let mut state: u32 = 0x2650_0265;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x07],
            &[0x03],
            &[0x06],
            &[0x0b, 0x09, 0x0a],
            &[0x19, 0xaa, 0x55],
            &[0x2b, 0x07, 0xf8],
            &[0x41, 0x78, 0x87],
            &[0x61, 0x45, 0x67],
            &[0x81, 0x08, 0xf7],
            &[0xc1, 0xf8, 0x07],
            &[0xe1, 0xde, 0xad],
        ];
        let caps = [0usize, 1, 30, 120, 480];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave271_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 11), Err(-2));

        let mut state: u32 = 0x2710_0271;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x08],
            &[0x03],
            &[0x06],
            &[0x0b, 0x0a, 0x0b],
            &[0x1d, 0x55, 0xaa],
            &[0x2b, 0x08, 0xf7],
            &[0x41, 0x77, 0x88],
            &[0x61, 0x89, 0xab],
            &[0x81, 0x09, 0xf6],
            &[0xc1, 0xf7, 0x08],
            &[0xe1, 0xbe, 0xef],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave277_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 15), Err(-2));

        let mut state: u32 = 0x2770_0277;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x0c],
            &[0x03],
            &[0x06],
            &[0x0b, 0x0c, 0x0d],
            &[0x1d, 0x66, 0x99],
            &[0x2b, 0x07, 0xf8],
            &[0x41, 0x55, 0xaa],
            &[0x61, 0x12, 0x34],
            &[0x81, 0x08, 0xf7],
            &[0xc1, 0xf6, 0x09],
            &[0xe1, 0xde, 0xad],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave283_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 19), Err(-2));

        let mut state: u32 = 0x2830_0283;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x10],
            &[0x03],
            &[0x06],
            &[0x0b, 0x0e, 0x0f],
            &[0x1d, 0x33, 0xcc],
            &[0x2b, 0x05, 0xfa],
            &[0x41, 0x77, 0x88],
            &[0x61, 0xfe, 0xdc],
            &[0x81, 0x06, 0xf9],
            &[0xc1, 0xf5, 0x0a],
            &[0xe1, 0xba, 0xd0],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave289_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 23), Err(-2));

        let mut state: u32 = 0x2890_0289;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x14],
            &[0x03],
            &[0x06],
            &[0x0b, 0x10, 0x11],
            &[0x1d, 0x44, 0xbb],
            &[0x2b, 0x04, 0xfb],
            &[0x41, 0x66, 0x99],
            &[0x61, 0xab, 0xcd],
            &[0x81, 0x05, 0xfa],
            &[0xc1, 0xf4, 0x0b],
            &[0xe1, 0xca, 0xfe],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave295_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 27), Err(-2));

        let mut state: u32 = 0x2950_0295;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x18],
            &[0x03],
            &[0x06],
            &[0x0b, 0x12, 0x13],
            &[0x1d, 0x55, 0xaa],
            &[0x2b, 0x03, 0xfc],
            &[0x41, 0x77, 0x88],
            &[0x61, 0xbe, 0xef],
            &[0x81, 0x04, 0xfb],
            &[0xc1, 0xf3, 0x0c],
            &[0xe1, 0xde, 0xad],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave301_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 31), Err(-2));

        let mut state: u32 = 0x3010_0301;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x1c],
            &[0x03],
            &[0x06],
            &[0x0b, 0x14, 0x15],
            &[0x1d, 0x66, 0x99],
            &[0x2b, 0x02, 0xfd],
            &[0x41, 0x88, 0x77],
            &[0x61, 0xca, 0xfe],
            &[0x81, 0x03, 0xfc],
            &[0xc1, 0xf2, 0x0d],
            &[0xe1, 0xba, 0xbe],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave307_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 7), Err(-2));

        let mut state: u32 = 0x3070_0307;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x20],
            &[0x03],
            &[0x06],
            &[0x0b, 0x16, 0x17],
            &[0x1d, 0x77, 0x88],
            &[0x2b, 0x01, 0xfe],
            &[0x41, 0x99, 0x66],
            &[0x61, 0xde, 0xad],
            &[0x81, 0x02, 0xfd],
            &[0xc1, 0xf1, 0x0e],
            &[0xe1, 0xfe, 0xed],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave313_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 9), Err(-2));

        let mut state: u32 = 0x3130_0313;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x24],
            &[0x03],
            &[0x06],
            &[0x0b, 0x18, 0x19],
            &[0x1d, 0x88, 0x77],
            &[0x2b, 0x09, 0xf6],
            &[0x41, 0xaa, 0x55],
            &[0x61, 0xfa, 0xce],
            &[0x81, 0x01, 0xfe],
            &[0xc1, 0xf0, 0x0f],
            &[0xe1, 0xc0, 0xde],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave319_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 5), Err(-2));

        let mut state: u32 = 0x3190_0319;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x28],
            &[0x03],
            &[0x06],
            &[0x0b, 0x1a, 0x1b],
            &[0x1d, 0x99, 0x66],
            &[0x2b, 0x08, 0xf7],
            &[0x41, 0xbb, 0x44],
            &[0x61, 0xfe, 0xed],
            &[0x81, 0x07, 0xf8],
            &[0xc1, 0xef, 0x10],
            &[0xe1, 0xde, 0xc0],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave325_metablock_huffman_ctx_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 3), Err(-2));

        let mut state: u32 = 0x3250_0325;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x2c],
            &[0x03],
            &[0x06],
            &[0x0b, 0x1c, 0x1d],
            &[0x1d, 0xaa, 0x55],
            &[0x2b, 0x06, 0xf9],
            &[0x41, 0xcc, 0x33],
            &[0x61, 0xca, 0xfe],
            &[0x81, 0x05, 0xfa],
            &[0xc1, 0xee, 0x11],
            &[0xe1, 0xba, 0xd0],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave331_distance_window_symbol_dict_trunc_fuzz() {
        assert_eq!(decompress_slice(BROTLI_EMPTY, 0), Ok(Vec::new()));
        assert_eq!(decompress_slice(BROTLI_32_A, 32), Ok(vec![b'A'; 32]));
        assert_eq!(decompress_slice(BROTLI_32_A, 1), Err(-2));

        let mut state: u32 = 0x3310_0331;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x00, 0x30],
            &[0x03],
            &[0x06],
            &[0x0b, 0x1e, 0x1f],
            &[0x1d, 0xbb, 0x44],
            &[0x2b, 0x05, 0xfa],
            &[0x41, 0xdd, 0x22],
            &[0x61, 0xbe, 0xef],
            &[0x81, 0x04, 0xfb],
            &[0xc1, 0xed, 0x12],
            &[0xe1, 0xc0, 0xde],
        ];
        let caps = [0usize, 1, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 4 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let idx = (next() as usize) % buf.len();
                buf[idx] ^= 1u8 << (next() % 8);
                if i % 8 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % buf.len()));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 4) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave337_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3370_0337;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x00],
            &[0x06],
            &[0x1b, 0x1f, 0x00],
            &[0x8b, 0x0f, 0x80],
            &[0x21, 0x3c, 0x00, 0x04],
        ];
        let caps = [0usize, 1, 7, 16, 31, 32, 64, 256, 2048];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 80;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave343_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3430_0343;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x01],
            &[0x0f],
            &[0x1b, 0x00, 0x00],
            &[0x8b, 0x10, 0x80],
            &[0x31, 0x40, 0x00, 0x08],
        ];
        let caps = [0usize, 1, 3, 8, 15, 32, 63, 128, 1024];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 72;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave349_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3490_0349;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x03],
            &[0x0b],
            &[0x1b, 0x0f, 0x00],
            &[0x8b, 0x20, 0x80],
            &[0x21, 0x50, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 5, 11, 16, 32, 48, 192, 4096];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 68;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave355_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3550_0355;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x05],
            &[0x0d],
            &[0x1b, 0x07, 0x00],
            &[0x8b, 0x30, 0x80],
            &[0x21, 0x60, 0x00, 0x01],
        ];
        let caps = [0usize, 1, 2, 9, 16, 32, 65, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave361_headers_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3610_0361;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x07],
            &[0x11],
            &[0x1b, 0x03, 0x00],
            &[0x8b, 0x40, 0x80],
            &[0x21, 0x70, 0x00, 0x04],
        ];
        let caps = [0usize, 1, 4, 13, 16, 32, 96, 384, 4096];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 60;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave367_headers_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3670_0367;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x09],
            &[0x13],
            &[0x1b, 0x05, 0x00],
            &[0x8b, 0x50, 0x80],
            &[0x21, 0x80, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 6, 12, 16, 32, 72, 256, 2048];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave373_headers_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3730_0373;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0c],
            &[0x15],
            &[0x1b, 0x09, 0x00],
            &[0x8b, 0x60, 0x80],
            &[0x21, 0x90, 0x00, 0x08],
        ];
        let caps = [0usize, 1, 3, 10, 16, 32, 80, 320, 4096];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave379_headers_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3790_0379;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0e],
            &[0x17],
            &[0x1b, 0x0b, 0x00],
            &[0x8b, 0x70, 0x80],
            &[0x21, 0xa0, 0x00, 0x04],
        ];
        let caps = [0usize, 1, 5, 14, 16, 32, 88, 384, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave385_headers_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3850_0385;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave391_headers_dist_window_symbol_dict_trunc_cap_fuzz() {
        let mut state: u32 = 0x3910_0391;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave397_window_backref_dist_huffman_metablock_trunc_fuzz() {
        let mut state: u32 = 0x3970_0397;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave403_window_backref_dist_huffman_metablock_trunc_fuzz() {
        let mut state: u32 = 0x4030_0403;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave409_window_backref_dist_huffman_metablock_trunc_fuzz() {
        let mut state: u32 = 0x4090_0409;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave415_window_backref_dist_huffman_metablock_trunc_fuzz() {
        let mut state: u32 = 0x4150_0415;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave421_window_backref_dist_huffman_metablock_trunc_fuzz() {
        let mut state: u32 = 0x4210_0421;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave427_window_backref_dist_huffman_metablock_trunc_fuzz() {
        let mut state: u32 = 0x4270_0427;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave433_corrupt_headers_dist_ring_wrap_trunc_fuzz() {
        let mut state: u32 = 0x4330_0433;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn deterministic_200_wave439_corrupt_headers_dist_ring_wrap_trunc_fuzz() {
        let mut state: u32 = 0x4390_0439;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave445_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4450_0445;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave451_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4510_0451;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave457_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4570_0457;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave463_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4630_0463;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave469_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4690_0469;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave475_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4750_0475;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave481_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4810_0481;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave487_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4870_0487;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave493_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4930_0493;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave499_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x4990_0499;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave505_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5050_0505;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave511_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5110_0511;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave517_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5170_0517;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave523_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5230_0523;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave529_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5290_0529;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave535_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5350_0535;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave541_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5410_0541;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave547_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5470_0547;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave553_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5530_0553;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave559_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5590_0559;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave565_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5650_0565;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave571_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5710_0571;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave577_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5770_0577;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave583_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5830_0583;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave589_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5890_0589;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave595_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x5950_0595;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave601_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6010_0601;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave607_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6070_0607;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave613_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6130_0613;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10],
            &[0x19],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x80, 0x80],
            &[0x21, 0xb0, 0x00, 0x02],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave619_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6190_0619;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x12],
            &[0x1b],
            &[0x1b, 0x0f, 0x00],
            &[0x8b, 0x80, 0x81],
            &[0x21, 0xb2, 0x00, 0x03],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave625_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6250_0625;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x14],
            &[0x1d],
            &[0x1b, 0x11, 0x00],
            &[0x8b, 0x80, 0x82],
            &[0x21, 0xb4, 0x00, 0x04],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave631_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6310_0631;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x16],
            &[0x1f],
            &[0x1b, 0x13, 0x00],
            &[0x8b, 0x80, 0x83],
            &[0x21, 0xb6, 0x00, 0x05],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave637_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6370_0637;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x18],
            &[0x21],
            &[0x1b, 0x15, 0x00],
            &[0x8b, 0x80, 0x84],
            &[0x21, 0xb8, 0x00, 0x06],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave643_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6430_0643;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1a],
            &[0x23],
            &[0x1b, 0x17, 0x00],
            &[0x8b, 0x80, 0x85],
            &[0x21, 0xba, 0x00, 0x07],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave649_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6490_0649;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1c],
            &[0x25],
            &[0x1b, 0x19, 0x00],
            &[0x8b, 0x80, 0x86],
            &[0x21, 0xbc, 0x00, 0x08],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave655_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6550_0655;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1e],
            &[0x27],
            &[0x1b, 0x1b, 0x00],
            &[0x8b, 0x80, 0x87],
            &[0x21, 0xbe, 0x00, 0x09],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave661_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6610_0661;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x20],
            &[0x29],
            &[0x1b, 0x1d, 0x00],
            &[0x8b, 0x80, 0x88],
            &[0x21, 0xc0, 0x00, 0x0a],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave667_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6670_0667;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x22],
            &[0x2b],
            &[0x1b, 0x1f, 0x00],
            &[0x8b, 0x80, 0x89],
            &[0x21, 0xc2, 0x00, 0x0b],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave673_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6730_0673;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave679_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6790_0679;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave685_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6850_0685;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave691_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6910_0691;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave697_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x6970_0697;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave703_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7030_0703;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave709_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7090_0709;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave715_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7150_0715;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave721_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7210_0721;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave727_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7270_0727;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave733_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7330_0733;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave739_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7390_0739;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave745_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7450_0745;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave751_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7510_0751;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave757_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7570_0757;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave763_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7630_0763;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave769_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7690_0769;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave775_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7750_0775;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave781_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7810_0781;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave787_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7870_0787;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave793_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7930_0793;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave799_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x7990_0799;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave805_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8050_0805;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave811_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8110_0811;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave817_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8170_0817;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave823_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8230_0823;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave829_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8290_0829;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave835_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8350_0835;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave841_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8410_0841;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave847_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8470_0847;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave853_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8530_0853;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave859_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8590_0859;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave865_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8650_0865;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave871_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8710_0871;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave877_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8770_0877;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave883_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8830_0883;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave889_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8890_0889;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave895_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x8950_0895;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave901_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9010_0901;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave907_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9070_0907;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave913_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9130_0913;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave919_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9190_0919;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave925_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9250_0925;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave931_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9310_0931;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave937_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9370_0937;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave943_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9430_0943;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave949_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9490_0949;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave955_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9550_0955;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave961_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9610_0961;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave967_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9670_0967;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave972_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9720_0972;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave978_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9780_0978;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave984_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9840_0984;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave990_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9900_0990;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave996_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x9960_0996;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1002_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1002_1002;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1008_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1008_1008;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1014_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1014_1014;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1020_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1020_1020;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1026_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1026_1026;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1032_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1032_1032;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1038_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1038_1038;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1044_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1044_1044;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1050_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1050_1050;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1056_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1056_1056;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1066_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1066_1066;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1072_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1072_1072;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1078_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1078_1078;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1084_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1084_1084;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1090_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1090_1090;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1096_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1096_1096;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1102_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1102_1102;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1108_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1108_1108;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1114_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1114_1114;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1120_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1120_1120;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1126_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1126_1126;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1132_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1132_1132;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1138_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1138_1138;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1144_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1144_1144;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1150_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1150_1150;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1161_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1161_1161;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1168_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1168_1168;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1174_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1174_1174;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1180_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1180_1180;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1186_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1186_1186;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1193_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1193_1193;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1199_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1199_1199;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1205_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1205_1205;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1211_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1211_1211;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1217_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1217_1217;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1223_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1223_1223;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1229_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1229_1229;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1235_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1235_1235;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1241_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1241_1241;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1247_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1247_1247;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1252_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1252_1252;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1257_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1257_1257;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1262_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1262_1262;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1267_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1267_1267;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1272_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1272_1272;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1277_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1277_1277;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1282_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1282_1282;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1287_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1287_1287;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1292_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1292_1292;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1298_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1298_1298;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1304_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1304_1304;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24],
            &[0x2d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0x80, 0x8a],
            &[0x21, 0xc4, 0x00, 0x0c],
        ];
        let caps = [0usize, 1, 7, 15, 16, 32, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 3);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1310_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1310_1310;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x06],
            &[0x15, 0x00],
            &[0x1b, 0x1f, 0x00],
            &[0x8b, 0x02, 0x80],
            &[0x21, 0x48, 0x00, 0x14],
        ];
        let caps = [0usize, 1, 8, 15, 16, 31, 64, 384, 6144];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 72;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1318_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1318_1318;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x16],
            &[0x25, 0x00],
            &[0x1b, 0x20, 0x00],
            &[0x8b, 0x04, 0x82],
            &[0x21, 0x84, 0x00, 0x18],
        ];
        let caps = [0usize, 1, 9, 15, 16, 33, 80, 448, 7168];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 68;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1324_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1324_1324;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x26],
            &[0x35, 0x00],
            &[0x1b, 0x22, 0x00],
            &[0x8b, 0x06, 0x84],
            &[0x21, 0xa4, 0x00, 0x1c],
        ];
        let caps = [0usize, 1, 10, 15, 16, 34, 96, 512, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1330_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1330_1330;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x36],
            &[0x45, 0x00],
            &[0x1b, 0x23, 0x00],
            &[0x8b, 0x08, 0x86],
            &[0x21, 0xc4, 0x00, 0x20],
        ];
        let caps = [0usize, 1, 11, 15, 16, 35, 128, 640, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1336_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1336_1336;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x46],
            &[0x55, 0x00],
            &[0x1b, 0x24, 0x00],
            &[0x8b, 0x0a, 0x88],
            &[0x21, 0xe4, 0x00, 0x24],
        ];
        let caps = [0usize, 1, 12, 15, 16, 36, 160, 768, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1342_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1342_1342;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x56],
            &[0x65, 0x00],
            &[0x1b, 0x25, 0x00],
            &[0x8b, 0x0c, 0x8a],
            &[0x21, 0x04, 0x01, 0x28],
        ];
        let caps = [0usize, 1, 13, 15, 16, 37, 192, 896, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1348_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1348_1348;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x66],
            &[0x75, 0x00],
            &[0x1b, 0x26, 0x00],
            &[0x8b, 0x0e, 0x8c],
            &[0x21, 0x24, 0x01, 0x2c],
        ];
        let caps = [0usize, 1, 14, 15, 16, 38, 224, 1024, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1354_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1354_1354;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x76],
            &[0x05, 0x01],
            &[0x1b, 0x27, 0x00],
            &[0x8b, 0x10, 0x8e],
            &[0x21, 0x44, 0x01, 0x30],
        ];
        let caps = [0usize, 1, 15, 16, 31, 39, 256, 1152, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1360_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1360_1360;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x06, 0x01],
            &[0x15, 0x01],
            &[0x1b, 0x28, 0x00],
            &[0x8b, 0x12, 0x90],
            &[0x21, 0x64, 0x01, 0x34],
        ];
        let caps = [0usize, 1, 15, 16, 32, 40, 288, 1280, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1366_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1366_1366;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x16, 0x01],
            &[0x25, 0x01],
            &[0x1b, 0x29, 0x00],
            &[0x8b, 0x14, 0x92],
            &[0x21, 0x84, 0x01, 0x38],
        ];
        let caps = [0usize, 1, 15, 16, 33, 41, 320, 1408, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1372_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1372_1372;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x26, 0x01],
            &[0x35, 0x01],
            &[0x1b, 0x2a, 0x00],
            &[0x8b, 0x16, 0x94],
            &[0x21, 0xa4, 0x01, 0x3c],
        ];
        let caps = [0usize, 1, 15, 16, 34, 42, 352, 1536, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1378_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1378_1378;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x36, 0x01],
            &[0x45, 0x01],
            &[0x1b, 0x2b, 0x00],
            &[0x8b, 0x18, 0x96],
            &[0x21, 0xc4, 0x01, 0x40],
        ];
        let caps = [0usize, 1, 15, 16, 35, 43, 384, 1664, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1384_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1384_1384;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x46, 0x01],
            &[0x55, 0x01],
            &[0x1b, 0x2c, 0x00],
            &[0x8b, 0x1a, 0x98],
            &[0x21, 0xe4, 0x01, 0x44],
        ];
        let caps = [0usize, 1, 15, 16, 36, 44, 416, 1792, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1390_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1390_1390;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x56, 0x01],
            &[0x65, 0x01],
            &[0x1b, 0x2d, 0x00],
            &[0x8b, 0x1c, 0x9a],
            &[0x21, 0x04, 0x02, 0x48],
        ];
        let caps = [0usize, 1, 15, 16, 37, 45, 448, 1920, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1396_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1396_1396;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x57, 0x02],
            &[0x66, 0x02],
            &[0x1b, 0x2e, 0x00],
            &[0x8b, 0x1d, 0x9b],
            &[0x21, 0x05, 0x03, 0x49],
        ];
        let caps = [0usize, 1, 15, 16, 38, 46, 449, 1921, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1402_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1402_1402;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x58, 0x03],
            &[0x67, 0x03],
            &[0x1b, 0x2f, 0x00],
            &[0x8b, 0x1e, 0x9c],
            &[0x21, 0x06, 0x04, 0x4a],
        ];
        let caps = [0usize, 1, 15, 16, 39, 47, 450, 1922, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1408_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1408_1408;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x59, 0x04],
            &[0x68, 0x04],
            &[0x1b, 0x30, 0x00],
            &[0x8b, 0x1f, 0x9d],
            &[0x21, 0x07, 0x05, 0x4b],
        ];
        let caps = [0usize, 1, 15, 16, 40, 48, 451, 1923, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1414_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1414_1414;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5a, 0x05],
            &[0x69, 0x05],
            &[0x1b, 0x31, 0x00],
            &[0x8b, 0x20, 0x9e],
            &[0x21, 0x08, 0x06, 0x4c],
        ];
        let caps = [0usize, 1, 15, 16, 41, 49, 452, 1924, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1420_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1420_1420;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5b, 0x06],
            &[0x6a, 0x06],
            &[0x1b, 0x32, 0x00],
            &[0x8b, 0x21, 0x9f],
            &[0x21, 0x09, 0x07, 0x4d],
        ];
        let caps = [0usize, 1, 15, 16, 42, 50, 453, 1925, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1426_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1426_1426;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5c, 0x07],
            &[0x6b, 0x07],
            &[0x1b, 0x33, 0x00],
            &[0x8b, 0x22, 0xa0],
            &[0x21, 0x0a, 0x08, 0x4e],
        ];
        let caps = [0usize, 1, 15, 16, 43, 51, 454, 1926, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1432_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1432_1432;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5d, 0x08],
            &[0x6c, 0x08],
            &[0x1b, 0x34, 0x00],
            &[0x8b, 0x23, 0xa1],
            &[0x21, 0x0b, 0x09, 0x4f],
        ];
        let caps = [0usize, 1, 15, 16, 44, 52, 455, 1927, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1437_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1437_1437;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5e, 0x09],
            &[0x6d, 0x09],
            &[0x1b, 0x35, 0x00],
            &[0x8b, 0x24, 0xa2],
            &[0x21, 0x0c, 0x0a, 0x50],
        ];
        let caps = [0usize, 1, 15, 16, 45, 53, 456, 1928, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1443_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1443_1443;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5f, 0x0a],
            &[0x6e, 0x0a],
            &[0x1b, 0x36, 0x00],
            &[0x8b, 0x25, 0xa3],
            &[0x21, 0x0d, 0x0b, 0x51],
        ];
        let caps = [0usize, 1, 15, 16, 46, 54, 457, 1929, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1449_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1449_1449;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x60, 0x0b],
            &[0x6f, 0x0b],
            &[0x1b, 0x37, 0x00],
            &[0x8b, 0x26, 0xa4],
            &[0x21, 0x0e, 0x0c, 0x52],
        ];
        let caps = [0usize, 1, 15, 16, 47, 55, 458, 1930, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1455_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1455_1455;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x61, 0x0c],
            &[0x70, 0x0c],
            &[0x1b, 0x38, 0x00],
            &[0x8b, 0x27, 0xa5],
            &[0x21, 0x0f, 0x0d, 0x53],
        ];
        let caps = [0usize, 1, 15, 16, 48, 56, 459, 1931, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1461_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1461_1461;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x62, 0x0d],
            &[0x71, 0x0d],
            &[0x1b, 0x39, 0x00],
            &[0x8b, 0x28, 0xa6],
            &[0x21, 0x10, 0x0e, 0x54],
        ];
        let caps = [0usize, 1, 15, 16, 49, 57, 460, 1932, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1467_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1467_1467;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x0e],
            &[0x72, 0x0e],
            &[0x1b, 0x3a, 0x00],
            &[0x8b, 0x29, 0xa7],
            &[0x21, 0x11, 0x0f, 0x55],
        ];
        let caps = [0usize, 1, 15, 16, 50, 58, 461, 1933, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1473_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1473_1473;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x0f],
            &[0x72, 0x0f],
            &[0x1b, 0x3b, 0x00],
            &[0x8b, 0x2a, 0xa8],
            &[0x21, 0x12, 0x10, 0x56],
        ];
        let caps = [0usize, 1, 15, 16, 51, 59, 462, 1934, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1479_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1479_1479;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x10],
            &[0x72, 0x10],
            &[0x1b, 0x3c, 0x00],
            &[0x8b, 0x2b, 0xa9],
            &[0x21, 0x13, 0x11, 0x57],
        ];
        let caps = [0usize, 1, 15, 16, 52, 60, 463, 1935, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1485_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1485_1485;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x11],
            &[0x72, 0x11],
            &[0x1b, 0x3d, 0x00],
            &[0x8b, 0x2c, 0xaa],
            &[0x21, 0x14, 0x12, 0x58],
        ];
        let caps = [0usize, 1, 15, 16, 53, 61, 464, 1936, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1491_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1491_1491;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x12],
            &[0x72, 0x12],
            &[0x1b, 0x3e, 0x00],
            &[0x8b, 0x2d, 0xab],
            &[0x21, 0x15, 0x13, 0x59],
        ];
        let caps = [0usize, 1, 15, 16, 54, 62, 465, 1937, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn decompress_into_reuses_capacity_and_clears_on_error() {
        let mut out = Vec::with_capacity(4096);
        let initial_cap = out.capacity();
        let initial_ptr = out.as_ptr();
        decompress_into(BROTLI_32_A, 1024, &mut out).expect("valid stream");
        assert_eq!(out, vec![b'A'; 32]);
        assert_eq!(out.capacity(), initial_cap);
        assert_eq!(out.as_ptr(), initial_ptr);

        assert_eq!(decompress_into(BROTLI_32_A, 16, &mut out), Err(-2));
        assert!(out.is_empty());
        assert_eq!(out.capacity(), initial_cap);
        assert_eq!(out.as_ptr(), initial_ptr);

        decompress_into(BROTLI_EMPTY, 0, &mut out).expect("empty stream");
        assert!(out.is_empty());
        assert_eq!(out.capacity(), initial_cap);

        assert_eq!(decompress_into(&[0xff, 0xff], 1024, &mut out), Err(-1));
        assert!(out.is_empty());
    }

    #[test]
    fn wave1498_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1498_1498;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x13],
            &[0x72, 0x13],
            &[0x1b, 0x3f, 0x00],
            &[0x8b, 0x2e, 0xac],
            &[0x21, 0x16, 0x14, 0x5a],
        ];
        let caps = [0usize, 1, 15, 16, 55, 63, 466, 1938, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1504_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1504_1504;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x14],
            &[0x72, 0x14],
            &[0x1b, 0x40, 0x00],
            &[0x8b, 0x2f, 0xad],
            &[0x21, 0x17, 0x15, 0x5b],
        ];
        let caps = [0usize, 1, 15, 16, 56, 64, 467, 1939, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1510_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1510_1510;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x15],
            &[0x72, 0x15],
            &[0x1b, 0x41, 0x00],
            &[0x8b, 0x30, 0xae],
            &[0x21, 0x18, 0x16, 0x5c],
        ];
        let caps = [0usize, 1, 15, 16, 57, 65, 468, 1940, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1516_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1516_1516;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x16],
            &[0x72, 0x16],
            &[0x1b, 0x42, 0x00],
            &[0x8b, 0x31, 0xaf],
            &[0x21, 0x19, 0x17, 0x5d],
        ];
        let caps = [0usize, 1, 15, 16, 58, 66, 469, 1941, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1522_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1522_1522;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x17],
            &[0x72, 0x17],
            &[0x1b, 0x43, 0x00],
            &[0x8b, 0x32, 0xb0],
            &[0x21, 0x1a, 0x18, 0x5e],
        ];
        let caps = [0usize, 1, 15, 16, 59, 67, 470, 1942, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1528_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1528_1528;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x18],
            &[0x72, 0x18],
            &[0x1b, 0x44, 0x00],
            &[0x8b, 0x33, 0xb1],
            &[0x21, 0x1b, 0x19, 0x5f],
        ];
        let caps = [0usize, 1, 15, 16, 60, 68, 471, 1943, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1534_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1534_1534;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x19],
            &[0x72, 0x19],
            &[0x1b, 0x45, 0x00],
            &[0x8b, 0x34, 0xb2],
            &[0x21, 0x1c, 0x1a, 0x60],
        ];
        let caps = [0usize, 1, 15, 16, 61, 69, 472, 1944, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1540_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1540_1540;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x64, 0x1a],
            &[0x73, 0x1a],
            &[0x1b, 0x46, 0x00],
            &[0x8b, 0x35, 0xb3],
            &[0x21, 0x1d, 0x1b, 0x61],
        ];
        let caps = [0usize, 1, 15, 16, 62, 70, 476, 1952, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1546_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1546_1546;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x65, 0x1b],
            &[0x74, 0x1b],
            &[0x1b, 0x47, 0x00],
            &[0x8b, 0x36, 0xb4],
            &[0x21, 0x1e, 0x1c, 0x62],
        ];
        let caps = [0usize, 1, 15, 16, 63, 71, 480, 1960, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1552_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1552_1552;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x66, 0x1c],
            &[0x75, 0x1c],
            &[0x1b, 0x48, 0x00],
            &[0x8b, 0x37, 0xb5],
            &[0x21, 0x1f, 0x1d, 0x63],
        ];
        let caps = [0usize, 1, 15, 16, 64, 72, 484, 1968, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1558_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1558_1558;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x67, 0x1d],
            &[0x76, 0x1d],
            &[0x1b, 0x49, 0x00],
            &[0x8b, 0x38, 0xb6],
            &[0x21, 0x20, 0x1e, 0x64],
        ];
        let caps = [0usize, 1, 15, 16, 65, 73, 488, 1976, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1564_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1564_1564;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x68, 0x1e],
            &[0x77, 0x1e],
            &[0x1b, 0x4a, 0x00],
            &[0x8b, 0x39, 0xb7],
            &[0x21, 0x21, 0x1f, 0x65],
        ];
        let caps = [0usize, 1, 15, 16, 66, 74, 492, 1984, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1570_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1570_1570;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x69, 0x1f],
            &[0x78, 0x1f],
            &[0x1b, 0x4b, 0x00],
            &[0x8b, 0x3a, 0xb8],
            &[0x21, 0x22, 0x20, 0x66],
        ];
        let caps = [0usize, 1, 15, 16, 67, 75, 496, 1992, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1576_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1576_1576;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6a, 0x20],
            &[0x79, 0x20],
            &[0x1b, 0x4c, 0x00],
            &[0x8b, 0x3b, 0xb9],
            &[0x21, 0x23, 0x21, 0x67],
        ];
        let caps = [0usize, 1, 15, 16, 68, 76, 500, 2000, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1582_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1582_1582;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6b, 0x21],
            &[0x7a, 0x21],
            &[0x1b, 0x4d, 0x00],
            &[0x8b, 0x3c, 0xba],
            &[0x21, 0x24, 0x22, 0x68],
        ];
        let caps = [0usize, 1, 15, 16, 69, 77, 504, 2008, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1588_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1588_1588;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6c, 0x22],
            &[0x7b, 0x22],
            &[0x1b, 0x4e, 0x00],
            &[0x8b, 0x3d, 0xbb],
            &[0x21, 0x25, 0x23, 0x69],
        ];
        let caps = [0usize, 1, 15, 16, 70, 78, 508, 2016, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1594_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1594_1594;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6d, 0x23],
            &[0x7c, 0x23],
            &[0x1b, 0x4f, 0x00],
            &[0x8b, 0x3e, 0xbc],
            &[0x21, 0x26, 0x24, 0x6a],
        ];
        let caps = [0usize, 1, 15, 16, 71, 79, 512, 2024, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1600_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1600_1600;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6e, 0x24],
            &[0x7d, 0x24],
            &[0x1b, 0x50, 0x00],
            &[0x8b, 0x3f, 0xbd],
            &[0x21, 0x27, 0x25, 0x6b],
        ];
        let caps = [0usize, 1, 15, 16, 72, 80, 516, 2032, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1606_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1606_1606;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6f, 0x25],
            &[0x7e, 0x25],
            &[0x1b, 0x51, 0x00],
            &[0x8b, 0x40, 0xbe],
            &[0x21, 0x28, 0x26, 0x6c],
        ];
        let caps = [0usize, 1, 15, 16, 73, 81, 520, 2040, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1612_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1612_1612;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x70, 0x26],
            &[0x7f, 0x26],
            &[0x1b, 0x52, 0x00],
            &[0x8b, 0x41, 0xbf],
            &[0x21, 0x29, 0x27, 0x6d],
        ];
        let caps = [0usize, 1, 15, 16, 74, 82, 524, 2048, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1618_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1618_1618;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x71, 0x27],
            &[0x80, 0x27],
            &[0x1b, 0x53, 0x00],
            &[0x8b, 0x42, 0xc0],
            &[0x21, 0x2a, 0x28, 0x6e],
        ];
        let caps = [0usize, 1, 15, 16, 75, 83, 528, 2056, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1624_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1624_1624;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x61, 0x19],
            &[0x90, 0x31],
            &[0x1b, 0x47, 0x00],
            &[0x8b, 0x56, 0xc0],
            &[0x21, 0x34, 0x2c, 0x72],
        ];
        let caps = [0usize, 1, 7, 16, 63, 95, 512, 2048, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1630_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1630_1630;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x51, 0x13],
            &[0xa0, 0x2d],
            &[0x1b, 0x3b, 0x00],
            &[0x8b, 0x62, 0xc0],
            &[0x21, 0x40, 0x30, 0x76],
        ];
        let caps = [0usize, 1, 9, 16, 47, 103, 520, 2064, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1636_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1636_1636;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x41, 0x0f],
            &[0xb0, 0x29],
            &[0x1b, 0x2f, 0x00],
            &[0x8b, 0x6e, 0xc0],
            &[0x21, 0x4c, 0x34, 0x7a],
        ];
        let caps = [0usize, 1, 11, 16, 55, 111, 524, 2072, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1642_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1642_1642;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x31, 0x0b],
            &[0xc0, 0x25],
            &[0x1b, 0x23, 0x00],
            &[0x8b, 0x76, 0xc0],
            &[0x21, 0x54, 0x38, 0x7e],
        ];
        let caps = [0usize, 1, 13, 16, 59, 119, 532, 2080, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1648_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1648_1648;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x21, 0x07],
            &[0xd0, 0x21],
            &[0x1b, 0x17, 0x00],
            &[0x8b, 0x7e, 0xc0],
            &[0x21, 0x5c, 0x3c, 0x82],
        ];
        let caps = [0usize, 1, 15, 16, 63, 127, 540, 2088, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1654_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1654_1654;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x11, 0x05],
            &[0xe0, 0x1d],
            &[0x1b, 0x11, 0x00],
            &[0x8b, 0x86, 0xc0],
            &[0x21, 0x64, 0x40, 0x86],
        ];
        let caps = [0usize, 1, 5, 16, 43, 135, 548, 2096, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1660_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1660_1660;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x01, 0x03],
            &[0xf0, 0x19],
            &[0x1b, 0x0b, 0x00],
            &[0x8b, 0x8e, 0xc0],
            &[0x21, 0x6c, 0x44, 0x8a],
        ];
        let caps = [0usize, 1, 3, 16, 39, 143, 556, 2104, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1666_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1666_1666;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x09],
            &[0xe8, 0x15],
            &[0x1b, 0x0d, 0x00],
            &[0x8b, 0x96, 0xc0],
            &[0x21, 0x74, 0x48, 0x8e],
        ];
        let caps = [0usize, 1, 7, 16, 35, 151, 564, 2112, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1672_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1672_1672;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x25, 0x0d],
            &[0xd8, 0x11],
            &[0x1b, 0x19, 0x00],
            &[0x8b, 0x9e, 0xc0],
            &[0x21, 0x7c, 0x4c, 0x92],
        ];
        let caps = [0usize, 1, 9, 16, 31, 159, 572, 2120, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1678_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1678_1678;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x35, 0x11],
            &[0xc8, 0x0d],
            &[0x1b, 0x21, 0x00],
            &[0x8b, 0xa6, 0xc0],
            &[0x21, 0x84, 0x50, 0x96],
        ];
        let caps = [0usize, 1, 11, 16, 27, 167, 580, 2128, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1684_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1684_1684;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x45, 0x15],
            &[0xb8, 0x09],
            &[0x1b, 0x29, 0x00],
            &[0x8b, 0xae, 0xc0],
            &[0x21, 0x8c, 0x54, 0x9a],
        ];
        let caps = [0usize, 1, 13, 16, 23, 175, 588, 2136, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1690_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1690_1690;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x55, 0x19],
            &[0xa8, 0x05],
            &[0x1b, 0x31, 0x00],
            &[0x8b, 0xb6, 0xc0],
            &[0x21, 0x94, 0x58, 0x9e],
        ];
        let caps = [0usize, 1, 15, 16, 19, 183, 596, 2144, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1696_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1696_1696;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x65, 0x1d],
            &[0x98, 0x01],
            &[0x1b, 0x39, 0x00],
            &[0x8b, 0xbe, 0xc0],
            &[0x21, 0x9c, 0x5c, 0xa2],
        ];
        let caps = [0usize, 1, 5, 16, 15, 191, 604, 2152, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1702_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1702_1702;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x75, 0x05],
            &[0x88, 0x1d],
            &[0x1b, 0x41, 0x00],
            &[0x8b, 0xc6, 0xc0],
            &[0x21, 0xa4, 0x60, 0xa6],
        ];
        let caps = [0usize, 1, 7, 16, 11, 199, 612, 2160, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1708_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1708_1708;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x05, 0x09],
            &[0xf8, 0x19],
            &[0x1b, 0x49, 0x00],
            &[0x8b, 0xce, 0xc0],
            &[0x21, 0xac, 0x64, 0xaa],
        ];
        let caps = [0usize, 1, 9, 16, 13, 207, 620, 2168, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1714_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1714_1714;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x0d],
            &[0xe8, 0x15],
            &[0x1b, 0x51, 0x00],
            &[0x8b, 0xd6, 0xc0],
            &[0x21, 0xb4, 0x68, 0xae],
        ];
        let caps = [0usize, 1, 11, 16, 17, 215, 628, 2176, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1720_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1720_1720;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x0e],
            &[0xe8, 0x16],
            &[0x1b, 0x52, 0x00],
            &[0x8b, 0xd7, 0xc0],
            &[0x21, 0xb5, 0x68, 0xaf],
        ];
        let caps = [0usize, 1, 13, 16, 17, 219, 634, 2188, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1726_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1726_1726;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x0f],
            &[0xe8, 0x17],
            &[0x1b, 0x53, 0x00],
            &[0x8b, 0xd8, 0xc0],
            &[0x21, 0xb6, 0x68, 0xb0],
        ];
        let caps = [0usize, 1, 15, 16, 17, 223, 640, 2200, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1732_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1732_1732;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x10],
            &[0xe8, 0x18],
            &[0x1b, 0x54, 0x00],
            &[0x8b, 0xd9, 0xc0],
            &[0x21, 0xb7, 0x68, 0xb1],
        ];
        let caps = [0usize, 1, 17, 18, 19, 227, 646, 2212, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1738_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1738_1738;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x11],
            &[0xe8, 0x19],
            &[0x1b, 0x55, 0x00],
            &[0x8b, 0xda, 0xc0],
            &[0x21, 0xb8, 0x68, 0xb2],
        ];
        let caps = [0usize, 1, 19, 20, 21, 231, 652, 2224, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1744_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1744_1744;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x12],
            &[0xe8, 0x1a],
            &[0x1b, 0x56, 0x00],
            &[0x8b, 0xdb, 0xc0],
            &[0x21, 0xb9, 0x68, 0xb3],
        ];
        let caps = [0usize, 1, 21, 22, 23, 235, 658, 2236, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1750_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1750_1750;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x13],
            &[0xe8, 0x1b],
            &[0x1b, 0x57, 0x00],
            &[0x8b, 0xdc, 0xc0],
            &[0x21, 0xba, 0x68, 0xb4],
        ];
        let caps = [0usize, 1, 23, 24, 25, 239, 664, 2248, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1756_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1756_1756;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x14],
            &[0xe8, 0x1c],
            &[0x1b, 0x58, 0x00],
            &[0x8b, 0xdd, 0xc0],
            &[0x21, 0xbb, 0x68, 0xb5],
        ];
        let caps = [0usize, 1, 25, 26, 27, 243, 670, 2260, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1762_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1762_1762;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x15],
            &[0xe8, 0x1d],
            &[0x1b, 0x59, 0x00],
            &[0x8b, 0xde, 0xc0],
            &[0x21, 0xbc, 0x68, 0xb6],
        ];
        let caps = [0usize, 1, 27, 28, 29, 247, 676, 2272, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1768_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1768_1768;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x16],
            &[0xe8, 0x1e],
            &[0x1b, 0x5a, 0x00],
            &[0x8b, 0xdf, 0xc0],
            &[0x21, 0xbd, 0x68, 0xb7],
        ];
        let caps = [0usize, 1, 29, 30, 31, 251, 682, 2284, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1774_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1774_1774;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x17],
            &[0xe8, 0x1f],
            &[0x1b, 0x5b, 0x00],
            &[0x8b, 0xe0, 0xc0],
            &[0x21, 0xbe, 0x68, 0xb8],
        ];
        let caps = [0usize, 1, 31, 32, 33, 255, 688, 2296, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1780_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1780_1780;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x18],
            &[0xe8, 0x20],
            &[0x1b, 0x5c, 0x00],
            &[0x8b, 0xe1, 0xc0],
            &[0x21, 0xbf, 0x68, 0xb9],
        ];
        let caps = [0usize, 1, 33, 34, 35, 259, 694, 2308, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1786_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1786_1786;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x19],
            &[0xe8, 0x21],
            &[0x1b, 0x5d, 0x00],
            &[0x8b, 0xe2, 0xc0],
            &[0x21, 0xc0, 0x68, 0xba],
        ];
        let caps = [0usize, 1, 35, 36, 37, 263, 700, 2320, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1792_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1792_1792;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x1a],
            &[0xe8, 0x22],
            &[0x1b, 0x5e, 0x00],
            &[0x8b, 0xe3, 0xc0],
            &[0x21, 0xc1, 0x68, 0xbb],
        ];
        let caps = [0usize, 1, 37, 38, 39, 267, 706, 2332, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1798_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1798_1798;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x1b],
            &[0xe8, 0x23],
            &[0x1b, 0x5f, 0x00],
            &[0x8b, 0xe4, 0xc0],
            &[0x21, 0xc2, 0x68, 0xbc],
        ];
        let caps = [0usize, 1, 39, 40, 41, 271, 712, 2344, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1804_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1804_1804;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x1c],
            &[0xe8, 0x24],
            &[0x1b, 0x60, 0x00],
            &[0x8b, 0xe5, 0xc0],
            &[0x21, 0xc3, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 41, 42, 43, 275, 718, 2356, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1810_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1810_1810;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x1d],
            &[0xe8, 0x25],
            &[0x1b, 0x61, 0x00],
            &[0x8b, 0xe6, 0xc0],
            &[0x21, 0xc4, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 42, 43, 44, 276, 719, 2357, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1816_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1816_1816;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x1e],
            &[0xe8, 0x26],
            &[0x1b, 0x62, 0x00],
            &[0x8b, 0xe7, 0xc0],
            &[0x21, 0xc5, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 43, 44, 45, 277, 720, 2358, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1822_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1822_1822;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x1f],
            &[0xe8, 0x27],
            &[0x1b, 0x63, 0x00],
            &[0x8b, 0xe8, 0xc0],
            &[0x21, 0xc6, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 44, 45, 46, 278, 721, 2359, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1828_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1828_1828;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x20],
            &[0xe8, 0x28],
            &[0x1b, 0x64, 0x00],
            &[0x8b, 0xe9, 0xc0],
            &[0x21, 0xc7, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 45, 46, 47, 279, 722, 2360, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1834_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1834_1834;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x21],
            &[0xe8, 0x29],
            &[0x1b, 0x65, 0x00],
            &[0x8b, 0xea, 0xc0],
            &[0x21, 0xc8, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 46, 47, 48, 280, 723, 2361, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1840_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1840_1840;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x22],
            &[0xe8, 0x2a],
            &[0x1b, 0x66, 0x00],
            &[0x8b, 0xeb, 0xc0],
            &[0x21, 0xc9, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 47, 48, 49, 281, 724, 2362, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1846_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1846_1846;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x23],
            &[0xe8, 0x2b],
            &[0x1b, 0x67, 0x00],
            &[0x8b, 0xec, 0xc0],
            &[0x21, 0xca, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 48, 49, 50, 282, 725, 2363, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1852_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1852_1852;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x24],
            &[0xe8, 0x2c],
            &[0x1b, 0x68, 0x00],
            &[0x8b, 0xed, 0xc0],
            &[0x21, 0xcb, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 49, 50, 51, 283, 726, 2364, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1858_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1858_1858;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x25],
            &[0xe8, 0x2d],
            &[0x1b, 0x69, 0x00],
            &[0x8b, 0xee, 0xc0],
            &[0x21, 0xcc, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 50, 51, 52, 284, 727, 2365, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1864_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1864_1864;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x26],
            &[0xe8, 0x2e],
            &[0x1b, 0x6a, 0x00],
            &[0x8b, 0xef, 0xc0],
            &[0x21, 0xcd, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 51, 52, 53, 285, 728, 2366, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1870_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1870_1870;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x27],
            &[0xe8, 0x2f],
            &[0x1b, 0x6b, 0x00],
            &[0x8b, 0xf0, 0xc0],
            &[0x21, 0xce, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 52, 53, 54, 286, 729, 2367, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1876_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1876_1876;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x28],
            &[0xe8, 0x30],
            &[0x1b, 0x6c, 0x00],
            &[0x8b, 0xf1, 0xc0],
            &[0x21, 0xcf, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 53, 54, 55, 287, 730, 2368, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1882_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1882_1882;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x29],
            &[0xe8, 0x31],
            &[0x1b, 0x6d, 0x00],
            &[0x8b, 0xf2, 0xc0],
            &[0x21, 0xd0, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 54, 55, 56, 288, 731, 2369, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1888_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1888_1888;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x15, 0x2a],
            &[0xe8, 0x32],
            &[0x1b, 0x6e, 0x00],
            &[0x8b, 0xf3, 0xc0],
            &[0x21, 0xd1, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 55, 56, 57, 289, 732, 2370, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1894_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1894_1894;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x16, 0x2b],
            &[0xe9, 0x33],
            &[0x1c, 0x6f, 0x00],
            &[0x8c, 0xf4, 0xc0],
            &[0x22, 0xd2, 0x69, 0xbe],
        ];
        let caps = [0usize, 1, 57, 58, 59, 293, 738, 2380, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1900_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1900_1900;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x17, 0x2c],
            &[0xea, 0x34],
            &[0x1d, 0x70, 0x00],
            &[0x8d, 0xf5, 0xc0],
            &[0x23, 0xd3, 0x6a, 0xbf],
        ];
        let caps = [0usize, 1, 59, 60, 61, 297, 744, 2390, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1906_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1906_1906;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x18, 0x2d],
            &[0xeb, 0x35],
            &[0x1e, 0x71, 0x00],
            &[0x8e, 0xf6, 0xc0],
            &[0x24, 0xd4, 0x6b, 0xc0],
        ];
        let caps = [0usize, 1, 61, 62, 63, 301, 750, 2400, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1912_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1912_1912;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x19, 0x2e],
            &[0xec, 0x36],
            &[0x1f, 0x72, 0x00],
            &[0x8f, 0xf7, 0xc0],
            &[0x25, 0xd5, 0x6c, 0xc1],
        ];
        let caps = [0usize, 1, 63, 64, 65, 305, 756, 2410, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1918_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1918_1918;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1a, 0x2f],
            &[0xed, 0x37],
            &[0x20, 0x73, 0x00],
            &[0x90, 0xf8, 0xc0],
            &[0x26, 0xd6, 0x6d, 0xc2],
        ];
        let caps = [0usize, 1, 65, 66, 67, 309, 762, 2420, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1924_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1924_1924;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1b, 0x30],
            &[0xee, 0x38],
            &[0x21, 0x74, 0x00],
            &[0x91, 0xf9, 0xc0],
            &[0x27, 0xd7, 0x6e, 0xc3],
        ];
        let caps = [0usize, 1, 67, 68, 69, 313, 768, 2430, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1930_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1930_1930;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1c, 0x31],
            &[0xef, 0x39],
            &[0x22, 0x75, 0x00],
            &[0x92, 0xfa, 0xc0],
            &[0x28, 0xd8, 0x6f, 0xc4],
        ];
        let caps = [0usize, 1, 69, 70, 71, 317, 774, 2440, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1936_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1936_1936;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1d, 0x32],
            &[0xf0, 0x3a],
            &[0x23, 0x76, 0x00],
            &[0x93, 0xfb, 0xc0],
            &[0x29, 0xd9, 0x70, 0xc5],
        ];
        let caps = [0usize, 1, 71, 72, 73, 321, 780, 2450, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1942_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1942_1942;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1e, 0x33],
            &[0xf1, 0x3b],
            &[0x24, 0x77, 0x00],
            &[0x94, 0xfc, 0xc0],
            &[0x2a, 0xda, 0x71, 0xc6],
        ];
        let caps = [0usize, 1, 73, 74, 75, 325, 786, 2460, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1948_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1948_1948;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1f, 0x34],
            &[0xf2, 0x3c],
            &[0x25, 0x78, 0x00],
            &[0x95, 0xfd, 0xc0],
            &[0x2b, 0xdb, 0x72, 0xc7],
        ];
        let caps = [0usize, 1, 75, 76, 77, 329, 792, 2470, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1954_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1954_1954;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x20, 0x35],
            &[0xf3, 0x3d],
            &[0x26, 0x79, 0x00],
            &[0x96, 0xfe, 0xc0],
            &[0x2c, 0xdc, 0x73, 0xc8],
        ];
        let caps = [0usize, 1, 77, 78, 79, 333, 798, 2480, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1960_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1960_1960;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x21, 0x36],
            &[0xf4, 0x3e],
            &[0x27, 0x7a, 0x00],
            &[0x97, 0xff, 0xc0],
            &[0x2d, 0xdd, 0x74, 0xc9],
        ];
        let caps = [0usize, 1, 79, 80, 81, 337, 804, 2490, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1966_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1966_1966;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x22, 0x37],
            &[0xf5, 0x3f],
            &[0x28, 0x7b, 0x00],
            &[0x98, 0x00, 0xc0],
            &[0x2e, 0xde, 0x75, 0xca],
        ];
        let caps = [0usize, 1, 81, 82, 83, 341, 810, 2500, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1972_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1972_1972;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x23, 0x38],
            &[0xf6, 0x40],
            &[0x29, 0x7c, 0x00],
            &[0x99, 0x01, 0xc0],
            &[0x2f, 0xdf, 0x76, 0xcb],
        ];
        let caps = [0usize, 1, 83, 84, 85, 345, 816, 2510, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1978_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1978_1978;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24, 0x39],
            &[0xf7, 0x41],
            &[0x2a, 0x7d, 0x00],
            &[0x9a, 0x02, 0xc0],
            &[0x30, 0xe0, 0x77, 0xcc],
        ];
        let caps = [0usize, 1, 85, 86, 87, 349, 822, 2520, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1984_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1984_1984;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x25, 0x3a],
            &[0xf8, 0x42],
            &[0x2b, 0x7e, 0x00],
            &[0x9b, 0x03, 0xc0],
            &[0x31, 0xe1, 0x78, 0xcd],
        ];
        let caps = [0usize, 1, 87, 88, 89, 353, 828, 2530, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1990_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1990_1990;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x26, 0x3b],
            &[0xf9, 0x43],
            &[0x2c, 0x7f, 0x00],
            &[0x9c, 0x04, 0xc0],
            &[0x32, 0xe2, 0x79, 0xce],
        ];
        let caps = [0usize, 1, 89, 90, 91, 357, 834, 2540, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave1996_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x1996_1996;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x27, 0x3c],
            &[0xfa, 0x44],
            &[0x2d, 0x80, 0x00],
            &[0x9d, 0x05, 0xc0],
            &[0x33, 0xe3, 0x7a, 0xcf],
        ];
        let caps = [0usize, 1, 91, 92, 93, 361, 840, 2550, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2002_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2002_2002;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x28, 0x3d],
            &[0xfb, 0x45],
            &[0x2e, 0x81, 0x00],
            &[0x9e, 0x06, 0xc0],
            &[0x34, 0xe4, 0x7b, 0xd0],
        ];
        let caps = [0usize, 1, 93, 94, 95, 365, 846, 2560, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2008_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2008_2008;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x29, 0x3e],
            &[0xfc, 0x46],
            &[0x2f, 0x82, 0x00],
            &[0x9f, 0x07, 0xc0],
            &[0x35, 0xe5, 0x7c, 0xd1],
        ];
        let caps = [0usize, 1, 95, 96, 97, 369, 852, 2570, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2014_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2014_2014;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x2a, 0x3f],
            &[0xfd, 0x47],
            &[0x30, 0x83, 0x00],
            &[0xa0, 0x08, 0xc0],
            &[0x36, 0xe6, 0x7d, 0xd2],
        ];
        let caps = [0usize, 1, 97, 98, 99, 373, 858, 2580, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2020_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2020_2020;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x2b, 0x40],
            &[0xfe, 0x48],
            &[0x31, 0x84, 0x00],
            &[0xa1, 0x09, 0xc0],
            &[0x37, 0xe7, 0x7e, 0xd3],
        ];
        let caps = [0usize, 1, 99, 100, 101, 377, 864, 2590, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2026_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2026_2026;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x2c, 0x41],
            &[0xff, 0x49],
            &[0x32, 0x85, 0x00],
            &[0xa2, 0x0a, 0xc0],
            &[0x38, 0xe8, 0x7f, 0xd4],
        ];
        let caps = [0usize, 1, 101, 102, 103, 381, 870, 2600, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2032_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2032_2032;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x2d, 0x42],
            &[0x00, 0x4a],
            &[0x33, 0x86, 0x00],
            &[0xa3, 0x0b, 0xc0],
            &[0x39, 0xe9, 0x80, 0xd5],
        ];
        let caps = [0usize, 1, 103, 104, 105, 385, 876, 2610, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2038_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2038_2038;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x2e, 0x43],
            &[0x01, 0x4b],
            &[0x34, 0x87, 0x00],
            &[0xa4, 0x0c, 0xc0],
            &[0x3a, 0xea, 0x81, 0xd6],
        ];
        let caps = [0usize, 1, 105, 106, 107, 389, 882, 2620, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2044_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2044_2044;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x2f, 0x44],
            &[0x02, 0x4c],
            &[0x35, 0x88, 0x00],
            &[0xa5, 0x0d, 0xc0],
            &[0x3b, 0xeb, 0x82, 0xd7],
        ];
        let caps = [0usize, 1, 107, 108, 109, 393, 888, 2630, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2050_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2050_2050;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x30, 0x45],
            &[0x03, 0x4d],
            &[0x36, 0x89, 0x00],
            &[0xa6, 0x0e, 0xc0],
            &[0x3c, 0xec, 0x83, 0xd8],
        ];
        let caps = [0usize, 1, 109, 110, 111, 397, 894, 2640, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2056_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2056_2056;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x31, 0x46],
            &[0x04, 0x4e],
            &[0x37, 0x8a, 0x00],
            &[0xa7, 0x0f, 0xc0],
            &[0x3d, 0xed, 0x84, 0xd9],
        ];
        let caps = [0usize, 1, 111, 112, 113, 401, 900, 2650, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2062_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2062_2062;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x32, 0x47],
            &[0x05, 0x4f],
            &[0x38, 0x8b, 0x00],
            &[0xa8, 0x10, 0xc0],
            &[0x3e, 0xee, 0x85, 0xda],
        ];
        let caps = [0usize, 1, 113, 114, 115, 405, 906, 2660, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2068_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2068_2068;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x33, 0x48],
            &[0x06, 0x50],
            &[0x39, 0x8c, 0x00],
            &[0xa9, 0x11, 0xc0],
            &[0x3f, 0xef, 0x86, 0xdb],
        ];
        let caps = [0usize, 1, 115, 116, 117, 409, 912, 2670, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2074_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2074_2074;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x34, 0x49],
            &[0x07, 0x51],
            &[0x3a, 0x8d, 0x00],
            &[0xaa, 0x12, 0xc0],
            &[0x40, 0xf0, 0x87, 0xdc],
        ];
        let caps = [0usize, 1, 117, 118, 119, 413, 918, 2680, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2080_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2080_2080;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x35, 0x4a],
            &[0x08, 0x52],
            &[0x3b, 0x8e, 0x00],
            &[0xab, 0x13, 0xc0],
            &[0x41, 0xf1, 0x88, 0xdd],
        ];
        let caps = [0usize, 1, 119, 120, 121, 417, 924, 2690, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2086_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2086_2086;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x36, 0x4b],
            &[0x09, 0x53],
            &[0x3c, 0x8f, 0x00],
            &[0xac, 0x14, 0xc0],
            &[0x42, 0xf2, 0x89, 0xde],
        ];
        let caps = [0usize, 1, 121, 122, 123, 421, 930, 2700, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2092_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2092_2092;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x37, 0x4c],
            &[0x0a, 0x54],
            &[0x3d, 0x90, 0x00],
            &[0xad, 0x15, 0xc0],
            &[0x43, 0xf3, 0x8a, 0xdf],
        ];
        let caps = [0usize, 1, 123, 124, 125, 425, 936, 2710, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2098_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2098_2098;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x38, 0x4d],
            &[0x0b, 0x55],
            &[0x3e, 0x91, 0x00],
            &[0xae, 0x16, 0xc0],
            &[0x44, 0xf4, 0x8b, 0xe0],
        ];
        let caps = [0usize, 1, 125, 126, 127, 429, 942, 2720, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2104_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2104_2104;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x39, 0x4e],
            &[0x0c, 0x56],
            &[0x3f, 0x92, 0x00],
            &[0xaf, 0x17, 0xc0],
            &[0x45, 0xf5, 0x8c, 0xe1],
        ];
        let caps = [0usize, 1, 127, 128, 129, 433, 948, 2730, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2110_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2110_2110;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x3a, 0x4f],
            &[0x0d, 0x57],
            &[0x40, 0x93, 0x00],
            &[0xb0, 0x18, 0xc0],
            &[0x46, 0xf6, 0x8d, 0xe2],
        ];
        let caps = [0usize, 1, 129, 130, 131, 437, 954, 2740, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2116_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2116_2116;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x3b, 0x50],
            &[0x0e, 0x58],
            &[0x41, 0x94, 0x00],
            &[0xb1, 0x19, 0xc0],
            &[0x47, 0xf7, 0x8e, 0xe3],
        ];
        let caps = [0usize, 1, 131, 132, 133, 441, 960, 2750, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2122_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2122_2122;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x3c, 0x51],
            &[0x0f, 0x59],
            &[0x42, 0x95, 0x00],
            &[0xb2, 0x1a, 0xc0],
            &[0x48, 0xf8, 0x8f, 0xe4],
        ];
        let caps = [0usize, 1, 133, 134, 135, 445, 966, 2760, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2128_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2128_2128;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x3d, 0x52],
            &[0x10, 0x5a],
            &[0x43, 0x96, 0x00],
            &[0xb3, 0x1b, 0xc0],
            &[0x49, 0xf9, 0x90, 0xe5],
        ];
        let caps = [0usize, 1, 135, 136, 137, 449, 972, 2770, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2134_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2134_2134;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x3e, 0x53],
            &[0x11, 0x5b],
            &[0x44, 0x97, 0x00],
            &[0xb4, 0x1c, 0xc0],
            &[0x4a, 0xfa, 0x91, 0xe6],
        ];
        let caps = [0usize, 1, 137, 138, 139, 453, 978, 2780, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2140_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2140_2140;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x3f, 0x54],
            &[0x12, 0x5c],
            &[0x45, 0x98, 0x00],
            &[0xb5, 0x1d, 0xc0],
            &[0x4b, 0xfb, 0x92, 0xe7],
        ];
        let caps = [0usize, 1, 139, 140, 141, 457, 984, 2790, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2146_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2146_2146;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x40, 0x55],
            &[0x13, 0x5d],
            &[0x46, 0x99, 0x00],
            &[0xb6, 0x1e, 0xc0],
            &[0x4c, 0xfc, 0x93, 0xe8],
        ];
        let caps = [0usize, 1, 141, 142, 143, 461, 990, 2800, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2152_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2152_2152;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x41, 0x56],
            &[0x14, 0x5e],
            &[0x47, 0x9a, 0x00],
            &[0xb7, 0x1f, 0xc0],
            &[0x4d, 0xfd, 0x94, 0xe9],
        ];
        let caps = [0usize, 1, 143, 144, 145, 465, 996, 2810, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2158_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2158_2158;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x42, 0x57],
            &[0x15, 0x5f],
            &[0x48, 0x9b, 0x00],
            &[0xb8, 0x20, 0xc0],
            &[0x4e, 0xfe, 0x95, 0xea],
        ];
        let caps = [0usize, 1, 145, 146, 147, 469, 1002, 2820, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2164_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2164_2164;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x43, 0x58],
            &[0x16, 0x60],
            &[0x49, 0x9c, 0x00],
            &[0xb9, 0x21, 0xc0],
            &[0x4f, 0xff, 0x96, 0xeb],
        ];
        let caps = [0usize, 1, 147, 148, 149, 473, 1008, 2830, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2170_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2170_2170;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x44, 0x59],
            &[0x17, 0x61],
            &[0x4a, 0x9d, 0x00],
            &[0xba, 0x22, 0xc0],
            &[0x50, 0x00, 0x97, 0xec],
        ];
        let caps = [0usize, 1, 149, 150, 151, 477, 1014, 2840, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2176_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2176_2176;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x45, 0x5a],
            &[0x18, 0x62],
            &[0x4b, 0x9e, 0x00],
            &[0xbb, 0x23, 0xc0],
            &[0x51, 0x01, 0x98, 0xed],
        ];
        let caps = [0usize, 1, 151, 152, 153, 481, 1020, 2850, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2182_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2182_2182;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x46, 0x5b],
            &[0x19, 0x63],
            &[0x4c, 0x9f, 0x01],
            &[0xbc, 0x24, 0xc1],
            &[0x52, 0x02, 0x99, 0xee],
        ];
        let caps = [0usize, 1, 154, 155, 156, 487, 1024, 2860, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2188_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2188_2188;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x47, 0x5c],
            &[0x1a, 0x64],
            &[0x4d, 0xa0, 0x02],
            &[0xbd, 0x25, 0xc2],
            &[0x53, 0x03, 0x9a, 0xef],
        ];
        let caps = [0usize, 1, 157, 158, 159, 491, 1028, 2870, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2194_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2194_2194;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x48, 0x5d],
            &[0x1b, 0x65],
            &[0x4e, 0xa1, 0x03],
            &[0xbe, 0x26, 0xc3],
            &[0x54, 0x04, 0x9b, 0xf0],
        ];
        let caps = [0usize, 1, 160, 161, 162, 499, 1032, 2880, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2200_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2200_2200;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x49, 0x5e],
            &[0x1c, 0x66],
            &[0x4f, 0xa2, 0x04],
            &[0xbf, 0x27, 0xc4],
            &[0x55, 0x05, 0x9c, 0xf1],
        ];
        let caps = [0usize, 1, 163, 164, 165, 503, 1036, 2890, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2206_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2206_2206;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x4a, 0x5f],
            &[0x1d, 0x67],
            &[0x50, 0xa3, 0x05],
            &[0xc0, 0x28, 0xc5],
            &[0x56, 0x06, 0x9d, 0xf2],
        ];
        let caps = [0usize, 1, 166, 167, 168, 509, 1040, 2900, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2212_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2212_2212;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x4b, 0x60],
            &[0x1e, 0x68],
            &[0x51, 0xa4, 0x06],
            &[0xc1, 0x29, 0xc6],
            &[0x57, 0x07, 0x9e, 0xf3],
        ];
        let caps = [0usize, 1, 169, 170, 171, 513, 1044, 2910, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2218_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2218_2218;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x4c, 0x61],
            &[0x1f, 0x69],
            &[0x52, 0xa5, 0x07],
            &[0xc2, 0x2a, 0xc7],
            &[0x58, 0x08, 0x9f, 0xf4],
        ];
        let caps = [0usize, 1, 172, 173, 174, 521, 1048, 2920, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2224_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2224_2224;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x4d, 0x62],
            &[0x20, 0x6a],
            &[0x53, 0xa6, 0x08],
            &[0xc3, 0x2b, 0xc8],
            &[0x59, 0x09, 0xa0, 0xf5],
        ];
        let caps = [0usize, 1, 175, 176, 177, 523, 1052, 2930, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2230_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2230_2230;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x4e, 0x63],
            &[0x21, 0x6b],
            &[0x54, 0xa7, 0x09],
            &[0xc4, 0x2c, 0xc9],
            &[0x5a, 0x0a, 0xa1, 0xf6],
        ];
        let caps = [0usize, 1, 178, 179, 180, 541, 1056, 2940, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2236_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2236_2236;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x4f, 0x64],
            &[0x22, 0x6c],
            &[0x55, 0xa8, 0x0a],
            &[0xc5, 0x2d, 0xca],
            &[0x5b, 0x0b, 0xa2, 0xf7],
        ];
        let caps = [0usize, 1, 181, 182, 183, 547, 1060, 2950, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2242_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2242_2242;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x50, 0x65],
            &[0x23, 0x6d],
            &[0x56, 0xa9, 0x0b],
            &[0xc6, 0x2e, 0xcb],
            &[0x5c, 0x0c, 0xa3, 0xf8],
        ];
        let caps = [0usize, 1, 184, 185, 186, 557, 1064, 2960, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2248_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2248_2248;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x51, 0x66],
            &[0x24, 0x6e],
            &[0x57, 0xaa, 0x0c],
            &[0xc7, 0x2f, 0xcc],
            &[0x5d, 0x0d, 0xa4, 0xf9],
        ];
        let caps = [0usize, 1, 187, 188, 189, 563, 1068, 2970, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2254_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2254_2254;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x52, 0x67],
            &[0x25, 0x6f],
            &[0x58, 0xab, 0x0d],
            &[0xc8, 0x30, 0xcd],
            &[0x5e, 0x0e, 0xa5, 0xfa],
        ];
        let caps = [0usize, 1, 190, 191, 192, 569, 1072, 2980, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2260_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2260_2260;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x53, 0x68],
            &[0x26, 0x70],
            &[0x59, 0xac, 0x0e],
            &[0xc9, 0x31, 0xce],
            &[0x5f, 0x0f, 0xa6, 0xfb],
        ];
        let caps = [0usize, 1, 193, 194, 195, 571, 1076, 2990, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2266_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2266_2266;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x54, 0x69],
            &[0x27, 0x71],
            &[0x5a, 0xad, 0x0f],
            &[0xca, 0x32, 0xcf],
            &[0x60, 0x10, 0xa7, 0xfc],
        ];
        let caps = [0usize, 1, 196, 197, 198, 577, 1080, 3000, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2272_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2272_2272;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x55, 0x6a],
            &[0x28, 0x72],
            &[0x5b, 0xae, 0x10],
            &[0xcb, 0x33, 0xd0],
            &[0x61, 0x11, 0xa8, 0xfd],
        ];
        let caps = [0usize, 1, 199, 200, 201, 587, 1084, 3010, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2278_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2278_2278;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x56, 0x6b],
            &[0x29, 0x73],
            &[0x5c, 0xaf, 0x11],
            &[0xcc, 0x34, 0xd1],
            &[0x62, 0x12, 0xa9, 0xfe],
        ];
        let caps = [0usize, 1, 202, 203, 204, 593, 1088, 3020, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2284_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2284_2284;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x57, 0x6c],
            &[0x2a, 0x74],
            &[0x5d, 0xb0, 0x12],
            &[0xcd, 0x35, 0xd2],
            &[0x63, 0x13, 0xaa, 0xff],
        ];
        let caps = [0usize, 1, 205, 206, 207, 599, 1092, 3030, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2290_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2290_2290;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x58, 0x6d],
            &[0x2b, 0x75],
            &[0x5e, 0xb1, 0x13],
            &[0xce, 0x36, 0xd3],
            &[0x64, 0x14, 0xab, 0x00],
        ];
        let caps = [0usize, 1, 208, 209, 210, 601, 1096, 3040, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2296_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2296_2296;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x59, 0x6e],
            &[0x2c, 0x76],
            &[0x5f, 0xb2, 0x14],
            &[0xcf, 0x37, 0xd4],
            &[0x65, 0x15, 0xac, 0x01],
        ];
        let caps = [0usize, 1, 211, 212, 213, 607, 1100, 3050, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2302_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2302_2302;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5a, 0x6f],
            &[0x2d, 0x77],
            &[0x60, 0xb3, 0x15],
            &[0xd0, 0x38, 0xd5],
            &[0x66, 0x16, 0xad, 0x02],
        ];
        let caps = [0usize, 1, 214, 215, 216, 613, 1104, 3060, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2308_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2308_2308;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5b, 0x70],
            &[0x2e, 0x78],
            &[0x61, 0xb4, 0x16],
            &[0xd1, 0x39, 0xd6],
            &[0x67, 0x17, 0xae, 0x03],
        ];
        let caps = [0usize, 1, 217, 218, 219, 617, 1108, 3070, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2314_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2314_2314;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5c, 0x71],
            &[0x2f, 0x79],
            &[0x62, 0xb5, 0x17],
            &[0xd2, 0x3a, 0xd7],
            &[0x68, 0x18, 0xaf, 0x04],
        ];
        let caps = [0usize, 1, 220, 221, 222, 619, 1112, 3080, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2320_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2320_2320;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5d, 0x72],
            &[0x30, 0x7a],
            &[0x63, 0xb6, 0x18],
            &[0xd3, 0x3b, 0xd8],
            &[0x69, 0x19, 0xb0, 0x05],
        ];
        let caps = [0usize, 1, 223, 224, 225, 631, 1116, 3090, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2326_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2326_2326;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5e, 0x73],
            &[0x31, 0x7b],
            &[0x64, 0xb7, 0x19],
            &[0xd4, 0x3c, 0xd9],
            &[0x6a, 0x1a, 0xb1, 0x06],
        ];
        let caps = [0usize, 1, 224, 225, 226, 632, 1117, 3091, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2332_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2332_2332;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5f, 0x74],
            &[0x32, 0x7c],
            &[0x65, 0xb8, 0x1a],
            &[0xd5, 0x3d, 0xda],
            &[0x6b, 0x1b, 0xb2, 0x07],
        ];
        let caps = [0usize, 1, 225, 226, 227, 633, 1118, 3092, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2338_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2338_2338;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x60, 0x75],
            &[0x33, 0x7d],
            &[0x66, 0xb9, 0x1b],
            &[0xd6, 0x3e, 0xdb],
            &[0x6c, 0x1c, 0xb3, 0x08],
        ];
        let caps = [0usize, 1, 226, 227, 228, 634, 1119, 3093, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2344_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2344_2344;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x61, 0x76],
            &[0x34, 0x7e],
            &[0x67, 0xba, 0x1c],
            &[0xd7, 0x3f, 0xdc],
            &[0x6d, 0x1d, 0xb4, 0x09],
        ];
        let caps = [0usize, 1, 227, 228, 229, 635, 1120, 3094, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2350_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2350_2350;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x62, 0x77],
            &[0x35, 0x7f],
            &[0x68, 0xbb, 0x1d],
            &[0xd8, 0x40, 0xdd],
            &[0x6e, 0x1e, 0xb5, 0x0a],
        ];
        let caps = [0usize, 1, 228, 229, 230, 636, 1121, 3095, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2356_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2356_2356;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x63, 0x78],
            &[0x36, 0x80],
            &[0x69, 0xbc, 0x1e],
            &[0xd9, 0x41, 0xde],
            &[0x6f, 0x1f, 0xb6, 0x0b],
        ];
        let caps = [0usize, 1, 229, 230, 231, 637, 1122, 3096, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2362_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2362_2362;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x64, 0x79],
            &[0x37, 0x81],
            &[0x6a, 0xbd, 0x1f],
            &[0xda, 0x42, 0xdf],
            &[0x70, 0x20, 0xb7, 0x0c],
        ];
        let caps = [0usize, 1, 230, 231, 232, 638, 1123, 3097, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2368_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2368_2368;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x65, 0x7a],
            &[0x38, 0x82],
            &[0x6b, 0xbe, 0x20],
            &[0xdb, 0x43, 0xe0],
            &[0x71, 0x21, 0xb8, 0x0d],
        ];
        let caps = [0usize, 1, 231, 232, 233, 639, 1124, 3098, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2374_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2374_2374;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x66, 0x7b],
            &[0x39, 0x83],
            &[0x6c, 0xbf, 0x21],
            &[0xdc, 0x44, 0xe1],
            &[0x72, 0x22, 0xb9, 0x0e],
        ];
        let caps = [0usize, 1, 232, 233, 234, 640, 1125, 3099, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2380_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2380_2380;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x67, 0x7c],
            &[0x3a, 0x84],
            &[0x6d, 0xc0, 0x22],
            &[0xdd, 0x45, 0xe2],
            &[0x73, 0x23, 0xba, 0x0f],
        ];
        let caps = [0usize, 1, 233, 234, 235, 641, 1126, 3100, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2386_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2386_2386;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x68, 0x7d],
            &[0x3b, 0x85],
            &[0x6e, 0xc1, 0x23],
            &[0xde, 0x46, 0xe3],
            &[0x74, 0x24, 0xbb, 0x10],
        ];
        let caps = [0usize, 1, 234, 235, 236, 642, 1127, 3101, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2392_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2392_2392;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x69, 0x7e],
            &[0x3c, 0x86],
            &[0x6f, 0xc2, 0x24],
            &[0xdf, 0x47, 0xe4],
            &[0x75, 0x25, 0xbc, 0x11],
        ];
        let caps = [0usize, 1, 235, 236, 237, 643, 1128, 3102, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2398_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2398_2398;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6a, 0x7f],
            &[0x3d, 0x87],
            &[0x70, 0xc3, 0x25],
            &[0xe0, 0x48, 0xe5],
            &[0x76, 0x26, 0xbd, 0x12],
        ];
        let caps = [0usize, 1, 236, 237, 238, 644, 1129, 3103, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2404_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2404_2404;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6b, 0x80],
            &[0x3e, 0x88],
            &[0x71, 0xc4, 0x26],
            &[0xe1, 0x49, 0xe6],
            &[0x77, 0x27, 0xbe, 0x13],
        ];
        let caps = [0usize, 1, 237, 238, 239, 645, 1130, 3104, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2410_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2410_2410;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6c, 0x81],
            &[0x3f, 0x89],
            &[0x72, 0xc5, 0x27],
            &[0xe2, 0x4a, 0xe7],
            &[0x78, 0x28, 0xbf, 0x14],
        ];
        let caps = [0usize, 1, 238, 239, 240, 646, 1131, 3105, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2416_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2416_2416;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6d, 0x82],
            &[0x40, 0x8a],
            &[0x73, 0xc6, 0x28],
            &[0xe3, 0x4b, 0xe8],
            &[0x79, 0x29, 0xc0, 0x15],
        ];
        let caps = [0usize, 1, 239, 240, 241, 647, 1132, 3106, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2422_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2422_2422;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6e, 0x83],
            &[0x41, 0x8b],
            &[0x74, 0xc7, 0x29],
            &[0xe4, 0x4c, 0xe9],
            &[0x7a, 0x2a, 0xc1, 0x16],
        ];
        let caps = [0usize, 1, 240, 241, 242, 648, 1133, 3107, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2428_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2428_2428;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6f, 0x84],
            &[0x42, 0x8c],
            &[0x75, 0xc8, 0x2a],
            &[0xe5, 0x4d, 0xea],
            &[0x7b, 0x2b, 0xc2, 0x17],
        ];
        let caps = [0usize, 1, 241, 242, 243, 649, 1134, 3108, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2434_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2434_2434;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x70, 0x85],
            &[0x43, 0x8d],
            &[0x76, 0xc9, 0x2b],
            &[0xe6, 0x4e, 0xeb],
            &[0x7c, 0x2c, 0xc3, 0x18],
        ];
        let caps = [0usize, 1, 242, 243, 244, 650, 1135, 3109, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2440_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2440_2440;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x71, 0x86],
            &[0x44, 0x8e],
            &[0x77, 0xca, 0x2c],
            &[0xe7, 0x4f, 0xec],
            &[0x7d, 0x2d, 0xc4, 0x19],
        ];
        let caps = [0usize, 1, 243, 244, 245, 651, 1136, 3110, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2446_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2446_2446;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x72, 0x87],
            &[0x45, 0x8f],
            &[0x78, 0xcb, 0x2d],
            &[0xe8, 0x50, 0xed],
            &[0x7e, 0x2e, 0xc5, 0x1a],
        ];
        let caps = [0usize, 1, 244, 245, 246, 652, 1137, 3111, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2452_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2452_2452;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x73, 0x88],
            &[0x46, 0x90],
            &[0x79, 0xcc, 0x2e],
            &[0xe9, 0x51, 0xee],
            &[0x7f, 0x2f, 0xc6, 0x1b],
        ];
        let caps = [0usize, 1, 245, 246, 247, 653, 1138, 3112, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2458_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2458_2458;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x74, 0x89],
            &[0x47, 0x91],
            &[0x7a, 0xcd, 0x2f],
            &[0xea, 0x52, 0xef],
            &[0x80, 0x30, 0xc7, 0x1c],
        ];
        let caps = [0usize, 1, 246, 247, 248, 654, 1139, 3113, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2464_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2464_2464;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x75, 0x8a],
            &[0x48, 0x92],
            &[0x7b, 0xce, 0x30],
            &[0xeb, 0x53, 0xf0],
            &[0x81, 0x31, 0xc8, 0x1d],
        ];
        let caps = [0usize, 1, 247, 248, 249, 655, 1140, 3114, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2470_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2470_2470;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x76, 0x8b],
            &[0x49, 0x93],
            &[0x7c, 0xcf, 0x31],
            &[0xec, 0x54, 0xf1],
            &[0x82, 0x32, 0xc9, 0x1e],
        ];
        let caps = [0usize, 1, 248, 249, 250, 656, 1141, 3115, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2476_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2476_2476;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x77, 0x8c],
            &[0x4a, 0x94],
            &[0x7d, 0xd0, 0x32],
            &[0xed, 0x55, 0xf2],
            &[0x83, 0x33, 0xca, 0x1f],
        ];
        let caps = [0usize, 1, 249, 250, 251, 657, 1142, 3116, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2482_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2482_2482;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x78, 0x8d],
            &[0x4b, 0x95],
            &[0x7e, 0xd1, 0x33],
            &[0xee, 0x56, 0xf3],
            &[0x84, 0x34, 0xcb, 0x20],
        ];
        let caps = [0usize, 1, 250, 251, 252, 658, 1143, 3117, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2488_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2488_2488;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x79, 0x8e],
            &[0x4c, 0x96],
            &[0x7f, 0xd2, 0x34],
            &[0xef, 0x57, 0xf4],
            &[0x85, 0x35, 0xcc, 0x21],
        ];
        let caps = [0usize, 1, 251, 252, 253, 659, 1144, 3118, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2494_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2494_2494;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x7a, 0x8f],
            &[0x4d, 0x97],
            &[0x80, 0xd3, 0x35],
            &[0xf0, 0x58, 0xf5],
            &[0x86, 0x36, 0xcd, 0x22],
        ];
        let caps = [0usize, 1, 252, 253, 254, 660, 1145, 3119, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2500_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2500_2500;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x7b, 0x90],
            &[0x4e, 0x98],
            &[0x81, 0xd4, 0x36],
            &[0xf1, 0x59, 0xf6],
            &[0x87, 0x37, 0xce, 0x23],
        ];
        let caps = [0usize, 1, 253, 254, 255, 661, 1146, 3120, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2506_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2506_2506;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x7c, 0x91],
            &[0x4f, 0x99],
            &[0x82, 0xd5, 0x37],
            &[0xf2, 0x5a, 0xf7],
            &[0x88, 0x38, 0xcf, 0x24],
        ];
        let caps = [0usize, 1, 254, 255, 256, 662, 1147, 3121, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2512_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2512_2512;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x83, 0x97],
            &[0x55, 0xa1],
            &[0x89, 0xdc, 0x3e],
            &[0xf9, 0x61, 0xfe],
            &[0x8f, 0x3f, 0xd6, 0x2b],
        ];
        let caps = [0usize, 1, 254, 255, 256, 668, 1153, 3127, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2518_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2518_2518;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x89, 0x9d],
            &[0x5b, 0xa7],
            &[0x8f, 0xe2, 0x44],
            &[0xff, 0x67, 0x05],
            &[0x95, 0x45, 0xdc, 0x31],
        ];
        let caps = [0usize, 1, 254, 255, 256, 674, 1159, 3133, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2524_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2524_2524;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x8f, 0xa3],
            &[0x61, 0xad],
            &[0x95, 0xe8, 0x4a],
            &[0x05, 0x6d, 0x0b],
            &[0x9b, 0x4b, 0xe2, 0x37],
        ];
        let caps = [0usize, 1, 254, 255, 256, 680, 1165, 3139, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2530_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2530_2530;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x95, 0xa9],
            &[0x67, 0xb3],
            &[0x9b, 0xee, 0x50],
            &[0x0b, 0x73, 0x11],
            &[0xa1, 0x51, 0xe8, 0x3d],
        ];
        let caps = [0usize, 1, 254, 255, 256, 686, 1171, 3145, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2536_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2536_2536;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x9b, 0xaf],
            &[0x6d, 0xb9],
            &[0xa1, 0xf4, 0x56],
            &[0x11, 0x79, 0x17],
            &[0xa7, 0x57, 0xee, 0x43],
        ];
        let caps = [0usize, 1, 254, 255, 256, 692, 1177, 3151, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2542_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2542_2542;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xa1, 0xb5],
            &[0x73, 0xbf],
            &[0xa7, 0xfa, 0x5c],
            &[0x17, 0x7f, 0x1d],
            &[0xad, 0x5d, 0xf4, 0x49],
        ];
        let caps = [0usize, 1, 254, 255, 256, 698, 1183, 3157, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2548_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2548_2548;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xa7, 0xbb],
            &[0x79, 0xc5],
            &[0xad, 0x01, 0x62],
            &[0x1d, 0x85, 0x23],
            &[0xb3, 0x63, 0xfa, 0x4f],
        ];
        let caps = [0usize, 1, 254, 255, 256, 704, 1189, 3163, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2554_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2554_2554;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xad, 0xc1],
            &[0x7f, 0xcb],
            &[0xb3, 0x07, 0x68],
            &[0x23, 0x8b, 0x29],
            &[0xb9, 0x69, 0x00, 0x55],
        ];
        let caps = [0usize, 1, 254, 255, 256, 710, 1195, 3169, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2560_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2560_2560;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xb3, 0xc7],
            &[0x85, 0xd1],
            &[0xb9, 0x0d, 0x6e],
            &[0x29, 0x91, 0x2f],
            &[0xbf, 0x6f, 0x06, 0x5b],
        ];
        let caps = [0usize, 1, 254, 255, 256, 716, 1201, 3175, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2566_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2566_2566;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xb9, 0xcd],
            &[0x8b, 0xd7],
            &[0xbf, 0x13, 0x74],
            &[0x2f, 0x97, 0x35],
            &[0xc5, 0x75, 0x0c, 0x61],
        ];
        let caps = [0usize, 1, 254, 255, 256, 722, 1207, 3181, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2572_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2572_2572;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xbf, 0xd3],
            &[0x91, 0xdd],
            &[0xc5, 0x19, 0x7a],
            &[0x35, 0x9d, 0x3b],
            &[0xcb, 0x7b, 0x12, 0x67],
        ];
        let caps = [0usize, 1, 254, 255, 256, 728, 1213, 3187, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2578_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2578_2578;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xc5, 0xd9],
            &[0x97, 0xe3],
            &[0xcb, 0x1f, 0x80],
            &[0x3b, 0xa3, 0x41],
            &[0xd1, 0x81, 0x18, 0x6d],
        ];
        let caps = [0usize, 1, 254, 255, 256, 734, 1219, 3193, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2584_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2584_2584;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xcb, 0xdf],
            &[0x9d, 0xe9],
            &[0xd1, 0x25, 0x86],
            &[0x41, 0xa9, 0x47],
            &[0xd7, 0x87, 0x1e, 0x73],
        ];
        let caps = [0usize, 1, 254, 255, 256, 740, 1225, 3199, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2590_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2590_2590;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xd1, 0xe5],
            &[0xa3, 0xef],
            &[0xd7, 0x2b, 0x8c],
            &[0x47, 0xaf, 0x4d],
            &[0xdd, 0x8d, 0x24, 0x79],
        ];
        let caps = [0usize, 1, 254, 255, 256, 746, 1231, 3205, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2596_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2596_2596;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xd7, 0xeb],
            &[0xa9, 0xf5],
            &[0xdd, 0x31, 0x92],
            &[0x4d, 0xb5, 0x53],
            &[0xe3, 0x93, 0x2a, 0x7f],
        ];
        let caps = [0usize, 1, 254, 255, 256, 752, 1237, 3211, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2602_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2602_2602;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xdd, 0xf1],
            &[0xaf, 0xfb],
            &[0xe3, 0x37, 0x98],
            &[0x53, 0xbb, 0x59],
            &[0xe9, 0x99, 0x30, 0x85],
        ];
        let caps = [0usize, 1, 254, 255, 256, 758, 1243, 3217, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2608_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2608_2608;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe3, 0xf7],
            &[0xb5, 0x01],
            &[0xe9, 0x3d, 0x9e],
            &[0x59, 0xc1, 0x5f],
            &[0xef, 0x9f, 0x36, 0x8b],
        ];
        let caps = [0usize, 1, 254, 255, 256, 764, 1249, 3223, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2614_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2614_2614;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe9, 0xfd],
            &[0xbb, 0x07],
            &[0xef, 0x43, 0xa4],
            &[0x5f, 0xc7, 0x65],
            &[0xf5, 0xa5, 0x3c, 0x91],
        ];
        let caps = [0usize, 1, 254, 255, 256, 770, 1255, 3229, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2620_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2620_2620;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xef, 0x03],
            &[0xc1, 0x0d],
            &[0xf5, 0x49, 0xaa],
            &[0x65, 0xcd, 0x6b],
            &[0xfb, 0xab, 0x42, 0x97],
        ];
        let caps = [0usize, 1, 254, 255, 256, 776, 1261, 3235, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2626_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2626_2626;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf5, 0x09],
            &[0xc7, 0x13],
            &[0xfb, 0x4f, 0xb0],
            &[0x6b, 0xd3, 0x71],
            &[0x01, 0xb1, 0x48, 0x9d],
        ];
        let caps = [0usize, 1, 254, 255, 256, 782, 1267, 3241, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2632_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2632_2632;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xfb, 0x0f],
            &[0xcd, 0x19],
            &[0x01, 0x55, 0xb6],
            &[0x71, 0xd9, 0x77],
            &[0x07, 0xb7, 0x4e, 0xa3],
        ];
        let caps = [0usize, 1, 254, 255, 256, 788, 1273, 3247, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2638_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2638_2638;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x01, 0x15],
            &[0xd3, 0x1f],
            &[0x07, 0x5b, 0xbc],
            &[0x77, 0xdf, 0x7d],
            &[0x0d, 0xbd, 0x54, 0xa9],
        ];
        let caps = [0usize, 1, 254, 255, 256, 794, 1279, 3253, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2644_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2644_2644;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x07, 0x1b],
            &[0xd9, 0x25],
            &[0x0d, 0x61, 0xc2],
            &[0x7d, 0xe5, 0x83],
            &[0x13, 0xc3, 0x5a, 0xaf],
        ];
        let caps = [0usize, 1, 254, 255, 256, 800, 1285, 3259, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2650_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2650_2650;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0d, 0x21],
            &[0xdf, 0x2b],
            &[0x13, 0x67, 0xc8],
            &[0x83, 0xeb, 0x89],
            &[0x19, 0xc9, 0x60, 0xb5],
        ];
        let caps = [0usize, 1, 254, 255, 256, 806, 1291, 3265, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2656_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2656_2656;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x13, 0x27],
            &[0xe5, 0x31],
            &[0x19, 0x6d, 0xce],
            &[0x89, 0xf1, 0x8f],
            &[0x1f, 0xcf, 0x66, 0xbb],
        ];
        let caps = [0usize, 1, 254, 255, 256, 812, 1297, 3271, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2662_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2662_2662;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x19, 0x2d],
            &[0xeb, 0x37],
            &[0x1f, 0x73, 0xd4],
            &[0x8f, 0xf7, 0x95],
            &[0x25, 0xd5, 0x6c, 0xc1],
        ];
        let caps = [0usize, 1, 254, 255, 256, 818, 1303, 3277, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2668_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2668_2668;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1f, 0x33],
            &[0xf1, 0x3d],
            &[0x25, 0x79, 0xda],
            &[0x95, 0xfd, 0x9b],
            &[0x2b, 0xdb, 0x72, 0xc7],
        ];
        let caps = [0usize, 1, 254, 255, 256, 824, 1309, 3283, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2674_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2674_2674;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x25, 0x39],
            &[0xf7, 0x43],
            &[0x2b, 0x7f, 0xe0],
            &[0x9b, 0x03, 0xa1],
            &[0x31, 0xe1, 0x78, 0xcd],
        ];
        let caps = [0usize, 1, 254, 255, 256, 830, 1315, 3289, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2680_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2680_2680;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x2b, 0x3f],
            &[0xfd, 0x49],
            &[0x31, 0x85, 0xe6],
            &[0xa1, 0x09, 0xa7],
            &[0x37, 0xe7, 0x7e, 0xd3],
        ];
        let caps = [0usize, 1, 254, 255, 256, 836, 1321, 3295, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2686_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2686_2686;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x31, 0x45],
            &[0x03, 0x4f],
            &[0x37, 0x8b, 0xec],
            &[0xa7, 0x0f, 0xad],
            &[0x3d, 0xed, 0x84, 0xd9],
        ];
        let caps = [0usize, 1, 254, 255, 256, 842, 1327, 3301, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2692_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2692_2692;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x37, 0x4b],
            &[0x09, 0x55],
            &[0x3d, 0x91, 0xf2],
            &[0xad, 0x15, 0xb3],
            &[0x43, 0xf3, 0x8a, 0xdf],
        ];
        let caps = [0usize, 1, 254, 255, 256, 848, 1333, 3307, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2698_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2698_2698;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x3d, 0x51],
            &[0x0f, 0x5b],
            &[0x43, 0x97, 0xf8],
            &[0xb3, 0x1b, 0xb9],
            &[0x49, 0xf9, 0x90, 0xe5],
        ];
        let caps = [0usize, 1, 254, 255, 256, 854, 1339, 3313, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2704_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2704_2704;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x43, 0x57],
            &[0x15, 0x61],
            &[0x49, 0x9d, 0xfe],
            &[0xb9, 0x21, 0xbf],
            &[0x4f, 0xff, 0x96, 0xeb],
        ];
        let caps = [0usize, 1, 254, 255, 256, 860, 1345, 3319, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2710_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2710_2710;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x49, 0x5d],
            &[0x1b, 0x67],
            &[0x4f, 0xa3, 0x04],
            &[0xbf, 0x27, 0xc5],
            &[0x55, 0x05, 0x9c, 0xf1],
        ];
        let caps = [0usize, 1, 254, 255, 256, 866, 1351, 3325, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2716_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2716_2716;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x4f, 0x63],
            &[0x21, 0x6d],
            &[0x55, 0xa9, 0x0a],
            &[0xc5, 0x2d, 0xcb],
            &[0x5b, 0x0b, 0xa2, 0xf7],
        ];
        let caps = [0usize, 1, 254, 255, 256, 872, 1357, 3331, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2722_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2722_2722;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x55, 0x69],
            &[0x27, 0x73],
            &[0x5b, 0xaf, 0x10],
            &[0xcb, 0x33, 0xd1],
            &[0x61, 0x11, 0xa8, 0xfd],
        ];
        let caps = [0usize, 1, 254, 255, 256, 878, 1363, 3337, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2728_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2728_2728;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x5b, 0x6f],
            &[0x2d, 0x79],
            &[0x61, 0xb5, 0x16],
            &[0xd1, 0x39, 0xd7],
            &[0x67, 0x17, 0xae, 0x03],
        ];
        let caps = [0usize, 1, 254, 255, 256, 884, 1369, 3343, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2734_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2734_2734;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x61, 0x75],
            &[0x33, 0x7f],
            &[0x67, 0xbb, 0x1c],
            &[0xd7, 0x3f, 0xdd],
            &[0x6d, 0x1d, 0xb4, 0x09],
        ];
        let caps = [0usize, 1, 254, 255, 256, 890, 1375, 3349, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2740_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2740_2740;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x67, 0x7b],
            &[0x39, 0x85],
            &[0x6d, 0xc1, 0x22],
            &[0xdd, 0x45, 0xe3],
            &[0x73, 0x23, 0xba, 0x0f],
        ];
        let caps = [0usize, 1, 254, 255, 256, 896, 1381, 3355, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2746_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2746_2746;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x6d, 0x81],
            &[0x3f, 0x8b],
            &[0x73, 0xc7, 0x28],
            &[0xe3, 0x4b, 0xe9],
            &[0x79, 0x29, 0xc0, 0x15],
        ];
        let caps = [0usize, 1, 254, 255, 256, 902, 1387, 3361, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2752_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2752_2752;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x73, 0x87],
            &[0x45, 0x91],
            &[0x79, 0xcd, 0x2e],
            &[0xe9, 0x51, 0xef],
            &[0x7f, 0x2f, 0xc6, 0x1b],
        ];
        let caps = [0usize, 1, 254, 255, 256, 908, 1393, 3367, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2758_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2758_2758;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x79, 0x8d],
            &[0x4b, 0x97],
            &[0x7f, 0xd3, 0x34],
            &[0xef, 0x57, 0xf5],
            &[0x85, 0x35, 0xcc, 0x21],
        ];
        let caps = [0usize, 1, 254, 255, 256, 914, 1399, 3373, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2764_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2764_2764;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x7f, 0x93],
            &[0x51, 0x9d],
            &[0x85, 0xd9, 0x3a],
            &[0xf5, 0x5d, 0xfb],
            &[0x8b, 0x3b, 0xd2, 0x27],
        ];
        let caps = [0usize, 1, 254, 255, 256, 920, 1405, 3379, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2770_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2770_2770;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x85, 0x99],
            &[0x57, 0xa3],
            &[0x8b, 0xdf, 0x40],
            &[0xfb, 0x63, 0x01],
            &[0x91, 0x41, 0xd8, 0x2d],
        ];
        let caps = [0usize, 1, 254, 255, 256, 926, 1411, 3385, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2776_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2776_2776;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x8b, 0x9f],
            &[0x5d, 0xa9],
            &[0x91, 0xe5, 0x46],
            &[0x01, 0x69, 0x07],
            &[0x97, 0x47, 0xde, 0x33],
        ];
        let caps = [0usize, 1, 254, 255, 256, 932, 1417, 3391, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2782_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2782_2782;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x91, 0xa5],
            &[0x63, 0xaf],
            &[0x97, 0xeb, 0x4c],
            &[0x07, 0x6f, 0x0d],
            &[0x9d, 0x4d, 0xe4, 0x39],
        ];
        let caps = [0usize, 1, 254, 255, 256, 938, 1423, 3397, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2788_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2788_2788;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x97, 0xab],
            &[0x69, 0xb5],
            &[0x9d, 0xf1, 0x52],
            &[0x0d, 0x75, 0x13],
            &[0xa3, 0x53, 0xea, 0x3f],
        ];
        let caps = [0usize, 1, 254, 255, 256, 944, 1429, 3403, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2794_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2794_2794;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x9d, 0xb1],
            &[0x6f, 0xbb],
            &[0xa3, 0xf7, 0x58],
            &[0x13, 0x7b, 0x19],
            &[0xa9, 0x59, 0xf0, 0x45],
        ];
        let caps = [0usize, 1, 254, 255, 256, 950, 1435, 3409, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2800_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2800_2800;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xa3, 0xb7],
            &[0x75, 0xc1],
            &[0xa9, 0xfd, 0x5e],
            &[0x19, 0x81, 0x1f],
            &[0xaf, 0x5f, 0xf6, 0x4b],
        ];
        let caps = [0usize, 1, 254, 255, 256, 956, 1441, 3415, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2806_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2806_2806;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xa9, 0xbd],
            &[0x7b, 0xc7],
            &[0xaf, 0x03, 0x64],
            &[0x1f, 0x87, 0x25],
            &[0xb5, 0x65, 0xfc, 0x51],
        ];
        let caps = [0usize, 1, 254, 255, 256, 962, 1447, 3421, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2812_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2812_2812;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xaf, 0xc3],
            &[0x81, 0xcd],
            &[0xb5, 0x09, 0x6a],
            &[0x25, 0x8d, 0x2b],
            &[0xbb, 0x6b, 0x02, 0x57],
        ];
        let caps = [0usize, 1, 254, 255, 256, 968, 1453, 3427, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2818_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2818_2818;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xb5, 0xc9],
            &[0x87, 0xd3],
            &[0xbb, 0x0f, 0x70],
            &[0x2b, 0x93, 0x31],
            &[0xc1, 0x71, 0x08, 0x5d],
        ];
        let caps = [0usize, 1, 254, 255, 256, 974, 1459, 3433, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2824_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2824_2824;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xbb, 0xcf],
            &[0x8d, 0xd9],
            &[0xc1, 0x15, 0x76],
            &[0x31, 0x99, 0x37],
            &[0xc7, 0x77, 0x0e, 0x63],
        ];
        let caps = [0usize, 1, 254, 255, 256, 980, 1465, 3439, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2830_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2830_2830;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xc1, 0xd5],
            &[0x93, 0xdf],
            &[0xc7, 0x1b, 0x7c],
            &[0x37, 0x9f, 0x3d],
            &[0xcd, 0x7d, 0x14, 0x69],
        ];
        let caps = [0usize, 1, 254, 255, 256, 986, 1471, 3445, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2836_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2836_2836;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xc7, 0xdb],
            &[0x99, 0xe5],
            &[0xcd, 0x21, 0x82],
            &[0x3d, 0xa5, 0x43],
            &[0xd3, 0x83, 0x1a, 0x6f],
        ];
        let caps = [0usize, 1, 254, 255, 256, 992, 1477, 3451, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2842_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2842_2842;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xcd, 0xe1],
            &[0x9f, 0xeb],
            &[0xd3, 0x27, 0x88],
            &[0x43, 0xab, 0x49],
            &[0xd9, 0x89, 0x20, 0x75],
        ];
        let caps = [0usize, 1, 254, 255, 256, 998, 1483, 3457, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2848_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2848_2848;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xd3, 0xe7],
            &[0xa5, 0xf1],
            &[0xd9, 0x2d, 0x8e],
            &[0x49, 0xb1, 0x4f],
            &[0xdf, 0x8f, 0x26, 0x7b],
        ];
        let caps = [0usize, 1, 254, 255, 256, 1004, 1489, 3463, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2854_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2854_2854;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xd9, 0xed],
            &[0xab, 0xf7],
            &[0xdf, 0x33, 0x94],
            &[0x4f, 0xb7, 0x55],
            &[0xe5, 0x95, 0x2c, 0x81],
        ];
        let caps = [0usize, 1, 254, 255, 256, 1010, 1495, 3469, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2860_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2860_2860;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xda, 0xee],
            &[0xac, 0xf8],
            &[0xe0, 0x34, 0x95],
            &[0x50, 0xb8, 0x56],
            &[0xe6, 0x96, 0x2d, 0x82],
        ];
        let caps = [0usize, 1, 253, 255, 257, 1012, 1498, 3472, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2866_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2866_2866;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xdb, 0xef],
            &[0xad, 0xf9],
            &[0xe1, 0x35, 0x96],
            &[0x51, 0xb9, 0x57],
            &[0xe7, 0x97, 0x2e, 0x83],
        ];
        let caps = [0usize, 1, 252, 255, 258, 1014, 1501, 3475, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2872_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2872_2872;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xdc, 0xf0],
            &[0xae, 0xfa],
            &[0xe2, 0x36, 0x97],
            &[0x52, 0xba, 0x58],
            &[0xe8, 0x98, 0x2f, 0x84],
        ];
        let caps = [0usize, 1, 251, 255, 259, 1016, 1504, 3478, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2878_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2878_2878;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xdd, 0xf1],
            &[0xaf, 0xfb],
            &[0xe3, 0x37, 0x98],
            &[0x53, 0xbb, 0x59],
            &[0xe9, 0x99, 0x30, 0x85],
        ];
        let caps = [0usize, 1, 250, 255, 260, 1018, 1507, 3481, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2884_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2884_2884;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xde, 0xf2],
            &[0xb0, 0xfc],
            &[0xe4, 0x38, 0x99],
            &[0x54, 0xbc, 0x5a],
            &[0xea, 0x9a, 0x31, 0x86],
        ];
        let caps = [0usize, 1, 249, 255, 261, 1020, 1510, 3484, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2890_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2890_2890;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xdf, 0xf3],
            &[0xb1, 0xfd],
            &[0xe5, 0x39, 0x9a],
            &[0x55, 0xbd, 0x5b],
            &[0xeb, 0x9b, 0x32, 0x87],
        ];
        let caps = [0usize, 1, 248, 255, 262, 1022, 1513, 3487, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2896_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2896_2896;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe0, 0xf4],
            &[0xb2, 0xfe],
            &[0xe6, 0x3a, 0x9b],
            &[0x56, 0xbe, 0x5c],
            &[0xec, 0x9c, 0x33, 0x88],
        ];
        let caps = [0usize, 1, 247, 255, 263, 1024, 1516, 3490, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2902_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2902_2902;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe1, 0xf5],
            &[0xb3, 0xff],
            &[0xe7, 0x3b, 0x9c],
            &[0x57, 0xbf, 0x5d],
            &[0xed, 0x9d, 0x34, 0x89],
        ];
        let caps = [0usize, 1, 246, 255, 264, 1026, 1519, 3493, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2908_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2908_2908;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe2, 0xf6],
            &[0xb4, 0x00],
            &[0xe8, 0x3c, 0x9d],
            &[0x58, 0xc0, 0x5e],
            &[0xee, 0x9e, 0x35, 0x8a],
        ];
        let caps = [0usize, 1, 245, 255, 265, 1028, 1522, 3496, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2914_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2914_2914;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe3, 0xf7],
            &[0xb5, 0x01],
            &[0xe9, 0x3d, 0x9e],
            &[0x59, 0xc1, 0x5f],
            &[0xef, 0x9f, 0x36, 0x8b],
        ];
        let caps = [0usize, 1, 244, 255, 266, 1030, 1525, 3499, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2920_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2920_2920;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe4, 0xf8],
            &[0xb6, 0x02],
            &[0xea, 0x3e, 0x9f],
            &[0x5a, 0xc2, 0x60],
            &[0xf0, 0xa0, 0x37, 0x8c],
        ];
        let caps = [0usize, 1, 243, 255, 267, 1032, 1528, 3502, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2926_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2926_2926;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe5, 0xf9],
            &[0xb7, 0x03],
            &[0xeb, 0x3f, 0xa0],
            &[0x5b, 0xc3, 0x61],
            &[0xf1, 0xa1, 0x38, 0x8d],
        ];
        let caps = [0usize, 1, 242, 255, 268, 1034, 1531, 3505, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2932_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2932_2932;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe6, 0xfa],
            &[0xb8, 0x04],
            &[0xec, 0x40, 0xa1],
            &[0x5c, 0xc4, 0x62],
            &[0xf2, 0xa2, 0x39, 0x8e],
        ];
        let caps = [0usize, 1, 241, 255, 269, 1036, 1534, 3508, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2938_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2938_2938;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe7, 0xfb],
            &[0xb9, 0x05],
            &[0xed, 0x41, 0xa2],
            &[0x5d, 0xc5, 0x63],
            &[0xf3, 0xa3, 0x3a, 0x8f],
        ];
        let caps = [0usize, 1, 240, 255, 270, 1038, 1537, 3511, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2944_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2944_2944;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe8, 0xfc],
            &[0xba, 0x06],
            &[0xee, 0x42, 0xa3],
            &[0x5e, 0xc6, 0x64],
            &[0xf4, 0xa4, 0x3b, 0x90],
        ];
        let caps = [0usize, 1, 239, 255, 271, 1040, 1540, 3514, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2950_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2950_2950;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe9, 0xfd],
            &[0xbb, 0x07],
            &[0xef, 0x43, 0xa4],
            &[0x5f, 0xc7, 0x65],
            &[0xf5, 0xa5, 0x3c, 0x91],
        ];
        let caps = [0usize, 1, 238, 255, 272, 1042, 1543, 3517, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2956_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2956_2956;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xea, 0xfe],
            &[0xbc, 0x08],
            &[0xf0, 0x44, 0xa5],
            &[0x60, 0xc8, 0x66],
            &[0xf6, 0xa6, 0x3d, 0x92],
        ];
        let caps = [0usize, 1, 237, 255, 273, 1044, 1546, 3520, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2962_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2962_2962;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xeb, 0xff],
            &[0xbd, 0x09],
            &[0xf1, 0x45, 0xa6],
            &[0x61, 0xc9, 0x67],
            &[0xf7, 0xa7, 0x3e, 0x93],
        ];
        let caps = [0usize, 1, 236, 255, 274, 1046, 1549, 3523, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2968_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2968_2968;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xec, 0x00],
            &[0xbe, 0x0a],
            &[0xf2, 0x46, 0xa7],
            &[0x62, 0xca, 0x68],
            &[0xf8, 0xa8, 0x3f, 0x94],
        ];
        let caps = [0usize, 1, 235, 255, 275, 1048, 1552, 3526, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2974_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2974_2974;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xed, 0x01],
            &[0xbf, 0x0b],
            &[0xf3, 0x47, 0xa8],
            &[0x63, 0xcb, 0x69],
            &[0xf9, 0xa9, 0x40, 0x95],
        ];
        let caps = [0usize, 1, 234, 255, 276, 1050, 1555, 3529, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2980_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2980_2980;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xee, 0x02],
            &[0xc0, 0x0c],
            &[0xf4, 0x48, 0xa9],
            &[0x64, 0xcc, 0x6a],
            &[0xfa, 0xaa, 0x41, 0x96],
        ];
        let caps = [0usize, 1, 233, 255, 277, 1052, 1558, 3532, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2986_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2986_2986;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xef, 0x03],
            &[0xc1, 0x0d],
            &[0xf5, 0x49, 0xaa],
            &[0x65, 0xcd, 0x6b],
            &[0xfb, 0xab, 0x42, 0x97],
        ];
        let caps = [0usize, 1, 232, 255, 278, 1054, 1561, 3535, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2992_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2992_2992;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf0, 0x04],
            &[0xc2, 0x0e],
            &[0xf6, 0x4a, 0xab],
            &[0x66, 0xce, 0x6c],
            &[0xfc, 0xac, 0x43, 0x98],
        ];
        let caps = [0usize, 1, 231, 255, 279, 1056, 1564, 3538, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave2998_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x2998_2998;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf1, 0x05],
            &[0xc3, 0x0f],
            &[0xf7, 0x4b, 0xac],
            &[0x67, 0xcf, 0x6d],
            &[0xfd, 0xad, 0x44, 0x99],
        ];
        let caps = [0usize, 1, 230, 255, 280, 1058, 1567, 3541, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3004_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3004_3004;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf2, 0x06],
            &[0xc4, 0x10],
            &[0xf8, 0x4c, 0xad],
            &[0x68, 0xd0, 0x6e],
            &[0xfe, 0xae, 0x45, 0x9a],
        ];
        let caps = [0usize, 1, 229, 255, 281, 1060, 1570, 3544, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3010_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3010_3010;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf3, 0x07],
            &[0xc5, 0x11],
            &[0xf9, 0x4d, 0xae],
            &[0x69, 0xd1, 0x6f],
            &[0xff, 0xaf, 0x46, 0x9b],
        ];
        let caps = [0usize, 1, 228, 255, 282, 1062, 1573, 3547, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3016_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3016_3016;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf4, 0x08],
            &[0xc6, 0x12],
            &[0xfa, 0x4e, 0xaf],
            &[0x6a, 0xd2, 0x70],
            &[0x00, 0xb0, 0x47, 0x9c],
        ];
        let caps = [0usize, 1, 227, 255, 283, 1064, 1576, 3550, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3022_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3022_3022;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf5, 0x09],
            &[0xc7, 0x13],
            &[0xfb, 0x4f, 0xb0],
            &[0x6b, 0xd3, 0x71],
            &[0x01, 0xb1, 0x48, 0x9d],
        ];
        let caps = [0usize, 1, 226, 255, 284, 1066, 1579, 3553, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3028_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3028_3028;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf6, 0x0a],
            &[0xc8, 0x14],
            &[0xfc, 0x50, 0xb1],
            &[0x6c, 0xd4, 0x72],
            &[0x02, 0xb2, 0x49, 0x9e],
        ];
        let caps = [0usize, 1, 225, 255, 285, 1068, 1582, 3556, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3034_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3034_3034;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf7, 0x0b],
            &[0xc9, 0x15],
            &[0xfd, 0x51, 0xb2],
            &[0x6d, 0xd5, 0x73],
            &[0x03, 0xb3, 0x4a, 0x9f],
        ];
        let caps = [0usize, 1, 224, 255, 286, 1070, 1585, 3559, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3040_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3040_3040;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf8, 0x0c],
            &[0xca, 0x16],
            &[0xfe, 0x52, 0xb3],
            &[0x6e, 0xd6, 0x74],
            &[0x04, 0xb4, 0x4b, 0xa0],
        ];
        let caps = [0usize, 1, 223, 255, 287, 1072, 1588, 3562, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3046_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3046_3046;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf9, 0x0d],
            &[0xcb, 0x17],
            &[0xff, 0x53, 0xb4],
            &[0x6f, 0xd7, 0x75],
            &[0x05, 0xb5, 0x4c, 0xa1],
        ];
        let caps = [0usize, 1, 222, 255, 288, 1074, 1591, 3565, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3052_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3052_3052;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xfa, 0x0e],
            &[0xcc, 0x18],
            &[0xfe, 0x54, 0xb5],
            &[0x6e, 0xd8, 0x76],
            &[0x06, 0xb6, 0x4d, 0xa2],
        ];
        let caps = [0usize, 1, 223, 256, 289, 1075, 1592, 3566, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3058_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3058_3058;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xfb, 0x0f],
            &[0xcd, 0x19],
            &[0xfd, 0x55, 0xb6],
            &[0x6d, 0xd9, 0x77],
            &[0x07, 0xb7, 0x4e, 0xa3],
        ];
        let caps = [0usize, 1, 224, 257, 290, 1076, 1593, 3567, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3064_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3064_3064;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xfc, 0x10],
            &[0xce, 0x1a],
            &[0xfc, 0x56, 0xb7],
            &[0x6c, 0xda, 0x78],
            &[0x08, 0xb8, 0x4f, 0xa4],
        ];
        let caps = [0usize, 1, 225, 258, 291, 1077, 1594, 3568, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3070_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3070_3070;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xfd, 0x11],
            &[0xcf, 0x1b],
            &[0xfb, 0x57, 0xb8],
            &[0x6b, 0xdb, 0x79],
            &[0x09, 0xb9, 0x50, 0xa5],
        ];
        let caps = [0usize, 1, 226, 259, 292, 1078, 1595, 3569, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3076_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3076_3076;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xfe, 0x12],
            &[0xd0, 0x1c],
            &[0xfa, 0x58, 0xb9],
            &[0x6a, 0xdc, 0x7a],
            &[0x0a, 0xba, 0x51, 0xa6],
        ];
        let caps = [0usize, 1, 227, 260, 293, 1079, 1596, 3570, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3082_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3082_3082;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xff, 0x13],
            &[0xd1, 0x1d],
            &[0xf9, 0x59, 0xba],
            &[0x69, 0xdd, 0x7b],
            &[0x0b, 0xbb, 0x52, 0xa7],
        ];
        let caps = [0usize, 1, 228, 261, 294, 1080, 1597, 3571, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3088_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3088_3088;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x01, 0x14],
            &[0xd2, 0x1e],
            &[0xf8, 0x5a, 0xbb],
            &[0x68, 0xde, 0x7c],
            &[0x0c, 0xbc, 0x53, 0xa8],
        ];
        let caps = [0usize, 1, 229, 262, 295, 1081, 1598, 3572, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3094_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3094_3094;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x02, 0x15],
            &[0xd3, 0x1f],
            &[0xf7, 0x5b, 0xbc],
            &[0x67, 0xdf, 0x7d],
            &[0x0d, 0xbd, 0x54, 0xa9],
        ];
        let caps = [0usize, 1, 230, 263, 296, 1082, 1599, 3573, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3100_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3100_3100;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x03, 0x16],
            &[0xd4, 0x20],
            &[0xf6, 0x5c, 0xbd],
            &[0x66, 0xe0, 0x7e],
            &[0x0e, 0xbe, 0x55, 0xaa],
        ];
        let caps = [0usize, 1, 231, 264, 297, 1083, 1600, 3574, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3106_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3106_3106;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x04, 0x17],
            &[0xd5, 0x21],
            &[0xf5, 0x5d, 0xbe],
            &[0x65, 0xe1, 0x7f],
            &[0x0f, 0xbf, 0x56, 0xab],
        ];
        let caps = [0usize, 1, 232, 265, 298, 1084, 1601, 3575, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3112_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3112_3112;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x05, 0x18],
            &[0xd6, 0x22],
            &[0xf4, 0x5e, 0xbf],
            &[0x64, 0xe2, 0x80],
            &[0x10, 0xc0, 0x57, 0xac],
        ];
        let caps = [0usize, 1, 233, 266, 299, 1085, 1602, 3576, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3118_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3118_3118;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x06, 0x19],
            &[0xd7, 0x23],
            &[0xf3, 0x5f, 0xc0],
            &[0x63, 0xe3, 0x81],
            &[0x11, 0xc1, 0x58, 0xad],
        ];
        let caps = [0usize, 1, 234, 267, 300, 1086, 1603, 3577, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3124_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3124_3124;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x07, 0x1a],
            &[0xd8, 0x24],
            &[0xf2, 0x60, 0xc1],
            &[0x62, 0xe4, 0x82],
            &[0x12, 0xc2, 0x59, 0xae],
        ];
        let caps = [0usize, 1, 235, 268, 301, 1087, 1604, 3578, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3130_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3130_3130;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x08, 0x1b],
            &[0xd9, 0x25],
            &[0xf1, 0x61, 0xc2],
            &[0x61, 0xe5, 0x83],
            &[0x13, 0xc3, 0x5a, 0xaf],
        ];
        let caps = [0usize, 1, 236, 269, 302, 1088, 1605, 3579, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3136_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3136_3136;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x09, 0x1c],
            &[0xda, 0x26],
            &[0xf0, 0x62, 0xc3],
            &[0x60, 0xe6, 0x84],
            &[0x14, 0xc4, 0x5b, 0xb0],
        ];
        let caps = [0usize, 1, 237, 270, 303, 1089, 1606, 3580, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3142_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3142_3142;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0a, 0x1d],
            &[0xdb, 0x27],
            &[0xef, 0x63, 0xc4],
            &[0x5f, 0xe7, 0x85],
            &[0x15, 0xc5, 0x5c, 0xb1],
        ];
        let caps = [0usize, 1, 238, 271, 304, 1090, 1607, 3581, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3148_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3148_3148;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0b, 0x1e],
            &[0xdc, 0x28],
            &[0xee, 0x64, 0xc5],
            &[0x5e, 0xe8, 0x86],
            &[0x16, 0xc6, 0x5d, 0xb2],
        ];
        let caps = [0usize, 1, 239, 272, 305, 1091, 1608, 3582, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3154_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3154_3154;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0c, 0x1f],
            &[0xdd, 0x29],
            &[0xed, 0x65, 0xc6],
            &[0x5d, 0xe9, 0x87],
            &[0x17, 0xc7, 0x5e, 0xb3],
        ];
        let caps = [0usize, 1, 240, 273, 306, 1092, 1609, 3583, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3160_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3160_3160;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0d, 0x20],
            &[0xde, 0x2a],
            &[0xec, 0x66, 0xc7],
            &[0x5c, 0xea, 0x88],
            &[0x18, 0xc8, 0x5f, 0xb4],
        ];
        let caps = [0usize, 1, 241, 274, 307, 1093, 1610, 3584, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3166_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3166_3166;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0e, 0x21],
            &[0xdf, 0x2b],
            &[0xeb, 0x67, 0xc8],
            &[0x5b, 0xeb, 0x89],
            &[0x19, 0xc9, 0x60, 0xb5],
        ];
        let caps = [0usize, 1, 242, 275, 308, 1094, 1611, 3585, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3172_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3172_3172;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0f, 0x22],
            &[0xe0, 0x2c],
            &[0xea, 0x68, 0xc9],
            &[0x5a, 0xec, 0x8a],
            &[0x1a, 0xca, 0x61, 0xb6],
        ];
        let caps = [0usize, 1, 243, 276, 309, 1095, 1612, 3586, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3178_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3178_3178;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x10, 0x23],
            &[0xe1, 0x2d],
            &[0xe9, 0x69, 0xca],
            &[0x59, 0xed, 0x8b],
            &[0x1b, 0xcb, 0x62, 0xb7],
        ];
        let caps = [0usize, 1, 244, 277, 310, 1096, 1613, 3587, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3184_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3184_3184;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x11, 0x24],
            &[0xe2, 0x2e],
            &[0xe8, 0x6a, 0xcb],
            &[0x58, 0xee, 0x8c],
            &[0x1c, 0xcc, 0x63, 0xb8],
        ];
        let caps = [0usize, 1, 245, 278, 311, 1097, 1614, 3588, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3190_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3190_3190;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x12, 0x25],
            &[0xe3, 0x2f],
            &[0xe7, 0x6b, 0xcc],
            &[0x57, 0xef, 0x8d],
            &[0x1d, 0xcd, 0x64, 0xb9],
        ];
        let caps = [0usize, 1, 246, 279, 312, 1098, 1615, 3589, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3196_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3196_3196;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x13, 0x26],
            &[0xe4, 0x30],
            &[0xe6, 0x6c, 0xcd],
            &[0x56, 0xf0, 0x8e],
            &[0x1e, 0xce, 0x65, 0xba],
        ];
        let caps = [0usize, 1, 247, 280, 313, 1099, 1616, 3590, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3202_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3202_3202;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x14, 0x27],
            &[0xe5, 0x31],
            &[0xe5, 0x6d, 0xce],
            &[0x55, 0xf1, 0x8f],
            &[0x1f, 0xcf, 0x66, 0xbb],
        ];
        let caps = [0usize, 1, 248, 281, 314, 1100, 1617, 3591, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3208_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3208_3208;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x86, 0x9b],
            &[0x59, 0xa3],
            &[0xe6, 0x6e, 0xcf],
            &[0x56, 0xf2, 0x90],
            &[0x20, 0xd0, 0x67, 0xbc],
        ];
        let caps = [0usize, 1, 249, 282, 315, 1104, 1621, 3599, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3214_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3214_3214;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x87, 0x9c],
            &[0x5a, 0xa4],
            &[0xe7, 0x6f, 0xd0],
            &[0x57, 0xf3, 0x91],
            &[0x21, 0xd1, 0x68, 0xbd],
        ];
        let caps = [0usize, 1, 250, 283, 316, 1108, 1625, 3607, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3220_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3220_3220;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x88, 0x9d],
            &[0x5b, 0xa5],
            &[0xe8, 0x70, 0xd1],
            &[0x58, 0xf4, 0x92],
            &[0x22, 0xd2, 0x69, 0xbe],
        ];
        let caps = [0usize, 1, 251, 284, 317, 1112, 1629, 3613, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3226_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3226_3226;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x89, 0x9e],
            &[0x5c, 0xa6],
            &[0xe9, 0x71, 0xd2],
            &[0x59, 0xf5, 0x93],
            &[0x23, 0xd3, 0x6a, 0xbf],
        ];
        let caps = [0usize, 1, 252, 285, 318, 1116, 1633, 3617, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3232_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3232_3232;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x8a, 0x9f],
            &[0x5d, 0xa7],
            &[0xea, 0x72, 0xd3],
            &[0x5a, 0xf6, 0x94],
            &[0x24, 0xd4, 0x6b, 0xc0],
        ];
        let caps = [0usize, 1, 253, 286, 319, 1120, 1637, 3623, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3238_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3238_3238;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x8b, 0xa0],
            &[0x5e, 0xa8],
            &[0xeb, 0x73, 0xd4],
            &[0x5b, 0xf7, 0x95],
            &[0x25, 0xd5, 0x6c, 0xc1],
        ];
        let caps = [0usize, 1, 254, 287, 320, 1124, 1641, 3631, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3244_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3244_3244;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x8c, 0xa1],
            &[0x5f, 0xa9],
            &[0xec, 0x74, 0xd5],
            &[0x5c, 0xf8, 0x96],
            &[0x26, 0xd6, 0x6d, 0xc2],
        ];
        let caps = [0usize, 1, 255, 288, 321, 1128, 1645, 3637, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3250_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3250_3250;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x8d, 0xa2],
            &[0x60, 0xaa],
            &[0xed, 0x75, 0xd6],
            &[0x5d, 0xf9, 0x97],
            &[0x27, 0xd7, 0x6e, 0xc3],
        ];
        let caps = [0usize, 1, 256, 289, 322, 1132, 1649, 3643, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3256_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3256_3256;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x8e, 0xa3],
            &[0x61, 0xab],
            &[0xee, 0x76, 0xd7],
            &[0x5e, 0xfa, 0x98],
            &[0x28, 0xd8, 0x6f, 0xc4],
        ];
        let caps = [0usize, 1, 257, 290, 323, 1136, 1653, 3651, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3262_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3262_3262;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x8f, 0xa4],
            &[0x62, 0xac],
            &[0xef, 0x77, 0xd8],
            &[0x5f, 0xfb, 0x99],
            &[0x29, 0xd9, 0x70, 0xc5],
        ];
        let caps = [0usize, 1, 258, 291, 324, 1140, 1657, 3659, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3268_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3268_3268;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x90, 0xa5],
            &[0x63, 0xad],
            &[0xf0, 0x78, 0xd9],
            &[0x60, 0xfc, 0x9a],
            &[0x2a, 0xda, 0x71, 0xc6],
        ];
        let caps = [0usize, 1, 259, 292, 325, 1144, 1661, 3667, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3274_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3274_3274;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x91, 0xa6],
            &[0x64, 0xae],
            &[0xf1, 0x79, 0xda],
            &[0x61, 0xfd, 0x9b],
            &[0x2b, 0xdb, 0x72, 0xc7],
        ];
        let caps = [0usize, 1, 260, 293, 326, 1148, 1665, 3671, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3280_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3280_3280;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x92, 0xa7],
            &[0x65, 0xaf],
            &[0xf2, 0x7a, 0xdb],
            &[0x62, 0xfe, 0x9c],
            &[0x2c, 0xdc, 0x73, 0xc8],
        ];
        let caps = [0usize, 1, 261, 294, 327, 1152, 1669, 3673, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3286_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3286_3286;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x93, 0xa8],
            &[0x66, 0xb0],
            &[0xf3, 0x7b, 0xdc],
            &[0x63, 0xff, 0x9d],
            &[0x2d, 0xdd, 0x74, 0xc9],
        ];
        let caps = [0usize, 1, 262, 295, 328, 1156, 1673, 3679, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3292_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3292_3292;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x94, 0xa9],
            &[0x67, 0xb1],
            &[0xf4, 0x7c, 0xdd],
            &[0x64, 0x00, 0x9e],
            &[0x2e, 0xde, 0x75, 0xca],
        ];
        let caps = [0usize, 1, 263, 296, 329, 1160, 1677, 3683, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3298_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3298_3298;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x95, 0xaa],
            &[0x68, 0xb2],
            &[0xf5, 0x7d, 0xde],
            &[0x65, 0x01, 0x9f],
            &[0x2f, 0xdf, 0x76, 0xcb],
        ];
        let caps = [0usize, 1, 264, 297, 330, 1164, 1681, 3691, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3304_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3304_3304;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x96, 0xab],
            &[0x69, 0xb3],
            &[0xf6, 0x7e, 0xdf],
            &[0x66, 0x02, 0xa0],
            &[0x30, 0xe0, 0x77, 0xcc],
        ];
        let caps = [0usize, 1, 265, 298, 331, 1168, 1685, 3697, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3310_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3310_3310;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x97, 0xac],
            &[0x6a, 0xb4],
            &[0xf7, 0x7f, 0xe0],
            &[0x67, 0x03, 0xa1],
            &[0x31, 0xe1, 0x78, 0xcd],
        ];
        let caps = [0usize, 1, 266, 299, 332, 1172, 1689, 3701, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3316_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3316_3316;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x98, 0xad],
            &[0x6b, 0xb5],
            &[0xf8, 0x80, 0xe1],
            &[0x68, 0x04, 0xa2],
            &[0x32, 0xe2, 0x79, 0xce],
        ];
        let caps = [0usize, 1, 267, 300, 333, 1176, 1693, 3709, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3322_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3322_3322;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x99, 0xae],
            &[0x6c, 0xb6],
            &[0xf9, 0x81, 0xe2],
            &[0x69, 0x05, 0xa3],
            &[0x33, 0xe3, 0x7a, 0xcf],
        ];
        let caps = [0usize, 1, 268, 301, 334, 1180, 1697, 3713, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3328_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3328_3328;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x9a, 0xaf],
            &[0x6d, 0xb7],
            &[0xfa, 0x82, 0xe3],
            &[0x6a, 0x06, 0xa4],
            &[0x34, 0xe4, 0x7b, 0xd0],
        ];
        let caps = [0usize, 1, 269, 302, 335, 1184, 1701, 3719, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3334_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3334_3334;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xa0, 0xb5],
            &[0x73, 0xbd],
            &[0x00, 0x88, 0xe9],
            &[0x70, 0x0c, 0xaa],
            &[0x3a, 0xea, 0x81, 0xd6],
        ];
        let caps = [0usize, 1, 275, 308, 341, 1190, 1707, 3725, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[(next() as usize) % prefixes.len()]);
                let extra = (next() as usize) % 64;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[(next() as usize) % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3340_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3340_3340;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xa6, 0xbb],
            &[0x79, 0xc3],
            &[0x06, 0x8e, 0xef],
            &[0x76, 0x12, 0xb0],
            &[0x40, 0xf0, 0x87, 0xdc],
        ];
        let caps = [0usize, 1, 281, 314, 347, 1196, 1713, 3731, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3346_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3346_3346;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xac, 0xc1],
            &[0x7f, 0xc9],
            &[0x0c, 0x94, 0xf5],
            &[0x7c, 0x18, 0xb6],
            &[0x46, 0xf6, 0x8d, 0xe2],
        ];
        let caps = [0usize, 1, 287, 320, 353, 1202, 1719, 3737, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3352_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3352_3352;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xb2, 0xc7],
            &[0x85, 0xcf],
            &[0x12, 0x9a, 0xfb],
            &[0x82, 0x1e, 0xbc],
            &[0x4c, 0xfc, 0x93, 0xe8],
        ];
        let caps = [0usize, 1, 293, 326, 359, 1208, 1725, 3743, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3358_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3358_3358;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xb8, 0xcd],
            &[0x8b, 0xd5],
            &[0x18, 0xa0, 0x01],
            &[0x88, 0x24, 0xc2],
            &[0x52, 0x02, 0x99, 0xee],
        ];
        let caps = [0usize, 1, 299, 332, 365, 1214, 1731, 3749, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3364_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3364_3364;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xbe, 0xd3],
            &[0x91, 0xdb],
            &[0x1e, 0xa6, 0x07],
            &[0x8e, 0x2a, 0xc8],
            &[0x58, 0x08, 0x9f, 0xf4],
        ];
        let caps = [0usize, 1, 305, 338, 371, 1220, 1737, 3755, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3370_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3370_3370;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xc4, 0xd9],
            &[0x97, 0xe1],
            &[0x24, 0xac, 0x0d],
            &[0x94, 0x30, 0xce],
            &[0x5e, 0x0e, 0xa5, 0xfa],
        ];
        let caps = [0usize, 1, 311, 344, 377, 1226, 1743, 3761, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3376_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3376_3376;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xca, 0xdf],
            &[0x9d, 0xe7],
            &[0x2a, 0xb2, 0x13],
            &[0x9a, 0x36, 0xd4],
            &[0x64, 0x14, 0xab, 0x00],
        ];
        let caps = [0usize, 1, 317, 350, 383, 1232, 1749, 3767, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3382_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3382_3382;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xd0, 0xe5],
            &[0xa3, 0xed],
            &[0x30, 0xb8, 0x19],
            &[0xa0, 0x3c, 0xda],
            &[0x6a, 0x1a, 0xb1, 0x06],
        ];
        let caps = [0usize, 1, 323, 356, 389, 1238, 1755, 3773, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3388_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3388_3388;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xd6, 0xeb],
            &[0xa9, 0xf3],
            &[0x36, 0xbe, 0x1f],
            &[0xa6, 0x42, 0xe0],
            &[0x70, 0x20, 0xb7, 0x0c],
        ];
        let caps = [0usize, 1, 329, 362, 395, 1244, 1761, 3779, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3394_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3394_3394;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xdc, 0xf1],
            &[0xaf, 0xf9],
            &[0x3c, 0xc4, 0x25],
            &[0xac, 0x48, 0xe6],
            &[0x76, 0x26, 0xbd, 0x12],
        ];
        let caps = [0usize, 1, 335, 368, 401, 1250, 1767, 3785, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3400_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3400_3400;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe2, 0xf7],
            &[0xb5, 0xff],
            &[0x42, 0xca, 0x2b],
            &[0xb2, 0x4e, 0xec],
            &[0x7c, 0x2c, 0xc3, 0x18],
        ];
        let caps = [0usize, 1, 341, 374, 407, 1256, 1773, 3791, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3406_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3406_3406;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xe8, 0xfd],
            &[0xbb, 0x05],
            &[0x48, 0xd0, 0x31],
            &[0xb8, 0x54, 0xf2],
            &[0x82, 0x32, 0xc9, 0x1e],
        ];
        let caps = [0usize, 1, 347, 380, 413, 1262, 1779, 3797, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3412_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3412_3412;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xee, 0x03],
            &[0xc1, 0x0b],
            &[0x4e, 0xd6, 0x37],
            &[0xbe, 0x5a, 0xf8],
            &[0x88, 0x38, 0xcf, 0x24],
        ];
        let caps = [0usize, 1, 353, 386, 419, 1268, 1785, 3803, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3418_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3418_3418;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xf4, 0x09],
            &[0xc7, 0x11],
            &[0x54, 0xdc, 0x3d],
            &[0xc4, 0x60, 0xfe],
            &[0x8e, 0x3e, 0xd5, 0x2a],
        ];
        let caps = [0usize, 1, 359, 392, 425, 1274, 1791, 3809, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3424_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3424_3424;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0xfa, 0x0f],
            &[0xcd, 0x17],
            &[0x5a, 0xe2, 0x43],
            &[0xca, 0x66, 0x04],
            &[0x94, 0x44, 0xdb, 0x30],
        ];
        let caps = [0usize, 1, 365, 398, 431, 1280, 1797, 3815, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3430_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3430_3430;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x00, 0x15],
            &[0xd3, 0x1d],
            &[0x60, 0xe8, 0x49],
            &[0xd0, 0x6c, 0x0a],
            &[0x9a, 0x4a, 0xe1, 0x36],
        ];
        let caps = [0usize, 1, 371, 404, 437, 1286, 1803, 3821, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3436_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3436_3436;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x06, 0x1b],
            &[0xd9, 0x23],
            &[0x66, 0xee, 0x4f],
            &[0xd6, 0x72, 0x10],
            &[0xa0, 0x50, 0xe7, 0x3c],
        ];
        let caps = [0usize, 1, 377, 410, 443, 1292, 1809, 3827, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3442_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3442_3442;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x0c, 0x21],
            &[0xdf, 0x29],
            &[0x6c, 0xf4, 0x55],
            &[0xdc, 0x78, 0x16],
            &[0xa6, 0x56, 0xed, 0x42],
        ];
        let caps = [0usize, 1, 383, 416, 449, 1298, 1815, 3833, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3448_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3448_3448;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x12, 0x27],
            &[0xe5, 0x2f],
            &[0x72, 0xfa, 0x5b],
            &[0xe2, 0x7e, 0x1c],
            &[0xac, 0x5c, 0xf3, 0x48],
        ];
        let caps = [0usize, 1, 389, 422, 455, 1304, 1821, 3839, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3454_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3454_3454;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x18, 0x2d],
            &[0xeb, 0x35],
            &[0x78, 0x00, 0x61],
            &[0xe8, 0x84, 0x22],
            &[0xb2, 0x62, 0xf9, 0x4e],
        ];
        let caps = [0usize, 1, 395, 428, 461, 1310, 1827, 3845, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3460_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3460_3460;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x1e, 0x33],
            &[0xf1, 0x3b],
            &[0x7e, 0x06, 0x67],
            &[0xee, 0x8a, 0x28],
            &[0xb8, 0x68, 0xff, 0x54],
        ];
        let caps = [0usize, 1, 401, 434, 467, 1316, 1833, 3851, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3466_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3466_3466;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x24, 0x39],
            &[0xf7, 0x41],
            &[0x84, 0x0c, 0x6d],
            &[0xf4, 0x90, 0x2e],
            &[0xbe, 0x6e, 0x05, 0x5a],
        ];
        let caps = [0usize, 1, 407, 440, 473, 1322, 1839, 3857, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3472_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3472_3472;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x2a, 0x3f],
            &[0xfd, 0x47],
            &[0x8a, 0x12, 0x73],
            &[0xfa, 0x96, 0x34],
            &[0xc4, 0x74, 0x0b, 0x60],
        ];
        let caps = [0usize, 1, 413, 446, 479, 1328, 1845, 3863, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3478_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3478_3478;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x30, 0x45],
            &[0x03, 0x4d],
            &[0x90, 0x18, 0x79],
            &[0x00, 0x9c, 0x3a],
            &[0xca, 0x7a, 0x11, 0x66],
        ];
        let caps = [0usize, 1, 419, 452, 485, 1334, 1851, 3869, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3484_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3484_3484;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 5] = [
            &[0x36, 0x4b],
            &[0x09, 0x53],
            &[0x96, 0x1e, 0x7f],
            &[0x06, 0xa2, 0x40],
            &[0xd0, 0x80, 0x17, 0x6c],
        ];
        let caps = [0usize, 1, 425, 458, 491, 1340, 1857, 3875, 8192];
        for i in 0..200 {
            let mut buf = Vec::new();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flips = 1 + (i % 4);
                for _ in 0..flips {
                    let idx = (next() as usize) % buf.len();
                    buf[idx] ^= 1u8 << (next() % 8);
                }
                if i % 10 == 0 && buf.len() > 1 {
                    buf.truncate(1 + ((next() as usize) % (buf.len() - 1)));
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3490_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3490_3490;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x05],
            &[0x3b, 0xfa],
            &[0x51, 0x86, 0x04],
            &[0x71, 0x79, 0xfb],
            &[0x91, 0xf0, 0x0f],
            &[0xb1, 0x0f, 0xf0],
            &[0xe1, 0x55, 0xaa],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3496_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3496_3496;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x0b],
            &[0x3b, 0xf4],
            &[0x51, 0x8c, 0x0a],
            &[0x71, 0x73, 0xf5],
            &[0x91, 0xea, 0x15],
            &[0xb1, 0x15, 0xea],
            &[0xe1, 0x5b, 0xa4],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3502_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3502_3502;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x11],
            &[0x3b, 0xee],
            &[0x51, 0x92, 0x10],
            &[0x71, 0x6d, 0xef],
            &[0x91, 0xe4, 0x1b],
            &[0xb1, 0x1b, 0xe4],
            &[0xe1, 0x61, 0x9e],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3508_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3508_3508;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x17],
            &[0x3b, 0xe8],
            &[0x51, 0x98, 0x16],
            &[0x71, 0x67, 0xe9],
            &[0x91, 0xde, 0x21],
            &[0xb1, 0x21, 0xde],
            &[0xe1, 0x67, 0x98],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3514_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3514_3514;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x1d],
            &[0x3b, 0xe2],
            &[0x51, 0x9e, 0x1c],
            &[0x71, 0x61, 0xe3],
            &[0x91, 0xd8, 0x27],
            &[0xb1, 0x27, 0xd8],
            &[0xe1, 0x6d, 0x92],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3520_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3520_3520;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x23],
            &[0x3b, 0xdc],
            &[0x51, 0xa4, 0x22],
            &[0x71, 0x5b, 0xdd],
            &[0x91, 0xd2, 0x2d],
            &[0xb1, 0x2d, 0xd2],
            &[0xe1, 0x73, 0x8c],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3526_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3526_3526;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x29],
            &[0x3b, 0xd6],
            &[0x51, 0xaa, 0x28],
            &[0x71, 0x55, 0xd7],
            &[0x91, 0xcc, 0x33],
            &[0xb1, 0x33, 0xcc],
            &[0xe1, 0x79, 0x86],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3532_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3532_3532;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x2f],
            &[0x3b, 0xd0],
            &[0x51, 0xb0, 0x2e],
            &[0x71, 0x4f, 0xd1],
            &[0x91, 0xc6, 0x39],
            &[0xb1, 0x39, 0xc6],
            &[0xe1, 0x7f, 0x80],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3538_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3538_3538;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x35],
            &[0x3b, 0xca],
            &[0x51, 0xb6, 0x34],
            &[0x71, 0x49, 0xcb],
            &[0x91, 0xc0, 0x3f],
            &[0xb1, 0x3f, 0xc0],
            &[0xe1, 0x85, 0x7a],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3544_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3544_3544;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x3b],
            &[0x3b, 0xc4],
            &[0x51, 0xbc, 0x3a],
            &[0x71, 0x43, 0xc5],
            &[0x91, 0xba, 0x45],
            &[0xb1, 0x45, 0xba],
            &[0xe1, 0x8b, 0x74],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3550_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3550_3550;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x41],
            &[0x3b, 0xbe],
            &[0x51, 0xc2, 0x40],
            &[0x71, 0x3d, 0xbf],
            &[0x91, 0xb4, 0x4b],
            &[0xb1, 0x4b, 0xb4],
            &[0xe1, 0x91, 0x6e],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3556_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3556_3556;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x47],
            &[0x3b, 0xb8],
            &[0x51, 0xc8, 0x46],
            &[0x71, 0x37, 0xb9],
            &[0x91, 0xae, 0x51],
            &[0xb1, 0x51, 0xae],
            &[0xe1, 0x97, 0x68],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3562_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3562_3562;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x4d],
            &[0x3b, 0xb2],
            &[0x51, 0xce, 0x4c],
            &[0x71, 0x31, 0xb3],
            &[0x91, 0xa8, 0x57],
            &[0xb1, 0x57, 0xa8],
            &[0xe1, 0x9d, 0x62],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3568_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3568_3568;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x53],
            &[0x3b, 0xac],
            &[0x51, 0xd4, 0x52],
            &[0x71, 0x2b, 0xad],
            &[0x91, 0xa2, 0x5d],
            &[0xb1, 0x5d, 0xa2],
            &[0xe1, 0xa3, 0x5c],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3574_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3574_3574;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x59],
            &[0x3b, 0xa6],
            &[0x51, 0xda, 0x58],
            &[0x71, 0x25, 0xa7],
            &[0x91, 0x9c, 0x63],
            &[0xb1, 0x63, 0x9c],
            &[0xe1, 0xa9, 0x56],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3580_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3580_3580;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x5f],
            &[0x3b, 0xa0],
            &[0x51, 0xe0, 0x5e],
            &[0x71, 0x1f, 0xa1],
            &[0x91, 0x96, 0x69],
            &[0xb1, 0x69, 0x96],
            &[0xe1, 0xaf, 0x50],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3586_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3586_3586;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x65],
            &[0x3b, 0x9a],
            &[0x51, 0xe6, 0x64],
            &[0x71, 0x19, 0x9b],
            &[0x91, 0x90, 0x6f],
            &[0xb1, 0x6f, 0x90],
            &[0xe1, 0xb5, 0x4a],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3592_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3592_3592;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x6b],
            &[0x3b, 0x94],
            &[0x51, 0xec, 0x6a],
            &[0x71, 0x13, 0x95],
            &[0x91, 0x8a, 0x75],
            &[0xb1, 0x75, 0x8a],
            &[0xe1, 0xbb, 0x44],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3598_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3598_3598;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x71],
            &[0x3b, 0x8e],
            &[0x51, 0xf2, 0x70],
            &[0x71, 0x0d, 0x8f],
            &[0x91, 0x84, 0x7b],
            &[0xb1, 0x7b, 0x84],
            &[0xe1, 0xc1, 0x3e],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3604_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3604_3604;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x77],
            &[0x3b, 0x88],
            &[0x51, 0xf8, 0x76],
            &[0x71, 0x07, 0x89],
            &[0x91, 0x7e, 0x81],
            &[0xb1, 0x81, 0x7e],
            &[0xe1, 0xc7, 0x38],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3610_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3610_3610;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x7d],
            &[0x3b, 0x82],
            &[0x51, 0xfe, 0x7c],
            &[0x71, 0x01, 0x83],
            &[0x91, 0x78, 0x87],
            &[0xb1, 0x87, 0x78],
            &[0xe1, 0xcd, 0x32],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3616_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3616_3616;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x83],
            &[0x3b, 0x7c],
            &[0x51, 0x04, 0x82],
            &[0x71, 0xfb, 0x7d],
            &[0x91, 0x72, 0x8d],
            &[0xb1, 0x8d, 0x72],
            &[0xe1, 0xd3, 0x2c],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3622_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3622_3622;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x89],
            &[0x3b, 0x76],
            &[0x51, 0x0a, 0x88],
            &[0x71, 0xf5, 0x77],
            &[0x91, 0x6c, 0x93],
            &[0xb1, 0x93, 0x6c],
            &[0xe1, 0xd9, 0x26],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3628_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3628_3628;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x8f],
            &[0x3b, 0x70],
            &[0x51, 0x10, 0x8e],
            &[0x71, 0xef, 0x71],
            &[0x91, 0x66, 0x99],
            &[0xb1, 0x99, 0x66],
            &[0xe1, 0xdf, 0x20],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3634_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3634_3634;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x95],
            &[0x3b, 0x6a],
            &[0x51, 0x16, 0x94],
            &[0x71, 0xe9, 0x6b],
            &[0x91, 0x60, 0x9f],
            &[0xb1, 0x9f, 0x60],
            &[0xe1, 0xe5, 0x1a],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3640_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3640_3640;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0x9b],
            &[0x3b, 0x64],
            &[0x51, 0x1c, 0x9a],
            &[0x71, 0xe3, 0x65],
            &[0x91, 0x5a, 0xa5],
            &[0xb1, 0xa5, 0x5a],
            &[0xe1, 0xeb, 0x14],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3646_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3646_3646;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa1],
            &[0x3b, 0x5e],
            &[0x51, 0x22, 0xa0],
            &[0x71, 0xdd, 0x5f],
            &[0x91, 0x54, 0xab],
            &[0xb1, 0xab, 0x54],
            &[0xe1, 0xf1, 0x0e],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3652_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3652_3652;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3658_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3658_3658;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3664_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3664_3664;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3670_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3670_3670;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3676_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3676_3676;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3682_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3682_3682;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3688_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3688_3688;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3694_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3694_3694;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3700_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3700_3700;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3706_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3706_3706;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3712_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3712_3712;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3718_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3718_3718;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3724_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3724_3724;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3730_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3730_3730;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3736_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3736_3736;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3742_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3742_3742;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3748_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3748_3748;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3754_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3754_3754;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3760_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3760_3760;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3766_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3766_3766;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3772_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3772_3772;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3778_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3778_3778;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3784_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3784_3784;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3790_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3790_3790;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3796_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3796_3796;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3802_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3802_3802;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3808_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3808_3808;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3814_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3814_3814;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3820_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3820_3820;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: &[&[u8]] = &[
            &[0x06],
            &[0x1b, 0xa7],
            &[0x3b, 0x58],
            &[0x51, 0x28, 0xa6],
            &[0x71, 0xd7, 0x59],
            &[0x91, 0x4e, 0xb1],
            &[0xb1, 0xb1, 0x4e],
            &[0xe1, 0xf7, 0x08],
        ];
        let caps = [0usize, 1, 8, 32, 128, 512];
        let mut buf = Vec::with_capacity(96);
        for i in 0..200 {
            buf.clear();
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3826_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3826_3826;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x26],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3832_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3832_3832;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x32],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3838_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3838_3838;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x38],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3844_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3844_3844;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x44],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3850_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3850_3850;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x50],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3856_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3856_3856;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x56],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3862_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3862_3862;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x62],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3868_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3868_3868;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x68],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3874_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3874_3874;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x74],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3880_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3880_3880;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x80],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3886_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3886_3886;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x86],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3892_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3892_3892;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x92],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3898_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3898_3898;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x38, 0x98],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3904_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3904_3904;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x04],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3910_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3910_3910;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x10],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3916_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3916_3916;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x16],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3922_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3922_3922;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x22],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3928_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3928_3928;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x28],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3934_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3934_3934;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x34],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3940_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3940_3940;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x40],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3946_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3946_3946;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x46],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3952_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3952_3952;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x52],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[test]
    fn wave3958_200_headers_dist_ring_bitflip_trunc_cap_fuzz() {
        let mut state: u32 = 0x3958_3958;
        let mut next = || -> u32 {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            state
        };
        let prefixes: [&[u8]; 6] = [
            &[0x1b, 0x1f, 0x00, 0x00, 0x24],
            &[0x8b, 0x04, 0x80, 0x41, 0x42, 0x03],
            &[0x01, 0x00, 0x00, 0xff, 0xff],
            &[0x11, 0x00, 0x03],
            &[0xa1, 0x3f, 0x7e, 0x55],
            &[0x0b, 0x00, 0x80, 0x39, 0x58],
        ];
        let caps = [0usize, 1, 7, 16, 31, 64, 256, 4096];
        for i in 0..200 {
            let mut buf = Vec::with_capacity(96);
            if i % 5 == 0 {
                buf.extend_from_slice(BROTLI_32_A);
                let flip = (next() as usize) % buf.len();
                buf[flip] ^= 1u8 << (next() % 8);
                if (i & 1) != 0 && buf.len() > 1 {
                    let cut = 1 + ((next() as usize) % (buf.len() - 1));
                    buf.truncate(cut);
                }
            } else if i % 5 == 1 {
                buf.extend_from_slice(BROTLI_EMPTY);
                let extra = (next() as usize) % 12;
                for _ in 0..extra {
                    buf.push(next() as u8);
                }
            } else {
                buf.extend_from_slice(prefixes[i % prefixes.len()]);
                let tail = (next() >> 3) as usize % 64;
                for _ in 0..tail {
                    buf.push(next() as u8);
                }
            }
            let cap = caps[i % caps.len()];
            if let Ok(out) = decompress_slice(&buf, cap) {
                assert!(out.len() <= cap, "output exceeded cap on iter {i}");
            }
        }
    }

    #[cfg(target_arch = "wasm32")]
    #[test]
    fn decodes_empty_and_valid_stream() {
        let rc_empty = decompress(BROTLI_EMPTY.as_ptr(), BROTLI_EMPTY.len(), 1024);
        assert_eq!(rc_empty, 0);
        assert_eq!(out_len(), 0);
        reset_out();

        assert_eq!(decompress(std::ptr::null(), 5, 1024), -3);
        assert_eq!(decompress(std::ptr::null(), 0, 1024), -1);

        let ptr = alloc(BROTLI_32_A.len());
        assert!(!ptr.is_null());
        unsafe {
            std::ptr::copy_nonoverlapping(BROTLI_32_A.as_ptr(), ptr, BROTLI_32_A.len());
        }
        assert_eq!(decompress(ptr, BROTLI_32_A.len(), 64), 0);
        assert_eq!(out_len(), 32);
        let got = unsafe { std::slice::from_raw_parts(out_ptr(), out_len()) }.to_vec();
        assert_eq!(got, vec![b'A'; 32]);
        dealloc(ptr, BROTLI_32_A.len());
        reset_out();
    }

    #[cfg(target_arch = "wasm32")]
    #[test]
    fn rejects_corrupt_truncated_and_oversized_streams() {
        assert_eq!(decompress([0xff, 0xff, 0xff].as_ptr(), 3, 4096), -1);
        assert_eq!(
            decompress(BROTLI_32_A.as_ptr(), BROTLI_32_A.len() - 2, 4096),
            -1
        );
        assert_eq!(
            decompress(BROTLI_32_A.as_ptr(), BROTLI_32_A.len(), 16),
            -2
        );
        assert_eq!(out_len(), 0);
        reset_out();
    }
}
