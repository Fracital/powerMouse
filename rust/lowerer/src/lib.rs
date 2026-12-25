//! OXC-powered static lexical analyzer and pre-lowerer for StompRealm
//! compartment scripts.
//!
//! Exports both a native Rust library (`lower_compartment_script`) and a
//! single-call linear-memory `wasm32-unknown-unknown` ABI (`alloc`, `dealloc`,
//! `lower`, `out_ptr`, `out_len`, `clear_out`).

#![allow(clippy::missing_safety_doc)]

pub mod lower;

#[cfg(target_arch = "wasm32")]
use std::alloc::{Layout, alloc as std_alloc, dealloc as std_dealloc};
#[cfg(target_arch = "wasm32")]
use std::cell::RefCell;

pub use lower::{LowerResult, lower_compartment_script};

/// Bit 0 of `flags`: allow sloppy mode (do not inject `'use strict';`).
pub const FLAG_ALLOW_SLOPPY: u32 = 1 << 0;

#[cfg(target_arch = "wasm32")]
thread_local! {
	static OUT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn alloc(len: usize) -> *mut u8 {
	if len == 0 {
		return std::ptr::null_mut();
	}
	let Ok(layout) = Layout::from_size_align(len, 1) else {
		return std::ptr::null_mut();
	};
	unsafe { std_alloc(layout) }
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
	if len == 0 || ptr.is_null() {
		return;
	}
	if let Ok(layout) = Layout::from_size_align(len, 1) {
		unsafe { std_dealloc(ptr, layout) };
	}
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn out_ptr() -> *const u8 {
	OUT_BUF.with(|buf| buf.borrow().as_ptr())
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn out_len() -> usize {
	OUT_BUF.with(|buf| buf.borrow().len())
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn clear_out() {
	OUT_BUF.with(|buf| {
		let mut b = buf.borrow_mut();
		if b.capacity() > 256 * 1024 {
			*b = Vec::new();
		} else {
			b.clear();
		}
	});
}

/// Lower a UTF-8 compartment script at `ptr..ptr+len`.
///
/// Returns:
/// - `0`: `prelowered = true`; lowered UTF-8 JS is in `out_ptr()..out_ptr()+out_len()`.
/// - `1`: `prelowered = false`; bailout reason UTF-8 string is in `out_ptr()..out_ptr()+out_len()`.
/// - `-1`: invalid UTF-8 input.
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lower(ptr: *const u8, len: usize, flags: u32) -> i32 {
	let bytes = if len == 0 || ptr.is_null() {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	};

	let Ok(source) = std::str::from_utf8(bytes) else {
		OUT_BUF.with(|b| *b.borrow_mut() = b"invalid-utf8".to_vec());
		return -1;
	};

	let allow_sloppy = (flags & FLAG_ALLOW_SLOPPY) != 0;
	match lower_compartment_script(source, allow_sloppy) {
		LowerResult::Lowered(code) => {
			OUT_BUF.with(|b| *b.borrow_mut() = code.into_bytes());
			0
		}
		LowerResult::Bailout(reason) => {
			OUT_BUF.with(|b| *b.borrow_mut() = reason.as_bytes().to_vec());
			1
		}
	}
}
