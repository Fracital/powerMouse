//! Zero-allocation MVP WebAssembly bytecode interpreter for large `js2wasm`
//! modules (> 12,000 functions, e.g. Discord's 13.6 MB `web.*.js` bundle).
//!
//! Avoids spawning thousands of per-function `JITModule` mmap arenas while
//! still calling eagerly JIT-compiled runtime helpers and `env::*` host
//! functions at native speed.

use std::sync::Arc;
use std::sync::atomic::Ordering;

use crate::jit::LazyModule;
use crate::runtime::{
	JsError, VmContext, host_ext_ab_copy_to_js, host_ext_ab_read, host_ext_ab_write,
	host_global_call, host_global_get, host_global_set, host_log,
	host_throw_error, host_vdom_add_listener, host_vdom_append_child, host_vdom_create_el,
	host_vdom_get_attr, host_vdom_get_by_id, host_vdom_get_text, host_vdom_set_attr,
	host_vdom_set_text, rt_memory_grow, rt_note_trap_frame, rt_trap,
};
use crate::wasm::{Cursor, FuncType, ValType};

#[derive(Clone, Copy, Debug)]
pub enum Val {
	I32(i32),
	I64(i64),
	F32(f32),
	F64(f64),
}

impl Val {
	#[inline]
	fn zero(vt: ValType) -> Self {
		match vt {
			ValType::I32 => Self::I32(0),
			ValType::I64 => Self::I64(0),
			ValType::F32 => Self::F32(0.0),
			ValType::F64 => Self::F64(0.0),
		}
	}
	#[inline]
	fn as_i32(self) -> i32 {
		match self {
			Self::I32(v) => v,
			Self::I64(v) => v as i32,
			Self::F32(v) => v.to_bits() as i32,
			Self::F64(v) => v.to_bits() as i32,
		}
	}
	#[inline]
	fn as_i64(self) -> i64 {
		match self {
			Self::I64(v) => v,
			Self::I32(v) => v as i64,
			Self::F32(v) => v.to_bits() as i64,
			Self::F64(v) => v.to_bits() as i64,
		}
	}
	#[inline]
	fn as_f32(self) -> f32 {
		match self {
			Self::F32(v) => v,
			Self::I32(v) => f32::from_bits(v as u32),
			Self::F64(v) => v as f32,
			Self::I64(v) => f32::from_bits(v as u32),
		}
	}
	#[inline]
	fn as_f64(self) -> f64 {
		match self {
			Self::F64(v) => v,
			Self::I64(v) => f64::from_bits(v as u64),
			Self::F32(v) => v as f64,
			Self::I32(v) => f64::from_bits(v as u32 as u64),
		}
	}
}

/// Precomputed branch targets for a single Wasm function body.
pub struct JumpTable {
	/// Maps byte offset of `block`/`loop`/`if` opcode -> byte offset right after matching `end`.
	pub end_after: Vec<u32>,
	/// Maps byte offset of `if` opcode -> byte offset right after `else` (or `u32::MAX` if no `else`).
	pub else_after: Vec<u32>,
	/// Maps byte offset of `else` opcode -> byte offset right after matching `end`.
	pub else_end_after: Vec<u32>,
	/// Has-result flag (`true` if blocktype != 0x40) keyed by opcode offset.
	pub block_has_result: Vec<u8>,
}

impl JumpTable {
	pub fn build(code: &[u8]) -> Result<Self, String> {
		let len = code.len();
		let mut end_after = vec![u32::MAX; len];
		let mut else_after = vec![u32::MAX; len];
		let mut else_end_after = vec![u32::MAX; len];
		let mut block_has_result = vec![0u8; len];
		let mut stack: Vec<(u8, usize, Option<usize>)> = Vec::new();
		let mut cur = Cursor::new(code);
		let mut pos = 0usize;
		while !cur.is_eof() {
			let op_pos = pos;
			let op = cur.read_u8()?;
			match op {
				0x02 | 0x03 | 0x04 => {
					let bt = cur.read_u8()?;
					block_has_result[op_pos] = if bt != 0x40 { 1 } else { 0 };
					stack.push((op, op_pos, None));
				}
				0x05 => {
					let after_else = code.len() - cur.remaining().len();
					if let Some(top) = stack.last_mut() {
						else_after[top.1] = after_else as u32;
						top.2 = Some(op_pos);
					}
				}
				0x0b => {
					let after_end = code.len() - cur.remaining().len();
					if let Some((_, start_pos, else_pos)) = stack.pop() {
						end_after[start_pos] = after_end as u32;
						if let Some(ep) = else_pos {
							else_end_after[ep] = after_end as u32;
						}
					}
				}
				_ => skip_imm(op, &mut cur)?,
			}
			pos = code.len() - cur.remaining().len();
		}
		Ok(Self {
			end_after,
			else_after,
			else_end_after,
			block_has_result,
		})
	}
}

