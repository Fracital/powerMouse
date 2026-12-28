use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "map_set_expando.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn map_expando_class_and_entries() {
	let logs = run(r#"
		class Base {
			constructor(v) { this.v = v; }
		}
		class Cls extends Base {
			constructor(v) { super(v); this.kind = "funcptr"; }
		}
		const m = new Map();
		m.FuncPtrAdapter = Cls;
		m.extra = 41;
		m.extra = 42;
		const inst = new m.FuncPtrAdapter("ok");
		m.set("k1", 10);
		m.set("k2", 20);
		console.log([
			inst instanceof Base,
			inst instanceof Cls,
			inst.v,
			inst.kind,
			m.extra,
			m.missing === undefined,
			m.get("k1"),
			m.get("k2"),
			m.size,
		].join("|"));
	"#);
	assert_eq!(logs, vec!["true|true|ok|funcptr|42|true|10|20|2"]);
}

#[test]
fn set_expando_class_and_entries() {
	let logs = run(r#"
		class Base {
			constructor(v) { this.v = v; }
		}
		class Cls extends Base {
			constructor(v) { super(v); this.kind = "setptr"; }
		}
		const s = new Set();
		s.FuncPtrAdapter = Cls;
		s.extra = "a";
		s.extra = "b";
		const inst = new s.FuncPtrAdapter("ok");
		s.add("x");
		s.add("y");
		console.log([
			inst instanceof Base,
			inst instanceof Cls,
			inst.v,
			inst.kind,
			s.extra,
			s.missing === undefined,
			s.has("x"),
			s.has("y"),
			s.size,
		].join("|"));
	"#);
	assert_eq!(logs, vec!["true|true|ok|setptr|b|true|true|true|2"]);
}
