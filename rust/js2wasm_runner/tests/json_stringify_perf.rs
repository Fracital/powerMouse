use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "json_stringify_perf.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn json_stringify_200_calls_vercel_scale_linear_memory() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let setup = r#"
		globalThis.__cfg = {};
		for (let k = 0; k < 22; k++) {
			const paths = [];
			const count = k === 0 ? 286 : 10;
			for (let i = 0; i < count; i++) {
				paths.push("/app-" + k + "/route/segment-" + i + "/subpath");
			}
			globalThis.__cfg["app_" + k] = {
				id: "app_" + k,
				hasFlaggedPaths: true,
				fallback: "https://app-" + k + ".vercel.com",
				paths: paths
			};
		}
		globalThis.__expected = JSON.stringify(globalThis.__cfg);
	"#;
	let rc = sess.eval(setup, "setup.js").expect("setup eval");
	assert_eq!(rc, 0, "setup error: {:?}", sess.take_error());

	let heap_before = sess.heap_used_bytes();
	let bench = r#"
		let ok = true;
		let totalLen = 0;
		for (let n = 0; n < 200; n++) {
			const s = JSON.stringify(globalThis.__cfg);
			totalLen += s.length;
			if (s !== globalThis.__expected) {
				ok = false;
				break;
			}
		}
		console.log("ok:" + ok + ":len:" + globalThis.__expected.length + ":total:" + totalLen);
	"#;
	let rc = sess.eval(bench, "bench.js").expect("bench eval");
	assert_eq!(rc, 0, "bench error: {:?}", sess.take_error());

	let heap_after = sess.heap_used_bytes();
	let heap_delta = heap_after.saturating_sub(heap_before);
	let logs = sess.take_logs();
	assert_eq!(logs.len(), 1, "logs: {:?}", logs);
	assert!(
		logs[0].starts_with("ok:true:len:"),
		"unexpected output: {}",
		logs[0]
	);
	assert!(
		heap_delta < 64 * 1024 * 1024,
		"heap_delta {} bytes ({:.2} MB) exceeded 64 MB budget (before={}, after={})",
		heap_delta,
		heap_delta as f64 / (1024.0 * 1024.0),
		heap_before,
		heap_after
	);
}

#[test]
fn json_stringify_semantics_and_edge_cases() {
	let logs = run(r#"
		console.log("null:" + JSON.stringify(null));
		console.log("undef:" + (JSON.stringify(undefined) === undefined));
		console.log("fn:" + (JSON.stringify(function() {}) === undefined));
		console.log("bools:" + JSON.stringify([true, false]));
		console.log("nums:" + JSON.stringify([0, -42, 3.5, NaN, Infinity, -Infinity]));

		const sparse = [1, , undefined, function() {}, 5];
		console.log("sparse:" + JSON.stringify(sparse));

		const nested = { a: 1, b: undefined, c: function() {}, d: { e: [1, 2], f: {} }, g: null };
		console.log("nested:" + JSON.stringify(nested));
		console.log("all_omitted:" + JSON.stringify({ x: undefined, y: function() {} }));

		const esc = 'a"b\\c\bd\fe\nf\rg\th\u0000i\u001fj';
		console.log("esc:" + JSON.stringify(esc));

		const withToJson = {
			v: 7,
			toJSON(key) {
				return { k: key, doubled: this.v * 2, inner: JSON.stringify([1, 2]) };
			}
		};
		console.log("toJSON:" + JSON.stringify({ item: withToJson }));
		console.log("toJSON_undef:" + JSON.stringify({ a: 1, b: { toJSON() { return undefined; } } }));

		console.log("space_num:" + JSON.stringify({ a: [1, 2], b: {}, c: [] }, null, 2));
		console.log("space_str:" + JSON.stringify({ a: 1, b: undefined, c: 2 }, null, "--"));
		console.log("space_empty_omitted:" + JSON.stringify({ a: undefined }, null, 2));

		console.log("rep_fn:" + JSON.stringify({ a: 1, b: 2, c: 3 }, function(k, v) {
			if (k === "b") return undefined;
			return typeof v === "number" ? v * 10 : v;
		}));
		console.log("rep_arr:" + JSON.stringify({ a: 1, b: 2, c: 3 }, ["c", "a"]));

		let circErr = "";
		try {
			const c = {};
			c.self = c;
			JSON.stringify(c);
		} catch (e) {
			circErr = e.name + ":" + e.message;
		}
		console.log("circ:" + circErr);
		console.log("ta:" + JSON.stringify(new Uint8Array([10, 20])));
	"#);

	assert_eq!(
		logs,
		vec![
			"null:null",
			"undef:true",
			"fn:true",
			"bools:[true,false]",
			"nums:[0,-42,3.5,null,null,null]",
			"sparse:[1,null,null,null,5]",
			"nested:{\"a\":1,\"d\":{\"e\":[1,2],\"f\":{}},\"g\":null}",
			"all_omitted:{}",
			"esc:\"a\\\"b\\\\c\\bd\\fe\\nf\\rg\\th\\u0000i\\u001fj\"",
			"toJSON:{\"item\":{\"k\":\"item\",\"doubled\":14,\"inner\":\"[1,2]\"}}",
			"toJSON_undef:{\"a\":1}",
			"space_num:{\n  \"a\": [\n    1,\n    2\n  ],\n  \"b\": {},\n  \"c\": []\n}",
			"space_str:{\n--\"a\": 1,\n--\"c\": 2\n}",
			"space_empty_omitted:{}",
			"rep_fn:{\"a\":10,\"c\":30}",
			"rep_arr:{\"c\":3,\"a\":1}",
			"circ:TypeError:Converting circular structure to JSON",
			"ta:{\"0\":10,\"1\":20}",
		]
	);
}
