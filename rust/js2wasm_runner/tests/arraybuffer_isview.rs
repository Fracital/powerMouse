use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "arraybuffer_isview.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn arraybuffer_isview_first_class_and_static() {
	let logs = run(r#"
		console.log("typeof:" + (typeof ArrayBuffer.isView === "function"));
		const f = globalThis["ArrayBuffer"]["isView"];
		console.log("typeof_f:" + (typeof f === "function"));
		console.log("u8:" + (f(new Uint8Array(4)) === true));
		console.log("ab:" + (f(new ArrayBuffer(4)) === false));
		console.log("obj:" + (f({}) === false));
		console.log("null:" + (f(null) === false));
		console.log("undef:" + (f() === false));
		console.log("dv:" + (f(new DataView(new ArrayBuffer(4))) === true));
		console.log("static:" + (ArrayBuffer.isView(new Uint8Array(4)) === true));
		const kAb = "ArrayBuffer";
		const kIv = "isView";
		const g = globalThis;
		console.log("dyn:" + (g[kAb][kIv](new Uint8Array(2)) === true));
	"#);
	assert_eq!(
		logs,
		vec![
			"typeof:true",
			"typeof_f:true",
			"u8:true",
			"ab:true",
			"obj:true",
			"null:true",
			"undef:true",
			"dv:true",
			"static:true",
			"dyn:true",
		]
	);
}
