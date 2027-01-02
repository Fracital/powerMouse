//! Cranelift-JIT execution backend for `js2wasm` (zero-V8 Remote Worker Phase 1).
//!
//! Compiles JavaScript source to MVP WebAssembly via `js2wasm::compile_js_to_wasm`,
//! lowers the emitted WASM to native machine code via `cranelift-jit`, wires host
//! imports (`__rw_log` / `console.log`, `__rw_send_binary`, `throw_error`), and
//! exposes both a Rust API and a C ABI (`js2wasm_runner_run`, `js2wasm_runner_free`).

#![allow(clippy::missing_safety_doc)]

pub mod coro;
pub mod gc;
pub mod interp;
pub mod jit;
pub mod runtime;
pub mod wasm;
pub mod wasm_engine;

use std::cell::RefCell;

#[inline]
fn format_err_pair(name: &str, msg: &str) -> String {
	let mut out = String::with_capacity(name.len() + 2 + msg.len());
	out.push_str(name);
	out.push_str(": ");
	out.push_str(msg);
	out
}

#[inline]
fn push_u32_dec(out: &mut String, mut n: u32) {
	if n == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 10];
	let mut pos = 10usize;
	while n > 0 {
		pos -= 1;
		buf[pos] = b'0' + (n % 10) as u8;
		n /= 10;
	}
	// SAFETY: buf[pos..10] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..10]) });
}

pub use coro::{
	CallId, CoroId, CoroScheduler, CoroSession, CoroStatus, PendingHostCall, ResumeResult,
	SuspendReason, TrapHandle, coro_await_host, coro_current, coro_sleep_ms, coro_spawn,
	coro_yield, format_outbound_calls_json,
};
pub use wasm_engine::{
	DEFAULT_WASM_EPOCH_DEADLINE, DEFAULT_WASM_FUEL_BUDGET, DEFAULT_WASM_MAX_INSTANCES,
	DEFAULT_WASM_MAX_MEMORIES, DEFAULT_WASM_MAX_MEMORY_BYTES, DEFAULT_WASM_MAX_TABLE_ELEMENTS,
	DEFAULT_WASM_MAX_TABLES, WEBASSEMBLY_PRELUDE_JS, WasmLimits, WasmRuntime,
};
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use js2wasm::{
	COMPILER_HEAP_TAG_ARR, COMPILER_HEAP_TAG_ARRAYBUF, COMPILER_HEAP_TAG_TA, COMPILER_TAG_HI_ARR,
	COMPILER_TAG_HI_ARRAYBUF, COMPILER_TAG_HI_TA, CompileOutput, compile_js_to_wasm,
	compile_js_to_wasm_with_bases_and_cancel,
};
use jit::{
	COMPILE_TERMINATED_MSG, CompiledModule, compile_into_jit_with_opts, jit_execute,
};
pub use runtime::{
	HDR_HEAP_PTR, HostState, Js2wasmHostBindings, JsError, RwCallArgsFn, STATIC_DATA_START,
	SessionLogCb, SessionSendCb, TAG_HI_CLOSURE, TRAP_TERMINATED, VmContext, WASM_PAGE_SIZE,
	decode_json_to_val, encode_val_json, host_global_call_n, pack_json_args_array,
	parse_json_array_elements,
};
pub use lowerer::{FLAG_ALLOW_SLOPPY, LowerResult, lower_compartment_script};
use wasm::parse_module;

#[derive(Debug, Clone)]
pub struct RunResult {
	pub exit_code: i32,
	pub compiled: CompileOutput,
	pub logs: Vec<String>,
	pub binary_frames: Vec<Vec<u8>>,
	pub error: Option<JsError>,
}

/// Compile JavaScript source to MVP WASM and JIT-execute it via Cranelift.
pub fn run_js(source: &str, script_url: &str) -> Result<RunResult, String> {
	let compiled = compile_js_to_wasm(source, script_url)?;
	let module = parse_module(&compiled.wasm_binary)?;
	let exec = jit_execute(&module)?;
	Ok(RunResult {
		exit_code: exec.exit_code,
		compiled,
		logs: exec.logs,
		binary_frames: exec.binary_frames,
		error: exec.error,
	})
}

/// Extract a valid `//# sourceURL=` / `//@ sourceURL=` comment line from a JS body.
/// Only matches standalone comment lines (never string literals like lodash `_.template`),
/// and rejects empty, overlong (>512), or whitespace/quote/control-bearing values.
fn extract_source_url(body: &str) -> Option<&str> {
	for line in body.lines().rev() {
		let trimmed = line.trim_start_matches([' ', '\t']);
		let Some(rest) = trimmed
			.strip_prefix("//# sourceURL=")
			.or_else(|| trimmed.strip_prefix("//@ sourceURL="))
		else {
			continue;
		};
		let val = rest.trim();
		if val.is_empty() || val.len() > 512 {
			continue;
		}
		if val
			.chars()
			.any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '`'))
		{
			continue;
		}
		return Some(val);
	}
	None
}

// ---------------------------------------------------------------------------
// Process-wide cross-session Cranelift module cache
// ---------------------------------------------------------------------------

struct CachedDataSegment {
	offset: usize,
	bytes: Vec<u8>,
}

/// Immutable, finalized Cranelift-JIT code shared across `Js2wasmSession` instances.
///
/// Generated machine code is fully parameterized by `vmctx: *mut VmContext`, so
/// any session compiling the same `(source, url, static_data_base, table_base)`
/// can execute the shared machine code against its own `VmContext`, linear memory,
/// funcref table, globals, and `Js2wasmHostBindings`.
pub struct SharedCompiledModule {
	compiled: Option<CompiledModule>,
	pub main_ptr: *const u8,
	pub main_local_idx: Option<usize>,
	pub invoke_val_ptr: Option<*const u8>,
	pub invoke_val_n_ptr: Option<*const u8>,
	pub promise_drain_ptr: Option<*const u8>,
	pub promise_take_unhandled_ptr: Option<*const u8>,
	pub promise_get_state_ptr: Option<*const u8>,
	pub promise_get_value_ptr: Option<*const u8>,
	pub mem_min: u32,
	pub table_min: u32,
	pub initial_heap_top: u32,
	data_segments: Vec<CachedDataSegment>,
	table_entries: Vec<(usize, *const u8)>,
	lazy_module: Option<Arc<jit::LazyModule>>,
	lazy_table_entries: Vec<(usize, usize)>,
	script_url: String,
	table_base: u32,
	total_bodies: usize,
	user_func_base: usize,
	func_debug: Vec<(String, u32, u32, String)>,
}

// Finalized JIT code pages are immutable/read-only after `finalize_definitions()`.
// `Drop` frees executable memory only once the final `Arc` refcount hits zero.
unsafe impl Send for SharedCompiledModule {}
unsafe impl Sync for SharedCompiledModule {}

impl Drop for SharedCompiledModule {
	fn drop(&mut self) {
		if let Some(m) = self.compiled.take() {
			unsafe {
				m.free_memory();
			}
		}
	}
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ModuleCacheKey {
	layout_fingerprint: u64,
	static_data_base: u32,
	table_base: u32,
	url: String,
	src_len: usize,
	src_hash: u64,
}

/// Stable fingerprint of the `js2wasm` engine version, `VmContext` ABI layout,
/// fixed linear-memory header constants, and compiler + runtime heap/value tags.
/// Prevents a cached module compiled against one layout from ever being linked
/// against another.
fn engine_layout_fingerprint() -> u64 {
	// Fail loudly at compile time if compiler and runtime tag values drift apart.
	const _: () = assert!(COMPILER_HEAP_TAG_ARR == runtime::HEAP_TAG_ARR);
	const _: () = assert!(COMPILER_HEAP_TAG_ARRAYBUF == runtime::HEAP_TAG_ARRAYBUF);
	const _: () = assert!(COMPILER_HEAP_TAG_TA == runtime::HEAP_TAG_TA);
	const _: () = assert!(COMPILER_TAG_HI_ARR == runtime::TAG_HI_ARR);
	const _: () = assert!(COMPILER_TAG_HI_ARRAYBUF == runtime::TAG_HI_ARRAYBUF);
	const _: () = assert!(COMPILER_TAG_HI_TA == runtime::TAG_HI_TA);

	let mut h = fnv1a_64(env!("CARGO_PKG_VERSION").as_bytes());
	let fields: [usize; 18] = [
		std::mem::size_of::<VmContext>(),
		runtime::OFF_TRAPPED as usize,
		runtime::OFF_MEM_PAGES as usize,
		runtime::OFF_TABLE_LEN as usize,
		runtime::OFF_MEM_PTR as usize,
		runtime::OFF_MEM_LEN as usize,
		runtime::OFF_TABLE_PTR as usize,
		STATIC_DATA_START as usize,
		HDR_HEAP_PTR,
		runtime::HEAP_TAG_ARR as usize,
		runtime::HEAP_TAG_ARRAYBUF as usize,
		runtime::HEAP_TAG_TA as usize,
		COMPILER_HEAP_TAG_ARR as usize,
		COMPILER_HEAP_TAG_ARRAYBUF as usize,
		COMPILER_HEAP_TAG_TA as usize,
		COMPILER_TAG_HI_ARR as u32 as usize,
		COMPILER_TAG_HI_ARRAYBUF as u32 as usize,
		COMPILER_TAG_HI_TA as u32 as usize,
	];
	for f in fields {
		h ^= f as u64;
		h = h.wrapping_mul(0x0000_0100_0000_01b3);
	}
	h
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
	let mut h: u64 = 0xcbf2_9ce4_8422_2325;
	for &b in bytes {
		h ^= b as u64;
		h = h.wrapping_mul(0x0000_0100_0000_01b3);
	}
	h
}

enum FlightState {
	Compiling,
	Ready(Arc<SharedCompiledModule>),
	Failed(String),
}

struct ModuleFlight {
	state: Mutex<FlightState>,
	cv: Condvar,
	pinned: AtomicBool,
	last_used_seq: AtomicU64,
}

impl ModuleFlight {
	fn new(pinned: bool) -> Self {
		Self {
			state: Mutex::new(FlightState::Compiling),
			cv: Condvar::new(),
			pinned: AtomicBool::new(pinned),
			last_used_seq: AtomicU64::new(MODULE_CACHE_SEQ.fetch_add(1, Ordering::Relaxed)),
		}
	}
}

/// RAII guard that removes an incomplete cache entry and wakes waiters if the
/// leader thread exits early via error, trap abort, or panic.
struct FlightGuard {
	key: ModuleCacheKey,
	flight: Arc<ModuleFlight>,
	finished: bool,
}

impl FlightGuard {
	fn complete_ok(mut self, shared: Arc<SharedCompiledModule>) {
		self.finished = true;
		if let Ok(mut st) = self.flight.state.lock() {
			*st = FlightState::Ready(shared);
		}
		self.flight.cv.notify_all();
	}

	fn complete_err(mut self, err: String) {
		self.finished = true;
		if let Ok(mut map) = module_cache().lock() {
			// Only remove if this flight is still the installed entry.
			if let Some(cur) = map.get(&self.key)
				&& Arc::ptr_eq(cur, &self.flight)
			{
				map.remove(&self.key);
			}
		}
		if let Ok(mut st) = self.flight.state.lock() {
			*st = FlightState::Failed(err);
		}
		self.flight.cv.notify_all();
	}
}

impl Drop for FlightGuard {
	fn drop(&mut self) {
		if !self.finished {
			if let Ok(mut map) = module_cache().lock()
				&& let Some(cur) = map.get(&self.key)
				&& Arc::ptr_eq(cur, &self.flight)
			{
				map.remove(&self.key);
			}
			if let Ok(mut st) = self.flight.state.lock() {
				*st = FlightState::Failed("compilation aborted unexpectedly".to_owned());
			}
			self.flight.cv.notify_all();
		}
	}
}

const MODULE_CACHE_MAX_ENTRIES: usize = 32;
const MODULE_CACHE_MAX_SINGLE_SRC_BYTES: usize = 4 * 1024 * 1024;

static MODULE_CACHE: OnceLock<Mutex<HashMap<ModuleCacheKey, Arc<ModuleFlight>>>> = OnceLock::new();
static MODULE_CACHE_HITS: AtomicUsize = AtomicUsize::new(0);
static MODULE_CACHE_MISSES: AtomicUsize = AtomicUsize::new(0);
static MODULE_CACHE_SEQ: AtomicU64 = AtomicU64::new(1);

fn module_cache() -> &'static Mutex<HashMap<ModuleCacheKey, Arc<ModuleFlight>>> {
	MODULE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Return `(hits, misses, cached_entries)` for the cross-session JIT module cache.
pub fn module_cache_stats() -> (usize, usize, usize) {
	let entries = module_cache().lock().map(|m| m.len()).unwrap_or(0);
	(
		MODULE_CACHE_HITS.load(Ordering::Acquire),
		MODULE_CACHE_MISSES.load(Ordering::Acquire),
		entries,
	)
}

/// Clear all cached modules from the process-wide JIT cache. Existing sessions
/// holding an `Arc<SharedCompiledModule>` keep their code alive until dropped.
pub fn clear_module_cache() {
	if let Ok(mut map) = module_cache().lock() {
		map.clear();
	}
}

/// Dynamic guest scripts skip ahead-of-time Cranelift JIT compilation
/// regardless of function count and run through the bytecode interpreter with
/// bounded lazy tier-up for hot small functions. Hot runtime bundles
/// (`rw_bootstrap.js`, `rw_polyfills.js`, `vdomWorker.js`) keep
/// `fast_compile = false` and stay Cranelift-JIT-compiled.

fn is_hot_runtime_bundle(script_url: &str) -> bool {
	let base = script_url.rsplit('/').next().unwrap_or(script_url);
	matches!(base, "rw_bootstrap.js" | "rw_polyfills.js" | "vdomWorker.js")
}

/// Pin all boot runtime bundles (including `rw_gl_polyfill.js`, which stays
/// `fast_compile = true`) in `MODULE_CACHE` so heavy guest pages cannot LRU-
/// evict them and trigger 30s+ cold recompiles on subsequent sessions.
fn is_pinned_runtime_bundle(script_url: &str) -> bool {
	let base = script_url.rsplit('/').next().unwrap_or(script_url);
	matches!(
		base,
		"rw_bootstrap.js" | "rw_polyfills.js" | "rw_gl_polyfill.js" | "vdomWorker.js"
	)
}

fn compile_shared_module(
	source: &str,
	script_url: &str,
	static_data_base: u32,
	table_base: u32,
	trap: Option<&AtomicI32>,
	fast_compile: bool,
) -> Result<Arc<SharedCompiledModule>, String> {
	if let Some(flag) = trap
		&& flag.load(Ordering::Acquire) == TRAP_TERMINATED
	{
		return Err(COMPILE_TERMINATED_MSG.to_owned());
	}
	let compiled_wasm = compile_js_to_wasm_with_bases_and_cancel(
		source,
		script_url,
		static_data_base,
		table_base,
		trap,
	)
	.map_err(|e| {
		if let Some(flag) = trap
			&& flag.load(Ordering::Acquire) == TRAP_TERMINATED
		{
			return COMPILE_TERMINATED_MSG.to_owned();
		}
		e
	})?;
	if let Some(flag) = trap
		&& flag.load(Ordering::Acquire) == TRAP_TERMINATED
	{
		return Err(COMPILE_TERMINATED_MSG.to_owned());
	}
	let module = parse_module(&compiled_wasm.wasm_binary)?;

	let mut data_segments = Vec::with_capacity(module.data_segments.len());
	for seg in &module.data_segments {
		let offset = seg.offset as usize;
		let _ = offset
			.checked_add(seg.bytes.len())
			.ok_or_else(|| "data segment offset overflow".to_owned())?;
		data_segments.push(CachedDataSegment {
			offset,
			bytes: seg.bytes.clone(),
		});
	}

	let n_imports = module.imports.len();
	if fast_compile {
		let main_fidx = module
			.export_func("__vdom_main")
			.ok_or_else(|| "wasm module missing __vdom_main export".to_owned())? as usize;
		if main_fidx < n_imports {
			return Err("__vdom_main export is an import".to_owned());
		}
		let main_local_idx = main_fidx - n_imports;
		let mut lazy_table_entries = Vec::new();
		for elem in &module.elements {
			for (i, &fidx) in elem.func_indices.iter().enumerate() {
				let slot = elem.offset as usize + i;
				let fidx_usize = fidx as usize;
				if fidx_usize >= n_imports && fidx_usize - n_imports < module.bodies.len() {
					lazy_table_entries.push((slot, fidx_usize - n_imports));
				} else {
					let mut msg = String::with_capacity(54);
					msg.push_str("element references invalid or imported func ");
					push_u64_dec(&mut msg, u64::from(fidx));
					return Err(msg);
				}
			}
		}
		let mem_min = module.mem_min;
		let table_min = module.table_min;
		let total_bodies = module.bodies.len();
		let elem_base_offset = module.elements.first().map(|e| e.offset as usize).unwrap_or(0);
		let mut exact_user_base = total_bodies.saturating_sub(compiled_wasm.functions.len());
		if let Some(first_fn) = compiled_wasm.functions.first() {
			let slot_in_elem = (first_fn.fn_table_idx as usize).saturating_sub(elem_base_offset);
			if let Some(elem) = module.elements.first()
				&& let Some(&fidx) = elem.func_indices.get(slot_in_elem)
				&& (fidx as usize) >= n_imports
			{
				exact_user_base = (fidx as usize) - n_imports;
			}
		}
		let user_func_base = exact_user_base;
		let eager_ptrs = vec![std::ptr::null(); total_bodies];
		let lazy_module = Arc::new(
			jit::LazyModule::new(Arc::new(module), eager_ptrs)
				.with_script_url(script_url.to_owned()),
		);
		let func_debug: Vec<(String, u32, u32, String)> = compiled_wasm
			.functions
			.iter()
			.map(|f| {
				let snip: String = f.source.chars().take(80).collect();
				(f.name.clone(), f.line, f.col, snip.replace('\n', " "))
			})
			.collect();
		return Ok(Arc::new(SharedCompiledModule {
			compiled: None,
			main_ptr: std::ptr::null(),
			main_local_idx: Some(main_local_idx),
			invoke_val_ptr: None,
			invoke_val_n_ptr: None,
			promise_drain_ptr: None,
			promise_take_unhandled_ptr: None,
			promise_get_state_ptr: None,
			promise_get_value_ptr: None,
			mem_min,
			table_min,
			initial_heap_top: compiled_wasm.initial_heap_top,
			data_segments,
			table_entries: Vec::new(),
			lazy_module: Some(lazy_module),
			lazy_table_entries,
			script_url: script_url.to_owned(),
			table_base,
			total_bodies,
			user_func_base,
			func_debug,
		}));
	}

	let compiled = compile_into_jit_with_opts(&module, trap, fast_compile)?;

	let mut table_entries = Vec::new();
	let mut lazy_table_entries = Vec::new();
	for elem in &module.elements {
		for (i, &fidx) in elem.func_indices.iter().enumerate() {
			let slot = elem.offset as usize + i;
			if let Some(ptr) = compiled.func_ptr(fidx as usize, n_imports) {
				table_entries.push((slot, ptr));
			} else if compiled.lazy_module.is_some() && (fidx as usize) >= n_imports {
				lazy_table_entries.push((slot, (fidx as usize) - n_imports));
			} else {
				let mut msg = String::with_capacity(45);
				msg.push_str("element references uncompiled func ");
				push_u64_dec(&mut msg, u64::from(fidx));
				return Err(msg);
			}
		}
	}

	let lazy_module = compiled.lazy_module.clone();
	let main_ptr = compiled.main_ptr;
	let invoke_val_ptr = compiled.invoke_val_ptr;
	let invoke_val_n_ptr = compiled.invoke_val_n_ptr;
	let promise_drain_ptr = compiled.promise_drain_ptr;
	let promise_take_unhandled_ptr = compiled.promise_take_unhandled_ptr;
	let promise_get_state_ptr = compiled.promise_get_state_ptr;
	let promise_get_value_ptr = compiled.promise_get_value_ptr;
	let total_bodies = module.bodies.len();
	let elem_base_offset = module.elements.first().map(|e| e.offset as usize).unwrap_or(0);
	let mut exact_user_base = total_bodies.saturating_sub(compiled_wasm.functions.len());
	if let Some(first_fn) = compiled_wasm.functions.first() {
		let slot_in_elem = (first_fn.fn_table_idx as usize).saturating_sub(elem_base_offset);
		if let Some(elem) = module.elements.first()
			&& let Some(&fidx) = elem.func_indices.get(slot_in_elem)
			&& (fidx as usize) >= n_imports
		{
			exact_user_base = (fidx as usize) - n_imports;
		}
	}
	let user_func_base = exact_user_base;
	let func_debug: Vec<(String, u32, u32, String)> = compiled_wasm
		.functions
		.iter()
		.map(|f| {
			let snip: String = f.source.chars().take(80).collect();
			(f.name.clone(), f.line, f.col, snip.replace('\n', " "))
		})
		.collect();
	Ok(Arc::new(SharedCompiledModule {
		compiled: Some(compiled),
		main_ptr,
		main_local_idx: None,
		invoke_val_ptr,
		invoke_val_n_ptr,
		promise_drain_ptr,
		promise_take_unhandled_ptr,
		promise_get_state_ptr,
		promise_get_value_ptr,
		mem_min: module.mem_min,
		table_min: module.table_min,
		initial_heap_top: compiled_wasm.initial_heap_top,
		data_segments,
		table_entries,
		lazy_module,
		lazy_table_entries,
		script_url: script_url.to_owned(),
		table_base,
		total_bodies,
		user_func_base,
		func_debug,
	}))
}

/// Fetch a compiled module from `MODULE_CACHE` with per-key single-flight dedup.
///
/// Only one thread compiles a given key at a time. Concurrent callers missing
/// the same key wait on that flight's `Condvar` (polling their own `trap` flag
/// every 25 ms so a waiter receiving `SIGTERM` exits promptly without blocking
/// on the leader). If the leader is aborted by its own trap flag, the entry is
/// removed and waiters retry cleanly without publishing a partial module.
///
/// Returns `Ok((shared, was_hit))`.
fn get_or_compile_shared(
	source: &str,
	script_url: &str,
	static_data_base: u32,
	table_base: u32,
	trap: Option<&AtomicI32>,
	fast_compile: bool,
	pin_entry: bool,
) -> Result<(Arc<SharedCompiledModule>, bool), String> {
	let key = ModuleCacheKey {
		layout_fingerprint: engine_layout_fingerprint(),
		static_data_base,
		table_base,
		url: script_url.to_owned(),
		src_len: source.len(),
		src_hash: fnv1a_64(source.as_bytes()),
	};

	// Bypass the global cache for oversized bundles so one-off large scripts never
	// pin megabytes of executable JIT pages in memory.
	if !pin_entry && source.len() > MODULE_CACHE_MAX_SINGLE_SRC_BYTES {
		let shared = compile_shared_module(
			source,
			script_url,
			static_data_base,
			table_base,
			trap,
			fast_compile,
		)?;
		return Ok((shared, false));
	}

	// Avoid pinning hundreds of tiny dynamic `new Function` chunks forever in the global cache.
	if !pin_entry && source.len() < 16_384 {
		let cur_len = module_cache().lock().map(|m| m.len()).unwrap_or(0);
		if cur_len >= MODULE_CACHE_MAX_ENTRIES {
			let shared = compile_shared_module(
				source,
				script_url,
				static_data_base,
				table_base,
				trap,
				true,
			)?;
			return Ok((shared, false));
		}
	}

	loop {
		if let Some(flag) = trap
			&& flag.load(Ordering::Acquire) == TRAP_TERMINATED
		{
			return Err(COMPILE_TERMINATED_MSG.to_owned());
		}

		let (flight, is_leader) = {
			let mut map = module_cache()
				.lock()
				.map_err(|_| "module cache mutex poisoned".to_owned())?;
			if let Some(existing) = map.get(&key) {
				if pin_entry {
					existing.pinned.store(true, Ordering::Relaxed);
				}
				existing
					.last_used_seq
					.store(MODULE_CACHE_SEQ.fetch_add(1, Ordering::Relaxed), Ordering::Relaxed);
				(existing.clone(), false)
			} else {
				// Evict oldest unpinned Ready entries when at capacity so repeated
				// sessions cannot accumulate anonymous r-xp JIT mappings forever.
				while map.len() >= MODULE_CACHE_MAX_ENTRIES {
					let victim = map
						.iter()
						.filter(|(_, f)| {
							!f.pinned.load(Ordering::Relaxed)
								&& f.state
									.try_lock()
									.map(|st| matches!(&*st, FlightState::Ready(_)))
									.unwrap_or(false)
						})
						.min_by_key(|(_, f)| f.last_used_seq.load(Ordering::Relaxed))
						.map(|(k, _)| k.clone());
					if let Some(k) = victim {
						map.remove(&k);
					} else {
						break;
					}
				}
				if !pin_entry && map.len() >= MODULE_CACHE_MAX_ENTRIES {
					drop(map);
					let shared = compile_shared_module(
						source,
						script_url,
						static_data_base,
						table_base,
						trap,
						fast_compile,
					)?;
					return Ok((shared, false));
				}
				let f = Arc::new(ModuleFlight::new(pin_entry));
				map.insert(key.clone(), f.clone());
				(f, true)
			}
		};

		let debug_cache = std::env::var_os("STOMP_RW_CACHE_DEBUG").is_some();
		if is_leader {
			if debug_cache {
				eprintln!(
					"[modcache] MISS(leader) url={} src_len={} hash=0x{:016x} data_base=0x{:x} table_base=0x{:x} layout_fp=0x{:016x}",
					key.url, key.src_len, key.src_hash, key.static_data_base, key.table_base, key.layout_fingerprint
				);
			}
			let guard = FlightGuard {
				key: key.clone(),
				flight: flight.clone(),
				finished: false,
			};
			MODULE_CACHE_MISSES.fetch_add(1, Ordering::Relaxed);
			match compile_shared_module(
				source,
				script_url,
				static_data_base,
				table_base,
				trap,
				fast_compile,
			) {
				Ok(shared) => {
					guard.complete_ok(shared.clone());
					return Ok((shared, false));
				}
				Err(err) => {
					guard.complete_err(err.clone());
					return Err(err);
				}
			}
		}

		// Follower path: wait for leader's flight while polling our own trap flag.
		let mut st = flight
			.state
			.lock()
			.map_err(|_| "module flight mutex poisoned".to_owned())?;
		let mut waited = false;
		loop {
			match &*st {
				FlightState::Ready(shared) => {
					MODULE_CACHE_HITS.fetch_add(1, Ordering::Relaxed);
					flight.last_used_seq.store(
						MODULE_CACHE_SEQ.fetch_add(1, Ordering::Relaxed),
						Ordering::Relaxed,
					);
					if debug_cache {
						eprintln!(
							"[modcache] {} url={} src_len={} hash=0x{:016x} data_base=0x{:x} table_base=0x{:x} layout_fp=0x{:016x}",
							if waited { "HIT(waited)" } else { "HIT" },
							key.url, key.src_len, key.src_hash, key.static_data_base, key.table_base, key.layout_fingerprint
						);
					}
					return Ok((shared.clone(), true));
				}
				FlightState::Failed(err) => {
					if err == COMPILE_TERMINATED_MSG {
						// Leader was terminated externally; drop lock and retry so
						// a live follower can compile instead of failing spuriously.
						break;
					}
					return Err(err.clone());
				}
				FlightState::Compiling => {
					waited = true;
					if let Some(flag) = trap
						&& flag.load(Ordering::Acquire) == TRAP_TERMINATED
					{
						return Err(COMPILE_TERMINATED_MSG.to_owned());
					}
					let (next_st, _) = flight
						.cv
						.wait_timeout(st, Duration::from_millis(25))
						.map_err(|_| "module flight condvar poisoned".to_owned())?;
					st = next_st;
				}
			}
		}
	}
}

/// Pre-compile and cache a JS module into `MODULE_CACHE` off the request path.
/// Returns `Ok(true)` if freshly compiled, `Ok(false)` if already cached.
pub fn warm_module_cache(
	source: &str,
	script_url: &str,
	static_data_base: u32,
	table_base: u32,
) -> Result<bool, String> {
	let (_, was_hit) =
		get_or_compile_shared(source, script_url, static_data_base, table_base, None, false, true)?;
	Ok(!was_hit)
}

// ---------------------------------------------------------------------------
// Persistent multi-script session
// ---------------------------------------------------------------------------

/// Persistent Cranelift-JIT session keeping compiled modules, linear memory,
/// funcref table, `HostState`, and coroutine scheduler alive across multiple
/// `eval` calls and suspended coroutines.
pub struct Js2wasmSession {
	modules: Vec<Arc<SharedCompiledModule>>,
	vmctx: Box<VmContext>,
	host: Box<HostState>,
	pub scheduler: CoroScheduler,
	wasm_runtime: Box<WasmRuntime>,
	wasm_installed: bool,
	eval_count: usize,
	last_error_utf8: Vec<u8>,
	gc: GcPolicy,
}

/// Default heap growth (bytes of `HDR_HEAP_PTR`) between automatic collections.
const GC_DEFAULT_THRESHOLD: usize = 16 << 20;

/// When the collector runs: between turns, never inside wasm, never while a coroutine
/// is live (their native stacks hold values the collector cannot see).
#[derive(Debug, Clone)]
pub struct GcPolicy {
	/// `JS2WASM_GC=0` turns automatic collection off.
	pub enabled: bool,
	/// `JS2WASM_GC_STRESS=1` collects after every turn.
	pub stress: bool,
	pub threshold: usize,
	/// `HDR_HEAP_PTR` after the last collection (or session start).
	pub last_heap: usize,
	/// Bytes on the free lists right after the last collection (room below the heap end).
	pub free_after: usize,
	/// A coroutine was ever created on this session's scheduler.
	pub coros_spawned: bool,
	pub runs: u32,
}

impl GcPolicy {
	fn from_env() -> Self {
		let on = |k: &str| std::env::var(k).map(|v| v == "1").unwrap_or(false);
		Self {
			enabled: std::env::var("JS2WASM_GC").map(|v| v != "0").unwrap_or(true),
			stress: on("JS2WASM_GC_STRESS"),
			threshold: std::env::var("JS2WASM_GC_THRESHOLD")
				.ok()
				.and_then(|v| v.parse().ok())
				.unwrap_or(GC_DEFAULT_THRESHOLD),
			last_heap: 0,
			free_after: 0,
			coros_spawned: false,
			runs: 0,
		}
	}
}

/// Thread-safe handle for aborting an in-flight `Js2wasmSession::eval` loop
/// and interrupting any in-flight Wasmtime execution via epoch bump.
#[derive(Clone)]
pub struct TerminateHandle {
	trapped: *const AtomicI32,
	wasm_engine: wasmtime::Engine,
}

unsafe impl Send for TerminateHandle {}
unsafe impl Sync for TerminateHandle {}

impl TerminateHandle {
	pub fn terminate(&self) {
		if !self.trapped.is_null() {
			unsafe {
				(*self.trapped).store(TRAP_TERMINATED, Ordering::Release);
			}
		}
		self.wasm_engine.increment_epoch();
	}
}

impl Js2wasmSession {
	pub fn new(
		send_cb: Option<SessionSendCb>,
		log_cb: Option<SessionLogCb>,
		user_data: *mut c_void,
	) -> Self {
		let initial_pages: u32 = 1;
		// Default 1536 MiB (24576 pages); configurable via STOMP_RW_MAX_WASM_MB (256..=2048 MiB).
		let max_mb: u32 = std::env::var("STOMP_RW_MAX_WASM_MB")
			.ok()
			.and_then(|v| v.parse::<u32>().ok())
			.unwrap_or(1536)
			.clamp(256, 2048);
		let max_pages: u32 = max_mb.saturating_mul(16);
		let mut host = Box::new(HostState::new(initial_pages));
		host.send_cb = send_cb;
		host.log_cb = log_cb;
		host.user_data = user_data;
		host.bindings.user_data = user_data;

		let mem_ptr = host.mem_backing.as_mut_ptr();
		let mem_len = host.mem_backing.len();
		let table_ptr = host.table_backing.as_ptr();
		let table_len = host.table_backing.len() as u32;
		let host_ptr: *mut HostState = &mut *host;

		let vmctx = Box::new(VmContext {
			trapped: AtomicI32::new(0),
			mem_pages: initial_pages,
			mem_max_pages: max_pages,
			table_len,
			call_depth: 0,
			mem_ptr,
			mem_len,
			table_ptr,
			host: host_ptr,
		});

		let wasm_runtime = Box::new(
			WasmRuntime::new(WasmLimits::default())
				.expect("default Wasmtime engine initialization must succeed"),
		);

		Self {
			modules: Vec::new(),
			vmctx,
			host,
			scheduler: CoroScheduler::new(),
			wasm_runtime,
			wasm_installed: false,
			eval_count: 0,
			last_error_utf8: Vec::new(),
			gc: GcPolicy::from_env(),
		}
	}

	/// Collect the guest heap now. Roots: the linear-memory header, static data,
	/// `HostState.globals` and `HostState.gc_roots`. Call only between turns.
	pub fn gc_collect(&mut self) -> Result<gc::GcStats, String> {
		let roots: Vec<i64> = self
			.host
			.globals
			.values()
			.chain(self.host.gc_roots.iter())
			.copied()
			.collect();
		let st = gc::gc_collect(&mut self.host.mem_backing, &roots)?;
		self.gc.last_heap = st.heap_end_after;
		self.gc.free_after = gc::free_list_bytes(&self.host.mem_backing);
		self.gc.runs += 1;
		Ok(st)
	}

	/// Number of collections this session has run.
	pub fn gc_runs(&self) -> u32 {
		self.gc.runs
	}

	/// Collect when the policy says so (see `GcPolicy`); called at turn boundaries.
	fn maybe_gc(&mut self) {
		if !self.gc.enabled
			|| self.scheduler.active_count() != 0
			|| self.host.oom_poisoned
			|| self.vmctx.call_depth != 0
			|| self.vmctx.trapped.load(Ordering::Acquire) != 0
			|| coro::coro_current().is_some()
		{
			return;
		}
		let Ok((_, heap_end)) = gc::heap_bounds(&self.host.mem_backing) else { return };
		// The allocator fills the holes a collection left before it bumps the heap end, and
		// live blocks sit at the top, so waiting for the end to grow by a threshold raises it
		// by that much every cycle. With a threshold of holes to fill, collect instead when
		// three quarters of them are used up, before the end moves.
		let holes = self.gc.free_after >= self.gc.threshold;
		let cap_bytes = (self.vmctx.mem_max_pages as usize).saturating_mul(65536);
		let eff_threshold = if cap_bytes > 0 && heap_end >= cap_bytes.saturating_mul(3) / 4 {
			(self.gc.threshold / 4).max(2 << 20)
		} else {
			self.gc.threshold
		};
		let grown = heap_end >= self.gc.last_heap.saturating_add(eff_threshold);
		let used_up = holes
			&& gc::free_list_bytes(&self.host.mem_backing).saturating_mul(4) < self.gc.free_after;
		if !self.gc.stress && !grown && !used_up {
			return;
		}
		match self.gc_collect() {
			Ok(st) => {
				let gc_log = std::env::var("JS2WASM_GC_LOG").map(|v| v == "1").unwrap_or(false);
				if st.freed_bytes >= 4 << 20 || gc_log {
					if gc_log {
						use std::fmt::Write as _;
						let mut tags = String::with_capacity(64);
						let mut first = true;
						for (t, &b) in st.freed_small_tags_bytes.iter().enumerate() {
							if b > 0 {
								if !first {
									tags.push(',');
								}
								first = false;
								let _ = write!(tags, "{t}:{}({}B)", st.freed_small_tags_cnt[t], b);
							}
						}
						eprintln!(
							"[gc] freed={}B live={}B heap={}B hist=[<=80:{}({}B), <=512:{}({}B), <4K:{}({}B), <=64K:{}({}B), >64K:{}({}B)] tags={}",
							st.freed_bytes,
							st.live_bytes,
							st.heap_end_after,
							st.freed_hist_cnt[0], st.freed_hist_bytes[0],
							st.freed_hist_cnt[1], st.freed_hist_bytes[1],
							st.freed_hist_cnt[2], st.freed_hist_bytes[2],
							st.freed_hist_cnt[3], st.freed_hist_bytes[3],
							st.freed_hist_cnt[4], st.freed_hist_bytes[4],
							tags,
						);
					} else {
						eprintln!(
							"[gc] freed={}B live={}B heap={}B hist=[<=80:{}({}B), <=512:{}({}B), <4K:{}({}B), <=64K:{}({}B), >64K:{}({}B)]",
							st.freed_bytes,
							st.live_bytes,
							st.heap_end_after,
							st.freed_hist_cnt[0], st.freed_hist_bytes[0],
							st.freed_hist_cnt[1], st.freed_hist_bytes[1],
							st.freed_hist_cnt[2], st.freed_hist_bytes[2],
							st.freed_hist_cnt[3], st.freed_hist_bytes[3],
							st.freed_hist_cnt[4], st.freed_hist_bytes[4],
						);
					}
				}
			}
			Err(e) => {
				let mut msg = String::with_capacity(4 + e.len());
				msg.push_str("gc: ");
				msg.push_str(&e);
				self.record_coro_error(&msg);
			}
		}
	}

	/// Replace this session's per-session WebAssembly limits (fuel budget,
	/// memory cap, table/instance/memory counts, epoch deadline).
	pub fn set_wasm_limits(&mut self, limits: WasmLimits) -> Result<(), String> {
		self.wasm_runtime = Box::new(WasmRuntime::new(limits)?);
		Ok(())
	}

	/// Return this session's active per-session WebAssembly limits.
	pub fn wasm_limits(&self) -> &WasmLimits {
		self.wasm_runtime.limits()
	}

	/// Return remaining deterministic fuel in this session's Wasmtime store.
	pub fn wasm_remaining_fuel(&self) -> u64 {
		self.wasm_runtime.remaining_fuel()
	}

	pub(crate) fn wasm_runtime_mut(&mut self) -> &mut WasmRuntime {
		&mut self.wasm_runtime
	}

	/// Explicitly install the guest `globalThis.WebAssembly` object on this session.
	pub fn install_webassembly(&mut self) -> Result<(), String> {
		if self.wasm_installed {
			return Ok(());
		}
		self.wasm_installed = true;
		let rc = self.eval_raw(WEBASSEMBLY_PRELUDE_JS, "internal:webassembly.js")?;
		if rc != 0 {
			let msg = match &self.host.error {
				Some(e) => format_err_pair(&e.name, &e.message),
				None => {
					let mut msg = String::with_capacity(49);
					msg.push_str("WebAssembly prelude trapped with code ");
					push_i32_dec(&mut msg, rc);
					msg
				}
			};
			return Err(msg);
		}
		Ok(())
	}

