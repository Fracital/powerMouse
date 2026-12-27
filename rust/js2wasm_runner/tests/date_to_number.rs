use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "date_to_number.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn date_divides_to_seconds() {
	let logs = run(r#"console.log(new Date("1970-01-01T07:30:34.000+07:30") / 1000 === 34, new Date("1970-01-01T07:30:34.000+07:30") / 1000);"#);
	assert_eq!(logs, vec!["true 34"]);
}

#[test]
fn date_arithmetic() {
	let logs = run(r#"
		var d = new Date(5000);
		console.log([+d, -d, d - 0, d * 1, d / 1000, Number(d)].join('|'));
	"#);
	assert_eq!(logs, vec!["5000|-5000|5000|5000|5|5000"]);
}

#[test]
fn date_comparisons() {
	let logs = run(r#"
		var d1 = new Date(1000), d2 = new Date(2000);
		console.log([d1 < d2, d1 > 0, d1 <= d2, d1 >= d2, d2 > d1].join('|'));
	"#);
	assert_eq!(logs, vec!["true|true|true|false|true"]);
}

#[test]
fn invalid_date_is_nan() {
	let logs = run(r#"console.log(String(new Date("not-a-date") / 1000), String(+new Date("not-a-date")));"#);
	assert_eq!(logs, vec!["NaN NaN"]);
}

#[test]
fn date_plus_string_still_concatenates() {
	let logs = run(r#"
		var d = new Date(0);
		var s = d + "";
		console.log(typeof s, s === String(d), s.length > 5, s === "0");
	"#);
	assert_eq!(logs, vec!["string true true false"]);
}
