//! Verify installing a JS `Object.prototype.__proto__` accessor delegating to
//! `Object.getPrototypeOf` / `Object.setPrototypeOf` (core-js `es.object.proto`
//! on kickstarter.com) does not recurse infinitely.

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "proto_accessor_no_recurse.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn object_proto_accessor_does_not_recurse() {
	let logs = run(r#"
		var getP = Object.getPrototypeOf;
		var setP = Object.setPrototypeOf;
		Object.defineProperty(Object.prototype, "__proto__", {
			configurable: true,
			get: function () { return getP(Object(this)); },
			set: function (v) { setP(Object(this), v); },
		});
		console.log("op_proto:" + (getP(Object.prototype) === null));
		var cur = getP({});
		var isProto = false;
		while (cur !== null && cur !== undefined) {
			if (cur === Object.prototype) { isProto = true; break; }
			cur = getP(cur);
		}
		console.log("is_proto:" + isProto);
		var child = {};
		setP(child, null);
		console.log("null_proto:" + (getP(child) === null));
		var base = { x: 42 };
		var sub = {};
		setP(sub, base);
		console.log("sub_proto:" + (getP(sub) === base) + ":" + sub.x);
	"#);
	assert_eq!(
		logs,
		vec![
			"op_proto:true",
			"is_proto:true",
			"null_proto:true",
			"sub_proto:true:42",
		]
	);
}
