use js2wasm_runner::Js2wasmSession;

fn run(script: &str) -> Vec<String> {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let rc = sess.eval(script, "immer_proxy_symbol.js").expect("eval");
	assert_eq!(rc, 0, "error: {:?}", sess.take_error());
	sess.take_logs()
}

#[test]
fn proxy_traps_preserve_symbol_keys() {
	let logs = run(r#"
		const sym = Symbol.for("immer-state");
		const localSym = Symbol("local");
		const seen = [];
		const target = { a: 1 };
		const p = new Proxy(target, {
			get(t, k, r) {
				seen.push("get:" + (k === sym) + ":" + (typeof k));
				if (k === sym) return "STATE";
				return t[k];
			},
			set(t, k, v, r) {
				seen.push("set:" + (k === localSym) + ":" + (typeof k));
				t[k] = v;
				return true;
			},
			has(t, k) {
				seen.push("has:" + (k === sym) + ":" + (typeof k));
				return k === sym || k in t;
			},
			deleteProperty(t, k) {
				seen.push("del:" + (k === localSym) + ":" + (typeof k));
				return delete t[k];
			},
			getOwnPropertyDescriptor(t, k) {
				seen.push("gopd:" + (k === sym) + ":" + (typeof k));
				if (k === sym) return { value: "STATE", enumerable: false, configurable: true };
				return Object.getOwnPropertyDescriptor(t, k);
			},
			defineProperty(t, k, d) {
				seen.push("def:" + (k === localSym) + ":" + (typeof k));
				return true;
			},
		});
		const v = p[sym];
		p[localSym] = 42;
		const h = sym in p;
		const d = delete p[localSym];
		const desc = Object.getOwnPropertyDescriptor(p, sym);
		Object.defineProperty(p, localSym, { value: 99 });
		console.log([v, h, d, desc && desc.value, seen.join(",")].join("|"));
	"#);
	assert_eq!(
		logs,
		vec![
			"STATE|true|true|STATE|get:true:symbol,set:true:symbol,has:true:symbol,del:true:symbol,gopd:true:symbol,def:true:symbol"
		]
	);
}

#[test]
fn immer_draft_state_and_peek_no_stack_overflow() {
	let logs = run(r#"
		const DRAFT_STATE = Symbol.for("immer-state");
		const latest = (state) => state.copy_ || state.base_;
		const isDraft = (val) => !!val && !!val[DRAFT_STATE];
		const isDraftable = (val) => !!val && typeof val === "object";
		function peek(draft, prop) {
			const state = draft[DRAFT_STATE];
			const source = state ? latest(state) : draft;
			return source[prop];
		}
		function prepareCopy(state) {
			if (!state.copy_) {
				state.copy_ = Object.assign({}, state.base_);
			}
		}
		const objectTraps = {
			get(state, prop) {
				if (prop === DRAFT_STATE) return state;
				const source = latest(state);
				const value = source[prop];
				if (state.finalized_ || !isDraftable(value)) return value;
				if (value === peek(state.base_, prop)) {
					prepareCopy(state);
					return (state.copy_[prop] = createProxy(value, state));
				}
				return value;
			},
			set(state, prop, value) {
				prepareCopy(state);
				state.modified_ = true;
				state.copy_[prop] = value;
				return true;
			},
			has(state, prop) {
				return prop in latest(state);
			},
			ownKeys(state) {
				return Reflect.ownKeys(latest(state));
			},
			getOwnPropertyDescriptor(state, prop) {
				const owner = latest(state);
				const desc = Reflect.getOwnPropertyDescriptor(owner, prop);
				if (!desc) return desc;
				return {
					writable: true,
					configurable: true,
					enumerable: desc.enumerable,
					value: owner[prop],
				};
			},
		};
		function createProxy(base, parent) {
			const state = {
				base_: base,
				copy_: null,
				parent_: parent,
				modified_: false,
				finalized_: false,
				draft_: null,
			};
			const proxy = new Proxy(state, objectTraps);
			state.draft_ = proxy;
			return proxy;
		}

		const base = { user: { name: "Ada", count: 1 }, tag: "v1" };
		const draft = createProxy(base, null);
		const d1 = isDraft(draft);
		// Calling peek on the draft itself must NOT recurse infinitely!
		const p1 = peek(draft, "tag");
		draft.user.count = 2;
		const d2 = isDraft(draft.user);
		const p2 = peek(draft.user, "count");
		// Spread / Object.assign / Object.entries / hasOwnProperty must NOT leak internal state.draft_!
		const spread = { ...draft };
		const assigned = Object.assign({}, draft);
		const entries = Object.entries(draft).map(([k]) => k).sort().join(",");
		const hasTag = Object.prototype.hasOwnProperty.call(draft, "tag");
		const hasDraftInternal = Object.prototype.hasOwnProperty.call(draft, "draft_");
		const objHasOwnTag = Object.hasOwn(draft, "tag");
		const objHasOwnInternal = Object.hasOwn(draft, "draft_");
		console.log([
			d1,
			p1,
			d2,
			p2,
			Object.keys(spread).sort().join(","),
			"draft_" in spread,
			Object.keys(assigned).sort().join(","),
			"draft_" in assigned,
			entries,
			hasTag,
			hasDraftInternal,
			objHasOwnTag,
			objHasOwnInternal,
		].join("|"));
	"#);
	assert_eq!(
		logs,
		vec!["true|v1|true|2|tag,user|false|tag,user|false|tag,user|true|false|true|false"]
	);
}
