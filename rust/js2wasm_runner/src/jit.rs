//! Cranelift JIT compiler and executor for MVP WebAssembly modules emitted by `js2wasm`.

use cranelift_codegen::control::ControlPlane;
use cranelift_codegen::ir::condcodes::{FloatCC, IntCC};
use cranelift_codegen::ir::{
	AbiParam, Block, BlockArg, ExtFuncData, ExternalName, InstBuilder, MemFlagsData, Signature,
	TrapCode, Type, UserExternalName, Value, types,
};
use cranelift_codegen::settings::{self, Configurable};
use cranelift_frontend::{FunctionBuilder, FunctionBuilderContext, Variable};
use cranelift_jit::{
	BranchProtection, JITBuilder, JITMemoryKind, JITMemoryProvider, JITModule,
	SystemMemoryProvider,
};
use cranelift_module::{
	FuncId, Linkage, Module, ModuleDeclarations, ModuleReloc, ModuleResult,
};

use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering};

use crate::runtime::{
	HostState, JsError, MAX_JIT_CALL_DEPTH, OFF_CALL_DEPTH, OFF_MEM_LEN, OFF_MEM_PAGES,
	OFF_MEM_PTR, OFF_TABLE_LEN, OFF_TABLE_PTR, OFF_TRAPPED, TRAP_STACK_OVERFLOW, TRAP_TERMINATED,
	VmContext, host_ext_ab_copy_to_js, host_ext_ab_read, host_ext_ab_write, host_global_call,
	host_global_get, host_global_set, host_log, host_throw_error,
	host_vdom_add_listener, host_vdom_append_child, host_vdom_create_el, host_vdom_get_attr,
	host_vdom_get_by_id, host_vdom_get_text, host_vdom_set_attr, host_vdom_set_text,
	rt_interp_closure, rt_lazy_compile, rt_memory_grow, rt_note_trap_frame, rt_trap, rt_trap_oob,
};
use crate::wasm::{Cursor, FuncType, ValType, WasmModule};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicPtr, AtomicU32};
use std::sync::{Arc, Mutex};

fn fmt_wasm_fn_sym(buf: &mut [u8; 28], mut n: usize) -> &str {
	buf[..8].copy_from_slice(b"wasm_fn_");
	if n == 0 {
		buf[8] = b'0';
		// SAFETY: buf[..9] is ASCII "wasm_fn_0".
		return unsafe { std::str::from_utf8_unchecked(&buf[..9]) };
	}
	let mut pos = 28usize;
	while n > 0 {
		pos -= 1;
		buf[pos] = b'0' + (n % 10) as u8;
		n /= 10;
	}
	let len = 28 - pos;
	buf.copy_within(pos..28, 8);
	// SAFETY: buf[..8 + len] contains ASCII "wasm_fn_" followed by ASCII digits.
	unsafe { std::str::from_utf8_unchecked(&buf[..8 + len]) }
}

pub struct ExecOutput {
	pub exit_code: i32,
	pub logs: Vec<String>,
	pub binary_frames: Vec<Vec<u8>>,
	pub error: Option<JsError>,
}

fn cl_type(vt: ValType) -> Type {
	match vt {
		ValType::I32 => types::I32,
		ValType::I64 => types::I64,
		ValType::F32 => types::F32,
		ValType::F64 => types::F64,
	}
}

fn zero_val(fb: &mut FunctionBuilder<'_>, ty: Type) -> Value {
	match ty {
		types::I32 => fb.ins().iconst(types::I32, 0),
		types::I64 => fb.ins().iconst(types::I64, 0),
		types::F32 => fb.ins().f32const(0.0),
		types::F64 => fb.ins().f64const(0.0),
		_ => fb.ins().iconst(types::I64, 0),
	}
}

fn build_signature_with_isa(isa: &dyn cranelift_codegen::isa::TargetIsa, ft: &FuncType) -> Signature {
	let mut sig = Signature::new(isa.default_call_conv());
	// Hidden arg 0: vmctx pointer
	let ptr_ty = isa.pointer_type();
	sig.params.push(AbiParam::new(ptr_ty));
	for &p in &ft.params {
		sig.params.push(AbiParam::new(cl_type(p)));
	}
	for &r in &ft.results {
		sig.returns.push(AbiParam::new(cl_type(r)));
	}
	sig
}

fn build_signature(module: &JITModule, ft: &FuncType) -> Signature {
	build_signature_with_isa(module.isa(), ft)
}

