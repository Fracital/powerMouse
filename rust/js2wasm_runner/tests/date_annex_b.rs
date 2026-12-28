//! Verify Annex B Date.prototype methods (`getYear`, `setYear`, `toGMTString`)
//! used by Adobe Visitor API in `awshome_s_code.js`.

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "date_annex_b.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn date_get_set_year_and_to_gmt_string() {
	let logs = run(r#"
		var d = new Date(Date.UTC(2026, 5, 15, 12, 0, 0));
		console.log("getYear:" + d.getYear());
		console.log("gmtEq:" + (d.toGMTString() === d.toUTCString()));
		d.setYear(99);
		console.log("set99:" + d.getUTCFullYear());
		d.setYear(2030);
		console.log("set2030:" + d.getUTCFullYear());
		var bad = new Date(NaN);
		console.log("nanGet:" + Number.isNaN(bad.getYear()));
		bad.setYear(125);
		console.log("nanRecover:" + bad.getFullYear());
		bad.setYear(NaN);
		console.log("nanSet:" + Number.isNaN(bad.getTime()));
	"#);
	assert_eq!(
		logs,
		vec![
			"getYear:126",
			"gmtEq:true",
			"set99:1999",
			"set2030:2030",
			"nanGet:true",
			"nanRecover:125",
			"nanSet:true",
		]
	);
}
