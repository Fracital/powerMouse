use js2wasm_runner::Js2wasmSession;

#[test]
fn proxy_wrapped_array_methods_do_not_oob() {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	sess
		.eval(
			r#"
			function reactive(target) {
				if (target && typeof target === 'object') {
					return new Proxy(target, {
						get(t, k, r) {
							const v = Reflect.get(t, k, r);
							return v && typeof v === 'object' ? reactive(v) : v;
						},
					});
				}
				return target;
			}

			// Exact Vue 3 VPNavBarMenuGroup recursive Proxy(Array).some(r) pattern
			const nav = reactive({
				items: [
					{ link: '/guide/' },
					{
						items: [
							{ link: '/config/' },
							{ link: '/plugins/' },
						],
					},
				],
			});
			const match = (e) => ('link' in e ? e.link === '/plugins/' : e.items.some(match));
			const miss = (e) => ('link' in e ? e.link === '/nope/' : e.items.some(miss));

			const p = reactive([10, 20, 30, 40]);
			const p2 = new Proxy(p, {});
			const out = [
				nav.items.some(match),
				nav.items.some(miss),
				p.some((x) => x === 30),
				p.some((x) => x === 99),
				p2.every((x) => x > 0),
				p.map((x) => x + 1).join(','),
				p.filter((x) => x >= 20).join(','),
				p.find((x) => x > 15),
				p.findIndex((x) => x > 15),
				p.findLast((x) => x < 35),
				p.findLastIndex((x) => x < 35),
				p.reduce((a, b) => a + b, 0),
				p.reduceRight((a, b) => a - b, 100),
				p.includes(20),
				p.indexOf(30),
				p.lastIndexOf(40),
				p.at(-1),
			];

			const mut = reactive([3, 1, 2]);
			mut.sort((a, b) => a - b);
			const popped = mut.pop();
			const shifted = mut.shift();
			mut.unshift(9);
			mut.splice(1, 0, 7);
			mut.reverse();
			out.push(popped, shifted, mut.join(','));

			// Non-array receivers via Array.prototype.*.call must never OOB
			const nonArr = [
				Array.prototype.some.call({ a: 1 }, () => true),
				Array.prototype.every.call({ a: 1 }, () => false),
				Array.prototype.findIndex.call('abc', () => true),
				Array.prototype.includes.call(undefined, 1),
				Array.prototype.indexOf.call(null, 1),
				Array.prototype.pop.call({ a: 1 }),
			];
			globalThis.run = function () {
				return JSON.stringify({ out, nonArr });
			};
			"#,
			"proxy_array_methods.js",
		)
		.expect("eval must not trap OOB");
	let res = sess.call_global("run", "[]").expect("run must succeed");
	assert_eq!(
		res,
		r#""{\"out\":[true,false,true,false,true,\"11,21,31,41\",\"20,30,40\",20,1,30,2,100,0,true,2,3,40,3,1,\"2,7,9\"],\"nonArr\":[false,true,-1,false,-1,null]}""#
	);
}
