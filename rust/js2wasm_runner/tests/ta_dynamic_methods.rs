use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "ta_dynamic_methods.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn ta_dynamic_set_spread_and_offset() {
	let logs = run(r#"
		var buf = new ArrayBuffer(12);
		var view = new Uint8Array(buf, 2, 8);
		var src = new Uint8Array([0x52, 0x49, 0x56, 0x45]); // "RIVE"
		var m = "set";
		var args1 = [src];
		var ret1 = view[m](...args1);
		console.log("ret1:" + (ret1 === undefined));
		console.log("view1:" + view[0] + "," + view[1] + "," + view[2] + "," + view[3] + "," + view[4]);

		var tail = new Uint8Array([0x07, 0x00, 0xd2, 0xe7]);
		var args2 = [tail, 4];
		view[m](...args2);
		console.log("view2:" + view[4] + "," + view[5] + "," + view[6] + "," + view[7]);

		// Verify underlying ArrayBuffer bytes match after dynamic view["set"](src)
		var whole = new Uint8Array(view.buffer);
		console.log("buf:" + whole[0] + "," + whole[1] + "," + whole[2] + "," + whole[3] + "," + whole[4] + "," + whole[5] + "," + whole[6] + "," + whole[7] + "," + whole[8] + "," + whole[9] + "," + whole[10] + "," + whole[11]);

		// Also verify fresh new Uint8Array(buf).buffer parity
		var buf2 = new ArrayBuffer(4);
		var v2 = new Uint8Array(buf2);
		v2["set"](src);
		var check = new Uint8Array(new Uint8Array(buf2).buffer);
		console.log("parity:" + (v2.buffer === buf2) + ":" + check[0] + "," + check[1] + "," + check[2] + "," + check[3]);
	"#);
	assert_eq!(
		logs,
		vec![
			"ret1:true",
			"view1:82,73,86,69,0",
			"view2:7,0,210,231",
			"buf:0,0,82,73,86,69,7,0,210,231,0,0",
			"parity:true:82,73,86,69",
		]
	);
}

#[test]
fn ta_dynamic_slice_and_subarray() {
	let logs = run(r#"
		var base = new Uint8Array([10, 20, 30, 40, 50, 60]);
		var sliceKey = "slice";
		var subKey = "subarray";

		var sl = base[sliceKey](1, 4);
		console.log("slice:" + sl.length + ":" + sl[0] + "," + sl[1] + "," + sl[2]);
		// slice copies into a new buffer
		sl[0] = 99;
		console.log("slice_isolated:" + base[1] + "," + sl[0]);

		var sub = base[subKey](2, 5);
		console.log("subarray:" + sub.length + ":" + sub[0] + "," + sub[1] + "," + sub[2]);
		// subarray shares the underlying buffer
		sub[1] = 88;
		console.log("subarray_shared:" + (sub.buffer === base.buffer) + ":" + base[3] + "," + sub[1]);

		// Prototype methods exist and work via .call
		var proto = Object.getPrototypeOf(base);
		console.log("proto_types:" + (typeof proto.set) + "," + (typeof proto.slice) + "," + (typeof proto.subarray));
		var dst = new Uint8Array(3);
		proto.set.call(dst, new Uint8Array([1, 2, 3]), 0);
		console.log("proto_set:" + dst[0] + "," + dst[1] + "," + dst[2]);
	"#);
	assert_eq!(
		logs,
		vec![
			"slice:3:20,30,40",
			"slice_isolated:20,99",
			"subarray:3:30,40,50",
			"subarray_shared:true:88,88",
			"proto_types:function,function,function",
			"proto_set:1,2,3",
		]
	);
}