	/// Invoke a registered guest JS closure from inside a Wasmtime host import trampoline.
	pub(crate) fn invoke_global_closure_for_wasm(
		&mut self,
		name: &str,
		args_json: &str,
	) -> Result<String, String> {
		// Isolate JS exceptions thrown inside a Wasm host import from any outer JS
		// `try/catch` (`HDR_EXC_DEPTH` at linear-memory offset 116): if depth > 0,
		// `emit_exc_unwind` skips `IMP_THROW_ERROR` and returns `VAL_UNDEF`, which
		// would let Wasmtime resume with a corrupted return value instead of unwinding.
		const HDR_EXC_DEPTH_OFF: usize = 116;
		self.sync_vmctx_ptrs();
		let saved_exc_depth = if self.vmctx.mem_len >= HDR_EXC_DEPTH_OFF + 4 {
			let ptr = unsafe { self.vmctx.mem_ptr.add(HDR_EXC_DEPTH_OFF) as *mut u32 };
			let prev = unsafe { std::ptr::read_unaligned(ptr) };
			unsafe { std::ptr::write_unaligned(ptr, 0) };
			Some(prev)
		} else {
			None
		};
		let res = self.call_global_no_drain(name, args_json);
		if let Some(prev) = saved_exc_depth {
			self.sync_vmctx_ptrs();
			if self.vmctx.mem_len >= HDR_EXC_DEPTH_OFF + 4 {
				let ptr = unsafe { self.vmctx.mem_ptr.add(HDR_EXC_DEPTH_OFF) as *mut u32 };
				unsafe { std::ptr::write_unaligned(ptr, prev) };
			}
		}
		if res.is_err() {
			self.vmctx.trapped.store(0, Ordering::Release);
			self.host.error = None;
		}
		res
	}

	pub fn set_bindings(&mut self, bindings: Js2wasmHostBindings) {
		self.host.bindings = bindings;
		if self.host.bindings.user_data.is_null() {
			self.host.bindings.user_data = self.host.user_data;
		}
	}

	/// Register an optional N-argument JSON host call handler on this session.
	pub fn set_call_handler(&mut self, handler: Option<RwCallArgsFn>) {
		self.host.call_n_handler = handler;
	}

	/// Spawn a JS coroutine attached to this session (shares bindings, memory,
	/// `VmContext`, globals, and funcref table).
	pub fn spawn_coro_js(&mut self, src: &str, url: &str) -> CoroId {
		self.gc.coros_spawned = true;
		self.scheduler.coro_create_js(src, url)
	}

	/// Resume coroutine `id` attached to this session.
	pub fn resume_coro(&mut self, id: CoroId) -> ResumeResult {
		let self_ptr: *mut Js2wasmSession = self;
		let mut sched = std::mem::take(&mut self.scheduler);
		let res = sched.coro_resume_with_session(id, self_ptr);
		self.scheduler = sched;
		res
	}

	/// Spawn an auto-reaped coroutine that invokes a global JS function inside
	/// this session (sharing bindings, memory, `VmContext`, and Promise queues).
	pub fn call_global_coro(&mut self, name: &str, args_json: &str) -> CoroId {
		self.gc.coros_spawned = true;
		self.scheduler.coro_create_call_global(name, args_json)
	}

	/// Drain the guest Promise microtask FIFO queue. Returns the number of jobs run.
	/// Wakes any coroutines awaiting a Promise when at least one reaction ran.
	pub fn drain_promises(&mut self) -> i32 {
		let ran = self.drain_promises_inner();
		if self.host.oom_poisoned {
			self.release_oom_backing();
		} else {
			self.maybe_gc();
		}
		ran
	}

	fn drain_promises_inner(&mut self) -> i32 {
		if self.host.oom_poisoned || self.vmctx.trapped.load(Ordering::Acquire) != 0 {
			return 0;
		}
		let Some(drain_ptr) = self.modules.iter().rev().find_map(|m| m.promise_drain_ptr) else {
			return 0;
		};
		self.sync_vmctx_ptrs();
		let drain_fn: unsafe extern "C" fn(*mut VmContext) -> i32 =
			unsafe { std::mem::transmute(drain_ptr) };
		let _wasm_guard = wasm_engine::ActiveWasmSessionGuard::enter(self as *mut Js2wasmSession);
		let _stack_guard = runtime::EntryStackGuard::enter();
		let ran = unsafe { drain_fn(&mut *self.vmctx) };
		drop(_wasm_guard);
		let trapped = self.vmctx.trapped.load(Ordering::Acquire);
		if trapped != 0 {
			let msg = match &self.host.error {
				Some(e) => format_err_pair(&e.name, &e.message),
				None if trapped == TRAP_TERMINATED => {
					"TerminationError: execution terminated".to_owned()
				}
				None => {
					let mut msg = String::with_capacity(31);
					msg.push_str("wasm trap exit_code=");
					push_i32_dec(&mut msg, trapped);
					msg
				}
			};
			self.record_coro_error(&msg);
			return 0;
		}
		if ran > 0 {
			self.scheduler.wake_promise_waiters();
		}
		ran
	}

	/// Pop the next unhandled rejected Promise reason, formatted as a UTF-8 string.
	pub fn take_unhandled_rejection(&mut self) -> Option<String> {
		if self.host.oom_poisoned || self.vmctx.trapped.load(Ordering::Acquire) != 0 {
			return None;
		}
		let take_ptr = self
			.modules
			.iter()
			.rev()
			.find_map(|m| m.promise_take_unhandled_ptr)?;
		self.sync_vmctx_ptrs();
		let take_fn: unsafe extern "C" fn(*mut VmContext) -> i64 =
			unsafe { std::mem::transmute(take_ptr) };
		let raw = unsafe { take_fn(&mut *self.vmctx) };
		// A trap inside take_fn leaves the return register zeroed (looks like JS 0).
		if self.vmctx.trapped.load(Ordering::Acquire) != 0 || raw == runtime::VAL_UNDEF {
			return None;
		}
		let bits = raw as u64;
		if ((bits >> 32) as u32) == runtime::TAG_HI_OBJ {
			let addr = (bits & 0xffff_ffff) as usize;
			let mem = &self.host.mem_backing;
			let read_u32 = |off: usize| -> Option<u32> {
				let end = off.checked_add(4)?;
				Some(u32::from_le_bytes(mem.get(off..end)?.try_into().ok()?))
			};
			let read_u64 = |off: usize| -> Option<u64> {
				let end = off.checked_add(8)?;
				Some(u64::from_le_bytes(mem.get(off..end)?.try_into().ok()?))
			};
			let read_str = |s_addr: usize| -> Option<String> {
				let tag = read_u32(s_addr)?;
				if tag != runtime::HEAP_TAG_STR {
					return None;
				}
				let len = read_u32(s_addr + 4)? as usize;
				let bytes = mem.get(s_addr + 8..s_addr.checked_add(8)?.checked_add(len)?)?;
				Some(
					std::str::from_utf8(bytes)
						.map(str::to_owned)
						.unwrap_or_else(|_| String::from_utf8_lossy(bytes).into_owned()),
				)
			};
			if read_u32(addr) == Some(runtime::HEAP_TAG_OBJ)
				&& let (Some(cnt), Some(entries)) = (read_u32(addr + 4), read_u32(addr + 12))
			{
				let mut err_name = None;
				let mut err_msg = None;
				let mut err_stack = None;
				let mut keys = Vec::new();
				for i in 0..(cnt as usize).min(32) {
					let entry_off = (entries as usize).saturating_add(i.saturating_mul(16));
					let Some(k_ptr) = read_u32(entry_off) else { break };
					let Some(k) = read_str(k_ptr as usize) else { continue };
					let flags = read_u32(entry_off + 4).unwrap_or(0) & 3;
					if flags != 0 {
						if keys.len() < 8 {
							keys.push(k);
						}
						continue;
					}
					let val = read_u64(entry_off + 8).unwrap_or(runtime::VAL_UNDEF as u64) as i64;
					match k.as_str() {
						"name" => err_name = Some(unsafe { runtime::format_js_val(&*self.vmctx, val) }),
						"message" => err_msg = Some(unsafe { runtime::format_js_val(&*self.vmctx, val) }),
						"stack" => err_stack = Some(unsafe { runtime::format_js_val(&*self.vmctx, val) }),
						_ => {}
					}
					if keys.len() < 8 {
						keys.push(k);
					}
				}
				if err_name.is_some() || err_msg.is_some() {
					let n = err_name.unwrap_or_else(|| "Error".to_owned());
					let m = err_msg.unwrap_or_default();
					let base = if m.is_empty() { n } else { format_err_pair(&n, &m) };
					return Some(if let Some(st) = err_stack {
						if st.contains(&base) {
							st
						} else {
							let mut out = String::with_capacity(base.len() + 1 + st.len());
							out.push_str(&base);
							out.push('\n');
							out.push_str(&st);
							out
						}
					} else {
						base
					});
				}
				if !keys.is_empty() {
					let cap = 21 + keys.iter().map(|k| k.len() + 1).sum::<usize>();
					let mut out = String::with_capacity(cap);
					out.push_str("[object Object keys=");
					for (i, k) in keys.iter().enumerate() {
						if i > 0 {
							out.push(',');
						}
						out.push_str(k);
					}
					out.push(']');
					return Some(out);
				}
			}
		}
		let msg = unsafe { runtime::format_js_val(&*self.vmctx, raw) };
		Some(msg)
	}

	/// Query a guest Promise's state (-1 not a promise, 0 pending, 1 fulfilled, 2 rejected).
	pub fn promise_get_state(&mut self, raw_promise: i64) -> i32 {
		let Some(state_ptr) = self
			.modules
			.iter()
			.rev()
			.find_map(|m| m.promise_get_state_ptr)
		else {
			return -1;
		};
		self.sync_vmctx_ptrs();
		let state_fn: unsafe extern "C" fn(*mut VmContext, i64) -> i32 =
			unsafe { std::mem::transmute(state_ptr) };
		unsafe { state_fn(&mut *self.vmctx, raw_promise) }
	}

	/// Query a settled guest Promise's raw NaN-boxed value or rejection reason.
	pub fn promise_get_value(&mut self, raw_promise: i64) -> i64 {
		let Some(val_ptr) = self
			.modules
			.iter()
			.rev()
			.find_map(|m| m.promise_get_value_ptr)
		else {
			return runtime::VAL_UNDEF;
		};
		self.sync_vmctx_ptrs();
		let val_fn: unsafe extern "C" fn(*mut VmContext, i64) -> i64 =
			unsafe { std::mem::transmute(val_ptr) };
		unsafe { val_fn(&mut *self.vmctx, raw_promise) }
	}

	/// Return true once linear memory has hit OOM-cap/overflow and the session is halted.
	pub fn is_oom_poisoned(&self) -> bool {
		self.host.oom_poisoned
	}

	/// Release the linear-memory backing and host buffers once a session is
	/// OOM-poisoned and no guest frame is on the call stack, so dead sessions
	/// do not pin up to `STOMP_RW_MAX_WASM_MB` of anonymous heap.
	pub fn release_oom_backing(&mut self) {
		if !self.host.oom_poisoned || self.vmctx.call_depth != 0 {
			return;
		}
		if self.host.mem_backing.is_empty()
			&& self.host.staged_bodies.is_empty()
			&& self.host.binary_frames.is_empty()
			&& self.modules.is_empty()
		{
			return;
		}
		let freed_mem = self.host.mem_backing.len();
		let freed_staged_cnt = self.host.staged_bodies.len();
		let freed_staged_bytes = self.host.staged_bodies_bytes;
		let freed_frames = self.host.binary_frames.len();
		let freed_mods = self.modules.len();

		self.host.mem_backing = Vec::new();
		self.host.staged_bodies.clear();
		self.host.staged_bodies.shrink_to_fit();
		self.host.staged_bodies_bytes = 0;
		self.host.binary_frames.clear();
		self.host.binary_frames.shrink_to_fit();
		self.host.logs.clear();
		self.host.logs.shrink_to_fit();
		self.host.lazy_slots.clear();
		self.host.lazy_slots.shrink_to_fit();
		self.host.lazy_call_counts.clear();
		self.host.lazy_call_counts.shrink_to_fit();
		self.host.table_backing.clear();
		self.host.table_backing.shrink_to_fit();
		self.host.globals.clear();
		self.host.globals.shrink_to_fit();
		self.host.gc_roots.clear();
		self.host.gc_roots.shrink_to_fit();
		self.modules.clear();
		self.modules.shrink_to_fit();
		let _ = std::mem::take(&mut self.scheduler);

		self.vmctx.mem_ptr = std::ptr::null_mut();
		self.vmctx.mem_len = 0;
		self.vmctx.mem_pages = 0;
		self.vmctx.table_ptr = std::ptr::null();
		self.vmctx.table_len = 0;

		let msg = format!(
			"[rw-mem] OOM-release freed_mem={}MB staged={} ({}B) frames={} mods={}",
			freed_mem / (1024 * 1024),
			freed_staged_cnt,
			freed_staged_bytes,
			freed_frames,
			freed_mods,
		);
		if let Some(cb) = self.host.bindings.rw_log.or(self.host.log_cb) {
			let ud = self.host.binding_user_data();
			unsafe { cb(ud, 3, msg.as_ptr(), msg.len()) };
		} else {
			eprintln!("{msg}");
		}
	}

	/// Return milliseconds until the next sleeping coroutine timer fires, or `None`.
	pub fn next_coro_wait_ms(&self) -> Option<u64> {
		if self.host.oom_poisoned {
			return None;
		}
		if self.scheduler.ready_count() > 0 {
			return Some(0);
		}
		self.scheduler
			.next_timer_wait()
			.map(|d| d.as_millis().min(u64::MAX as u128) as u64)
	}

	pub(crate) fn record_coro_error(&mut self, msg: &str) {
		self.last_error_utf8 = msg.as_bytes().to_vec();
		if let Some(cb) = self.host.bindings.rw_log.or(self.host.log_cb) {
			let ud = self.host.binding_user_data();
			unsafe { cb(ud, 3, msg.as_ptr(), msg.len()) };
		}
		self.host.push_log_if_unhooked(msg.to_owned());
	}

	/// Step all currently ready coroutines attached to this session.
	pub fn step_coros(&mut self) -> usize {
		if self.host.oom_poisoned {
			self.release_oom_backing();
			return 0;
		}
		let self_ptr: *mut Js2wasmSession = self;
		let mut sched = std::mem::take(&mut self.scheduler);
		let steps = sched.run_until_idle_with_session(self_ptr);
		self.scheduler = sched;
		if self.host.oom_poisoned {
			self.release_oom_backing();
		}
		steps
	}

	/// Drain pending outbound host round-trip calls emitted by suspended coroutines.
	pub fn drain_outbound_calls(&mut self) -> Vec<PendingHostCall> {
		self.scheduler.drain_outbound_calls()
	}

	/// Deliver a host/browser answer for `call_id`. Thread-safe.
	pub fn answer_host_call(&self, call_id: CallId, payload_json: &str) {
		self.scheduler.answer_host_call(call_id, payload_json);
	}

	pub(crate) fn describe_table_idx(&self, tidx: u32) -> Option<String> {
		for m in &self.modules {
			if tidx >= m.table_base {
				let off = (tidx - m.table_base) as usize;
				if let Some((name, line, col, _)) = m.func_debug.get(off) {
					let mut out = String::with_capacity(name.len() + m.script_url.len() + 24);
					out.push_str(name);
					out.push_str(" (");
					out.push_str(&m.script_url);
					out.push(':');
					push_u32_dec(&mut out, *line);
					out.push(':');
					push_u32_dec(&mut out, *col);
					out.push(')');
					return Some(out);
				}
			}
		}
		None
	}

	pub(crate) fn vmctx_mut_ptr(&mut self) -> *mut VmContext {
		&mut *self.vmctx
	}

	pub(crate) fn clear_run_state(&mut self) {
		self.vmctx.trapped.store(0, Ordering::Release);
		self.vmctx.call_depth = 0;
		self.host.error = None;
	}

	pub fn terminate_handle(&self) -> TerminateHandle {
		TerminateHandle {
			trapped: &self.vmctx.trapped as *const AtomicI32,
			wasm_engine: self.wasm_runtime.engine_handle(),
		}
	}

	/// Signal the session's atomic trap flag and bump its Wasmtime epoch so an
	/// in-flight JS or guest Wasm loop exits promptly.
	pub fn terminate(&self) {
		self.vmctx.trapped.store(TRAP_TERMINATED, Ordering::Release);
		self.wasm_runtime.increment_epoch();
	}

	pub fn take_logs(&mut self) -> Vec<String> {
		std::mem::take(&mut self.host.logs)
	}

	pub fn take_binary_frames(&mut self) -> Vec<Vec<u8>> {
		std::mem::take(&mut self.host.binary_frames)
	}

	pub fn take_error(&mut self) -> Option<JsError> {
		self.host.error.take()
	}

	/// Stage raw bytes on the host for direct transfer into WASM linear memory via
	/// `__rw_take_staged_text` / `__rw_take_staged_bytes` without JSON array marshaling.
	pub fn stage_bytes(&mut self, bytes: &[u8]) -> u64 {
		self.host.stage_bytes(bytes)
	}

	/// Release a staged host byte buffer if it was not consumed by JS.
	pub fn drop_staged_bytes(&mut self, id: u64) {
		self.host.drop_staged_bytes(id);
	}

	/// Return the current committed WASM linear memory size in bytes.
	pub fn memory_bytes(&self) -> usize {
		self.host.mem_backing.len()
	}

	/// Return the current WASM linear heap bump pointer in bytes.
	pub fn heap_used_bytes(&self) -> usize {
		self.current_heap_ptr() as usize
	}

	fn current_heap_ptr(&self) -> u32 {
		if self.host.mem_backing.len() < HDR_HEAP_PTR + 4 {
			return STATIC_DATA_START;
		}
		let mut buf = [0u8; 4];
		buf.copy_from_slice(&self.host.mem_backing[HDR_HEAP_PTR..HDR_HEAP_PTR + 4]);
		let raw = u32::from_le_bytes(buf);
		let aligned = (raw + 7) & !7;
		aligned.max(STATIC_DATA_START)
	}

	fn ensure_memory_bytes(&mut self, required_bytes: usize) -> Result<(), String> {
		if required_bytes <= self.host.mem_backing.len() {
			return Ok(());
		}
		let needed_pages = required_bytes.div_ceil(WASM_PAGE_SIZE) as u32;
		if needed_pages > self.vmctx.mem_max_pages {
			self.vmctx.mem_max_pages = needed_pages;
		}
		self.host
			.mem_backing
			.resize((needed_pages as usize) * WASM_PAGE_SIZE, 0);
		self.vmctx.mem_pages = needed_pages;
		self.vmctx.mem_ptr = self.host.mem_backing.as_mut_ptr();
		self.vmctx.mem_len = self.host.mem_backing.len();
		Ok(())
	}

	fn sync_vmctx_ptrs(&mut self) {
		self.vmctx.mem_ptr = self.host.mem_backing.as_mut_ptr();
		self.vmctx.mem_len = self.host.mem_backing.len();
		self.vmctx.mem_pages = (self.host.mem_backing.len() / WASM_PAGE_SIZE) as u32;
		self.vmctx.table_ptr = self.host.table_backing.as_ptr();
		self.vmctx.table_len = self.host.table_backing.len() as u32;
	}

	/// Compile a JS script (or reuse a cached `SharedCompiledModule` from
	/// another session with matching layout fingerprint and
	/// `(url, source, static_data_base, table_base)` using per-key single-flight
	/// deduplication), initialize this session's linear memory data segments and
	/// funcref table entries, and return its finalized `__vdom_main` pointer.
	pub(crate) fn compile_and_link(
		&mut self,
		source: &str,
		script_url: &str,
	) -> Result<*const u8, String> {
		let (main_ptr, _) = self.compile_and_link_with_opts(source, script_url, false)?;
		Ok(main_ptr)
	}

	pub(crate) fn compile_and_link_with_opts(
		&mut self,
		source: &str,
		script_url: &str,
		fast_compile: bool,
	) -> Result<(*const u8, Option<(Arc<jit::LazyModule>, usize)>), String> {
		// Later scripts' static data goes in the heap, behind an 8-byte block header and
		// inside a pinned block (below), so the heap stays walkable for the collector.
		let static_data_base = if self.eval_count == 0 {
			STATIC_DATA_START
		} else {
			self.current_heap_ptr() + 8
		};
		let table_base = self.host.table_backing.len() as u32;

		let (shared, _was_hit) = get_or_compile_shared(
			source,
			script_url,
			static_data_base,
			table_base,
			Some(&self.vmctx.trapped),
			fast_compile,
			is_pinned_runtime_bundle(script_url),
		)
		.map_err(|e| {
			if e == COMPILE_TERMINATED_MSG {
				self.host.error = Some(JsError {
					name: "TerminationError".to_owned(),
					message: "execution terminated".to_owned(),
					loc_idx: -1,
				});
			}
			self.last_error_utf8 = e.as_bytes().to_vec();
			e
		})?;

		// Ensure shared linear memory is large enough for new static data and heap top.
		let mut max_end = (shared.mem_min.max(1) as usize) * WASM_PAGE_SIZE;
		max_end = max_end.max(shared.initial_heap_top as usize);
		for seg in &shared.data_segments {
			let end = seg
				.offset
				.checked_add(seg.bytes.len())
				.ok_or_else(|| "data segment offset overflow".to_owned())?;
			max_end = max_end.max(end);
		}
		self.ensure_memory_bytes(max_end)?;

		// On the first eval copy the header segment too; on subsequent evals keep
		// HDR_GLOBAL_ENV / HDR_LISTENER_COUNT and only advance HDR_HEAP_PTR.
		for seg in &shared.data_segments {
			let start = seg.offset;
			let end = start + seg.bytes.len();
			if self.eval_count > 0 && start == 0 {
				continue;
			}
			self.host.mem_backing[start..end].copy_from_slice(&seg.bytes);
		}
		if self.eval_count > 0 {
			// Frame the static data just copied as a pinned in-use block at the old heap top.
			let hdr = self.current_heap_ptr() as usize;
			let data_end = shared
				.data_segments
				.iter()
				.filter(|s| s.offset != 0)
				.map(|s| s.offset + s.bytes.len())
				.max()
				.unwrap_or(hdr + 8)
				.max(shared.initial_heap_top as usize);
			let payload = ((data_end.saturating_sub(hdr + 8) + 7) & !7).max(16);
			let total = payload + 16;
			self.ensure_memory_bytes(hdr + total)?;
			let m = &mut self.host.mem_backing;
			let word = (total as u32) | runtime::BLK_INUSE | runtime::BLK_PINNED;
			m[hdr..hdr + 4].copy_from_slice(&word.to_le_bytes());
			m[hdr + 4..hdr + 8].copy_from_slice(&runtime::ALLOC_MAGIC.to_le_bytes());
			let foot = (total as u32) | runtime::BLK_INUSE;
			m[hdr + total - 8..hdr + total - 4].copy_from_slice(&foot.to_le_bytes());
			m[hdr + total - 4..hdr + total].fill(0);
			let next_heap = (hdr + total) as u32;
			self.host.mem_backing[HDR_HEAP_PTR..HDR_HEAP_PTR + 4]
				.copy_from_slice(&next_heap.to_le_bytes());
		}

		// Append new script's funcref table entries without disturbing prior scripts.
		let required_table = (shared.table_min as usize).max(self.host.table_backing.len());
		if self.host.table_backing.len() < required_table {
			self.host
				.table_backing
				.resize(required_table, std::ptr::null());
		}
		for &(slot, fn_ptr) in &shared.table_entries {
			if slot >= self.host.table_backing.len() {
				self.host.table_backing.resize(slot + 1, std::ptr::null());
			}
			self.host.table_backing[slot] = fn_ptr;
		}
		if let Some(ref lazy_mod) = shared.lazy_module {
			for &(slot, local_idx) in &shared.lazy_table_entries {
				if slot >= self.host.table_backing.len() {
					self.host.table_backing.resize(slot + 1, std::ptr::null());
				}
				self.host.table_backing[slot] = std::ptr::null();
				self.host
					.lazy_slots
					.insert(slot as u32, (lazy_mod.clone(), local_idx));
			}
		}

		let main_ptr = shared.main_ptr;
		let interp_main = if main_ptr.is_null() {
			match (shared.lazy_module.clone(), shared.main_local_idx) {
				(Some(lazy_mod), Some(idx)) => Some((lazy_mod, idx)),
				_ => {
					return Err(
						"compiled module has neither main_ptr nor interp lazy_module/main_local_idx"
							.to_owned(),
					);
				}
			}
		} else {
			None
		};
		self.modules.push(shared);
		self.eval_count += 1;
		self.sync_vmctx_ptrs();
		Ok((main_ptr, interp_main))
	}

	/// Compile a dynamic `eval(src)` body (optionally wrapped in `with (__rw_with_0__)`)
	/// into a callable closure in this session's shared heap/table.
	pub(crate) fn eval_compile_with(&mut self, src: &str, has_with: bool) -> Result<i64, String> {
		let wrapped = js2wasm::wrap_eval_body(src, has_with);
		if has_with {
			self.eval_new_function(&["__rw_with_0__".to_owned(), wrapped])
		} else {
			self.eval_new_function(&[wrapped])
		}
	}

	/// Compile a dynamic `new Function(...args)` closure inside this session's
	/// shared heap/table without disturbing the caller's global env or `this`.
	pub(crate) fn eval_new_function(&mut self, args: &[String]) -> Result<i64, String> {
		self.eval_new_function_async(args, false)
	}

	pub(crate) fn eval_new_function_async(
		&mut self,
		args: &[String],
		is_async: bool,
	) -> Result<i64, String> {
		let (params, body): (&[String], &str) = if args.is_empty() {
			(&[], "")
		} else {
			(&args[..args.len() - 1], args[args.len() - 1].as_str())
		};
		let params_len: usize = params.iter().map(|p| p.len() + 2).sum();
		let kw = if is_async { "async function" } else { "function" };
		let mut src = String::with_capacity(32 + kw.len() + params_len + body.len());
		src.push_str("globalThis.__rw_fn_ret = (");
		src.push_str(kw);
		src.push('(');
		for (i, p) in params.iter().enumerate() {
			if i > 0 {
				src.push_str(", ");
			}
			src.push_str(p);
		}
		src.push_str(") {\n");
		src.push_str(body);
		src.push_str("\n});");
		let saved_global_env = {
			let o = runtime::HDR_GLOBAL_ENV;
			self.host.mem_backing.get(o..o + 4).map(|s| s.to_vec())
		};
		let saved_this = {
			let o = runtime::HDR_THIS_VAL;
			self.host.mem_backing.get(o..o + 8).map(|s| s.to_vec())
		};
		let saved_ret = self.host.globals.remove("__rw_fn_ret");
		let saved_err = self.host.error.take();
		let saved_last_err = self.last_error_utf8.clone();
		let saved_trapped = self.vmctx.trapped.swap(0, Ordering::AcqRel);

		let restore = |sess: &mut Js2wasmSession| {
			if let Some(prev) = saved_global_env
				&& sess.host.mem_backing.len() >= runtime::HDR_GLOBAL_ENV + 4
			{
				sess.host.mem_backing[runtime::HDR_GLOBAL_ENV..runtime::HDR_GLOBAL_ENV + 4]
					.copy_from_slice(&prev);
			}
			if let Some(prev) = saved_this
				&& sess.host.mem_backing.len() >= runtime::HDR_THIS_VAL + 8
			{
				sess.host.mem_backing[runtime::HDR_THIS_VAL..runtime::HDR_THIS_VAL + 8]
					.copy_from_slice(&prev);
			}
			match saved_ret {
				Some(v) => {
					sess.host.globals.insert("__rw_fn_ret".to_owned(), v);
				}
				None => {
					sess.host.globals.remove("__rw_fn_ret");
				}
			}
			sess.host.error = saved_err;
			sess.last_error_utf8 = saved_last_err;
			sess.vmctx.trapped.store(saved_trapped, Ordering::Release);
		};

		let script_label = extract_source_url(&body).unwrap_or("new-Function");
		let (main_ptr, interp_main) = match self.compile_and_link_with_opts(&src, script_label, true) {
			Ok(p) => p,
			Err(e) => {
				restore(self);
				return Err(e);
			}
		};
		if !main_ptr.is_null() {
			let main_fn: unsafe extern "C" fn(*mut VmContext) = unsafe { std::mem::transmute(main_ptr) };
			unsafe {
				main_fn(&mut *self.vmctx);
			}
		} else if let Some((lazy_mod, main_local_idx)) = interp_main {
			unsafe {
				interp::exec_body(&mut *self.vmctx, &lazy_mod, main_local_idx, &[]);
			}
		}
		let trapped = self.vmctx.trapped.load(Ordering::Acquire);
		let compile_err = if trapped != 0 {
			self.host
				.error
				.as_ref()
				.map(|e| format_err_pair(&e.name, &e.message))
				.or_else(|| {
					let mut msg = String::with_capacity(16);
					msg.push_str("trap ");
					push_i32_dec(&mut msg, trapped);
					Some(msg)
				})
		} else {
			None
		};
		let fn_val = self
			.host
			.globals
			.get("__rw_fn_ret")
			.copied()
			.unwrap_or(runtime::VAL_UNDEF);
		restore(self);
		if let Some(e) = compile_err {
			return Err(e);
		}
		Ok(fn_val)
	}

	/// Compile and execute a JS script inside this session's shared realm.
	///
	/// Lazily installs the guest `globalThis.WebAssembly` global (backed by this
	/// session's Wasmtime engine) the first time a script references `WebAssembly`.
	pub fn eval(&mut self, source: &str, script_url: &str) -> Result<i32, String> {
		if !self.wasm_installed && source.contains("WebAssembly") {
			self.install_webassembly()?;
		}
		self.eval_raw(source, script_url)
	}

	fn eval_raw(&mut self, source: &str, script_url: &str) -> Result<i32, String> {
		if self.host.oom_poisoned {
			self.release_oom_backing();
			return Ok(0);
		}
		self.last_error_utf8.clear();
		self.host.trap_trace.clear();
		// Clear trap before compiling so a concurrent terminate() during JIT
		// compilation is not overwritten before the script enters its loop.
		self.vmctx.trapped.store(0, Ordering::Release);
		self.vmctx.call_depth = 0;
		self.host.error = None;
		let has_runtime_exports = self.modules.iter().any(|m| m.invoke_val_n_ptr.is_some());
		let fast_compile = has_runtime_exports && !is_hot_runtime_bundle(script_url);
		let (main_ptr, interp_main) = match self.compile_and_link_with_opts(source, script_url, fast_compile) {
			Ok(p) => p,
			Err(e) if e == COMPILE_TERMINATED_MSG => {
				return Ok(TRAP_TERMINATED);
			}
			Err(e) => return Err(e),
		};

		let _wasm_guard = wasm_engine::ActiveWasmSessionGuard::enter(self as *mut Js2wasmSession);
		let _stack_guard = runtime::EntryStackGuard::enter();
		if !main_ptr.is_null() {
			let main_fn: unsafe extern "C" fn(*mut VmContext) = unsafe { std::mem::transmute(main_ptr) };
			unsafe {
				main_fn(&mut *self.vmctx);
			}
		} else if let Some((lazy_mod, main_local_idx)) = interp_main {
			unsafe {
				interp::exec_body(&mut *self.vmctx, &lazy_mod, main_local_idx, &[]);
			}
		}
		drop(_wasm_guard);

		let trapped = self.vmctx.trapped.load(Ordering::Acquire);
		if trapped == 0 && coro::coro_current().is_none() {
			self.drain_promises();
			self.scheduler.wake_promise_waiters();
		}
		let trapped = self.vmctx.trapped.load(Ordering::Acquire);
		if trapped == TRAP_TERMINATED && self.host.error.is_none() {
			self.host.error = Some(JsError {
				name: "TerminationError".to_owned(),
				message: "execution terminated".to_owned(),
				loc_idx: -1,
			});
		}
		if let Some(err) = &self.host.error {
			self.last_error_utf8 = format_err_pair(&err.name, &err.message).into_bytes();
		}
		if self.host.oom_poisoned {
			self.release_oom_backing();
		}
		Ok(trapped)
	}

	/// Invoke a closure stored on `globalThis` / `window` with a JSON argument
	/// (or JSON array of up to 6 arguments via `__vdom_invoke_val_n`) and return
	/// its result serialized as JSON.
	///
	/// PITFALL: `call_global` treats a **top-level** JSON array as an ARGUMENT
	/// LIST (`"[a,b,c]"` invokes the callee with `argc = 3`, NOT 1 array arg).
	/// Callers passing a single array argument (such as `Task::BINARY` calling
	/// `__rw_on_binary` with a byte frame) MUST double-wrap it as `"[[b0,b1,...]]"`
	/// so `argc` stays `1` and the inner array is passed as `a0`. Do not
	/// "simplify" a double wrap back into a single array.
	pub fn call_global(&mut self, name: &str, args_json: &str) -> Result<String, String> {
		let res = self.call_global_no_drain(name, args_json);
		if res.is_ok() && coro::coro_current().is_none() {
			self.drain_promises();
			self.scheduler.wake_promise_waiters();
		}
		if self.host.oom_poisoned {
			self.release_oom_backing();
		}
		res
	}

	pub(crate) fn call_global_no_drain(
		&mut self,
		name: &str,
		args_json: &str,
	) -> Result<String, String> {
		if self.host.oom_poisoned {
			return Ok("undefined".to_owned());
		}
		self.last_error_utf8.clear();
		self.host.trap_trace.clear();
		let Some(&raw_val) = self.host.globals.get(name) else {
			let mut msg = String::with_capacity(24 + name.len());
			msg.push_str("global '");
			msg.push_str(name);
			msg.push_str("' is not defined");
			self.last_error_utf8 = msg.as_bytes().to_vec();
			return Err(msg);
		};
		let bits = raw_val as u64;
		let hi = (bits >> 32) as u32;
		let lo = (bits & 0xffff_ffff) as u32;
		if hi != TAG_HI_CLOSURE {
			let mut msg = String::with_capacity(27 + name.len());
			msg.push_str("global '");
			msg.push_str(name);
			msg.push_str("' is not a function");
			self.last_error_utf8 = msg.as_bytes().to_vec();
			return Err(msg);
		}
		let invoke_n_ptr = self.modules.iter().rev().find_map(|m| m.invoke_val_n_ptr);
		let invoke_ptr = self.modules.iter().rev().find_map(|m| m.invoke_val_ptr);
		if invoke_n_ptr.is_none() && invoke_ptr.is_none() {
			let msg = "no loaded module exports __vdom_invoke_val_n or __vdom_invoke_val".to_owned();
			self.last_error_utf8 = msg.as_bytes().to_vec();
			return Err(msg);
		}

		let _wasm_guard = wasm_engine::ActiveWasmSessionGuard::enter(self as *mut Js2wasmSession);
		let _stack_guard = runtime::EntryStackGuard::enter();
		let ret_val = if let Some(ptr_n) = invoke_n_ptr {
			let mut vals = [runtime::VAL_UNDEF; 6];
			let argc = if let Some(elems) = parse_json_array_elements(args_json) {
				let n = elems.len().min(6);
				for (slot, el) in vals.iter_mut().zip(elems.iter().take(n)) {
					*slot = unsafe { decode_json_to_val(&mut *self.vmctx, el) };
				}
				n as i32
			} else if !args_json.trim().is_empty() {
				vals[0] = unsafe { decode_json_to_val(&mut *self.vmctx, args_json) };
				1
			} else {
				0
			};
			self.sync_vmctx_ptrs();
			self.vmctx.trapped.store(0, Ordering::Release);
			self.host.error = None;

			let invoke_n_fn: unsafe extern "C" fn(
				*mut VmContext,
				i32,
				i32,
				i64,
				i64,
				i64,
				i64,
				i64,
				i64,
			) -> i64 = unsafe { std::mem::transmute(ptr_n) };
			unsafe {
				invoke_n_fn(
					&mut *self.vmctx,
					lo as i32,
					argc,
					vals[0],
					vals[1],
					vals[2],
					vals[3],
					vals[4],
					vals[5],
				)
			}
		} else {
			let arg_val = unsafe { decode_json_to_val(&mut *self.vmctx, args_json) };
			self.sync_vmctx_ptrs();
			self.vmctx.trapped.store(0, Ordering::Release);
			self.host.error = None;

			let invoke_fn: unsafe extern "C" fn(*mut VmContext, i32, i64) -> i64 =
				unsafe { std::mem::transmute(invoke_ptr.unwrap()) };
			unsafe { invoke_fn(&mut *self.vmctx, lo as i32, arg_val) }
		};

		let trapped = self.vmctx.trapped.load(Ordering::Acquire);
		if trapped != 0 {
			if trapped == TRAP_TERMINATED && self.host.error.is_none() {
				self.host.error = Some(JsError {
					name: "TerminationError".to_owned(),
					message: "execution terminated".to_owned(),
					loc_idx: -1,
				});
			}
			let msg = match &self.host.error {
				Some(err) => format_err_pair(&err.name, &err.message),
				None => {
					let mut msg = String::with_capacity(44 + name.len());
					msg.push_str("call_global '");
					msg.push_str(name);
					msg.push_str("' trapped with code ");
					push_i32_dec(&mut msg, trapped);
					msg
				}
			};
			self.last_error_utf8 = msg.as_bytes().to_vec();
			return Err(msg);
		}

		Ok(unsafe { encode_val_json(&*self.vmctx, ret_val) })
	}
}

impl Drop for Js2wasmSession {
	fn drop(&mut self) {
		// Shared JIT modules are released automatically via `Arc<SharedCompiledModule>`;
		// executable pages are freed only when the last reference drops.
		self.modules.clear();
	}
}

// ---------------------------------------------------------------------------
// C ABI (one-shot runner)
// ---------------------------------------------------------------------------

#[derive(Default)]
struct LastRunBuffers {
	logs_utf8: Vec<u8>,
	error_utf8: Vec<u8>,
	binary_flat: Vec<u8>,
}

thread_local! {
	static LAST_RUN: RefCell<LastRunBuffers> = RefCell::new(LastRunBuffers::default());
}

/// Compile and JIT-execute UTF-8 JS source.
///
/// Return codes:
/// - `0`: clean execution
/// - `> 0`: uncaught JS exception or WASM trap
/// - `-1`: invalid UTF-8 input
/// - `-2`: `js2wasm` compilation error
/// - `-3`: WASM parse or Cranelift JIT error
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_runner_run(
	src_ptr: *const u8,
	src_len: usize,
	url_ptr: *const u8,
	url_len: usize,
) -> i32 {
	let src_slice = if src_ptr.is_null() || src_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(src_ptr, src_len) }
	};
	let Ok(src_str) = std::str::from_utf8(src_slice) else {
		LAST_RUN.with(|b| {
			let mut b = b.borrow_mut();
			b.logs_utf8.clear();
			b.binary_flat.clear();
			b.error_utf8 = b"invalid UTF-8 source".to_vec();
		});
		return -1;
	};
	let url_str = if url_ptr.is_null() || url_len == 0 {
		"inline.js"
	} else {
		let url_slice = unsafe { std::slice::from_raw_parts(url_ptr, url_len) };
		std::str::from_utf8(url_slice).unwrap_or("inline.js")
	};

	let compiled = match compile_js_to_wasm(src_str, url_str) {
		Ok(c) => c,
		Err(e) => {
			LAST_RUN.with(|b| {
				let mut b = b.borrow_mut();
				b.logs_utf8.clear();
				b.binary_flat.clear();
				b.error_utf8 = e.into_bytes();
			});
			return -2;
		}
	};

	let module = match parse_module(&compiled.wasm_binary) {
		Ok(m) => m,
		Err(e) => {
			LAST_RUN.with(|b| {
				let mut b = b.borrow_mut();
				b.logs_utf8.clear();
				b.binary_flat.clear();
				b.error_utf8 = e.into_bytes();
			});
			return -3;
		}
	};

	match jit_execute(&module) {
		Ok(exec) => {
			LAST_RUN.with(|b| {
				let mut b = b.borrow_mut();
				b.logs_utf8.clear();
				if !exec.logs.is_empty() {
					let cap = exec.logs.iter().map(|s| s.len() + 1).sum::<usize>() - 1;
					b.logs_utf8.reserve(cap);
					for (i, line) in exec.logs.iter().enumerate() {
						if i > 0 {
							b.logs_utf8.push(b'\n');
						}
						b.logs_utf8.extend_from_slice(line.as_bytes());
					}
				}
				b.binary_flat.clear();
				for frame in &exec.binary_frames {
					b.binary_flat.extend_from_slice(frame);
				}
				b.error_utf8 = match exec.error {
					Some(err) => format_err_pair(&err.name, &err.message).into_bytes(),
					None => Vec::new(),
				};
			});
			exec.exit_code
		}
		Err(e) => {
			LAST_RUN.with(|b| {
				let mut b = b.borrow_mut();
				b.logs_utf8.clear();
				b.binary_flat.clear();
				b.error_utf8 = e.into_bytes();
			});
			-3
		}
	}
}

