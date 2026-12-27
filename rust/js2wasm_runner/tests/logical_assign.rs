use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "logical_assign.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn nullish_assign_identifier() {
	let logs = run(r#"
		var calls = 0;
		function se() { calls++; return 'R'; }
		var out = [];
		function t(init) { var x = init; var r = (x ??= se()); out.push(calls + ':' + String(r) + ':' + String(x)); }
		t(0); t(false); t(""); t({}.constructor === Object ? 7 : 7);
		var c0 = calls;
		t(null); t(undefined);
		console.log(out.join('|') + '#' + c0 + '#' + calls);
	"#);
	assert_eq!(logs, vec!["0:0:0|0:false:false|0::|0:7:7|1:R:R|2:R:R#0#2"]);
}

#[test]
fn and_assign_identifier() {
	let logs = run(r#"
		var calls = 0;
		function se() { calls++; return 'R'; }
		function t(init) { var x = init; x &&= se(); return String(x); }
		var a = [t(0), t(""), t(null), calls, t(1), t("s"), calls];
		console.log(a.join('|'));
	"#);
	assert_eq!(logs, vec!["0||null|0|R|R|2"]);
}

#[test]
fn or_assign_identifier() {
	let logs = run(r#"
		var calls = 0;
		function se() { calls++; return 'R'; }
		function t(init) { var x = init; x ||= se(); return String(x); }
		var a = [t(1), t("s"), calls, t(0), t(""), t(null), calls];
		console.log(a.join('|'));
	"#);
	assert_eq!(logs, vec!["1|s|0|R|R|R|3"]);
}

#[test]
fn member_and_computed_evaluate_once_and_skip_setter() {
	let logs = run(r#"
		var log = [];
		var o = { _v: 5, get p() { log.push('get'); return this._v; }, set p(n) { log.push('set'); this._v = n; } };
		function getO() { log.push('obj'); return o; }
		function rhs() { log.push('rhs'); return 9; }
		getO().p ??= rhs();
		getO().p ||= rhs();
		log.push('--');
		getO().p &&= rhs();
		var o2 = { k: 0 };
		function key() { log.push('key'); return 'k'; }
		o2[key()] &&= rhs();
		o2[key()] ||= rhs();
		log.push(String(o2.k));
		var o3 = {};
		o3.z ??= rhs();
		console.log(log.join(',') + '#' + o3.z);
	"#);
	assert_eq!(
		logs,
		vec!["obj,get,obj,get,--,obj,get,rhs,set,key,key,rhs,9,rhs#9"]
	);
}

#[test]
fn lit_render_root_pattern() {
	let logs = run(r#"
		var n = 0;
		class El {
			createRenderRoot() { n++; return { root: true }; }
			connect() { this.renderRoot ??= this.createRenderRoot(); return this.renderRoot; }
		}
		var e = new El();
		var a = e.connect();
		var b = e.connect();
		console.log(n + ':' + (a === b));
	"#);
	assert_eq!(logs, vec!["1:true"]);
}
