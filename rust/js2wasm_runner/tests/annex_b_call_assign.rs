//! Verify Annex B call-expression assignment target compatibility in js2wasm:
//! `f() = x`, `f() += x`, `f()++`, `--f()`, `for (f() in o)` compile cleanly
//! and throw `ReferenceError` at runtime when reached after evaluating `f()`,
//! without throwing when an untaken branch (e.g. ternary) skips the target.

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "annex_b_call_assign.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn call_assign_throws_reference_error_after_eval() {
	let logs = run(r#"
		var order = [];
		function f(n) { order.push("f:" + n); return {}; }
		function rhs() { order.push("rhs"); return 42; }
		try {
			f(22) = rhs();
			console.log("no-throw");
		} catch (e) {
			console.log(e.name + "|" + order.join(","));
		}
	"#);
	assert_eq!(logs, vec!["ReferenceError|f:22"]);
}

#[test]
fn gtm_member_call_assign_and_untaken_ternary() {
	let logs = run(r#"
		var called = 0;
		var google_tag_manager = { rm: { "8940756": function (n) { called = n; return null; } } };
		var previous_locale = "en_US";
		var ok = true ? "taken" : google_tag_manager["rm"]["8940756"](22) = previous_locale;
		console.log("ok=" + ok + "|called=" + called);
		try {
			false ? "skip" : google_tag_manager["rm"]["8940756"](22) = previous_locale;
			console.log("no-throw");
		} catch (e) {
			console.log(e.name + "|called=" + called);
		}
	"#);
	assert_eq!(logs, vec!["ok=taken|called=0", "ReferenceError|called=22"]);
}

#[test]
fn strict_mode_compound_and_updates() {
	let logs = run(r#"
		"use strict";
		var seq = [];
		function g(tag) { seq.push(tag); return 1; }
		try { g("add") += 5; } catch (e) { console.log("add:" + e.name); }
		try { g("post")++; } catch (e) { console.log("post:" + e.name); }
		try { --g("pre"); } catch (e) { console.log("pre:" + e.name); }
		try { (g("paren")) = 9; } catch (e) { console.log("paren:" + e.name); }
		console.log("seq=" + seq.join(","));
	"#);
	assert_eq!(
		logs,
		vec![
			"add:ReferenceError",
			"post:ReferenceError",
			"pre:ReferenceError",
			"paren:ReferenceError",
			"seq=add,post,pre,paren",
		]
	);
}

#[test]
fn chained_assign_asi_and_for_in() {
	let logs = run(r#"
		var a = 10, b = 0, calls = 0;
		function h() { calls++; return {}; }
		try {
			a
			h() = b = 99
		} catch (e) {
			console.log("asi:" + e.name + "|b=" + b + "|calls=" + calls);
		}
		for (h() in {}) {}
		console.log("empty_forin:calls=" + calls);
		try {
			for (h() in { k: 1 }) {}
		} catch (e) {
			console.log("nonempty_forin:" + e.name + "|calls=" + calls);
		}
	"#);
	assert_eq!(
		logs,
		vec![
			"asi:ReferenceError|b=0|calls=1",
			"empty_forin:calls=1",
			"nonempty_forin:ReferenceError|calls=2",
		]
	);
}

#[test]
fn invalid_non_call_targets_still_fail_parse() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let res = sess.eval("new f() = 1;", "bad_new.js");
	assert!(
		res.is_err() || res.unwrap() != 0,
		"new f() = 1 must still be rejected as a syntax error"
	);
}
