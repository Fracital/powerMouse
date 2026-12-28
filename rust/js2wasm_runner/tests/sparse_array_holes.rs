use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "sparse_array_holes.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn sparse_array_elisions_and_membership() {
	let logs = run(r#"
		const a = [1, , 3];
		console.log("len:" + a.length);
		console.log("in0:" + (0 in a));
		console.log("in1:" + (1 in a));
		console.log("in2:" + (2 in a));
		console.log("get1_eq_undef:" + (a[1] === undefined));
		console.log("get1_str_eq_undef:" + (a["1"] === undefined));
		console.log("has0:" + a.hasOwnProperty(0));
		console.log("has1:" + a.hasOwnProperty(1));
		console.log("has1_call:" + Object.prototype.hasOwnProperty.call(a, "1"));
		console.log("keys:" + Object.keys(a).join(","));
		const seen = [];
		for (const k in a) {
			seen.push(k);
		}
		console.log("forin:" + seen.join(","));

		// Explicit undefined is NOT a hole.
		const b = [1, undefined, 3];
		console.log("b_in1:" + (1 in b));
		console.log("b_has1:" + b.hasOwnProperty(1));
		console.log("b_keys:" + Object.keys(b).join(","));
	"#);
	assert_eq!(
		logs,
		vec![
			"len:3",
			"in0:true",
			"in1:false",
			"in2:true",
			"get1_eq_undef:true",
			"get1_str_eq_undef:true",
			"has0:true",
			"has1:false",
			"has1_call:false",
			"keys:0,2",
			"forin:0,2",
			"b_in1:true",
			"b_has1:true",
			"b_keys:0,1,2",
		]
	);
}

#[test]
fn webpack_array_chunk_merge_preserves_existing_modules() {
	let logs = run(r#"
		const e = {};
		e[25] = () => 42;
		// index 0: () => 1, indices 1..25: 25 holes, index 26: () => 99 (length 27)
		const chunk = [
			() => 1,
			,,,,,,,,,,,,,,,,,,,,,,,,,
			() => 99,
		];
		for (const k in chunk) {
			if (Object.prototype.hasOwnProperty.call(chunk, k)) {
				e[k] = chunk[k];
			}
		}
		console.log("len:" + chunk.length);
		console.log("in25:" + (25 in chunk));
		console.log("e0:" + e[0]());
		console.log("e25:" + e[25]());
		console.log("e26:" + e[26]());
	"#);
	assert_eq!(
		logs,
		vec![
			"len:27",
			"in25:false",
			"e0:1",
			"e25:42",
			"e26:99",
		]
	);
}

#[test]
fn array_ctor_concat_delete_length_and_hofs() {
	let logs = run(r#"
		// Array(5).concat([1]) preserves holes at 0..4 and puts 1 at 5
		const c = Array(5).concat([1]);
		console.log("c_len:" + c.length);
		console.log("c_in0:" + (0 in c));
		console.log("c_in4:" + (4 in c));
		console.log("c_in5:" + (5 in c));
		console.log("c_get0:" + (c[0] === undefined));
		console.log("c_get5:" + c[5]);
		console.log("c_keys:" + Object.keys(c).join(","));

		// new Array(3)
		const na = new Array(3);
		console.log("na_keys:" + Object.keys(na).join(","));
		console.log("na_in0:" + (0 in na));

		// delete arr[i] and arr.length = bigger
		const d = [10, 20, 30];
		delete d[1];
		d.length = 5;
		console.log("d_keys:" + Object.keys(d).join(","));
		console.log("d_in1:" + (1 in d));
		console.log("d_in3:" + (3 in d));
		console.log("d_get1:" + (d[1] === undefined));
		console.log("d_pop:" + (d.pop() === undefined));

		// shift on leading hole
		const sh = [, 7];
		console.log("sh_shift:" + (sh.shift() === undefined));
		console.log("sh_0:" + sh[0]);

		// HOFs skip holes
		const s = [1, , 3];
		const fe = [];
		s.forEach((v, i) => fe.push(i + ":" + v));
		console.log("fe:" + fe.join(","));

		const mp = s.map((v) => v * 10);
		console.log("mp_keys:" + Object.keys(mp).join(","));
		console.log("mp_in1:" + (1 in mp));
		console.log("mp_0_2:" + mp[0] + "," + mp[2]);

		const fl = s.filter(() => true);
		console.log("fl:" + fl.join(","));

		console.log("every:" + s.every((v) => typeof v === "number"));
		console.log("some_undef:" + s.some((v) => v === undefined));
		console.log("red:" + [, 2, , 4].reduce((a, b) => a + b));
		console.log("redr:" + [2, , 4, ,].reduceRight((a, b) => a - b));
	"#);
	assert_eq!(
		logs,
		vec![
			"c_len:6",
			"c_in0:false",
			"c_in4:false",
			"c_in5:true",
			"c_get0:true",
			"c_get5:1",
			"c_keys:5",
			"na_keys:",
			"na_in0:false",
			"d_keys:0,2",
			"d_in1:false",
			"d_in3:false",
			"d_get1:true",
			"d_pop:true",
			"sh_shift:true",
			"sh_0:7",
			"fe:0:1,2:3",
			"mp_keys:0,2",
			"mp_in1:false",
			"mp_0_2:10,30",
			"fl:1,3",
			"every:true",
			"some_undef:false",
			"red:6",
			"redr:2",
		]
	);
}
