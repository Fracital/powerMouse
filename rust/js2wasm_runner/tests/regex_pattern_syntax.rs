//! Verify `\p{Pattern_Syntax}` and `\p{Pat_Syn}` Unicode property escapes in js2wasm RegExp.
//! Prevents `@formatjs/icu-messageformat-parser` / `next-intl` from swallowing `}` and `,`.

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "regex_pattern_syntax.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn icu_identifier_sticky_unicode_regex() {
	let logs = run(r#"
		var re = new RegExp("([^\\p{White_Space}\\p{Pattern_Syntax}]*)", "yu");
		re.lastIndex = 0;
		var m1 = re.exec("displayName} Weather");
		re.lastIndex = 0;
		var m2 = re.exec("minutes, plural");
		re.lastIndex = 0;
		var m3 = re.exec("seconds}s watch");
		console.log("m1=" + (m1 && m1[1]));
		console.log("m2=" + (m2 && m2[1]));
		console.log("m3=" + (m3 && m3[1]));
	"#);
	assert_eq!(logs, vec!["m1=displayName", "m2=minutes", "m3=seconds"]);
}

#[test]
fn pat_syn_alias_and_negation() {
	let logs = run(r#"
		var re = new RegExp("^\\p{Pat_Syn}+$", "u");
		console.log("ascii=" + re.test("{},:;!#$%&()*+-./<=>?@[]^`~|"));
		console.log("alpha=" + re.test("abc"));
		console.log("neg=" + new RegExp("^\\P{Pattern_Syntax}+$", "u").test("displayName123"));
	"#);
	assert_eq!(logs, vec!["ascii=true", "alpha=false", "neg=true"]);
}
