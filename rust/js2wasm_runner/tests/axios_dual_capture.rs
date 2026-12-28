use js2wasm_runner::run_js;

#[test]
fn axios_headers_exact_set_dual_capture() {
	let script = r#"
		const ed = (t) => t && String(t).trim().toLowerCase();
		const ep = (e) => (e === false || e == null ? e : Array.isArray(e) ? e.map(ep) : String(e));
		const es = { age: true, authorization: true, host: true };
		const eo = {
			isPlainObject: (v) => v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype,
			isString: (v) => typeof v === "string",
			isObject: (v) => v !== null && typeof v === "object",
			isArray: (v) => Array.isArray(v),
			isSafeIterable: (v) => v != null && typeof v[Symbol.iterator] === "function",
			hasOwnProp: (o, k) => Object.prototype.hasOwnProperty.call(o, k),
			findKey: (obj, key) => {
				key = key.toLowerCase();
				const keys = Object.keys(obj);
				for (let i = 0; i < keys.length; i++) {
					if (key === keys[i].toLowerCase()) return keys[i];
				}
				return null;
			},
			forEach: (obj, fn) => {
				if (obj == null) return;
				if (Array.isArray(obj)) {
					for (let i = 0; i < obj.length; i++) fn.call(null, obj[i], i, obj);
				} else {
					const keys = Object.keys(obj);
					for (let i = 0; i < keys.length; i++) fn.call(null, obj[keys[i]], keys[i], obj);
				}
			},
		};

		class ev {
			constructor(e) {
				e && this.set(e);
			}
			set(e,t,r){let n=this;function i(e,t,r){let i=ed(t);if(!i)return;let o=eo.findKey(n,i);o&&void 0!==n[o]&&!0!==r&&(void 0!==r||!1===n[o])||(n[o||t]=ep(e))}let o=(e,t)=>eo.forEach(e,(e,r)=>i(e,r,t));if(eo.isPlainObject(e)||e instanceof this.constructor)o(e,t);else{let n;if(eo.isString(e)&&(e=e.trim())&&(n=e,!/^[-_a-zA-Z0-9^`|~,!#$%&'*+.]+$/.test(n.trim()))){var s;let r,n,i,a;o((a={},(s=e)&&s.split("\n").forEach(function(e){i=e.indexOf(":"),r=e.substring(0,i).trim().toLowerCase(),n=e.substring(i+1).trim();let t=eo.hasOwnProp(a,r);!r||t&&eo.hasOwnProp(es,r)||("set-cookie"===r?t?a[r].push(n):a[r]=[n]:a[r]=t?a[r]+", "+n:n)}),a),t)}else if(eo.isObject(e)&&eo.isSafeIterable(e)){let r=Object.create(null),n,i;for(let t of e){if(!eo.isArray(t))throw TypeError("Object iterator must return a key-value pair");i=t[0],eo.hasOwnProp(r,i)?(n=r[i],r[i]=eo.isArray(n)?[...n,t[1]]:[n,t[1]]):r[i]=t[1]}o(r,t)}else null!=e&&i(t,e,r)}return this}
			static concat(e,...t){let r=new this(e);return t.forEach(e=>r.set(e)),r}
		}

		const h1 = new ev({ Accept: "application/json" });
		h1.set("X-Single", "ok");
		const h2 = ev.concat({ Accept: "application/json" }, "X-Raw: hello\nSet-Cookie: a=1\nSet-Cookie: b=2");
		console.log(h1.Accept + "|" + h1["X-Single"] + "|" + h2.Accept + "|" + h2["x-raw"] + "|" + h2["set-cookie"].join(","));
	"#;
	let res = run_js(script, "axios_headers_exact_set.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(
		res.logs,
		vec!["application/json|ok|application/json|hello|a=1,b=2"]
	);
}

#[test]
fn minimal_dual_captured_let_shadow() {
	let script = r#"
		function f(mode) {
			let n = { tag: "outer" };
			function readOuter() { return n.tag; }
			if (mode) {
				let n;
				const writeInner = () => { n = "inner"; };
				writeInner();
				return readOuter() + ":" + n;
			}
			return readOuter();
		}
		console.log(f(false) + "|" + f(true));
	"#;
	let res = run_js(script, "minimal_dual_captured_let_shadow.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(res.logs, vec!["outer|outer:inner"]);
}

#[test]
fn axios_headers_reduce_descriptors_getter_method() {
	let script = r#"
		function W(e, t) {
			if (null == e) return;
			const keys = Object.keys(e);
			for (let n = 0; n < keys.length; n++) {
				const i = keys[n];
				t.call(null, e[i], i, e);
			}
		}
		const ee = (e, t) => {
			let r = Object.getOwnPropertyDescriptors(e), n = {};
			W(r, (r, i) => {
				let o;
				if (false !== (o = t(r, i, e))) n[i] = o || r;
			});
			Object.defineProperties(e, n);
		};
		class ev {
			constructor(e) {
				e && this.set(e);
			}
			set(e) {
				let n = this;
				function i(k, v) {
					Object.keys(n);
					n[k] = v;
				}
				Object.keys(e).forEach(k => i(k, e[k]));
				return this;
			}
			static concat(e, ...t) {
				let r = new this(e);
				return t.forEach(e => r.set(e)), r;
			}
		}
		ee(ev.prototype, ({ value: e }, t) => {
			let r = t[0].toUpperCase() + t.slice(1);
			return { get: () => e, set(e) { this[r] = e; } };
		});
		const h = ev.concat({ Accept: "application/json" });
		console.log("ok:" + h.Accept);
	"#;
	let res = run_js(script, "axios_reduce_descriptors.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(res.logs, vec!["ok:application/json"]);
}

#[test]
fn axios_headers_getter_set_clobbers_this_in_strict_mode() {
	let script = r#"
		"use strict";
		function makeGetterMethod() {
			const proto = {};
			function set(e) {
				let n = this;
				function i(k, v) {
					Object.keys(n);
					n[k] = v;
				}
				Object.keys(e).forEach(k => i(k, e[k]));
				return this;
			}
			Object.defineProperty(proto, "set", {
				get: function() { return set; },
				configurable: true,
			});
			const obj = Object.create(proto);
			obj.set({ Accept: "application/json" });
			return obj.Accept;
		}
		console.log("strict_getter_set:" + makeGetterMethod());
	"#;
	let res = run_js(script, "axios_strict_getter_set.js").expect("compile + run");
	eprintln!("logs: {:?}", res.logs);
	eprintln!("error: {:?}", res.error);
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(res.logs, vec!["strict_getter_set:application/json"]);
}

#[test]
fn axios_headers_with_scope_and_class_expr() {
	let script = r#"
		const scope = { n: undefined, e: undefined, t: undefined, r: undefined };
		with (scope) {
			const ev = class ev {
				constructor(e) {
					e && this.set(e);
				}
				set(e,t,r){let n=this;function i(e,t,r){let i=String(t).trim().toLowerCase();if(!i)return;Object.keys(n);n[i]=e}let o=(e,t)=>Object.keys(e).forEach(k=>i(e[k],k,t));if(e&&typeof e==="object")o(e,t);else{let n;if(typeof e==="string"){var s;let r,n,i,a;o((a={},(s=e)&&s.split("\n").forEach(function(e){i=e.indexOf(":"),r=e.substring(0,i).trim().toLowerCase(),n=e.substring(i+1).trim();a[r]=n}),a),t)}}return this}
				static concat(e,...t){let r=new this(e);return t.forEach(e=>r.set(e)),r}
			};
			const h = ev.concat({ Accept: "application/json" }, "X-Raw: hello");
			console.log(h.accept + "|" + h["x-raw"]);
		}
	"#;
	let res = run_js(script, "axios_headers_with_scope.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(res.logs, vec!["application/json|hello"]);
}

#[test]
fn getter_backed_fast_path_methods_preserve_this() {
	let script = r#"
		"use strict";
		const proto = {};
		for (const name of ["set", "get", "has", "slice", "forEach", "getTime", "call"]) {
			const fn = function(arg) {
				if (this == null || this.tag !== "ok") {
					throw new TypeError("lost this in " + name + ": " + String(this));
				}
				return name + ":" + this.tag + ":" + arg;
			};
			Object.defineProperty(proto, name, {
				get: () => fn,
				configurable: true,
			});
		}
		const o = Object.create(proto);
		o.tag = "ok";
		console.log([
			o.set("a"),
			o.get("b"),
			o.has("c"),
			o.slice("d"),
			o.forEach("e"),
			o.getTime("f"),
			o.call("g"),
		].join("|"));
	"#;
	let res = run_js(script, "getter_backed_fast_path_methods.js").expect("compile + run");
	assert_eq!(res.exit_code, 0, "error: {:?}", res.error);
	assert_eq!(
		res.logs,
		vec!["set:ok:a|get:ok:b|has:ok:c|slice:ok:d|forEach:ok:e|getTime:ok:f|call:ok:g"]
	);
}
