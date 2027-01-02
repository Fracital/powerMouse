//! Persistent `js2wasm` session engine with Node host-binding dispatch.
//!
//! Aligns with the Phase 2 persistent session API shape:
//! `Session::create()`, `eval()`, `call_global()`, `terminate()`, `destroy()`.
//!
//! Every JavaScript snippet is parsed with OXC, compiled to MVP WebAssembly by
//! `js2wasm::compile_js_to_wasm`, parsed by `js2wasm_runner::wasm::parse_module`,
//! lowered to native machine code by Cranelift JIT (`jit_host`), and executed
//! against real Rust `node::*` host imports.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use js2wasm::compile_js_to_wasm;
use js2wasm_runner::runtime::{HostState, JsError, VAL_UNDEF, VmContext};
use js2wasm_runner::wasm::parse_module;
use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::parser::{ParseOptions, Parser};
use oxc::span::{GetSpan, SourceType};

use crate::jit_host::{HostCallbacks, jit_execute_with_callbacks};
use crate::node;
use crate::value::{JsVal, decode_wasm_val, encode_wasm_val, read_mem_str};

pub struct EvalResult {
	pub exit_code: i32,
	pub value: JsVal,
	pub logs: Vec<String>,
	pub errors_out: Vec<String>,
	pub raw_stdout: String,
	pub raw_stderr: String,
	pub error: Option<String>,
	pub process_exit: Option<i32>,
}

struct ActiveHost {
	globals: BTreeMap<String, JsVal>,
	raw_globals: HashMap<String, i64>,
	argv: Vec<String>,
	module_aliases: HashMap<String, String>,
	require_cache: HashMap<String, JsVal>,
	callbacks: HashMap<u32, String>,
	next_callback_slot: u32,
	timers: Vec<PendingTimer>,
	next_timer_id: u64,
	microtasks: VecDeque<(u32, Vec<JsVal>)>,
	pending_invokes: Vec<(u32, Vec<JsVal>)>,
	base_dir: PathBuf,
	last_value: JsVal,
	last_raw: Option<i64>,
	logs: Vec<String>,
	errors_out: Vec<String>,
	raw_stdout: String,
	raw_stderr: String,
	binary_frames: Vec<Vec<u8>>,
	process_exit: Option<i32>,
	terminated: Arc<AtomicBool>,
}

thread_local! {
	static ACTIVE_HOST: RefCell<Option<ActiveHost>> = const { RefCell::new(None) };
}

#[derive(Debug, Clone)]
pub struct PendingTimer {
	pub id: u64,
	pub fire_at: Instant,
	pub interval: Option<Duration>,
	pub slot: u32,
	pub args: Vec<JsVal>,
}

pub struct Session {
	globals: BTreeMap<String, JsVal>,
	argv: Vec<String>,
	module_aliases: HashMap<String, String>,
	require_cache: HashMap<String, JsVal>,
	callbacks: HashMap<u32, String>,
	next_callback_slot: u32,
	timers: Vec<PendingTimer>,
	next_timer_id: u64,
	microtasks: VecDeque<(u32, Vec<JsVal>)>,
	base_dir: PathBuf,
	last_value: JsVal,
	terminated: Arc<AtomicBool>,
	eval_count: u64,
}

impl Default for Session {
	fn default() -> Self {
		Self::create()
	}
}

impl Session {
	pub fn create() -> Self {
		node::process_mod::init_start_time();
		let base_dir = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
		let mut globals = BTreeMap::new();
		globals.insert("_".to_owned(), JsVal::Undefined);
		globals.insert("__filename".to_owned(), JsVal::Str("[eval]".to_owned()));
		globals.insert(
			"__dirname".to_owned(),
			JsVal::Str(base_dir.to_string_lossy().into_owned()),
		);
		Self {
			globals,
			argv: std::env::args().collect(),
			module_aliases: HashMap::new(),
			require_cache: HashMap::new(),
			callbacks: HashMap::new(),
			next_callback_slot: 1,
			timers: Vec::new(),
			next_timer_id: 1,
			microtasks: VecDeque::new(),
			base_dir,
			last_value: JsVal::Undefined,
			terminated: Arc::new(AtomicBool::new(false)),
			eval_count: 0,
		}
	}

	pub fn set_argv(&mut self, argv: Vec<String>) {
		self.argv = argv;
	}

	pub fn set_base_dir(&mut self, dir: impl Into<PathBuf>) {
		let dir = dir.into();
		self.globals.insert(
			"__dirname".to_owned(),
			JsVal::Str(dir.to_string_lossy().into_owned()),
		);
		self.base_dir = dir;
	}

	pub fn set_global(&mut self, name: &str, val: JsVal) {
		self.globals.insert(name.to_owned(), val);
	}

	pub fn get_global(&self, name: &str) -> JsVal {
		self.globals.get(name).cloned().unwrap_or(JsVal::Undefined)
	}

	pub fn last_value(&self) -> &JsVal {
		&self.last_value
	}

	pub fn snapshot_user_globals(&self) -> BTreeMap<String, JsVal> {
		self.globals.clone()
	}

	pub fn clear_user_globals(&mut self) {
		let dir = self.base_dir.clone();
		self.globals.clear();
		self.module_aliases.clear();
		self.last_value = JsVal::Undefined;
		self.globals.insert("_".to_owned(), JsVal::Undefined);
		self.globals.insert(
			"__dirname".to_owned(),
			JsVal::Str(dir.to_string_lossy().into_owned()),
		);
	}

	pub fn terminate(&self) {
		self.terminated.store(true, Ordering::SeqCst);
	}

	pub fn destroy(self) {
		drop(self);
	}