fn skip_imm(op: u8, cur: &mut Cursor<'_>) -> Result<(), String> {
	match op {
		0x0c | 0x0d | 0x10 | 0x20..=0x24 => {
			let _ = cur.read_uleb128_u32()?;
		}
		0x0e => {
			let count = cur.read_uleb128_u32()?;
			for _ in 0..count {
				let _ = cur.read_uleb128_u32()?;
			}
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

#[inline]
fn read_uleb(code: &[u8], pc: &mut usize) -> u32 {
	let mut res: u32 = 0;
	let mut shift = 0u32;
	loop {
		let b = code[*pc];
		*pc += 1;
		res |= ((b & 0x7f) as u32) << shift;
		if (b & 0x80) == 0 {
			return res;
		}
		shift += 7;
	}
}

#[inline]
fn read_sleb32(code: &[u8], pc: &mut usize) -> i32 {
	let mut res: i32 = 0;
	let mut shift = 0u32;
	let mut b: u8;
	loop {
		b = code[*pc];
		*pc += 1;
		res |= ((b & 0x7f) as i32) << shift;
		shift += 7;
		if (b & 0x80) == 0 {
			break;
		}
	}
	if shift < 32 && (b & 0x40) != 0 {
		res |= !0i32 << shift;
	}
	res
}

#[inline]
fn read_sleb64(code: &[u8], pc: &mut usize) -> i64 {
	let mut res: i64 = 0;
	let mut shift = 0u32;
	let mut b: u8;
	loop {
		b = code[*pc];
		*pc += 1;
		res |= ((b & 0x7f) as i64) << shift;
		shift += 7;
		if (b & 0x80) == 0 {
			break;
		}
	}
	if shift < 64 && (b & 0x40) != 0 {
		res |= !0i64 << shift;
	}
	res
}

struct Frame {
	is_loop: bool,
	has_result: bool,
	stack_height: usize,
	/// Target pc for `br` / `br_if` (loop header for loops, after-`end` for blocks/ifs).
	br_target: usize,
	/// Offset right after matching `end`.
	end_after: usize,
}

#[inline]
unsafe fn trap(vmctx: *mut VmContext, code: i32) {
	unsafe { rt_trap(vmctx, code) };
}

#[inline]
unsafe fn mem_load<const N: usize>(vmctx: *mut VmContext, addr: usize) -> Option<[u8; N]> {
	let ctx = unsafe { &*vmctx };
	let Some(end) = addr.checked_add(N) else {
		unsafe {
			set_interp_err(
				vmctx,
				format!(
					"out of bounds memory access (interp overflow addr=0x{addr:x} size={N} mem_len=0x{:x} pages={}/{})",
					ctx.mem_len, ctx.mem_pages, ctx.mem_max_pages
				),
			);
		}
		return None;
	};
	if end > ctx.mem_len {
		unsafe {
			let stack = crate::runtime::format_js_stack_compact(vmctx, 8);
			set_interp_err(
				vmctx,
				format!(
					"out of bounds memory access (interp addr=0x{addr:x} size={N} mem_len=0x{:x} pages={}/{} stack={stack})",
					ctx.mem_len, ctx.mem_pages, ctx.mem_max_pages
				),
			);
		}
		return None;
	}
	let mut buf = [0u8; N];
	unsafe {
		std::ptr::copy_nonoverlapping(ctx.mem_ptr.add(addr), buf.as_mut_ptr(), N);
	}
	Some(buf)
}

#[inline]
unsafe fn mem_store<const N: usize>(vmctx: *mut VmContext, addr: usize, bytes: [u8; N]) -> bool {
	let ctx = unsafe { &*vmctx };
	let Some(end) = addr.checked_add(N) else {
		unsafe {
			set_interp_err(
				vmctx,
				format!(
					"out of bounds memory access (interp store overflow addr=0x{addr:x} size={N} mem_len=0x{:x} pages={}/{})",
					ctx.mem_len, ctx.mem_pages, ctx.mem_max_pages
				),
			);
		}
		return false;
	};
	if end > ctx.mem_len {
		unsafe {
			set_interp_err(
				vmctx,
				format!(
					"out of bounds memory access (interp store addr=0x{addr:x} size={N} mem_len=0x{:x} pages={}/{})",
					ctx.mem_len, ctx.mem_pages, ctx.mem_max_pages
				),
			);
		}
		return false;
	}
	unsafe {
		std::ptr::copy_nonoverlapping(bytes.as_ptr(), ctx.mem_ptr.add(addr), N);
	}
	true
}

unsafe fn set_interp_err(vmctx: *mut VmContext, msg: String) {
	let ctx = unsafe { &mut *vmctx };
	ctx.trapped.store(1, Ordering::Release);
	let host = unsafe { &mut *ctx.host };
	if host.error.is_none() {
		host.error = Some(JsError {
			name: "RuntimeError".to_owned(),
			message: msg,
			loc_idx: -1,
		});
	}
}

unsafe fn call_env_import(
	vmctx: *mut VmContext,
	module: &str,
	name: &str,
	args: &[Val],
) -> Option<Val> {
	if module != "env" {
		let mut msg = String::with_capacity(21 + module.len() + name.len());
		msg.push_str("unsupported import ");
		msg.push_str(module);
		msg.push_str("::");
		msg.push_str(name);
		unsafe { set_interp_err(vmctx, msg) };
		return None;
	}
	match name {
		"log" => {
			unsafe { host_log(vmctx, args[0].as_i32(), args[1].as_i32()) };
			None
		}
		"throw_error" => {
			unsafe {
				host_throw_error(
					vmctx,
					args[0].as_i32(),
					args[1].as_i32(),
					args[2].as_i32(),
					args[3].as_i32(),
					args[4].as_i32(),
				)
			};
			None
		}
		"global_get" => {
			let r = unsafe { host_global_get(vmctx, args[0].as_i32(), args[1].as_i32()) };
			Some(Val::I64(r))
		}
		"global_set" => {
			unsafe { host_global_set(vmctx, args[0].as_i32(), args[1].as_i32(), args[2].as_i64()) };
			None
		}
		"global_call" => {
			let r = unsafe {
				host_global_call(
					vmctx,
					args[0].as_i32(),
					args[1].as_i32(),
					args[2].as_i64(),
					args[3].as_i64(),
				)
			};
			Some(Val::I64(r))
		}
		"vdom_get_by_id" => Some(Val::I32(unsafe {
			host_vdom_get_by_id(vmctx, args[0].as_i32(), args[1].as_i32())
		})),
		"vdom_create_el" => Some(Val::I32(unsafe {
			host_vdom_create_el(vmctx, args[0].as_i32(), args[1].as_i32())
		})),
		"vdom_append_child" => Some(Val::I32(unsafe {
			host_vdom_append_child(vmctx, args[0].as_i32(), args[1].as_i32())
		})),
		"vdom_set_text" => {
			unsafe {
				host_vdom_set_text(
					vmctx,
					args[0].as_i32(),
					args[1].as_i32(),
					args[2].as_i32(),
				)
			};
			None
		}
		"vdom_get_text" => Some(Val::I32(unsafe {
			host_vdom_get_text(
				vmctx,
				args[0].as_i32(),
				args[1].as_i32(),
				args[2].as_i32(),
			)
		})),
		"vdom_set_attr" => {
			unsafe {
				host_vdom_set_attr(
					vmctx,
					args[0].as_i32(),
					args[1].as_i32(),
					args[2].as_i32(),
					args[3].as_i32(),
					args[4].as_i32(),
				)
			};
			None
		}
		"vdom_get_attr" => Some(Val::I32(unsafe {
			host_vdom_get_attr(
				vmctx,
				args[0].as_i32(),
				args[1].as_i32(),
				args[2].as_i32(),
				args[3].as_i32(),
				args[4].as_i32(),
			)
		})),
		"vdom_add_listener" => {
			unsafe {
				host_vdom_add_listener(
					vmctx,
					args[0].as_i32(),
					args[1].as_i32(),
					args[2].as_i32(),
					args[3].as_i32(),
				)
			};
			None
		}
		"ext_ab_read" => Some(Val::I64(unsafe {
			host_ext_ab_read(
				vmctx,
				args[0].as_i32(),
				args[1].as_i32(),
				args[2].as_i32(),
				args[3].as_i32(),
			)
		})),
		"ext_ab_write" => {
			unsafe {
				host_ext_ab_write(
					vmctx,
					args[0].as_i32(),
					args[1].as_i32(),
					args[2].as_i32(),
					args[3].as_i32(),
					args[4].as_i64(),
				)
			};
			None
		}
		"ext_ab_copy_to_js" => {
			unsafe {
				host_ext_ab_copy_to_js(
					vmctx,
					args[0].as_i32(),
					args[1].as_i32(),
					args[2].as_i32(),
					args[3].as_i32(),
				)
			};
			None
		}
		other => {
			let mut msg = String::with_capacity(25 + other.len());
			msg.push_str("unsupported env import '");
			msg.push_str(other);
			msg.push('\'');
			unsafe { set_interp_err(vmctx, msg) };
			None
		}
	}
}

unsafe fn call_native_helper(
	ptr: *const u8,
	vmctx: *mut VmContext,
	ft: &FuncType,
	a: &[Val],
) -> Result<Option<Val>, String> {
	use ValType::*;
	unsafe {
		match (ft.params.as_slice(), ft.results.as_slice()) {
			([], []) => {
				let f: extern "C" fn(*mut VmContext) = std::mem::transmute(ptr);
				f(vmctx);
				Ok(None)
			}
			([], [I32]) => {
				let f: extern "C" fn(*mut VmContext) -> i32 = std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(vmctx))))
			}
			([], [I64]) => {
				let f: extern "C" fn(*mut VmContext) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(vmctx))))
			}
			([I32], []) => {
				let f: extern "C" fn(*mut VmContext, i32) = std::mem::transmute(ptr);
				f(vmctx, a[0].as_i32());
				Ok(None)
			}
			([I32], [I32]) => {
				let f: extern "C" fn(*mut VmContext, i32) -> i32 = std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(vmctx, a[0].as_i32()))))
			}
			([I32], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i32) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(vmctx, a[0].as_i32()))))
			}
			([I64], [I32]) => {
				let f: extern "C" fn(*mut VmContext, i64) -> i32 = std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(vmctx, a[0].as_i64()))))
			}
			([I64], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i64) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(vmctx, a[0].as_i64()))))
			}
			([I64], [F64]) => {
				let f: extern "C" fn(*mut VmContext, i64) -> f64 = std::mem::transmute(ptr);
				Ok(Some(Val::F64(f(vmctx, a[0].as_i64()))))
			}
			([F64], [I32]) => {
				let f: extern "C" fn(*mut VmContext, f64) -> i32 = std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(vmctx, a[0].as_f64()))))
			}
			([I32, I32], []) => {
				let f: extern "C" fn(*mut VmContext, i32, i32) = std::mem::transmute(ptr);
				f(vmctx, a[0].as_i32(), a[1].as_i32());
				Ok(None)
			}
			([I32, I32], [I32]) => {
				let f: extern "C" fn(*mut VmContext, i32, i32) -> i32 = std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(vmctx, a[0].as_i32(), a[1].as_i32()))))
			}
			([I32, I32], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i32, i32) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(vmctx, a[0].as_i32(), a[1].as_i32()))))
			}
			([I32, F64], [F64]) => {
				let f: extern "C" fn(*mut VmContext, i32, f64) -> f64 = std::mem::transmute(ptr);
				Ok(Some(Val::F64(f(vmctx, a[0].as_i32(), a[1].as_f64()))))
			}
			([I32, I64], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i32, i64) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(vmctx, a[0].as_i32(), a[1].as_i64()))))
			}
			([I64, I32], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i64, i32) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(vmctx, a[0].as_i64(), a[1].as_i32()))))
			}
			([I64, I64], [I32]) => {
				let f: extern "C" fn(*mut VmContext, i64, i64) -> i32 = std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(vmctx, a[0].as_i64(), a[1].as_i64()))))
			}
			([I64, I64], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i64, i64) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(vmctx, a[0].as_i64(), a[1].as_i64()))))
			}
			([I32, I32, I32], []) => {
				let f: extern "C" fn(*mut VmContext, i32, i32, i32) = std::mem::transmute(ptr);
				f(vmctx, a[0].as_i32(), a[1].as_i32(), a[2].as_i32());
				Ok(None)
			}
			([I32, I32, I32], [I32]) => {
				let f: extern "C" fn(*mut VmContext, i32, i32, i32) -> i32 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(
					vmctx,
					a[0].as_i32(),
					a[1].as_i32(),
					a[2].as_i32(),
				))))
			}
			([I32, I32, I64], []) => {
				let f: extern "C" fn(*mut VmContext, i32, i32, i64) = std::mem::transmute(ptr);
				f(vmctx, a[0].as_i32(), a[1].as_i32(), a[2].as_i64());
				Ok(None)
			}
			([I32, I32, I32, I32], []) => {
				let f: extern "C" fn(*mut VmContext, i32, i32, i32, i32) = std::mem::transmute(ptr);
				f(
					vmctx,
					a[0].as_i32(),
					a[1].as_i32(),
					a[2].as_i32(),
					a[3].as_i32(),
				);
				Ok(None)
			}
			([I32, I32, I32, I32, I32], []) => {
				let f: extern "C" fn(*mut VmContext, i32, i32, i32, i32, i32) =
					std::mem::transmute(ptr);
				f(
					vmctx,
					a[0].as_i32(),
					a[1].as_i32(),
					a[2].as_i32(),
					a[3].as_i32(),
					a[4].as_i32(),
				);
				Ok(None)
			}
			([I32, I32, I32, I32, I32], [I32]) => {
				let f: extern "C" fn(*mut VmContext, i32, i32, i32, i32, i32) -> i32 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(
					vmctx,
					a[0].as_i32(),
					a[1].as_i32(),
					a[2].as_i32(),
					a[3].as_i32(),
					a[4].as_i32(),
				))))
			}
			([I32, I32, I64, I64], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i32, i32, i64, i64) -> i64 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i32(),
					a[1].as_i32(),
					a[2].as_i64(),
					a[3].as_i64(),
				))))
			}
			([I64, I32, I64], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i64, i32, i64) -> i64 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i32(),
					a[2].as_i64(),
				))))
			}
			([I64, I64, I32], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i64, i64, i32) -> i64 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i64(),
					a[2].as_i32(),
				))))
			}
			([I64, I64, I64], []) => {
				let f: extern "C" fn(*mut VmContext, i64, i64, i64) = std::mem::transmute(ptr);
				f(vmctx, a[0].as_i64(), a[1].as_i64(), a[2].as_i64());
				Ok(None)
			}
			([I64, I64, I64], [I32]) => {
				let f: extern "C" fn(*mut VmContext, i64, i64, i64) -> i32 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I32(f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i64(),
					a[2].as_i64(),
				))))
			}
			([I64, I64, I64], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i64, i64, i64) -> i64 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i64(),
					a[2].as_i64(),
				))))
			}
			([I32, I64, I64, I64], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i32, i64, i64, i64) -> i64 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i32(),
					a[1].as_i64(),
					a[2].as_i64(),
					a[3].as_i64(),
				))))
			}
			([I64, I32, I32, I32], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i64, i32, i32, i32) -> i64 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i32(),
					a[2].as_i32(),
					a[3].as_i32(),
				))))
			}
			([I64, I64, I64, I32, I64], [I64]) => {
				let f: extern "C" fn(*mut VmContext, i64, i64, i64, i32, i64) -> i64 =
					std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i64(),
					a[2].as_i64(),
					a[3].as_i32(),
					a[4].as_i64(),
				))))
			}
			([I64, I32, I64, I32, I32], []) => {
				let f: extern "C" fn(*mut VmContext, i64, i32, i64, i32, i32) =
					std::mem::transmute(ptr);
				f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i32(),
					a[2].as_i64(),
					a[3].as_i32(),
					a[4].as_i32(),
				);
				Ok(None)
			}
			([I64, I32, I64, I64, I64, I64, I64, I64], [I64]) => {
				let f: extern "C" fn(
					*mut VmContext,
					i64,
					i32,
					i64,
					i64,
					i64,
					i64,
					i64,
					i64,
				) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i32(),
					a[2].as_i64(),
					a[3].as_i64(),
					a[4].as_i64(),
					a[5].as_i64(),
					a[6].as_i64(),
					a[7].as_i64(),
				))))
			}
			([I64, I64, I64, I64, I64, I64, I64, I64], [I64]) => {
				let f: extern "C" fn(
					*mut VmContext,
					i64,
					i64,
					i64,
					i64,
					i64,
					i64,
					i64,
					i64,
				) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i64(),
					a[1].as_i64(),
					a[2].as_i64(),
					a[3].as_i64(),
					a[4].as_i64(),
					a[5].as_i64(),
					a[6].as_i64(),
					a[7].as_i64(),
				))))
			}
			([I32, I32, I64, I64, I64, I64, I64, I64], [I64]) => {
				let f: extern "C" fn(
					*mut VmContext,
					i32,
					i32,
					i64,
					i64,
					i64,
					i64,
					i64,
					i64,
				) -> i64 = std::mem::transmute(ptr);
				Ok(Some(Val::I64(f(
					vmctx,
					a[0].as_i32(),
					a[1].as_i32(),
					a[2].as_i64(),
					a[3].as_i64(),
					a[4].as_i64(),
					a[5].as_i64(),
					a[6].as_i64(),
					a[7].as_i64(),
				))))
			}
			_ => Err(format!(
				"interp: unsupported helper signature {:?} -> {:?}",
				ft.params, ft.results
			)),
		}
	}
}

