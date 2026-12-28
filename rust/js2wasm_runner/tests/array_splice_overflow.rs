use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "array_splice_overflow.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn array_splice_and_unshift_overflow_args() {
	let logs = run(r#"
		// 8-arg splice (Rive 2D matrix stack pattern: 6-element slice replacement)
		const mat = [1, 0, 0, 1, 0, 0, 2, 0, 0, 2, 10, 20];
		const removed8 = mat.splice(6, 6, 3, 4, 5, 6, 7, 8);
		console.log("s8_len:" + mat.length);
		console.log("s8_vals:" + mat.join(","));
		console.log("s8_rem:" + removed8.join(","));

		// 8-arg splice inserting at end (0 deleted)
		const stack = [1, 0, 0, 1, 0, 0];
		stack.splice(stack.length, 0, 10, 20, 30, 40, 50, 60);
		console.log("s8_push_len:" + stack.length);
		console.log("s8_push_vals:" + stack.join(","));

		// 10-arg splice (2 control args + 8 inserted elements)
		const a10 = [100, 200, 300, 400];
		const removed10 = a10.splice(1, 2, 1, 2, 3, 4, 5, 6, 7, 8);
		console.log("s10_len:" + a10.length);
		console.log("s10_vals:" + a10.join(","));
		console.log("s10_rem:" + removed10.join(","));

		// 8-arg unshift
		const u8 = [8, 9];
		const newLen = u8.unshift(0, 1, 2, 3, 4, 5, 6, 7);
		console.log("u8_ret:" + newLen);
		console.log("u8_len:" + u8.length);
		console.log("u8_vals:" + u8.join(","));
	"#);
	assert_eq!(
		logs,
		vec![
			"s8_len:12",
			"s8_vals:1,0,0,1,0,0,3,4,5,6,7,8",
			"s8_rem:2,0,0,2,10,20",
			"s8_push_len:12",
			"s8_push_vals:1,0,0,1,0,0,10,20,30,40,50,60",
			"s10_len:10",
			"s10_vals:100,1,2,3,4,5,6,7,8,400",
			"s10_rem:200,300",
			"u8_ret:10",
			"u8_len:10",
			"u8_vals:0,1,2,3,4,5,6,7,8,9",
		]
	);
}
