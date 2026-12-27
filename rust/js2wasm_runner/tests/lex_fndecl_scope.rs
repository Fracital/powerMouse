use js2wasm_runner::{Js2wasmSession, run_js};

#[test]
fn vite_preload_block_scoped_fn_decl_reads_globals_and_outer_env() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess
		.eval(
			r#"
			function v1(e, t) {
				let r = Promise.resolve();
				if (t && t.length > 0) {
					let e = 1;
					function o(x) { return Promise.all(x); }
					r = o(t.map(x => x));
				}
				return r.then(() => 'OK');
			}
			v1(0, [Promise.resolve(1), Promise.resolve(2)]).then(v => console.log("vite:" + v));
			"#,
			"vite_preload.js",
		)
		.expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	assert_eq!(sess.take_logs(), vec!["vite:OK"]);
}

#[test]
fn block_scoped_fn_decl_hoists_captures_and_escapes() {
	let script = r#"
		function testAll(outerParam) {
			const out = [];
			// 1. Call before declaration line in same lex-scoped block + capture inner/outer/global
			{
				let outerParam = 100;
				const beforeRef = helper;
				out.push(helper(5));
				out.push(beforeRef === helper ? "same" : "diff");
				function helper(n) {
					return outerParam + n + Math.max(1, 2);
				}
			}

			// 2. Escaping closure outlives lex-scoped block
			let escaped;
			{
				let outerParam = 42;
				function readShadow() { return outerParam; }
				escaped = readShadow;
			}
			out.push(escaped());

			// 3. Per-iteration closure in for-let loop
			const fns = [];
			for (let i = 0; i < 3; i++) {
				function getI() { return i * 10 + outerParam; }
				fns.push(getI);
			}
			out.push(fns.map(f => f()).join(","));

			// 4. try / catch / finally with lex-scoped FunctionDeclaration
			try {
				let outerParam = 7;
				out.push(inTry());
				function inTry() { return outerParam + 1; }
				throw new Error("boom");
			} catch (err) {
				out.push(inCatch());
				function inCatch() { return err.message + ":" + outerParam; }
			} finally {
				let outerParam = 9;
				out.push(inFin());
				function inFin() { return outerParam + 2; }
			}

			// 5. Non-block Annex B single-statement FunctionDeclaration inside lex-scoped block
			{
				let outerParam = 50;
				if (true) function singleStmt() { return outerParam + 5; }
				out.push(singleStmt());
			}

			return out.join("|");
		}
		console.log(testAll(3));
	"#;
	let res = run_js(script, "block_fndecl_cases.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(res.logs, vec!["107|same|42|3,13,23|8|boom:3|11|55"]);
}