fn get_or_build_jump_table(lazy: &LazyModule, local_idx: usize) -> Result<Arc<JumpTable>, String> {
	if let Ok(guard) = lazy.cache.lock()
		&& let Some(jt) = guard.jump_tables.get(&local_idx)
	{
		return Ok(jt.clone());
	}
	let jt = Arc::new(JumpTable::build(&lazy.wasm.bodies[local_idx].code)?);
	if let Ok(mut guard) = lazy.cache.lock() {
		guard.jump_tables.insert(local_idx, jt.clone());
	}
	Ok(jt)
}

/// Execute a lazy JS closure function (standard 8-arg `js2wasm` closure ABI).
pub unsafe fn exec_closure(
	vmctx: *mut VmContext,
	lazy: &LazyModule,
	local_idx: usize,
	args: [Val; 8],
) -> i64 {
	match unsafe { exec_body(vmctx, lazy, local_idx, &args) } {
		Some(v) => v.as_i64(),
		None => 0x7ff8_0001_0000_0000u64 as i64, // VAL_UNDEF
	}
}

/// Execute any defined function body inside `lazy` using the bytecode interpreter.
pub unsafe fn exec_body(
	vmctx: *mut VmContext,
	lazy: &LazyModule,
	local_idx: usize,
	args: &[Val],
) -> Option<Val> {
	if unsafe { (*vmctx).trapped.load(Ordering::Acquire) } != 0 {
		unsafe { rt_note_trap_frame(vmctx, 1, local_idx as u32, lazy.wasm.bodies.len() as u32) };
		return None;
	}
	let wasm = &lazy.wasm;
	let n_imports = wasm.imports.len();
	let body = wasm.bodies.get(local_idx)?;
	let ft = wasm.func_type((n_imports + local_idx) as u32).ok()?;
	let jt = match get_or_build_jump_table(lazy, local_idx) {
		Ok(j) => j,
		Err(e) => {
			unsafe { set_interp_err(vmctx, e) };
			return None;
		}
	};

	let code = &body.code;
	let mut locals = Vec::with_capacity(ft.params.len() + body.locals.len());
	for i in 0..ft.params.len() {
		locals.push(args.get(i).copied().unwrap_or_else(|| Val::zero(ft.params[i])));
	}
	for &lt in &body.locals {
		locals.push(Val::zero(lt));
	}

	let mut stack: Vec<Val> = Vec::with_capacity(32);
	let mut frames: Vec<Frame> = vec![Frame {
		is_loop: false,
		has_result: !ft.results.is_empty(),
		stack_height: 0,
		br_target: code.len(),
		end_after: code.len(),
	}];

	let mut pc = 0usize;
	let mut back_edges: u64 = 0;
	let mut hot_logged = false;
	while pc < code.len() {
		let op_pos = pc;
		let op = code[pc];
		pc += 1;
		match op {
			0x00 => {
				unsafe { trap(vmctx, 1) };
				return None;
			}
			0x01 => {}
			0x02 => {
				let _bt = code[pc];
				pc += 1;
				let end_after = jt.end_after[op_pos] as usize;
				frames.push(Frame {
					is_loop: false,
					has_result: jt.block_has_result[op_pos] != 0,
					stack_height: stack.len(),
					br_target: end_after,
					end_after,
				});
			}
			0x03 => {
				let _bt = code[pc];
				pc += 1;
				let end_after = jt.end_after[op_pos] as usize;
				frames.push(Frame {
					is_loop: true,
					has_result: jt.block_has_result[op_pos] != 0,
					stack_height: stack.len(),
					br_target: pc,
					end_after,
				});
			}
			0x04 => {
				let _bt = code[pc];
				pc += 1;
				let cond = stack.pop()?.as_i32();
				let end_after = jt.end_after[op_pos] as usize;
				let else_after = jt.else_after[op_pos];
				if cond != 0 {
					frames.push(Frame {
						is_loop: false,
						has_result: jt.block_has_result[op_pos] != 0,
						stack_height: stack.len(),
						br_target: end_after,
						end_after,
					});
				} else if else_after != u32::MAX {
					frames.push(Frame {
						is_loop: false,
						has_result: jt.block_has_result[op_pos] != 0,
						stack_height: stack.len(),
						br_target: end_after,
						end_after,
					});
					pc = else_after as usize;
				} else {
					pc = end_after;
				}
			}
			0x05 => {
				// Reached end of `then` branch -> jump to after matching `end`.
				if let Some(f) = frames.pop() {
					let res = if f.has_result { stack.pop() } else { None };
					stack.truncate(f.stack_height);
					if let Some(v) = res {
						stack.push(v);
					}
					pc = f.end_after;
				}
			}
			0x0b => {
				if let Some(f) = frames.pop() {
					let res = if f.has_result { stack.pop() } else { None };
					stack.truncate(f.stack_height);
					if let Some(v) = res {
						stack.push(v);
					}
					if frames.is_empty() {
						return res;
					}
				}
			}
			0x0c => {
				let depth = read_uleb(code, &mut pc) as usize;
				match do_branch(&mut frames, &mut stack, &mut pc, depth) {
					BranchOutcome::Continue => {}
					BranchOutcome::BackEdge => {
						back_edges += 1;
						if (back_edges & 0x3fff) == 0
							&& unsafe { (*vmctx).trapped.load(Ordering::Relaxed) } != 0
						{
							unsafe { rt_note_trap_frame(vmctx, 1, local_idx as u32, lazy.wasm.bodies.len() as u32) };
							return None;
						}
						if !hot_logged && back_edges > 5_000_000 {
							hot_logged = true;
							unsafe { log_hot_loop(vmctx, lazy, local_idx, pc, back_edges) };
						}
					}
					BranchOutcome::Return => {
						return if !ft.results.is_empty() { stack.pop() } else { None };
					}
				}
			}
			0x0d => {
				let depth = read_uleb(code, &mut pc) as usize;
				let cond = stack.pop()?.as_i32();
				if cond != 0 {
					match do_branch(&mut frames, &mut stack, &mut pc, depth) {
						BranchOutcome::Continue => {}
						BranchOutcome::BackEdge => {
							back_edges += 1;
							if (back_edges & 0x3fff) == 0
								&& unsafe { (*vmctx).trapped.load(Ordering::Relaxed) } != 0
							{
								unsafe { rt_note_trap_frame(vmctx, 1, local_idx as u32, lazy.wasm.bodies.len() as u32) };
								return None;
							}
							if !hot_logged && back_edges > 5_000_000 {
								hot_logged = true;
								unsafe { log_hot_loop(vmctx, lazy, local_idx, pc, back_edges) };
							}
						}
						BranchOutcome::Return => {
							return if !ft.results.is_empty() { stack.pop() } else { None };
						}
					}
				}
			}
			0x0e => {
				let count = read_uleb(code, &mut pc) as usize;
				let idx = stack.pop()?.as_i32() as u32;
				let mut target_depth = None;
				for i in 0..count {
					let lbl = read_uleb(code, &mut pc);
					if idx == i as u32 {
						target_depth = Some(lbl as usize);
					}
				}
				let default_lbl = read_uleb(code, &mut pc) as usize;
				let depth = target_depth.unwrap_or(default_lbl);
				match do_branch(&mut frames, &mut stack, &mut pc, depth) {
					BranchOutcome::Continue => {}
					BranchOutcome::BackEdge => {
						back_edges += 1;
						if (back_edges & 0x3fff) == 0
							&& unsafe { (*vmctx).trapped.load(Ordering::Relaxed) } != 0
						{
							unsafe { rt_note_trap_frame(vmctx, 1, local_idx as u32, lazy.wasm.bodies.len() as u32) };
							return None;
						}
						if !hot_logged && back_edges > 5_000_000 {
							hot_logged = true;
							unsafe { log_hot_loop(vmctx, lazy, local_idx, pc, back_edges) };
						}
					}
					BranchOutcome::Return => {
						return if !ft.results.is_empty() { stack.pop() } else { None };
					}
				}
			}
			0x0f => {
				return if !ft.results.is_empty() { stack.pop() } else { None };
			}
			0x10 => {
				let fidx = read_uleb(code, &mut pc) as usize;
				let callee_ft = wasm.func_type(fidx as u32).ok()?;
				let n = callee_ft.params.len();
				let split = stack.len().checked_sub(n)?;
				let mut stack_buf = [Val::I32(0); 16];
				let heap_buf: Vec<Val>;
				let call_args: &[Val] = if n <= 16 {
					stack_buf[..n].copy_from_slice(&stack[split..]);
					stack.truncate(split);
					&stack_buf[..n]
				} else {
					heap_buf = stack.drain(split..).collect();
					&heap_buf
				};
				let res = if fidx < n_imports {
					let imp = &wasm.imports[fidx];
					unsafe { call_env_import(vmctx, &imp.module, &imp.name, call_args) }
				} else {
					let target = fidx - n_imports;
					let mut native_ptr = lazy
						.direct_ptrs
						.get(target)
						.map_or(std::ptr::null(), |p| p.load(Ordering::Acquire) as *const u8);
					if native_ptr.is_null() {
						let c = lazy
							.direct_counts
							.get(target)
							.map_or(0, |a| a.fetch_add(1, Ordering::Relaxed) + 1);
						if c == 32 && lazy.direct_jit_compiled.load(Ordering::Relaxed) < 512 {
							if let Ok(ptr) =
								crate::jit::compile_single_lazy_func_bounded(lazy, target, 2048)
							{
								lazy.direct_jit_compiled.fetch_add(1, Ordering::Relaxed);
								native_ptr = ptr;
							}
						}
					}
					if !native_ptr.is_null() {
						match unsafe { call_native_helper(native_ptr, vmctx, callee_ft, call_args) } {
							Ok(v) => v,
							Err(_) => unsafe { exec_body(vmctx, lazy, target, call_args) },
						}
					} else {
						unsafe { exec_body(vmctx, lazy, target, call_args) }
					}
				};
				if unsafe { (*vmctx).trapped.load(Ordering::Acquire) } != 0 {
					unsafe { rt_note_trap_frame(vmctx, 1, local_idx as u32, lazy.wasm.bodies.len() as u32) };
					return None;
				}
				if let Some(v) = res {
					stack.push(v);
				}
			}
			0x11 => {
				let type_idx = read_uleb(code, &mut pc) as usize;
				let _tbl = code[pc];
				pc += 1;
				let elem_idx = stack.pop()?.as_i32() as u32;
				let callee_ft = wasm.types.get(type_idx)?;
				let n = callee_ft.params.len();
				let split = stack.len().checked_sub(n)?;
				let mut stack_buf = [Val::I32(0); 16];
				let heap_buf: Vec<Val>;
				let call_args: &[Val] = if n <= 16 {
					stack_buf[..n].copy_from_slice(&stack[split..]);
					stack.truncate(split);
					&stack_buf[..n]
				} else {
					heap_buf = stack.drain(split..).collect();
					&heap_buf
				};

				let ctx = unsafe { &*vmctx };
				if elem_idx >= ctx.table_len {
					unsafe { trap(vmctx, 3) };
					return None;
				}
				let ptr = unsafe { *ctx.table_ptr.add(elem_idx as usize) };
				let res = if !ptr.is_null() {
					match unsafe { call_native_helper(ptr, vmctx, callee_ft, call_args) } {
						Ok(v) => v,
						Err(e) => {
							unsafe { set_interp_err(vmctx, e) };
							return None;
						}
					}
				} else {
					let Some((callee_lazy, callee_local)) = ({
						let host = unsafe { &*ctx.host };
						host.lazy_slots.get(&elem_idx).cloned()
					}) else {
						unsafe { trap(vmctx, 3) };
						return None;
					};
					if let Some(native_ptr) = unsafe {
						crate::runtime::try_tier_up_lazy_slot(
							vmctx,
							elem_idx,
							&callee_lazy,
							callee_local,
						)
					} {
						match unsafe { call_native_helper(native_ptr, vmctx, callee_ft, call_args) } {
							Ok(v) => v,
							Err(e) => {
								unsafe { set_interp_err(vmctx, e) };
								return None;
							}
						}
					} else {
						unsafe { exec_body(vmctx, &callee_lazy, callee_local, call_args) }
					}
				};
				if unsafe { (*vmctx).trapped.load(Ordering::Acquire) } != 0 {
					unsafe { rt_note_trap_frame(vmctx, 1, local_idx as u32, lazy.wasm.bodies.len() as u32) };
					return None;
				}
				if let Some(v) = res {
					stack.push(v);
				}
			}
			0x1a => {
				stack.pop();
			}
			0x1b => {
				let c = stack.pop()?.as_i32();
				let v2 = stack.pop()?;
				let v1 = stack.pop()?;
				stack.push(if c != 0 { v1 } else { v2 });
			}
			0x20 => {
				let idx = read_uleb(code, &mut pc) as usize;
				stack.push(locals[idx]);
			}
			0x21 => {
				let idx = read_uleb(code, &mut pc) as usize;
				locals[idx] = stack.pop()?;
			}
			0x22 => {
				let idx = read_uleb(code, &mut pc) as usize;
				let v = *stack.last()?;
				locals[idx] = v;
			}
			0x28 => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let base = stack.pop()?.as_i32() as u32 as usize;
				let b = unsafe { mem_load::<4>(vmctx, base.wrapping_add(off)) }?;
				stack.push(Val::I32(i32::from_le_bytes(b)));
			}
			0x29 => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let base = stack.pop()?.as_i32() as u32 as usize;
				let b = unsafe { mem_load::<8>(vmctx, base.wrapping_add(off)) }?;
				stack.push(Val::I64(i64::from_le_bytes(b)));
			}
			0x2a => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let base = stack.pop()?.as_i32() as u32 as usize;
				let b = unsafe { mem_load::<4>(vmctx, base.wrapping_add(off)) }?;
				stack.push(Val::F32(f32::from_le_bytes(b)));
			}
			0x2b => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let base = stack.pop()?.as_i32() as u32 as usize;
				let b = unsafe { mem_load::<8>(vmctx, base.wrapping_add(off)) }?;
				stack.push(Val::F64(f64::from_le_bytes(b)));
			}
			0x2c => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let base = stack.pop()?.as_i32() as u32 as usize;
				let b = unsafe { mem_load::<1>(vmctx, base.wrapping_add(off)) }?;
				stack.push(Val::I32(b[0] as i8 as i32));
			}
			0x2d => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let base = stack.pop()?.as_i32() as u32 as usize;
				let b = unsafe { mem_load::<1>(vmctx, base.wrapping_add(off)) }?;
				stack.push(Val::I32(b[0] as i32));
			}
			0x2e => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let base = stack.pop()?.as_i32() as u32 as usize;
				let b = unsafe { mem_load::<2>(vmctx, base.wrapping_add(off)) }?;
				stack.push(Val::I32(i16::from_le_bytes(b) as i32));
			}
			0x2f => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let base = stack.pop()?.as_i32() as u32 as usize;
				let b = unsafe { mem_load::<2>(vmctx, base.wrapping_add(off)) }?;
				stack.push(Val::I32(u16::from_le_bytes(b) as i32));
			}
			0x36 => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let v = stack.pop()?.as_i32();
				let base = stack.pop()?.as_i32() as u32 as usize;
				if !unsafe { mem_store(vmctx, base.wrapping_add(off), v.to_le_bytes()) } {
					return None;
				}
			}
			0x37 => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let v = stack.pop()?.as_i64();
				let base = stack.pop()?.as_i32() as u32 as usize;
				if !unsafe { mem_store(vmctx, base.wrapping_add(off), v.to_le_bytes()) } {
					return None;
				}
			}
			0x38 => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let v = stack.pop()?.as_f32();
				let base = stack.pop()?.as_i32() as u32 as usize;
				if !unsafe { mem_store(vmctx, base.wrapping_add(off), v.to_le_bytes()) } {
					return None;
				}
			}
			0x39 => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let v = stack.pop()?.as_f64();
				let base = stack.pop()?.as_i32() as u32 as usize;
				if !unsafe { mem_store(vmctx, base.wrapping_add(off), v.to_le_bytes()) } {
					return None;
				}
			}
			0x3a => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let v = stack.pop()?.as_i32() as u8;
				let base = stack.pop()?.as_i32() as u32 as usize;
				if !unsafe { mem_store(vmctx, base.wrapping_add(off), [v]) } {
					return None;
				}
			}
			0x3b => {
				let _align = read_uleb(code, &mut pc);
				let off = read_uleb(code, &mut pc) as usize;
				let v = stack.pop()?.as_i32() as u16;
				let base = stack.pop()?.as_i32() as u32 as usize;
				if !unsafe { mem_store(vmctx, base.wrapping_add(off), v.to_le_bytes()) } {
					return None;
				}
			}
			0x3f => {
				pc += 1;
				stack.push(Val::I32(unsafe { (*vmctx).mem_pages as i32 }));
			}
			0x40 => {
				pc += 1;
				let delta = stack.pop()?.as_i32();
				let prev = unsafe { rt_memory_grow(vmctx, delta) };
				stack.push(Val::I32(prev));
			}
			0x41 => stack.push(Val::I32(read_sleb32(code, &mut pc))),
			0x42 => stack.push(Val::I64(read_sleb64(code, &mut pc))),
			0x43 => {
				let b = [code[pc], code[pc + 1], code[pc + 2], code[pc + 3]];
				pc += 4;
				stack.push(Val::F32(f32::from_le_bytes(b)));
			}
			0x44 => {
				let mut b = [0u8; 8];
				b.copy_from_slice(&code[pc..pc + 8]);
				pc += 8;
				stack.push(Val::F64(f64::from_le_bytes(b)));
			}
			0x45 => {
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(i32::from(a == 0)));
			}
			0x46..=0x4f => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				let r = match op {
					0x46 => a == b,
					0x47 => a != b,
					0x48 => a < b,
					0x49 => (a as u32) < (b as u32),
					0x4a => a > b,
					0x4b => (a as u32) > (b as u32),
					0x4c => a <= b,
					0x4d => (a as u32) <= (b as u32),
					0x4e => a >= b,
					_ => (a as u32) >= (b as u32),
				};
				stack.push(Val::I32(i32::from(r)));
			}
			0x50 => {
				let a = stack.pop()?.as_i64();
				stack.push(Val::I32(i32::from(a == 0)));
			}
			0x51..=0x5a => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				let r = match op {
					0x51 => a == b,
					0x52 => a != b,
					0x53 => a < b,
					0x54 => (a as u64) < (b as u64),
					0x55 => a > b,
					0x56 => (a as u64) > (b as u64),
					0x57 => a <= b,
					0x58 => (a as u64) <= (b as u64),
					0x59 => a >= b,
					_ => (a as u64) >= (b as u64),
				};
				stack.push(Val::I32(i32::from(r)));
			}
			0x61..=0x66 => {
				let b = stack.pop()?.as_f64();
				let a = stack.pop()?.as_f64();
				let r = match op {
					0x61 => a == b,
					0x62 => a != b,
					0x63 => a < b,
					0x64 => a > b,
					0x65 => a <= b,
					_ => a >= b,
				};
				stack.push(Val::I32(i32::from(r)));
			}
			0x67 => {
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a.leading_zeros() as i32));
			}
			0x6a => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a.wrapping_add(b)));
			}
			0x6b => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a.wrapping_sub(b)));
			}
			0x6c => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a.wrapping_mul(b)));
			}
			0x6d => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				if b == 0 {
					unsafe { trap(vmctx, 4) };
					return None;
				}
				stack.push(Val::I32(a.wrapping_div(b)));
			}
			0x6e => {
				let b = stack.pop()?.as_i32() as u32;
				let a = stack.pop()?.as_i32() as u32;
				if b == 0 {
					unsafe { trap(vmctx, 4) };
					return None;
				}
				stack.push(Val::I32((a / b) as i32));
			}
			0x6f => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				if b == 0 {
					unsafe { trap(vmctx, 4) };
					return None;
				}
				stack.push(Val::I32(a.wrapping_rem(b)));
			}
			0x70 => {
				let b = stack.pop()?.as_i32() as u32;
				let a = stack.pop()?.as_i32() as u32;
				if b == 0 {
					unsafe { trap(vmctx, 4) };
					return None;
				}
				stack.push(Val::I32((a % b) as i32));
			}
			0x71 => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a & b));
			}
			0x72 => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a | b));
			}
			0x73 => {
				let b = stack.pop()?.as_i32();
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a ^ b));
			}
			0x74 => {
				let b = stack.pop()?.as_i32() as u32;
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a.wrapping_shl(b)));
			}
			0x75 => {
				let b = stack.pop()?.as_i32() as u32;
				let a = stack.pop()?.as_i32();
				stack.push(Val::I32(a.wrapping_shr(b)));
			}
			0x76 => {
				let b = stack.pop()?.as_i32() as u32;
				let a = stack.pop()?.as_i32() as u32;
				stack.push(Val::I32(a.wrapping_shr(b) as i32));
			}
			0x7c => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				stack.push(Val::I64(a.wrapping_add(b)));
			}
			0x7d => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				stack.push(Val::I64(a.wrapping_sub(b)));
			}
			0x7e => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				stack.push(Val::I64(a.wrapping_mul(b)));
			}
			0x7f => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				if b == 0 {
					unsafe { trap(vmctx, 4) };
					return None;
				}
				stack.push(Val::I64(a.wrapping_div(b)));
			}
			0x80 => {
				let b = stack.pop()?.as_i64() as u64;
				let a = stack.pop()?.as_i64() as u64;
				if b == 0 {
					unsafe { trap(vmctx, 4) };
					return None;
				}
				stack.push(Val::I64((a / b) as i64));
			}
			0x81 => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				if b == 0 {
					unsafe { trap(vmctx, 4) };
					return None;
				}
				stack.push(Val::I64(a.wrapping_rem(b)));
			}
			0x82 => {
				let b = stack.pop()?.as_i64() as u64;
				let a = stack.pop()?.as_i64() as u64;
				if b == 0 {
					unsafe { trap(vmctx, 4) };
					return None;
				}
				stack.push(Val::I64((a % b) as i64));
			}
			0x83 => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				stack.push(Val::I64(a & b));
			}
			0x84 => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				stack.push(Val::I64(a | b));
			}
			0x85 => {
				let b = stack.pop()?.as_i64();
				let a = stack.pop()?.as_i64();
				stack.push(Val::I64(a ^ b));
			}
			0x86 => {
				let b = stack.pop()?.as_i64() as u32;
				let a = stack.pop()?.as_i64();
				stack.push(Val::I64(a.wrapping_shl(b)));
			}
			0x87 => {
				let b = stack.pop()?.as_i64() as u32;
				let a = stack.pop()?.as_i64();
				stack.push(Val::I64(a.wrapping_shr(b)));
			}
			0x88 => {
				let b = stack.pop()?.as_i64() as u32;
				let a = stack.pop()?.as_i64() as u64;
				stack.push(Val::I64(a.wrapping_shr(b) as i64));
			}
			0x99 => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.abs()));
			}
			0x9a => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(-a));
			}
			0x9b => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.ceil()));
			}
			0x9c => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.floor()));
			}
			0x9d => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.trunc()));
			}
			0x9e => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.round_ties_even()));
			}
			0x9f => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.sqrt()));
			}
			0xa0 => {
				let b = stack.pop()?.as_f64();
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a + b));
			}
			0xa1 => {
				let b = stack.pop()?.as_f64();
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a - b));
			}
			0xa2 => {
				let b = stack.pop()?.as_f64();
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a * b));
			}
			0xa3 => {
				let b = stack.pop()?.as_f64();
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a / b));
			}
			0xa4 => {
				let b = stack.pop()?.as_f64();
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.min(b)));
			}
			0xa5 => {
				let b = stack.pop()?.as_f64();
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.max(b)));
			}
			0xa6 => {
				let b = stack.pop()?.as_f64();
				let a = stack.pop()?.as_f64();
				stack.push(Val::F64(a.copysign(b)));
			}
			0xa7 => {
				let a = stack.pop()?.as_i64();
				stack.push(Val::I32(a as i32));
			}
			0xaa => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::I32(a as i32));
			}
			0xab => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::I32(a as u32 as i32));
			}
			0xac => {
				let a = stack.pop()?.as_i32();
				stack.push(Val::I64(a as i64));
			}
			0xad => {
				let a = stack.pop()?.as_i32();
				stack.push(Val::I64(a as u32 as i64));
			}
			0xb0 => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::I64(a as i64));
			}
			0xb1 => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::I64(a as u64 as i64));
			}
			0xb6 => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::F32(a as f32));
			}
			0xb7 => {
				let a = stack.pop()?.as_i32();
				stack.push(Val::F64(a as f64));
			}
			0xb8 => {
				let a = stack.pop()?.as_i32();
				stack.push(Val::F64(a as u32 as f64));
			}
			0xb9 => {
				let a = stack.pop()?.as_i64();
				stack.push(Val::F64(a as f64));
			}
			0xba => {
				let a = stack.pop()?.as_i64();
				stack.push(Val::F64(a as u64 as f64));
			}
			0xbb => {
				let a = stack.pop()?.as_f32();
				stack.push(Val::F64(a as f64));
			}
			0xbc => {
				let a = stack.pop()?.as_f32();
				stack.push(Val::I32(a.to_bits() as i32));
			}
			0xbd => {
				let a = stack.pop()?.as_f64();
				stack.push(Val::I64(a.to_bits() as i64));
			}
			0xbe => {
				let a = stack.pop()?.as_i32();
				stack.push(Val::F32(f32::from_bits(a as u32)));
			}
			0xbf => {
				let a = stack.pop()?.as_i64();
				stack.push(Val::F64(f64::from_bits(a as u64)));
			}
			other => {
				const HEX: &[u8; 16] = b"0123456789abcdef";
				let mut msg = String::with_capacity(31);
				msg.push_str("interp: unsupported opcode 0x");
				msg.push(HEX[(other >> 4) as usize] as char);
				msg.push(HEX[(other & 0x0f) as usize] as char);
				unsafe { set_interp_err(vmctx, msg) };
				return None;
			}
		}
	}
	if !ft.results.is_empty() {
		stack.pop()
	} else {
		None
	}
}

