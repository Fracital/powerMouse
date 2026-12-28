use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "map_set_foreach_live.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn jotai_set_foreach_add_during_iteration() {
	let logs = run(r#"
		const log = [];
		const s = new Set();
		s.add(() => s.add(() => log.push("listener")));
		s.forEach(fn => fn());
		s.clear();
		console.log(log.join(","));
	"#);
	assert_eq!(logs, vec!["listener"]);
}

#[test]
fn foreach_delete_unvisited_entry() {
	let logs = run(r#"
		const log = [];
		const s = new Set(["a", "b", "c"]);
		s.forEach(v => {
			log.push(v);
			if (v === "a") s.delete("b");
		});
		console.log(log.join(","));

		const mlog = [];
		const m = new Map([["a", 1], ["b", 2], ["c", 3]]);
		m.forEach((v, k) => {
			mlog.push(k + ":" + v);
			if (k === "a") m.delete("b");
		});
		console.log(mlog.join(","));
	"#);
	assert_eq!(logs, vec!["a,c", "a:1,c:3"]);
}

#[test]
fn foreach_delete_current_and_earlier_entries() {
	let logs = run(r#"
		const log = [];
		const s = new Set(["a", "b", "c", "d"]);
		s.forEach(v => {
			log.push(v);
			if (v === "a") s.delete("a");
			if (v === "c") {
				s.delete("b");
				s.delete("c");
			}
		});
		console.log(log.join(","));

		const mlog = [];
		const m = new Map([["a", 1], ["b", 2], ["c", 3]]);
		m.forEach((v, k) => {
			mlog.push(k + ":" + v);
			if (k === "b") {
				m.delete("a");
				m.set("a", 10);
			}
		});
		console.log(mlog.join(","));
	"#);
	assert_eq!(logs, vec!["a,b,c,d", "a:1,b:2,c:3,a:10"]);
}

#[test]
fn foreach_clear_stops_immediately() {
	let logs = run(r#"
		const log = [];
		const s = new Set(["a", "b", "c"]);
		s.forEach(v => {
			log.push(v);
			if (v === "a") s.clear();
		});
		console.log(log.join(","));

		const mlog = [];
		const m = new Map([["a", 1], ["b", 2], ["c", 3]]);
		m.forEach((v, k) => {
			mlog.push(k + ":" + v);
			if (k === "a") {
				m.clear();
				m.set("z", 99);
			}
		});
		console.log(mlog.join(","));
	"#);
	assert_eq!(logs, vec!["a", "a:1,z:99"]);
}

#[test]
fn foreach_grow_past_initial_capacity_and_rehash() {
	let logs = run(r#"
		const s = new Set([0]);
		let sCount = 0;
		let sSum = 0;
		s.forEach(v => {
			sCount++;
			sSum += v;
			if (v === 0) {
				for (let i = 1; i <= 50; i++) s.add(i);
			}
		});
		console.log(sCount + "|" + sSum + "|" + s.size);

		const m = new Map([[0, 0]]);
		let mCount = 0;
		let mSum = 0;
		m.forEach((v, k) => {
			mCount++;
			mSum += v;
			if (k === 0) {
				for (let i = 1; i <= 50; i++) m.set(i, i * 2);
			}
			// Delete while hash table is active (size >= 16)
			if (k === 20) {
				m.delete(20);
				m.delete(21);
			}
		});
		// 0 + 2*(1..50) - 2*21 = 2550 - 42 = 2508; visited 50 entries (skipped 21, did not skip 22)
		console.log(mCount + "|" + mSum + "|" + m.size);
	"#);
	assert_eq!(logs, vec!["51|1275|51", "50|2508|49"]);
}

#[test]
fn foreach_nested_and_exception_cleanup() {
	let logs = run(r#"
		const s = new Set(["a", "b", "c"]);
		const pairs = [];
		s.forEach(x => {
			s.forEach(y => {
				pairs.push(x + y);
			});
		});
		console.log(pairs.join(","));

		const m = new Map([["a", 1], ["b", 2], ["c", 3]]);
		try {
			m.forEach((v, k) => {
				if (k === "b") throw new Error("boom");
			});
		} catch (e) {}
		const after = [];
		m.forEach((v, k) => {
			after.push(k + ":" + v);
			if (k === "a") m.delete("a");
		});
		console.log(after.join(","));
	"#);
	assert_eq!(logs, vec!["aa,ab,ac,ba,bb,bc,ca,cb,cc", "a:1,b:2,c:3"]);
}
