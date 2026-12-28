//! Verify AsyncFunction prototype and constructor match ECMAScript expectations
//! (required by Alpine.js `x-show` on arstechnica.com).

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "async_function_ctor.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn async_function_ctor_and_proto() {
	let logs = run(r#"
		var AF = Object.getPrototypeOf(async function () {}).constructor;
		var AF_arrow = Object.getPrototypeOf(async () => {}).constructor;
		console.log("distinct:" + (AF !== Function));
		console.log("same_arrow:" + (AF === AF_arrow));
		console.log("proto_chain:" + (Object.getPrototypeOf(AF.prototype) === Function.prototype));
		var fn1 = AF("a", "b", "return a + b");
		var fn2 = AF("open", "return open");
		var p1 = fn1(20, 22);
		var p2 = fn2(false);
		console.log("is_promise:" + (typeof p1.then === "function" && typeof p2.catch === "function"));
		p1.then(function (v) { console.log("sum:" + v); });
		p2.catch(function () { return "err"; }).then(function (v) { console.log("xshow:" + v); });
	"#);
	assert!(logs.contains(&"distinct:true".to_owned()), "logs={logs:?}");
	assert!(logs.contains(&"same_arrow:true".to_owned()), "logs={logs:?}");
	assert!(logs.contains(&"proto_chain:true".to_owned()), "logs={logs:?}");
	assert!(logs.contains(&"is_promise:true".to_owned()), "logs={logs:?}");
	assert!(logs.contains(&"sum:42".to_owned()), "logs={logs:?}");
	assert!(logs.contains(&"xshow:false".to_owned()), "logs={logs:?}");
}

#[test]
fn async_function_proto_and_symbol_key_map_do_not_collide() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess
		.eval(
			r#"
		var AF = Object.getPrototypeOf(async function () {}).constructor;
		var o = {};
		var syms = [];
		for (var i = 0; i < 40; i++) {
			var s = Symbol("k" + i);
			syms.push(s);
			o[s] = i;
		}
		var sum = 0;
		for (var j = 0; j < syms.length; j++) sum += o[syms[j]];
		var protoOk = Object.getPrototypeOf(async function () {}) === AF.prototype;
		console.log("proto_ok:" + protoOk);
		console.log("sym_sum:" + sum);
	"#,
			"slot59_collision.js",
		)
		.expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	let logs = sess.take_logs();
	assert!(logs.contains(&"proto_ok:true".to_owned()), "logs={logs:?}");
	assert!(logs.contains(&"sym_sum:780".to_owned()), "logs={logs:?}");
	sess.gc_collect().expect("gc_collect must see an uncorrupted heap");
}