	/// Compile and execute a JS snippet through `js2wasm` -> MVP WASM -> Cranelift JIT.
	pub fn eval(&mut self, source: &str, filename: &str) -> EvalResult {
		if self.terminated.load(Ordering::SeqCst) {
			return EvalResult {
				exit_code: 1,
				value: JsVal::Undefined,
				logs: Vec::new(),
				errors_out: Vec::new(),
				raw_stdout: String::new(),
				raw_stderr: String::new(),
				error: Some("Error: Session terminated".to_owned()),
				process_exit: Some(1),
			};
		}

		self.eval_count += 1;
		self.globals
			.insert("__filename".to_owned(), JsVal::Str(filename.to_owned()));

		let cleaned_source = crate::cli::strip_shebang(source);
		let prepared = prepare_source(&cleaned_source, &self.module_aliases);
		let mut alias_updates = prepared.new_aliases;
		for (k, v) in alias_updates.drain() {
			self.module_aliases.insert(k, v);
		}

		let compiled = match compile_js_to_wasm(&prepared.code, filename) {
			Ok(c) => c,
			Err(e) => {
				return EvalResult {
					exit_code: 1,
					value: JsVal::Undefined,
					logs: Vec::new(),
					errors_out: Vec::new(),
					raw_stdout: String::new(),
					raw_stderr: String::new(),
					error: Some(format_node_error("SyntaxError", &e, filename)),
					process_exit: None,
				};
			}
		};

		let module = match parse_module(&compiled.wasm_binary) {
			Ok(m) => m,
			Err(e) => {
				return EvalResult {
					exit_code: 1,
					value: JsVal::Undefined,
					logs: Vec::new(),
					errors_out: Vec::new(),
					raw_stdout: String::new(),
					raw_stderr: String::new(),
					error: Some({
						let es = e.to_string();
						let mut msg = String::with_capacity(33 + es.len());
						msg.push_str("RuntimeError: WASM parse failed: ");
						msg.push_str(&es);
						msg
					}),
					process_exit: None,
				};
			}
		};

		// Install thread-local host bridge for this eval
		let prev_host = ACTIVE_HOST.with(|slot| {
			slot.replace(Some(ActiveHost {
				globals: std::mem::take(&mut self.globals),
				raw_globals: HashMap::new(),
				argv: self.argv.clone(),
				module_aliases: self.module_aliases.clone(),
				require_cache: std::mem::take(&mut self.require_cache),
				callbacks: std::mem::take(&mut self.callbacks),
				next_callback_slot: self.next_callback_slot,
				timers: std::mem::take(&mut self.timers),
				next_timer_id: self.next_timer_id,
				microtasks: std::mem::take(&mut self.microtasks),
				pending_invokes: Vec::new(),
				base_dir: self.base_dir.clone(),
				last_value: JsVal::Undefined,
				last_raw: None,
				logs: Vec::new(),
				errors_out: Vec::new(),
				raw_stdout: String::new(),
				raw_stderr: String::new(),
				binary_frames: Vec::new(),
				process_exit: None,
				terminated: Arc::clone(&self.terminated),
			}))
		});

		let callbacks = HostCallbacks {
			global_get: cb_global_get,
			global_set: cb_global_set,
			global_call: cb_global_call,
			throw_error: cb_throw_error,
			log: cb_log,
		};

		let exec_res = jit_execute_with_callbacks(&module, &callbacks);

		// Restore state from thread-local host
		let active = ACTIVE_HOST.with(|slot| slot.replace(prev_host)).unwrap();
		self.globals = active.globals;
		self.require_cache = active.require_cache;
		self.module_aliases = active.module_aliases;
		self.callbacks = active.callbacks;
		self.next_callback_slot = active.next_callback_slot;
		self.timers = active.timers;
		self.next_timer_id = active.next_timer_id;
		self.microtasks = active.microtasks;
		let pending_invokes = active.pending_invokes;

		let mut logs = active.logs;
		let mut errors_out = active.errors_out;
		let mut raw_stdout = active.raw_stdout;
		let mut raw_stderr = active.raw_stderr;
		let process_exit = active.process_exit;

		match exec_res {
			Ok(out) => {
				for l in out.logs {
					logs.push(l);
				}
				// Dispatch any callbacks triggered synchronously during eval (events.emit, fs.readFile cb, etc.)
				for (slot, args) in pending_invokes {
					let cb_res = self.invoke_callback(slot, &args);
					logs.extend(cb_res.logs);
					errors_out.extend(cb_res.errors_out);
					raw_stdout.push_str(&cb_res.raw_stdout);
					raw_stderr.push_str(&cb_res.raw_stderr);
				}
				if prepared.captured_last {
					self.last_value = active.last_value.clone();
					self.globals.insert("_".to_owned(), active.last_value);
				}
				let error = if let Some(code) = process_exit {
					let _ = code;
					None
				} else if let Some(e) = out.error {
					Some(format_node_error(&e.name, &e.message, filename))
				} else if let Some(rej) = out.unhandled_rejections.first() {
					for extra in out.unhandled_rejections.iter().skip(1) {
						errors_out.push(format_node_error(
							"UnhandledPromiseRejection",
							extra,
							filename,
						));
					}
					Some(format_node_error(
						"UnhandledPromiseRejection",
						rej,
						filename,
					))
				} else {
					None
				};
				let exit_code = if let Some(code) = process_exit {
					code
				} else if error.is_some() || out.exit_code != 0 {
					1
				} else {
					0
				};
				EvalResult {
					exit_code,
					value: if prepared.captured_last {
						self.last_value.clone()
					} else {
						JsVal::Undefined
					},
					logs,
					errors_out,
					raw_stdout,
					raw_stderr,
					error,
					process_exit,
				}
			}
			Err(e) => EvalResult {
				exit_code: 1,
				value: JsVal::Undefined,
				logs,
				errors_out,
				raw_stdout,
				raw_stderr,
				error: Some({
					let mut msg = String::with_capacity(14 + e.len());
					msg.push_str("RuntimeError: ");
					msg.push_str(&e);
					msg
				}),
				process_exit,
			},
		}
	}

	/// Evaluate a JS expression that calls a named global function with args.
	pub fn call_global(&mut self, name: &str, args: &[JsVal]) -> EvalResult {
		let mut expr = String::with_capacity(name.len() + args.len() * 12 + 2);
		expr.push_str(name);
		expr.push('(');
		for (i, v) in args.iter().enumerate() {
			if i > 0 {
				expr.push_str(", ");
			}
			if let Ok(s) = serde_json::to_string(&v.to_json()) {
				expr.push_str(&s);
			} else {
				expr.push_str("undefined");
			}
		}
		expr.push(')');
		self.eval(&expr, "<call_global>")
	}

	// -----------------------------------------------------------------------
	// Priority A: Callback bridge & event-loop pump
	// -----------------------------------------------------------------------

	/// Validate and register a JS closure/function source in `slot`.
	pub fn register_callback(&mut self, slot: u32, src: &str) -> Result<(), String> {
		let trimmed = src.trim();
		const PREFIX: &str = "const __cb_check = (";
		const SUFFIX: &str = ");";
		let mut check_src = String::with_capacity(PREFIX.len() + trimmed.len() + SUFFIX.len());
		check_src.push_str(PREFIX);
		check_src.push_str(trimmed);
		check_src.push_str(SUFFIX);
		let _ = compile_js_to_wasm(&check_src, "<callback>")?;
		self.callbacks.insert(slot, trimmed.to_owned());
		Ok(())
	}

	/// Register a JS closure in an automatically allocated slot.
	pub fn register_callback_auto(&mut self, src: &str) -> Result<u32, String> {
		let slot = self.next_callback_slot;
		self.next_callback_slot += 1;
		self.register_callback(slot, src)?;
		Ok(slot)
	}

	/// Clear a previously registered callback slot.
	pub fn clear_callback(&mut self, slot: u32) {
		self.callbacks.remove(&slot);
	}

	/// Invoke a registered callback slot with typed `JsVal` arguments.
	pub fn invoke_callback(&mut self, slot: u32, args: &[JsVal]) -> EvalResult {
		let Some(src) = self.callbacks.get(&slot).cloned() else {
			return EvalResult {
				exit_code: 1,
				value: JsVal::Undefined,
				logs: Vec::new(),
				errors_out: Vec::new(),
				raw_stdout: String::new(),
				raw_stderr: String::new(),
				error: Some({
					let mut msg = String::with_capacity(50);
					msg.push_str("Error: callback slot ");
					let mut buf = [0u8; 10];
					let mut i = buf.len();
					let mut v = slot;
					if v == 0 {
						i -= 1;
						buf[i] = b'0';
					} else {
						while v > 0 {
							i -= 1;
							buf[i] = b'0' + (v % 10) as u8;
							v /= 10;
						}
					}
					msg.push_str(std::str::from_utf8(&buf[i..]).unwrap());
					msg.push_str(" is not registered");
					msg
				}),
				process_exit: None,
			};
		};
		let mut call_src = String::with_capacity(src.len() + args.len() * 12 + 4);
		call_src.push('(');
		call_src.push_str(&src);
		call_src.push_str(")(");
		for (i, v) in args.iter().enumerate() {
			if i > 0 {
				call_src.push_str(", ");
			}
			if let Ok(s) = serde_json::to_string(&v.to_json()) {
				call_src.push_str(&s);
			} else {
				call_src.push_str("undefined");
			}
		}
		call_src.push(')');
		let mut label = String::with_capacity(21);
		label.push_str("<callback:");
		let mut buf = [0u8; 10];
		let mut i = buf.len();
		let mut v = slot;
		if v == 0 {
			i -= 1;
			buf[i] = b'0';
		} else {
			while v > 0 {
				i -= 1;
				buf[i] = b'0' + (v % 10) as u8;
				v /= 10;
			}
		}
		label.push_str(std::str::from_utf8(&buf[i..]).unwrap());
		label.push('>');
		self.eval(&call_src, &label)
	}

	/// Invoke a registered callback slot with a JSON-encoded argument array string.
	pub fn invoke_callback_json(&mut self, slot: u32, args_json: &str) -> EvalResult {
		let parsed: Vec<JsVal> = serde_json::from_str::<serde_json::Value>(args_json)
			.ok()
			.and_then(|v| v.as_array().cloned())
			.map(|arr| arr.into_iter().map(JsVal::from_json).collect())
			.unwrap_or_default();
		self.invoke_callback(slot, &parsed)
	}

