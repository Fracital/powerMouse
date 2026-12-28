use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "str_concat_perf.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn str_concat_32k_loop_linear_memory() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let heap_before = sess.heap_used_bytes();

	// Mirrors recaptcha__en.js:567:385 with uninitialized `var H` + closure `k()`
	// (so `H` is NOT promoted to PromotedSlotKind::StringBuilder).
	let script = r#"
		function decode() {
			var u, H;
			var state = 0;
			function k() {
				state = (state + 1) | 0;
				return 0;
			}
			for (u = 0, H = ""; u < 32768; u++) {
				H += String.fromCharCode((u * 131 + 17) & 255 ^ k());
			}
			let sum = 0;
			for (let i = 0; i < H.length; i++) {
				sum = (sum * 31 + H.charCodeAt(i)) | 0;
			}
			console.log("len:" + H.length + ":sum:" + sum + ":c0:" + H.charCodeAt(0) + ":clast:" + H.charCodeAt(32767));
		}
		decode();
	"#;

	let rc = sess.eval(script, "str_concat_32k.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());

	let heap_after = sess.heap_used_bytes();
	let heap_delta = heap_after.saturating_sub(heap_before);
	let logs = sess.take_logs();

	let mut expected_sum: i32 = 0;
	for u in 0..32768usize {
		let ch = ((u * 131 + 17) & 255) as i32;
		expected_sum = expected_sum.wrapping_mul(31).wrapping_add(ch);
	}
	let c0 = 17;
	let clast = (32767 * 131 + 17) & 255;
	assert_eq!(
		logs,
		vec![format!(
			"len:32768:sum:{}:c0:{}:clast:{}",
			expected_sum, c0, clast
		)]
	);
	assert!(
		heap_delta < 10 * 1024 * 1024,
		"heap_delta {} bytes ({:.2} MB) exceeded 10 MB budget (before={}, after={})",
		heap_delta,
		heap_delta as f64 / (1024.0 * 1024.0),
		heap_before,
		heap_after
	);
	eprintln!(
		"str_concat_32k_loop_linear_memory: heap_before={} heap_after={} heap_delta={} ({:.2} MB)",
		heap_before,
		heap_after,
		heap_delta,
		heap_delta as f64 / (1024.0 * 1024.0)
	);
}

#[test]
fn str_concat_aliasing_safety() {
	let logs = run(r#"
		function testAlias() {
			let a = "hello";
			let b = a;
			a += " world";
			console.log("basic:" + b + "|" + a);

			// Alias after growth into owned buffer
			var x;
			x = "";
			for (let i = 0; i < 40; i++) x += "a";
			let snap = x;
			for (let i = 0; i < 40; i++) x += "b";
			console.log("post_grow:" + snap.length + "|" + x.length + "|" + (snap === "a".repeat(40)) + "|" + (x === "a".repeat(40) + "b".repeat(40)));

			// Self-append
			var s;
			s = "";
			s += "abc";
			s += s;
			console.log("self:" + s);

			// Side-effecting RHS that reads and aliases the target
			var t;
			t = "";
			t += "init";
			let captured = "";
			function spy() {
				captured = t;
				return "_tail";
			}
			t += spy();
			console.log("spy:" + captured + "|" + t);

			// Expression-value assignment aliasing
			var v;
			v = "";
			v += "foo";
			let vAlias = (v += "bar");
			v += "baz";
			console.log("expr_val:" + vAlias + "|" + v);

			// Re-entrant recursive append on outer variable
			var r;
			r = "";
			r += "a";
			function rec(n) {
				if (n === 0) return "x";
				r += rec(n - 1);
				return "y";
			}
			rec(2);
			console.log("reentrant:" + r);
		}
		testAlias();
	"#);

	assert_eq!(
		logs,
		vec![
			"basic:hello|hello world",
			"post_grow:40|80|true|true",
			"self:abcabc",
			"spy:init|init_tail",
			"expr_val:foobar|foobarbaz",
			"reentrant:ay",
		]
	);
}

#[test]
fn str_concat_interleaved_and_json() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let heap_before = sess.heap_used_bytes();

	let script = r#"
		function testInterleaved() {
			var a, b;
			a = "";
			b = "";
			for (let i = 0; i < 4096; i++) {
				a += String.fromCharCode(65 + (i % 26));
				b += String.fromCharCode(97 + ((i * 3) % 26));
			}
			console.log("lens:" + a.length + ":" + b.length);
			console.log("eq:" + (a === b) + ":" + (a.toLowerCase().slice(0, 5) === "abcde"));
			console.log("slice:" + a.slice(0, 6) + "|" + b.slice(0, 6));
			console.log("json:" + JSON.stringify([a.slice(0, 4), b.slice(0, 4)]));
		}
		testInterleaved();
	"#;

	let rc = sess.eval(script, "str_concat_interleaved.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	let heap_after = sess.heap_used_bytes();
	let heap_delta = heap_after.saturating_sub(heap_before);
	let logs = sess.take_logs();

	assert_eq!(
		logs,
		vec![
			"lens:4096:4096",
			"eq:false:true",
			"slice:ABCDEF|adgjmp",
			"json:[\"ABCD\",\"adgj\"]",
		]
	);
	assert!(
		heap_delta < 4 * 1024 * 1024,
		"interleaved heap_delta {} bytes exceeded 4 MB budget",
		heap_delta
	);
}
