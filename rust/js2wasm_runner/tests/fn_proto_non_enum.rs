use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "fn_proto_non_enum.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn function_prototype_is_non_enumerable() {
	let logs = run(r#"
		function Foo() {}
		Foo.prototype.x = 1;
		Foo.stat = 42;
		console.log("keys:" + Object.keys(Foo).join(","));
		console.log("entries:" + Object.entries(Foo).map(function(e) { return e[0] + "=" + e[1]; }).join(","));
		var spread = Object.assign({}, Foo);
		console.log("assign:" + Object.keys(spread).join(","));
		var spread2 = { ...Foo };
		console.log("spread:" + Object.keys(spread2).join(","));
		var d = Object.getOwnPropertyDescriptor(Foo, "prototype");
		console.log("desc:" + d.enumerable + "," + d.writable);
	"#);
	assert_eq!(
		logs,
		vec![
			"keys:stat",
			"entries:stat=42",
			"assign:stat",
			"spread:stat",
			"desc:false,true",
		]
	);
}

#[test]
fn reassigned_prototype_stays_non_enumerable() {
	let logs = run(r#"
		function Base() {}
		Base.prototype.baseMethod = function() { return "base"; };

		// Case 1: prototype assigned before ever being read (Babel _inherits pattern).
		function Sub1() {}
		Sub1.prototype = Object.create(Base.prototype);
		Sub1.extra = 7;

		// Case 2: prototype read first, then reassigned.
		function Sub2() {}
		var _ = Sub2.prototype;
		Sub2.prototype = Object.create(Base.prototype);
		Sub2.extra = 9;

		console.log("sub1:" + Object.keys(Sub1).join(","));
		console.log("sub2:" + Object.keys(Sub2).join(","));
		console.log("sub1_enum:" + Object.getOwnPropertyDescriptor(Sub1, "prototype").enumerable);
		console.log("sub2_enum:" + Object.getOwnPropertyDescriptor(Sub2, "prototype").enumerable);
	"#);
	assert_eq!(
		logs,
		vec![
			"sub1:extra",
			"sub2:extra",
			"sub1_enum:false",
			"sub2_enum:false",
		]
	);
}

#[test]
fn define_property_writable_false_blocks_overwrite() {
	let logs = run(r#"
		// Fresh function: defineProperty before reading .prototype.
		function Fresh() {}
		Object.defineProperty(Fresh, "prototype", { writable: false });
		var origFresh = Fresh.prototype;
		Fresh.prototype = { fake: true };
		console.log("fresh_kept:" + (Fresh.prototype === origFresh));
		console.log("fresh_desc:" + Object.getOwnPropertyDescriptor(Fresh, "prototype").writable + "," + Object.getOwnPropertyDescriptor(Fresh, "prototype").enumerable);

		// Reassigned prototype, then locked with writable: false (Babel _inherits).
		function Locked() {}
		var customProto = Object.create(null);
		customProto.tag = "mine";
		Locked.prototype = customProto;
		Object.defineProperty(Locked, "prototype", { writable: false });
		Locked.prototype = { tag: "clobbered" };
		console.log("locked_kept:" + (Locked.prototype === customProto && Locked.prototype.tag === "mine"));

		// Re-enabling writable: true allows assignment again.
		Object.defineProperty(Locked, "prototype", { writable: true });
		var nextProto = { tag: "updated" };
		Locked.prototype = nextProto;
		console.log("unlocked:" + (Locked.prototype === nextProto));
	"#);
	assert_eq!(
		logs,
		vec![
			"fresh_kept:true",
			"fresh_desc:false,false",
			"locked_kept:true",
			"unlocked:true",
		]
	);
}

#[test]
fn connect_wrapper_preserves_prototype_on_state_change() {
	let logs = run(r#"
		function Component() {}
		function Search() {}
		Search.prototype = Object.create(Component.prototype);
		Object.defineProperty(Search, "prototype", { writable: false });
		Search.prototype.render = function() { return "search"; };
		Search.propTypes = { q: "string" };
		Search.displayName = "Search";

		function ConnectWrapper() {}
		ConnectWrapper.prototype = Object.create(Component.prototype);
		Object.defineProperty(ConnectWrapper, "prototype", { writable: false });
		ConnectWrapper.prototype.onStateChange = function() { return "subscribed"; };

		Object.keys(Search).forEach(function(k) {
			if (k !== "propTypes") {
				ConnectWrapper[k] = Search[k];
			}
		});

		var inst = new ConnectWrapper();
		console.log("static:" + ConnectWrapper.displayName);
		console.log("has_onSC:" + (typeof inst.onStateChange));
		console.log("call_onSC:" + inst.onStateChange());
		console.log("no_render:" + (typeof inst.render));
	"#);
	assert_eq!(
		logs,
		vec![
			"static:Search",
			"has_onSC:function",
			"call_onSC:subscribed",
			"no_render:undefined",
		]
	);
}