enum BranchOutcome {
	Continue,
	BackEdge,
	Return,
}

#[cold]
unsafe fn log_hot_loop(
	vmctx: *mut VmContext,
	lazy: &LazyModule,
	local_idx: usize,
	pc: usize,
	iters: u64,
) {
	let host = unsafe { &*(*vmctx).host };
	if let Some(cb) = host.log_cb {
		let body_len = lazy.wasm.bodies.get(local_idx).map_or(0, |b| b.code.len());
		let msg = format!(
			"[interp-hot] url={} bodies={} local_idx={local_idx} pc={pc} body_len={body_len} iters={iters}",
			lazy.script_url,
			lazy.wasm.bodies.len()
		);
		unsafe { cb(host.user_data, 2, msg.as_ptr(), msg.len()) };
	}
}

#[inline]
fn do_branch(
	frames: &mut Vec<Frame>,
	stack: &mut Vec<Val>,
	pc: &mut usize,
	depth: usize,
) -> BranchOutcome {
	if depth >= frames.len() {
		return BranchOutcome::Return;
	}
	let target_idx = frames.len() - 1 - depth;
	let is_loop = frames[target_idx].is_loop;
	let has_result = frames[target_idx].has_result;
	let stack_height = frames[target_idx].stack_height;
	let br_target = frames[target_idx].br_target;
	let res = if !is_loop && has_result {
		stack.pop()
	} else {
		None
	};
	stack.truncate(stack_height);
	if let Some(v) = res {
		stack.push(v);
	}
	*pc = br_target;
	if is_loop {
		frames.truncate(target_idx + 1);
		BranchOutcome::BackEdge
	} else {
		frames.truncate(target_idx);
		if frames.is_empty() {
			BranchOutcome::Return
		} else {
			BranchOutcome::Continue
		}
	}
}