/// Copy the last run's captured log output into a heap buffer that the caller
/// must release via `js2wasm_runner_free`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_runner_take_logs(
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	LAST_RUN.with(|b| {
		let bytes = b.borrow().logs_utf8.clone().into_boxed_slice();
		let len = bytes.len();
		let ptr = Box::into_raw(bytes) as *mut u8;
		unsafe {
			*out_ptr = ptr;
			*out_len = len;
		}
	});
	0
}

/// Copy the last run's captured error string into a heap buffer that the caller
/// must release via `js2wasm_runner_free`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_runner_take_error(
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	LAST_RUN.with(|b| {
		let bytes = b.borrow().error_utf8.clone().into_boxed_slice();
		let len = bytes.len();
		let ptr = Box::into_raw(bytes) as *mut u8;
		unsafe {
			*out_ptr = ptr;
			*out_len = len;
		}
	});
	0
}

/// Free a buffer returned by `js2wasm_runner_take_logs` or `js2wasm_runner_take_error`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_runner_free(ptr: *mut u8, len: usize) {
	if ptr.is_null() || len == 0 {
		return;
	}
	unsafe {
		drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
	}
}

// ---------------------------------------------------------------------------
// C ABI (persistent session)
// ---------------------------------------------------------------------------

#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_create(
	send_cb: Option<SessionSendCb>,
	log_cb: Option<SessionLogCb>,
	user_data: *mut c_void,
) -> *mut Js2wasmSession {
	Box::into_raw(Box::new(Js2wasmSession::new(send_cb, log_cb, user_data)))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_set_bindings(
	sess: *mut Js2wasmSession,
	bindings: *const Js2wasmHostBindings,
) -> i32 {
	if sess.is_null() || bindings.is_null() {
		return -1;
	}
	unsafe {
		(*sess).set_bindings(*bindings);
	}
	0
}

/// Register an optional N-argument JSON host call handler on `sess`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_set_call_handler(
	sess: *mut Js2wasmSession,
	handler: Option<RwCallArgsFn>,
) -> i32 {
	if sess.is_null() {
		return -1;
	}
	unsafe {
		(*sess).set_call_handler(handler);
	}
	0
}

/// Compile and execute UTF-8 JS source in the persistent session.
///
/// Return codes: `0` ok, `> 0` uncaught JS exception or trap (including `TRAP_TERMINATED`),
/// `-1` null/invalid UTF-8 input, `-2` compile/parse/JIT error.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_eval(
	sess: *mut Js2wasmSession,
	src: *const u8,
	src_len: usize,
	url: *const u8,
	url_len: usize,
) -> i32 {
	if sess.is_null() {
		return -1;
	}
	let src_slice = if src.is_null() || src_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(src, src_len) }
	};
	let Ok(src_str) = std::str::from_utf8(src_slice) else {
		unsafe {
			(*sess).last_error_utf8 = b"invalid UTF-8 source".to_vec();
		}
		return -1;
	};
	let url_str = if url.is_null() || url_len == 0 {
		"inline.js"
	} else {
		let url_slice = unsafe { std::slice::from_raw_parts(url, url_len) };
		std::str::from_utf8(url_slice).unwrap_or("inline.js")
	};
	match unsafe { (*sess).eval(src_str, url_str) } {
		Ok(code) => code,
		Err(_) => -2,
	}
}

/// Invoke a callable global stored on `globalThis` / `window` with a JSON argument
/// string and write the UTF-8 JSON result into `*out_json` / `*out_len`.
/// Free `*out_json` with `js2wasm_session_free` (or `js2wasm_runner_free`).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_call_global(
	sess: *mut Js2wasmSession,
	name: *const u8,
	name_len: usize,
	args_json: *const u8,
	args_len: usize,
	out_json: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if sess.is_null() || name.is_null() || out_json.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_json = std::ptr::null_mut();
		*out_len = 0;
	}
	let name_slice = unsafe { std::slice::from_raw_parts(name, name_len) };
	let Ok(name_str) = std::str::from_utf8(name_slice) else {
		unsafe {
			(*sess).last_error_utf8 = b"invalid UTF-8 global name".to_vec();
		}
		return -1;
	};
	let args_slice = if args_json.is_null() || args_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(args_json, args_len) }
	};
	let Ok(args_str) = std::str::from_utf8(args_slice) else {
		unsafe {
			(*sess).last_error_utf8 = b"invalid UTF-8 args JSON".to_vec();
		}
		return -1;
	};
	match unsafe { (*sess).call_global(name_str, args_str) } {
		Ok(json) => {
			let bytes = json.into_bytes().into_boxed_slice();
			let len = bytes.len();
			let ptr = Box::into_raw(bytes) as *mut u8;
			unsafe {
				*out_json = ptr;
				*out_len = len;
			}
			0
		}
		Err(_) => -2,
	}
}

/// Stage raw bytes on `sess` for direct zero-JSON transfer into WASM linear memory.
/// Returns a non-zero staging id, or `0` on null `sess`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_stage_bytes(
	sess: *mut Js2wasmSession,
	ptr: *const u8,
	len: usize,
) -> u64 {
	if sess.is_null() {
		return 0;
	}
	let slice = if ptr.is_null() || len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	};
	unsafe { (*sess).stage_bytes(slice) }
}

/// Release a previously staged byte buffer on `sess` if not yet consumed.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_drop_staged_bytes(sess: *mut Js2wasmSession, id: u64) {
	if sess.is_null() || id == 0 {
		return;
	}
	unsafe { (*sess).drop_staged_bytes(id) };
}

/// Return the current committed WASM linear memory size in bytes for `sess`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_memory_bytes(sess: *mut Js2wasmSession) -> usize {
	if sess.is_null() {
		return 0;
	}
	unsafe { (*sess).memory_bytes() }
}

/// Return 1 if `sess` hit the WASM linear memory OOM cap and is permanently halted, 0 otherwise.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_is_oom_poisoned(sess: *const Js2wasmSession) -> i32 {
	if sess.is_null() {
		return 0;
	}
	if unsafe { (*sess).is_oom_poisoned() } {
		1
	} else {
		0
	}
}

/// Spawn an auto-reaped coroutine to call a global JS function on `sess`.
/// Returns the coroutine handle (> 0), or 0 on invalid arguments.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_call_global_coro(
	sess: *mut Js2wasmSession,
	name: *const u8,
	name_len: usize,
	args_json: *const u8,
	args_len: usize,
) -> u64 {
	if sess.is_null() || name.is_null() {
		return 0;
	}
	let name_slice = unsafe { std::slice::from_raw_parts(name, name_len) };
	let Ok(name_str) = std::str::from_utf8(name_slice) else {
		return 0;
	};
	let args_slice = if args_json.is_null() || args_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(args_json, args_len) }
	};
	let Ok(args_str) = std::str::from_utf8(args_slice) else {
		return 0;
	};
	unsafe { (*sess).call_global_coro(name_str, args_str) }
}

/// Drain the session's guest Promise microtask FIFO queue.
/// Returns the number of jobs executed, or `-1` on null `sess`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_drain_promises(sess: *mut Js2wasmSession) -> i32 {
	if sess.is_null() {
		return -1;
	}
	unsafe { (*sess).drain_promises() }
}

/// Pop the next unhandled rejected Promise reason into `*out_ptr` / `*out_len`.
/// Returns `1` when a rejection was popped, `0` when none, `-1` on null args.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_take_unhandled(
	sess: *mut Js2wasmSession,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if sess.is_null() || out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	match unsafe { (*sess).take_unhandled_rejection() } {
		Some(msg) => {
			let bytes = msg.into_bytes().into_boxed_slice();
			let len = bytes.len();
			let ptr = Box::into_raw(bytes) as *mut u8;
			unsafe {
				*out_ptr = ptr;
				*out_len = len;
			}
			1
		}
		None => 0,
	}
}

/// Return milliseconds until the next coroutine timer/awaiter fires, or `-1` if none.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_next_coro_wait_ms(sess: *mut Js2wasmSession) -> i64 {
	if sess.is_null() {
		return -1;
	}
	unsafe { (*sess).next_coro_wait_ms() }
		.map(|ms| ms.min(i64::MAX as u64) as i64)
		.unwrap_or(-1)
}

/// Atomically abort any in-flight JS loop running inside `sess`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_terminate(sess: *mut Js2wasmSession) {
	if sess.is_null() {
		return;
	}
	unsafe {
		(*sess).terminate();
	}
}

pub(crate) fn push_u64_dec(out: &mut String, mut n: u64) {
	if n == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 20];
	let mut i = buf.len();
	while n > 0 {
		i -= 1;
		buf[i] = b'0' + (n % 10) as u8;
		n /= 10;
	}
	out.push_str(std::str::from_utf8(&buf[i..]).unwrap());
}

pub(crate) fn push_i32_dec(out: &mut String, n: i32) {
	let mut buf = [0u8; 11];
	let mut i = buf.len();
	let mut u = n.unsigned_abs();
	if u == 0 {
		i -= 1;
		buf[i] = b'0';
	} else {
		while u > 0 {
			i -= 1;
			buf[i] = b'0' + (u % 10) as u8;
			u /= 10;
		}
		if n < 0 {
			i -= 1;
			buf[i] = b'-';
		}
	}
	out.push_str(std::str::from_utf8(&buf[i..]).unwrap());
}

/// Reset a session's atomic trap flag and clear any sticky TerminationError
/// so subsequent eval/call_global calls can run cleanly after a timeout.
#[unsafe(no_mangle)]
pub extern "C" fn js2wasm_session_clear_trap(sess: *mut Js2wasmSession) {
	if sess.is_null() {
		return;
	}
	let s = unsafe { &mut *sess };
	if !s.host.trap_trace.is_empty() {
		let cap = 64 + s.host.trap_trace.len() * 24;
		let mut msg = String::with_capacity(cap);
		msg.push_str("[rw-watchdog] trap_trace: ");
		for (i, (kind, idx, mb)) in s.host.trap_trace.iter().enumerate() {
			if i > 0 {
				msg.push_str(" <- ");
			}
			msg.push_str(kind);
			msg.push('#');
			push_u64_dec(&mut msg, u64::from(*idx));
			msg.push('/');
			push_u64_dec(&mut msg, u64::from(*mb));
		}
		msg.push_str(" [jit_promoted=");
		push_u64_dec(&mut msg, s.host.lazy_jit_compiled as u64);
		msg.push_str(" skips=");
		push_u64_dec(&mut msg, s.host.lazy_jit_skips as u64);
		msg.push(']');
		if let Some(cb) = s.host.log_cb {
			unsafe { cb(s.host.user_data, 3, msg.as_ptr(), msg.len()) };
			// Exact match each frame by `(mod_bodies, local_idx)`.
			let mut seen = Vec::new();
			for &(_, idx, mb) in &s.host.trap_trace {
				let u = idx as usize;
				if u < 50 || seen.contains(&(u, mb)) || seen.len() >= 10 {
					continue;
				}
				seen.push((u, mb));
				let matched = s.modules.iter().find(|m| m.total_bodies == mb as usize);
				if let Some(m) = matched {
					if u >= m.user_func_base
						&& let Some((name, line, col, snip)) =
							m.func_debug.get(u - m.user_func_base)
					{
						let line_msg = format!(
							"[rw-watchdog] frame #{u}/{mb} (base={} funcs={}) {} ({}:{}:{}) {}",
							m.user_func_base,
							m.func_debug.len(),
							name,
							m.script_url,
							line,
							col,
							snip
						);
						unsafe { cb(s.host.user_data, 3, line_msg.as_ptr(), line_msg.len()) };
					} else {
						let line_msg = format!(
							"[rw-watchdog] frame #{u}/{mb} (runtime/stdlib, base={} url={})",
							m.user_func_base, m.script_url
						);
						unsafe { cb(s.host.user_data, 3, line_msg.as_ptr(), line_msg.len()) };
					}
				} else {
					let mut line_msg = String::with_capacity(88);
					line_msg.push_str("[rw-watchdog] frame #");
					push_u64_dec(&mut line_msg, u as u64);
					line_msg.push('/');
					push_u64_dec(&mut line_msg, mb as u64);
					line_msg.push_str(" (module not in s.modules)");
					unsafe { cb(s.host.user_data, 3, line_msg.as_ptr(), line_msg.len()) };
				}
			}
		}
		s.host.trap_trace.clear();
	}
	s.vmctx.trapped.store(0, Ordering::Release);
	s.vmctx.call_depth = 0;
	s.wasm_runtime.reset_epoch_deadline();
	if s.host
		.error
		.as_ref()
		.is_some_and(|e| e.name == "TerminationError")
	{
		s.host.error = None;
	}
	s.last_error_utf8.clear();
}

/// Destroy a session created by `js2wasm_session_create` and release all JIT code.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_destroy(sess: *mut Js2wasmSession) {
	if sess.is_null() {
		return;
	}
	unsafe {
		drop(Box::from_raw(sess));
	}
}

/// Drain the session's captured logs into a UTF-8 buffer joined by `\n`.
/// Free via `js2wasm_session_free` (or `js2wasm_runner_free`).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_take_logs(
	sess: *mut Js2wasmSession,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if sess.is_null() || out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	let logs = unsafe { (*sess).take_logs() };
	let bytes = logs.join("\n").into_bytes().into_boxed_slice();
	let len = bytes.len();
	let ptr = Box::into_raw(bytes) as *mut u8;
	unsafe {
		*out_ptr = ptr;
		*out_len = len;
	}
	0
}

/// Copy the session's last error text into a UTF-8 heap buffer.
/// Free via `js2wasm_session_free` (or `js2wasm_runner_free`).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_take_error(
	sess: *mut Js2wasmSession,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if sess.is_null() || out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	let bytes = unsafe { (*sess).last_error_utf8.clone().into_boxed_slice() };
	let len = bytes.len();
	let ptr = Box::into_raw(bytes) as *mut u8;
	unsafe {
		*out_ptr = ptr;
		*out_len = len;
	}
	0
}

/// Free a buffer returned by `js2wasm_session_*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_session_free(ptr: *mut u8, len: usize) {
	unsafe { js2wasm_runner_free(ptr, len) };
}

/// Clear the process-wide cross-session Cranelift module cache.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_module_cache_clear() {
	clear_module_cache();
}

/// Query `(hits, misses, entries)` for the process-wide cross-session module cache.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_module_cache_stats(
	out_hits: *mut usize,
	out_misses: *mut usize,
	out_entries: *mut usize,
) -> i32 {
	let (hits, misses, entries) = module_cache_stats();
	if !out_hits.is_null() {
		unsafe { *out_hits = hits };
	}
	if !out_misses.is_null() {
		unsafe { *out_misses = misses };
	}
	if !out_entries.is_null() {
		unsafe { *out_entries = entries };
	}
	0
}

/// Pre-compile and cache a JS bundle into the process-wide `MODULE_CACHE`
/// off the request path so the first session links in milliseconds.
///
/// Return codes:
/// - `0`: freshly compiled and inserted into cache
/// - `1`: already cached (no compile performed)
/// - `-1`: null/invalid UTF-8 input
/// - `-2`: compile, parse, or JIT error
#[unsafe(no_mangle)]
pub unsafe extern "C" fn js2wasm_module_cache_warm(
	src_ptr: *const u8,
	src_len: usize,
	url_ptr: *const u8,
	url_len: usize,
	static_data_base: u32,
	table_base: u32,
) -> i32 {
	if src_ptr.is_null() && src_len > 0 {
		return -1;
	}
	let src_slice = if src_ptr.is_null() || src_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(src_ptr, src_len) }
	};
	let Ok(src_str) = std::str::from_utf8(src_slice) else {
		return -1;
	};
	let url_str = if url_ptr.is_null() || url_len == 0 {
		"warm.js"
	} else {
		let url_slice = unsafe { std::slice::from_raw_parts(url_ptr, url_len) };
		std::str::from_utf8(url_slice).unwrap_or("warm.js")
	};
	match warm_module_cache(src_str, url_str, static_data_base, table_base) {
		Ok(true) => 0,
		Ok(false) => 1,
		Err(_) => -2,
	}
}

/// Native C-ABI entry point for lowering a UTF-8 compartment script via `lowerer`.
///
/// Return codes:
/// - `0`: `prelowered = true`; `out_ptr`/`out_len` hold the lowered UTF-8 JS.
/// - `1`: `prelowered = false`; `out_ptr`/`out_len` hold the bailout reason UTF-8 string.
/// - `-1`: invalid arguments (`out_ptr`/`out_len` null, or `src` null with `src_len > 0`).
/// - `-2`: invalid UTF-8 input.
///
/// When `*out_ptr` is non-null, the caller must release it with `rw_lower_free_buf`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_lower_compartment_script_c(
	src: *const u8,
	src_len: usize,
	flags: u32,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	if src.is_null() && src_len > 0 {
		return -1;
	}
	let src_slice = if src.is_null() || src_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(src, src_len) }
	};
	let Ok(src_str) = std::str::from_utf8(src_slice) else {
		return -2;
	};
	let allow_sloppy = (flags & lowerer::FLAG_ALLOW_SLOPPY) != 0;
	let (status, out_bytes) = match lowerer::lower_compartment_script(src_str, allow_sloppy) {
		lowerer::LowerResult::Lowered(code) => (0, code.into_bytes()),
		lowerer::LowerResult::Bailout(reason) => (1, reason.as_bytes().to_vec()),
	};
	if !out_bytes.is_empty() {
		let mut boxed = out_bytes.into_boxed_slice();
		let len = boxed.len();
		let ptr = boxed.as_mut_ptr();
		std::mem::forget(boxed);
		unsafe {
			*out_ptr = ptr;
			*out_len = len;
		}
	}
	status
}

/// Frees a buffer returned by `rw_lower_compartment_script_c`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_lower_free_buf(ptr: *mut u8, len: usize) {
	if ptr.is_null() || len == 0 {
		return;
	}
	unsafe {
		drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
	}
}

unsafe fn write_native_out(data: Vec<u8>, out_ptr: *mut *mut u8, out_len: *mut usize) {
	if !data.is_empty() {
		let mut boxed = data.into_boxed_slice();
		let len = boxed.len();
		let ptr = boxed.as_mut_ptr();
		std::mem::forget(boxed);
		unsafe {
			*out_ptr = ptr;
			*out_len = len;
		}
	}
}

/// Frees a buffer returned by `rw_vdom_*_c` or `rw_scoped_css_scope_c`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_native_free_buf(ptr: *mut u8, len: usize) {
	if ptr.is_null() || len == 0 {
		return;
	}
	unsafe {
		drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
	}
}

/// Tokenizes UTF-8 HTML into the flat binary buffer produced by `vdom_core`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_vdom_tokenize_html_c(
	ptr: *const u8,
	len: usize,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	if ptr.is_null() && len > 0 {
		return -1;
	}
	let bytes = if ptr.is_null() || len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	};
	let Ok(src) = std::str::from_utf8(bytes) else {
		return -2;
	};
	let tokens = vdom_core::html::tokenize_html(src);
	unsafe { write_native_out(tokens, out_ptr, out_len) };
	0
}

/// Compresses `ptr..ptr+len` as a raw LZ4 block via `vdom_core`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_vdom_lz4_compress_c(
	ptr: *const u8,
	len: usize,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	if ptr.is_null() && len > 0 {
		return -1;
	}
	let src = if ptr.is_null() || len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	};
	let compressed = vdom_core::lz4::compress_block(src);
	unsafe { write_native_out(compressed, out_ptr, out_len) };
	0
}

/// Decompresses a raw LZ4 block via `vdom_core` up to `max_out` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_vdom_lz4_decompress_c(
	ptr: *const u8,
	len: usize,
	max_out: usize,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	if ptr.is_null() && len > 0 {
		return -1;
	}
	let src = if ptr.is_null() || len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(ptr, len) }
	};
	let Some(decompressed) = vdom_core::lz4::decompress_block(src, max_out) else {
		return -2;
	};
	unsafe { write_native_out(decompressed, out_ptr, out_len) };
	0
}

/// Seals `in_ptr..in_ptr+in_len` using the STomp XOR URL codec.
/// Free the returned buffer with `rw_native_free_buf`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_codec_seal_c(
	in_ptr: *const u8,
	in_len: usize,
	at: u32,
	a: u32,
	b: u32,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	if in_ptr.is_null() && in_len > 0 {
		return -1;
	}
	let src = if in_ptr.is_null() || in_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(in_ptr, in_len) }
	};
	let mut buf = vec![0u8; codec::sealed_len(src.len())];
	let Some(written) = codec::seal(src, &mut buf, at, a, b) else {
		return -2;
	};
	buf.truncate(written);
	unsafe { write_native_out(buf, out_ptr, out_len) };
	0
}

/// Opens `in_ptr..in_ptr+in_len` using the STomp XOR URL codec.
/// Free the returned buffer with `rw_native_free_buf`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_codec_open_c(
	in_ptr: *const u8,
	in_len: usize,
	at: u32,
	a: u32,
	b: u32,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	if in_ptr.is_null() && in_len > 0 {
		return -1;
	}
	let src = if in_ptr.is_null() || in_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(in_ptr, in_len) }
	};
	let mut buf = vec![0u8; src.len()];
	let Some(written) = codec::open(src, &mut buf, at, a, b) else {
		return -2;
	};
	buf.truncate(written);
	unsafe { write_native_out(buf, out_ptr, out_len) };
	0
}

/// Decompresses a Brotli stream via `brotli_dec::decompress_slice` up to `max_out` bytes.
/// Free the returned buffer with `rw_native_free_buf`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_brotli_decompress_c(
	in_ptr: *const u8,
	in_len: usize,
	max_out: usize,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	if in_ptr.is_null() && in_len > 0 {
		return -3;
	}
	let src = if in_ptr.is_null() || in_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(in_ptr, in_len) }
	};
	match brotli_dec::decompress_slice(src, max_out) {
		Ok(decoded) => {
			unsafe { write_native_out(decoded, out_ptr, out_len) };
			0
		}
		Err(code) => code,
	}
}

/// Scopes a CSS stylesheet encoded in `scoped_css`'s binary request format.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_scoped_css_scope_c(
	req_ptr: *const u8,
	req_len: usize,
	out_ptr: *mut *mut u8,
	out_len: *mut usize,
) -> i32 {
	if out_ptr.is_null() || out_len.is_null() {
		return -1;
	}
	unsafe {
		*out_ptr = std::ptr::null_mut();
		*out_len = 0;
	}
	if req_ptr.is_null() || req_len == 0 {
		return -1;
	}
	let req = unsafe { std::slice::from_raw_parts(req_ptr, req_len) };
	let Some(encoded) = scoped_css::scope_css_binary(req) else {
		return -2;
	};
	unsafe { write_native_out(encoded, out_ptr, out_len) };
	0
}

