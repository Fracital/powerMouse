//! Verify Date.parse / new Date(str) accept RFC 2822 / HTTP-date / Date.toString() strings
//! (e.g. bandcamp.com "30 Dec 2026 18:00:00 GMT" passed to Intl.DateTimeFormat.formatToParts).

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "date_parse_rfc2822.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn date_parse_accepts_rfc2822_and_http_dates() {
	let logs = run(r#"
		var a = new Date("30 Dec 2026 18:00:00 GMT").getTime();
		var b = new Date("Wed, 30 Dec 2026 18:00:00 GMT").getTime();
		var c = new Date("Dec 30, 2026 18:00:00 GMT").getTime();
		var d = new Date("2026-12-30T18:00:00Z").getTime();
		console.log("eq_ab:" + (a === b));
		console.log("eq_ac:" + (a === c));
		console.log("eq_ad:" + (a === d));
		console.log("iso:" + new Date(a).toISOString());
		var e = new Date("Wed, 01 Jan 2025 00:00:00 +0000").toISOString();
		console.log("plus0:" + e);
		var f = new Date("Wed, 01 Jan 2025 02:30:00 +0230").toISOString();
		console.log("plus230:" + f);
	"#);
	assert_eq!(
		logs,
		vec![
			"eq_ab:true",
			"eq_ac:true",
			"eq_ad:true",
			"iso:2026-12-30T18:00:00.000Z",
			"plus0:2025-01-01T00:00:00.000Z",
			"plus230:2025-01-01T00:00:00.000Z",
		]
	);
}
