use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "for_of_destructuring.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn for_of_array_assignment_target_embind_value_object() {
	let logs = run(r#"
		if (typeof Array.prototype.entries !== "function") {
			Array.prototype.entries = function () {
				const self = this;
				let i = 0;
				return {
					next() {
						const len = self.length >>> 0;
						if (i < len) return { value: [i, self[i++]], done: false };
						return { value: undefined, done: true };
					},
					[Symbol.iterator]() {
						return this;
					},
				};
			};
		}

		// Reproduces Emscripten _embind_finalize_value_object:
		// var a = {}, o, s; for ([o, s] of i.entries()) { let t = e[o], ...; a[s.Ab] = { ... }; }
		var fields = [
			{ Ab: "x", readVal: 10 },
			{ Ab: "y", readVal: 20 },
		];
		var types = [
			{ optional: false, scale: 1 },
			{ optional: true, scale: 2 },
		];
		var a = {}, o, s;
		for ([o, s] of fields.entries()) {
			let t = types[o];
			let rv = s.readVal;
			a[s.Ab] = {
				read: () => rv * t.scale,
				optional: t.optional,
			};
		}
		console.log("keys:" + Object.keys(a).join(","));
		console.log("x:" + a.x.read() + ":" + a.x.optional);
		console.log("y:" + a.y.read() + ":" + a.y.optional);

		// Simulate embind value_object toWireType field validation
		var input = { x: 1 };
		var missing = "none";
		for (var k in a) {
			if (!(k in input || a[k].optional)) {
				missing = k;
			}
		}
		console.log("missing:" + missing);
	"#);
	assert_eq!(
		logs,
		vec!["keys:x,y", "x:10:false", "y:40:true", "missing:none"]
	);
}

#[test]
fn for_of_and_for_in_other_assignment_targets() {
	let logs = run(r#"
		var x, y;
		var pairs = [];
		for ({ a: x, b: y = 99 } of [{ a: 1, b: 2 }, { a: 3 }]) {
			pairs.push(x + ":" + y);
		}
		console.log("obj:" + pairs.join(","));

		var holder = {};
		var out = [];
		for (holder.val of [10, 20]) {
			out.push(holder.val);
		}
		console.log("member:" + out.join(","));

		var keys = [];
		var slot = [null];
		for (slot[0] in { foo: 1, bar: 2 }) {
			keys.push(slot[0]);
		}
		console.log("forin:" + keys.join(","));
	"#);
	assert_eq!(
		logs,
		vec!["obj:1:2,3:99", "member:10,20", "forin:foo,bar"]
	);
}

#[test]
fn async_for_of_array_assignment_target() {
	let logs = run(r#"
		var results = [];
		async function f() {
			var k, v;
			for ([k, v] of [["a", 1], ["b", 2]]) {
				var x = await Promise.resolve(v * 10);
				results.push(k + "=" + x);
			}
			console.log("async:" + results.join(","));
		}
		f();
	"#);
	assert_eq!(logs, vec!["async:a=10,b=20"]);
}
