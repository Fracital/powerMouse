use js2wasm_runner::Js2wasmSession;

#[test]
fn empty_message_error_captures_call_stack() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess
		.eval(
			r#"
function guardSite() {
	throw new TypeError();
}
function callerFn() {
	return guardSite();
}
try {
	callerFn();
} catch (e) {
	console.log(e.name + "|" + e.message + "|" + e.stack);
}
"#,
			"guard_site.js",
		)
		.expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	let logs = sess.take_logs();
	assert_eq!(logs.len(), 1);
	let line = &logs[0];
	assert!(
		line.starts_with("TypeError||TypeError\n"),
		"expected empty-message header without ': ', got: {line:?}"
	);
	assert!(
		line.contains("guardSite"),
		"expected guardSite frame in stack, got: {line:?}"
	);
	assert!(
		line.contains("callerFn"),
		"expected callerFn frame in stack, got: {line:?}"
	);
}

#[test]
fn non_empty_message_error_still_formats_header_and_stack() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess
		.eval(
			r#"
function innerBoom() {
	throw new TypeError("boom");
}
try {
	innerBoom();
} catch (e) {
	console.log(e.stack);
}
"#,
			"boom.js",
		)
		.expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	let logs = sess.take_logs();
	assert_eq!(logs.len(), 1);
	let stack = &logs[0];
	assert!(
		stack.starts_with("TypeError: boom\n"),
		"expected 'TypeError: boom\\n' header, got: {stack:?}"
	);
	assert!(
		stack.contains("innerBoom"),
		"expected innerBoom frame in stack, got: {stack:?}"
	);
}
