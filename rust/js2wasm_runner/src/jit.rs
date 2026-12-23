//! Cranelift JIT compiler and executor for MVP WebAssembly modules emitted by `js2wasm`.

use cranelift_codegen::ir::condcodes::{FloatCC, IntCC};
use cranelift_codegen::ir::{
	AbiParam, Block, BlockArg, InstBuilder, MemFlagsData, Signature, TrapCode, Type, Value, types,
};
use cranelift_frontend::{FunctionBuilder, FunctionBuilderContext, Variable};
use cranelift_jit::{JITBuilder, JITModule};
use cranelift_module::{FuncId, Linkage, Module};

use std::sync::atomic::{AtomicI32, Ordering};

use crate::runtime::{
	HostState, JsError, OFF_MEM_LEN, OFF_MEM_PAGES, OFF_MEM_PTR, OFF_TABLE_LEN, OFF_TABLE_PTR,
	OFF_TRAPPED, TRAP_TERMINATED, VmContext, host_global_call, host_global_get, host_global_set,
	host_log, host_throw_error, host_vdom_add_listener, host_vdom_append_child, host_vdom_create_el,
	host_vdom_get_attr, host_vdom_get_by_id, host_vdom_get_text, host_vdom_set_attr,
	host_vdom_set_text, rt_memory_grow, rt_trap,
};
use crate::wasm::{Cursor, FuncType, ValType, WasmModule};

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

