use std::ffi::c_void;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use js2wasm_runner::{Js2wasmHostBindings, Js2wasmSession};

struct TestCtx {
	logs: Arc<Mutex<Vec<String>>>,
}

unsafe extern "C" fn test_log_cb(ud: *mut c_void, level: i32, ptr: *const u8, len: usize) {
	if ud.is_null() || ptr.is_null() {
		return;
	}
	let ctx = unsafe { &*(ud as *const TestCtx) };
	let msg = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(ptr, len) }).into_owned();
	if let Ok(mut logs) = ctx.logs.lock() {
		logs.push(format!("[lvl={level}] {msg}"));
	}
}

unsafe extern "C" fn test_fetch_async_noop(
	_ud: *mut c_void,
	_a0: *const u8,
	_a0_len: usize,
	_a1: *const u8,
	_a1_len: usize,
	_out_json: *mut *mut u8,
	_out_len: *mut usize,
) -> i32 {
	0
}

unsafe extern "C" fn test_cookie_get_empty(
	_ud: *mut c_void,
	_a0: *const u8,
	_a0_len: usize,
	_a1: *const u8,
	_a1_len: usize,
	out_json: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	let boxed = b"\"\"".to_vec().into_boxed_slice();
	let len = boxed.len();
	let ptr = Box::into_raw(boxed) as *mut u8;
	unsafe {
		*out_json = ptr;
		*out_len = len;
	}
	0
}

unsafe extern "C" fn test_free_buf(ptr: *mut u8, len: usize) {
	if ptr.is_null() || len == 0 {
		return;
	}
	unsafe {
		drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
	}
}

