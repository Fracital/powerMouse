//! Minimal linear-memory WASM Brotli decoder with strict decoded-size cap.
//!
//! Exports:
//! - `alloc(len) -> *mut u8`
//! - `dealloc(ptr, len)`
//! - `decompress(in_ptr, in_len, max_out) -> i32`
//! - `out_ptr() -> *const u8`
//! - `out_len() -> usize`
//! - `reset_out()`

use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::cell::RefCell;
use std::io::Read;
use std::slice;

thread_local! {
    static OUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

const CHUNK_BYTES: usize = 16 * 1024;
const RING_BYTES: usize = 32 * 1024;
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
        let mut reader = brotli_decompressor::Decompressor::new(input, RING_BYTES);
        let mut scratch = [0u8; CHUNK_BYTES];
        loop {
            match reader.read(&mut scratch) {
                Ok(0) => return 0,
                Ok(n) => {
                    let next_len = match out.len().checked_add(n) {
                        Some(v) => v,
                        None => {
                            out.clear();
                            return -2;
                        }
                    };
                    if next_len > max_out {
                        out.clear();
                        return -2;
                    }
                    out.extend_from_slice(&scratch[..n]);
                }
                Err(_) => {
                    out.clear();
                    return -1;
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const BROTLI_EMPTY: &[u8] = &[0x06];
    // 32 bytes of 'A' compressed with RFC 7932.
    const BROTLI_32_A: &[u8] = &[0x1b, 0x1f, 0x00, 0xf8, 0x25, 0x82, 0x82, 0x8c, 0x00, 0xc0];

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
        let got = unsafe { slice::from_raw_parts(out_ptr(), out_len()) }.to_vec();
        assert_eq!(got, vec![b'A'; 32]);
        dealloc(ptr, BROTLI_32_A.len());
        reset_out();
    }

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