fn declare_func_in_func_ro(
	decls: &ModuleDeclarations,
	func_id: FuncId,
	func: &mut cranelift_codegen::ir::Function,
) -> cranelift_codegen::ir::FuncRef {
	let decl = decls.get_function_decl(func_id);
	let signature = func.import_signature(decl.signature.clone());
	let user_name_ref = func.declare_imported_user_function(UserExternalName {
		namespace: 0,
		index: func_id.as_u32(),
	});
	let colocated = decl.linkage.is_final();
	func.import_function(ExtFuncData {
		name: ExternalName::user(user_name_ref),
		signature,
		colocated,
		patchable: false,
	})
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FrameKind {
	Func,
	Block,
	Loop,
	If,
}

struct ControlFrame {
	kind: FrameKind,
	result_ty: Option<Type>,
	stack_height: usize,
	br_target: Block,
	end_block: Block,
	else_block: Option<Block>,
	parent_reachable: bool,
	end_reachable: bool,
}

/// Owned handle to finalized JIT code/data pages. Decouples executable page
/// lifetime from `JITModule` so Cranelift's `CompiledBlob` relocations,
/// `ModuleDeclarations`, `code_ranges`, and `OwnedTargetIsa` are freed right
/// after `finalize_definitions()`.
pub struct SharedJitMemory(Arc<Mutex<SystemMemoryProvider>>);

impl SharedJitMemory {
	fn new() -> Self {
		Self(Arc::new(Mutex::new(SystemMemoryProvider::new())))
	}

	fn handle(&self) -> Box<dyn JITMemoryProvider + Send> {
		Box::new(SharedJitMemoryHandle(self.0.clone()))
	}

	/// Unmap all executable/data pages owned by this memory provider.
	///
	/// # Safety
	/// Callers must ensure no code pointers into this memory can be called again.
	pub unsafe fn free_memory(self) {
		if let Ok(mut guard) = self.0.lock() {
			unsafe {
				guard.free_memory();
			}
		}
	}
}

struct SharedJitMemoryHandle(Arc<Mutex<SystemMemoryProvider>>);

impl JITMemoryProvider for SharedJitMemoryHandle {
	fn allocate(&mut self, size: usize, align: u64, kind: JITMemoryKind) -> std::io::Result<*mut u8> {
		self.0
			.lock()
			.map_err(|_| std::io::Error::other("jit memory mutex poisoned"))?
			.allocate(size, align, kind)
	}

	unsafe fn free_memory(&mut self) {
		if let Ok(mut guard) = self.0.lock() {
			unsafe {
				guard.free_memory();
			}
		}
	}

	fn finalize(&mut self, branch_protection: BranchProtection) -> ModuleResult<()> {
		self.0
			.lock()
			.map_err(|_| {
				cranelift_module::ModuleError::Allocation {
					err: std::io::Error::other("jit memory mutex poisoned"),
				}
			})?
			.finalize(branch_protection)
	}
}

pub struct LazyCache {
	pub ptrs: HashMap<usize, *const u8>,
	pub memories: Vec<SharedJitMemory>,
	pub jump_tables: HashMap<usize, Arc<crate::interp::JumpTable>>,
}

// SAFETY: SharedJitMemory code pages are immutable RX memory kept alive for the lifetime of LazyCache.
unsafe impl Send for LazyCache {}
unsafe impl Sync for LazyCache {}

impl Drop for LazyCache {
	fn drop(&mut self) {
		for m in self.memories.drain(..) {
			unsafe {
				m.free_memory();
			}
		}
	}
}

pub struct LazyModule {
	pub wasm: Arc<WasmModule>,
	/// Indexed by `local_idx`: non-null for eagerly compiled functions, null for lazy.
	pub eager_ptrs: Vec<*const u8>,
	/// Lock-free table of eager or lazily compiled native pointers indexed by `local_idx`.
	pub direct_ptrs: Vec<AtomicPtr<u8>>,
	/// Direct-call (`0x10`) invocation counters indexed by `local_idx`.
	pub direct_counts: Vec<AtomicU32>,
	/// Total direct-call tier-up compilations performed for this module.
	pub direct_jit_compiled: AtomicU32,
	pub script_url: String,
	pub cache: Mutex<LazyCache>,
}

impl LazyModule {
	pub fn new(wasm: Arc<WasmModule>, eager_ptrs: Vec<*const u8>) -> Self {
		let direct_ptrs = eager_ptrs
			.iter()
			.map(|&p| AtomicPtr::new(p as *mut u8))
			.collect();
		let direct_counts = (0..eager_ptrs.len()).map(|_| AtomicU32::new(0)).collect();
		Self {
			wasm,
			eager_ptrs,
			direct_ptrs,
			direct_counts,
			direct_jit_compiled: AtomicU32::new(0),
			script_url: String::new(),
			cache: Mutex::new(LazyCache {
				ptrs: HashMap::new(),
				memories: Vec::new(),
				jump_tables: HashMap::new(),
			}),
		}
	}

	pub fn with_script_url(mut self, url: String) -> Self {
		self.script_url = url;
		self
	}
}

// SAFETY: eager_ptrs point into CompiledModule::jit (kept alive by SharedCompiledModule).
unsafe impl Send for LazyModule {}
unsafe impl Sync for LazyModule {}

pub struct CompiledModule {
	memory: SharedJitMemory,
	pub func_ids: Vec<Option<FuncId>>,
	pub eager_ptrs: Vec<*const u8>,
	pub lazy_module: Option<Arc<LazyModule>>,
	pub main_ptr: *const u8,
	pub invoke_val_ptr: Option<*const u8>,
	pub invoke_val_n_ptr: Option<*const u8>,
	pub promise_drain_ptr: Option<*const u8>,
	pub promise_take_unhandled_ptr: Option<*const u8>,
	pub promise_get_state_ptr: Option<*const u8>,
	pub promise_get_value_ptr: Option<*const u8>,
}

impl CompiledModule {
	/// Return the finalized native pointer for a defined function index, if eager-compiled.
	pub fn func_ptr(&self, fidx: usize, n_imports: usize) -> Option<*const u8> {
		if fidx < n_imports {
			return None;
		}
		let ptr = *self.eager_ptrs.get(fidx - n_imports)?;
		if ptr.is_null() { None } else { Some(ptr) }
	}

	/// Free all executable pages owned by this module.
	///
	/// # Safety
	/// Callers must ensure no function pointers from this module can be called again.
	pub unsafe fn free_memory(self) {
		unsafe {
			self.memory.free_memory();
		}
	}
}

// Keep vdomWorker.js (1.35 MB) in a single eager JITModule; interpret massive bundles
// (> 12,000 funcs such as Discord's 73,457-func web.*.js) to prevent mmap arena bloat.
const LAZY_JIT_THRESHOLD_FUNCS: usize = 12000;
const OPT_NONE_ALWAYS_THRESHOLD_FUNCS: usize = 256;
// Dynamic/non-prewarmed chunks above this size skip OptLevel::Speed so Cranelift
// does not spend ~100ms+ optimizing emitted runtime helpers per tiny chunk.
const OPT_NONE_FAST_COMPILE_THRESHOLD_FUNCS: usize = 32;
// Minimum eager function count to fan out Cranelift compilation across worker threads.
const PARALLEL_JIT_MIN_FUNCS: usize = 128;
// Cap parallel JIT workers to bound concurrent Cranelift Context scratch memory
// and glibc per-thread malloc arenas.
const PARALLEL_JIT_MAX_THREADS: usize = 4;
// Drop and recreate Cranelift Context/FunctionBuilderContext after compiling a
// body larger than this so transient scratch buffers do not stay pinned in RSS.
const RESET_CTX_BODY_BYTES: usize = 32 * 1024;

fn prefix_err(prefix: &str, e: impl std::fmt::Display) -> String {
	use std::fmt::Write as _;
	let mut msg = String::with_capacity(prefix.len() + 2 + 48);
	msg.push_str(prefix);
	msg.push_str(": ");
	let _ = write!(msg, "{e}");
	msg
}

fn build_opt_none_jit_builder() -> Result<JITBuilder, String> {
	let mut flag_builder = settings::builder();
	flag_builder
		.set("opt_level", "none")
		.map_err(|e| prefix_err("set opt_level=none failed", e))?;
	if !cfg!(debug_assertions) {
		flag_builder
			.set("enable_verifier", "false")
			.map_err(|e| prefix_err("set enable_verifier=false failed", e))?;
	}
	let isa_builder = cranelift_native::builder()
		.map_err(|e| prefix_err("cranelift_native::builder failed", e))?;
	let isa = isa_builder
		.finish(settings::Flags::new(flag_builder))
		.map_err(|e| prefix_err("isa finish failed", e))?;
	Ok(JITBuilder::with_isa(
		isa,
		cranelift_module::default_libcall_names(),
	))
}

fn build_speed_jit_builder() -> Result<JITBuilder, String> {
	if !cfg!(debug_assertions) {
		JITBuilder::with_flags(
			&[("enable_verifier", "false")],
			cranelift_module::default_libcall_names(),
		)
		.map_err(|e| prefix_err("JITBuilder::with_flags failed", e))
	} else {
		JITBuilder::new(cranelift_module::default_libcall_names())
			.map_err(|e| prefix_err("JITBuilder::new failed", e))
	}
}

fn register_common_symbols(builder: &mut JITBuilder) {
	builder.symbol("__rt_memory_grow", rt_memory_grow as *const u8);
	builder.symbol("__rt_trap", rt_trap as *const u8);
	builder.symbol("__rt_trap_oob", rt_trap_oob as *const u8);
	builder.symbol("__rt_note_trap_frame", rt_note_trap_frame as *const u8);
	builder.symbol("__rt_lazy_compile", rt_lazy_compile as *const u8);
	builder.symbol("__rt_interp_closure", rt_interp_closure as *const u8);

	builder.symbol("env::vdom_get_by_id", host_vdom_get_by_id as *const u8);
	builder.symbol("env::vdom_create_el", host_vdom_create_el as *const u8);
	builder.symbol("env::vdom_append_child", host_vdom_append_child as *const u8);
	builder.symbol("env::vdom_set_text", host_vdom_set_text as *const u8);
	builder.symbol("env::vdom_get_text", host_vdom_get_text as *const u8);
	builder.symbol("env::vdom_set_attr", host_vdom_set_attr as *const u8);
	builder.symbol("env::vdom_get_attr", host_vdom_get_attr as *const u8);
	builder.symbol("env::vdom_add_listener", host_vdom_add_listener as *const u8);
	builder.symbol("env::global_get", host_global_get as *const u8);
	builder.symbol("env::global_set", host_global_set as *const u8);
	builder.symbol("env::global_call", host_global_call as *const u8);
	builder.symbol("env::throw_error", host_throw_error as *const u8);
	builder.symbol("env::log", host_log as *const u8);
	builder.symbol("env::ext_ab_read", host_ext_ab_read as *const u8);
	builder.symbol("env::ext_ab_write", host_ext_ab_write as *const u8);
	builder.symbol("env::ext_ab_copy_to_js", host_ext_ab_copy_to_js as *const u8);
}

fn declare_rt_helpers(
	jit: &mut JITModule,
) -> Result<(FuncId, FuncId, FuncId, FuncId, FuncId, FuncId), String> {
	let ptr_ty = jit.target_config().pointer_type();
	let rt_grow_id = {
		let mut sig = jit.make_signature();
		sig.params.push(AbiParam::new(ptr_ty));
		sig.params.push(AbiParam::new(types::I32));
		sig.returns.push(AbiParam::new(types::I32));
		jit.declare_function("__rt_memory_grow", Linkage::Import, &sig)
			.map_err(|e| format!("declare __rt_memory_grow: {e}"))?
	};
	let rt_trap_id = {
		let mut sig = jit.make_signature();
		sig.params.push(AbiParam::new(ptr_ty));
		sig.params.push(AbiParam::new(types::I32));
		jit.declare_function("__rt_trap", Linkage::Import, &sig)
			.map_err(|e| format!("declare __rt_trap: {e}"))?
	};
	let rt_trap_oob_id = {
		let mut sig = jit.make_signature();
		sig.params.push(AbiParam::new(ptr_ty));
		sig.params.push(AbiParam::new(ptr_ty));
		sig.params.push(AbiParam::new(types::I32));
		sig.params.push(AbiParam::new(types::I32));
		jit.declare_function("__rt_trap_oob", Linkage::Import, &sig)
			.map_err(|e| format!("declare __rt_trap_oob: {e}"))?
	};
	let rt_lazy_id = {
		let mut sig = jit.make_signature();
		sig.params.push(AbiParam::new(ptr_ty));
		sig.params.push(AbiParam::new(types::I32));
		sig.returns.push(AbiParam::new(ptr_ty));
		jit.declare_function("__rt_lazy_compile", Linkage::Import, &sig)
			.map_err(|e| format!("declare __rt_lazy_compile: {e}"))?
	};
	let rt_interp_id = {
		let mut sig = jit.make_signature();
		sig.params.push(AbiParam::new(ptr_ty));
		sig.params.push(AbiParam::new(types::I32));
		sig.params.push(AbiParam::new(types::I32));
		sig.params.push(AbiParam::new(types::I32));
		for _ in 0..6 {
			sig.params.push(AbiParam::new(types::I64));
		}
		sig.returns.push(AbiParam::new(types::I64));
		jit.declare_function("__rt_interp_closure", Linkage::Import, &sig)
			.map_err(|e| format!("declare __rt_interp_closure: {e}"))?
	};
	let rt_note_trap_id = {
		let mut sig = jit.make_signature();
		sig.params.push(AbiParam::new(ptr_ty));
		sig.params.push(AbiParam::new(types::I32));
		sig.params.push(AbiParam::new(types::I32));
		sig.params.push(AbiParam::new(types::I32));
		jit.declare_function("__rt_note_trap_frame", Linkage::Import, &sig)
			.map_err(|e| format!("declare __rt_note_trap_frame: {e}"))?
	};
	Ok((
		rt_grow_id,
		rt_trap_id,
		rt_trap_oob_id,
		rt_lazy_id,
		rt_interp_id,
		rt_note_trap_id,
	))
}

fn scan_direct_calls(code: &[u8]) -> Vec<usize> {
	let mut out = Vec::new();
	let mut cur = Cursor::new(code);
	while !cur.is_eof() {
		let Ok(op) = cur.read_u8() else {
			break;
		};
		match op {
			0x02 | 0x03 | 0x04 => {
				let _ = cur.read_u8();
			}
			0x10 => {
				if let Ok(idx) = cur.read_uleb128_u32() {
					out.push(idx as usize);
				}
			}
			_ => {
				if skip_immediates(op, &mut cur).is_err() {
					break;
				}
			}
		}
	}
	out
}

fn compute_eager_locals(wasm: &WasmModule) -> Vec<bool> {
	let n_imports = wasm.imports.len();
	let n_bodies = wasm.bodies.len();
	let mut in_table = vec![false; n_bodies];
	for elem in &wasm.elements {
		for &fidx in &elem.func_indices {
			let idx = fidx as usize;
			if idx >= n_imports && idx - n_imports < n_bodies {
				in_table[idx - n_imports] = true;
			}
		}
	}
	let mut eager = vec![false; n_bodies];
	let mut queue = VecDeque::new();
	for exp in &wasm.exports {
		if exp.kind == 0 {
			let idx = exp.index as usize;
			if idx >= n_imports && idx - n_imports < n_bodies {
				let l = idx - n_imports;
				if !eager[l] {
					eager[l] = true;
					queue.push_back(l);
				}
			}
		}
	}
	for (l, &is_tbl) in in_table.iter().enumerate() {
		if !is_tbl && !eager[l] {
			eager[l] = true;
			queue.push_back(l);
		}
	}
	while let Some(l) = queue.pop_front() {
		for fidx in scan_direct_calls(&wasm.bodies[l].code) {
			if fidx >= n_imports && fidx - n_imports < n_bodies {
				let target = fidx - n_imports;
				if !eager[target] {
					eager[target] = true;
					queue.push_back(target);
				}
			}
		}
	}
	eager
}

/// Lower a parsed `WasmModule` to native machine code via `cranelift-jit`.
///
/// The caller owns the returned `JITModule` and must call `jit.free_memory()`
/// only after no closures or table slots pointing into it can be called.
pub fn compile_into_jit(wasm: &WasmModule) -> Result<CompiledModule, String> {
	compile_into_jit_with_trap(wasm, None)
}

/// Sentinel error message prefix returned when `compile_into_jit_with_trap`
/// aborts early because the session's atomic trap flag was set mid-compile.
pub const COMPILE_TERMINATED_MSG: &str = "TerminationError: execution terminated";

/// Lower a parsed `WasmModule` to native machine code via `cranelift-jit`,
/// polling `trap` between function compilations so a concurrent `terminate()`
/// / `SIGTERM` aborts promptly instead of stalling until every function finishes.
pub fn compile_into_jit_with_trap(
	wasm: &WasmModule,
	trap: Option<&AtomicI32>,
) -> Result<CompiledModule, String> {
	compile_into_jit_with_opts(wasm, trap, false)
}

/// Lower a parsed `WasmModule` to native machine code via `cranelift-jit` with
/// explicit fast-compile control. When `fast_compile` is true and the module
/// has more than `OPT_NONE_FAST_COMPILE_THRESHOLD_FUNCS` bodies (32), Cranelift
/// uses `opt_level=none` instead of `OptLevel::Speed` to cut per-chunk compile
/// latency on uncached/dynamic scripts.
pub fn compile_into_jit_with_opts(
	wasm: &WasmModule,
	trap: Option<&AtomicI32>,
	fast_compile: bool,
) -> Result<CompiledModule, String> {
	let use_lazy = wasm.bodies.len() > LAZY_JIT_THRESHOLD_FUNCS;
	let eager_flags: Vec<bool> = if use_lazy {
		compute_eager_locals(wasm)
	} else {
		vec![true; wasm.bodies.len()]
	};

	let use_opt_none = wasm.bodies.len() > OPT_NONE_ALWAYS_THRESHOLD_FUNCS
		|| (fast_compile && wasm.bodies.len() > OPT_NONE_FAST_COMPILE_THRESHOLD_FUNCS);
	let mut builder = if use_opt_none {
		build_opt_none_jit_builder()?
	} else {
		build_speed_jit_builder()?
	};
	register_common_symbols(&mut builder);
	let shared_mem = SharedJitMemory::new();
	builder.memory_provider(shared_mem.handle());

	let mut jit = JITModule::new(builder);
	let (rt_grow_id, rt_trap_id, rt_trap_oob_id, rt_lazy_id, rt_interp_id, rt_note_trap_id) =
		declare_rt_helpers(&mut jit)?;

	let n_imports = wasm.imports.len();
	let total_funcs = n_imports + wasm.bodies.len();
	let mut func_ids: Vec<Option<FuncId>> = vec![None; total_funcs];

	for (i, imp) in wasm.imports.iter().enumerate() {
		let ft = wasm
			.types
			.get(imp.type_idx as usize)
			.ok_or_else(|| format!("import {}::{} bad type idx {}", imp.module, imp.name, imp.type_idx))?;
		let sig = build_signature(&jit, ft);
		let mut sym = String::with_capacity(imp.module.len() + 2 + imp.name.len());
		sym.push_str(&imp.module);
		sym.push_str("::");
		sym.push_str(&imp.name);
		let id = jit
			.declare_function(&sym, Linkage::Import, &sig)
			.map_err(|e| format!("declare import {sym}: {e}"))?;
		func_ids[i] = Some(id);
	}

	let mut eager_locals: Vec<usize> = Vec::with_capacity(wasm.bodies.len());
	for (i, &type_idx) in wasm.func_type_indices.iter().enumerate() {
		if !eager_flags[i] {
			continue;
		}
		let ft = wasm
			.types
			.get(type_idx as usize)
			.ok_or_else(|| {
				let mut msg = String::with_capacity(49);
				msg.push_str("func ");
				crate::push_u64_dec(&mut msg, i as u64);
				msg.push_str(" bad type idx ");
				crate::push_u64_dec(&mut msg, type_idx as u64);
				msg
			})?;
		let sig = build_signature(&jit, ft);
		let mut sym_buf = [0u8; 28];
		let sym = fmt_wasm_fn_sym(&mut sym_buf, i);
		let id = jit
			.declare_function(sym, Linkage::Local, &sig)
			.map_err(|e| format!("declare {sym}: {e}"))?;
		func_ids[n_imports + i] = Some(id);
		eager_locals.push(i);
	}

	let num_threads = if eager_locals.len() >= PARALLEL_JIT_MIN_FUNCS {
		std::thread::available_parallelism()
			.map(|n| n.get())
			.unwrap_or(1)
			.clamp(1, PARALLEL_JIT_MAX_THREADS)
	} else {
		1
	};

	if num_threads > 1 {
		// Longest Processing Time first so large bodies (e.g. 257 KB fn291) start
		// immediately instead of straggling at the tail of the parallel phase.
		eager_locals.sort_by(|&a, &b| wasm.bodies[b].code.len().cmp(&wasm.bodies[a].code.len()));

		let isa = jit.isa();
		let decls = jit.declarations();
		let next_idx = AtomicUsize::new(0);
		let func_ids_ref = &func_ids;
		let eager_ref = &eager_locals;
		let min_fn_align = (isa.function_alignment().minimum as u64).max(isa.symbol_alignment());

		let compiled_chunks: Result<Vec<Vec<(FuncId, u64, Vec<u8>, Vec<ModuleReloc>)>>, String> =
			std::thread::scope(|scope| {
				let mut handles = Vec::with_capacity(num_threads);
				for _ in 0..num_threads {
					handles.push(scope.spawn(
						|| -> Result<Vec<(FuncId, u64, Vec<u8>, Vec<ModuleReloc>)>, String> {
							let mut ctx = cranelift_codegen::Context::new();
							let mut fb_ctx = FunctionBuilderContext::new();
							let mut ctrl_plane = ControlPlane::default();
							let mut out = Vec::new();
							loop {
								if let Some(flag) = trap
									&& flag.load(Ordering::Acquire) != 0
								{
									if flag.load(Ordering::Acquire) == TRAP_TERMINATED {
										return Err(COMPILE_TERMINATED_MSG.to_owned());
									}
									return Err("compilation aborted by trap flag".to_owned());
								}
								let work_i = next_idx.fetch_add(1, Ordering::Relaxed);
								if work_i >= eager_ref.len() {
									break;
								}
								let local_idx = eager_ref[work_i];
								let body = &wasm.bodies[local_idx];
								let func_idx = n_imports + local_idx;
								let ft = wasm.func_type(func_idx as u32)?;
								let fid = func_ids_ref[func_idx].ok_or_else(|| {
									let mut msg = String::with_capacity(47);
									msg.push_str("missing FuncId for wasm_fn_");
									crate::push_u64_dec(&mut msg, local_idx as u64);
									msg
								})?;
								ctx.func.signature = build_signature_with_isa(isa, ft);

								translate_function(
									isa,
									decls,
									&mut ctx,
									&mut fb_ctx,
									wasm,
									func_ids_ref,
									rt_grow_id,
									rt_trap_id,
									rt_trap_oob_id,
									rt_lazy_id,
									rt_interp_id,
									rt_note_trap_id,
									local_idx as u32,
									ft,
									body,
								)
								.map_err(|e| {
									format!("translate wasm_fn_{local_idx} (func {func_idx}): {e}")
								})?;

								let align = {
									let res = ctx
										.compile(isa, &mut ctrl_plane)
										.map_err(|e| format!("compile wasm_fn_{local_idx}: {e:?}"))?;
									(res.buffer.min_alignment as u64).max(min_fn_align)
								};
								let compiled = ctx.compiled_code().ok_or_else(|| {
									let mut msg = String::with_capacity(54);
									msg.push_str("missing compiled_code for wasm_fn_");
									crate::push_u64_dec(&mut msg, local_idx as u64);
									msg
								})?;
								let relocs: Vec<ModuleReloc> = compiled
									.buffer
									.relocs()
									.iter()
									.map(|r| ModuleReloc::from_mach_reloc(r, &ctx.func, fid))
									.collect();
								let bytes = compiled.code_buffer().to_vec();
								out.push((fid, align, bytes, relocs));

								if body.code.len() > RESET_CTX_BODY_BYTES {
									ctx = cranelift_codegen::Context::new();
									fb_ctx = FunctionBuilderContext::new();
								} else {
									ctx.clear();
								}
							}
							Ok(out)
						},
					));
				}
				let mut all = Vec::with_capacity(num_threads);
				let mut first_err: Option<String> = None;
				for h in handles {
					match h.join() {
						Ok(Ok(chunk)) => all.push(chunk),
						Ok(Err(e)) => {
							if first_err.is_none() {
								first_err = Some(e);
							}
						}
						Err(_) => {
							if first_err.is_none() {
								first_err = Some("parallel JIT worker thread panicked".to_owned());
							}
						}
					}
				}
				if let Some(e) = first_err {
					Err(e)
				} else {
					Ok(all)
				}
			});

		let chunks = match compiled_chunks {
			Ok(c) => c,
			Err(e) => {
				drop(jit);
				unsafe {
					shared_mem.free_memory();
				}
				return Err(e);
			}
		};

		for chunk in chunks {
			for (fid, align, bytes, relocs) in chunk {
				if let Err(e) = jit.define_function_bytes(fid, align, &bytes, &relocs) {
					drop(jit);
					unsafe {
						shared_mem.free_memory();
					}
					return Err(format!("define_function_bytes {fid}: {e:?}"));
				}
			}
		}
	} else {
		let mut ctx = jit.make_context();
		let mut fb_ctx = FunctionBuilderContext::new();

		for &local_idx in &eager_locals {
			if let Some(flag) = trap
				&& flag.load(Ordering::Acquire) != 0
			{
				let msg = if flag.load(Ordering::Acquire) == TRAP_TERMINATED {
					COMPILE_TERMINATED_MSG.to_owned()
				} else {
					"compilation aborted by trap flag".to_owned()
				};
				drop(jit);
				unsafe {
					shared_mem.free_memory();
				}
				return Err(msg);
			}
			let body = &wasm.bodies[local_idx];
			let func_idx = n_imports + local_idx;
			let ft = wasm.func_type(func_idx as u32)?;
			ctx.func.signature = build_signature(&jit, ft);

			translate_function(
				jit.isa(),
				jit.declarations(),
				&mut ctx,
				&mut fb_ctx,
				wasm,
				&func_ids,
				rt_grow_id,
				rt_trap_id,
				rt_trap_oob_id,
				rt_lazy_id,
				rt_interp_id,
				rt_note_trap_id,
				local_idx as u32,
				ft,
				body,
			)
			.map_err(|e| format!("translate wasm_fn_{local_idx} (func {func_idx}): {e}"))?;

			let fid = func_ids[func_idx].ok_or_else(|| format!("missing FuncId for wasm_fn_{local_idx}"))?;
			jit.define_function(fid, &mut ctx)
				.map_err(|e| format!("define wasm_fn_{local_idx}: {e:?}"))?;
			if body.code.len() > RESET_CTX_BODY_BYTES {
				ctx = jit.make_context();
				fb_ctx = FunctionBuilderContext::new();
			} else {
				jit.clear_context(&mut ctx);
			}
		}
	}

	if let Some(flag) = trap
		&& flag.load(Ordering::Acquire) != 0
	{
		drop(jit);
		unsafe {
			shared_mem.free_memory();
		}
		return Err(COMPILE_TERMINATED_MSG.to_owned());
	}

	if let Err(e) = jit.finalize_definitions() {
		drop(jit);
		unsafe {
			shared_mem.free_memory();
		}
		return Err(format!("finalize_definitions: {e}"));
	}

	let mut eager_ptrs: Vec<*const u8> = vec![std::ptr::null(); wasm.bodies.len()];
	for (i, ptr_slot) in eager_ptrs.iter_mut().enumerate() {
		if let Some(fid) = func_ids[n_imports + i] {
			*ptr_slot = jit.get_finalized_function(fid);
		}
	}

	let get_export_ptr = |name: &str| -> Option<*const u8> {
		wasm.export_func(name)
			.and_then(|idx| func_ids.get(idx as usize).copied().flatten())
			.map(|fid| jit.get_finalized_function(fid))
	};

	let main_ptr = get_export_ptr("__vdom_main")
		.ok_or_else(|| "wasm module missing __vdom_main export".to_owned())?;
	let invoke_val_ptr = get_export_ptr("__vdom_invoke_val");
	let invoke_val_n_ptr = get_export_ptr("__vdom_invoke_val_n");
	let promise_drain_ptr = get_export_ptr("__promise_drain");
	let promise_take_unhandled_ptr = get_export_ptr("__promise_take_unhandled");
	let promise_get_state_ptr = get_export_ptr("__promise_get_state");
	let promise_get_value_ptr = get_export_ptr("__promise_get_value");

	// Drop JITModule now that all code pages are finalized and pointers extracted,
	// releasing CompiledBlob relocs, ModuleDeclarations, code_ranges, and TargetIsa.
	drop(jit);

	let lazy_module = if use_lazy {
		Some(Arc::new(LazyModule::new(Arc::new(wasm.clone()), eager_ptrs.clone())))
	} else {
		None
	};

	Ok(CompiledModule {
		memory: shared_mem,
		func_ids,
		eager_ptrs,
		lazy_module,
		main_ptr,
		invoke_val_ptr,
		invoke_val_n_ptr,
		promise_drain_ptr,
		promise_take_unhandled_ptr,
		promise_get_state_ptr,
		promise_get_value_ptr,
	})
}

/// Compile a single lazy function (and any rare direct-called lazy callees) into a
/// small `opt_level=none` `JITModule` owned by `lazy.cache`.
pub fn compile_single_lazy_func(lazy: &LazyModule, root_local_idx: usize) -> Result<*const u8, String> {
	compile_single_lazy_func_bounded(lazy, root_local_idx, usize::MAX)
}

/// Same as `compile_single_lazy_func`, but aborts before Cranelift codegen if
/// the transitive uncompiled callee closure exceeds `max_funcs`.
pub fn compile_single_lazy_func_bounded(
	lazy: &LazyModule,
	root_local_idx: usize,
	max_funcs: usize,
) -> Result<*const u8, String> {
	{
		let guard = lazy.cache.lock().map_err(|_| "lazy cache lock poisoned".to_owned())?;
		if let Some(&ptr) = guard.ptrs.get(&root_local_idx) {
			return Ok(ptr);
		}
	}
	let wasm = &lazy.wasm;
	let n_imports = wasm.imports.len();
	let n_bodies = wasm.bodies.len();
	if root_local_idx >= n_bodies {
		let mut msg = String::with_capacity(71);
		msg.push_str("lazy local_idx ");
		crate::push_u64_dec(&mut msg, root_local_idx as u64);
		msg.push_str(" out of range (");
		crate::push_u64_dec(&mut msg, n_bodies as u64);
		msg.push(')');
		return Err(msg);
	}
	if !lazy.eager_ptrs[root_local_idx].is_null() {
		return Ok(lazy.eager_ptrs[root_local_idx]);
	}

	let mut to_compile: Vec<usize> = Vec::new();
	let mut needed_set: HashSet<usize> = HashSet::new();
	let mut queue: VecDeque<usize> = VecDeque::new();
	needed_set.insert(root_local_idx);
	queue.push_back(root_local_idx);
	let mut needed_eager: HashSet<usize> = HashSet::new();
	let cached_snapshot: HashMap<usize, *const u8> = {
		let guard = lazy.cache.lock().map_err(|_| "lazy cache lock poisoned".to_owned())?;
		guard.ptrs.clone()
	};
	while let Some(l) = queue.pop_front() {
		to_compile.push(l);
		if to_compile.len() > max_funcs {
			return Err("lazy tier-up callee limit exceeded".to_owned());
		}
		for fidx in scan_direct_calls(&wasm.bodies[l].code) {
			if fidx < n_imports {
				continue;
			}
			let target = fidx - n_imports;
			if target >= n_bodies {
				continue;
			}
			if !lazy.eager_ptrs[target].is_null() || cached_snapshot.contains_key(&target) {
				needed_eager.insert(target);
			} else if needed_set.insert(target) {
				queue.push_back(target);
			}
		}
	}

	let mut builder = build_opt_none_jit_builder()?;
	register_common_symbols(&mut builder);
	let mut sym_buf = [0u8; 28];
	for &ei in &needed_eager {
		let sym = fmt_wasm_fn_sym(&mut sym_buf, ei);
		let ptr = if !lazy.eager_ptrs[ei].is_null() {
			lazy.eager_ptrs[ei]
		} else {
			cached_snapshot[&ei]
		};
		builder.symbol(sym, ptr);
	}
	let shared_mem = SharedJitMemory::new();
	builder.memory_provider(shared_mem.handle());

	let mut jit = JITModule::new(builder);
	let (rt_grow_id, rt_trap_id, rt_trap_oob_id, rt_lazy_id, rt_interp_id, rt_note_trap_id) =
		declare_rt_helpers(&mut jit)?;

	let mut func_ids: Vec<Option<FuncId>> = vec![None; n_imports + n_bodies];
	for (i, imp) in wasm.imports.iter().enumerate() {
		let ft = wasm
			.types
			.get(imp.type_idx as usize)
			.ok_or_else(|| format!("import {}::{} bad type idx {}", imp.module, imp.name, imp.type_idx))?;
		let sig = build_signature(&jit, ft);
		let mut sym = String::with_capacity(imp.module.len() + 2 + imp.name.len());
		sym.push_str(&imp.module);
		sym.push_str("::");
		sym.push_str(&imp.name);
		let id = jit
			.declare_function(&sym, Linkage::Import, &sig)
			.map_err(|e| format!("declare import {sym}: {e}"))?;
		func_ids[i] = Some(id);
	}
	for &ei in &needed_eager {
		let type_idx = wasm.func_type_indices[ei];
		let ft = wasm.types.get(type_idx as usize).ok_or_else(|| {
			let mut msg = String::with_capacity(40);
			msg.push_str("eager func ");
			crate::push_u64_dec(&mut msg, ei as u64);
			msg.push_str(" bad type");
			msg
		})?;
		let sig = build_signature(&jit, ft);
		let sym = fmt_wasm_fn_sym(&mut sym_buf, ei);
		let id = jit
			.declare_function(sym, Linkage::Import, &sig)
			.map_err(|e| format!("declare eager {sym}: {e}"))?;
		func_ids[n_imports + ei] = Some(id);
	}
	for &l in &to_compile {
		let type_idx = wasm.func_type_indices[l];
		let ft = wasm.types.get(type_idx as usize).ok_or_else(|| {
			let mut msg = String::with_capacity(39);
			msg.push_str("lazy func ");
			crate::push_u64_dec(&mut msg, l as u64);
			msg.push_str(" bad type");
			msg
		})?;
		let sig = build_signature(&jit, ft);
		let sym = fmt_wasm_fn_sym(&mut sym_buf, l);
		let id = jit
			.declare_function(sym, Linkage::Local, &sig)
			.map_err(|e| format!("declare lazy {sym}: {e}"))?;
		func_ids[n_imports + l] = Some(id);
	}

	let mut ctx = jit.make_context();
	let mut fb_ctx = FunctionBuilderContext::new();
	for &l in &to_compile {
		let func_idx = n_imports + l;
		let ft = wasm.func_type(func_idx as u32)?;
		ctx.func.signature = build_signature(&jit, ft);
		translate_function(
			jit.isa(),
			jit.declarations(),
			&mut ctx,
			&mut fb_ctx,
			wasm,
			&func_ids,
			rt_grow_id,
			rt_trap_id,
			rt_trap_oob_id,
			rt_lazy_id,
			rt_interp_id,
			rt_note_trap_id,
			l as u32,
			ft,
			&wasm.bodies[l],
		)
		.map_err(|e| format!("lazy translate wasm_fn_{l}: {e}"))?;
		let fid = func_ids[func_idx].ok_or_else(|| format!("missing lazy FuncId {l}"))?;
		jit.define_function(fid, &mut ctx)
			.map_err(|e| format!("lazy define wasm_fn_{l}: {e:?}"))?;
		jit.clear_context(&mut ctx);
	}
	jit.finalize_definitions()
		.map_err(|e| format!("lazy finalize_definitions: {e}"))?;

	let mut resolved_root = std::ptr::null();
	let mut guard = lazy.cache.lock().map_err(|_| "lazy cache lock poisoned".to_owned())?;
	if let Some(&existing) = guard.ptrs.get(&root_local_idx) {
		drop(guard);
		drop(jit);
		unsafe {
			shared_mem.free_memory();
		}
		return Ok(existing);
	}
	for &l in &to_compile {
		if let Some(fid) = func_ids[n_imports + l] {
			let ptr = jit.get_finalized_function(fid);
			guard.ptrs.insert(l, ptr);
			if let Some(slot) = lazy.direct_ptrs.get(l) {
				slot.store(ptr as *mut u8, Ordering::Release);
			}
			if l == root_local_idx {
				resolved_root = ptr;
			}
		}
	}
	drop(jit);
	guard.memories.push(shared_mem);
	Ok(resolved_root)
}

/// Compile and execute a parsed `WasmModule` via `cranelift-jit`, invoking `__vdom_main`.
pub fn jit_execute(wasm: &WasmModule) -> Result<ExecOutput, String> {
	let compiled = compile_into_jit(wasm)?;

	// Build runtime linear memory and initialize data segments
	let initial_pages = wasm.mem_min.max(1);
	let max_pages = wasm.mem_max.unwrap_or(4096).max(initial_pages);
	let mut host = Box::new(HostState::new(initial_pages));

	for seg in &wasm.data_segments {
		let start = seg.offset as usize;
		let end = start
			.checked_add(seg.bytes.len())
			.ok_or_else(|| "data segment offset overflow".to_owned())?;
		if end > host.mem_backing.len() {
			return Err(format!(
				"data segment [{start}..{end}] exceeds initial memory {}",
				host.mem_backing.len()
			));
		}
		host.mem_backing[start..end].copy_from_slice(&seg.bytes);
	}

	// Build funcref table for call_indirect
	let table_size = wasm.table_min as usize;
	host.table_backing = vec![std::ptr::null(); table_size];
	for elem in &wasm.elements {
		for (i, &fidx) in elem.func_indices.iter().enumerate() {
			let slot = elem.offset as usize + i;
			if slot >= host.table_backing.len() {
				host.table_backing.resize(slot + 1, std::ptr::null());
			}
			if let Some(ptr) = compiled.func_ptr(fidx as usize, wasm.imports.len()) {
				host.table_backing[slot] = ptr;
			} else if let Some(ref lazy_mod) = compiled.lazy_module {
				let local_idx = (fidx as usize) - wasm.imports.len();
				host.lazy_slots
					.insert(slot as u32, (lazy_mod.clone(), local_idx));
			}
		}
	}

	let mem_ptr = host.mem_backing.as_mut_ptr();
	let mem_len = host.mem_backing.len();
	let table_ptr = host.table_backing.as_ptr();
	let table_len = host.table_backing.len() as u32;
	let host_ptr: *mut HostState = &mut *host;

	let mut vmctx = VmContext {
		trapped: AtomicI32::new(0),
		mem_pages: initial_pages,
		mem_max_pages: max_pages,
		table_len,
		call_depth: 0,
		mem_ptr,
		mem_len,
		table_ptr,
		host: host_ptr,
	};

	let main_fn: unsafe extern "C" fn(*mut VmContext) =
		unsafe { std::mem::transmute(compiled.main_ptr) };

	unsafe {
		main_fn(&mut vmctx);
	}

	let exit_code = vmctx.trapped.load(Ordering::Acquire);
	let logs = std::mem::take(&mut host.logs);
	let binary_frames = std::mem::take(&mut host.binary_frames);
	let error = host.error.take();

	// Explicitly drop JIT executable memory after execution completes
	unsafe {
		compiled.free_memory();
	}

	Ok(ExecOutput {
		exit_code,
		logs,
		binary_frames,
		error,
	})
}

#[allow(clippy::too_many_arguments)]
fn translate_function(
	isa: &dyn cranelift_codegen::isa::TargetIsa,
	decls: &ModuleDeclarations,
	ctx: &mut cranelift_codegen::Context,
	fb_ctx: &mut FunctionBuilderContext,
	wasm: &WasmModule,
	func_ids: &[Option<FuncId>],
	rt_grow_id: FuncId,
	rt_trap_id: FuncId,
	rt_trap_oob_id: FuncId,
	rt_lazy_id: FuncId,
	rt_interp_id: FuncId,
	rt_note_trap_id: FuncId,
	local_idx: u32,
	ft: &FuncType,
	body: &crate::wasm::FuncBody,
) -> Result<(), String> {
	let ptr_ty = isa.pointer_type();
	let rt_grow_ref = declare_func_in_func_ro(decls, rt_grow_id, &mut ctx.func);
	let rt_trap_ref = declare_func_in_func_ro(decls, rt_trap_id, &mut ctx.func);
	let rt_trap_oob_ref = declare_func_in_func_ro(decls, rt_trap_oob_id, &mut ctx.func);
	let rt_lazy_ref = declare_func_in_func_ro(decls, rt_lazy_id, &mut ctx.func);
	let rt_interp_ref = declare_func_in_func_ro(decls, rt_interp_id, &mut ctx.func);
	let rt_note_trap_ref = declare_func_in_func_ro(decls, rt_note_trap_id, &mut ctx.func);

	// Pre-declare FuncRefs lazily as needed
	let mut func_refs: Vec<Option<cranelift_codegen::ir::FuncRef>> = vec![None; func_ids.len()];
	let mut sig_refs: Vec<Option<cranelift_codegen::ir::SigRef>> = vec![None; wasm.types.len()];

	let mut fb = FunctionBuilder::new(&mut ctx.func, fb_ctx);
	let entry = fb.create_block();
	fb.append_block_params_for_function_params(entry);
	fb.switch_to_block(entry);
	fb.seal_block(entry);

	let vmctx_val = fb.block_params(entry)[0];

	// Declare locals (WASM params + body locals)
	let mut locals: Vec<Variable> = Vec::with_capacity(ft.params.len() + body.locals.len());
	for (i, &p) in ft.params.iter().enumerate() {
		let ty = cl_type(p);
		let var = fb.declare_var(ty);
		let param_val = fb.block_params(entry)[i + 1];
		fb.def_var(var, param_val);
		locals.push(var);
	}
	for &l in &body.locals {
		let ty = cl_type(l);
		let var = fb.declare_var(ty);
		let z = zero_val(&mut fb, ty);
		fb.def_var(var, z);
		locals.push(var);
	}

	// Shared trap exit block: returns dummy zeros immediately when vmctx.trapped != 0
	let trap_exit_block = fb.create_block();
	let ret_types: Vec<Type> = ft.results.iter().map(|&r| cl_type(r)).collect();

	// Native stack-overflow guard: cap JIT recursion depth before touching the guard page.
	let cur_depth = fb
		.ins()
		.load(types::I32, MemFlagsData::new(), vmctx_val, OFF_CALL_DEPTH);
	let next_depth = fb.ins().iadd_imm_s(cur_depth, 1);
	fb.ins()
		.store(MemFlagsData::new(), next_depth, vmctx_val, OFF_CALL_DEPTH);
	let too_deep =
		fb.ins()
			.icmp_imm_u(IntCC::UnsignedGreaterThan, next_depth, MAX_JIT_CALL_DEPTH as i64);
	let depth_trap_blk = fb.create_block();
	let depth_ok_blk = fb.create_block();
	fb.ins()
		.brif(too_deep, depth_trap_blk, &[], depth_ok_blk, &[]);
	fb.switch_to_block(depth_trap_blk);
	let so_code = fb.ins().iconst(types::I32, TRAP_STACK_OVERFLOW as i64);
	fb.ins().call(rt_trap_ref, &[vmctx_val, so_code]);
	fb.ins().jump(trap_exit_block, &[]);
	fb.switch_to_block(depth_ok_blk);

	let emit_dec_call_depth = |fb: &mut FunctionBuilder<'_>, vmctx_val: Value| {
		let d = fb
			.ins()
			.load(types::I32, MemFlagsData::new(), vmctx_val, OFF_CALL_DEPTH);
		let nz = fb.ins().icmp_imm_u(IntCC::NotEqual, d, 0);
		let dm1 = fb.ins().iadd_imm_s(d, -1);
		let clamped = fb.ins().select(nz, dm1, d);
		fb.ins()
			.store(MemFlagsData::new(), clamped, vmctx_val, OFF_CALL_DEPTH);
	};

	// Function-level control frame
	let fn_end_block = fb.create_block();
	let fn_res_ty = ret_types.first().copied();
	if let Some(ty) = fn_res_ty {
		fb.append_block_param(fn_end_block, ty);
	}

	let mut frames: Vec<ControlFrame> = vec![ControlFrame {
		kind: FrameKind::Func,
		result_ty: fn_res_ty,
		stack_height: 0,
		br_target: fn_end_block,
		end_block: fn_end_block,
		else_block: None,
		parent_reachable: true,
		end_reachable: false,
	}];

	let mut stack: Vec<Value> = Vec::new();
	let mut reachable = true;
	let mut cur = Cursor::new(&body.code);

	let emit_trap_check = |fb: &mut FunctionBuilder<'_>, vmctx_val: Value, trap_exit_block: Block| {
		// Volatile prevents Cranelift from hoisting the trap/terminate load out of loops.
		let trapped = fb.ins().load(
			types::I32,
			MemFlagsData::new().with_volatile(true),
			vmctx_val,
			OFF_TRAPPED,
		);
		let cont = fb.create_block();
		fb.ins().brif(trapped, trap_exit_block, &[], cont, &[]);
		fb.switch_to_block(cont);
	};

	let emit_mem_addr = |fb: &mut FunctionBuilder<'_>,
	                     vmctx_val: Value,
	                     addr_i32: Value,
	                     offset: u32,
	                     access_bytes: u32,
	                     _rt_trap_ref: cranelift_codegen::ir::FuncRef,
	                     trap_exit_block: Block|
	 -> Value {
		let addr64 = fb.ins().uextend(ptr_ty, addr_i32);
		let off64 = fb.ins().iconst(ptr_ty, offset as i64);
		let eff = fb.ins().iadd(addr64, off64);
		let end = fb.ins().iadd_imm_s(eff, access_bytes as i64);
		let mem_len = fb
			.ins()
			.load(ptr_ty, MemFlagsData::trusted(), vmctx_val, OFF_MEM_LEN);
		let oob = fb.ins().icmp(IntCC::UnsignedGreaterThan, end, mem_len);
		let trap_blk = fb.create_block();
		let ok_blk = fb.create_block();
		fb.ins().brif(oob, trap_blk, &[], ok_blk, &[]);

		fb.switch_to_block(trap_blk);
		let sz_val = fb.ins().iconst(types::I32, access_bytes as i64);
		let fn_val = fb.ins().iconst(types::I32, local_idx as i64);
		fb.ins().call(rt_trap_oob_ref, &[vmctx_val, eff, sz_val, fn_val]);
		fb.ins().jump(trap_exit_block, &[]);

		fb.switch_to_block(ok_blk);
		let base = fb
			.ins()
			.load(ptr_ty, MemFlagsData::trusted(), vmctx_val, OFF_MEM_PTR);
		fb.ins().iadd(base, eff)
	};

	while !cur.is_eof() {
		let op = cur.read_u8()?;

		// Handle control flow delimiters even when unreachable
		match op {
			0x02 => {
				// block bt
				let bt = cur.read_u8()?;
				let res_ty = if bt == 0x40 {
					None
				} else {
					Some(cl_type(ValType::from_byte(bt)?))
				};
				let end_blk = fb.create_block();
				if let Some(ty) = res_ty {
					fb.append_block_param(end_blk, ty);
				}
				frames.push(ControlFrame {
					kind: FrameKind::Block,
					result_ty: res_ty,
					stack_height: stack.len(),
					br_target: end_blk,
					end_block: end_blk,
					else_block: None,
					parent_reachable: reachable,
					end_reachable: false,
				});
				continue;
			}
			0x03 => {
				// loop bt
				let bt = cur.read_u8()?;
				let res_ty = if bt == 0x40 {
					None
				} else {
					Some(cl_type(ValType::from_byte(bt)?))
				};
				let loop_hdr = fb.create_block();
				let end_blk = fb.create_block();
				if let Some(ty) = res_ty {
					fb.append_block_param(end_blk, ty);
				}
				if reachable {
					fb.ins().jump(loop_hdr, &[]);
					fb.switch_to_block(loop_hdr);
					emit_trap_check(&mut fb, vmctx_val, trap_exit_block);
				}
				frames.push(ControlFrame {
					kind: FrameKind::Loop,
					result_ty: res_ty,
					stack_height: stack.len(),
					br_target: loop_hdr,
					end_block: end_blk,
					else_block: None,
					parent_reachable: reachable,
					end_reachable: false,
				});
				continue;
			}
			0x04 => {
				// if bt
				let bt = cur.read_u8()?;
				let res_ty = if bt == 0x40 {
					None
				} else {
					Some(cl_type(ValType::from_byte(bt)?))
				};
				let then_blk = fb.create_block();
				let else_blk = fb.create_block();
				let end_blk = fb.create_block();
				if let Some(ty) = res_ty {
					fb.append_block_param(end_blk, ty);
				}
				if reachable {
					let cond = stack.pop().ok_or("if: stack underflow")?;
					fb.ins().brif(cond, then_blk, &[], else_blk, &[]);
					fb.switch_to_block(then_blk);
				}
				frames.push(ControlFrame {
					kind: FrameKind::If,
					result_ty: res_ty,
					stack_height: stack.len(),
					br_target: end_blk,
					end_block: end_blk,
					else_block: Some(else_blk),
					parent_reachable: reachable,
					end_reachable: false,
				});
				continue;
			}
			0x05 => {
				// else
				let frame = frames.last_mut().ok_or("else without if")?;
				if frame.kind != FrameKind::If {
					return Err("else for non-if frame".to_owned());
				}
				if reachable {
					let mut args = Vec::new();
					if frame.result_ty.is_some() {
						args.push(BlockArg::Value(stack.pop().ok_or("else: missing if result")?));
					}
					fb.ins().jump(frame.end_block, &args);
					frame.end_reachable = true;
				}
				stack.truncate(frame.stack_height);
				if let Some(else_blk) = frame.else_block.take() {
					if frame.parent_reachable {
						fb.switch_to_block(else_blk);
						reachable = true;
					} else {
						reachable = false;
					}
				} else {
					return Err("duplicate else in if".to_owned());
				}
				continue;
			}
			0x0b => {
				// end
				let frame = frames.pop().ok_or("end without frame")?;
				if reachable {
					let mut args = Vec::new();
					if frame.result_ty.is_some() {
						args.push(BlockArg::Value(stack.pop().ok_or("end: missing block result")?));
					}
					fb.ins().jump(frame.end_block, &args);
				}
				// If an `if` had no `else`, wire `else_block` directly to `end_block`
				let mut any_end = reachable || frame.end_reachable;
				if frame.kind == FrameKind::If
					&& let Some(else_blk) = frame.else_block
					&& frame.parent_reachable
				{
					fb.switch_to_block(else_blk);
					fb.ins().jump(frame.end_block, &[]);
					any_end = true;
				}
				stack.truncate(frame.stack_height);
				if frames.is_empty() {
					// End of function
					fb.switch_to_block(frame.end_block);
					if any_end {
						let ret_vals: Vec<Value> = fb.block_params(frame.end_block).to_vec();
						emit_dec_call_depth(&mut fb, vmctx_val);
						fb.ins().return_(&ret_vals);
					} else {
						fb.ins().trap(TrapCode::unwrap_user(1));
					}
					break;
				}
				if any_end {
					fb.switch_to_block(frame.end_block);
					if frame.result_ty.is_some() {
						let param = fb.block_params(frame.end_block)[0];
						stack.push(param);
					}
					reachable = true;
				} else {
					reachable = false;
				}
				continue;
			}
			_ => {}
		}

		if !reachable {
			skip_immediates(op, &mut cur)?;
			continue;
		}

		match op {
			0x00 => {
				// unreachable
				let code = fb.ins().iconst(types::I32, 1);
				fb.ins().call(rt_trap_ref, &[vmctx_val, code]);
				fb.ins().jump(trap_exit_block, &[]);
				reachable = false;
			}
			0x01 => {} // nop
			0x0c => {
				// br depth
				let depth = cur.read_uleb128_u32()? as usize;
				let idx = frames
					.len()
					.checked_sub(1 + depth)
					.ok_or("br depth out of range")?;
				let is_loop = frames[idx].kind == FrameKind::Loop;
				let target = frames[idx].br_target;
				let mut args = Vec::new();
				if !is_loop && frames[idx].result_ty.is_some() {
					args.push(BlockArg::Value(stack.pop().ok_or("br: missing value")?));
				}
				if !is_loop {
					frames[idx].end_reachable = true;
				}
				fb.ins().jump(target, &args);
				reachable = false;
			}
			0x0d => {
				// br_if depth
				let depth = cur.read_uleb128_u32()? as usize;
				let cond = stack.pop().ok_or("br_if: missing cond")?;
				let idx = frames
					.len()
					.checked_sub(1 + depth)
					.ok_or("br_if depth out of range")?;
				let is_loop = frames[idx].kind == FrameKind::Loop;
				let target = frames[idx].br_target;
				let mut args = Vec::new();
				if !is_loop && frames[idx].result_ty.is_some() {
					let v = *stack.last().ok_or("br_if: missing value")?;
					args.push(BlockArg::Value(v));
				}
				if !is_loop {
					frames[idx].end_reachable = true;
				}
				let cont = fb.create_block();
				fb.ins().brif(cond, target, &args, cont, &[]);
				fb.switch_to_block(cont);
			}
			0x0f => {
				// return
				let mut ret_vals = Vec::new();
				if fn_res_ty.is_some() {
					ret_vals.push(stack.pop().ok_or("return: missing value")?);
				}
				emit_dec_call_depth(&mut fb, vmctx_val);
				fb.ins().return_(&ret_vals);
				reachable = false;
			}
			0x10 => {
				// call func_idx
				let fidx = cur.read_uleb128_u32()? as usize;
				let callee_ft = wasm.func_type(fidx as u32)?;
				let nparams = callee_ft.params.len();
				if stack.len() < nparams {
					return Err(format!("call {fidx}: stack underflow"));
				}
				let split = stack.len() - nparams;
				let mut call_args = Vec::with_capacity(1 + nparams);
				call_args.push(vmctx_val);
				call_args.extend(stack.drain(split..));

				let fref = if let Some(r) = func_refs[fidx] {
					r
				} else {
					let fid = func_ids[fidx]
						.ok_or_else(|| format!("direct call to uncompiled lazy func {fidx}"))?;
					let r = declare_func_in_func_ro(decls, fid, fb.func);
					func_refs[fidx] = Some(r);
					r
				};
				let inst = fb.ins().call(fref, &call_args);
				let results: Vec<Value> = fb.inst_results(inst).to_vec();
				emit_trap_check(&mut fb, vmctx_val, trap_exit_block);
				stack.extend(results);
			}
			0x11 => {
				// call_indirect type_idx table_idx
				let type_idx = cur.read_uleb128_u32()? as usize;
				let _table_idx = cur.read_u8()?;
				let elem_idx = stack.pop().ok_or("call_indirect: missing table index")?;
				let callee_ft = wasm
					.types
					.get(type_idx)
					.ok_or_else(|| format!("call_indirect bad type {type_idx}"))?;
				let nparams = callee_ft.params.len();
				if stack.len() < nparams {
					return Err("call_indirect: stack underflow".to_owned());
				}
				let split = stack.len() - nparams;
				let mut call_args = Vec::with_capacity(1 + nparams);
				call_args.push(vmctx_val);
				call_args.extend(stack.drain(split..));

				// Bounds check table index
				let table_len =
					fb.ins()
						.load(types::I32, MemFlagsData::trusted(), vmctx_val, OFF_TABLE_LEN);
				let oob = fb
					.ins()
					.icmp(IntCC::UnsignedGreaterThanOrEqual, elem_idx, table_len);
				let trap_blk = fb.create_block();
				let ok_blk = fb.create_block();
				fb.ins().brif(oob, trap_blk, &[], ok_blk, &[]);

				fb.switch_to_block(trap_blk);
				let code = fb.ins().iconst(types::I32, 3);
				fb.ins().call(rt_trap_ref, &[vmctx_val, code]);
				fb.ins().jump(trap_exit_block, &[]);

				fb.switch_to_block(ok_blk);
				let table_ptr =
					fb.ins()
						.load(ptr_ty, MemFlagsData::trusted(), vmctx_val, OFF_TABLE_PTR);
				let idx64 = fb.ins().uextend(ptr_ty, elem_idx);
				let byte_off = fb.ins().imul_imm_s(idx64, 8);
				let slot_addr = fb.ins().iadd(table_ptr, byte_off);
				let callee_ptr = fb.ins().load(ptr_ty, MemFlagsData::trusted(), slot_addr, 0);
				let is_closure_sig = callee_ft.params.as_slice()
					== [
						ValType::I32,
						ValType::I32,
						ValType::I64,
						ValType::I64,
						ValType::I64,
						ValType::I64,
						ValType::I64,
						ValType::I64,
					]
					&& callee_ft.results.as_slice() == [ValType::I64];
				let is_null = fb.ins().icmp_imm_s(IntCC::Equal, callee_ptr, 0);
				let results: Vec<Value> = if is_closure_sig {
					// Zero-alloc path: interpret lazy JS closures without spawning JITModule arenas.
					let interp_blk = fb.create_block();
					let native_blk = fb.create_block();
					let merge_blk = fb.create_block();
					fb.append_block_param(merge_blk, types::I64);
					fb.ins().brif(is_null, interp_blk, &[], native_blk, &[]);

					fb.switch_to_block(interp_blk);
					let mut iargs = Vec::with_capacity(10);
					iargs.push(vmctx_val);
					iargs.push(elem_idx);
					iargs.extend_from_slice(&call_args[1..]);
					let iinst = fb.ins().call(rt_interp_ref, &iargs);
					let ires = fb.inst_results(iinst)[0];
					emit_trap_check(&mut fb, vmctx_val, trap_exit_block);
					fb.ins().jump(merge_blk, &[BlockArg::Value(ires)]);

					fb.switch_to_block(native_blk);
					let sig_ref = if let Some(sr) = sig_refs[type_idx] {
						sr
					} else {
						let sig = build_signature_with_isa(isa, callee_ft);
						let sr = fb.import_signature(sig);
						sig_refs[type_idx] = Some(sr);
						sr
					};
					let ninst = fb.ins().call_indirect(sig_ref, callee_ptr, &call_args);
					let nres = fb.inst_results(ninst)[0];
					emit_trap_check(&mut fb, vmctx_val, trap_exit_block);
					fb.ins().jump(merge_blk, &[BlockArg::Value(nres)]);

					fb.switch_to_block(merge_blk);
					vec![fb.block_params(merge_blk)[0]]
				} else {
					let lazy_blk = fb.create_block();
					let call_blk = fb.create_block();
					fb.append_block_param(call_blk, ptr_ty);
					fb.ins()
						.brif(is_null, lazy_blk, &[], call_blk, &[BlockArg::Value(callee_ptr)]);

					fb.switch_to_block(lazy_blk);
					let lazy_inst = fb.ins().call(rt_lazy_ref, &[vmctx_val, elem_idx]);
					let resolved_ptr = fb.inst_results(lazy_inst)[0];
					emit_trap_check(&mut fb, vmctx_val, trap_exit_block);
					fb.ins().jump(call_blk, &[BlockArg::Value(resolved_ptr)]);

					fb.switch_to_block(call_blk);
					let final_callee = fb.block_params(call_blk)[0];
					let sig_ref = if let Some(sr) = sig_refs[type_idx] {
						sr
					} else {
						let sig = build_signature_with_isa(isa, callee_ft);
						let sr = fb.import_signature(sig);
						sig_refs[type_idx] = Some(sr);
						sr
					};
					let inst = fb.ins().call_indirect(sig_ref, final_callee, &call_args);
					let r: Vec<Value> = fb.inst_results(inst).to_vec();
					emit_trap_check(&mut fb, vmctx_val, trap_exit_block);
					r
				};
				stack.extend(results);
			}
			0x1a => {
				// drop
				stack.pop().ok_or("drop: stack underflow")?;
			}
			0x1b => {
				// select
				let c = stack.pop().ok_or("select: missing cond")?;
				let v2 = stack.pop().ok_or("select: missing v2")?;
				let v1 = stack.pop().ok_or("select: missing v1")?;
				stack.push(fb.ins().select(c, v1, v2));
			}
			0x20 => {
				// local.get
				let idx = cur.read_uleb128_u32()? as usize;
				let v = fb.use_var(locals[idx]);
				stack.push(v);
			}
			0x21 => {
				// local.set
				let idx = cur.read_uleb128_u32()? as usize;
				let v = stack.pop().ok_or("local.set: stack underflow")?;
				fb.def_var(locals[idx], v);
			}
			0x22 => {
				// local.tee
				let idx = cur.read_uleb128_u32()? as usize;
				let v = *stack.last().ok_or("local.tee: stack underflow")?;
				fb.def_var(locals[idx], v);
			}
			0x28 => {
				// i32.load
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let addr = stack.pop().ok_or("i32.load: underflow")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 4, rt_trap_ref, trap_exit_block);
				stack.push(fb.ins().load(types::I32, MemFlagsData::new(), p, 0));
			}
			0x29 => {
				// i64.load
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let addr = stack.pop().ok_or("i64.load: underflow")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 8, rt_trap_ref, trap_exit_block);
				stack.push(fb.ins().load(types::I64, MemFlagsData::new(), p, 0));
			}
			0x2a => {
				// f32.load
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let addr = stack.pop().ok_or("f32.load: underflow")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 4, rt_trap_ref, trap_exit_block);
				stack.push(fb.ins().load(types::F32, MemFlagsData::new(), p, 0));
			}
			0x2b => {
				// f64.load
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let addr = stack.pop().ok_or("f64.load: underflow")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 8, rt_trap_ref, trap_exit_block);
				stack.push(fb.ins().load(types::F64, MemFlagsData::new(), p, 0));
			}
			0x2c => {
				// i32.load8_s
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let addr = stack.pop().ok_or("i32.load8_s: underflow")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 1, rt_trap_ref, trap_exit_block);
				stack.push(fb.ins().sload8(types::I32, MemFlagsData::new(), p, 0));
			}
			0x2d => {
				// i32.load8_u
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let addr = stack.pop().ok_or("i32.load8_u: underflow")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 1, rt_trap_ref, trap_exit_block);
				stack.push(fb.ins().uload8(types::I32, MemFlagsData::new(), p, 0));
			}
			0x2e => {
				// i32.load16_s
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let addr = stack.pop().ok_or("i32.load16_s: underflow")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 2, rt_trap_ref, trap_exit_block);
				stack.push(fb.ins().sload16(types::I32, MemFlagsData::new(), p, 0));
			}
			0x2f => {
				// i32.load16_u
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let addr = stack.pop().ok_or("i32.load16_u: underflow")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 2, rt_trap_ref, trap_exit_block);
				stack.push(fb.ins().uload16(types::I32, MemFlagsData::new(), p, 0));
			}
			0x36 => {
				// i32.store
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let val = stack.pop().ok_or("i32.store: missing val")?;
				let addr = stack.pop().ok_or("i32.store: missing addr")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 4, rt_trap_ref, trap_exit_block);
				fb.ins().store(MemFlagsData::new(), val, p, 0);
			}
			0x37 => {
				// i64.store
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let val = stack.pop().ok_or("i64.store: missing val")?;
				let addr = stack.pop().ok_or("i64.store: missing addr")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 8, rt_trap_ref, trap_exit_block);
				fb.ins().store(MemFlagsData::new(), val, p, 0);
			}
			0x38 => {
				// f32.store
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let val = stack.pop().ok_or("f32.store: missing val")?;
				let addr = stack.pop().ok_or("f32.store: missing addr")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 4, rt_trap_ref, trap_exit_block);
				fb.ins().store(MemFlagsData::new(), val, p, 0);
			}
			0x39 => {
				// f64.store
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let val = stack.pop().ok_or("f64.store: missing val")?;
				let addr = stack.pop().ok_or("f64.store: missing addr")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 8, rt_trap_ref, trap_exit_block);
				fb.ins().store(MemFlagsData::new(), val, p, 0);
			}
			0x3a => {
				// i32.store8
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let val = stack.pop().ok_or("i32.store8: missing val")?;
				let addr = stack.pop().ok_or("i32.store8: missing addr")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 1, rt_trap_ref, trap_exit_block);
				fb.ins().istore8(MemFlagsData::new(), val, p, 0);
			}
			0x3b => {
				// i32.store16
				let _align = cur.read_uleb128_u32()?;
				let offset = cur.read_uleb128_u32()?;
				let val = stack.pop().ok_or("i32.store16: missing val")?;
				let addr = stack.pop().ok_or("i32.store16: missing addr")?;
				let p = emit_mem_addr(&mut fb, vmctx_val, addr, offset, 2, rt_trap_ref, trap_exit_block);
				fb.ins().istore16(MemFlagsData::new(), val, p, 0);
			}
			0x3f => {
				// memory.size
				let _mem_idx = cur.read_u8()?;
				let pages =
					fb.ins()
						.load(types::I32, MemFlagsData::trusted(), vmctx_val, OFF_MEM_PAGES);
				stack.push(pages);
			}
			0x40 => {
				// memory.grow
				let _mem_idx = cur.read_u8()?;
				let delta = stack.pop().ok_or("memory.grow: missing delta")?;
				let inst = fb.ins().call(rt_grow_ref, &[vmctx_val, delta]);
				let prev = fb.inst_results(inst)[0];
				stack.push(prev);
			}
			0x41 => {
				let v = cur.read_sleb128_i32()?;
				stack.push(fb.ins().iconst(types::I32, v as i64));
			}
			0x42 => {
				let v = cur.read_sleb128_i64()?;
				stack.push(fb.ins().iconst(types::I64, v));
			}
			0x44 => {
				let v = cur.read_f64()?;
				stack.push(fb.ins().f64const(v));
			}
			// i32 comparisons
			0x45 => {
				let a = stack.pop().ok_or("i32.eqz")?;
				let cmp = fb.ins().icmp_imm_s(IntCC::Equal, a, 0);
				stack.push(fb.ins().uextend(types::I32, cmp));
			}
			0x46..=0x4f => {
				let b = stack.pop().ok_or("i32 cmp b")?;
				let a = stack.pop().ok_or("i32 cmp a")?;
				let cc = match op {
					0x46 => IntCC::Equal,
					0x47 => IntCC::NotEqual,
					0x48 => IntCC::SignedLessThan,
					0x49 => IntCC::UnsignedLessThan,
					0x4a => IntCC::SignedGreaterThan,
					0x4b => IntCC::UnsignedGreaterThan,
					0x4c => IntCC::SignedLessThanOrEqual,
					0x4d => IntCC::UnsignedLessThanOrEqual,
					0x4e => IntCC::SignedGreaterThanOrEqual,
					0x4f => IntCC::UnsignedGreaterThanOrEqual,
					_ => unreachable!(),
				};
				let cmp = fb.ins().icmp(cc, a, b);
				stack.push(fb.ins().uextend(types::I32, cmp));
			}
			// i64 comparisons
			0x50 => {
				let a = stack.pop().ok_or("i64.eqz")?;
				let cmp = fb.ins().icmp_imm_s(IntCC::Equal, a, 0);
				stack.push(fb.ins().uextend(types::I32, cmp));
			}
			0x51..=0x5a => {
				let b = stack.pop().ok_or("i64 cmp b")?;
				let a = stack.pop().ok_or("i64 cmp a")?;
				let cc = match op {
					0x51 => IntCC::Equal,
					0x52 => IntCC::NotEqual,
					0x53 => IntCC::SignedLessThan,
					0x54 => IntCC::UnsignedLessThan,
					0x55 => IntCC::SignedGreaterThan,
					0x56 => IntCC::UnsignedGreaterThan,
					0x57 => IntCC::SignedLessThanOrEqual,
					0x58 => IntCC::UnsignedLessThanOrEqual,
					0x59 => IntCC::SignedGreaterThanOrEqual,
					0x5a => IntCC::UnsignedGreaterThanOrEqual,
					_ => unreachable!(),
				};
				let cmp = fb.ins().icmp(cc, a, b);
				stack.push(fb.ins().uextend(types::I32, cmp));
			}
			// f64 comparisons
			0x61..=0x66 => {
				let b = stack.pop().ok_or("f64 cmp b")?;
				let a = stack.pop().ok_or("f64 cmp a")?;
				let cc = match op {
					0x61 => FloatCC::Equal,
					0x62 => FloatCC::NotEqual,
					0x63 => FloatCC::LessThan,
					0x64 => FloatCC::GreaterThan,
					0x65 => FloatCC::LessThanOrEqual,
					0x66 => FloatCC::GreaterThanOrEqual,
					_ => unreachable!(),
				};
				let cmp = fb.ins().fcmp(cc, a, b);
				stack.push(fb.ins().uextend(types::I32, cmp));
			}
			// i32 arithmetic
			0x67 => {
				let a = stack.pop().ok_or("i32.clz")?;
				stack.push(fb.ins().clz(a));
			}
			0x6a => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().iadd(a, b));
			}
			0x6b => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().isub(a, b));
			}
			0x6c => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().imul(a, b));
			}
			0x6d => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().sdiv(a, b));
			}
			0x6e => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().udiv(a, b));
			}
			0x6f => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().srem(a, b));
			}
			0x70 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().urem(a, b));
			}
			0x71 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().band(a, b));
			}
			0x72 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().bor(a, b));
			}
			0x73 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().bxor(a, b));
			}
			0x74 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().ishl(a, b));
			}
			0x75 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().sshr(a, b));
			}
			0x76 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().ushr(a, b));
			}
			// i64 arithmetic
			0x7c => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().iadd(a, b));
			}
			0x7d => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().isub(a, b));
			}
			0x7e => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().imul(a, b));
			}
			0x7f => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().sdiv(a, b));
			}
			0x80 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().udiv(a, b));
			}
			0x81 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().srem(a, b));
			}
			0x82 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().urem(a, b));
			}
			0x83 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().band(a, b));
			}
			0x84 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().bor(a, b));
			}
			0x85 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().bxor(a, b));
			}
			0x86 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().ishl(a, b));
			}
			0x87 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().sshr(a, b));
			}
			0x88 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().ushr(a, b));
			}
			// f64 unary/binary
			0x99 => {
				let a = stack.pop().ok_or("f64.abs")?;
				stack.push(fb.ins().fabs(a));
			}
			0x9a => {
				let a = stack.pop().ok_or("f64.neg")?;
				stack.push(fb.ins().fneg(a));
			}
			0x9b => {
				let a = stack.pop().ok_or("f64.ceil")?;
				stack.push(fb.ins().ceil(a));
			}
			0x9c => {
				let a = stack.pop().ok_or("f64.floor")?;
				stack.push(fb.ins().floor(a));
			}
			0x9d => {
				let a = stack.pop().ok_or("f64.trunc")?;
				stack.push(fb.ins().trunc(a));
			}
			0x9e => {
				let a = stack.pop().ok_or("f64.nearest")?;
				stack.push(fb.ins().nearest(a));
			}
			0x9f => {
				let a = stack.pop().ok_or("f64.sqrt")?;
				stack.push(fb.ins().sqrt(a));
			}
			0xa0 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().fadd(a, b));
			}
			0xa1 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().fsub(a, b));
			}
			0xa2 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().fmul(a, b));
			}
			0xa3 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().fdiv(a, b));
			}
			0xa4 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().fmin(a, b));
			}
			0xa5 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().fmax(a, b));
			}
			0xa6 => {
				let (b, a) = pop2(&mut stack)?;
				stack.push(fb.ins().fcopysign(a, b));
			}
			// Conversions
			0xa7 => {
				let a = stack.pop().ok_or("i32.wrap_i64")?;
				stack.push(fb.ins().ireduce(types::I32, a));
			}
			0xaa => {
				let a = stack.pop().ok_or("i32.trunc_f64_s")?;
				stack.push(fb.ins().fcvt_to_sint_sat(types::I32, a));
			}
			0xab => {
				let a = stack.pop().ok_or("i32.trunc_f64_u")?;
				stack.push(fb.ins().fcvt_to_uint_sat(types::I32, a));
			}
			0xac => {
				let a = stack.pop().ok_or("i64.extend_i32_s")?;
				stack.push(fb.ins().sextend(types::I64, a));
			}
			0xad => {
				let a = stack.pop().ok_or("i64.extend_i32_u")?;
				stack.push(fb.ins().uextend(types::I64, a));
			}
			0xb0 => {
				let a = stack.pop().ok_or("i64.trunc_f64_s")?;
				stack.push(fb.ins().fcvt_to_sint_sat(types::I64, a));
			}
			0xb1 => {
				let a = stack.pop().ok_or("i64.trunc_f64_u")?;
				stack.push(fb.ins().fcvt_to_uint_sat(types::I64, a));
			}
			0xb6 => {
				let a = stack.pop().ok_or("f32.demote_f64")?;
				stack.push(fb.ins().fdemote(types::F32, a));
			}
			0xb7 => {
				let a = stack.pop().ok_or("f64.convert_i32_s")?;
				stack.push(fb.ins().fcvt_from_sint(types::F64, a));
			}
			0xb8 => {
				let a = stack.pop().ok_or("f64.convert_i32_u")?;
				stack.push(fb.ins().fcvt_from_uint(types::F64, a));
			}
			0xb9 => {
				let a = stack.pop().ok_or("f64.convert_i64_s")?;
				stack.push(fb.ins().fcvt_from_sint(types::F64, a));
			}
			0xba => {
				let a = stack.pop().ok_or("f64.convert_i64_u")?;
				stack.push(fb.ins().fcvt_from_uint(types::F64, a));
			}
			0xbb => {
				let a = stack.pop().ok_or("f64.promote_f32")?;
				stack.push(fb.ins().fpromote(types::F64, a));
			}
			0xbc => {
				let a = stack.pop().ok_or("i32.reinterpret_f32")?;
				stack.push(fb.ins().bitcast(types::I32, MemFlagsData::new(), a));
			}
			0xbd => {
				let a = stack.pop().ok_or("i64.reinterpret_f64")?;
				stack.push(fb.ins().bitcast(types::I64, MemFlagsData::new(), a));
			}
			0xbe => {
				let a = stack.pop().ok_or("f32.reinterpret_i32")?;
				stack.push(fb.ins().bitcast(types::F32, MemFlagsData::new(), a));
			}
			0xbf => {
				let a = stack.pop().ok_or("f64.reinterpret_i64")?;
				stack.push(fb.ins().bitcast(types::F64, MemFlagsData::new(), a));
			}
			other => {
				return Err(crate::wasm::hex_err("unsupported wasm opcode 0x", other));
			}
		}
	}

	// Emit trap_exit_block body: record unwind frame and return dummy zero(s)
	fb.switch_to_block(trap_exit_block);
	emit_dec_call_depth(&mut fb, vmctx_val);
	let is_interp_val = fb.ins().iconst(types::I32, 0);
	let trap_fn_val = fb.ins().iconst(types::I32, local_idx as i64);
	let trap_mb_val = fb.ins().iconst(types::I32, wasm.bodies.len() as i64);
	fb.ins().call(rt_note_trap_ref, &[vmctx_val, is_interp_val, trap_fn_val, trap_mb_val]);
	let trap_rets: Vec<Value> = ret_types.iter().map(|&ty| zero_val(&mut fb, ty)).collect();
	fb.ins().return_(&trap_rets);

	fb.seal_all_blocks();
	fb.finalize(isa.frontend_config());
	Ok(())
}

fn pop2(stack: &mut Vec<Value>) -> Result<(Value, Value), String> {
	let b = stack.pop().ok_or("stack underflow (rhs)")?;
	let a = stack.pop().ok_or("stack underflow (lhs)")?;
	Ok((b, a))
}

fn skip_immediates(op: u8, cur: &mut Cursor<'_>) -> Result<(), String> {
	match op {
		0x0c | 0x0d | 0x10 | 0x20..=0x24 => {
			let _ = cur.read_uleb128_u32()?;
		}
		0x11 => {
			let _ = cur.read_uleb128_u32()?;
			let _ = cur.read_u8()?;
		}
		0x28..=0x3e => {
			let _ = cur.read_uleb128_u32()?;
			let _ = cur.read_uleb128_u32()?;
		}
		0x3f | 0x40 => {
			let _ = cur.read_u8()?;
		}
		0x41 => {
			let _ = cur.read_sleb128_i32()?;
		}
		0x42 => {
			let _ = cur.read_sleb128_i64()?;
		}
		0x43 => {
			let _ = cur.read_bytes(4)?;
		}
		0x44 => {
			let _ = cur.read_bytes(8)?;
		}
		_ => {}
	}
	Ok(())
}
