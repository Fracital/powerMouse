use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "instanceof_primitives.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn string_primitives_are_not_instances() {
	let logs = run(r#"
		console.log("hi_obj:" + ("hi" instanceof Object));
		console.log("hi_str:" + ("hi" instanceof String));
		console.log("empty_obj:" + ("" instanceof Object));
		console.log("empty_str:" + ("" instanceof String));
	"#);
	assert_eq!(
		logs,
		vec![
			"hi_obj:false",
			"hi_str:false",
			"empty_obj:false",
			"empty_str:false",
		]
	);
}

#[test]
fn non_string_primitives_are_not_instances() {
	let logs = run(r#"
		console.log("num_obj:" + (42 instanceof Object));
		console.log("num_num:" + (42 instanceof Number));
		console.log("nan_num:" + (NaN instanceof Number));
		console.log("bool_bool:" + (true instanceof Boolean));
		console.log("bool_obj:" + (false instanceof Object));
		console.log("sym_obj:" + (Symbol() instanceof Object));
		console.log("sym_sym:" + (Symbol("x") instanceof Symbol));
		console.log("null_obj:" + (null instanceof Object));
		console.log("undef_obj:" + (undefined instanceof Object));
		console.log("bigint_obj:" + (1n instanceof Object));
		console.log("bigint_bi:" + (1n instanceof BigInt));
	"#);
	assert_eq!(
		logs,
		vec![
			"num_obj:false",
			"num_num:false",
			"nan_num:false",
			"bool_bool:false",
			"bool_obj:false",
			"sym_obj:false",
			"sym_sym:false",
			"null_obj:false",
			"undef_obj:false",
			"bigint_obj:false",
			"bigint_bi:false",
		]
	);
}

#[test]
fn boxed_primitives_and_objects_remain_instances() {
	let logs = run(r#"
		console.log("boxed_str_str:" + (new String("hi") instanceof String));
		console.log("boxed_str_obj:" + (new String("hi") instanceof Object));
		console.log("boxed_num_num:" + (new Number(1) instanceof Number));
		console.log("boxed_num_obj:" + (new Number(1) instanceof Object));
		console.log("boxed_bool_bool:" + (new Boolean(false) instanceof Boolean));
		console.log("boxed_bool_obj:" + (new Boolean(false) instanceof Object));
		console.log("plain_obj:" + (({}) instanceof Object));
		console.log("arr_arr:" + ([] instanceof Array));
		console.log("arr_obj:" + ([] instanceof Object));
		console.log("fn_fn:" + ((() => {}) instanceof Function));
		console.log("fn_obj:" + ((() => {}) instanceof Object));
	"#);
	assert_eq!(
		logs,
		vec![
			"boxed_str_str:true",
			"boxed_str_obj:true",
			"boxed_num_num:true",
			"boxed_num_obj:true",
			"boxed_bool_bool:true",
			"boxed_bool_obj:true",
			"plain_obj:true",
			"arr_arr:true",
			"arr_obj:true",
			"fn_fn:true",
			"fn_obj:true",
		]
	);
}

#[test]
fn vimeo_localized_value_repro() {
	let logs = run(r#"
		let e8 = (e, t) => {
			if (!e) return null;
			if (e instanceof Array) return e.map(e => e8(e, t));
			if (e instanceof Object) {
				if ("@builder.io/core:LocalizedValue" === e["@type"]) {
					let n = e[t] ?? e.Default ?? null;
					return n instanceof Object ? e8(n, t) : n;
				}
				let n = {};
				for (let a in e) n[a] = e8(e[a], t);
				return n;
			}
			return e || null;
		};
		let input = {
			sectionTitle: {
				"@type": "@builder.io/core:LocalizedValue",
				Default: "Hosting and player",
			},
			items: [
				{
					"@type": "@builder.io/core:LocalizedValue",
					Default: "Enterprise",
				},
			],
		};
		let out = e8(input, "en-US");
		console.log("typeof:" + typeof out.sectionTitle);
		console.log("title:" + out.sectionTitle);
		console.log("item0:" + out.items[0]);
	"#);
	assert_eq!(
		logs,
		vec![
			"typeof:string",
			"title:Hosting and player",
			"item0:Enterprise",
		]
	);
}

#[test]
fn direct_function_proto_has_instance_and_fallback() {
	let logs = run(r#"
		const hasInst = Function.prototype[Symbol.hasInstance];
		console.log("direct_str_obj:" + hasInst.call(Object, "hi"));
		console.log("direct_str_str:" + hasInst.call(String, "hi"));
		console.log("direct_num_obj:" + hasInst.call(Object, 42));
		console.log("direct_sym_obj:" + hasInst.call(Object, Symbol()));
		console.log("direct_boxed_str:" + hasInst.call(String, new String("hi")));
		console.log("direct_obj_obj:" + hasInst.call(Object, {}));

		// Fallback path (constructor without Symbol.hasInstance property on prototype chain)
		const fakeCtor = Object.create(null);
		fakeCtor.prototype = String.prototype;
		console.log("fallback_prim:" + ("hi" instanceof fakeCtor));
		console.log("fallback_boxed:" + (new String("hi") instanceof fakeCtor));

		// Custom Symbol.hasInstance still runs for primitives per ECMA-262 InstanceofOperator step 4.
		class CustomStr {
			static [Symbol.hasInstance](x) {
				return typeof x === "string";
			}
		}
		console.log("custom_prim:" + ("hi" instanceof CustomStr));
	"#);
	assert_eq!(
		logs,
		vec![
			"direct_str_obj:false",
			"direct_str_str:false",
			"direct_num_obj:false",
			"direct_sym_obj:false",
			"direct_boxed_str:true",
			"direct_obj_obj:true",
			"fallback_prim:false",
			"fallback_boxed:true",
			"custom_prim:true",
		]
	);
}
