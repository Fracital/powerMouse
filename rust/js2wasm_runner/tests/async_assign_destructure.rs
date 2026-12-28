//! Verify destructuring assignment with await on the RHS inside an async function
//! (e.g. SvelteKit `({params: i = {}, route: a = {id: null}} = await Z(l, !1) || {})`
//! on search.brave.com).

use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "async_assign_destructure.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn async_destructuring_assignment_target() {
	let logs = run(r#"
		async function test() {
			var params, route, x, y, rest;
			({ params = { ok: 1 }, route = { id: null } } = await Promise.resolve(null) || {});
			console.log("dflt:" + params.ok + ":" + (route.id === null));
			({ params, route, ...rest } = await Promise.resolve({ params: { a: 2 }, route: { id: "/x" }, extra: 9 }));
			console.log("obj:" + params.a + ":" + route.id + ":" + rest.extra);
			[x, y] = await Promise.resolve([10, 20]);
			console.log("arr:" + x + ":" + y);
		}
		test();
	"#);
	assert_eq!(
		logs,
		vec![
			"dflt:1:true",
			"obj:2:/x:9",
			"arr:10:20",
		]
	);
}
