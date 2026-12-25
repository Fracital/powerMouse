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
fn discord_scale_staged_fetch_and_binary_no_oom() {
	let bootstrap_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
		.join("../../native/stomp-remote-worker/rw_bootstrap.js");
	let bootstrap_src =
		fs::read_to_string(&bootstrap_path).expect("failed to read native/stomp-remote-worker/rw_bootstrap.js");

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

	let rc = sess
		.eval(&bootstrap_src, "rw_bootstrap.js")
		.expect("bootstrap eval failed");
	assert_eq!(rc, 0, "bootstrap trapped: {:?}", sess.take_error());

	let mem_after_boot = sess.memory_bytes();
	let heap_after_boot = sess.heap_used_bytes();

	// Install test harness helpers in the guest realm.
	let harness_js = r#"
		var __results = [];
		globalThis.__test_start_text_fetch = function(url) {
			globalThis.fetch(url).then(function(res) {
				return res.text().then(function(txt) {
					__results.push(
						'text:' + res.status + ':' + txt.length + ':' + txt.slice(0, 16) + ':' + txt.slice(txt.length - 16)
					);
				});
			});
		};
		globalThis.__test_start_bin_fetch = function(url) {
			globalThis.fetch(url).then(function(res) {
				return res.arrayBuffer().then(function(ab) {
					var u8 = new Uint8Array(ab);
					__results.push(
						'bin:' + res.status + ':' + u8.byteLength + ':' + u8[0] + ':' + u8[u8.byteLength - 1]
					);
				});
			});
		};
		globalThis.__test_start_clone_fetch = function(url) {
			globalThis.fetch(url).then(function(res) {
				var c = res.clone();
				return res.text().then(function(t1) {
					return c.arrayBuffer().then(function(ab2) {
						__results.push('clone:' + t1.length + ':' + ab2.byteLength);
					});
				});
			});
		};
		globalThis.__test_decode_big_u8 = function(id) {
			var u8 = __rw_take_staged_bytes(id);
			var s = new TextDecoder('utf-8').decode(u8);
			return s.length;
		};
		globalThis.__test_get_summary = function() {
			return __results.join('|');
		};
	"#;
	let rc = sess
		.eval(harness_js, "stress_harness.js")
		.expect("harness eval failed");
	assert_eq!(rc, 0, "harness trapped: {:?}", sess.take_error());

	let mut next_req_id: i64 = 1;
	let mut total_payload_bytes: usize = 0;

	// 1. Feed a 14.2 MB main JS bundle (simulating Discord web.*.js).
	let main_js_len = 14_200_000usize;
	let mut main_js = vec![b'a'; main_js_len];
	main_js[..16].copy_from_slice(b"/*DISCORD_MAIN*/");
	main_js[main_js_len - 16..].copy_from_slice(b"/*END_OF_MAIN!*/");
	total_payload_bytes += main_js.len();

	sess.call_global(
		"__test_start_text_fetch",
		"[\"https://discord.com/assets/web.main.js\"]",
	)
	.expect("start main fetch failed");
	let body_id = sess.stage_bytes(&main_js);
	drop(main_js);
	let done_args = format!(
		"[{next_req_id},{{\"ok\":true,\"status\":200,\"statusText\":\"OK\",\"url\":\"https://discord.com/assets/web.main.js\",\"error\":\"\",\"headers\":[[\"content-type\",\"application/javascript\"]],\"bodyId\":{body_id}}}]"
	);
	next_req_id += 1;
	sess.call_global("__rw_on_fetch_done", &done_args)
		.expect("on_fetch_done for 14.2 MB web.main.js trapped");
	sess.drain_promises();
	assert!(sess.take_error().is_none(), "error after 14.2 MB fetch");

	// 2. Feed 10 x 1.5 MB JS chunks (15 MB additional text payloads).
	for i in 0..10 {
		let chunk_len = 1_500_000usize;
		let mut chunk = vec![b'x'; chunk_len];
		let head = format!("/*CHUNK_{i:02}_HEAD*/");
		chunk[..16].copy_from_slice(&head.as_bytes()[..16]);
		chunk[chunk_len - 16..].copy_from_slice(b"/*CHUNK_FOOTER*/");
		total_payload_bytes += chunk.len();

		let url = format!("https://discord.com/assets/chunk.{i}.js");
		sess.call_global("__test_start_text_fetch", &format!("[\"{url}\"]"))
			.expect("start chunk fetch failed");
		let cid = sess.stage_bytes(&chunk);
		drop(chunk);
		let cargs = format!(
			"[{next_req_id},{{\"ok\":true,\"status\":200,\"statusText\":\"OK\",\"url\":\"{url}\",\"error\":\"\",\"headers\":[],\"bodyId\":{cid}}}]"
		);
		next_req_id += 1;
		sess.call_global("__rw_on_fetch_done", &cargs)
			.expect("on_fetch_done for chunk trapped");
		sess.drain_promises();
		assert!(sess.take_error().is_none(), "error after chunk {i}");
	}

	// 3. Feed 2 x 2 MB binary payloads (4 MB binary).
	for i in 0..2 {
		let bin_len = 2_000_000usize;
		let mut bin = vec![0x42u8; bin_len];
		bin[0] = 0x00 + i as u8 + 1;
		bin[bin_len - 1] = 0xfe - i as u8;
		total_payload_bytes += bin.len();

		let url = format!("https://discord.com/assets/mod.{i}.wasm");
		sess.call_global("__test_start_bin_fetch", &format!("[\"{url}\"]"))
			.expect("start bin fetch failed");
		let bid = sess.stage_bytes(&bin);
		drop(bin);
		let bargs = format!(
			"[{next_req_id},{{\"ok\":true,\"status\":200,\"statusText\":\"OK\",\"url\":\"{url}\",\"error\":\"\",\"headers\":[[\"content-type\",\"application/wasm\"]],\"bodyId\":{bid}}}]"
		);
		next_req_id += 1;
		sess.call_global("__rw_on_fetch_done", &bargs)
			.expect("on_fetch_done for binary trapped");
		sess.drain_promises();
		assert!(sess.take_error().is_none(), "error after binary {i}");
	}

	// 4. Test Response.clone() on a staged 256 KB body (one text, one arrayBuffer).
	{
		let clone_bytes = vec![b'C'; 262_144];
		total_payload_bytes += clone_bytes.len();
		let url = "https://discord.com/api/v9/experiments";
		sess.call_global("__test_start_clone_fetch", &format!("[\"{url}\"]"))
			.expect("start clone fetch failed");
		let cid = sess.stage_bytes(&clone_bytes);
		let cargs = format!(
			"[{next_req_id},{{\"ok\":true,\"status\":200,\"statusText\":\"OK\",\"url\":\"{url}\",\"error\":\"\",\"headers\":[],\"bodyId\":{cid}}}]"
		);
		sess.call_global("__rw_on_fetch_done", &cargs)
			.expect("on_fetch_done for clone trapped");
		sess.drain_promises();
		assert!(sess.take_error().is_none(), "error after clone fetch");
	}

	// 5. Test native TextDecoder.decode on a 1 MB Uint8Array (verifies no O(N^2) loop).
	{
		let td_bytes = vec![b'T'; 1_048_576];
		let td_id = sess.stage_bytes(&td_bytes);
		let out = sess
			.call_global("__test_decode_big_u8", &format!("[{td_id}]"))
			.expect("TextDecoder big decode failed");
		assert_eq!(out, "1048576");
	}

	// 6. Test __rw_on_binary with staged bytes (WireProtocol PING frame).
	{
		let ping: [u8; 12] = [0x53, 0x57, 1, 0, 0x0f, 0, 1, 0, 0, 0, 0, 0];
		let pid = sess.stage_bytes(&ping);
		let res = sess
			.call_global("__rw_on_binary", &format!("[{pid}]"))
			.expect("__rw_on_binary with staged bytes failed");
		assert_eq!(res, "true");
	}

	while let Some(rej) = sess.take_unhandled_rejection() {
		eprintln!("[stress][unhandled] {rej}");
	}
	for l in logs.lock().unwrap().iter() {
		eprintln!("[stress][log] {l}");
	}
	let summary_json = sess
		.call_global("__test_get_summary", "[]")
		.expect("get_summary failed");
	let mem_peak = sess.memory_bytes();
	let heap_peak = sess.heap_used_bytes();

	eprintln!(
		"[stress] total_payload={:.2} MiB | boot_mem={:.2} MiB (heap={:.2} MiB) | peak_mem={:.2} MiB (heap={:.2} MiB) | ratio={:.2}x",
		total_payload_bytes as f64 / (1024.0 * 1024.0),
		mem_after_boot as f64 / (1024.0 * 1024.0),
		heap_after_boot as f64 / (1024.0 * 1024.0),
		mem_peak as f64 / (1024.0 * 1024.0),
		heap_peak as f64 / (1024.0 * 1024.0),
		(heap_peak - heap_after_boot) as f64 / total_payload_bytes as f64,
	);

	// Verify all 14 fetch results landed intact.
	assert!(summary_json.contains("text:200:14200000:/*DISCORD_MAIN*/:/*END_OF_MAIN!*/"), "missing 14.2MB main result: {summary_json}");
	assert!(summary_json.contains("text:200:1500000:/*CHUNK_00_HEAD*:/*CHUNK_FOOTER*/"), "missing chunk 0 result: {summary_json}");
	assert!(summary_json.contains("text:200:1500000:/*CHUNK_09_HEAD*:/*CHUNK_FOOTER*/"), "missing chunk 9 result: {summary_json}");
	assert!(summary_json.contains("bin:200:2000000:1:254"), "missing binary 0 result: {summary_json}");
	assert!(summary_json.contains("bin:200:2000000:2:253"), "missing binary 1 result: {summary_json}");
	assert!(summary_json.contains("clone:262144:262144"), "missing clone result: {summary_json}");

	// Peak WASM memory for ~33.5 MiB of payloads + 1 MiB TextDecoder test must stay well under 64 MiB
	// (old JSON-array marshaling would have demanded > 280 MiB and trapped at 256 MiB!).
	assert!(
		mem_peak < 64 * 1024 * 1024,
		"peak WASM memory too high: {} bytes",
		mem_peak
	);
}
