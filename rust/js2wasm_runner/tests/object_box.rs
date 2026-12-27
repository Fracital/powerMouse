use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "object_box.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn primitives_are_boxed() {
	let logs = run(r#"
		var out = [];
		[ "home", 42, true, false, Symbol("x") ].forEach(function (p) {
			out.push([Object(p) !== p, typeof Object(p) === "object", Object(p).valueOf() === p].join());
		});
		console.log(out.join("|"));
	"#);
	let t = "true,true,true";
	assert_eq!(logs, vec![format!("{t}|{t}|{t}|{t}|{t}")]);
}

#[test]
fn aliased_and_new() {
	let logs = run(r#"
		const O = Object;
		console.log([O("home") !== "home", typeof O(42) === "object",
			new Object("hi") !== "hi", typeof new Object(42) === "object"].join());
	"#);
	assert_eq!(logs, vec!["true,true,true,true"]);
}

#[test]
fn non_primitives_identity_and_empty() {
	let logs = run(r#"
		var o = {}, a = [], f = function(){};
		var e = [Object(), Object(null), Object(undefined)];
		console.log([Object(o) === o, Object(a) === a, Object(f) === f,
			e.every(function (x) { return typeof x === "object" && Object.keys(x).length === 0; }),
			e[0] !== e[1]].join());
	"#);
	assert_eq!(logs, vec!["true,true,true,true,true"]);
}
