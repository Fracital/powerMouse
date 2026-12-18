//! OXC-powered JS-to-WASM AOT compiler and AST scope-lifter for STomp VDOM.
//!
//! Exports two core capabilities both as a native Rust library and as a
//! `wasm32-unknown-unknown` cdylib (`js2wasm.wasm`):
//! 1. `compile_js_to_wasm(source, script_url)` -> valid MVP WASM binary + debug JSON
//! 2. `lift_scopes_for_suspend(source, script_id)` -> scope-lifted JS + metadata JSON

#![allow(clippy::missing_safety_doc)]

pub mod compiler;
pub mod json;
pub mod scope_lift;

use std::alloc::{Layout, alloc as std_alloc, dealloc as std_dealloc};
use std::cell::RefCell;

pub use compiler::{CompileOutput, DebugFunctionInfo, DebugLocation, compile_js_to_wasm};
pub use scope_lift::{LiftResult, lift_scopes_for_suspend};

thread_local! {
	static OUT_PRIMARY: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
	static OUT_META: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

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

#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
	if len == 0 || ptr.is_null() {
		return;
	}
	if let Ok(layout) = Layout::from_size_align(len, 1) {
		unsafe { std_dealloc(ptr, layout) };
	}
}

#[unsafe(no_mangle)]
pub extern "C" fn out_ptr() -> *const u8 {
	OUT_PRIMARY.with(|buf| buf.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn out_len() -> usize {
	OUT_PRIMARY.with(|buf| buf.borrow().len())
}

#[unsafe(no_mangle)]
pub extern "C" fn meta_ptr() -> *const u8 {
	OUT_META.with(|buf| buf.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn meta_len() -> usize {
	OUT_META.with(|buf| buf.borrow().len())
}

unsafe fn slice_from_raw<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
	if len == 0 || ptr.is_null() {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	}
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn compile_js(
	src_ptr: *const u8,
	src_len: usize,
	url_ptr: *const u8,
	url_len: usize,
) -> i32 {
	let src_bytes = unsafe { slice_from_raw(src_ptr, src_len) };
	let url_bytes = unsafe { slice_from_raw(url_ptr, url_len) };

	let Ok(source) = std::str::from_utf8(src_bytes) else {
		OUT_PRIMARY.with(|b| b.borrow_mut().clear());
		OUT_META.with(|b| *b.borrow_mut() = b"Invalid UTF-8 source".to_vec());
		return 1;
	};
	let script_url = std::str::from_utf8(url_bytes).unwrap_or("<anonymous>");
	let script_url = if script_url.is_empty() {
		"<anonymous>"
	} else {
		script_url
	};

	match compile_js_to_wasm(source, script_url) {
		Ok(res) => {
			let meta = res.meta_json().into_bytes();
			OUT_PRIMARY.with(|b| *b.borrow_mut() = res.wasm_binary);
			OUT_META.with(|b| *b.borrow_mut() = meta);
			0
		}
		Err(err) => {
			OUT_PRIMARY.with(|b| b.borrow_mut().clear());
			OUT_META.with(|b| *b.borrow_mut() = err.into_bytes());
			1
		}
	}
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn lift_scopes(
	src_ptr: *const u8,
	src_len: usize,
	id_ptr: *const u8,
	id_len: usize,
) -> i32 {
	let src_bytes = unsafe { slice_from_raw(src_ptr, src_len) };
	let id_bytes = unsafe { slice_from_raw(id_ptr, id_len) };

	let Ok(source) = std::str::from_utf8(src_bytes) else {
		OUT_PRIMARY.with(|b| b.borrow_mut().clear());
		OUT_META.with(|b| *b.borrow_mut() = b"Invalid UTF-8 source".to_vec());
		return 1;
	};
	let script_id = std::str::from_utf8(id_bytes).unwrap_or("script");

	let res = lift_scopes_for_suspend(source, script_id);
	let meta = res.meta_json().into_bytes();
	OUT_PRIMARY.with(|b| *b.borrow_mut() = res.code.into_bytes());
	OUT_META.with(|b| *b.borrow_mut() = meta);
	0
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn compile_boot_script_produces_valid_wasm_header_and_debug_info() {
		let src = r#"
			let clicks = 41;
			const state = { items: ["a", "b"], total: 10 };
			const el = document.getElementById("count");
			const btn = document.getElementById("btn");
			btn.addEventListener("click", () => {
				clicks++;
				state.total += clicks;
				state.items.push("item-" + clicks);
				el.textContent = "clicks=" + clicks + ",total=" + state.total;
			});
		"#;
		let out = compile_js_to_wasm(src, "boot.js").expect("compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		assert_eq!(out.function_count, 2);
		assert!(out.initial_heap_top > 1024);
		assert_eq!(out.functions.len(), 2);
		assert_eq!(out.functions[0].name, "<anonymous>");
		assert!(out.functions[1].source.starts_with("() => {"));
		let meta = out.meta_json();
		assert!(meta.contains("\"scriptUrl\":\"boot.js\""));
		assert!(meta.contains("\"functionCount\":2"));
	}

	#[test]
	fn compile_nested_functions_and_throw_records_locations() {
		let src = "function inner() { throw new TypeError('boom'); }\nfunction outer() { return inner(); }\nouter();\n";
		let out = compile_js_to_wasm(src, "app.js").expect("compile succeeded");
		assert_eq!(out.function_count, 3);
		assert_eq!(out.functions[1].name, "inner");
		assert_eq!(out.functions[1].line, 1);
		assert_eq!(out.functions[2].name, "outer");
		assert_eq!(out.functions[2].line, 2);
		assert!(out.locations.len() >= 5);
	}

	#[test]
	fn lift_scopes_lifts_closures_and_shorthand_props() {
		let src = r#"
			let count = 0;
			function inc(step) {
				count += step;
				return { count };
			}
			const get = () => count;
		"#;
		let res = lift_scopes_for_suspend(src, "s0");
		assert!(res.lifted);
		assert_eq!(res.fn_ids, vec!["s0#fn0", "s0#fn1"]);
		assert!(res.code.contains("const $s0_"));
		assert!(res.code.contains(" = { __vdom_scope__: 1, $parent: null };"));
		assert!(res.code.contains("__vdom_register_fn__(\"s0#fn0\""));
		assert!(res.code.contains("var inc = (globalThis.inc = __vdom_make_closure__(\"s0#fn0\", $s0_"));
		assert!(res.code.contains("undefined, \"inc\")"));
		assert!(res.code.contains("count: $s0_"));
		assert!(res.code.contains("return ($s0_"));
	}

	#[test]
	fn lift_scopes_unique_root_var_and_top_level_globals() {
		let src1 = "let a = 1; var g = 10; function f1() { return a + g; }";
		let src2 = "let a = 2; var g = 20; function f2() { return a + g; }";
		let r1 = lift_scopes_for_suspend(src1, "s1");
		let r2 = lift_scopes_for_suspend(src2, "s2");
		assert!(r1.lifted && r2.lifted);
		let s0_1 = r1.code.lines().find(|l| l.starts_with("const $s0_")).unwrap();
		let s0_2 = r2.code.lines().find(|l| l.starts_with("const $s0_")).unwrap();
		assert_ne!(s0_1, s0_2);
		assert!(r1.code.contains("var g = 10;"));
		assert!(r1.code.contains("var f1 = (globalThis.f1 = __vdom_make_closure__"));
		assert!(!r1.code.contains(".g"));
	}

	#[test]
	fn lift_scopes_block_for_catch_and_param_defaults() {
		let src = r#"
			let x = 100;
			{
				let x = 1;
				const f = () => x;
			}
			const loopFns = [];
			for (let i = 0; i < 3; i++) {
				loopFns.push(() => i);
			}
			try {
				throw new Error("e");
			} catch (err) {
				const getErr = () => err;
			}
			function withDef(a = 5, b = a + 1, c = () => a + b) {
				return c();
			}
		"#;
		let res = lift_scopes_for_suspend(src, "s3");
		assert!(res.lifted);
		assert!(res.code.contains("const $s1 = { __vdom_scope__: 1, $parent: $s0_"));
		assert!(res.code.contains("for (let $s3 = { __vdom_scope__: 1, $parent: $s0_"));
		assert!(res.code.contains("catch (__err_"));
		assert!(res.code.contains(".b = __p1 === void 0 ? ($s"), "code:\n{}", res.code);
		assert!(res.code.contains(".a + 1) : __p1;"));
		assert!(res.code.contains(".c = __p2 === void 0 ? (__vdom_make_closure__"));
	}

	#[test]
	fn lift_scopes_no_nested_functions_returns_unlifted() {
		let src = "const x = 1 + 2; console.log(x);";
		let res = lift_scopes_for_suspend(src, "s1");
		assert!(!res.lifted);
		assert!(res.fn_ids.is_empty());
		assert_eq!(res.code, src);
	}

	#[test]
	fn lift_scopes_invalid_syntax_returns_reason() {
		let src = "function ( { broken";
		let res = lift_scopes_for_suspend(src, "s2");
		assert!(!res.lifted);
		assert!(res.reason.is_some());
	}
}
