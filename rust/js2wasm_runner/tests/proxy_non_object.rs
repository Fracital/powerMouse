//! Verify `new Proxy(target, handler)` throws TypeError for non-object target or handler.
//! Prevents `apstag.js` `detail.bidParameterKeys[].toJSON` failures when wrapping primitive strings.

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "proxy_non_object.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn proxy_rejects_primitive_targets_and_handlers() {
	let logs = run(r#"
		function check(label, fn) {
			try {
				fn();
				console.log(label + ":NO_THROW");
			} catch (e) {
				console.log(label + ":" + e.name);
			}
		}
		check("str_t", function () { return new Proxy("hello", {}); });
		check("num_t", function () { return new Proxy(42, {}); });
		check("bool_t", function () { return new Proxy(true, {}); });
		check("null_t", function () { return new Proxy(null, {}); });
		check("undef_t", function () { return new Proxy(undefined, {}); });
		check("str_h", function () { return new Proxy({}, "bad"); });
		check("null_h", function () { return new Proxy({}, null); });
		check("undef_h", function () { return new Proxy({}, undefined); });
	"#);
	assert_eq!(
		logs,
		vec![
			"str_t:TypeError",
			"num_t:TypeError",
			"bool_t:TypeError",
			"null_t:TypeError",
			"undef_t:TypeError",
			"str_h:TypeError",
			"null_h:TypeError",
			"undef_h:TypeError",
		]
	);
}

#[test]
fn proxy_apstag_wrap_and_json_stringify_skips_tojson() {
	let logs = run(r#"
		var toJsonHit = false;
		var handler = {
			get: function (t, p) {
				if (p === "toJSON") {
					toJsonHit = true;
					throw new Error("Unauthorized toJSON");
				}
				return t[p];
			}
		};
		function wrap(e) {
			try {
				return new Proxy(e, handler);
			} catch (t) {
				if (t && t.name === "TypeError") return e;
				throw t;
			}
		}
		var keys = [wrap("a"), wrap("b")];
		console.log("json=" + JSON.stringify(keys));
		console.log("hit=" + toJsonHit);
	"#);
	assert_eq!(logs, vec!["json=[\"a\",\"b\"]", "hit=false"]);
}

#[test]
fn proxy_allows_object_array_and_function_targets() {
	let logs = run(r#"
		var pObj = new Proxy({ x: 7 }, { get: function (t, k) { return t[k] + 1; } });
		var pArr = new Proxy([10, 20], {});
		var pFn = new Proxy(function () { return 5; }, {});
		console.log("obj=" + pObj.x + ",arr=" + pArr[1] + ",fn=" + pFn());
	"#);
	assert_eq!(logs, vec!["obj=8,arr=20,fn=5"]);
}
