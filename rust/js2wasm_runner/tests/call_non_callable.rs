//! Verify calling non-callable values (e.g. `null[0]()`, `undefined()`) throws TypeError
//! with a non-null `stack` so BotD `errorTrace` (`aws.amazon.com`) enters its catch block.

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "call_non_callable.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn botd_error_trace_null_index_call() {
	let logs = run(r#"
		function errorTrace() {
			try {
				null[0]();
			} catch (e) {
				if (e instanceof Error && e.stack != null) {
					return "OK:" + e.name + ":" + (e.stack.length > 0);
				}
				return "BAD_ERR:" + String(e);
			}
			return "NO_THROW";
		}
		console.log(errorTrace());
	"#);
	assert_eq!(logs, vec!["OK:TypeError:true"]);
}

#[test]
fn non_callable_values_throw_type_error() {
	let logs = run(r#"
		function check(label, fn) {
			try {
				fn();
				console.log(label + ":NO_THROW");
			} catch (e) {
				console.log(label + ":" + e.name + ":" + (e instanceof Error));
			}
		}
		check("undef", function () { var f = undefined; return f(); });
		check("null", function () { var f = null; return f(); });
		check("num", function () { var f = 42; return f(); });
		check("str", function () { var f = "hi"; return f(); });
		check("obj", function () { var f = {}; return f(); });
	"#);
	assert_eq!(
		logs,
		vec![
			"undef:TypeError:true",
			"null:TypeError:true",
			"num:TypeError:true",
			"str:TypeError:true",
			"obj:TypeError:true",
		]
	);
}
