use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "mdn_parity.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn call_spread_typed_array() {
	let logs = run(r#"
		function cnt() { return arguments.length; }
		console.log(String.fromCharCode(...new Uint8Array([65, 66, 67])) === "ABC", cnt(...new Uint8Array([1, 2, 3])), cnt(...[1, 2]));
	"#);
	assert_eq!(logs, vec!["true 3 2"]);
}

#[test]
fn function_has_instance() {
	let logs = run(r#"
		function A() {}
		function B() {}
		B.prototype = Object.create(A.prototype);
		var b = new B();
		console.log(b instanceof A, b instanceof B, ({}) instanceof A, typeof Function.prototype[Symbol.hasInstance]);
		console.log(Function.prototype[Symbol.hasInstance].call(A, b));
	"#);
	assert_eq!(logs, vec!["true true false function", "true"]);
}

#[test]
fn custom_function_to_string() {
	let logs = run(r#"
		function f() {}
		f.toString = function () { return "custom"; };
		function g() {}
		console.log(String(f), "" + f, String(g).indexOf("[native code]") > 0);
	"#);
	assert_eq!(logs, vec!["custom custom true"]);
}
