use std::ffi::c_void;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use js2wasm_runner::jit::compile_into_jit_with_trap;
use js2wasm_runner::wasm::parse_module;
use js2wasm_runner::{Js2wasmHostBindings, Js2wasmSession};

struct TestCtx {
	logs: Arc<Mutex<Vec<String>>>,
}

fn read_proc_rss_mb() -> (f64, f64) {
	let Ok(s) = fs::read_to_string("/proc/self/status") else {
		return (0.0, 0.0);
	};
	let mut rss_kb = 0.0;
	let mut hwm_kb = 0.0;
	for line in s.lines() {
		if let Some(rest) = line.strip_prefix("VmRSS:") {
			rss_kb = rest.split_whitespace().next().and_then(|v| v.parse().ok()).unwrap_or(0.0);
		} else if let Some(rest) = line.strip_prefix("VmHWM:") {
			hwm_kb = rest.split_whitespace().next().and_then(|v| v.parse().ok()).unwrap_or(0.0);
		}
	}
	(rss_kb / 1024.0, hwm_kb / 1024.0)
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

unsafe extern "C" fn test_free_buf(ptr: *mut u8, len: usize) {
	if ptr.is_null() || len == 0 {
		return;
	}
	unsafe {
		drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
	}
}

#[test]
fn discord_main_bundle_lowerer_wasm() {
	let web_path = PathBuf::from("/tmp/discord_web.js");
	if !web_path.exists() {
		eprintln!("skipping: /tmp/discord_web.js not present");
		return;
	}
	let lowerer_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../dist/lowerer.wasm");
	let lowerer_bytes = fs::read(&lowerer_path).expect("read dist/lowerer.wasm");
	let web_bytes = fs::read(&web_path).expect("read /tmp/discord_web.js");
	eprintln!(
		"loaded lowerer.wasm ({} B) and discord_web.js ({} B)",
		lowerer_bytes.len(),
		web_bytes.len()
	);

	let bootstrap_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
		.join("../../native/stomp-remote-worker/rw_bootstrap.js");
	let bootstrap_src = fs::read_to_string(&bootstrap_path).expect("read rw_bootstrap.js");

	let logs = Arc::new(Mutex::new(Vec::<String>::new()));
	let mut ctx = Box::new(TestCtx { logs: logs.clone() });
	let ud = (&mut *ctx as *mut TestCtx).cast::<c_void>();

	let mut sess = Js2wasmSession::new(None, Some(test_log_cb), ud);
	let mut bindings = Js2wasmHostBindings::default();
	bindings.user_data = ud;
	bindings.free_buf = Some(test_free_buf);
	bindings.rw_log = Some(test_log_cb);
	sess.set_bindings(bindings);

	assert_eq!(
		sess.eval(&bootstrap_src, "rw_bootstrap.js").unwrap(),
		0,
		"bootstrap trapped: {:?}",
		sess.take_error()
	);

	let harness = r#"
		globalThis.__run_lower_test = function(wasmId, srcId) {
			var wasmBytes = __rw_take_staged_bytes(wasmId);
			var srcText = __rw_take_staged_text(srcId);
			var mod = new WebAssembly.Module(wasmBytes);
			var res = globalThis.__rw_lower_compartment_wasm(mod.__wasm_mod_id, srcText, 1);
			if (typeof res === "string") {
				return "OK:status=0:inLen=" + srcText.length + ":outLen=" + res.length;
			}
			if (res && typeof res === "object" && res.bailed === true) {
				return "OK:status=1:inLen=" + srcText.length + ":reason=" + String(res.reason || "");
			}
			return "ERR:host_lower_returned_" + typeof res;
		};
	"#;
	assert_eq!(
		sess.eval(harness, "harness.js").unwrap(),
		0,
		"harness trapped: {:?}",
		sess.take_error()
	);

	let t0 = Instant::now();
	let wasm_id = sess.stage_bytes(&lowerer_bytes);
	let src_id = sess.stage_bytes(&web_bytes);
	let res = sess
		.call_global("__run_lower_test", &format!("[{wasm_id},{src_id}]"))
		.expect("__run_lower_test failed");
	let dt_ms = t0.elapsed().as_millis();
	let err = sess.take_error();
	let (rss, hwm) = read_proc_rss_mb();
	eprintln!(
		"LOWERER RESULT={res} | elapsed={dt_ms}ms | js_mem={:.2} MiB | proc_rss={rss:.1} MiB | proc_hwm={hwm:.1} MiB | err={err:?}",
		sess.memory_bytes() as f64 / (1024.0 * 1024.0),
	);
	assert!(err.is_none(), "session error: {err:?}");
	assert!(res.contains("OK:"), "lowerer failed: {res}");

	// Now measure js2wasm compile + Cranelift opt_level=none JIT compile on the full 13.6 MB bundle.
	let web_str = String::from_utf8_lossy(&web_bytes);
	let t1 = Instant::now();
	let compiled_out = match js2wasm::compile_js_to_wasm(&web_str, "discord_web.js") {
		Ok(b) => b,
		Err(e) => {
			eprintln!("js2wasm::compile_js_to_wasm(13.6MB) failed in {}ms: {e:?}", t1.elapsed().as_millis());
			return;
		}
	};
	let wasm_out = compiled_out.wasm_binary;
	let (rss_c, hwm_c) = read_proc_rss_mb();
	eprintln!(
		"JS2WASM COMPILE OK: wasm_bytes={} ({:.2} MiB) | elapsed={}ms | proc_rss={rss_c:.1} MiB | proc_hwm={hwm_c:.1} MiB",
		wasm_out.len(),
		wasm_out.len() as f64 / (1024.0 * 1024.0),
		t1.elapsed().as_millis()
	);

	let t2 = Instant::now();
	let parsed = parse_module(&wasm_out).expect("parse emitted wasm");
	let n_funcs = parsed.bodies.len();
	eprintln!("PARSED WASM: funcs={n_funcs} | elapsed={}ms", t2.elapsed().as_millis());

	let t3 = Instant::now();
	let compiled = compile_into_jit_with_trap(&parsed, None).expect("cranelift jit compile failed");
	let (rss_j, hwm_j) = read_proc_rss_mb();
	eprintln!(
		"CRANELIFT JIT (opt_level=none) OK: funcs={n_funcs} | elapsed={}ms | proc_rss={rss_j:.1} MiB | proc_hwm={hwm_j:.1} MiB",
		t3.elapsed().as_millis()
	);
	drop(compiled);
}
