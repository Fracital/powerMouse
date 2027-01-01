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
mod stdlib;

use std::alloc::{Layout, alloc as std_alloc, dealloc as std_dealloc};
use std::cell::RefCell;

pub use compiler::{
	COMPILER_HEAP_TAG_ARR, COMPILER_HEAP_TAG_ARRAYBUF, COMPILER_HEAP_TAG_TA, COMPILER_TAG_HI_ARR,
	COMPILER_TAG_HI_ARRAYBUF, COMPILER_TAG_HI_TA, CompileOutput, DebugFunctionInfo, DebugLocation,
	compile_js_to_wasm, compile_js_to_wasm_with_bases, compile_js_to_wasm_with_bases_and_cancel,
	wrap_eval_body,
};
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

/// Native C-ABI entry point for compiling JS to MVP WebAssembly via OXC.
/// Returns 0 on success and populates `out_ptr` / `out_len` with a buffer that
/// must be released via `js2wasm_free_buf`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_compile_c(
	src: *const u8,
	src_len: usize,
	url: *const u8,
	url_len: usize,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	let src_slice = if src.is_null() || src_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(src, src_len) }
	};
	let Ok(src_str) = std::str::from_utf8(src_slice) else {
		return -2;
	};
	let url_str = if url.is_null() || url_len == 0 {
		"inline.js"
	} else {
		let url_slice = unsafe { std::slice::from_raw_parts(url, url_len) };
		std::str::from_utf8(url_slice).unwrap_or("inline.js")
	};
	let Ok(compiled) = compile_js_to_wasm(src_str, url_str) else {
		return -3;
	};
	if compiled.wasm_binary.is_empty() {
		return -4;
	}
	let mut boxed = compiled.wasm_binary.into_boxed_slice();
	let len = boxed.len();
	let ptr = boxed.as_mut_ptr();
	std::mem::forget(boxed);
	unsafe {
		*out_ptr = ptr;
		*out_len = len;
	}
	0
}

/// Frees a buffer returned by `js2wasm_compile_c`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_free_buf(ptr: *mut u8, len: usize) {
	if ptr.is_null() || len == 0 {
		return;
	}
	unsafe {
		drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
	}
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

	#[test]
	fn lift_scopes_deep_nesting_returns_max_depth() {
		let deep_blocks = format!("{}function f(){{}}{}", "{".repeat(300), "}".repeat(300));
		let res = lift_scopes_for_suspend(&deep_blocks, "s_deep");
		assert!(!res.lifted);
		assert_eq!(res.reason.as_deref(), Some("max-depth"));
	}

	#[test]
	fn compile_class_declaration_extends_super_static_and_private_fields() {
		let src = r#"
			class WorkerGlobalScope {}
			class DedicatedWorkerGlobalScope extends WorkerGlobalScope {
				#secret = 7;
				constructor(v) {
					super();
					this.v = v;
				}
				getV() { return this.v + this.#secret; }
				static tag() { return "worker"; }
				static [Symbol.hasInstance](inst) { return inst === globalThis; }
			}
			const w = new DedicatedWorkerGlobalScope(35);
			const ok = w instanceof WorkerGlobalScope;
		"#;
		let out = compile_js_to_wasm(src, "class_test.js").expect("class compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		assert!(out.function_count >= 5);
	}

	#[test]
	fn compile_new_expression_on_member_and_identifier() {
		let src = r#"
			const g = globalThis;
			const enc = new g.TextEncoder();
			const dec = new g.TextDecoder();
			const u8 = new Uint8Array(16);
		"#;
		let out = compile_js_to_wasm(src, "new_test.js").expect("new expr compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
	}

	#[test]
	fn compile_bigint_literal_and_fnv1a_ops() {
		let src = r#"
			var zT = 0xcbf29ce484222325n, Cn = 0x100000001b3n, Rn = 0xffffffffffffffffn;
			function hashByte(b) {
				let e = zT;
				e ^= BigInt(b);
				e = (e * Cn) & Rn;
				return e;
			}
			hashByte(65);
		"#;
		let out = compile_js_to_wasm(src, "bigint_test.js").expect("bigint compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
	}

	#[test]
	fn compile_exports_multi_arg_invoke_val_n_and_top_level_globals() {
		let src = "let x = 10; function add(a, b, c) { return a + b + c + x; }";
		let out = compile_js_to_wasm(src, "globals_test.js").expect("compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		assert!(
			out.wasm_binary
				.windows(b"__vdom_invoke_val_n".len())
				.any(|w| w == b"__vdom_invoke_val_n"),
			"expected __vdom_invoke_val_n export in WASM binary"
		);
	}

	#[test]
	fn compile_perf_optimizations_emit_valid_wasm() {
		let src = r#"
			function add1(x) { return x + 1; }
			let s = 0;
			let acc = 0;
			let rem = 0;
			for (let i = 0; i < 1000000; i++) {
				s = s + add1(i);
				acc = ((acc + i) ^ ((acc << 3) & 0xffff)) | 0;
				rem = rem + (i % 7);
			}
			let out = "";
			for (let i = 0; i < 100; i++) {
				out = out + "a" + "b" + i;
			}
			const arr = [];
			for (let i = 0; i < 100; i++) {
				arr.push(i);
			}
		"#;
		let out = compile_js_to_wasm(src, "perf_test.js").expect("perf compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		// i32.rem_s opcode (0x6f) should be emitted for `i % 7`
		assert!(out.wasm_binary.contains(&0x6f));
	}

	#[test]
	fn c_abi_compile_and_free_round_trip() {
		let src = br#"
			const x = typeof 42;
			const y = null ?? "fallback";
			const items = [1, 2, 3];
			let sum = 0;
			for (const n of items) {
				sum += n;
			}
			try {
				sum = sum | 0;
			} catch (e) {
				sum = -1;
			}
			const label = `${x}:${y}:${sum}`;
		"#;
		let url = b"c_abi_test.js";
		let mut out_ptr: *mut u8 = std::ptr::null_mut();
		let mut out_len: usize = 0;

		let rc = unsafe {
			js2wasm_compile_c(
				src.as_ptr(),
				src.len(),
				url.as_ptr(),
				url.len(),
				&mut out_ptr,
				&mut out_len,
			)
		};
		assert_eq!(rc, 0);
		assert!(!out_ptr.is_null());
		assert!(out_len >= 8);
		let bytes = unsafe { std::slice::from_raw_parts(out_ptr, out_len) };
		assert_eq!(&bytes[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		unsafe { js2wasm_free_buf(out_ptr, out_len) };

		// Null output pointers return -1
		let rc_null = unsafe {
			js2wasm_compile_c(
				src.as_ptr(),
				src.len(),
				url.as_ptr(),
				url.len(),
				std::ptr::null_mut(),
				&mut out_len,
			)
		};
		assert_eq!(rc_null, -1);

		// Invalid UTF-8 returns -2
		let bad_utf8: &[u8] = &[0xff, 0xfe];
		let rc_utf8 = unsafe {
			js2wasm_compile_c(
				bad_utf8.as_ptr(),
				bad_utf8.len(),
				url.as_ptr(),
				url.len(),
				&mut out_ptr,
				&mut out_len,
			)
		};
		assert_eq!(rc_utf8, -2);
		assert!(out_ptr.is_null());
		assert_eq!(out_len, 0);

		// Invalid JS syntax returns -3
		let bad_js = b"function ( { broken";
		let rc_syn = unsafe {
			js2wasm_compile_c(
				bad_js.as_ptr(),
				bad_js.len(),
				url.as_ptr(),
				url.len(),
				&mut out_ptr,
				&mut out_len,
			)
		};
		assert_eq!(rc_syn, -3);
		assert!(out_ptr.is_null());
		assert_eq!(out_len, 0);

		// Freeing null / zero-length buffer is a safe no-op
		unsafe { js2wasm_free_buf(std::ptr::null_mut(), 0) };
	}

	#[test]
	fn compile_modern_js_guard_slice() {
		let src = r#"
			// Destructuring declarations and assignments (nested, defaults, renames, member targets)
			const { a, b: renamed = 10 } = { a: 1 };
			const [x, y = 20] = [5];
			let p = 0, q = 0;
			const box = { v: 0 };
			const arr = [1, 2, 3];
			[p = 1, box.v, arr[0]] = [undefined, 7, 9];
			({ a: p, b: q = 42 } = { a: 3 });

			// Update expressions on computed members and private fields
			arr[1]++;
			--arr[2];
			class Counter {
				#n = 0;
				inc() { return ++this.#n; }
			}

			// Exponentiation, logical assignment, spread
			let pow = 2 ** 8;
			pow **= 2;
			let opt = null;
			opt ??= "fallback";
			opt &&= "kept";
			let zero = 0;
			zero ||= 99;
			const mergedArr = [...arr, 4];
			const mergedObj = { ...box, extra: true };

			// Tagged templates, debugger, with, dynamic import
			function tag(parts, v) { return parts; }
			const tagged = tag`val=${pow}`;
			debugger;
			with (box) { p = p + 1; }
			const mod = import("./mod.js");

			// Generator + for..of
			function* gen() {
				yield 1;
				yield 2;
			}
			let total = 0;
			for (const item of gen()) {
				total += item;
			}
		"#;
		let out = compile_js_to_wasm(src, "modern_js_guard.js")
			.expect("modern JS guard slice should compile");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		assert!(out.function_count >= 4);
	}

	#[test]
	fn compile_typed_arrays_arraybuffer_and_dataview_surface() {
		let src = r#"
			const ab = new ArrayBuffer(32);
			const u8 = new Uint8Array(ab, 4, 16);
			u8[0] = 0x53;
			u8[1] = 0x57;
			const sub = u8.subarray(0, 4);
			sub[2] = 1;
			const sl = u8.slice(0, 4);
			const other = new Uint8Array([10, 20, 30]);
			u8.set(other, 4);
			const i32 = new Int32Array(ab, 8, 4);
			i32[0] = -42;
			const u32 = new Uint32Array(ab, 8, 4);
			const f64 = new Float64Array(ab, 16, 2);
			f64[0] = 3.141592653589793;
			const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
			dv.setFloat64(8, 1234.5, true);
			const v = dv.getFloat64(8, true);
			const ok = ArrayBuffer.isView(u8) && ArrayBuffer.isView(dv) && !ArrayBuffer.isView(ab);
			const instOk = (u8 instanceof Uint8Array) && (ab instanceof ArrayBuffer) && (dv instanceof DataView);
		"#;
		let out = compile_js_to_wasm(src, "typed_arrays_test.js")
			.expect("typed arrays / ArrayBuffer / DataView should compile");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
	}

	#[test]
	fn compile_byte_arr_slice_symbol_has_instance_and_onmessage_alias() {
		let src = r#"
			const g = globalThis;
			g.self = g;
			class WorkerGlobalScope {}
			class DedicatedWorkerGlobalScope extends WorkerGlobalScope {
				static [Symbol.hasInstance](inst) {
					return inst === g;
				}
			}
			g.DedicatedWorkerGlobalScope = DedicatedWorkerGlobalScope;

			const bytes = [83, 87, 1, 0, 2, 0];
			const hasSlice = typeof bytes.slice;
			const b4 = bytes.slice(0, 4).buffer;
			const rest = bytes.slice(2).buffer;
			const ch = String.fromCharCode(65, 66);

			if (typeof DedicatedWorkerGlobalScope < "u" && typeof self < "u" && self instanceof DedicatedWorkerGlobalScope) {
				let r = self;
				r.onmessage = function(ev) { return ev; };
			}
			globalThis.onmessage = (ev) => ev;
		"#;
		let out = compile_js_to_wasm(src, "onmsg_slice_test.js")
			.expect("slice + Symbol.hasInstance + onmessage alias should compile");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

		// Verify cancel flag aborts compilation immediately
		let cancel = std::sync::atomic::AtomicI32::new(1);
		let res = compile_js_to_wasm_with_bases_and_cancel(src, "cancel.js", 1024, 0, Some(&cancel));
		assert!(res.is_err());
	}

	#[test]
	fn compile_stdlib_regex_object_array_number_map_string_json() {
		let src = r#"
			const m = "https://example.com/".match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/)?/);
			const t = /^(?:about|data|blob|javascript):/i.test("https://example.com/");
			const ks = Object.keys({ a: 1, b: 2 });
			const es = Object.entries({ kind: "LOAD_STATE", tabId: "t1", loading: true });
			const merged = Object.assign({ a: 1 }, { b: 2 });
			const isArr = Array.isArray([1]);
			const isInt = Number.isInteger(4);
			const mp = new Map([["k", "v"]]);
			mp.set("x", 42);
			for (const [k, v] of es) { mp.set(k, v); }
			for (const [k, v] of mp) { mp.has(k); }
			const sl = "abcd".slice(1, 3);
			const lo = "HTTPS".toLowerCase();
			const ew = "/a/".endsWith("/");
			const sw = "//x".startsWith("//");
			const io = "a:b".indexOf(":");
			const lio = "/a/b".lastIndexOf("/");
			const cc = "A".charCodeAt(0);
			const sp = "a,b".split(",");
			const rp = "ab".replace("a", "x");
			const js = JSON.stringify({ ok: true, m, ks, isArr, isInt, sl, lo, ew, sw, io, lio, cc, sp, rp, t });
		"#;
		let out = compile_js_to_wasm(src, "stdlib_test.js").expect("stdlib compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
	}

	#[test]
	fn compile_private_fields_scoped_per_class_inheritance_and_closures() {
		let src = r#"
			class Base {
				#e = [1, 2];
				static #s = "base";
				#m() { return this.#e.length; }
				get #g() { return this.#e[0]; }
				set #g(v) { this.#e[0] = v; }
				baseCheck(o) { return #e in o; }
				baseRead() { return this.#m() + this.#g + Base.#s.length; }
				baseSetter(v) { this.#g = v; }
				baseClosure() { return () => this.#e; }
				baseOpt() { return this?.#e; }
			}
			class Sub extends Base {
				#e = false;
				static #s = "sub";
				#m() { return this.#e ? 10 : 20; }
				get #g() { return this.#e; }
				set #g(v) { this.#e = v; }
				constructor() {
					super();
				}
				subCheck(o) { return #e in o; }
				subRead() { return this.#m() + (this.#g ? 1 : 0) + Sub.#s.length; }
				subSetter(v) { this.#g = v; }
				subClosure() {
					const selfRef = this;
					return () => selfRef.#e;
				}
				async subAsync() { return this.#e; }
				subNested() {
					const outer = this;
					class Inner {
						#inner = 99;
						readBoth() { return [outer.#e, this.#inner]; }
					}
					return new Inner().readBoth();
				}
				subOptCall() { return this?.#m(); }
			}
			const b = new Base();
			const s = new Sub();
			const r1 = s.baseRead();
			const r2 = s.subRead();
			const okBase = s.baseCheck(s);
			const okSubOnBase = s.subCheck(b);
			const okSubOnSub = s.subCheck(s);
		"#;
		let out = compile_js_to_wasm(src, "priv_scope_test.js")
			.expect("per-class private field compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		let has_bytes = |needle: &[u8]| {
			out.wasm_binary.windows(needle.len()).any(|w| w == needle)
		};
		// Base (scope 0) and Sub (scope 1) must have distinct scoped keys for #e, #m, #g, #s.
		assert!(has_bytes(b"\x01#0#e"), "expected Base scoped key \\x01#0#e");
		assert!(has_bytes(b"\x01#1#e"), "expected Sub scoped key \\x01#1#e");
		assert!(has_bytes(b"\x01#0#m"), "expected Base scoped key \\x01#0#m");
		assert!(has_bytes(b"\x01#1#m"), "expected Sub scoped key \\x01#1#m");
		assert!(has_bytes(b"\x01#0#g"), "expected Base scoped key \\x01#0#g");
		assert!(has_bytes(b"\x01#1#g"), "expected Sub scoped key \\x01#1#g");
		assert!(has_bytes(b"\x01#0#s"), "expected Base scoped key \\x01#0#s");
		assert!(has_bytes(b"\x01#1#s"), "expected Sub scoped key \\x01#1#s");
		// Nested Inner (scope 2) must have its own scoped key for #inner.
		assert!(has_bytes(b"\x01#2#inner"), "expected Inner scoped key \\x01#2#inner");
	}

	#[test]
	fn compile_empty_message_error_includes_format_stack_hook() {
		let src = "function guard() { throw new TypeError(); }\nfunction entry() { return guard(); }\nentry();\n";
		let out = compile_js_to_wasm(src, "guard.js").expect("compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		assert!(
			out.wasm_binary
				.windows(b"__rw_format_stack".len())
				.any(|w| w == b"__rw_format_stack"),
			"expected __rw_format_stack in compiled binary"
		);
		assert_eq!(out.functions[1].name, "guard");
		assert_eq!(out.functions[2].name, "entry");
	}

	#[test]
	fn adversarial_js2wasm_and_lift_fuzz_does_not_panic() {
		const TOKENS: &[&str] = &[
			"var ", "let ", "const ", "function ", "async ", "function* ", "class ", "if(",
			"for(", "try{", "}catch(e){", "}finally{", "switch(", "with(", "eval(", "return ",
			"yield ", "await ", "a", "b", "x", "{", "}", "(", ")", "[", "]", ";", ",", "=",
			"=>", "?.", ".", ":", "\"", "'", "`", "\\", "/", "/*", "*/", "\n", " ",
		];
		let mut state: u32 = 0xfeed_face;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut src = String::with_capacity(256);
		for _ in 0..500 {
			src.clear();
			let count = (next() % 16) + 1;
			for _ in 0..count {
				src.push_str(TOKENS[(next() as usize) % TOKENS.len()]);
			}
			let _ = lift_scopes_for_suspend(&src, "fz");
			let _ = compile_js_to_wasm(&src, "fuzz.js");
		}
	}

	#[test]
	fn compile_and_lift_mutated_closure_nested_loops_and_try_finally() {
		let src = r#"
function makeCounter(start) {
	let count = start;
	return function inc(step) {
		count += step;
		return count;
	};
}
function scan(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === 1) continue;
		for (let j = 0; j < n; j++) {
			if (j === 2) break;
			total += i + j;
		}
	}
	try {
		if (total > 0) return total;
	} finally {
		total += 1;
	}
	return total;
}
var c = makeCounter(5);
c(3);
scan(4);
"#;
		let lifted = lift_scopes_for_suspend(src, "cf");
		assert!(lifted.lifted, "expected scope lift for closure");
		assert!(
			lifted.code.contains("__vdom_make_closure__") && lifted.code.contains("count"),
			"expected lifted closure capturing mutated count, got: {}",
			lifted.code
		);
		let out = compile_js_to_wasm(src, "cf.js").expect("compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		assert!(out.functions.iter().any(|f| f.name == "makeCounter"));
		assert!(out.functions.iter().any(|f| f.name == "inc"));
		assert!(out.functions.iter().any(|f| f.name == "scan"));
	}

	#[test]
	fn compile_switch_fallthrough_labeled_try_finally_nan_and_neg_zero() {
		let src = r#"
function classify(v) {
	let r = 0;
	switch (v) {
		case 1:
		case 2:
			r = 10;
			break;
		default:
			r = -1;
	}
	return r;
}
function labeledLoop(n) {
	let s = 0;
	outer: for (let i = 0; i < n; i++) {
		try {
			if (i === 1) continue outer;
			if (i === 3) break outer;
			s += i;
		} finally {
			s += 100;
		}
	}
	return s;
}
function edgeNumbers(x) {
	let nanCheck = x === x;
	let negZeroEq = (-0 === 0);
	let esc = "\u0041\u{1F600}\x42";
	return (nanCheck ? 1 : 0) + (negZeroEq ? 2 : 0) + esc.length;
}
classify(1);
labeledLoop(5);
edgeNumbers(0 / 0);
"#;
		let out = compile_js_to_wasm(src, "edge.js").expect("compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		assert!(out.functions.iter().any(|f| f.name == "classify"));
		assert!(out.functions.iter().any(|f| f.name == "labeledLoop"));
		assert!(out.functions.iter().any(|f| f.name == "edgeNumbers"));
	}

	#[test]
	fn compiles_recursion_ternary_short_circuit_and_bitwise_shifts() {
		let src = r#"
function fib(n) {
	return n <= 1 ? n : fib(n - 1) + fib(n - 2);
}
function bitOps(x) {
	let a = (x << 2) | 1;
	let b = (a >> 1) ^ 3;
	let c = (~b) >>> 0;
	return c && b ? c : (a || 0);
}
fib(6);
bitOps(7);
"#;
		let out = compile_js_to_wasm(src, "bits.js").expect("compile succeeded");
		assert_eq!(&out.wasm_binary[0..8], &[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		assert!(out.functions.iter().any(|f| f.name == "fib"));
		assert!(out.functions.iter().any(|f| f.name == "bitOps"));
	}

	#[test]
	fn generated_240_programs_compile_valid_wasm() {
		let mut state: u32 = 0x51a7_c0de;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let ops = ["+", "-", "*", "|", "&", "^"];
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 17) + 1;
			let c = (next() % 13) + 1;
			let op = ops[(next() as usize) % ops.len()];
			let programs = [
				format!("function f(x) {{ let s = {a}; for (let i = 0; i < {b}; i++) s = (s {op} i) + x; return s; }} f({c});"),
				format!("function f(x) {{ switch (x % 4) {{ case 0: return {a}; case 1: return x {op} {b}; case 2: return -0 === 0 ? {c} : 0; default: return (0/0) === (0/0) ? -1 : {a}; }} }} f({i});"),
				format!("function make(k) {{ return function(y) {{ return (y {op} k) + {a}; }}; }} let g = make({b}); g({c});"),
				format!("function rec(n) {{ return n <= 0 ? {a} : rec(n - 1) + ({b} | 0); }} rec({});", (i % 5) + 1),
				format!("function f(x) {{ let r = 0; try {{ if (x > {a}) throw x; r = x {op} {b}; }} catch (e) {{ r = {c}; }} finally {{ r += 1; }} return r; }} f({i});"),
				format!("function f(x) {{ let w = x; let acc = 0; while (w > 0) {{ acc += (w & 3) + {a}; w = w >> 1; }} return acc {op} {b}; }} f({c});"),
				format!("function f(x) {{ return (x << 1) ^ ((x >>> 0) + {a}) | ({b} & {c}); }} f({i});"),
				format!("function f(x) {{ let t = x > {a} ? (x {op} {b}) : ({c} - x); return t && {a} ? t : -0; }} f({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("gen_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 240);
	}

	#[test]
	fn generated_120_class_async_gen_bigint_programs_compile_valid_wasm() {
		let mut state: u32 = 0x9e37_79b9;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 23) + 1;
			let b = (next() % 19) + 1;
			let programs = [
				format!("class B{i} {{ #v = {a}; get() {{ return this.#v; }} }} class D{i} extends B{i} {{ m() {{ return super.get() + {b}; }} }} new D{i}().m();"),
				format!("async function af{i}(x) {{ let v = await x; return v + {a}; }} af{i}({b});"),
				format!("function* gen{i}() {{ yield {a}; yield {b}; }} gen{i}();"),
				format!("let n{i} = {a}n + {b}n; let s{i} = `v=${{{a} + {b}}}`;"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("adv_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_control_flow_and_closure_capture_wasm() {
		let mut state: u32 = 0x3141_5926;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 11) + 1;
			let b = (next() % 7) + 1;
			let programs = [
				format!("function lf{i}(n) {{ let s = 0; out: for (let k = 0; k < n; k++) {{ try {{ if (k === {b}) continue out; if (k === {a}) break out; s += k; }} finally {{ s += 1; }} }} return s; }} lf{i}({});", a + 3),
				format!("function cc{i}() {{ let x = {a}; let inc = () => {{ x += {b}; return x; }}; inc(); return inc(); }} cc{i}();"),
				format!("function tf{i}(v) {{ let r = 0; try {{ if (v) throw {a}; return {b}; }} catch (e) {{ r = e; }} finally {{ r += {a}; }} return r; }} tf{i}({});", (i & 1) == 0),
				format!("function sl{i}(n) {{ let acc = 0; for (let k = 0; k < n; k++) {{ switch (k % 3) {{ case 0: acc += {a}; case 1: acc += {b}; break; default: continue; }} }} return acc; }} sl{i}({});", b + 4),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("cf_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_stdlib_programs_compile_valid_wasm() {
		let mut state: u32 = 0x85eb_ca6b;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 13) + 1;
			let b = (next() % 11) + 1;
			let programs = [
				format!("function ar{i}() {{ let xs = [{a}, {b}, {a} + {b}]; return xs.map(x => x * 2).filter(x => x > {a}).reduce((s, v) => s + v, 0); }} ar{i}();"),
				format!("function ms{i}() {{ let m = new Map(); m.set('k{i}', {a}); let s = new Set([m.get('k{i}'), {b}]); return s.size + m.size; }} ms{i}();"),
				format!("function js{i}() {{ let o = {{ a: {a}, b: {b} }}; let t = JSON.stringify(o); return JSON.parse(t).a; }} js{i}();"),
				format!("function rx{i}() {{ let r = /ab+/g; return r.test('xxabbb') ? 'a{a}b{b}'.replace('a', 'c').length : 0; }} rx{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("std_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_typed_array_dataview_error_programs_wasm() {
		let mut state: u32 = 0x27d4_eb2f;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 127) + 1;
			let b = (next() % 63) + 1;
			let programs = [
				format!("function ta{i}() {{ let u = new Uint8Array(4); u[0] = {a}; u[1] = {b}; return u[0] + u[1] + u.byteLength; }} ta{i}();"),
				format!("function dv{i}() {{ let buf = new ArrayBuffer(8); let view = new DataView(buf); view.setInt32(0, {a}); return view.getInt32(0) + {b}; }} dv{i}();"),
				format!("function er{i}() {{ try {{ throw new Error('err-{i}-{a}'); }} catch (e) {{ return e.message.length + {b}; }} }} er{i}();"),
				format!("function fa{i}() {{ let f = new Float64Array(2); f[0] = {a}; f[1] = {b}; return f[0] + f[1]; }} fa{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("ta_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_destructuring_spread_rest_default_wasm() {
		let mut state: u32 = 0x4cf5_ad43;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function ds{i}() {{ let {{ x = {a}, y = {b} }} = {{ x: {b} }}; let [p = {a}, q = {b}] = [{b}]; return x + y + p + q; }} ds{i}();"),
				format!("function rs{i}(h, ...tail) {{ return h + tail.length + {a}; }} rs{i}({b}, {a}, {b});"),
				format!("function sp{i}() {{ let base = [{a}, {b}]; let full = [0, ...base, {a} + {b}]; return full.length; }} sp{i}();"),
				format!("const df{i} = (x = {a}, y = x + {b}) => x * y; df{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("ds_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_promise_for_of_weakmap_symbol_wasm() {
		let mut state: u32 = 0xd1b5_4a32;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 17) + 1;
			let b = (next() % 11) + 1;
			let programs = [
				format!("function pr{i}() {{ return Promise.resolve({a}).then(x => x + {b}); }} pr{i}();"),
				format!("function fo{i}() {{ let s = 0; for (const v of [{a}, {b}, {a} + {b}]) {{ s += v; }} return s; }} fo{i}();"),
				format!("function wm{i}() {{ let k = {{ n: {a} }}; let w = new WeakMap(); w.set(k, {b}); return w.has(k) ? w.get(k) : 0; }} wm{i}();"),
				format!("function sy{i}() {{ let s = Symbol('s{i}_{a}'); let o = {{}}; o[s] = {b}; return o[s]; }} sy{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("pr_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_try_switch_label_recursion_wasm() {
		let mut state: u32 = 0x7a3d_91c5;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let c = (next() % 7) + 1;
			let programs = [
				format!("function tcf{i}(x) {{ let r = 0; try {{ if (x > {b}) throw x + {a}; r = x; }} catch (e) {{ r = e - {b}; }} finally {{ r += {c}; }} return r; }} tcf{i}({a});"),
				format!("function sw{i}(k) {{ let r = 0; switch (k % 3) {{ case 0: r = {a}; break; case 1: r += {b}; default: r += {c}; }} return r; }} sw{i}({i});"),
				format!("function lb{i}() {{ let s = 0; outer: for (let x = 0; x < {c} + 2; x++) {{ for (let y = 0; y < 5; y++) {{ if (y === 2) continue; if (x + y > {a} % 5 + 2) break outer; s += x + y + {b}; }} }} return s; }} lb{i}();"),
				format!("function rc{i}(n) {{ if (n <= 0) return {c}; return n + rc{i}(n - 1); }} rc{i}({c});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("tcf_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_bitwise_unary_compare_exponent_optchain_wasm() {
		let mut state: u32 = 0x85eb_ca6b;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 29) + 1;
			let b = (next() % 7) + 1;
			let c = (next() % 5) + 1;
			let programs = [
				format!("function bw{i}(x) {{ return ((x << {c}) | (x >>> {c})) ^ (~x & {a}); }} bw{i}({a} + {b});"),
				format!("function un{i}(x) {{ return (!x ? -x : +x) + (typeof x === 'number' ? {b} : 0); }} un{i}({a});"),
				format!("function cp{i}(x) {{ return (x ** {c}) > {a} && (x !== {b}) && (x <= {a} + {b}); }} cp{i}({b});"),
				format!("function oc{i}(o) {{ return (o?.nested?.val ?? {a}) + (o?.arr?.[{c}] ?? {b}); }} oc{i}({{ nested: {{ val: {b} }} }});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("bw_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_array_string_math_object_keys_wasm() {
		let mut state: u32 = 0x517c_c1b7;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function ar{i}() {{ let xs = [{a}, {b}, {a} + {b}]; return xs.map(x => x * 2).filter(x => x > {b}).reduce((s, x) => s + x, 0); }} ar{i}();"),
				format!("function st{i}() {{ let s = 'ab_{a}_{b}_cd'.toUpperCase().slice(0, 6); return s.indexOf('_') + s.length; }} st{i}();"),
				format!("function mt{i}() {{ return Math.max({a}, {b}) + Math.min({a}, {b}) + Math.floor({a} / 2) + Math.abs(-{b}); }} mt{i}();"),
				format!("function ok{i}() {{ let o = {{ a: {a}, b: {b}, c: {a} + {b} }}; return Object.keys(o).length + Object.values(o).length; }} ok{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("ar_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_closure_recursion_default_rest_computed_wasm() {
		let mut state: u32 = 0x94d0_49bb;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 17) + 1;
			let b = (next() % 11) + 1;
			let programs = [
				format!("function mk{i}(base = {a}) {{ let acc = base; return function step(n) {{ if (n <= 0) return acc; acc += {b}; return step(n - 1); }}; }} mk{i}()(3);"),
				format!("function df{i}(x = {a}, y = x * 2, z = y + {b}) {{ return x + y + z; }} df{i}();"),
				format!("function rs{i}(first, ...rest) {{ let s = first; for (let k = 0; k < rest.length; k++) s += rest[k]; return s; }} rs{i}({a}, {b}, {a} + {b});"),
				format!("function cp{i}() {{ let k = 'p{a}'; let o = {{ [k]: {b}, ['q' + {b}]: {a} }}; return o[k] + o['q' + {b}]; }} cp{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("cr_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_generator_async_class_field_private_method_wasm() {
		let mut state: u32 = 0x6a09_e667;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function* gn{i}(x) {{ yield x + {a}; yield x + {b}; return {a} + {b}; }} gn{i}({a}).next();"),
				format!("async function af{i}(x) {{ let v = await Promise.resolve(x + {a}); return v + {b}; }} af{i}({b});"),
				format!("class Cf{i} {{ x = {a}; y = this.x + {b}; get total() {{ return this.x + this.y; }} }} new Cf{i}().total;"),
				format!("class Pm{i} {{ #v = {a}; #add(d) {{ this.#v += d; return this.#v; }} run() {{ return this.#add({b}); }} }} new Pm{i}().run();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("ga_{i}_{idx}.js");
				let out = compile_js_to_wasm(src, &name)
					.unwrap_or_else(|e| panic!("failed to compile {name}: {e}\n{src}"));
				assert_eq!(
					&out.wasm_binary[0..8],
					&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
					"invalid wasm header for {name}"
				);
				assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
				compiled += 1;
			}
		}
		assert_eq!(compiled, 120);
	}

	#[test]
	fn generated_120_try_finally_switch_label_template_wasm() {
		let mut state: u32 = 0x243f_6a88;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function tf{i}(x) {{ let r = {a}; try {{ if (x) return r + {b}; throw {b}; }} catch (e) {{ r += e; }} finally {{ r += 1; }} return r; }} tf{i}({i} % 2);"),
				format!("function sf{i}(k) {{ let s = 0; switch (k % 3) {{ case 0: s += {a}; case 1: s += {b}; break; default: s += {a} + {b}; }} return s; }} sf{i}({i});"),
				format!("function ll{i}() {{ let n = 0; outer: for (let x = 0; x < 4; x++) {{ for (let y = 0; y < 4; y++) {{ if (y === 1) continue outer; if (x === 2) break outer; n += {a}; }} }} return n + {b}; }} ll{i}();"),
				format!("function tl{i}() {{ let v = {a} + {b}; return `sum=${{v}},diff=${{{a} - {b}}}`.length; }} tl{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("tf_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_regex_destructure_computed_exp_shift_wasm() {
		let mut state: u32 = 0xb7e1_5162;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let c = (next() % 5) + 1;
			let programs = [
				format!("function rx{i}() {{ let re = /[a-z]+_{a}/gi; return re.test('ab_{a}') ? {b} : 0; }} rx{i}();"),
				format!("function dd{i}() {{ let {{ p = {a}, q = {b} }} = {{ p: {b} }}; return p + q; }} dd{i}();"),
				format!("function ck{i}() {{ let k = 'x{a}'; let o = {{ [k]: {b}, ['y' + {b}]: {a} }}; return o[k] + o['y' + {b}]; }} ck{i}();"),
				format!("function es{i}(x) {{ return ((x ** {c}) >>> {c}) | ({a} & {b}); }} es{i}({b});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("rx_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_spread_rest_default_opt_nullish_arrow_wasm() {
		let mut state: u32 = 0x3f84_15b7;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function sa{i}() {{ let base = [{a}, {b}]; let all = [0, ...base, {a}]; return all.length; }} sa{i}();"),
				format!("function so{i}() {{ let base = {{ a: {a} }}; let o = {{ ...base, b: {b} }}; return o.a + o.b; }} so{i}();"),
				format!("function rd{i}(x = {a}, ...rest) {{ return x + rest.length + (rest[0] ?? {b}); }} rd{i}({b}, {a});"),
				format!("const cl{i} = (o) => ((y) => (o?.val ?? y) + {a})({b}); cl{i}({{ val: {a} }});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("sr_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_class_inherit_private_static_async_try_wasm() {
		let mut state: u32 = 0x15a4_e35f;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("class Base{i} {{ constructor(v) {{ this.v = v; }} getV() {{ return this.v + {a}; }} }} class Sub{i} extends Base{i} {{ getV() {{ return super.getV() + {b}; }} }} new Sub{i}({a}).getV();"),
				format!("class Priv{i} {{ #x = {a}; #bump(d) {{ this.#x += d; return this.#x; }} val() {{ return this.#bump({b}); }} }} new Priv{i}().val();"),
				format!("class St{i} {{ static n = {a}; static {{ this.n += {b}; }} }} St{i}.n;"),
				format!("async function at{i}() {{ try {{ let r = await Promise.resolve({a}); return r + {b}; }} catch (e) {{ return {a}; }} finally {{ void 0; }} }} at{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("ci_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave200_kitchen_sink_wasm() {
		let mut state: u32 = 0x2000_0200;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w2t{i}(x) {{ let r = 0; lbl: try {{ if (x) return {a}; throw {b}; }} catch (e) {{ r = e; break lbl; }} finally {{ r += 1; }} return r; }} w2t{i}({i} % 2);"),
				format!("function w2s{i}(k) {{ let v = 0; switch (k % 3) {{ case 0: v += {a}; case 1: v += {b}; break; default: v = {a} + {b}; }} return v; }} w2s{i}({i});"),
				format!("function w2c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w2c{i}({b}, {a});"),
				format!("function w2m{i}() {{ let bi = {a}n + {b}n; let re = /x{a}/i; return `v=${{bi}}:${{re.test('X{a}')}}`.length; }} w2m{i}();"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w200_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave206_destructure_class_opt_switch_try_wasm() {
		let mut state: u32 = 0x2060_0206;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w6d{i}() {{ let {{ x = {a}, ...r }} = {{ y: {b} }}; let [p = {b}, ...t] = [...[{a}, {b}]]; return x + p + t.length; }} w6d{i}();"),
				format!("class W6c{i} {{ #v = {a}; #add(d) {{ return this.#v + d; }} run() {{ return this.#add({b}); }} }} new W6c{i}().run();"),
				format!("function w6o{i}(o) {{ return (o?.a?.b ?? {a}) + (o?.arr?.[0] ?? {b}); }} w6o{i}({{ a: {{ b: {b} }} }});"),
				format!("function w6s{i}(k) {{ let r = 0; try {{ switch (k % 2) {{ case 0: r += {a}; default: r += {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w6s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w206_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave212_async_class_typed_bigint_regex_try_wasm() {
		let mut state: u32 = 0x2120_0212;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("async function w12a{i}(x) {{ return (await Promise.resolve(x)) + {a}; }} function* w12g{i}() {{ try {{ yield {a}; yield* [{b}]; }} finally {{ }} }} w12a{i}({b});"),
				format!("class W12B{i} {{ constructor(v) {{ this._v = v; }} get v() {{ return this._v; }} set v(n) {{ this._v = n; }} }} class W12D{i} extends W12B{i} {{ run() {{ this.v = super.v + {a}; return this.v; }} }} new W12D{i}({b}).run();"),
				format!("function w12t{i}() {{ let buf = new Uint8Array([{a}, {b}]); let bi = {a}n * {b}n; let re = /a{a}/gi; return `s=${{bi}}:${{buf[0]}}:${{re.test('A{a}')}}`.length; }} w12t{i}();"),
				format!("function w12f{i}(n) {{ let s = 0; outer: for (let k = 0; k < n; k++) {{ try {{ if (k === 1) continue; if (k === 2) break outer; if (k === 3) return s; s += {a}; }} catch (e) {{ s += {b}; }} finally {{ s += 1; }} }} return s; }} w12f{i}({a});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w212_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave218_destr_class_async_typed_bigint_try_wasm() {
		let mut state: u32 = 0x2180_0218;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w18d{i}() {{ let k = 'p'; let {{ [k]: x = {a}, ...r }} = {{ q: {b} }}; return x + (r.q ?? 0); }} w18d{i}();"),
				format!("class W18B{i} {{ #v = {a}; #m(d) {{ return this.#v + d; }} get v() {{ return this.#m({b}); }} }} class W18D{i} extends W18B{i} {{ static {{ void 0; }} }} new W18D{i}().v;"),
				format!("async function w18a{i}() {{ let dv = new DataView(new ArrayBuffer(8)); dv.setInt32(0, {a}); let bi = {a}n + {b}n; return (await Promise.resolve(dv.getInt32(0))) + `${{bi}}`.length + (/z{a}/i.test('Z{a}') ? 1 : 0); }} function* w18g{i}() {{ yield* [{a}, {b}]; }} w18a{i}();"),
				format!("function w18t{i}(n) {{ let s = 0; lbl: try {{ if (n % 2 === 0) break lbl; s += {a}; }} catch (e) {{ s = {b}; }} finally {{ s += 1; }} return s; }} w18t{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w218_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave224_closure_class_async_typed_bigint_try_wasm() {
		let mut state: u32 = 0x2240_0224;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w24r{i}(n, d = {a}, ...rest) {{ if (n <= 0) return d + rest.length; return w24r{i}(n - 1, d + {b}); }} w24r{i}(3);"),
				format!("class W24B{i} {{ #x = {a}; get x() {{ return this.#x; }} }} class W24D{i} extends W24B{i} {{ static {{ void 0; }} run() {{ return super.x + {b}; }} }} new W24D{i}().run();"),
				format!("async function w24a{i}() {{ let ta = new Int32Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length + (/q{a}/i.test('Q{a}') ? 1 : 0); }} function* w24g{i}() {{ yield {a}; yield* [{b}]; }} w24a{i}();"),
				format!("function w24t{i}(x) {{ let s = 0; try {{ if (x) throw {a}; s += {b}; }} catch (e) {{ s = e; }} finally {{ s += 1; }} return s; }} w24t{i}({i} % 2);"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w224_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave230_closure_class_async_typed_bigint_try_wasm() {
		let mut state: u32 = 0x2300_0230;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w30r{i}(n, d = {a}, ...rest) {{ if (n <= 0) return d + rest.length; return w30r{i}(n - 1, d + {b}); }} w30r{i}(2);"),
				format!("class W30B{i} {{ #x = {a}; get x() {{ return this.#x; }} }} class W30D{i} extends W30B{i} {{ static {{ void 0; }} run() {{ return super.x + {b}; }} }} new W30D{i}().run();"),
				format!("async function w30a{i}() {{ let dv = new DataView(new ArrayBuffer(8)); dv.setUint32(0, {a}); let bi = {a}n + {b}n; return (await Promise.resolve(dv.getUint32(0))) + `${{bi}}`.length + (/m{a}/i.test('M{a}') ? 1 : 0); }} function* w30g{i}() {{ yield {a}; yield* [{b}]; }} w30a{i}();"),
				format!("function w30t{i}(x) {{ let s = 0; try {{ if (x) throw {a}; s += {b}; }} catch (e) {{ s = e; }} finally {{ s += 1; }} return s; }} w30t{i}({i} % 2);"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w230_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave236_closure_class_async_typed_bigint_try_wasm() {
		let mut state: u32 = 0x2360_0236;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w36r{i}(n, d = {a}, ...rest) {{ if (n <= 0) return d + rest.length; return w36r{i}(n - 1, d + {b}); }} w36r{i}(2);"),
				format!("class W36B{i} {{ #x = {a}; get x() {{ return this.#x; }} }} class W36D{i} extends W36B{i} {{ static {{ void 0; }} run() {{ return super.x + {b}; }} }} new W36D{i}().run();"),
				format!("async function w36a{i}() {{ let ta = new Uint16Array([{a}, {b}]); let bi = {a}n + {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length + (/p{a}/i.test('P{a}') ? 1 : 0); }} function* w36g{i}() {{ yield {a}; yield* [{b}]; }} w36a{i}();"),
				format!("function w36t{i}(x) {{ let s = 0; try {{ if (x) throw {a}; s += {b}; }} catch (e) {{ s = e; }} finally {{ s += 1; }} return s; }} w36t{i}({i} % 2);"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w236_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave242_closure_class_async_typed_bigint_try_wasm() {
		let mut state: u32 = 0x2420_0242;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w42r{i}(n, d = {a}, ...rest) {{ if (n <= 0) return d + rest.length; return w42r{i}(n - 1, d + {b}); }} w42r{i}(2);"),
				format!("class W42B{i} {{ #x = {a}; get x() {{ return this.#x; }} }} class W42D{i} extends W42B{i} {{ static {{ void 0; }} run() {{ return super.x + {b}; }} }} new W42D{i}().run();"),
				format!("async function w42a{i}() {{ let ta = new Uint8Array([{a}, {b}]); let bi = {a}n + {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length + (/k{a}/i.test('K{a}') ? 1 : 0); }} function* w42g{i}() {{ yield {a}; yield* [{b}]; }} w42a{i}();"),
				format!("function w42t{i}(x) {{ let s = 0; try {{ if (x) throw {a}; s += {b}; }} catch (e) {{ s = e; }} finally {{ s += 1; }} return s; }} w42t{i}({i} % 2);"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w242_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave248_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2480_0248;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w48c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w48c{i}({b}, {a});"),
				format!("class W48B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W48D{i} extends W48B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W48D{i}().run();"),
				format!("async function w48a{i}() {{ let ta = new Int16Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length; }} function* w48g{i}() {{ yield {a}; yield* [{b}]; }} w48a{i}();"),
				format!("function w48s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w48s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w248_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave254_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2540_0254;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w54c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w54c{i}({b}, {a});"),
				format!("class W54B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W54D{i} extends W54B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W54D{i}().run();"),
				format!("async function w54a{i}() {{ let ta = new Uint32Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length; }} function* w54g{i}() {{ yield {a}; yield* [{b}]; }} w54a{i}();"),
				format!("function w54s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w54s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w254_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave260_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2600_0260;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w60c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w60c{i}({b}, {a});"),
				format!("class W60B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W60D{i} extends W60B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W60D{i}().run();"),
				format!("async function w60a{i}() {{ let ta = new Float32Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length; }} function* w60g{i}() {{ yield {a}; yield* [{b}]; }} w60a{i}();"),
				format!("function w60s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w60s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w260_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave266_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2660_0266;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w66c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w66c{i}({b}, {a});"),
				format!("class W66B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W66D{i} extends W66B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W66D{i}().run();"),
				format!("async function w66a{i}() {{ let ta = new Float64Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length; }} function* w66g{i}() {{ yield {a}; yield* [{b}]; }} w66a{i}();"),
				format!("function w66s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w66s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w266_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave272_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2720_0272;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w72c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w72c{i}({b}, {a});"),
				format!("class W72B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W72D{i} extends W72B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W72D{i}().run();"),
				format!("async function w72a{i}() {{ let ta = new BigInt64Array([{a}n, {b}n]); let bi = {a}n + {b}n; return (await Promise.resolve(ta.length)) + `${{bi}}`.length; }} function* w72g{i}() {{ yield {a}; yield* [{b}]; }} w72a{i}();"),
				format!("function w72s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w72s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w272_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave278_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2780_0278;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w78c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w78c{i}({b}, {a});"),
				format!("class W78B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W78D{i} extends W78B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W78D{i}().run();"),
				format!("async function w78a{i}() {{ let ta = new Uint16Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[1])) + `${{bi}}`.length; }} function* w78g{i}() {{ yield {a}; yield* [{b}]; }} w78a{i}();"),
				format!("function w78s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w78s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w278_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave284_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2840_0284;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w84c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w84c{i}({b}, {a});"),
				format!("class W84B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W84D{i} extends W84B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W84D{i}().run();"),
				format!("async function w84a{i}() {{ let ta = new Int32Array([{a}, {b}]); let bi = {a}n + {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length; }} function* w84g{i}() {{ yield {a}; yield* [{b}]; }} w84a{i}();"),
				format!("function w84s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w84s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w284_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave290_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2900_0290;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w90c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w90c{i}({b}, {a});"),
				format!("class W90B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W90D{i} extends W90B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W90D{i}().run();"),
				format!("async function w90a{i}() {{ let ta = new Uint32Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[1])) + `${{bi}}`.length; }} function* w90g{i}() {{ yield {a}; yield* [{b}]; }} w90a{i}();"),
				format!("function w90s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w90s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w290_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave296_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x2960_0296;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w96c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w96c{i}({b}, {a});"),
				format!("class W96B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W96D{i} extends W96B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W96D{i}().run();"),
				format!("async function w96a{i}() {{ let ta = new Float32Array([{a}, {b}]); let bi = {a}n + {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length; }} function* w96g{i}() {{ yield {a}; yield* [{b}]; }} w96a{i}();"),
				format!("function w96s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w96s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w296_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave302_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x3020_0302;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w102c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w102c{i}({b}, {a});"),
				format!("class W102B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W102D{i} extends W102B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W102D{i}().run();"),
				format!("async function w102a{i}() {{ let ta = new Int16Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[1])) + `${{bi}}`.length; }} function* w102g{i}() {{ yield {a}; yield* [{b}]; }} w102a{i}();"),
				format!("function w102s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w102s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w302_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave308_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x3080_0308;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w108c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w108c{i}({b}, {a});"),
				format!("class W108B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W108D{i} extends W108B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W108D{i}().run();"),
				format!("async function w108a{i}() {{ let ta = new Uint8Array([{a}, {b}]); let bi = {a}n + {b}n; return (await Promise.resolve(ta[0])) + `${{bi}}`.length; }} function* w108g{i}() {{ yield {a}; yield* [{b}]; }} w108a{i}();"),
				format!("function w108s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w108s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w308_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_120_wave314_closure_class_async_typed_bigint_try_switch_wasm() {
		let mut state: u32 = 0x3140_0314;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		for i in 0..30 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w114c{i}(x = {a}, ...rest) {{ return ((y) => x + y + rest.length)({b}); }} w114c{i}({b}, {a});"),
				format!("class W114B{i} {{ #v = {a}; get v() {{ return this.#v; }} }} class W114D{i} extends W114B{i} {{ static {{ void 0; }} run() {{ return super.v + {b}; }} }} new W114D{i}().run();"),
				format!("async function w114a{i}() {{ let ta = new Int8Array([{a}, {b}]); let bi = {a}n * {b}n; return (await Promise.resolve(ta[1])) + `${{bi}}`.length; }} function* w114g{i}() {{ yield {a}; yield* [{b}]; }} w114a{i}();"),
				format!("function w114s{i}(k) {{ let r = 0; try {{ switch (k % 3) {{ case 0: r += {a}; case 1: r += {b}; break; default: r = {a} + {b}; }} }} catch (e) {{ r = 0; }} finally {{ r += 1; }} return r; }} w114s{i}({i});"),
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w314_{i}_{idx}.js");
				if let Ok(out) = compile_js_to_wasm(src, &name) {
					assert_eq!(
						&out.wasm_binary[0..8],
						&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
						"invalid wasm header for {name}"
					);
					assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
					compiled += 1;
				}
			}
		}
		assert!(compiled >= 90, "expected >= 90/120 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave320_complex_es_regex_template_closure_destructure_err_wasm() {
		let mut state: u32 = 0x3200_0320;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w120d{i}({{ x = {a}, y: [z = {b}] = [] }} = {{}}) {{ return ((k) => `${{x}}:${{z}}:${{k}}`.length)({a}); }} w120d{i}();"),
				format!("function w120r{i}(s) {{ let m = /a+{a}|b+/.test(s); try {{ return m ? {a} : {b}; }} catch (e) {{ return 0; }} finally {{ void 0; }} }} w120r{i}('aa');"),
				format!("function w120f{i}(n) {{ let r = 0; for (let j = 0; j < 2; j++) {{ switch ((n + j) % 3) {{ case 0: r += {a}; break; case 1: r += {b}; break; default: r += 1; }} }} return r; }} w120f{i}({i});"),
				if i % 5 == 0 {
					format!("function w120bad{i}(x = {{ p: [{a}, /* unterminated")
				} else {
					format!("class W120C{i} {{ #v = {a}; run() {{ return this.#v + {b}; }} }} new W120C{i}().run();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w320_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave326_numeric_bigint_unicode_gen_async_rest_err_wasm() {
		let mut state: u32 = 0x3260_0326;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("function w126n{i}() {{ let x = 0x{a:x} + 1_{b}; let bi = {a}n * {b}n; return x + `${{bi}}`.length; }} w126n{i}();"),
				format!("var \\u0075_{i} = (p, ...rest) => p + rest.length + {a}; \\u0075_{i}({b}, {a});"),
				format!("async function w126a{i}() {{ return await Promise.resolve({a} + {b}); }} function* w126g{i}() {{ yield {a}; yield* [{b}]; }} w126a{i}();"),
				if i % 5 == 0 {
					format!("function w126bad{i}(...a, b) {{ return [{a}, /* trunc")
				} else {
					format!("function w126r{i}({{ p = {a}, ...rest }} = {{}}) {{ return p + Object.keys(rest).length; }} w126r{i}({{ p: {b}, q: 1 }});")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w326_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave332_class_private_getter_setter_computed_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3320_0332;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 19) + 1;
			let b = (next() % 13) + 1;
			let programs = [
				format!("class C132_{i} {{ #x = {a}; get x() {{ return this.#x; }} set x(v) {{ this.#x = v; }} }} let c132_{i} = new C132_{i}(); c132_{i}.x = {b}; c132_{i}.x;"),
				format!("function o132_{i}() {{ let k = 'p{a}'; let o = {{ [k]: {b} }}; return `${{o[k]}}`.length; }} o132_{i}();"),
				format!("function r132_{i}(s) {{ return ((v) => /foo{a}|bar/.test(s) ? v + {b} : v)({a}); }} r132_{i}('bar');"),
				if i % 5 == 0 {
					format!("class Bad132_{i} {{ get x() {{ return [{a}, /* trunc")
				} else {
					format!("function g132_{i}(x = {a}) {{ return ((y) => x + y)({b}); }} g132_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w332_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave338_cf_closures_destructure_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3380_0338;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 23) + 1;
			let b = (next() % 17) + 1;
			let programs = [
				format!("function cf138_{i}(n) {{ let s = 0; for (let j = 0; j < n; j++) {{ switch (j % 3) {{ case 0: s += {a}; break; case 1: s += {b}; break; default: s += 1; }} }} return s; }} cf138_{i}(5);"),
				format!("function cl138_{i}() {{ let [x, y] = [{a}, {b}]; let f = (z) => x + y + z; return f({a}); }} cl138_{i}();"),
				format!("function bi138_{i}() {{ let u = \"\\u00e9\\u2603\"; let m = /a{a}|b/.test('b'); return m ? `{b}-${{u}}`.length : ({a}n + {b}n).toString().length; }} bi138_{i}();"),
				if i % 5 == 0 {
					format!("function bad138_{i}() {{ let [x = {a} = `${{{b}` /* trunc")
				} else {
					format!("function ok138_{i}(x = {a}) {{ let {{ k }} = {{ k: x + {b} }}; return k; }} ok138_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w338_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave344_es_closures_classes_private_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3440_0344;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 29) + 1;
			let b = (next() % 19) + 1;
			let programs = [
				format!("class C144_{i} {{ #v = {a}; get v() {{ return this.#v; }} inc(d = {b}) {{ this.#v += d; return this.#v; }} }} new C144_{i}().inc();"),
				format!("function f144_{i}(x = {a}) {{ let g = (y) => x * {b} + y; return g(1); }} f144_{i}();"),
				format!("function u144_{i}() {{ let s = \"\\u00fc\\u2713\"; return /foo{a}|bar/.test('foo{a}') ? `${{s}}-{b}`.length : ({a}n * {b}n).toString().length; }} u144_{i}();"),
				if i % 5 == 0 {
					format!("class Bad144_{i} {{ #x = ({a} + `${{{b}` /* unterminated")
				} else {
					format!("function ok144_{i}() {{ let [p, q] = [{a}, {b}]; return p + q; }} ok144_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w344_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave350_closures_classes_private_getset_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3500_0350;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 31) + 1;
			let b = (next() % 23) + 1;
			let programs = [
				format!("class C150_{i} {{ #v = {a}; get v() {{ return this.#v; }} set v(n) {{ this.#v = n; }} }} let c = new C150_{i}(); c.v = {b}; c.v;"),
				format!("function f150_{i}(x = {a}) {{ let g = (y) => x + y + {b}; return g(2); }} f150_{i}();"),
				format!("function u150_{i}() {{ let s = \"\\u00e9\\u2605\"; return /a{a}|b/.test('a{a}') ? `${{s}}:{b}`.length : ({a}n + {b}n).toString().length; }} u150_{i}();"),
				if i % 5 == 0 {
					format!("class Bad150_{i} {{ set v(x) {{ this.#v = `${{{a}` /* trunc")
				} else {
					format!("function ok150_{i}() {{ let {{ m }} = {{ m: {a} + {b} }}; return m; }} ok150_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w350_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave356_closures_classes_private_getset_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3560_0356;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 37) + 1;
			let b = (next() % 29) + 1;
			let programs = [
				format!("class C156_{i} {{ #n = {a}; get n() {{ return this.#n; }} set n(v) {{ this.#n = v + 1; }} }} let c = new C156_{i}(); c.n = {b}; c.n;"),
				format!("function f156_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} f156_{i}();"),
				format!("function u156_{i}() {{ let s = \"\\u00f1\\u2602\"; return /z{a}|w/.test('w') ? `${{s}}-{b}`.length : ({a}n * {b}n).toString().length; }} u156_{i}();"),
				if i % 5 == 0 {
					format!("class Bad156_{i} {{ get n() {{ return ({a} + `${{{b}` /* trunc")
				} else {
					format!("function ok156_{i}() {{ let [x, y] = [{a}, {b}]; return x * y; }} ok156_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w356_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave362_closures_classes_private_getset_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3620_0362;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 41) + 1;
			let b = (next() % 31) + 1;
			let programs = [
				format!("class C162_{i} {{ #v = {a}; get v() {{ return this.#v; }} set v(x) {{ this.#v = x + {b}; }} }} let c = new C162_{i}(); c.v = {a}; c.v;"),
				format!("function f162_{i}(x = {a}) {{ let g = (y) => x + y * {b}; return g(4); }} f162_{i}();"),
				format!("function u162_{i}() {{ let s = \"\\u00e0\\u2603\"; return /k{a}|m/.test('m') ? `${{s}}:{b}`.length : ({a}n + {b}n).toString().length; }} u162_{i}();"),
				if i % 5 == 0 {
					format!("class Bad162_{i} {{ #v = ({a} + `${{{b}` /* trunc")
				} else {
					format!("function ok162_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; return p + q; }} ok162_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w362_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave368_closures_classes_private_getset_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3680_0368;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 43) + 1;
			let b = (next() % 37) + 1;
			let programs = [
				format!("class C168_{i} {{ #v = {a}; get v() {{ return this.#v; }} set v(n) {{ this.#v = n * {b}; }} }} let c = new C168_{i}(); c.v = {a}; c.v;"),
				format!("function f168_{i}(x = {a}) {{ let g = (y) => x * 2 + y - {b}; return g(5); }} f168_{i}();"),
				format!("function u168_{i}() {{ let s = \"\\u00e8\\u2605\"; return /p{a}|q/.test('q') ? `${{s}}-{b}`.length : ({a}n * {b}n).toString().length; }} u168_{i}();"),
				if i % 5 == 0 {
					format!("class Bad168_{i} {{ get v() {{ return `${{{a}` + ({b} /* trunc")
				} else {
					format!("function ok168_{i}() {{ let [u, v] = [{a}, {b}]; return u + v; }} ok168_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w368_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave374_closures_classes_private_getset_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3740_0374;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 47) + 1;
			let b = (next() % 41) + 1;
			let programs = [
				format!("class C174_{i} {{ #v = {a}; get v() {{ return this.#v; }} set v(n) {{ this.#v = n + {b}; }} }} let c = new C174_{i}(); c.v = {a}; c.v;"),
				format!("function f174_{i}(x = {a}) {{ let g = (y) => x + y * 2 + {b}; return g(1); }} f174_{i}();"),
				format!("function u174_{i}() {{ let s = \"\\u00f9\\u2606\"; return /r{a}|s/.test('s') ? `${{s}}:{b}`.length : ({a}n + {b}n).toString().length; }} u174_{i}();"),
				if i % 5 == 0 {
					format!("class Bad174_{i} {{ set v(n) {{ this.#v = `${{{a}` + ({b} /* trunc")
				} else {
					format!("function ok174_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; return a * b; }} ok174_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w374_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave380_closures_classes_private_getset_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3800_0380;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 53) + 1;
			let b = (next() % 43) + 1;
			let programs = [
				format!("class C180_{i} {{ #v = {a}; get v() {{ return this.#v; }} set v(n) {{ this.#v = n - {b}; }} }} let c = new C180_{i}(); c.v = {a}; c.v;"),
				format!("function f180_{i}(x = {a}) {{ let g = (y) => x * 3 + y - {b}; return g(2); }} f180_{i}();"),
				format!("function u180_{i}() {{ let s = \"\\u00ea\\u2601\"; return /t{a}|u/.test('u') ? `${{s}}-{b}`.length : ({a}n * {b}n).toString().length; }} u180_{i}();"),
				if i % 5 == 0 {
					format!("class Bad180_{i} {{ get v() {{ return `${{{a}` + ({b} /* trunc")
				} else {
					format!("function ok180_{i}() {{ let [x, y] = [{a}, {b}]; return x + y; }} ok180_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w380_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn generated_200_wave386_closures_classes_private_getset_bigint_unicode_regex_tpl_err_wasm() {
		let mut state: u32 = 0x3860_0386;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("class C186_{i} {{ #v = {a}; get v() {{ return this.#v; }} set v(n) {{ this.#v = n + {b}; }} }} let c = new C186_{i}(); c.v = {a}; c.v;"),
				format!("function f186_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} f186_{i}();"),
				format!("function u186_{i}() {{ let s = \"\\u00f6\\u2602\"; return /m{a}|n/.test('n') ? `${{s}}:{b}`.length : ({a}n + {b}n).toString().length; }} u186_{i}();"),
				if i % 5 == 0 {
					format!("class Bad186_{i} {{ set v(n) {{ this.#v = `${{{a}` + ({b} /* trunc")
				} else {
					format!("function ok186_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; return p * q; }} ok186_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w386_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave392_closure_class_priv_getset_bigint_uni_regex_tpl_err_fuzz() {
		let mut state: u32 = 0x3920_0392;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("class C192_{i} {{ #v = {a}; get v() {{ return this.#v; }} set v(n) {{ this.#v = n + {b}; }} }} let c = new C192_{i}(); c.v = {a}; c.v;"),
				format!("function f192_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} f192_{i}();"),
				format!("function u192_{i}() {{ let s = \"\\u00f6\\u2602\"; return /m{a}|n/.test('n') ? `${{s}}:{b}`.length : ({a}n + {b}n).toString().length; }} u192_{i}();"),
				if i % 5 == 0 {
					format!("class Bad192_{i} {{ set v(n) {{ this.#v = `${{{a}` + ({b} /* trunc")
				} else {
					format!("function ok192_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; return p * q; }} ok192_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w392_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave398_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3980_0398;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf198_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf198_{i}({b});"),
				format!("function cl198_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl198_{i}();"),
				format!("function tb198_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb198_{i}();"),
				if i % 5 == 0 {
					format!("function bad198_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds198_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds198_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w398_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave404_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4040_0404;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf204_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf204_{i}({b});"),
				format!("function cl204_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl204_{i}();"),
				format!("function tb204_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb204_{i}();"),
				if i % 5 == 0 {
					format!("function bad204_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds204_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds204_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w404_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave410_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4100_0410;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf210_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf210_{i}({b});"),
				format!("function cl210_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl210_{i}();"),
				format!("function tb210_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb210_{i}();"),
				if i % 5 == 0 {
					format!("function bad210_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds210_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds210_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w410_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave416_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4160_0416;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf216_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf216_{i}({b});"),
				format!("function cl216_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl216_{i}();"),
				format!("function tb216_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb216_{i}();"),
				if i % 5 == 0 {
					format!("function bad216_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds216_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds216_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w416_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave422_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4220_0422;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf222_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf222_{i}({b});"),
				format!("function cl222_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl222_{i}();"),
				format!("function tb222_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb222_{i}();"),
				if i % 5 == 0 {
					format!("function bad222_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds222_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds222_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w422_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave428_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4280_0428;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf228_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf228_{i}({b});"),
				format!("function cl228_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl228_{i}();"),
				format!("function tb228_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb228_{i}();"),
				if i % 5 == 0 {
					format!("function bad228_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds228_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds228_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w428_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave434_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4340_0434;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf234_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf234_{i}({b});"),
				format!("function cl234_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl234_{i}();"),
				format!("function tb234_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb234_{i}();"),
				if i % 5 == 0 {
					format!("function bad234_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds234_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds234_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w434_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave440_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4400_0440;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf240_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf240_{i}({b});"),
				format!("function cl240_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl240_{i}();"),
				format!("function tb240_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb240_{i}();"),
				if i % 5 == 0 {
					format!("function bad240_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds240_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds240_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w440_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave446_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4460_0446;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf246_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf246_{i}({b});"),
				format!("function cl246_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl246_{i}();"),
				format!("function tb246_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb246_{i}();"),
				if i % 5 == 0 {
					format!("function bad246_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds246_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds246_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w446_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave452_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4520_0452;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf252_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf252_{i}({b});"),
				format!("function cl252_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl252_{i}();"),
				format!("function tb252_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb252_{i}();"),
				if i % 5 == 0 {
					format!("function bad252_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds252_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds252_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w452_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave458_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4580_0458;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf258_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf258_{i}({b});"),
				format!("function cl258_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl258_{i}();"),
				format!("function tb258_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb258_{i}();"),
				if i % 5 == 0 {
					format!("function bad258_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds258_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds258_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w458_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave464_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4640_0464;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf264_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf264_{i}({b});"),
				format!("function cl264_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl264_{i}();"),
				format!("function tb264_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb264_{i}();"),
				if i % 5 == 0 {
					format!("function bad264_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds264_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds264_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w464_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave470_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4700_0470;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf270_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf270_{i}({b});"),
				format!("function cl270_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl270_{i}();"),
				format!("function tb270_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb270_{i}();"),
				if i % 5 == 0 {
					format!("function bad270_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds270_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds270_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w470_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave476_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4760_0476;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf276_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf276_{i}({b});"),
				format!("function cl276_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl276_{i}();"),
				format!("function tb276_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb276_{i}();"),
				if i % 5 == 0 {
					format!("function bad276_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds276_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds276_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w476_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave482_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4820_0482;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf282_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf282_{i}({b});"),
				format!("function cl282_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl282_{i}();"),
				format!("function tb282_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb282_{i}();"),
				if i % 5 == 0 {
					format!("function bad282_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds282_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds282_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w482_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave488_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4880_0488;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf288_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf288_{i}({b});"),
				format!("function cl288_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl288_{i}();"),
				format!("function tb288_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb288_{i}();"),
				if i % 5 == 0 {
					format!("function bad288_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds288_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds288_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w488_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave494_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x4940_0494;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf294_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf294_{i}({b});"),
				format!("function cl294_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl294_{i}();"),
				format!("function tb294_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb294_{i}();"),
				if i % 5 == 0 {
					format!("function bad294_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds294_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds294_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w494_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave500_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5000_0500;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf300_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf300_{i}({b});"),
				format!("function cl300_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl300_{i}();"),
				format!("function tb300_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb300_{i}();"),
				if i % 5 == 0 {
					format!("function bad300_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds300_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds300_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w500_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave506_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5060_0506;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf306_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf306_{i}({b});"),
				format!("function cl306_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl306_{i}();"),
				format!("function tb306_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb306_{i}();"),
				if i % 5 == 0 {
					format!("function bad306_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds306_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds306_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w506_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave512_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5120_0512;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf312_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf312_{i}({b});"),
				format!("function cl312_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl312_{i}();"),
				format!("function tb312_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb312_{i}();"),
				if i % 5 == 0 {
					format!("function bad312_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds312_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds312_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w512_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave518_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5180_0518;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf318_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf318_{i}({b});"),
				format!("function cl318_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl318_{i}();"),
				format!("function tb318_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb318_{i}();"),
				if i % 5 == 0 {
					format!("function bad318_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds318_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds318_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w518_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave524_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5240_0524;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf324_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf324_{i}({b});"),
				format!("function cl324_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl324_{i}();"),
				format!("function tb324_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb324_{i}();"),
				if i % 5 == 0 {
					format!("function bad324_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds324_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds324_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w524_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave530_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5300_0530;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf330_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf330_{i}({b});"),
				format!("function cl330_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl330_{i}();"),
				format!("function tb330_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb330_{i}();"),
				if i % 5 == 0 {
					format!("function bad330_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds330_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds330_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w530_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave536_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5360_0536;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf336_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf336_{i}({b});"),
				format!("function cl336_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl336_{i}();"),
				format!("function tb336_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb336_{i}();"),
				if i % 5 == 0 {
					format!("function bad336_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds336_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds336_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w536_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave542_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5420_0542;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf342_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf342_{i}({b});"),
				format!("function cl342_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl342_{i}();"),
				format!("function tb342_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb342_{i}();"),
				if i % 5 == 0 {
					format!("function bad342_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds342_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds342_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w542_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave548_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5480_0548;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf348_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf348_{i}({b});"),
				format!("function cl348_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl348_{i}();"),
				format!("function tb348_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb348_{i}();"),
				if i % 5 == 0 {
					format!("function bad348_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds348_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds348_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w548_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave554_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5540_0554;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf354_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf354_{i}({b});"),
				format!("function cl354_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl354_{i}();"),
				format!("function tb354_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb354_{i}();"),
				if i % 5 == 0 {
					format!("function bad354_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds354_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds354_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w554_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave560_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5600_0560;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf360_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf360_{i}({b});"),
				format!("function cl360_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl360_{i}();"),
				format!("function tb360_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb360_{i}();"),
				if i % 5 == 0 {
					format!("function bad360_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds360_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds360_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w560_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave566_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5660_0566;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf366_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf366_{i}({b});"),
				format!("function cl366_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl366_{i}();"),
				format!("function tb366_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb366_{i}();"),
				if i % 5 == 0 {
					format!("function bad366_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds366_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds366_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w566_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave572_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5720_0572;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf372_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf372_{i}({b});"),
				format!("function cl372_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl372_{i}();"),
				format!("function tb372_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb372_{i}();"),
				if i % 5 == 0 {
					format!("function bad372_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds372_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds372_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w572_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave578_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5780_0578;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf378_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf378_{i}({b});"),
				format!("function cl378_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl378_{i}();"),
				format!("function tb378_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb378_{i}();"),
				if i % 5 == 0 {
					format!("function bad378_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds378_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds378_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w578_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave584_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5840_0584;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf384_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf384_{i}({b});"),
				format!("function cl384_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl384_{i}();"),
				format!("function tb384_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb384_{i}();"),
				if i % 5 == 0 {
					format!("function bad384_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds384_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds384_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w584_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave590_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5900_0590;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf390_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf390_{i}({b});"),
				format!("function cl390_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl390_{i}();"),
				format!("function tb390_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb390_{i}();"),
				if i % 5 == 0 {
					format!("function bad390_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds390_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds390_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w590_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave596_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x5960_0596;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf396_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf396_{i}({b});"),
				format!("function cl396_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl396_{i}();"),
				format!("function tb396_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb396_{i}();"),
				if i % 5 == 0 {
					format!("function bad396_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds396_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds396_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w596_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave602_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6020_0602;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf402_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf402_{i}({b});"),
				format!("function cl402_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl402_{i}();"),
				format!("function tb402_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb402_{i}();"),
				if i % 5 == 0 {
					format!("function bad402_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds402_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds402_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w602_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave608_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6080_0608;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf408_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf408_{i}({b});"),
				format!("function cl408_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl408_{i}();"),
				format!("function tb408_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb408_{i}();"),
				if i % 5 == 0 {
					format!("function bad408_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds408_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds408_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w608_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave614_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6140_0614;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 59) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf414_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf414_{i}({b});"),
				format!("function cl414_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl414_{i}();"),
				format!("function tb414_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb414_{i}();"),
				if i % 5 == 0 {
					format!("function bad414_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds414_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds414_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w614_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave620_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6200_0620;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 61) + 1;
			let b = (next() % 53) + 1;
			let programs = [
				format!("function cf420_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf420_{i}({b});"),
				format!("function cl420_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl420_{i}();"),
				format!("function tb420_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb420_{i}();"),
				if i % 5 == 0 {
					format!("function bad420_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds420_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds420_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w620_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave626_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6260_0626;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 67) + 1;
			let b = (next() % 59) + 1;
			let programs = [
				format!("function cf426_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf426_{i}({b});"),
				format!("function cl426_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl426_{i}();"),
				format!("function tb426_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb426_{i}();"),
				if i % 5 == 0 {
					format!("function bad426_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds426_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds426_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w626_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave632_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6320_0632;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 71) + 1;
			let b = (next() % 61) + 1;
			let programs = [
				format!("function cf432_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf432_{i}({b});"),
				format!("function cl432_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl432_{i}();"),
				format!("function tb432_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb432_{i}();"),
				if i % 5 == 0 {
					format!("function bad432_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds432_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds432_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w632_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave638_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6380_0638;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 73) + 1;
			let b = (next() % 67) + 1;
			let programs = [
				format!("function cf438_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf438_{i}({b});"),
				format!("function cl438_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl438_{i}();"),
				format!("function tb438_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb438_{i}();"),
				if i % 5 == 0 {
					format!("function bad438_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds438_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds438_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w638_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave644_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6440_0644;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 79) + 1;
			let b = (next() % 71) + 1;
			let programs = [
				format!("function cf444_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf444_{i}({b});"),
				format!("function cl444_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl444_{i}();"),
				format!("function tb444_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb444_{i}();"),
				if i % 5 == 0 {
					format!("function bad444_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds444_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds444_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w644_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave650_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6500_0650;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 83) + 1;
			let b = (next() % 73) + 1;
			let programs = [
				format!("function cf450_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf450_{i}({b});"),
				format!("function cl450_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl450_{i}();"),
				format!("function tb450_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb450_{i}();"),
				if i % 5 == 0 {
					format!("function bad450_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds450_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds450_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w650_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave656_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6560_0656;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 89) + 1;
			let b = (next() % 79) + 1;
			let programs = [
				format!("function cf456_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf456_{i}({b});"),
				format!("function cl456_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl456_{i}();"),
				format!("function tb456_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb456_{i}();"),
				if i % 5 == 0 {
					format!("function bad456_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds456_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds456_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w656_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave662_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6620_0662;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 97) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf462_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf462_{i}({b});"),
				format!("function cl462_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl462_{i}();"),
				format!("function tb462_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb462_{i}();"),
				if i % 5 == 0 {
					format!("function bad462_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds462_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds462_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w662_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave668_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6680_0668;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 101) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("function cf468_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf468_{i}({b});"),
				format!("function cl468_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl468_{i}();"),
				format!("function tb468_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb468_{i}();"),
				if i % 5 == 0 {
					format!("function bad468_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds468_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds468_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w668_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave674_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6740_0674;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf474_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf474_{i}({b});"),
				format!("function cl474_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl474_{i}();"),
				format!("function tb474_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb474_{i}();"),
				if i % 5 == 0 {
					format!("function bad474_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds474_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds474_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w674_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave680_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6800_0680;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf680_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf680_{i}({b});"),
				format!("function cl680_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl680_{i}();"),
				format!("function tb680_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb680_{i}();"),
				if i % 5 == 0 {
					format!("function bad680_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds680_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds680_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w680_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave686_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6860_0686;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf686_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf686_{i}({b});"),
				format!("function cl686_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl686_{i}();"),
				format!("function tb686_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb686_{i}();"),
				if i % 5 == 0 {
					format!("function bad686_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds686_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds686_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w686_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave692_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6920_0692;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf692_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf692_{i}({b});"),
				format!("function cl692_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl692_{i}();"),
				format!("function tb692_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb692_{i}();"),
				if i % 5 == 0 {
					format!("function bad692_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds692_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds692_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w692_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave698_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x6980_0698;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf698_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf698_{i}({b});"),
				format!("function cl698_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl698_{i}();"),
				format!("function tb698_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb698_{i}();"),
				if i % 5 == 0 {
					format!("function bad698_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds698_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds698_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w698_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave704_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7040_0704;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf704_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf704_{i}({b});"),
				format!("function cl704_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl704_{i}();"),
				format!("function tb704_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb704_{i}();"),
				if i % 5 == 0 {
					format!("function bad704_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds704_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds704_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w704_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave710_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7100_0710;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf710_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf710_{i}({b});"),
				format!("function cl710_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl710_{i}();"),
				format!("function tb710_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb710_{i}();"),
				if i % 5 == 0 {
					format!("function bad710_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds710_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds710_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w710_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave716_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7160_0716;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf716_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf716_{i}({b});"),
				format!("function cl716_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl716_{i}();"),
				format!("function tb716_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb716_{i}();"),
				if i % 5 == 0 {
					format!("function bad716_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds716_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds716_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w716_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave722_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7220_0722;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf722_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf722_{i}({b});"),
				format!("function cl722_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl722_{i}();"),
				format!("function tb722_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb722_{i}();"),
				if i % 5 == 0 {
					format!("function bad722_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds722_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds722_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w722_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave728_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7280_0728;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf728_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf728_{i}({b});"),
				format!("function cl728_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl728_{i}();"),
				format!("function tb728_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb728_{i}();"),
				if i % 5 == 0 {
					format!("function bad728_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds728_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds728_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w728_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave734_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7340_0734;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf734_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf734_{i}({b});"),
				format!("function cl734_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl734_{i}();"),
				format!("function tb734_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb734_{i}();"),
				if i % 5 == 0 {
					format!("function bad734_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds734_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds734_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w734_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave740_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7400_0740;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf740_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf740_{i}({b});"),
				format!("function cl740_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl740_{i}();"),
				format!("function tb740_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb740_{i}();"),
				if i % 5 == 0 {
					format!("function bad740_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds740_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds740_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w740_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave746_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7460_0746;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf746_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf746_{i}({b});"),
				format!("function cl746_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl746_{i}();"),
				format!("function tb746_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb746_{i}();"),
				if i % 5 == 0 {
					format!("function bad746_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds746_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds746_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w746_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave752_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7520_0752;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf752_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf752_{i}({b});"),
				format!("function cl752_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl752_{i}();"),
				format!("function tb752_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb752_{i}();"),
				if i % 5 == 0 {
					format!("function bad752_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds752_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds752_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w752_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave758_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7580_0758;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf758_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf758_{i}({b});"),
				format!("function cl758_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl758_{i}();"),
				format!("function tb758_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb758_{i}();"),
				if i % 5 == 0 {
					format!("function bad758_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds758_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds758_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w758_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave764_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7640_0764;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf764_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf764_{i}({b});"),
				format!("function cl764_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl764_{i}();"),
				format!("function tb764_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb764_{i}();"),
				if i % 5 == 0 {
					format!("function bad764_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds764_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds764_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w764_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave770_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7700_0770;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf770_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf770_{i}({b});"),
				format!("function cl770_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl770_{i}();"),
				format!("function tb770_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb770_{i}();"),
				if i % 5 == 0 {
					format!("function bad770_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds770_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds770_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w770_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave776_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7760_0776;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf776_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf776_{i}({b});"),
				format!("function cl776_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl776_{i}();"),
				format!("function tb776_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb776_{i}();"),
				if i % 5 == 0 {
					format!("function bad776_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds776_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds776_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w776_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave782_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7820_0782;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf782_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf782_{i}({b});"),
				format!("function cl782_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl782_{i}();"),
				format!("function tb782_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb782_{i}();"),
				if i % 5 == 0 {
					format!("function bad782_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds782_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds782_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w782_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave788_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7880_0788;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf788_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf788_{i}({b});"),
				format!("function cl788_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl788_{i}();"),
				format!("function tb788_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb788_{i}();"),
				if i % 5 == 0 {
					format!("function bad788_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds788_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds788_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w788_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave794_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x7940_0794;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf794_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf794_{i}({b});"),
				format!("function cl794_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl794_{i}();"),
				format!("function tb794_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb794_{i}();"),
				if i % 5 == 0 {
					format!("function bad794_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds794_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds794_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w794_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave800_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8000_0800;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf800_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf800_{i}({b});"),
				format!("function cl800_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl800_{i}();"),
				format!("function tb800_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb800_{i}();"),
				if i % 5 == 0 {
					format!("function bad800_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds800_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds800_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w800_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave806_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8060_0806;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf806_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf806_{i}({b});"),
				format!("function cl806_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl806_{i}();"),
				format!("function tb806_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb806_{i}();"),
				if i % 5 == 0 {
					format!("function bad806_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds806_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds806_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w806_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave812_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8120_0812;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf812_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf812_{i}({b});"),
				format!("function cl812_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl812_{i}();"),
				format!("function tb812_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb812_{i}();"),
				if i % 5 == 0 {
					format!("function bad812_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds812_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds812_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w812_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave818_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8180_0818;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf818_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf818_{i}({b});"),
				format!("function cl818_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl818_{i}();"),
				format!("function tb818_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb818_{i}();"),
				if i % 5 == 0 {
					format!("function bad818_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds818_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds818_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w818_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave824_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8240_0824;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf824_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf824_{i}({b});"),
				format!("function cl824_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl824_{i}();"),
				format!("function tb824_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb824_{i}();"),
				if i % 5 == 0 {
					format!("function bad824_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds824_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds824_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w824_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave830_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8300_0830;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf830_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf830_{i}({b});"),
				format!("function cl830_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl830_{i}();"),
				format!("function tb830_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb830_{i}();"),
				if i % 5 == 0 {
					format!("function bad830_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds830_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds830_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w830_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave836_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8360_0836;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf836_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf836_{i}({b});"),
				format!("function cl836_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl836_{i}();"),
				format!("function tb836_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb836_{i}();"),
				if i % 5 == 0 {
					format!("function bad836_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds836_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds836_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w836_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave842_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8420_0842;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf842_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf842_{i}({b});"),
				format!("function cl842_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl842_{i}();"),
				format!("function tb842_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb842_{i}();"),
				if i % 5 == 0 {
					format!("function bad842_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds842_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds842_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w842_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave848_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8480_0848;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf848_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf848_{i}({b});"),
				format!("function cl848_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl848_{i}();"),
				format!("function tb848_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb848_{i}();"),
				if i % 5 == 0 {
					format!("function bad848_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds848_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds848_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w848_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave854_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8540_0854;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf854_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf854_{i}({b});"),
				format!("function cl854_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl854_{i}();"),
				format!("function tb854_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb854_{i}();"),
				if i % 5 == 0 {
					format!("function bad854_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds854_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds854_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w854_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave860_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8600_0860;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf860_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf860_{i}({b});"),
				format!("function cl860_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl860_{i}();"),
				format!("function tb860_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb860_{i}();"),
				if i % 5 == 0 {
					format!("function bad860_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds860_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds860_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w860_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave866_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8660_0866;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf866_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf866_{i}({b});"),
				format!("function cl866_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl866_{i}();"),
				format!("function tb866_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb866_{i}();"),
				if i % 5 == 0 {
					format!("function bad866_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds866_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds866_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w866_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave872_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8720_0872;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf872_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf872_{i}({b});"),
				format!("function cl872_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl872_{i}();"),
				format!("function tb872_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb872_{i}();"),
				if i % 5 == 0 {
					format!("function bad872_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds872_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds872_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w872_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave878_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8780_0878;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf878_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf878_{i}({b});"),
				format!("function cl878_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl878_{i}();"),
				format!("function tb878_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb878_{i}();"),
				if i % 5 == 0 {
					format!("function bad878_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds878_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds878_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w878_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave884_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8840_0884;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf884_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf884_{i}({b});"),
				format!("function cl884_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl884_{i}();"),
				format!("function tb884_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb884_{i}();"),
				if i % 5 == 0 {
					format!("function bad884_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds884_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds884_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w884_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave890_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8900_0890;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf890_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf890_{i}({b});"),
				format!("function cl890_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl890_{i}();"),
				format!("function tb890_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb890_{i}();"),
				if i % 5 == 0 {
					format!("function bad890_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds890_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds890_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w890_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave896_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x8960_0896;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf896_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf896_{i}({b});"),
				format!("function cl896_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl896_{i}();"),
				format!("function tb896_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb896_{i}();"),
				if i % 5 == 0 {
					format!("function bad896_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds896_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds896_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w896_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave902_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9020_0902;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf902_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf902_{i}({b});"),
				format!("function cl902_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl902_{i}();"),
				format!("function tb902_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb902_{i}();"),
				if i % 5 == 0 {
					format!("function bad902_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds902_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds902_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w902_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave908_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9080_0908;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf908_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf908_{i}({b});"),
				format!("function cl908_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl908_{i}();"),
				format!("function tb908_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb908_{i}();"),
				if i % 5 == 0 {
					format!("function bad908_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds908_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds908_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w908_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave914_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9140_0914;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf914_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf914_{i}({b});"),
				format!("function cl914_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl914_{i}();"),
				format!("function tb914_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb914_{i}();"),
				if i % 5 == 0 {
					format!("function bad914_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds914_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds914_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w914_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave920_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9200_0920;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf920_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf920_{i}({b});"),
				format!("function cl920_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl920_{i}();"),
				format!("function tb920_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb920_{i}();"),
				if i % 5 == 0 {
					format!("function bad920_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds920_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds920_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w920_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave926_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9260_0926;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf926_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf926_{i}({b});"),
				format!("function cl926_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl926_{i}();"),
				format!("function tb926_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb926_{i}();"),
				if i % 5 == 0 {
					format!("function bad926_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds926_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds926_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w926_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave932_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9320_0932;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf932_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf932_{i}({b});"),
				format!("function cl932_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl932_{i}();"),
				format!("function tb932_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb932_{i}();"),
				if i % 5 == 0 {
					format!("function bad932_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds932_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds932_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w932_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave938_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9380_0938;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf938_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf938_{i}({b});"),
				format!("function cl938_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl938_{i}();"),
				format!("function tb938_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb938_{i}();"),
				if i % 5 == 0 {
					format!("function bad938_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds938_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds938_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w938_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave944_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9440_0944;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf944_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf944_{i}({b});"),
				format!("function cl944_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl944_{i}();"),
				format!("function tb944_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb944_{i}();"),
				if i % 5 == 0 {
					format!("function bad944_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds944_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds944_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w944_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave950_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9500_0950;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf950_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf950_{i}({b});"),
				format!("function cl950_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl950_{i}();"),
				format!("function tb950_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb950_{i}();"),
				if i % 5 == 0 {
					format!("function bad950_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds950_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds950_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w950_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave956_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9560_0956;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf956_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf956_{i}({b});"),
				format!("function cl956_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl956_{i}();"),
				format!("function tb956_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb956_{i}();"),
				if i % 5 == 0 {
					format!("function bad956_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds956_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds956_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w956_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave962_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9620_0962;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf962_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf962_{i}({b});"),
				format!("function cl962_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl962_{i}();"),
				format!("function tb962_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb962_{i}();"),
				if i % 5 == 0 {
					format!("function bad962_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds962_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds962_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w962_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave973_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9730_0973;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf973_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf973_{i}({b});"),
				format!("function cl973_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl973_{i}();"),
				format!("function tb973_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb973_{i}();"),
				if i % 5 == 0 {
					format!("function bad973_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds973_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds973_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w973_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave979_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9790_0979;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf979_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf979_{i}({b});"),
				format!("function cl979_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl979_{i}();"),
				format!("function tb979_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb979_{i}();"),
				if i % 5 == 0 {
					format!("function bad979_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds979_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds979_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w979_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave985_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9850_0985;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf985_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf985_{i}({b});"),
				format!("function cl985_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl985_{i}();"),
				format!("function tb985_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb985_{i}();"),
				if i % 5 == 0 {
					format!("function bad985_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds985_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds985_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w985_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave991_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9910_0991;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf991_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf991_{i}({b});"),
				format!("function cl991_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl991_{i}();"),
				format!("function tb991_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb991_{i}();"),
				if i % 5 == 0 {
					format!("function bad991_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds991_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds991_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w991_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave997_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x9970_0997;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf997_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf997_{i}({b});"),
				format!("function cl997_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl997_{i}();"),
				format!("function tb997_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb997_{i}();"),
				if i % 5 == 0 {
					format!("function bad997_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds997_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds997_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w997_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1003_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1003_1003;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1003_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1003_{i}({b});"),
				format!("function cl1003_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1003_{i}();"),
				format!("function tb1003_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1003_{i}();"),
				if i % 5 == 0 {
					format!("function bad1003_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1003_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1003_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1003_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1009_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1009_1009;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1009_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1009_{i}({b});"),
				format!("function cl1009_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1009_{i}();"),
				format!("function tb1009_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1009_{i}();"),
				if i % 5 == 0 {
					format!("function bad1009_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1009_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1009_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1009_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1015_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1015_1015;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1015_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1015_{i}({b});"),
				format!("function cl1015_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1015_{i}();"),
				format!("function tb1015_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1015_{i}();"),
				if i % 5 == 0 {
					format!("function bad1015_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1015_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1015_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1015_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1021_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1021_1021;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1021_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1021_{i}({b});"),
				format!("function cl1021_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1021_{i}();"),
				format!("function tb1021_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1021_{i}();"),
				if i % 5 == 0 {
					format!("function bad1021_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1021_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1021_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1021_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1027_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1027_1027;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1027_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1027_{i}({b});"),
				format!("function cl1027_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1027_{i}();"),
				format!("function tb1027_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1027_{i}();"),
				if i % 5 == 0 {
					format!("function bad1027_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1027_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1027_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1027_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1033_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1033_1033;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1033_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1033_{i}({b});"),
				format!("function cl1033_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1033_{i}();"),
				format!("function tb1033_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1033_{i}();"),
				if i % 5 == 0 {
					format!("function bad1033_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1033_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1033_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1033_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1039_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1039_1039;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1039_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1039_{i}({b});"),
				format!("function cl1039_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1039_{i}();"),
				format!("function tb1039_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1039_{i}();"),
				if i % 5 == 0 {
					format!("function bad1039_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1039_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1039_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1039_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1045_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1045_1045;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1045_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1045_{i}({b});"),
				format!("function cl1045_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1045_{i}();"),
				format!("function tb1045_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1045_{i}();"),
				if i % 5 == 0 {
					format!("function bad1045_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1045_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1045_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1045_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1051_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1051_1051;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1051_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1051_{i}({b});"),
				format!("function cl1051_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1051_{i}();"),
				format!("function tb1051_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1051_{i}();"),
				if i % 5 == 0 {
					format!("function bad1051_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1051_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1051_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1051_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1057_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1057_1057;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1057_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1057_{i}({b});"),
				format!("function cl1057_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1057_{i}();"),
				format!("function tb1057_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1057_{i}();"),
				if i % 5 == 0 {
					format!("function bad1057_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1057_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1057_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1057_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1061_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1061_1061;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1061_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1061_{i}({b});"),
				format!("function cl1061_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1061_{i}();"),
				format!("function tb1061_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1061_{i}();"),
				if i % 5 == 0 {
					format!("function bad1061_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1061_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1061_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1061_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1067_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1067_1067;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1067_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1067_{i}({b});"),
				format!("function cl1067_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1067_{i}();"),
				format!("function tb1067_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1067_{i}();"),
				if i % 5 == 0 {
					format!("function bad1067_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1067_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1067_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1067_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1073_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1073_1073;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1073_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1073_{i}({b});"),
				format!("function cl1073_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1073_{i}();"),
				format!("function tb1073_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1073_{i}();"),
				if i % 5 == 0 {
					format!("function bad1073_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1073_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1073_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1073_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1079_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1079_1079;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1079_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1079_{i}({b});"),
				format!("function cl1079_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1079_{i}();"),
				format!("function tb1079_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1079_{i}();"),
				if i % 5 == 0 {
					format!("function bad1079_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1079_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1079_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1079_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1085_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1085_1085;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1085_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1085_{i}({b});"),
				format!("function cl1085_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1085_{i}();"),
				format!("function tb1085_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1085_{i}();"),
				if i % 5 == 0 {
					format!("function bad1085_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1085_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1085_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1085_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1091_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1091_1091;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1091_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1091_{i}({b});"),
				format!("function cl1091_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1091_{i}();"),
				format!("function tb1091_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1091_{i}();"),
				if i % 5 == 0 {
					format!("function bad1091_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1091_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1091_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1091_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1097_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1097_1097;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1097_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1097_{i}({b});"),
				format!("function cl1097_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1097_{i}();"),
				format!("function tb1097_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1097_{i}();"),
				if i % 5 == 0 {
					format!("function bad1097_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1097_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1097_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1097_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1103_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1103_1103;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1103_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1103_{i}({b});"),
				format!("function cl1103_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1103_{i}();"),
				format!("function tb1103_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1103_{i}();"),
				if i % 5 == 0 {
					format!("function bad1103_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1103_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1103_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1103_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1109_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1109_1109;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1109_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1109_{i}({b});"),
				format!("function cl1109_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1109_{i}();"),
				format!("function tb1109_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1109_{i}();"),
				if i % 5 == 0 {
					format!("function bad1109_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1109_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1109_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1109_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1115_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1115_1115;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1115_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1115_{i}({b});"),
				format!("function cl1115_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1115_{i}();"),
				format!("function tb1115_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1115_{i}();"),
				if i % 5 == 0 {
					format!("function bad1115_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1115_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1115_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1115_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1121_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1121_1121;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1121_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1121_{i}({b});"),
				format!("function cl1121_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1121_{i}();"),
				format!("function tb1121_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1121_{i}();"),
				if i % 5 == 0 {
					format!("function bad1121_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1121_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1121_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1121_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1127_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1127_1127;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1127_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1127_{i}({b});"),
				format!("function cl1127_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1127_{i}();"),
				format!("function tb1127_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1127_{i}();"),
				if i % 5 == 0 {
					format!("function bad1127_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1127_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1127_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1127_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1133_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1133_1133;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1133_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1133_{i}({b});"),
				format!("function cl1133_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1133_{i}();"),
				format!("function tb1133_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1133_{i}();"),
				if i % 5 == 0 {
					format!("function bad1133_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1133_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1133_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1133_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1139_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1139_1139;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1139_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1139_{i}({b});"),
				format!("function cl1139_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1139_{i}();"),
				format!("function tb1139_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1139_{i}();"),
				if i % 5 == 0 {
					format!("function bad1139_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1139_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1139_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1139_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1145_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1145_1145;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1145_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1145_{i}({b});"),
				format!("function cl1145_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1145_{i}();"),
				format!("function tb1145_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1145_{i}();"),
				if i % 5 == 0 {
					format!("function bad1145_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1145_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1145_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1145_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1152_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1152_1152;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1152_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1152_{i}({b});"),
				format!("function cl1152_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1152_{i}();"),
				format!("function tb1152_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1152_{i}();"),
				if i % 5 == 0 {
					format!("function bad1152_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1152_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1152_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1152_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1157_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1157_1157;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1157_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1157_{i}({b});"),
				format!("function cl1157_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1157_{i}();"),
				format!("function tb1157_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1157_{i}();"),
				if i % 5 == 0 {
					format!("function bad1157_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1157_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1157_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1157_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1169_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1169_1169;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1169_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1169_{i}({b});"),
				format!("function cl1169_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1169_{i}();"),
				format!("function tb1169_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1169_{i}();"),
				if i % 5 == 0 {
					format!("function bad1169_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1169_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1169_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1169_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1175_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1175_1175;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1175_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1175_{i}({b});"),
				format!("function cl1175_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1175_{i}();"),
				format!("function tb1175_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1175_{i}();"),
				if i % 5 == 0 {
					format!("function bad1175_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1175_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1175_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1175_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1181_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1181_1181;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1181_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1181_{i}({b});"),
				format!("function cl1181_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1181_{i}();"),
				format!("function tb1181_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1181_{i}();"),
				if i % 5 == 0 {
					format!("function bad1181_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1181_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1181_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1181_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1187_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1187_1187;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1187_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1187_{i}({b});"),
				format!("function cl1187_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1187_{i}();"),
				format!("function tb1187_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1187_{i}();"),
				if i % 5 == 0 {
					format!("function bad1187_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1187_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1187_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1187_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1194_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1194_1194;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1194_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1194_{i}({b});"),
				format!("function cl1194_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1194_{i}();"),
				format!("function tb1194_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1194_{i}();"),
				if i % 5 == 0 {
					format!("function bad1194_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1194_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1194_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1194_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1200_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1200_1200;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1200_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1200_{i}({b});"),
				format!("function cl1200_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1200_{i}();"),
				format!("function tb1200_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1200_{i}();"),
				if i % 5 == 0 {
					format!("function bad1200_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1200_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1200_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1200_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1206_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1206_1206;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1206_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1206_{i}({b});"),
				format!("function cl1206_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1206_{i}();"),
				format!("function tb1206_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1206_{i}();"),
				if i % 5 == 0 {
					format!("function bad1206_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1206_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1206_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1206_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1212_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1212_1212;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1212_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1212_{i}({b});"),
				format!("function cl1212_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1212_{i}();"),
				format!("function tb1212_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1212_{i}();"),
				if i % 5 == 0 {
					format!("function bad1212_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1212_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1212_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1212_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1218_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1218_1218;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1218_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1218_{i}({b});"),
				format!("function cl1218_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1218_{i}();"),
				format!("function tb1218_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1218_{i}();"),
				if i % 5 == 0 {
					format!("function bad1218_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1218_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1218_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1218_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1224_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1224_1224;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1224_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1224_{i}({b});"),
				format!("function cl1224_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1224_{i}();"),
				format!("function tb1224_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1224_{i}();"),
				if i % 5 == 0 {
					format!("function bad1224_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1224_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1224_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1224_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1230_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1230_1230;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1230_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1230_{i}({b});"),
				format!("function cl1230_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1230_{i}();"),
				format!("function tb1230_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1230_{i}();"),
				if i % 5 == 0 {
					format!("function bad1230_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1230_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1230_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1230_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1236_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1236_1236;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1236_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1236_{i}({b});"),
				format!("function cl1236_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1236_{i}();"),
				format!("function tb1236_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1236_{i}();"),
				if i % 5 == 0 {
					format!("function bad1236_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1236_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1236_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1236_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1242_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1242_1242;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1242_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1242_{i}({b});"),
				format!("function cl1242_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1242_{i}();"),
				format!("function tb1242_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1242_{i}();"),
				if i % 5 == 0 {
					format!("function bad1242_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1242_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1242_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1242_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1248_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1248_1248;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1248_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1248_{i}({b});"),
				format!("function cl1248_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1248_{i}();"),
				format!("function tb1248_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1248_{i}();"),
				if i % 5 == 0 {
					format!("function bad1248_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1248_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1248_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1248_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1253_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1253_1253;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1253_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1253_{i}({b});"),
				format!("function cl1253_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1253_{i}();"),
				format!("function tb1253_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1253_{i}();"),
				if i % 5 == 0 {
					format!("function bad1253_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1253_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1253_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1253_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1258_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1258_1258;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1258_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1258_{i}({b});"),
				format!("function cl1258_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1258_{i}();"),
				format!("function tb1258_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1258_{i}();"),
				if i % 5 == 0 {
					format!("function bad1258_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1258_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1258_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1258_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1263_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1263_1263;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1263_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1263_{i}({b});"),
				format!("function cl1263_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1263_{i}();"),
				format!("function tb1263_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1263_{i}();"),
				if i % 5 == 0 {
					format!("function bad1263_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1263_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1263_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1263_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1268_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1268_1268;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1268_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1268_{i}({b});"),
				format!("function cl1268_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1268_{i}();"),
				format!("function tb1268_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1268_{i}();"),
				if i % 5 == 0 {
					format!("function bad1268_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1268_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1268_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1268_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1273_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1273_1273;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1273_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1273_{i}({b});"),
				format!("function cl1273_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1273_{i}();"),
				format!("function tb1273_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1273_{i}();"),
				if i % 5 == 0 {
					format!("function bad1273_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1273_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1273_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1273_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1278_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1278_1278;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1278_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1278_{i}({b});"),
				format!("function cl1278_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1278_{i}();"),
				format!("function tb1278_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1278_{i}();"),
				if i % 5 == 0 {
					format!("function bad1278_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1278_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1278_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1278_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1283_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1283_1283;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1283_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1283_{i}({b});"),
				format!("function cl1283_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1283_{i}();"),
				format!("function tb1283_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1283_{i}();"),
				if i % 5 == 0 {
					format!("function bad1283_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1283_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1283_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1283_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1288_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1288_1288;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1288_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1288_{i}({b});"),
				format!("function cl1288_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1288_{i}();"),
				format!("function tb1288_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1288_{i}();"),
				if i % 5 == 0 {
					format!("function bad1288_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1288_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1288_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1288_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1295_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1295_1295;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1295_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1295_{i}({b});"),
				format!("function cl1295_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1295_{i}();"),
				format!("function tb1295_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1295_{i}();"),
				if i % 5 == 0 {
					format!("function bad1295_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1295_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1295_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1295_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1301_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1301_1301;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1301_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1301_{i}({b});"),
				format!("function cl1301_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1301_{i}();"),
				format!("function tb1301_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1301_{i}();"),
				if i % 5 == 0 {
					format!("function bad1301_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1301_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1301_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1301_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1307_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1307_1307;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 103) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1307_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 2 === 0) s += k; else continue; }} return s + {a}; }} cf1307_{i}({b});"),
				format!("function cl1307_{i}(x = {a}) {{ let g = (y) => x * 2 + y + {b}; return g(3); }} cl1307_{i}();"),
				format!("function tb1307_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 50) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1307_{i}();"),
				if i % 5 == 0 {
					format!("function bad1307_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1307_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 1, q + 2]; return r * t; }} ds1307_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1307_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1313_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1313_1313;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 109) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("function cf1313_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 3 === 0) s += k; else continue; }} return s + {a}; }} cf1313_{i}({b});"),
				format!("function cl1313_{i}(x = {a}) {{ let g = (y) => x * 3 + y + {b}; return g(4); }} cl1313_{i}();"),
				format!("function tb1313_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 45) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1313_{i}();"),
				if i % 5 == 0 {
					format!("function bad1313_{i}() {{ let {{ u = {a} = {{ u: {b} /* trunc")
				} else {
					format!("function ds1313_{i}() {{ let {{ u, v }} = {{ u: {a}, v: {b} }}; let [w, z] = [u + 2, v + 3]; return w * z; }} ds1313_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1313_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1319_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1319_1319;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 113) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1319_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 4 === 0) s += k; else continue; }} return s + {a}; }} cf1319_{i}({b});"),
				format!("function cl1319_{i}(x = {a}) {{ let g = (y) => x * 4 + y + {b}; return g(5); }} cl1319_{i}();"),
				format!("function tb1319_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 40) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1319_{i}();"),
				if i % 5 == 0 {
					format!("function bad1319_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds1319_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [r, s] = [m + 3, n + 4]; return r * s; }} ds1319_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1319_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1325_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1325_1325;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 127) + 1;
			let b = (next() % 79) + 1;
			let programs = [
				format!("function cf1325_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 5 === 0) s += k; else continue; }} return s + {a}; }} cf1325_{i}({b});"),
				format!("function cl1325_{i}(x = {a}) {{ let g = (y) => x * 5 + y + {b}; return g(6); }} cl1325_{i}();"),
				format!("function tb1325_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 35) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1325_{i}();"),
				if i % 5 == 0 {
					format!("function bad1325_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds1325_{i}() {{ let {{ h, j }} = {{ h: {a}, j: {b} }}; let [r, t] = [h + 4, j + 5]; return r * t; }} ds1325_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1325_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1331_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1331_1331;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 131) + 1;
			let b = (next() % 73) + 1;
			let programs = [
				format!("function cf1331_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 6 === 0) s += k; else continue; }} return s + {a}; }} cf1331_{i}({b});"),
				format!("function cl1331_{i}(x = {a}) {{ let g = (y) => x * 6 + y + {b}; return g(7); }} cl1331_{i}();"),
				format!("function tb1331_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 30) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1331_{i}();"),
				if i % 5 == 0 {
					format!("function bad1331_{i}() {{ let {{ k = {a} = {{ k: {b} /* trunc")
				} else {
					format!("function ds1331_{i}() {{ let {{ k, l }} = {{ k: {a}, l: {b} }}; let [r, t] = [k + 5, l + 6]; return r * t; }} ds1331_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1331_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1337_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1337_1337;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 137) + 1;
			let b = (next() % 71) + 1;
			let programs = [
				format!("function cf1337_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 7 === 0) s += k; else continue; }} return s + {a}; }} cf1337_{i}({b});"),
				format!("function cl1337_{i}(x = {a}) {{ let g = (y) => x * 7 + y + {b}; return g(8); }} cl1337_{i}();"),
				format!("function tb1337_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 25) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1337_{i}();"),
				if i % 5 == 0 {
					format!("function bad1337_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1337_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 6, q + 7]; return r * t; }} ds1337_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1337_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1343_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1343_1343;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 139) + 1;
			let b = (next() % 67) + 1;
			let programs = [
				format!("function cf1343_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 8 === 0) s += k; else continue; }} return s + {a}; }} cf1343_{i}({b});"),
				format!("function cl1343_{i}(x = {a}) {{ let g = (y) => x * 8 + y + {b}; return g(9); }} cl1343_{i}();"),
				format!("function tb1343_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 20) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1343_{i}();"),
				if i % 5 == 0 {
					format!("function bad1343_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds1343_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [u, v] = [r + 7, s + 8]; return u * v; }} ds1343_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1343_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1349_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1349_1349;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 149) + 1;
			let b = (next() % 61) + 1;
			let programs = [
				format!("function cf1349_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 9 === 0) s += k; else continue; }} return s + {a}; }} cf1349_{i}({b});"),
				format!("function cl1349_{i}(x = {a}) {{ let g = (y) => x * 9 + y + {b}; return g(10); }} cl1349_{i}();"),
				format!("function tb1349_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 18) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1349_{i}();"),
				if i % 5 == 0 {
					format!("function bad1349_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds1349_{i}() {{ let {{ w, z }} = {{ w: {a}, z: {b} }}; let [p, q] = [w + 8, z + 9]; return p * q; }} ds1349_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1349_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1355_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1355_1355;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 151) + 1;
			let b = (next() % 59) + 1;
			let programs = [
				format!("function cf1355_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 10 === 0) s += k; else continue; }} return s + {a}; }} cf1355_{i}({b});"),
				format!("function cl1355_{i}(x = {a}) {{ let g = (y) => x * 10 + y + {b}; return g(11); }} cl1355_{i}();"),
				format!("function tb1355_{i}() {{ let u = new Uint8ClampedArray([{a}, {b}]); try {{ if ({a} > 16) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1355_{i}();"),
				if i % 5 == 0 {
					format!("function bad1355_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds1355_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [p, q] = [a + 9, b + 10]; return p * q; }} ds1355_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1355_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1361_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1361_1361;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 157) + 1;
			let b = (next() % 53) + 1;
			let programs = [
				format!("function cf1361_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 11 === 0) s += k; else continue; }} return s + {a}; }} cf1361_{i}({b});"),
				format!("function cl1361_{i}(x = {a}) {{ let g = (y) => x * 11 + y + {b}; return g(12); }} cl1361_{i}();"),
				format!("function tb1361_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 15) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1361_{i}();"),
				if i % 5 == 0 {
					format!("function bad1361_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds1361_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [p, q] = [c + 10, d + 11]; return p * q; }} ds1361_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1361_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1367_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1367_1367;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 163) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf1367_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 12 === 0) s += k; else continue; }} return s + {a}; }} cf1367_{i}({b});"),
				format!("function cl1367_{i}(x = {a}) {{ let g = (y) => x * 12 + y + {b}; return g(13); }} cl1367_{i}();"),
				format!("function tb1367_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 14) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1367_{i}();"),
				if i % 5 == 0 {
					format!("function bad1367_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds1367_{i}() {{ let {{ e, f }} = {{ e: {a}, f: {b} }}; let [p, q] = [e + 11, f + 12]; return p * q; }} ds1367_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1367_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1373_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1373_1373;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 167) + 1;
			let b = (next() % 43) + 1;
			let programs = [
				format!("function cf1373_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 13 === 0) s += k; else continue; }} return s + {a}; }} cf1373_{i}({b});"),
				format!("function cl1373_{i}(x = {a}) {{ let g = (y) => x * 13 + y + {b}; return g(14); }} cl1373_{i}();"),
				format!("function tb1373_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 13) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1373_{i}();"),
				if i % 5 == 0 {
					format!("function bad1373_{i}() {{ let {{ g = {a} = {{ g: {b} /* trunc")
				} else {
					format!("function ds1373_{i}() {{ let {{ g, h }} = {{ g: {a}, h: {b} }}; let [p, q] = [g + 12, h + 13]; return p * q; }} ds1373_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1373_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1379_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1379_1379;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 173) + 1;
			let b = (next() % 41) + 1;
			let programs = [
				format!("function cf1379_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 14 === 0) s += k; else continue; }} return s + {a}; }} cf1379_{i}({b});"),
				format!("function cl1379_{i}(x = {a}) {{ let g = (y) => x * 14 + y + {b}; return g(15); }} cl1379_{i}();"),
				format!("function tb1379_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 12) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1379_{i}();"),
				if i % 5 == 0 {
					format!("function bad1379_{i}() {{ let {{ j = {a} = {{ j: {b} /* trunc")
				} else {
					format!("function ds1379_{i}() {{ let {{ j, k }} = {{ j: {a}, k: {b} }}; let [p, q] = [j + 13, k + 14]; return p * q; }} ds1379_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1379_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1385_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1385_1385;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 179) + 1;
			let b = (next() % 37) + 1;
			let programs = [
				format!("function cf1385_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 15 === 0) s += k; else continue; }} return s + {a}; }} cf1385_{i}({b});"),
				format!("function cl1385_{i}(x = {a}) {{ let g = (y) => x * 15 + y + {b}; return g(16); }} cl1385_{i}();"),
				format!("function tb1385_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 11) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1385_{i}();"),
				if i % 5 == 0 {
					format!("function bad1385_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds1385_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [p, q] = [m + 14, n + 15]; return p * q; }} ds1385_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1385_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1391_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1391_1391;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 181) + 1;
			let b = (next() % 31) + 1;
			let programs = [
				format!("function cf1391_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 16 === 0) s += k; else continue; }} return s + {a}; }} cf1391_{i}({b});"),
				format!("function cl1391_{i}(x = {a}) {{ let g = (y) => x * 16 + y + {b}; return g(17); }} cl1391_{i}();"),
				format!("function tb1391_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 10) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1391_{i}();"),
				if i % 5 == 0 {
					format!("function bad1391_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1391_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 15, q + 16]; return r * t; }} ds1391_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1391_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1397_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1397_1397;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 187) + 1;
			let b = (next() % 37) + 1;
			let programs = [
				format!("function cf1397_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 17 === 0) s += k; else continue; }} return s + {a}; }} cf1397_{i}({b});"),
				format!("function cl1397_{i}(x = {a}) {{ let g = (y) => x * 17 + y + {b}; return g(18); }} cl1397_{i}();"),
				format!("function tb1397_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 11) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1397_{i}();"),
				if i % 5 == 0 {
					format!("function bad1397_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1397_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 16, q + 17]; return r * t; }} ds1397_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1397_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1403_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1403_1403;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 193) + 1;
			let b = (next() % 41) + 1;
			let programs = [
				format!("function cf1403_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 18 === 0) s += k; else continue; }} return s + {a}; }} cf1403_{i}({b});"),
				format!("function cl1403_{i}(x = {a}) {{ let g = (y) => x * 18 + y + {b}; return g(19); }} cl1403_{i}();"),
				format!("function tb1403_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 12) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1403_{i}();"),
				if i % 5 == 0 {
					format!("function bad1403_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1403_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 17, q + 18]; return r * t; }} ds1403_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1403_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1409_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1409_1409;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 199) + 1;
			let b = (next() % 43) + 1;
			let programs = [
				format!("function cf1409_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 19 === 0) s += k; else continue; }} return s + {a}; }} cf1409_{i}({b});"),
				format!("function cl1409_{i}(x = {a}) {{ let g = (y) => x * 19 + y + {b}; return g(20); }} cl1409_{i}();"),
				format!("function tb1409_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 13) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1409_{i}();"),
				if i % 5 == 0 {
					format!("function bad1409_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1409_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 18, q + 19]; return r * t; }} ds1409_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1409_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1415_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1415_1415;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 211) + 1;
			let b = (next() % 47) + 1;
			let programs = [
				format!("function cf1415_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 20 === 0) s += k; else continue; }} return s + {a}; }} cf1415_{i}({b});"),
				format!("function cl1415_{i}(x = {a}) {{ let g = (y) => x * 20 + y + {b}; return g(21); }} cl1415_{i}();"),
				format!("function tb1415_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 14) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1415_{i}();"),
				if i % 5 == 0 {
					format!("function bad1415_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1415_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 19, q + 20]; return r * t; }} ds1415_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1415_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1421_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1421_1421;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 223) + 1;
			let b = (next() % 53) + 1;
			let programs = [
				format!("function cf1421_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 21 === 0) s += k; else continue; }} return s + {a}; }} cf1421_{i}({b});"),
				format!("function cl1421_{i}(x = {a}) {{ let g = (y) => x * 21 + y + {b}; return g(22); }} cl1421_{i}();"),
				format!("function tb1421_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 15) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1421_{i}();"),
				if i % 5 == 0 {
					format!("function bad1421_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1421_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 20, q + 21]; return r * t; }} ds1421_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1421_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1427_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1427_1427;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 227) + 1;
			let b = (next() % 59) + 1;
			let programs = [
				format!("function cf1427_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 22 === 0) s += k; else continue; }} return s + {a}; }} cf1427_{i}({b});"),
				format!("function cl1427_{i}(x = {a}) {{ let g = (y) => x * 22 + y + {b}; return g(23); }} cl1427_{i}();"),
				format!("function tb1427_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 16) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1427_{i}();"),
				if i % 5 == 0 {
					format!("function bad1427_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1427_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 21, q + 22]; return r * t; }} ds1427_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1427_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1433_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1433_1433;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 229) + 1;
			let b = (next() % 61) + 1;
			let programs = [
				format!("function cf1433_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 23 === 0) s += k; else continue; }} return s + {a}; }} cf1433_{i}({b});"),
				format!("function cl1433_{i}(x = {a}) {{ let g = (y) => x * 23 + y + {b}; return g(24); }} cl1433_{i}();"),
				format!("function tb1433_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 17) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1433_{i}();"),
				if i % 5 == 0 {
					format!("function bad1433_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1433_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 22, q + 23]; return r * t; }} ds1433_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1433_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1439_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1439_1439;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 233) + 1;
			let b = (next() % 67) + 1;
			let programs = [
				format!("function cf1439_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 24 === 0) s += k; else continue; }} return s + {a}; }} cf1439_{i}({b});"),
				format!("function cl1439_{i}(x = {a}) {{ let g = (y) => x * 24 + y + {b}; return g(25); }} cl1439_{i}();"),
				format!("function tb1439_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 18) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1439_{i}();"),
				if i % 5 == 0 {
					format!("function bad1439_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1439_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 23, q + 24]; return r * t; }} ds1439_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1439_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1445_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1445_1445;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 239) + 1;
			let b = (next() % 71) + 1;
			let programs = [
				format!("function cf1445_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 25 === 0) s += k; else continue; }} return s + {a}; }} cf1445_{i}({b});"),
				format!("function cl1445_{i}(x = {a}) {{ let g = (y) => x * 25 + y + {b}; return g(26); }} cl1445_{i}();"),
				format!("function tb1445_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 19) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1445_{i}();"),
				if i % 5 == 0 {
					format!("function bad1445_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1445_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 24, q + 25]; return r * t; }} ds1445_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1445_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1451_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1451_1451;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 241) + 1;
			let b = (next() % 73) + 1;
			let programs = [
				format!("function cf1451_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 26 === 0) s += k; else continue; }} return s + {a}; }} cf1451_{i}({b});"),
				format!("function cl1451_{i}(x = {a}) {{ let g = (y) => x * 26 + y + {b}; return g(27); }} cl1451_{i}();"),
				format!("function tb1451_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 20) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1451_{i}();"),
				if i % 5 == 0 {
					format!("function bad1451_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1451_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 25, q + 26]; return r * t; }} ds1451_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1451_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1457_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1457_1457;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 251) + 1;
			let b = (next() % 79) + 1;
			let programs = [
				format!("function cf1457_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 27 === 0) s += k; else continue; }} return s + {a}; }} cf1457_{i}({b});"),
				format!("function cl1457_{i}(x = {a}) {{ let g = (y) => x * 27 + y + {b}; return g(28); }} cl1457_{i}();"),
				format!("function tb1457_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 21) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1457_{i}();"),
				if i % 5 == 0 {
					format!("function bad1457_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1457_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 26, q + 27]; return r * t; }} ds1457_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1457_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1463_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1463_1463;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1463_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 28 === 0) s += k; else continue; }} return s + {a}; }} cf1463_{i}({b});"),
				format!("function cl1463_{i}(x = {a}) {{ let g = (y) => x * 28 + y + {b}; return g(29); }} cl1463_{i}();"),
				format!("function tb1463_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 22) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1463_{i}();"),
				if i % 5 == 0 {
					format!("function bad1463_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1463_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 27, q + 28]; return r * t; }} ds1463_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1463_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1469_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1469_1469;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1469_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 29 === 0) s += k; else continue; }} return s + {a}; }} cf1469_{i}({b});"),
				format!("function cl1469_{i}(x = {a}) {{ let g = (y) => x * 29 + y + {b}; return g(30); }} cl1469_{i}();"),
				format!("function tb1469_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 23) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1469_{i}();"),
				if i % 5 == 0 {
					format!("function bad1469_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1469_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 28, q + 29]; return r * t; }} ds1469_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1469_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1475_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1475_1475;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1475_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 30 === 0) s += k; else continue; }} return s + {a}; }} cf1475_{i}({b});"),
				format!("function cl1475_{i}(x = {a}) {{ let g = (y) => x * 30 + y + {b}; return g(31); }} cl1475_{i}();"),
				format!("function tb1475_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 24) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1475_{i}();"),
				if i % 5 == 0 {
					format!("function bad1475_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1475_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 29, q + 30]; return r * t; }} ds1475_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1475_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1481_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1481_1481;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1481_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 31 === 0) s += k; else continue; }} return s + {a}; }} cf1481_{i}({b});"),
				format!("function cl1481_{i}(x = {a}) {{ let g = (y) => x * 31 + y + {b}; return g(32); }} cl1481_{i}();"),
				format!("function tb1481_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 25) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1481_{i}();"),
				if i % 5 == 0 {
					format!("function bad1481_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1481_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 30, q + 31]; return r * t; }} ds1481_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1481_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1487_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1487_1487;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1487_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 32 === 0) s += k; else continue; }} return s + {a}; }} cf1487_{i}({b});"),
				format!("function cl1487_{i}(x = {a}) {{ let g = (y) => x * 32 + y + {b}; return g(33); }} cl1487_{i}();"),
				format!("function tb1487_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 26) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1487_{i}();"),
				if i % 5 == 0 {
					format!("function bad1487_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1487_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 31, q + 32]; return r * t; }} ds1487_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1487_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1494_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1494_1494;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1494_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 33 === 0) s += k; else continue; }} return s + {a}; }} cf1494_{i}({b});"),
				format!("function cl1494_{i}(x = {a}) {{ let g = (y) => x * 33 + y + {b}; return g(34); }} cl1494_{i}();"),
				format!("function tb1494_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 27) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1494_{i}();"),
				if i % 5 == 0 {
					format!("function bad1494_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1494_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 32, q + 33]; return r * t; }} ds1494_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1494_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1500_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1500_1500;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1500_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 34 === 0) s += k; else continue; }} return s + {a}; }} cf1500_{i}({b});"),
				format!("function cl1500_{i}(x = {a}) {{ let g = (y) => x * 34 + y + {b}; return g(35); }} cl1500_{i}();"),
				format!("function tb1500_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 28) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1500_{i}();"),
				if i % 5 == 0 {
					format!("function bad1500_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1500_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 33, q + 34]; return r * t; }} ds1500_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1500_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1506_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1506_1506;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1506_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 35 === 0) s += k; else continue; }} return s + {a}; }} cf1506_{i}({b});"),
				format!("function cl1506_{i}(x = {a}) {{ let g = (y) => x * 35 + y + {b}; return g(36); }} cl1506_{i}();"),
				format!("function tb1506_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 29) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1506_{i}();"),
				if i % 5 == 0 {
					format!("function bad1506_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1506_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 34, q + 35]; return r * t; }} ds1506_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1506_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1512_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1512_1512;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1512_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 36 === 0) s += k; else continue; }} return s + {a}; }} cf1512_{i}({b});"),
				format!("function cl1512_{i}(x = {a}) {{ let g = (y) => x * 36 + y + {b}; return g(37); }} cl1512_{i}();"),
				format!("function tb1512_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 30) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1512_{i}();"),
				if i % 5 == 0 {
					format!("function bad1512_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1512_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 35, q + 36]; return r * t; }} ds1512_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1512_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1518_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1518_1518;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1518_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 37 === 0) s += k; else continue; }} return s + {a}; }} cf1518_{i}({b});"),
				format!("function cl1518_{i}(x = {a}) {{ let g = (y) => x * 37 + y + {b}; return g(38); }} cl1518_{i}();"),
				format!("function tb1518_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 31) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1518_{i}();"),
				if i % 5 == 0 {
					format!("function bad1518_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1518_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 36, q + 37]; return r * t; }} ds1518_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1518_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1524_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1524_1524;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1524_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 38 === 0) s += k; else continue; }} return s + {a}; }} cf1524_{i}({b});"),
				format!("function cl1524_{i}(x = {a}) {{ let g = (y) => x * 38 + y + {b}; return g(39); }} cl1524_{i}();"),
				format!("function tb1524_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 32) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1524_{i}();"),
				if i % 5 == 0 {
					format!("function bad1524_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1524_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 37, q + 38]; return r * t; }} ds1524_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1524_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1530_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1530_1530;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1530_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 39 === 0) s += k; else continue; }} return s + {a}; }} cf1530_{i}({b});"),
				format!("function cl1530_{i}(x = {a}) {{ let g = (y) => x * 39 + y + {b}; return g(40); }} cl1530_{i}();"),
				format!("function tb1530_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 33) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1530_{i}();"),
				if i % 5 == 0 {
					format!("function bad1530_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1530_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 38, q + 39]; return r * t; }} ds1530_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1530_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1536_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1536_1536;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 255) + 1;
			let b = (next() % 83) + 1;
			let programs = [
				format!("function cf1536_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 40 === 0) s += k; else continue; }} return s + {a}; }} cf1536_{i}({b});"),
				format!("function cl1536_{i}(x = {a}) {{ let g = (y) => x * 40 + y + {b}; return g(41); }} cl1536_{i}();"),
				format!("function tb1536_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 34) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1536_{i}();"),
				if i % 5 == 0 {
					format!("function bad1536_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1536_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, t] = [p + 39, q + 40]; return r * t; }} ds1536_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1536_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1542_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1542_1542;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 256) + 1;
			let b = (next() % 89) + 1;
			let programs = [
				format!("function cf1542_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 41 === 0) s += k; else continue; }} return s + {a}; }} cf1542_{i}({b});"),
				format!("function cl1542_{i}(x = {a}) {{ let g = (y) => x * 41 + y + {b}; return g(42); }} cl1542_{i}();"),
				format!("function tb1542_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 35) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1542_{i}();"),
				if i % 5 == 0 {
					format!("function bad1542_{i}() {{ let {{ q = {a} = {{ q: {b} /* trunc")
				} else {
					format!("function ds1542_{i}() {{ let {{ q, r }} = {{ q: {a}, r: {b} }}; let [t, u] = [q + 40, r + 41]; return t * u; }} ds1542_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1542_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1548_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1548_1548;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 257) + 1;
			let b = (next() % 97) + 1;
			let programs = [
				format!("function cf1548_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 42 === 0) s += k; else continue; }} return s + {a}; }} cf1548_{i}({b});"),
				format!("function cl1548_{i}(x = {a}) {{ let g = (y) => x * 42 + y + {b}; return g(43); }} cl1548_{i}();"),
				format!("function tb1548_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 36) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1548_{i}();"),
				if i % 5 == 0 {
					format!("function bad1548_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds1548_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [t, u] = [r + 41, s + 42]; return t * u; }} ds1548_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1548_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1554_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1554_1554;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 258) + 1;
			let b = (next() % 101) + 1;
			let programs = [
				format!("function cf1554_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 43 === 0) s += k; else continue; }} return s + {a}; }} cf1554_{i}({b});"),
				format!("function cl1554_{i}(x = {a}) {{ let g = (y) => x * 43 + y + {b}; return g(44); }} cl1554_{i}();"),
				format!("function tb1554_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 37) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1554_{i}();"),
				if i % 5 == 0 {
					format!("function bad1554_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds1554_{i}() {{ let {{ s, t }} = {{ s: {a}, t: {b} }}; let [u, v] = [s + 42, t + 43]; return u * v; }} ds1554_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1554_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1560_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1560_1560;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 259) + 1;
			let b = (next() % 103) + 1;
			let programs = [
				format!("function cf1560_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 44 === 0) s += k; else continue; }} return s + {a}; }} cf1560_{i}({b});"),
				format!("function cl1560_{i}(x = {a}) {{ let g = (y) => x * 44 + y + {b}; return g(45); }} cl1560_{i}();"),
				format!("function tb1560_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 38) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1560_{i}();"),
				if i % 5 == 0 {
					format!("function bad1560_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds1560_{i}() {{ let {{ t, u }} = {{ t: {a}, u: {b} }}; let [v, w] = [t + 43, u + 44]; return v * w; }} ds1560_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1560_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1566_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1566_1566;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 260) + 1;
			let b = (next() % 107) + 1;
			let programs = [
				format!("function cf1566_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 45 === 0) s += k; else continue; }} return s + {a}; }} cf1566_{i}({b});"),
				format!("function cl1566_{i}(x = {a}) {{ let g = (y) => x * 45 + y + {b}; return g(46); }} cl1566_{i}();"),
				format!("function tb1566_{i}() {{ let u = new BigInt64Array([{a}n, {b}n]); try {{ if ({a} > 39) throw new Error('e'); return Number(u[0] + {b}n); }} catch (e) {{ return Number(u[1]); }} }} tb1566_{i}();"),
				if i % 5 == 0 {
					format!("function bad1566_{i}() {{ let {{ u = {a} = {{ u: {b} /* trunc")
				} else {
					format!("function ds1566_{i}() {{ let {{ u, v }} = {{ u: {a}, v: {b} }}; let [w, x] = [u + 44, v + 45]; return w * x; }} ds1566_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1566_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1572_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1572_1572;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 261) + 1;
			let b = (next() % 109) + 1;
			let programs = [
				format!("function cf1572_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 46 === 0) s += k; else continue; }} return s + {a}; }} cf1572_{i}({b});"),
				format!("function cl1572_{i}(x = {a}) {{ let g = (y) => x * 46 + y + {b}; return g(47); }} cl1572_{i}();"),
				format!("function tb1572_{i}() {{ let u = new BigUint64Array([{a}n, {b}n]); try {{ if ({a} > 40) throw new Error('e'); return Number(u[0] + {b}n); }} catch (e) {{ return Number(u[1]); }} }} tb1572_{i}();"),
				if i % 5 == 0 {
					format!("function bad1572_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds1572_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 45, w + 46]; return x * y; }} ds1572_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1572_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1578_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1578_1578;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 262) + 1;
			let b = (next() % 113) + 1;
			let programs = [
				format!("function cf1578_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 47 === 0) s += k; else continue; }} return s + {a}; }} cf1578_{i}({b});"),
				format!("function cl1578_{i}(x = {a}) {{ let g = (y) => x * 47 + y + {b}; return g(48); }} cl1578_{i}();"),
				format!("function tb1578_{i}() {{ let u = new Uint8Array([{a} & 255, {b} & 255]); try {{ if ({a} > 41) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1578_{i}();"),
				if i % 5 == 0 {
					format!("function bad1578_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds1578_{i}() {{ let {{ w, x }} = {{ w: {a}, x: {b} }}; let [y, z] = [w + 46, x + 47]; return y * z; }} ds1578_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1578_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1584_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1584_1584;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 263) + 1;
			let b = (next() % 127) + 1;
			let programs = [
				format!("function cf1584_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 48 === 0) s += k; else continue; }} return s + {a}; }} cf1584_{i}({b});"),
				format!("function cl1584_{i}(x = {a}) {{ let g = (y) => x * 48 + y + {b}; return g(49); }} cl1584_{i}();"),
				format!("function tb1584_{i}() {{ let u = new Int8Array([{a} & 127, {b} & 127]); try {{ if ({a} > 42) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1584_{i}();"),
				if i % 5 == 0 {
					format!("function bad1584_{i}() {{ let {{ x = {a} = {{ x: {b} /* trunc")
				} else {
					format!("function ds1584_{i}() {{ let {{ x, y }} = {{ x: {a}, y: {b} }}; let [z, a] = [x + 47, y + 48]; return z * a; }} ds1584_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1584_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1590_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1590_1590;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 264) + 1;
			let b = (next() % 131) + 1;
			let programs = [
				format!("function cf1590_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 49 === 0) s += k; else continue; }} return s + {a}; }} cf1590_{i}({b});"),
				format!("function cl1590_{i}(x = {a}) {{ let g = (y) => x * 49 + y + {b}; return g(50); }} cl1590_{i}();"),
				format!("function tb1590_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 43) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1590_{i}();"),
				if i % 5 == 0 {
					format!("function bad1590_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds1590_{i}() {{ let {{ y, z }} = {{ y: {a}, z: {b} }}; let [a, b] = [y + 48, z + 49]; return a * b; }} ds1590_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1590_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1596_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1596_1596;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 265) + 1;
			let b = (next() % 137) + 1;
			let programs = [
				format!("function cf1596_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 50 === 0) s += k; else continue; }} return s + {a}; }} cf1596_{i}({b});"),
				format!("function cl1596_{i}(x = {a}) {{ let g = (y) => x * 50 + y + {b}; return g(51); }} cl1596_{i}();"),
				format!("function tb1596_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 44) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1596_{i}();"),
				if i % 5 == 0 {
					format!("function bad1596_{i}() {{ let {{ z = {a} = {{ z: {b} /* trunc")
				} else {
					format!("function ds1596_{i}() {{ let {{ z, a }} = {{ z: {a}, a: {b} }}; let [b, c] = [z + 49, a + 50]; return b * c; }} ds1596_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1596_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1602_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1602_1602;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 266) + 1;
			let b = (next() % 139) + 1;
			let programs = [
				format!("function cf1602_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 51 === 0) s += k; else continue; }} return s + {a}; }} cf1602_{i}({b});"),
				format!("function cl1602_{i}(x = {a}) {{ let g = (y) => x * 51 + y + {b}; return g(52); }} cl1602_{i}();"),
				format!("function tb1602_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 45) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1602_{i}();"),
				if i % 5 == 0 {
					format!("function bad1602_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds1602_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 50, b + 51]; return c * d; }} ds1602_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1602_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1608_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1608_1608;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 267) + 1;
			let b = (next() % 149) + 1;
			let programs = [
				format!("function cf1608_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 52 === 0) s += k; else continue; }} return s + {a}; }} cf1608_{i}({b});"),
				format!("function cl1608_{i}(x = {a}) {{ let g = (y) => x * 52 + y + {b}; return g(53); }} cl1608_{i}();"),
				format!("function tb1608_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 46) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1608_{i}();"),
				if i % 5 == 0 {
					format!("function bad1608_{i}() {{ let {{ b = {a} = {{ b: {b} /* trunc")
				} else {
					format!("function ds1608_{i}() {{ let {{ b, c }} = {{ b: {a}, c: {b} }}; let [d, e] = [b + 51, c + 52]; return d * e; }} ds1608_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1608_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1614_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1614_1614;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 268) + 1;
			let b = (next() % 151) + 1;
			let programs = [
				format!("function cf1614_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 53 === 0) s += k; else continue; }} return s + {a}; }} cf1614_{i}({b});"),
				format!("function cl1614_{i}(x = {a}) {{ let g = (y) => x * 53 + y + {b}; return g(54); }} cl1614_{i}();"),
				format!("function tb1614_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 47) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1614_{i}();"),
				if i % 5 == 0 {
					format!("function bad1614_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds1614_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [e, f] = [c + 52, d + 53]; return e * f; }} ds1614_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1614_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1620_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1620_1620;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 269) + 1;
			let b = (next() % 157) + 1;
			let programs = [
				format!("function cf1620_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 54 === 0) s += k; else continue; }} return s + {a}; }} cf1620_{i}({b});"),
				format!("function cl1620_{i}(x = {a}) {{ let g = (y) => x * 54 + y + {b}; return g(55); }} cl1620_{i}();"),
				format!("function tb1620_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 48) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1620_{i}();"),
				if i % 5 == 0 {
					format!("function bad1620_{i}() {{ let {{ d = {a} = {{ d: {b} /* trunc")
				} else {
					format!("function ds1620_{i}() {{ let {{ d, e }} = {{ d: {a}, e: {b} }}; let [f, g] = [d + 53, e + 54]; return f * g; }} ds1620_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1620_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1626_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1626_1626;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 271) + 1;
			let b = (next() % 163) + 1;
			let programs = [
				format!("function cf1626_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 37 === 0) s += k; else continue; }} return s + {a}; }} cf1626_{i}({b});"),
				format!("function cl1626_{i}(x = {a}) {{ let g = (y) => x * 37 + y + {b}; return g(38); }} cl1626_{i}();"),
				format!("function tb1626_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 51) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1626_{i}();"),
				if i % 5 == 0 {
					format!("function bad1626_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds1626_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 36, b + 37]; return c * d; }} ds1626_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1626_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1632_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1632_1632;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 277) + 1;
			let b = (next() % 167) + 1;
			let programs = [
				format!("function cf1632_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 41 === 0) s += k; else continue; }} return s + {a}; }} cf1632_{i}({b});"),
				format!("function cl1632_{i}(x = {a}) {{ let g = (y) => x * 41 + y + {b}; return g(42); }} cl1632_{i}();"),
				format!("function tb1632_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 53) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1632_{i}();"),
				if i % 5 == 0 {
					format!("function bad1632_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1632_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, s] = [p + 40, q + 41]; return r * s; }} ds1632_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1632_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1638_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1638_1638;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 281) + 1;
			let b = (next() % 173) + 1;
			let programs = [
				format!("function cf1638_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 43 === 0) s += k; else continue; }} return s + {a}; }} cf1638_{i}({b});"),
				format!("function cl1638_{i}(x = {a}) {{ let g = (y) => x * 43 + y + {b}; return g(44); }} cl1638_{i}();"),
				format!("function tb1638_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 59) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1638_{i}();"),
				if i % 5 == 0 {
					format!("function bad1638_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds1638_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [u, v] = [m + 42, n + 43]; return u * v; }} ds1638_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1638_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1644_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1644_1644;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 283) + 1;
			let b = (next() % 179) + 1;
			let programs = [
				format!("function cf1644_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 47 === 0) s += k; else continue; }} return s + {a}; }} cf1644_{i}({b});"),
				format!("function cl1644_{i}(x = {a}) {{ let g = (y) => x * 47 + y + {b}; return g(48); }} cl1644_{i}();"),
				format!("function tb1644_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 61) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1644_{i}();"),
				if i % 5 == 0 {
					format!("function bad1644_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds1644_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [t, u] = [r + 46, s + 47]; return t * u; }} ds1644_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1644_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1650_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1650_1650;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 293) + 1;
			let b = (next() % 181) + 1;
			let programs = [
				format!("function cf1650_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 53 === 0) s += k; else continue; }} return s + {a}; }} cf1650_{i}({b});"),
				format!("function cl1650_{i}(x = {a}) {{ let g = (y) => x * 53 + y + {b}; return g(54); }} cl1650_{i}();"),
				format!("function tb1650_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 67) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1650_{i}();"),
				if i % 5 == 0 {
					format!("function bad1650_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds1650_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 52, w + 53]; return x * y; }} ds1650_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1650_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1656_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1656_1656;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 307) + 1;
			let b = (next() % 191) + 1;
			let programs = [
				format!("function cf1656_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 59 === 0) s += k; else continue; }} return s + {a}; }} cf1656_{i}({b});"),
				format!("function cl1656_{i}(x = {a}) {{ let g = (y) => x * 59 + y + {b}; return g(60); }} cl1656_{i}();"),
				format!("function tb1656_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 71) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1656_{i}();"),
				if i % 5 == 0 {
					format!("function bad1656_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds1656_{i}() {{ let {{ h, j }} = {{ h: {a}, j: {b} }}; let [k, l] = [h + 58, j + 59]; return k * l; }} ds1656_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1656_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1662_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1662_1662;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 311) + 1;
			let b = (next() % 193) + 1;
			let programs = [
				format!("function cf1662_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 61 === 0) s += k; else continue; }} return s + {a}; }} cf1662_{i}({b});"),
				format!("function cl1662_{i}(x = {a}) {{ let g = (y) => x * 61 + y + {b}; return g(62); }} cl1662_{i}();"),
				format!("function tb1662_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 73) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1662_{i}();"),
				if i % 5 == 0 {
					format!("function bad1662_{i}() {{ let {{ k = {a} = {{ k: {b} /* trunc")
				} else {
					format!("function ds1662_{i}() {{ let {{ k, l }} = {{ k: {a}, l: {b} }}; let [m, n] = [k + 60, l + 61]; return m * n; }} ds1662_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1662_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1668_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1668_1668;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 313) + 1;
			let b = (next() % 197) + 1;
			let programs = [
				format!("function cf1668_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 67 === 0) s += k; else continue; }} return s + {a}; }} cf1668_{i}({b});"),
				format!("function cl1668_{i}(x = {a}) {{ let g = (y) => x * 67 + y + {b}; return g(68); }} cl1668_{i}();"),
				format!("function tb1668_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 79) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1668_{i}();"),
				if i % 5 == 0 {
					format!("function bad1668_{i}() {{ let {{ n = {a} = {{ n: {b} /* trunc")
				} else {
					format!("function ds1668_{i}() {{ let {{ n, p }} = {{ n: {a}, p: {b} }}; let [q, r] = [n + 66, p + 67]; return q * r; }} ds1668_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1668_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1674_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1674_1674;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 317) + 1;
			let b = (next() % 199) + 1;
			let programs = [
				format!("function cf1674_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 71 === 0) s += k; else continue; }} return s + {a}; }} cf1674_{i}({b});"),
				format!("function cl1674_{i}(x = {a}) {{ let g = (y) => x * 71 + y + {b}; return g(72); }} cl1674_{i}();"),
				format!("function tb1674_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 83) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1674_{i}();"),
				if i % 5 == 0 {
					format!("function bad1674_{i}() {{ let {{ q = {a} = {{ q: {b} /* trunc")
				} else {
					format!("function ds1674_{i}() {{ let {{ q, r }} = {{ q: {a}, r: {b} }}; let [s, t] = [q + 70, r + 71]; return s * t; }} ds1674_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1674_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1680_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1680_1680;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 331) + 1;
			let b = (next() % 211) + 1;
			let programs = [
				format!("function cf1680_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 73 === 0) s += k; else continue; }} return s + {a}; }} cf1680_{i}({b});"),
				format!("function cl1680_{i}(x = {a}) {{ let g = (y) => x * 73 + y + {b}; return g(74); }} cl1680_{i}();"),
				format!("function tb1680_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 89) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1680_{i}();"),
				if i % 5 == 0 {
					format!("function bad1680_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds1680_{i}() {{ let {{ s, t }} = {{ s: {a}, t: {b} }}; let [u, v] = [s + 72, t + 73]; return u * v; }} ds1680_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1680_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1686_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1686_1686;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 337) + 1;
			let b = (next() % 223) + 1;
			let programs = [
				format!("function cf1686_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 79 === 0) s += k; else continue; }} return s + {a}; }} cf1686_{i}({b});"),
				format!("function cl1686_{i}(x = {a}) {{ let g = (y) => x * 79 + y + {b}; return g(80); }} cl1686_{i}();"),
				format!("function tb1686_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 97) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1686_{i}();"),
				if i % 5 == 0 {
					format!("function bad1686_{i}() {{ let {{ u = {a} = {{ u: {b} /* trunc")
				} else {
					format!("function ds1686_{i}() {{ let {{ u, v }} = {{ u: {a}, v: {b} }}; let [w, x] = [u + 78, v + 79]; return w * x; }} ds1686_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1686_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1692_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1692_1692;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 347) + 1;
			let b = (next() % 227) + 1;
			let programs = [
				format!("function cf1692_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 83 === 0) s += k; else continue; }} return s + {a}; }} cf1692_{i}({b});"),
				format!("function cl1692_{i}(x = {a}) {{ let g = (y) => x * 83 + y + {b}; return g(84); }} cl1692_{i}();"),
				format!("function tb1692_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 101) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1692_{i}();"),
				if i % 5 == 0 {
					format!("function bad1692_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds1692_{i}() {{ let {{ w, x }} = {{ w: {a}, x: {b} }}; let [y, z] = [w + 82, x + 83]; return y * z; }} ds1692_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1692_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1698_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1698_1698;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 349) + 1;
			let b = (next() % 229) + 1;
			let programs = [
				format!("function cf1698_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 89 === 0) s += k; else continue; }} return s + {a}; }} cf1698_{i}({b});"),
				format!("function cl1698_{i}(x = {a}) {{ let g = (y) => x * 89 + y + {b}; return g(90); }} cl1698_{i}();"),
				format!("function tb1698_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 107) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1698_{i}();"),
				if i % 5 == 0 {
					format!("function bad1698_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds1698_{i}() {{ let {{ y, z }} = {{ y: {a}, z: {b} }}; let [m, n] = [y + 88, z + 89]; return m * n; }} ds1698_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1698_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1704_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1704_1704;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 353) + 1;
			let b = (next() % 233) + 1;
			let programs = [
				format!("function cf1704_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 97 === 0) s += k; else continue; }} return s + {a}; }} cf1704_{i}({b});"),
				format!("function cl1704_{i}(x = {a}) {{ let g = (y) => x * 97 + y + {b}; return g(98); }} cl1704_{i}();"),
				format!("function tb1704_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 109) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1704_{i}();"),
				if i % 5 == 0 {
					format!("function bad1704_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds1704_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 96, b + 97]; return c * d; }} ds1704_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1704_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1710_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1710_1710;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 359) + 1;
			let b = (next() % 239) + 1;
			let programs = [
				format!("function cf1710_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 101 === 0) s += k; else continue; }} return s + {a}; }} cf1710_{i}({b});"),
				format!("function cl1710_{i}(x = {a}) {{ let g = (y) => x * 101 + y + {b}; return g(102); }} cl1710_{i}();"),
				format!("function tb1710_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 113) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1710_{i}();"),
				if i % 5 == 0 {
					format!("function bad1710_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds1710_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [e, f] = [c + 100, d + 101]; return e * f; }} ds1710_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1710_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1716_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1716_1716;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 367) + 1;
			let b = (next() % 241) + 1;
			let programs = [
				format!("function cf1716_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 103 === 0) s += k; else continue; }} return s + {a}; }} cf1716_{i}({b});"),
				format!("function cl1716_{i}(x = {a}) {{ let g = (y) => x * 103 + y + {b}; return g(104); }} cl1716_{i}();"),
				format!("function tb1716_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 127) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1716_{i}();"),
				if i % 5 == 0 {
					format!("function bad1716_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds1716_{i}() {{ let {{ e, f }} = {{ e: {a}, f: {b} }}; let [g, h] = [e + 102, f + 103]; return g * h; }} ds1716_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1716_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1722_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1722_1722;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 373) + 1;
			let b = (next() % 251) + 1;
			let programs = [
				format!("function cf1722_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 107 === 0) s += k; else continue; }} return s + {a}; }} cf1722_{i}({b});"),
				format!("function cl1722_{i}(x = {a}) {{ let g = (y) => x * 107 + y + {b}; return g(108); }} cl1722_{i}();"),
				format!("function tb1722_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 200) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1722_{i}();"),
				if i % 5 == 0 {
					format!("function bad1722_{i}() {{ let {{ f = {a} = {{ f: {b} /* trunc")
				} else {
					format!("function ds1722_{i}() {{ let {{ f, g }} = {{ f: {a}, g: {b} }}; let [h, j] = [f + 104, g + 105]; return h * j; }} ds1722_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1722_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1728_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1728_1728;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 379) + 1;
			let b = (next() % 257) + 1;
			let programs = [
				format!("function cf1728_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 109 === 0) s += k; else continue; }} return s + {a}; }} cf1728_{i}({b});"),
				format!("function cl1728_{i}(x = {a}) {{ let g = (y) => x * 109 + y + {b}; return g(110); }} cl1728_{i}();"),
				format!("function tb1728_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 220) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1728_{i}();"),
				if i % 5 == 0 {
					format!("function bad1728_{i}() {{ let {{ g = {a} = {{ g: {b} /* trunc")
				} else {
					format!("function ds1728_{i}() {{ let {{ g, h }} = {{ g: {a}, h: {b} }}; let [j, k] = [g + 106, h + 107]; return j * k; }} ds1728_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1728_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1734_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1734_1734;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 383) + 1;
			let b = (next() % 263) + 1;
			let programs = [
				format!("function cf1734_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 113 === 0) s += k; else continue; }} return s + {a}; }} cf1734_{i}({b});"),
				format!("function cl1734_{i}(x = {a}) {{ let g = (y) => x * 113 + y + {b}; return g(114); }} cl1734_{i}();"),
				format!("function tb1734_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 230) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1734_{i}();"),
				if i % 5 == 0 {
					format!("function bad1734_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds1734_{i}() {{ let {{ h, j }} = {{ h: {a}, j: {b} }}; let [k, m] = [h + 108, j + 109]; return k * m; }} ds1734_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1734_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1740_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1740_1740;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 389) + 1;
			let b = (next() % 269) + 1;
			let programs = [
				format!("function cf1740_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 127 === 0) s += k; else continue; }} return s + {a}; }} cf1740_{i}({b});"),
				format!("function cl1740_{i}(x = {a}) {{ let g = (y) => x * 127 + y + {b}; return g(128); }} cl1740_{i}();"),
				format!("function tb1740_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 240) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1740_{i}();"),
				if i % 5 == 0 {
					format!("function bad1740_{i}() {{ let {{ j = {a} = {{ j: {b} /* trunc")
				} else {
					format!("function ds1740_{i}() {{ let {{ j, k }} = {{ j: {a}, k: {b} }}; let [m, n] = [j + 110, k + 111]; return m * n; }} ds1740_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1740_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1746_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1746_1746;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 397) + 1;
			let b = (next() % 271) + 1;
			let programs = [
				format!("function cf1746_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 131 === 0) s += k; else continue; }} return s + {a}; }} cf1746_{i}({b});"),
				format!("function cl1746_{i}(x = {a}) {{ let g = (y) => x * 131 + y + {b}; return g(132); }} cl1746_{i}();"),
				format!("function tb1746_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 250) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1746_{i}();"),
				if i % 5 == 0 {
					format!("function bad1746_{i}() {{ let {{ k = {a} = {{ k: {b} /* trunc")
				} else {
					format!("function ds1746_{i}() {{ let {{ k, m }} = {{ k: {a}, m: {b} }}; let [n, p] = [k + 112, m + 113]; return n * p; }} ds1746_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1746_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1752_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1752_1752;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 401) + 1;
			let b = (next() % 277) + 1;
			let programs = [
				format!("function cf1752_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 137 === 0) s += k; else continue; }} return s + {a}; }} cf1752_{i}({b});"),
				format!("function cl1752_{i}(x = {a}) {{ let g = (y) => x * 137 + y + {b}; return g(138); }} cl1752_{i}();"),
				format!("function tb1752_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 260) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1752_{i}();"),
				if i % 5 == 0 {
					format!("function bad1752_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds1752_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [p, q] = [m + 114, n + 115]; return p * q; }} ds1752_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1752_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1758_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1758_1758;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 409) + 1;
			let b = (next() % 281) + 1;
			let programs = [
				format!("function cf1758_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 139 === 0) s += k; else continue; }} return s + {a}; }} cf1758_{i}({b});"),
				format!("function cl1758_{i}(x = {a}) {{ let g = (y) => x * 139 + y + {b}; return g(140); }} cl1758_{i}();"),
				format!("function tb1758_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 270) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1758_{i}();"),
				if i % 5 == 0 {
					format!("function bad1758_{i}() {{ let {{ n = {a} = {{ n: {b} /* trunc")
				} else {
					format!("function ds1758_{i}() {{ let {{ n, p }} = {{ n: {a}, p: {b} }}; let [q, r] = [n + 116, p + 117]; return q * r; }} ds1758_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1758_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1764_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1764_1764;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 419) + 1;
			let b = (next() % 283) + 1;
			let programs = [
				format!("function cf1764_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 149 === 0) s += k; else continue; }} return s + {a}; }} cf1764_{i}({b});"),
				format!("function cl1764_{i}(x = {a}) {{ let g = (y) => x * 149 + y + {b}; return g(150); }} cl1764_{i}();"),
				format!("function tb1764_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 120) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1764_{i}();"),
				if i % 5 == 0 {
					format!("function bad1764_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1764_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, s] = [p + 118, q + 119]; return r * s; }} ds1764_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1764_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1770_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1770_1770;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 421) + 1;
			let b = (next() % 293) + 1;
			let programs = [
				format!("function cf1770_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 151 === 0) s += k; else continue; }} return s + {a}; }} cf1770_{i}({b});"),
				format!("function cl1770_{i}(x = {a}) {{ let g = (y) => x * 151 + y + {b}; return g(152); }} cl1770_{i}();"),
				format!("function tb1770_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 280) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1770_{i}();"),
				if i % 5 == 0 {
					format!("function bad1770_{i}() {{ let {{ q = {a} = {{ q: {b} /* trunc")
				} else {
					format!("function ds1770_{i}() {{ let {{ q, r }} = {{ q: {a}, r: {b} }}; let [s, t] = [q + 120, r + 121]; return s * t; }} ds1770_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1770_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1776_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1776_1776;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 431) + 1;
			let b = (next() % 307) + 1;
			let programs = [
				format!("function cf1776_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 157 === 0) s += k; else continue; }} return s + {a}; }} cf1776_{i}({b});"),
				format!("function cl1776_{i}(x = {a}) {{ let g = (y) => x * 157 + y + {b}; return g(158); }} cl1776_{i}();"),
				format!("function tb1776_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 290) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1776_{i}();"),
				if i % 5 == 0 {
					format!("function bad1776_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds1776_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [t, u] = [r + 122, s + 123]; return t * u; }} ds1776_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1776_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1782_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1782_1782;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 433) + 1;
			let b = (next() % 311) + 1;
			let programs = [
				format!("function cf1782_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 163 === 0) s += k; else continue; }} return s + {a}; }} cf1782_{i}({b});"),
				format!("function cl1782_{i}(x = {a}) {{ let g = (y) => x * 163 + y + {b}; return g(164); }} cl1782_{i}();"),
				format!("function tb1782_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 300) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1782_{i}();"),
				if i % 5 == 0 {
					format!("function bad1782_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds1782_{i}() {{ let {{ s, t }} = {{ s: {a}, t: {b} }}; let [u, v] = [s + 124, t + 125]; return u * v; }} ds1782_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1782_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1788_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1788_1788;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 439) + 1;
			let b = (next() % 313) + 1;
			let programs = [
				format!("function cf1788_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 167 === 0) s += k; else continue; }} return s + {a}; }} cf1788_{i}({b});"),
				format!("function cl1788_{i}(x = {a}) {{ let g = (y) => x * 167 + y + {b}; return g(168); }} cl1788_{i}();"),
				format!("function tb1788_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 310) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1788_{i}();"),
				if i % 5 == 0 {
					format!("function bad1788_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds1788_{i}() {{ let {{ t, u }} = {{ t: {a}, u: {b} }}; let [v, w] = [t + 126, u + 127]; return v * w; }} ds1788_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1788_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1794_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1794_1794;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 443) + 1;
			let b = (next() % 317) + 1;
			let programs = [
				format!("function cf1794_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 173 === 0) s += k; else continue; }} return s + {a}; }} cf1794_{i}({b});"),
				format!("function cl1794_{i}(x = {a}) {{ let g = (y) => x * 173 + y + {b}; return g(174); }} cl1794_{i}();"),
				format!("function tb1794_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 320) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1794_{i}();"),
				if i % 5 == 0 {
					format!("function bad1794_{i}() {{ let {{ u = {a} = {{ u: {b} /* trunc")
				} else {
					format!("function ds1794_{i}() {{ let {{ u, v }} = {{ u: {a}, v: {b} }}; let [w, x] = [u + 128, v + 129]; return w * x; }} ds1794_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1794_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1800_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1800_1800;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 449) + 1;
			let b = (next() % 331) + 1;
			let programs = [
				format!("function cf1800_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 179 === 0) s += k; else continue; }} return s + {a}; }} cf1800_{i}({b});"),
				format!("function cl1800_{i}(x = {a}) {{ let g = (y) => x * 179 + y + {b}; return g(180); }} cl1800_{i}();"),
				format!("function tb1800_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 330) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1800_{i}();"),
				if i % 5 == 0 {
					format!("function bad1800_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds1800_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 130, w + 131]; return x * y; }} ds1800_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1800_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1806_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1806_1806;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 457) + 1;
			let b = (next() % 337) + 1;
			let programs = [
				format!("function cf1806_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 181 === 0) s += k; else continue; }} return s + {a}; }} cf1806_{i}({b});"),
				format!("function cl1806_{i}(x = {a}) {{ let g = (y) => x * 181 + y + {b}; return g(182); }} cl1806_{i}();"),
				format!("function tb1806_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 340) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1806_{i}();"),
				if i % 5 == 0 {
					format!("function bad1806_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds1806_{i}() {{ let {{ w, x }} = {{ w: {a}, x: {b} }}; let [y, z] = [w + 132, x + 133]; return y * z; }} ds1806_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1806_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1812_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1812_1812;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 461) + 1;
			let b = (next() % 347) + 1;
			let programs = [
				format!("function cf1812_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 183 === 0) s += k; else continue; }} return s + {a}; }} cf1812_{i}({b});"),
				format!("function cl1812_{i}(x = {a}) {{ let g = (y) => x * 183 + y + {b}; return g(184); }} cl1812_{i}();"),
				format!("function tb1812_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 345) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1812_{i}();"),
				if i % 5 == 0 {
					format!("function bad1812_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds1812_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 134, b + 135]; return c * d; }} ds1812_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1812_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1818_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1818_1818;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 463) + 1;
			let b = (next() % 349) + 1;
			let programs = [
				format!("function cf1818_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 185 === 0) s += k; else continue; }} return s + {a}; }} cf1818_{i}({b});"),
				format!("function cl1818_{i}(x = {a}) {{ let g = (y) => x * 185 + y + {b}; return g(186); }} cl1818_{i}();"),
				format!("function tb1818_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 350) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1818_{i}();"),
				if i % 5 == 0 {
					format!("function bad1818_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1818_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, s] = [p + 136, q + 137]; return r * s; }} ds1818_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1818_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1824_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1824_1824;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 467) + 1;
			let b = (next() % 353) + 1;
			let programs = [
				format!("function cf1824_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 187 === 0) s += k; else continue; }} return s + {a}; }} cf1824_{i}({b});"),
				format!("function cl1824_{i}(x = {a}) {{ let g = (y) => x * 187 + y + {b}; return g(188); }} cl1824_{i}();"),
				format!("function tb1824_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 355) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1824_{i}();"),
				if i % 5 == 0 {
					format!("function bad1824_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds1824_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [u, v] = [m + 138, n + 139]; return u * v; }} ds1824_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1824_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1830_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1830_1830;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 479) + 1;
			let b = (next() % 359) + 1;
			let programs = [
				format!("function cf1830_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 189 === 0) s += k; else continue; }} return s + {a}; }} cf1830_{i}({b});"),
				format!("function cl1830_{i}(x = {a}) {{ let g = (y) => x * 189 + y + {b}; return g(190); }} cl1830_{i}();"),
				format!("function tb1830_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 360) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1830_{i}();"),
				if i % 5 == 0 {
					format!("function bad1830_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds1830_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [t, u] = [r + 140, s + 141]; return t * u; }} ds1830_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1830_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1836_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1836_1836;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 487) + 1;
			let b = (next() % 367) + 1;
			let programs = [
				format!("function cf1836_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 191 === 0) s += k; else continue; }} return s + {a}; }} cf1836_{i}({b});"),
				format!("function cl1836_{i}(x = {a}) {{ let g = (y) => x * 191 + y + {b}; return g(192); }} cl1836_{i}();"),
				format!("function tb1836_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 365) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1836_{i}();"),
				if i % 5 == 0 {
					format!("function bad1836_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds1836_{i}() {{ let {{ s, t }} = {{ s: {a}, t: {b} }}; let [u, v] = [s + 142, t + 143]; return u * v; }} ds1836_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1836_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1842_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1842_1842;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 491) + 1;
			let b = (next() % 373) + 1;
			let programs = [
				format!("function cf1842_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 193 === 0) s += k; else continue; }} return s + {a}; }} cf1842_{i}({b});"),
				format!("function cl1842_{i}(x = {a}) {{ let g = (y) => x * 193 + y + {b}; return g(194); }} cl1842_{i}();"),
				format!("function tb1842_{i}() {{ let u = new Uint8ClampedArray([{a}, {b}]); try {{ if ({a} > 370) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1842_{i}();"),
				if i % 5 == 0 {
					format!("function bad1842_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds1842_{i}() {{ let {{ t, u }} = {{ t: {a}, u: {b} }}; let [v, w] = [t + 144, u + 145]; return v * w; }} ds1842_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1842_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1848_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1848_1848;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 499) + 1;
			let b = (next() % 379) + 1;
			let programs = [
				format!("function cf1848_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 197 === 0) s += k; else continue; }} return s + {a}; }} cf1848_{i}({b});"),
				format!("function cl1848_{i}(x = {a}) {{ let g = (y) => x * 197 + y + {b}; return g(198); }} cl1848_{i}();"),
				format!("function tb1848_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 375) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1848_{i}();"),
				if i % 5 == 0 {
					format!("function bad1848_{i}() {{ let {{ u = {a} = {{ u: {b} /* trunc")
				} else {
					format!("function ds1848_{i}() {{ let {{ u, v }} = {{ u: {a}, v: {b} }}; let [w, x] = [u + 146, v + 147]; return w * x; }} ds1848_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1848_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1854_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1854_1854;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 503) + 1;
			let b = (next() % 383) + 1;
			let programs = [
				format!("function cf1854_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 199 === 0) s += k; else continue; }} return s + {a}; }} cf1854_{i}({b});"),
				format!("function cl1854_{i}(x = {a}) {{ let g = (y) => x * 199 + y + {b}; return g(200); }} cl1854_{i}();"),
				format!("function tb1854_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 380) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1854_{i}();"),
				if i % 5 == 0 {
					format!("function bad1854_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds1854_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 148, w + 149]; return x * y; }} ds1854_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1854_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1860_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1860_1860;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 509) + 1;
			let b = (next() % 389) + 1;
			let programs = [
				format!("function cf1860_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 211 === 0) s += k; else continue; }} return s + {a}; }} cf1860_{i}({b});"),
				format!("function cl1860_{i}(x = {a}) {{ let g = (y) => x * 211 + y + {b}; return g(212); }} cl1860_{i}();"),
				format!("function tb1860_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 385) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1860_{i}();"),
				if i % 5 == 0 {
					format!("function bad1860_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds1860_{i}() {{ let {{ w, x }} = {{ w: {a}, x: {b} }}; let [y, z] = [w + 150, x + 151]; return y * z; }} ds1860_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1860_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1866_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1866_1866;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 521) + 1;
			let b = (next() % 397) + 1;
			let programs = [
				format!("function cf1866_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 223 === 0) s += k; else continue; }} return s + {a}; }} cf1866_{i}({b});"),
				format!("function cl1866_{i}(x = {a}) {{ let g = (y) => x * 223 + y + {b}; return g(224); }} cl1866_{i}();"),
				format!("function tb1866_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 390) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1866_{i}();"),
				if i % 5 == 0 {
					format!("function bad1866_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds1866_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 152, b + 153]; return c * d; }} ds1866_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1866_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1872_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1872_1872;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 523) + 1;
			let b = (next() % 401) + 1;
			let programs = [
				format!("function cf1872_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 227 === 0) s += k; else continue; }} return s + {a}; }} cf1872_{i}({b});"),
				format!("function cl1872_{i}(x = {a}) {{ let g = (y) => x * 227 + y + {b}; return g(228); }} cl1872_{i}();"),
				format!("function tb1872_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 395) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1872_{i}();"),
				if i % 5 == 0 {
					format!("function bad1872_{i}() {{ let {{ b = {a} = {{ b: {b} /* trunc")
				} else {
					format!("function ds1872_{i}() {{ let {{ b, c }} = {{ b: {a}, c: {b} }}; let [d, e] = [b + 154, c + 155]; return d * e; }} ds1872_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1872_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1878_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1878_1878;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 541) + 1;
			let b = (next() % 409) + 1;
			let programs = [
				format!("function cf1878_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 229 === 0) s += k; else continue; }} return s + {a}; }} cf1878_{i}({b});"),
				format!("function cl1878_{i}(x = {a}) {{ let g = (y) => x * 229 + y + {b}; return g(230); }} cl1878_{i}();"),
				format!("function tb1878_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 400) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1878_{i}();"),
				if i % 5 == 0 {
					format!("function bad1878_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds1878_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [e, f] = [c + 156, d + 157]; return e * f; }} ds1878_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1878_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1884_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1884_1884;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 547) + 1;
			let b = (next() % 419) + 1;
			let programs = [
				format!("function cf1884_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 233 === 0) s += k; else continue; }} return s + {a}; }} cf1884_{i}({b});"),
				format!("function cl1884_{i}(x = {a}) {{ let g = (y) => x * 233 + y + {b}; return g(234); }} cl1884_{i}();"),
				format!("function tb1884_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 410) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1884_{i}();"),
				if i % 5 == 0 {
					format!("function bad1884_{i}() {{ let {{ d = {a} = {{ d: {b} /* trunc")
				} else {
					format!("function ds1884_{i}() {{ let {{ d, e }} = {{ d: {a}, e: {b} }}; let [f, g] = [d + 158, e + 159]; return f * g; }} ds1884_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1884_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1890_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1890_1890;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 557) + 1;
			let b = (next() % 421) + 1;
			let programs = [
				format!("function cf1890_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 239 === 0) s += k; else continue; }} return s + {a}; }} cf1890_{i}({b});"),
				format!("function cl1890_{i}(x = {a}) {{ let g = (y) => x * 239 + y + {b}; return g(240); }} cl1890_{i}();"),
				format!("function tb1890_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 420) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1890_{i}();"),
				if i % 5 == 0 {
					format!("function bad1890_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds1890_{i}() {{ let {{ e, f }} = {{ e: {a}, f: {b} }}; let [g, h] = [e + 160, f + 161]; return g * h; }} ds1890_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1890_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1896_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1896_1896;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 563) + 1;
			let b = (next() % 431) + 1;
			let programs = [
				format!("function cf1896_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 241 === 0) s += k; else continue; }} return s + {a}; }} cf1896_{i}({b});"),
				format!("function cl1896_{i}(x = {a}) {{ let g = (y) => x * 241 + y + {b}; return g(242); }} cl1896_{i}();"),
				format!("function tb1896_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 430) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1896_{i}();"),
				if i % 5 == 0 {
					format!("function bad1896_{i}() {{ let {{ g = {a} = {{ g: {b} /* trunc")
				} else {
					format!("function ds1896_{i}() {{ let {{ g, h }} = {{ g: {a}, h: {b} }}; let [j, k] = [g + 162, h + 163]; return j * k; }} ds1896_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1896_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1902_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1902_1902;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 569) + 1;
			let b = (next() % 433) + 1;
			let programs = [
				format!("function cf1902_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 243 === 0) s += k; else continue; }} return s + {a}; }} cf1902_{i}({b});"),
				format!("function cl1902_{i}(x = {a}) {{ let g = (y) => x * 243 + y + {b}; return g(244); }} cl1902_{i}();"),
				format!("function tb1902_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 432) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1902_{i}();"),
				if i % 5 == 0 {
					format!("function bad1902_{i}() {{ let {{ j = {a} = {{ j: {b} /* trunc")
				} else {
					format!("function ds1902_{i}() {{ let {{ j, k }} = {{ j: {a}, k: {b} }}; let [m, n] = [j + 164, k + 165]; return m * n; }} ds1902_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1902_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1908_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1908_1908;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 571) + 1;
			let b = (next() % 439) + 1;
			let programs = [
				format!("function cf1908_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 245 === 0) s += k; else continue; }} return s + {a}; }} cf1908_{i}({b});"),
				format!("function cl1908_{i}(x = {a}) {{ let g = (y) => x * 245 + y + {b}; return g(246); }} cl1908_{i}();"),
				format!("function tb1908_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 438) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1908_{i}();"),
				if i % 5 == 0 {
					format!("function bad1908_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds1908_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [p, q] = [m + 166, n + 167]; return p * q; }} ds1908_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1908_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1914_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1914_1914;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 577) + 1;
			let b = (next() % 443) + 1;
			let programs = [
				format!("function cf1914_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 247 === 0) s += k; else continue; }} return s + {a}; }} cf1914_{i}({b});"),
				format!("function cl1914_{i}(x = {a}) {{ let g = (y) => x * 247 + y + {b}; return g(248); }} cl1914_{i}();"),
				format!("function tb1914_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 442) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1914_{i}();"),
				if i % 5 == 0 {
					format!("function bad1914_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1914_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, s] = [p + 168, q + 169]; return r * s; }} ds1914_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1914_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1920_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1920_1920;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 587) + 1;
			let b = (next() % 449) + 1;
			let programs = [
				format!("function cf1920_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 249 === 0) s += k; else continue; }} return s + {a}; }} cf1920_{i}({b});"),
				format!("function cl1920_{i}(x = {a}) {{ let g = (y) => x * 249 + y + {b}; return g(250); }} cl1920_{i}();"),
				format!("function tb1920_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 448) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1920_{i}();"),
				if i % 5 == 0 {
					format!("function bad1920_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds1920_{i}() {{ let {{ s, t }} = {{ s: {a}, t: {b} }}; let [u, v] = [s + 170, t + 171]; return u * v; }} ds1920_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1920_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1926_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1926_1926;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 593) + 1;
			let b = (next() % 457) + 1;
			let programs = [
				format!("function cf1926_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 251 === 0) s += k; else continue; }} return s + {a}; }} cf1926_{i}({b});"),
				format!("function cl1926_{i}(x = {a}) {{ let g = (y) => x * 251 + y + {b}; return g(252); }} cl1926_{i}();"),
				format!("function tb1926_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 456) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1926_{i}();"),
				if i % 5 == 0 {
					format!("function bad1926_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds1926_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 172, w + 173]; return x * y; }} ds1926_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1926_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1932_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1932_1932;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 599) + 1;
			let b = (next() % 461) + 1;
			let programs = [
				format!("function cf1932_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 253 === 0) s += k; else continue; }} return s + {a}; }} cf1932_{i}({b});"),
				format!("function cl1932_{i}(x = {a}) {{ let g = (y) => x * 253 + y + {b}; return g(254); }} cl1932_{i}();"),
				format!("function tb1932_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 460) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1932_{i}();"),
				if i % 5 == 0 {
					format!("function bad1932_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds1932_{i}() {{ let {{ y, z }} = {{ y: {a}, z: {b} }}; let [p, q] = [y + 174, z + 175]; return p * q; }} ds1932_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1932_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1938_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1938_1938;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 601) + 1;
			let b = (next() % 463) + 1;
			let programs = [
				format!("function cf1938_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 255 === 0) s += k; else continue; }} return s + {a}; }} cf1938_{i}({b});"),
				format!("function cl1938_{i}(x = {a}) {{ let g = (y) => x * 255 + y + {b}; return g(256); }} cl1938_{i}();"),
				format!("function tb1938_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 462) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1938_{i}();"),
				if i % 5 == 0 {
					format!("function bad1938_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds1938_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 176, b + 177]; return c * d; }} ds1938_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1938_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1944_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1944_1944;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 607) + 1;
			let b = (next() % 467) + 1;
			let programs = [
				format!("function cf1944_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 257 === 0) s += k; else continue; }} return s + {a}; }} cf1944_{i}({b});"),
				format!("function cl1944_{i}(x = {a}) {{ let g = (y) => x * 257 + y + {b}; return g(258); }} cl1944_{i}();"),
				format!("function tb1944_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 466) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1944_{i}();"),
				if i % 5 == 0 {
					format!("function bad1944_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds1944_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [e, f] = [c + 178, d + 179]; return e * f; }} ds1944_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1944_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1950_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1950_1950;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 613) + 1;
			let b = (next() % 479) + 1;
			let programs = [
				format!("function cf1950_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 259 === 0) s += k; else continue; }} return s + {a}; }} cf1950_{i}({b});"),
				format!("function cl1950_{i}(x = {a}) {{ let g = (y) => x * 259 + y + {b}; return g(260); }} cl1950_{i}();"),
				format!("function tb1950_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 478) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1950_{i}();"),
				if i % 5 == 0 {
					format!("function bad1950_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds1950_{i}() {{ let {{ e, f }} = {{ e: {a}, f: {b} }}; let [g, h] = [e + 180, f + 181]; return g * h; }} ds1950_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1950_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1956_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1956_1956;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 617) + 1;
			let b = (next() % 487) + 1;
			let programs = [
				format!("function cf1956_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 261 === 0) s += k; else continue; }} return s + {a}; }} cf1956_{i}({b});"),
				format!("function cl1956_{i}(x = {a}) {{ let g = (y) => x * 261 + y + {b}; return g(262); }} cl1956_{i}();"),
				format!("function tb1956_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 486) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1956_{i}();"),
				if i % 5 == 0 {
					format!("function bad1956_{i}() {{ let {{ g = {a} = {{ g: {b} /* trunc")
				} else {
					format!("function ds1956_{i}() {{ let {{ g, h }} = {{ g: {a}, h: {b} }}; let [j, k] = [g + 182, h + 183]; return j * k; }} ds1956_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1956_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1962_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1962_1962;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 619) + 1;
			let b = (next() % 491) + 1;
			let programs = [
				format!("function cf1962_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 263 === 0) s += k; else continue; }} return s + {a}; }} cf1962_{i}({b});"),
				format!("function cl1962_{i}(x = {a}) {{ let g = (y) => x * 263 + y + {b}; return g(264); }} cl1962_{i}();"),
				format!("function tb1962_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 490) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1962_{i}();"),
				if i % 5 == 0 {
					format!("function bad1962_{i}() {{ let {{ j = {a} = {{ j: {b} /* trunc")
				} else {
					format!("function ds1962_{i}() {{ let {{ j, k }} = {{ j: {a}, k: {b} }}; let [m, n] = [j + 184, k + 185]; return m * n; }} ds1962_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1962_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1968_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1968_1968;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 631) + 1;
			let b = (next() % 499) + 1;
			let programs = [
				format!("function cf1968_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 265 === 0) s += k; else continue; }} return s + {a}; }} cf1968_{i}({b});"),
				format!("function cl1968_{i}(x = {a}) {{ let g = (y) => x * 265 + y + {b}; return g(266); }} cl1968_{i}();"),
				format!("function tb1968_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 498) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1968_{i}();"),
				if i % 5 == 0 {
					format!("function bad1968_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds1968_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [p, q] = [m + 186, n + 187]; return p * q; }} ds1968_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1968_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1974_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1974_1974;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 641) + 1;
			let b = (next() % 503) + 1;
			let programs = [
				format!("function cf1974_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 267 === 0) s += k; else continue; }} return s + {a}; }} cf1974_{i}({b});"),
				format!("function cl1974_{i}(x = {a}) {{ let g = (y) => x * 267 + y + {b}; return g(268); }} cl1974_{i}();"),
				format!("function tb1974_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 502) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1974_{i}();"),
				if i % 5 == 0 {
					format!("function bad1974_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds1974_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, s] = [p + 188, q + 189]; return r * s; }} ds1974_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1974_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1980_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1980_1980;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 643) + 1;
			let b = (next() % 509) + 1;
			let programs = [
				format!("function cf1980_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 269 === 0) s += k; else continue; }} return s + {a}; }} cf1980_{i}({b});"),
				format!("function cl1980_{i}(x = {a}) {{ let g = (y) => x * 269 + y + {b}; return g(270); }} cl1980_{i}();"),
				format!("function tb1980_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 508) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1980_{i}();"),
				if i % 5 == 0 {
					format!("function bad1980_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds1980_{i}() {{ let {{ s, t }} = {{ s: {a}, t: {b} }}; let [u, v] = [s + 190, t + 191]; return u * v; }} ds1980_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1980_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1986_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1986_1986;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 647) + 1;
			let b = (next() % 521) + 1;
			let programs = [
				format!("function cf1986_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 271 === 0) s += k; else continue; }} return s + {a}; }} cf1986_{i}({b});"),
				format!("function cl1986_{i}(x = {a}) {{ let g = (y) => x * 271 + y + {b}; return g(272); }} cl1986_{i}();"),
				format!("function tb1986_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 520) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1986_{i}();"),
				if i % 5 == 0 {
					format!("function bad1986_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds1986_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 192, w + 193]; return x * y; }} ds1986_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1986_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1992_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1992_1992;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 653) + 1;
			let b = (next() % 523) + 1;
			let programs = [
				format!("function cf1992_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 273 === 0) s += k; else continue; }} return s + {a}; }} cf1992_{i}({b});"),
				format!("function cl1992_{i}(x = {a}) {{ let g = (y) => x * 273 + y + {b}; return g(274); }} cl1992_{i}();"),
				format!("function tb1992_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 522) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1992_{i}();"),
				if i % 5 == 0 {
					format!("function bad1992_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds1992_{i}() {{ let {{ y, z }} = {{ y: {a}, z: {b} }}; let [p, q] = [y + 194, z + 195]; return p * q; }} ds1992_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1992_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave1998_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x1998_1998;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 659) + 1;
			let b = (next() % 541) + 1;
			let programs = [
				format!("function cf1998_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 275 === 0) s += k; else continue; }} return s + {a}; }} cf1998_{i}({b});"),
				format!("function cl1998_{i}(x = {a}) {{ let g = (y) => x * 275 + y + {b}; return g(276); }} cl1998_{i}();"),
				format!("function tb1998_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 540) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb1998_{i}();"),
				if i % 5 == 0 {
					format!("function bad1998_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds1998_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 196, b + 197]; return c * d; }} ds1998_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w1998_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2004_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2004_2004;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 661) + 1;
			let b = (next() % 547) + 1;
			let programs = [
				format!("function cf2004_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 277 === 0) s += k; else continue; }} return s + {a}; }} cf2004_{i}({b});"),
				format!("function cl2004_{i}(x = {a}) {{ let g = (y) => x * 277 + y + {b}; return g(278); }} cl2004_{i}();"),
				format!("function tb2004_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 546) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2004_{i}();"),
				if i % 5 == 0 {
					format!("function bad2004_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds2004_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [e, f] = [c + 198, d + 199]; return e * f; }} ds2004_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2004_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2010_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2010_2010;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 673) + 1;
			let b = (next() % 557) + 1;
			let programs = [
				format!("function cf2010_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 279 === 0) s += k; else continue; }} return s + {a}; }} cf2010_{i}({b});"),
				format!("function cl2010_{i}(x = {a}) {{ let g = (y) => x * 279 + y + {b}; return g(280); }} cl2010_{i}();"),
				format!("function tb2010_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 556) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2010_{i}();"),
				if i % 5 == 0 {
					format!("function bad2010_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds2010_{i}() {{ let {{ e, f }} = {{ e: {a}, f: {b} }}; let [g, h] = [e + 200, f + 201]; return g * h; }} ds2010_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2010_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2016_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2016_2016;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 677) + 1;
			let b = (next() % 563) + 1;
			let programs = [
				format!("function cf2016_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 281 === 0) s += k; else continue; }} return s + {a}; }} cf2016_{i}({b});"),
				format!("function cl2016_{i}(x = {a}) {{ let g = (y) => x * 281 + y + {b}; return g(282); }} cl2016_{i}();"),
				format!("function tb2016_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 562) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2016_{i}();"),
				if i % 5 == 0 {
					format!("function bad2016_{i}() {{ let {{ g = {a} = {{ g: {b} /* trunc")
				} else {
					format!("function ds2016_{i}() {{ let {{ g, h }} = {{ g: {a}, h: {b} }}; let [j, k] = [g + 202, h + 203]; return j * k; }} ds2016_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2016_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2022_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2022_2022;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 683) + 1;
			let b = (next() % 569) + 1;
			let programs = [
				format!("function cf2022_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 283 === 0) s += k; else continue; }} return s + {a}; }} cf2022_{i}({b});"),
				format!("function cl2022_{i}(x = {a}) {{ let g = (y) => x * 283 + y + {b}; return g(284); }} cl2022_{i}();"),
				format!("function tb2022_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 568) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2022_{i}();"),
				if i % 5 == 0 {
					format!("function bad2022_{i}() {{ let {{ j = {a} = {{ j: {b} /* trunc")
				} else {
					format!("function ds2022_{i}() {{ let {{ j, k }} = {{ j: {a}, k: {b} }}; let [m, n] = [j + 204, k + 205]; return m * n; }} ds2022_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2022_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2028_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2028_2028;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 691) + 1;
			let b = (next() % 571) + 1;
			let programs = [
				format!("function cf2028_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 285 === 0) s += k; else continue; }} return s + {a}; }} cf2028_{i}({b});"),
				format!("function cl2028_{i}(x = {a}) {{ let g = (y) => x * 285 + y + {b}; return g(286); }} cl2028_{i}();"),
				format!("function tb2028_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 570) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2028_{i}();"),
				if i % 5 == 0 {
					format!("function bad2028_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds2028_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [p, q] = [m + 206, n + 207]; return p * q; }} ds2028_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2028_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2034_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2034_2034;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 701) + 1;
			let b = (next() % 577) + 1;
			let programs = [
				format!("function cf2034_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 287 === 0) s += k; else continue; }} return s + {a}; }} cf2034_{i}({b});"),
				format!("function cl2034_{i}(x = {a}) {{ let g = (y) => x * 287 + y + {b}; return g(288); }} cl2034_{i}();"),
				format!("function tb2034_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 576) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2034_{i}();"),
				if i % 5 == 0 {
					format!("function bad2034_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds2034_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, s] = [p + 208, q + 209]; return r * s; }} ds2034_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2034_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2040_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2040_2040;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 709) + 1;
			let b = (next() % 587) + 1;
			let programs = [
				format!("function cf2040_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 289 === 0) s += k; else continue; }} return s + {a}; }} cf2040_{i}({b});"),
				format!("function cl2040_{i}(x = {a}) {{ let g = (y) => x * 289 + y + {b}; return g(290); }} cl2040_{i}();"),
				format!("function tb2040_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 586) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2040_{i}();"),
				if i % 5 == 0 {
					format!("function bad2040_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds2040_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [t, u] = [r + 210, s + 211]; return t * u; }} ds2040_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2040_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2046_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2046_2046;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 719) + 1;
			let b = (next() % 593) + 1;
			let programs = [
				format!("function cf2046_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 291 === 0) s += k; else continue; }} return s + {a}; }} cf2046_{i}({b});"),
				format!("function cl2046_{i}(x = {a}) {{ let g = (y) => x * 291 + y + {b}; return g(292); }} cl2046_{i}();"),
				format!("function tb2046_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 592) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2046_{i}();"),
				if i % 5 == 0 {
					format!("function bad2046_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds2046_{i}() {{ let {{ t, u }} = {{ t: {a}, u: {b} }}; let [v, w] = [t + 212, u + 213]; return v * w; }} ds2046_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2046_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2052_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2052_2052;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 727) + 1;
			let b = (next() % 599) + 1;
			let programs = [
				format!("function cf2052_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 293 === 0) s += k; else continue; }} return s + {a}; }} cf2052_{i}({b});"),
				format!("function cl2052_{i}(x = {a}) {{ let g = (y) => x * 293 + y + {b}; return g(294); }} cl2052_{i}();"),
				format!("function tb2052_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 598) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2052_{i}();"),
				if i % 5 == 0 {
					format!("function bad2052_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds2052_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 214, w + 215]; return x * y; }} ds2052_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2052_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2058_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2058_2058;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 733) + 1;
			let b = (next() % 601) + 1;
			let programs = [
				format!("function cf2058_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 295 === 0) s += k; else continue; }} return s + {a}; }} cf2058_{i}({b});"),
				format!("function cl2058_{i}(x = {a}) {{ let g = (y) => x * 295 + y + {b}; return g(296); }} cl2058_{i}();"),
				format!("function tb2058_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 600) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2058_{i}();"),
				if i % 5 == 0 {
					format!("function bad2058_{i}() {{ let {{ x = {a} = {{ x: {b} /* trunc")
				} else {
					format!("function ds2058_{i}() {{ let {{ x, y }} = {{ x: {a}, y: {b} }}; let [z, a] = [x + 216, y + 217]; return z * a; }} ds2058_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2058_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2064_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2064_2064;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 739) + 1;
			let b = (next() % 607) + 1;
			let programs = [
				format!("function cf2064_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 297 === 0) s += k; else continue; }} return s + {a}; }} cf2064_{i}({b});"),
				format!("function cl2064_{i}(x = {a}) {{ let g = (y) => x * 297 + y + {b}; return g(298); }} cl2064_{i}();"),
				format!("function tb2064_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 606) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2064_{i}();"),
				if i % 5 == 0 {
					format!("function bad2064_{i}() {{ let {{ z = {a} = {{ z: {b} /* trunc")
				} else {
					format!("function ds2064_{i}() {{ let {{ z, a }} = {{ z: {a}, a: {b} }}; let [b, c] = [z + 218, a + 219]; return b * c; }} ds2064_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2064_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2070_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2070_2070;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 743) + 1;
			let b = (next() % 613) + 1;
			let programs = [
				format!("function cf2070_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 299 === 0) s += k; else continue; }} return s + {a}; }} cf2070_{i}({b});"),
				format!("function cl2070_{i}(x = {a}) {{ let g = (y) => x * 299 + y + {b}; return g(300); }} cl2070_{i}();"),
				format!("function tb2070_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 612) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2070_{i}();"),
				if i % 5 == 0 {
					format!("function bad2070_{i}() {{ let {{ b = {a} = {{ b: {b} /* trunc")
				} else {
					format!("function ds2070_{i}() {{ let {{ b, c }} = {{ b: {a}, c: {b} }}; let [d, e] = [b + 220, c + 221]; return d * e; }} ds2070_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2070_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2076_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2076_2076;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 751) + 1;
			let b = (next() % 617) + 1;
			let programs = [
				format!("function cf2076_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 307 === 0) s += k; else continue; }} return s + {a}; }} cf2076_{i}({b});"),
				format!("function cl2076_{i}(x = {a}) {{ let g = (y) => x * 307 + y + {b}; return g(308); }} cl2076_{i}();"),
				format!("function tb2076_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 616) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2076_{i}();"),
				if i % 5 == 0 {
					format!("function bad2076_{i}() {{ let {{ d = {a} = {{ d: {b} /* trunc")
				} else {
					format!("function ds2076_{i}() {{ let {{ d, e }} = {{ d: {a}, e: {b} }}; let [f, g] = [d + 222, e + 223]; return f * g; }} ds2076_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2076_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2082_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2082_2082;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 757) + 1;
			let b = (next() % 619) + 1;
			let programs = [
				format!("function cf2082_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 311 === 0) s += k; else continue; }} return s + {a}; }} cf2082_{i}({b});"),
				format!("function cl2082_{i}(x = {a}) {{ let g = (y) => x * 311 + y + {b}; return g(312); }} cl2082_{i}();"),
				format!("function tb2082_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 618) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2082_{i}();"),
				if i % 5 == 0 {
					format!("function bad2082_{i}() {{ let {{ f = {a} = {{ f: {b} /* trunc")
				} else {
					format!("function ds2082_{i}() {{ let {{ f, g }} = {{ f: {a}, g: {b} }}; let [h, j] = [f + 224, g + 225]; return h * j; }} ds2082_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2082_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2088_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2088_2088;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 761) + 1;
			let b = (next() % 631) + 1;
			let programs = [
				format!("function cf2088_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 313 === 0) s += k; else continue; }} return s + {a}; }} cf2088_{i}({b});"),
				format!("function cl2088_{i}(x = {a}) {{ let g = (y) => x * 313 + y + {b}; return g(314); }} cl2088_{i}();"),
				format!("function tb2088_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 630) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2088_{i}();"),
				if i % 5 == 0 {
					format!("function bad2088_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds2088_{i}() {{ let {{ h, j }} = {{ h: {a}, j: {b} }}; let [k, m] = [h + 226, j + 227]; return k * m; }} ds2088_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2088_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2094_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2094_2094;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 769) + 1;
			let b = (next() % 641) + 1;
			let programs = [
				format!("function cf2094_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 317 === 0) s += k; else continue; }} return s + {a}; }} cf2094_{i}({b});"),
				format!("function cl2094_{i}(x = {a}) {{ let g = (y) => x * 317 + y + {b}; return g(318); }} cl2094_{i}();"),
				format!("function tb2094_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 640) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2094_{i}();"),
				if i % 5 == 0 {
					format!("function bad2094_{i}() {{ let {{ k = {a} = {{ k: {b} /* trunc")
				} else {
					format!("function ds2094_{i}() {{ let {{ k, m }} = {{ k: {a}, m: {b} }}; let [n, p] = [k + 228, m + 229]; return n * p; }} ds2094_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2094_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2100_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2100_2100;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 773) + 1;
			let b = (next() % 643) + 1;
			let programs = [
				format!("function cf2100_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 331 === 0) s += k; else continue; }} return s + {a}; }} cf2100_{i}({b});"),
				format!("function cl2100_{i}(x = {a}) {{ let g = (y) => x * 331 + y + {b}; return g(332); }} cl2100_{i}();"),
				format!("function tb2100_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 642) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2100_{i}();"),
				if i % 5 == 0 {
					format!("function bad2100_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds2100_{i}() {{ let {{ m, n }} = {{ m: {a}, n: {b} }}; let [p, q] = [m + 230, n + 231]; return p * q; }} ds2100_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2100_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2106_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2106_2106;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 787) + 1;
			let b = (next() % 647) + 1;
			let programs = [
				format!("function cf2106_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 337 === 0) s += k; else continue; }} return s + {a}; }} cf2106_{i}({b});"),
				format!("function cl2106_{i}(x = {a}) {{ let g = (y) => x * 337 + y + {b}; return g(338); }} cl2106_{i}();"),
				format!("function tb2106_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 646) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2106_{i}();"),
				if i % 5 == 0 {
					format!("function bad2106_{i}() {{ let {{ n = {a} = {{ n: {b} /* trunc")
				} else {
					format!("function ds2106_{i}() {{ let {{ n, p }} = {{ n: {a}, p: {b} }}; let [q, r] = [n + 232, p + 233]; return q * r; }} ds2106_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2106_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2112_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2112_2112;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 797) + 1;
			let b = (next() % 653) + 1;
			let programs = [
				format!("function cf2112_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 347 === 0) s += k; else continue; }} return s + {a}; }} cf2112_{i}({b});"),
				format!("function cl2112_{i}(x = {a}) {{ let g = (y) => x * 347 + y + {b}; return g(348); }} cl2112_{i}();"),
				format!("function tb2112_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 652) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2112_{i}();"),
				if i % 5 == 0 {
					format!("function bad2112_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds2112_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, s] = [p + 234, q + 235]; return r * s; }} ds2112_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2112_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2118_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2118_2118;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 809) + 1;
			let b = (next() % 659) + 1;
			let programs = [
				format!("function cf2118_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 349 === 0) s += k; else continue; }} return s + {a}; }} cf2118_{i}({b});"),
				format!("function cl2118_{i}(x = {a}) {{ let g = (y) => x * 349 + y + {b}; return g(350); }} cl2118_{i}();"),
				format!("function tb2118_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 658) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2118_{i}();"),
				if i % 5 == 0 {
					format!("function bad2118_{i}() {{ let {{ q = {a} = {{ q: {b} /* trunc")
				} else {
					format!("function ds2118_{i}() {{ let {{ q, r }} = {{ q: {a}, r: {b} }}; let [s, t] = [q + 236, r + 237]; return s * t; }} ds2118_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2118_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2124_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2124_2124;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 811) + 1;
			let b = (next() % 661) + 1;
			let programs = [
				format!("function cf2124_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 353 === 0) s += k; else continue; }} return s + {a}; }} cf2124_{i}({b});"),
				format!("function cl2124_{i}(x = {a}) {{ let g = (y) => x * 353 + y + {b}; return g(354); }} cl2124_{i}();"),
				format!("function tb2124_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 660) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2124_{i}();"),
				if i % 5 == 0 {
					format!("function bad2124_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds2124_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [t, u] = [r + 238, s + 239]; return t * u; }} ds2124_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2124_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2130_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2130_2130;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 821) + 1;
			let b = (next() % 673) + 1;
			let programs = [
				format!("function cf2130_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 359 === 0) s += k; else continue; }} return s + {a}; }} cf2130_{i}({b});"),
				format!("function cl2130_{i}(x = {a}) {{ let g = (y) => x * 359 + y + {b}; return g(360); }} cl2130_{i}();"),
				format!("function tb2130_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 672) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2130_{i}();"),
				if i % 5 == 0 {
					format!("function bad2130_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds2130_{i}() {{ let {{ s, t }} = {{ s: {a}, t: {b} }}; let [u, v] = [s + 240, t + 241]; return u * v; }} ds2130_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2130_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2136_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2136_2136;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 823) + 1;
			let b = (next() % 677) + 1;
			let programs = [
				format!("function cf2136_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 367 === 0) s += k; else continue; }} return s + {a}; }} cf2136_{i}({b});"),
				format!("function cl2136_{i}(x = {a}) {{ let g = (y) => x * 367 + y + {b}; return g(368); }} cl2136_{i}();"),
				format!("function tb2136_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 676) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2136_{i}();"),
				if i % 5 == 0 {
					format!("function bad2136_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds2136_{i}() {{ let {{ t, u }} = {{ t: {a}, u: {b} }}; let [v, w] = [t + 242, u + 243]; return v * w; }} ds2136_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2136_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2142_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2142_2142;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 827) + 1;
			let b = (next() % 683) + 1;
			let programs = [
				format!("function cf2142_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 373 === 0) s += k; else continue; }} return s + {a}; }} cf2142_{i}({b});"),
				format!("function cl2142_{i}(x = {a}) {{ let g = (y) => x * 373 + y + {b}; return g(374); }} cl2142_{i}();"),
				format!("function tb2142_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 682) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2142_{i}();"),
				if i % 5 == 0 {
					format!("function bad2142_{i}() {{ let {{ u = {a} = {{ u: {b} /* trunc")
				} else {
					format!("function ds2142_{i}() {{ let {{ u, v }} = {{ u: {a}, v: {b} }}; let [w, x] = [u + 244, v + 245]; return w * x; }} ds2142_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2142_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2148_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2148_2148;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 829) + 1;
			let b = (next() % 691) + 1;
			let programs = [
				format!("function cf2148_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 379 === 0) s += k; else continue; }} return s + {a}; }} cf2148_{i}({b});"),
				format!("function cl2148_{i}(x = {a}) {{ let g = (y) => x * 379 + y + {b}; return g(380); }} cl2148_{i}();"),
				format!("function tb2148_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 690) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2148_{i}();"),
				if i % 5 == 0 {
					format!("function bad2148_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds2148_{i}() {{ let {{ w, x }} = {{ w: {a}, x: {b} }}; let [y, z] = [w + 246, x + 247]; return y * z; }} ds2148_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2148_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2154_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2154_2154;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 839) + 1;
			let b = (next() % 701) + 1;
			let programs = [
				format!("function cf2154_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 383 === 0) s += k; else continue; }} return s + {a}; }} cf2154_{i}({b});"),
				format!("function cl2154_{i}(x = {a}) {{ let g = (y) => x * 383 + y + {b}; return g(384); }} cl2154_{i}();"),
				format!("function tb2154_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 700) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2154_{i}();"),
				if i % 5 == 0 {
					format!("function bad2154_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds2154_{i}() {{ let {{ y, z }} = {{ y: {a}, z: {b} }}; let [a, b] = [y + 248, z + 249]; return a * b; }} ds2154_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2154_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2160_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2160_2160;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 853) + 1;
			let b = (next() % 709) + 1;
			let programs = [
				format!("function cf2160_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 389 === 0) s += k; else continue; }} return s + {a}; }} cf2160_{i}({b});"),
				format!("function cl2160_{i}(x = {a}) {{ let g = (y) => x * 389 + y + {b}; return g(390); }} cl2160_{i}();"),
				format!("function tb2160_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 708) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2160_{i}();"),
				if i % 5 == 0 {
					format!("function bad2160_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds2160_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 250, b + 251]; return c * d; }} ds2160_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2160_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2166_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2166_2166;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 857) + 1;
			let b = (next() % 719) + 1;
			let programs = [
				format!("function cf2166_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 397 === 0) s += k; else continue; }} return s + {a}; }} cf2166_{i}({b});"),
				format!("function cl2166_{i}(x = {a}) {{ let g = (y) => x * 397 + y + {b}; return g(398); }} cl2166_{i}();"),
				format!("function tb2166_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 718) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2166_{i}();"),
				if i % 5 == 0 {
					format!("function bad2166_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds2166_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [e, f] = [c + 252, d + 253]; return e * f; }} ds2166_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2166_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2172_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2172_2172;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 859) + 1;
			let b = (next() % 727) + 1;
			let programs = [
				format!("function cf2172_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 401 === 0) s += k; else continue; }} return s + {a}; }} cf2172_{i}({b});"),
				format!("function cl2172_{i}(x = {a}) {{ let g = (y) => x * 401 + y + {b}; return g(402); }} cl2172_{i}();"),
				format!("function tb2172_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 726) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2172_{i}();"),
				if i % 5 == 0 {
					format!("function bad2172_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds2172_{i}() {{ let {{ e, f }} = {{ e: {a}, f: {b} }}; let [g, h] = [e + 254, f + 255]; return g * h; }} ds2172_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2172_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2178_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2178_2178;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 863) + 1;
			let b = (next() % 733) + 1;
			let programs = [
				format!("function cf2178_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 409 === 0) s += k; else continue; }} return s + {a}; }} cf2178_{i}({b});"),
				format!("function cl2178_{i}(x = {a}) {{ let g = (y) => x * 409 + y + {b}; return g(410); }} cl2178_{i}();"),
				format!("function tb2178_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 732) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2178_{i}();"),
				if i % 5 == 0 {
					format!("function bad2178_{i}() {{ let {{ f = {a} = {{ f: {b} /* trunc")
				} else {
					format!("function ds2178_{i}() {{ let {{ f, g }} = {{ f: {a}, g: {b} }}; let [h, j] = [f + 256, g + 257]; return h * j; }} ds2178_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2178_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2184_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2184_2184;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 877) + 1;
			let b = (next() % 739) + 1;
			let programs = [
				format!("function cf2184_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 419 === 0) s += k; else continue; }} return s + {a}; }} cf2184_{i}({b});"),
				format!("function cl2184_{i}(x = {a}) {{ let g = (y) => x * 419 + y + {b}; return g(420); }} cl2184_{i}();"),
				format!("function tb2184_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 738) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2184_{i}();"),
				if i % 5 == 0 {
					format!("function bad2184_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds2184_{i}() {{ let {{ h, j }} = {{ h: {a}, j: {b} }}; let [m, p] = [h + 258, j + 259]; return m * p; }} ds2184_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2184_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2190_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2190_2190;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 881) + 1;
			let b = (next() % 743) + 1;
			let programs = [
				format!("function cf2190_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 421 === 0) s += k; else continue; }} return s + {a}; }} cf2190_{i}({b});"),
				format!("function cl2190_{i}(x = {a}) {{ let g = (y) => x * 421 + y + {b}; return g(422); }} cl2190_{i}();"),
				format!("function tb2190_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 742) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2190_{i}();"),
				if i % 5 == 0 {
					format!("function bad2190_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds2190_{i}() {{ let {{ m, p }} = {{ m: {a}, p: {b} }}; let [q, r] = [m + 260, p + 261]; return q * r; }} ds2190_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2190_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2196_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2196_2196;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 883) + 1;
			let b = (next() % 751) + 1;
			let programs = [
				format!("function cf2196_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 431 === 0) s += k; else continue; }} return s + {a}; }} cf2196_{i}({b});"),
				format!("function cl2196_{i}(x = {a}) {{ let g = (y) => x * 431 + y + {b}; return g(432); }} cl2196_{i}();"),
				format!("function tb2196_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 750) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2196_{i}();"),
				if i % 5 == 0 {
					format!("function bad2196_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds2196_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [t, v] = [r + 262, s + 263]; return t * v; }} ds2196_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2196_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2202_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2202_2202;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 887) + 1;
			let b = (next() % 757) + 1;
			let programs = [
				format!("function cf2202_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 433 === 0) s += k; else continue; }} return s + {a}; }} cf2202_{i}({b});"),
				format!("function cl2202_{i}(x = {a}) {{ let g = (y) => x * 433 + y + {b}; return g(434); }} cl2202_{i}();"),
				format!("function tb2202_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 756) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2202_{i}();"),
				if i % 5 == 0 {
					format!("function bad2202_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds2202_{i}() {{ let {{ s, t }} = {{ s: {a}, t: {b} }}; let [u, v] = [s + 264, t + 265]; return u * v; }} ds2202_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2202_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2208_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2208_2208;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 907) + 1;
			let b = (next() % 761) + 1;
			let programs = [
				format!("function cf2208_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 439 === 0) s += k; else continue; }} return s + {a}; }} cf2208_{i}({b});"),
				format!("function cl2208_{i}(x = {a}) {{ let g = (y) => x * 439 + y + {b}; return g(440); }} cl2208_{i}();"),
				format!("function tb2208_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 760) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2208_{i}();"),
				if i % 5 == 0 {
					format!("function bad2208_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds2208_{i}() {{ let {{ w, x }} = {{ w: {a}, x: {b} }}; let [y, z] = [w + 266, x + 267]; return y * z; }} ds2208_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2208_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2214_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2214_2214;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 911) + 1;
			let b = (next() % 769) + 1;
			let programs = [
				format!("function cf2214_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 443 === 0) s += k; else continue; }} return s + {a}; }} cf2214_{i}({b});"),
				format!("function cl2214_{i}(x = {a}) {{ let g = (y) => x * 443 + y + {b}; return g(444); }} cl2214_{i}();"),
				format!("function tb2214_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 768) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2214_{i}();"),
				if i % 5 == 0 {
					format!("function bad2214_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds2214_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 268, b + 269]; return c * d; }} ds2214_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2214_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2220_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2220_2220;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 919) + 1;
			let b = (next() % 773) + 1;
			let programs = [
				format!("function cf2220_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 449 === 0) s += k; else continue; }} return s + {a}; }} cf2220_{i}({b});"),
				format!("function cl2220_{i}(x = {a}) {{ let g = (y) => x * 449 + y + {b}; return g(450); }} cl2220_{i}();"),
				format!("function tb2220_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 772) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2220_{i}();"),
				if i % 5 == 0 {
					format!("function bad2220_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds2220_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [e, f] = [c + 270, d + 271]; return e * f; }} ds2220_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2220_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2226_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2226_2226;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 929) + 1;
			let b = (next() % 787) + 1;
			let programs = [
				format!("function cf2226_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 457 === 0) s += k; else continue; }} return s + {a}; }} cf2226_{i}({b});"),
				format!("function cl2226_{i}(x = {a}) {{ let g = (y) => x * 457 + y + {b}; return g(458); }} cl2226_{i}();"),
				format!("function tb2226_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 786) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2226_{i}();"),
				if i % 5 == 0 {
					format!("function bad2226_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds2226_{i}() {{ let {{ e, f }} = {{ e: {a}, f: {b} }}; let [g, h] = [e + 272, f + 273]; return g * h; }} ds2226_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2226_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2232_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2232_2232;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 937) + 1;
			let b = (next() % 797) + 1;
			let programs = [
				format!("function cf2232_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 461 === 0) s += k; else continue; }} return s + {a}; }} cf2232_{i}({b});"),
				format!("function cl2232_{i}(x = {a}) {{ let g = (y) => x * 461 + y + {b}; return g(462); }} cl2232_{i}();"),
				format!("function tb2232_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 796) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2232_{i}();"),
				if i % 5 == 0 {
					format!("function bad2232_{i}() {{ let {{ g = {a} = {{ g: {b} /* trunc")
				} else {
					format!("function ds2232_{i}() {{ let {{ g, h }} = {{ g: {a}, h: {b} }}; let [j, m] = [g + 274, h + 275]; return j * m; }} ds2232_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2232_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2238_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2238_2238;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 941) + 1;
			let b = (next() % 809) + 1;
			let programs = [
				format!("function cf2238_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 463 === 0) s += k; else continue; }} return s + {a}; }} cf2238_{i}({b});"),
				format!("function cl2238_{i}(x = {a}) {{ let g = (y) => x * 463 + y + {b}; return g(464); }} cl2238_{i}();"),
				format!("function tb2238_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 808) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2238_{i}();"),
				if i % 5 == 0 {
					format!("function bad2238_{i}() {{ let {{ j = {a} = {{ j: {b} /* trunc")
				} else {
					format!("function ds2238_{i}() {{ let {{ j, m }} = {{ j: {a}, m: {b} }}; let [p, q] = [j + 276, m + 277]; return p * q; }} ds2238_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2238_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2244_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2244_2244;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 947) + 1;
			let b = (next() % 811) + 1;
			let programs = [
				format!("function cf2244_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 467 === 0) s += k; else continue; }} return s + {a}; }} cf2244_{i}({b});"),
				format!("function cl2244_{i}(x = {a}) {{ let g = (y) => x * 467 + y + {b}; return g(468); }} cl2244_{i}();"),
				format!("function tb2244_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 810) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2244_{i}();"),
				if i % 5 == 0 {
					format!("function bad2244_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds2244_{i}() {{ let {{ p, q }} = {{ p: {a}, q: {b} }}; let [r, s] = [p + 278, q + 279]; return r * s; }} ds2244_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2244_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2250_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2250_2250;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 953) + 1;
			let b = (next() % 821) + 1;
			let programs = [
				format!("function cf2250_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 479 === 0) s += k; else continue; }} return s + {a}; }} cf2250_{i}({b});"),
				format!("function cl2250_{i}(x = {a}) {{ let g = (y) => x * 479 + y + {b}; return g(480); }} cl2250_{i}();"),
				format!("function tb2250_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 820) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2250_{i}();"),
				if i % 5 == 0 {
					format!("function bad2250_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds2250_{i}() {{ let {{ r, s }} = {{ r: {a}, s: {b} }}; let [t, u] = [r + 280, s + 281]; return t * u; }} ds2250_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2250_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2256_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2256_2256;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 967) + 1;
			let b = (next() % 823) + 1;
			let programs = [
				format!("function cf2256_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 487 === 0) s += k; else continue; }} return s + {a}; }} cf2256_{i}({b});"),
				format!("function cl2256_{i}(x = {a}) {{ let g = (y) => x * 487 + y + {b}; return g(488); }} cl2256_{i}();"),
				format!("function tb2256_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 822) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2256_{i}();"),
				if i % 5 == 0 {
					format!("function bad2256_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds2256_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 282, w + 283]; return x * y; }} ds2256_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2256_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2262_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2262_2262;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 971) + 1;
			let b = (next() % 827) + 1;
			let programs = [
				format!("function cf2262_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 491 === 0) s += k; else continue; }} return s + {a}; }} cf2262_{i}({b});"),
				format!("function cl2262_{i}(x = {a}) {{ let g = (y) => x * 491 + y + {b}; return g(492); }} cl2262_{i}();"),
				format!("function tb2262_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 826) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2262_{i}();"),
				if i % 5 == 0 {
					format!("function bad2262_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds2262_{i}() {{ let {{ y, z }} = {{ y: {a}, z: {b} }}; let [a, b] = [y + 284, z + 285]; return a * b; }} ds2262_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2262_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2268_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2268_2268;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 977) + 1;
			let b = (next() % 829) + 1;
			let programs = [
				format!("function cf2268_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 499 === 0) s += k; else continue; }} return s + {a}; }} cf2268_{i}({b});"),
				format!("function cl2268_{i}(x = {a}) {{ let g = (y) => x * 499 + y + {b}; return g(500); }} cl2268_{i}();"),
				format!("function tb2268_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 828) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2268_{i}();"),
				if i % 5 == 0 {
					format!("function bad2268_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds2268_{i}() {{ let {{ c, d }} = {{ c: {a}, d: {b} }}; let [e, f] = [c + 286, d + 287]; return e * f; }} ds2268_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2268_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2274_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2274_2274;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 983) + 1;
			let b = (next() % 839) + 1;
			let programs = [
				format!("function cf2274_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 503 === 0) s += k; else continue; }} return s + {a}; }} cf2274_{i}({b});"),
				format!("function cl2274_{i}(x = {a}) {{ let g = (y) => x * 503 + y + {b}; return g(504); }} cl2274_{i}();"),
				format!("function tb2274_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 838) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2274_{i}();"),
				if i % 5 == 0 {
					format!("function bad2274_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds2274_{i}() {{ let {{ h, j }} = {{ h: {a}, j: {b} }}; let [m, p] = [h + 288, j + 289]; return m * p; }} ds2274_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2274_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2280_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2280_2280;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 991) + 1;
			let b = (next() % 853) + 1;
			let programs = [
				format!("function cf2280_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 509 === 0) s += k; else continue; }} return s + {a}; }} cf2280_{i}({b});"),
				format!("function cl2280_{i}(x = {a}) {{ let g = (y) => x * 509 + y + {b}; return g(510); }} cl2280_{i}();"),
				format!("function tb2280_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 852) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2280_{i}();"),
				if i % 5 == 0 {
					format!("function bad2280_{i}() {{ let {{ k = {a} = {{ k: {b} /* trunc")
				} else {
					format!("function ds2280_{i}() {{ let {{ k, m }} = {{ k: {a}, m: {b} }}; let [n, p] = [k + 290, m + 291]; return n * p; }} ds2280_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2280_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2286_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2286_2286;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 997) + 1;
			let b = (next() % 857) + 1;
			let programs = [
				format!("function cf2286_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 521 === 0) s += k; else continue; }} return s + {a}; }} cf2286_{i}({b});"),
				format!("function cl2286_{i}(x = {a}) {{ let g = (y) => x * 521 + y + {b}; return g(522); }} cl2286_{i}();"),
				format!("function tb2286_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 856) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2286_{i}();"),
				if i % 5 == 0 {
					format!("function bad2286_{i}() {{ let {{ q = {a} = {{ q: {b} /* trunc")
				} else {
					format!("function ds2286_{i}() {{ let {{ q, r }} = {{ q: {a}, r: {b} }}; let [s, t] = [q + 292, r + 293]; return s * t; }} ds2286_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2286_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2292_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2292_2292;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1009) + 1;
			let b = (next() % 859) + 1;
			let programs = [
				format!("function cf2292_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 523 === 0) s += k; else continue; }} return s + {a}; }} cf2292_{i}({b});"),
				format!("function cl2292_{i}(x = {a}) {{ let g = (y) => x * 523 + y + {b}; return g(524); }} cl2292_{i}();"),
				format!("function tb2292_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 858) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2292_{i}();"),
				if i % 5 == 0 {
					format!("function bad2292_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds2292_{i}() {{ let {{ t, u }} = {{ t: {a}, u: {b} }}; let [v, w] = [t + 294, u + 295]; return v * w; }} ds2292_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2292_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2298_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2298_2298;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1013) + 1;
			let b = (next() % 863) + 1;
			let programs = [
				format!("function cf2298_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 541 === 0) s += k; else continue; }} return s + {a}; }} cf2298_{i}({b});"),
				format!("function cl2298_{i}(x = {a}) {{ let g = (y) => x * 541 + y + {b}; return g(542); }} cl2298_{i}();"),
				format!("function tb2298_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 862) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2298_{i}();"),
				if i % 5 == 0 {
					format!("function bad2298_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds2298_{i}() {{ let {{ w, x }} = {{ w: {a}, x: {b} }}; let [y, z] = [w + 296, x + 297]; return y * z; }} ds2298_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2298_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2304_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2304_2304;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1019) + 1;
			let b = (next() % 877) + 1;
			let programs = [
				format!("function cf2304_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 547 === 0) s += k; else continue; }} return s + {a}; }} cf2304_{i}({b});"),
				format!("function cl2304_{i}(x = {a}) {{ let g = (y) => x * 547 + y + {b}; return g(548); }} cl2304_{i}();"),
				format!("function tb2304_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 876) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2304_{i}();"),
				if i % 5 == 0 {
					format!("function bad2304_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds2304_{i}() {{ let {{ a, b }} = {{ a: {a}, b: {b} }}; let [c, d] = [a + 298, b + 299]; return c * d; }} ds2304_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2304_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2310_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2310_2310;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1021) + 1;
			let b = (next() % 881) + 1;
			let programs = [
				format!("function cf2310_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 557 === 0) s += k; else continue; }} return s + {a}; }} cf2310_{i}({b});"),
				format!("function cl2310_{i}(x = {a}) {{ let g = (y) => x * 557 + y + {b}; return g(558); }} cl2310_{i}();"),
				format!("function tb2310_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 880) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2310_{i}();"),
				if i % 5 == 0 {
					format!("function bad2310_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds2310_{i}() {{ let {{ e, f }} = {{ e: {a}, f: {b} }}; let [g, h] = [e + 300, f + 301]; return g * h; }} ds2310_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2310_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2316_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2316_2316;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1031) + 1;
			let b = (next() % 883) + 1;
			let programs = [
				format!("function cf2316_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 563 === 0) s += k; else continue; }} return s + {a}; }} cf2316_{i}({b});"),
				format!("function cl2316_{i}(x = {a}) {{ let g = (y) => x * 563 + y + {b}; return g(564); }} cl2316_{i}();"),
				format!("function tb2316_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 882) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2316_{i}();"),
				if i % 5 == 0 {
					format!("function bad2316_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds2316_{i}() {{ let {{ h, j }} = {{ h: {a}, j: {b} }}; let [m, p] = [h + 302, j + 303]; return m * p; }} ds2316_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2316_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2322_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2322_2322;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1033) + 1;
			let b = (next() % 887) + 1;
			let programs = [
				format!("function cf2322_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 569 === 0) s += k; else continue; }} return s + {a}; }} cf2322_{i}({b});"),
				format!("function cl2322_{i}(x = {a}) {{ let g = (y) => x * 569 + y + {b}; return g(570); }} cl2322_{i}();"),
				format!("function tb2322_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 886) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2322_{i}();"),
				if i % 5 == 0 {
					format!("function bad2322_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds2322_{i}() {{ let {{ m, p }} = {{ m: {a}, p: {b} }}; let [q, r] = [m + 304, p + 305]; return q * r; }} ds2322_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2322_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2328_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2328_2328;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1039) + 1;
			let b = (next() % 893) + 1;
			let programs = [
				format!("function cf2328_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 571 === 0) s += k; else continue; }} return s + {a}; }} cf2328_{i}({b});"),
				format!("function cl2328_{i}(x = {a}) {{ let g = (y) => x * 571 + y + {b}; return g(572); }} cl2328_{i}();"),
				format!("function tb2328_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 892) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2328_{i}();"),
				if i % 5 == 0 {
					format!("function bad2328_{i}() {{ let {{ n = {a} = {{ n: {b} /* trunc")
				} else {
					format!("function ds2328_{i}() {{ let {{ n, q }} = {{ n: {a}, q: {b} }}; let [r, s] = [n + 306, q + 307]; return r * s; }} ds2328_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2328_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2334_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2334_2334;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1049) + 1;
			let b = (next() % 899) + 1;
			let programs = [
				format!("function cf2334_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 577 === 0) s += k; else continue; }} return s + {a}; }} cf2334_{i}({b});"),
				format!("function cl2334_{i}(x = {a}) {{ let g = (y) => x * 577 + y + {b}; return g(578); }} cl2334_{i}();"),
				format!("function tb2334_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 898) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2334_{i}();"),
				if i % 5 == 0 {
					format!("function bad2334_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds2334_{i}() {{ let {{ p, r }} = {{ p: {a}, r: {b} }}; let [s, t] = [p + 308, r + 309]; return s * t; }} ds2334_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2334_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2340_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2340_2340;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1051) + 1;
			let b = (next() % 907) + 1;
			let programs = [
				format!("function cf2340_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 587 === 0) s += k; else continue; }} return s + {a}; }} cf2340_{i}({b});"),
				format!("function cl2340_{i}(x = {a}) {{ let g = (y) => x * 587 + y + {b}; return g(588); }} cl2340_{i}();"),
				format!("function tb2340_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 906) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2340_{i}();"),
				if i % 5 == 0 {
					format!("function bad2340_{i}() {{ let {{ q = {a} = {{ q: {b} /* trunc")
				} else {
					format!("function ds2340_{i}() {{ let {{ q, s }} = {{ q: {a}, s: {b} }}; let [t, u] = [q + 310, s + 311]; return t * u; }} ds2340_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2340_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2346_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2346_2346;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1061) + 1;
			let b = (next() % 911) + 1;
			let programs = [
				format!("function cf2346_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 593 === 0) s += k; else continue; }} return s + {a}; }} cf2346_{i}({b});"),
				format!("function cl2346_{i}(x = {a}) {{ let g = (y) => x * 593 + y + {b}; return g(594); }} cl2346_{i}();"),
				format!("function tb2346_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 910) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2346_{i}();"),
				if i % 5 == 0 {
					format!("function bad2346_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds2346_{i}() {{ let {{ r, t }} = {{ r: {a}, t: {b} }}; let [u, v] = [r + 312, t + 313]; return u * v; }} ds2346_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2346_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2352_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2352_2352;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1063) + 1;
			let b = (next() % 919) + 1;
			let programs = [
				format!("function cf2352_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 599 === 0) s += k; else continue; }} return s + {a}; }} cf2352_{i}({b});"),
				format!("function cl2352_{i}(x = {a}) {{ let g = (y) => x * 599 + y + {b}; return g(600); }} cl2352_{i}();"),
				format!("function tb2352_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 918) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2352_{i}();"),
				if i % 5 == 0 {
					format!("function bad2352_{i}() {{ let {{ s = {a} = {{ s: {b} /* trunc")
				} else {
					format!("function ds2352_{i}() {{ let {{ s, u }} = {{ s: {a}, u: {b} }}; let [v, w] = [s + 314, u + 315]; return v * w; }} ds2352_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2352_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2358_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2358_2358;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1069) + 1;
			let b = (next() % 929) + 1;
			let programs = [
				format!("function cf2358_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 601 === 0) s += k; else continue; }} return s + {a}; }} cf2358_{i}({b});"),
				format!("function cl2358_{i}(x = {a}) {{ let g = (y) => x * 601 + y + {b}; return g(602); }} cl2358_{i}();"),
				format!("function tb2358_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 928) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2358_{i}();"),
				if i % 5 == 0 {
					format!("function bad2358_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds2358_{i}() {{ let {{ t, v }} = {{ t: {a}, v: {b} }}; let [w, x] = [t + 316, v + 317]; return w * x; }} ds2358_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2358_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2364_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2364_2364;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1087) + 1;
			let b = (next() % 937) + 1;
			let programs = [
				format!("function cf2364_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 607 === 0) s += k; else continue; }} return s + {a}; }} cf2364_{i}({b});"),
				format!("function cl2364_{i}(x = {a}) {{ let g = (y) => x * 607 + y + {b}; return g(608); }} cl2364_{i}();"),
				format!("function tb2364_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 936) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2364_{i}();"),
				if i % 5 == 0 {
					format!("function bad2364_{i}() {{ let {{ v = {a} = {{ v: {b} /* trunc")
				} else {
					format!("function ds2364_{i}() {{ let {{ v, w }} = {{ v: {a}, w: {b} }}; let [x, y] = [v + 318, w + 319]; return x * y; }} ds2364_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2364_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2370_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2370_2370;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1091) + 1;
			let b = (next() % 941) + 1;
			let programs = [
				format!("function cf2370_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 613 === 0) s += k; else continue; }} return s + {a}; }} cf2370_{i}({b});"),
				format!("function cl2370_{i}(x = {a}) {{ let g = (y) => x * 613 + y + {b}; return g(614); }} cl2370_{i}();"),
				format!("function tb2370_{i}() {{ let u = new Uint8ClampedArray([{a}, {b}]); try {{ if ({a} > 940) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2370_{i}();"),
				if i % 5 == 0 {
					format!("function bad2370_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds2370_{i}() {{ let {{ w, y }} = {{ w: {a}, y: {b} }}; let [z, a] = [w + 320, y + 321]; return z * a; }} ds2370_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2370_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2376_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2376_2376;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1093) + 1;
			let b = (next() % 947) + 1;
			let programs = [
				format!("function cf2376_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 617 === 0) s += k; else continue; }} return s + {a}; }} cf2376_{i}({b});"),
				format!("function cl2376_{i}(x = {a}) {{ let g = (y) => x * 617 + y + {b}; return g(618); }} cl2376_{i}();"),
				format!("function tb2376_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 946) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2376_{i}();"),
				if i % 5 == 0 {
					format!("function bad2376_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds2376_{i}() {{ let {{ y, z }} = {{ y: {a}, z: {b} }}; let [a, b] = [y + 322, z + 323]; return a * b; }} ds2376_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2376_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2382_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2382_2382;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1097) + 1;
			let b = (next() % 953) + 1;
			let programs = [
				format!("function cf2382_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 619 === 0) s += k; else continue; }} return s + {a}; }} cf2382_{i}({b});"),
				format!("function cl2382_{i}(x = {a}) {{ let g = (y) => x * 619 + y + {b}; return g(620); }} cl2382_{i}();"),
				format!("function tb2382_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 952) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2382_{i}();"),
				if i % 5 == 0 {
					format!("function bad2382_{i}() {{ let {{ z = {a} = {{ z: {b} /* trunc")
				} else {
					format!("function ds2382_{i}() {{ let {{ z, b }} = {{ z: {a}, b: {b} }}; let [c, d] = [z + 324, b + 325]; return c * d; }} ds2382_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2382_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2388_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2388_2388;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1103) + 1;
			let b = (next() % 967) + 1;
			let programs = [
				format!("function cf2388_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 631 === 0) s += k; else continue; }} return s + {a}; }} cf2388_{i}({b});"),
				format!("function cl2388_{i}(x = {a}) {{ let g = (y) => x * 631 + y + {b}; return g(632); }} cl2388_{i}();"),
				format!("function tb2388_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 966) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2388_{i}();"),
				if i % 5 == 0 {
					format!("function bad2388_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds2388_{i}() {{ let {{ a, c }} = {{ a: {a}, c: {b} }}; let [d, e] = [a + 326, c + 327]; return d * e; }} ds2388_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2388_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2394_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2394_2394;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1109) + 1;
			let b = (next() % 971) + 1;
			let programs = [
				format!("function cf2394_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 641 === 0) s += k; else continue; }} return s + {a}; }} cf2394_{i}({b});"),
				format!("function cl2394_{i}(x = {a}) {{ let g = (y) => x * 641 + y + {b}; return g(642); }} cl2394_{i}();"),
				format!("function tb2394_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 970) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2394_{i}();"),
				if i % 5 == 0 {
					format!("function bad2394_{i}() {{ let {{ b = {a} = {{ b: {b} /* trunc")
				} else {
					format!("function ds2394_{i}() {{ let {{ b, d }} = {{ b: {a}, d: {b} }}; let [e, f] = [b + 328, d + 329]; return e * f; }} ds2394_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2394_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2400_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2400_2400;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1117) + 1;
			let b = (next() % 977) + 1;
			let programs = [
				format!("function cf2400_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 643 === 0) s += k; else continue; }} return s + {a}; }} cf2400_{i}({b});"),
				format!("function cl2400_{i}(x = {a}) {{ let g = (y) => x * 643 + y + {b}; return g(644); }} cl2400_{i}();"),
				format!("function tb2400_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 976) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2400_{i}();"),
				if i % 5 == 0 {
					format!("function bad2400_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds2400_{i}() {{ let {{ c, e }} = {{ c: {a}, e: {b} }}; let [f, g] = [c + 330, e + 331]; return f * g; }} ds2400_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2400_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2406_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2406_2406;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1123) + 1;
			let b = (next() % 983) + 1;
			let programs = [
				format!("function cf2406_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 647 === 0) s += k; else continue; }} return s + {a}; }} cf2406_{i}({b});"),
				format!("function cl2406_{i}(x = {a}) {{ let g = (y) => x * 647 + y + {b}; return g(648); }} cl2406_{i}();"),
				format!("function tb2406_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 982) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2406_{i}();"),
				if i % 5 == 0 {
					format!("function bad2406_{i}() {{ let {{ d = {a} = {{ d: {b} /* trunc")
				} else {
					format!("function ds2406_{i}() {{ let {{ d, f }} = {{ d: {a}, f: {b} }}; let [g, h] = [d + 332, f + 333]; return g * h; }} ds2406_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2406_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2412_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2412_2412;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1129) + 1;
			let b = (next() % 991) + 1;
			let programs = [
				format!("function cf2412_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 653 === 0) s += k; else continue; }} return s + {a}; }} cf2412_{i}({b});"),
				format!("function cl2412_{i}(x = {a}) {{ let g = (y) => x * 653 + y + {b}; return g(654); }} cl2412_{i}();"),
				format!("function tb2412_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 990) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2412_{i}();"),
				if i % 5 == 0 {
					format!("function bad2412_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds2412_{i}() {{ let {{ e, g }} = {{ e: {a}, g: {b} }}; let [h, j] = [e + 334, g + 335]; return h * j; }} ds2412_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2412_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2418_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2418_2418;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1151) + 1;
			let b = (next() % 997) + 1;
			let programs = [
				format!("function cf2418_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 659 === 0) s += k; else continue; }} return s + {a}; }} cf2418_{i}({b});"),
				format!("function cl2418_{i}(x = {a}) {{ let g = (y) => x * 659 + y + {b}; return g(660); }} cl2418_{i}();"),
				format!("function tb2418_{i}() {{ let u = new Uint8ClampedArray([{a}, {b}]); try {{ if ({a} > 996) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2418_{i}();"),
				if i % 5 == 0 {
					format!("function bad2418_{i}() {{ let {{ f = {a} = {{ f: {b} /* trunc")
				} else {
					format!("function ds2418_{i}() {{ let {{ f, h }} = {{ f: {a}, h: {b} }}; let [j, k] = [f + 336, h + 337]; return j * k; }} ds2418_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2418_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2424_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2424_2424;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1153) + 1;
			let b = (next() % 1009) + 1;
			let programs = [
				format!("function cf2424_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 661 === 0) s += k; else continue; }} return s + {a}; }} cf2424_{i}({b});"),
				format!("function cl2424_{i}(x = {a}) {{ let g = (y) => x * 661 + y + {b}; return g(662); }} cl2424_{i}();"),
				format!("function tb2424_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1008) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2424_{i}();"),
				if i % 5 == 0 {
					format!("function bad2424_{i}() {{ let {{ g = {a} = {{ g: {b} /* trunc")
				} else {
					format!("function ds2424_{i}() {{ let {{ g, j }} = {{ g: {a}, j: {b} }}; let [k, m] = [g + 338, j + 339]; return k * m; }} ds2424_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2424_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2430_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2430_2430;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1163) + 1;
			let b = (next() % 1013) + 1;
			let programs = [
				format!("function cf2430_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 673 === 0) s += k; else continue; }} return s + {a}; }} cf2430_{i}({b});"),
				format!("function cl2430_{i}(x = {a}) {{ let g = (y) => x * 673 + y + {b}; return g(674); }} cl2430_{i}();"),
				format!("function tb2430_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1012) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2430_{i}();"),
				if i % 5 == 0 {
					format!("function bad2430_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds2430_{i}() {{ let {{ h, k }} = {{ h: {a}, k: {b} }}; let [m, n] = [h + 340, k + 341]; return m * n; }} ds2430_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2430_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2436_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2436_2436;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1171) + 1;
			let b = (next() % 1019) + 1;
			let programs = [
				format!("function cf2436_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 677 === 0) s += k; else continue; }} return s + {a}; }} cf2436_{i}({b});"),
				format!("function cl2436_{i}(x = {a}) {{ let g = (y) => x * 677 + y + {b}; return g(678); }} cl2436_{i}();"),
				format!("function tb2436_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1018) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2436_{i}();"),
				if i % 5 == 0 {
					format!("function bad2436_{i}() {{ let {{ j = {a} = {{ j: {b} /* trunc")
				} else {
					format!("function ds2436_{i}() {{ let {{ j, m }} = {{ j: {a}, m: {b} }}; let [n, p] = [j + 342, m + 343]; return n * p; }} ds2436_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2436_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2442_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2442_2442;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1181) + 1;
			let b = (next() % 1021) + 1;
			let programs = [
				format!("function cf2442_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 683 === 0) s += k; else continue; }} return s + {a}; }} cf2442_{i}({b});"),
				format!("function cl2442_{i}(x = {a}) {{ let g = (y) => x * 683 + y + {b}; return g(684); }} cl2442_{i}();"),
				format!("function tb2442_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1020) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2442_{i}();"),
				if i % 5 == 0 {
					format!("function bad2442_{i}() {{ let {{ k = {a} = {{ k: {b} /* trunc")
				} else {
					format!("function ds2442_{i}() {{ let {{ k, n }} = {{ k: {a}, n: {b} }}; let [p, q] = [k + 344, n + 345]; return p * q; }} ds2442_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2442_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2448_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2448_2448;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1187) + 1;
			let b = (next() % 1031) + 1;
			let programs = [
				format!("function cf2448_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 691 === 0) s += k; else continue; }} return s + {a}; }} cf2448_{i}({b});"),
				format!("function cl2448_{i}(x = {a}) {{ let g = (y) => x * 691 + y + {b}; return g(692); }} cl2448_{i}();"),
				format!("function tb2448_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1030) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2448_{i}();"),
				if i % 5 == 0 {
					format!("function bad2448_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds2448_{i}() {{ let {{ m, p }} = {{ m: {a}, p: {b} }}; let [q, r] = [m + 346, p + 347]; return q * r; }} ds2448_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2448_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2454_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2454_2454;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1193) + 1;
			let b = (next() % 1033) + 1;
			let programs = [
				format!("function cf2454_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 701 === 0) s += k; else continue; }} return s + {a}; }} cf2454_{i}({b});"),
				format!("function cl2454_{i}(x = {a}) {{ let g = (y) => x * 701 + y + {b}; return g(702); }} cl2454_{i}();"),
				format!("function tb2454_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1032) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2454_{i}();"),
				if i % 5 == 0 {
					format!("function bad2454_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds2454_{i}() {{ let {{ p, r }} = {{ p: {a}, r: {b} }}; let [s, t] = [p + 348, r + 349]; return s * t; }} ds2454_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2454_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2460_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2460_2460;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1201) + 1;
			let b = (next() % 1039) + 1;
			let programs = [
				format!("function cf2460_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 709 === 0) s += k; else continue; }} return s + {a}; }} cf2460_{i}({b});"),
				format!("function cl2460_{i}(x = {a}) {{ let g = (y) => x * 709 + y + {b}; return g(710); }} cl2460_{i}();"),
				format!("function tb2460_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1038) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2460_{i}();"),
				if i % 5 == 0 {
					format!("function bad2460_{i}() {{ let {{ r = {a} = {{ r: {b} /* trunc")
				} else {
					format!("function ds2460_{i}() {{ let {{ r, t }} = {{ r: {a}, t: {b} }}; let [u, v] = [r + 350, t + 351]; return u * v; }} ds2460_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2460_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2466_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2466_2466;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1213) + 1;
			let b = (next() % 1049) + 1;
			let programs = [
				format!("function cf2466_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 719 === 0) s += k; else continue; }} return s + {a}; }} cf2466_{i}({b});"),
				format!("function cl2466_{i}(x = {a}) {{ let g = (y) => x * 719 + y + {b}; return g(720); }} cl2466_{i}();"),
				format!("function tb2466_{i}() {{ let u = new Uint8ClampedArray([{a}, {b}]); try {{ if ({a} > 1048) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2466_{i}();"),
				if i % 5 == 0 {
					format!("function bad2466_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds2466_{i}() {{ let {{ t, v }} = {{ t: {a}, v: {b} }}; let [w, x] = [t + 352, v + 353]; return w * x; }} ds2466_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2466_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2472_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2472_2472;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1217) + 1;
			let b = (next() % 1051) + 1;
			let programs = [
				format!("function cf2472_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 727 === 0) s += k; else continue; }} return s + {a}; }} cf2472_{i}({b});"),
				format!("function cl2472_{i}(x = {a}) {{ let g = (y) => x * 727 + y + {b}; return g(728); }} cl2472_{i}();"),
				format!("function tb2472_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1050) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2472_{i}();"),
				if i % 5 == 0 {
					format!("function bad2472_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds2472_{i}() {{ let {{ w, y }} = {{ w: {a}, y: {b} }}; let [z, a] = [w + 354, y + 355]; return z * a; }} ds2472_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2472_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2478_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2478_2478;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1223) + 1;
			let b = (next() % 1061) + 1;
			let programs = [
				format!("function cf2478_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 733 === 0) s += k; else continue; }} return s + {a}; }} cf2478_{i}({b});"),
				format!("function cl2478_{i}(x = {a}) {{ let g = (y) => x * 733 + y + {b}; return g(734); }} cl2478_{i}();"),
				format!("function tb2478_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1060) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2478_{i}();"),
				if i % 5 == 0 {
					format!("function bad2478_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds2478_{i}() {{ let {{ y, z }} = {{ y: {a}, z: {b} }}; let [a, b] = [y + 356, z + 357]; return a * b; }} ds2478_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2478_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2484_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2484_2484;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1229) + 1;
			let b = (next() % 1063) + 1;
			let programs = [
				format!("function cf2484_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 739 === 0) s += k; else continue; }} return s + {a}; }} cf2484_{i}({b});"),
				format!("function cl2484_{i}(x = {a}) {{ let g = (y) => x * 739 + y + {b}; return g(740); }} cl2484_{i}();"),
				format!("function tb2484_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1062) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2484_{i}();"),
				if i % 5 == 0 {
					format!("function bad2484_{i}() {{ let {{ z = {a} = {{ z: {b} /* trunc")
				} else {
					format!("function ds2484_{i}() {{ let {{ z, b }} = {{ z: {a}, b: {b} }}; let [c, d] = [z + 358, b + 359]; return c * d; }} ds2484_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2484_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2490_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2490_2490;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1231) + 1;
			let b = (next() % 1069) + 1;
			let programs = [
				format!("function cf2490_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 743 === 0) s += k; else continue; }} return s + {a}; }} cf2490_{i}({b});"),
				format!("function cl2490_{i}(x = {a}) {{ let g = (y) => x * 743 + y + {b}; return g(744); }} cl2490_{i}();"),
				format!("function tb2490_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1068) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2490_{i}();"),
				if i % 5 == 0 {
					format!("function bad2490_{i}() {{ let {{ a = {a} = {{ a: {b} /* trunc")
				} else {
					format!("function ds2490_{i}() {{ let {{ a, c }} = {{ a: {a}, c: {b} }}; let [d, e] = [a + 360, c + 361]; return d * e; }} ds2490_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2490_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2496_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2496_2496;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1237) + 1;
			let b = (next() % 1087) + 1;
			let programs = [
				format!("function cf2496_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 751 === 0) s += k; else continue; }} return s + {a}; }} cf2496_{i}({b});"),
				format!("function cl2496_{i}(x = {a}) {{ let g = (y) => x * 751 + y + {b}; return g(752); }} cl2496_{i}();"),
				format!("function tb2496_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1086) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2496_{i}();"),
				if i % 5 == 0 {
					format!("function bad2496_{i}() {{ let {{ c = {a} = {{ c: {b} /* trunc")
				} else {
					format!("function ds2496_{i}() {{ let {{ c, e }} = {{ c: {a}, e: {b} }}; let [f, g] = [c + 362, e + 363]; return f * g; }} ds2496_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2496_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2502_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2502_2502;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1249) + 1;
			let b = (next() % 1091) + 1;
			let programs = [
				format!("function cf2502_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 757 === 0) s += k; else continue; }} return s + {a}; }} cf2502_{i}({b});"),
				format!("function cl2502_{i}(x = {a}) {{ let g = (y) => x * 757 + y + {b}; return g(758); }} cl2502_{i}();"),
				format!("function tb2502_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1090) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2502_{i}();"),
				if i % 5 == 0 {
					format!("function bad2502_{i}() {{ let {{ d = {a} = {{ d: {b} /* trunc")
				} else {
					format!("function ds2502_{i}() {{ let {{ d, f }} = {{ d: {a}, f: {b} }}; let [g, h] = [d + 364, f + 365]; return g * h; }} ds2502_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2502_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2508_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2508_2508;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1259) + 1;
			let b = (next() % 1093) + 1;
			let programs = [
				format!("function cf2508_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 761 === 0) s += k; else continue; }} return s + {a}; }} cf2508_{i}({b});"),
				format!("function cl2508_{i}(x = {a}) {{ let g = (y) => x * 761 + y + {b}; return g(762); }} cl2508_{i}();"),
				format!("function tb2508_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1092) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2508_{i}();"),
				if i % 5 == 0 {
					format!("function bad2508_{i}() {{ let {{ e = {a} = {{ e: {b} /* trunc")
				} else {
					format!("function ds2508_{i}() {{ let {{ e, g }} = {{ e: {a}, g: {b} }}; let [h, j] = [e + 366, g + 367]; return h * j; }} ds2508_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2508_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2514_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2514_2514;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1265) + 1;
			let b = (next() % 1099) + 1;
			let programs = [
				format!("function cf2514_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 767 === 0) s += k; else continue; }} return s + {a}; }} cf2514_{i}({b});"),
				format!("function cl2514_{i}(x = {a}) {{ let g = (y) => x * 767 + y + {b}; return g(768); }} cl2514_{i}();"),
				format!("function tb2514_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1098) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2514_{i}();"),
				if i % 5 == 0 {
					format!("function bad2514_{i}() {{ let {{ f = {a} = {{ f: {b} /* trunc")
				} else {
					format!("function ds2514_{i}() {{ let {{ f, h }} = {{ f: {a}, h: {b} }}; let [j, m] = [f + 372, h + 373]; return j * m; }} ds2514_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2514_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2520_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2520_2520;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1271) + 1;
			let b = (next() % 1105) + 1;
			let programs = [
				format!("function cf2520_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 773 === 0) s += k; else continue; }} return s + {a}; }} cf2520_{i}({b});"),
				format!("function cl2520_{i}(x = {a}) {{ let g = (y) => x * 773 + y + {b}; return g(774); }} cl2520_{i}();"),
				format!("function tb2520_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1104) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2520_{i}();"),
				if i % 5 == 0 {
					format!("function bad2520_{i}() {{ let {{ g = {a} = {{ g: {b} /* trunc")
				} else {
					format!("function ds2520_{i}() {{ let {{ g, i: iv }} = {{ g: {a}, i: {b} }}; let [k, n] = [g + 378, iv + 379]; return k * n; }} ds2520_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2520_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2526_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2526_2526;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1277) + 1;
			let b = (next() % 1111) + 1;
			let programs = [
				format!("function cf2526_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 779 === 0) s += k; else continue; }} return s + {a}; }} cf2526_{i}({b});"),
				format!("function cl2526_{i}(x = {a}) {{ let g = (y) => x * 779 + y + {b}; return g(780); }} cl2526_{i}();"),
				format!("function tb2526_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1110) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2526_{i}();"),
				if i % 5 == 0 {
					format!("function bad2526_{i}() {{ let {{ h = {a} = {{ h: {b} /* trunc")
				} else {
					format!("function ds2526_{i}() {{ let {{ h, j: jv }} = {{ h: {a}, j: {b} }}; let [m, p] = [h + 384, jv + 385]; return m * p; }} ds2526_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2526_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2532_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2532_2532;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1283) + 1;
			let b = (next() % 1117) + 1;
			let programs = [
				format!("function cf2532_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 785 === 0) s += k; else continue; }} return s + {a}; }} cf2532_{i}({b});"),
				format!("function cl2532_{i}(x = {a}) {{ let g = (y) => x * 785 + y + {b}; return g(786); }} cl2532_{i}();"),
				format!("function tb2532_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1116) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2532_{i}();"),
				if i % 5 == 0 {
					format!("function bad2532_{i}() {{ let {{ j = {a} = {{ j: {b} /* trunc")
				} else {
					format!("function ds2532_{i}() {{ let {{ j, m: mv }} = {{ j: {a}, m: {b} }}; let [p, q] = [j + 390, mv + 391]; return p * q; }} ds2532_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2532_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2538_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2538_2538;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1289) + 1;
			let b = (next() % 1123) + 1;
			let programs = [
				format!("function cf2538_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 791 === 0) s += k; else continue; }} return s + {a}; }} cf2538_{i}({b});"),
				format!("function cl2538_{i}(x = {a}) {{ let g = (y) => x * 791 + y + {b}; return g(792); }} cl2538_{i}();"),
				format!("function tb2538_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1122) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2538_{i}();"),
				if i % 5 == 0 {
					format!("function bad2538_{i}() {{ let {{ k = {a} = {{ k: {b} /* trunc")
				} else {
					format!("function ds2538_{i}() {{ let {{ k, n: nv }} = {{ k: {a}, n: {b} }}; let [r, t] = [k + 396, nv + 397]; return r * t; }} ds2538_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2538_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2544_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2544_2544;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1295) + 1;
			let b = (next() % 1129) + 1;
			let programs = [
				format!("function cf2544_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 797 === 0) s += k; else continue; }} return s + {a}; }} cf2544_{i}({b});"),
				format!("function cl2544_{i}(x = {a}) {{ let g = (y) => x * 797 + y + {b}; return g(798); }} cl2544_{i}();"),
				format!("function tb2544_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1128) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2544_{i}();"),
				if i % 5 == 0 {
					format!("function bad2544_{i}() {{ let {{ m = {a} = {{ m: {b} /* trunc")
				} else {
					format!("function ds2544_{i}() {{ let {{ m, p: pv }} = {{ m: {a}, p: {b} }}; let [t, v] = [m + 402, pv + 403]; return t * v; }} ds2544_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2544_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2550_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2550_2550;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1301) + 1;
			let b = (next() % 1135) + 1;
			let programs = [
				format!("function cf2550_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 803 === 0) s += k; else continue; }} return s + {a}; }} cf2550_{i}({b});"),
				format!("function cl2550_{i}(x = {a}) {{ let g = (y) => x * 803 + y + {b}; return g(804); }} cl2550_{i}();"),
				format!("function tb2550_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 1134) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2550_{i}();"),
				if i % 5 == 0 {
					format!("function bad2550_{i}() {{ let {{ p = {a} = {{ p: {b} /* trunc")
				} else {
					format!("function ds2550_{i}() {{ let {{ p, r: rv }} = {{ p: {a}, r: {b} }}; let [u, w] = [p + 408, rv + 409]; return u * w; }} ds2550_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2550_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2556_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2556_2556;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1307) + 1;
			let b = (next() % 1141) + 1;
			let programs = [
				format!("function cf2556_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 809 === 0) s += k; else continue; }} return s + {a}; }} cf2556_{i}({b});"),
				format!("function cl2556_{i}(x = {a}) {{ let g = (y) => x * 809 + y + {b}; return g(810); }} cl2556_{i}();"),
				format!("function tb2556_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1140) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2556_{i}();"),
				if i % 5 == 0 {
					format!("function bad2556_{i}() {{ let {{ q = {a} = {{ q: {b} /* trunc")
				} else {
					format!("function ds2556_{i}() {{ let {{ q, s: sv }} = {{ q: {a}, s: {b} }}; let [v, w] = [q + 414, sv + 415]; return v * w; }} ds2556_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2556_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2562_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2562_2562;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1313) + 1;
			let b = (next() % 1147) + 1;
			let programs = [
				format!("function cf2562_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 815 === 0) s += k; else continue; }} return s + {a}; }} cf2562_{i}({b});"),
				format!("function cl2562_{i}(x = {a}) {{ let g = (y) => x * 815 + y + {b}; return g(816); }} cl2562_{i}();"),
				format!("function tb2562_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1146) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2562_{i}();"),
				if i % 5 == 0 {
					format!("function bad2562_{i}() {{ let {{ t = {a} = {{ t: {b} /* trunc")
				} else {
					format!("function ds2562_{i}() {{ let {{ t, v: vv }} = {{ t: {a}, v: {b} }}; let [x, z] = [t + 420, vv + 421]; return x * z; }} ds2562_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2562_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2568_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2568_2568;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1319) + 1;
			let b = (next() % 1153) + 1;
			let programs = [
				format!("function cf2568_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 821 === 0) s += k; else continue; }} return s + {a}; }} cf2568_{i}({b});"),
				format!("function cl2568_{i}(x = {a}) {{ let g = (y) => x * 821 + y + {b}; return g(822); }} cl2568_{i}();"),
				format!("function tb2568_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1152) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2568_{i}();"),
				if i % 5 == 0 {
					format!("function bad2568_{i}() {{ let {{ w = {a} = {{ w: {b} /* trunc")
				} else {
					format!("function ds2568_{i}() {{ let {{ w, y: yv }} = {{ w: {a}, y: {b} }}; let [c, d] = [w + 426, yv + 427]; return c * d; }} ds2568_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2568_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2574_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2574_2574;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1325) + 1;
			let b = (next() % 1159) + 1;
			let programs = [
				format!("function cf2574_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 827 === 0) s += k; else continue; }} return s + {a}; }} cf2574_{i}({b});"),
				format!("function cl2574_{i}(x = {a}) {{ let g = (y) => x * 827 + y + {b}; return g(828); }} cl2574_{i}();"),
				format!("function tb2574_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1158) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2574_{i}();"),
				if i % 5 == 0 {
					format!("function bad2574_{i}() {{ let {{ y = {a} = {{ y: {b} /* trunc")
				} else {
					format!("function ds2574_{i}() {{ let {{ y, z: zv }} = {{ y: {a}, z: {b} }}; let [e, f] = [y + 432, zv + 433]; return e * f; }} ds2574_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2574_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2580_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2580_2580;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1331) + 1;
			let b = (next() % 1165) + 1;
			let programs = [
				format!("function cf2580_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 833 === 0) s += k; else continue; }} return s + {a}; }} cf2580_{i}({b});"),
				format!("function cl2580_{i}(x = {a}) {{ let g = (y) => x * 833 + y + {b}; return g(834); }} cl2580_{i}();"),
				format!("function tb2580_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1164) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2580_{i}();"),
				if i % 5 == 0 {
					format!("function bad2580_{i}() {{ let {{ b1 = {a} = {{ b1: {b} /* trunc")
				} else {
					format!("function ds2580_{i}() {{ let {{ b1, c1: cv }} = {{ b1: {a}, c1: {b} }}; let [g, h] = [b1 + 438, cv + 439]; return g * h; }} ds2580_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2580_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2586_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2586_2586;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1337) + 1;
			let b = (next() % 1171) + 1;
			let programs = [
				format!("function cf2586_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 839 === 0) s += k; else continue; }} return s + {a}; }} cf2586_{i}({b});"),
				format!("function cl2586_{i}(x = {a}) {{ let g = (y) => x * 839 + y + {b}; return g(840); }} cl2586_{i}();"),
				format!("function tb2586_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1170) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2586_{i}();"),
				if i % 5 == 0 {
					format!("function bad2586_{i}() {{ let {{ d1 = {a} = {{ d1: {b} /* trunc")
				} else {
					format!("function ds2586_{i}() {{ let {{ d1, e1: ev }} = {{ d1: {a}, e1: {b} }}; let [h, j] = [d1 + 444, ev + 445]; return h * j; }} ds2586_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2586_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2592_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2592_2592;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1343) + 1;
			let b = (next() % 1177) + 1;
			let programs = [
				format!("function cf2592_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 845 === 0) s += k; else continue; }} return s + {a}; }} cf2592_{i}({b});"),
				format!("function cl2592_{i}(x = {a}) {{ let g = (y) => x * 845 + y + {b}; return g(846); }} cl2592_{i}();"),
				format!("function tb2592_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1176) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2592_{i}();"),
				if i % 5 == 0 {
					format!("function bad2592_{i}() {{ let {{ f1 = {a} = {{ f1: {b} /* trunc")
				} else {
					format!("function ds2592_{i}() {{ let {{ f1, g1: gv }} = {{ f1: {a}, g1: {b} }}; let [k, m] = [f1 + 450, gv + 451]; return k * m; }} ds2592_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2592_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2598_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2598_2598;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1349) + 1;
			let b = (next() % 1183) + 1;
			let programs = [
				format!("function cf2598_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 851 === 0) s += k; else continue; }} return s + {a}; }} cf2598_{i}({b});"),
				format!("function cl2598_{i}(x = {a}) {{ let g = (y) => x * 851 + y + {b}; return g(852); }} cl2598_{i}();"),
				format!("function tb2598_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 1182) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2598_{i}();"),
				if i % 5 == 0 {
					format!("function bad2598_{i}() {{ let {{ h1 = {a} = {{ h1: {b} /* trunc")
				} else {
					format!("function ds2598_{i}() {{ let {{ h1, j1: jv }} = {{ h1: {a}, j1: {b} }}; let [m, n] = [h1 + 456, jv + 457]; return m * n; }} ds2598_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2598_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2604_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2604_2604;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1355) + 1;
			let b = (next() % 1189) + 1;
			let programs = [
				format!("function cf2604_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 857 === 0) s += k; else continue; }} return s + {a}; }} cf2604_{i}({b});"),
				format!("function cl2604_{i}(x = {a}) {{ let g = (y) => x * 857 + y + {b}; return g(858); }} cl2604_{i}();"),
				format!("function tb2604_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1188) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2604_{i}();"),
				if i % 5 == 0 {
					format!("function bad2604_{i}() {{ let {{ k1 = {a} = {{ k1: {b} /* trunc")
				} else {
					format!("function ds2604_{i}() {{ let {{ k1, m1: mv }} = {{ k1: {a}, m1: {b} }}; let [p, q] = [k1 + 462, mv + 463]; return p * q; }} ds2604_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2604_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2610_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2610_2610;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1361) + 1;
			let b = (next() % 1195) + 1;
			let programs = [
				format!("function cf2610_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 863 === 0) s += k; else continue; }} return s + {a}; }} cf2610_{i}({b});"),
				format!("function cl2610_{i}(x = {a}) {{ let g = (y) => x * 863 + y + {b}; return g(864); }} cl2610_{i}();"),
				format!("function tb2610_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1194) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2610_{i}();"),
				if i % 5 == 0 {
					format!("function bad2610_{i}() {{ let {{ n1 = {a} = {{ n1: {b} /* trunc")
				} else {
					format!("function ds2610_{i}() {{ let {{ n1, p1: pv }} = {{ n1: {a}, p1: {b} }}; let [r, t] = [n1 + 468, pv + 469]; return r * t; }} ds2610_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2610_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2616_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2616_2616;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1367) + 1;
			let b = (next() % 1201) + 1;
			let programs = [
				format!("function cf2616_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 869 === 0) s += k; else continue; }} return s + {a}; }} cf2616_{i}({b});"),
				format!("function cl2616_{i}(x = {a}) {{ let g = (y) => x * 869 + y + {b}; return g(870); }} cl2616_{i}();"),
				format!("function tb2616_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1200) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2616_{i}();"),
				if i % 5 == 0 {
					format!("function bad2616_{i}() {{ let {{ q1 = {a} = {{ q1: {b} /* trunc")
				} else {
					format!("function ds2616_{i}() {{ let {{ q1, s1: sv }} = {{ q1: {a}, s1: {b} }}; let [u, w] = [q1 + 474, sv + 475]; return u * w; }} ds2616_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2616_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2622_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2622_2622;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1373) + 1;
			let b = (next() % 1207) + 1;
			let programs = [
				format!("function cf2622_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 875 === 0) s += k; else continue; }} return s + {a}; }} cf2622_{i}({b});"),
				format!("function cl2622_{i}(x = {a}) {{ let g = (y) => x * 875 + y + {b}; return g(876); }} cl2622_{i}();"),
				format!("function tb2622_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1206) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2622_{i}();"),
				if i % 5 == 0 {
					format!("function bad2622_{i}() {{ let {{ s1 = {a} = {{ s1: {b} /* trunc")
				} else {
					format!("function ds2622_{i}() {{ let {{ s1, u1: uv }} = {{ s1: {a}, u1: {b} }}; let [w, y] = [s1 + 480, uv + 481]; return w * y; }} ds2622_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2622_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2628_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2628_2628;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1379) + 1;
			let b = (next() % 1213) + 1;
			let programs = [
				format!("function cf2628_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 881 === 0) s += k; else continue; }} return s + {a}; }} cf2628_{i}({b});"),
				format!("function cl2628_{i}(x = {a}) {{ let g = (y) => x * 881 + y + {b}; return g(882); }} cl2628_{i}();"),
				format!("function tb2628_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1212) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2628_{i}();"),
				if i % 5 == 0 {
					format!("function bad2628_{i}() {{ let {{ v1 = {a} = {{ v1: {b} /* trunc")
				} else {
					format!("function ds2628_{i}() {{ let {{ v1, x1: xv }} = {{ v1: {a}, x1: {b} }}; let [z, a2] = [v1 + 486, xv + 487]; return z * a2; }} ds2628_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2628_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2634_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2634_2634;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1385) + 1;
			let b = (next() % 1219) + 1;
			let programs = [
				format!("function cf2634_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 887 === 0) s += k; else continue; }} return s + {a}; }} cf2634_{i}({b});"),
				format!("function cl2634_{i}(x = {a}) {{ let g = (y) => x * 887 + y + {b}; return g(888); }} cl2634_{i}();"),
				format!("function tb2634_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1218) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2634_{i}();"),
				if i % 5 == 0 {
					format!("function bad2634_{i}() {{ let {{ y1 = {a} = {{ y1: {b} /* trunc")
				} else {
					format!("function ds2634_{i}() {{ let {{ y1, z1: zv }} = {{ y1: {a}, z1: {b} }}; let [b2, c2] = [y1 + 492, zv + 493]; return b2 * c2; }} ds2634_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2634_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2640_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2640_2640;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1391) + 1;
			let b = (next() % 1225) + 1;
			let programs = [
				format!("function cf2640_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 893 === 0) s += k; else continue; }} return s + {a}; }} cf2640_{i}({b});"),
				format!("function cl2640_{i}(x = {a}) {{ let g = (y) => x * 893 + y + {b}; return g(894); }} cl2640_{i}();"),
				format!("function tb2640_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 1224) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2640_{i}();"),
				if i % 5 == 0 {
					format!("function bad2640_{i}() {{ let {{ b2 = {a} = {{ b2: {b} /* trunc")
				} else {
					format!("function ds2640_{i}() {{ let {{ b2, c2: cv }} = {{ b2: {a}, c2: {b} }}; let [e2, f2] = [b2 + 498, cv + 499]; return e2 * f2; }} ds2640_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2640_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2646_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2646_2646;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1397) + 1;
			let b = (next() % 1231) + 1;
			let programs = [
				format!("function cf2646_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 899 === 0) s += k; else continue; }} return s + {a}; }} cf2646_{i}({b});"),
				format!("function cl2646_{i}(x = {a}) {{ let g = (y) => x * 899 + y + {b}; return g(900); }} cl2646_{i}();"),
				format!("function tb2646_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1230) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2646_{i}();"),
				if i % 5 == 0 {
					format!("function bad2646_{i}() {{ let {{ e2 = {a} = {{ e2: {b} /* trunc")
				} else {
					format!("function ds2646_{i}() {{ let {{ e2, g2: gv }} = {{ e2: {a}, g2: {b} }}; let [h2, j2] = [e2 + 504, gv + 505]; return h2 * j2; }} ds2646_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2646_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2652_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2652_2652;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1403) + 1;
			let b = (next() % 1237) + 1;
			let programs = [
				format!("function cf2652_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 905 === 0) s += k; else continue; }} return s + {a}; }} cf2652_{i}({b});"),
				format!("function cl2652_{i}(x = {a}) {{ let g = (y) => x * 905 + y + {b}; return g(906); }} cl2652_{i}();"),
				format!("function tb2652_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1236) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2652_{i}();"),
				if i % 5 == 0 {
					format!("function bad2652_{i}() {{ let {{ h2 = {a} = {{ h2: {b} /* trunc")
				} else {
					format!("function ds2652_{i}() {{ let {{ h2, j2: jv }} = {{ h2: {a}, j2: {b} }}; let [k2, m2] = [h2 + 510, jv + 511]; return k2 * m2; }} ds2652_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2652_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2658_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2658_2658;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1409) + 1;
			let b = (next() % 1243) + 1;
			let programs = [
				format!("function cf2658_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 911 === 0) s += k; else continue; }} return s + {a}; }} cf2658_{i}({b});"),
				format!("function cl2658_{i}(x = {a}) {{ let g = (y) => x * 911 + y + {b}; return g(912); }} cl2658_{i}();"),
				format!("function tb2658_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1242) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2658_{i}();"),
				if i % 5 == 0 {
					format!("function bad2658_{i}() {{ let {{ k2 = {a} = {{ k2: {b} /* trunc")
				} else {
					format!("function ds2658_{i}() {{ let {{ k2, m2: mv }} = {{ k2: {a}, m2: {b} }}; let [n2, p2] = [k2 + 516, mv + 517]; return n2 * p2; }} ds2658_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2658_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2664_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2664_2664;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1415) + 1;
			let b = (next() % 1249) + 1;
			let programs = [
				format!("function cf2664_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 917 === 0) s += k; else continue; }} return s + {a}; }} cf2664_{i}({b});"),
				format!("function cl2664_{i}(x = {a}) {{ let g = (y) => x * 917 + y + {b}; return g(918); }} cl2664_{i}();"),
				format!("function tb2664_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1248) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2664_{i}();"),
				if i % 5 == 0 {
					format!("function bad2664_{i}() {{ let {{ n2 = {a} = {{ n2: {b} /* trunc")
				} else {
					format!("function ds2664_{i}() {{ let {{ n2, p2: pv }} = {{ n2: {a}, p2: {b} }}; let [r2, t2] = [n2 + 522, pv + 523]; return r2 * t2; }} ds2664_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2664_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2670_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2670_2670;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1421) + 1;
			let b = (next() % 1255) + 1;
			let programs = [
				format!("function cf2670_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 923 === 0) s += k; else continue; }} return s + {a}; }} cf2670_{i}({b});"),
				format!("function cl2670_{i}(x = {a}) {{ let g = (y) => x * 923 + y + {b}; return g(924); }} cl2670_{i}();"),
				format!("function tb2670_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1254) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2670_{i}();"),
				if i % 5 == 0 {
					format!("function bad2670_{i}() {{ let {{ q2 = {a} = {{ q2: {b} /* trunc")
				} else {
					format!("function ds2670_{i}() {{ let {{ q2, s2: sv }} = {{ q2: {a}, s2: {b} }}; let [u2, w2] = [q2 + 528, sv + 529]; return u2 * w2; }} ds2670_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2670_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2676_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2676_2676;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1427) + 1;
			let b = (next() % 1261) + 1;
			let programs = [
				format!("function cf2676_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 929 === 0) s += k; else continue; }} return s + {a}; }} cf2676_{i}({b});"),
				format!("function cl2676_{i}(x = {a}) {{ let g = (y) => x * 929 + y + {b}; return g(930); }} cl2676_{i}();"),
				format!("function tb2676_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1260) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2676_{i}();"),
				if i % 5 == 0 {
					format!("function bad2676_{i}() {{ let {{ t2 = {a} = {{ t2: {b} /* trunc")
				} else {
					format!("function ds2676_{i}() {{ let {{ t2, v2: vv }} = {{ t2: {a}, v2: {b} }}; let [x2, z2] = [t2 + 534, vv + 535]; return x2 * z2; }} ds2676_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2676_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2682_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2682_2682;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1433) + 1;
			let b = (next() % 1267) + 1;
			let programs = [
				format!("function cf2682_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 935 === 0) s += k; else continue; }} return s + {a}; }} cf2682_{i}({b});"),
				format!("function cl2682_{i}(x = {a}) {{ let g = (y) => x * 935 + y + {b}; return g(936); }} cl2682_{i}();"),
				format!("function tb2682_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1266) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2682_{i}();"),
				if i % 5 == 0 {
					format!("function bad2682_{i}() {{ let {{ w2 = {a} = {{ w2: {b} /* trunc")
				} else {
					format!("function ds2682_{i}() {{ let {{ w2, y2: yv }} = {{ w2: {a}, y2: {b} }}; let [a3, c3] = [w2 + 540, yv + 541]; return a3 * c3; }} ds2682_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2682_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2688_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2688_2688;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1439) + 1;
			let b = (next() % 1273) + 1;
			let programs = [
				format!("function cf2688_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 941 === 0) s += k; else continue; }} return s + {a}; }} cf2688_{i}({b});"),
				format!("function cl2688_{i}(x = {a}) {{ let g = (y) => x * 941 + y + {b}; return g(942); }} cl2688_{i}();"),
				format!("function tb2688_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1272) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2688_{i}();"),
				if i % 5 == 0 {
					format!("function bad2688_{i}() {{ let {{ w8 = {a} = {{ w8: {b} /* trunc")
				} else {
					format!("function ds2688_{i}() {{ let {{ w8, y8: yv }} = {{ w8: {a}, y8: {b} }}; let [a9, c9] = [w8 + 546, yv + 547]; return a9 * c9; }} ds2688_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2688_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2694_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2694_2694;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1445) + 1;
			let b = (next() % 1279) + 1;
			let programs = [
				format!("function cf2694_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 947 === 0) s += k; else continue; }} return s + {a}; }} cf2694_{i}({b});"),
				format!("function cl2694_{i}(x = {a}) {{ let g = (y) => x * 947 + y + {b}; return g(948); }} cl2694_{i}();"),
				format!("function tb2694_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1278) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2694_{i}();"),
				if i % 5 == 0 {
					format!("function bad2694_{i}() {{ let {{ w14 = {a} = {{ w14: {b} /* trunc")
				} else {
					format!("function ds2694_{i}() {{ let {{ w14, y14: yv }} = {{ w14: {a}, y14: {b} }}; let [a15, c15] = [w14 + 552, yv + 553]; return a15 * c15; }} ds2694_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2694_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2700_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2700_2700;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1451) + 1;
			let b = (next() % 1285) + 1;
			let programs = [
				format!("function cf2700_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 953 === 0) s += k; else continue; }} return s + {a}; }} cf2700_{i}({b});"),
				format!("function cl2700_{i}(x = {a}) {{ let g = (y) => x * 953 + y + {b}; return g(954); }} cl2700_{i}();"),
				format!("function tb2700_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1284) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2700_{i}();"),
				if i % 5 == 0 {
					format!("function bad2700_{i}() {{ let {{ w20 = {a} = {{ w20: {b} /* trunc")
				} else {
					format!("function ds2700_{i}() {{ let {{ w20, y20: yv }} = {{ w20: {a}, y20: {b} }}; let [a21, c21] = [w20 + 558, yv + 559]; return a21 * c21; }} ds2700_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2700_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2706_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2706_2706;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1457) + 1;
			let b = (next() % 1291) + 1;
			let programs = [
				format!("function cf2706_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 959 === 0) s += k; else continue; }} return s + {a}; }} cf2706_{i}({b});"),
				format!("function cl2706_{i}(x = {a}) {{ let g = (y) => x * 959 + y + {b}; return g(960); }} cl2706_{i}();"),
				format!("function tb2706_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1290) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2706_{i}();"),
				if i % 5 == 0 {
					format!("function bad2706_{i}() {{ let {{ w26 = {a} = {{ w26: {b} /* trunc")
				} else {
					format!("function ds2706_{i}() {{ let {{ w26, y26: yv }} = {{ w26: {a}, y26: {b} }}; let [a27, c27] = [w26 + 564, yv + 565]; return a27 * c27; }} ds2706_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2706_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2712_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2712_2712;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1463) + 1;
			let b = (next() % 1297) + 1;
			let programs = [
				format!("function cf2712_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 965 === 0) s += k; else continue; }} return s + {a}; }} cf2712_{i}({b});"),
				format!("function cl2712_{i}(x = {a}) {{ let g = (y) => x * 965 + y + {b}; return g(966); }} cl2712_{i}();"),
				format!("function tb2712_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1296) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2712_{i}();"),
				if i % 5 == 0 {
					format!("function bad2712_{i}() {{ let {{ w32 = {a} = {{ w32: {b} /* trunc")
				} else {
					format!("function ds2712_{i}() {{ let {{ w32, y32: yv }} = {{ w32: {a}, y32: {b} }}; let [a33, c33] = [w32 + 570, yv + 571]; return a33 * c33; }} ds2712_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2712_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2718_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2718_2718;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1469) + 1;
			let b = (next() % 1303) + 1;
			let programs = [
				format!("function cf2718_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 971 === 0) s += k; else continue; }} return s + {a}; }} cf2718_{i}({b});"),
				format!("function cl2718_{i}(x = {a}) {{ let g = (y) => x * 971 + y + {b}; return g(972); }} cl2718_{i}();"),
				format!("function tb2718_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1302) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2718_{i}();"),
				if i % 5 == 0 {
					format!("function bad2718_{i}() {{ let {{ w38 = {a} = {{ w38: {b} /* trunc")
				} else {
					format!("function ds2718_{i}() {{ let {{ w38, y38: yv }} = {{ w38: {a}, y38: {b} }}; let [a39, c39] = [w38 + 576, yv + 577]; return a39 * c39; }} ds2718_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2718_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2724_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2724_2724;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1475) + 1;
			let b = (next() % 1309) + 1;
			let programs = [
				format!("function cf2724_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 977 === 0) s += k; else continue; }} return s + {a}; }} cf2724_{i}({b});"),
				format!("function cl2724_{i}(x = {a}) {{ let g = (y) => x * 977 + y + {b}; return g(978); }} cl2724_{i}();"),
				format!("function tb2724_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1308) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2724_{i}();"),
				if i % 5 == 0 {
					format!("function bad2724_{i}() {{ let {{ w44 = {a} = {{ w44: {b} /* trunc")
				} else {
					format!("function ds2724_{i}() {{ let {{ w44, y44: yv }} = {{ w44: {a}, y44: {b} }}; let [a45, c45] = [w44 + 582, yv + 583]; return a45 * c45; }} ds2724_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2724_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2730_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2730_2730;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1481) + 1;
			let b = (next() % 1315) + 1;
			let programs = [
				format!("function cf2730_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 983 === 0) s += k; else continue; }} return s + {a}; }} cf2730_{i}({b});"),
				format!("function cl2730_{i}(x = {a}) {{ let g = (y) => x * 983 + y + {b}; return g(984); }} cl2730_{i}();"),
				format!("function tb2730_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1314) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2730_{i}();"),
				if i % 5 == 0 {
					format!("function bad2730_{i}() {{ let {{ w50 = {a} = {{ w50: {b} /* trunc")
				} else {
					format!("function ds2730_{i}() {{ let {{ w50, y50: yv }} = {{ w50: {a}, y50: {b} }}; let [a51, c51] = [w50 + 588, yv + 589]; return a51 * c51; }} ds2730_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2730_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2736_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2736_2736;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1487) + 1;
			let b = (next() % 1321) + 1;
			let programs = [
				format!("function cf2736_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 989 === 0) s += k; else continue; }} return s + {a}; }} cf2736_{i}({b});"),
				format!("function cl2736_{i}(x = {a}) {{ let g = (y) => x * 989 + y + {b}; return g(990); }} cl2736_{i}();"),
				format!("function tb2736_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1320) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2736_{i}();"),
				if i % 5 == 0 {
					format!("function bad2736_{i}() {{ let {{ w56 = {a} = {{ w56: {b} /* trunc")
				} else {
					format!("function ds2736_{i}() {{ let {{ w56, y56: yv }} = {{ w56: {a}, y56: {b} }}; let [a57, c57] = [w56 + 594, yv + 595]; return a57 * c57; }} ds2736_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2736_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2742_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2742_2742;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1493) + 1;
			let b = (next() % 1327) + 1;
			let programs = [
				format!("function cf2742_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 995 === 0) s += k; else continue; }} return s + {a}; }} cf2742_{i}({b});"),
				format!("function cl2742_{i}(x = {a}) {{ let g = (y) => x * 995 + y + {b}; return g(996); }} cl2742_{i}();"),
				format!("function tb2742_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1326) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2742_{i}();"),
				if i % 5 == 0 {
					format!("function bad2742_{i}() {{ let {{ w62 = {a} = {{ w62: {b} /* trunc")
				} else {
					format!("function ds2742_{i}() {{ let {{ w62, y62: yv }} = {{ w62: {a}, y62: {b} }}; let [a63, c63] = [w62 + 600, yv + 601]; return a63 * c63; }} ds2742_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2742_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2748_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2748_2748;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1499) + 1;
			let b = (next() % 1333) + 1;
			let programs = [
				format!("function cf2748_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1001 === 0) s += k; else continue; }} return s + {a}; }} cf2748_{i}({b});"),
				format!("function cl2748_{i}(x = {a}) {{ let g = (y) => x * 1001 + y + {b}; return g(1002); }} cl2748_{i}();"),
				format!("function tb2748_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1332) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2748_{i}();"),
				if i % 5 == 0 {
					format!("function bad2748_{i}() {{ let {{ w68 = {a} = {{ w68: {b} /* trunc")
				} else {
					format!("function ds2748_{i}() {{ let {{ w68, y68: yv }} = {{ w68: {a}, y68: {b} }}; let [a69, c69] = [w68 + 606, yv + 607]; return a69 * c69; }} ds2748_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2748_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2754_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2754_2754;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1505) + 1;
			let b = (next() % 1339) + 1;
			let programs = [
				format!("function cf2754_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1007 === 0) s += k; else continue; }} return s + {a}; }} cf2754_{i}({b});"),
				format!("function cl2754_{i}(x = {a}) {{ let g = (y) => x * 1007 + y + {b}; return g(1008); }} cl2754_{i}();"),
				format!("function tb2754_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1338) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2754_{i}();"),
				if i % 5 == 0 {
					format!("function bad2754_{i}() {{ let {{ w74 = {a} = {{ w74: {b} /* trunc")
				} else {
					format!("function ds2754_{i}() {{ let {{ w74, y74: yv }} = {{ w74: {a}, y74: {b} }}; let [a75, c75] = [w74 + 612, yv + 613]; return a75 * c75; }} ds2754_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2754_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2760_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2760_2760;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1511) + 1;
			let b = (next() % 1345) + 1;
			let programs = [
				format!("function cf2760_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1013 === 0) s += k; else continue; }} return s + {a}; }} cf2760_{i}({b});"),
				format!("function cl2760_{i}(x = {a}) {{ let g = (y) => x * 1013 + y + {b}; return g(1014); }} cl2760_{i}();"),
				format!("function tb2760_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1344) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2760_{i}();"),
				if i % 5 == 0 {
					format!("function bad2760_{i}() {{ let {{ w80 = {a} = {{ w80: {b} /* trunc")
				} else {
					format!("function ds2760_{i}() {{ let {{ w80, y80: yv }} = {{ w80: {a}, y80: {b} }}; let [a81, c81] = [w80 + 618, yv + 619]; return a81 * c81; }} ds2760_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2760_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2766_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2766_2766;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1517) + 1;
			let b = (next() % 1351) + 1;
			let programs = [
				format!("function cf2766_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1019 === 0) s += k; else continue; }} return s + {a}; }} cf2766_{i}({b});"),
				format!("function cl2766_{i}(x = {a}) {{ let g = (y) => x * 1019 + y + {b}; return g(1020); }} cl2766_{i}();"),
				format!("function tb2766_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1350) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2766_{i}();"),
				if i % 5 == 0 {
					format!("function bad2766_{i}() {{ let {{ w86 = {a} = {{ w86: {b} /* trunc")
				} else {
					format!("function ds2766_{i}() {{ let {{ w86, y86: yv }} = {{ w86: {a}, y86: {b} }}; let [a87, c87] = [w86 + 624, yv + 625]; return a87 * c87; }} ds2766_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2766_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2772_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2772_2772;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1523) + 1;
			let b = (next() % 1357) + 1;
			let programs = [
				format!("function cf2772_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1025 === 0) s += k; else continue; }} return s + {a}; }} cf2772_{i}({b});"),
				format!("function cl2772_{i}(x = {a}) {{ let g = (y) => x * 1025 + y + {b}; return g(1026); }} cl2772_{i}();"),
				format!("function tb2772_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1356) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2772_{i}();"),
				if i % 5 == 0 {
					format!("function bad2772_{i}() {{ let {{ w92 = {a} = {{ w92: {b} /* trunc")
				} else {
					format!("function ds2772_{i}() {{ let {{ w92, y92: yv }} = {{ w92: {a}, y92: {b} }}; let [a93, c93] = [w92 + 630, yv + 631]; return a93 * c93; }} ds2772_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2772_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2778_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2778_2778;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1529) + 1;
			let b = (next() % 1363) + 1;
			let programs = [
				format!("function cf2778_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1031 === 0) s += k; else continue; }} return s + {a}; }} cf2778_{i}({b});"),
				format!("function cl2778_{i}(x = {a}) {{ let g = (y) => x * 1031 + y + {b}; return g(1032); }} cl2778_{i}();"),
				format!("function tb2778_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1362) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2778_{i}();"),
				if i % 5 == 0 {
					format!("function bad2778_{i}() {{ let {{ w98 = {a} = {{ w98: {b} /* trunc")
				} else {
					format!("function ds2778_{i}() {{ let {{ w98, y98: yv }} = {{ w98: {a}, y98: {b} }}; let [a99, c99] = [w98 + 636, yv + 637]; return a99 * c99; }} ds2778_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2778_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2784_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2784_2784;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1535) + 1;
			let b = (next() % 1369) + 1;
			let programs = [
				format!("function cf2784_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1037 === 0) s += k; else continue; }} return s + {a}; }} cf2784_{i}({b});"),
				format!("function cl2784_{i}(x = {a}) {{ let g = (y) => x * 1037 + y + {b}; return g(1038); }} cl2784_{i}();"),
				format!("function tb2784_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1368) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2784_{i}();"),
				if i % 5 == 0 {
					format!("function bad2784_{i}() {{ let {{ w104 = {a} = {{ w104: {b} /* trunc")
				} else {
					format!("function ds2784_{i}() {{ let {{ w104, y104: yv }} = {{ w104: {a}, y104: {b} }}; let [a105, c105] = [w104 + 642, yv + 643]; return a105 * c105; }} ds2784_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2784_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2790_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2790_2790;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1541) + 1;
			let b = (next() % 1375) + 1;
			let programs = [
				format!("function cf2790_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1043 === 0) s += k; else continue; }} return s + {a}; }} cf2790_{i}({b});"),
				format!("function cl2790_{i}(x = {a}) {{ let g = (y) => x * 1043 + y + {b}; return g(1044); }} cl2790_{i}();"),
				format!("function tb2790_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1374) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2790_{i}();"),
				if i % 5 == 0 {
					format!("function bad2790_{i}() {{ let {{ w110 = {a} = {{ w110: {b} /* trunc")
				} else {
					format!("function ds2790_{i}() {{ let {{ w110, y110: yv }} = {{ w110: {a}, y110: {b} }}; let [a111, c111] = [w110 + 648, yv + 649]; return a111 * c111; }} ds2790_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2790_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2796_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2796_2796;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1547) + 1;
			let b = (next() % 1381) + 1;
			let programs = [
				format!("function cf2796_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1049 === 0) s += k; else continue; }} return s + {a}; }} cf2796_{i}({b});"),
				format!("function cl2796_{i}(x = {a}) {{ let g = (y) => x * 1049 + y + {b}; return g(1050); }} cl2796_{i}();"),
				format!("function tb2796_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1380) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2796_{i}();"),
				if i % 5 == 0 {
					format!("function bad2796_{i}() {{ let {{ w116 = {a} = {{ w116: {b} /* trunc")
				} else {
					format!("function ds2796_{i}() {{ let {{ w116, y116: yv }} = {{ w116: {a}, y116: {b} }}; let [a117, c117] = [w116 + 654, yv + 655]; return a117 * c117; }} ds2796_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2796_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2802_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2802_2802;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1553) + 1;
			let b = (next() % 1387) + 1;
			let programs = [
				format!("function cf2802_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1055 === 0) s += k; else continue; }} return s + {a}; }} cf2802_{i}({b});"),
				format!("function cl2802_{i}(x = {a}) {{ let g = (y) => x * 1055 + y + {b}; return g(1056); }} cl2802_{i}();"),
				format!("function tb2802_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1386) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2802_{i}();"),
				if i % 5 == 0 {
					format!("function bad2802_{i}() {{ let {{ w122 = {a} = {{ w122: {b} /* trunc")
				} else {
					format!("function ds2802_{i}() {{ let {{ w122, y122: yv }} = {{ w122: {a}, y122: {b} }}; let [a123, c123] = [w122 + 660, yv + 661]; return a123 * c123; }} ds2802_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2802_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2808_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2808_2808;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1559) + 1;
			let b = (next() % 1393) + 1;
			let programs = [
				format!("function cf2808_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1061 === 0) s += k; else continue; }} return s + {a}; }} cf2808_{i}({b});"),
				format!("function cl2808_{i}(x = {a}) {{ let g = (y) => x * 1061 + y + {b}; return g(1062); }} cl2808_{i}();"),
				format!("function tb2808_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1392) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2808_{i}();"),
				if i % 5 == 0 {
					format!("function bad2808_{i}() {{ let {{ w128 = {a} = {{ w128: {b} /* trunc")
				} else {
					format!("function ds2808_{i}() {{ let {{ w128, y128: yv }} = {{ w128: {a}, y128: {b} }}; let [a129, c129] = [w128 + 666, yv + 667]; return a129 * c129; }} ds2808_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2808_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2814_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2814_2814;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1565) + 1;
			let b = (next() % 1399) + 1;
			let programs = [
				format!("function cf2814_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1067 === 0) s += k; else continue; }} return s + {a}; }} cf2814_{i}({b});"),
				format!("function cl2814_{i}(x = {a}) {{ let g = (y) => x * 1067 + y + {b}; return g(1068); }} cl2814_{i}();"),
				format!("function tb2814_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1398) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2814_{i}();"),
				if i % 5 == 0 {
					format!("function bad2814_{i}() {{ let {{ w134 = {a} = {{ w134: {b} /* trunc")
				} else {
					format!("function ds2814_{i}() {{ let {{ w134, y134: yv }} = {{ w134: {a}, y134: {b} }}; let [a135, c135] = [w134 + 672, yv + 673]; return a135 * c135; }} ds2814_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2814_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2820_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2820_2820;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1571) + 1;
			let b = (next() % 1405) + 1;
			let programs = [
				format!("function cf2820_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1073 === 0) s += k; else continue; }} return s + {a}; }} cf2820_{i}({b});"),
				format!("function cl2820_{i}(x = {a}) {{ let g = (y) => x * 1073 + y + {b}; return g(1074); }} cl2820_{i}();"),
				format!("function tb2820_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1404) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2820_{i}();"),
				if i % 5 == 0 {
					format!("function bad2820_{i}() {{ let {{ w140 = {a} = {{ w140: {b} /* trunc")
				} else {
					format!("function ds2820_{i}() {{ let {{ w140, y140: yv }} = {{ w140: {a}, y140: {b} }}; let [a141, c141] = [w140 + 678, yv + 679]; return a141 * c141; }} ds2820_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2820_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2826_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2826_2826;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1577) + 1;
			let b = (next() % 1411) + 1;
			let programs = [
				format!("function cf2826_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1079 === 0) s += k; else continue; }} return s + {a}; }} cf2826_{i}({b});"),
				format!("function cl2826_{i}(x = {a}) {{ let g = (y) => x * 1079 + y + {b}; return g(1080); }} cl2826_{i}();"),
				format!("function tb2826_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1410) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2826_{i}();"),
				if i % 5 == 0 {
					format!("function bad2826_{i}() {{ let {{ w146 = {a} = {{ w146: {b} /* trunc")
				} else {
					format!("function ds2826_{i}() {{ let {{ w146, y146: yv }} = {{ w146: {a}, y146: {b} }}; let [a147, c147] = [w146 + 684, yv + 685]; return a147 * c147; }} ds2826_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2826_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2832_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2832_2832;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1583) + 1;
			let b = (next() % 1417) + 1;
			let programs = [
				format!("function cf2832_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1085 === 0) s += k; else continue; }} return s + {a}; }} cf2832_{i}({b});"),
				format!("function cl2832_{i}(x = {a}) {{ let g = (y) => x * 1085 + y + {b}; return g(1086); }} cl2832_{i}();"),
				format!("function tb2832_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1416) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2832_{i}();"),
				if i % 5 == 0 {
					format!("function bad2832_{i}() {{ let {{ w152 = {a} = {{ w152: {b} /* trunc")
				} else {
					format!("function ds2832_{i}() {{ let {{ w152, y152: yv }} = {{ w152: {a}, y152: {b} }}; let [a153, c153] = [w152 + 690, yv + 691]; return a153 * c153; }} ds2832_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2832_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2838_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2838_2838;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1589) + 1;
			let b = (next() % 1423) + 1;
			let programs = [
				format!("function cf2838_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1091 === 0) s += k; else continue; }} return s + {a}; }} cf2838_{i}({b});"),
				format!("function cl2838_{i}(x = {a}) {{ let g = (y) => x * 1091 + y + {b}; return g(1092); }} cl2838_{i}();"),
				format!("function tb2838_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1422) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2838_{i}();"),
				if i % 5 == 0 {
					format!("function bad2838_{i}() {{ let {{ w158 = {a} = {{ w158: {b} /* trunc")
				} else {
					format!("function ds2838_{i}() {{ let {{ w158, y158: yv }} = {{ w158: {a}, y158: {b} }}; let [a159, c159] = [w158 + 696, yv + 697]; return a159 * c159; }} ds2838_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2838_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2844_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2844_2844;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1595) + 1;
			let b = (next() % 1429) + 1;
			let programs = [
				format!("function cf2844_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1097 === 0) s += k; else continue; }} return s + {a}; }} cf2844_{i}({b});"),
				format!("function cl2844_{i}(x = {a}) {{ let g = (y) => x * 1097 + y + {b}; return g(1098); }} cl2844_{i}();"),
				format!("function tb2844_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1428) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2844_{i}();"),
				if i % 5 == 0 {
					format!("function bad2844_{i}() {{ let {{ w164 = {a} = {{ w164: {b} /* trunc")
				} else {
					format!("function ds2844_{i}() {{ let {{ w164, y164: yv }} = {{ w164: {a}, y164: {b} }}; let [a165, c165] = [w164 + 702, yv + 703]; return a165 * c165; }} ds2844_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2844_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2850_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2850_2850;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1601) + 1;
			let b = (next() % 1435) + 1;
			let programs = [
				format!("function cf2850_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1103 === 0) s += k; else continue; }} return s + {a}; }} cf2850_{i}({b});"),
				format!("function cl2850_{i}(x = {a}) {{ let g = (y) => x * 1103 + y + {b}; return g(1104); }} cl2850_{i}();"),
				format!("function tb2850_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1434) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2850_{i}();"),
				if i % 5 == 0 {
					format!("function bad2850_{i}() {{ let {{ w170 = {a} = {{ w170: {b} /* trunc")
				} else {
					format!("function ds2850_{i}() {{ let {{ w170, y170: yv }} = {{ w170: {a}, y170: {b} }}; let [a171, c171] = [w170 + 708, yv + 709]; return a171 * c171; }} ds2850_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2850_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2856_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2856_2856;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1607) + 1;
			let b = (next() % 1441) + 1;
			let programs = [
				format!("function cf2856_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1109 === 0) s += k; else continue; }} return s + {a}; }} cf2856_{i}({b});"),
				format!("function cl2856_{i}(x = {a}) {{ let g = (y) => x * 1109 + y + {b}; return g(1110); }} cl2856_{i}();"),
				format!("function tb2856_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1440) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2856_{i}();"),
				if i % 5 == 0 {
					format!("function bad2856_{i}() {{ let {{ w176 = {a} = {{ w176: {b} /* trunc")
				} else {
					format!("function ds2856_{i}() {{ let {{ w176, y176: yv }} = {{ w176: {a}, y176: {b} }}; let [a177, c177] = [w176 + 714, yv + 715]; return a177 * c177; }} ds2856_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2856_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2862_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2862_2862;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1613) + 1;
			let b = (next() % 1447) + 1;
			let programs = [
				format!("function cf2862_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1117 === 0) s += k; else continue; }} return s + {a}; }} cf2862_{i}({b});"),
				format!("function cl2862_{i}(x = {a}) {{ let g = (y) => x * 1117 + y + {b}; return g(1118); }} cl2862_{i}();"),
				format!("function tb2862_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1446) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2862_{i}();"),
				if i % 5 == 0 {
					format!("function bad2862_{i}() {{ let {{ w177 = {a} = {{ w177: {b} /* trunc")
				} else {
					format!("function ds2862_{i}() {{ let {{ w177, y177: yv }} = {{ w177: {a}, y177: {b} }}; let [a178, c178] = [w177 + 716, yv + 717]; return a178 * c178; }} ds2862_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2862_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2868_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2868_2868;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1619) + 1;
			let b = (next() % 1451) + 1;
			let programs = [
				format!("function cf2868_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1123 === 0) s += k; else continue; }} return s + {a}; }} cf2868_{i}({b});"),
				format!("function cl2868_{i}(x = {a}) {{ let g = (y) => x * 1123 + y + {b}; return g(1124); }} cl2868_{i}();"),
				format!("function tb2868_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1450) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2868_{i}();"),
				if i % 5 == 0 {
					format!("function bad2868_{i}() {{ let {{ w178 = {a} = {{ w178: {b} /* trunc")
				} else {
					format!("function ds2868_{i}() {{ let {{ w178, y178: yv }} = {{ w178: {a}, y178: {b} }}; let [a179, c179] = [w178 + 718, yv + 719]; return a179 * c179; }} ds2868_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2868_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2874_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2874_2874;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1621) + 1;
			let b = (next() % 1455) + 1;
			let programs = [
				format!("function cf2874_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1129 === 0) s += k; else continue; }} return s + {a}; }} cf2874_{i}({b});"),
				format!("function cl2874_{i}(x = {a}) {{ let g = (y) => x * 1129 + y + {b}; return g(1130); }} cl2874_{i}();"),
				format!("function tb2874_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1454) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2874_{i}();"),
				if i % 5 == 0 {
					format!("function bad2874_{i}() {{ let {{ w179 = {a} = {{ w179: {b} /* trunc")
				} else {
					format!("function ds2874_{i}() {{ let {{ w179, y179: yv }} = {{ w179: {a}, y179: {b} }}; let [a180, c180] = [w179 + 720, yv + 721]; return a180 * c180; }} ds2874_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2874_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2880_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2880_2880;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1627) + 1;
			let b = (next() % 1459) + 1;
			let programs = [
				format!("function cf2880_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1151 === 0) s += k; else continue; }} return s + {a}; }} cf2880_{i}({b});"),
				format!("function cl2880_{i}(x = {a}) {{ let g = (y) => x * 1151 + y + {b}; return g(1152); }} cl2880_{i}();"),
				format!("function tb2880_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1458) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2880_{i}();"),
				if i % 5 == 0 {
					format!("function bad2880_{i}() {{ let {{ w180 = {a} = {{ w180: {b} /* trunc")
				} else {
					format!("function ds2880_{i}() {{ let {{ w180, y180: yv }} = {{ w180: {a}, y180: {b} }}; let [a181, c181] = [w180 + 722, yv + 723]; return a181 * c181; }} ds2880_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2880_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2886_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2886_2886;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1637) + 1;
			let b = (next() % 1463) + 1;
			let programs = [
				format!("function cf2886_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1153 === 0) s += k; else continue; }} return s + {a}; }} cf2886_{i}({b});"),
				format!("function cl2886_{i}(x = {a}) {{ let g = (y) => x * 1153 + y + {b}; return g(1154); }} cl2886_{i}();"),
				format!("function tb2886_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1462) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2886_{i}();"),
				if i % 5 == 0 {
					format!("function bad2886_{i}() {{ let {{ w181 = {a} = {{ w181: {b} /* trunc")
				} else {
					format!("function ds2886_{i}() {{ let {{ w181, y181: yv }} = {{ w181: {a}, y181: {b} }}; let [a182, c182] = [w181 + 724, yv + 725]; return a182 * c182; }} ds2886_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2886_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2892_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2892_2892;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1657) + 1;
			let b = (next() % 1471) + 1;
			let programs = [
				format!("function cf2892_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1163 === 0) s += k; else continue; }} return s + {a}; }} cf2892_{i}({b});"),
				format!("function cl2892_{i}(x = {a}) {{ let g = (y) => x * 1163 + y + {b}; return g(1164); }} cl2892_{i}();"),
				format!("function tb2892_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1470) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2892_{i}();"),
				if i % 5 == 0 {
					format!("function bad2892_{i}() {{ let {{ w182 = {a} = {{ w182: {b} /* trunc")
				} else {
					format!("function ds2892_{i}() {{ let {{ w182, y182: yv }} = {{ w182: {a}, y182: {b} }}; let [a183, c183] = [w182 + 726, yv + 727]; return a183 * c183; }} ds2892_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2892_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2898_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2898_2898;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1663) + 1;
			let b = (next() % 1481) + 1;
			let programs = [
				format!("function cf2898_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1171 === 0) s += k; else continue; }} return s + {a}; }} cf2898_{i}({b});"),
				format!("function cl2898_{i}(x = {a}) {{ let g = (y) => x * 1171 + y + {b}; return g(1172); }} cl2898_{i}();"),
				format!("function tb2898_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1480) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2898_{i}();"),
				if i % 5 == 0 {
					format!("function bad2898_{i}() {{ let {{ w183 = {a} = {{ w183: {b} /* trunc")
				} else {
					format!("function ds2898_{i}() {{ let {{ w183, y183: yv }} = {{ w183: {a}, y183: {b} }}; let [a184, c184] = [w183 + 728, yv + 729]; return a184 * c184; }} ds2898_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2898_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2904_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2904_2904;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1667) + 1;
			let b = (next() % 1483) + 1;
			let programs = [
				format!("function cf2904_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1181 === 0) s += k; else continue; }} return s + {a}; }} cf2904_{i}({b});"),
				format!("function cl2904_{i}(x = {a}) {{ let g = (y) => x * 1181 + y + {b}; return g(1182); }} cl2904_{i}();"),
				format!("function tb2904_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1482) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2904_{i}();"),
				if i % 5 == 0 {
					format!("function bad2904_{i}() {{ let {{ w184 = {a} = {{ w184: {b} /* trunc")
				} else {
					format!("function ds2904_{i}() {{ let {{ w184, y184: yv }} = {{ w184: {a}, y184: {b} }}; let [a185, c185] = [w184 + 730, yv + 731]; return a185 * c185; }} ds2904_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2904_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2910_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2910_2910;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1669) + 1;
			let b = (next() % 1487) + 1;
			let programs = [
				format!("function cf2910_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1187 === 0) s += k; else continue; }} return s + {a}; }} cf2910_{i}({b});"),
				format!("function cl2910_{i}(x = {a}) {{ let g = (y) => x * 1187 + y + {b}; return g(1188); }} cl2910_{i}();"),
				format!("function tb2910_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1486) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2910_{i}();"),
				if i % 5 == 0 {
					format!("function bad2910_{i}() {{ let {{ w185 = {a} = {{ w185: {b} /* trunc")
				} else {
					format!("function ds2910_{i}() {{ let {{ w185, y185: yv }} = {{ w185: {a}, y185: {b} }}; let [a186, c186] = [w185 + 732, yv + 733]; return a186 * c186; }} ds2910_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2910_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2916_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2916_2916;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1693) + 1;
			let b = (next() % 1489) + 1;
			let programs = [
				format!("function cf2916_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1193 === 0) s += k; else continue; }} return s + {a}; }} cf2916_{i}({b});"),
				format!("function cl2916_{i}(x = {a}) {{ let g = (y) => x * 1193 + y + {b}; return g(1194); }} cl2916_{i}();"),
				format!("function tb2916_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1488) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2916_{i}();"),
				if i % 5 == 0 {
					format!("function bad2916_{i}() {{ let {{ w186 = {a} = {{ w186: {b} /* trunc")
				} else {
					format!("function ds2916_{i}() {{ let {{ w186, y186: yv }} = {{ w186: {a}, y186: {b} }}; let [a187, c187] = [w186 + 734, yv + 735]; return a187 * c187; }} ds2916_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2916_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2922_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2922_2922;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1697) + 1;
			let b = (next() % 1493) + 1;
			let programs = [
				format!("function cf2922_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1201 === 0) s += k; else continue; }} return s + {a}; }} cf2922_{i}({b});"),
				format!("function cl2922_{i}(x = {a}) {{ let g = (y) => x * 1201 + y + {b}; return g(1202); }} cl2922_{i}();"),
				format!("function tb2922_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1492) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2922_{i}();"),
				if i % 5 == 0 {
					format!("function bad2922_{i}() {{ let {{ w187 = {a} = {{ w187: {b} /* trunc")
				} else {
					format!("function ds2922_{i}() {{ let {{ w187, y187: yv }} = {{ w187: {a}, y187: {b} }}; let [a188, c188] = [w187 + 736, yv + 737]; return a188 * c188; }} ds2922_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2922_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2928_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2928_2928;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1699) + 1;
			let b = (next() % 1499) + 1;
			let programs = [
				format!("function cf2928_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1213 === 0) s += k; else continue; }} return s + {a}; }} cf2928_{i}({b});"),
				format!("function cl2928_{i}(x = {a}) {{ let g = (y) => x * 1213 + y + {b}; return g(1214); }} cl2928_{i}();"),
				format!("function tb2928_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1498) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2928_{i}();"),
				if i % 5 == 0 {
					format!("function bad2928_{i}() {{ let {{ w188 = {a} = {{ w188: {b} /* trunc")
				} else {
					format!("function ds2928_{i}() {{ let {{ w188, y188: yv }} = {{ w188: {a}, y188: {b} }}; let [a189, c189] = [w188 + 738, yv + 739]; return a189 * c189; }} ds2928_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2928_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2934_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2934_2934;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1709) + 1;
			let b = (next() % 1511) + 1;
			let programs = [
				format!("function cf2934_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1217 === 0) s += k; else continue; }} return s + {a}; }} cf2934_{i}({b});"),
				format!("function cl2934_{i}(x = {a}) {{ let g = (y) => x * 1217 + y + {b}; return g(1218); }} cl2934_{i}();"),
				format!("function tb2934_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1510) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2934_{i}();"),
				if i % 5 == 0 {
					format!("function bad2934_{i}() {{ let {{ w189 = {a} = {{ w189: {b} /* trunc")
				} else {
					format!("function ds2934_{i}() {{ let {{ w189, y189: yv }} = {{ w189: {a}, y189: {b} }}; let [a190, c190] = [w189 + 740, yv + 741]; return a190 * c190; }} ds2934_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2934_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2940_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2940_2940;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1721) + 1;
			let b = (next() % 1523) + 1;
			let programs = [
				format!("function cf2940_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1223 === 0) s += k; else continue; }} return s + {a}; }} cf2940_{i}({b});"),
				format!("function cl2940_{i}(x = {a}) {{ let g = (y) => x * 1223 + y + {b}; return g(1224); }} cl2940_{i}();"),
				format!("function tb2940_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1522) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2940_{i}();"),
				if i % 5 == 0 {
					format!("function bad2940_{i}() {{ let {{ w190 = {a} = {{ w190: {b} /* trunc")
				} else {
					format!("function ds2940_{i}() {{ let {{ w190, y190: yv }} = {{ w190: {a}, y190: {b} }}; let [a191, c191] = [w190 + 742, yv + 743]; return a191 * c191; }} ds2940_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2940_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2946_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2946_2946;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1723) + 1;
			let b = (next() % 1531) + 1;
			let programs = [
				format!("function cf2946_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1229 === 0) s += k; else continue; }} return s + {a}; }} cf2946_{i}({b});"),
				format!("function cl2946_{i}(x = {a}) {{ let g = (y) => x * 1229 + y + {b}; return g(1230); }} cl2946_{i}();"),
				format!("function tb2946_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1530) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2946_{i}();"),
				if i % 5 == 0 {
					format!("function bad2946_{i}() {{ let {{ w191 = {a} = {{ w191: {b} /* trunc")
				} else {
					format!("function ds2946_{i}() {{ let {{ w191, y191: yv }} = {{ w191: {a}, y191: {b} }}; let [a192, c192] = [w191 + 744, yv + 745]; return a192 * c192; }} ds2946_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2946_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2952_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2952_2952;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1733) + 1;
			let b = (next() % 1543) + 1;
			let programs = [
				format!("function cf2952_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1231 === 0) s += k; else continue; }} return s + {a}; }} cf2952_{i}({b});"),
				format!("function cl2952_{i}(x = {a}) {{ let g = (y) => x * 1231 + y + {b}; return g(1232); }} cl2952_{i}();"),
				format!("function tb2952_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1542) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2952_{i}();"),
				if i % 5 == 0 {
					format!("function bad2952_{i}() {{ let {{ w192 = {a} = {{ w192: {b} /* trunc")
				} else {
					format!("function ds2952_{i}() {{ let {{ w192, y192: yv }} = {{ w192: {a}, y192: {b} }}; let [a193, c193] = [w192 + 746, yv + 747]; return a193 * c193; }} ds2952_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2952_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2958_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2958_2958;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1741) + 1;
			let b = (next() % 1549) + 1;
			let programs = [
				format!("function cf2958_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1237 === 0) s += k; else continue; }} return s + {a}; }} cf2958_{i}({b});"),
				format!("function cl2958_{i}(x = {a}) {{ let g = (y) => x * 1237 + y + {b}; return g(1238); }} cl2958_{i}();"),
				format!("function tb2958_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1548) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2958_{i}();"),
				if i % 5 == 0 {
					format!("function bad2958_{i}() {{ let {{ w193 = {a} = {{ w193: {b} /* trunc")
				} else {
					format!("function ds2958_{i}() {{ let {{ w193, y193: yv }} = {{ w193: {a}, y193: {b} }}; let [a194, c194] = [w193 + 748, yv + 749]; return a194 * c194; }} ds2958_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2958_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2964_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2964_2964;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1747) + 1;
			let b = (next() % 1553) + 1;
			let programs = [
				format!("function cf2964_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1249 === 0) s += k; else continue; }} return s + {a}; }} cf2964_{i}({b});"),
				format!("function cl2964_{i}(x = {a}) {{ let g = (y) => x * 1249 + y + {b}; return g(1250); }} cl2964_{i}();"),
				format!("function tb2964_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1552) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2964_{i}();"),
				if i % 5 == 0 {
					format!("function bad2964_{i}() {{ let {{ w194 = {a} = {{ w194: {b} /* trunc")
				} else {
					format!("function ds2964_{i}() {{ let {{ w194, y194: yv }} = {{ w194: {a}, y194: {b} }}; let [a195, c195] = [w194 + 750, yv + 751]; return a195 * c195; }} ds2964_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2964_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2970_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2970_2970;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1753) + 1;
			let b = (next() % 1559) + 1;
			let programs = [
				format!("function cf2970_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1259 === 0) s += k; else continue; }} return s + {a}; }} cf2970_{i}({b});"),
				format!("function cl2970_{i}(x = {a}) {{ let g = (y) => x * 1259 + y + {b}; return g(1260); }} cl2970_{i}();"),
				format!("function tb2970_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1558) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2970_{i}();"),
				if i % 5 == 0 {
					format!("function bad2970_{i}() {{ let {{ w195 = {a} = {{ w195: {b} /* trunc")
				} else {
					format!("function ds2970_{i}() {{ let {{ w195, y195: yv }} = {{ w195: {a}, y195: {b} }}; let [a196, c196] = [w195 + 752, yv + 753]; return a196 * c196; }} ds2970_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2970_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2976_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2976_2976;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1759) + 1;
			let b = (next() % 1567) + 1;
			let programs = [
				format!("function cf2976_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1277 === 0) s += k; else continue; }} return s + {a}; }} cf2976_{i}({b});"),
				format!("function cl2976_{i}(x = {a}) {{ let g = (y) => x * 1277 + y + {b}; return g(1278); }} cl2976_{i}();"),
				format!("function tb2976_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1566) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2976_{i}();"),
				if i % 5 == 0 {
					format!("function bad2976_{i}() {{ let {{ w196 = {a} = {{ w196: {b} /* trunc")
				} else {
					format!("function ds2976_{i}() {{ let {{ w196, y196: yv }} = {{ w196: {a}, y196: {b} }}; let [a197, c197] = [w196 + 754, yv + 755]; return a197 * c197; }} ds2976_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2976_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2982_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2982_2982;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1777) + 1;
			let b = (next() % 1571) + 1;
			let programs = [
				format!("function cf2982_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1279 === 0) s += k; else continue; }} return s + {a}; }} cf2982_{i}({b});"),
				format!("function cl2982_{i}(x = {a}) {{ let g = (y) => x * 1279 + y + {b}; return g(1280); }} cl2982_{i}();"),
				format!("function tb2982_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1570) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2982_{i}();"),
				if i % 5 == 0 {
					format!("function bad2982_{i}() {{ let {{ w197 = {a} = {{ w197: {b} /* trunc")
				} else {
					format!("function ds2982_{i}() {{ let {{ w197, y197: yv }} = {{ w197: {a}, y197: {b} }}; let [a198, c198] = [w197 + 756, yv + 757]; return a198 * c198; }} ds2982_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2982_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2988_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2988_2988;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1783) + 1;
			let b = (next() % 1579) + 1;
			let programs = [
				format!("function cf2988_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1283 === 0) s += k; else continue; }} return s + {a}; }} cf2988_{i}({b});"),
				format!("function cl2988_{i}(x = {a}) {{ let g = (y) => x * 1283 + y + {b}; return g(1284); }} cl2988_{i}();"),
				format!("function tb2988_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1578) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2988_{i}();"),
				if i % 5 == 0 {
					format!("function bad2988_{i}() {{ let {{ w198 = {a} = {{ w198: {b} /* trunc")
				} else {
					format!("function ds2988_{i}() {{ let {{ w198, y198: yv }} = {{ w198: {a}, y198: {b} }}; let [a199, c199] = [w198 + 758, yv + 759]; return a199 * c199; }} ds2988_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2988_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave2994_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x2994_2994;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1787) + 1;
			let b = (next() % 1583) + 1;
			let programs = [
				format!("function cf2994_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1289 === 0) s += k; else continue; }} return s + {a}; }} cf2994_{i}({b});"),
				format!("function cl2994_{i}(x = {a}) {{ let g = (y) => x * 1289 + y + {b}; return g(1290); }} cl2994_{i}();"),
				format!("function tb2994_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1582) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb2994_{i}();"),
				if i % 5 == 0 {
					format!("function bad2994_{i}() {{ let {{ w199 = {a} = {{ w199: {b} /* trunc")
				} else {
					format!("function ds2994_{i}() {{ let {{ w199, y199: yv }} = {{ w199: {a}, y199: {b} }}; let [a200, c200] = [w199 + 760, yv + 761]; return a200 * c200; }} ds2994_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w2994_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3000_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3000_3000;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1789) + 1;
			let b = (next() % 1597) + 1;
			let programs = [
				format!("function cf3000_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1291 === 0) s += k; else continue; }} return s + {a}; }} cf3000_{i}({b});"),
				format!("function cl3000_{i}(x = {a}) {{ let g = (y) => x * 1291 + y + {b}; return g(1292); }} cl3000_{i}();"),
				format!("function tb3000_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1596) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3000_{i}();"),
				if i % 5 == 0 {
					format!("function bad3000_{i}() {{ let {{ w200 = {a} = {{ w200: {b} /* trunc")
				} else {
					format!("function ds3000_{i}() {{ let {{ w200, y200: yv }} = {{ w200: {a}, y200: {b} }}; let [a201, c201] = [w200 + 762, yv + 763]; return a201 * c201; }} ds3000_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3000_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3006_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3006_3006;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1801) + 1;
			let b = (next() % 1601) + 1;
			let programs = [
				format!("function cf3006_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1297 === 0) s += k; else continue; }} return s + {a}; }} cf3006_{i}({b});"),
				format!("function cl3006_{i}(x = {a}) {{ let g = (y) => x * 1297 + y + {b}; return g(1298); }} cl3006_{i}();"),
				format!("function tb3006_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1600) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3006_{i}();"),
				if i % 5 == 0 {
					format!("function bad3006_{i}() {{ let {{ w201 = {a} = {{ w201: {b} /* trunc")
				} else {
					format!("function ds3006_{i}() {{ let {{ w201, y201: yv }} = {{ w201: {a}, y201: {b} }}; let [a202, c202] = [w201 + 764, yv + 765]; return a202 * c202; }} ds3006_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3006_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3012_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3012_3012;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1811) + 1;
			let b = (next() % 1607) + 1;
			let programs = [
				format!("function cf3012_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1301 === 0) s += k; else continue; }} return s + {a}; }} cf3012_{i}({b});"),
				format!("function cl3012_{i}(x = {a}) {{ let g = (y) => x * 1301 + y + {b}; return g(1302); }} cl3012_{i}();"),
				format!("function tb3012_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1606) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3012_{i}();"),
				if i % 5 == 0 {
					format!("function bad3012_{i}() {{ let {{ w202 = {a} = {{ w202: {b} /* trunc")
				} else {
					format!("function ds3012_{i}() {{ let {{ w202, y202: yv }} = {{ w202: {a}, y202: {b} }}; let [a203, c203] = [w202 + 766, yv + 767]; return a203 * c203; }} ds3012_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3012_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3018_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3018_3018;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1823) + 1;
			let b = (next() % 1609) + 1;
			let programs = [
				format!("function cf3018_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1303 === 0) s += k; else continue; }} return s + {a}; }} cf3018_{i}({b});"),
				format!("function cl3018_{i}(x = {a}) {{ let g = (y) => x * 1303 + y + {b}; return g(1304); }} cl3018_{i}();"),
				format!("function tb3018_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1608) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3018_{i}();"),
				if i % 5 == 0 {
					format!("function bad3018_{i}() {{ let {{ w203 = {a} = {{ w203: {b} /* trunc")
				} else {
					format!("function ds3018_{i}() {{ let {{ w203, y203: yv }} = {{ w203: {a}, y203: {b} }}; let [a204, c204] = [w203 + 768, yv + 769]; return a204 * c204; }} ds3018_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3018_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3024_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3024_3024;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1831) + 1;
			let b = (next() % 1613) + 1;
			let programs = [
				format!("function cf3024_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1307 === 0) s += k; else continue; }} return s + {a}; }} cf3024_{i}({b});"),
				format!("function cl3024_{i}(x = {a}) {{ let g = (y) => x * 1307 + y + {b}; return g(1308); }} cl3024_{i}();"),
				format!("function tb3024_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1612) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3024_{i}();"),
				if i % 5 == 0 {
					format!("function bad3024_{i}() {{ let {{ w204 = {a} = {{ w204: {b} /* trunc")
				} else {
					format!("function ds3024_{i}() {{ let {{ w204, y204: yv }} = {{ w204: {a}, y204: {b} }}; let [a205, c205] = [w204 + 770, yv + 771]; return a205 * c205; }} ds3024_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3024_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3030_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3030_3030;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1847) + 1;
			let b = (next() % 1619) + 1;
			let programs = [
				format!("function cf3030_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1319 === 0) s += k; else continue; }} return s + {a}; }} cf3030_{i}({b});"),
				format!("function cl3030_{i}(x = {a}) {{ let g = (y) => x * 1319 + y + {b}; return g(1320); }} cl3030_{i}();"),
				format!("function tb3030_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1618) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3030_{i}();"),
				if i % 5 == 0 {
					format!("function bad3030_{i}() {{ let {{ w205 = {a} = {{ w205: {b} /* trunc")
				} else {
					format!("function ds3030_{i}() {{ let {{ w205, y205: yv }} = {{ w205: {a}, y205: {b} }}; let [a206, c206] = [w205 + 772, yv + 773]; return a206 * c206; }} ds3030_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3030_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3036_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3036_3036;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1861) + 1;
			let b = (next() % 1621) + 1;
			let programs = [
				format!("function cf3036_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1321 === 0) s += k; else continue; }} return s + {a}; }} cf3036_{i}({b});"),
				format!("function cl3036_{i}(x = {a}) {{ let g = (y) => x * 1321 + y + {b}; return g(1322); }} cl3036_{i}();"),
				format!("function tb3036_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1620) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3036_{i}();"),
				if i % 5 == 0 {
					format!("function bad3036_{i}() {{ let {{ w206 = {a} = {{ w206: {b} /* trunc")
				} else {
					format!("function ds3036_{i}() {{ let {{ w206, y206: yv }} = {{ w206: {a}, y206: {b} }}; let [a207, c207] = [w206 + 774, yv + 775]; return a207 * c207; }} ds3036_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3036_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3042_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3042_3042;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1867) + 1;
			let b = (next() % 1627) + 1;
			let programs = [
				format!("function cf3042_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1327 === 0) s += k; else continue; }} return s + {a}; }} cf3042_{i}({b});"),
				format!("function cl3042_{i}(x = {a}) {{ let g = (y) => x * 1327 + y + {b}; return g(1328); }} cl3042_{i}();"),
				format!("function tb3042_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1626) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3042_{i}();"),
				if i % 5 == 0 {
					format!("function bad3042_{i}() {{ let {{ w207 = {a} = {{ w207: {b} /* trunc")
				} else {
					format!("function ds3042_{i}() {{ let {{ w207, y207: yv }} = {{ w207: {a}, y207: {b} }}; let [a208, c208] = [w207 + 776, yv + 777]; return a208 * c208; }} ds3042_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3042_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3048_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3048_3048;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1871) + 1;
			let b = (next() % 1637) + 1;
			let programs = [
				format!("function cf3048_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1361 === 0) s += k; else continue; }} return s + {a}; }} cf3048_{i}({b});"),
				format!("function cl3048_{i}(x = {a}) {{ let g = (y) => x * 1361 + y + {b}; return g(1362); }} cl3048_{i}();"),
				format!("function tb3048_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1636) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3048_{i}();"),
				if i % 5 == 0 {
					format!("function bad3048_{i}() {{ let {{ w208 = {a} = {{ w208: {b} /* trunc")
				} else {
					format!("function ds3048_{i}() {{ let {{ w208, y208: yv }} = {{ w208: {a}, y208: {b} }}; let [a209, c209] = [w208 + 778, yv + 779]; return a209 * c209; }} ds3048_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3048_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3054_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3054_3054;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1873) + 1;
			let b = (next() % 1657) + 1;
			let programs = [
				format!("function cf3054_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1367 === 0) s += k; else continue; }} return s + {a}; }} cf3054_{i}({b});"),
				format!("function cl3054_{i}(x = {a}) {{ let g = (y) => x * 1367 + y + {b}; return g(1368); }} cl3054_{i}();"),
				format!("function tb3054_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1656) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3054_{i}();"),
				if i % 5 == 0 {
					format!("function bad3054_{i}() {{ let {{ z209 = {a} = {{ z209: {b} /* trunc")
				} else {
					format!("function ds3054_{i}() {{ let {{ z209, a210: av }} = {{ z209: {a}, a210: {b} }}; let [b210, d210] = [z209 + 780, av + 781]; return b210 * d210; }} ds3054_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3054_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3060_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3060_3060;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1877) + 1;
			let b = (next() % 1663) + 1;
			let programs = [
				format!("function cf3060_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1373 === 0) s += k; else continue; }} return s + {a}; }} cf3060_{i}({b});"),
				format!("function cl3060_{i}(x = {a}) {{ let g = (y) => x * 1373 + y + {b}; return g(1374); }} cl3060_{i}();"),
				format!("function tb3060_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 1662) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3060_{i}();"),
				if i % 5 == 0 {
					format!("function bad3060_{i}() {{ let {{ a210 = {a} = {{ a210: {b} /* trunc")
				} else {
					format!("function ds3060_{i}() {{ let {{ a210, b211: bv }} = {{ a210: {a}, b211: {b} }}; let [c211, e211] = [a210 + 782, bv + 783]; return c211 * e211; }} ds3060_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3060_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3066_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3066_3066;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1879) + 1;
			let b = (next() % 1667) + 1;
			let programs = [
				format!("function cf3066_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1381 === 0) s += k; else continue; }} return s + {a}; }} cf3066_{i}({b});"),
				format!("function cl3066_{i}(x = {a}) {{ let g = (y) => x * 1381 + y + {b}; return g(1382); }} cl3066_{i}();"),
				format!("function tb3066_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1666) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3066_{i}();"),
				if i % 5 == 0 {
					format!("function bad3066_{i}() {{ let {{ b211 = {a} = {{ b211: {b} /* trunc")
				} else {
					format!("function ds3066_{i}() {{ let {{ b211, c212: cv }} = {{ b211: {a}, c212: {b} }}; let [d212, f212] = [b211 + 784, cv + 785]; return d212 * f212; }} ds3066_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3066_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3072_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3072_3072;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1889) + 1;
			let b = (next() % 1669) + 1;
			let programs = [
				format!("function cf3072_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1399 === 0) s += k; else continue; }} return s + {a}; }} cf3072_{i}({b});"),
				format!("function cl3072_{i}(x = {a}) {{ let g = (y) => x * 1399 + y + {b}; return g(1400); }} cl3072_{i}();"),
				format!("function tb3072_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1668) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3072_{i}();"),
				if i % 5 == 0 {
					format!("function bad3072_{i}() {{ let {{ c212 = {a} = {{ c212: {b} /* trunc")
				} else {
					format!("function ds3072_{i}() {{ let {{ c212, d213: dv }} = {{ c212: {a}, d213: {b} }}; let [e213, g213] = [c212 + 786, dv + 787]; return e213 * g213; }} ds3072_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3072_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3078_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3078_3078;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1901) + 1;
			let b = (next() % 1693) + 1;
			let programs = [
				format!("function cf3078_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1409 === 0) s += k; else continue; }} return s + {a}; }} cf3078_{i}({b});"),
				format!("function cl3078_{i}(x = {a}) {{ let g = (y) => x * 1409 + y + {b}; return g(1410); }} cl3078_{i}();"),
				format!("function tb3078_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1692) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3078_{i}();"),
				if i % 5 == 0 {
					format!("function bad3078_{i}() {{ let {{ d213 = {a} = {{ d213: {b} /* trunc")
				} else {
					format!("function ds3078_{i}() {{ let {{ d213, e214: ev }} = {{ d213: {a}, e214: {b} }}; let [f214, h214] = [d213 + 788, ev + 789]; return f214 * h214; }} ds3078_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3078_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3084_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3084_3084;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1907) + 1;
			let b = (next() % 1697) + 1;
			let programs = [
				format!("function cf3084_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1423 === 0) s += k; else continue; }} return s + {a}; }} cf3084_{i}({b});"),
				format!("function cl3084_{i}(x = {a}) {{ let g = (y) => x * 1423 + y + {b}; return g(1424); }} cl3084_{i}();"),
				format!("function tb3084_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1696) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3084_{i}();"),
				if i % 5 == 0 {
					format!("function bad3084_{i}() {{ let {{ e214 = {a} = {{ e214: {b} /* trunc")
				} else {
					format!("function ds3084_{i}() {{ let {{ e214, f215: fv }} = {{ e214: {a}, f215: {b} }}; let [g215, j215] = [e214 + 790, fv + 791]; return g215 * j215; }} ds3084_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3084_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3090_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3090_3090;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1913) + 1;
			let b = (next() % 1699) + 1;
			let programs = [
				format!("function cf3090_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1427 === 0) s += k; else continue; }} return s + {a}; }} cf3090_{i}({b});"),
				format!("function cl3090_{i}(x = {a}) {{ let g = (y) => x * 1427 + y + {b}; return g(1428); }} cl3090_{i}();"),
				format!("function tb3090_{i}() {{ let u = new Uint8ClampedArray([{a}, {b}]); try {{ if ({a} > 1698) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3090_{i}();"),
				if i % 5 == 0 {
					format!("function bad3090_{i}() {{ let {{ f215 = {a} = {{ f215: {b} /* trunc")
				} else {
					format!("function ds3090_{i}() {{ let {{ f215, g216: gv }} = {{ f215: {a}, g216: {b} }}; let [h216, k216] = [f215 + 792, gv + 793]; return h216 * k216; }} ds3090_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3090_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3096_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3096_3096;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1931) + 1;
			let b = (next() % 1709) + 1;
			let programs = [
				format!("function cf3096_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1429 === 0) s += k; else continue; }} return s + {a}; }} cf3096_{i}({b});"),
				format!("function cl3096_{i}(x = {a}) {{ let g = (y) => x * 1429 + y + {b}; return g(1430); }} cl3096_{i}();"),
				format!("function tb3096_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1708) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3096_{i}();"),
				if i % 5 == 0 {
					format!("function bad3096_{i}() {{ let {{ g216 = {a} = {{ g216: {b} /* trunc")
				} else {
					format!("function ds3096_{i}() {{ let {{ g216, h217: hv }} = {{ g216: {a}, h217: {b} }}; let [j217, m217] = [g216 + 794, hv + 795]; return j217 * m217; }} ds3096_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3096_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3102_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3102_3102;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1933) + 1;
			let b = (next() % 1721) + 1;
			let programs = [
				format!("function cf3102_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1433 === 0) s += k; else continue; }} return s + {a}; }} cf3102_{i}({b});"),
				format!("function cl3102_{i}(x = {a}) {{ let g = (y) => x * 1433 + y + {b}; return g(1434); }} cl3102_{i}();"),
				format!("function tb3102_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1720) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3102_{i}();"),
				if i % 5 == 0 {
					format!("function bad3102_{i}() {{ let {{ h217 = {a} = {{ h217: {b} /* trunc")
				} else {
					format!("function ds3102_{i}() {{ let {{ h217, j218: jv }} = {{ h217: {a}, j218: {b} }}; let [k218, n218] = [h217 + 796, jv + 797]; return k218 * n218; }} ds3102_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3102_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3108_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3108_3108;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1949) + 1;
			let b = (next() % 1723) + 1;
			let programs = [
				format!("function cf3108_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1439 === 0) s += k; else continue; }} return s + {a}; }} cf3108_{i}({b});"),
				format!("function cl3108_{i}(x = {a}) {{ let g = (y) => x * 1439 + y + {b}; return g(1440); }} cl3108_{i}();"),
				format!("function tb3108_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1722) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3108_{i}();"),
				if i % 5 == 0 {
					format!("function bad3108_{i}() {{ let {{ j218 = {a} = {{ j218: {b} /* trunc")
				} else {
					format!("function ds3108_{i}() {{ let {{ j218, k219: kv }} = {{ j218: {a}, k219: {b} }}; let [m219, p219] = [j218 + 798, kv + 799]; return m219 * p219; }} ds3108_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3108_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3114_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3114_3114;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1951) + 1;
			let b = (next() % 1733) + 1;
			let programs = [
				format!("function cf3114_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1447 === 0) s += k; else continue; }} return s + {a}; }} cf3114_{i}({b});"),
				format!("function cl3114_{i}(x = {a}) {{ let g = (y) => x * 1447 + y + {b}; return g(1448); }} cl3114_{i}();"),
				format!("function tb3114_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 1732) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3114_{i}();"),
				if i % 5 == 0 {
					format!("function bad3114_{i}() {{ let {{ k219 = {a} = {{ k219: {b} /* trunc")
				} else {
					format!("function ds3114_{i}() {{ let {{ k219, m220: mv }} = {{ k219: {a}, m220: {b} }}; let [n220, q220] = [k219 + 800, mv + 801]; return n220 * q220; }} ds3114_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3114_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3120_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3120_3120;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1973) + 1;
			let b = (next() % 1741) + 1;
			let programs = [
				format!("function cf3120_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1451 === 0) s += k; else continue; }} return s + {a}; }} cf3120_{i}({b});"),
				format!("function cl3120_{i}(x = {a}) {{ let g = (y) => x * 1451 + y + {b}; return g(1452); }} cl3120_{i}();"),
				format!("function tb3120_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1740) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3120_{i}();"),
				if i % 5 == 0 {
					format!("function bad3120_{i}() {{ let {{ m220 = {a} = {{ m220: {b} /* trunc")
				} else {
					format!("function ds3120_{i}() {{ let {{ m220, n221: nv }} = {{ m220: {a}, n221: {b} }}; let [p221, r221] = [m220 + 802, nv + 803]; return p221 * r221; }} ds3120_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3120_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3126_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3126_3126;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1979) + 1;
			let b = (next() % 1747) + 1;
			let programs = [
				format!("function cf3126_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1453 === 0) s += k; else continue; }} return s + {a}; }} cf3126_{i}({b});"),
				format!("function cl3126_{i}(x = {a}) {{ let g = (y) => x * 1453 + y + {b}; return g(1454); }} cl3126_{i}();"),
				format!("function tb3126_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1746) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3126_{i}();"),
				if i % 5 == 0 {
					format!("function bad3126_{i}() {{ let {{ n221 = {a} = {{ n221: {b} /* trunc")
				} else {
					format!("function ds3126_{i}() {{ let {{ n221, p222: pv }} = {{ n221: {a}, p222: {b} }}; let [q222, s222] = [n221 + 804, pv + 805]; return q222 * s222; }} ds3126_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3126_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3132_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3132_3132;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1987) + 1;
			let b = (next() % 1753) + 1;
			let programs = [
				format!("function cf3132_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1459 === 0) s += k; else continue; }} return s + {a}; }} cf3132_{i}({b});"),
				format!("function cl3132_{i}(x = {a}) {{ let g = (y) => x * 1459 + y + {b}; return g(1460); }} cl3132_{i}();"),
				format!("function tb3132_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1752) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3132_{i}();"),
				if i % 5 == 0 {
					format!("function bad3132_{i}() {{ let {{ p222 = {a} = {{ p222: {b} /* trunc")
				} else {
					format!("function ds3132_{i}() {{ let {{ p222, q223: qv }} = {{ p222: {a}, q223: {b} }}; let [r223, t223] = [p222 + 806, qv + 807]; return r223 * t223; }} ds3132_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3132_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3138_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3138_3138;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1993) + 1;
			let b = (next() % 1759) + 1;
			let programs = [
				format!("function cf3138_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1471 === 0) s += k; else continue; }} return s + {a}; }} cf3138_{i}({b});"),
				format!("function cl3138_{i}(x = {a}) {{ let g = (y) => x * 1471 + y + {b}; return g(1472); }} cl3138_{i}();"),
				format!("function tb3138_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1758) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3138_{i}();"),
				if i % 5 == 0 {
					format!("function bad3138_{i}() {{ let {{ q223 = {a} = {{ q223: {b} /* trunc")
				} else {
					format!("function ds3138_{i}() {{ let {{ q223, r224: rv }} = {{ q223: {a}, r224: {b} }}; let [s224, u224] = [q223 + 808, rv + 809]; return s224 * u224; }} ds3138_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3138_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3144_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3144_3144;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1997) + 1;
			let b = (next() % 1777) + 1;
			let programs = [
				format!("function cf3144_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1481 === 0) s += k; else continue; }} return s + {a}; }} cf3144_{i}({b});"),
				format!("function cl3144_{i}(x = {a}) {{ let g = (y) => x * 1481 + y + {b}; return g(1482); }} cl3144_{i}();"),
				format!("function tb3144_{i}() {{ let u = new Uint8ClampedArray([{a}, {b}]); try {{ if ({a} > 1776) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3144_{i}();"),
				if i % 5 == 0 {
					format!("function bad3144_{i}() {{ let {{ r224 = {a} = {{ r224: {b} /* trunc")
				} else {
					format!("function ds3144_{i}() {{ let {{ r224, s225: sv }} = {{ r224: {a}, s225: {b} }}; let [t225, v225] = [r224 + 810, sv + 811]; return t225 * v225; }} ds3144_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3144_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3150_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3150_3150;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 1999) + 1;
			let b = (next() % 1783) + 1;
			let programs = [
				format!("function cf3150_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1483 === 0) s += k; else continue; }} return s + {a}; }} cf3150_{i}({b});"),
				format!("function cl3150_{i}(x = {a}) {{ let g = (y) => x * 1483 + y + {b}; return g(1484); }} cl3150_{i}();"),
				format!("function tb3150_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1782) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3150_{i}();"),
				if i % 5 == 0 {
					format!("function bad3150_{i}() {{ let {{ s225 = {a} = {{ s225: {b} /* trunc")
				} else {
					format!("function ds3150_{i}() {{ let {{ s225, t226: tv }} = {{ s225: {a}, t226: {b} }}; let [u226, w226] = [s225 + 812, tv + 813]; return u226 * w226; }} ds3150_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3150_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3156_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3156_3156;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2003) + 1;
			let b = (next() % 1787) + 1;
			let programs = [
				format!("function cf3156_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1487 === 0) s += k; else continue; }} return s + {a}; }} cf3156_{i}({b});"),
				format!("function cl3156_{i}(x = {a}) {{ let g = (y) => x * 1487 + y + {b}; return g(1488); }} cl3156_{i}();"),
				format!("function tb3156_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1786) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3156_{i}();"),
				if i % 5 == 0 {
					format!("function bad3156_{i}() {{ let {{ t226 = {a} = {{ t226: {b} /* trunc")
				} else {
					format!("function ds3156_{i}() {{ let {{ t226, u227: uv }} = {{ t226: {a}, u227: {b} }}; let [v227, x227] = [t226 + 814, uv + 815]; return v227 * x227; }} ds3156_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3156_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3162_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3162_3162;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2011) + 1;
			let b = (next() % 1789) + 1;
			let programs = [
				format!("function cf3162_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1489 === 0) s += k; else continue; }} return s + {a}; }} cf3162_{i}({b});"),
				format!("function cl3162_{i}(x = {a}) {{ let g = (y) => x * 1489 + y + {b}; return g(1490); }} cl3162_{i}();"),
				format!("function tb3162_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1788) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3162_{i}();"),
				if i % 5 == 0 {
					format!("function bad3162_{i}() {{ let {{ u227 = {a} = {{ u227: {b} /* trunc")
				} else {
					format!("function ds3162_{i}() {{ let {{ u227, v228: vv }} = {{ u227: {a}, v228: {b} }}; let [w228, y228] = [u227 + 816, vv + 817]; return w228 * y228; }} ds3162_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3162_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3168_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3168_3168;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2017) + 1;
			let b = (next() % 1793) + 1;
			let programs = [
				format!("function cf3168_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1493 === 0) s += k; else continue; }} return s + {a}; }} cf3168_{i}({b});"),
				format!("function cl3168_{i}(x = {a}) {{ let g = (y) => x * 1493 + y + {b}; return g(1494); }} cl3168_{i}();"),
				format!("function tb3168_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1792) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3168_{i}();"),
				if i % 5 == 0 {
					format!("function bad3168_{i}() {{ let {{ v228 = {a} = {{ v228: {b} /* trunc")
				} else {
					format!("function ds3168_{i}() {{ let {{ v228, w229: wv }} = {{ v228: {a}, w229: {b} }}; let [x229, z229] = [v228 + 818, wv + 819]; return x229 * z229; }} ds3168_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3168_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3174_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3174_3174;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2027) + 1;
			let b = (next() % 1801) + 1;
			let programs = [
				format!("function cf3174_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1499 === 0) s += k; else continue; }} return s + {a}; }} cf3174_{i}({b});"),
				format!("function cl3174_{i}(x = {a}) {{ let g = (y) => x * 1499 + y + {b}; return g(1500); }} cl3174_{i}();"),
				format!("function tb3174_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1800) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3174_{i}();"),
				if i % 5 == 0 {
					format!("function bad3174_{i}() {{ let {{ w229 = {a} = {{ w229: {b} /* trunc")
				} else {
					format!("function ds3174_{i}() {{ let {{ w229, x230: xv }} = {{ w229: {a}, x230: {b} }}; let [y230, a231] = [w229 + 820, xv + 821]; return y230 * a231; }} ds3174_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3174_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3180_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3180_3180;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2029) + 1;
			let b = (next() % 1811) + 1;
			let programs = [
				format!("function cf3180_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1511 === 0) s += k; else continue; }} return s + {a}; }} cf3180_{i}({b});"),
				format!("function cl3180_{i}(x = {a}) {{ let g = (y) => x * 1511 + y + {b}; return g(1512); }} cl3180_{i}();"),
				format!("function tb3180_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1810) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3180_{i}();"),
				if i % 5 == 0 {
					format!("function bad3180_{i}() {{ let {{ x230 = {a} = {{ x230: {b} /* trunc")
				} else {
					format!("function ds3180_{i}() {{ let {{ x230, y231: yv }} = {{ x230: {a}, y231: {b} }}; let [z231, b232] = [x230 + 822, yv + 823]; return z231 * b232; }} ds3180_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3180_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3186_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3186_3186;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2039) + 1;
			let b = (next() % 1823) + 1;
			let programs = [
				format!("function cf3186_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1523 === 0) s += k; else continue; }} return s + {a}; }} cf3186_{i}({b});"),
				format!("function cl3186_{i}(x = {a}) {{ let g = (y) => x * 1523 + y + {b}; return g(1524); }} cl3186_{i}();"),
				format!("function tb3186_{i}() {{ let u = new Uint8ClampedArray([{a}, {b}]); try {{ if ({a} > 1822) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3186_{i}();"),
				if i % 5 == 0 {
					format!("function bad3186_{i}() {{ let {{ y231 = {a} = {{ y231: {b} /* trunc")
				} else {
					format!("function ds3186_{i}() {{ let {{ y231, z232: zv }} = {{ y231: {a}, z232: {b} }}; let [a233, c233] = [y231 + 824, zv + 825]; return a233 * c233; }} ds3186_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3186_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3192_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3192_3192;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2053) + 1;
			let b = (next() % 1831) + 1;
			let programs = [
				format!("function cf3192_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1531 === 0) s += k; else continue; }} return s + {a}; }} cf3192_{i}({b});"),
				format!("function cl3192_{i}(x = {a}) {{ let g = (y) => x * 1531 + y + {b}; return g(1532); }} cl3192_{i}();"),
				format!("function tb3192_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1830) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3192_{i}();"),
				if i % 5 == 0 {
					format!("function bad3192_{i}() {{ let {{ z232 = {a} = {{ z232: {b} /* trunc")
				} else {
					format!("function ds3192_{i}() {{ let {{ z232, a233: av }} = {{ z232: {a}, a233: {b} }}; let [b233, d233] = [z232 + 826, av + 827]; return b233 * d233; }} ds3192_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3192_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3198_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3198_3198;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2063) + 1;
			let b = (next() % 1847) + 1;
			let programs = [
				format!("function cf3198_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1543 === 0) s += k; else continue; }} return s + {a}; }} cf3198_{i}({b});"),
				format!("function cl3198_{i}(x = {a}) {{ let g = (y) => x * 1543 + y + {b}; return g(1544); }} cl3198_{i}();"),
				format!("function tb3198_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1846) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3198_{i}();"),
				if i % 5 == 0 {
					format!("function bad3198_{i}() {{ let {{ a233 = {a} = {{ a233: {b} /* trunc")
				} else {
					format!("function ds3198_{i}() {{ let {{ a233, b234: bv }} = {{ a233: {a}, b234: {b} }}; let [c234, e234] = [a233 + 828, bv + 829]; return c234 * e234; }} ds3198_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3198_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3204_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3204_3204;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2069) + 1;
			let b = (next() % 1861) + 1;
			let programs = [
				format!("function cf3204_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1549 === 0) s += k; else continue; }} return s + {a}; }} cf3204_{i}({b});"),
				format!("function cl3204_{i}(x = {a}) {{ let g = (y) => x * 1549 + y + {b}; return g(1550); }} cl3204_{i}();"),
				format!("function tb3204_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1860) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3204_{i}();"),
				if i % 5 == 0 {
					format!("function bad3204_{i}() {{ let {{ b234 = {a} = {{ b234: {b} /* trunc")
				} else {
					format!("function ds3204_{i}() {{ let {{ b234, c235: cv }} = {{ b234: {a}, c235: {b} }}; let [d235, f235] = [b234 + 830, cv + 831]; return d235 * f235; }} ds3204_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3204_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3210_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3210_3210;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2081) + 1;
			let b = (next() % 1867) + 1;
			let programs = [
				format!("function cf3210_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1553 === 0) s += k; else continue; }} return s + {a}; }} cf3210_{i}({b});"),
				format!("function cl3210_{i}(x = {a}) {{ let g = (y) => x * 1553 + y + {b}; return g(1554); }} cl3210_{i}();"),
				format!("function tb3210_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 1866) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3210_{i}();"),
				if i % 5 == 0 {
					format!("function bad3210_{i}() {{ let {{ d235 = {a} = {{ d235: {b} /* trunc")
				} else {
					format!("function ds3210_{i}() {{ let {{ d235, e236: ev }} = {{ d235: {a}, e236: {b} }}; let [g236, h236] = [d235 + 832, ev + 833]; return g236 * h236; }} ds3210_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3210_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3216_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3216_3216;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2083) + 1;
			let b = (next() % 1871) + 1;
			let programs = [
				format!("function cf3216_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1559 === 0) s += k; else continue; }} return s + {a}; }} cf3216_{i}({b});"),
				format!("function cl3216_{i}(x = {a}) {{ let g = (y) => x * 1559 + y + {b}; return g(1560); }} cl3216_{i}();"),
				format!("function tb3216_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1870) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3216_{i}();"),
				if i % 5 == 0 {
					format!("function bad3216_{i}() {{ let {{ e236 = {a} = {{ e236: {b} /* trunc")
				} else {
					format!("function ds3216_{i}() {{ let {{ e236, f237: fv }} = {{ e236: {a}, f237: {b} }}; let [h237, j237] = [e236 + 834, fv + 835]; return h237 * j237; }} ds3216_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3216_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3222_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3222_3222;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2087) + 1;
			let b = (next() % 1873) + 1;
			let programs = [
				format!("function cf3222_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1567 === 0) s += k; else continue; }} return s + {a}; }} cf3222_{i}({b});"),
				format!("function cl3222_{i}(x = {a}) {{ let g = (y) => x * 1567 + y + {b}; return g(1568); }} cl3222_{i}();"),
				format!("function tb3222_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1872) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3222_{i}();"),
				if i % 5 == 0 {
					format!("function bad3222_{i}() {{ let {{ f237 = {a} = {{ f237: {b} /* trunc")
				} else {
					format!("function ds3222_{i}() {{ let {{ f237, g238: gv }} = {{ f237: {a}, g238: {b} }}; let [j238, k238] = [f237 + 836, gv + 837]; return j238 * k238; }} ds3222_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3222_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3228_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3228_3228;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2089) + 1;
			let b = (next() % 1877) + 1;
			let programs = [
				format!("function cf3228_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1571 === 0) s += k; else continue; }} return s + {a}; }} cf3228_{i}({b});"),
				format!("function cl3228_{i}(x = {a}) {{ let g = (y) => x * 1571 + y + {b}; return g(1572); }} cl3228_{i}();"),
				format!("function tb3228_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1876) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3228_{i}();"),
				if i % 5 == 0 {
					format!("function bad3228_{i}() {{ let {{ g238 = {a} = {{ g238: {b} /* trunc")
				} else {
					format!("function ds3228_{i}() {{ let {{ g238, h239: hv }} = {{ g238: {a}, h239: {b} }}; let [k239, m239] = [g238 + 838, hv + 839]; return k239 * m239; }} ds3228_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3228_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3234_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3234_3234;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2099) + 1;
			let b = (next() % 1879) + 1;
			let programs = [
				format!("function cf3234_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1579 === 0) s += k; else continue; }} return s + {a}; }} cf3234_{i}({b});"),
				format!("function cl3234_{i}(x = {a}) {{ let g = (y) => x * 1579 + y + {b}; return g(1580); }} cl3234_{i}();"),
				format!("function tb3234_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1878) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3234_{i}();"),
				if i % 5 == 0 {
					format!("function bad3234_{i}() {{ let {{ h239 = {a} = {{ h239: {b} /* trunc")
				} else {
					format!("function ds3234_{i}() {{ let {{ h239, j240: jv }} = {{ h239: {a}, j240: {b} }}; let [m240, n240] = [h239 + 840, jv + 841]; return m240 * n240; }} ds3234_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3234_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3240_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3240_3240;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2111) + 1;
			let b = (next() % 1889) + 1;
			let programs = [
				format!("function cf3240_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1583 === 0) s += k; else continue; }} return s + {a}; }} cf3240_{i}({b});"),
				format!("function cl3240_{i}(x = {a}) {{ let g = (y) => x * 1583 + y + {b}; return g(1584); }} cl3240_{i}();"),
				format!("function tb3240_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1888) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3240_{i}();"),
				if i % 5 == 0 {
					format!("function bad3240_{i}() {{ let {{ j240 = {a} = {{ j240: {b} /* trunc")
				} else {
					format!("function ds3240_{i}() {{ let {{ j240, k241: kv }} = {{ j240: {a}, k241: {b} }}; let [n241, p241] = [j240 + 842, kv + 843]; return n241 * p241; }} ds3240_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3240_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3246_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3246_3246;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2113) + 1;
			let b = (next() % 1891) + 1;
			let programs = [
				format!("function cf3246_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1597 === 0) s += k; else continue; }} return s + {a}; }} cf3246_{i}({b});"),
				format!("function cl3246_{i}(x = {a}) {{ let g = (y) => x * 1597 + y + {b}; return g(1598); }} cl3246_{i}();"),
				format!("function tb3246_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1890) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3246_{i}();"),
				if i % 5 == 0 {
					format!("function bad3246_{i}() {{ let {{ k241 = {a} = {{ k241: {b} /* trunc")
				} else {
					format!("function ds3246_{i}() {{ let {{ k241, m242: mv }} = {{ k241: {a}, m242: {b} }}; let [p242, q242] = [k241 + 844, mv + 845]; return p242 * q242; }} ds3246_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3246_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3252_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3252_3252;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2129) + 1;
			let b = (next() % 1893) + 1;
			let programs = [
				format!("function cf3252_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1601 === 0) s += k; else continue; }} return s + {a}; }} cf3252_{i}({b});"),
				format!("function cl3252_{i}(x = {a}) {{ let g = (y) => x * 1601 + y + {b}; return g(1602); }} cl3252_{i}();"),
				format!("function tb3252_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1892) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3252_{i}();"),
				if i % 5 == 0 {
					format!("function bad3252_{i}() {{ let {{ m242 = {a} = {{ m242: {b} /* trunc")
				} else {
					format!("function ds3252_{i}() {{ let {{ m242, n243: nv }} = {{ m242: {a}, n243: {b} }}; let [q243, r243] = [m242 + 846, nv + 847]; return q243 * r243; }} ds3252_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3252_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3258_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3258_3258;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2131) + 1;
			let b = (next() % 1897) + 1;
			let programs = [
				format!("function cf3258_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1607 === 0) s += k; else continue; }} return s + {a}; }} cf3258_{i}({b});"),
				format!("function cl3258_{i}(x = {a}) {{ let g = (y) => x * 1607 + y + {b}; return g(1608); }} cl3258_{i}();"),
				format!("function tb3258_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 1896) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3258_{i}();"),
				if i % 5 == 0 {
					format!("function bad3258_{i}() {{ let {{ n243 = {a} = {{ n243: {b} /* trunc")
				} else {
					format!("function ds3258_{i}() {{ let {{ n243, p244: pv }} = {{ n243: {a}, p244: {b} }}; let [r244, s244] = [n243 + 848, pv + 849]; return r244 * s244; }} ds3258_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3258_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3264_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3264_3264;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2137) + 1;
			let b = (next() % 1901) + 1;
			let programs = [
				format!("function cf3264_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1609 === 0) s += k; else continue; }} return s + {a}; }} cf3264_{i}({b});"),
				format!("function cl3264_{i}(x = {a}) {{ let g = (y) => x * 1609 + y + {b}; return g(1610); }} cl3264_{i}();"),
				format!("function tb3264_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1900) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3264_{i}();"),
				if i % 5 == 0 {
					format!("function bad3264_{i}() {{ let {{ p244 = {a} = {{ p244: {b} /* trunc")
				} else {
					format!("function ds3264_{i}() {{ let {{ p244, q245: qv }} = {{ p244: {a}, q245: {b} }}; let [s245, t245] = [p244 + 850, qv + 851]; return s245 * t245; }} ds3264_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3264_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3270_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3270_3270;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2141) + 1;
			let b = (next() % 1907) + 1;
			let programs = [
				format!("function cf3270_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1613 === 0) s += k; else continue; }} return s + {a}; }} cf3270_{i}({b});"),
				format!("function cl3270_{i}(x = {a}) {{ let g = (y) => x * 1613 + y + {b}; return g(1614); }} cl3270_{i}();"),
				format!("function tb3270_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1906) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3270_{i}();"),
				if i % 5 == 0 {
					format!("function bad3270_{i}() {{ let {{ q245 = {a} = {{ q245: {b} /* trunc")
				} else {
					format!("function ds3270_{i}() {{ let {{ q245, r246: rv }} = {{ q245: {a}, r246: {b} }}; let [t246, u246] = [q245 + 852, rv + 853]; return t246 * u246; }} ds3270_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3270_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3276_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3276_3276;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2143) + 1;
			let b = (next() % 1913) + 1;
			let programs = [
				format!("function cf3276_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1619 === 0) s += k; else continue; }} return s + {a}; }} cf3276_{i}({b});"),
				format!("function cl3276_{i}(x = {a}) {{ let g = (y) => x * 1619 + y + {b}; return g(1620); }} cl3276_{i}();"),
				format!("function tb3276_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1912) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3276_{i}();"),
				if i % 5 == 0 {
					format!("function bad3276_{i}() {{ let {{ r246 = {a} = {{ r246: {b} /* trunc")
				} else {
					format!("function ds3276_{i}() {{ let {{ r246, s247: sv }} = {{ r246: {a}, s247: {b} }}; let [u247, v247] = [r246 + 854, sv + 855]; return u247 * v247; }} ds3276_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3276_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3282_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3282_3282;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2153) + 1;
			let b = (next() % 1931) + 1;
			let programs = [
				format!("function cf3282_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1621 === 0) s += k; else continue; }} return s + {a}; }} cf3282_{i}({b});"),
				format!("function cl3282_{i}(x = {a}) {{ let g = (y) => x * 1621 + y + {b}; return g(1622); }} cl3282_{i}();"),
				format!("function tb3282_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1930) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3282_{i}();"),
				if i % 5 == 0 {
					format!("function bad3282_{i}() {{ let {{ s247 = {a} = {{ s247: {b} /* trunc")
				} else {
					format!("function ds3282_{i}() {{ let {{ s247, t248: tv }} = {{ s247: {a}, t248: {b} }}; let [v248, w248] = [s247 + 856, tv + 857]; return v248 * w248; }} ds3282_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3282_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3288_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3288_3288;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2161) + 1;
			let b = (next() % 1933) + 1;
			let programs = [
				format!("function cf3288_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1627 === 0) s += k; else continue; }} return s + {a}; }} cf3288_{i}({b});"),
				format!("function cl3288_{i}(x = {a}) {{ let g = (y) => x * 1627 + y + {b}; return g(1628); }} cl3288_{i}();"),
				format!("function tb3288_{i}() {{ let u = new Uint32Array([{a}, {b}]); try {{ if ({a} > 1932) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3288_{i}();"),
				if i % 5 == 0 {
					format!("function bad3288_{i}() {{ let {{ t248 = {a} = {{ t248: {b} /* trunc")
				} else {
					format!("function ds3288_{i}() {{ let {{ t248, u249: uv }} = {{ t248: {a}, u249: {b} }}; let [w249, x249] = [t248 + 858, uv + 859]; return w249 * x249; }} ds3288_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3288_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3294_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3294_3294;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2179) + 1;
			let b = (next() % 1949) + 1;
			let programs = [
				format!("function cf3294_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1637 === 0) s += k; else continue; }} return s + {a}; }} cf3294_{i}({b});"),
				format!("function cl3294_{i}(x = {a}) {{ let g = (y) => x * 1637 + y + {b}; return g(1638); }} cl3294_{i}();"),
				format!("function tb3294_{i}() {{ let u = new Int32Array([{a}, {b}]); try {{ if ({a} > 1948) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3294_{i}();"),
				if i % 5 == 0 {
					format!("function bad3294_{i}() {{ let {{ u249 = {a} = {{ u249: {b} /* trunc")
				} else {
					format!("function ds3294_{i}() {{ let {{ u249, v250: vv }} = {{ u249: {a}, v250: {b} }}; let [x250, y250] = [u249 + 860, vv + 861]; return x250 * y250; }} ds3294_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3294_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3300_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3300_3300;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2203) + 1;
			let b = (next() % 1951) + 1;
			let programs = [
				format!("function cf3300_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1657 === 0) s += k; else continue; }} return s + {a}; }} cf3300_{i}({b});"),
				format!("function cl3300_{i}(x = {a}) {{ let g = (y) => x * 1657 + y + {b}; return g(1658); }} cl3300_{i}();"),
				format!("function tb3300_{i}() {{ let u = new Uint8Array([{a}, {b}]); try {{ if ({a} > 1950) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3300_{i}();"),
				if i % 5 == 0 {
					format!("function bad3300_{i}() {{ let {{ v250 = {a} = {{ v250: {b} /* trunc")
				} else {
					format!("function ds3300_{i}() {{ let {{ v250, w251: wv }} = {{ v250: {a}, w251: {b} }}; let [y251, z251] = [v250 + 862, wv + 863]; return y251 * z251; }} ds3300_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3300_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3306_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3306_3306;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2207) + 1;
			let b = (next() % 1973) + 1;
			let programs = [
				format!("function cf3306_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1663 === 0) s += k; else continue; }} return s + {a}; }} cf3306_{i}({b});"),
				format!("function cl3306_{i}(x = {a}) {{ let g = (y) => x * 1663 + y + {b}; return g(1664); }} cl3306_{i}();"),
				format!("function tb3306_{i}() {{ let u = new Uint16Array([{a}, {b}]); try {{ if ({a} > 1972) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3306_{i}();"),
				if i % 5 == 0 {
					format!("function bad3306_{i}() {{ let {{ w251 = {a} = {{ w251: {b} /* trunc")
				} else {
					format!("function ds3306_{i}() {{ let {{ w251, x252: xv }} = {{ w251: {a}, x252: {b} }}; let [z252, a252] = [w251 + 864, xv + 865]; return z252 * a252; }} ds3306_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3306_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3312_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3312_3312;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2213) + 1;
			let b = (next() % 1979) + 1;
			let programs = [
				format!("function cf3312_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1667 === 0) s += k; else continue; }} return s + {a}; }} cf3312_{i}({b});"),
				format!("function cl3312_{i}(x = {a}) {{ let g = (y) => x * 1667 + y + {b}; return g(1668); }} cl3312_{i}();"),
				format!("function tb3312_{i}() {{ let u = new Int8Array([{a}, {b}]); try {{ if ({a} > 1978) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3312_{i}();"),
				if i % 5 == 0 {
					format!("function bad3312_{i}() {{ let {{ x252 = {a} = {{ x252: {b} /* trunc")
				} else {
					format!("function ds3312_{i}() {{ let {{ x252, y253: yv }} = {{ x252: {a}, y253: {b} }}; let [a253, b253] = [x252 + 866, yv + 867]; return a253 * b253; }} ds3312_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3312_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3318_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3318_3318;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2221) + 1;
			let b = (next() % 1987) + 1;
			let programs = [
				format!("function cf3318_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1669 === 0) s += k; else continue; }} return s + {a}; }} cf3318_{i}({b});"),
				format!("function cl3318_{i}(x = {a}) {{ let g = (y) => x * 1669 + y + {b}; return g(1670); }} cl3318_{i}();"),
				format!("function tb3318_{i}() {{ let u = new Int16Array([{a}, {b}]); try {{ if ({a} > 1986) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3318_{i}();"),
				if i % 5 == 0 {
					format!("function bad3318_{i}() {{ let {{ y253 = {a} = {{ y253: {b} /* trunc")
				} else {
					format!("function ds3318_{i}() {{ let {{ y253, z254: zv }} = {{ y253: {a}, z254: {b} }}; let [b254, c254] = [y253 + 868, zv + 869]; return b254 * c254; }} ds3318_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3318_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3324_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3324_3324;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2237) + 1;
			let b = (next() % 1993) + 1;
			let programs = [
				format!("function cf3324_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1693 === 0) s += k; else continue; }} return s + {a}; }} cf3324_{i}({b});"),
				format!("function cl3324_{i}(x = {a}) {{ let g = (y) => x * 1693 + y + {b}; return g(1694); }} cl3324_{i}();"),
				format!("function tb3324_{i}() {{ let u = new Float32Array([{a}, {b}]); try {{ if ({a} > 1992) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3324_{i}();"),
				if i % 5 == 0 {
					format!("function bad3324_{i}() {{ let {{ z254 = {a} = {{ z254: {b} /* trunc")
				} else {
					format!("function ds3324_{i}() {{ let {{ z254, a255: av }} = {{ z254: {a}, a255: {b} }}; let [c255, d255] = [z254 + 870, av + 871]; return c255 * d255; }} ds3324_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3324_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3330_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3330_3330;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2239) + 1;
			let b = (next() % 1997) + 1;
			let programs = [
				format!("function cf3330_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1697 === 0) s += k; else continue; }} return s + {a}; }} cf3330_{i}({b});"),
				format!("function cl3330_{i}(x = {a}) {{ let g = (y) => x * 1697 + y + {b}; return g(1698); }} cl3330_{i}();"),
				format!("function tb3330_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 1996) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3330_{i}();"),
				if i % 5 == 0 {
					format!("function bad3330_{i}() {{ let {{ a255 = {a} = {{ a255: {b} /* trunc")
				} else {
					format!("function ds3330_{i}() {{ let {{ a255, b256: bv }} = {{ a255: {a}, b256: {b} }}; let [d256, e256] = [a255 + 872, bv + 873]; return d256 * e256; }} ds3330_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3330_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3336_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3336_3336;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2245) + 1;
			let b = (next() % 2003) + 1;
			let programs = [
				format!("function cf3336_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1703 === 0) s += k; else continue; }} return s + {a}; }} cf3336_{i}({b});"),
				format!("function cl3336_{i}(x = {a}) {{ let g = (y) => x * 1703 + y + {b}; return g(1704); }} cl3336_{i}();"),
				format!("function tb3336_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2002) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3336_{i}();"),
				if i % 5 == 0 {
					format!("function bad3336_{i}() {{ let {{ a261 = {a} = {{ a261: {b} /* trunc")
				} else {
					format!("function ds3336_{i}() {{ let {{ a261, b262: bv }} = {{ a261: {a}, b262: {b} }}; let [d262, e262] = [a261 + 878, bv + 879]; return d262 * e262; }} ds3336_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3336_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3342_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3342_3342;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2251) + 1;
			let b = (next() % 2009) + 1;
			let programs = [
				format!("function cf3342_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1709 === 0) s += k; else continue; }} return s + {a}; }} cf3342_{i}({b});"),
				format!("function cl3342_{i}(x = {a}) {{ let g = (y) => x * 1709 + y + {b}; return g(1710); }} cl3342_{i}();"),
				format!("function tb3342_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2008) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3342_{i}();"),
				if i % 5 == 0 {
					format!("function bad3342_{i}() {{ let {{ a267 = {a} = {{ a267: {b} /* trunc")
				} else {
					format!("function ds3342_{i}() {{ let {{ a267, b268: bv }} = {{ a267: {a}, b268: {b} }}; let [d268, e268] = [a267 + 884, bv + 885]; return d268 * e268; }} ds3342_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3342_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3348_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3348_3348;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2257) + 1;
			let b = (next() % 2015) + 1;
			let programs = [
				format!("function cf3348_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1715 === 0) s += k; else continue; }} return s + {a}; }} cf3348_{i}({b});"),
				format!("function cl3348_{i}(x = {a}) {{ let g = (y) => x * 1715 + y + {b}; return g(1716); }} cl3348_{i}();"),
				format!("function tb3348_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2014) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3348_{i}();"),
				if i % 5 == 0 {
					format!("function bad3348_{i}() {{ let {{ a273 = {a} = {{ a273: {b} /* trunc")
				} else {
					format!("function ds3348_{i}() {{ let {{ a273, b274: bv }} = {{ a273: {a}, b274: {b} }}; let [d274, e274] = [a273 + 890, bv + 891]; return d274 * e274; }} ds3348_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3348_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3354_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3354_3354;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2263) + 1;
			let b = (next() % 2021) + 1;
			let programs = [
				format!("function cf3354_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1721 === 0) s += k; else continue; }} return s + {a}; }} cf3354_{i}({b});"),
				format!("function cl3354_{i}(x = {a}) {{ let g = (y) => x * 1721 + y + {b}; return g(1722); }} cl3354_{i}();"),
				format!("function tb3354_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2020) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3354_{i}();"),
				if i % 5 == 0 {
					format!("function bad3354_{i}() {{ let {{ a279 = {a} = {{ a279: {b} /* trunc")
				} else {
					format!("function ds3354_{i}() {{ let {{ a279, b280: bv }} = {{ a279: {a}, b280: {b} }}; let [d280, e280] = [a279 + 896, bv + 897]; return d280 * e280; }} ds3354_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3354_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3360_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3360_3360;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2269) + 1;
			let b = (next() % 2027) + 1;
			let programs = [
				format!("function cf3360_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1727 === 0) s += k; else continue; }} return s + {a}; }} cf3360_{i}({b});"),
				format!("function cl3360_{i}(x = {a}) {{ let g = (y) => x * 1727 + y + {b}; return g(1728); }} cl3360_{i}();"),
				format!("function tb3360_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2026) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3360_{i}();"),
				if i % 5 == 0 {
					format!("function bad3360_{i}() {{ let {{ a285 = {a} = {{ a285: {b} /* trunc")
				} else {
					format!("function ds3360_{i}() {{ let {{ a285, b286: bv }} = {{ a285: {a}, b286: {b} }}; let [d286, e286] = [a285 + 902, bv + 903]; return d286 * e286; }} ds3360_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3360_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3366_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3366_3366;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2275) + 1;
			let b = (next() % 2033) + 1;
			let programs = [
				format!("function cf3366_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1733 === 0) s += k; else continue; }} return s + {a}; }} cf3366_{i}({b});"),
				format!("function cl3366_{i}(x = {a}) {{ let g = (y) => x * 1733 + y + {b}; return g(1734); }} cl3366_{i}();"),
				format!("function tb3366_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2032) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3366_{i}();"),
				if i % 5 == 0 {
					format!("function bad3366_{i}() {{ let {{ a291 = {a} = {{ a291: {b} /* trunc")
				} else {
					format!("function ds3366_{i}() {{ let {{ a291, b292: bv }} = {{ a291: {a}, b292: {b} }}; let [d292, e292] = [a291 + 908, bv + 909]; return d292 * e292; }} ds3366_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3366_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3372_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3372_3372;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2281) + 1;
			let b = (next() % 2039) + 1;
			let programs = [
				format!("function cf3372_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1739 === 0) s += k; else continue; }} return s + {a}; }} cf3372_{i}({b});"),
				format!("function cl3372_{i}(x = {a}) {{ let g = (y) => x * 1739 + y + {b}; return g(1740); }} cl3372_{i}();"),
				format!("function tb3372_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2038) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3372_{i}();"),
				if i % 5 == 0 {
					format!("function bad3372_{i}() {{ let {{ a297 = {a} = {{ a297: {b} /* trunc")
				} else {
					format!("function ds3372_{i}() {{ let {{ a297, b298: bv }} = {{ a297: {a}, b298: {b} }}; let [d298, e298] = [a297 + 914, bv + 915]; return d298 * e298; }} ds3372_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3372_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3378_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3378_3378;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2287) + 1;
			let b = (next() % 2045) + 1;
			let programs = [
				format!("function cf3378_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1745 === 0) s += k; else continue; }} return s + {a}; }} cf3378_{i}({b});"),
				format!("function cl3378_{i}(x = {a}) {{ let g = (y) => x * 1745 + y + {b}; return g(1746); }} cl3378_{i}();"),
				format!("function tb3378_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2044) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3378_{i}();"),
				if i % 5 == 0 {
					format!("function bad3378_{i}() {{ let {{ a303 = {a} = {{ a303: {b} /* trunc")
				} else {
					format!("function ds3378_{i}() {{ let {{ a303, b304: bv }} = {{ a303: {a}, b304: {b} }}; let [d304, e304] = [a303 + 920, bv + 921]; return d304 * e304; }} ds3378_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3378_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3384_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3384_3384;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2293) + 1;
			let b = (next() % 2051) + 1;
			let programs = [
				format!("function cf3384_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1751 === 0) s += k; else continue; }} return s + {a}; }} cf3384_{i}({b});"),
				format!("function cl3384_{i}(x = {a}) {{ let g = (y) => x * 1751 + y + {b}; return g(1752); }} cl3384_{i}();"),
				format!("function tb3384_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2050) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3384_{i}();"),
				if i % 5 == 0 {
					format!("function bad3384_{i}() {{ let {{ a309 = {a} = {{ a309: {b} /* trunc")
				} else {
					format!("function ds3384_{i}() {{ let {{ a309, b310: bv }} = {{ a309: {a}, b310: {b} }}; let [d310, e310] = [a309 + 926, bv + 927]; return d310 * e310; }} ds3384_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3384_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3390_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3390_3390;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2299) + 1;
			let b = (next() % 2057) + 1;
			let programs = [
				format!("function cf3390_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1757 === 0) s += k; else continue; }} return s + {a}; }} cf3390_{i}({b});"),
				format!("function cl3390_{i}(x = {a}) {{ let g = (y) => x * 1757 + y + {b}; return g(1758); }} cl3390_{i}();"),
				format!("function tb3390_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2056) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3390_{i}();"),
				if i % 5 == 0 {
					format!("function bad3390_{i}() {{ let {{ a315 = {a} = {{ a315: {b} /* trunc")
				} else {
					format!("function ds3390_{i}() {{ let {{ a315, b316: bv }} = {{ a315: {a}, b316: {b} }}; let [d316, e316] = [a315 + 932, bv + 933]; return d316 * e316; }} ds3390_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3390_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3396_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3396_3396;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2305) + 1;
			let b = (next() % 2063) + 1;
			let programs = [
				format!("function cf3396_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1763 === 0) s += k; else continue; }} return s + {a}; }} cf3396_{i}({b});"),
				format!("function cl3396_{i}(x = {a}) {{ let g = (y) => x * 1763 + y + {b}; return g(1764); }} cl3396_{i}();"),
				format!("function tb3396_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2062) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3396_{i}();"),
				if i % 5 == 0 {
					format!("function bad3396_{i}() {{ let {{ a321 = {a} = {{ a321: {b} /* trunc")
				} else {
					format!("function ds3396_{i}() {{ let {{ a321, b322: bv }} = {{ a321: {a}, b322: {b} }}; let [d322, e322] = [a321 + 938, bv + 939]; return d322 * e322; }} ds3396_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3396_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3402_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3402_3402;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2311) + 1;
			let b = (next() % 2069) + 1;
			let programs = [
				format!("function cf3402_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1769 === 0) s += k; else continue; }} return s + {a}; }} cf3402_{i}({b});"),
				format!("function cl3402_{i}(x = {a}) {{ let g = (y) => x * 1769 + y + {b}; return g(1770); }} cl3402_{i}();"),
				format!("function tb3402_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2068) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3402_{i}();"),
				if i % 5 == 0 {
					format!("function bad3402_{i}() {{ let {{ a327 = {a} = {{ a327: {b} /* trunc")
				} else {
					format!("function ds3402_{i}() {{ let {{ a327, b328: bv }} = {{ a327: {a}, b328: {b} }}; let [d328, e328] = [a327 + 944, bv + 945]; return d328 * e328; }} ds3402_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3402_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3408_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3408_3408;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2317) + 1;
			let b = (next() % 2075) + 1;
			let programs = [
				format!("function cf3408_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1775 === 0) s += k; else continue; }} return s + {a}; }} cf3408_{i}({b});"),
				format!("function cl3408_{i}(x = {a}) {{ let g = (y) => x * 1775 + y + {b}; return g(1776); }} cl3408_{i}();"),
				format!("function tb3408_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2074) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3408_{i}();"),
				if i % 5 == 0 {
					format!("function bad3408_{i}() {{ let {{ a333 = {a} = {{ a333: {b} /* trunc")
				} else {
					format!("function ds3408_{i}() {{ let {{ a333, b334: bv }} = {{ a333: {a}, b334: {b} }}; let [d334, e334] = [a333 + 950, bv + 951]; return d334 * e334; }} ds3408_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3408_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3414_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3414_3414;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2323) + 1;
			let b = (next() % 2081) + 1;
			let programs = [
				format!("function cf3414_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1781 === 0) s += k; else continue; }} return s + {a}; }} cf3414_{i}({b});"),
				format!("function cl3414_{i}(x = {a}) {{ let g = (y) => x * 1781 + y + {b}; return g(1782); }} cl3414_{i}();"),
				format!("function tb3414_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2080) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3414_{i}();"),
				if i % 5 == 0 {
					format!("function bad3414_{i}() {{ let {{ a339 = {a} = {{ a339: {b} /* trunc")
				} else {
					format!("function ds3414_{i}() {{ let {{ a339, b340: bv }} = {{ a339: {a}, b340: {b} }}; let [d340, e340] = [a339 + 956, bv + 957]; return d340 * e340; }} ds3414_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3414_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3420_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3420_3420;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2329) + 1;
			let b = (next() % 2087) + 1;
			let programs = [
				format!("function cf3420_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1787 === 0) s += k; else continue; }} return s + {a}; }} cf3420_{i}({b});"),
				format!("function cl3420_{i}(x = {a}) {{ let g = (y) => x * 1787 + y + {b}; return g(1788); }} cl3420_{i}();"),
				format!("function tb3420_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2086) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3420_{i}();"),
				if i % 5 == 0 {
					format!("function bad3420_{i}() {{ let {{ a345 = {a} = {{ a345: {b} /* trunc")
				} else {
					format!("function ds3420_{i}() {{ let {{ a345, b346: bv }} = {{ a345: {a}, b346: {b} }}; let [d346, e346] = [a345 + 962, bv + 963]; return d346 * e346; }} ds3420_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3420_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3426_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3426_3426;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2335) + 1;
			let b = (next() % 2093) + 1;
			let programs = [
				format!("function cf3426_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1793 === 0) s += k; else continue; }} return s + {a}; }} cf3426_{i}({b});"),
				format!("function cl3426_{i}(x = {a}) {{ let g = (y) => x * 1793 + y + {b}; return g(1794); }} cl3426_{i}();"),
				format!("function tb3426_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2092) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3426_{i}();"),
				if i % 5 == 0 {
					format!("function bad3426_{i}() {{ let {{ a351 = {a} = {{ a351: {b} /* trunc")
				} else {
					format!("function ds3426_{i}() {{ let {{ a351, b352: bv }} = {{ a351: {a}, b352: {b} }}; let [d352, e352] = [a351 + 968, bv + 969]; return d352 * e352; }} ds3426_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3426_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3432_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3432_3432;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2341) + 1;
			let b = (next() % 2099) + 1;
			let programs = [
				format!("function cf3432_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1799 === 0) s += k; else continue; }} return s + {a}; }} cf3432_{i}({b});"),
				format!("function cl3432_{i}(x = {a}) {{ let g = (y) => x * 1799 + y + {b}; return g(1800); }} cl3432_{i}();"),
				format!("function tb3432_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2098) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3432_{i}();"),
				if i % 5 == 0 {
					format!("function bad3432_{i}() {{ let {{ a357 = {a} = {{ a357: {b} /* trunc")
				} else {
					format!("function ds3432_{i}() {{ let {{ a357, b358: bv }} = {{ a357: {a}, b358: {b} }}; let [d358, e358] = [a357 + 974, bv + 975]; return d358 * e358; }} ds3432_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3432_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3438_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3438_3438;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2347) + 1;
			let b = (next() % 2105) + 1;
			let programs = [
				format!("function cf3438_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1805 === 0) s += k; else continue; }} return s + {a}; }} cf3438_{i}({b});"),
				format!("function cl3438_{i}(x = {a}) {{ let g = (y) => x * 1805 + y + {b}; return g(1806); }} cl3438_{i}();"),
				format!("function tb3438_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2104) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3438_{i}();"),
				if i % 5 == 0 {
					format!("function bad3438_{i}() {{ let {{ a363 = {a} = {{ a363: {b} /* trunc")
				} else {
					format!("function ds3438_{i}() {{ let {{ a363, b364: bv }} = {{ a363: {a}, b364: {b} }}; let [d364, e364] = [a363 + 980, bv + 981]; return d364 * e364; }} ds3438_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3438_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3444_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3444_3444;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2353) + 1;
			let b = (next() % 2111) + 1;
			let programs = [
				format!("function cf3444_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1811 === 0) s += k; else continue; }} return s + {a}; }} cf3444_{i}({b});"),
				format!("function cl3444_{i}(x = {a}) {{ let g = (y) => x * 1811 + y + {b}; return g(1812); }} cl3444_{i}();"),
				format!("function tb3444_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2110) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3444_{i}();"),
				if i % 5 == 0 {
					format!("function bad3444_{i}() {{ let {{ a369 = {a} = {{ a369: {b} /* trunc")
				} else {
					format!("function ds3444_{i}() {{ let {{ a369, b370: bv }} = {{ a369: {a}, b370: {b} }}; let [d370, e370] = [a369 + 986, bv + 987]; return d370 * e370; }} ds3444_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3444_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3450_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3450_3450;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2359) + 1;
			let b = (next() % 2117) + 1;
			let programs = [
				format!("function cf3450_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1817 === 0) s += k; else continue; }} return s + {a}; }} cf3450_{i}({b});"),
				format!("function cl3450_{i}(x = {a}) {{ let g = (y) => x * 1817 + y + {b}; return g(1818); }} cl3450_{i}();"),
				format!("function tb3450_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2116) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3450_{i}();"),
				if i % 5 == 0 {
					format!("function bad3450_{i}() {{ let {{ a375 = {a} = {{ a375: {b} /* trunc")
				} else {
					format!("function ds3450_{i}() {{ let {{ a375, b376: bv }} = {{ a375: {a}, b376: {b} }}; let [d376, e376] = [a375 + 992, bv + 993]; return d376 * e376; }} ds3450_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3450_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3456_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3456_3456;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2365) + 1;
			let b = (next() % 2123) + 1;
			let programs = [
				format!("function cf3456_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1823 === 0) s += k; else continue; }} return s + {a}; }} cf3456_{i}({b});"),
				format!("function cl3456_{i}(x = {a}) {{ let g = (y) => x * 1823 + y + {b}; return g(1824); }} cl3456_{i}();"),
				format!("function tb3456_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2122) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3456_{i}();"),
				if i % 5 == 0 {
					format!("function bad3456_{i}() {{ let {{ a381 = {a} = {{ a381: {b} /* trunc")
				} else {
					format!("function ds3456_{i}() {{ let {{ a381, b382: bv }} = {{ a381: {a}, b382: {b} }}; let [d382, e382] = [a381 + 998, bv + 999]; return d382 * e382; }} ds3456_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3456_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3462_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3462_3462;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2371) + 1;
			let b = (next() % 2129) + 1;
			let programs = [
				format!("function cf3462_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1829 === 0) s += k; else continue; }} return s + {a}; }} cf3462_{i}({b});"),
				format!("function cl3462_{i}(x = {a}) {{ let g = (y) => x * 1829 + y + {b}; return g(1830); }} cl3462_{i}();"),
				format!("function tb3462_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2128) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3462_{i}();"),
				if i % 5 == 0 {
					format!("function bad3462_{i}() {{ let {{ a387 = {a} = {{ a387: {b} /* trunc")
				} else {
					format!("function ds3462_{i}() {{ let {{ a387, b388: bv }} = {{ a387: {a}, b388: {b} }}; let [d388, e388] = [a387 + 1004, bv + 1005]; return d388 * e388; }} ds3462_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3462_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3468_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3468_3468;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2377) + 1;
			let b = (next() % 2135) + 1;
			let programs = [
				format!("function cf3468_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1835 === 0) s += k; else continue; }} return s + {a}; }} cf3468_{i}({b});"),
				format!("function cl3468_{i}(x = {a}) {{ let g = (y) => x * 1835 + y + {b}; return g(1836); }} cl3468_{i}();"),
				format!("function tb3468_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2134) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3468_{i}();"),
				if i % 5 == 0 {
					format!("function bad3468_{i}() {{ let {{ a393 = {a} = {{ a393: {b} /* trunc")
				} else {
					format!("function ds3468_{i}() {{ let {{ a393, b394: bv }} = {{ a393: {a}, b394: {b} }}; let [d394, e394] = [a393 + 1010, bv + 1011]; return d394 * e394; }} ds3468_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3468_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3474_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3474_3474;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2383) + 1;
			let b = (next() % 2141) + 1;
			let programs = [
				format!("function cf3474_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1841 === 0) s += k; else continue; }} return s + {a}; }} cf3474_{i}({b});"),
				format!("function cl3474_{i}(x = {a}) {{ let g = (y) => x * 1841 + y + {b}; return g(1842); }} cl3474_{i}();"),
				format!("function tb3474_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2140) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3474_{i}();"),
				if i % 5 == 0 {
					format!("function bad3474_{i}() {{ let {{ a399 = {a} = {{ a399: {b} /* trunc")
				} else {
					format!("function ds3474_{i}() {{ let {{ a399, b400: bv }} = {{ a399: {a}, b400: {b} }}; let [d400, e400] = [a399 + 1016, bv + 1017]; return d400 * e400; }} ds3474_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3474_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}

	#[test]
	fn compile_200_wave3480_cf_closure_typed_bigint_exc_destr_trunc_fuzz() {
		let mut state: u32 = 0x3480_3480;
		let mut next = || -> u32 {
			state ^= state << 13;
			state ^= state >> 17;
			state ^= state << 5;
			state
		};
		let mut compiled = 0usize;
		let mut errors = 0usize;
		for i in 0..50 {
			let a = (next() % 2389) + 1;
			let b = (next() % 2147) + 1;
			let programs = [
				format!("function cf3480_{i}(n) {{ let s = 0; for (let k = 0; k < n; k++) {{ if (k % 1847 === 0) s += k; else continue; }} return s + {a}; }} cf3480_{i}({b});"),
				format!("function cl3480_{i}(x = {a}) {{ let g = (y) => x * 1847 + y + {b}; return g(1848); }} cl3480_{i}();"),
				format!("function tb3480_{i}() {{ let u = new Float64Array([{a}, {b}]); try {{ if ({a} > 2146) throw new Error('e'); return u[0] + Number({a}n + {b}n); }} catch (e) {{ return u[1]; }} }} tb3480_{i}();"),
				if i % 5 == 0 {
					format!("function bad3480_{i}() {{ let {{ a405 = {a} = {{ a405: {b} /* trunc")
				} else {
					format!("function ds3480_{i}() {{ let {{ a405, b406: bv }} = {{ a405: {a}, b406: {b} }}; let [d406, e406] = [a405 + 1022, bv + 1023]; return d406 * e406; }} ds3480_{i}();")
				},
			];
			for (idx, src) in programs.iter().enumerate() {
				let name = format!("w3480_{i}_{idx}.js");
				match compile_js_to_wasm(src, &name) {
					Ok(out) => {
						assert_eq!(
							&out.wasm_binary[0..8],
							&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
							"invalid wasm header for {name}"
						);
						assert!(out.wasm_binary.len() > 8, "empty wasm module for {name}");
						compiled += 1;
					}
					Err(_) => {
						errors += 1;
					}
				}
			}
		}
		assert_eq!(compiled + errors, 200);
		assert!(compiled >= 120, "expected >= 120/200 compiled, got {compiled}");
	}
}
