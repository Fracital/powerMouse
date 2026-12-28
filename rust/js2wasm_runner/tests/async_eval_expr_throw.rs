//! Verify synchronous throws inside `await <expr>` / coroutine `EvalExpr`
//! dispatch to the surrounding `try/catch` instead of leaking `HDR_EXC_ACTIVE`
//! out of `emit_coro_step_fn` (BotD / AWS `orchestrate.js` + `head.js`).

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "async_eval_expr_throw.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.drain_promises();
	sess.take_logs()
}

#[test]
fn async_await_sync_throw_caught_by_try_catch() {
	let logs = run(r#"
		function fail() {
			throw new Error("window.process is undefined");
		}
		async function single() {
			try {
				await fail();
				return "no_throw";
			} catch (e) {
				return "caught:" + e.message;
			}
		}
		single().then(function (v) { console.log(v); });

		var keys = ["process", "ok"];
		var out = {};
		keys.map(async function (k) {
			try {
				var v = await (k === "process" ? fail() : "fine");
				out[k] = "val:" + v;
			} catch (e) {
				out[k] = "err:" + e.message;
			}
		});
		Promise.resolve().then(function () {
			console.log(out.process + "|" + out.ok);
		});
		console.log("after_map");
	"#);
	assert_eq!(
		logs,
		vec![
			"after_map",
			"caught:window.process is undefined",
			"err:window.process is undefined|val:fine",
		]
	);
}
