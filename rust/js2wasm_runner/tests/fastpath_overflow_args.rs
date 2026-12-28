use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "fastpath_overflow_args.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn fastpath_methods_preserve_overflow_args_on_plain_objects() {
	let logs = run(r#"
		// 9-arg obj.add(...) (GSAP Timeline.prototype.add pattern)
		const gsapLike = {
			tag: "tl",
			add(a0, a1, a2, a3, a4, a5, a6, a7, a8) {
				return this.tag + ":" + arguments.length + ":" + [a0, a1, a2, a3, a4, a5, a6, a7, a8].join(",");
			},
			forEach(a0, a1, a2, a3, a4, a5, a6, a7) {
				return arguments.length + ":" + [a0, a1, a2, a3, a4, a5, a6, a7].join(",");
			},
			slice(a0, a1, a2, a3, a4, a5, a6, a7) {
				return arguments.length + ":" + [a0, a1, a2, a3, a4, a5, a6, a7].join(",");
			},
			set(a0, a1, a2, a3, a4, a5, a6, a7) {
				return arguments.length + ":" + [a0, a1, a2, a3, a4, a5, a6, a7].join(",");
			},
			get(a0, a1, a2, a3, a4, a5, a6, a7) {
				return arguments.length + ":" + [a0, a1, a2, a3, a4, a5, a6, a7].join(",");
			},
			push(a0, a1, a2, a3, a4, a5, a6, a7) {
				return arguments.length + ":" + [a0, a1, a2, a3, a4, a5, a6, a7].join(",");
			},
			concat(a0, a1, a2, a3, a4, a5, a6, a7) {
				return arguments.length + ":" + [a0, a1, a2, a3, a4, a5, a6, a7].join(",");
			},
			setAttribute(a0, a1, a2, a3, a4, a5, a6, a7) {
				return arguments.length + ":" + [a0, a1, a2, a3, a4, a5, a6, a7].join(",");
			}
		};

		console.log("add:" + gsapLike.add(0, 1, 2, 3, 4, 5, 6, 7, 8));
		console.log("forEach:" + gsapLike.forEach("a", "b", "c", "d", "e", "f", "g", "h"));
		console.log("slice:" + gsapLike.slice(10, 11, 12, 13, 14, 15, 16, 17));
		console.log("set:" + gsapLike.set(20, 21, 22, 23, 24, 25, 26, 27));
		console.log("get:" + gsapLike.get(30, 31, 32, 33, 34, 35, 36, 37));
		console.log("push:" + gsapLike.push(40, 41, 42, 43, 44, 45, 46, 47));
		console.log("concat:" + gsapLike.concat(50, 51, 52, 53, 54, 55, 56, 57));
		console.log("setAttribute:" + gsapLike.setAttribute(60, 61, 62, 63, 64, 65, 66, 67));

		// Builtin Set.prototype.add still works
		const s = new Set();
		s.add(1);
		s.add(2);
		console.log("set_size:" + s.size + ",has1:" + s.has(1) + ",has2:" + s.has(2));
	"#);
	assert_eq!(
		logs,
		vec![
			"add:tl:9:0,1,2,3,4,5,6,7,8",
			"forEach:8:a,b,c,d,e,f,g,h",
			"slice:8:10,11,12,13,14,15,16,17",
			"set:8:20,21,22,23,24,25,26,27",
			"get:8:30,31,32,33,34,35,36,37",
			"push:8:40,41,42,43,44,45,46,47",
			"concat:8:50,51,52,53,54,55,56,57",
			"setAttribute:8:60,61,62,63,64,65,66,67",
			"set_size:2,has1:true,has2:true",
		]
	);
}
