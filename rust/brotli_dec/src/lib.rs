//! Minimal linear-memory WASM Brotli decoder with strict decoded-size cap.
//!
//! Exports:
//! - `alloc(len) -> *mut u8`
//! - `dealloc(ptr, len)`
//! - `decompress(in_ptr, in_len, max_out) -> i32`
//! - `out_ptr() -> *const u8`
//! - `out_len() -> usize`
//! - `reset_out()`

use std::io::Read;

const CHUNK_BYTES: usize = 16 * 1024;
const RING_BYTES: usize = 32 * 1024;

/// Decompress Brotli bytes into a new `Vec<u8>`, enforcing `max_out` before
/// allocating the full stream.
///
/// Error codes:
/// - `-1`: corrupt or truncated Brotli stream
/// - `-2`: decoded output exceeds `max_out`
pub fn decompress_slice(input: &[u8], max_out: usize) -> Result<Vec<u8>, i32> {
    let mut out = Vec::new();
    let mut reader = brotli_decompressor::Decompressor::new(input, RING_BYTES);
    let mut scratch = [0u8; CHUNK_BYTES];
    loop {
        match reader.read(&mut scratch) {
            Ok(0) => return Ok(out),
            Ok(n) => {
                let next_len = match out.len().checked_add(n) {
                    Some(v) => v,
                    None => return Err(-2),
                };
                if next_len > max_out {
                    return Err(-2);
                }
                out.extend_from_slice(&scratch[..n]);
            }
            Err(_) => return Err(-1),
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm_abi {
    use super::decompress_slice;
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
            out.clear();
            match decompress_slice(input, max_out) {
                Ok(decoded) => {
                    *out = decoded;
                    0
                }
                Err(code) => code,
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
