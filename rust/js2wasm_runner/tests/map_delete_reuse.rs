//! Verify repeated Map.delete + Map.get on a large Map reuses the hash table
//! buffer in place instead of leaking 512 KiB per delete (rottentomatoes.com
//! nodesById OOM-cap regression).

use js2wasm_runner::Js2wasmSession;

#[test]
fn large_map_delete_reuses_hashtable_no_oom() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess
		.eval(
			r#"
			var m = new Map();
			for (var i = 0; i < 20000; i++) m.set(i, i + 1);
			var hits = 0;
			for (var j = 0; j < 2000; j++) {
				m.delete(j);
				if (m.get(19999) === 20000) hits++;
			}
			console.log("size:" + m.size + ":hits:" + hits);
			console.log("gone:" + m.has(0) + ":kept:" + m.get(2000));
			"#,
			"map_delete_reuse.js",
		)
		.expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	assert_eq!(
		sess.take_logs(),
		vec!["size:18000:hits:2000", "gone:false:kept:2001"]
	);
}