	/// Queue a microtask callback to run before timers on the next `pump()`.
	pub fn queue_microtask(&mut self, slot: u32, args: Vec<JsVal>) {
		self.microtasks.push_back((slot, args));
	}

	/// Schedule a timer callback (`interval = Some(ms)` for `setInterval`).
	pub fn schedule_timer(
		&mut self,
		slot: u32,
		delay_ms: u64,
		interval_ms: Option<u64>,
		args: Vec<JsVal>,
	) -> u64 {
		let id = self.next_timer_id;
		self.next_timer_id += 1;
		self.timers.push(PendingTimer {
			id,
			fire_at: Instant::now() + Duration::from_millis(delay_ms),
			interval: interval_ms.map(|ms| Duration::from_millis(ms.max(1))),
			slot,
			args,
		});
		id
	}

	/// Cancel a scheduled timer by ID.
	pub fn clear_timer(&mut self, id: u64) -> bool {
		let before = self.timers.len();
		self.timers.retain(|t| t.id != id);
		self.timers.len() != before
	}

	pub fn has_pending_work(&self) -> bool {
		!self.microtasks.is_empty() || !self.timers.is_empty()
	}

	/// Drain pending microtasks (up to `max_microtasks`) and any due timers.
	/// Returns the total number of callbacks executed.
	pub fn pump(&mut self, max_microtasks: u32) -> usize {
		let mut logs = Vec::new();
		let mut errors_out = Vec::new();
		let mut raw_stdout = String::new();
		let mut raw_stderr = String::new();
		self.pump_with_output(
			max_microtasks,
			&mut logs,
			&mut errors_out,
			&mut raw_stdout,
			&mut raw_stderr,
		)
	}

	/// Drain pending microtasks and due timers, appending callback output into the provided buffers.
	pub fn pump_with_output(
		&mut self,
		max_microtasks: u32,
		logs: &mut Vec<String>,
		errors_out: &mut Vec<String>,
		raw_stdout: &mut String,
		raw_stderr: &mut String,
	) -> usize {
		let mut ran = 0usize;
		let limit = max_microtasks as usize;
		while ran < limit {
			let Some((slot, args)) = self.microtasks.pop_front() else {
				break;
			};
			let res = self.invoke_callback(slot, &args);
			logs.extend(res.logs);
			errors_out.extend(res.errors_out);
			raw_stdout.push_str(&res.raw_stdout);
			raw_stderr.push_str(&res.raw_stderr);
			if let Some(e) = res.error {
				errors_out.push(e);
			}
			ran += 1;
		}
		let now = Instant::now();
		let mut due_indices: Vec<usize> = self
			.timers
			.iter()
			.enumerate()
			.filter(|(_, t)| t.fire_at <= now)
			.map(|(i, _)| i)
			.collect();
		due_indices.sort_by_key(|&i| (self.timers[i].fire_at, self.timers[i].id));

		let mut fired: Vec<PendingTimer> = Vec::with_capacity(due_indices.len());
		let mut remove_set: Vec<u64> = Vec::new();
		for &i in &due_indices {
			let t = self.timers[i].clone();
			remove_set.push(t.id);
			fired.push(t);
		}
		self.timers.retain(|t| !remove_set.contains(&t.id));

		for t in fired {
			let res = self.invoke_callback(t.slot, &t.args);
			logs.extend(res.logs);
			errors_out.extend(res.errors_out);
			raw_stdout.push_str(&res.raw_stdout);
			raw_stderr.push_str(&res.raw_stderr);
			if let Some(e) = res.error {
				errors_out.push(e);
			}
			ran += 1;
			if let Some(iv) = t.interval {
				self.timers.push(PendingTimer {
					id: t.id,
					fire_at: Instant::now() + iv,
					interval: Some(iv),
					slot: t.slot,
					args: t.args,
				});
			}
		}
		ran
	}

	/// Drive the event loop until all queued microtasks and timers finish (up to `max_turns`).
	pub fn run_event_loop(&mut self, max_turns: usize) -> usize {
		let mut logs = Vec::new();
		let mut errors_out = Vec::new();
		let mut raw_stdout = String::new();
		let mut raw_stderr = String::new();
		self.run_event_loop_with_output(
			max_turns,
			&mut logs,
			&mut errors_out,
			&mut raw_stdout,
			&mut raw_stderr,
		)
	}

	/// Drive the event loop and collect any stdout/stderr/console output from callbacks.
	pub fn run_event_loop_with_output(
		&mut self,
		max_turns: usize,
		logs: &mut Vec<String>,
		errors_out: &mut Vec<String>,
		raw_stdout: &mut String,
		raw_stderr: &mut String,
	) -> usize {
		let mut total = 0usize;
		for _ in 0..max_turns {
			if !self.has_pending_work() {
				break;
			}
			let ran = self.pump_with_output(128, logs, errors_out, raw_stdout, raw_stderr);
			total += ran;
			if ran == 0 {
				if let Some(next_at) = self.timers.iter().map(|t| t.fire_at).min() {
					let now = Instant::now();
					if next_at > now {
						std::thread::sleep((next_at - now).min(Duration::from_millis(20)));
					}
				}
			}
		}
		total
	}
}

// ---------------------------------------------------------------------------
// C ABI matching Phase 2 persistent session callback bridge shape
// ---------------------------------------------------------------------------

