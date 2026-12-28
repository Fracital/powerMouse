//! Verify assignment-expression object rest destructuring
//! (`({ a, b: c, [k]: d, ...rest } = src)`), emitted by React Compiler
//! (`useMemoCache`) on CodePen's ItemPreview modal and other React 19 sites.

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "object_assign_rest.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn object_assignment_target_preserves_rest_props() {
	let logs = run(r#"
		var a = { component: "div", enabled: false, children: "hi", className: "xk_-8a_root", "data-open": "false", extra: 9 };
		var j, k, h, i;
		({ component: j, enabled: k, children: h, ...i } = a);
		console.log(j + "|" + k + "|" + h);
		console.log(i.className + "|" + i["data-open"] + "|" + i.extra);
		console.log(("component" in i) + "|" + ("enabled" in i) + "|" + ("children" in i));

		var key = "dropMe";
		var d, rest2;
		({ [key]: d, ...rest2 } = { dropMe: 123, keep: 456 });
		console.log(d + "|" + rest2.keep + "|" + ("dropMe" in rest2));
	"#);
	assert_eq!(
		logs,
		vec![
			"div|false|hi",
			"xk_-8a_root|false|9",
			"false|false|false",
			"123|456|false",
		]
	);
}