fn build_signature(module: &JITModule, ft: &FuncType) -> Signature {
	let mut sig = module.make_signature();
	// Hidden arg 0: vmctx pointer
	let ptr_ty = module.target_config().pointer_type();
	sig.params.push(AbiParam::new(ptr_ty));
	for &p in &ft.params {
		sig.params.push(AbiParam::new(cl_type(p)));
	}
	for &r in &ft.results {
		sig.returns.push(AbiParam::new(cl_type(r)));
	}
	sig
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

pub struct CompiledModule {
	pub jit: JITModule,
	pub func_ids: Vec<FuncId>,
	pub main_ptr: *const u8,
	pub invoke_val_ptr: Option<*const u8>,
	pub invoke_val_n_ptr: Option<*const u8>,
	pub promise_drain_ptr: Option<*const u8>,
	pub promise_take_unhandled_ptr: Option<*const u8>,
	pub promise_get_state_ptr: Option<*const u8>,
	pub promise_get_value_ptr: Option<*const u8>,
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
	let mut builder = JITBuilder::new(cranelift_module::default_libcall_names())
		.map_err(|e| format!("JITBuilder::new failed: {e}"))?;

	// Register runtime helpers
	builder.symbol("__rt_memory_grow", rt_memory_grow as *const u8);
	builder.symbol("__rt_trap", rt_trap as *const u8);

	// Register `env.*` host imports (each vdom_* dispatches via Js2wasmHostBindings)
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

	let mut jit = JITModule::new(builder);
	let ptr_ty = jit.target_config().pointer_type();

	// Declare runtime helper functions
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

	// Declare all WASM functions (imports first, then defined functions)
	let total_funcs = wasm.imports.len() + wasm.bodies.len();
	let mut func_ids: Vec<FuncId> = Vec::with_capacity(total_funcs);

	for imp in &wasm.imports {
		let ft = wasm
			.types
			.get(imp.type_idx as usize)
			.ok_or_else(|| format!("import {}::{} bad type idx {}", imp.module, imp.name, imp.type_idx))?;
		let sig = build_signature(&jit, ft);
		let sym = format!("{}::{}", imp.module, imp.name);
		let id = jit
			.declare_function(&sym, Linkage::Import, &sig)
			.map_err(|e| format!("declare import {sym}: {e}"))?;
		func_ids.push(id);
	}

	for (i, &type_idx) in wasm.func_type_indices.iter().enumerate() {
		let ft = wasm
			.types
			.get(type_idx as usize)
			.ok_or_else(|| format!("func {i} bad type idx {type_idx}"))?;
		let sig = build_signature(&jit, ft);
		let sym = format!("wasm_fn_{i}");
		let id = jit
			.declare_function(&sym, Linkage::Local, &sig)
			.map_err(|e| format!("declare {sym}: {e}"))?;
		func_ids.push(id);
	}

	// Translate and define every WASM function body
	let mut ctx = jit.make_context();
	let mut fb_ctx = FunctionBuilderContext::new();

	for (local_idx, body) in wasm.bodies.iter().enumerate() {
		if let Some(flag) = trap
			&& flag.load(Ordering::Acquire) != 0
		{
			if flag.load(Ordering::Acquire) == TRAP_TERMINATED {
				unsafe {
					jit.free_memory();
				}
				return Err(COMPILE_TERMINATED_MSG.to_owned());
			}
			unsafe {
				jit.free_memory();
			}
			return Err("compilation aborted by trap flag".to_owned());
		}
		let func_idx = wasm.imports.len() + local_idx;
		let ft = wasm.func_type(func_idx as u32)?;
		ctx.func.signature = build_signature(&jit, ft);

		translate_function(
			&mut jit,
			&mut ctx,
			&mut fb_ctx,
			wasm,
			&func_ids,
			rt_grow_id,
			rt_trap_id,
			ft,
			body,
		)
		.map_err(|e| format!("translate wasm_fn_{local_idx} (func {func_idx}): {e}"))?;

		jit.define_function(func_ids[func_idx], &mut ctx)
			.map_err(|e| format!("define wasm_fn_{local_idx}: {e:?}"))?;
		jit.clear_context(&mut ctx);
	}

	if let Some(flag) = trap
		&& flag.load(Ordering::Acquire) != 0
	{
		unsafe {
			jit.free_memory();
		}
		return Err(COMPILE_TERMINATED_MSG.to_owned());
	}

	jit.finalize_definitions()
		.map_err(|e| format!("finalize_definitions: {e}"))?;

	let main_idx = wasm
		.export_func("__vdom_main")
		.ok_or_else(|| "wasm module missing __vdom_main export".to_owned())?;
	let main_ptr = jit.get_finalized_function(func_ids[main_idx as usize]);
	let invoke_val_ptr = wasm
		.export_func("__vdom_invoke_val")
		.map(|idx| jit.get_finalized_function(func_ids[idx as usize]));
	let invoke_val_n_ptr = wasm
		.export_func("__vdom_invoke_val_n")
		.map(|idx| jit.get_finalized_function(func_ids[idx as usize]));
	let promise_drain_ptr = wasm
		.export_func("__promise_drain")
		.map(|idx| jit.get_finalized_function(func_ids[idx as usize]));
	let promise_take_unhandled_ptr = wasm
		.export_func("__promise_take_unhandled")
		.map(|idx| jit.get_finalized_function(func_ids[idx as usize]));
	let promise_get_state_ptr = wasm
		.export_func("__promise_get_state")
		.map(|idx| jit.get_finalized_function(func_ids[idx as usize]));
	let promise_get_value_ptr = wasm
		.export_func("__promise_get_value")
		.map(|idx| jit.get_finalized_function(func_ids[idx as usize]));

	Ok(CompiledModule {
		jit,
		func_ids,
		main_ptr,
		invoke_val_ptr,
		invoke_val_n_ptr,
		promise_drain_ptr,
		promise_take_unhandled_ptr,
		promise_get_state_ptr,
		promise_get_value_ptr,
	})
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
			let fid = *compiled
				.func_ids
				.get(fidx as usize)
				.ok_or_else(|| format!("element references invalid func {fidx}"))?;
			host.table_backing[slot] = compiled.jit.get_finalized_function(fid);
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
		compiled.jit.free_memory();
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
	jit: &mut JITModule,
	ctx: &mut cranelift_codegen::Context,
	fb_ctx: &mut FunctionBuilderContext,
	wasm: &WasmModule,
	func_ids: &[FuncId],
	rt_grow_id: FuncId,
	rt_trap_id: FuncId,
	ft: &FuncType,
	body: &crate::wasm::FuncBody,
) -> Result<(), String> {
	let ptr_ty = jit.target_config().pointer_type();
	let rt_grow_ref = jit.declare_func_in_func(rt_grow_id, &mut ctx.func);
	let rt_trap_ref = jit.declare_func_in_func(rt_trap_id, &mut ctx.func);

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
	                     rt_trap_ref: cranelift_codegen::ir::FuncRef,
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
		let code = fb.ins().iconst(types::I32, 2);
		fb.ins().call(rt_trap_ref, &[vmctx_val, code]);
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
					let r = jit.declare_func_in_func(func_ids[fidx], fb.func);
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

				let sig_ref = if let Some(sr) = sig_refs[type_idx] {
					sr
				} else {
					let sig = build_signature(jit, callee_ft);
					let sr = fb.import_signature(sig);
					sig_refs[type_idx] = Some(sr);
					sr
				};
				let inst = fb.ins().call_indirect(sig_ref, callee_ptr, &call_args);
				let results: Vec<Value> = fb.inst_results(inst).to_vec();
				emit_trap_check(&mut fb, vmctx_val, trap_exit_block);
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
				return Err(format!("unsupported wasm opcode 0x{other:02x}"));
			}
		}
	}

	// Emit trap_exit_block body: return dummy zero(s)
	fb.switch_to_block(trap_exit_block);
	let trap_rets: Vec<Value> = ret_types.iter().map(|&ty| zero_val(&mut fb, ty)).collect();
	fb.ins().return_(&trap_rets);

	fb.seal_all_blocks();
	fb.finalize(jit.target_config());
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
