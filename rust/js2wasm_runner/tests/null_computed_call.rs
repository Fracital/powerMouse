//! Verify `null[0]()` throws a `TypeError` (`instanceof Error`, non-empty `.stack`)
//! so BotD/AWS `errorTrace()` catches it instead of throwing unexpected behaviour.

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "null_computed_call.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn null_computed_call_throws_type_error_with_stack() {
	let logs = run(r#"
		function errorTrace() {
			try {
				null[0]();
			} catch (e) {
				if (e instanceof Error && e.stack != null && String(e.stack).length > 0) {
					return "ok:" + (e instanceof TypeError) + ":" + (String(e.message).indexOf("null") >= 0);
				}
				return "bad:" + String(e);
			}
			return "no_throw";
		}
		console.log(errorTrace());
		var x = null;
		try {
			x["foo"]();
			console.log("var_no_throw");
		} catch (e) {
			console.log("var:" + (e instanceof TypeError));
		}
	"#);
	assert_eq!(logs, vec!["ok:true:true", "var:true"]);
}
