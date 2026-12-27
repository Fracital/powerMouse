use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "coro_block_scope.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn bbc_next_try_block_shadow() {
	let logs = run(r#"
		let n = "initial";
		async function ed() { try { let n = "inner"; } catch {} n = "updated"; await 0; }
		ed();
		console.log(n);
	"#);
	assert_eq!(logs, vec!["updated"]);
}

#[test]
fn archive_if_block_shadow_param() {
	let logs = run(r#"
		async function renderPath(e) {
			if (e) { let e = !1; if (e) console.log("bad"); }
			await 0;
			return e;
		}
		renderPath(7).then(v => console.log("p:" + v));
		let x = 1;
		async function f() { if (true) { let x = 2; } x = 5; await 0; }
		f(); console.log("x:" + x);
	"#);
	assert_eq!(logs, vec!["x:5", "p:7"]);
}

#[test]
fn sibling_blocks_across_await() {
	let logs = run(r#"
		async function f() {
			let out = [];
			{ const a = 1; await 0; out.push(a); }
			{ const a = 2; await 0; out.push(a); }
			if (out.length) { let a = 3; await 0; out.push(a); } else { let a = 4; }
			return out.join(",");
		}
		f().then(v => console.log(v));
		function* g() { { let q = 1; yield q; } { let q = 2; yield q; } }
		console.log([...g()].join(","));
	"#);
	assert_eq!(logs, vec!["1,2", "1,2,3"]);
}

#[test]
fn catch_and_finally_blocks() {
	let logs = run(r#"
		let v = "outer", w = "outer";
		async function f() {
			try { throw 1; } catch (e) { let v = "c"; await 0; v += e; } finally { let w = "f"; await 0; }
			v = "v2"; w = "w2";
		}
		f().then(() => console.log(v + w));
		let z = "z0";
		async function g() { try { throw 1; } catch (e) { let z = 1; } finally { let z = 2; } z = "z1"; await 0; }
		g(); console.log(z);
	"#);
	assert_eq!(logs, vec!["z1", "v2w2"]);
}

#[test]
fn var_still_function_scoped() {
	let logs = run(r#"
		async function f() {
			{ var a = 1; }
			try { var b = 2; } catch {}
			if (true) { var c = 3; }
			await 0;
			return a + b + c;
		}
		f().then(v => console.log("sum:" + v));
		let y = "o";
		async function h() { { var y = "inner"; } return y; }
		h().then(v => console.log(v + y));
	"#);
	assert_eq!(logs, vec!["innero", "sum:6"]);
}

#[test]
fn switch_and_closure_in_block() {
	let logs = run(r#"
		let k = "k0";
		async function f(s) {
			switch (s) { case 1: let k = "in"; await 0; break; }
			const fns = [];
			{ let k = "cl"; fns.push(() => k); await 0; }
			k = "k1";
			return fns[0]();
		}
		f(1).then(v => console.log(v + k));
	"#);
	assert_eq!(logs, vec!["clk1"]);
}

#[test]
fn sync_if_condition_reads_outer() {
	let logs = run(r#"
		async function f(x) {
			let out = [];
			if (x) { let x = 'inner'; out.push(x); }
			out.push(x);
			await 0;
			return out.join(",");
		}
		f('outer').then(v => console.log(v));
	"#);
	assert_eq!(logs, vec!["inner,outer"]);
}

#[test]
fn sync_else_reads_outer() {
	let logs = run(r#"
		async function f(cond) {
			let a = 'outer';
			let out = [];
			if (cond) { let a = 1; out.push(a); } else { out.push(a); }
			out.push(a);
			await 0;
			return out.join(",");
		}
		f(false).then(v => console.log(v));
		f(true).then(v => console.log(v));
	"#);
	assert_eq!(logs, vec!["outer,outer", "1,outer"]);
}

#[test]
fn sync_try_catch_reads_outer() {
	let logs = run(r#"
		async function f() {
			let x = 'outer';
			let out = [];
			try { let x = 1; out.push(x); throw 0; } catch { out.push(x); }
			out.push(x);
			await 0;
			return out.join(",");
		}
		f().then(v => console.log(v));
	"#);
	assert_eq!(logs, vec!["1,outer,outer"]);
}

#[test]
fn sync_sibling_blocks_then_outer() {
	let logs = run(r#"
		async function f() {
			let x = 'outer';
			let out = [];
			{ let x = 1; out.push(x); } { let x = 2; out.push(x); }
			out.push(x);
			await 0;
			return out.join(",");
		}
		f().then(v => console.log(v));
	"#);
	assert_eq!(logs, vec!["1,2,outer"]);
}

#[test]
fn async_try_block_const_fn_call() {
	let logs = run(r#"
		async function handleRemoteNavigate(input) {
			try {
				const decodeHtmlResponse = async (res) => {
					await 0;
					return "decoded:" + res;
				};
				const out = await decodeHtmlResponse(input);
				console.log(out);
			} catch (err) {
				console.log("unexpected:" + err);
			}
		}
		handleRemoteNavigate("ok");
	"#);
	assert_eq!(logs, vec!["decoded:ok"]);
}

#[test]
fn async_sync_catch_lex_fn_call() {
	let logs = run(r#"
		async function handleRemoteNavigate() {
			try {
				await 0;
				throw new Error("boom");
			} catch (err) {
				const formatError = (value) => "fmt:" + (value && value.message ? value.message : String(value));
				console.log(formatError(err));
			}
		}
		handleRemoteNavigate();
	"#);
	assert_eq!(logs, vec!["fmt:boom"]);
}

#[test]
fn async_catch_param_does_not_shadow_outer() {
	let logs = run(r#"
		let e = "outer";
		async function f() {
			try {
				await 0;
				throw "inner";
			} catch (e) {
				await 0;
				console.log("caught:" + e);
			}
			e = "after";
		}
		f().then(() => console.log("outer:" + e));
	"#);
	assert_eq!(logs, vec!["caught:inner", "outer:after"]);
}

#[test]
fn async_block_class_does_not_shadow_outer() {
	let logs = run(r#"
		class Foo {
			label() { return "outer"; }
		}
		async function f() {
			{
				class Foo {
					label() { return "inner"; }
				}
				await 0;
				console.log(new Foo().label());
			}
			console.log(new Foo().label());
		}
		f();
	"#);
	assert_eq!(logs, vec!["inner", "outer"]);
}

#[test]
fn async_block_shadowed_builtins() {
	let logs = run(r#"
		async function f() {
			{
				const Error = function CustomError(msg) { this.custom = "E:" + msg; };
				const Object = { keys: (v) => ["shadow:" + v.a] };
				await 0;
				const err = new Error("x");
				console.log(err.custom);
				console.log(Object.keys({ a: 42 }).join(","));
			}
			console.log(new Error("real").message);
			console.log(Object.keys({ k: 1 }).join(","));
		}
		f();
	"#);
	assert_eq!(logs, vec!["E:x", "shadow:42", "real", "k"]);
}