#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_register_callback(
	sess: *mut Session,
	slot: u32,
	src: *const u8,
	src_len: usize,
) -> i32 {
	if sess.is_null() || src.is_null() {
		return -1;
	}
	let slice = unsafe { std::slice::from_raw_parts(src, src_len) };
	let Ok(s) = std::str::from_utf8(slice) else {
		return -1;
	};
	match unsafe { &mut *sess }.register_callback(slot, s) {
		Ok(()) => 0,
		Err(_) => -2,
	}
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_invoke_callback(
	sess: *mut Session,
	slot: u32,
	args_json: *const u8,
	args_len: usize,
) -> i32 {
	if sess.is_null() {
		return -1;
	}
	let json = if args_json.is_null() || args_len == 0 {
		"[]"
	} else {
		let slice = unsafe { std::slice::from_raw_parts(args_json, args_len) };
		std::str::from_utf8(slice).unwrap_or("[]")
	};
	unsafe { &mut *sess }.invoke_callback_json(slot, json).exit_code
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_clear_callback(sess: *mut Session, slot: u32) {
	if !sess.is_null() {
		unsafe { &mut *sess }.clear_callback(slot);
	}
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_pump(sess: *mut Session, max_microtasks: u32) -> i32 {
	if sess.is_null() {
		return -1;
	}
	unsafe { &mut *sess }.pump(max_microtasks) as i32
}

fn format_node_error(name: &str, message: &str, filename: &str) -> String {
	let mb = message.as_bytes();
	let nb = name.as_bytes();
	let nlen = nb.len();
	if mb.len() > nlen && (0..mb.len() - nlen).any(|i| mb[i + nlen] == b':' && &mb[i..i + nlen] == nb) {
		return message.to_owned();
	}
	let mut out = String::with_capacity(24 + name.len() + message.len() + filename.len());
	out.push_str("Uncaught ");
	out.push_str(name);
	out.push_str(": ");
	out.push_str(message);
	out.push_str("\n    at ");
	out.push_str(filename);
	out.push_str(":1:1");
	out
}

/// If the last evaluated expression in the active eval settled to a fulfilled Promise
/// after `__promise_drain`, unwrap its resolved value using the engine's
/// `__promise_get_state` and `__promise_get_value` exports.
pub(crate) fn unwrap_last_promise(
	vmctx: *mut VmContext,
	get_state: unsafe extern "C" fn(*mut VmContext, i64) -> i32,
	get_value: unsafe extern "C" fn(*mut VmContext, i64) -> i64,
) {
	if vmctx.is_null() {
		return;
	}
	let raw_opt = ACTIVE_HOST.with(|slot| slot.borrow().as_ref().and_then(|h| h.last_raw));
	let Some(raw) = raw_opt else {
		return;
	};
	let state = unsafe { get_state(vmctx, raw) };
	if state == 1 {
		let settled_raw = unsafe { get_value(vmctx, raw) };
		let settled_val = unsafe { decode_wasm_val(vmctx, settled_raw, 0) };
		ACTIVE_HOST.with(|slot| {
			if let Some(h) = slot.borrow_mut().as_mut() {
				h.last_value = settled_val.clone();
				h.globals.insert("_".to_owned(), settled_val);
			}
		});
	}
}

// ---------------------------------------------------------------------------
// Host import callbacks wired into Cranelift JIT
// ---------------------------------------------------------------------------

unsafe extern "C" fn cb_log(vmctx: *mut VmContext, ptr: i32, len: i32) {
	if vmctx.is_null() {
		return;
	}
	let s = unsafe { read_mem_str(vmctx, ptr, len) };
	ACTIVE_HOST.with(|slot| {
		if let Some(h) = slot.borrow_mut().as_mut() {
			h.logs.push(s);
		}
	});
}

unsafe extern "C" fn cb_throw_error(
	vmctx: *mut VmContext,
	name_ptr: i32,
	name_len: i32,
	msg_ptr: i32,
	msg_len: i32,
	loc_idx: i32,
) {
	if vmctx.is_null() {
		return;
	}
	let name = unsafe { read_mem_str(vmctx, name_ptr, name_len) };
	let message = unsafe { read_mem_str(vmctx, msg_ptr, msg_len) };
	let ctx = unsafe { &mut *vmctx };
	ctx.trapped.store(1, Ordering::Relaxed);
	let host = unsafe { &mut *ctx.host };
	host.error = Some(JsError {
		name,
		message,
		loc_idx,
	});
}

unsafe extern "C" fn cb_global_get(vmctx: *mut VmContext, name_ptr: i32, name_len: i32) -> i64 {
	if vmctx.is_null() {
		return VAL_UNDEF;
	}
	let name = unsafe { read_mem_str(vmctx, name_ptr, name_len) };
	// Return exact raw in-WASM value when stored during the current eval (preserves
	// closures, class constructors, Maps, RegExps, Uint8Arrays, Promises, circular refs).
	let raw_hit = ACTIVE_HOST.with(|slot| {
		slot.borrow()
			.as_ref()
			.and_then(|h| h.raw_globals.get(&name).copied())
	});
	if let Some(raw) = raw_hit {
		return raw;
	}
	// Let compiler.rs's __global_obj() singleton back `globalThis` / `self` so
	// `self === globalThis` and `g.self = g` behave identically to js2wasm_runner.
	if matches!(name.as_str(), "globalThis" | "self") {
		return VAL_UNDEF;
	}
	let val = ACTIVE_HOST.with(|slot| {
		let b = slot.borrow();
		let Some(h) = b.as_ref() else {
			return JsVal::Undefined;
		};
		match name.as_str() {
			"global" => JsVal::Object(h.globals.clone()),
			"process" => JsVal::obj_from_pairs([
				("pid", JsVal::Number(std::process::id() as f64)),
				("ppid", {
					#[cfg(unix)]
					let ppid = unsafe { libc::getppid() } as f64;
					#[cfg(not(unix))]
					let ppid = 0.0;
					JsVal::Number(ppid)
				}),
				("platform", JsVal::Str(node::os::platform().to_owned())),
				("arch", JsVal::Str(node::os::arch().to_owned())),
				("version", JsVal::Str(crate::cli::VERSION.to_owned())),
				("versions", node::process_mod::versions_object()),
				("title", JsVal::Str("js2wasm".to_owned())),
				(
					"execPath",
					JsVal::Str(
						std::env::current_exe()
							.map(|p| p.to_string_lossy().into_owned())
							.unwrap_or_default(),
					),
				),
				(
					"argv",
					JsVal::Array(h.argv.iter().cloned().map(JsVal::Str).collect()),
				),
				("env", node::process_mod::env_object()),
			]),
			other => h.globals.get(other).cloned().unwrap_or(JsVal::Undefined),
		}
	});
	let host: &mut HostState = unsafe { &mut *(*vmctx).host };
	unsafe { encode_wasm_val(vmctx, &mut host.mem_backing, &val, 0) }
}

unsafe extern "C" fn cb_global_set(vmctx: *mut VmContext, name_ptr: i32, name_len: i32, raw: i64) {
	if vmctx.is_null() {
		return;
	}
	let name = unsafe { read_mem_str(vmctx, name_ptr, name_len) };
	let val = unsafe { decode_wasm_val(vmctx, raw, 0) };
	ACTIVE_HOST.with(|slot| {
		if let Some(h) = slot.borrow_mut().as_mut() {
			h.raw_globals.insert(name.clone(), raw);
			h.globals.insert(name, val);
		}
	});
}

unsafe extern "C" fn cb_global_call(
	vmctx: *mut VmContext,
	name_ptr: i32,
	name_len: i32,
	arg0: i64,
	arg1: i64,
) -> i64 {
	if vmctx.is_null() {
		return VAL_UNDEF;
	}
	let name = unsafe { read_mem_str(vmctx, name_ptr, name_len) };
	if name == "__js_f64_to_str" {
		let s = js2wasm_runner::runtime::format_ecma_f64(f64::from_bits(arg0 as u64));
		let host: &mut HostState = unsafe { &mut *(*vmctx).host };
		return unsafe {
			encode_wasm_val(vmctx, &mut host.mem_backing, &JsVal::Str(s), 0)
		};
	}
	if name == "__js_str_to_f64" {
		let s = unsafe { decode_wasm_val(vmctx, arg0, 0) }.as_str_lossy();
		return f64::to_bits(js2wasm_runner::runtime::parse_ecma_str_to_f64(&s)) as i64;
	}
	if let Some(v) = js2wasm_runner::runtime::eval_math_op(
		&name,
		f64::from_bits(arg0 as u64),
		f64::from_bits(arg1 as u64),
	) {
		return f64::to_bits(v) as i64;
	}
	if name == "__rw_now_ms" || name == "__rw_date_now_ms" {
		let ms = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map(|d| d.as_secs_f64() * 1000.0)
			.unwrap_or(0.0);
		return f64::to_bits(ms) as i64;
	}
	if name == "__rw_tz_offset_min" {
		let min = std::env::var("JS2WASM_TZ_OFFSET_MIN")
			.ok()
			.and_then(|v| v.parse::<i32>().ok())
			.unwrap_or_else(|| {
				js2wasm_runner::runtime::host_tz_offset_min(f64::from_bits(arg0 as u64))
			});
		return f64::to_bits(min as f64) as i64;
	}
	if name == "__rw_coro_await_promise" {
		// Single-shot CLI eval runs in a standalone linear memory without coroutine
		// suspension; return VAL_FALSE to break out of the compiler's await loop
		// immediately instead of spinning forever.
		let ctx = unsafe { &mut *vmctx };
		ctx.trapped.store(1, Ordering::Relaxed);
		let host = unsafe { &mut *ctx.host };
		host.error = Some(JsError {
			name: "Error".to_owned(),
			message: "awaiting an unresolved Promise is not supported in single-shot CLI eval"
				.to_owned(),
			loc_idx: -1,
		});
		return js2wasm_runner::runtime::VAL_FALSE;
	}
	let a0 = unsafe { decode_wasm_val(vmctx, arg0, 0) };
	let a1 = unsafe { decode_wasm_val(vmctx, arg1, 0) };

	let result = match name.as_str() {
		"__node_require" | "require" => {
			let spec = a0.as_str_lossy();
			if node::module_mod::is_builtin(&spec) {
				let norm = node::module_mod::normalize_specifier(&spec);
				Ok(JsVal::obj_from_pairs([(
					"__node_builtin",
					JsVal::Str(norm.to_owned()),
				)]))
			} else {
				let (base_dir, cached) = ACTIVE_HOST.with(|slot| {
					let b = slot.borrow();
					let h = b.as_ref().unwrap();
					let resolved = node::module_mod::resolve_module(&spec, &h.base_dir);
					let cached = resolved
						.as_ref()
						.ok()
						.and_then(|r| h.require_cache.get(r).cloned());
					(resolved, cached)
				});
				match base_dir {
					Err(e) => Err(e),
					Ok(resolved) => {
						if let Some(c) = cached {
							Ok(c)
						} else if resolved.ends_with(".json") {
							std::fs::read_to_string(&resolved)
								.map_err(|e| {
									let es = e.to_string();
									let mut msg = String::with_capacity(19 + resolved.len() + es.len());
									msg.push_str("Error: reading '");
									msg.push_str(&resolved);
									msg.push_str("': ");
									msg.push_str(&es);
									msg
								})
								.and_then(|raw| {
									serde_json::from_str::<serde_json::Value>(&raw)
										.map_err(|e| {
											let es = e.to_string();
											let mut msg = String::with_capacity(33 + resolved.len() + es.len());
											msg.push_str("SyntaxError: invalid JSON in '");
											msg.push_str(&resolved);
											msg.push_str("': ");
											msg.push_str(&es);
											msg
										})
								})
								.map(|json| {
									let val = JsVal::from_json(json);
									ACTIVE_HOST.with(|slot| {
										if let Some(h) = slot.borrow_mut().as_mut() {
											h.require_cache.insert(resolved, val.clone());
										}
									});
									val
								})
						} else {
							std::fs::read_to_string(&resolved)
								.map_err(|e| {
									let es = e.to_string();
									let mut msg = String::with_capacity(26 + resolved.len() + es.len());
									msg.push_str("Error: reading module '");
									msg.push_str(&resolved);
									msg.push_str("': ");
									msg.push_str(&es);
									msg
								})
								.and_then(|src| {
									let mut child = Session::create();
									if let Some(parent) = Path::new(&resolved).parent() {
										child.set_base_dir(parent);
									}
									const PREFIX: &str = "var module = { exports: {} };\nvar exports = module.exports;\n";
									const SUFFIX: &str = "\n__node_set_global('__cjs_exports', module.exports);";
									let mut wrapped =
										String::with_capacity(PREFIX.len() + src.len() + SUFFIX.len());
									wrapped.push_str(PREFIX);
									wrapped.push_str(&src);
									wrapped.push_str(SUFFIX);
									let res = child.eval(&wrapped, &resolved);
									ACTIVE_HOST.with(|slot| {
										if let Some(h) = slot.borrow_mut().as_mut() {
											h.logs.extend(res.logs);
											h.errors_out.extend(res.errors_out);
										}
									});
									if let Some(err) = res.error {
										return Err(err);
									}
									let exports = child.get_global("__cjs_exports");
									ACTIVE_HOST.with(|slot| {
										if let Some(h) = slot.borrow_mut().as_mut() {
											h.require_cache.insert(resolved, exports.clone());
										}
									});
									Ok(exports)
								})
						}
					}
				}
			}
		}
		"__node_reg_cb" => {
			let src = a0.as_str_lossy();
			ACTIVE_HOST.with(|slot| {
				let mut b = slot.borrow_mut();
				let Some(h) = b.as_mut() else {
					return Ok(JsVal::Number(0.0));
				};
				let id = h.next_callback_slot;
				h.next_callback_slot += 1;
				h.callbacks.insert(id, src);
				Ok(JsVal::Number(id as f64))
			})
		}
		"__node_call" => {
			let target = a0.as_str_lossy();
			let args = match a1 {
				JsVal::Array(v) => v,
				JsVal::Undefined => Vec::new(),
				other => vec![other],
			};
			// Special callback-bridge hooks for events.emit, timers, fs async callbacks
			if target == "events.emit" {
				let em_id = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
				let ev = args.get(1).map(JsVal::borrow_str).unwrap_or_default();
				let ev_arg = args.get(2);
				match node::events::emit(em_id, &ev, ev_arg) {
					Ok(fired_slots) => {
						let fired_any = !fired_slots.is_empty();
						ACTIVE_HOST.with(|slot| {
							if let Some(h) = slot.borrow_mut().as_mut() {
								for lid in fired_slots {
									let cb_args = match ev_arg {
										Some(v) => vec![v.clone()],
										None => Vec::new(),
									};
									h.pending_invokes.push((lid as u32, cb_args));
								}
							}
						});
						Ok(JsVal::Bool(fired_any))
					}
					Err(e) => Err(e),
				}
			} else if target == "process.stdout_write" {
				let chunk = args.first().map(JsVal::borrow_str).unwrap_or_default();
				ACTIVE_HOST.with(|slot| {
					if let Some(h) = slot.borrow_mut().as_mut() {
						h.raw_stdout.push_str(&chunk);
					}
				});
				Ok(JsVal::Bool(true))
			} else if target == "process.stderr_write" {
				let chunk = args.first().map(JsVal::borrow_str).unwrap_or_default();
				ACTIVE_HOST.with(|slot| {
					if let Some(h) = slot.borrow_mut().as_mut() {
						h.raw_stderr.push_str(&chunk);
					}
				});
				Ok(JsVal::Bool(true))
			} else if target == "process.argv" {
				ACTIVE_HOST.with(|slot| {
					let arr = slot
						.borrow()
						.as_ref()
						.map(|h| h.argv.iter().cloned().map(JsVal::Str).collect())
						.unwrap_or_default();
					Ok(JsVal::Array(arr))
				})
			} else if target == "timers.setTimeout" || target == "timers.setImmediate" || target == "timers.setInterval" {
				let cb_slot = args.first().map(JsVal::as_i64).unwrap_or(0) as u32;
				let delay = if target == "timers.setImmediate" {
					0
				} else {
					args.get(1).map(|v| v.as_i64().max(0) as u64).unwrap_or(0)
				};
				let interval = if target == "timers.setInterval" {
					Some(Duration::from_millis(delay.max(1)))
				} else {
					None
				};
				ACTIVE_HOST.with(|slot| {
					let mut b = slot.borrow_mut();
					let Some(h) = b.as_mut() else {
						return Ok(JsVal::Number(0.0));
					};
					let tid = h.next_timer_id;
					h.next_timer_id += 1;
					h.timers.push(PendingTimer {
						id: tid,
						fire_at: Instant::now() + Duration::from_millis(delay),
						interval,
						slot: cb_slot,
						args: Vec::new(),
					});
					Ok(JsVal::Number(tid as f64))
				})
			} else if matches!(
				target.as_str(),
				"timers.clearTimeout" | "timers.clearInterval" | "timers.clearImmediate"
			) {
				let tid = args.first().map(JsVal::as_i64).unwrap_or(0) as u64;
				ACTIVE_HOST.with(|slot| {
					if let Some(h) = slot.borrow_mut().as_mut() {
						h.timers.retain(|t| t.id != tid);
					}
				});
				Ok(JsVal::Undefined)
			} else if target == "timers.queueMicrotask" {
				let cb_slot = args.first().map(JsVal::as_i64).unwrap_or(0) as u32;
				ACTIVE_HOST.with(|slot| {
					if let Some(h) = slot.borrow_mut().as_mut() {
						h.microtasks.push_back((cb_slot, Vec::new()));
					}
				});
				Ok(JsVal::Undefined)
			} else if target == "fs.readFile" && args.len() >= 2 && matches!(args.last(), Some(JsVal::Number(_))) {
				let path = args[0].borrow_str();
				let cb_slot = args.last().unwrap().as_i64() as u32;
				let enc = if args.len() >= 3 {
					Some(args[1].borrow_str())
				} else {
					None
				};
				let cb_args = match node::fs::read_file_sync(&path, enc.as_deref()) {
					Ok(val) => vec![JsVal::Null, val],
					Err(e) => vec![JsVal::obj_from_pairs([("message", JsVal::Str(e)), ("code", JsVal::Str("ENOENT".to_owned()))]), JsVal::Null],
				};
				ACTIVE_HOST.with(|slot| {
					if let Some(h) = slot.borrow_mut().as_mut() {
						h.pending_invokes.push((cb_slot, cb_args));
					}
				});
				Ok(JsVal::Undefined)
			} else if matches!(
				target.as_str(),
				"fs.writeFile"
					| "fs.appendFile"
					| "fs.stat"
					| "fs.lstat"
					| "fs.readdir"
					| "fs.mkdir"
					| "fs.rm"
					| "fs.rmdir"
					| "fs.unlink"
					| "fs.rename"
					| "fs.copyFile"
					| "fs.access"
			) && args.len() >= 2
				&& matches!(args.last(), Some(JsVal::Number(_)))
			{
				let cb_slot = args.last().unwrap().as_i64() as u32;
				let op_args = &args[..args.len() - 1];
				let mut local_logs = Vec::new();
				let mut local_errs = Vec::new();
				let cb_args = match node::dispatch(&target, op_args, &mut local_logs, &mut local_errs) {
					Ok(val) => vec![JsVal::Null, val],
					Err(e) => vec![JsVal::obj_from_pairs([("message", JsVal::Str(e)), ("code", JsVal::Str("EIO".to_owned()))]), JsVal::Null],
				};
				ACTIVE_HOST.with(|slot| {
					if let Some(h) = slot.borrow_mut().as_mut() {
						h.logs.extend(local_logs);
						h.errors_out.extend(local_errs);
						h.pending_invokes.push((cb_slot, cb_args));
					}
				});
				Ok(JsVal::Undefined)
			} else if target == "child_process.exec" && args.len() >= 2 && matches!(args.last(), Some(JsVal::Number(_))) {
				let cmd = args[0].borrow_str();
				let cb_slot = args.last().unwrap().as_i64() as u32;
				let cb_args = match node::child_process::spawn_sync(&cmd, &[], true, None, None, Some("utf8")) {
					Ok(res) => {
						let (status, stdout, stderr) = match res {
							JsVal::Object(mut m) => (
								m.get("status").map(JsVal::as_i64).unwrap_or(0),
								m.remove("stdout").unwrap_or(JsVal::Undefined),
								m.remove("stderr").unwrap_or(JsVal::Undefined),
							),
							_ => (0, JsVal::Undefined, JsVal::Undefined),
						};
						if status == 0 {
							vec![JsVal::Null, stdout, stderr]
						} else {
							vec![
								JsVal::obj_from_pairs([
									("message", JsVal::Str({
										let mut msg = String::with_capacity(16 + cmd.len());
										msg.push_str("Command failed: ");
										msg.push_str(&cmd);
										msg
									})),
									("code", JsVal::Number(status as f64)),
								]),
								stdout,
								stderr,
							]
						}
					}
					Err(e) => vec![
						JsVal::obj_from_pairs([("message", JsVal::Str(e))]),
						JsVal::Str(String::new()),
						JsVal::Str(String::new()),
					],
				};
				ACTIVE_HOST.with(|slot| {
					if let Some(h) = slot.borrow_mut().as_mut() {
						h.pending_invokes.push((cb_slot, cb_args));
					}
				});
				Ok(JsVal::Undefined)
			} else if target == "diagnostics_channel.subscribe" && args.len() >= 2 {
				let ch = args[0].borrow_str();
				let cb_slot = args[1].as_i64() as u32;
				node::diagnostics_channel::subscribe_slot(&ch, cb_slot);
				Ok(JsVal::Undefined)
			} else if target == "diagnostics_channel.publish" && !args.is_empty() {
				let ch = args[0].borrow_str();
				let slots = node::diagnostics_channel::subscriber_slots(&ch);
				if !slots.is_empty() {
					let msg = args.get(1);
					ACTIVE_HOST.with(|slot| {
						if let Some(h) = slot.borrow_mut().as_mut() {
							for s in slots {
								let val = msg.cloned().unwrap_or(JsVal::Undefined);
								h.pending_invokes.push((s, vec![val]));
							}
						}
					});
				}
				Ok(JsVal::Undefined)
			} else {
				let mut local_logs = Vec::new();
				let mut local_errs = Vec::new();
				let terminated = ACTIVE_HOST.with(|slot| {
					slot.borrow()
						.as_ref()
						.is_some_and(|h| h.terminated.load(Ordering::SeqCst))
				});
				if terminated {
					Err("Error: Session terminated".to_owned())
				} else {
					let res = node::dispatch(&target, &args, &mut local_logs, &mut local_errs);
					ACTIVE_HOST.with(|slot| {
						if let Some(h) = slot.borrow_mut().as_mut() {
							h.logs.extend(local_logs);
							h.errors_out.extend(local_errs);
						}
					});
					res
				}
			}
		}
		other => ACTIVE_HOST.with(|slot| -> Result<JsVal, String> {
			let mut b = slot.borrow_mut();
			let Some(h) = b.as_mut() else {
				return Ok(JsVal::Undefined);
			};
			if h.terminated.load(Ordering::SeqCst) {
				return Err("Error: Session terminated".to_owned());
			}
			match other {
				"__rw_log" => {
					if !matches!(a1, JsVal::Undefined) {
						let lvl = a0.as_str_lossy();
						let body = a1.as_str_lossy();
						let mut out = String::with_capacity(lvl.len() + body.len() + 7);
						out.push_str("[lvl=");
						out.push_str(&lvl);
						out.push_str("] ");
						out.push_str(&body);
						h.logs.push(out);
					} else {
						h.logs.push(a0.as_str_lossy());
					}
					Ok(JsVal::Undefined)
				}
				"__rw_send_binary" => {
					let bytes = a0.as_bytes();
					let len = bytes.len() as f64;
					h.binary_frames.push(bytes);
					Ok(JsVal::Number(len))
				}
				"__node_set_last" => {
					h.last_value = a0.clone();
					h.last_raw = Some(arg0);
					h.globals.insert("_".to_owned(), a0.clone());
					Ok(a0)
				}
				"__node_set_global" => {
					let key = a0.as_str_lossy();
					h.globals.insert(key, a1.clone());
					Ok(a1)
				}
				"__node_get_global" => {
					let key = a0.as_str_lossy();
					Ok(h.globals.get(&key).cloned().unwrap_or(JsVal::Undefined))
				}
				_ => Ok(JsVal::Undefined),
			}
		}),
	};

	match result {
		Ok(val) => {
			let host: &mut HostState = unsafe { &mut *(*vmctx).host };
			unsafe { encode_wasm_val(vmctx, &mut host.mem_backing, &val, 0) }
		}
		Err(err) => {
			if let Some(code_str) = err.strip_prefix("__PROCESS_EXIT__:") {
				let code = code_str.trim().parse::<i32>().unwrap_or(0);
				ACTIVE_HOST.with(|slot| {
					if let Some(h) = slot.borrow_mut().as_mut() {
						h.process_exit = Some(code);
					}
				});
				unsafe {
					(*vmctx).trapped.store(1, Ordering::Relaxed);
				}
				return VAL_UNDEF;
			}
			let ctx = unsafe { &mut *vmctx };
			ctx.trapped.store(1, Ordering::Relaxed);
			let host = unsafe { &mut *ctx.host };
			let (name, message) = match err.split_once(':') {
				Some((n, m)) => (n.trim().to_owned(), m.trim().to_owned()),
				None => ("Error".to_owned(), err),
			};
			host.error = Some(JsError {
				name,
				message,
				loc_idx: -1,
			});
			VAL_UNDEF
		}
	}
}

// ---------------------------------------------------------------------------
// OXC pre-pass: rewrite require(), Node module calls, and REPL last expression
// ---------------------------------------------------------------------------

struct PreparedSource {
	code: String,
	captured_last: bool,
	new_aliases: HashMap<String, String>,
}

const STATIC_NODE_GLOBALS: &[&str] = &["console", "process", "Buffer", "performance"];

fn prepare_source(source: &str, existing_aliases: &HashMap<String, String>) -> PreparedSource {
	let allocator = Allocator::default();
	let script_ret = Parser::new(&allocator, source, SourceType::script())
		.with_options(ParseOptions {
			preserve_parens: true,
			..ParseOptions::default()
		})
		.parse();
	let ret = if script_ret.diagnostics.is_empty() {
		script_ret
	} else {
		// Fall back to module goal so top-level `await` (e.g. in REPL) parses and gets
		// `__node_set_last(...)` wrapped cleanly.
		Parser::new(&allocator, source, SourceType::mjs())
			.with_options(ParseOptions {
				preserve_parens: true,
				..ParseOptions::default()
			})
			.parse()
	};

	if !ret.diagnostics.is_empty() {
		return PreparedSource {
			code: source.to_owned(),
			captured_last: false,
			new_aliases: HashMap::new(),
		};
	}

	let mut aliases = existing_aliases.clone();
	let mut new_aliases = HashMap::new();
	let mut edits: Vec<(usize, usize, String)> = Vec::new();
	let mut persist_stmts: Vec<String> = Vec::new();

	// Collect `const x = require('node:foo')` aliases
	for stmt in &ret.program.body {
		if let Statement::VariableDeclaration(vd) = stmt {
			for decl in &vd.declarations {
				if let BindingPattern::BindingIdentifier(id) = &decl.id {
					let var_name = id.name.as_str().to_owned();
					if let Some(Expression::CallExpression(call)) = &decl.init {
						if matches!(&call.callee, Expression::Identifier(cid) if cid.name == "require") {
							if let Some(Argument::StringLiteral(s)) = call.arguments.first() {
								if let Some(raw_spec) = s.value.as_str() {
									let spec = node::module_mod::normalize_specifier(raw_spec);
									if node::module_mod::is_builtin(spec) {
										aliases.insert(var_name.clone(), spec.to_owned());
										new_aliases.insert(var_name.clone(), spec.to_owned());
									}
								}
							}
						}
					}
					let mut stmt = String::with_capacity(var_name.len() * 2 + 24);
					stmt.push_str("__node_set_global(\"");
					stmt.push_str(&var_name);
					stmt.push_str("\", ");
					stmt.push_str(&var_name);
					stmt.push_str(");");
					persist_stmts.push(stmt);
				}
			}
		} else if let Statement::FunctionDeclaration(fd) = stmt {
			if let Some(id) = &fd.id {
				let fn_name = id.name.as_str();
				let mut stmt = String::with_capacity(fn_name.len() * 2 + 24);
				stmt.push_str("__node_set_global(\"");
				stmt.push_str(fn_name);
				stmt.push_str("\", ");
				stmt.push_str(fn_name);
				stmt.push_str(");");
				persist_stmts.push(stmt);
			}
		} else if let Statement::ClassDeclaration(cd) = stmt {
			if let Some(id) = &cd.id {
				let cls_name = id.name.as_str();
				let mut stmt = String::with_capacity(cls_name.len() * 2 + 24);
				stmt.push_str("__node_set_global(\"");
				stmt.push_str(cls_name);
				stmt.push_str("\", ");
				stmt.push_str(cls_name);
				stmt.push_str(");");
				persist_stmts.push(stmt);
			}
		}
	}

	// Walk statements to rewrite `mod.method(...args)` -> `__node_call("mod.method", [...args])`
	collect_node_call_edits(&ret.program, source, &aliases, &mut edits);

	// Capture final expression statement (or standalone string directive like `"hello"`) for REPL `_` & printing
	let mut captured_last = false;
	if let Some(Statement::ExpressionStatement(es)) = ret.program.body.last() {
		let start = es.expression.span().start as usize;
		let end = es.expression.span().end as usize;
		let has_overlapping_edit = edits.iter().any(|(s, e, _)| *s >= start && *e <= end);
		if !has_overlapping_edit {
			let expr_src = &source[start..end];
			let mut repl = String::with_capacity(expr_src.len() + 17);
			repl.push_str("__node_set_last(");
			repl.push_str(expr_src);
			repl.push(')');
			edits.push((start, end, repl));
			captured_last = true;
		} else {
			// Apply edits inside the expression first, then wrap
			let inner = apply_edits_slice(source, start, end, &edits);
			edits.retain(|(s, e, _)| !(*s >= start && *e <= end));
			let mut repl = String::with_capacity(inner.len() + 17);
			repl.push_str("__node_set_last(");
			repl.push_str(&inner);
			repl.push(')');
			edits.push((start, end, repl));
			captured_last = true;
		}
	} else if ret.program.body.is_empty() {
		if let Some(dir) = ret.program.directives.last() {
			let start = dir.expression.span.start as usize;
			let end = dir.expression.span.end as usize;
			let expr_src = &source[start..end];
			let mut repl = String::with_capacity(expr_src.len() + 17);
			repl.push_str("__node_set_last(");
			repl.push_str(expr_src);
			repl.push(')');
			edits.push((start, end, repl));
			captured_last = true;
		}
	}

	// Apply edits preserving reverse-span overlap precedence in O(N + E)
	edits.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
	let mut last_start = usize::MAX;
	let mut kept = 0usize;
	for i in 0..edits.len() {
		let (s, e, _) = edits[i];
		if e <= last_start && s <= e && e <= source.len() {
			last_start = s;
			edits.swap(kept, i);
			kept += 1;
		}
	}
	edits.truncate(kept);
	let persist_len: usize = persist_stmts.iter().map(|s| 1 + s.len()).sum();
	let mut out = String::with_capacity(source.len() + persist_len + 16);
	let mut cursor = 0usize;
	for (s, e, repl) in edits.into_iter().rev() {
		out.push_str(&source[cursor..s]);
		out.push_str(&repl);
		cursor = e;
	}
	out.push_str(&source[cursor..]);

	for stmt in &persist_stmts {
		out.push('\n');
		out.push_str(stmt);
	}

	PreparedSource {
		code: out,
		captured_last,
		new_aliases,
	}
}

fn apply_edits_slice(
	source: &str,
	range_start: usize,
	range_end: usize,
	edits: &[(usize, usize, String)],
) -> String {
	let mut inner: Vec<(usize, usize, &str)> = edits
		.iter()
		.filter(|(s, e, _)| *s >= range_start && *e <= range_end)
		.map(|(s, e, r)| (*s - range_start, *e - range_start, r.as_str()))
		.collect();
	inner.sort_by(|a, b| b.0.cmp(&a.0));
	let src = &source[range_start..range_end];
	let mut last_start = usize::MAX;
	let mut kept = 0usize;
	for i in 0..inner.len() {
		let (s, e, _) = inner[i];
		if e <= last_start && s <= e && e <= src.len() {
			last_start = s;
			inner[kept] = inner[i];
			kept += 1;
		}
	}
	inner.truncate(kept);
	let mut buf = String::with_capacity(src.len() + 16);
	let mut cursor = 0usize;
	for (s, e, r) in inner.into_iter().rev() {
		buf.push_str(&src[cursor..s]);
		buf.push_str(r);
		cursor = e;
	}
	buf.push_str(&src[cursor..]);
	buf
}

fn collect_node_call_edits<'a>(
	program: &'a Program<'a>,
	source: &'a str,
	aliases: &HashMap<String, String>,
	edits: &mut Vec<(usize, usize, String)>,
) {
	use oxc::ast_visit::Visit;

	struct Rewriter<'s> {
		source: &'s str,
		scopes: Vec<HashMap<String, String>>,
		edits: &'s mut Vec<(usize, usize, String)>,
	}

	impl<'s> Rewriter<'s> {
		fn lookup_alias(&self, name: &str) -> Option<&str> {
			for scope in self.scopes.iter().rev() {
				if let Some(m) = scope.get(name) {
					return Some(m.as_str());
				}
			}
			None
		}

		fn extract_builtin_require(call: &CallExpression<'_>) -> Option<&'static str> {
			if matches!(&call.callee, Expression::Identifier(cid) if cid.name == "require") {
				if let Some(Argument::StringLiteral(s)) = call.arguments.first() {
					if let Some(raw_spec) = s.value.as_str() {
						let spec = node::module_mod::normalize_specifier(raw_spec);
						if let Some(found) = node::module_mod::BUILTIN_MODULES
							.iter()
							.copied()
							.find(|&b| b == spec)
						{
							return Some(found);
						}
					}
				}
			}
			None
		}
	}

	impl<'a, 's> Visit<'a> for Rewriter<'s> {
		fn visit_block_statement(&mut self, block: &BlockStatement<'a>) {
			self.scopes.push(HashMap::new());
			oxc::ast_visit::walk::walk_block_statement(self, block);
			self.scopes.pop();
		}

		fn visit_function_body(&mut self, body: &FunctionBody<'a>) {
			self.scopes.push(HashMap::new());
			oxc::ast_visit::walk::walk_function_body(self, body);
			self.scopes.pop();
		}

		fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
			if let BindingPattern::BindingIdentifier(id) = &decl.id {
				if let Some(Expression::CallExpression(call)) = &decl.init {
					if let Some(spec) = Self::extract_builtin_require(call) {
						if let Some(cur) = self.scopes.last_mut() {
							cur.insert(id.name.as_str().to_owned(), spec.to_owned());
						}
					}
				}
			}
			oxc::ast_visit::walk::walk_variable_declarator(self, decl);
		}

		fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
			// Bare global queueMicrotask(fn): enqueue directly on the engine's Promise
			// microtask FIFO so interleaved Promise.then and queueMicrotask match Node order.
			if let Expression::Identifier(fn_id) = &call.callee {
				let fn_name = fn_id.name.as_str();
				if fn_name == "queueMicrotask" && call.arguments.len() == 1 {
					let start = call.span.start as usize;
					let end = call.span.end as usize;
					let arg_sp = call.arguments[0].span();
					let arg_src = &self.source[arg_sp.start as usize..arg_sp.end as usize];
					const PREFIX: &str = "Promise.resolve().then(";
					let mut repl = String::with_capacity(PREFIX.len() + arg_src.len() + 1);
					repl.push_str(PREFIX);
					repl.push_str(arg_src);
					repl.push(')');
					self.edits.push((start, end, repl));
					return;
				}
				// Bare global timer calls: setTimeout, setInterval, clearTimeout, clearInterval,
				// setImmediate, clearImmediate
				if matches!(
					fn_name,
					"setTimeout"
						| "setInterval"
						| "clearTimeout"
						| "clearInterval"
						| "setImmediate"
						| "clearImmediate"
				) {
					let start = call.span.start as usize;
					let end = call.span.end as usize;
					let mut call_src = String::with_capacity(fn_name.len() + call.arguments.len() * 12 + 28);
					call_src.push_str("__node_call(\"timers.");
					call_src.push_str(fn_name);
					call_src.push_str("\", [");
					for (i, a) in call.arguments.iter().enumerate() {
						if i > 0 {
							call_src.push_str(", ");
						}
						let sp = a.span();
						let raw = &self.source[sp.start as usize..sp.end as usize];
						match a {
							Argument::ArrowFunctionExpression(_) | Argument::FunctionExpression(_) => {
								call_src.push_str("__node_reg_cb(");
								if let Ok(escaped) = serde_json::to_string(raw) {
									call_src.push_str(&escaped);
								} else {
									call_src.push_str("\"\"");
								}
								call_src.push(')');
							}
							_ => call_src.push_str(raw),
						}
					}
					call_src.push_str("])");
					self.edits.push((start, end, call_src));
					return;
				}
			}

			// Direct `require('node:mod').method(...args)` call anywhere in code
			if let Expression::StaticMemberExpression(me) = &call.callee {
				if let Expression::CallExpression(req_call) = &me.object {
					if let Some(m) = Self::extract_builtin_require(req_call) {
						let prop_name = me.property.name.as_str();
						let start = call.span.start as usize;
						let end = call.span.end as usize;
						let mut call_src = String::with_capacity(m.len() + prop_name.len() + call.arguments.len() * 12 + 24);
						call_src.push_str("__node_call(\"");
						call_src.push_str(m);
						call_src.push('.');
						call_src.push_str(prop_name);
						call_src.push_str("\", [");
						for (i, a) in call.arguments.iter().enumerate() {
							if i > 0 {
								call_src.push_str(", ");
							}
							let sp = a.span();
							let raw = &self.source[sp.start as usize..sp.end as usize];
							match a {
								Argument::ArrowFunctionExpression(_) | Argument::FunctionExpression(_) => {
									call_src.push_str("__node_reg_cb(");
									if let Ok(escaped) = serde_json::to_string(raw) {
										call_src.push_str(&escaped);
									} else {
										call_src.push_str("\"\"");
									}
									call_src.push(')');
								}
								_ => call_src.push_str(raw),
							}
						}
						call_src.push_str("])");
						self.edits.push((start, end, call_src));
						return;
					}
				}
			}

			// 2-level calls: process.stdout.write(...) / process.stderr.write(...)
			if let Expression::StaticMemberExpression(outer) = &call.callee {
				if outer.property.name.as_str() == "write" {
					if let Expression::StaticMemberExpression(inner) = &outer.object {
						if let Expression::Identifier(root_id) = &inner.object {
							if root_id.name.as_str() == "process"
								&& matches!(inner.property.name.as_str(), "stdout" | "stderr")
							{
								let target = if inner.property.name.as_str() == "stdout" {
									"process.stdout_write"
								} else {
									"process.stderr_write"
								};
								let start = call.span.start as usize;
								let end = call.span.end as usize;
								let mut call_src = String::with_capacity(target.len() + call.arguments.len() * 12 + 20);
								call_src.push_str("__node_call(\"");
								call_src.push_str(target);
								call_src.push_str("\", [");
								for (i, a) in call.arguments.iter().enumerate() {
									if i > 0 {
										call_src.push_str(", ");
									}
									let sp = a.span();
									call_src.push_str(&self.source[sp.start as usize..sp.end as usize]);
								}
								call_src.push_str("])");
								self.edits.push((start, end, call_src));
								return;
							}
						}
					}
				}
			}

			if let Expression::StaticMemberExpression(me) = &call.callee {
				if let Expression::Identifier(obj_id) = &me.object {
					let obj_name = obj_id.name.as_str();
					let prop_name = me.property.name.as_str();
					// Route console.* (including console.log for Node util.inspect formatting),
					// process.*, Buffer.*, performance.*, and required node:* module aliases
					// in any lexical scope.
					let mod_name = if let Some(mapped) = self.lookup_alias(obj_name) {
						Some(mapped.to_owned())
					} else if STATIC_NODE_GLOBALS.contains(&obj_name) {
						Some(obj_name.to_owned())
					} else {
						None
					};

					if let Some(m) = mod_name {
						let start = call.span.start as usize;
						let end = call.span.end as usize;
						let mut call_src = String::with_capacity(m.len() + prop_name.len() + call.arguments.len() * 12 + 24);
						call_src.push_str("__node_call(\"");
						call_src.push_str(&m);
						call_src.push('.');
						call_src.push_str(prop_name);
						call_src.push_str("\", [");
						for (i, a) in call.arguments.iter().enumerate() {
							if i > 0 {
								call_src.push_str(", ");
							}
							let sp = a.span();
							let raw = &self.source[sp.start as usize..sp.end as usize];
							match a {
								Argument::ArrowFunctionExpression(_) | Argument::FunctionExpression(_) => {
									call_src.push_str("__node_reg_cb(");
									if let Ok(escaped) = serde_json::to_string(raw) {
										call_src.push_str(&escaped);
									} else {
										call_src.push_str("\"\"");
									}
									call_src.push(')');
								}
								_ => call_src.push_str(raw),
							}
						}
						call_src.push_str("])");
						self.edits.push((start, end, call_src));
						return;
					}
				}
			}
			oxc::ast_visit::walk::walk_call_expression(self, call);
		}
	}

	let mut rw = Rewriter {
		source,
		scopes: vec![aliases.clone()],
		edits,
	};
	rw.visit_program(program);
}
