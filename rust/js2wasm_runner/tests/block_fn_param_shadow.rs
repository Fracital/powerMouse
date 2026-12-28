use js2wasm_runner::{Js2wasmSession, run_js};

#[test]
fn sveltekit_async_ld_block_fn_does_not_overwrite_param() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess
		.eval(
			r#"
			async function ld({ loader: e }) {
				const l = await e();
				if (l.ok) {
					function e(...args) {
						return args.length;
					}
					return e(1, 2) + l.val;
				}
				return 0;
			}
			ld({ loader: async () => ({ ok: true, val: 42 }) }).then(v => console.log("ld:" + v));
			"#,
			"sveltekit_ld.js",
		)
		.expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	assert_eq!(sess.take_logs(), vec!["ld:44"]);
}

#[test]
fn sync_fn_destructured_param_not_overwritten_by_nested_if_fn_decl() {
	let script = r#"
		function run({ loader: e }, cond) {
			const before = e();
			let inside = 0;
			if (cond) {
				function e() {
					return 99;
				}
				inside = e();
			}
			const after = e();
			return before + "|" + inside + "|" + after;
		}
		console.log(run({ loader: () => 7 }, true));
		console.log(run({ loader: () => 7 }, false));
	"#;
	let res = run_js(script, "sync_destructured_param.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(res.logs, vec!["7|99|7", "7|0|7"]);
}

#[test]
fn block_fn_inside_if_false_does_not_overwrite_outer_binding() {
	let script = r#"
		function checkStrict() {
			"use strict";
			const e = () => "outer";
			if (false) {
				function e() {
					return "inner";
				}
			}
			return e();
		}
		function checkParam(e) {
			if (false) {
				function e() {
					return "inner";
				}
			}
			return e();
		}
		async function checkAsyncParam(e) {
			if (false) {
				function e() {
					return "inner";
				}
			}
			const r = await e();
			return r;
		}
		console.log(checkStrict());
		console.log(checkParam(() => "param"));
		checkAsyncParam(async () => "async_param").then(v => console.log(v));
	"#;
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "if_false_block_fn.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	assert_eq!(sess.take_logs(), vec!["outer", "param", "async_param"]);
}

#[test]
fn async_block_with_await_and_hoisted_block_fn_preserves_outer_param() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess
		.eval(
			r#"
			async function ld({ loader: e }) {
				const l = await e();
				let innerRes = 0;
				if (l.ok) {
					const before = e(1, 2);
					await 0;
					function e(...e) {
						let sum = 0;
						for (let t of e) sum += t;
						return sum;
					}
					innerRes = before + e(3, 4);
				}
				const after = await e();
				return innerRes + ":" + after.val;
			}
			ld({ loader: async () => ({ ok: true, val: 42 }) }).then(v => console.log("await_ld:" + v));
			"#,
			"sveltekit_ld_await_inside.js",
		)
		.expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	assert_eq!(sess.take_logs(), vec!["await_ld:10:42"]);
}