/// Evaluates a CSS media query string against the given environment.
/// Returns `1` if matched, `0` if not matched, `-1` on invalid input.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rw_scoped_css_eval_media_c(
	query_ptr: *const u8,
	query_len: usize,
	width: f64,
	height: f64,
	dpr: f64,
	dark_mode: i32,
	reduced_motion: i32,
	pointer_coarse: i32,
	hover_none: i32,
) -> i32 {
	if query_ptr.is_null() && query_len > 0 {
		return -1;
	}
	let bytes = if query_ptr.is_null() || query_len == 0 {
		&[]
	} else {
		unsafe { std::slice::from_raw_parts(query_ptr, query_len) }
	};
	let Ok(query) = std::str::from_utf8(bytes) else {
		return -1;
	};
	let ptr_kind = if pointer_coarse != 0 { 1 } else { 0 };
	let env = scoped_css::media::MediaEnv {
		width,
		height,
		dpr: if dpr > 0.0 { dpr } else { 1.0 },
		is_dark: dark_mode != 0,
		is_print: false,
		reduced_motion: reduced_motion != 0,
		forced_colors: false,
		prefers_contrast: 0,
		prefers_reduced_transparency: false,
		inverted_colors: false,
		color_gamut: 1,
		hover_none: hover_none != 0,
		any_hover_none: hover_none != 0,
		pointer: ptr_kind,
		any_pointer: ptr_kind,
	};
	if scoped_css::media::evaluate_media_query(query, &env) {
		1
	} else {
		0
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn valid_wasm_header_and_compile() {
		let src = "let x = 20; let y = 22; console.log('sum=' + (x + y));";
		let res = run_js(src, "header_test.js").expect("run_js should succeed");
		assert_eq!(
			&res.compiled.wasm_binary[0..8],
			&[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
		);
		assert_eq!(res.exit_code, 0);
		assert_eq!(res.logs, vec!["sum=42"]);
	}

	#[test]
	fn jit_execution_logs_and_binary_sink() {
		let src = r#"
			function fib(n) {
				let a = 0;
				let b = 1;
				let i = 0;
				while (i < n) {
					let t = a + b;
					a = b;
					b = t;
					i = i + 1;
				}
				return a;
			}
			const f10 = fib(10);
			console.log("fib10=" + f10);
			__rw_log(1, "hello from __rw_log");
			const payload = [0xde, 0xad, 0xbe, 0xef, f10];
			const sent = __rw_send_binary(payload);
			console.log("sent=" + sent);
		"#;
		let res = run_js(src, "smoke.js").expect("run_js should succeed");
		assert_eq!(res.exit_code, 0);
		assert!(res.error.is_none());
		assert_eq!(
			res.logs,
			vec!["fib10=55", "[lvl=1] hello from __rw_log", "sent=5"]
		);
		assert_eq!(res.binary_frames, vec![vec![0xde, 0xad, 0xbe, 0xef, 55]]);
	}

	#[test]
	fn jit_error_path_throw_returns_nonzero() {
		let src = r#"
			function boom(tag) {
				console.log("before-throw:" + tag);
				__rw_send_binary([1, 2, 3]);
				throw new TypeError("intentional-" + tag);
			}
			boom("v8-gone");
			console.log("unreachable-after-throw");
		"#;
		let res = run_js(src, "throw_test.js").expect("compile + jit should succeed");
		assert_ne!(res.exit_code, 0);
		assert_eq!(res.logs, vec!["before-throw:v8-gone"]);
		assert_eq!(res.binary_frames, vec![vec![1, 2, 3]]);
		let err = res.error.expect("expected captured JS error");
		assert_eq!(err.name, "TypeError");
		assert_eq!(err.message, "intentional-v8-gone");
	}

	#[test]
	fn c_abi_run_and_free() {
		let ok_src = b"console.log('c-abi-ok'); __rw_send_binary([7, 8]);";
		let url = b"c_abi.js";
		let rc = unsafe { js2wasm_runner_run(ok_src.as_ptr(), ok_src.len(), url.as_ptr(), url.len()) };
		assert_eq!(rc, 0);

		let mut log_ptr: *mut u8 = std::ptr::null_mut();
		let mut log_len: usize = 0;
		assert_eq!(unsafe { js2wasm_runner_take_logs(&mut log_ptr, &mut log_len) }, 0);
		let log_str = unsafe {
			std::str::from_utf8(std::slice::from_raw_parts(log_ptr, log_len))
				.unwrap()
				.to_owned()
		};
		unsafe { js2wasm_runner_free(log_ptr, log_len) };
		assert_eq!(log_str, "c-abi-ok");

		let err_src = b"throw new Error('c-abi-boom');";
		let rc_err =
			unsafe { js2wasm_runner_run(err_src.as_ptr(), err_src.len(), url.as_ptr(), url.len()) };
		assert_ne!(rc_err, 0);

		let mut err_ptr: *mut u8 = std::ptr::null_mut();
		let mut err_len: usize = 0;
		assert_eq!(unsafe { js2wasm_runner_take_error(&mut err_ptr, &mut err_len) }, 0);
		let err_str = unsafe {
			std::str::from_utf8(std::slice::from_raw_parts(err_ptr, err_len))
				.unwrap()
				.to_owned()
		};
		unsafe { js2wasm_runner_free(err_ptr, err_len) };
		assert_eq!(err_str, "Error: c-abi-boom");
	}

	// -----------------------------------------------------------------------
	// Persistent session tests
	// -----------------------------------------------------------------------

	#[test]
	fn session_create_eval_destroy() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval("console.log('session-ok:' + (20 + 22));", "s1.js")
			.expect("eval should succeed");
		assert_eq!(rc, 0);
		assert_eq!(sess.take_logs(), vec!["session-ok:42"]);
		assert!(sess.take_error().is_none());
		drop(sess);
	}

	#[test]
	fn session_cross_eval_global_persistence() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc1 = sess
			.eval(
				"globalThis.sharedVal = 100; globalThis.sharedName = 'stomp';",
				"first.js",
			)
			.expect("first eval");
		assert_eq!(rc1, 0);

		let rc2 = sess
			.eval(
				"console.log(globalThis.sharedName + ':' + (globalThis.sharedVal + 23));",
				"second.js",
			)
			.expect("second eval");
		assert_eq!(rc2, 0);
		assert_eq!(sess.take_logs(), vec!["stomp:123"]);
	}

	#[test]
	fn session_terminate_aborts_infinite_loop() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let handle = sess.terminate_handle();
		let thread = std::thread::spawn(move || {
			std::thread::sleep(std::time::Duration::from_millis(50));
			handle.terminate();
		});
		let rc = sess
			.eval("while (true) {}", "inf.js")
			.expect("eval should return cleanly on trap");
		thread.join().unwrap();
		assert_eq!(rc, TRAP_TERMINATED);
		let err = sess.take_error().expect("expected TerminationError");
		assert_eq!(err.name, "TerminationError");
	}

	#[test]
	fn session_host_binding_dispatch() {
		#[derive(Default)]
		struct Ctx {
			logs: Vec<(i32, String)>,
			frames: Vec<Vec<u8>>,
			vdom_ids: Vec<String>,
			cookie_calls: Vec<(String, String)>,
			now_calls: usize,
		}

		unsafe extern "C" fn on_log(ud: *mut c_void, lvl: i32, ptr: *const u8, len: usize) {
			let ctx = unsafe { &mut *(ud as *mut Ctx) };
			let s = unsafe { std::slice::from_raw_parts(ptr, len) };
			ctx.logs.push((
				lvl,
				std::str::from_utf8(s)
					.map(str::to_owned)
					.unwrap_or_else(|_| String::from_utf8_lossy(s).into_owned()),
			));
		}
		unsafe extern "C" fn on_send(ud: *mut c_void, ptr: *const u8, len: usize) {
			let ctx = unsafe { &mut *(ud as *mut Ctx) };
			let s = unsafe { std::slice::from_raw_parts(ptr, len) };
			ctx.frames.push(s.to_vec());
		}
		unsafe extern "C" fn free_buf(ptr: *mut u8, len: usize) {
			unsafe {
				drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
			}
		}
		unsafe extern "C" fn on_now_ms(
			ud: *mut c_void,
			_a0: *const u8,
			_l0: usize,
			_a1: *const u8,
			_l1: usize,
			out_ptr: *mut *mut u8,
			out_len: *mut usize,
		) -> i32 {
			let ctx = unsafe { &mut *(ud as *mut Ctx) };
			ctx.now_calls += 1;
			let bytes = b"123456".to_vec().into_boxed_slice();
			unsafe {
				*out_len = bytes.len();
				*out_ptr = Box::into_raw(bytes) as *mut u8;
			}
			0
		}
		unsafe extern "C" fn on_cookie_set(
			ud: *mut c_void,
			a0: *const u8,
			l0: usize,
			a1: *const u8,
			l1: usize,
			out_ptr: *mut *mut u8,
			out_len: *mut usize,
		) -> i32 {
			let ctx = unsafe { &mut *(ud as *mut Ctx) };
			let b0 = unsafe { std::slice::from_raw_parts(a0, l0) };
			let b1 = unsafe { std::slice::from_raw_parts(a1, l1) };
			let s0 = std::str::from_utf8(b0)
				.map(str::to_owned)
				.unwrap_or_else(|_| String::from_utf8_lossy(b0).into_owned());
			let s1 = std::str::from_utf8(b1)
				.map(str::to_owned)
				.unwrap_or_else(|_| String::from_utf8_lossy(b1).into_owned());
			ctx.cookie_calls.push((s0, s1));
			let bytes = b"\"ok\"".to_vec().into_boxed_slice();
			unsafe {
				*out_len = bytes.len();
				*out_ptr = Box::into_raw(bytes) as *mut u8;
			}
			0
		}
		unsafe extern "C" fn on_vdom_get_by_id(ud: *mut c_void, ptr: *const u8, len: usize) -> i32 {
			let ctx = unsafe { &mut *(ud as *mut Ctx) };
			let b = unsafe { std::slice::from_raw_parts(ptr, len) };
			let s = std::str::from_utf8(b)
				.map(str::to_owned)
				.unwrap_or_else(|_| String::from_utf8_lossy(b).into_owned());
			ctx.vdom_ids.push(s);
			7
		}

		let mut ctx = Box::new(Ctx::default());
		let ud = (&mut *ctx as *mut Ctx) as *mut c_void;
		let mut sess = Js2wasmSession::new(Some(on_send), Some(on_log), ud);
		sess.set_bindings(Js2wasmHostBindings {
			user_data: ud,
			free_buf: Some(free_buf),
			rw_now_ms: Some(on_now_ms),
			rw_cookie_set: Some(on_cookie_set),
			vdom_get_by_id: Some(on_vdom_get_by_id),
			..Js2wasmHostBindings::default()
		});

		let rc = sess
			.eval(
				r#"
					const el = document.getElementById("root");
					const t = __rw_now_ms();
					const ck = __rw_cookie_set("sid", "abc");
					__rw_log(2, "t=" + t + ",ck=" + ck);
					__rw_send_binary([9, 8, 7]);
				"#,
				"bindings.js",
			)
			.expect("eval with bindings");
		assert_eq!(rc, 0);
		assert_eq!(ctx.now_calls, 1);
		assert_eq!(
			ctx.cookie_calls,
			vec![("\"sid\"".to_owned(), "\"abc\"".to_owned())]
		);
		assert_eq!(ctx.vdom_ids, vec!["root"]);
		assert_eq!(ctx.frames, vec![vec![9, 8, 7]]);
		assert_eq!(ctx.logs, vec![(2, "t=123456,ck=ok".to_owned())]);
	}

	#[test]
	fn send_binary_decodes_typed_array_and_array_buffer() {
		let src = r#"
			const u8 = new Uint8Array([0x53, 0x57, 0x01, 0x00, 0x7f, 0x00]);
			const n1 = __rw_send_binary(u8);
			const sub = u8.subarray(1, 5);
			const n2 = __rw_send_binary(sub);
			const ab = new ArrayBuffer(3);
			const v = new Uint8Array(ab);
			v[0] = 0xaa;
			v[1] = 0xbb;
			v[2] = 0xcc;
			const n3 = __rw_send_binary(ab);
			console.log(n1 + "," + n2 + "," + n3);
		"#;
		let res = run_js(src, "send_bin_ta.js").expect("run_js should succeed");
		assert_eq!(res.exit_code, 0, "err={:?}", res.error);
		assert_eq!(
			res.binary_frames,
			vec![
				vec![0x53, 0x57, 0x01, 0x00, 0x7f, 0x00],
				vec![0x57, 0x01, 0x00, 0x7f],
				vec![0xaa, 0xbb, 0xcc],
			]
		);
		assert_eq!(res.logs, vec!["6,4,3"]);
	}

	#[test]
	fn try_catch_finally_and_rethrow_work() {
		let src = r#"
			try {
				throw new Error("boom");
				console.log("unreachable-in-try");
			} catch (e) {
				console.log("caught:" + e.message);
			} finally {
				console.log("finally");
			}
			function inner() {
				throw new TypeError("bad");
			}
			try {
				inner();
				console.log("unreachable-after-inner");
			} catch (e2) {
				console.log("cross:" + e2.name + ":" + e2.message);
			}
		"#;
		let res = run_js(src, "try_catch.js").expect("try_catch should compile and run");
		assert_eq!(res.exit_code, 0, "err={:?}", res.error);
		assert_eq!(res.logs, vec!["caught:boom", "finally", "cross:TypeError:bad"]);

		let rethrow_src = r#"
			const out = [];
			try {
				throw new Error("boom");
			} catch (e) {
				out.push("c");
				throw e;
				out.push("no");
			} finally {
				console.log("finally-before-rethrow:" + out.join(","));
			}
			console.log("unreachable-after-rethrow");
		"#;
		let res2 = run_js(rethrow_src, "rethrow.js").expect("rethrow should compile");
		assert_ne!(res2.exit_code, 0);
		assert_eq!(res2.logs, vec!["finally-before-rethrow:c"]);
		let err = res2.error.expect("expected uncaught rethrown Error");
		assert_eq!(err.name, "Error");
		assert_eq!(err.message, "boom");
	}

	#[test]
	fn session_call_global_roundtrip() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				"globalThis.greet = function(name) { return 'hi:' + name; };",
				"fn.js",
			)
			.expect("define global fn");
		assert_eq!(rc, 0);

		let out = sess
			.call_global("greet", "[\"vida\"]")
			.expect("call_global should succeed");
		assert_eq!(out, "\"hi:vida\"");

		let missing = sess.call_global("doesNotExist", "[]");
		assert!(missing.is_err());

		// Multi-arg forwarding via __vdom_invoke_val_n (up to 6 args).
		let rc_multi = sess
			.eval(
				"function sum5(a, b, c, d, e) { return a + b + c + d + e; }",
				"sum5.js",
			)
			.expect("define top-level multi-arg fn");
		assert_eq!(rc_multi, 0);
		let sum = sess
			.call_global("sum5", "[1, 2, 3, 4, 5]")
			.expect("multi-arg call_global should succeed");
		assert_eq!(sum, "15");
	}

	#[test]
	fn session_c_abi_roundtrip() {
		let sess = unsafe { js2wasm_session_create(None, None, std::ptr::null_mut()) };
		assert!(!sess.is_null());

		let url = b"c_sess.js";
		let src1 = b"globalThis.addOne = function(n) { return n + 1; }; console.log('boot');";
		assert_eq!(
			unsafe { js2wasm_session_eval(sess, src1.as_ptr(), src1.len(), url.as_ptr(), url.len()) },
			0
		);

		let fn_name = b"addOne";
		let args = b"[41]";
		let mut out_ptr: *mut u8 = std::ptr::null_mut();
		let mut out_len: usize = 0;
		assert_eq!(
			unsafe {
				js2wasm_session_call_global(
					sess,
					fn_name.as_ptr(),
					fn_name.len(),
					args.as_ptr(),
					args.len(),
					&mut out_ptr,
					&mut out_len,
				)
			},
			0
		);
		let out_str = unsafe {
			std::str::from_utf8(std::slice::from_raw_parts(out_ptr, out_len))
				.unwrap()
				.to_owned()
		};
		unsafe { js2wasm_session_free(out_ptr, out_len) };
		assert_eq!(out_str, "42");

		let mut log_ptr: *mut u8 = std::ptr::null_mut();
		let mut log_len: usize = 0;
		assert_eq!(
			unsafe { js2wasm_session_take_logs(sess, &mut log_ptr, &mut log_len) },
			0
		);
		let log_str = unsafe {
			std::str::from_utf8(std::slice::from_raw_parts(log_ptr, log_len))
				.unwrap()
				.to_owned()
		};
		unsafe { js2wasm_session_free(log_ptr, log_len) };
		assert_eq!(log_str, "boot");

		let bad = b"throw new Error('sess-boom');";
		assert_ne!(
			unsafe { js2wasm_session_eval(sess, bad.as_ptr(), bad.len(), url.as_ptr(), url.len()) },
			0
		);
		let mut err_ptr: *mut u8 = std::ptr::null_mut();
		let mut err_len: usize = 0;
		assert_eq!(
			unsafe { js2wasm_session_take_error(sess, &mut err_ptr, &mut err_len) },
			0
		);
		let err_str = unsafe {
			std::str::from_utf8(std::slice::from_raw_parts(err_ptr, err_len))
				.unwrap()
				.to_owned()
		};
		unsafe { js2wasm_session_free(err_ptr, err_len) };
		assert_eq!(err_str, "Error: sess-boom");

		unsafe { js2wasm_session_destroy(sess) };
	}

	#[test]
	fn session_n_arg_host_call_delivers_all_five_args() {
		#[derive(Default)]
		struct Ctx {
			calls: Vec<(String, Vec<String>)>,
		}

		unsafe extern "C" fn free_buf(ptr: *mut u8, len: usize) {
			unsafe {
				drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
			}
		}

		unsafe extern "C" fn on_call_n(
			ud: *mut c_void,
			name_ptr: *const u8,
			name_len: usize,
			args_ptr: *const u8,
			args_len: usize,
			out_ptr: *mut *mut u8,
			out_len: *mut usize,
		) -> i32 {
			let ctx = unsafe { &mut *(ud as *mut Ctx) };
			let nb = unsafe { std::slice::from_raw_parts(name_ptr, name_len) };
			let ab = unsafe { std::slice::from_raw_parts(args_ptr, args_len) };
			let name = std::str::from_utf8(nb)
				.map(str::to_owned)
				.unwrap_or_else(|_| String::from_utf8_lossy(nb).into_owned());
			let args_json = std::str::from_utf8(ab)
				.map(str::to_owned)
				.unwrap_or_else(|_| String::from_utf8_lossy(ab).into_owned());
			let parsed = parse_json_array_elements(&args_json).unwrap_or_default();
			let count = parsed.len();
			ctx.calls.push((name, parsed));
			let ret = format!("{count}").into_bytes().into_boxed_slice();
			unsafe {
				*out_len = ret.len();
				*out_ptr = Box::into_raw(ret) as *mut u8;
			}
			0
		}

		let mut ctx = Box::new(Ctx::default());
		let ud = (&mut *ctx as *mut Ctx) as *mut c_void;
		let mut sess = Js2wasmSession::new(None, None, ud);
		sess.set_bindings(Js2wasmHostBindings {
			user_data: ud,
			free_buf: Some(free_buf),
			..Js2wasmHostBindings::default()
		});
		sess.set_call_handler(Some(on_call_n));

		// 1. Packed JS array (5 heterogeneous args) through Cranelift JIT env::global_call.
		// 2. Packed JSON array string (5 args including escaped quotes & commas) through JIT.
		// 3. Standard 2-arg call remains backward compatible.
		let rc = sess
			.eval(
				r#"
					const n1 = __rw_custom_five(["alpha", 42, true, null, [1, 2]]);
					const n2 = __rw_custom_json('["a,b","he\\"llo",3,false,{"k":1}]');
					const n3 = __rw_custom_two("x", 99);
					console.log("counts=" + n1 + "," + n2 + "," + n3);
				"#,
				"n_args.js",
			)
			.expect("eval with 5-arg host calls");
		assert_eq!(rc, 0);
		assert_eq!(sess.take_logs(), vec!["counts=5,5,2"]);
		assert_eq!(ctx.calls.len(), 3);
		assert_eq!(ctx.calls[0].0, "__rw_custom_five");
		assert_eq!(
			ctx.calls[0].1,
			vec!["\"alpha\"", "42", "true", "null", "[1,2]"]
		);
		assert_eq!(ctx.calls[1].0, "__rw_custom_json");
		assert_eq!(
			ctx.calls[1].1,
			vec!["\"a,b\"", "\"he\\\"llo\"", "3", "false", "{\"k\":1}"]
		);
		assert_eq!(ctx.calls[2].0, "__rw_custom_two");
		assert_eq!(ctx.calls[2].1, vec!["\"x\"", "99"]);

		// 4. Direct host_global_call_n dispatch with 5 JSON args.
		let vmctx_ptr = sess.vmctx_mut_ptr();
		let ret = unsafe {
			host_global_call_n(
				vmctx_ptr,
				"__rw_direct_five",
				"[\"p0\",1,true,null,\"p4\"]",
			)
		};
		assert_eq!(f64::from_bits(ret as u64) as i32, 5);
		assert_eq!(ctx.calls[3].0, "__rw_direct_five");
		assert_eq!(
			ctx.calls[3].1,
			vec!["\"p0\"", "1", "true", "null", "\"p4\""]
		);
	}

	#[test]
	fn session_unified_coro_c_abi_host_roundtrip() {
		use std::sync::atomic::AtomicUsize;
		use std::time::{Duration, Instant};

		#[derive(Default)]
		struct Ctx {
			now_calls: AtomicUsize,
			logs: std::sync::Mutex<Vec<String>>,
		}

		unsafe extern "C" fn free_buf(ptr: *mut u8, len: usize) {
			unsafe {
				drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
			}
		}
		unsafe extern "C" fn on_log(ud: *mut c_void, _lvl: i32, ptr: *const u8, len: usize) {
			let ctx = unsafe { &*(ud as *const Ctx) };
			let b = unsafe { std::slice::from_raw_parts(ptr, len) };
			let s = std::str::from_utf8(b)
				.map(str::to_owned)
				.unwrap_or_else(|_| String::from_utf8_lossy(b).into_owned());
			ctx.logs.lock().unwrap().push(s);
		}
		unsafe extern "C" fn on_now_ms(
			ud: *mut c_void,
			_a0: *const u8,
			_l0: usize,
			_a1: *const u8,
			_l1: usize,
			out_ptr: *mut *mut u8,
			out_len: *mut usize,
		) -> i32 {
			let ctx = unsafe { &*(ud as *const Ctx) };
			ctx.now_calls.fetch_add(1, Ordering::Release);
			let bytes = b"9876".to_vec().into_boxed_slice();
			unsafe {
				*out_len = bytes.len();
				*out_ptr = Box::into_raw(bytes) as *mut u8;
			}
			0
		}

		let mut ctx = Box::new(Ctx::default());
		let ud = (&mut *ctx as *mut Ctx) as *mut c_void;

		// Single unified Js2wasmSession handle used for eval, bindings, and coroutines.
		let sess = unsafe { js2wasm_session_create(None, Some(on_log), ud) };
		assert!(!sess.is_null());

		let bindings = Js2wasmHostBindings {
			user_data: ud,
			free_buf: Some(free_buf),
			rw_log: Some(on_log),
			rw_now_ms: Some(on_now_ms),
			..Js2wasmHostBindings::default()
		};
		assert_eq!(unsafe { js2wasm_session_set_bindings(sess, &bindings) }, 0);

		// Define shared global via eval; coroutine must observe it.
		let init_src = b"globalThis.sharedBase = 20;";
		let init_url = b"init.js";
		assert_eq!(
			unsafe {
				js2wasm_session_eval(
					sess,
					init_src.as_ptr(),
					init_src.len(),
					init_url.as_ptr(),
					init_url.len(),
				)
			},
			0
		);

		let waiter_js = br#"
			let t = __rw_now_ms();
			let ans = __rw_coro_await_host("notification.requestPermission", "ask");
			let sum = globalThis.sharedBase + 22;
			console.log("ans=" + ans + ",sum=" + sum + ",t=" + t);
		"#;
		let compute_js = br#"
			let s = 0;
			let i = 1;
			while (i <= 100) {
				s = s + i;
				i = i + 1;
			}
			console.log("compute=" + s);
		"#;
		let w_url = b"waiter.js";
		let c_url = b"compute.js";

		let w_handle = unsafe {
			coro::js2wasm_session_spawn_coro(
				sess,
				waiter_js.as_ptr(),
				waiter_js.len(),
				w_url.as_ptr(),
				w_url.len(),
			)
		};
		let c_handle = unsafe {
			coro::js2wasm_session_spawn_coro(
				sess,
				compute_js.as_ptr(),
				compute_js.len(),
				c_url.as_ptr(),
				c_url.len(),
			)
		};
		assert!(w_handle > 0 && c_handle > 0);

		let delay = Duration::from_millis(60);
		let start = Instant::now();

		// Step both coroutines: waiter suspends on host call; compute finishes immediately.
		let steps = unsafe { coro::js2wasm_session_step_coros(sess) };
		let compute_elapsed = start.elapsed();
		assert!(steps >= 2);

		let mut w_status: i32 = -1;
		let mut c_status: i32 = -1;
		assert_eq!(
			unsafe {
				coro::js2wasm_session_poll_coro(sess, w_handle, &mut w_status, std::ptr::null_mut())
			},
			0
		);
		assert_eq!(
			unsafe {
				coro::js2wasm_session_poll_coro(sess, c_handle, &mut c_status, std::ptr::null_mut())
			},
			0
		);
		assert_eq!(w_status, CoroStatus::Suspended as i32);
		assert_eq!(c_status, CoroStatus::Done as i32);
		// Host binding __rw_now_ms ran directly from inside the coroutine.
		assert_eq!(ctx.now_calls.load(Ordering::Acquire), 1);

		// Drain outbound calls: first verify -2 too-small buffer preserves the queue.
		let mut tiny = [0u8; 4];
		let mut out_len: usize = 0;
		assert_eq!(
			unsafe {
				coro::js2wasm_session_drain_outbound_calls(
					sess,
					tiny.as_mut_ptr(),
					tiny.len(),
					&mut out_len,
				)
			},
			-2
		);
		assert!(out_len > tiny.len());

		let mut buf = vec![0u8; out_len];
		assert_eq!(
			unsafe {
				coro::js2wasm_session_drain_outbound_calls(
					sess,
					buf.as_mut_ptr(),
					buf.len(),
					&mut out_len,
				)
			},
			0
		);
		let drained = std::str::from_utf8(&buf[..out_len]).unwrap().to_owned();
		assert!(
			drained.contains("\"kind\":\"notification.requestPermission\""),
			"unexpected drained JSON: {drained}"
		);
		assert!(
			drained.contains("\"arg_json\":\"ask\""),
			"unexpected drained JSON: {drained}"
		);

		// Parse call_id from drained JSON.
		let call_id_pos = drained.find("\"call_id\":").unwrap() + "\"call_id\":".len();
		let call_id_end = drained[call_id_pos..].find([',', '}']).unwrap() + call_id_pos;
		let call_id: u64 = drained[call_id_pos..call_id_end].trim().parse().unwrap();
		assert!(call_id > 0);

		// Subsequent drain must return empty JSON array.
		let mut empty_buf = [0u8; 16];
		let mut empty_len: usize = 0;
		assert_eq!(
			unsafe {
				coro::js2wasm_session_drain_outbound_calls(
					sess,
					empty_buf.as_mut_ptr(),
					empty_buf.len(),
					&mut empty_len,
				)
			},
			0
		);
		assert_eq!(&empty_buf[..empty_len], b"[]");

		// Deliver answer from another thread after `delay` without blocking the worker.
		let sess_addr = sess as usize;
		let reply_thread = std::thread::spawn(move || {
			std::thread::sleep(delay);
			let reply = b"\"granted\"";
			unsafe {
				coro::js2wasm_session_answer_host_call(
					sess_addr as *mut Js2wasmSession,
					call_id,
					reply.as_ptr(),
					reply.len(),
				)
			}
		});

		while w_status != CoroStatus::Done as i32 {
			unsafe { coro::js2wasm_session_step_coros(sess) };
			unsafe {
				coro::js2wasm_session_poll_coro(sess, w_handle, &mut w_status, std::ptr::null_mut());
			}
			if w_status != CoroStatus::Done as i32 {
				std::thread::sleep(Duration::from_millis(2));
			}
		}
		let total_elapsed = start.elapsed();
		assert_eq!(reply_thread.join().unwrap(), 0);

		let logs = ctx.logs.lock().unwrap().clone();
		assert!(logs.contains(&"compute=5050".to_owned()), "logs={logs:?}");
		assert!(
			logs.contains(&"ans=granted,sum=42,t=9876".to_owned()),
			"logs={logs:?}"
		);

		eprintln!(
			"[unified coro proof] compute sibling finished in {:.1} ms (before {} ms host reply), drained call_id={call_id}, waiter resumed in {:.1} ms total",
			compute_elapsed.as_secs_f64() * 1000.0,
			delay.as_millis(),
			total_elapsed.as_secs_f64() * 1000.0,
		);
		assert!(total_elapsed >= Duration::from_millis(55));

		unsafe { js2wasm_session_destroy(sess) };
	}

	#[test]
	fn session_cross_session_module_cache_reuses_jit_and_isolates_state() {
		let src = r#"
			globalThis.counter = (globalThis.counter || 0) + 1;
			function bump(n) {
				globalThis.counter = globalThis.counter + n;
				return globalThis.counter;
			}
			console.log("init=" + globalThis.counter);
		"#;
		let url = "cache_shared_unit_test.js";
		let (hits_before, misses_before, _) = module_cache_stats();

		let t0 = std::time::Instant::now();
		let mut s1 = Js2wasmSession::new(None, None, std::ptr::null_mut());
		assert_eq!(s1.eval(src, url).expect("s1 eval"), 0);
		let first_ms = t0.elapsed().as_secs_f64() * 1000.0;

		let t1 = std::time::Instant::now();
		let mut s2 = Js2wasmSession::new(None, None, std::ptr::null_mut());
		assert_eq!(s2.eval(src, url).expect("s2 eval"), 0);
		let second_ms = t1.elapsed().as_secs_f64() * 1000.0;

		let (hits_after, misses_after, entries_after) = module_cache_stats();
		// Other unit tests run in parallel and increment the process-wide counters,
		// so assert monotonic growth rather than exact deltas.
		assert!(misses_after >= misses_before + 1);
		assert!(hits_after >= hits_before + 1);
		assert!(entries_after >= 1);

		// State must stay completely isolated per session despite shared JIT code.
		assert_eq!(s1.take_logs(), vec!["init=1"]);
		assert_eq!(s2.take_logs(), vec!["init=1"]);
		assert_eq!(s1.call_global("bump", "[41]").unwrap(), "42");
		assert_eq!(s2.call_global("bump", "[9]").unwrap(), "10");

		assert_ne!(engine_layout_fingerprint(), 0);
		assert_eq!(engine_layout_fingerprint(), engine_layout_fingerprint());
		eprintln!(
			"[cache proof] first session compile={first_ms:.2} ms, cached session link={second_ms:.2} ms (state isolated: s1=42, s2=10, layout_fp=0x{:016x})",
			engine_layout_fingerprint()
		);
	}

	#[test]
	fn module_cache_evicts_oldest_unpinned_and_preserves_pinned() {
		clear_module_cache();
		let pinned_src = format!(
			"function pinnedFn() {{ return 7; }}\n// {}\n",
			"p".repeat(17_000)
		);
		let pinned_url = "pinned_bootstrap_evict_test.js";
		assert!(warm_module_cache(&pinned_src, pinned_url, STATIC_DATA_START, 0).unwrap());

		for i in 0..(MODULE_CACHE_MAX_ENTRIES + 8) {
			let src = format!(
				"function dyn_{i}() {{ return {i}; }}\n// {}\n",
				"x".repeat(17_000)
			);
			let url = format!("dyn_evict_test_{i}.js");
			let (_, _) =
				get_or_compile_shared(&src, &url, STATIC_DATA_START, 0, None, true, false)
					.expect("compile dyn module");
		}

		let (_, _, entries) = module_cache_stats();
		assert!(
			entries <= MODULE_CACHE_MAX_ENTRIES,
			"expected cache entries <= {MODULE_CACHE_MAX_ENTRIES}, got {entries}"
		);

		let (_, was_hit) =
			get_or_compile_shared(&pinned_src, pinned_url, STATIC_DATA_START, 0, None, false, false)
				.expect("pinned lookup");
		assert!(was_hit, "pinned warmed entry must survive LRU eviction");
	}

	#[test]
	fn session_terminate_aborts_mid_compile() {
		// Generate a large JS script with 300 functions so Cranelift spends
		// noticeable time inside the per-function compile loop.
		let mut src = String::with_capacity(40_000);
		for i in 0..300 {
			src.push_str(&format!(
				"function f_{i}(a, b) {{ let x = a + b + {i}; if (x > 10) {{ x = x * 2; }} else {{ x = x + 3; }} return x; }}\n"
			));
		}
		src.push_str("console.log('should-not-run:' + f_0(1, 2));\n");

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let handle = sess.terminate_handle();
		let (_, _, entries_before) = module_cache_stats();

		let start = std::time::Instant::now();
		let killer = std::thread::spawn(move || {
			std::thread::sleep(std::time::Duration::from_millis(20));
			handle.terminate();
		});
		let rc = sess
			.eval(&src, "mid_compile_abort_test.js")
			.expect("mid-compile terminate should return Ok(TRAP_TERMINATED)");
		let elapsed = start.elapsed();
		killer.join().unwrap();

		assert_eq!(rc, TRAP_TERMINATED);
		let err = sess.take_error().expect("expected TerminationError");
		assert_eq!(err.name, "TerminationError");
		assert!(
			sess.take_logs().is_empty(),
			"aborted compile must not execute __vdom_main"
		);
		let (_, _, entries_after) = module_cache_stats();
		assert!(
			entries_after >= entries_before,
			"cache stats should stay valid"
		);
		eprintln!(
			"[terminate mid-compile proof] 300-fn compile aborted cleanly with TRAP_TERMINATED in {:.1} ms",
			elapsed.as_secs_f64() * 1000.0
		);
		assert!(
			elapsed < std::time::Duration::from_secs(1),
			"expected sub-second mid-compile termination, got {elapsed:?}"
		);
	}

	#[test]
	fn session_real_bootstrap_module_cache_hit_and_isolation() {
		let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
			.join("../../native/stomp-remote-worker/rw_bootstrap.js");
		let src = std::fs::read_to_string(&path).expect("read rw_bootstrap.js");
		let url = "rw_bootstrap_cache_regression.js";
		let (hits_before, misses_before, _) = module_cache_stats();

		let t0 = std::time::Instant::now();
		let mut s1 = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc1 = s1.eval(&src, url).expect("s1 eval rw_bootstrap.js");
		let first_ms = t0.elapsed().as_secs_f64() * 1000.0;
		assert_eq!(rc1, 0);

		let t1 = std::time::Instant::now();
		let mut s2 = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc2 = s2.eval(&src, url).expect("s2 eval rw_bootstrap.js");
		let second_ms = t1.elapsed().as_secs_f64() * 1000.0;
		assert_eq!(rc2, 0);

		let (hits_after, misses_after, entries_after) = module_cache_stats();
		assert!(misses_after >= misses_before + 1);
		assert!(hits_after >= hits_before + 1);
		assert!(entries_after >= 1);

		// Confirm isolated globals and linear memory between the two sessions.
		assert_eq!(s1.eval("globalThis.__iso = 111;", "iso1.js").unwrap(), 0);
		assert_eq!(s2.eval("globalThis.__iso = 222;", "iso2.js").unwrap(), 0);
		assert_eq!(
			s1.eval("console.log('iso=' + globalThis.__iso);", "chk1.js")
				.unwrap(),
			0
		);
		assert_eq!(
			s2.eval("console.log('iso=' + globalThis.__iso);", "chk2.js")
				.unwrap(),
			0
		);
		assert!(s1.take_logs().iter().any(|l| l == "iso=111"));
		assert!(s2.take_logs().iter().any(|l| l == "iso=222"));

		eprintln!(
			"[real-bundle cache proof] rw_bootstrap.js ({} B): first={first_ms:.2} ms, cached={second_ms:.2} ms, isolated globals verified",
			src.len()
		);
	}

	#[test]
	fn session_single_flight_dedups_concurrent_compiles() {
		let mut src = String::with_capacity(20_000);
		for i in 0..120 {
			src.push_str(&format!(
				"function sf_{i}(x) {{ return x + {i}; }}\n"
			));
		}
		src.push_str("globalThis.sfResult = sf_119(1); console.log('sf=' + globalThis.sfResult);\n");
		let url = "single_flight_8x_test.js";

		let n = 8usize;
		let barrier = std::sync::Arc::new(std::sync::Barrier::new(n));
		let src_arc = std::sync::Arc::new(src);
		let mut handles = Vec::with_capacity(n);

		let start = std::time::Instant::now();
		for idx in 0..n {
			let b = barrier.clone();
			let s = src_arc.clone();
			handles.push(std::thread::spawn(move || {
				let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
				b.wait();
				let rc = sess.eval(&s, url).expect("single-flight eval");
				assert_eq!(rc, 0, "thread {idx} failed");
				assert_eq!(sess.take_logs(), vec!["sf=120"]);
			}));
		}
		for h in handles {
			h.join().unwrap();
		}
		let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;

		// Verify a second warm call returns 1 (already cached).
		let warm_rc = unsafe {
			js2wasm_module_cache_warm(
				src_arc.as_ptr(),
				src_arc.len(),
				url.as_ptr(),
				url.len(),
				STATIC_DATA_START,
				0,
			)
		};
		assert_eq!(warm_rc, 1, "expected already-cached hit (rc=1)");

		eprintln!(
			"[single-flight proof] 8 concurrent threads compiled {url} once and shared entry in {elapsed_ms:.1} ms"
		);
	}

	#[test]
	fn stdlib_string_match_and_regexp_test() {
		let src = r#"
			const s = "https://example.com/";
			const m = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/)?/);
			const m2 = "mailto:a@b".match(/^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/)?/);
			const m3 = "foo=42 bar=7".match(/(\d+)/);
			const mg = "a1 b22 c333".match(/\d+/g);
			const mn = "nope".match(/\d+/);
			const mgn = "nope".match(/\d+/g);
			const ms = "hello world".match("wor");
			const t1 = /^(?:about|data|blob|javascript):/i.test("https://example.com/");
			const t2 = /^(?:about|data|blob|javascript):/i.test("DATA:text/html,hi");
			const t3 = /^(?:about|data|blob|javascript):/i.test("javascript:void(0)");
			const t4 = /^foo$/m.test("a\nfoo\nb");
			const re = /ab+c/gi;
			const z = "ab".match(/x*/g);
			console.log([
				m.length, m[0], m[1], m[2], m.index, m.input,
				m2[0], m2[1], typeof m2[2], m2.index,
				m3[0], m3[1], m3.index,
				mg.length, mg[0], mg[1], mg[2],
				mn === null, mgn === null,
				ms[0], ms.index,
				t1, t2, t3, t4,
				re.source, re.flags, re.global, re.ignoreCase, re.multiline,
				z.length
			].length + "|" + m[0] + "|" + m[1] + "|" + m[2] + "|" + m.index + "|" + m.input
			  + "|" + m2[1] + "|" + (m2[2] === undefined) + "|" + m3[0] + "|" + m3.index
			  + "|" + mg[0] + "," + mg[1] + "," + mg[2] + "|" + (mn === null) + "|" + (mgn === null)
			  + "|" + ms[0] + "@" + ms.index + "|" + t1 + "," + t2 + "," + t3 + "," + t4
			  + "|" + re.source + "/" + re.flags + "/" + re.global + "/" + re.ignoreCase + "/" + re.multiline);
		"#;
		let res = run_js(src, "stdlib_regex.js").expect("regex run");
		assert_eq!(res.exit_code, 0, "err={:?}", res.error);
		assert_eq!(
			res.logs,
			vec![
				"31|https://|https|//|0|https://example.com/|mailto|true|42|4|1,22,333|true|true|wor@6|false,true,true,true|ab+c/gi/true/true/false"
			]
		);
	}

	#[test]
	fn stdlib_object_array_number_and_json() {
		let src = r#"
			const obj = { kind: "LOAD_STATE", tabId: "t1", loading: true };
			const es = Object.entries(obj);
			const ks = Object.keys({ a: 1, b: 2 });
			const pairs = [];
			for (const [k, v] of es) {
				pairs.push(k + "=" + v);
			}
			const target = { a: 1 };
			const ret = Object.assign(target, { b: 2 }, { a: 3, c: 4 }, null, undefined);
			const fnKeys = Object.keys;
			const k2 = fnKeys({ x: 9 });
			const mapKeys = Object.keys(new Map([["a", 1]]));
			const arrChecks = [
				Array.isArray([1]),
				Array.isArray([]),
				Array.isArray(new Map()),
				Array.isArray({}),
				Array.isArray("ab"),
				Array.isArray(new Uint8Array(2)),
				Array.isArray(null),
				Array.isArray(undefined)
			];
			const intChecks = [
				Number.isInteger(4),
				Number.isInteger(4.0),
				Number.isInteger(0),
				Number.isInteger(-0),
				Number.isInteger(-7),
				Number.isInteger(4.5),
				Number.isInteger(NaN),
				Number.isInteger(Infinity),
				Number.isInteger(-Infinity),
				Number.isInteger("4"),
				Number.isInteger(true),
				Number.isInteger(null),
				Number.isInteger(undefined)
			];
			const j = JSON.stringify({
				kind: "LOAD_STATE",
				tabId: "t1",
				loading: true,
				n: 42,
				bad: undefined,
				fn: () => {},
				nil: null,
				arr: [1, undefined, "x\n\"y"]
			});
			console.log(
				(typeof Object.assign) + "|" + (typeof Object.keys) + "|" + (typeof Object.entries)
				+ "|" + (typeof Array.isArray) + "|" + (typeof Number.isInteger)
				+ "|" + (typeof JSON) + "|" + (typeof JSON.stringify)
				+ "|" + pairs[0] + "," + pairs[1] + "," + pairs[2]
				+ "|" + ks[0] + "," + ks[1] + "|" + k2[0] + "|" + mapKeys.length
				+ "|" + (ret === target) + ":" + target.a + "," + target.b + "," + target.c
				+ "|" + JSON.stringify(arrChecks)
				+ "|" + JSON.stringify(intChecks)
				+ "|" + j
				+ "|" + (JSON.stringify(undefined) === undefined)
				+ "|" + JSON.stringify(NaN) + "|" + JSON.stringify(Infinity)
				+ "|" + JSON.stringify(new Map()) + "|" + JSON.stringify(/abc/)
			);
		"#;
		let res = run_js(src, "stdlib_obj_json.js").expect("obj/array/num/json run");
		assert_eq!(res.exit_code, 0, "err={:?}", res.error);
		assert_eq!(
			res.logs,
			vec![
				"function|function|function|function|function|object|function|kind=LOAD_STATE,tabId=t1,loading=true|a,b|x|0|true:3,2,4|[true,true,false,false,false,false,false,false]|[true,true,true,true,true,false,false,false,false,false,false,false,false]|{\"kind\":\"LOAD_STATE\",\"tabId\":\"t1\",\"loading\":true,\"n\":42,\"nil\":null,\"arr\":[1,null,\"x\\n\\\"y\"]}|true|null|null|{}|{}"
			]
		);
	}

	#[test]
	fn stdlib_map_full_surface() {
		let src = r#"
			const m = new Map([["a", 1], ["b", 2]]);
			const chained = m.set("a", 10).set("c", 3);
			const keyObj = { id: 1 };
			m.set(keyObj, "obj");
			m.set(NaN, "nan");
			m.set(-0, "zero");
			const iterEntries = [];
			for (const [k, v] of m) {
				iterEntries.push(String(k) + ":" + String(v));
			}
			const it = m.keys();
			const firstKey = it.next();
			const restKeys = [...it];
			const vals = [...m.values()];
			const spreadAll = [...m];
			const fe = [];
			m.forEach((v, k) => fe.push(String(k) + "=" + v));
			const getObj = m.get(keyObj);
			const getNan = m.get(NaN);
			const getZero = m.get(0);
			const getMiss = m.get("missing");
			const hasA = m.has("a");
			const hasMiss = m.has("missing");
			const hasNan = m.has(NaN);
			const hasNewObj = m.has({});
			const entriesIsArr = Array.isArray(m.entries());
			const delOk = m.delete("b");
			const delMiss = m.delete("missing");
			const sizeAfterDel = m.size;
			const M = Map;
			const m2 = new M([["x", 9]]);
			m.clear();
			console.log(
				(typeof Map) + "|" + (typeof m) + "|" + (chained === m)
				+ "|" + getObj + "|" + getNan + "|" + getZero + "|" + getMiss
				+ "|" + hasA + "|" + hasMiss + "|" + hasNan + "|" + hasNewObj
				+ "|" + entriesIsArr
				+ "|" + firstKey.value + ":" + firstKey.done + "|" + restKeys.length + "|" + vals.length
				+ "|" + spreadAll.length + "|" + iterEntries.length + "|" + fe.length
				+ "|" + delOk + "," + delMiss + "," + sizeAfterDel + "," + m.size
				+ "|" + m2.get("x")
			);
		"#;
		let res = run_js(src, "stdlib_map.js").expect("map run");
		assert_eq!(res.exit_code, 0, "err={:?}", res.error);
		assert_eq!(
			res.logs,
			vec!["function|object|true|obj|nan|zero|undefined|true|false|true|false|false|a:false|5|6|6|6|6|true,false,5,0|9"]
		);
	}

	#[test]
	fn stdlib_string_methods_and_existing_invariants() {
		let src = r#"
			const arr = [10, 20, 30, 40];
			const arrSl = arr.slice(1, 3);
			const u8 = new Uint8Array(4);
			console.log(JSON.stringify([
				"abcd".length,
				ArrayBuffer.isView(new Uint8Array(2)),
				u8.length,
				String.fromCharCode(65, 66),
				"abcd".slice(1, 3),
				"abcd".slice(-2),
				"abcd".slice(2),
				"abcd".slice(3, 1),
				arrSl[0] + "," + arrSl[1],
				"HTTPS".toLowerCase(),
				"https".toUpperCase(),
				"/a/".endsWith("/"),
				"/a/".endsWith("a"),
				"/abc".endsWith("b", 3),
				"//x".startsWith("//"),
				"//x".startsWith("x", 2),
				"//x".startsWith("y"),
				"a:b".indexOf(":"),
				"a:b:c".indexOf(":", 2),
				"a:b".indexOf("z"),
				"/a/b".lastIndexOf("/"),
				"/a/b".lastIndexOf("/", 1),
				"/a/b".lastIndexOf("z"),
				"A".charCodeAt(0),
				"AB".charCodeAt(1),
				"A".charCodeAt(5) !== "A".charCodeAt(5),
				"a,b,c".split(","),
				"a,b,c".split(",", 2),
				"ab".split(""),
				"ab".split(),
				"ab".replace("a", "x"),
				"a+b+c".replace(/\+/g, " "),
				"a/b".replace("/a/g", "x"),
				"x.y".replace(/[.\\]/g, "\\$&"),
				"a b\tc".replace(/[\t\n\f\r ]+/g, "")
			]));
		"#;
		let res = run_js(src, "stdlib_string.js").expect("string run");
		assert_eq!(res.exit_code, 0, "err={:?}", res.error);
		assert_eq!(
			res.logs,
			vec![
				r#"[4,true,4,"AB","bc","cd","cd","","20,30","https","HTTPS",true,false,true,true,true,false,1,3,-1,2,0,-1,65,66,true,["a","b","c"],["a","b"],["a","b"],["ab"],"xb","a b c","a/b","x\\.y","abc"]"#
			]
		);
	}

	#[test]
	fn session_bootstrap_url_and_wire_payload_work() {
		let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
			.join("../../native/stomp-remote-worker/rw_bootstrap.js");
		let src = std::fs::read_to_string(&path).expect("read rw_bootstrap.js");
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		assert_eq!(sess.eval(&src, "rw_bootstrap.js").expect("eval bootstrap"), 0);
		assert!(sess.take_error().is_none());

		let check_js = r#"
			const u = new URL("https://example.com/a/b?x=1#h");
			const d = new URL("data:text/plain,hi");
			const rel = new URL("../c", "https://example.com/a/b");
			console.log(JSON.stringify([
				u.protocol, u.hostname, u.pathname, u.search, u.hash, u.origin, u.href,
				d.protocol, d.origin,
				rel.href
			]));
			// Feed a WIRE_OP_CUSTOM REMOTE_NAVIGATE frame and verify outbound LOAD_STATE is > 14 bytes (not "{}").
			globalThis.onmessage = () => {};
			const payload = { kind: "LOAD_STATE", tabId: "t1", loading: true };
			const hdrs = new Headers({ "content-type": "text/html" });
			console.log("hdr=" + hdrs.get("Content-Type"));
		"#;
		let rc = sess.eval(check_js, "bootstrap_check.js").expect("eval check");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let logs = sess.take_logs();
		assert_eq!(
			logs,
			vec![
				r##"["https:","example.com","/a/b","?x=1","#h","https://example.com","https://example.com/a/b?x=1#h","data:","null","https://example.com/c"]"##,
				"hdr=text/html",
			]
		);

		// Send a real PING frame (magic 'S','W', ver=1, flags=0, opcode=0x0f, rsv=0, seq=7, len=0)
		let ping = "[83,87,1,0,15,0,7,0,0,0,0,0]";
		let _ = sess.call_global("__rw_on_binary", &format!("[{ping}]"));
		let frames = sess.take_binary_frames();
		assert_eq!(frames.len(), 1, "expected PONG frame");
		assert_eq!(frames[0][0], 0x53);
		assert_eq!(frames[0][1], 0x57);
		assert_eq!(frames[0][4], 0x10); // WIRE_OP_PONG

		// Send a real REMOTE_NAVIGATE CUSTOM frame (opcode 0x7f) and verify LOAD_STATE body is encoded (not "{}").
		let mut body: Vec<u8> = Vec::new();
		body.push(10); // object
		body.push(3); // 3 entries
		for (k, v) in [
			("kind", "REMOTE_NAVIGATE"),
			("tabId", "t1"),
			("url", "https://example.com/"),
		] {
			body.push(6);
			body.push(k.len() as u8);
			body.extend_from_slice(k.as_bytes());
			body.push(6);
			body.push(v.len() as u8);
			body.extend_from_slice(v.as_bytes());
		}
		let mut nav: Vec<u8> = vec![0x53, 0x57, 1, 0, 0x7f, 0, 0, 0];
		nav.extend_from_slice(&(body.len() as u32).to_le_bytes());
		nav.extend_from_slice(&body);
		let mut nav_json = String::with_capacity(4 + nav.len() * 4);
		nav_json.push_str("[[");
		for (i, &b) in nav.iter().enumerate() {
			if i > 0 {
				nav_json.push(',');
			}
			let mut v = b;
			if v >= 100 {
				nav_json.push((b'0' + v / 100) as char);
				v %= 100;
				nav_json.push((b'0' + v / 10) as char);
				nav_json.push((b'0' + v % 10) as char);
			} else if v >= 10 {
				nav_json.push((b'0' + v / 10) as char);
				nav_json.push((b'0' + v % 10) as char);
			} else {
				nav_json.push((b'0' + v) as char);
			}
		}
		nav_json.push_str("]]");
		let _ = sess.call_global("__rw_on_binary", &nav_json);
		let nav_frames = sess.take_binary_frames();
		assert!(!nav_frames.is_empty(), "expected outbound LOAD_STATE frame, err={:?}", sess.take_error());
		let load_frame = &nav_frames[0];
		assert_eq!(load_frame[4], 0x7f);
		assert!(
			load_frame.len() > 14,
			"LOAD_STATE frame encoded as empty object: len={} bytes={load_frame:?}",
			load_frame.len()
		);
		assert!(
			load_frame.windows(b"LOAD_STATE".len()).any(|w| w == b"LOAD_STATE"),
			"LOAD_STATE missing from frame: bytes={load_frame:?}"
		);
	}

	#[test]
	fn format_ecma_f64_shortest_round_trip() {
		assert_eq!(runtime::format_ecma_f64(1.0 / 3.0), "0.3333333333333333");
		assert_eq!(
			runtime::format_ecma_f64(std::f64::consts::PI),
			"3.141592653589793"
		);
		assert_eq!(runtime::format_ecma_f64(1234.56789012), "1234.56789012");
		assert_eq!(runtime::format_ecma_f64(1e-7), "1e-7");
		assert_eq!(runtime::format_ecma_f64(1e21), "1e+21");
		assert_eq!(runtime::format_ecma_f64(1e20), "100000000000000000000");
		assert_eq!(runtime::format_ecma_f64(0.1 + 0.2), "0.30000000000000004");
		assert_eq!(runtime::format_ecma_f64(-0.0), "0");
		assert_eq!(runtime::format_ecma_f64(f64::NAN), "NaN");
		assert_eq!(runtime::format_ecma_f64(f64::INFINITY), "Infinity");
		assert_eq!(runtime::format_ecma_f64(f64::NEG_INFINITY), "-Infinity");

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				console.log(1 / 3);
				console.log(3.141592653589793);
				console.log(1234.56789012);
				console.log(1e-7);
				console.log(1e21);
				console.log(0.1 + 0.2);
				console.log(String(0.1 + 0.2));
				const f32 = new Float32Array([5.05]);
				console.log(f32[0] + "|" + (f32[0] === 5.05) + "|" + (f32[0] > 5.05));
				"#,
				"ecma_f64.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec![
				"0.3333333333333333",
				"3.141592653589793",
				"1234.56789012",
				"1e-7",
				"1e+21",
				"0.30000000000000004",
				"0.30000000000000004",
				"5.050000190734863|false|true",
			]
		);
	}

	#[test]
	fn promise_core_coro_await_and_unhandled() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const log = [];
				Promise.resolve(10)
					.then(x => x + 5)
					.finally(() => log.push("fin"))
					.then(x => log.push("v=" + x));
				new Promise(() => { throw "exec-boom"; })
					.catch(e => log.push("exec=" + e));
				Promise.all([Promise.resolve(1), Promise.resolve(2)])
					.then(a => log.push("all=" + a[0] + "," + a[1]));
				Promise.race([Promise.resolve("fast"), Promise.resolve("slow")])
					.then(x => log.push("race=" + x));
				Promise.any([Promise.reject("no"), Promise.resolve("yes")])
					.then(x => log.push("any=" + x));
				Promise.allSettled([Promise.resolve(7), Promise.reject("bad")])
					.then(r => log.push("set=" + r[0].status + ":" + r[0].value + "," + r[1].status + ":" + r[1].reason));
				Promise.reject("unhandled-oops");

				let extResolve;
				let extReject;
				globalThis.startWait = async () => {
					const p = new Promise((res, rej) => { extResolve = res; extReject = rej; });
					const v = await p;
					console.log("resumed=" + v);
					return v;
				};
				globalThis.startWaitReject = async () => {
					const p = new Promise((res, rej) => { extResolve = res; extReject = rej; });
					try {
						await p;
						console.log("BAD");
					} catch (e) {
						console.log("caught=" + e);
					}
				};
				globalThis.resolveWait = (v) => { extResolve(v); };
				globalThis.rejectWait = (e) => { extReject(e); };
				globalThis.dumpLog = () => { console.log(log.join("|")); };
				"#,
				"promise_test.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_unhandled_rejection(),
			Some("unhandled-oops".to_owned())
		);
		assert_eq!(sess.take_unhandled_rejection(), None);
		let _ = sess.call_global("dumpLog", "[]");
		assert_eq!(
			sess.take_logs(),
			vec!["exec=exec-boom|fin|all=1,2|race=fast|any=yes|set=fulfilled:7,rejected:bad|v=15"]
		);

		// async_gen lowers `async () => { await p; }` to Promise microtask state machines.
		let _ = sess.call_global("startWait", "[]");
		assert!(sess.take_logs().is_empty(), "async fn must stay suspended until resolve");
		let _ = sess.call_global("resolveWait", "[42]");
		let _ = sess.drain_promises();
		assert_eq!(sess.take_logs(), vec!["resumed=42"]);

		let _ = sess.call_global("startWaitReject", "[]");
		assert!(sess.take_logs().is_empty(), "reject async fn must stay suspended until reject");
		let _ = sess.call_global("rejectWait", "[\"nope\"]");
		let _ = sess.drain_promises();
		assert_eq!(sess.take_logs(), vec!["caught=nope"]);
	}

	#[test]
	fn json_object_decode_catch_capture_and_wave2_ctors() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		sess.host.tz_offset_override_min = Some(300);
		let rc = sess
			.eval(
				r#"
				globalThis.onObj = (id, res) => {
					console.log(
						id + "|" + res.ok + "|" + res.status + "|" + res.url
						+ "|" + res.headers[0][0] + "=" + res.headers[0][1]
						+ "|" + res.body.length
					);
				};
				(() => {
					const WIRE_ONLY_IN_CATCH = 0x12;
					const fn = () => {
						try {
							throw new TypeError("bad-type");
						} catch (e) {
							console.log(e.name + ":" + e.message + ":" + WIRE_ONLY_IN_CATCH);
						}
					};
					fn();
				})();
				const err = new RangeError("oor");
				const s = new Set([1, 2, 2, 3]);
				s.add(4);
				const has2 = s.has(2);
				s.delete(2);
				const re = new RegExp("a+", "g");
				const m1 = re.exec("baa aa");
				const li1 = re.lastIndex;
				const m2 = re.exec("baa aa");
				const d = new Date(0);
				const u8c = new Uint8ClampedArray([0.5, 1.5, 2.5, 3.5, 2.6, NaN, -1, 300]);
				console.log(
					err.name + ":" + err.message
					+ "|set=" + s.size + "," + has2 + "," + s.has(2)
					+ "|re=" + m1[0] + "@" + m1.index + ":" + li1 + "," + m2[0] + "@" + m2.index
					+ "|d=" + d.toISOString() + ":" + d.getTimezoneOffset()
					+ "|u8c=" + u8c[0] + "," + u8c[1] + "," + u8c[2] + "," + u8c[3] + "," + u8c[4] + "," + u8c[5] + "," + u8c[6] + "," + u8c[7]
				);
				"#,
				"wave2_and_regressions.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let _ = sess.call_global(
			"onObj",
			r#"[1,{"ok":true,"status":200,"url":"https://example.com/","headers":[["content-type","text/html"]],"body":[60,104,105,62]}]"#,
		);
		assert_eq!(
			sess.take_logs(),
			vec![
				"TypeError:bad-type:18",
				"RangeError:oor|set=3,true,false|re=aa@1:3,aa@4|d=1970-01-01T00:00:00.000Z:300|u8c=0,2,2,4,3,0,0,255",
				"1|true|200|https://example.com/|content-type=text/html|4",
			]
		);
	}

	#[test]
	fn wave3_parity_batch_and_call_n() {
		use std::sync::Mutex;
		static CALL_N_CAPTURE: Mutex<Option<(String, String)>> = Mutex::new(None);
		extern "C" fn capture_call_n(
			_ud: *mut std::ffi::c_void,
			name_ptr: *const u8,
			name_len: usize,
			args_ptr: *const u8,
			args_len: usize,
			_out_json: *mut *mut u8,
			_out_len: *mut usize,
		) -> i32 {
			let name = unsafe {
				std::str::from_utf8(std::slice::from_raw_parts(name_ptr, name_len))
					.unwrap_or("")
					.to_owned()
			};
			let args = unsafe {
				std::str::from_utf8(std::slice::from_raw_parts(args_ptr, args_len))
					.unwrap_or("")
					.to_owned()
			};
			*CALL_N_CAPTURE.lock().unwrap() = Some((name, args));
			0
		}

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		sess.set_call_handler(Some(capture_call_n));
		let rc = sess
			.eval(
				r#"
				// 1. Prototype chain + polyfill + instanceof
				Object.prototype.tag = "ok";
				Array.prototype.doubleLen = function() { return this.length * 2; };
				const plainTag = ({}).tag;
				const ioArr = [] instanceof Array;
				const ioU8 = new Uint8Array(1) instanceof Uint8Array;
				const ioObj = ({}) instanceof Object;
				const polyRes = [1, 2, 3].doubleLen();
				console.log("proto=" + plainTag + "," + ioArr + "," + ioU8 + "," + ioObj + "," + polyRes);

				// 2. Float32Array exact IEEE 754 + raw bits 0x3f8ccccd
				const f32 = new Float32Array([1.1, 5.05, 0.1, -1.1, 1e40, NaN]);
				const bits0 = new Uint32Array(f32.buffer)[0].toString(16);
				console.log("f32=" + f32[0] + "," + f32[1] + "," + f32[2] + "," + f32[3] + "," + f32[4] + "," + f32[5] + ",0x" + bits0);

				// 3. JSON.stringify space + JSON.parse
				const jsSp = JSON.stringify({ a: 1 }, null, 20);
				const jp = JSON.parse('{"x":42}');
				console.log("json=" + jsSp.length + "," + jp.x);

				// 4. __to_f64 string coercion
				console.log(
					"num=" + Number("42") + "," + (+"42") + "," + ("10" - "2") + ","
					+ Number("") + "," + Number(" 42 ") + "," + Number("0x10") + ","
					+ Number("0o10") + "," + Number("0b10") + "," + Number("1e3") + ","
					+ Number("inf") + "," + Number("Infinity")
				);

				// 5. Loose equality == / !=
				console.log("eq=" + (null == undefined) + "," + (null == 0) + "," + ("42" == 42) + "," + (true == 1) + "," + (false != 1));

				// 6. try/finally on return / break / continue
				let finMark = 0;
				function testFinRet() {
					try { return 1; } finally { finMark += 1; }
				}
				const rFin = testFinRet();
				for (let i = 0; i < 3; i++) {
					try {
						if (i === 0) continue;
						if (i === 2) break;
					} finally {
						finMark += 10;
					}
				}
				console.log("fin=" + rFin + "," + finMark);

				// 7. Optional chaining (short-circuit + nested)
				const oc1 = null?.a.b.c;
				const oc2 = ({ a: { b: 7 } })?.a.b;
				const fnNull = null;
				const oc3 = fnNull?.();
				console.log("opt=" + oc1 + "," + oc2 + "," + oc3);

				// 8. delete
				const delObj = { a: 1, b: 2 };
				const delOk = delete delObj.a;
				console.log("del=" + delOk + "," + ("a" in delObj) + "," + delObj.b);

				// 9. throw new TypeError -> fn_new_error with instanceof + stack
				let errInfo = "";
				try {
					throw new TypeError("boom");
				} catch (e) {
					errInfo = (e instanceof TypeError) + "," + (e instanceof Error) + "," + e.name + ":" + e.message + "," + e.stack.includes("TypeError");
				}
				console.log("err=" + errInfo);

				// 10. super.method()
				class Animal {
					speak() { return "Rex"; }
				}
				class Dog extends Animal {
					speak() { return super.speak() + "! woof"; }
				}
				console.log("super=" + new Dog().speak());

				// 11. Math traps
				console.log(
					"math=" + Math.max() + "," + Math.min() + "," + Math.abs(-5) + ","
					+ Object.is(Math.sign(-0), -0) + "," + Math.trunc(1.9) + ","
					+ Math.floor(-4.1) + "," + Math.pow(NaN, 0) + "," + Math.pow(1, Infinity) + ","
					+ Math.log(0) + "," + Math.clz32(0) + "," + Math.imul(3, 4) + ","
					+ Math.imul(-5, 12) + "," + Math.hypot(1e200, 1e200) + "," + Math.fround(1.1)
				);

				// 12. Object.* & Function.prototype.call/apply
				const dObj = {};
				Object.defineProperty(dObj, "v", { value: 9 });
				Object.defineProperty(dObj, "g", { get: function() { return this.v + 1; } });
				const hasOwnOk = Object.prototype.hasOwnProperty.call({ k: 1 }, "k");
				const hasOwnNo = Object.prototype.hasOwnProperty.call({ k: 1 }, "tag");
				console.log(
					"obj=" + Object.is(NaN, NaN) + "," + Object.is(+0, -0) + ","
					+ Object.getOwnPropertyNames([1, 2]).join(",") + ","
					+ dObj.v + "," + dObj.g + "," + hasOwnOk + "," + hasOwnNo + ","
					+ Object.values({ a: 3, b: 4 }).join(",")
				);

				// 13. Array / String / Number / global / Date.UTC Wave 2
				const mapped = [1, 2, 3].map(function(x) { return x * 2; }).join(",");
				const red = [1, 2, 3, 4].reduce(function(a, b) { return a + b; }, 0);
				const flat = [1, [2, [3]]].flat(2).join(",");
				const cw = [1, 2, 3, 4].copyWithin(0, 2).join(",");
				console.log(
					"w2=" + mapped + "|" + red + "|" + flat + "|" + cw + "|"
					+ [10, 20, 30].at(-1) + "|" + [1, 2].indexOf(9) + "|" + [1, 2].includes(2) + "|"
					+ "hello".at(-1) + "|" + (5).toFixed(2) + "|" + (255).toString(16) + "|"
					+ (123.456).toPrecision(4) + "|" + isNaN("x") + "|" + isFinite("10") + "|"
					+ Date.UTC(99, 0, 1)
				);

				// 14. 4-arg host call (__rw_storage_set)
				__rw_storage_set("https://example.com", "k1", "v1", true);
				"#,
				"wave3.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let logs = sess.take_logs();
		assert_eq!(
			logs,
			vec![
				"proto=ok,true,true,true,6",
				"f32=1.100000023841858,5.050000190734863,0.10000000149011612,-1.100000023841858,Infinity,NaN,0x3f8ccccd",
				"json=20,42",
				"num=42,42,8,0,42,16,8,2,1000,NaN,Infinity",
				"eq=true,false,true,true,true",
				"fin=1,31",
				"opt=undefined,7,undefined",
				"del=true,false,2",
				"err=true,true,TypeError:boom,true",
				"super=Rex! woof",
				"math=-Infinity,Infinity,5,true,1,-5,1,NaN,-Infinity,32,12,-60,1.414213562373095e+200,1.100000023841858",
				"obj=true,false,0,1,length,9,10,true,false,3,4",
				"w2=2,4,6|10|1,2,3|3,4,3,4|30|-1|true|o|5.00|ff|123.5|true|true|915148800000",
			]
		);
		let captured = CALL_N_CAPTURE.lock().unwrap().take().expect("call_n captured");
		assert_eq!(captured.0, "__rw_storage_set");
		assert_eq!(captured.1, r#"["https://example.com","k1","v1",true]"#);
		// Check __promise_get_state / __promise_get_value exports
		let _ = sess.eval("globalThis.__p = Promise.resolve(42);", "p_export.js").unwrap();
		let p_raw = sess.host.globals.get("__p").copied().unwrap_or(runtime::VAL_UNDEF);
		assert_eq!(sess.promise_get_state(p_raw), 1);
		let v_raw = sess.promise_get_value(p_raw);
		assert_eq!(f64::from_bits(v_raw as u64), 42.0);
	}

	#[test]
	fn virtual_dom_objects_bypass_native_dom_fast_paths_and_bind_and_chain() {
		use std::sync::Mutex;
		#[derive(Default)]
		struct NativeVdomSpy {
			create_calls: usize,
			set_attr_calls: usize,
			get_attr_calls: usize,
			last_attr: String,
		}
		static SPY: Mutex<Option<NativeVdomSpy>> = Mutex::new(None);
		*SPY.lock().unwrap() = Some(NativeVdomSpy::default());

		unsafe extern "C" fn spy_create_el(_ud: *mut std::ffi::c_void, _ptr: *const u8, _len: usize) -> i32 {
			if let Some(s) = SPY.lock().unwrap().as_mut() {
				s.create_calls += 1;
			}
			77
		}
		unsafe extern "C" fn spy_set_attr(
			_ud: *mut std::ffi::c_void,
			node_id: i32,
			_k_ptr: *const u8,
			_k_len: usize,
			v_ptr: *const u8,
			v_len: usize,
		) {
			if let Some(s) = SPY.lock().unwrap().as_mut() {
				s.set_attr_calls += 1;
				if node_id == 77 {
					let v = unsafe { std::slice::from_raw_parts(v_ptr, v_len) };
					s.last_attr = std::str::from_utf8(v)
						.map(str::to_owned)
						.unwrap_or_else(|_| String::from_utf8_lossy(v).into_owned());
				}
			}
		}
		unsafe extern "C" fn spy_get_attr(
			_ud: *mut std::ffi::c_void,
			node_id: i32,
			_k_ptr: *const u8,
			_k_len: usize,
			out_ptr: *mut u8,
			max_len: usize,
		) -> i32 {
			let mut guard = SPY.lock().unwrap();
			let Some(s) = guard.as_mut() else { return -1; };
			s.get_attr_calls += 1;
			if node_id != 77 {
				return -1;
			}
			let bytes = s.last_attr.as_bytes();
			if max_len > 0 && !out_ptr.is_null() {
				let n = bytes.len().min(max_len);
				unsafe {
					std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, n);
				}
			}
			bytes.len() as i32
		}

		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let mut bindings = runtime::Js2wasmHostBindings::default();
		bindings.vdom_create_el = Some(spy_create_el);
		bindings.vdom_set_attr = Some(spy_set_attr);
		bindings.vdom_get_attr = Some(spy_get_attr);
		sess.set_bindings(bindings);
		let rc = sess
			.eval(
				r#"
				class VNode {
					constructor(tag) {
						this.tag = tag;
						this.attrs = {};
						this.children = [];
						this.listeners = [];
					}
					appendChild(child) {
						this.children.push(child);
						return child;
					}
					setAttribute(k, v) {
						this.attrs[k] = v;
					}
					getAttribute(k) {
						return this.attrs[k] !== undefined ? this.attrs[k] : null;
					}
					addEventListener(type, fn, opts) {
						this.listeners.push(type + ":" + (opts && opts.once ? "once" : "norm"));
						fn({ type: type });
					}
				}
				class VDoc {
					constructor() {
						this.byId = {};
					}
					createElement(tag, opts) {
						const el = new VNode(tag + (opts && opts.is ? ":" + opts.is : ""));
						return el;
					}
					getElementById(id) {
						return this.byId[id] || null;
					}
				}
				const vdoc = new VDoc();
				const root = vdoc.createElement("div", { is: "x-box" });
				const child = vdoc.createElement("h1");
				child.setAttribute("id", "hero");
				root.appendChild(child);
				vdoc.byId["hero"] = child;
				let fired = "";
				child.addEventListener("click", (ev) => { fired = ev.type; }, { once: true });
				const found = vdoc.getElementById("hero");
				const box = { tag: "B", get() { return this.tag; } };
				const boundGet = box.get.bind(box);
				console.log(
					"vdom=" + root.tag + "|" + root.children.length + "|"
					+ (found === child) + "|" + found.getAttribute("id") + "|"
					+ found.listeners[0] + "|" + fired + "|" + boundGet()
				);

				// Optional chaining on global container callback
				let cbRes = "none";
				globalThis.__optCb = (v) => { cbRes = "ok:" + v; };
				globalThis.__optCb?.(7);
				globalThis.__missingCb?.(9);
				console.log("gchain=" + cbRes);

				// Native TAG_HI_DOM document fast-path still works
				const realEl = document.createElement("span");
				realEl.setAttribute("data-k", "native");
				document.body;
				const realGot = realEl.getAttribute("data-k");
				console.log("native=" + realGot);
				"#,
				"vdom_bypass.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let logs = sess.take_logs();
		assert_eq!(
			logs,
			vec![
				"vdom=div:x-box|1|true|hero|click:once|click|B",
				"gchain=ok:7",
				"native=native",
			]
		);
		let spy = SPY.lock().unwrap().take().unwrap();
		assert_eq!(spy.create_calls, 1, "only native document.createElement hits IMP_VDOM_CREATE_EL");
		assert_eq!(spy.set_attr_calls, 1, "only native el.setAttribute hits IMP_VDOM_SET_ATTR");
		assert_eq!(spy.get_attr_calls, 2, "only native el.getAttribute hits IMP_VDOM_GET_ATTR (len + copy)");
	}

	#[test]
	fn class_instance_fields_are_per_instance_in_spec_order() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const order = [];
				class Base {
					items = (order.push("base-field"), []);
					constructor(tag) {
						order.push("base-ctor");
						this.tag = tag;
					}
				}
				class Mid extends Base {
					map = (order.push("mid-field"), new Map());
					getTag = () => this.tag;
					constructor(tag) {
						super(tag);
						order.push("mid-ctor");
					}
				}
				class Leaf extends Mid {
					extra = (order.push("leaf-field"), []);
				}
				const a = new Leaf("A");
				const b = new Leaf("B");
				a.items.push(1);
				a.extra.push(2);
				a.map.set("k", 3);
				console.log(
					"inst=" + (a.items !== b.items) + "|" + b.items.length
					+ "|" + (a.extra !== b.extra) + "|" + b.extra.length
					+ "|" + (a.map !== b.map) + "|" + b.map.size
					+ "|" + a.getTag() + "|" + b.getTag()
					+ "|" + order.slice(0, 5).join(",")
				);
				"#,
				"class_fields.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["inst=true|0|true|0|true|0|A|B|base-field,base-ctor,mid-field,mid-ctor,leaf-field"]
		);
	}

	#[test]
	fn arrow_functions_capture_lexical_this() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				class Box {
					constructor(name) { this.name = name; }
					tag = () => this.name;
					makeCb() { return (x) => this.handle(x); }
					makeNested() { return () => () => this.name; }
					makeOpt() { return () => this?.name; }
					makeAsync() { return async (x) => { const v = await x; return this.name + ":" + v; }; }
					handle(x) { return this.name + ":" + x; }
				}
				const b = new Box("Box");
				const holder = {
					name: "Holder",
					tag: b.tag,
					cb: b.makeCb(),
					nested: b.makeNested()(),
					opt: b.makeOpt(),
					asyncFn: b.makeAsync(),
				};
				let asyncOut = "";
				holder.asyncFn(7).then((v) => { asyncOut = v; });
				console.log(
					"arrow=" + holder.tag() + "|" + holder.cb(42) + "|" + holder.nested() + "|" + holder.opt()
				);
				globalThis.__getAsync = () => asyncOut;
				"#,
				"arrow_this.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let _ = sess.drain_promises();
		let r = sess.eval("console.log('async=' + globalThis.__getAsync());", "arrow_this2.js").unwrap();
		assert_eq!(r, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["arrow=Box|Box:42|Box|Box", "async=Box:7"]);
	}

	#[test]
	fn custom_push_subarray_and_dataview_methods_bypass_fast_paths() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				class Ring {
					items = [];
					push(x) {
						this.items.push(x);
						return true;
					}
					subarray(a, b) { return "sub:" + a + ":" + b; }
					getUint8(o) { return 100 + o; }
					setUint8(o, v) { this.last = o + ":" + v; return "set"; }
				}
				const r = new Ring();
				const ok = r.push("cmd");
				const s = r.subarray(1, 3);
				const g = r.getUint8(5);
				const st = r.setUint8(2, 9);
				const arr = [1];
				const arrLen = arr.push(2, 3);
				const u8 = new Uint8Array([10, 20, 30]);
				const dv = new DataView(u8.buffer);
				dv.setUint8(1, 42);
				console.log(
					ok + "|" + r.items.length + "|" + s + "|" + g + "|" + st + "|" + r.last
					+ "|" + arrLen + "|" + u8.subarray(1, 3)[0] + "|" + dv.getUint8(1)
				);
				"#,
				"custom_fastpaths.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|1|sub:1:3|105|set|2:9|3|42|42"]);
	}

	#[test]
	fn lexical_super_with_set_prototype_of_and_array_length_mutation() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				class Base {
					attrs = new Map();
					setAttribute(k, v) { this.attrs.set(k, v); }
					getAttribute(k) { return this.attrs.get(k); }
					who() { return "Base"; }
					static swho() { return "SBase"; }
				}
				class Mid extends Base {
					who() { return super.who() + ">Mid"; }
					static swho() { return super.swho() + ">SMid"; }
				}
				class CanvasLike extends Mid {
					setAttribute(k, v) {
						super.setAttribute(k, v + "!");
					}
					who() { return super.who() + ">Canvas"; }
					whoArrow() { return () => super.who(); }
				}
				const raw = new Base();
				Object.setPrototypeOf(raw, CanvasLike.prototype);
				raw.setAttribute("id", "c");
				const stack = [1, 2, 3, 4];
				stack.length = 2;
				const truncLen = stack.length;
				const popped = stack[2];
				stack.length = 4;
				const grownLen = stack.length;
				const grownSlot = stack[3];
				console.log(
					raw.getAttribute("id") + "|" + raw.who() + "|" + raw.whoArrow()()
					+ "|" + CanvasLike.swho() + "|" + truncLen + "|" + popped
					+ "|" + grownLen + "|" + grownSlot
				);
				"#,
				"lexical_super_and_arr_len.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["c!|Base>Mid>Canvas|Base>Mid|SBase>SMid|2|undefined|4|undefined"]
		);
	}

	#[test]
	fn class_setters_define_property_and_array_from_array_like_work() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let code = r#"
			class Box {
				constructor() { this._w = 10; this._h = 20; this._ro = 7; }
				get width() { return this._w; }
				set width(v) { this._w = v * 2; }
				set height(v) { this._h = v + 5; }
				get height() { return this._h; }
				get ro() { return this._ro; }
			}
			class SubBox extends Box {}
			const b = new SubBox();
			b.width = 50;
			b.height = 100;
			b.ro = 999;
			const o = { _x: 1 };
			Object.defineProperty(o, "x", {
				get() { return this._x; },
				set(v) { this._x = v + 10; }
			});
			o.x = 5;
			const d = Object.getOwnPropertyDescriptor(o, "x");
			const a1 = Array.from({ length: 5 }, (_, i) => String.fromCharCode(65 + i));
			const a2 = Array.from({ length: 3 }).map((_, i) => i * 2);
			// defineLazyProperty self-replacing getter/setter must not recurse.
			const lazyG = {};
			Object.defineProperty(lazyG, "p", {
				configurable: true,
				get() { Object.defineProperty(lazyG, "p", { value: 42 }); return 42; },
				set(v) { Object.defineProperty(lazyG, "p", { value: v }); }
			});
			const lazyS = {};
			Object.defineProperty(lazyS, "p", {
				configurable: true,
				get() { Object.defineProperty(lazyS, "p", { value: 1 }); return 1; },
				set(v) { Object.defineProperty(lazyS, "p", { value: v }); }
			});
			lazyS.p = 77;
			// super.width = v must call Base setter with this = Child (no recursion).
			class SuperBase {
				constructor() { this._w = 0; }
				get width() { return this._w; }
				set width(v) { this._w = v; }
			}
			class SuperChild extends SuperBase {
				get width() { return super.width; }
				set width(v) { super.width = v * 3; }
			}
			const sc = new SuperChild();
			sc.width = 200;
			// Own data property on Mid.prototype shadows Grand's setter (defineProperty
			// bypasses Grand's setter, so leaf.tag = "leaf" writes an own property).
			let grandHits = 0;
			class Grand { set tag(v) { grandHits++; } }
			class Mid extends Grand {}
			Object.defineProperty(Mid.prototype, "tag", { value: "mid" });
			const leaf = new Mid();
			leaf.tag = "leaf";
			console.log([
				b.width,
				b.height,
				b.ro,
				o.x,
				typeof d.get,
				typeof d.set,
				a1.join(","),
				a2.join(","),
				lazyG.p,
				lazyS.p,
				sc.width,
				leaf.tag,
				grandHits
			].join(" || "));
		"#;
		let rc = sess.eval(code, "test-setters.js").expect("eval");
		assert_eq!(rc, 0, "err={}", String::from_utf8_lossy(&sess.last_error_utf8));
		let logs = sess.take_logs();
		assert!(
			logs.iter().any(|l| l == "100 || 105 || 7 || 15 || function || function || A,B,C,D,E || 0,2,4 || 42 || 77 || 600 || leaf || 0"),
			"unexpected logs: {logs:?}"
		);
	}

	#[test]
	fn rest_params_spread_calls_and_new_function_work() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let code = r#"
			function collect(...args) { return args; }
			function headTail(a, ...rest) { return a + ":" + rest.join(","); }
			const arrowRest = (x, ...xs) => x + "|" + xs.join("-");
			class Box {
				wrap(orig) {
					const self = this;
					return function(...args) {
						return orig.apply(self, args);
					};
				}
				grab(tag) { return this.prefix + ":" + tag; }
			}
			const b = new Box();
			b.prefix = "DOC";
			const wrapped = b.wrap(b.grab);
			function sum3(a, b, c) { return a + b + c; }
			const spreadArgs = [10, 20, 30];
			const dynAdd = new Function("a", "b", "return a + b;");
			const dynThis = new Function("a", "return this.prefix + '=' + a;");
			const dynFn = Function("x", "return x * 3;");
			const F = Function;
			const dynIndirect = new F("x", "return x + 1;");
			const dynBad = new Function("return (;");
			console.log([
				collect(1, 2, 3).join(","),
				headTail("h", 4, 5),
				arrowRest("k", "m", "n"),
				wrapped.call(b, "script"),
				sum3(...spreadArgs),
				dynAdd(20, 22),
				dynThis.call(b, "ok"),
				dynFn(7),
				dynIndirect(41),
				typeof dynBad
			].join(" || "));
		"#;
		let rc = sess.eval(code, "test-rest-fn.js").expect("eval");
		assert_eq!(rc, 0, "err={}", String::from_utf8_lossy(&sess.last_error_utf8));
		let logs = sess.take_logs();
		assert!(
			logs.iter().any(|l| l == "1,2,3 || h:4,5 || k|m-n || DOC:script || 60 || 42 || DOC=ok || 21 || 42 || undefined"),
			"unexpected logs: {logs:?}"
		);
	}

	#[test]
	fn proxy_reflect_and_weak_collections_work() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				class Doc {
					constructor() { this.title = "T"; this.events = []; }
					emit(ev) { this.events.push(ev); return this.events.length; }
				}
				const doc = new Doc();
				const cache = new WeakMap();
				const seen = new WeakSet();
				const p = new Proxy(doc, {
					get(t, prop) {
						if (prop === "magic") return 99;
						const v = Reflect.get(t, prop, t);
						if (typeof v === "function") {
							let b = cache.get(v);
							if (!b) { b = v.bind(t); cache.set(v, b); }
							return b;
						}
						return v;
					},
					set(t, prop, val) {
						return Reflect.set(t, prop, prop === "title" ? val + "!" : val, t);
					},
				});
				seen.add(doc);
				p.title = "Hi";
				const n1 = p.emit("setAttr");
				const n2 = p.emit("setText");
				console.log(
					p.magic + "|" + p.title + "|" + (p instanceof Doc)
					+ "|" + n1 + "," + n2 + "|" + doc.events.join(",")
					+ "|" + seen.has(doc) + "|" + (typeof WeakMap) + "|" + Reflect.has(doc, "title")
				);
				"#,
				"proxy_reflect.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["99|Hi!|true|1,2|setAttr,setText|true|function|true"]
		);
	}

	#[test]
	fn for_loop_per_iteration_lexical_env_works() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. for-of capturing let t and let n (mirrors ensureCanvasProtoHooksInstalled)
				const proto = { a() { return "A"; }, b() { return "B"; }, skip() { return "S"; }, c() { return "C"; } };
				const methods = ["a", "b", "skip", "c"];
				const calls = [];
				for (let t of methods) {
					let n = proto[t];
					if (t === "skip") continue;
					proto[t] = function(...args) {
						calls.push(t);
						return n.apply(this, args);
					};
				}
				const r1 = [proto.a(), proto.b(), proto.skip(), proto.c()].join(",");

				// 2. for (let i = 0; i < 4; i++) with continue, outer mutation, and shadowing
				let n = 100;
				let count = 0;
				const fns = [];
				for (let i = 0; i < 4; i++) {
					if (i === 2) continue;
					let n = i * 10;
					fns.push(() => { count++; return i + ":" + n; });
				}
				const r2 = fns.map((f) => f()).join(",");

				// 3. for-in capturing key and value
				const obj = { x: 1, y: 2 };
				const getters = [];
				for (const k in obj) {
					const v = obj[k];
					getters.push(() => k + "=" + v);
				}
				const r3 = getters.map((g) => g()).join(",");

				// 4. Nested for loops
				const pairs = [];
				for (let i = 0; i < 2; i++) {
					for (let j = 0; j < 2; j++) {
						pairs.push(() => i + "." + j);
					}
				}
				const r4 = pairs.map((p) => p()).join(",");

				console.log([r1, calls.join(","), r2, count, n, r3, r4].join(" || "));
				"#,
				"for_loop_lex.js",
			)
			.expect("eval ok");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["A,B,S,C || a,b,c || 0:0,1:10,3:30 || 3 || 100 || x=1,y=2 || 0.0,0.1,1.0,1.1"]
		);
	}

	#[test]
	fn global_this_alias_syncs_with_globals() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc1 = sess
			.eval(
				r#"
				(function(g) {
					g.MyPoly = function(v) { return v + 1; };
					g.MyVal = 10;
					g.MyVal = 20;
				})(globalThis);
				"#,
				"g_alias_1.js",
			)
			.expect("eval 1");
		assert_eq!(rc1, 0, "err={:?}", sess.take_error());
		let rc2 = sess
			.eval(
				r#"
				const alias = globalThis;
				const a = typeof globalThis.MyPoly;
				const b = typeof MyPoly;
				const c = alias.MyPoly(41);
				globalThis.MyVal = 99;
				const d = alias.MyVal;
				console.log([a, b, c, d].join("|"));
				"#,
				"g_alias_2.js",
			)
			.expect("eval 2");
		assert_eq!(rc2, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["function|function|42|99"]);
	}

	#[test]
	fn string_indexing_and_array_from_typed_array_work() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const s = "Ab/9";
				const a = new Uint8Array(310);
				for (let i = 0; i < 310; i++) a[i] = i & 0xff;
				const sub = a.subarray(0, 310);
				const arr = Array.from(sub);
				console.log([
					s[0], s[2], s[3], String(s[-1]), String(s[99]),
					arr.length, arr[0], arr[255], arr[256], arr[309]
				].join("|"));
				"#,
				"str_idx_ta_from.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["A|/|9|undefined|undefined|310|0|255|0|53"]
		);
	}

	#[test]
	fn indirect_new_typed_array_and_array_buffer_work() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const F = Float32Array;
				const U = Uint8Array;
				const A = ArrayBuffer;
				const f = new F([-0.8, 0.8]);
				const u = new U(f.buffer, f.byteOffset, f.byteLength);
				const ab = new A(16);
				const okJson = (() => { try { JSON.parse(""); return "no"; } catch (e) { return e.name; } })();
				console.log([
					ArrayBuffer.isView(f),
					f.length,
					f.byteLength,
					u.length,
					u[0], u[1], u[2], u[3],
					ab.byteLength,
					okJson
				].join("|"));
				"#,
				"indirect_new_ta.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|2|8|8|205|204|76|191|16|SyntaxError"]
		);
	}

	#[test]
	fn large_string_char_code_at_and_index_are_linear() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				let s = "abcd";
				for (let k = 0; k < 16; k++) s = s + s; // 262,144 ASCII chars
				let sum = 0;
				for (let i = 0; i < s.length; i++) sum += s.charCodeAt(i);
				let hit = 0;
				for (let i = 0; i < s.length; i += 4) if (s[i] === "a" && s[i + 3] === "d") hit++;
				const u = "aé中x";
				console.log([
					sum, hit,
					u.charCodeAt(0), u.charCodeAt(1), u.charCodeAt(2), u.charCodeAt(3),
					u[1], u[2], u[0]
				].join("|"));
				"#,
				"large_str_scan.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["25821184|65536|97|233|20013|120|é|中|a"]
		);
	}

	#[test]
	fn object_literal_getter_and_setter_work() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				let backing = "https://example.com/";
				const k = "dyn";
				const obj = {
					prefix: "p:",
					get url() { return backing; },
					set url(v) { backing = String(v); },
					get full() { return this.prefix + backing; },
					get [k]() { return 42; }
				};
				const first = obj.url;
				obj.url = "https://react.dev/";
				console.log([typeof first, first, obj.url, obj.full, obj.dyn].join("|"));
				"#,
				"obj_accessor.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["string|https://example.com/|https://react.dev/|p:https://react.dev/|42"]
		);
	}

	#[test]
	fn small_alloc_and_from_char_code_do_not_exhaust_memory() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function dec(u8) {
					let out = "";
					let i = 0;
					while (i < u8.length) {
						const b0 = u8[i++];
						if (b0 < 0x80) out += String.fromCharCode(b0);
						else if (b0 >= 0xc2 && b0 <= 0xdf) {
							const b1 = u8[i++];
							out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
						} else if (b0 >= 0xe0 && b0 <= 0xef) {
							const b1 = u8[i++];
							const b2 = u8[i++];
							out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
						} else {
							out += "\ufffd";
						}
					}
					return out;
				}
				const u8 = new Uint8Array(252633);
				for (let i = 0; i < u8.length; i++) u8[i] = 65 + (i % 26);
				u8[60796] = 226; u8[60797] = 128; u8[60798] = 156;
				const lens = [];
				for (let k = 0; k < 8; k++) lens.push(dec(u8).length);
				const hi = String.fromCharCode(0xff);
				console.log(lens.join(",") + "|" + hi.length + "|" + hi.charCodeAt(0));
				"#,
				"small_alloc_td.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_error().is_none(), true);
		assert_eq!(
			sess.take_logs(),
			vec!["252631,252631,252631,252631,252631,252631,252631,252631|1|255"]
		);
	}

	#[test]
	fn str_replace_fast_and_zero_len_regex() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let t0 = std::time::Instant::now();
		let rc = sess
			.eval(
				r#"
				const big = "ab1cd".repeat(10000);
				const r1 = big.replace(/1/g, "X");
				const r2 = "bbb".replace(/a*/g, "-");
				const r3 = "a1b2".replace(/(?:^|a)/g, "!");
				const r4 = "a-b-c".replace(/-/g, "[$&]");
				console.log([r1.length, r1.slice(0, 5), r2, r3, r4].join("|"));
				"#,
				"str_replace_fast.js",
			)
			.expect("eval");
		let dt_ms = t0.elapsed().as_millis();
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["50000|abXcd|-b-b-b-|!a1b2|a[-]b[-]c"]);
		assert!(dt_ms < 2000, "str.replace took {dt_ms}ms (expected < 2000ms including compile)");
	}

	#[test]
	fn trapped_session_does_not_emit_fake_zero_unhandled_rejection() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let _ = sess.eval("console.log(1);", "trap_seed.js");
		sess.vmctx.trapped.store(1, std::sync::atomic::Ordering::Release);
		assert_eq!(sess.drain_promises(), 0);
		assert_eq!(sess.take_unhandled_rejection(), None);
	}

	#[test]
	fn string_utf16_offsets_align_length_index_of_slice_and_char_code_at() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const html = '<a>⌘</a>“<span>hi</span>”<div>ok</div>';
				const d1 = html.indexOf("<span");
				const tag = html.slice(d1 + 1, d1 + 5);
				const close = html.lastIndexOf("</div");
				const endTag = html.slice(close + 2, close + 5);
				const cmdIdx = html.indexOf("⌘");
				const u = "aé中x";
				const last = html.slice(-6);
				const codes = [];
				for (let i = 0; i < u.length; i++) codes.push(u.charCodeAt(i));
				console.log([
					u.length,
					codes.join(","),
					u.indexOf("中"),
					u.slice(1, 3),
					html.charCodeAt(d1 + 1),
					tag,
					endTag,
					cmdIdx,
					html.charCodeAt(cmdIdx),
					last
				].join("|"));
				"#,
				"utf16_offsets.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["4|97,233,20013,120|2|é中|115|span|div|3|8984|</div>"]
		);
	}

	#[test]
	fn default_and_destructured_params_work() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				let outer = 10;
				function fd(a = 1, b = a + outer) { return a + ":" + b; }
				const fe = function(a = 2, b = a * 3) { return a + ":" + b; };
				const af = (offset = 1) => offset;
				const obj = { m(a = 4) { return a; } };
				class C {
					constructor(a = 5) { this.a = a; }
					m(b = 6) { return this.a + ":" + b; }
				}
				const dp = ({ p = 9 } = {}, q = 3) => p + ":" + q;
				const da = ([x = 7, y = 8] = [], ...rest) => x + ":" + y + ":" + rest.join(",");
				const da2 = ([x = 7] = [42]) => x;
				const c = new C();
				console.log([
					fd(),
					fd(5),
					fd(undefined, 20),
					fe(),
					af(),
					af(2),
					obj.m(),
					c.m(),
					dp(),
					dp({}),
					dp({ p: 1 }, 4),
					da(),
					da([11], "z", "w"),
					da2()
				].join("|"));
				"#,
				"default_params.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["1:11|5:15|1:20|2:6|1|2|4|5:6|9:3|9:3|1:4|7:8:|11:8:z,w|42"]
		);
	}

	#[test]
	fn function_prototype_lazy_materialization_and_instanceof_work() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function Foo(x) { this.x = x; }
				Foo.prototype.read = function() { return this.x; };
				function Bar(y) { this.y = y; }
				const ns = { Bar };
				const a = new Foo(7);
				const b = new ns.Bar(9);
				console.log([
					a instanceof Foo,
					a.read(),
					a.constructor === Foo,
					b instanceof ns.Bar,
					b instanceof Bar,
					b.constructor === Bar,
					b instanceof Foo
				].join("|"));
				"#,
				"fn_proto_io.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|7|true|true|true|true|false"]);
	}

	#[test]
	fn map_set_hash_large_and_edge_keys() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let t0 = std::time::Instant::now();
		let rc = sess
			.eval(
				r#"
				const arr = [];
				for (let i = 0; i < 50000; i++) arr.push("k" + i);
				const s = new Set(arr);
				const setOk = s.size === 50000 && s.has("k0") && s.has("k25000") && s.has("k49999") && !s.has("missing");

				const m = new Map();
				for (let i = 0; i < 5000; i++) m.set("m" + i, i);
				m.set("m100", 99999);
				let mapOk = m.size === 5000 && m.get("m0") === 0 && m.get("m100") === 99999 && m.get("m4999") === 4999 && !m.has("nope");
				const delOk = m.delete("m100") === true && m.delete("m100") === false && !m.has("m100") && m.size === 4999;
				m.set("m100", 12345);
				const reOk = m.get("m100") === 12345 && m.size === 5000;

				const o1 = {};
				const o2 = {};
				const em = new Map();
				em.set(-0, "zero");
				em.set(NaN, "nan");
				em.set(o1, "o1");
				em.set(o2, "o2");
				const keysOk = em.get(0) === "zero" && em.get(NaN) === "nan" && em.get(o1) === "o1" && em.get(o2) === "o2" && em.size === 4;
				const order = Array.from(em.values()).join(",");
				em.clear();
				const clearOk = em.size === 0 && !em.has(0) && !em.has(NaN);
				console.log([setOk, mapOk, delOk, reOk, keysOk, order, clearOk].join("|"));
				"#,
				"map_set_hash.js",
			)
			.expect("eval");
		let elapsed = t0.elapsed();
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|true|true|true|zero,nan,o1,o2|true"]
		);
		assert!(elapsed.as_millis() < 2000, "map/set hash test too slow: {elapsed:?}");
	}

	#[test]
	fn bootstrap_symbol_iterator_terminates_discord_hotkey_loop() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let boot_path = concat!(
			env!("CARGO_MANIFEST_DIR"),
			"/../../native/stomp-remote-worker/rw_bootstrap.js"
		);
		let boot_src = std::fs::read_to_string(boot_path).expect("read rw_bootstrap.js");
		let rc_boot = sess.eval(&boot_src, "rw_bootstrap.js").expect("eval bootstrap");
		assert_eq!(rc_boot, 0, "bootstrap err={:?}", sess.take_error());
		let rc = sess
			.eval(
				r#"
				var a = "mod+shift+a".split("+");
				var out = [];
				var l = true;
				var f = false;
				var h = void 0;
				try {
					for (var d, g = a[Symbol.iterator](); !(l = (d = g.next()).done); l = true) {
						out.push(d.value);
						if (out.length > 20) throw new Error("array iterator did not terminate");
					}
				} catch (t) { f = true; h = t; } finally {
					try { if (!l && g.return) g.return(); } finally { if (f) throw h; }
				}
				var chars = [];
				var sg = "hi".split("").join("")[Symbol.iterator]();
				for (var sd; !(sd = sg.next()).done;) chars.push(sd.value);
				var mv = [];
				var m = new Map([["x", 1], ["y", 2]]);
				var mg = m[Symbol.iterator]();
				for (var md; !(md = mg.next()).done;) mv.push(md.value[0] + "=" + md.value[1]);
				var sv = [];
				var s = new Set([3, 4]);
				var seg = s[Symbol.iterator]();
				for (var sed; !(sed = seg.next()).done;) sv.push(sed.value);
				var uv = [];
				var u = new Uint8Array([7, 8]);
				var ug = u[Symbol.iterator]();
				for (var ud; !(ud = ug.next()).done;) uv.push(ud.value);
				var __g = globalThis;
				var symEq = __g.Symbol.iterator === Symbol.iterator;
				var out2 = [];
				var l2 = true;
				for (var d2, g2 = a[__g.Symbol.iterator](); !(l2 = (d2 = g2.next()).done); l2 = true) {
					out2.push(d2.value);
					if (out2.length > 20) throw new Error("__g array iterator did not terminate");
				}
				console.log([out.join(","), chars.join(","), mv.join(","), sv.join(","), uv.join(","), symEq, out2.join(",")].join("|"));
				"#,
				"sym_iter_test.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["mod,shift,a|h,i|x=1,y=2|3,4|7,8|true|mod,shift,a"]
		);
	}

	#[test]
	fn obj_hash_large_reduce_and_edge_cases() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let t0 = std::time::Instant::now();
		let rc = sess
			.eval(
				r#"
				const keys = [];
				for (let i = 0; i < 30000; i++) keys.push("p" + i);
				const big = keys.reduce((acc, k, idx) => {
					acc[k] = idx;
					return acc;
				}, {});
				big.p100 = 99999;
				const ok1 = big.p0 === 0 && big.p100 === 99999 && big.p29999 === 29999 && big.missing === undefined;
				const ok2 = Object.prototype.hasOwnProperty.call(big, "p12345") && !Object.prototype.hasOwnProperty.call(big, "missing");
				delete big.p100;
				const ok3 = big.p100 === undefined && !Object.prototype.hasOwnProperty.call(big, "p100");
				big.p100 = 424242;
				const ok4 = big.p100 === 424242 && Object.prototype.hasOwnProperty.call(big, "p100");
				const proto = { inherited: 77 };
				for (let i = 0; i < 40; i++) proto["q" + i] = i;
				const child = Object.create(proto);
				for (let i = 0; i < 40; i++) child["c" + i] = i;
				const ok5 = child.inherited === 77 && child.q39 === 39 && child.c39 === 39;
				let backing = 1;
				Object.defineProperty(child, "dyn", {
					get() { return backing * 2; },
					set(v) { backing = v; },
				});
				child.dyn = 21;
				const ok6 = child.dyn === 42;
				console.log([ok1, ok2, ok3, ok4, ok5, ok6].join("|"));
				"#,
				"obj_hash_reduce.js",
			)
			.expect("eval");
		let elapsed = t0.elapsed();
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true|true"]);
		assert!(elapsed.as_millis() < 3000, "obj hash test too slow: {elapsed:?}");
	}

	#[test]
	fn tagged_template_expression_passes_cooked_raw_and_this() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function tag(strings, a, b) {
					return strings[0] + "|" + strings[1] + "|" + strings[2] + "|" + a + "|" + b;
				}
				const r1 = tag`a${1}b${2}c`;
				function rawTag(strings) {
					return (strings[0] === "a\nb") + "|" + (strings.raw[0] === "a\\nb");
				}
				const r2 = rawTag`a\nb`;
				const obj = {
					prefix: "hi:",
					m(strings, v) { return this.prefix + strings[0] + v; },
				};
				const r3 = obj.m`x${7}`;
				function QVh(N) { return Object.isFrozen(N) && Object.isFrozen(N.raw); }
				const r4 = QVh``;
				console.log([r1, r2, r3, r4].join("::"));
				"#,
				"tagged_tpl.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["a|b|c|1|2::true|true::hi:x7::true"]
		);
	}

	#[test]
	fn regexp_lookahead_does_not_shift_capture_groups() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const yrh = /^(?:([^:/?#.]+):)?(?:\/\/(?:([^\\/?#]*)@)?([^\\/?#]*?)(?::([0-9]+))?(?=[\\/?#]|$))?([^?#]+)?(?:\?([^#]*))?(?:#([\s\S]*))?$/;
				const m = "https://www.youtube.com/s/_/ytmainappweb/_/js/k=foo/m=base".match(yrh);
				const neg = /^(?!foo)(bar)(baz)$/.exec("barbaz");
				console.log([
					m && m.length,
					m && m[1],
					m && m[3],
					m && m[5],
					neg && neg.length,
					neg && neg[1],
					neg && neg[2],
				].join("|"));
				"#,
				"re_lookahead.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["8|https|www.youtube.com|/s/_/ytmainappweb/_/js/k=foo/m=base|3|bar|baz"]
		);
	}

	#[test]
	fn class_static_get_set_and_define_property_on_function() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				class Base {
					static get is() { return "base-el"; }
					static get val() { return this._v || 1; }
					static set val(x) { this._v = x * 2; }
				}
				const Sub = class extends Base {
					static get is() { return "array-selector"; }
				};
				function fn() {}
				Object.defineProperty(fn, "tag", { get() { return "fn-tag"; } });
				Sub.val = 21;
				console.log([Base.is, Sub.is, Sub.val, fn.tag].join("|"));
				"#,
				"static_get_set.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["base-el|array-selector|42|fn-tag"]
		);
	}

	#[test]
	fn regexp_validate_syntax_handles_unicode_negated_dash_and_lazy_braces() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const ok = [
					new RegExp(/[!-#%-\*,-/:;\?@\[-\]_\{\}\xA1\u055A-\u055F\u066A-\u066D]/).test("!"),
					new RegExp("[^-0-9a-z]").test("!"),
					new RegExp("[\t-\r\\x00-\\x1f\\u0080-\\u00ff]").test("\n"),
					new RegExp("[\\t-\\r]").test("\r"),
					new RegExp("[\\t-\\r]").test("\n"),
					new RegExp("a{1,3}?").test("aa"),
				];
				let bad = false;
				try {
					new RegExp("[z-a]");
				} catch (e) {
					bad = e && e.name === "SyntaxError" && String(e.message).includes("[z-a]");
				}
				console.log([...ok, bad].join("|"));
				"#,
				"re_validate_syntax.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true|true|true"]);
	}

	#[test]
	fn regexp_backreference_and_lookahead_dedup_flags() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const dedup = "gygy".replace(/([\s\S])(?=[\s\S]*\1)/g, "");
				const pairs = "aabbcc".replace(/(.)\1/g, "$1");
				const ci = /([a-z]+)-\1/i.test("Foo-fOO");
				const mismatch = /([a-z]+)-\1/.test("foo-bar");
				const optEmpty = /(a)?\1/.test("");
				console.log([dedup, pairs, ci, mismatch, optEmpty].join("|"));
				"#,
				"re_backref.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["gy|abc|true|false|true"]);
	}

	#[test]
	fn regexp_lastindex_write_sticky_flag_and_expando() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const re = /\((?!\?)/gy;
				const sticky = re.sticky === true;
				re.lastIndex = 0;
				const m0 = re.exec("(abc)(");
				const ok0 = Boolean(m0 && m0[0] === "(" && re.lastIndex === 1);
				re.lastIndex = 2;
				const m2 = re.exec("(abc)(");
				const ok2 = Boolean(m2 === null && re.lastIndex === 0);
				re.lastIndex = 5;
				const m5 = re.exec("(abc)(");
				const ok5 = Boolean(m5 && m5[0] === "(" && m5.index === 5 && re.lastIndex === 6);
				re.xregexp = { tag: "ok" };
				const expOk = re.xregexp.tag === "ok";
				console.log([sticky, ok0, ok2, ok5, expOk].join("|"));
				"#,
				"re_lastindex_sticky.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true"]);
	}

	#[test]
	fn string_literal_preserves_lone_utf16_surrogates() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const obj = { name: "InAdlam", astral: "\ud83a[\udd00-\udd5f]" };
				const tpl = `\ud83a`;
				const cat = "\ud83a" + "[";
				console.log([
					Boolean(obj.astral),
					obj.astral.length,
					obj.astral.charCodeAt(0) === 0xd83a,
					obj.astral.charCodeAt(1) === 0x5b,
					obj.astral.charCodeAt(2) === 0xdd00,
					obj.astral.charCodeAt(4) === 0xdd5f,
					tpl.charCodeAt(0) === 0xd83a,
					cat.length === 2,
				].join("|"));
				"#,
				"wtf8_surrogates.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|6|true|true|true|true|true|true"]
		);
	}

	#[test]
	fn new_expr_passes_more_than_six_constructor_args() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function QEa(a, b, c, d, e, f, g, h, l) {
					this.out = [a, b, c, d, e, f, g, h, l].join("|");
				}
				const inst = new QEa("surface", 2, 3, 4, 5, "bg", 7, "pc", "zh");
				console.log(inst.out);
				"#,
				"new_expr_overflow.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["surface|2|3|4|5|bg|7|pc|zh"]
		);
	}

	#[test]
	fn named_class_expression_binds_inner_name_without_leaking() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const r = "outer";
				const Re = class r {
					static selfRef = r;
					constructor(v) {
						this.v = v;
					}
					make() {
						return new r(this.v + 1);
					}
				};
				const a = new Re(10);
				const b = a.make();

				class Base {
					constructor(tag) {
						this.tag = tag;
					}
					baseTag() {
						return this.tag;
					}
				}
				const Sub = class r extends Base {
					constructor(tag) {
						super(tag);
					}
					make() {
						return new r(this.baseTag() + "!");
					}
				};
				const s1 = new Sub("ok");
				const s2 = s1.make();

				console.log([
					b instanceof Re,
					b.v === 11,
					Re.selfRef === Re,
					r === "outer",
					s2 instanceof Sub,
					s2 instanceof Base,
					s2.baseTag() === "ok!",
				].join("|"));
				"#,
				"named_class_expr.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|true|true|true|true|true"]
		);
	}

	#[test]
	fn stack_overflow_throws_catchable_range_error_and_recovers() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				let caught1 = "";
				try {
					(function f() { return f(); })();
				} catch (e) {
					caught1 = e.name + ":" + e.message;
				}
				function sumDown(n) {
					if (n <= 0) return 0;
					return n + sumDown(n - 1);
				}
				const sumOk = sumDown(100);
				let caught2 = "";
				try {
					(function g() { return g(); })();
				} catch (e) {
					caught2 = e.name;
				}
				const sumOk2 = sumDown(100);
				console.log([caught1, sumOk, caught2, sumOk2].join("|"));
				"#,
				"stack_overflow.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["RangeError:Maximum call stack size exceeded|5050|RangeError|5050"]
		);
	}

	#[test]
	fn error_stack_reports_real_js_frames_including_overflow() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function boomInner() { return new Error("hi").stack; }
				function boomOuter() { return boomInner(); }
				const s1 = boomOuter();
				let s2 = "";
				try {
					(function loopy() { return loopy(); })();
				} catch (e) {
					s2 = e.stack;
				}
				console.log([
					s1.includes("boomInner"),
					s1.includes("boomOuter"),
					s2.includes("loopy"),
				].join("|"));
				"#,
				"err_stack_frames.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true"]);
	}

	#[test]
	fn direct_eval_inside_with_binds_vars_and_assignments_on_proxy() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const env = { x: 1 };
				const proxy = new Proxy(env, {
					has(t, k) { return k !== "eval"; },
					get(t, k) { if (k === "__stomp_eval_src__") return t.__src; return t[k]; },
					set(t, k, v) { t[k] = v; return true; }
				});
				const run = new Function("__scope__", "with (__scope__) { return eval(__stomp_eval_src__); }");
				env.__src = "var foo, bar; !function(g){ foo = 123; bar = 456; g.fromThis = x + 41; }(this);";
				run.call(env, proxy);
				console.log([
					env.foo,
					env.bar,
					env.fromThis,
					typeof globalThis.foo,
					typeof globalThis.bar,
				].join("|"));
				"#,
				"direct_eval_with_proxy.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["123|456|42|undefined|undefined"]
		);
	}

	#[test]
	fn native_utf8_encode_handles_2mb_and_lone_surrogates() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let t0 = std::time::Instant::now();
		let rc = sess
			.eval(
				r#"
				const big = "abcdefgh".repeat(262144); // 2 MB ASCII
				const u8 = __rw_utf8_encode(big);
				const mixed = __rw_utf8_encode("hi\u00e9\u2603\ud83d\ude00");
				const lone = __rw_utf8_encode("a\ud83ab");
				const empty = __rw_utf8_encode("");
				console.log([
					u8.length === 2097152,
					u8[0] === 97 && u8[2097151] === 104,
					mixed.length === 11,
					lone.length === 5 && lone[0] === 97 && lone[1] === 0xef && lone[2] === 0xbf && lone[3] === 0xbd && lone[4] === 98,
					empty.length === 0,
				].join("|"));
				"#,
				"native_utf8_encode.js",
			)
			.expect("eval");
		let elapsed = t0.elapsed();
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true"]);
		assert!(
			elapsed.as_millis() < 2000,
			"2 MB __rw_utf8_encode took too long: {elapsed:?}"
		);
	}

	#[test]
	fn loop_let_shadowing_preserves_outer_param_and_with_window_document() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function load(items, { prefix: t = "" } = {}) {
					const m = new Map();
					for (let t of items) m.set(t.id, t);
					let sum = 0;
					for (let t = 0; t < 3; t++) sum += t;
					const obj = { a: 1, b: 2 };
					let keys = 0;
					for (let t in obj) keys++;
					return [t, m.size, sum, keys].join(":");
				}
				const r1 = load([{ id: "a" }, { id: "b" }], { prefix: "en-US/" });

				const doc = { tag: "virt-doc" };
				const env = { window: null, navigator: { ua: "x" }, document: doc };
				env.window = env;
				const proxy = new Proxy(env, {
					has(t, k) { return k !== "eval"; },
					get(t, k) { if (k === "__src") return t.__src; return t[k]; },
					set(t, k, v) { t[k] = v; return true; }
				});
				const run = new Function("__scope__", "with (__scope__) { return eval(__src); }");
				env.__src = 'var isBrowser = !("undefined" == typeof window || "undefined" == typeof navigator || !window.document);';
				run.call(env, proxy);
				console.log([r1, env.isBrowser].join("|"));
				"#,
				"loop_shadow_and_with_window.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["en-US/:2:3:2|true"]);
	}

	#[test]
	fn function_call_expands_spread_arguments() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const f = (...a) => a.join(",");
				const g = function(...a) { return this.tag + ":" + a.join(","); };
				const args = ["a", "b", "c"];
				console.log([
					f.call(null, "[guest]", ...args),
					g.call({ tag: "T" }, "[guest]", ...args),
					f.call(...[null, "p", "q"]),
				].join("|"));
				"#,
				"fn_call_spread.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["[guest],a,b,c|T:[guest],a,b,c|p,q"]
		);
	}

	#[test]
	fn for_loop_test_sees_outer_var_when_body_shadows_it() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function collect(e) {
					const out = [];
					for (let i = 0; i < e.length; i++) {
						const e = out.length + 10;
						out.push(e);
					}
					return out.join(",") + "|" + e.length;
				}
				console.log(collect(["a", "b", "c"]));
				"#,
				"for_body_shadow.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["10,11,12|3"]);
	}

	#[test]
	fn char_code_at_is_linear_across_4byte_utf8_emoji_in_large_string() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let t0 = std::time::Instant::now();
		let rc = sess
			.eval(
				r#"
				const s = "a".repeat(200000) + "\u{1F600}" + "b".repeat(200000) + "\u00e9" + "c".repeat(200000);
				let h = 2166136261;
				for (let i = 0; i < s.length; i++) {
					h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
				}
				const hi = s.charCodeAt(200000);
				const lo = s.charCodeAt(200001);
				const afterEmoji = s.charCodeAt(200002);
				const eAcute = s.charCodeAt(400002);
				console.log([
					s.length === 600003,
					hi === 0xd83d,
					lo === 0xde00,
					afterEmoji === 98,
					eAcute === 0x00e9,
					h > 0,
				].join("|"));
				"#,
				"char_code_at_4byte.js",
			)
			.expect("eval");
		let elapsed = t0.elapsed();
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true|true"]);
		assert!(
			elapsed.as_millis() < 2000,
			"600KB non-ASCII charCodeAt loop took too long: {elapsed:?}"
		);
	}

	#[test]
	fn derived_constructor_super_return_rebinds_this_and_implicit_return() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const queue = [];
				function BridgeBase() {
					return queue.pop();
				}
				class SubExplicit extends BridgeBase {
					tag = "field-ok";
					constructor() {
						super();
						this.is = "ytd-page-manager";
					}
				}
				class SubDefault extends BridgeBase {
					tag = "default-ok";
				}
				const el1 = { _id: 101 };
				queue.push(el1);
				const r1 = Reflect.construct(SubExplicit, [], SubExplicit);
				const el2 = { _id: 202 };
				queue.push(el2);
				const r2 = Reflect.construct(SubDefault, [], SubDefault);
				console.log([
					r1 === el1,
					el1.is === "ytd-page-manager",
					el1.tag === "field-ok",
					r2 === el2,
					el2.tag === "default-ok",
				].join("|"));
				"#,
				"derived_super_rebind.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true"]);
	}

	#[test]
	fn uint8array_set_prototype_of_supports_buffer_v5_check() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const arr = new Uint8Array(4);
				arr[0] = 7;
				const proto = { foo() { return 42; } };
				Object.setPrototypeOf(proto, Uint8Array.prototype);
				Object.setPrototypeOf(arr, proto);
				arr.customProp = "ok";
				console.log([
					arr.foo() === 42,
					arr.length === 4,
					arr[0] === 7,
					arr.customProp === "ok",
					Object.getPrototypeOf(arr) === proto,
				].join("|"));
				"#,
				"ta_set_proto.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true"]);
	}

	#[test]
	fn derived_constructor_super_spread_and_arrow_this_capture() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const queue = [];
				let seenArgs = null;
				function BridgeBase(a, b) {
					seenArgs = [a, b].join(",");
					return queue.pop();
				}
				class SubArrow extends BridgeBase {
					constructor(...args) {
						super(...args);
						this.getTag = () => this._tag;
					}
				}
				const el = { _tag: "ytd-el" };
				queue.push(el);
				const r = Reflect.construct(SubArrow, ["x", "y"], SubArrow);
				console.log([r === el, seenArgs === "x,y", r.getTag() === "ytd-el"].join("|"));
				"#,
				"derived_super_spread_arrow.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true"]);
	}

	#[test]
	fn promise_resolve_and_await_unwrap_thenables_and_proxy_promises() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				async function run() {
					const r1 = await Promise.resolve({ then(res) { res({ ok: true, status: 200 }); } });
					const r2 = await { then(res) { res({ ok: true, status: 201 }); } };
					const inner = Promise.resolve({ ok: true, status: 202 });
					const proxied = new Proxy(inner, {
						get(t, p) {
							const v = Reflect.get(t, p);
							return typeof v === "function" ? v.bind(t) : v;
						}
					});
					const r3 = await proxied;
					console.log([r1.status, r2.status, r3.status].join("|"));
				}
				run();
				"#,
				"thenable_unwrap.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["200|201|202"]);
	}

	#[test]
	fn for_in_and_object_keys_support_proxy_without_oob() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const style = new Proxy({ color: "red", WebkitTransform: "none" }, {
					get(t, p) { return t[p]; }
				});
				const seen = [];
				for (var prop in style) seen.push(prop);
				const custom = new Proxy({}, {
					ownKeys() { return ["a", "b"]; }
				});
				const seenCustom = [];
				for (var k in custom) seenCustom.push(k);
				let nullIters = 0;
				for (var x in undefined) nullIters++;
				for (var y in null) nullIters++;
				console.log([
					seen.join(","),
					seenCustom.join(","),
					Object.keys(style).join(","),
					Object.keys(custom).join(","),
					nullIters,
				].join("|"));
				"#,
				"for_in_proxy.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["color,WebkitTransform|a,b|color,WebkitTransform|a,b|0"]
		);
	}

	#[test]
	fn arrow_captures_this_and_outer_for_private_field_and_method() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const queue = [];
				function sched(cb) { queue.push(cb); return queue.length; }
				class Env {
					#rafs = new Map();
					#handle = null;
					#nextId = 1;
					#ticks = 0;
					#flush(ts, fromNative) {
						if (fromNative) this.#handle = null;
						const batch = Array.from(this.#rafs.values());
						this.#rafs.clear();
						for (let i = 0; i < batch.length; i++) batch[i](ts);
					}
					#schedule() {
						if (this.#rafs.size === 0 || this.#handle !== null) return;
						this.#handle = sched((ts) => this.#flush(ts, true));
					}
					requestAnimationFrame(cb) {
						const id = this.#nextId++;
						this.#rafs.set(id, cb);
						this.#schedule();
						return id;
					}
					bumpFromArrow() {
						const inc = () => { this.#ticks++; };
						inc();
						inc();
						return this.#ticks;
					}
				}
				const env = new Env();
				let count = 0;
				function tick(ts) {
					count++;
					if (count < 4) env.requestAnimationFrame(tick);
				}
				env.requestAnimationFrame(tick);
				while (queue.length) {
					const fn = queue.shift();
					fn(100);
				}
				console.log(count + "|" + env.bumpFromArrow());
				"#,
				"arrow_private_field.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["4|2"]);
	}

	#[test]
	fn await_unwraps_proxy_promise_and_thenable() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function wrapPromise(p) {
					return new Proxy(p, {
						get(t, prop) {
							const v = Reflect.get(t, prop, t);
							return typeof v === "function" ? v.bind(t) : v;
						}
					});
				}
				const thenable = {
					then(resolve) { resolve({ ok: true, status: 201 }); }
				};
				(async () => {
					const r1 = await wrapPromise(Promise.resolve({ ok: true, status: 200 }));
					const r2 = await thenable;
					const r3 = await { plain: 42 };
					console.log([r1.ok, r1.status, r2.ok, r2.status, r3.plain].join("|"));
				})();
				"#,
				"await_proxy_promise.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|200|true|201|42"]);
	}

	#[test]
	fn proxy_apply_construct_and_typeof_function() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function origFetch(url, opts) {
					return { ok: true, status: 200, url: url + ":" + (opts && opts.m) };
				}
				const pFetch = new Proxy(origFetch, {
					apply(target, thisArg, args) {
						return target.apply(thisArg, [args[0] + "/proxied", args[1]]);
					}
				});
				const pPass = new Proxy(origFetch, {});
				class Resp {
					constructor(body, init) {
						this.body = body;
						this.status = init && init.status;
					}
				}
				const PResp = new Proxy(Resp, {
					construct(target, args) {
						return new target(args[0] + "!", { status: (args[1] && args[1].status) || 201 });
					}
				});
				const PRespPass = new Proxy(Resp, {});
				const r1 = pFetch("https://reddit.com", { m: "GET" });
				const r2 = pPass("https://reddit.com", { m: "HEAD" });
				const r3 = new PResp("ok", { status: 202 });
				const r4 = new PRespPass("raw", { status: 204 });
				console.log([
					typeof pFetch,
					typeof PResp,
					typeof new Proxy({}, {}),
					r1.url,
					r2.url,
					r3.body + ":" + r3.status,
					r4.body + ":" + r4.status,
				].join("|"));
				"#,
				"proxy_apply_construct.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["function|function|object|https://reddit.com/proxied:GET|https://reddit.com:HEAD|ok!:202|raw:204"]
		);
	}

	#[test]
	fn promise_instanceof_and_three_arg_set_method() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const p1 = Promise.resolve(1);
				const p2 = (async () => 2)();
				const store = {
					set(owner, key, val) {
						return owner + ":" + key + "=" + val;
					}
				};
				const res = store.set("el", "fxqueue", "animFn");
				let importMetaErr = "none";
				try {
					new Function("return import.meta.url");
				} catch (e) {
					importMetaErr = (e && e.name) || String(e);
				}
				console.log([
					p1 instanceof Promise,
					p2 instanceof Promise,
					Object.getPrototypeOf(p1) === Promise.prototype,
					Object.getPrototypeOf(p2) === Promise.prototype,
					res,
					importMetaErr.indexOf("SyntaxError") >= 0 || importMetaErr.indexOf("import.meta") >= 0,
				].join("|"));
				"#,
				"promise_instanceof_and_set.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|true|true|el:fxqueue=animFn|true"]
		);
	}

	#[test]
	fn utf16_string_search_and_linear_array_join() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const s = "αβγmeta!";
				const parts = [];
				for (let i = 0; i < 4000; i++) parts.push("x");
				const big = parts.join("");
				const custom = {
					getUint8(a, b, c) { return `${a}:${b}:${c}`; },
					setUint8(a, b, c, d) { return `${a}:${b}:${c}:${d}`; },
				};
				console.log([
					s.startsWith("meta", 3),
					s.startsWith("meta", 4),
					s.endsWith("meta", 7),
					s.endsWith("meta", 6),
					s.includes("meta", 3),
					s.includes("meta", 4),
					[].join(","),
					[null].join(","),
					["a", null, undefined, "b"].join("-"),
					big.length,
					custom.getUint8(1, 2, 3),
					custom.setUint8(1, 2, 3, 4),
				].join("|"));
				"#,
				"utf16_and_join.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|false|true|false|true|false|||a---b|4000|1:2:3|1:2:3:4"]
		);
	}

	#[test]
	fn optional_call_passes_more_than_six_arguments() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const fn = (a, b, c, d, e, f, g, h) => `${a},${b},${c},${d},${e},${f},${g},${h}`;
				const r1 = fn?.(1, 2, 3, 4, 5, 6, 7, 8);
				const obj = { m: fn };
				const r2 = obj?.m(10, 20, 30, 40, 50, 60, 70, 80);
				console.log(`${r1}|${r2}`);
				"#,
				"optional_call_overflow_args.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["1,2,3,4,5,6,7,8|10,20,30,40,50,60,70,80"]
		);
	}

	#[test]
	fn named_function_expression_preserves_self_identity_for_instanceof() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const e = "outer";
				const Ctor = function e() {
					if (!(this instanceof e)) throw new TypeError("Cannot call a class as a function");
					this.same = e === Ctor;
					this.ok = true;
				};
				const inst = new Ctor();
				console.log(`${inst.ok}|${inst.same}|${inst instanceof Ctor}|${e}`);
				"#,
				"named_fn_expr_instanceof.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|outer"]);
	}

	#[test]
	fn array_string_property_set_does_not_overwrite_index_zero() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const a = [10, 20];
				a["foo"] = 99;
				a["0"] = 11;
				console.log(`${a[0]}|${a[1]}|${a.foo}|${a.length}`);
				"#,
				"arr_str_prop_set.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["11|20|99|2"]);
	}

	#[test]
	fn object_get_own_property_symbols_returns_empty_array() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const direct = Object.getOwnPropertySymbols({ a: 1 });
				const fnRef = Object.getOwnPropertySymbols;
				const indirect = fnRef({ a: 1 });
				const merged = Array.prototype.concat.call(["a"], direct, indirect);
				console.log(`${typeof fnRef}|${Array.isArray(direct)}|${direct.length}|${Array.isArray(indirect)}|${indirect.length}|${merged.join(",")}`);
				"#,
				"obj_get_own_prop_symbols.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["function|true|0|true|0|a"]);
	}

	#[test]
	fn function_has_own_length_and_name_properties() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function myFn(a, b) { return a + b; }
				const arrow3 = (x, y, z) => x + y + z;
				class Link { request(op, fwd) { return fwd(op); } }
				const hasLen = Object.prototype.hasOwnProperty.call(myFn, "length");
				const hasName = Object.prototype.hasOwnProperty.call(myFn, "name");
				const initLen = myFn.length;
				const arrowLen = arrow3.length;
				const methodLen = Link.prototype.request.length;
				const lenType = typeof myFn.length;
				const nameType = typeof myFn.name;
				Object.defineProperty(myFn, "length", { value: 9 });
				console.log(`${hasLen}|${hasName}|${lenType}|${nameType}|${initLen}|${arrowLen}|${methodLen}|${myFn.length}`);
				"#,
				"fn_own_length_name.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|number|string|2|3|2|9"]);
	}

	#[test]
	fn array_and_buffer_invalid_lengths_throw_range_error_instead_of_oom() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				let c1 = false;
				try { new Array(-23961600); } catch (e) { c1 = e instanceof RangeError; }
				const single = new Array("hi");
				const sparse = [1, 2];
				sparse[0x0F493000] = 7;
				const sparseVal = sparse[0x0F493000];
				const sparseJoined = sparse.join(",");
				const sparseSliced = sparse.slice(0).length;
				const sparseMapped = sparse.map(x => x).length;
				let c2 = false;
				try { const a = []; a.length = -1; } catch (e) { c2 = e instanceof RangeError; }
				let c3 = false;
				try { "x".padStart(1e9, "0"); } catch (e) { c3 = e instanceof RangeError; }
				console.log(`${c1}|${single.length}:${single[0]}|${sparse.length}:${sparseVal}:${sparseJoined}:${sparseSliced}:${sparseMapped}|${c2}|${c3}`);
				"#,
				"array_bounds_range_error.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|1:hi|256454657:7:1,2,,:4:4|true|true"]);
	}

	#[test]
	fn computed_bracket_method_calls_and_string_proto_dynamic_lookup() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const s = "abc";
				const kCharAt = "charAt";
				const kToStr = "toString";
				const kMap = "map";
				const kJoin = "join";
				const a = s["charAt"](1);
				const b = s[kCharAt](2);
				const c = s["indexOf"]("b");
				const d = (99)["toString"](16);
				const e = (99)[kToStr](16);
				const f = String["fromCharCode"](99);
				const g = [10, 11]["map"](x => x["toString"](16))["join"]("%");
				const h = [10, 11][kMap](x => x[kToStr](16))[kJoin]("-");
				console.log(`${a}|${b}|${c}|${d}|${e}|${f}|${g}|${h}`);
				"#,
				"bracket_method_calls.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["b|c|1|63|63|c|a%b|a-b"]);
	}

	#[test]
	fn continue_inside_switch_continues_enclosing_loop() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const out = [];
				for (let i = 0; i < 4; i++) {
					try {
						switch (i) {
							case 0:
								out.push("c0");
								continue;
							case 2:
								out.push("b2");
								break;
						}
						out.push("after" + i);
					} finally {
						out.push("fin" + i);
					}
				}
				console.log(out.join(","));
				"#,
				"continue_in_switch.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["c0,fin0,after1,fin1,b2,after2,fin2,after3,fin3"]
		);
	}

	#[test]
	fn class_extends_prototype_chain_and_function_to_string() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				class A { static id() { return "A"; } }
				class B extends A {}
				class C extends B {}
				function foo() {}
				console.log(
					`${Object.getPrototypeOf(B) === A}|${Object.getPrototypeOf(C) === B}|${C.id()}|${Function.prototype.toString.call(foo)}|${C.toString()}`
				);
				"#,
				"class_proto_and_fn_tostr.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|A|function () { [native code] }|function C() { [native code] }"]
		);
	}

	#[test]
	fn regexp_exec_uses_utf16_index_and_last_index() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const re = /\b(?:import|export)\b/g;
				const code = 'const e = "\u{1F525}"; const u = import.meta.url; export const x = 1;';
				const m1 = re.exec(code);
				const li1 = re.lastIndex;
				const m2 = re.exec(code);
				const li2 = re.lastIndex;
				const sIdx = code.search(/import/);
				const sub = code.substring(m1.index, li1);
				console.log(`${m1[0]}@${m1.index}:${code.slice(m1.index, li1)}|${m2[0]}@${m2.index}:${code.slice(m2.index, li2)}|${sIdx}:${sub}`);
				"#,
				"regexp_exec_utf16.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["import@26:import|export@43:export|26:import"]
		);
	}

	#[test]
	fn first_class_string_from_char_code_works_for_stylis() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const v = String.fromCharCode;
				const applied = String.fromCharCode.apply(null, [115, 116, 121, 108, 105, 115, 33, 49]);
				console.log(`${typeof v}|${v(46) + v(97) + v(98)}|${v(65, 66, 67)}|${applied}`);
				"#,
				"first_class_from_char_code.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["function|.ab|ABC|stylis!1"]);
	}

	#[test]
	fn indirect_call_resets_stale_this_after_proxy_get() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const rawDoc = {
					tag: "doc",
					get readyState() { return "loading"; }
				};
				const docProxy = new Proxy(rawDoc, {
					get(target, prop) { return Reflect.get(target, prop, target); }
				});
				const win = {
					addEventListener(type) {
						"use strict";
						return `${type}:${this === undefined ? "undef" : this.tag}`;
					}
				};
				const res1 = docProxy.readyState === "complete" ? "done" : (0, win.addEventListener)("load");
				const args = ["load"];
				const res2 = docProxy.readyState === "complete" ? "done" : (0, win.addEventListener)(...args);
				console.log(`${res1}|${res2}`);
				"#,
				"indirect_call_stale_this.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["load:undef|load:undef"]);
	}

	#[test]
	fn block_scoped_const_in_catch_does_not_shadow_outer_fn_in_try() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function n(x) { return "/xrpc/" + x; }
				function run(u) {
					try {
						const p = n(u);
						return p;
					} catch (e) {
						const n = "caught";
						return n;
					}
				}
				function runLate(u) {
					if (u === "later") {
						const lateFn = "shadow";
						return lateFn;
					}
					return lateFn(u);
				}
				function lateFn(x) { return "L:" + x; }
				console.log(`${run("ok")}|${runLate("go")}|${runLate("later")}`);
				"#,
				"block_scoped_catch_shadow.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["/xrpc/ok|L:go|shadow"]);
	}

	#[test]
	fn object_array_error_calls_and_from_code_point() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function add1(x) { return x + 1; }
				const obj = { add1 };
				const fcp = String.fromCodePoint;
				const fire = fcp(0x1F525);
				const arr3 = Array(3);
				const arr2 = Array(10, 20);
				const err = TypeError("bad");
				console.log(`${typeof Object(add1)}|${Object(obj.add1)(5)}|${arr3.length}|${arr2.join(",")}|${err.name}:${err.message}|${fire}`);
				"#,
				"object_array_error_fcp.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["function|6|3|10,20|TypeError:bad|🔥"]);
	}

	#[test]
	fn symbol_prototype_instanceof_and_globalthis_builtins() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const s = Symbol("corejs");
				const inst = Object(s) instanceof Symbol;
				const protoOk = Object.getPrototypeOf(s) === Symbol.prototype;
				const ctorOk = Symbol.prototype.constructor === Symbol;
				function f(x) { return x * 2; }
				const gObjOk = typeof globalThis.Object === "function" && globalThis.Object(f)(7) === 14;
				const gArrOk = globalThis.Array(4).length === 4;
				const gErrOk = globalThis.TypeError("boom").name === "TypeError";
				console.log(`${inst}|${protoOk}|${ctorOk}|${gObjOk}|${gArrOk}|${gErrOk}`);
				"#,
				"symbol_proto_and_globalthis.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true|true"]);
	}

	#[test]
	fn new_bound_function_and_async_try_block_scoping() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function Color(r, g, b) {
					this.r = r;
					this.g = g;
					this.b = b;
				}
				Color.prototype.hex = function() {
					return `${this.r},${this.g},${this.b}`;
				};
				const args = [255, 128, 0];
				const Bound = Function.prototype.bind.apply(Color, [null].concat(args));
				const c = new Bound();
				const Chain = Color.bind({ wrong: 1 }, 10).bind({ wrong: 2 }, 20);
				const c2 = new Chain(30);

				var outerG = "outer";
				function n(x) { return "/xrpc/" + x; }
				async function ppk() {
					let res = "";
					try {
						const g = await Promise.resolve("inner");
						res = g;
					} catch (e) {
						const n = "caught";
						res = n;
					}
					return `${res}:${outerG}:${n("ok")}`;
				}
				ppk().then((v) => {
					console.log(`${c instanceof Color}|${c.hex()}|${c2 instanceof Color}|${c2.hex()}|${v}`);
				});
				"#,
				"new_bound_and_async_try.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|255,128,0|true|10,20,30|inner:outer:/xrpc/ok"]
		);
	}

	#[test]
	fn object_assign_entries_values_invoke_getters_and_symbol_description() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function PageLoader(id) { this.id = id; }
				const ns = {};
				Object.defineProperty(ns, "default", { enumerable: true, get() { return PageLoader; } });
				Object.defineProperty(ns, "extra", { enumerable: true, get() { return "ok"; } });
				Object.assign(ns.default, ns);
				const ents = Object.entries(ns);
				const vals = Object.values(ns);
				const assignOk = ns.default.default === PageLoader && ns.default.extra === "ok";
				const entriesOk = ents.length === 2 && ents[0][1] === PageLoader && ents[1][1] === "ok";
				const valuesOk = vals.length === 2 && vals[0] === PageLoader && vals[1] === "ok";
				const symDescOk = ("description" in Symbol.prototype) && Symbol().description === undefined && Symbol("abc").description === "abc";
				const symKeys = Object.getOwnPropertyNames(Symbol);
				const symKeysOk = symKeys.includes("for") && symKeys.includes("keyFor");
				console.log(`${assignOk}|${entriesOk}|${valuesOk}|${symDescOk}|${symKeysOk}`);
				"#,
				"assign_getters_and_sym_desc.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|true|true"]);
	}

	#[test]
	fn object_create_globalthis_proxy_and_dynamic_array_push() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				globalThis.__cfProbeVal = 42;
				const fromGlob = Object.create(globalThis);
				const fromProxy = Object.create(new Proxy({ x: 99 }, { get(t, k) { return t[k]; } }));
				const arr = [1, 2];
				const pushKey = "pu" + "sh";
				const newLen = arr[pushKey](3, 4);
				const protoPush = typeof Array.prototype.push;
				console.log(`${fromGlob.__cfProbeVal}|${fromProxy.x}|${protoPush}|${newLen}|${arr.join(",")}`);
				"#,
				"cf_proto_and_arr_push.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["42|99|function|4|1,2,3,4"]);
	}

	#[test]
	fn cross_module_bound_new_hdr_new_flag_spread_json_and_array_from() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. Cross-module new (Function.prototype.bind.apply(Color, ...)) inside new Function()
				const runCross = new Function(`
					function Color(r, g, b) { this.r = r; this.g = g; this.b = b; }
					Color.prototype.hex = function() { return this.r + "," + this.g + "," + this.b; };
					const Bound = Function.prototype.bind.apply(Color, [null, 88, 101, 242]);
					const c = new Bound();
					return (c instanceof Color) + ":" + c.hex();
				`);
				// 2. HDR_NEW_FLAG must NOT leak into bound calls inside normal constructors
				const hasOwn = Function.prototype.bind.call(Function.prototype.call, Object.prototype.hasOwnProperty);
				function NormalCtor() { this.ok = hasOwn({ a: 1 }, "a"); }
				const normalOk = new NormalCtor().ok;
				// 3. Indirect env.Array.from & env.Array.of
				const env = { Array };
				const af = env.Array.from([10, 20], (x) => x + 1).join(",");
				const ao = env.Array.of(3, 4).join(",");
				// 4. Object spread on Proxy, getter, and Array
				const spProxy = { ...new Proxy({ a: 7 }, {}) }.a;
				const gSrc = { get x() { return 99; } };
				const spGetter = { ...gSrc }.x;
				const spArr = { ...[11, 22] }[1];
				// 5. JSON.stringify on getter, Proxy, prototype toJSON, and no __proto__ leak
				class JObj { toJSON() { return { ok: true }; } }
				const j1 = JSON.stringify({ get x() { return 42; }, y: 1 });
				const j2 = JSON.stringify(new Proxy({ a: 2 }, { get(t, k) { return t[k] * 10; } }));
				const j3 = JSON.stringify(new JObj());
				const j4 = JSON.stringify(Object.create({ inh: 1 }));
				// 6. Proxy(Promise).then settles
				const pp = new Proxy(Promise.resolve(55), {});
				pp.then((v) => {
					console.log(`${runCross()}|${normalOk}|${af}|${ao}|${spProxy}|${spGetter}|${spArr}|${j1}|${j2}|${j3}|${j4}|${v}`);
				});
				"#,
				"cross_bound_spread_json_arr_from.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec![r#"true:88,101,242|true|11,21|3,4|7|99|22|{"x":42,"y":1}|{"a":20}|{"ok":true}|{}|55"#]
		);
	}

	#[test]
	fn async_sync_return_throw_define_prop_prototype_string_raw_and_array_to_str() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. TikTok/Netflix: Object.defineProperty(Ctor, "prototype", { writable: false })
				function EmptyClass() {
					if (!(this instanceof EmptyClass)) throw new TypeError("Cannot call a class as a function");
				}
				Object.defineProperty(EmptyClass, "prototype", { writable: false });
				const ecOk = typeof EmptyClass.prototype === "object" && (new EmptyClass() instanceof EmptyClass);

				// 2. Desmos: String(["numeric"]) === "numeric" and first-class String.raw
				const arrStr = String(["numeric", "ok"]);
				const rawFn = String.raw;
				const rawRes = rawFn`a\nb${1 + 2}c`;

				// 3. Reddit SML: early return & throw inside async SyncStmt and ExecSyncCatch
				async function fRet(flag) {
					if (flag) return "early";
					await Promise.resolve();
					return "late";
				}
				async function fThrow(flag) {
					if (flag) throw new Error("early_err");
					await Promise.resolve();
					return "ok";
				}
				async function fCatchThrow() {
					try {
						await Promise.resolve();
						throw new Error("boom");
					} catch (e) {
						throw new Error("re:" + e.message);
					}
				}
				Promise.all([
					fRet(true),
					fRet(false),
					fThrow(true).catch((e) => e.message),
					fCatchThrow().catch((e) => e.message),
				]).then((vals) => {
					console.log(`${ecOk}|${arrStr}|${rawRes}|${vals.join(",")}`);
				});
				"#,
				"async_ret_proto_raw_arrstr.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec![r#"true|numeric,ok|a\nb3c|early,late,early_err,re:boom"#]
		);
	}

	#[test]
	fn array_expando_has_own_json_parse_exc_and_native_fn_to_str() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. Reddit Lit: Array.isArray(strings) && strings.hasOwnProperty("raw")
				let litOk = false;
				function tag(strings) {
					litOk = Array.isArray(strings) && Object.prototype.hasOwnProperty.call(strings, "raw");
				}
				tag`hello ${1}`;

				// 2. Instagram: JSON.parse throws catchable SyntaxError instead of returning undefined
				let parseErr = "none";
				try {
					JSON.parse("{bad");
				} catch (e) {
					parseErr = e.name;
				}
				const jpStr = JSON.parse.toString();
				const toStrStr = JSON.parse.toString.toString();

				// 3. BBC core-js: String(Promise) contains "native code"
				const promStr = String(Promise);
				console.log(`${litOk}|${parseErr}|${jpStr}|${toStrStr}|${promStr}`);
				"#,
				"lit_has_own_json_parse_fn_str.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|SyntaxError|function parse() { [native code] }|function toString() { [native code] }|function Promise() { [native code] }"]
		);
	}

	#[test]
	fn regex_named_capture_groups_and_self_name_under_with() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r##"
				// 1. Spotify: named capture groups (?<r>...) and match.groups, plus normal capture groups & .match/.matchAll
				const m = /^#?(?<r>[a-f\d]{2})(?<g>[a-f\d]{2})(?<b>[a-f\d]{2})$/i.exec("#535353");
				const m2 = /^([a-zA-Z][a-zA-Z\d+\-.]*):(\/\/)?/.exec("about:blank");
				const m3 = "about:blank".match(/^([a-zA-Z][a-zA-Z\d+\-.]*):/);
				const reOk = m !== null && m[1] === "53" && m.groups.r === "53" && m.groups.g === "53" && m.groups.b === "53"
					&& m2 !== null && m2[1] === "about" && m2[2] === undefined && m2.groups === undefined
					&& m3 !== null && m3[1] === "about" && m3.groups === undefined;

				// 2. Spotify: named FunctionExpression self_name not shadowed by outer with(Proxy)
				const runWith = new Function("__scope__", `
					with (__scope__) {
						return (function() {
							var r = function e() { this.res = typeof e + ":" + (this instanceof e); };
							return new r().res;
						})();
					}
				`);
				const p = new Proxy({ e: "WRONG" }, { has: () => true, get: (t, k) => t[k] });
				const selfRes = runWith(p);
				console.log(`${reOk}|${selfRes}`);
				"##,
				"regex_named_groups_and_with_self_name.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|function:true"]);
	}

	#[test]
	fn hdr_new_flag_map_set_array_proto_call_typeerror_regex_alt_bt_loop_lex_and_circular_json() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r##"
				// 1. HDR_NEW_FLAG vs HDR_CCA0_PTR (Cloudflare / Bluesky / YouTube)
				const uncurry = Function.prototype.bind.bind(Function.prototype.call);
				const pop = uncurry(Array.prototype.pop);
				"abc".charCodeAt(0);
				const p1 = pop([2]);
				const p2 = pop([3]);

				// 2. Map.prototype & Set.prototype first-class methods + size getter
				const m = new Map();
				uncurry(Map.prototype.set)(m, "k", 42);
				const mGet = uncurry(Map.prototype.get)(m, "k");
				const mSize = uncurry(Object.getOwnPropertyDescriptor(Map.prototype, "size").get)(m);
				const st = new Set();
				uncurry(Set.prototype.add)(st, "v");
				const sHas = uncurry(Set.prototype.has)(st, "v");
				const sSize = uncurry(Object.getOwnPropertyDescriptor(Set.prototype, "size").get)(st);

				// 3. Array.prototype methods (findLastIndex, splice, unshift, every, some)
				const arr = [1, 2, 3, 2];
				const fli = uncurry(Array.prototype.findLastIndex)(arr, x => x === 2);
				uncurry(Array.prototype.unshift)(arr, 0);
				const sp = uncurry(Array.prototype.splice)(arr, 1, 2, 9);

				// 4. Calling undefined returns undefined cleanly without crashing non-fn internal call paths
				let callErr = "ok";
				const undef = undefined;
				if (undef() !== undefined) callErr = "bad";

				// 5. Discord: iterative regex alternation with 300+ '|'
				const alts = [];
				for (let i = 0; i < 300; i++) alts.push("k" + i);
				const altRe = new RegExp("^(" + alts.join("|") + ")$");
				const altOk = altRe.test("k299") && !altRe.test("k300");

				// 6. Desmos: long regex > 2048 backtrack frames
				const longRe = /^[a-z\|\-]+(?: [a-z\|\-]+)*$/i;
				const longStr = Array(80).fill("opaaaaa|mq-narration-op-abcdef").join(" ");
				const longOk = longRe.test(longStr);

				// 7. Canva: const inside if-block inside loop does not shadow outer s in sibling stmt
				const s = { O: { a: (x) => x > 0 } };
				let canvaOk = false;
				for (var o = 0; o < 1; o++) {
					let n = [5];
					if (Object.keys(s.O).every(k => s.O[k](n[0]))) canvaOk = true;
					if (true) {
						const s = 123;
						if (s !== 123) canvaOk = false;
					}
				}

				// 8. AccuWeather: circular JSON.stringify throws TypeError instead of OOM
				const circ = { a: 1 };
				circ.self = circ;
				let circErr = "none";
				try {
					JSON.stringify(circ);
				} catch (e) {
					circErr = e.name;
				}

				console.log(`${p1},${p2}|${mGet},${mSize},${sHas},${sSize}|${fli},${arr.join("-")},${sp.join("-")}|${callErr}|${altOk}|${longOk}|${canvaOk}|${circErr}`);
				"##,
				"mega_batch_fixes.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["2,3|42,1,true,1|3,0-9-3-2,1-2|ok|true|true|true|TypeError"]
		);
	}

	#[test]
	fn vercel_figma_for_outer_shadow_proxy_arr_cb_apply_arraylike_and_concat_spread() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r##"
				// 1. Vercel: named FunctionExpression self_name + for..in let a
				const walk = (function a(node) {
					let out = node.v;
					if (node.c) {
						for (let a in node.c) {
							out += ":" + a + "=" + walk(node.c[a]);
						}
					}
					return out;
				});
				const walk2 = (function a(node) {
					let out = node.v;
					if (node.c) {
						out += "(" + typeof a + ")";
						for (let a in node.c) {
							out += ":" + a;
						}
					}
					return out;
				});
				const vRes = walk2({ v: "R", c: { p: { v: "P" } } });

				// 2. Figma Zod: outer module let a + for..of let a
				let a = { string: "string" };
				function parseStr(v) {
					if (typeof v !== a.string) return "BAD:" + a;
					for (let a of [1, 2]) {
						if (a < 0) return "NEG";
					}
					return "OK";
				}
				const fRes = parseStr("hello");

				// 3. Callable Proxy in Array.prototype.map/filter/forEach
				const pFn = new Proxy(x => x * 2, {});
				const pPred = new Proxy(x => x > 1, {});
				let sum = 0;
				const pEach = new Proxy(x => { sum += x; }, {});
				const mapped = [1, 2, 3].map(pFn).join(",");
				const filtered = [1, 2, 3].filter(pPred).join(",");
				[1, 2, 3].forEach(pEach);

				// 4. OpenStreetMap: Function.prototype.apply on array-like object + [].concat(...arr)
				const dst = [];
				const arrayLike = { 0: "head", 1: "body", length: 2 };
				Array.prototype.push.apply(dst, arrayLike);
				const spreadConcat = [].concat(...["x", "y"]);

				// 5. MyAnimeList / Vue 2: enumerable: false excluded from Object.keys/entries/values/assign/for..in, kept in getOwnPropertyNames
				const vObj = { a: 1 };
				Object.defineProperty(vObj, "__ob__", { value: 42, enumerable: false });
				const vKeys = Object.keys(vObj).join(",");
				const vNames = Object.getOwnPropertyNames(vObj).join(",");
				const vAssigned = Object.assign({}, vObj);
				const vDesc = Object.getOwnPropertyDescriptor(vObj, "__ob__");

				// 6. BigInt.prototype.toString(16) and Boolean.prototype.toString() (vdomWorker Zy)
				const biStr = (255n).toString(16);
				const boolStr = true.toString();

				console.log(`${vRes}|${fRes}|${mapped};${filtered};${sum}|${dst.join(",")}|${spreadConcat.join(",")}|${vKeys};${vNames};${vAssigned.__ob__};${vDesc.enumerable}|${biStr === "ff" && boolStr === "true"}`);
				"##,
				"vercel_figma_osm.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["R(function):p|OK|2,4,6;2,3;6|head,body|x,y|a;a,__ob__;undefined;false|true"]
		);
	}

	#[test]
	fn regexp_test_sticky_utf16_last_index_across_multibyte_chars() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r##"
				// MDN FluentResource: sticky /y re.test() across U+2019 (3-byte UTF-8, 1 UTF-16 code unit)
				const s = "It\u2019s been {available} now";
				const textRe = /[^{}]+/y;
				const openRe = /\{/y;
				const closeRe = /\}/y;
				let pos = 0;
				const parts = [];
				let guard = 0;
				while (pos < s.length && guard++ < 20) {
					textRe.lastIndex = pos;
					if (textRe.test(s)) {
						parts.push(s.slice(pos, textRe.lastIndex));
						pos = textRe.lastIndex;
						continue;
					}
					openRe.lastIndex = pos;
					if (openRe.test(s)) {
						parts.push("{");
						pos = openRe.lastIndex;
						continue;
					}
					closeRe.lastIndex = pos;
					if (closeRe.test(s)) {
						parts.push("}");
						pos = closeRe.lastIndex;
						continue;
					}
					break;
				}
				console.log(`${pos === s.length}|${guard < 10}|${parts.join("|")}`);
				"##,
				"re_test_utf16_last_index.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|It\u{2019}s been |{|available|}| now"]
		);
	}

	#[test]
	fn bare_document_resolves_global_this_document_before_val_dom_doc() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const myDoc = { nodeType: 9, addEventListener() { return "ok"; } };
				globalThis.document = myDoc;
				console.log(`${document === myDoc}|${typeof document.addEventListener}|${document.addEventListener()}`);
				"#,
				"bare_document_global.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|function|ok"]);
	}

	#[test]
	fn new_target_resolves_constructor_on_new_and_undefined_on_plain_call() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function inner() { return typeof new.target; }
				function Ctor(x) {
					if (new.target == null) throw new TypeError("Class constructor cannot be invoked without 'new'");
					const arrowNt = () => new.target === Ctor;
					this.ok = new.target === Ctor && arrowNt() && inner() === "undefined";
					this.x = x;
				}
				const inst = new Ctor(7);
				let plainErr = "none";
				try { Ctor(8); } catch (e) { plainErr = e.name; }
				console.log(`${inst.ok}|${inst.x}|${plainErr}`);
				"#,
				"new_target.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|7|TypeError"]);
	}

	#[test]
	fn eval_inside_with_returns_completion_value() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const env = { x: 41 };
				const p = new Proxy(env, { has: () => true, get: (t, k) => t[k] });
				const r1 = (function() { with (p) { return eval("x + 1"); } })();
				const fn = (function() { with (p) { return eval("(function(a) { return a + x; })"); } })();
				const r2 = typeof fn === "function" ? fn(9) : -1;
				console.log(`${r1}|${r2}`);
				"#,
				"eval_with_completion.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["42|50"]);
	}

	#[test]
	fn sloppy_function_coerces_undefined_this_to_global_this_while_strict_keeps_undefined() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// YouTube Watch player base.js pattern: (function(g){ var window = this; })({})
				const sloppy = (function() { return this === globalThis; })();
				const sloppyNull = (function() { return this === globalThis; }).call(null);
				const strict = (function() { "use strict"; return typeof this; })();
				// Canva: derived class default & explicit super() forwards new.target
				class Base {
					constructor() {
						this.nt = new.target;
					}
				}
				class DefaultSub extends Base {}
				class ExplicitSub extends Base {
					constructor() { super(); }
				}
				const dSub = new DefaultSub();
				const eSub = new ExplicitSub();
				// OSM/MapLibre: builtin ctor .name
				const names = [({}).constructor.name, [].constructor.name, (1).constructor.name, new Set().constructor.name].join(",");
				console.log(`${sloppy}|${sloppyNull}|${strict}|${dSub.nt === DefaultSub}|${eSub.nt === ExplicitSub}|${names}`);
				"#,
				"sloppy_this_coercion.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|undefined|true|true|Object,Array,Number,Set"]);
	}

	#[test]
	fn array_delete_negated_empty_char_class_and_tagged_template_cache() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. Desmos _paq: delete arr[i] clears slot without shrinking length
				const paq = [['setTrackerUrl', '/analytics/js/'], ['trackPageView']];
				delete paq[""];
				const keptAfterEmpty = Array.isArray(paq[0]);
				delete paq[0];
				const deleted0 = paq[0] === undefined && paq.length === 2 && Array.isArray(paq[1]);

				// 2. Coinbase: [^] matches any single char including \n, never empty string; [] matches nothing
				const cbRe = /(?:(?:[^][^{}#']*))/;
				const emptyMatch = cbRe.test("");
				const nlMatch = cbRe.exec("\nabc")[0];
				const emptyCls = /[]/.test("a");

				// 3. Lit / lit-html: TaggedTemplateExpression caches template array per call site
				const tag = (strings) => strings;
				function makeTpl() { return tag`hello ${1} world`; }
				const t1 = makeTpl();
				const t2 = makeTpl();
				const tplSame = t1 === t2 && t1.raw === t2.raw && Object.prototype.hasOwnProperty.call(t1, "raw");

				// 4. Bluesky module 517: forward-declared const getter capture
				const mod517 = (function() {
					const e = {};
					Object.defineProperty(e, "GROWTHBOOK_API_HOST", { get: () => I });
					const l = "https://events.bsky.app";
					const I = `${l}/gb`;
					return e.GROWTHBOOK_API_HOST;
				})();

				// 5. Spotify tiny-inflate bit reader pattern
				const st = { source: new Uint8Array([0x05, 0x00, 0xfa, 0xff]), sourceIndex: 0, tag: 0, bitcount: 0 };
				const b0 = (st.bitcount-- || (st.tag = st.source[st.sourceIndex++], st.bitcount = 7), st.tag & 1);
				const nlen = 65535 & ~(256 * st.source[3] + st.source[2]);

				console.log(`${keptAfterEmpty}|${deleted0}|${emptyMatch}|${nlMatch === "\nabc"}|${emptyCls}|${tplSame}|${mod517}|${b0}|${st.bitcount}|${nlen}`);
				"#,
				"array_delete_regex_tpl.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|false|true|false|true|https://events.bsky.app/gb|1|7|5"]
		);
	}

	#[test]
	fn array_string_index_lookup_returns_element() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// Next.js / React 19 Flight path traversal: arr["1"] where key comes from path.split(":")
				const tree = { children: [{ props: { id: "a" } }, { props: { id: "b" } }] };
				const path = "children:1:props:id".split(":");
				let cur = tree;
				for (const seg of path) {
					if (!Object.prototype.hasOwnProperty.call(cur, seg)) throw new Error("missing " + seg);
					cur = cur[seg];
				}
				const arr = [10, 20, 30];
				const r0 = arr["0"];
				const r1 = Reflect.get(arr, "1");
				const rOob = arr["5"];
				const rNonCanon = arr["01"];
				const rTrailWs = arr["1 "];
				console.log(`${cur}|${r0}|${r1}|${rOob}|${rNonCanon}|${rTrailWs}`);
				"#,
				"array_string_index_lookup.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["b|10|20|undefined|undefined|undefined"]);
	}

	#[test]
	fn date_parse_accepts_utc_gmt_lowercase_t_z_and_slash_dates() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const d1 = new Date("2026-12-25T12:30:00Z");
				const d2 = new Date(d1.toString());
				const d3 = new Date("2026-12-25t12:30:00z");
				const d4 = new Date("2026-12-25 12:30:00 GMT");
				const d5 = new Date("2026/12/25");
				const bad = new Date("2026-12-25 garbage");
				console.log(`${d2.getTime() === d1.getTime()}|${d3.getTime() === d1.getTime()}|${d4.getTime() === d1.getTime()}|${d5.getUTCFullYear()}-${d5.getUTCMonth() + 1}-${d5.getUTCDate()}|${Number.isNaN(bad.getTime())}`);
				"#,
				"date_parse_variants.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true|2026-12-25|true"]);
	}

	#[test]
	fn object_spread_collects_nested_closures_and_array_destructure_materializes_iterables() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. 8+ sites (tailwindcss.com, clerk.com, etc.): closure inside { ...expr }
				let factor = 10;
				const t = [1, 2];
				const o = { ...t.map(x => x * factor) };
				const f = { ...t.filter(x => x > 1) };
				let seen = 0;
				({ ...t.forEach(x => { seen += x; }) });

				// 2. 5+ sites (nextjs.org, vercel.com, supabase.com): array destructuring of Map.entries() / Set
				const m = new Map([[99, 3], [100, 4]]);
				const [[k0, v0], [k1, v1]] = m.entries();
				let s0, s1;
				[s0, s1] = new Set(["a", "b"]);
				const [first, ...rest] = new Set([7, 8, 9]);

				console.log(`${o[0]},${o[1]}|${f[0]}|${seen}|${k0}:${v0},${k1}:${v1}|${s0},${s1}|${first}:${rest.join(",")}`);
				"#,
				"spread_closure_and_iter_destructure.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["10,20|2|3|99:3,100:4|a,b|7:8,9"]
		);
	}

	#[test]
	fn async_and_generator_bind_destructured_and_default_params() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// bun.sh / bsky.app / scientificamerican.com: async/gen complex params
				async function p({ page: f, App: N, routes: M, redirects: O = [42] }) {
					return `${typeof f}|${typeof N}|${M.length}|${O[0]}`;
				}
				const arrowAsync = async ([a, b = 9], { x = 7 } = {}) => `${a},${b},${x}`;
				function* gen({ a, b = 5 }) {
					yield a + b;
				}
				const ovf = [10, 20]["4294967296"];
				const badTz = Number.isNaN(new Date("2026-12-25 12:30:00 UXX").getTime());
				let out = "";
				p({ page: {}, App: function(){}, routes: [1, 2] }).then(r1 => {
					arrowAsync([3]).then(r2 => {
						const g = gen({ a: 4 }).next().value;
						out = `${r1}::${r2}::${g}::${ovf}::${badTz}`;
						console.log(out);
					});
				});
				"#,
				"async_gen_complex_params.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["object|function|2|42::3,9,7::9::undefined::true"]
		);
	}

	#[test]
	fn date_now_returns_wall_clock_epoch_even_when_rw_now_ms_is_monotonic() {
		unsafe extern "C" {
			fn malloc(size: usize) -> *mut std::ffi::c_void;
		}
		unsafe extern "C" fn fake_monotonic_now(
			_ud: *mut std::ffi::c_void,
			_a0: *const u8,
			_a0_len: usize,
			_a1: *const u8,
			_a1_len: usize,
			out_json: *mut *mut u8,
			out_len: *mut usize,
		) -> i32 {
			let s = b"42.5";
			let buf = unsafe { malloc(s.len()) as *mut u8 };
			unsafe {
				std::ptr::copy_nonoverlapping(s.as_ptr(), buf, s.len());
				*out_json = buf;
				*out_len = s.len();
			}
			0
		}
		let mut bindings = Js2wasmHostBindings::default();
		bindings.rw_now_ms = Some(fake_monotonic_now);
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		sess.set_bindings(bindings);
		let rc = sess
			.eval(
				r#"
				const perfNow = __rw_now_ms();
				const wallNow = Date.now();
				const dNow = new Date().getUTCFullYear();
				console.log(`${perfNow === 42.5}|${wallNow > 1700000000000}|${dNow >= 2024}`);
				"#,
				"date_now_epoch.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["true|true|true"]);
	}

	#[test]
	fn regexp_legacy_static_captures_and_context_properties() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const before = [RegExp.$1, RegExp.lastMatch, RegExp.input].join(",");
				const ua = "Mozilla/5.0 Chrome/136.0.0.0 Safari/537.36";
				ua.match(new RegExp("Chrome.([0-9.]+)", "i"));
				const chromeVer = parseFloat(RegExp.$1);
				const fullv = RegExp.$1;
				const lm = RegExp.lastMatch;
				const amp = RegExp["$&"];
				const inp = RegExp.input === ua && RegExp["$_"] === ua;
				const left = RegExp.leftContext;
				const right = RegExp.rightContext;

				// Failed match must preserve previous RegExp.$1
				/NO_SUCH_TOKEN/.test("abc");
				const afterFail = RegExp.$1;

				// Multiple captures, optional unmatched group, lastParen, and lookahead
				/(a)(b)?(c)(?=d)/.exec("xxacdyy");
				const multi = [RegExp.$1, RegExp.$2, RegExp.$3, RegExp.$4, RegExp.lastParen, RegExp["$+"], RegExp["$`"], RegExp["$'"]].join("|");

				// String.prototype.replace and search also update RegExp.$1
				"foo-42-bar".replace(/-(\d+)-/, "X");
				const fromReplace = RegExp.$1;
				"ver=99".search(/=(\d+)/);
				const fromSearch = RegExp.$1;

				console.log([before, chromeVer, fullv, lm, amp, inp, left, right, afterFail, multi, fromReplace, fromSearch].join(" :: "));
				"#,
				"regexp_legacy_statics.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec![
				",, :: 136 :: 136.0.0.0 :: Chrome/136.0.0.0 :: Chrome/136.0.0.0 :: true :: Mozilla/5.0  ::  Safari/537.36 :: 136.0.0.0 :: a||c||c|c|xx|dyy :: 42 :: 99"
			]
		);
	}

	#[test]
	fn method_fastpath_fallback_throws_typeerror_on_non_callable_and_regex_ops_stay_linear() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. osano.js pattern: calling Date.prototype.getTime() on a number throws TypeError
				let caught = "";
				try {
					(12345).getTime();
				} catch (e) {
					caught = e.name;
				}
				// Custom object with callable getTime still works
				const custom = { getTime() { return 777; } };
				const customRes = custom.getTime();

				// 2. O(N) String.prototype.replace with regex + callback and cached bytecode
				const re = /&([a-z]+);/g;
				const big = "x&quot;y&amp;z".repeat(1500);
				const out1 = big.replace(re, (_, name) => name === "quot" ? '"' : "&");
				const out2 = "a&lt;b".replace(re, "[$1]");

				// 3. Tight RegExp.prototype.test loop reuses scratch l_caps without breaking RegExp.$1
				const pre = /^data-purecounter-(.+)$/;
				let hits = 0;
				for (let i = 0; i < 2000; i++) {
					if (pre.test(i % 2 === 0 ? "data-purecounter-end" : "class")) hits++;
				}
				const lastCap = RegExp.$1;

				// 4. RegExp.lastParen is empty when highest-numbered group did not participate
				/(a)(b)?/.exec("a");
				const lpUnmatched = RegExp.lastParen;

				// 5. Inline fn.bind() sets HEAP_TAG_BOUND_CLOSURE so `new (fn.bind(...))()` unwraps [[BoundTargetFunction]]
				function C(x) { this.x = x; }
				C.prototype.tag = 1;
				const b = new (C.bind(null, '#5865f2'))();

				// 6. Google xjs pattern: Symbol key on Array uses expando, does NOT clobber/read a[0]
				const sym = Symbol.for("jas");
				const arr = [1, 2, 3];
				arr[sym] = 64;
				const arrOk = arr[0] === 1 && arr[sym] === 64;

				// 7. Kaggle Babel spread pattern: Map.prototype.entries()[Symbol.iterator] returns self
				const m = new Map([["a", 1], ["b", 2]]);
				const it = m.entries();
				const hasSymIter = typeof it[Symbol.iterator] === "function" && it[Symbol.iterator]() === it;
				const spreadPairs = [...it].map(([k, v]) => `${k}:${v}`).join(",");

				// 8. Backward UTF-8 cursor walk in fn_str_u16_to_byte (non-ASCII + surrogate pair)
				const s = "é" + "x".repeat(200) + "😀" + "abcdef";
				const endSlice = s.slice(205, 209);
				const backSlice1 = s.slice(203, 206);
				const backSlice2 = s.slice(200, 203);

				// 9. Spread arguments in `new C(...args)` (chroma.js 2.6.0 pattern)
				class SC { constructor(...a) { this.a = a; } }
				const sargs = ['#F1F4FA', 2, 3, 4, 5, 6, 7];
				const sc = new SC(...sargs);
				const scOk = sc.a.length === 7 && sc.a[0] === '#F1F4FA' && sc.a[6] === 7;

				console.log([caught, customRes, out1.length, out1.slice(0, 5), out2, hits, lastCap, lpUnmatched, b.x, b.tag, arrOk, hasSymIter, spreadPairs, endSlice, backSlice1, backSlice2, scOk].join("|"));
				"#,
				"osano_and_linear_regex.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["TypeError|777|7500|x\"y&z|a[lt]b|1000|end||#5865f2|1|true|true|a:1,b:2|cdef|abc|x😀|true"]
		);
	}

	#[test]
	fn for_statement_separates_head_and_body_lexical_scopes() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. LaunchDarkly cloneExcluding pattern (confluent.io):
				// f.init has a closure capturing parameter `e` while f.body declares `const e = n.pop()`.
				function cloneExcluding(e) {
					const n = [];
					const out = [];
					for (n.push(...Object.keys(e).map(k => ({ k, s: e }))); n.length; ) {
						const e = n.pop();
						out.push(e.k + "=" + e.s[e.k]);
					}
					return out.sort().join(",");
				}

				// 2. Per-iteration closure capture in both head (`let i`) and body (`const v`) still works.
				const fns = [];
				for (let i = 0; i < 3; i++) {
					const v = i * 10;
					fns.push(() => i + ":" + v);
				}
				const capRes = fns.map(fn => fn()).join(",");

				console.log(cloneExcluding({ a: 1, b: 2 }) + " | " + capRes);
				"#,
				"for_stmt_lex_scope.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["a=1,b=2 | 0:0,1:10,2:20"]);
	}

	#[test]
	fn spread_member_calls_and_destructured_rest_params() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. Chroma.js 2.6.0 pattern (elastic.co / opentelemetry.io):
				// obj.test(...args) must NOT hit the non-spread fast path and pass undefined.
				const obj = { test: (a, ...b) => `${a}:${b.join(",")}` };
				const args = ['#F1F4FA', 1, 2];
				const r1 = obj.test(...args);
				const r2 = Math.max(...[3, 9, 4]);
				const r3 = String.fromCharCode(...[65, 66, 67]);

				// 2. Twilio / Segment / CNCF TrustArc wrapper pattern:
				// (...[e]) => destructured rest parameter must bind local `e`, not outer `e`.
				const e = { wrong: true };
				const f = (...[e]) => e.getCategories();
				const r4 = f({ getCategories: () => 42 });

				// 3. Async function with destructured rest parameter + leading param.
				globalThis.asyncRes = 0;
				const af = async (prefix, ...[{ x, y }]) => prefix + x + y;
				af(10, { x: 20, y: 30 }).then(v => { globalThis.asyncRes = v; });

				console.log([r1, r2, r3, r4].join("|"));
				"#,
				"spread_and_rest_destructure.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let _ = sess.drain_promises();
		let rc2 = sess.eval("console.log(globalThis.asyncRes);", "check_async.js").expect("eval2");
		assert_eq!(rc2, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["#F1F4FA:1,2|9|ABC|42", "60"]);
	}

	#[test]
	fn string_and_typed_array_symbol_and_nan_keys_do_not_coerce_to_zero() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// HashiCorp / Joi pattern: "required"[Symbol.for("@hapi/joi/schema")] must be undefined, not "r"
				const sym = Symbol.for("@hapi/joi/schema");
				const s = "required";
				const sSym = s[sym];
				const sNan = s[NaN];
				const sFrac = s[1.5];
				const sZero = s[0];

				// TypedArray Symbol & NaN keys must not trap in i32.trunc_f64_s(NaN)
				const ta = new Uint8Array([10, 20, 30]);
				ta[sym] = 99;
				const taSym = ta[sym];
				const taNan = ta[NaN];
				const taZero = ta[0];

				console.log([String(sSym), String(sNan), String(sFrac), sZero, taSym, String(taNan), taZero].join("|"));
				"#,
				"str_ta_sym_nan_keys.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["undefined|undefined|undefined|r|99|undefined|10"]
		);
	}

	#[test]
	fn class_static_block_sees_prototype_and_proxy_has_own_property_unwraps_target() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. ICANN Angular pattern: static {} runs with this.prototype and prototype.constructor already set
				let protoKeys = [];
				let ctorMatches = false;
				class Base {
					baseMethod() { return 1; }
				}
				class A extends Base {
					m() { return 2; }
					static {
						protoKeys = Object.getOwnPropertyNames(this.prototype).sort();
						ctorMatches = this.prototype.constructor === this;
					}
				}

				// 2. Caniuse MobX pattern: Object.prototype.hasOwnProperty.call(proxy, sym) must unwrap [[ProxyTarget]]
				// so Ir(proxy) does not re-wrap proxy with `this.target_ = proxy` and cause infinite Proxy.get recursion!
				const sym = Symbol("mobx administration");
				const target = {};
				const adm = {
					target_: target,
					get_(k) { return this.target_[k]; }
				};
				Object.defineProperty(target, sym, { value: adm, configurable: true, writable: true });
				const proxy = new Proxy(target, {
					get(e, t) { return e[sym].get_(t); }
				});
				const hasOwnOnProxy = Object.prototype.hasOwnProperty.call(proxy, sym);
				const hasOwnMissing = Object.prototype.hasOwnProperty.call(proxy, "missing");
				// Simulate Ir(proxy): must see sym as own property and NOT overwrite target_ with proxy
				function Ir(e) {
					if (Object.prototype.hasOwnProperty.call(e, sym)) return e;
					Object.defineProperty(e, sym, { value: { target_: e, get_(k) { return this.target_[k]; } } });
					return e;
				}
				target.baselineDataLoaded = false;
				const checked = Ir(proxy);
				const readVal = checked.baselineDataLoaded;

				console.log([protoKeys.join(","), ctorMatches, hasOwnOnProxy, hasOwnMissing, readVal].join("|"));
				"#,
				"static_block_and_mobx_proxy.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["constructor,m|true|true|false|false"]
		);
	}

	#[test]
	fn boxed_primitives_class_decl_static_block_and_symbol_key_enumeration() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. jQuery 1.8.2 Sizzle bh(a,b) repro: new String(x) via dynamic callee q = String
				var q = String, h = "div", W_TAG = /^([-\w*]+)/, iters = 0, tok = null;
				while (h) {
					if (++iters > 5) throw new Error("Sizzle loop");
					var d = W_TAG.exec(h);
					if (d) {
						tok = new q(d.shift());
						h = h.slice(tok.length);
					}
					if (!tok) break;
				}
				const s = new String("div");
				const sKeys = Object.keys(s).join(",");
				const bT = new Boolean(true);
				const bF = new Boolean(false);
				const n42 = new Number(42);
				const n0 = new Number();

				// 2. ICANN Angular pattern: ClassDeclaration outer binding `Sub` visible inside `static {}`
				let subCtorOk = false;
				let subProtoKeys = "";
				class Base2 {}
				class Sub2 extends Base2 {
					m() {}
					static {
						subCtorOk = Sub2.prototype.constructor === Sub2;
						subProtoKeys = Object.getOwnPropertyNames(Sub2.prototype).sort().join(",");
					}
				}

				// 3. Caniuse MobX makeAutoObservable pattern: Object.getOwnPropertyNames / Reflect.ownKeys / Object.keys
				// must NEVER return stringified "Symbol(...)" keys (which caused MobX to overwrite target[z] with Ur(z).get!)
				const z = Symbol("mobx administration");
				const target = { a: 1 };
				Object.defineProperty(target, z, { value: { ok: true }, enumerable: false, configurable: true, writable: true });
				const ownNames = Object.getOwnPropertyNames(target).join(",");
				const reflKeys = Reflect.ownKeys(target).join(",");
				const objKeys = Object.keys(target).join(",");
				const jsonStr = JSON.stringify(target);

				console.log([
					iters,
					h,
					typeof tok,
					tok.length,
					tok[0] + tok[1] + tok[2],
					tok.toString(),
					tok.valueOf(),
					"" + tok,
					sKeys,
					bT.valueOf(),
					bT.toString(),
					bF.valueOf(),
					bF.toString(),
					n42.valueOf(),
					n42.toString(16),
					+n42,
					n0.valueOf(),
					subCtorOk,
					subProtoKeys,
					ownNames,
					reflKeys,
					objKeys,
					jsonStr,
					target[z].ok
				].join("|"));
				"#,
				"boxed_prim_static_sym.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["1||object|3|div|div|div|div|0,1,2|true|true|false|false|42|2a|42|0|true|constructor,m|a|a|a|{\"a\":1}|true"]
		);
	}

	#[test]
	fn reflect_construct_sets_new_target_super_and_bound_ctor() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. Direct Reflect.construct(Base, [], Sub) -> new.target === Sub & instanceof Sub
				class Base {
					constructor(v) {
						this.nt = new.target;
						this.v = v;
					}
				}
				class Sub extends Base {
					constructor(v) {
						super(v);
						this.sub = true;
					}
				}
				const x = Reflect.construct(Base, [7], Sub);

				// 2. Custom element upgrade pattern: Reflect.construct(Sub, [], Sub) with Babel _classCallCheck
				function _classCallCheck(inst, Ctor) {
					if (!(inst instanceof Ctor)) throw new TypeError("Cannot call a class as a function");
				}
				class BridgeEl {
					constructor() {
						this.bridgeNt = new.target;
					}
				}
				class MyEl extends BridgeEl {
					constructor() {
						super();
						_classCallCheck(this, MyEl);
						this.upgraded = true;
					}
				}
				const el = Reflect.construct(MyEl, [], MyEl);

				// 3. Bound constructor with Reflect.construct
				function Pair(a, b) {
					this.sum = a + b;
					this.nt = new.target;
				}
				const BoundPair = Pair.bind({ ignored: true }, 10);
				const p = Reflect.construct(BoundPair, [32]);

				console.log([
					x.nt === Sub,
					x instanceof Sub,
					x.v,
					el.bridgeNt === MyEl,
					el instanceof MyEl,
					el.upgraded,
					p.sum,
					p instanceof Pair,
					p.nt === BoundPair
				].join("|"));
				"#,
				"reflect_construct.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|7|true|true|true|42|true|true"]
		);
	}

	#[test]
	fn class_static_block_before_method_sees_prototype_methods() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// OWID mobx-react observer decorator pattern: static {} runs BEFORE render() in source order
				let okRender = false;
				let okStatic = false;
				let order = [];
				const C = class {
					static {
						okRender = typeof this.prototype.render === "function";
						okStatic = typeof this.helper === "function" && this.helper() === 99;
						order.push("static1");
					}
					static field = (order.push("field"), 42);
					render() { return 1; }
					static helper() { return 99; }
				};
				console.log([okRender, okStatic, C.field, new C().render(), order.join(",")].join("|"));
				"#,
				"class_static_before_method.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|42|1|static1,field"]
		);
	}

	#[test]
	fn regex_char_class_hex_unicode_escape_ranges() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// CookieYes banner.js (roadmap.sh): [\u0000- ] / [\x00- ] / [\u0009-!] / [\u{0}- ]
				const r1 = new RegExp('[\\u0000- ]');
				const r2 = new RegExp('[\\x00- ]');
				const r3 = new RegExp('[\\u0009-!]');
				const r4 = new RegExp('[\\u{0}- ]', 'u');
				const r5 = new RegExp('[\\u0000- \\u007f"\'<>`]', 'g');
				const r6 = new RegExp('j[\\u0000- ]*a[\\u0000- ]*v[\\u0000- ]*a:', 'i');
				const rFull = new RegExp([
					'<(?:script|iframe|object|embed|base|meta|link|noscript|template|math)\\b',
					'[\\s/"\']on[a-z]+\\s*=',
					'&#',
					'&colon;',
					'&tab;',
					'&newline;',
					'j[\\u0000- ]*a[\\u0000- ]*v[\\u0000- ]*a[\\u0000- ]*s[\\u0000- ]*c[\\u0000- ]*r[\\u0000- ]*i[\\u0000- ]*p[\\u0000- ]*t[\\u0000- ]*:',
					'v[\\u0000- ]*b[\\u0000- ]*s[\\u0000- ]*c[\\u0000- ]*r[\\u0000- ]*i[\\u0000- ]*p[\\u0000- ]*t[\\u0000- ]*:',
					'd[\\u0000- ]*a[\\u0000- ]*t[\\u0000- ]*a[\\u0000- ]*:(?!image/)'
				].join('|'), 'i');
				// Invalid reversed literal range must still throw SyntaxError
				let badThrew = false;
				try {
					new RegExp('[z-a]');
				} catch (e) {
					badThrew = e instanceof SyntaxError;
				}
				console.log([
					r1.test(' '),
					r2.test(' '),
					r3.test('!'),
					r4 instanceof RegExp,
					r5.test('<'),
					r6.test('j a v a:'),
					rFull.test('<script>'),
					rFull.test('j a v a s c r i p t :'),
					badThrew
				].join('|'));
				"#,
				"regex_hex_escape_ranges.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|true|true|true|true|true|true|true"]
		);
	}

	#[test]
	fn source_url_extraction_ignores_string_literals_and_oom_poison_halts_session() {
		// 1. Valid trailing sourceURL comment line
		assert_eq!(
			extract_source_url("return 1;\n//# sourceURL=https://example.com/app.js\n"),
			Some("https://example.com/app.js")
		);
		assert_eq!(
			extract_source_url("  //@ sourceURL=chunk-1.js  \r\n"),
			Some("chunk-1.js")
		);
		// 2. Lodash _.template string literal containing "//# sourceURL=" must NOT match
		let lodash_like = "var source = sourceURL ? '//# sourceURL=' + sourceURL + '\\n' : ''; return source;";
		assert_eq!(extract_source_url(lodash_like), None);
		// 3. Overlong (>512) or whitespace/quote-bearing values must be rejected
		let long_url = format!("//# sourceURL={}", "a".repeat(513));
		assert_eq!(extract_source_url(&long_url), None);
		assert_eq!(extract_source_url("//# sourceURL=foo bar.js"), None);
		assert_eq!(extract_source_url("//# sourceURL=\"quoted.js\""), None);

		// 4. OOM-cap poisons session so subsequent call_global / drain_promises / step_coros halt silently
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				globalThis.__hits = 0;
				globalThis.__on_tick = function() { globalThis.__hits++; return globalThis.__hits; };
				"#,
				"oom_poison_test.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.call_global("__on_tick", "[]").unwrap(), "1");
		assert!(!sess.is_oom_poisoned());
		// Trigger rt_memory_grow past mem_max_pages directly
		let max_pages = sess.vmctx.mem_max_pages;
		let grown = unsafe {
			runtime::rt_memory_grow(sess.vmctx_mut_ptr(), (max_pages + 1) as i32)
		};
		assert_eq!(grown, -1);
		assert!(sess.is_oom_poisoned());
		// Further calls / pumps must halt immediately without running guest JS
		assert_eq!(sess.call_global("__on_tick", "[]").unwrap(), "undefined");
		assert_eq!(sess.drain_promises(), 0);
		assert_eq!(sess.step_coros(), 0);
		assert_eq!(sess.next_coro_wait_ms(), None);
	}

	#[test]
	fn proxy_get_own_prop_desc_and_named_node_map_repro() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function parseArrayIndex(prop) {
					if (typeof prop !== 'string' || prop.length === 0) return -1;
					const n = Number(prop);
					if (Number.isInteger(n) && n >= 0 && String(n) === prop) return n;
					return -1;
				}
				class FakeNamedNodeMap {
					constructor(list) {
						this._list = list;
						return new Proxy(this, {
							get(target, prop, receiver) {
								const idx = parseArrayIndex(prop);
								if (idx >= 0) return target.item(idx) ?? undefined;
								if (typeof prop === 'string' && !(prop in target)) {
									const named = target.getNamedItem(prop);
									if (named !== null) return named;
								}
								return Reflect.get(target, prop, receiver);
							},
							getOwnPropertyDescriptor(target, prop) {
								const idx = parseArrayIndex(prop);
								if (idx >= 0) {
									const item = target.item(idx);
									if (item !== null) {
										return { value: item, writable: false, enumerable: true, configurable: true };
									}
								}
								return Reflect.getOwnPropertyDescriptor(target, prop);
							}
						});
					}
					get length() { return this._list.length; }
					item(i) { return i >= 0 && i < this._list.length ? this._list[i] : null; }
					getNamedItem(name) {
						for (const a of this._list) if (a.name === name) return a;
						return null;
					}
				}
				const s = new FakeNamedNodeMap([{ name: 'data-locale', value: 'en' }]);
				const found = [];
				for (let i = s.length; i--; ) {
					if (s[i]) found.push(s[i].name + '=' + s[i].value);
				}
				const d0 = Object.getOwnPropertyDescriptor(s, '0');
				const rd0 = Reflect.getOwnPropertyDescriptor(s, '0');
				// Proxy without getOwnPropertyDescriptor trap must delegate to target
				const plainTarget = { x: 42 };
				const passthrough = new Proxy(plainTarget, {});
				const dp = Object.getOwnPropertyDescriptor(passthrough, 'x');
				console.log([
					s.length,
					typeof s[0],
					s[0].name,
					s[0].value,
					found.join(','),
					d0 && d0.value && d0.value.name,
					rd0 && rd0.enumerable,
					dp && dp.value
				].join('|'));
				"#,
				"proxy_gopd_nnm.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["1|object|data-locale|en|data-locale=en|data-locale|true|42"]
		);
	}

	#[test]
	fn spread_call_overflow_args_push_splice_call_super() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function check(name, arr, expectedLen) {
					if (arr.length !== expectedLen) {
						throw new Error(name + " len=" + arr.length + " expected=" + expectedLen);
					}
					for (let i = 0; i < expectedLen; i++) {
						if (arr[i] !== i) {
							throw new Error(name + " [" + i + "]=" + arr[i]);
						}
					}
				}
				class Base {
					constructor(...args) {
						this.args = args;
					}
				}
				class Sub extends Base {
					constructor(m) {
						super(...m);
					}
				}
				function collect(...args) {
					return args;
				}
				const lens = [0, 1, 6, 7, 31, 100];
				const out = [];
				for (const n of lens) {
					const m = Array.from({ length: n }, (_, i) => i);
					const a = [];
					a.push(...m);
					check("push(" + n + ")", a, n);
					const b = [];
					b.splice(0, 0, ...m);
					check("splice(" + n + ")", b, n);
					const c = collect(...m);
					check("call(" + n + ")", c, n);
					const d = collect.call(null, ...m);
					check("fn.call(" + n + ")", d, n);
					const e = new Sub(m).args;
					check("super(" + n + ")", e, n);
					out.push(a.length + ":" + b.length + ":" + c.length + ":" + d.length + ":" + e.length);
				}
				console.log(out.join("|"));
				"#,
				"spread_overflow.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["0:0:0:0:0|1:1:1:1:1|6:6:6:6:6|7:7:7:7:7|31:31:31:31:31|100:100:100:100:100"]
		);
	}

	#[test]
	fn custom_symbol_iterator_map_set_promise_and_zustand_shallow() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// Plain-JS-object [Symbol.iterator] polyfill matching rw_bootstrap.js:446-460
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

				// 1. new Map([true, undefined].entries())
				const m = new Map([true, undefined].entries());
				const mEntries = [];
				for (const [k, v] of m) {
					mEntries.push(String(k) + "=" + String(v));
				}

				// 2. Zustand-style shallow(a, b)
				const shallowEntries = (e, t) => {
					const r = e instanceof Map ? e : new Map(e.entries());
					const n = t instanceof Map ? t : new Map(t.entries());
					if (r.size !== n.size) return false;
					for (const [k, v] of r) {
						if (!n.has(k) || !Object.is(v, n.get(k))) return false;
					}
					return true;
				};
				const sDiff = shallowEntries([true, undefined], [false, undefined]);
				const sSame = shallowEntries([false, undefined], [false, undefined]);

				// 3. Custom iterable helper
				function makeCustomIterable(items) {
					return {
						[Symbol.iterator]() {
							let i = 0;
							return {
								next() {
									if (i < items.length) return { value: items[i++], done: false };
									return { value: undefined, done: true };
								},
								[Symbol.iterator]() {
									return this;
								},
							};
						},
					};
				}

				// new Set(customIterable)
				const s = new Set(makeCustomIterable(["a", "b", "a", "c"]));
				const setSummary = s.size + ":" + s.has("a") + "," + s.has("b") + "," + s.has("c") + "," + s.has("d");

				// new AggregateError(customIterable, "boom")
				const agg = new AggregateError(makeCustomIterable(["e1", "e2"]), "boom");
				const aggSummary = agg.errors.length + ":" + agg.errors.join(",");

				// Promise.all / race / allSettled / any with customIterable
				const pOut = [];
				Promise.all(makeCustomIterable([Promise.resolve(10), 20]))
					.then(vals => pOut.push("all=" + vals.join(",")));
				Promise.race(makeCustomIterable([Promise.resolve("win"), Promise.resolve("lose")]))
					.then(v => pOut.push("race=" + v));
				Promise.allSettled(makeCustomIterable([Promise.resolve(7), Promise.reject("no")]))
					.then(rs => pOut.push("settled=" + rs.map(r => r.status + ":" + (r.status === "fulfilled" ? r.value : r.reason)).join(",")));
				Promise.any(makeCustomIterable([Promise.reject("r1"), Promise.resolve("ok")]))
					.then(v => pOut.push("any=" + v));

				globalThis.dumpCustomIter = () => {
					console.log([
						"map=" + m.size + ":" + mEntries.join(","),
						"shallow=" + sDiff + "," + sSame,
						"set=" + setSummary,
						"agg=" + aggSummary,
						pOut.join(";"),
					].join("|"));
				};
				"#,
				"custom_iter_ext.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let rc2 = sess.eval("dumpCustomIter();", "dump.js").expect("dump");
		assert_eq!(rc2, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec![
				"map=2:0=true,1=undefined|shallow=false,true|set=3:true,true,true,false|agg=2:e1,e2|all=10,20;race=win;settled=fulfilled:7,rejected:no;any=ok"
			]
		);
	}

	#[test]
	fn object_is_frozen_and_is_sealed_tag_checks() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const cases = [
					["arr", []],
					["obj", {}],
					["fn", function () {}],
					["ta", new Uint8Array(1)],
					["num", 42],
					["str", "x"],
					["null", null],
					["undef", undefined],
					["sym", Symbol()],
					["bi", 1n],
				];
				const isFrozenFn = Object.isFrozen;
				const isSealedFn = Object.isSealed;
				const isExtFn = Object.isExtensible;
				const inlineOut = [];
				const closureOut = [];
				for (const [label, v] of cases) {
					const f1 = Object.isFrozen(v);
					const s1 = Object.isSealed(v);
					const e1 = Object.isExtensible(v);
					const f2 = isFrozenFn(v);
					const s2 = isSealedFn(v);
					const e2 = isExtFn(v);
					if (f1 !== !e1 || s1 !== !e1 || f2 !== !e2 || s2 !== !e2 || f1 !== f2 || s1 !== s2) {
						throw new Error("mismatch for " + label + ": " + [f1, s1, e1, f2, s2, e2].join(","));
					}
					inlineOut.push(label + "=" + f1 + "/" + s1);
					closureOut.push(label + "=" + f2 + "/" + s2);
				}
				console.log(inlineOut.join(","));
				console.log(closureOut.join(","));
				"#,
				"object_is_frozen_sealed.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let expected = "arr=false/false,obj=false/false,fn=false/false,ta=false/false,num=true/true,str=true/true,null=true/true,undef=true/true,sym=true/true,bi=true/true";
		assert_eq!(sess.take_logs(), vec![expected, expected]);
	}

	#[test]
	fn async_for_let_shadows_outer_async_function() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				async function p(e) {
					for (let p = 0;; p++) {
						try {
							return await e(p);
						} catch (s) {
							if (p >= 1) throw s;
						}
					}
				}
				async function q(items) {
					let sum = 0;
					for (let q of items) {
						sum += await Promise.resolve(q);
					}
					return sum;
				}
				const out = [];
				const p1 = p(async (attempt) => {
					if (attempt === 0) throw new Error("retry");
					return "ok1:" + attempt;
				});
				out.push("after1=" + typeof p);
				const p2 = p(async (attempt) => "ok2:" + attempt);
				out.push("after2=" + typeof p);
				const q1 = q([10, 20]);
				out.push("afterQ1=" + typeof q);
				const q2 = q([3, 4]);
				out.push("afterQ2=" + typeof q);
				Promise.all([p1, p2, q1, q2]).then((vals) => {
					out.push("vals=" + vals.join(","));
				});
				globalThis.dumpShadow = () => {
					console.log(out.join("|"));
				};
				"#,
				"async_for_let_shadow.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let rc2 = sess.eval("dumpShadow();", "dump.js").expect("dump");
		assert_eq!(rc2, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["after1=function|after2=function|afterQ1=function|afterQ2=function|vals=ok1:1,ok2:0,30,7"]
		);
	}

	#[test]
	fn tagged_template_nested_closures() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const tag = (s, ...v) => v;
				const r = tag`a${() => tag`b${() => 42}`}c`;
				console.log("res=" + (r[0]()[0]() === 42) + ":" + r[0]()[0]());
				const outer = 10;
				const mk = (x) => tag`x${() => tag`y${() => outer + x}`}`;
				console.log("cap=" + mk(32)[0]()[0]());
				"#,
				"tagged_template_closures.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(sess.take_logs(), vec!["res=true:42", "cap=42"]);
	}

	#[test]
	fn async_for_let_shadows_outer_local() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const out = [];
				const f1 = async () => {
					let e = false;
					for (let e of [() => Promise.resolve(true)]) {
						if (!await e()) return 'FAIL';
					}
					return e;
				};
				const f2 = async (e) => {
					for (let e of [1, 2]) {
						await Promise.resolve(e);
					}
					return e;
				};
				const f3 = async () => {
					let e = "outer";
					let seen = [];
					for (let e = 0; e < 2; e++) {
						const cap = () => e;
						await Promise.resolve();
						seen.push(cap());
					}
					return e + ":" + seen.join(",");
				};
				const f4 = async () => {
					let e = "root";
					let trace = [];
					for (let e of ["a", "b"]) {
						for (let e of [1, 2]) {
							trace.push(await Promise.resolve(e));
						}
						trace.push(await Promise.resolve(e));
					}
					return e + "|" + trace.join(",");
				};
				Promise.all([f1(), f2("param"), f3(), f4()]).then((vals) => {
					out.push(vals.map((v) => typeof v + ":" + String(v)).join(" | "));
				});
				globalThis.dumpShadowLocal = () => {
					console.log(out.join("\n"));
				};
				"#,
				"async_for_let_shadow_local.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		let rc2 = sess.eval("dumpShadowLocal();", "dump.js").expect("dump");
		assert_eq!(rc2, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["boolean:false | string:param | string:outer:0,1 | string:root|1,2,a,1,2,b"]
		);
	}

	#[test]
	fn super_method_spread_and_overflow_args() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. YouTube M3.publish exact pattern:
				//    for (b = [b]; b.length;) c = super.publish(a, ...b.shift())
				class BasePub {
					constructor(tag) {
						this.tag = tag;
						this.received = [];
					}
					publish(a, ...rest) {
						this.received.push([this.tag, a, ...rest]);
						return this.tag + ":" + a + ":" + rest.join(",");
					}
				}
				class SubPub extends BasePub {
					constructor(tag) {
						super(tag);
						this.iters = 0;
					}
					publish(a, ...b) {
						let c;
						for (b = [b]; b.length;) {
							this.iters++;
							if (this.iters > 5) throw new Error("infinite loop in super.publish");
							c = super.publish(a, ...b.shift());
						}
						return c;
					}
				}
				const pub = new SubPub("yt");
				const pubRet = pub.publish("ev", "x", 2, true);
				if (pub.iters !== 1) throw new Error("expected 1 iter, got " + pub.iters);
				if (pubRet !== "yt:ev:x,2,true") throw new Error("bad pubRet=" + pubRet);
				if (pub.received.length !== 1 || pub.received[0].join("|") !== "yt|ev|x|2|true") {
					throw new Error("bad received=" + JSON.stringify(pub.received));
				}

				// 2. super.method(a, ...rest) for total lengths 0, 1, 6, 7, 15, 40
				//    plus non-Array iterable spread (Set) and non-spread overflow (8 args)
				class BaseMethod {
					constructor(id) {
						this.id = id;
					}
					method(...args) {
						return { self: this.id, args };
					}
				}
				class SubMethod extends BaseMethod {
					callSpreadZero(empty) {
						return super.method(...empty);
					}
					callSpread(a, rest) {
						return super.method(a, ...rest);
					}
					callNonSpread8() {
						return super.method(1, 2, 3, 4, 5, 6, 7, 8);
					}
				}
				const sm = new SubMethod("inst");
				const lens = [0, 1, 6, 7, 15, 40];
				const summary = [];
				for (const n of lens) {
					let res;
					if (n === 0) {
						res = sm.callSpreadZero([]);
					} else {
						const rest = Array.from({ length: n - 1 }, (_, i) => i + 1);
						res = sm.callSpread(0, rest);
					}
					if (res.self !== "inst") throw new Error("lost this for n=" + n);
					if (res.args.length !== n) {
						throw new Error("len mismatch for n=" + n + ": got " + res.args.length);
					}
					for (let i = 0; i < n; i++) {
						if (res.args[i] !== i) {
							throw new Error("arg mismatch for n=" + n + " at " + i + ": " + res.args[i]);
						}
					}
					summary.push(n + ":" + res.args.length);
				}

				// General iterable spread via fn_to_iter_array_ext (Set)
				const setRes = sm.callSpread(0, new Set([1, 2, 3, 4, 5, 6, 7]));
				if (setRes.self !== "inst" || setRes.args.join(",") !== "0,1,2,3,4,5,6,7") {
					throw new Error("set spread failed: " + JSON.stringify(setRes));
				}

				// Non-spread overflow: super.method(1,2,3,4,5,6,7,8)
				const ovfRes = sm.callNonSpread8();
				if (ovfRes.self !== "inst" || ovfRes.args.join(",") !== "1,2,3,4,5,6,7,8") {
					throw new Error("non-spread 8 failed: " + JSON.stringify(ovfRes));
				}

				console.log(pubRet + "|" + pub.iters + "|" + summary.join(",") + "|" + setRes.args.length + "|" + ovfRes.args.join(","));
				"#,
				"super_method_spread.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["yt:ev:x,2,true|1|0:0,1:1,6:6,7:7,15:15,40:40|8|1,2,3,4,5,6,7,8"]
		);
	}

	#[test]
	fn switch_non_final_default_and_promise_expando_props() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function reactSwitch(tag) {
					switch (tag) {
						case 0:
							return "fn";
						case 12:
						default:
							return "default";
						case 31:
						case 19:
							return "list";
						case 13:
							return "suspense";
						case 22:
							return "offscreen";
					}
				}
				function fallthroughDefault(x) {
					const out = [];
					switch (x) {
						case 1:
							out.push("1");
							break;
						default:
							out.push("def");
						case 2:
							out.push("2");
							break;
						case 3:
							out.push("3");
					}
					return out.join(",");
				}
				const order = [];
				function sideEffects(x) {
					switch (x) {
						case (order.push("a"), 1):
							return "A";
						default:
							return "D";
						case (order.push("b"), 2):
							return "B";
						case (order.push("c"), 3):
							return "C";
					}
				}
				const seRes = sideEffects(2);

				const p = Promise.resolve(99);
				p.status = "fulfilled";
				p.value = 99;
				const hasBefore = Object.prototype.hasOwnProperty.call(p, "status");
				const readOk = p.status === "fulfilled" && p.value === 99;
				delete p.status;
				const hasAfter = Object.prototype.hasOwnProperty.call(p, "status");

				console.log([
					reactSwitch(0),
					reactSwitch(12),
					reactSwitch(99),
					reactSwitch(31),
					reactSwitch(19),
					reactSwitch(13),
					reactSwitch(22),
					fallthroughDefault(1),
					fallthroughDefault(2),
					fallthroughDefault(9),
					seRes + ":" + order.join(""),
					hasBefore + "," + readOk + "," + hasAfter + "," + (p.status === undefined),
				].join("|"));
				"#,
				"switch_default_promise_expando.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["fn|default|default|list|list|suspense|offscreen|1|2|def,2|B:ab|true,true,false,true"]
		);
	}

	#[test]
	fn js_call_depth_and_overflow() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function recurse(n) {
					if (n <= 0) return 0;
					return 1 + recurse(n - 1);
				}
				const ok600 = recurse(600);
				let overflowMsg = "";
				try {
					recurse(1100);
				} catch (e) {
					overflowMsg = e.name + ": " + e.message;
				}
				console.log(ok600 + "|" + overflowMsg);
				"#,
				"js_call_depth_and_overflow.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["600|RangeError: Maximum call stack size exceeded"]
		);
	}

	#[test]
	fn array_is_array_unwraps_proxy() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const pArr = new Proxy([], {});
				const pNestedArr = new Proxy(pArr, {});
				const pObj = new Proxy({}, {});
				const fnIsArray = Array.isArray;
				const mapped = [pArr, pNestedArr, pObj, [], {}].map(Array.isArray);
				console.log([
					Array.isArray(pArr),
					Array.isArray(pNestedArr),
					Array.isArray(pObj),
					fnIsArray(pArr),
					fnIsArray(pNestedArr),
					fnIsArray(pObj),
					mapped.join(","),
				].join("|"));
				"#,
				"array_is_array_proxy.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|false|true|true|false|true,true,false,true,false"]
		);
	}

	#[test]
	fn symbol_unique_property_keys() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const s1 = Symbol();
				const s2 = Symbol();
				const sDesc1 = Symbol("prop");
				const sDesc2 = Symbol("prop");
				const obj = { [s1]: "v1", [s2]: "v2", [sDesc1]: "d1" };
				obj[sDesc2] = "d2";

				const arr = [10, 20];
				arr[s1] = "a1";
				arr[s2] = "a2";

				const g1 = Symbol.for("a");
				const g2 = Symbol.for("a");
				obj[g1] = "globalA";

				const inBefore = (s1 in obj) && (s2 in obj);
				delete obj[s1];
				const inAfter = !(s1 in obj) && (s2 in obj);

				console.log([
					obj[s2],
					obj[sDesc1],
					obj[sDesc2],
					arr[s1],
					arr[s2],
					arr[0],
					String(s1),
					String(sDesc1),
					g1 === g2,
					obj[g2],
					inBefore,
					inAfter,
					Object.keys(obj).length,
				].join("|"));
				"#,
				"symbol_unique_prop_keys.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["v2|d1|d2|a1|a2|10|Symbol()|Symbol(prop)|true|globalA|true|true|0"]
		);
	}

	#[test]
	fn array_like_push_and_symbol_descriptors() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. Array.prototype.push.apply and .call (>6 args) on plain array-like object
				const a1 = { length: 0 };
				const r1 = Array.prototype.push.apply(a1, [10, 20, 30]);
				const a2 = { length: 0 };
				const r2 = Array.prototype.push.call(a2, 1, 2, 3, 4, 5, 6, 7, 8);
				const a2Vals = [];
				for (let i = 0; i < a2.length; i++) a2Vals.push(a2[i]);

				// 2. Object.defineProperty / getOwnPropertyDescriptor / Reflect / hasOwn with distinct anonymous Symbol() keys
				const sym1 = Symbol();
				const sym2 = Symbol();
				const obj = {};
				Object.defineProperty(obj, sym1, { value: "first", enumerable: true });
				Object.defineProperty(obj, sym2, { value: "second", enumerable: false });
				const d1 = Object.getOwnPropertyDescriptor(obj, sym1);
				const d2 = Object.getOwnPropertyDescriptor(obj, sym2);
				const rd1 = Reflect.getOwnPropertyDescriptor(obj, sym1);
				const has1 = Object.hasOwn(obj, sym1) && obj.hasOwnProperty(sym2) && Reflect.has(obj, sym1);
				const get1 = Reflect.get(obj, sym1);
				const get2 = Reflect.get(obj, sym2);
				Reflect.set(obj, sym2, "updated");
				const get2After = obj[sym2];
				const del1 = Reflect.deleteProperty(obj, sym1);
				const hasAfterDel = Object.hasOwn(obj, sym1) + ":" + Object.hasOwn(obj, sym2);

				console.log([
					r1,
					a1.length,
					a1[0],
					a1[1],
					a1[2],
					r2,
					a2.length,
					a2Vals.join(","),
					d1 && d1.value,
					d1 && d1.enumerable,
					d2 && d2.value,
					d2 && d2.enumerable,
					rd1 && rd1.value,
					has1,
					get1,
					get2,
					get2After,
					del1,
					hasAfterDel,
				].join("|"));
				"#,
				"array_like_push_and_symbol_descriptors.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["3|3|10|20|30|8|8|1,2,3,4,5,6,7,8|first|true|second|false|first|true|first|second|updated|true|false:true"]
		);
	}

	#[test]
	fn regexp_bounded_quantifier_skip_tail() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				// 1. YouTube trusted-URL regex ({1,63} bounded quantifier backtracking)
				const ytRe = /^https?:\/\/(([A-Za-z0-9-]{1,63}\.)*(googlevideo\.com|youtube\.com)[.]?(:[0-9]+)?\/)/;
				const ytGood1 = ytRe.test("https://rr1---sn-p5qs7nd7.googlevideo.com/videoplayback?expire=1798338492");
				const ytGood2 = ytRe.test("https://www.youtube.com/videoplayback?expire=1");
				const ytBad = ytRe.test("https://evil.example/videoplayback");

				// 2. Greedy bounded quantifier backtracking & boundaries
				const greedyRe = /^[a-z]{2,4}c$/;
				const g1 = greedyRe.test("aac");
				const g2 = greedyRe.test("aaac");
				const g3 = greedyRe.test("aaaac");
				const g4 = greedyRe.test("ac");
				const g5 = greedyRe.test("aaaaac");

				// 3. Lazy bounded quantifier minimal match & lazy backtracking
				const lazyMin = "abcde".match(/^[a-z]{1,5}?/)[0];
				const lazyBack = "aaac".match(/^[a-z]{1,5}?c/)[0];

				// 4. Edge cases: max == min ({3,3}) and max == min + 1 ({2,3} and ?)
				const eqRe = /^[a-z]{3,3}$/;
				const eqOk = eqRe.test("abc") && !eqRe.test("ab") && !eqRe.test("abcd");
				const plus1Re = /^[a-z]{2,3}c$/;
				const p1Ok = plus1Re.test("aac") && plus1Re.test("aaac") && !plus1Re.test("ac") && !plus1Re.test("aaaac");

				console.log([
					ytGood1, ytGood2, ytBad,
					g1, g2, g3, g4, g5,
					lazyMin, lazyBack,
					eqOk, p1Ok,
				].join("|"));
				"#,
				"regexp_bounded_quantifier_skip_tail.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec!["true|true|false|true|true|true|false|false|a|aaac|true|true"]
		);
	}

	#[test]
	fn object_freeze_seal_prevent_extensions_per_object_flags() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				function state(x) {
					return [
						Object.isExtensible(x),
						Object.isSealed(x),
						Object.isFrozen(x),
					].join(",");
				}
				const oFresh = { a: 1 };
				const oPrevEmpty = Object.preventExtensions({});
				const oPrevNonEmpty = Object.preventExtensions({ a: 1 });
				const oSealEmpty = Object.seal({});
				const oSealNonEmpty = Object.seal({ a: 1 });
				const oFrozen = Object.freeze({ a: 1 });
				const oChild = Object.create(oFrozen);

				// Indirect closure calls must match inline behavior
				const fnFreeze = Object.freeze;
				const fnSeal = Object.seal;
				const fnPrev = Object.preventExtensions;
				const fnIsF = Object.isFrozen;
				const fnIsS = Object.isSealed;
				const fnIsE = Object.isExtensible;
				const oIndSeal = fnSeal({ x: 2 });
				const oIndPrev = fnPrev({ x: 3 });
				const oIndFreeze = fnFreeze({ x: 4 });

				// Array, function, TypedArray per-object flags
				const arr = Object.freeze([1, 2]);
				const fn = Object.freeze(function () {});
				const ta = Object.freeze(new Uint8Array(1));

				// Hidden flag must not leak into enumeration or JSON
				const keys = Object.keys(oFrozen).join(",");
				const ownNames = Object.getOwnPropertyNames(oFrozen).join(",");
				const ownSyms = Object.getOwnPropertySymbols(oFrozen).length;
				const json = JSON.stringify(oFrozen);

				// Reflect.isExtensible / Reflect.preventExtensions + Proxy traps
				let trapLog = [];
				const pt = { k: 1 };
				const p = new Proxy(pt, {
					isExtensible(t) {
						trapLog.push("isExt");
						return Reflect.isExtensible(t);
					},
					preventExtensions(t) {
						trapLog.push("prevExt");
						return Reflect.preventExtensions(t);
					},
				});
				const pExtBefore = Reflect.isExtensible(p);
				const pPrevOk = Reflect.preventExtensions(p);
				const pExtAfter = Object.isExtensible(p);

				console.log([
					state(oFresh),
					state(oPrevEmpty),
					state(oPrevNonEmpty),
					state(oSealEmpty),
					state(oSealNonEmpty),
					state(oFrozen),
					state(oChild),
					[fnIsE(oIndSeal), fnIsS(oIndSeal), fnIsF(oIndSeal)].join(","),
					[fnIsE(oIndPrev), fnIsS(oIndPrev), fnIsF(oIndPrev)].join(","),
					[fnIsE(oIndFreeze), fnIsS(oIndFreeze), fnIsF(oIndFreeze)].join(","),
					state(arr),
					state(fn),
					state(ta),
					keys + "/" + ownNames + "/" + ownSyms + "/" + json,
					[pExtBefore, pPrevOk, pExtAfter, trapLog.join(",")].join(":"),
				].join("|"));
				"#,
				"object_freeze_seal_prevent_extensions.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec![
				"true,false,false|false,true,true|false,false,false|false,true,true|false,true,false|false,true,true|true,false,false|false,true,false|false,false,false|false,true,true|false,true,true|false,true,true|false,true,true|a/a/0/{\"a\":1}|true:true:false:isExt,prevExt,isExt"
			]
		);
	}

	#[test]
	fn proxy_traps_and_reflect_parity() {
		let mut sess = Js2wasmSession::new(None, None, std::ptr::null_mut());
		let rc = sess
			.eval(
				r#"
				const log = [];
				// 1. deleteProperty trap + passthrough delete
				const delTarget = { a: 1, b: 2 };
				const delProxy = new Proxy(delTarget, {
					deleteProperty(t, k) {
						log.push("del:" + k);
						if (k === "a") return false;
						return Reflect.deleteProperty(t, k);
					},
				});
				const d1 = delete delProxy.a;
				const d2 = Reflect.deleteProperty(delProxy, "b");
				const delPassTarget = { x: 10 };
				const delPass = new Proxy(delPassTarget, {});
				const d3 = delete delPass.x;

				// 2. Reflect.has invokes Proxy has trap AND walks prototype chain
				const hasProxy = new Proxy({ k: 1 }, {
					has(t, k) {
						log.push("has:" + k);
						return k === "virtual" || Reflect.has(t, k);
					},
				});
				const h1 = Reflect.has(hasProxy, "virtual");
				const h2 = Reflect.has(hasProxy, "missing");
				const protoObj = Object.create({ inherited: 123 });
				const h3 = Reflect.has(protoObj, "inherited");

				// 3. Reflect.apply (including >6 args and Proxy apply trap)
				function sum8(a, b, c, d, e, f, g, h) {
					return this.base + a + b + c + d + e + f + g + h;
				}
				const sumProxy = new Proxy(sum8, {
					apply(t, thisArg, args) {
						log.push("apply:" + args.length);
						return Reflect.apply(t, thisArg, args);
					},
				});
				const s1 = Reflect.apply(sumProxy, { base: 100 }, [1, 2, 3, 4, 5, 6, 7, 8]);

				// 4. Reflect.construct invokes Proxy construct trap
				class Box {
					constructor(v) { this.v = v; }
				}
				const BoxProxy = new Proxy(Box, {
					construct(t, args, nt) {
						log.push("ctor:" + args[0]);
						return Reflect.construct(t, [args[0] * 10], nt);
					},
				});
				const b1 = Reflect.construct(BoxProxy, [7]);

				// 5. defineProperty + setPrototypeOf traps
				const dpTarget = {};
				const dpProxy = new Proxy(dpTarget, {
					defineProperty(t, k, d) {
						log.push("def:" + k);
						return Reflect.defineProperty(t, k, d);
					},
					setPrototypeOf(t, p) {
						log.push("setProto");
						return Reflect.setPrototypeOf(t, p);
					},
				});
				Object.defineProperty(dpProxy, "p", { value: 99, enumerable: true });
				const customProto = { tag: "P" };
				Reflect.setPrototypeOf(dpProxy, customProto);

				// 6. Object.values(proxy) and Object.getOwnPropertyNames(passthroughProxy) with non-enum
				const vProxy = new Proxy({ a: 1, b: 2 }, {
					ownKeys() { return ["b", "a"]; },
					get(t, k) { return t[k] * 10; },
				});
				const vals = Object.values(vProxy).join(",");
				const nonEnumTarget = { vis: 1 };
				Object.defineProperty(nonEnumTarget, "hid", { value: 2, enumerable: false });
				const nonEnumProxy = new Proxy(nonEnumTarget, {});
				const ownNames = Object.getOwnPropertyNames(nonEnumProxy).join(",");

				console.log([
					[d1, d2, "a" in delTarget, "b" in delTarget, d3, "x" in delPassTarget].join(","),
					[h1, h2, h3].join(","),
					s1,
					b1.v,
					dpTarget.p + ":" + Object.getPrototypeOf(dpTarget).tag,
					vals,
					ownNames,
					log.join(","),
				].join("|"));
				"#,
				"proxy_traps_and_reflect_parity.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(
			sess.take_logs(),
			vec![
				"false,true,true,false,true,false|true,false,true|136|70|99:P|20,10|vis,hid|del:a,del:b,has:virtual,has:missing,apply:8,ctor:7,def:p,setProto"
			]
		);
	}

	#[test]
	fn stomp_rw_memory_bounds_stay_flat() {
		use std::sync::atomic::{AtomicUsize, Ordering as AOrd};

		struct CbCounters {
			sent_frames: AtomicUsize,
			sent_bytes: AtomicUsize,
			log_lines: AtomicUsize,
		}
		unsafe extern "C" fn test_send_cb(ud: *mut c_void, _ptr: *const u8, len: usize) {
			let c = unsafe { &*(ud as *const CbCounters) };
			c.sent_frames.fetch_add(1, AOrd::Relaxed);
			c.sent_bytes.fetch_add(len, AOrd::Relaxed);
		}
		unsafe extern "C" fn test_log_cb(ud: *mut c_void, _level: i32, _ptr: *const u8, _len: usize) {
			let c = unsafe { &*(ud as *const CbCounters) };
			c.log_lines.fetch_add(1, AOrd::Relaxed);
		}

		// 1. Live-callback session sending binary frames and logs must retain 0 frames and 0 logs.
		let counters = Box::new(CbCounters {
			sent_frames: AtomicUsize::new(0),
			sent_bytes: AtomicUsize::new(0),
			log_lines: AtomicUsize::new(0),
		});
		let ud = &*counters as *const CbCounters as *mut c_void;
		let mut sess = Js2wasmSession::new(Some(test_send_cb), Some(test_log_cb), ud);
		let rc = sess
			.eval(
				r#"
				const payload = new Uint8Array(1024);
				for (let i = 0; i < 200; i++) {
					__rw_send_binary(payload);
					__rw_log(0, "msg-" + i);
				}
				"#,
				"flat_stream_test.js",
			)
			.expect("eval");
		assert_eq!(rc, 0, "err={:?}", sess.take_error());
		assert_eq!(counters.sent_frames.load(AOrd::Relaxed), 200);
		assert_eq!(counters.sent_bytes.load(AOrd::Relaxed), 200 * 1024);
		assert!(counters.log_lines.load(AOrd::Relaxed) >= 200);
		assert_eq!(sess.host.binary_frames.len(), 0, "binary_frames must not retain frames when send_cb is set");
		assert_eq!(sess.host.logs.len(), 0, "logs must not retain lines when log_cb is set");

		// 2. Staged bodies must stay bounded (<= 256 entries, <= 64 MiB) under repeated unconsumed staging.
		let chunk = vec![0xABu8; 512 * 1024];
		for _ in 0..300 {
			let _ = sess.stage_bytes(&chunk);
		}
		assert!(sess.host.staged_bodies.len() <= 256);
		assert!(sess.host.staged_bodies_bytes <= 64 * 1024 * 1024);

		// 3. OOM-cap must release mem_backing and staged buffers at the turn boundary.
		let grown_ok = unsafe { runtime::rt_memory_grow(sess.vmctx_mut_ptr(), 128) };
		assert!(grown_ok >= 0);
		assert!(sess.memory_bytes() >= 128 * runtime::WASM_PAGE_SIZE);
		let max_pages = sess.vmctx.mem_max_pages;
		let grown_oom = unsafe { runtime::rt_memory_grow(sess.vmctx_mut_ptr(), (max_pages + 1) as i32) };
		assert_eq!(grown_oom, -1);
		assert!(sess.is_oom_poisoned());
		assert_eq!(unsafe { js2wasm_session_is_oom_poisoned(&sess as *const Js2wasmSession) }, 1);
		// Turn boundary releases the entire backing buffer.
		assert_eq!(sess.step_coros(), 0);
		assert_eq!(sess.memory_bytes(), 0, "OOM-poisoned session must release mem_backing");
		assert_eq!(sess.host.mem_backing.capacity(), 0);
		assert!(sess.host.staged_bodies.is_empty());
		assert_eq!(sess.host.staged_bodies_bytes, 0);
		assert!(sess.modules.is_empty());
	}
}