#[test]
fn discord_module_wasm_staged_fetch_and_compile() {
	let wasm_path = PathBuf::from("/tmp/discord_check.wasm");
	if !wasm_path.exists() {
		eprintln!("skipping: /tmp/discord_check.wasm not present");
		return;
	}
	let wasm_bytes = fs::read(&wasm_path).expect("read discord_check.wasm");
	assert_eq!(&wasm_bytes[..4], b"\0asm");

	let bootstrap_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
		.join("../../native/stomp-remote-worker/rw_bootstrap.js");
	let bootstrap_src =
		fs::read_to_string(&bootstrap_path).expect("read rw_bootstrap.js");

	let logs = Arc::new(Mutex::new(Vec::<String>::new()));
	let mut ctx = Box::new(TestCtx { logs: logs.clone() });
	let ud = (&mut *ctx as *mut TestCtx).cast::<c_void>();

	let mut sess = Js2wasmSession::new(None, Some(test_log_cb), ud);
	let mut bindings = Js2wasmHostBindings::default();
	bindings.user_data = ud;
	bindings.free_buf = Some(test_free_buf);
	bindings.rw_log = Some(test_log_cb);
	bindings.rw_fetch_async = Some(test_fetch_async_noop);
	bindings.rw_cookie_get = Some(test_cookie_get_empty);
	sess.set_bindings(bindings);

	let rc = sess.eval(&bootstrap_src, "rw_bootstrap.js").expect("bootstrap eval");
	assert_eq!(rc, 0, "bootstrap trapped: {:?}", sess.take_error());

	let harness = r#"
		globalThis.__wasm_result = 'pending';
		globalThis.__wasm_stream_result = 'pending';
		globalThis.__start_wasm_check = function() {
			globalThis.fetch('https://discord.com/assets/6b8598a30326ba84.module.wasm')
				.then(function(res) {
					return res.arrayBuffer();
				})
				.then(function(ab) {
					var u8 = new Uint8Array(ab);
					var isAb = ab instanceof ArrayBuffer;
					var isView = ArrayBuffer.isView(u8);
					var len = u8.byteLength;
					var hdr = u8[0] + ',' + u8[1] + ',' + u8[2] + ',' + u8[3];
					var mod = new WebAssembly.Module(u8);
					var exps = WebAssembly.Module.exports(mod).length;
					globalThis.__wasm_result = 'OK:ab=' + isAb + ':view=' + isView + ':len=' + len + ':hdr=' + hdr + ':exps=' + exps;
				})
				.catch(function(e) {
					globalThis.__wasm_result = 'ERR:' + (e && e.name ? e.name : '') + ':' + String(e && e.message ? e.message : e);
				});
		};
		globalThis.__start_wasm_stream_check = function() {
			WebAssembly.compileStreaming(globalThis.fetch('https://discord.com/assets/6b8598a30326ba84.module.wasm'))
				.then(function(mod) {
					var exps = WebAssembly.Module.exports(mod).length;
					globalThis.__wasm_stream_result = 'OK:stream:exps=' + exps;
				})
				.catch(function(e) {
					globalThis.__wasm_stream_result = 'ERR:' + (e && e.name ? e.name : '') + ':' + String(e && e.message ? e.message : e);
				});
		};
		globalThis.__get_wasm_result = function() {
			return globalThis.__wasm_result;
		};
		globalThis.__get_wasm_stream_result = function() {
			return globalThis.__wasm_stream_result;
		};
	"#;
	assert_eq!(sess.eval(harness, "harness.js").unwrap(), 0, "{:?}", sess.take_error());
	let _ = sess.call_global("__start_wasm_check", "[]").unwrap();

	let body_id = sess.stage_bytes(&wasm_bytes);
	let meta = format!(
		r#"[1,{{"ok":true,"status":200,"statusText":"OK","url":"https://discord.com/assets/6b8598a30326ba84.module.wasm","error":"","headers":[["content-type","application/wasm"]],"bodyId":{body_id}}}]"#
	);
	let _ = sess.call_global("__rw_on_fetch_done", &meta).expect("on_fetch_done failed");
	sess.drain_promises();

	let out = sess.call_global("__get_wasm_result", "[]").expect("get_wasm_result failed");
	println!("WASM_CHECK_RESULT={out}");
	assert!(out.starts_with("OK:") || out.starts_with("\"OK:"), "discord wasm check failed: {out}");

	let _ = sess.call_global("__start_wasm_stream_check", "[]").unwrap();
	let stream_body_id = sess.stage_bytes(&wasm_bytes);
	let stream_meta = format!(
		r#"[2,{{"ok":true,"status":200,"statusText":"OK","url":"https://discord.com/assets/6b8598a30326ba84.module.wasm","error":"","headers":[["content-type","application/wasm"]],"bodyId":{stream_body_id}}}]"#
	);
	let _ = sess.call_global("__rw_on_fetch_done", &stream_meta).expect("on_fetch_done stream failed");
	sess.drain_promises();

	let stream_out = sess.call_global("__get_wasm_stream_result", "[]").expect("get_wasm_stream_result failed");
	println!("WASM_STREAM_CHECK_RESULT={stream_out}");
	assert!(stream_out.starts_with("OK:") || stream_out.starts_with("\"OK:"), "discord wasm stream check failed: {stream_out}");

	// Verify CompileError on empty bytes is a catchable JS exception and does NOT poison drain_promises().
	let catch_js = r#"
		globalThis.__catch_result = 'pending';
		globalThis.__test_catch_compile_error = function() {
			var caught = 'none';
			try {
				new WebAssembly.Module(new Uint8Array(0));
			} catch (e) {
				caught = e && e.name ? e.name : String(e);
			}
			Promise.resolve('alive').then(function(v) {
				globalThis.__catch_result = caught + ':' + v;
			});
		};
		globalThis.__get_catch_result = function() {
			return globalThis.__catch_result;
		};
	"#;
	assert_eq!(sess.eval(catch_js, "catch.js").unwrap(), 0, "{:?}", sess.take_error());
	let _ = sess.call_global("__test_catch_compile_error", "[]").unwrap();
	sess.drain_promises();
	let catch_out = sess.call_global("__get_catch_result", "[]").unwrap();
	println!("CATCH_CHECK_RESULT={catch_out}");
	println!("LOGS={:?}", logs.lock().unwrap());
	assert!(catch_out.contains("CompileError:alive"), "CompileError poisoned promise drain: {catch_out}");
}
