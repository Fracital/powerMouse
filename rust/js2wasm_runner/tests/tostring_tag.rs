use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "tostring_tag.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn symbol_to_string_tag_and_corejs_support() {
	let logs = run(r#"
		const a = {};
		a[Symbol.toStringTag] = "z";
		const support = String(a) === "[object z]";
		const callRes = Object.prototype.toString.call(a);
		const nonStr = {};
		nonStr[Symbol.toStringTag] = 123;
		const proto = {};
		proto[Symbol.toStringTag] = "Inherited";
		const child = Object.create(proto);
		console.log([
			typeof Symbol.toStringTag,
			support,
			callRes,
			Object.prototype.toString.call(nonStr),
			Object.prototype.toString.call(child),
			Object.prototype.toString.call(null),
			Object.prototype.toString.call(undefined),
		].join("|"));
	"#);
	assert_eq!(
		logs,
		vec!["symbol|true|[object z]|[object Object]|[object Inherited]|[object Null]|[object Undefined]"]
	);
}

#[test]
fn boxed_primitives_to_string() {
	let logs = run(r#"
		const toStr = Object.prototype.toString;
		const customBox = Object("http:");
		customBox[Symbol.toStringTag] = "BoxedCustom";
		console.log([
			toStr.call(Object("http:")),
			toStr.call(new String("http:")),
			toStr.call(Object(42)),
			toStr.call(new Number(42)),
			toStr.call(Object(true)),
			toStr.call(new Boolean(false)),
			toStr.call(Object(Symbol("s"))),
			toStr.call(customBox),
		].join("|"));
	"#);
	assert_eq!(
		logs,
		vec![
			"[object String]|[object String]|[object Number]|[object Number]|[object Boolean]|[object Boolean]|[object Symbol]|[object BoxedCustom]"
		]
	);
}

#[test]
fn linkify_it_alias_schema_check() {
	let logs = run(r#"
		// Reproduces core-js to-string-tag-support + LinkifyIt schema alias check ("https:": "http:")
		var a = {};
		a[Symbol.toStringTag] = "z";
		var TO_STRING_TAG_SUPPORT = String(a) === "[object z]";

		var origToString = Object.prototype.toString;
		function classof(it) {
			var O = Object(it);
			return origToString.call(O).slice(8, -1);
		}
		function isObject(v) {
			return origToString.call(v) === "[object Object]";
		}
		function isString(v) {
			return origToString.call(v) === "[object String]";
		}
		function validateSchema(name, schema) {
			if (isString(schema)) return "alias:" + name + "->" + schema;
			if (isObject(schema)) {
				if (!schema.validate) throw new Error("(LinkifyIt) Invalid schema \"" + name + "\": " + schema);
				return "obj:" + name;
			}
			throw new Error("unexpected");
		}
		console.log([
			TO_STRING_TAG_SUPPORT,
			classof("http:"),
			isObject("http:"),
			isString("http:"),
			validateSchema("https:", "http:"),
			validateSchema("http:", { validate: function () { return true; } }),
		].join("|"));
	"#);
	assert_eq!(
		logs,
		vec!["true|String|false|true|alias:https:->http:|obj:http:"]
	);
}
