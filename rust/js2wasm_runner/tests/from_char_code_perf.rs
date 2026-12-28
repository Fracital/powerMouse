use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "from_char_code_perf.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn from_char_code_apply_32k_uint8array_linear_memory() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let setup = r#"
		const n = 0x8000;
		const u8 = new Uint8Array(n);
		for (let i = 0; i < n; i++) {
			u8[i] = i & 0xff;
		}
		globalThis.__u8 = u8;
	"#;
	let rc = sess.eval(setup, "setup.js").expect("setup eval");
	assert_eq!(rc, 0, "setup error: {:?}", sess.take_error());

	let heap_before = sess.heap_used_bytes();
	let bench = r#"
		const u8 = globalThis.__u8;
		const s = String.fromCharCode.apply(null, u8);
		let mismatches = 0;
		let checksum = 0;
		for (let i = 0; i < u8.length; i++) {
			const c = s.charCodeAt(i);
			if (c !== (i & 0xff)) mismatches++;
			checksum = (checksum + c) | 0;
		}
		console.log("len:" + s.length + ":mismatches:" + mismatches + ":checksum:" + checksum);
	"#;
	let rc = sess.eval(bench, "bench.js").expect("bench eval");
	assert_eq!(rc, 0, "bench error: {:?}", sess.take_error());

	let heap_after = sess.heap_used_bytes();
	let heap_delta = heap_after.saturating_sub(heap_before);
	let logs = sess.take_logs();
	// 32768 = 128 * 256; sum(0..255) = 32640; 128 * 32640 = 4177920
	assert_eq!(logs, vec!["len:32768:mismatches:0:checksum:4177920"]);
	eprintln!(
		"from_char_code_apply_32k_uint8array heap_delta={} bytes ({:.2} KB, before={}, after={})",
		heap_delta,
		heap_delta as f64 / 1024.0,
		heap_before,
		heap_after
	);
	assert!(
		heap_delta < 2 * 1024 * 1024,
		"heap_delta {} bytes ({:.2} MB) exceeded 2 MB budget (before={}, after={})",
		heap_delta,
		heap_delta as f64 / (1024.0 * 1024.0),
		heap_before,
		heap_after
	);
}

#[test]
fn from_char_code_multibyte_bmp_and_surrogates() {
	let logs = run(r#"
		const codes = [0x00e9, 0x20ac, 0x4e2d, 0xd83d, 0xde00, 0xffff];
		const direct = String.fromCharCode(0x00e9, 0x20ac, 0x4e2d, 0xd83d, 0xde00, 0xffff);
		const applied = String.fromCharCode.apply(null, codes);
		const gotDirect = [];
		const gotApplied = [];
		for (let i = 0; i < codes.length; i++) {
			gotDirect.push(direct.charCodeAt(i).toString(16));
			gotApplied.push(applied.charCodeAt(i).toString(16));
		}
		console.log("len:" + direct.length + ":" + applied.length);
		console.log("eq:" + (direct === applied));
		console.log("direct:" + gotDirect.join(","));
		console.log("applied:" + gotApplied.join(","));

		// Also exercise first-class CW_STR_FROM_CHAR_CODE directly (non-inlined)
		// and uint16 wraparound (0x10041 -> 0x41, -1 -> 0xffff).
		const f = String.fromCharCode;
		const wrapped = f(0x00e9, 0x20ac, 0x4e2d, 0xd83d, 0xde00, 0xffff);
		const wrap16 = f(0x10041, -1, 0, 0x7f, 0x80, 0x7ff, 0x800);
		const gotWrap16 = [];
		for (let i = 0; i < wrap16.length; i++) {
			gotWrap16.push(wrap16.charCodeAt(i).toString(16));
		}
		console.log("wrapped_eq:" + (wrapped === direct));
		console.log("wrap16:" + gotWrap16.join(","));
	"#);
	assert_eq!(
		logs,
		vec![
			"len:6:6",
			"eq:true",
			"direct:e9,20ac,4e2d,d83d,de00,ffff",
			"applied:e9,20ac,4e2d,d83d,de00,ffff",
			"wrapped_eq:true",
			"wrap16:41,ffff,0,7f,80,7ff,800",
		]
	);
}

#[test]
fn from_char_code_arg_count_boundaries() {
	let logs = run(r#"
		const f = String.fromCharCode;
		const s0 = f();
		const s0a = f.apply(null, []);
		const s1 = f(65);
		const s1hi = f(0x20ac);
		const s6 = f(65, 66, 67, 68, 69, 70);
		const s7 = f(65, 66, 67, 68, 69, 70, 71);
		const arr100 = [];
		for (let i = 0; i < 100; i++) arr100.push(32 + i);
		const s100 = f.apply(null, arr100);
		let ok100 = s100.length === 100;
		for (let i = 0; i < 100; i++) {
			if (s100.charCodeAt(i) !== 32 + i) ok100 = false;
		}
		console.log("0:" + s0.length + ":" + (s0 === "") + ":" + (s0a === ""));
		console.log("1:" + s1 + ":" + s1hi.charCodeAt(0).toString(16));
		console.log("6:" + s6 + ":" + s6.length);
		console.log("7:" + s7 + ":" + s7.length);
		console.log("100:" + ok100 + ":" + s100.charCodeAt(0) + ":" + s100.charCodeAt(99));
	"#);
	assert_eq!(
		logs,
		vec![
			"0:0:true:true",
			"1:A:20ac",
			"6:ABCDEF:6",
			"7:ABCDEFG:7",
			"100:true:32:131",
		]
	);
}
