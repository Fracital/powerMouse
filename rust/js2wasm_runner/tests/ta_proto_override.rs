//! Verify Object.setPrototypeOf / __proto__ override works on TypedArray (Uint8Array)
//! and Array instances via their expando bags (required by `buffer` v5 TYPED_ARRAY_SUPPORT
//! check on open.spotify.com).

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "ta_proto_override.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn typed_array_and_array_set_prototype_of() {
	let logs = run(r#"
		var arr = new Uint8Array(1);
		var customProto = {
			__proto__: Uint8Array.prototype,
			foo: function () { return 42; }
		};
		Object.setPrototypeOf(arr, customProto);
		console.log("ta_proto:" + (Object.getPrototypeOf(arr) === customProto));
		console.log("ta_foo:" + arr.foo());
		console.log("ta_len:" + arr.length);

		var list = [1, 2];
		var arrProto = {
			__proto__: Array.prototype,
			bar: function () { return this.length + 10; }
		};
		Object.setPrototypeOf(list, arrProto);
		console.log("arr_proto:" + (Object.getPrototypeOf(list) === arrProto));
		console.log("arr_bar:" + list.bar());
	"#);
	assert_eq!(
		logs,
		vec![
			"ta_proto:true",
			"ta_foo:42",
			"ta_len:1",
			"arr_proto:true",
			"arr_bar:12",
		]
	);
}
