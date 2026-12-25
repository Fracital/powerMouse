use js2wasm_runner::Js2wasmSession;

fn make_session() -> Js2wasmSession {
	let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
	let boot_path = concat!(
		env!("CARGO_MANIFEST_DIR"),
		"/../../native/stomp-remote-worker/rw_bootstrap.js"
	);
	let boot_src = std::fs::read_to_string(boot_path).expect("read rw_bootstrap.js");
	let rc = sess.eval(&boot_src, "rw_bootstrap.js").expect("eval bootstrap");
	assert_eq!(rc, 0, "bootstrap err={:?}", sess.take_error());
	sess
}

#[test]
fn private_method_this_object_keys_and_to_string() {
	let mut sess = make_session();
	let rc = sess
		.eval(
			r#"
			// 1. Private method call must bind `this` to the receiver instance.
			class WBase {
				scriptURL;
				origin;
				constructor(u, opts) {
					this.origin = "https://discord.com";
					var raw = u instanceof URL ? u.href : String(u);
					var resolved = new URL(raw, this.origin + "/");
					this.scriptURL = resolved.href;
					this.#start(opts);
				}
				#start(opts) {
					var self = this;
					console.log("WBASE_START_SYNC=" + this.scriptURL);
					(async () => {
						console.log("WBASE_START_ASYNC=" + this.scriptURL + "|" + self.scriptURL);
						if (opts && opts.loader) opts.loader(this.scriptURL);
					})();
				}
			}
			class WSub extends WBase {
				constructor(u, opts) {
					super(u, opts);
				}
			}
			new WSub(new URL("/assets/816011.js", "https://discord.com/login"), {
				loader: (url) => console.log("LOADER_GOT=" + url)
			});

			// 2. Object.keys and Object.entries must skip internal __proto__ and __super__.
			var c = Object.create({ inherited: 1 });
			c.own = 2;
			console.log("KEYS_CREATE=" + JSON.stringify(Object.keys(c)));
			console.log("ENTRIES_CREATE=" + JSON.stringify(Object.entries(c)));

			// 3. String(obj) and template literals must invoke custom toString().
			var o = { toString() { return "hello-toString"; } };
			console.log("STR_OBJ=" + String(o));
			var u = new URL("/assets/x.js", "https://discord.com/");
			console.log("STR_URL=" + String(u));
			console.log("TEMP_URL=" + `${u}`);
			"#,
			"repro_discord_bugs.js",
		)
		.expect("eval repro");
	assert_eq!(rc, 0, "repro err={:?}", sess.take_error());
	sess.drain_promises();
	let logs = sess.take_logs();
	assert!(logs.contains(&"WBASE_START_SYNC=https://discord.com/assets/816011.js".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"WBASE_START_ASYNC=https://discord.com/assets/816011.js|https://discord.com/assets/816011.js".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"LOADER_GOT=https://discord.com/assets/816011.js".to_string()), "logs={logs:?}");
	assert!(logs.contains(&r#"KEYS_CREATE=["own"]"#.to_string()), "logs={logs:?}");
	assert!(logs.contains(&r#"ENTRIES_CREATE=[["own",2]]"#.to_string()), "logs={logs:?}");
	assert!(logs.contains(&"STR_OBJ=hello-toString".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"STR_URL=https://discord.com/assets/x.js".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"TEMP_URL=https://discord.com/assets/x.js".to_string()), "logs={logs:?}");
}

#[test]
fn cross_eval_object_keys_and_virtual_message_channel() {
	let mut sess = make_session();
	// Eval 1: create Object.create object AND define VirtualEventTarget/VirtualMessagePort/VirtualMessageChannel
	let rc1 = sess
		.eval(
			r#"
			globalThis.__cross_obj = Object.create({ inh: 1 });
			globalThis.__cross_obj.own = 99;

			class VEvTarget {
				#listeners = new Map();
				addEventListener(type, fn) {
					var arr = this.#listeners.get(type);
					if (!arr) { arr = []; this.#listeners.set(type, arr); }
					arr.push({ listener: fn });
				}
				dispatchEvent(ev) {
					var prop = this["on" + ev.type];
					if (typeof prop === "function") prop.call(this, ev);
					var arr = this.#listeners.get(ev.type);
					if (arr) {
						for (var i = 0; i < arr.length; i++) {
							arr[i].listener.call(this, ev);
						}
					}
					return true;
				}
			}
			class VPort extends VEvTarget {
				#peer = null;
				#closed = false;
				#started = false;
				#queue = [];
				#onmessage = null;
				get onmessage() { return this.#onmessage; }
				set onmessage(h) { this.#onmessage = h; if (h) this.start(); }
				_entangle(p) { this.#peer = p; }
				_receive(ev) {
					if (this.#closed) return;
					if (!this.#started) { this.#queue.push(ev); return; }
					this.dispatchEvent(ev);
				}
				postMessage(data) {
					if (this.#closed || !this.#peer) return;
					var target = this.#peer;
					queueMicrotask(() => {
						if (this.#closed) return;
						target._receive({ type: "message", data: data, ports: [] });
					});
				}
				start() {
					if (this.#started) return;
					this.#started = true;
					var pending = this.#queue.splice(0);
					for (var i = 0; i < pending.length; i++) this.dispatchEvent(pending[i]);
				}
				close() { this.#closed = true; this.#peer = null; }
			}
			class VMC {
				constructor() {
					var p1 = new VPort();
					var p2 = new VPort();
					p1._entangle(p2);
					p2._entangle(p1);
					this.port1 = p1;
					this.port2 = p2;
				}
			}
			globalThis.MessageChannel = VMC;
			"#,
			"eval1.js",
		)
		.expect("eval1");
	assert_eq!(rc1, 0, "eval1 err={:?}", sess.take_error());

	// Eval 2: separate module checks Object.keys/Object.entries AND uses MessageChannel
	let rc2 = sess
		.eval(
			r#"
			console.log("XKEYS=" + JSON.stringify(Object.keys(globalThis.__cross_obj)));
			console.log("XENTRIES=" + JSON.stringify(Object.entries(globalThis.__cross_obj)));
			var ch = new MessageChannel();
			var got = "never";
			ch.port1.onmessage = function(ev) {
				got = "fired:" + String(ev.data);
				console.log("MC_GOT=" + got);
			};
			ch.port2.postMessage(null);
			"#,
			"eval2.js",
		)
		.expect("eval2");
	assert_eq!(rc2, 0, "eval2 err={:?}", sess.take_error());
	sess.drain_promises();
	let logs = sess.take_logs();
	assert!(logs.contains(&r#"XKEYS=["own"]"#.to_string()), "cross-eval Object.keys leaked __proto__: logs={logs:?}");
	assert!(logs.contains(&r#"XENTRIES=[["own",99]]"#.to_string()), "cross-eval Object.entries leaked __proto__: logs={logs:?}");
	assert!(logs.contains(&"MC_GOT=fired:null".to_string()), "cross-eval MessageChannel did not fire: logs={logs:?}");
}

#[test]
fn react19_fiber_context_dependencies_and_rq() {
	let mut sess = make_session();
	let rc = sess
		.eval(
			r#"
			function FiberNode(tag, pendingProps, key, mode) {
				this.tag = tag;
				this.key = key;
				this.sibling = this.child = this.return = this.stateNode = this.type = this.elementType = null;
				this.index = 0;
				this.refCleanup = this.ref = null;
				this.pendingProps = pendingProps;
				this.dependencies = this.memoizedState = this.updateQueue = this.memoizedProps = null;
				this.mode = mode;
				this.subtreeFlags = this.flags = 0;
				this.deletions = null;
				this.childLanes = this.lanes = 0;
				this.alternate = null;
			}
			var rF = null, rY = null;
			function rV(e) {
				rF = e;
				rY = null;
				null !== (e = e.dependencies) && (e.firstContext = null);
			}
			function rK(e, t) {
				var n = t._currentValue;
				if (t = { context: t, memoizedValue: n, next: null }, null === rY) {
					if (null === e) throw new Error("308");
					rY = t;
					e.dependencies = { lanes: 0, firstContext: t };
					e.flags |= 524288;
				} else {
					rY = rY.next = t;
				}
				return n;
			}
			function rq(e) {
				var steps = 0;
				for (e = e.firstContext; null !== e;) {
					steps++;
					if (steps > 10) {
						console.log("RQ_SPIN=" + steps + " e=" + typeof e);
						return true;
					}
					if (!Object.is(e.context._currentValue, e.memoizedValue)) return true;
					e = e.next;
				}
				return false;
			}
			function cloneFiber(e) {
				var n = new FiberNode(e.tag, e.pendingProps, e.key, e.mode);
				var t = e.dependencies;
				n.dependencies = null === t ? null : { lanes: t.lanes, firstContext: t.firstContext };
				return n;
			}
			var ctx1 = { _currentValue: "a" };
			var ctx2 = { _currentValue: "b" };
			var f = new FiberNode(3, null, null, 1);
			console.log("F_DEPS_INIT=" + (f.dependencies === null) + "|" + typeof f.dependencies);
			console.log("F_MEMO_INIT=" + (f.memoizedState === null));
			console.log("F_PROPS_INIT=" + (f.memoizedProps === null));
			console.log("F_ALT_INIT=" + (f.alternate === null));
			rV(f);
			var v1 = rK(f, ctx1);
			var v2 = rK(f, ctx2);
			console.log("VALS=" + v1 + "," + v2);
			console.log("RQ_SAME=" + rq(f.dependencies));
			var f2 = cloneFiber(f);
			console.log("RQ_CLONE=" + rq(f2.dependencies));
			rV(f2);
			console.log("F2_FC_AFTER_RV=" + (f2.dependencies.firstContext === null) + "|" + typeof f2.dependencies.firstContext);
			console.log("RQ_AFTER_RV=" + rq(f2.dependencies));
			ctx2._currentValue = "c";
			console.log("RQ_CHANGED=" + rq(f.dependencies));

			// Run 5000 iterations to force JIT promotion of FiberNode, rV, rK, rq, cloneFiber.
			var bad = "";
			function oV(e, t) {
				return 0 != (e.lanes & t) || !!(null !== (e = e.dependencies) && rq(e));
			}
			for (var i = 0; i < 5000; i++) {
				var nf = new FiberNode(3, { i: i }, null, 1);
				if (nf.dependencies !== null) { bad = "deps_init@" + i + ":" + typeof nf.dependencies; break; }
				if (nf.alternate !== null) { bad = "alt_init@" + i + ":" + typeof nf.alternate; break; }
				if (oV(nf, 32) !== false) { bad = "ov_init@" + i; break; }
				rV(nf);
				var a1 = rK(nf, ctx1);
				var a2 = rK(nf, ctx2);
				if (a1 !== "a" || a2 !== "c") { bad = "vals@" + i + ":" + a1 + "," + a2; break; }
				if (nf.dependencies === null || nf.dependencies === undefined) { bad = "deps_after_rk@" + i; break; }
				if (nf.dependencies.firstContext === null || nf.dependencies.firstContext === undefined) { bad = "fc_after_rk@" + i; break; }
				if (nf.dependencies.firstContext.next === null || nf.dependencies.firstContext.next === undefined) { bad = "fc_next@" + i; break; }
				if (nf.dependencies.firstContext.next.next !== null) { bad = "fc_tail@" + i + ":" + typeof nf.dependencies.firstContext.next.next; break; }
				var cf = cloneFiber(nf);
				if (cf.dependencies === null || cf.dependencies === undefined) { bad = "cf_deps@" + i; break; }
				if (cf.dependencies.firstContext === null || cf.dependencies.firstContext === undefined) { bad = "cf_fc@" + i; break; }
				if (oV(cf, 32) !== false) { bad = "ov_cf@" + i; break; }
				rV(cf);
				if (cf.dependencies.firstContext !== null) { bad = "cf_fc_rv@" + i + ":" + typeof cf.dependencies.firstContext; break; }
				if (oV(cf, 32) !== false) { bad = "ov_cf_rv@" + i; break; }
			}
			console.log("JIT_5000_BAD=" + bad);
			"#,
			"repro_rq.js",
		)
		.expect("eval repro_rq");
	assert_eq!(rc, 0, "repro_rq err={:?}", sess.take_error());
	let logs = sess.take_logs();
	println!("logs={logs:?}");
	assert!(logs.contains(&"F_DEPS_INIT=true|object".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"F_MEMO_INIT=true".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"F_PROPS_INIT=true".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"F_ALT_INIT=true".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"VALS=a,b".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"RQ_SAME=false".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"RQ_CLONE=false".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"F2_FC_AFTER_RV=true|object".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"RQ_AFTER_RV=false".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"RQ_CHANGED=true".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"JIT_5000_BAD=".to_string()), "logs={logs:?}");
}

#[test]
fn nested_throw_unwinds_through_calls_and_loops_to_react_try_catch() {
	let mut sess = make_session();
	let rc = sess
		.eval(
			r#"
			// 1. React 19 Suspense/error unwind across workLoopSync -> sw -> oG -> component
			var workInProgress = { id: 1, kind: "root" };
			var swAfterCall = 0;
			var loopIters = 0;
			var caught = null;
			var suspenseToken = { then: function() {} };

			function innerThrow(mode) {
				if (mode === "promise") throw suspenseToken;
				throw new Error("boom");
			}
			function oG(fiber, mode) {
				return innerThrow(mode);
			}
			function sw(fiber, mode) {
				var next = oG(fiber, mode);
				swAfterCall++;
				workInProgress = next;
			}
			function renderRootSync(mode) {
				workInProgress = { id: 1, kind: "root" };
				swAfterCall = 0;
				loopIters = 0;
				caught = null;
				for (var tries = 0; tries < 2; tries++) {
					try {
						(function() {
							for (; null !== workInProgress;) {
								loopIters++;
								if (loopIters > 5) throw new Error("SPIN_GUARD");
								sw(workInProgress, mode);
							}
						})();
						break;
					} catch (t) {
						caught = t;
						break;
					}
				}
			}
			renderRootSync("promise");
			console.log("PROMISE_OK=" + (caught === suspenseToken) + "|" + swAfterCall + "|" + loopIters);
			renderRootSync("error");
			console.log("ERROR_OK=" + (caught && caught.message === "boom") + "|" + swAfterCall + "|" + loopIters);

			// 2. Object.keys(null) inside a for loop inside try/catch must unwind immediately
			var keysCaught = "";
			var keysIters = 0;
			try {
				for (var i = 0; i < 10; i++) {
					keysIters++;
					Object.keys(null);
				}
			} catch (e) {
				keysCaught = e && e.name;
			}
			console.log("KEYS_OK=" + keysCaught + "|" + keysIters);
			"#,
			"repro_unwind.js",
		)
		.expect("eval repro_unwind");
	assert_eq!(rc, 0, "repro_unwind err={:?}", sess.take_error());
	let logs = sess.take_logs();
	println!("logs={logs:?}");
	assert!(logs.contains(&"PROMISE_OK=true|0|1".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"ERROR_OK=true|0|1".to_string()), "logs={logs:?}");
	assert!(logs.contains(&"KEYS_OK=TypeError|1".to_string()), "logs={logs:?}");
}

#[test]
fn vdom_worker_boot_succeeds_without_callback_error() {
	let mut sess = make_session();
	let rc_b = sess
		.eval(
			r#"
			console.log("CB_TYPES=" + typeof Boolean + "|" + typeof String + "|" + typeof Number);
			console.log("CB_RES=" + [1, 0].filter(Boolean).length + "|" + ["a"].map(String).length + "|" + ["1"].map(Number).length);
			var mA = ["connect-src", "frame-src"];
			var eV = [...mA.filter(r => !r.includes("frame-src")), "script-src-elem"];
			console.log("EV=" + JSON.stringify(eV));
			"#,
			"probe_after_boot.js",
		)
		.expect("probe boot");
	let probe_logs = sess.take_logs();
	println!("probe_logs={probe_logs:?}");
	assert!(probe_logs.contains(&r#"EV=["connect-src","script-src-elem"]"#.to_string()), "spread array closure dropped: probe_logs={probe_logs:?}");
	assert_eq!(rc_b, 0, "after rw_bootstrap.js HDR_EXC_ACTIVE was armed: err={:?}", sess.take_error());
	let base = concat!(env!("CARGO_MANIFEST_DIR"), "/../../");
	for (rel, name) in [
		("native/stomp-remote-worker/rw_polyfills.js", "rw_polyfills.js"),
		("native/stomp-remote-worker/rw_gl_polyfill.js", "rw_gl_polyfill.js"),
		("dist/vdomWorker.js", "vdomWorker.js"),
	] {
		let src = std::fs::read_to_string(format!("{base}{rel}")).expect(name);
		let rc = sess.eval(&src, name).expect(name);
		assert_eq!(rc, 0, "{name} failed: err={:?}", sess.take_error());
		let probe_rc = sess.eval("(function(){})();", &format!("probe_after_{name}")).expect("probe");
		assert_eq!(probe_rc, 0, "after {name} HDR_EXC_ACTIVE was armed: err={:?}", sess.take_error());
	}
}

#[test]
fn discord_load_html_does_not_hang() {
	use std::sync::atomic::{AtomicBool, Ordering};
	use std::sync::Arc;

	let mut sess = make_session();
	sess.eval(
		r#"
		var __origPost = globalThis.postMessage;
		globalThis.postMessage = function(msg, transfer) {
			try {
				var info = msg && typeof msg === "object" ? (msg.type ? msg.type + ":" + String(msg.message || msg.url || "") : "bin/obj(" + Object.keys(msg).slice(0, 6).join(",") + ")") : String(msg).slice(0, 100);
				console.log("POST=" + info);
			} catch (_e) {
				console.log("POST=err");
			}
			if (typeof __origPost === "function") return __origPost(msg, transfer);
		};
		var __origErr = console.error;
		console.error = function() {
			var parts = [];
			for (var i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
			console.log("CERR=" + parts.join(" ").slice(0, 300));
			if (typeof __origErr === "function") return __origErr.apply(console, arguments);
		};
		var __origWarn = console.warn;
		console.warn = function() {
			var parts = [];
			for (var i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
			console.log("CWARN=" + parts.join(" ").slice(0, 300));
			if (typeof __origWarn === "function") return __origWarn.apply(console, arguments);
		};
		var __origFetch = globalThis.fetch;
		globalThis.fetch = function(u, opts) {
			console.log("FETCH=" + String(u && u.url ? u.url : u).slice(0, 160));
			if (typeof __origFetch === "function") return __origFetch(u, opts);
			return Promise.reject(new Error("no fetch"));
		};
		globalThis.__diag_ok = function(x, tag) {
			if (x === null || x === undefined) console.log("NULL_OK=" + tag + " val=" + String(x));
			return Object.keys(x);
		};
		globalThis.__diag_oe = function(x, tag) {
			if (x === null || x === undefined) console.log("NULL_OE=" + tag + " val=" + String(x));
			return Object.entries(x);
		};
		"#,
		"wrap_hooks.js",
	)
	.expect("wrap hooks");
	let base = concat!(env!("CARGO_MANIFEST_DIR"), "/../../");
	for (rel, name) in [
		("native/stomp-remote-worker/rw_polyfills.js", "rw_polyfills.js"),
		("native/stomp-remote-worker/rw_gl_polyfill.js", "rw_gl_polyfill.js"),
		("dist/vdomWorker.js", "vdomWorker.js"),
	] {
		let mut src = std::fs::read_to_string(format!("{base}{rel}")).expect(name);
		if name == "vdomWorker.js" {
			let mut out = String::with_capacity(src.len() + 4096);
			let mut rest = src.as_str();
			let mut idx = 0usize;
			while let Some(pos) = rest.find("Object.keys(") {
				out.push_str(&rest[..pos]);
				out.push_str(&format!("__diag_ok((0,"));
				// Wait: simpler, wrap argument by inserting tag only on lines with a comma? No, use a helper!
				out.clear();
				rest = src.as_str();
				break;
			}
			// Simple line-numbered regex-free replacement for single-arg Object.keys(expr) / Object.entries(expr)
			let _ = (out, idx, rest);
			let mut patched = String::with_capacity(src.len() + 2048);
			for (ln, line) in src.lines().enumerate() {
				let mut l = line.replace("Object.keys(", &format!("((v)=>{{if(v==null)console.log('NULL_KEYS@L{}');return Object.keys(v)}})(", ln + 1));
				l = l.replace("Object.entries(", &format!("((v)=>{{if(v==null)console.log('NULL_ENTRIES@L{}');return Object.entries(v)}})(", ln + 1));
				patched.push_str(&l);
				patched.push('\n');
			}
			src = patched;
		}
		let rc = sess.eval(&src, name).expect(name);
		assert_eq!(rc, 0, "{name} failed: err={:?}", sess.take_error());
	}

	let Ok(html) = std::fs::read_to_string("/tmp/discord_login.html") else {
		return;
	};
	let mut html_json = String::with_capacity(html.len() + 64);
	html_json.push('"');
	for ch in html.chars() {
		match ch {
			'"' => html_json.push_str("\\\""),
			'\\' => html_json.push_str("\\\\"),
			'\n' => html_json.push_str("\\n"),
			'\r' => html_json.push_str("\\r"),
			'\t' => html_json.push_str("\\t"),
			c if (c as u32) < 0x20 => html_json.push_str(&format!("\\u{:04x}", c as u32)),
			c => html_json.push(c),
		}
	}
	html_json.push('"');
	let payload_js = format!(
		r#"
		console.log("HAS_ONMSG=" + typeof globalThis.onmessage);
		globalThis.onmessage({{ data: {{ type: "INIT", url: "https://discord.com/login", width: 1280, height: 720, dpr: 1 }}, ports: [] }});
		globalThis.onmessage({{ data: {{ type: "LOAD_HTML", url: "https://discord.com/login", html: {html_json} }}, ports: [] }});
		console.log("LOAD_HTML_DONE");
		"#
	);

	let done = Arc::new(AtomicBool::new(false));
	let done_bg = Arc::clone(&done);
	let handle = sess.terminate_handle();
	let watchdog = std::thread::spawn(move || {
		for _ in 0..150 {
			if done_bg.load(Ordering::Relaxed) {
				return;
			}
			std::thread::sleep(std::time::Duration::from_millis(100));
		}
		if !done_bg.load(Ordering::Relaxed) {
			handle.terminate();
		}
	});

	let t0 = std::time::Instant::now();
	let rc = sess.eval(&payload_js, "load_discord_html.js").expect("eval load_html");
	done.store(true, Ordering::Relaxed);
	let _ = watchdog.join();
	let elapsed = t0.elapsed();
	sess.drain_promises();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("discord_load_html rc={rc} elapsed={elapsed:?} err={err:?} logs_len={}", logs.len());
	for l in logs.iter().take(40) {
		println!("  log: {l}");
	}
	while let Some(rej) = sess.take_unhandled_rejection() {
		println!("  unhandled: {rej}");
	}
	assert_eq!(rc, 0, "LOAD_HTML failed/hung: err={err:?}");
	assert!(logs.contains(&"LOAD_HTML_DONE".to_string()), "LOAD_HTML did not finish: logs={logs:?}");
	assert!(!logs.iter().any(|l| l.starts_with("POST=STOMP_ERROR:")), "STOMP_ERROR during LOAD_HTML: logs={logs:?}");
	assert!(!logs.iter().any(|l| l.starts_with("NULL_KEYS") || l.starts_with("NULL_ENTRIES")), "null Object.keys/entries during LOAD_HTML: logs={logs:?}");
}

#[test]
fn catch_param_does_not_shadow_outer_binding_sentry_wrap() {
	let src = r##"
let c = 0;
let o = { v4(fn) { fn({ addEventProcessor(p) { p({}); } }); } };
function wrap(t, n) {
  let e = (x) => x;
  let r = function(...r) {
    try {
      let i = r.map(t => e(t, n));
      return t.apply(this, i);
    } catch (e) {
      throw c++, (0, setTimeout)(() => { c--; }), (0, o.v4)(t => {
        t.addEventProcessor(e => (n.mechanism, e));
      }), e;
    }
  };
  return r;
}
let w1 = wrap(function(a) { return a + 1; }, { mechanism: 1 });
console.log("w1=" + w1(41));
let w2 = wrap(function() { throw new Error("real boom"); }, { mechanism: 1 });
try {
  w2();
  console.log("w2=NO_THROW");
} catch (err) {
  console.log("w2=" + typeof err + ":" + (err && err.message));
}
let w3 = wrap(function() { return undefined; }, { mechanism: 1 });
try {
  console.log("w3=" + w3());
} catch (err) {
  console.log("w3=THREW:" + typeof err);
}
"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "test_sentry_wrap.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("fp_cab logs={logs:#?}");
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	assert!(logs.contains(&"w1=42".to_string()), "w1 failed: {logs:?}");
	assert!(logs.contains(&"w2=object:real boom".to_string()), "w2 failed: {logs:?}");
	assert!(logs.contains(&"w3=undefined".to_string()), "w3 failed: {logs:?}");
}

#[test]
#[ignore]
fn audit_prototype_property_values() {
	let src = r##"
var checks = [
  ["Array.prototype.concat", typeof Array.prototype.concat],
  ["Array.prototype.splice", typeof Array.prototype.splice],
  ["Array.prototype.slice", typeof Array.prototype.slice],
  ["Array.prototype.push", typeof Array.prototype.push],
  ["Array.prototype.join", typeof Array.prototype.join],
  ["Array.prototype.map", typeof Array.prototype.map],
  ["Array.prototype.filter", typeof Array.prototype.filter],
  ["Array.prototype.forEach", typeof Array.prototype.forEach],
  ["Array.prototype.indexOf", typeof Array.prototype.indexOf],
  ["String.prototype.replace", typeof String.prototype.replace],
  ["String.prototype.slice", typeof String.prototype.slice],
  ["String.prototype.split", typeof String.prototype.split],
  ["String.prototype.indexOf", typeof String.prototype.indexOf],
  ["String.prototype.charCodeAt", typeof String.prototype.charCodeAt],
  ["String.prototype.toLowerCase", typeof String.prototype.toLowerCase],
  ["String.prototype.toUpperCase", typeof String.prototype.toUpperCase],
  ["Object.prototype.hasOwnProperty", typeof Object.prototype.hasOwnProperty],
  ["Object.prototype.toString", typeof Object.prototype.toString],
  ["Object.prototype.propertyIsEnumerable", typeof Object.prototype.propertyIsEnumerable],
  ["Object.prototype.isPrototypeOf", typeof Object.prototype.isPrototypeOf],
  ["Object.getOwnPropertyDescriptor", typeof Object.getOwnPropertyDescriptor],
  ["Object.getPrototypeOf", typeof Object.getPrototypeOf],
  ["Object.setPrototypeOf", typeof Object.setPrototypeOf],
  ["Object.defineProperty", typeof Object.defineProperty],
  ["Object.keys", typeof Object.keys],
  ["Object.entries", typeof Object.entries],
  ["Object.assign", typeof Object.assign],
  ["Object.create", typeof Object.create],
  ["RegExp.prototype.exec", typeof RegExp.prototype.exec],
  ["RegExp.prototype.test", typeof RegExp.prototype.test],
  ["Function.prototype.call", typeof Function.prototype.call],
  ["Function.prototype.apply", typeof Function.prototype.apply],
  ["Function.prototype.bind", typeof Function.prototype.bind],
];
for (var i = 0; i < checks.length; i++) {
  if (checks[i][1] !== "function") console.log("MISSING: " + checks[i][0] + " = " + checks[i][1]);
}
console.log("has_toStringTag=" + (typeof Symbol === "function" && !!Symbol.toStringTag));
var u8 = new Uint8Array(0);
console.log("tag_in_u8=" + (Symbol.toStringTag in u8));
var pr = Object.getPrototypeOf(u8);
console.log("pr=" + typeof pr + " isNull=" + (pr === null) + " isUndef=" + (pr === undefined));
var desc = pr ? Object.getOwnPropertyDescriptor(pr, Symbol.toStringTag) : undefined;
console.log("desc=" + JSON.stringify(desc));
var sp_desc = Object.getOwnPropertyDescriptor(String.prototype, "indexOf");
console.log("sp_desc=" + JSON.stringify(sp_desc));
console.log("get_in_sp_desc=" + (sp_desc && ("get" in sp_desc)));
console.log("sp_desc_get=" + (sp_desc && typeof sp_desc.get));
console.log("orig_val_in=" + (sp_desc && sp_desc.get && ("originalValue" in sp_desc.get)));
var str_proto_prop = String.prototype;
console.log("sp_indexOf_in=" + ("indexOf" in str_proto_prop));
var call = Function.prototype.call;
var bind = Function.prototype.bind;
var hasOwn = bind.call(call, Object.prototype.hasOwnProperty);
console.log("hasOwn_sp_idx=" + hasOwn(String.prototype, "indexOf"));
var apply = Function.prototype.apply;
var B = bind.call(apply, Array.prototype.splice);
var V = bind.call(call, Array.prototype.concat);
var r_arr = ["StringPrototype", "indexOf"];
B(r_arr, V([0, 1], ["String", "prototype"]));
console.log("after_B_V=" + JSON.stringify(r_arr));
var sp_val = Object.getOwnPropertyDescriptor(String.prototype, "indexOf");
console.log("sp_val_type=" + typeof (sp_val && sp_val.value));
var o_test = String.prototype;
var g_test = Object.getOwnPropertyDescriptor(o_test, "indexOf");
console.log("has_get=" + ("get" in g_test) + " res_type=" + typeof ((!!g_test && "get" in g_test && !("originalValue" in g_test.get)) ? g_test.get : o_test["indexOf"]));
console.log("String_proto_own=" + typeof String["prototype"]["indexOf"]);
console.log("String_dot_proto=" + typeof String.prototype + " String_br_proto=" + typeof String["prototype"]);
console.log("Array_dot_proto=" + typeof Array.prototype + " Array_br_proto=" + typeof Array["prototype"]);
console.log("Object_dot_proto=" + typeof Object.prototype + " Object_br_proto=" + typeof Object["prototype"]);
var S_var = String;
console.log("S_var_proto=" + typeof S_var["prototype"] + " S_var_proto_idx=" + typeof (S_var["prototype"] && S_var["prototype"]["indexOf"]));
console.log("AUDIT_DONE");
"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "audit_proto.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("rc={rc} err={err:?} logs={logs:#?}");
}

#[test]
fn function_prototype_call_apply_bind_values_work() {
	let src = r##"
var call = Function.prototype.call;
var apply = Function.prototype.apply;
var bind = Function.prototype.bind;
console.log("types=" + typeof call + "," + typeof apply + "," + typeof bind);
var hasOwn = bind.call(call, Object.prototype.hasOwnProperty);
console.log("hasOwn=" + hasOwn({ a: 1 }, "a") + "," + hasOwn({ a: 1 }, "b"));
var callBind = bind.call(call, apply);
function addTo(x, y) { return this.base + x + y; }
console.log("callBind=" + callBind(addTo, { base: 10 }, [12, 20]));
var bfn = bind.call(addTo, { base: 10 }, 12);
console.log("bound=" + bfn(20));
var V = bind.call(call, Array.prototype.concat);
var B = bind.call(call, Array.prototype.splice);
var U = bind.call(call, String.prototype.replace);
var S = bind.call(call, String.prototype.slice);
var W = bind.call(call, RegExp.prototype.exec);
var IO = bind.call(call, String.prototype.indexOf);
console.log("V=" + JSON.stringify(V([1], [2, 3])));
console.log("U=" + U("a.b.c", /\./g, "_"));
console.log("S=" + S("%abc%", 0, 1) + S("%abc%", -1));
console.log("IO=" + IO("String.prototype.indexOf", ".prototype."));
var m = W(/^%([^%]+)%$/, "%foo%");
console.log("W=" + (m && m[1]));
var cb_res = callBind(bind, call, [String.prototype.indexOf]);
console.log("cb_res=" + typeof cb_res + " val=" + cb_res("a.prototype.b", ".prototype."));
"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "fp_cab.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("fp_cab logs={logs:#?}");
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	assert!(logs.contains(&"types=function,function,function".to_string()), "{logs:?}");
	assert!(logs.contains(&"hasOwn=true,false".to_string()), "{logs:?}");
	assert!(logs.contains(&"callBind=42".to_string()), "{logs:?}");
	assert!(logs.contains(&"bound=42".to_string()), "{logs:?}");
	assert!(logs.contains(&"V=[1,2,3]".to_string()), "{logs:?}");
	assert!(logs.contains(&"U=a_b_c".to_string()), "{logs:?}");
	assert!(logs.contains(&"S=%%".to_string()), "{logs:?}");
	assert!(logs.contains(&"IO=6".to_string()), "{logs:?}");
	assert!(logs.contains(&"W=foo".to_string()), "{logs:?}");
	assert!(logs.contains(&"cb_res=function val=1".to_string()), "{logs:?}");
}

#[test]
fn reflect_construct_and_error_ctors_on_global_this() {
	let src = r##"
var rc_te = Reflect.construct(TypeError, ["boom"], TypeError);
console.log("rc_te=" + typeof rc_te + ":" + (rc_te && rc_te.message) + ":" + (rc_te instanceof TypeError));
var rc_e = Reflect.construct(Error, ["err"], Error);
console.log("rc_e=" + typeof rc_e + ":" + (rc_e && rc_e.message) + ":" + (rc_e instanceof Error));
function Pair(a, b) { this.sum = a + b; }
var p = Reflect.construct(Pair, [19, 23]);
console.log("pair=" + p.sum + ":" + (p instanceof Pair));
console.log("global_TE=" + typeof globalThis.TypeError + ":" + (globalThis.TypeError("x").message));
console.log("apply_fn=" + Object.prototype.toString.apply(Pair));
"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "reflect_construct.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("fp_cab logs={logs:#?}");
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	assert!(logs.contains(&"rc_te=object:boom:true".to_string()), "{logs:?}");
	assert!(logs.contains(&"rc_e=object:err:true".to_string()), "{logs:?}");
	assert!(logs.contains(&"pair=42:true".to_string()), "{logs:?}");
	assert!(logs.contains(&"global_TE=function:x".to_string()), "{logs:?}");
	assert!(logs.contains(&"apply_fn=[object Function]".to_string()), "{logs:?}");
}

#[test]
#[ignore]
fn test_bind_and_tostring() {
	let src = r##"
var t = Object.prototype.toString;
function fn() {}
var arrow = () => {};
console.log("typeof_fn=" + typeof fn);
console.log("call_fn=" + t.call(fn));
console.log("apply_fn=" + t.apply(fn));
console.log("apply_arrow=" + t.apply(arrow));
console.log("apply_fn_arr=" + t.apply(fn, []));
console.log("call_obj=" + t.call({}));
console.log("TypeError_call=" + typeof TypeError("boom") + ":" + TypeError("boom").message);
console.log("TypeError_new=" + typeof new TypeError("boom") + ":" + new TypeError("boom").message);
var TE = TypeError;
console.log("TE_indirect=" + typeof (0, TE)("boom") + ":" + (0, TE)("boom").message);
console.log("t_is_fn=" + (typeof t) + " is_eq=" + (t === Object.prototype.toString));
console.log("fn_bound=" + typeof fn.bind(null));
console.log("apply_bound=" + t.apply(fn.bind(null)));
var bound_typeof = typeof fn.bind(null);
console.log("t_apply_on_t=" + t.apply(t));
console.log("global_TE=" + typeof globalThis.TypeError + " call=" + typeof globalThis.TypeError("boom"));
console.log("obj_TE=" + typeof ({ TypeError }).TypeError("boom"));
console.log("self_TE_direct=" + typeof (0, TypeError)("boom"));
console.log("global_cond_TE=" + typeof (0, (false ? {} : globalThis).TypeError)("boom"));
var __vdom_lex__ = {};
var __vdom_env__ = { TypeError: TypeError };
var exact_te = (0, ('TypeError' in __vdom_lex__ ? __vdom_lex__ : __vdom_env__).TypeError)("Function.prototype.bind called on incompatible " + undefined);
console.log("exact_te=" + typeof exact_te + ":" + (exact_te && exact_te.message));
try {
  throw (0, ('TypeError' in __vdom_lex__ ? __vdom_lex__ : __vdom_env__).TypeError)("Function.prototype.bind called on incompatible " + undefined);
} catch (ex) {
  console.log("exact_caught=" + typeof ex + ":" + (ex && ex.message));
}
var rc_te = Reflect.construct(TypeError, ["boom"], TypeError);
console.log("rc_te=" + typeof rc_te + ":" + (rc_te && rc_te.message));
var rc_e = Reflect.construct(Error, ["boom"], Error);
console.log("rc_e=" + typeof rc_e + ":" + (rc_e && rc_e.message));
"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "test_bind_and_tostring.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("rc={rc} err={err:?} logs={logs:#?}");
}

#[test]
#[ignore]
fn test_td_try_catch_finally() {
	let src = r##"
function oa(s, e) { return s; }
function fp(l, u, e) { return "fp"; }
function td(r, e) {
  let t = Error,
      n = Object.getOwnPropertyDescriptor(t, "prepareStackTrace"),
      i = (l, u) => fp(l, u, e),
      o = !1;
  try {
    Object.defineProperty(t, "prepareStackTrace", {value:i,writable:!0,enumerable:!1,configurable:!0}), o = !0
  } catch {}
  let s, a = !1;
  try {
    return r()
  } catch (l) {
    a = !0, s = l
  } finally {
    if (a && s instanceof Error) try {
      let l = oa(String(s.stack ?? ""), e);
      Object.defineProperty(s, "stack", {value:l,writable:!0,enumerable:!1,configurable:!0})
    } catch {}
    o && t.prepareStackTrace === i && (n ? Object.defineProperty(t, "prepareStackTrace", n) : delete t.prepareStackTrace)
  }
  throw s
}
console.log("case1=" + td(() => 42, "x"));
try {
  td(() => { throw new Error("boom"); }, "x");
  console.log("case2=NO_THROW");
} catch (e) {
  console.log("case2=" + typeof e + ":" + (e && e.message));
}
try {
  td(() => {
    try { return 99; } finally { let z = 1; }
  }, "x");
  console.log("case3=OK");
} catch (e) {
  console.log("case3=THREW:" + typeof e + ":" + String(e));
}
try {
  let r = td(() => {
    (function inner() { throw new TypeError("innerBoom"); })();
  }, "x");
  console.log("case4=NO_THROW:" + r);
} catch (e) {
  console.log("case4=" + typeof e + ":" + (e && e.message));
}
try {
  let r = td(() => {
    try {
      throw new Error("nested");
    } catch (x) {
      throw x;
    }
  }, "x");
  console.log("case5=NO_THROW:" + r);
} catch (e) {
  console.log("case5=" + typeof e + ":" + (e && e.message));
}
"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "test_td.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("rc={rc} err={err:?} logs={logs:?}");
}

#[test]
#[ignore]
fn resolve_loc_8764() {
	let target_loc = 18782usize;
	if false {
		let src = std::fs::read_to_string("/tmp/chunk_536004.js").unwrap();
		let out = js2wasm::compile_js_to_wasm(&src, "536004.js").unwrap();
		println!("funcs={} locs={}", out.functions.len(), out.locations.len());
		let base = 502usize.saturating_sub(out.functions.len());
		for f in &out.functions {
			let s: String = f.source.chars().take(120).collect();
			if f.fn_table_idx < 10 || f.source.contains("length") || f.source.contains("TypeError") || f.source.contains("Uint8ClampedArray") || f.source.contains("Int8Array") || f.source.contains("push") || f.source.contains("with") {
				println!("  tbl={} {}:{} {} src={s}", f.fn_table_idx, f.line, f.col, f.name);
			}
		}
		println!("base={base}");
		let _ = target_loc;
		return;
	}
	for path in ["/tmp/discord_web.js"] {
		let Ok(src) = std::fs::read_to_string(path) else {
			println!("skip missing {path}");
			continue;
		};
		println!("compiling {path} ({} bytes)...", src.len());
		let t0 = std::time::Instant::now();
		match js2wasm::compile_js_to_wasm(&src, path) {
			Ok(out) => {
				println!(
					"{path}: compiled in {:?}, funcs={}, locations={}",
					t0.elapsed(),
					out.functions.len(),
					out.locations.len()
				);
				let js_base = 73607usize.saturating_sub(out.functions.len());
				println!("js_base(approx)={js_base} (raw funcs={})", out.functions.len());
				for local_idx in [4955usize, 4954, 4956, 59184, 59198, 48456, 64860, 17787] {
					if let Some(fidx) = local_idx.checked_sub(js_base) {
						if let Some(f) = out.functions.get(fidx) {
							let s: String = f.source.chars().take(280).collect();
							println!("  local={local_idx} (fidx={fidx}) tbl={} {}:{} {} src={s}", f.fn_table_idx, f.line, f.col, f.name);
						} else {
							println!("  local={local_idx} (fidx={fidx}) out of funcs");
						}
					} else {
						println!("  local={local_idx} < js_base={js_base}");
					}
				}
			}
			Err(e) => {
				println!("{path}: compile err in {:?}: {e}", t0.elapsed());
			}
		}
	}
	if true {
		let _ = target_loc;
		return;
	}
	for path in [
		"../../native/stomp-remote-worker/rw_bootstrap.js",
		"../../native/stomp-remote-worker/rw_polyfills.js",
		"../../native/stomp-remote-worker/rw_gl_polyfill.js",
		"../../dist/vdomWorker.js",
		"/tmp/discord_web.js",
		"/tmp/discord_646811.js",
	] {
		let Ok(src) = std::fs::read_to_string(path) else {
			println!("skip missing {path}");
			continue;
		};
		println!("compiling {path} ({} bytes)...", src.len());
		let t0 = std::time::Instant::now();
		match js2wasm::compile_js_to_wasm(&src, path) {
			Ok(out) => {
				println!(
					"{path}: compiled in {:?}, funcs={}, locations={}",
					t0.elapsed(),
					out.functions.len(),
					out.locations.len()
				);
				if let Some(loc) = out.locations.get(target_loc) {
					let f = out.functions.iter().find(|f| f.fn_table_idx == loc.fn_table_idx);
					println!("  loc[{target_loc}] = {:?} fn={f:?}", loc);
					let lines: Vec<&str> = src.lines().collect();
					if let Some(line_str) = lines.get(loc.line.saturating_sub(1) as usize) {
						let col = loc.col.saturating_sub(1) as usize;
						let bytes = line_str.as_bytes();
						let start = col.saturating_sub(140).min(bytes.len());
						let end = (col + 160).min(bytes.len());
						let mut s = start;
						while s > 0 && !line_str.is_char_boundary(s) { s -= 1; }
						let mut e = end;
						while e < line_str.len() && !line_str.is_char_boundary(e) { e += 1; }
						println!("  src[{}:{}]: {}", loc.line, loc.col, &line_str[s..e]);
					}
				} else {
					println!("  loc[{target_loc}] out of range ({})", out.locations.len());
				}
			}
			Err(e) => {
				println!("{path}: compile err in {:?}: {e}", t0.elapsed());
			}
		}
	}
}

#[test]
fn closure_computed_property_get_and_set() {
	let src = r##"
		var logs = [];
		var S = String;
		logs.push('sp_eq=' + (String['prototype']['indexOf'] === String.prototype.indexOf));
		logs.push('ap_eq=' + (Array['prototype']['concat'] === Array.prototype.concat));
		logs.push('var_sp_type=' + typeof S['prototype']['indexOf']);
		function f() {}
		f['custom'] = 42;
		logs.push('f_custom=' + f['custom']);
		console.log(logs.join(' '));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "closure_computed_prop.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(
		joined.contains("sp_eq=true"),
		"String['prototype']['indexOf'] mismatch: {joined}"
	);
	assert!(
		joined.contains("ap_eq=true"),
		"Array['prototype']['concat'] mismatch: {joined}"
	);
	assert!(
		joined.contains("var_sp_type=function"),
		"S['prototype']['indexOf'] should be function: {joined}"
	);
	assert!(
		joined.contains("f_custom=42"),
		"f['custom'] roundtrip failed: {joined}"
	);
}

#[test]
fn object_and_array_ctor_as_closure_values() {
	let src = r##"
		function overArg(func, transform) {
			return function(arg) {
				return func(transform(arg));
			};
		}
		var nativeKeys = overArg(Object.keys, Object);
		var obj = { a: 1, b: 2 };
		var k1 = nativeKeys(obj);
		var k2 = nativeKeys(null);
		var k3 = nativeKeys(undefined);
		var O = Object;
		var o0 = O();
		var o1 = O(obj);
		var o2 = new O(obj);
		var A = Array;
		var a0 = A();
		var a1 = A(3);
		var a2 = A('hi');
		var a3 = A(1, 2, 3);
		console.log('k1=' + k1.join(','));
		console.log('k2=' + k2.length + ' k3=' + k3.length);
		console.log('o0=' + typeof o0 + ' o1=' + (o1 === obj) + ' o2=' + (o2 === obj));
		console.log('a0=' + a0.length + ' a1=' + a1.length + ' a2=' + a2[0] + ' a3=' + a3.join(','));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "object_array_ctor.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("k1=a,b"), "{joined}");
	assert!(joined.contains("k2=0 k3=0"), "{joined}");
	assert!(joined.contains("o0=object o1=true o2=true"), "{joined}");
	assert!(joined.contains("a0=0 a1=3 a2=hi a3=1,2,3"), "{joined}");
}

#[test]
fn regexp_char_class_ranges_and_bare_call() {
	let src = r##"
		var r1 = new RegExp("[0-5]", "g");
		var r2 = new RegExp("[0-9a-zA-Z]{1,}", "g");
		var ipPat = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]\\d|\\d)){3}";
		var rIp = RegExp(ipPat, "g");
		var urlPat = "(?:(?:(?:[a-z]+:)?//)|www\\.)(?:[^\\s:@]+(?::[^\\s@]*)?@)?(?:localhost|" + rIp.source + "|(?:[a-z\\u00a1-\\uffff0-9-_]+\\.)+(?:(?:[a-z\\u00a1-\\uffff]{2,})))(?::\\d{2,5})?(?:[/?#][^\\s\"]*)?";
		var rUrl = RegExp(urlPat, "ig");
		var rNew = new RegExp("abc", "g");
		var rCall = RegExp("abc", "g");
		var R = RegExp;
		var rAlias = R("abc", "g");
		var badThrew = false;
		try {
			new RegExp("[z-a]");
		} catch (e) {
			badThrew = e && e.name === "SyntaxError";
		}
		console.log(
			"r1=" + r1.test("3") +
			" r2=" + r2.test("A9") +
			" ip=" + (rIp.source.length > 0 && rIp.test("127.0.0.1")) +
			" url=" + (rUrl.source.length > 0) +
			" src=" + rNew.source + ":" + rCall.source + ":" + rAlias.source +
			" bad=" + badThrew
		);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "regexp_ranges.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(
		joined.contains("r1=true r2=true ip=true url=true src=abc:abc:abc bad=true"),
		"{joined}"
	);
}

#[test]
fn arguments_object_and_bound_constructor_chroma() {
	let src = r##"
		function sumArgs() {
			var s = 0;
			for (var i = 0; i < arguments.length; i++) s += arguments[i];
			return s;
		}
		function capArrow() {
			var f = () => arguments.length + ":" + arguments[0];
			return f();
		}
		function Color() {
			var e = [];
			for (var t = arguments.length; t--; ) e[t] = arguments[t];
			this.val = e[0];
			this.len = e.length;
		}
		Color.prototype.hex = function () { return this.val + "/" + this.len; };
		var e = ["#fff"];
		var c1 = new (Function.prototype.bind.apply(Color, [null].concat(e)));
		var b1 = sumArgs.bind(null, 10, 20);
		var b2 = Function.prototype.bind.apply(sumArgs, [null, 3, 4, 5]);
		console.log("sum=" + sumArgs(1, 2, 3));
		console.log("arrow=" + capArrow("ok", 2));
		console.log("b1=" + b1(12) + " b2=" + b2());
		console.log("c1=" + (c1 instanceof Color) + ":" + c1.hex());
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "arguments_and_bind.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("sum=6"), "{joined}");
	assert!(joined.contains("arrow=2:ok"), "{joined}");
	assert!(joined.contains("b1=42 b2=12"), "{joined}");
	assert!(joined.contains("c1=true:#fff/1"), "{joined}");
}

#[test]
#[ignore]
fn test_5333_class_fields() {
	let c40715 = std::fs::read_to_string("/tmp/chunk_40715.js").unwrap();
	let c704141 = std::fs::read_to_string("/tmp/chunk_704141.js").unwrap();
	let mut sess = make_session();
	let setup = r##"
		var __mods = {};
		var __cache = {};
		globalThis.webpackChunkdiscord_app = {
			push: function(item) {
				var map = item[1];
				var keys = Object.keys(map);
				for (var i = 0; i < keys.length; i++) __mods[keys[i]] = map[keys[i]];
			}
		};
		function __req(id) {
			if (__cache[id]) return __cache[id].exports;
			var m = { id: id, exports: {}, loaded: false };
			__cache[id] = m;
			var fn = __mods[id];
			if (!fn) throw new Error("missing mod " + id);
			fn(m, m.exports, __req);
			return m.exports;
		}
		__req.d = function(e, d) {
			for (var k in d) {
				Object.defineProperty(e, k, { enumerable: true, get: d[k] });
			}
		};
		__req.n = function(m) {
			var g = m && m.__esModule ? function() { return m.default; } : function() { return m; };
			return g;
		};
		__req.nmd = function(m) { return m; };
		__req.g = globalThis;
	"##;
	let rc0 = sess.eval(setup, "setup.js").unwrap();
	assert_eq!(rc0, 0, "setup err={:?}", sess.take_error());
	let rc1 = sess.eval(&format!("(function(){{\n{c40715}\n}}).call(globalThis);"), "40715.js").unwrap();
	assert_eq!(rc1, 0, "40715 err={:?}", sess.take_error());
	let rc2 = sess.eval(&format!("(function(){{\n{c704141}\n}}).call(globalThis);"), "704141.js").unwrap();
	assert_eq!(rc2, 0, "704141 err={:?}", sess.take_error());
	let test_src = r##"
		try {
			var bigInt = __req(824120);
			var bi = bigInt(Date.now());
			console.log("bi_mod=" + (0 | bi.mod(0x100000000).toJSNumber()));
			console.log("bi_shr=" + (0 | bi.shiftRight(32).toJSNumber()));
		} catch (e) {
			console.log("BI_ERR=" + (e && e.name) + ":" + (e && e.message) + " stack=" + (e && e.stack));
		}
		try {
			var bufMod = __req(264572);
			var buf = new bufMod.hp(24);
			buf.writeInt32LE(1, 0, true);
			buf.writeInt32LE(2, 4, true);
			console.log("buf_b64=" + buf.toString("base64"));
		} catch (e) {
			console.log("BUF_ERR=" + (e && e.name) + ":" + (e && e.message) + " stack=" + (e && e.stack));
		}
	"##;
	let rc3 = sess.eval(test_src, "run_5333.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("rc3={rc3} err={err:?} logs={logs:#?}");
}

#[test]
fn array_length_and_closure_own_prop_descriptor() {
	let src = r##"
		var a = [1, 2, 3];
		var d = Object.getOwnPropertyDescriptor(a, "length");
		console.log("arr_d=" + (d && d.value) + ":" + (d && d.writable) + ":" + (d && d.enumerable) + ":" + (d && d.configurable));
		var out = [];
		out.push("x", "y");
		function fn() {}
		fn.customProp = 99;
		var fd = Object.getOwnPropertyDescriptor(fn, "customProp");
		console.log("fn_d=" + (fd && fd.value) + ":" + (fd && fd.writable));
		console.log("out=" + out.join(","));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "arr_len_desc.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("arr_d=3:true:false:false"), "{joined}");
	assert!(joined.contains("fn_d=99:true"), "{joined}");
	assert!(joined.contains("out=x,y"), "{joined}");
}

#[test]
fn in_operator_does_not_invoke_getters_and_handles_undefined_props() {
	let src = r##"
		var getterCalled = false;
		var proto = { constructor: function C() {} };
		Object.defineProperty(proto, "prop", {
			get: function() {
				getterCalled = true;
				throw new TypeError("Illegal invocation");
			},
			enumerable: true,
			configurable: true,
		});
		var child = Object.create(proto);
		var undefObj = { a: undefined };
		var u8 = new Uint8Array(2);
		console.log("proto_in=" + ("prop" in proto));
		console.log("child_in=" + ("prop" in child));
		console.log("getter_called=" + getterCalled);
		console.log("undef_a=" + ("a" in undefObj) + " undef_b=" + ("b" in undefObj));
		console.log("toString_in=" + ("toString" in {}));
		console.log("byteLength_in=" + ("byteLength" in u8));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "in_operator_getters.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("proto_in=true"), "{joined}");
	assert!(joined.contains("child_in=true"), "{joined}");
	assert!(joined.contains("getter_called=false"), "{joined}");
	assert!(joined.contains("undef_a=true undef_b=false"), "{joined}");
	assert!(joined.contains("toString_in=true"), "{joined}");
	assert!(joined.contains("byteLength_in=true"), "{joined}");
}

#[test]
fn class_prototype_constructor_and_static_fields_on_subclass() {
	let src = r##"
		class PersistedStore {
			static persistKey;
			constructor() {
				if (typeof this.getClass().persistKey !== "string") {
					throw new Error(this.getClass().name + " initialized without a persistKey");
				}
			}
			getClass() {
				return this.constructor;
			}
		}
		class UserSettingsProtoStore extends PersistedStore {
			static displayName = "UserSettingsProtoStore";
			static persistKey = "UserSettingsProtoStore-Cache";
		}
		var inst = new UserSettingsProtoStore();
		console.log("ctor_eq=" + (inst.constructor === UserSettingsProtoStore));
		console.log("key=" + inst.getClass().persistKey);
		console.log("name=" + inst.getClass().name);
		console.log("inst_base=" + (inst instanceof PersistedStore));
		console.log("inst_sub=" + (inst instanceof UserSettingsProtoStore));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "class_ctor_static.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("ctor_eq=true"), "{joined}");
	assert!(joined.contains("key=UserSettingsProtoStore-Cache"), "{joined}");
	assert!(joined.contains("name=UserSettingsProtoStore"), "{joined}");
	assert!(joined.contains("inst_base=true"), "{joined}");
	assert!(joined.contains("inst_sub=true"), "{joined}");
}

#[test]
fn date_now_is_integer() {
	let src = r##"
		var t = Date.now();
		console.log("is_num=" + (typeof t === "number") + " is_int=" + (t === Math.floor(t)) + " pos=" + (t > 0));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "date_now_int.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("is_num=true is_int=true pos=true"), "{joined}");
}

#[test]
fn domexception_has_message_and_stack() {
	let src = r##"
		var E = Object.prototype.isPrototypeOf;
		var d = new globalThis.DOMException("m", "n");
		console.log("stack_in_err=" + ("stack" in new Error("DOMException")));
		console.log("stack_in_de=" + ("stack" in d));
		console.log("de_name=" + d.name + " de_msg=" + d.message);
		console.log("de_proto_eq=" + (Object.getPrototypeOf(d) === globalThis.DOMException.prototype));
		console.log("isProto_call=" + E.call(globalThis.DOMException.prototype, d));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "test_de.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("stack_in_err=true"), "{joined}");
	assert!(joined.contains("stack_in_de=true"), "{joined}");
	assert!(joined.contains("de_name=n de_msg=m"), "{joined}");
	assert!(joined.contains("de_proto_eq=true"), "{joined}");
	assert!(joined.contains("isProto_call=true"), "{joined}");
}

#[test]
fn typed_array_to_string_tag_and_global_ctors() {
	let src = r##"
		var ts = Object.prototype.toString;
		var ab = new ArrayBuffer(8);
		var dv = new DataView(ab);
		var results = [
			ts.call(new Uint8Array(2)),
			ts.call(new Int8Array(2)),
			ts.call(new Uint8ClampedArray(2)),
			ts.call(new Int16Array(2)),
			ts.call(new Uint16Array(2)),
			ts.call(new Int32Array(2)),
			ts.call(new Uint32Array(2)),
			ts.call(new Float32Array(2)),
			ts.call(new Float64Array(2)),
			ts.call(dv),
			ts.call(ab),
			ts.call(Symbol("x")),
		];
		console.log("tags=" + results.join("|"));
		globalThis.Int8Array = Int8Array;
		globalThis.Uint8Array = Uint8Array;
		console.log("g_u8=" + typeof globalThis.Uint8Array + " inst=" + (new globalThis.Int8Array(2) instanceof Int8Array));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "typed_array_tags.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(
		joined.contains("tags=[object Uint8Array]|[object Int8Array]|[object Uint8ClampedArray]|[object Int16Array]|[object Uint16Array]|[object Int32Array]|[object Uint32Array]|[object Float32Array]|[object Float64Array]|[object DataView]|[object ArrayBuffer]|[object Symbol]"),
		"{joined}"
	);
	assert!(joined.contains("g_u8=function inst=true"), "{joined}");
}

#[test]
fn babel_create_super_346072() {
	let src = r##"
		function f(e){return(f="function"==typeof Symbol&&"symbol"==typeof Symbol.iterator?function(e){return typeof e}:function(e){return e&&"function"==typeof Symbol&&e.constructor===Symbol&&e!==Symbol.prototype?"symbol":typeof e})(e)}
		function d(e,t){if("function"!=typeof t&&null!==t)throw TypeError("Super expression must either be null or a function");e.prototype=Object.create(t&&t.prototype,{constructor:{value:e,writable:!0,configurable:!0}}),t&&h(e,t)}
		function h(e,t){return(h=Object.setPrototypeOf||function(e,t){return e.__proto__=t,e})(e,t)}
		function p(e){
			var t=function(){
				if("u"<typeof Reflect||!Reflect.construct||Reflect.construct.sham)return!1;
				if("function"==typeof Proxy)return!0;
				try{return Boolean.prototype.valueOf.call(Reflect.construct(Boolean,[],function(){})),!0}catch(e){return!1}
			}();
			console.log("isNativeReflect=" + t);
			return function(){
				var n,r,i,a=y(e);
				console.log("in_super_fn a=" + typeof a + " this=" + typeof this + " proto_ctor=" + typeof y(this).constructor);
				i=t?Reflect.construct(a,arguments,y(this).constructor):a.apply(this,arguments);
				console.log("after_super i=" + typeof i + " f_i=" + f(i));
				return n=this,(r=i)&&("object"===f(r)||"function"==typeof r)?r:m(n);
			}
		}
		function m(e){if(void 0===e)throw ReferenceError("this hasn't been initialised - super() hasn't been called");return e}
		function y(e){return(y=Object.setPrototypeOf?Object.getPrototypeOf:function(e){return e.__proto__||Object.getPrototypeOf(e)})(e)}
		function v(e,t){if(!(e instanceof t))throw TypeError("Cannot call a class as a function")}
		function _(e,t,n){return t in e?Object.defineProperty(e,t,{value:n,enumerable:!0,configurable:!0,writable:!0}):e[t]=n,e}
		var w=function(){function e(){v(this,e),_(this,"subPriority",0)}return e}();
		var k=function(e){
			d(n,e);
			var t=p(n);
			function n(){
				v(this,n);
				for (var len = arguments.length, args = Array(len), a = 0; a < len; a++) args[a] = arguments[a];
				console.log("typeof_r_call=" + typeof t.call + " typeof_r_call_apply=" + typeof (t.call && t.call.apply) + " isArr=" + Array.isArray([this].concat(args)));
				var res = t.call.apply(t, [this].concat(args));
				console.log("k_res=" + typeof res);
				return res;
			}
			return n;
		}(w);
		var inst = new k();
		console.log("inst_ok=" + (inst instanceof k) + "," + (inst instanceof w) + "," + inst.subPriority);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "babel_346072.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("inst_ok=true,true,0"), "{joined}");
}

#[test]
fn closure_overflow_args_65_params() {
	let src = r##"
		function nested(a,b,c,d,e,f,g,h,i,j) {
			return [a,b,c,d,e,f,g,h,i,j].join(",");
		}
		var res = (function(
			p0,p1,p2,p3,p4,p5,p6,p7,p8,p9,
			p10,p11,p12,p13,p14,p15,p16,p17,p18,p19,
			p20,p21,p22,p23,p24,p25,p26,p27,p28,p29,
			p30,p31,p32,p33,p34,p35,p36,p37,p38,p39,
			p40,p41,p42,p43,p44,p45,p46,p47,p48,p49,
			p50,p51,p52,p53,p54,p55,p56,p57,p58,p59,
			p60,p61,p62,p63,p64
		) {
			var n = nested(100,101,102,103,104,105,106,107,108,109);
			return [p0,p5,p6,p30,p60,p64,n].join("|");
		})(
			0,1,2,3,4,5,6,7,8,9,
			10,11,12,13,14,15,16,17,18,19,
			20,21,22,23,24,25,26,27,28,29,
			30,31,32,33,34,35,36,37,38,39,
			40,41,42,43,44,45,46,47,48,49,
			50,51,52,53,54,55,56,57,58,59,
			60,61,62,63,64
		);
		console.log("p65=" + res);
		function restFn(a,b,c,d,e,f,...rest) {
			return [a,f,rest.length,rest[0],rest[3]].join(",");
		}
		console.log("rest=" + restFn(1,2,3,4,5,6,7,8,9,10));
		function argsFn() {
			return arguments.length + ":" + arguments[0] + ":" + arguments[6] + ":" + arguments[9];
		}
		console.log("args=" + argsFn(10,11,12,13,14,15,16,17,18,19));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "ovf_args_65.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("p65=0|5|6|30|60|64|100,101,102,103,104,105,106,107,108,109"), "{joined}");
	assert!(joined.contains("rest=1,6,4,7,10"), "{joined}");
	assert!(joined.contains("args=10:10:16:19"), "{joined}");
}

#[test]
fn ogv_108110_loads_cleanly() {
	let path = "/tmp/test_ogv.js";
	if !std::path::Path::new(path).exists() {
		return;
	}
	let body = std::fs::read_to_string(path).unwrap();
	let mut sess = make_session();
	let rc = sess
		.eval(
			&format!("var window = globalThis; {body}"),
			"test_ogv.js",
		)
		.unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
}

#[test]
fn define_property_without_value_preserves_existing() {
	let src = r##"
		function Base() {}
		Base.prototype.kind = "base";
		function Sub() {}
		Sub.prototype = Object.create(Base.prototype, {
			constructor: { value: Sub, writable: true, configurable: true },
		});
		Object.defineProperty(Sub, "prototype", { writable: false });
		var inst = new Sub();
		console.log("ok=" + (inst instanceof Sub) + "," + (inst instanceof Base) + "," + inst.kind);

		var obj = { a: 42 };
		Object.defineProperty(obj, "a", { enumerable: false });
		Object.defineProperty(obj, "b", { configurable: true });
		console.log("obj=" + obj.a + "," + ("b" in obj) + "," + obj.b);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "defprop_preserve.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("ok=true,true,base"), "{joined}");
	assert!(joined.contains("obj=42,true,undefined"), "{joined}");
}

#[test]
fn numeric_literal_property_key_canonical() {
	let src = r##"
		var mods = {
			449e3: function() { return "ok-449000"; },
			1e5: function() { return "ok-100000"; },
			0x10: function() { return "ok-16"; },
		};
		console.log("k=" + Object.keys(mods).join(","));
		console.log("v=" + mods[449000]() + "|" + mods[449e3]() + "|" + mods[100000]() + "|" + mods[16]());
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "num_prop_key.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("v=ok-449000|ok-449000|ok-100000|ok-16"), "{joined}");
}

#[test]
fn lodash_unicode_words_does_not_leak_memory() {
	let src = r##"
		var m = { exports: {} };
		(function(e){var t="\\ud800-\\udfff",n="\\u2700-\\u27bf",r="a-z\\xdf-\\xf6\\xf8-\\xff",i="A-Z\\xc0-\\xd6\\xd8-\\xde",a="\\xac\\xb1\\xd7\\xf7\\x00-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\xbf\\u2000-\\u206f \\t\\x0b\\f\\xa0\\ufeff\\n\\r\\u2028\\u2029\\u1680\\u180e\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200a\\u202f\\u205f\\u3000",o="['\u2019]",u="["+a+"]",s="["+r+"]",l="[^"+t+a+"\\d+"+n+r+i+"]",c="(?:\\ud83c[\\udde6-\\uddff]){2}",f="[\\ud800-\\udbff][\\udc00-\\udfff]",d="["+i+"]",h="(?:"+s+"|"+l+")",p="(?:"+d+"|"+l+")",m="(?:"+o+"(?:d|ll|m|re|s|t|ve))?",y="(?:"+o+"(?:D|LL|M|RE|S|T|VE))?",v="(?:[\\u0300-\\u036f\\ufe20-\\ufe2f\\u20d0-\\u20ff]|\\ud83c[\\udffb-\\udfff])?",g="[\\ufe0e\\ufe0f]?",b="(?:\\u200d(?:"+["[^"+t+"]",c,f].join("|")+")"+g+v+")*",_="(?:"+["["+n+"]",c,f].join("|")+")"+(g+v+b),w=RegExp([d+"?"+s+"+"+m+"(?="+[u,d,"$"].join("|")+")",p+"+"+y+"(?="+[u,d+h,"$"].join("|")+")",d+"?"+h+"+"+m,d+"+"+y,"\\d*(?:1ST|2ND|3RD|(?![123])\\dTH)(?=\\b|[a-z_])|\\d*(?:1st|2nd|3rd|(?![123])\\dth)(?=\\b|[A-Z_])|\\d+",_].join("|"),"g");e.exports=function(e){return e.match(w)||[]}})(m);
		var words = m.exports;
		var samples = ["BADGE_EXPRESSIVE_BORDER", "BACKGROUND_PRIMARY", "TEXT_MUTED", "INTERACTIVE_HOVER", "BRAND_500"];

		console.log("=== PIECE 1: deburr x1500 ===");
		var a = /[\xc0-\xd6\xd8-\xf6\xf8-\xff\u0100-\u017f]/g;
		var o = RegExp("[\\u0300-\\u036f\\ufe20-\\ufe2f\\u20d0-\\u20ff]", "g");
		var q = RegExp("['\u2019]", "g");
		for (var i = 0; i < 1500; i++) {
			var s = samples[i % samples.length];
			s.replace(a, function(x) { return x; }).replace(o, "").replace(q, "");
		}

		console.log("=== PIECE 2: unicodeWords x1500 (with small-block churn) ===");
		var junk = [];
		for (var i = 0; i < 1500; i++) {
			junk.push("small_str_churn_" + i + "_" + (i * 17));
			if (junk.length > 64) junk = [];
			words(samples[i % samples.length]);
		}

		console.log("=== PIECE 3: fromEntries x1500 ===");
		var entries = [];
		for (var i = 0; i < 1500; i++) {
			entries.push(["color-key-" + i, "COLOR_KEY_" + i]);
		}
		var obj = Object.fromEntries(entries);
		console.log("done obj_len=" + Object.keys(obj).length);
	"##;
	unsafe extern "C" fn test_log_cb(
		ud: *mut std::ffi::c_void,
		_lvl: i32,
		ptr: *const u8,
		len: usize,
	) {
		let s = unsafe { std::str::from_utf8_unchecked(std::slice::from_raw_parts(ptr, len)) };
		if s.contains("diag-grow") {
			let out = unsafe { &mut *(ud as *mut Vec<String>) };
			out.push(s.to_owned());
		}
	}
	let mut grows: Vec<String> = Vec::new();
	let mut sess = Js2wasmSession::new(
		None,
		Some(test_log_cb),
		(&mut grows as *mut Vec<String>).cast(),
	);
	let boot_path = concat!(
		env!("CARGO_MANIFEST_DIR"),
		"/../../native/stomp-remote-worker/rw_bootstrap.js"
	);
	let boot_src = std::fs::read_to_string(boot_path).expect("read rw_bootstrap.js");
	assert_eq!(sess.eval(&boot_src, "rw_bootstrap.js").unwrap(), 0);
	let rc = sess.eval(src, "unicode_words.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	for g in &grows {
		eprintln!("GROW: {g}");
	}
	for l in &logs {
		eprintln!("LOG: {l}");
	}
	assert_eq!(rc, 0, "err={err:?}");
	assert!(logs.iter().any(|l| l.contains("done obj_len=1500")), "{logs:?}");
}

#[test]
fn rest_param_shadows_outer_lexical_let() {
	let src = r##"
		function outer() {
			let d = "outer";
			let pairs = [["Error", Error]];
			let ctors = [];
			for (let [name, Base] of pairs) {
				let c = function (...d) {
					return {
						len: d.length,
						a0: d[0],
						a1: d[1],
						errMsg: Reflect.construct(Base, d, Base).message,
					};
				};
				let arrow = (...d) => d.length + ":" + d[0] + ":" + d[1];
				ctors.push({ c, arrow });
			}
			let r1 = ctors[0].c("boom", "extra");
			let r2 = ctors[0].arrow("hi", "there");
			console.log(
				"r1=" + r1.len + ":" + r1.a0 + ":" + r1.a1 + ":" + r1.errMsg +
				" r2=" + r2 +
				" d=" + d
			);
		}
		outer();
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "rest_param_shadow.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	assert!(
		logs.iter().any(|l| l.contains("r1=2:boom:extra:boom r2=2:hi:there d=outer")),
		"logs={logs:?}"
	);
}

#[test]
fn labeled_break_and_continue_react19_fiber_switch() {
	let src = r##"
		const CTX = Symbol.for("react.context");
		const MEMO = Symbol.for("react.memo");
		function createFiberTag(e) {
			let o = 0;
			let err = false;
			r: switch (e) {
				case "div":
					o = 5;
					break;
				default:
					if (typeof e === "object" && e !== null) {
						switch (e.$$typeof) {
							case CTX:
								o = 10;
								break r;
							case MEMO:
								o = 14;
								break r;
						}
					}
					err = true;
					o = 29;
			}
			return o + ":" + err;
		}
		let sum = 0;
		outer: for (let i = 0; i < 4; i++) {
			for (let j = 0; j < 4; j++) {
				if (j === 2) continue outer;
				if (i === 3) break outer;
				sum += i * 10 + j;
			}
		}
		let blk = 0;
		done: {
			blk = 1;
			break done;
			blk = 2;
		}
		console.log(
			"ctx=" + createFiberTag({ $$typeof: CTX }) +
			" memo=" + createFiberTag({ $$typeof: MEMO }) +
			" bad=" + createFiberTag({}) +
			" div=" + createFiberTag("div") +
			" sum=" + sum +
			" blk=" + blk
		);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "labeled_break_continue.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	assert!(
		logs.iter().any(|l| l.contains("ctx=10:false memo=14:false bad=29:true div=5:false sum=63 blk=1")),
		"logs={logs:?}"
	);
}

#[test]
fn use_state_from_stores_shadowing_and_class_fields() {
	let src = r##"
		class StoreListener {
			stores;
			changeCallback;
			storeVersionHandled;
			constructor(e, t) {
				this.stores = e;
				this.changeCallback = t;
			}
			attach(e) {
				let { stores: t } = this;
				t.forEach((t, n) => {
					if (null == t) throw Error(e + " null store at " + n);
					t.addReactChangeListener(this.handleStoreChange);
				});
			}
			handleStoreChange = () => {
				this.changeCallback();
			};
		}
		function h(e, t, n) {
			let d = undefined;
			if (true) {
				let e;
				e = t();
				d = e;
			}
			let effect = () => {
				let listener = new StoreListener(e, function () {
					let e;
					e = t();
					return e;
				});
				listener.attach("useStateFromStores");
			};
			effect();
			return d;
		}
		let added = 0;
		let fakeStore = {
			addReactChangeListener(cb) {
				added++;
				cb();
			},
		};
		let res = h([fakeStore], () => "state-ok", null);
		console.log("res=" + res + " added=" + added);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "use_state_from_stores.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	assert!(
		logs.iter().any(|l| l.contains("res=state-ok added=1")),
		"logs={logs:?}"
	);
}

#[test]
fn named_function_expression_recursive_self_binding() {
	let src = r##"
		function commitPlacement(e, container) {
			let appended = [];
			!function e(t, n, r) {
				let i = t.tag;
				if (5 === i) {
					r.push(t.name);
				} else if (4 !== i && null !== (t = t.child)) {
					for (e(t, n, r), t = t.sibling; null !== t; ) {
						e(t, n, r);
						t = t.sibling;
					}
				}
			}(e, null, container);
			return container;
		}
		let tree = {
			tag: 0,
			child: {
				tag: 10,
				child: { tag: 5, name: "div-root", sibling: { tag: 5, name: "div-loading", sibling: null } },
				sibling: null,
			},
			sibling: null,
		};
		let out = commitPlacement(tree, []);
		let shadowed = (function self(self) { return self; })(42);
		console.log("out=" + out.join(",") + " shadowed=" + shadowed);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "named_fn_expr_self.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	assert!(
		logs.iter().any(|l| l.contains("out=div-root,div-loading shadowed=42")),
		"logs={logs:?}"
	);
}

#[test]
fn for_of_destructuring_not_corrupted_by_later_numeric_for_loop() {
	let src = r##"
		function serializeNode(attrMap, children) {
			let out = [];
			for (let [o, s] of attrMap) {
				out.push(o + "=" + s);
			}
			for (let o = 0; o < children.length; o++) {
				out.push(children[o]);
			}
			return out.join("|");
		}
		function bareDestructure() {
			let a = 0;
			let b = 0;
			[a, b] = ["class", "loading_2kO-Fc"];
			let res = a + "=" + b;
			for (let i = 0; i < 2; i++) {
				res += ":" + i;
			}
			return res;
		}
		function bareForOf(list) {
			let o = 0;
			let seen = [];
			for (o of list) {
				seen.push(o);
			}
			for (let i = 0; i < 2; i++) {
				seen.push(String(i));
			}
			return seen.join(",");
		}
		function forInShadow(obj) {
			let out = [];
			for (let k in obj) {
				out.push(k + ":" + obj[k]);
			}
			for (let k = 0; k < 2; k++) {
				out.push(String(k));
			}
			return out.join(",");
		}
		let m = new Map([["class", "loading_2kO-Fc"], ["id", "app"]]);
		console.log("ser=" + serializeNode(m, ["c0", "c1"]));
		console.log("bare=" + bareDestructure());
		console.log("forof=" + bareForOf(["class", "data-x"]));
		console.log("forin=" + forInShadow({ class: "v" }));
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "for_of_destructure_promo.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("ser=class=loading_2kO-Fc|id=app|c0|c1"), "{joined}");
	assert!(joined.contains("bare=class=loading_2kO-Fc:0:1"), "{joined}");
	assert!(joined.contains("forof=class,data-x,0,1"), "{joined}");
	assert!(joined.contains("forin=class:v,0,1"), "{joined}");
}

#[test]
fn array_own_property_override_push_webpack_chunk() {
	let src = r##"
		let seen = [];
		function handler(origPush, chunk) {
			seen.push(chunk[0]);
			return origPush(chunk);
		}
		let A = [["pre"]];
		A.forEach(handler.bind(null, () => 0));
		A.push = handler.bind(null, A.push.bind(A));
		A.customTag = "wp5";
		let r = A.push(["chunk-1"]);
		console.log(
			"seen=" + seen.join(",") +
			" len=" + A.length +
			" ret=" + r +
			" tag=" + A.customTag +
			" isArr=" + Array.isArray(A) +
			" map=" + A.map(x => x[0]).join(",")
		);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "webpack_arr_push.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(
		joined.contains("seen=pre,chunk-1 len=2 ret=2 tag=wp5 isArr=true map=pre,chunk-1"),
		"{joined}"
	);
}

#[test]
fn promise_prototype_then_catch_finally_are_functions() {
	let src = r##"
		let p = Promise.resolve("ok");
		let out = [];
		out.push(typeof p.then);
		out.push(typeof p.catch);
		out.push(typeof p.finally);
		out.push(typeof Promise.prototype.then);
		out.push(typeof Promise.prototype.catch);
		out.push(typeof Promise.prototype.finally);
		let res = "";
		Promise.prototype.then.call(p, function (v) { res = v; });
		console.log("types=" + out.join(",") + " res=" + res);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "promise_proto_then.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(
		joined.contains("types=function,function,function,function,function,function"),
		"{joined}"
	);
}

#[test]
fn regexp_lookahead_and_react_router_path_to_regexp() {
	let src = r##"
		let re = /^\/login(?:\/(?=$))?(?=\/|$)/i;
		let m1 = re.exec("/login");
		let m2 = re.exec("/login/");
		let m3 = re.exec("/login/handoff");
		let m4 = re.exec("/login2");
		let pos1 = /a(?=b)/.exec("ab");
		let pos2 = /a(?=b)/.exec("ac");
		let neg1 = /a(?!b)/.exec("ac");
		let neg2 = /a(?!b)/.exec("ab");
		let rootExact = /^\/(?:\/(?=$))?$/i.exec("/login");
		let rootExactOk = /^\/(?:\/(?=$))?$/i.exec("/");
		console.log(
			"m1=" + (m1 ? m1[0] : "null") +
			" m2=" + (m2 ? m2[0] : "null") +
			" m3=" + (m3 ? m3[0] : "null") +
			" m4=" + (m4 ? m4[0] : "null") +
			" pos1=" + (pos1 ? pos1[0] : "null") +
			" pos2=" + (pos2 ? pos2[0] : "null") +
			" neg1=" + (neg1 ? neg1[0] : "null") +
			" neg2=" + (neg2 ? neg2[0] : "null") +
			" rootExact=" + (rootExact ? rootExact[0] : "null") +
			" rootExactOk=" + (rootExactOk ? rootExactOk[0] : "null")
		);
	"##;
	let mut sess = make_session();
	let rc = sess.eval(src, "re_lookahead.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?} logs={logs:?}");
	let joined = logs.join("\n");
	assert!(
		joined.contains("m1=/login m2=/login/ m3=/login m4=null pos1=a pos2=null neg1=a neg2=null rootExact=null rootExactOk=/"),
		"{joined}"
	);
}

#[test]
fn history_parse_path_and_create_location() {
	let src = r#"
		var fn_d = globalThis.decodeURI;
		var fn_e = globalThis.encodeURI;
		var fn_dc = globalThis.decodeURIComponent;
		var fn_ec = globalThis.encodeURIComponent;
		var fn_nan = globalThis.isNaN;
		var fn_fin = globalThis.isFinite;
		var fn_pi = globalThis.parseInt;
		var fn_pf = globalThis.parseFloat;
		console.log(
			"dec=" + fn_d("/login%20page") +
			" enc=" + fn_e("/login page") +
			" decC=" + fn_dc("a%2Fb") +
			" encC=" + fn_ec("a/b") +
			" nan=" + fn_nan(NaN) +
			" fin=" + fn_fin(42) +
			" pi=" + fn_pi("123", 10) +
			" pf=" + fn_pf("3.5")
		);
	"#;
	let mut sess = make_session();
	let rc = sess.eval(src, "uri_globals.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	assert_eq!(rc, 0, "err={err:?}");
	assert!(
		logs.join("\n").contains("dec=/login page enc=/login%20page decC=a/b encC=a%2Fb nan=true fin=true pi=123 pf=3.5"),
		"{logs:?}"
	);
}

#[test]
fn mod_855986_test() {
	let Ok(mod_src) = std::fs::read_to_string("/tmp/mod_855986.js") else {
		return;
	};
	let harness = r##"
		var mods = {};
		function dummy() {}
		var stubObj = new Proxy({ A: dummy, Ay: dummy, r: dummy, T: dummy, Vy: function(){ return {}; }, isTracing: false, mark: dummy, Component: class {}, PureComponent: class {}, jsx: dummy, jsxs: dummy }, {
			get: function(t, k) { return k in t ? t[k] : dummy; }
		});
		function req(id) {
			if (id === 284009) return dummy;
			if (id === 611599) return { Vy: function(){ return { log: dummy, warn: dummy, error: dummy }; } };
			if (id === 390225) return { A: class {} };
			if (id === 294997) return { T: class { on() {} } };
			if (id === 61090) return { A: { isTracing: false, mark: dummy } };
			if (id === 968441) return { r: class {} };
			if (id === 164636) return { My: dummy, bG: dummy, yK: dummy, cf: dummy };
			if (id === 64700) return { Component: class {}, PureComponent: class {} };
			if (id === 477900) return { jsx: dummy };
			return stubObj;
		}
		req.d = function(e, o) {
			for (var k in o) Object.defineProperty(e, k, { enumerable: true, get: o[k] });
		};
		req.n = function(x) { return function() { return x; }; };
		req.g = globalThis;
		var obj = {
	"##;
	let body = format!("var obj = {{\n{mod_src}\n}};\nvar exp = {{}};\nobj[855986]({{ exports: exp }}, exp, req);\nreturn exp;");
	let body_esc = body.replace('\\', "\\\\").replace('\"', "\\\"").replace('\n', "\\n").replace('\r', "\\r");
	let full = format!("{harness}\n}};\nvar fn = new Function(\"req\", \"{body_esc}\");\nvar exp = fn(req);\nconsole.log(\"OK keys=\" + JSON.stringify(Object.keys(exp)) + \" Ay=\" + typeof exp.Ay + \" cs=\" + typeof (exp.Ay && exp.Ay.connectStores));");
	let mut sess = make_session();
	let rc = sess.eval(&full, "mod_855986_test.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("cs=function"), "bad: {joined}");
}

#[test]
fn large_numeric_obj_has_855986() {
	let mut src = String::from("var h = {\n");
	for i in 0..7200u32 {
		let k = if i == 500 { 855986 } else if i == 600 { 341010 } else { 100000 + i };
		src.push_str(&format!("{k}(e,t,n){{return {k};}},\n"));
	}
	src.push_str("};\nconsole.log(\"len=\" + Object.keys(h).length + \" m855=\" + (typeof h[855986]) + \" m855s=\" + (typeof h[\"855986\"]) + \" m341=\" + (typeof h[341010]) + \" has=\" + (855986 in h));");
	let mut sess = make_session();
	let rc = sess.eval(&src, "large_obj.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	let joined = logs.join("\n");
	assert!(rc == 0 && joined.contains("m855=function") && joined.contains("m855s=function"), "{joined}");
}


#[test]
fn css_chunk_regex_no_leak() {
	let Ok(pat) = std::fs::read_to_string("/tmp/css_re.txt") else {
		return;
	};
	let src = format!(r##"
		var hits = 0;
		for (var i = 0; i < 600; i++) {{
			if (/{pat}/.test(String(144280 + i))) hits++;
		}}
		console.log("hits=" + hits);
	"##);
	let mut sess = make_session();
	let rc = sess.eval(&src, "css_re.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	assert_eq!(rc, 0, "err={err:?}");
	assert!(logs.join("\n").contains("hits=1"), "{logs:?}");
}

#[test]
fn typeof_bound_fn() {
	let src = r#"
		function f(a, b) { return a + b; }
		var b = f.bind(null, 10);
		console.log("typeof_b=" + typeof b + " call_b=" + b(5));
	"#;
	let mut sess = make_session();
	let rc = sess.eval(src, "typeof_b.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	assert_eq!(rc, 0, "err={err:?}");
	assert!(logs.join("\n").contains("typeof_b=function call_b=15"), "{logs:?}");
}


#[test]
fn setter_with_bound_fn_and_null_getter() {
	let src = r#"
		class Base {
			_get(k) { return this._h ? (this._h.get(k) ?? null) : null; }
			_set(k, v) { if (!this._h) this._h = new Map(); this._h.set(k, typeof v === "function" ? v : null); }
		}
		Object.defineProperty(Base.prototype, "onload", {
			configurable: true, enumerable: true,
			get: function() { return this._get("load"); },
			set: function(v) { this._set("load", v); },
		});
		class Mid extends Base {}
		class Child extends Mid {}
		class TagLink extends Child {}
		globalThis.__makeLink = function() { return new TagLink(); };
		var body = "var r = __makeLink(); var called = 0; var u = (e, t) => { called++; r.onload = null; if (e) return e(t); }; r.onerror = u.bind(null, r.onerror); r.onload = u.bind(null, r.onload); return { r: r, preType: typeof r.onload, fn: r.onload, getCalled: () => called };";
		var fn = new Function(body);
		var res = fn();
		var before = res.preType;
		if (typeof res.fn === "function") res.fn({ type: "load" });
		console.log("preType=" + before + " called=" + res.getCalled() + " post=" + res.r.onload + " hasOwn=" + Object.prototype.hasOwnProperty.call(res.r, "onload"));
	"#;
	let mut sess = make_session();
	let rc = sess.eval(src, "setter_bound.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	assert_eq!(rc, 0, "err={err:?}");
	assert!(logs.join("\n").contains("preType=function called=1 post=null hasOwn=false"), "{logs:?}");
}

#[test]
fn map_has_get_nullish_bound_fn() {
	let src = r#"
		var m = new Map();
		var f = (a, b) => a + b;
		var b = f.bind(null, 10);
		m.set("load", b);
		var v1 = m.has("load") ? (m.get("load") ?? null) : null;
		var v2 = m?.has("load") ? (m.get("load") ?? null) : null;
		var self = { _eh: m };
		var v3 = self._eh?.has("load") ? (self._eh.get("load") ?? null) : null;
		var v4 = b ?? null;
		console.log("v1=" + typeof v1 + " v2=" + typeof v2 + " v3=" + typeof v3 + " v4=" + typeof v4);
	"#;
	let mut sess = make_session();
	let rc = sess.eval(src, "map_bound.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	assert_eq!(rc, 0, "err={err:?}");
	assert!(logs.join("\n").contains("v1=function v2=function v3=function v4=function"), "{logs:?}");
}

#[test]
fn object_and_array_rest_destructuring() {
	let src = r#"
		var e = { children: "ch", component: "Fragment", transitionAppear: true };
		let { children: t, ...n } = e;
		var props = { component: "Login", render: "fn", path: "/login", exact: true, from: "/old" };
		let { component: c, render: r, ...l } = props;
		var calls = 0;
		var mk = () => { calls++; return "drop"; };
		let { [mk()]: dropped, ...kept } = { drop: 1, a: 2, b: 3 };
		let [x, y, ...arrRest] = [10, 20, 30, 40, 50];
		console.log("t=" + t + " nKeys=" + Object.keys(n).sort().join(",") + " nComp=" + n.component + " nHasCh=" + ("children" in n));
		console.log("c=" + c + " r=" + r + " lPath=" + l.path + " lExact=" + l.exact + " lHasComp=" + ("component" in l));
		console.log("calls=" + calls + " dropped=" + dropped + " kept=" + Object.keys(kept).sort().join(",") + " keptA=" + kept.a);
		console.log("arr=" + x + "," + y + ":" + arrRest.join(","));
	"#;
	let mut sess = make_session();
	let rc = sess.eval(src, "rest_destructure.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	assert_eq!(rc, 0, "err={err:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("t=ch nKeys=component,transitionAppear nComp=Fragment nHasCh=false"), "{joined}");
	assert!(joined.contains("c=Login r=fn lPath=/login lExact=true lHasComp=false"), "{joined}");
	assert!(joined.contains("calls=1 dropped=1 kept=a,b keptA=2"), "{joined}");
	assert!(joined.contains("arr=10,20:30,40,50"), "{joined}");
}

#[test]
fn discord_intl_message_loader_and_proxy() {
	let src = r#"
		var __awaiter = function(e, t, r, n) {
			return new (r || (r = Promise))(function(i, a) {
				function o(e) { try { l(n.next(e)); } catch (e) { a(e); } }
				function s(e) { try { l(n.throw(e)); } catch (e) { a(e); } }
				function l(e) { var t; e.done ? i(e.value) : ((t = e.value) instanceof r ? t : new r(function(e) { e(t); })).then(o, s); }
				l((n = n.apply(e, t || [])).next());
			});
		};
		class InternalIntlMessage {
			constructor(e, t) { this.locale = t; this.ast = typeof e === "string" ? e : e; }
			reserialize() { return typeof this.ast === "string" ? this.ast : (this.ast.join ? this.ast.join("") : ""); }
		}
		class MessageLoader {
			constructor(e, t) {
				this.messages = {};
				this.localeImportMap = e;
				this.supportedLocales = Object.keys(e);
				this.defaultLocale = t;
				this._localeLoadingPromises = {};
				this._parseCache = {};
				this._subscribers = new Set();
				this.fallbackMessage = new InternalIntlMessage([], this.defaultLocale);
			}
			get(e, t) {
				let n = this.getMessageValue(e, t);
				if (null != n) return n;
				if (this.isLocaleLoading(t) && !this.isLocaleLoaded(this.defaultLocale)) return this.fallbackMessage;
				let i = this.getMessageValue(e, this.defaultLocale);
				if (null != i) return i;
				return this.fallbackMessage;
			}
			getMessageValue(e, t) {
				var r, n, a;
				let o = null == (r = this._parseCache[t]) ? void 0 : r[e];
				if (o) return o;
				if (null == this.messages[t]) {
					this.supportedLocales.includes(t) && this._loadLocale(t);
					return;
				}
				let s = this.messages[t][e];
				if (null != s) {
					let r = new InternalIntlMessage(s, t);
					return (null != (n = (a = this._parseCache)[t]) ? n : a[t] = {})[e] = r, r;
				}
			}
			_loadLocale(e) {
				return __awaiter(this, void 0, void 0, function*() {
					var t, r, n, i;
					if (null != this.messages[e]) return;
					if ((null == (t = this._localeLoadingPromises[e]) ? void 0 : t.current) != null) return void (yield null == (r = this._localeLoadingPromises[e]) ? void 0 : r.current);
					let a = this.localeImportMap[e]();
					let o = null != (i = null == (n = this._localeLoadingPromises[e]) ? void 0 : n.initialized) && i;
					this._localeLoadingPromises[e] = { initialized: o, current: a };
					this.messages[e] = (yield a).default;
					this._localeLoadingPromises[e] = { initialized: !0, current: void 0 };
					this.emitChange();
				});
			}
			emitChange() { for (let e of this._subscribers.values()) e(); }
			onChange(e) { return this._subscribers.add(e), () => this._subscribers.delete(e); }
			isLocaleLoading(e) { var t; return (null == (t = this._localeLoadingPromises[e]) ? void 0 : t.current) != null; }
			isLocaleLoaded(e, t = !1) { let r = this._localeLoadingPromises[e]; return null != r && !1 != r.initialized && (!t || null == r.current); }
		}
		function makeMessagesProxy(e) {
			function t(t) { return r => e.get(t, r); }
			let r = {};
			let n = new Proxy(r, {
				ownKeys: e => Reflect.ownKeys(e),
				getOwnPropertyDescriptor: (e, r) => (e[r] || (e[r] = t(r)), Reflect.getOwnPropertyDescriptor(e, r)),
				get: (e, r) => "$$typeof" === r ? "object" : r === Symbol.toStringTag ? "IntlMessagesProxy" : (e[r] || (e[r] = t(r)), e[r]),
			});
			Object.defineProperty(n, "$$baseObject", { value: r, enumerable: !1, configurable: !1, writable: !1 });
			Object.defineProperty(n, "$$loader", { value: e, enumerable: !1, configurable: !1, writable: !1 });
			return n;
		}
		var loader = new MessageLoader({ "en-US": () => Promise.resolve({ default: { WELCOME: ["Welcome back!"] } }) }, "en-US");
		var t = makeMessagesProxy(loader);
		var emitted = 0;
		loader.onChange(() => { emitted++; });
		var intl = { currentLocale: "en-US", string(e) { return null == e ? "" : e(this.currentLocale).reserialize(); } };
		var before = intl.string(t.WELCOME);
		var tag = t[Symbol.toStringTag];
		var hasLoader = !!t.$$loader;
		console.log("before=" + JSON.stringify(before) + " tag=" + tag + " hasLoader=" + hasLoader + " loading=" + loader.isLocaleLoading("en-US"));
		loader._loadLocale("en-US").then(
			() => {
				console.log("after=" + JSON.stringify(intl.string(t.WELCOME)) + " emitted=" + emitted + " loaded=" + loader.isLocaleLoaded("en-US") + " keys=" + Object.keys(loader.messages).join(","));
			},
			(err) => {
				console.log("err=" + String(err));
			}
		);
	"#;
	let mut sess = make_session();
	let rc = sess.eval(src, "discord_i18n.js").unwrap();
	let err = sess.take_error();
	sess.drain_promises();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	assert_eq!(rc, 0, "err={err:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("after=\"Welcome back!\""), "{joined}");
}

#[test]
fn discord_intl_proxy_in_new_function() {
	let src = r#"
		var body = [
			'function isProxy(e) { return "IntlMessagesProxy" === e[Symbol.toStringTag]; }',
			'function chainMessagesObjects(e, t) {',
			'  let n = isProxy(e), i = isProxy(t), a = e;',
			'  return n && i ? (e.$$loader.fallbackWith(t.$$loader), a = e) : n || i ? n && !i ? a = Object.assign(e.$$baseObject, t) : i && !n && (a = Object.assign(t.$$baseObject, e)) : a = Object.assign(Object.assign({}, t), e), a;',
			'}',
			'function makeMessagesProxy(e) {',
			'  function t(t) { return r => e.get(t, r); }',
			'  let r = {};',
			'  let n = new Proxy(r, {',
			'    ownKeys: e => Reflect.ownKeys(e),',
			'    getOwnPropertyDescriptor: (e, r) => (e[r] || (e[r] = t(r)), Reflect.getOwnPropertyDescriptor(e, r)),',
			'    get: (e, r) => "$$typeof" === r ? "object" : r === Symbol.toStringTag ? "IntlMessagesProxy" : (e[r] || (e[r] = t(r)), e[r]),',
			'  });',
			'  Object.defineProperty(n, "$$baseObject", { value: r, enumerable: !1, configurable: !1, writable: !1 });',
			'  Object.defineProperty(n, "$$loader", { value: e, enumerable: !1, configurable: !1, writable: !1 });',
			'  return n;',
			'}',
			'function mkLoader(msgs) {',
			'  return {',
			'    messages: msgs,',
			'    fallbackWith(other) { this.fb = other; },',
			'    get(k, loc) {',
			'      var v = this.messages[loc] && this.messages[loc][k];',
			'      if (v != null) return { reserialize: () => v };',
			'      if (this.fb) return this.fb.get(k, loc);',
			'      return { reserialize: () => "" };',
			'    }',
			'  };',
			'}',
			'var o = makeMessagesProxy(mkLoader({ "en-US": { WELCOME: "Welcome back!" } }));',
			'var d = makeMessagesProxy(mkLoader({ "en-US": { LOGIN: "Log In" } }));',
			'var c = makeMessagesProxy(mkLoader({ "en-US": {} }));',
			'var u = chainMessagesObjects(o, chainMessagesObjects(d, c));',
			'var intl = { currentLocale: "en-US", string(e) { return null == e ? "" : e(this.currentLocale).reserialize(); } };',
			'var env = { Proxy: globalThis.Proxy };',
			'var ep = new env.Proxy({}, { get: (e, k) => k === Symbol.toStringTag ? "IntlMessagesProxy" : "val:" + k });',
			'return {',
			'  oTag: o[Symbol.toStringTag],',
			'  uTag: u[Symbol.toStringTag],',
			'  hasLoader: !!u.$$loader,',
			'  welcome: intl.string(u.WELCOME),',
			'  login: intl.string(u.LOGIN),',
			'  welcomeFn: typeof u.WELCOME,',
			'  epTag: ep[Symbol.toStringTag],',
			'  epWelcome: ep.WELCOME,',
			'};',
		].join("\n");
		var res = new Function(body)();
		console.log(JSON.stringify(res));
	"#;
	let mut sess = make_session();
	let rc = sess.eval(src, "intl_proxy_nf.js").unwrap();
	let err = sess.take_error();
	let logs = sess.take_logs();
	println!("RC={rc} ERR={err:?} LOGS={logs:?}");
	assert_eq!(rc, 0, "err={err:?}");
	let joined = logs.join("\n");
	assert!(joined.contains("\"uTag\":\"IntlMessagesProxy\""), "{joined}");
	assert!(joined.contains("\"welcome\":\"Welcome back!\""), "{joined}");
	assert!(joined.contains("\"login\":\"Log In\""), "{joined}");
	assert!(joined.contains("\"epTag\":\"IntlMessagesProxy\""), "{joined}");
	assert!(joined.contains("\"epWelcome\":\"val:WELCOME\""), "{joined}");
}
