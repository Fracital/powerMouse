//! OXC-powered JS-to-WASM AOT Compiler (`compile_js_to_wasm`).
//!
//! Parses JavaScript with `oxc::parser::Parser` and emits a valid MVP
//! WebAssembly binary (`\0asm\x01\0\0\0`) with 64-bit NaN-boxed tagged values,
//! bump-allocated linear-memory heap (`STR`/`ENV`/`CLOSURE`/`OBJ`/`ARR`),
//! shadow call-stack for V8-style JS stack traces, verbatim `fn.toString()`
//! source slices, and direct VDOM + global host imports.

use std::collections::HashMap;
use std::fmt::Write as _;

use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::parser::{ParseOptions, Parser};
use oxc::span::{GetSpan, SourceType, Span};

use crate::json::push_json_str;

// ---------------------------------------------------------------------------
// Tagged Value Constants (NaN-boxed i64)
// ---------------------------------------------------------------------------

const TAG_HI_UNDEF: i32 = 0xfff8_0001_u32 as i32;
const TAG_HI_NULL: i32 = 0xfff8_0002_u32 as i32;
const TAG_HI_BOOL: i32 = 0xfff8_0003_u32 as i32;
const TAG_HI_STR: i32 = 0xfff8_0004_u32 as i32;
const TAG_HI_OBJ: i32 = 0xfff8_0005_u32 as i32;
const TAG_HI_ARR: i32 = 0xfff8_0006_u32 as i32;
const TAG_HI_CLOSURE: i32 = 0xfff8_0007_u32 as i32;
const TAG_HI_DOM: i32 = 0xfff8_0008_u32 as i32;

const VAL_UNDEF: u64 = 0xfff8_0001_0000_0000;
const VAL_NULL: u64 = 0xfff8_0002_0000_0000;
const VAL_FALSE: u64 = 0xfff8_0003_0000_0000;
const VAL_TRUE: u64 = 0xfff8_0003_0000_0001;
const VAL_DOM_DOC: u64 = 0xfff8_0008_0000_0000;

// Heap object header tags (stored as i32 at offset 0 of every heap object)
const HEAP_TAG_STR: i32 = 1;
const HEAP_TAG_ENV: i32 = 2;
const HEAP_TAG_CLOSURE: i32 = 3;
const HEAP_TAG_OBJ: i32 = 4;
const HEAP_TAG_ARR: i32 = 5;

// Linear memory header offsets (0..1023)
const HDR_HEAP_PTR: i32 = 0;
const HDR_GLOBAL_ENV: i32 = 4;
const HDR_LISTENER_COUNT: i32 = 8;
const HDR_STACK_DEPTH: i32 = 16;
const SHADOW_STACK_BASE: i32 = 128;
const SHADOW_STACK_MAX: i32 = 48;
const SCRATCH_BUF_OFFSET: i32 = 512;
const STATIC_DATA_START: u32 = 1024;

// WASM Binary Encoding Constants
const WASM_MAGIC: [u8; 8] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

const SEC_TYPE: u8 = 1;
const SEC_IMPORT: u8 = 2;
const SEC_FUNCTION: u8 = 3;
const SEC_TABLE: u8 = 4;
const SEC_MEMORY: u8 = 5;
const SEC_EXPORT: u8 = 7;
const SEC_ELEMENT: u8 = 9;
const SEC_CODE: u8 = 10;
const SEC_DATA: u8 = 11;

const T_I32: u8 = 0x7f;
const T_I64: u8 = 0x7e;
const T_F64: u8 = 0x7c;
const T_FUNCREF: u8 = 0x70;
const T_VOID: u8 = 0x40;

const OP_UNREACHABLE: u8 = 0x00;
const OP_BLOCK: u8 = 0x02;
const OP_LOOP: u8 = 0x03;
const OP_IF: u8 = 0x04;
const OP_ELSE: u8 = 0x05;
const OP_END: u8 = 0x0b;
const OP_BR: u8 = 0x0c;
const OP_BR_IF: u8 = 0x0d;
const OP_RETURN: u8 = 0x0f;
const OP_CALL: u8 = 0x10;
const OP_CALL_INDIRECT: u8 = 0x11;
const OP_DROP: u8 = 0x1a;
const OP_SELECT: u8 = 0x1b;

const OP_LOCAL_GET: u8 = 0x20;
const OP_LOCAL_SET: u8 = 0x21;
const OP_LOCAL_TEE: u8 = 0x22;

const OP_I32_LOAD: u8 = 0x28;
const OP_I64_LOAD: u8 = 0x29;
const OP_I32_LOAD8_U: u8 = 0x2d;
const OP_I32_STORE: u8 = 0x36;
const OP_I64_STORE: u8 = 0x37;
const OP_I32_STORE8: u8 = 0x3a;
const OP_MEMORY_SIZE: u8 = 0x3f;
const OP_MEMORY_GROW: u8 = 0x40;

const OP_I32_CONST: u8 = 0x41;
const OP_I64_CONST: u8 = 0x42;
const OP_F64_CONST: u8 = 0x44;

const OP_I32_EQZ: u8 = 0x45;
const OP_I32_EQ: u8 = 0x46;
const OP_I32_NE: u8 = 0x47;
const OP_I32_LT_S: u8 = 0x48;
const OP_I32_LT_U: u8 = 0x49;
const OP_I32_GT_U: u8 = 0x4b;
const OP_I32_LE_U: u8 = 0x4d;
const OP_I32_GE_S: u8 = 0x4e;
const OP_I32_GE_U: u8 = 0x4f;

const OP_I64_EQZ: u8 = 0x50;
const OP_I64_EQ: u8 = 0x51;

const OP_F64_EQ: u8 = 0x61;
const OP_F64_NE: u8 = 0x62;
const OP_F64_LT: u8 = 0x63;
const OP_F64_GT: u8 = 0x64;
const OP_F64_LE: u8 = 0x65;
const OP_F64_GE: u8 = 0x66;

const OP_I32_ADD: u8 = 0x6a;
const OP_I32_SUB: u8 = 0x6b;
const OP_I32_MUL: u8 = 0x6c;
const OP_I32_AND: u8 = 0x71;
const OP_I32_OR: u8 = 0x72;
const OP_I32_SHL: u8 = 0x74;
const OP_I32_SHR_U: u8 = 0x76;

const OP_I64_DIV_U: u8 = 0x80;
const OP_I64_REM_U: u8 = 0x82;
const OP_I64_OR: u8 = 0x84;
const OP_I64_SHR_U: u8 = 0x88;

const OP_F64_ABS: u8 = 0x99;
const OP_F64_NEG: u8 = 0x9a;
const OP_F64_CEIL: u8 = 0x9b;
const OP_F64_FLOOR: u8 = 0x9c;
const OP_F64_TRUNC: u8 = 0x9d;
const OP_F64_SQRT: u8 = 0x9f;
const OP_F64_ADD: u8 = 0xa0;
const OP_F64_SUB: u8 = 0xa1;
const OP_F64_MUL: u8 = 0xa2;
const OP_F64_DIV: u8 = 0xa3;
const OP_F64_MIN: u8 = 0xa4;
const OP_F64_MAX: u8 = 0xa5;

const OP_I32_WRAP_I64: u8 = 0xa7;
const OP_I32_TRUNC_F64_S: u8 = 0xaa;
const OP_I64_EXTEND_I32_U: u8 = 0xad;
const OP_I64_TRUNC_F64_S: u8 = 0xb0;
const OP_F64_CONVERT_I32_U: u8 = 0xb8;
const OP_I64_REINTERPRET_F64: u8 = 0xbd;
const OP_F64_REINTERPRET_I64: u8 = 0xbf;

const MAX_CLOSURE_ARGS: usize = 6;

// Host import indices (0..12)
const IMP_VDOM_GET_BY_ID: u32 = 0;
const IMP_VDOM_CREATE_EL: u32 = 1;
const IMP_VDOM_APPEND_CHILD: u32 = 2;
const IMP_VDOM_SET_TEXT: u32 = 3;
const IMP_VDOM_GET_TEXT: u32 = 4;
const IMP_VDOM_SET_ATTR: u32 = 5;
const IMP_VDOM_GET_ATTR: u32 = 6;
const IMP_VDOM_ADD_LISTENER: u32 = 7;
const IMP_GLOBAL_GET: u32 = 8;
const IMP_GLOBAL_SET: u32 = 9;
const IMP_GLOBAL_CALL: u32 = 10;
const IMP_THROW_ERROR: u32 = 11;
const IMP_LOG: u32 = 12;
const IMPORT_COUNT: u32 = 13;

// ---------------------------------------------------------------------------
// Public Output Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct DebugFunctionInfo {
	pub fn_table_idx: u32,
	pub name: String,
	pub line: u32,
	pub col: u32,
	pub source: String,
}

#[derive(Debug, Clone, Copy)]
pub struct DebugLocation {
	pub fn_table_idx: u32,
	pub line: u32,
	pub col: u32,
}

#[derive(Debug, Clone)]
pub struct CompileOutput {
	pub wasm_binary: Vec<u8>,
	pub function_count: u32,
	pub static_string_count: u32,
	pub initial_heap_top: u32,
	pub script_url: String,
	pub functions: Vec<DebugFunctionInfo>,
	pub locations: Vec<DebugLocation>,
}

impl CompileOutput {
	pub fn meta_json(&self) -> String {
		let mut out = String::with_capacity(
			256 + self.functions.len() * 80 + self.locations.len() * 32,
		);
		let _ = write!(
			out,
			"{{\"functionCount\":{},\"staticStringCount\":{},\"initialHeapTop\":{},\"debugInfo\":{{\"scriptUrl\":",
			self.function_count, self.static_string_count, self.initial_heap_top
		);
		push_json_str(&mut out, &self.script_url);
		out.push_str(",\"functions\":[");
		for (i, f) in self.functions.iter().enumerate() {
			if i > 0 {
				out.push(',');
			}
			let _ = write!(out, "{{\"fnTableIdx\":{},\"name\":", f.fn_table_idx);
			push_json_str(&mut out, &f.name);
			let _ = write!(out, ",\"line\":{},\"col\":{},\"source\":", f.line, f.col);
			push_json_str(&mut out, &f.source);
			out.push('}');
		}
		out.push_str("],\"locations\":[");
		for (i, l) in self.locations.iter().enumerate() {
			if i > 0 {
				out.push(',');
			}
			let _ = write!(
				out,
				"{{\"fnTableIdx\":{},\"line\":{},\"col\":{}}}",
				l.fn_table_idx, l.line, l.col
			);
		}
		out.push_str("]}}");
		out
	}
}

// ---------------------------------------------------------------------------
// Line/Column Index (1-based line, 1-based col)
// ---------------------------------------------------------------------------

struct LineIndex {
	line_starts: Vec<u32>,
}

impl LineIndex {
	fn new(source: &str) -> Self {
		let mut line_starts = vec![0u32];
		for (i, b) in source.bytes().enumerate() {
			if b == b'\n' {
				line_starts.push((i + 1) as u32);
			}
		}
		Self { line_starts }
	}

	fn line_col(&self, offset: u32) -> (u32, u32) {
		let idx = self.line_starts.partition_point(|&start| start <= offset);
		let line_idx = idx.saturating_sub(1);
		let line = (line_idx + 1) as u32;
		let col = offset.saturating_sub(self.line_starts[line_idx]) + 1;
		(line, col)
	}
}

// ---------------------------------------------------------------------------
// Low-level Binary Encoding Helpers
// ---------------------------------------------------------------------------

fn push_uleb128(out: &mut Vec<u8>, mut v: u32) {
	loop {
		let mut byte = (v & 0x7f) as u8;
		v >>= 7;
		if v != 0 {
			byte |= 0x80;
		}
		out.push(byte);
		if v == 0 {
			break;
		}
	}
}

fn push_sleb128_i32(out: &mut Vec<u8>, mut v: i32) {
	loop {
		let byte = (v & 0x7f) as u8;
		v >>= 7;
		let sign_bit = (byte & 0x40) != 0;
		if (v == 0 && !sign_bit) || (v == -1 && sign_bit) {
			out.push(byte);
			break;
		}
		out.push(byte | 0x80);
	}
}

fn push_sleb128_i64(out: &mut Vec<u8>, mut v: i64) {
	loop {
		let byte = (v & 0x7f) as u8;
		v >>= 7;
		let sign_bit = (byte & 0x40) != 0;
		if (v == 0 && !sign_bit) || (v == -1 && sign_bit) {
			out.push(byte);
			break;
		}
		out.push(byte | 0x80);
	}
}

fn push_f64(out: &mut Vec<u8>, v: f64) {
	out.extend_from_slice(&v.to_le_bytes());
}

fn push_str(out: &mut Vec<u8>, s: &str) {
	let bytes = s.as_bytes();
	push_uleb128(out, bytes.len() as u32);
	out.extend_from_slice(bytes);
}

fn encode_section(out: &mut Vec<u8>, id: u8, payload: &[u8]) {
	out.push(id);
	push_uleb128(out, payload.len() as u32);
	out.extend_from_slice(payload);
}

#[inline]
const fn align8(n: u32) -> u32 {
	(n + 7) & !7
}

// ---------------------------------------------------------------------------
// Code Buffer Builder
// ---------------------------------------------------------------------------

struct CodeBuilder {
	code: Vec<u8>,
	local_types: Vec<u8>,
	param_count: u32,
}

impl CodeBuilder {
	fn new(param_count: u32) -> Self {
		Self {
			code: Vec::with_capacity(256),
			local_types: Vec::new(),
			param_count,
		}
	}

	fn add_local(&mut self, ty: u8) -> u32 {
		let idx = self.param_count + self.local_types.len() as u32;
		self.local_types.push(ty);
		idx
	}

	fn op(&mut self, opcode: u8) -> &mut Self {
		self.code.push(opcode);
		self
	}

	fn i32_const(&mut self, n: i32) -> &mut Self {
		self.code.push(OP_I32_CONST);
		push_sleb128_i32(&mut self.code, n);
		self
	}

	fn i64_const(&mut self, n: u64) -> &mut Self {
		self.code.push(OP_I64_CONST);
		push_sleb128_i64(&mut self.code, n as i64);
		self
	}

	fn f64_const(&mut self, n: f64) -> &mut Self {
		self.code.push(OP_F64_CONST);
		push_f64(&mut self.code, n);
		self
	}

	fn local_get(&mut self, idx: u32) -> &mut Self {
		self.code.push(OP_LOCAL_GET);
		push_uleb128(&mut self.code, idx);
		self
	}

	fn local_set(&mut self, idx: u32) -> &mut Self {
		self.code.push(OP_LOCAL_SET);
		push_uleb128(&mut self.code, idx);
		self
	}

	fn local_tee(&mut self, idx: u32) -> &mut Self {
		self.code.push(OP_LOCAL_TEE);
		push_uleb128(&mut self.code, idx);
		self
	}

	fn i32_load(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I32_LOAD);
		push_uleb128(&mut self.code, 2);
		push_uleb128(&mut self.code, offset);
		self
	}

	fn i32_load8_u(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I32_LOAD8_U);
		self.code.push(0);
		push_uleb128(&mut self.code, offset);
		self
	}

	fn i64_load(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I64_LOAD);
		push_uleb128(&mut self.code, 3);
		push_uleb128(&mut self.code, offset);
		self
	}

	fn i32_store(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I32_STORE);
		push_uleb128(&mut self.code, 2);
		push_uleb128(&mut self.code, offset);
		self
	}

	fn i32_store8(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I32_STORE8);
		self.code.push(0);
		push_uleb128(&mut self.code, offset);
		self
	}

	fn i64_store(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I64_STORE);
		push_uleb128(&mut self.code, 3);
		push_uleb128(&mut self.code, offset);
		self
	}

	fn call(&mut self, func_idx: u32) -> &mut Self {
		self.code.push(OP_CALL);
		push_uleb128(&mut self.code, func_idx);
		self
	}

	fn call_indirect(&mut self, type_idx: u32) -> &mut Self {
		self.code.push(OP_CALL_INDIRECT);
		push_uleb128(&mut self.code, type_idx);
		push_uleb128(&mut self.code, 0);
		self
	}

	fn block(&mut self, block_type: u8) -> &mut Self {
		self.code.push(OP_BLOCK);
		self.code.push(block_type);
		self
	}

	fn loop_(&mut self, block_type: u8) -> &mut Self {
		self.code.push(OP_LOOP);
		self.code.push(block_type);
		self
	}

	fn if_(&mut self, block_type: u8) -> &mut Self {
		self.code.push(OP_IF);
		self.code.push(block_type);
		self
	}

	fn else_(&mut self) -> &mut Self {
		self.code.push(OP_ELSE);
		self
	}

	fn end(&mut self) -> &mut Self {
		self.code.push(OP_END);
		self
	}

	fn br(&mut self, depth: u32) -> &mut Self {
		self.code.push(OP_BR);
		push_uleb128(&mut self.code, depth);
		self
	}

	fn br_if(&mut self, depth: u32) -> &mut Self {
		self.code.push(OP_BR_IF);
		push_uleb128(&mut self.code, depth);
		self
	}

	fn box_tag_from_payload(&mut self, tag_hi: i32) -> &mut Self {
		self.op(OP_I64_EXTEND_I32_U);
		self.i64_const(((tag_hi as u32) as u64) << 32);
		self.op(OP_I64_OR)
	}

	fn extract_tag_hi(&mut self) -> &mut Self {
		self.i64_const(32);
		self.op(OP_I64_SHR_U);
		self.op(OP_I32_WRAP_I64)
	}

	fn encode_body(&self) -> Vec<u8> {
		let mut groups: Vec<(u32, u8)> = Vec::new();
		for &t in &self.local_types {
			if let Some(last) = groups.last_mut()
				&& last.1 == t
			{
				last.0 += 1;
			} else {
				groups.push((1, t));
			}
		}
		let mut body = Vec::with_capacity(self.code.len() + groups.len() * 3 + 4);
		push_uleb128(&mut body, groups.len() as u32);
		for (count, t) in groups {
			push_uleb128(&mut body, count);
			body.push(t);
		}
		body.extend_from_slice(&self.code);
		body.push(OP_END);

		let mut wrapped = Vec::with_capacity(body.len() + 5);
		push_uleb128(&mut wrapped, body.len() as u32);
		wrapped.extend_from_slice(&body);
		wrapped
	}
}

// ---------------------------------------------------------------------------
// Scope Analysis & Function Plans
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum FnBodyRef<'a> {
	Stmts(&'a [Statement<'a>]),
	Expr(&'a Expression<'a>),
}

struct FunctionPlan {
	table_idx: u32,
	name: String,
	line: u32,
	col: u32,
	entry_loc_idx: u32,
	source_slice: String,
	parent: Option<usize>,
	params: Vec<String>,
	is_top_level: bool,
	slots: HashMap<String, u32>,
	hoisted_fns: Vec<(String, u32)>,
}

struct LoopContext {
	break_depth: u32,
	continue_depth: u32,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct FuncTypeSig {
	params: Vec<u8>,
	results: Vec<u8>,
}

struct EmitCtx {
	cb: CodeBuilder,
	plan_idx: usize,
	l_env: u32,
	l_tmp_i32: u32,
	l_tmp_i64_a: u32,
	l_tmp_i64_b: u32,
	block_depth: u32,
	loops: Vec<LoopContext>,
}

// ---------------------------------------------------------------------------
// WASM Module Compiler
// ---------------------------------------------------------------------------

struct Compiler<'s, 'a> {
	source: &'s str,
	script_url: &'s str,
	line_index: LineIndex,

	types: Vec<FuncTypeSig>,
	type_map: HashMap<FuncTypeSig, u32>,

	static_strings: HashMap<String, u32>,
	static_bytes: Vec<u8>,
	static_cursor: u32,

	debug_locations: Vec<DebugLocation>,

	// Runtime helper function indices
	fn_alloc: u32,
	fn_new_env: u32,
	fn_new_closure: u32,
	fn_str_eq: u32,
	fn_str_concat: u32,
	fn_f64_to_str: u32,
	fn_to_str: u32,
	fn_to_f64: u32,
	fn_is_truthy: u32,
	fn_add: u32,
	fn_strict_eq: u32,
	fn_new_obj: u32,
	fn_obj_get: u32,
	fn_obj_set: u32,
	fn_new_arr: u32,
	fn_arr_push: u32,
	fn_arr_get: u32,
	fn_arr_set: u32,
	fn_call_closure: u32,
	fn_push_frame: u32,
	fn_set_frame_loc: u32,
	fn_pop_frame: u32,

	fn_closure_sig_type_idx: u32,

	// Well-known static string pointers
	str_empty: u32,
	str_space: u32,
	str_undefined: u32,
	str_null: u32,
	str_true: u32,
	str_false: u32,
	str_nan: u32,
	str_infinity: u32,
	str_neg_infinity: u32,
	str_object: u32,
	str_array: u32,
	str_function: u32,
	str_dom_node: u32,
	str_text_content: u32,
	str_inner_text: u32,
	str_length: u32,
	str_error: u32,

	plans: Vec<FunctionPlan>,
	fn_bodies_ast: Vec<FnBodyRef<'a>>,
	fn_span_to_plan: HashMap<(u32, u32), usize>,

	func_type_indices: Vec<u32>,
	func_bodies: Vec<Vec<u8>>,
}

impl<'s, 'a> Compiler<'s, 'a> {
	fn new(source: &'s str, script_url: &'s str) -> Self {
		Self {
			source,
			script_url,
			line_index: LineIndex::new(source),
			types: Vec::new(),
			type_map: HashMap::new(),
			static_strings: HashMap::new(),
			static_bytes: Vec::with_capacity(512),
			static_cursor: STATIC_DATA_START,
			debug_locations: Vec::new(),
			fn_alloc: 0,
			fn_new_env: 0,
			fn_new_closure: 0,
			fn_str_eq: 0,
			fn_str_concat: 0,
			fn_f64_to_str: 0,
			fn_to_str: 0,
			fn_to_f64: 0,
			fn_is_truthy: 0,
			fn_add: 0,
			fn_strict_eq: 0,
			fn_new_obj: 0,
			fn_obj_get: 0,
			fn_obj_set: 0,
			fn_new_arr: 0,
			fn_arr_push: 0,
			fn_arr_get: 0,
			fn_arr_set: 0,
			fn_call_closure: 0,
			fn_push_frame: 0,
			fn_set_frame_loc: 0,
			fn_pop_frame: 0,
			fn_closure_sig_type_idx: 0,
			str_empty: 0,
			str_space: 0,
			str_undefined: 0,
			str_null: 0,
			str_true: 0,
			str_false: 0,
			str_nan: 0,
			str_infinity: 0,
			str_neg_infinity: 0,
			str_object: 0,
			str_array: 0,
			str_function: 0,
			str_dom_node: 0,
			str_text_content: 0,
			str_inner_text: 0,
			str_length: 0,
			str_error: 0,
			plans: Vec::new(),
			fn_bodies_ast: Vec::new(),
			fn_span_to_plan: HashMap::new(),
			func_type_indices: Vec::new(),
			func_bodies: Vec::new(),
		}
	}

	fn intern_string(&mut self, s: &str) -> u32 {
		if let Some(&existing) = self.static_strings.get(s) {
			return existing;
		}
		let utf8 = s.as_bytes();
		let ptr = self.static_cursor;
		let total_size = align8(8 + utf8.len() as u32);
		self.static_bytes
			.extend_from_slice(&(HEAP_TAG_STR as u32).to_le_bytes());
		self.static_bytes
			.extend_from_slice(&(utf8.len() as u32).to_le_bytes());
		self.static_bytes.extend_from_slice(utf8);
		let pad = (total_size as usize) - (8 + utf8.len());
		self.static_bytes.resize(self.static_bytes.len() + pad, 0);
		self.static_cursor += total_size;
		self.static_strings.insert(s.to_owned(), ptr);
		ptr
	}

	fn record_location(&mut self, plan_idx: usize, span: Span) -> u32 {
		let table_idx = self.plans[plan_idx].table_idx;
		let (line, col) = self.line_index.line_col(span.start);
		let idx = self.debug_locations.len() as u32;
		self.debug_locations.push(DebugLocation {
			fn_table_idx: table_idx,
			line,
			col,
		});
		idx
	}

	fn add_type(&mut self, params: &[u8], results: &[u8]) -> u32 {
		let sig = FuncTypeSig {
			params: params.to_vec(),
			results: results.to_vec(),
		};
		if let Some(&idx) = self.type_map.get(&sig) {
			return idx;
		}
		let idx = self.types.len() as u32;
		self.types.push(sig.clone());
		self.type_map.insert(sig, idx);
		idx
	}

	fn add_func(&mut self, type_idx: u32, body: Vec<u8>) -> u32 {
		let idx = IMPORT_COUNT + self.func_type_indices.len() as u32;
		self.func_type_indices.push(type_idx);
		self.func_bodies.push(body);
		idx
	}

	fn plan_function(
		&mut self,
		span: Span,
		body_ref: FnBodyRef<'a>,
		parent: Option<usize>,
		name: String,
		params: Vec<String>,
		is_top_level: bool,
	) -> usize {
		let id = self.plans.len();
		let mut slots = HashMap::new();
		for p in &params {
			if !slots.contains_key(p) {
				let next = slots.len() as u32;
				slots.insert(p.clone(), next);
			}
		}
		let (line, col) = self.line_index.line_col(span.start);
		let entry_loc_idx = self.debug_locations.len() as u32;
		self.debug_locations.push(DebugLocation {
			fn_table_idx: id as u32,
			line,
			col,
		});
		let start = (span.start as usize).min(self.source.len());
		let end = (span.end as usize).min(self.source.len());
		let source_slice = self.source[start..end].to_owned();

		self.plans.push(FunctionPlan {
			table_idx: id as u32,
			name,
			line,
			col,
			entry_loc_idx,
			source_slice,
			parent,
			params,
			is_top_level,
			slots,
			hoisted_fns: Vec::new(),
		});
		self.fn_bodies_ast.push(body_ref);
		id
	}

	fn ensure_slot(&mut self, plan_idx: usize, name: &str) -> u32 {
		let slots = &mut self.plans[plan_idx].slots;
		if let Some(&existing) = slots.get(name) {
			return existing;
		}
		let idx = slots.len() as u32;
		slots.insert(name.to_owned(), idx);
		idx
	}

	fn extract_param_names(params: &FormalParameters<'_>) -> Vec<String> {
		let mut out = Vec::with_capacity(params.items.len());
		for p in &params.items {
			match &p.pattern {
				BindingPattern::BindingIdentifier(id) => {
					out.push(id.name.as_str().to_owned());
				}
				BindingPattern::AssignmentPattern(ap) => {
					if let BindingPattern::BindingIdentifier(id) = &ap.left {
						out.push(id.name.as_str().to_owned());
					}
				}
				_ => {}
			}
		}
		out
	}

	fn collect_stmts(&mut self, stmts: &'a [Statement<'a>], plan_idx: usize) {
		for stmt in stmts {
			self.collect_stmt(stmt, plan_idx);
		}
	}

	fn collect_stmt(&mut self, stmt: &'a Statement<'a>, plan_idx: usize) {
		match stmt {
			Statement::VariableDeclaration(decl) => {
				for d in &decl.declarations {
					let var_name = match &d.id {
						BindingPattern::BindingIdentifier(id) => Some(id.name.as_str()),
						_ => None,
					};
					if let Some(name) = var_name {
						self.ensure_slot(plan_idx, name);
					}
					if let Some(init) = &d.init {
						self.collect_expr(init, plan_idx, var_name);
					}
				}
			}
			Statement::FunctionDeclaration(func) => {
				let fn_name = func
					.id
					.as_ref()
					.map(|id| id.name.as_str())
					.unwrap_or("<anonymous>");
				let params = Self::extract_param_names(&func.params);
				let body_stmts = func
					.body
					.as_ref()
					.map(|b| b.statements.as_slice())
					.unwrap_or(&[]);
				let child = self.plan_function(
					func.span,
					FnBodyRef::Stmts(body_stmts),
					Some(plan_idx),
					fn_name.to_owned(),
					params,
					false,
				);
				self.fn_span_to_plan
					.insert((func.span.start, func.span.end), child);
				if fn_name != "<anonymous>" {
					self.ensure_slot(plan_idx, fn_name);
					let table_idx = self.plans[child].table_idx;
					self.plans[plan_idx]
						.hoisted_fns
						.push((fn_name.to_owned(), table_idx));
				}
				self.collect_stmts(body_stmts, child);
			}
			Statement::BlockStatement(block) => {
				self.collect_stmts(&block.body, plan_idx);
			}
			Statement::IfStatement(if_s) => {
				self.collect_expr(&if_s.test, plan_idx, None);
				self.collect_stmt(&if_s.consequent, plan_idx);
				if let Some(alt) = &if_s.alternate {
					self.collect_stmt(alt, plan_idx);
				}
			}
			Statement::WhileStatement(w) => {
				self.collect_expr(&w.test, plan_idx, None);
				self.collect_stmt(&w.body, plan_idx);
			}
			Statement::ForStatement(f) => {
				if let Some(init) = &f.init {
					match init {
						ForStatementInit::VariableDeclaration(decl) => {
							for d in &decl.declarations {
								let var_name = match &d.id {
									BindingPattern::BindingIdentifier(id) => Some(id.name.as_str()),
									_ => None,
								};
								if let Some(name) = var_name {
									self.ensure_slot(plan_idx, name);
								}
								if let Some(expr) = &d.init {
									self.collect_expr(expr, plan_idx, var_name);
								}
							}
						}
						_ => {
							if let Some(expr) = init.as_expression() {
								self.collect_expr(expr, plan_idx, None);
							}
						}
					}
				}
				if let Some(test) = &f.test {
					self.collect_expr(test, plan_idx, None);
				}
				if let Some(update) = &f.update {
					self.collect_expr(update, plan_idx, None);
				}
				self.collect_stmt(&f.body, plan_idx);
			}
			Statement::ReturnStatement(r) => {
				if let Some(arg) = &r.argument {
					self.collect_expr(arg, plan_idx, None);
				}
			}
			Statement::ThrowStatement(t) => {
				self.collect_expr(&t.argument, plan_idx, None);
			}
			Statement::ExpressionStatement(e) => {
				self.collect_expr(&e.expression, plan_idx, None);
			}
			_ => {}
		}
	}

	fn collect_expr(
		&mut self,
		expr: &'a Expression<'a>,
		plan_idx: usize,
		inferred_name: Option<&str>,
	) {
		match expr {
			Expression::ParenthesizedExpression(p) => {
				self.collect_expr(&p.expression, plan_idx, inferred_name);
			}
			Expression::FunctionExpression(func) => {
				let explicit = func.id.as_ref().map(|id| id.name.as_str());
				let fn_name = explicit.or(inferred_name).unwrap_or("<anonymous>");
				let params = Self::extract_param_names(&func.params);
				let body_stmts = func
					.body
					.as_ref()
					.map(|b| b.statements.as_slice())
					.unwrap_or(&[]);
				let child = self.plan_function(
					func.span,
					FnBodyRef::Stmts(body_stmts),
					Some(plan_idx),
					fn_name.to_owned(),
					params,
					false,
				);
				if let Some(name) = explicit {
					self.ensure_slot(child, name);
				}
				self.fn_span_to_plan
					.insert((func.span.start, func.span.end), child);
				self.collect_stmts(body_stmts, child);
			}
			Expression::ArrowFunctionExpression(arrow) => {
				let fn_name = inferred_name.unwrap_or("<anonymous>");
				let params = Self::extract_param_names(&arrow.params);
				let body_ref = match &arrow.body {
					ArrowFunctionBody::FunctionBody(body) => FnBodyRef::Stmts(&body.statements),
					other => FnBodyRef::Expr(other.to_expression()),
				};
				let child = self.plan_function(
					arrow.span,
					body_ref,
					Some(plan_idx),
					fn_name.to_owned(),
					params,
					false,
				);
				self.fn_span_to_plan
					.insert((arrow.span.start, arrow.span.end), child);
				match body_ref {
					FnBodyRef::Expr(e) => self.collect_expr(e, child, None),
					FnBodyRef::Stmts(s) => self.collect_stmts(s, child),
				}
			}
			Expression::CallExpression(call) => {
				self.collect_expr(&call.callee, plan_idx, None);
				for arg in &call.arguments {
					if let Some(e) = arg.as_expression() {
						self.collect_expr(e, plan_idx, None);
					}
				}
			}
			Expression::NewExpression(new_e) => {
				self.collect_expr(&new_e.callee, plan_idx, None);
				for arg in &new_e.arguments {
					if let Some(e) = arg.as_expression() {
						self.collect_expr(e, plan_idx, None);
					}
				}
			}
			Expression::BinaryExpression(b) => {
				self.collect_expr(&b.left, plan_idx, None);
				self.collect_expr(&b.right, plan_idx, None);
			}
			Expression::LogicalExpression(l) => {
				self.collect_expr(&l.left, plan_idx, None);
				self.collect_expr(&l.right, plan_idx, None);
			}
			Expression::AssignmentExpression(a) => {
				match &a.left {
					AssignmentTarget::StaticMemberExpression(me) => {
						self.collect_expr(&me.object, plan_idx, None);
					}
					AssignmentTarget::ComputedMemberExpression(me) => {
						self.collect_expr(&me.object, plan_idx, None);
						self.collect_expr(&me.expression, plan_idx, None);
					}
					_ => {}
				}
				self.collect_expr(&a.right, plan_idx, None);
			}
			Expression::UnaryExpression(u) => {
				self.collect_expr(&u.argument, plan_idx, None);
			}
			Expression::UpdateExpression(u) => match &u.argument {
				SimpleAssignmentTarget::StaticMemberExpression(me) => {
					self.collect_expr(&me.object, plan_idx, None);
				}
				SimpleAssignmentTarget::ComputedMemberExpression(me) => {
					self.collect_expr(&me.object, plan_idx, None);
					self.collect_expr(&me.expression, plan_idx, None);
				}
				_ => {}
			},
			Expression::ConditionalExpression(c) => {
				self.collect_expr(&c.test, plan_idx, None);
				self.collect_expr(&c.consequent, plan_idx, None);
				self.collect_expr(&c.alternate, plan_idx, None);
			}
			Expression::StaticMemberExpression(me) => {
				self.collect_expr(&me.object, plan_idx, None);
			}
			Expression::ComputedMemberExpression(me) => {
				self.collect_expr(&me.object, plan_idx, None);
				self.collect_expr(&me.expression, plan_idx, None);
			}
			Expression::ObjectExpression(obj) => {
				for prop_kind in &obj.properties {
					if let ObjectPropertyKind::ObjectProperty(prop) = prop_kind {
						if prop.computed
							&& let Some(k_expr) = prop.key.as_expression()
						{
							self.collect_expr(k_expr, plan_idx, None);
						}
						let prop_name = if !prop.computed {
							if let PropertyKey::StaticIdentifier(id) = &prop.key {
								Some(id.name.as_str())
							} else {
								None
							}
						} else {
							None
						};
						self.collect_expr(&prop.value, plan_idx, prop_name);
					}
				}
			}
			Expression::ArrayExpression(arr) => {
				for el in &arr.elements {
					if let Some(e) = el.as_expression() {
						self.collect_expr(e, plan_idx, None);
					}
				}
			}
			Expression::SequenceExpression(seq) => {
				for e in &seq.expressions {
					self.collect_expr(e, plan_idx, None);
				}
			}
			Expression::TemplateLiteral(tpl) => {
				for e in &tpl.expressions {
					self.collect_expr(e, plan_idx, None);
				}
			}
			_ => {}
		}
	}

	fn resolve_var(&self, plan_idx: usize, name: &str) -> Option<(u32, u32)> {
		let mut cur = Some(plan_idx);
		let mut depth = 0u32;
		while let Some(idx) = cur {
			if let Some(&slot) = self.plans[idx].slots.get(name) {
				return Some((depth, slot));
			}
			cur = self.plans[idx].parent;
			depth += 1;
		}
		None
	}

	// -----------------------------------------------------------------------
	// Runtime Helper Functions (Emitted directly in WASM)
	// -----------------------------------------------------------------------

	fn emit_runtime_helpers(&mut self) {
		// 1. __alloc(size: i32) -> i32
		{
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_size = 0;
			let l_ptr = cb.add_local(T_I32);
			let l_next = cb.add_local(T_I32);
			let l_cur_bytes = cb.add_local(T_I32);
			let l_need_pages = cb.add_local(T_I32);

			cb.local_get(p_size)
				.i32_const(7)
				.op(OP_I32_ADD)
				.i32_const(-8)
				.op(OP_I32_AND)
				.local_set(p_size);

			cb.i32_const(HDR_HEAP_PTR).i32_load(0).local_tee(l_ptr);
			cb.local_get(p_size).op(OP_I32_ADD).local_set(l_next);

			cb.op(OP_MEMORY_SIZE)
				.op(0x00)
				.i32_const(16)
				.op(OP_I32_SHL)
				.local_set(l_cur_bytes);

			cb.local_get(l_next)
				.local_get(l_cur_bytes)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_next)
				.local_get(l_cur_bytes)
				.op(OP_I32_SUB)
				.i32_const(65535)
				.op(OP_I32_ADD)
				.i32_const(16)
				.op(OP_I32_SHR_U)
				.local_tee(l_need_pages);
			cb.op(OP_MEMORY_GROW)
				.op(0x00)
				.i32_const(-1)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.op(OP_UNREACHABLE);
			cb.end();
			cb.end();

			cb.i32_const(HDR_HEAP_PTR).local_get(l_next).i32_store(0);
			cb.local_get(l_ptr);
			self.add_func(t, cb.encode_body());
		}

		// 2. __new_env(parentPtr: i32, slotCount: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let p_parent = 0;
			let p_count = 1;
			let l_ptr = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);

			cb.i32_const(16)
				.local_get(p_count)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_ptr);
			cb.i32_const(HEAP_TAG_ENV).i32_store(0);
			cb.local_get(l_ptr).local_get(p_parent).i32_store(4);
			cb.local_get(l_ptr).local_get(p_count).i32_store(8);
			cb.local_get(l_ptr).i32_const(0).i32_store(12);

			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(p_count)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_ptr)
				.i32_const(16)
				.op(OP_I32_ADD)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_const(VAL_UNDEF)
				.i64_store(0);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_ptr);
			self.add_func(t, cb.encode_body());
		}

		// 3. __new_closure(fnTableIdx: i32, envPtr: i32) -> i64
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let p_fn_idx = 0;
			let p_env = 1;
			let l_ptr = cb.add_local(T_I32);

			cb.i32_const(16).call(self.fn_alloc).local_tee(l_ptr);
			cb.i32_const(HEAP_TAG_CLOSURE).i32_store(0);
			cb.local_get(l_ptr).local_get(p_fn_idx).i32_store(4);
			cb.local_get(l_ptr).local_get(p_env).i32_store(8);
			cb.local_get(l_ptr).i32_const(0).i32_store(12);

			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
			self.add_func(t, cb.encode_body());
		}

		// 4. __str_eq(p1: i32, p2: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let p1 = 0;
			let p2 = 1;
			let l_len = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);

			cb.local_get(p1).local_get(p2).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();

			cb.local_get(p1).i32_load(4).local_tee(l_len);
			cb.local_get(p2).i32_load(4).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(p1)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_get(p2)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();

			cb.i32_const(1);
			self.add_func(t, cb.encode_body());
		}

		// 5. __str_concat(p1: i32, p2: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let p1 = 0;
			let p2 = 1;
			let l_len1 = cb.add_local(T_I32);
			let l_len2 = cb.add_local(T_I32);
			let l_total = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);

			cb.local_get(p1).i32_load(4).local_set(l_len1);
			cb.local_get(p2).i32_load(4).local_set(l_len2);
			cb.local_get(l_len1)
				.local_get(l_len2)
				.op(OP_I32_ADD)
				.local_set(l_total);

			cb.local_get(l_total)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).local_get(l_total).i32_store(4);

			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_len1)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_out)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.local_get(p1)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_store8(8);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();

			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_len2)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_out)
				.local_get(l_len1)
				.op(OP_I32_ADD)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.local_get(p2)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_store8(8);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_out);
			self.add_func(t, cb.encode_body());
		}

		// 6. __f64_to_str(x: f64) -> i32
		{
			let t = self.add_type(&[T_F64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_x = 0;
			let l_neg = cb.add_local(T_I32);
			let l_int = cb.add_local(T_I64);
			let l_frac = cb.add_local(T_F64);
			let l_frac_int = cb.add_local(T_I64);
			let l_count = cb.add_local(T_I32);
			let l_frac_count = cb.add_local(T_I32);
			let l_total = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);

			cb.local_get(p_x).local_get(p_x).op(OP_F64_NE).if_(T_VOID);
			cb.i32_const(self.str_nan as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(p_x)
				.f64_const(f64::INFINITY)
				.op(OP_F64_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_infinity as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(p_x)
				.f64_const(f64::NEG_INFINITY)
				.op(OP_F64_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_neg_infinity as i32).op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_neg);
			cb.local_get(p_x).f64_const(0.0).op(OP_F64_LT).if_(T_VOID);
			cb.i32_const(1).local_set(l_neg);
			cb.local_get(p_x).op(OP_F64_NEG).local_set(p_x);
			cb.end();

			cb.local_get(p_x)
				.op(OP_F64_TRUNC)
				.op(OP_I64_TRUNC_F64_S)
				.local_set(l_int);
			cb.local_get(p_x)
				.local_get(p_x)
				.op(OP_F64_TRUNC)
				.op(OP_F64_SUB)
				.local_set(l_frac);

			cb.i32_const(0).local_set(l_count);
			cb.local_get(l_int).op(OP_I64_EQZ).if_(T_VOID);
			cb.i32_const(SCRATCH_BUF_OFFSET)
				.i32_const(48)
				.i32_store8(0);
			cb.i32_const(1).local_set(l_count);
			cb.else_();
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_int).op(OP_I64_EQZ).br_if(1);
			cb.i32_const(SCRATCH_BUF_OFFSET)
				.local_get(l_count)
				.op(OP_I32_ADD)
				.local_get(l_int)
				.i64_const(10)
				.op(OP_I64_REM_U)
				.op(OP_I32_WRAP_I64)
				.i32_const(48)
				.op(OP_I32_ADD)
				.i32_store8(0);
			cb.local_get(l_int)
				.i64_const(10)
				.op(OP_I64_DIV_U)
				.local_set(l_int);
			cb.local_get(l_count)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_count);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.i32_const(0).local_set(l_frac_count);
			cb.local_get(l_frac)
				.f64_const(1e-9)
				.op(OP_F64_GT)
				.if_(T_VOID);
			cb.local_get(l_frac)
				.f64_const(1_000_000.0)
				.op(OP_F64_MUL)
				.f64_const(0.5)
				.op(OP_F64_ADD)
				.op(OP_I64_TRUNC_F64_S)
				.local_set(l_frac_int);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx).i32_const(6).op(OP_I32_GE_U).br_if(1);
			cb.i32_const(SCRATCH_BUF_OFFSET + 64)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.local_get(l_frac_int)
				.i64_const(10)
				.op(OP_I64_REM_U)
				.op(OP_I32_WRAP_I64)
				.i32_const(48)
				.op(OP_I32_ADD)
				.i32_store8(0);
			cb.local_get(l_frac_int)
				.i64_const(10)
				.op(OP_I64_DIV_U)
				.local_set(l_frac_int);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.i32_const(6).local_set(l_frac_count);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_frac_count).op(OP_I32_EQZ).br_if(1);
			cb.i32_const(SCRATCH_BUF_OFFSET + 64)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(48)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.local_get(l_frac_count)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_frac_count);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_neg)
				.local_get(l_count)
				.op(OP_I32_ADD)
				.local_set(l_total);
			cb.local_get(l_frac_count)
				.i32_const(0)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_total)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_frac_count)
				.op(OP_I32_ADD)
				.local_set(l_total);
			cb.end();

			cb.local_get(l_total)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).local_get(l_total).i32_store(4);

			cb.i32_const(0).local_set(l_pos);
			cb.local_get(l_neg).if_(T_VOID);
			cb.local_get(l_out).i32_const(45).i32_store8(8);
			cb.i32_const(1).local_set(l_pos);
			cb.end();

			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_count)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_out)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_const(SCRATCH_BUF_OFFSET)
				.local_get(l_count)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_get(l_idx)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_store8(8);
			cb.local_get(l_pos)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_pos);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_frac_count)
				.i32_const(0)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_out)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_const(46)
				.i32_store8(8);
			cb.local_get(l_pos)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_pos);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_frac_count)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_out)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_const(SCRATCH_BUF_OFFSET + 64)
				.i32_const(5)
				.local_get(l_idx)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_store8(8);
			cb.local_get(l_pos)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_pos);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_out);
			self.add_func(t, cb.encode_body());
		}

		// 7. __to_str(v: i64) -> i32
		{
			let t = self.add_type(&[T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_v = 0;
			let l_tag = cb.add_local(T_I32);

			cb.local_get(p_v).extract_tag_hi().local_tee(l_tag);
			cb.i32_const(TAG_HI_STR).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(p_v).op(OP_I32_WRAP_I64).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_undefined as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_null as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_true as i32)
				.i32_const(self.str_false as i32)
				.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.op(OP_SELECT)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_object as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_array as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_function as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_dom_node as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(p_v)
				.op(OP_F64_REINTERPRET_I64)
				.call(self.fn_f64_to_str);
			self.add_func(t, cb.encode_body());
		}

		// 8. __to_f64(v: i64) -> f64
		{
			let t = self.add_type(&[T_I64], &[T_F64]);
			let mut cb = CodeBuilder::new(1);
			let p_v = 0;
			let l_tag = cb.add_local(T_I32);

			cb.local_get(p_v).extract_tag_hi().local_tee(l_tag);
			cb.i32_const(TAG_HI_UNDEF).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(p_v).op(OP_F64_REINTERPRET_I64).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(p_v).op(OP_F64_REINTERPRET_I64).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.f64_const(0.0).op(OP_RETURN);
			cb.end();

			cb.f64_const(f64::NAN);
			self.add_func(t, cb.encode_body());
		}

		// 9. __is_truthy(v: i64) -> i32
		{
			let t = self.add_type(&[T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_v = 0;
			let l_tag = cb.add_local(T_I32);
			let l_num = cb.add_local(T_F64);

			cb.local_get(p_v).extract_tag_hi().local_tee(l_tag);
			cb.i32_const(TAG_HI_UNDEF).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v).op(OP_I32_WRAP_I64).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_GE_U)
				.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();

			cb.local_get(p_v)
				.op(OP_F64_REINTERPRET_I64)
				.local_tee(l_num);
			cb.f64_const(0.0).op(OP_F64_NE);
			cb.local_get(l_num).local_get(l_num).op(OP_F64_EQ);
			cb.op(OP_I32_AND);
			self.add_func(t, cb.encode_body());
		}

		// 10. __add(a: i64, b: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let p_a = 0;
			let p_b = 1;

			cb.local_get(p_a)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.local_get(p_b)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_a)
				.call(self.fn_to_str)
				.local_get(p_b)
				.call(self.fn_to_str)
				.call(self.fn_str_concat)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(p_a)
				.call(self.fn_to_f64)
				.local_get(p_b)
				.call(self.fn_to_f64)
				.op(OP_F64_ADD)
				.op(OP_I64_REINTERPRET_F64);
			self.add_func(t, cb.encode_body());
		}

		// 11. __strict_eq(a: i64, b: i64) -> i32
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let p_a = 0;
			let p_b = 1;
			let l_tag_a = cb.add_local(T_I32);
			let l_tag_b = cb.add_local(T_I32);

			cb.local_get(p_a).extract_tag_hi().local_set(l_tag_a);
			cb.local_get(p_b).extract_tag_hi().local_set(l_tag_b);

			cb.local_get(l_tag_a)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.local_get(l_tag_b)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_a)
				.op(OP_I32_WRAP_I64)
				.local_get(p_b)
				.op(OP_I32_WRAP_I64)
				.call(self.fn_str_eq)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag_a)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_GE_U)
				.local_get(l_tag_a)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.local_get(l_tag_b)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_GE_U)
				.local_get(l_tag_b)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_a).local_get(p_b).op(OP_I64_EQ).op(OP_RETURN);
			cb.end();

			cb.local_get(p_a)
				.op(OP_F64_REINTERPRET_I64)
				.local_get(p_b)
				.op(OP_F64_REINTERPRET_I64)
				.op(OP_F64_EQ);
			self.add_func(t, cb.encode_body());
		}

		// 12. __new_obj(cap: i32) -> i64
		{
			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let p_cap = 0;
			let l_obj = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);

			cb.local_get(p_cap).i32_const(4).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(4).local_set(p_cap);
			cb.end();

			cb.i32_const(16).call(self.fn_alloc).local_set(l_obj);
			cb.local_get(p_cap)
				.i32_const(16)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_entries);

			cb.local_get(l_obj).i32_const(HEAP_TAG_OBJ).i32_store(0);
			cb.local_get(l_obj).i32_const(0).i32_store(4);
			cb.local_get(l_obj).local_get(p_cap).i32_store(8);
			cb.local_get(l_obj).local_get(l_entries).i32_store(12);

			cb.local_get(l_obj).box_tag_from_payload(TAG_HI_OBJ);
			self.add_func(t, cb.encode_body());
		}

		// 13. __obj_get(objVal: i64, keyStrPtr: i32) -> i64
		{
			let t = self.add_type(&[T_I64, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let p_obj = 0;
			let p_key = 1;
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_count = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_entry_ptr = cb.add_local(T_I32);
			let l_text_len = cb.add_local(T_I32);
			let l_str_ptr = cb.add_local(T_I32);

			cb.local_get(p_obj).extract_tag_hi().local_set(l_tag);
			cb.local_get(p_obj).op(OP_I32_WRAP_I64).local_set(l_ptr);

			// DOM node: textContent / innerText
			cb.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_text_content as i32)
				.call(self.fn_str_eq)
				.local_get(p_key)
				.i32_const(self.str_inner_text as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_const(0)
				.i32_const(0)
				.call(IMP_VDOM_GET_TEXT)
				.local_set(l_text_len);
			cb.local_get(l_text_len)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_str_ptr);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_str_ptr).local_get(l_text_len).i32_store(4);
			cb.local_get(l_ptr)
				.local_get(l_str_ptr)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_text_len)
				.call(IMP_VDOM_GET_TEXT)
				.op(OP_DROP);
			cb.local_get(l_str_ptr)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			// Array: .length
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(4)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			// String: .length
			cb.local_get(l_tag)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(4)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			// Object: scan entries
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_count);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_count)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry_ptr);
			cb.i32_load(0)
				.local_get(p_key)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_entry_ptr).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.i64_const(VAL_UNDEF);
			self.add_func(t, cb.encode_body());
		}

		// 14. __obj_set(objVal: i64, keyStrPtr: i32, val: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I32, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let p_obj = 0;
			let p_key = 1;
			let p_val = 2;
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_count = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_new_entries = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_entry_ptr = cb.add_local(T_I32);
			let l_str_ptr = cb.add_local(T_I32);

			cb.local_get(p_obj).extract_tag_hi().local_set(l_tag);
			cb.local_get(p_obj).op(OP_I32_WRAP_I64).local_set(l_ptr);

			// DOM node: textContent / innerText
			cb.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_text_content as i32)
				.call(self.fn_str_eq)
				.local_get(p_key)
				.i32_const(self.str_inner_text as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_val).call(self.fn_to_str).local_set(l_str_ptr);
			cb.local_get(l_ptr)
				.local_get(l_str_ptr)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_str_ptr)
				.i32_load(4)
				.call(IMP_VDOM_SET_TEXT);
			cb.end();
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();

			// Object
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_count);
			cb.local_get(l_ptr).i32_load(8).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);

			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_count)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry_ptr);
			cb.i32_load(0)
				.local_get(p_key)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_entry_ptr).local_get(p_val).i64_store(8);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_count)
				.local_get(l_cap)
				.op(OP_I32_GE_U)
				.if_(T_VOID);
			cb.local_get(l_cap)
				.i32_const(2)
				.op(OP_I32_MUL)
				.local_set(l_cap);
			cb.local_get(l_cap).i32_const(8).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(8).local_set(l_cap);
			cb.end();
			cb.local_get(l_cap)
				.i32_const(16)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_new_entries);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_count)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_new_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.i32_store(0);
			cb.local_get(l_new_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.i64_store(8);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_new_entries).local_set(l_entries);
			cb.local_get(l_ptr).local_get(l_cap).i32_store(8);
			cb.local_get(l_ptr).local_get(l_entries).i32_store(12);
			cb.end();

			cb.local_get(l_entries)
				.local_get(l_count)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry_ptr);
			cb.local_get(p_key).i32_store(0);
			cb.local_get(l_entry_ptr).local_get(p_val).i64_store(8);
			cb.local_get(l_ptr)
				.local_get(l_count)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(4);
			cb.end();

			cb.local_get(p_val);
			self.add_func(t, cb.encode_body());
		}

		// 15. __new_arr(cap: i32) -> i64
		{
			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let p_cap = 0;
			let l_arr = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);

			cb.local_get(p_cap).i32_const(4).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(4).local_set(p_cap);
			cb.end();

			cb.i32_const(16).call(self.fn_alloc).local_set(l_arr);
			cb.local_get(p_cap)
				.i32_const(8)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_items);

			cb.local_get(l_arr).i32_const(HEAP_TAG_ARR).i32_store(0);
			cb.local_get(l_arr).i32_const(0).i32_store(4);
			cb.local_get(l_arr).local_get(p_cap).i32_store(8);
			cb.local_get(l_arr).local_get(l_items).i32_store(12);

			cb.local_get(l_arr).box_tag_from_payload(TAG_HI_ARR);
			self.add_func(t, cb.encode_body());
		}

		// 16. __arr_push(arrVal: i64, val: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let p_arr = 0;
			let p_val = 1;
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_new_items = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);

			cb.local_get(p_arr)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			cb.local_get(p_arr).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(4).local_set(l_len);
			cb.local_get(l_ptr).i32_load(8).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(12).local_set(l_items);

			cb.local_get(l_len)
				.local_get(l_cap)
				.op(OP_I32_GE_U)
				.if_(T_VOID);
			cb.local_get(l_cap)
				.i32_const(2)
				.op(OP_I32_MUL)
				.local_set(l_cap);
			cb.local_get(l_cap).i32_const(8).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(8).local_set(l_cap);
			cb.end();
			cb.local_get(l_cap)
				.i32_const(8)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_new_items);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_new_items)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_items)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.i64_store(0);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_new_items).local_set(l_items);
			cb.local_get(l_ptr).local_get(l_cap).i32_store(8);
			cb.local_get(l_ptr).local_get(l_items).i32_store(12);
			cb.end();

			cb.local_get(l_items)
				.local_get(l_len)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(p_val)
				.i64_store(0);
			cb.local_get(l_len)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_len);
			cb.local_get(l_ptr).local_get(l_len).i32_store(4);

			cb.local_get(l_len)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64);
			self.add_func(t, cb.encode_body());
		}

		// 17. __arr_get(targetVal: i64, idxVal: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let p_target = 0;
			let p_idx = 1;
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);

			cb.local_get(p_target).extract_tag_hi().local_set(l_tag);

			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.fn_to_str)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_idx)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.op(OP_I32_WRAP_I64)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_target).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(p_idx)
				.call(self.fn_to_f64)
				.op(OP_I32_TRUNC_F64_S)
				.local_set(l_idx);
			cb.local_get(l_idx)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_idx)
				.local_get(l_ptr)
				.i32_load(4)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.op(OP_RETURN);
			cb.end();
			cb.end();

			cb.i64_const(VAL_UNDEF);
			self.add_func(t, cb.encode_body());
		}

		// 18. __arr_set(targetVal: i64, idxVal: i64, val: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let p_target = 0;
			let p_idx = 1;
			let p_val = 2;
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_new_items = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);

			cb.local_get(p_target).extract_tag_hi().local_set(l_tag);

			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.fn_to_str)
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(p_idx)
				.call(self.fn_to_f64)
				.op(OP_I32_TRUNC_F64_S)
				.local_set(l_idx);
			cb.local_get(l_idx).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();

			cb.local_get(l_ptr).i32_load(4).local_set(l_len);
			cb.local_get(l_ptr).i32_load(8).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(12).local_set(l_items);

			cb.local_get(l_idx)
				.local_get(l_cap)
				.op(OP_I32_GE_U)
				.if_(T_VOID);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_cap);
			cb.local_get(l_cap)
				.i32_const(2)
				.op(OP_I32_MUL)
				.local_set(l_cap);
			cb.local_get(l_cap)
				.i32_const(8)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_new_items);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_new_items)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_items)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.i64_store(0);
			cb.local_get(l_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_new_items).local_set(l_items);
			cb.local_get(l_ptr).local_get(l_cap).i32_store(8);
			cb.local_get(l_ptr).local_get(l_items).i32_store(12);
			cb.end();

			cb.local_get(l_len).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_idx).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_const(VAL_UNDEF)
				.i64_store(0);
			cb.local_get(l_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_items)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(p_val)
				.i64_store(0);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(4);
			cb.end();
			cb.end();

			cb.local_get(p_val);
			self.add_func(t, cb.encode_body());
		}

		// 19. __call_closure(closureVal: i64, argc: i32, a0..a5: i64) -> i64
		{
			let t = self.add_type(
				&[T_I64, T_I32, T_I64, T_I64, T_I64, T_I64, T_I64, T_I64],
				&[T_I64],
			);
			let mut cb = CodeBuilder::new(8);
			let l_ptr = cb.add_local(T_I32);

			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(l_ptr).i32_load(8);
			cb.local_get(1);
			cb.local_get(2);
			cb.local_get(3);
			cb.local_get(4);
			cb.local_get(5);
			cb.local_get(6);
			cb.local_get(7);
			cb.local_get(l_ptr).i32_load(4);
			cb.call_indirect(self.fn_closure_sig_type_idx);
			self.add_func(t, cb.encode_body());
		}

		// 20. __push_frame(fnTableIdx: i32, locIdx: i32) -> void
		{
			let t = self.add_type(&[T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(2);
			let l_depth = cb.add_local(T_I32);
			let l_addr = cb.add_local(T_I32);

			cb.i32_const(HDR_STACK_DEPTH)
				.i32_load(0)
				.local_tee(l_depth);
			cb.i32_const(SHADOW_STACK_MAX)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.i32_const(SHADOW_STACK_BASE)
				.local_get(l_depth)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_addr);
			cb.local_get(0).i32_store(0);
			cb.local_get(l_addr).local_get(1).i32_store(4);
			cb.i32_const(HDR_STACK_DEPTH)
				.local_get(l_depth)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.end();
			self.add_func(t, cb.encode_body());
		}

		// 21. __set_frame_loc(locIdx: i32) -> void
		{
			let t = self.add_type(&[T_I32], &[]);
			let mut cb = CodeBuilder::new(1);
			let l_depth = cb.add_local(T_I32);

			cb.i32_const(HDR_STACK_DEPTH)
				.i32_load(0)
				.local_tee(l_depth);
			cb.i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.i32_const(SHADOW_STACK_BASE)
				.local_get(l_depth)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(0)
				.i32_store(4);
			cb.end();
			self.add_func(t, cb.encode_body());
		}

		// 22. __pop_frame() -> void
		{
			let t = self.add_type(&[], &[]);
			let mut cb = CodeBuilder::new(0);
			let l_depth = cb.add_local(T_I32);

			cb.i32_const(HDR_STACK_DEPTH)
				.i32_load(0)
				.local_tee(l_depth);
			cb.i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.i32_const(HDR_STACK_DEPTH)
				.local_get(l_depth)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(0);
			cb.end();
			self.add_func(t, cb.encode_body());
		}
	}

	// -----------------------------------------------------------------------
	// Exported Entrypoint Wrappers
	// -----------------------------------------------------------------------

	fn emit_stomp_main(&mut self, top_func_idx: u32) -> u32 {
		let t = self.add_type(&[], &[]);
		let mut cb = CodeBuilder::new(0);
		cb.i32_const(HDR_STACK_DEPTH).i32_const(0).i32_store(0);
		cb.i32_const(0)
			.i32_const(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(top_func_idx)
			.op(OP_DROP);
		self.add_func(t, cb.encode_body())
	}

	fn emit_stomp_invoke(&mut self) -> u32 {
		let t = self.add_type(&[T_I32, T_F64], &[T_F64]);
		let mut cb = CodeBuilder::new(2);
		let l_arg_val = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);

		cb.local_get(1).local_get(1).op(OP_F64_NE).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).local_set(l_arg_val);
		cb.else_();
		cb.local_get(1)
			.op(OP_I64_REINTERPRET_F64)
			.local_set(l_arg_val);
		cb.end();

		cb.local_get(0)
			.box_tag_from_payload(TAG_HI_CLOSURE)
			.i32_const(1)
			.local_get(l_arg_val)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(self.fn_call_closure)
			.local_set(l_res);

		cb.local_get(l_res).call(self.fn_to_f64);
		self.add_func(t, cb.encode_body())
	}

	fn emit_stomp_invoke_val(&mut self) -> u32 {
		let t = self.add_type(&[T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		cb.local_get(0)
			.box_tag_from_payload(TAG_HI_CLOSURE)
			.i32_const(1)
			.local_get(1)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(self.fn_call_closure);
		self.add_func(t, cb.encode_body())
	}

	fn emit_get_heap_top(&mut self) -> u32 {
		let t = self.add_type(&[], &[T_I32]);
		let mut cb = CodeBuilder::new(0);
		cb.i32_const(HDR_HEAP_PTR).i32_load(0);
		self.add_func(t, cb.encode_body())
	}

	fn emit_set_heap_top(&mut self) -> u32 {
		let t = self.add_type(&[T_I32], &[]);
		let mut cb = CodeBuilder::new(1);
		cb.i32_const(HDR_HEAP_PTR).local_get(0).i32_store(0);
		self.add_func(t, cb.encode_body())
	}

	fn emit_alloc_str(&mut self) -> u32 {
		let t = self.add_type(&[T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_ptr = cb.add_local(T_I32);
		cb.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.call(self.fn_alloc)
			.local_tee(l_ptr);
		cb.i32_const(HEAP_TAG_STR).i32_store(0);
		cb.local_get(l_ptr).local_get(0).i32_store(4);
		cb.local_get(l_ptr);
		self.add_func(t, cb.encode_body())
	}

	// -----------------------------------------------------------------------
	// JS Function Compilation
	// -----------------------------------------------------------------------

	fn compile_function_plan(&mut self, plan_idx: usize) -> Result<Vec<u8>, String> {
		let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
		let l_env = cb.add_local(T_I32);
		let l_tmp_i32 = cb.add_local(T_I32);
		let l_tmp_i64_a = cb.add_local(T_I64);
		let l_tmp_i64_b = cb.add_local(T_I64);

		let table_idx = self.plans[plan_idx].table_idx;
		let entry_loc_idx = self.plans[plan_idx].entry_loc_idx;
		let slot_count = self.plans[plan_idx].slots.len() as i32;
		let is_top_level = self.plans[plan_idx].is_top_level;

		// Push shadow stack frame
		cb.i32_const(table_idx as i32)
			.i32_const(entry_loc_idx as i32)
			.call(self.fn_push_frame);

		// Allocate ENV frame
		cb.local_get(0)
			.i32_const(slot_count)
			.call(self.fn_new_env)
			.local_set(l_env);

		if is_top_level {
			cb.i32_const(HDR_GLOBAL_ENV).local_get(l_env).i32_store(0);
		}

		// Bind incoming parameters
		let param_slots: Vec<(u32, u32)> = self.plans[plan_idx]
			.params
			.iter()
			.take(MAX_CLOSURE_ARGS)
			.enumerate()
			.filter_map(|(i, p)| {
				self.plans[plan_idx]
					.slots
					.get(p)
					.map(|&slot| (i as u32, slot))
			})
			.collect();
		for (i, slot) in param_slots {
			cb.local_get(1)
				.i32_const(i as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_env)
				.local_get(2 + i)
				.i64_store(16 + slot * 8);
			cb.end();
		}

		// Hoist nested FunctionDeclarations
		let hoisted_slots: Vec<(u32, u32)> = self.plans[plan_idx]
			.hoisted_fns
			.iter()
			.filter_map(|(name, fn_table_idx)| {
				self.plans[plan_idx]
					.slots
					.get(name)
					.map(|&slot| (*fn_table_idx, slot))
			})
			.collect();
		for (fn_table_idx, slot) in hoisted_slots {
			cb.local_get(l_env)
				.i32_const(fn_table_idx as i32)
				.local_get(l_env)
				.call(self.fn_new_closure)
				.i64_store(16 + slot * 8);
		}

		let mut ctx = EmitCtx {
			cb,
			plan_idx,
			l_env,
			l_tmp_i32,
			l_tmp_i64_a,
			l_tmp_i64_b,
			block_depth: 0,
			loops: Vec::new(),
		};

		let body_ref = self.fn_bodies_ast[plan_idx];
		match body_ref {
			FnBodyRef::Expr(expr) => {
				self.emit_expr(expr, &mut ctx)?;
				ctx.cb.local_set(ctx.l_tmp_i64_a);
				ctx.cb.call(self.fn_pop_frame);
				ctx.cb.local_get(ctx.l_tmp_i64_a).op(OP_RETURN);
			}
			FnBodyRef::Stmts(stmts) => {
				for stmt in stmts {
					self.emit_stmt(stmt, &mut ctx)?;
				}
				ctx.cb.call(self.fn_pop_frame);
				ctx.cb.i64_const(VAL_UNDEF);
			}
		}

		Ok(ctx.cb.encode_body())
	}

	fn emit_env_ptr(depth: u32, ctx: &mut EmitCtx) {
		ctx.cb.local_get(ctx.l_env);
		for _ in 0..depth {
			ctx.cb.i32_load(4);
		}
	}

	fn emit_global_get_by_name(&mut self, name: &str, ctx: &mut EmitCtx) {
		let str_ptr = self.intern_string(name);
		let byte_len = name.len() as i32;
		ctx.cb
			.i32_const((str_ptr + 8) as i32)
			.i32_const(byte_len)
			.call(IMP_GLOBAL_GET);
	}

	fn emit_global_set_by_name(&mut self, name: &str, value_local: u32, ctx: &mut EmitCtx) {
		let str_ptr = self.intern_string(name);
		let byte_len = name.len() as i32;
		ctx.cb
			.i32_const((str_ptr + 8) as i32)
			.i32_const(byte_len)
			.local_get(value_local)
			.call(IMP_GLOBAL_SET);
	}

	fn emit_load_var(&mut self, name: &str, ctx: &mut EmitCtx) {
		if let Some((depth, slot)) = self.resolve_var(ctx.plan_idx, name) {
			Self::emit_env_ptr(depth, ctx);
			ctx.cb.i64_load(16 + slot * 8);
			return;
		}
		match name {
			"document" => {
				ctx.cb.i64_const(VAL_DOM_DOC);
			}
			"undefined" => {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			"NaN" => {
				ctx.cb.f64_const(f64::NAN).op(OP_I64_REINTERPRET_F64);
			}
			"Infinity" => {
				ctx.cb.f64_const(f64::INFINITY).op(OP_I64_REINTERPRET_F64);
			}
			_ => {
				self.emit_global_get_by_name(name, ctx);
			}
		}
	}

	fn emit_store_var(&mut self, name: &str, value_local: u32, ctx: &mut EmitCtx) {
		if let Some((depth, slot)) = self.resolve_var(ctx.plan_idx, name) {
			Self::emit_env_ptr(depth, ctx);
			ctx.cb.local_get(value_local).i64_store(16 + slot * 8);
			return;
		}
		self.emit_global_set_by_name(name, value_local, ctx);
	}

	fn emit_var_decl(&mut self, decl: &'a VariableDeclaration<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		for d in &decl.declarations {
			let BindingPattern::BindingIdentifier(id) = &d.id else {
				continue;
			};
			if let Some(init) = &d.init {
				self.emit_expr(init, ctx)?;
				ctx.cb.local_set(ctx.l_tmp_i64_a);
				self.emit_store_var(id.name.as_str(), ctx.l_tmp_i64_a, ctx);
			}
		}
		Ok(())
	}

	fn emit_stmt(&mut self, stmt: &'a Statement<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		match stmt {
			Statement::EmptyStatement(_) | Statement::FunctionDeclaration(_) => Ok(()),
			Statement::BlockStatement(block) => {
				for s in &block.body {
					self.emit_stmt(s, ctx)?;
				}
				Ok(())
			}
			Statement::VariableDeclaration(decl) => self.emit_var_decl(decl, ctx),
			Statement::ExpressionStatement(es) => {
				self.emit_expr(&es.expression, ctx)?;
				ctx.cb.op(OP_DROP);
				Ok(())
			}
			Statement::ReturnStatement(ret) => {
				if let Some(arg) = &ret.argument {
					self.emit_expr(arg, ctx)?;
					ctx.cb.local_set(ctx.l_tmp_i64_a);
					ctx.cb.call(self.fn_pop_frame);
					ctx.cb.local_get(ctx.l_tmp_i64_a);
				} else {
					ctx.cb.call(self.fn_pop_frame);
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.op(OP_RETURN);
				Ok(())
			}
			Statement::ThrowStatement(thr) => {
				let loc_idx = self.record_location(ctx.plan_idx, thr.span);
				ctx.cb
					.i32_const(loc_idx as i32)
					.call(self.fn_set_frame_loc);
				let mut name_ptr = self.str_error;
				let mut name_len = 5i32;
				let l_msg_str = ctx.cb.add_local(T_I32);

				if let Expression::NewExpression(new_e) = &thr.argument {
					if let Expression::Identifier(id) = &new_e.callee {
						let n = id.name.as_str();
						name_ptr = self.intern_string(n);
						name_len = n.len() as i32;
					}
					if let Some(first_arg) =
						new_e.arguments.first().and_then(|a| a.as_expression())
					{
						self.emit_expr(first_arg, ctx)?;
						ctx.cb.call(self.fn_to_str).local_set(l_msg_str);
					} else {
						ctx.cb
							.i32_const(self.str_empty as i32)
							.local_set(l_msg_str);
					}
				} else {
					self.emit_expr(&thr.argument, ctx)?;
					ctx.cb.call(self.fn_to_str).local_set(l_msg_str);
				}

				ctx.cb
					.i32_const((name_ptr + 8) as i32)
					.i32_const(name_len)
					.local_get(l_msg_str)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_msg_str)
					.i32_load(4)
					.i32_const(loc_idx as i32)
					.call(IMP_THROW_ERROR);
				ctx.cb.op(OP_UNREACHABLE);
				Ok(())
			}
			Statement::IfStatement(if_s) => {
				self.emit_expr(&if_s.test, ctx)?;
				ctx.cb.call(self.fn_is_truthy).if_(T_VOID);
				ctx.block_depth += 1;
				self.emit_stmt(&if_s.consequent, ctx)?;
				if let Some(alt) = &if_s.alternate {
					ctx.cb.else_();
					self.emit_stmt(alt, ctx)?;
				}
				ctx.block_depth -= 1;
				ctx.cb.end();
				Ok(())
			}
			Statement::WhileStatement(w) => {
				let break_depth = ctx.block_depth;
				let continue_depth = ctx.block_depth + 1;
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.block_depth += 2;
				ctx.loops.push(LoopContext {
					break_depth,
					continue_depth,
				});

				self.emit_expr(&w.test, ctx)?;
				ctx.cb
					.call(self.fn_is_truthy)
					.op(OP_I32_EQZ)
					.br_if(ctx.block_depth - break_depth - 1);

				self.emit_stmt(&w.body, ctx)?;
				ctx.cb.br(ctx.block_depth - continue_depth - 1);

				ctx.loops.pop();
				ctx.block_depth -= 2;
				ctx.cb.end().end();
				Ok(())
			}
			Statement::ForStatement(f) => {
				if let Some(init) = &f.init {
					match init {
						ForStatementInit::VariableDeclaration(decl) => {
							self.emit_var_decl(decl, ctx)?;
						}
						_ => {
							if let Some(expr) = init.as_expression() {
								self.emit_expr(expr, ctx)?;
								ctx.cb.op(OP_DROP);
							}
						}
					}
				}
				let break_depth = ctx.block_depth;
				let loop_depth = ctx.block_depth + 1;
				let continue_depth = ctx.block_depth + 2;

				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.block_depth += 2;

				if let Some(test) = &f.test {
					self.emit_expr(test, ctx)?;
					ctx.cb
						.call(self.fn_is_truthy)
						.op(OP_I32_EQZ)
						.br_if(ctx.block_depth - break_depth - 1);
				}

				ctx.cb.block(T_VOID);
				ctx.block_depth += 1;
				ctx.loops.push(LoopContext {
					break_depth,
					continue_depth,
				});
				self.emit_stmt(&f.body, ctx)?;
				ctx.loops.pop();
				ctx.block_depth -= 1;
				ctx.cb.end();

				if let Some(update) = &f.update {
					self.emit_expr(update, ctx)?;
					ctx.cb.op(OP_DROP);
				}
				ctx.cb.br(ctx.block_depth - loop_depth - 1);

				ctx.block_depth -= 2;
				ctx.cb.end().end();
				Ok(())
			}
			Statement::BreakStatement(_) => {
				if let Some(loop_ctx) = ctx.loops.last() {
					let depth = ctx.block_depth - loop_ctx.break_depth - 1;
					ctx.cb.br(depth);
				}
				Ok(())
			}
			Statement::ContinueStatement(_) => {
				if let Some(loop_ctx) = ctx.loops.last() {
					let depth = ctx.block_depth - loop_ctx.continue_depth - 1;
					ctx.cb.br(depth);
				}
				Ok(())
			}
			_ => Err(format!(
				"JsToWasm: unsupported statement node at offset {}",
				stmt.span().start
			)),
		}
	}

	fn is_global_container(expr: &Expression<'_>) -> bool {
		matches!(
			expr,
			Expression::Identifier(id)
				if matches!(id.name.as_str(), "window" | "globalThis" | "self")
		)
	}

	fn emit_expr(&mut self, expr: &'a Expression<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		match expr {
			Expression::ParenthesizedExpression(p) => self.emit_expr(&p.expression, ctx),
			Expression::NumericLiteral(n) => {
				ctx.cb.f64_const(n.value).op(OP_I64_REINTERPRET_F64);
				Ok(())
			}
			Expression::StringLiteral(s) => {
				let ptr = self.intern_string(s.value.as_str().unwrap_or_default());
				ctx.cb.i32_const(ptr as i32).box_tag_from_payload(TAG_HI_STR);
				Ok(())
			}
			Expression::BooleanLiteral(b) => {
				ctx.cb.i64_const(if b.value { VAL_TRUE } else { VAL_FALSE });
				Ok(())
			}
			Expression::NullLiteral(_) => {
				ctx.cb.i64_const(VAL_NULL);
				Ok(())
			}
			Expression::TemplateLiteral(tpl) => {
				let first_cooked = tpl
					.quasis
					.first()
					.map(|q| {
						q.value
							.cooked
							.as_ref()
							.and_then(|a| a.as_str())
							.unwrap_or_else(|| q.value.raw.as_str())
					})
					.unwrap_or("");
				let first_ptr = self.intern_string(first_cooked);
				ctx.cb
					.i32_const(first_ptr as i32)
					.box_tag_from_payload(TAG_HI_STR);
				for (i, e) in tpl.expressions.iter().enumerate() {
					self.emit_expr(e, ctx)?;
					ctx.cb.call(self.fn_add);
					let next_cooked = tpl
						.quasis
						.get(i + 1)
						.map(|q| {
							q.value
								.cooked
								.as_ref()
								.and_then(|a| a.as_str())
								.unwrap_or_else(|| q.value.raw.as_str())
						})
						.unwrap_or("");
					if !next_cooked.is_empty() {
						let ptr = self.intern_string(next_cooked);
						ctx.cb
							.i32_const(ptr as i32)
							.box_tag_from_payload(TAG_HI_STR)
							.call(self.fn_add);
					}
				}
				Ok(())
			}
			Expression::Identifier(id) => {
				self.emit_load_var(id.name.as_str(), ctx);
				Ok(())
			}
			Expression::FunctionExpression(func) => {
				if let Some(&child_idx) = self.fn_span_to_plan.get(&(func.span.start, func.span.end))
				{
					let table_idx = self.plans[child_idx].table_idx;
					ctx.cb
						.i32_const(table_idx as i32)
						.local_get(ctx.l_env)
						.call(self.fn_new_closure);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				Ok(())
			}
			Expression::ArrowFunctionExpression(arrow) => {
				if let Some(&child_idx) =
					self.fn_span_to_plan
						.get(&(arrow.span.start, arrow.span.end))
				{
					let table_idx = self.plans[child_idx].table_idx;
					ctx.cb
						.i32_const(table_idx as i32)
						.local_get(ctx.l_env)
						.call(self.fn_new_closure);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				Ok(())
			}
			Expression::ObjectExpression(obj) => {
				let cap = obj.properties.len().max(4) as i32;
				ctx.cb.i32_const(cap).call(self.fn_new_obj);
				let l_obj = ctx.cb.add_local(T_I64);
				ctx.cb.local_set(l_obj);
				for prop_kind in &obj.properties {
					let ObjectPropertyKind::ObjectProperty(prop) = prop_kind else {
						continue;
					};
					if prop.computed {
						if let Some(k_expr) = prop.key.as_expression() {
							ctx.cb.local_get(l_obj);
							self.emit_expr(k_expr, ctx)?;
							ctx.cb.call(self.fn_to_str);
							self.emit_expr(&prop.value, ctx)?;
							ctx.cb.call(self.fn_obj_set).op(OP_DROP);
						}
					} else {
						let key_name: String = match &prop.key {
							PropertyKey::StaticIdentifier(id) => id.name.as_str().to_owned(),
							PropertyKey::StringLiteral(s) => s.value.as_str().unwrap_or_default().to_owned(),
							PropertyKey::NumericLiteral(n) => {
								if let Some(raw) = &n.raw {
									raw.as_str().to_owned()
								} else {
									n.value.to_string()
								}
							}
							_ => String::new(),
						};
						let key_ptr = self.intern_string(&key_name);
						ctx.cb.local_get(l_obj).i32_const(key_ptr as i32);
						self.emit_expr(&prop.value, ctx)?;
						ctx.cb.call(self.fn_obj_set).op(OP_DROP);
					}
				}
				ctx.cb.local_get(l_obj);
				Ok(())
			}
			Expression::ArrayExpression(arr) => {
				let cap = arr.elements.len().max(4) as i32;
				ctx.cb.i32_const(cap).call(self.fn_new_arr);
				let l_arr = ctx.cb.add_local(T_I64);
				ctx.cb.local_set(l_arr);
				for el in &arr.elements {
					ctx.cb.local_get(l_arr);
					if let Some(e) = el.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
				ctx.cb.local_get(l_arr);
				Ok(())
			}
			Expression::StaticMemberExpression(me) => {
				let prop_name = me.property.name.as_str();
				if Self::is_global_container(&me.object) {
					self.emit_global_get_by_name(prop_name, ctx);
					return Ok(());
				}
				self.emit_expr(&me.object, ctx)?;
				let key_ptr = self.intern_string(prop_name);
				ctx.cb.i32_const(key_ptr as i32).call(self.fn_obj_get);
				Ok(())
			}
			Expression::ComputedMemberExpression(me) => {
				self.emit_expr(&me.object, ctx)?;
				self.emit_expr(&me.expression, ctx)?;
				ctx.cb.call(self.fn_arr_get);
				Ok(())
			}
			Expression::AssignmentExpression(assign) => {
				let op = assign.operator;
				match &assign.left {
					AssignmentTarget::AssignmentTargetIdentifier(id) => {
						let name = id.name.as_str();
						if op == AssignmentOperator::Assign {
							self.emit_expr(&assign.right, ctx)?;
						} else {
							self.emit_load_var(name, ctx);
							self.emit_expr(&assign.right, ctx)?;
							self.emit_compound_op(op, ctx)?;
						}
						ctx.cb.local_tee(ctx.l_tmp_i64_a);
						self.emit_store_var(name, ctx.l_tmp_i64_a, ctx);
						Ok(())
					}
					AssignmentTarget::StaticMemberExpression(me) => {
						let prop_name = me.property.name.as_str();
						if Self::is_global_container(&me.object) {
							if op == AssignmentOperator::Assign {
								self.emit_expr(&assign.right, ctx)?;
							} else {
								self.emit_global_get_by_name(prop_name, ctx);
								self.emit_expr(&assign.right, ctx)?;
								self.emit_compound_op(op, ctx)?;
							}
							ctx.cb.local_tee(ctx.l_tmp_i64_a);
							self.emit_global_set_by_name(prop_name, ctx.l_tmp_i64_a, ctx);
							return Ok(());
						}
						let l_obj = ctx.cb.add_local(T_I64);
						self.emit_expr(&me.object, ctx)?;
						ctx.cb.local_set(l_obj);

						let key_ptr = self.intern_string(prop_name);
						ctx.cb.local_get(l_obj).i32_const(key_ptr as i32);
						if op == AssignmentOperator::Assign {
							self.emit_expr(&assign.right, ctx)?;
						} else {
							ctx.cb
								.local_get(l_obj)
								.i32_const(key_ptr as i32)
								.call(self.fn_obj_get);
							self.emit_expr(&assign.right, ctx)?;
							self.emit_compound_op(op, ctx)?;
						}
						ctx.cb.call(self.fn_obj_set);
						Ok(())
					}
					AssignmentTarget::ComputedMemberExpression(me) => {
						let l_obj = ctx.cb.add_local(T_I64);
						self.emit_expr(&me.object, ctx)?;
						ctx.cb.local_set(l_obj);

						let l_key = ctx.cb.add_local(T_I64);
						self.emit_expr(&me.expression, ctx)?;
						ctx.cb.local_set(l_key);

						ctx.cb.local_get(l_obj).local_get(l_key);
						if op == AssignmentOperator::Assign {
							self.emit_expr(&assign.right, ctx)?;
						} else {
							ctx.cb
								.local_get(l_obj)
								.local_get(l_key)
								.call(self.fn_arr_get);
							self.emit_expr(&assign.right, ctx)?;
							self.emit_compound_op(op, ctx)?;
						}
						ctx.cb.call(self.fn_arr_set);
						Ok(())
					}
					_ => Err("JsToWasm: unsupported assignment target".to_owned()),
				}
			}
			Expression::UpdateExpression(upd) => {
				let delta = if upd.operator == UpdateOperator::Increment {
					1.0
				} else {
					-1.0
				};
				let l_old = ctx.cb.add_local(T_I64);
				let l_new = ctx.cb.add_local(T_I64);

				match &upd.argument {
					SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
						let name = id.name.as_str();
						self.emit_load_var(name, ctx);
						ctx.cb
							.call(self.fn_to_f64)
							.op(OP_I64_REINTERPRET_F64)
							.local_tee(l_old)
							.op(OP_F64_REINTERPRET_I64)
							.f64_const(delta)
							.op(OP_F64_ADD)
							.op(OP_I64_REINTERPRET_F64)
							.local_set(l_new);
						self.emit_store_var(name, l_new, ctx);
						ctx.cb.local_get(if upd.prefix { l_new } else { l_old });
						Ok(())
					}
					SimpleAssignmentTarget::StaticMemberExpression(me) => {
						let l_obj = ctx.cb.add_local(T_I64);
						self.emit_expr(&me.object, ctx)?;
						ctx.cb.local_set(l_obj);
						let key_ptr = self.intern_string(me.property.name.as_str());
						ctx.cb
							.local_get(l_obj)
							.i32_const(key_ptr as i32)
							.call(self.fn_obj_get)
							.call(self.fn_to_f64)
							.op(OP_I64_REINTERPRET_F64)
							.local_tee(l_old)
							.op(OP_F64_REINTERPRET_I64)
							.f64_const(delta)
							.op(OP_F64_ADD)
							.op(OP_I64_REINTERPRET_F64)
							.local_set(l_new);
						ctx.cb
							.local_get(l_obj)
							.i32_const(key_ptr as i32)
							.local_get(l_new)
							.call(self.fn_obj_set)
							.op(OP_DROP);
						ctx.cb.local_get(if upd.prefix { l_new } else { l_old });
						Ok(())
					}
					SimpleAssignmentTarget::ComputedMemberExpression(me) => {
						let l_obj = ctx.cb.add_local(T_I64);
						self.emit_expr(&me.object, ctx)?;
						ctx.cb.local_set(l_obj);
						let l_key = ctx.cb.add_local(T_I64);
						self.emit_expr(&me.expression, ctx)?;
						ctx.cb.local_set(l_key);
						ctx.cb
							.local_get(l_obj)
							.local_get(l_key)
							.call(self.fn_arr_get)
							.call(self.fn_to_f64)
							.op(OP_I64_REINTERPRET_F64)
							.local_tee(l_old)
							.op(OP_F64_REINTERPRET_I64)
							.f64_const(delta)
							.op(OP_F64_ADD)
							.op(OP_I64_REINTERPRET_F64)
							.local_set(l_new);
						ctx.cb
							.local_get(l_obj)
							.local_get(l_key)
							.local_get(l_new)
							.call(self.fn_arr_set)
							.op(OP_DROP);
						ctx.cb.local_get(if upd.prefix { l_new } else { l_old });
						Ok(())
					}
					_ => Err("JsToWasm: unsupported update target".to_owned()),
				}
			}
			Expression::UnaryExpression(u) => {
				self.emit_expr(&u.argument, ctx)?;
				match u.operator {
					UnaryOperator::LogicalNot => {
						ctx.cb
							.call(self.fn_is_truthy)
							.op(OP_I32_EQZ)
							.box_tag_from_payload(TAG_HI_BOOL);
						Ok(())
					}
					UnaryOperator::UnaryNegation => {
						ctx.cb
							.call(self.fn_to_f64)
							.op(OP_F64_NEG)
							.op(OP_I64_REINTERPRET_F64);
						Ok(())
					}
					UnaryOperator::UnaryPlus => {
						ctx.cb.call(self.fn_to_f64).op(OP_I64_REINTERPRET_F64);
						Ok(())
					}
					UnaryOperator::Void => {
						ctx.cb.op(OP_DROP).i64_const(VAL_UNDEF);
						Ok(())
					}
					other => Err(format!(
						"JsToWasm: unsupported unary operator \"{}\"",
						other.as_str()
					)),
				}
			}
			Expression::BinaryExpression(bin) => {
				self.emit_expr(&bin.left, ctx)?;
				self.emit_expr(&bin.right, ctx)?;
				self.emit_binary_op(bin.operator, ctx)
			}
			Expression::LogicalExpression(log) => {
				let l_left = ctx.cb.add_local(T_I64);
				self.emit_expr(&log.left, ctx)?;
				ctx.cb.local_tee(l_left).call(self.fn_is_truthy);
				match log.operator {
					LogicalOperator::And => {
						ctx.cb.if_(T_I64);
						ctx.block_depth += 1;
						self.emit_expr(&log.right, ctx)?;
						ctx.cb.else_();
						ctx.cb.local_get(l_left);
						ctx.block_depth -= 1;
						ctx.cb.end();
						Ok(())
					}
					LogicalOperator::Or => {
						ctx.cb.if_(T_I64);
						ctx.block_depth += 1;
						ctx.cb.local_get(l_left);
						ctx.cb.else_();
						self.emit_expr(&log.right, ctx)?;
						ctx.block_depth -= 1;
						ctx.cb.end();
						Ok(())
					}
					other => Err(format!(
						"JsToWasm: unsupported logical operator \"{}\"",
						other.as_str()
					)),
				}
			}
			Expression::ConditionalExpression(cond) => {
				self.emit_expr(&cond.test, ctx)?;
				ctx.cb.call(self.fn_is_truthy).if_(T_I64);
				ctx.block_depth += 1;
				self.emit_expr(&cond.consequent, ctx)?;
				ctx.cb.else_();
				self.emit_expr(&cond.alternate, ctx)?;
				ctx.block_depth -= 1;
				ctx.cb.end();
				Ok(())
			}
			Expression::SequenceExpression(seq) => {
				for (i, e) in seq.expressions.iter().enumerate() {
					self.emit_expr(e, ctx)?;
					if i + 1 < seq.expressions.len() {
						ctx.cb.op(OP_DROP);
					}
				}
				Ok(())
			}
			Expression::CallExpression(call) => self.emit_call(call, ctx),
			_ => Err(format!(
				"JsToWasm: unsupported expression node at offset {}",
				expr.span().start
			)),
		}
	}

	fn emit_binary_op(&mut self, op: BinaryOperator, ctx: &mut EmitCtx) -> Result<(), String> {
		match op {
			BinaryOperator::Addition => {
				ctx.cb.call(self.fn_add);
				Ok(())
			}
			BinaryOperator::Subtraction => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64)
					.op(OP_F64_SUB)
					.op(OP_I64_REINTERPRET_F64);
				Ok(())
			}
			BinaryOperator::Multiplication => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64)
					.op(OP_F64_MUL)
					.op(OP_I64_REINTERPRET_F64);
				Ok(())
			}
			BinaryOperator::Division => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64)
					.op(OP_F64_DIV)
					.op(OP_I64_REINTERPRET_F64);
				Ok(())
			}
			BinaryOperator::Remainder => {
				let l_a = ctx.cb.add_local(T_F64);
				let l_b = ctx.cb.add_local(T_F64);
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.local_set(l_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64)
					.local_set(l_b);
				ctx.cb
					.local_get(l_a)
					.local_get(l_a)
					.local_get(l_b)
					.op(OP_F64_DIV)
					.op(OP_F64_TRUNC)
					.local_get(l_b)
					.op(OP_F64_MUL)
					.op(OP_F64_SUB)
					.op(OP_I64_REINTERPRET_F64);
				Ok(())
			}
			BinaryOperator::StrictEquality | BinaryOperator::Equality => {
				ctx.cb
					.call(self.fn_strict_eq)
					.box_tag_from_payload(TAG_HI_BOOL);
				Ok(())
			}
			BinaryOperator::StrictInequality | BinaryOperator::Inequality => {
				ctx.cb
					.call(self.fn_strict_eq)
					.op(OP_I32_EQZ)
					.box_tag_from_payload(TAG_HI_BOOL);
				Ok(())
			}
			BinaryOperator::LessThan
			| BinaryOperator::LessEqualThan
			| BinaryOperator::GreaterThan
			| BinaryOperator::GreaterEqualThan => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64);
				let cmp_op = match op {
					BinaryOperator::LessThan => OP_F64_LT,
					BinaryOperator::LessEqualThan => OP_F64_LE,
					BinaryOperator::GreaterThan => OP_F64_GT,
					_ => OP_F64_GE,
				};
				ctx.cb.op(cmp_op).box_tag_from_payload(TAG_HI_BOOL);
				Ok(())
			}
			other => Err(format!(
				"JsToWasm: unsupported binary operator \"{}\"",
				other.as_str()
			)),
		}
	}

	fn emit_compound_op(
		&mut self,
		op: AssignmentOperator,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		let bin = match op {
			AssignmentOperator::Addition => BinaryOperator::Addition,
			AssignmentOperator::Subtraction => BinaryOperator::Subtraction,
			AssignmentOperator::Multiplication => BinaryOperator::Multiplication,
			AssignmentOperator::Division => BinaryOperator::Division,
			AssignmentOperator::Remainder => BinaryOperator::Remainder,
			other => {
				return Err(format!(
					"JsToWasm: unsupported assignment operator \"{}\"",
					other.as_str()
				));
			}
		};
		self.emit_binary_op(bin, ctx)
	}

	fn emit_global_call_by_name(
		&mut self,
		name: &str,
		args: &'a [Argument<'a>],
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		let str_ptr = self.intern_string(name);
		let byte_len = name.len() as i32;
		let l_arg0 = ctx.cb.add_local(T_I64);
		let l_arg1 = ctx.cb.add_local(T_I64);
		if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
			self.emit_expr(a0, ctx)?;
			ctx.cb.local_set(l_arg0);
		} else {
			ctx.cb.i64_const(VAL_UNDEF).local_set(l_arg0);
		}
		if let Some(a1) = args.get(1).and_then(|a| a.as_expression()) {
			self.emit_expr(a1, ctx)?;
			ctx.cb.local_set(l_arg1);
		} else {
			ctx.cb.i64_const(VAL_UNDEF).local_set(l_arg1);
		}
		for arg in args.iter().skip(2) {
			if let Some(e) = arg.as_expression() {
				self.emit_expr(e, ctx)?;
				ctx.cb.op(OP_DROP);
			}
		}
		ctx.cb
			.i32_const((str_ptr + 8) as i32)
			.i32_const(byte_len)
			.local_get(l_arg0)
			.local_get(l_arg1)
			.call(IMP_GLOBAL_CALL);
		Ok(())
	}

	fn emit_call(&mut self, call: &'a CallExpression<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		let args = &call.arguments;

		// Update current shadow stack frame to exact call-site location
		let call_loc_idx = self.record_location(ctx.plan_idx, call.span);
		ctx.cb
			.i32_const(call_loc_idx as i32)
			.call(self.fn_set_frame_loc);

		// Member calls: document.*, el.*, arr.push, console.log, Math.*, window.*
		if let Expression::StaticMemberExpression(me) = &call.callee {
			let obj_node = &me.object;
			let prop_name = me.property.name.as_str();

			// window.fn(...) / globalThis.fn(...)
			if Self::is_global_container(obj_node) {
				return self.emit_global_call_by_name(prop_name, args, ctx);
			}

			// console.log(...args)
			if matches!(obj_node, Expression::Identifier(id) if id.name.as_str() == "console")
				&& prop_name == "log"
			{
				if args.is_empty() {
					ctx.cb
						.i32_const((self.str_empty + 8) as i32)
						.i32_const(0)
						.call(IMP_LOG);
					ctx.cb.i64_const(VAL_UNDEF);
					return Ok(());
				}
				let l_acc = ctx.cb.add_local(T_I32);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_to_str).local_set(l_acc);
				for arg in args.iter().skip(1) {
					ctx.cb
						.local_get(l_acc)
						.i32_const(self.str_space as i32)
						.call(self.fn_str_concat)
						.local_set(l_acc);
					if let Some(e) = arg.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_to_str).local_set(ctx.l_tmp_i32);
					ctx.cb
						.local_get(l_acc)
						.local_get(ctx.l_tmp_i32)
						.call(self.fn_str_concat)
						.local_set(l_acc);
				}
				ctx.cb
					.local_get(l_acc)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_acc)
					.i32_load(4)
					.call(IMP_LOG);
				ctx.cb.i64_const(VAL_UNDEF);
				return Ok(());
			}

			// Math.*
			if matches!(obj_node, Expression::Identifier(id) if id.name.as_str() == "Math") {
				if matches!(prop_name, "floor" | "ceil" | "abs" | "sqrt") && !args.is_empty() {
					if let Some(a0) = args[0].as_expression() {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_to_f64);
					let op = match prop_name {
						"floor" => OP_F64_FLOOR,
						"ceil" => OP_F64_CEIL,
						"abs" => OP_F64_ABS,
						_ => OP_F64_SQRT,
					};
					ctx.cb.op(op).op(OP_I64_REINTERPRET_F64);
					return Ok(());
				}
				if matches!(prop_name, "min" | "max") && args.len() >= 2 {
					if let Some(a0) = args[0].as_expression() {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_to_f64);
					let l_acc = ctx.cb.add_local(T_F64);
					ctx.cb.local_set(l_acc);
					let op = if prop_name == "min" {
						OP_F64_MIN
					} else {
						OP_F64_MAX
					};
					for arg in args.iter().skip(1) {
						ctx.cb.local_get(l_acc);
						if let Some(e) = arg.as_expression() {
							self.emit_expr(e, ctx)?;
						} else {
							ctx.cb.i64_const(VAL_UNDEF);
						}
						ctx.cb.call(self.fn_to_f64).op(op).local_set(l_acc);
					}
					ctx.cb.local_get(l_acc).op(OP_I64_REINTERPRET_F64);
					return Ok(());
				}
			}

			// document.getElementById(id)
			if prop_name == "getElementById" && !args.is_empty() {
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.op(OP_DROP);
				let l_str = ctx.cb.add_local(T_I32);
				let l_node_id = ctx.cb.add_local(T_I32);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_to_str).local_tee(l_str);
				ctx.cb
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_str)
					.i32_load(4)
					.call(IMP_VDOM_GET_BY_ID)
					.local_tee(l_node_id);
				ctx.cb.op(OP_I32_EQZ).if_(T_I64);
				ctx.block_depth += 1;
				ctx.cb.i64_const(VAL_NULL);
				ctx.cb.else_();
				ctx.cb.local_get(l_node_id).box_tag_from_payload(TAG_HI_DOM);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(());
			}

			// document.createElement(tag)
			if prop_name == "createElement" && !args.is_empty() {
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.op(OP_DROP);
				let l_str = ctx.cb.add_local(T_I32);
				let l_node_id = ctx.cb.add_local(T_I32);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_to_str).local_tee(l_str);
				ctx.cb
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_str)
					.i32_load(4)
					.call(IMP_VDOM_CREATE_EL)
					.local_tee(l_node_id);
				ctx.cb.op(OP_I32_EQZ).if_(T_I64);
				ctx.block_depth += 1;
				ctx.cb.i64_const(VAL_NULL);
				ctx.cb.else_();
				ctx.cb.local_get(l_node_id).box_tag_from_payload(TAG_HI_DOM);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(());
			}

			// parent.appendChild(child)
			if prop_name == "appendChild" && !args.is_empty() {
				let l_parent = ctx.cb.add_local(T_I64);
				let l_child = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_parent);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_child);

				ctx.cb
					.local_get(l_parent)
					.extract_tag_hi()
					.i32_const(TAG_HI_DOM)
					.op(OP_I32_EQ)
					.local_get(l_child)
					.extract_tag_hi()
					.i32_const(TAG_HI_DOM)
					.op(OP_I32_EQ)
					.op(OP_I32_AND)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_parent)
					.op(OP_I32_WRAP_I64)
					.local_get(l_child)
					.op(OP_I32_WRAP_I64)
					.call(IMP_VDOM_APPEND_CHILD)
					.op(OP_DROP);
				ctx.cb.end();
				ctx.cb.local_get(l_child);
				return Ok(());
			}

			// el.addEventListener(type, listener)
			if prop_name == "addEventListener" && args.len() >= 2 {
				let l_target = ctx.cb.add_local(T_I64);
				let l_type_str = ctx.cb.add_local(T_I32);
				let l_fn = ctx.cb.add_local(T_I64);

				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_target);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_to_str).local_set(l_type_str);
				if let Some(a1) = args[1].as_expression() {
					self.emit_expr(a1, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_fn);

				ctx.cb
					.local_get(l_target)
					.extract_tag_hi()
					.i32_const(TAG_HI_DOM)
					.op(OP_I32_EQ)
					.local_get(l_fn)
					.extract_tag_hi()
					.i32_const(TAG_HI_CLOSURE)
					.op(OP_I32_EQ)
					.op(OP_I32_AND)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_target)
					.op(OP_I32_WRAP_I64)
					.local_get(l_type_str)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_type_str)
					.i32_load(4)
					.local_get(l_fn)
					.op(OP_I32_WRAP_I64)
					.call(IMP_VDOM_ADD_LISTENER);
				ctx.cb
					.i32_const(HDR_LISTENER_COUNT)
					.i32_const(HDR_LISTENER_COUNT)
					.i32_load(0)
					.i32_const(1)
					.op(OP_I32_ADD)
					.i32_store(0);
				ctx.cb.end();

				ctx.cb.i64_const(VAL_UNDEF);
				return Ok(());
			}

			// el.setAttribute(name, value)
			if prop_name == "setAttribute" && args.len() >= 2 {
				let l_target = ctx.cb.add_local(T_I64);
				let l_name_str = ctx.cb.add_local(T_I32);
				let l_val_str = ctx.cb.add_local(T_I32);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_target);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_to_str).local_set(l_name_str);
				if let Some(a1) = args[1].as_expression() {
					self.emit_expr(a1, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_to_str).local_set(l_val_str);

				ctx.cb
					.local_get(l_target)
					.extract_tag_hi()
					.i32_const(TAG_HI_DOM)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_target)
					.op(OP_I32_WRAP_I64)
					.local_get(l_name_str)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_name_str)
					.i32_load(4)
					.local_get(l_val_str)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_val_str)
					.i32_load(4)
					.call(IMP_VDOM_SET_ATTR);
				ctx.cb.end();

				ctx.cb.i64_const(VAL_UNDEF);
				return Ok(());
			}

			// el.getAttribute(name)
			if prop_name == "getAttribute" && !args.is_empty() {
				let l_target = ctx.cb.add_local(T_I64);
				let l_name_str = ctx.cb.add_local(T_I32);
				let l_len = ctx.cb.add_local(T_I32);
				let l_str = ctx.cb.add_local(T_I32);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_target);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_to_str).local_set(l_name_str);

				ctx.cb
					.local_get(l_target)
					.extract_tag_hi()
					.i32_const(TAG_HI_DOM)
					.op(OP_I32_EQ)
					.if_(T_I64);
				ctx.block_depth += 1;
				ctx.cb
					.local_get(l_target)
					.op(OP_I32_WRAP_I64)
					.local_get(l_name_str)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_name_str)
					.i32_load(4)
					.i32_const(0)
					.i32_const(0)
					.call(IMP_VDOM_GET_ATTR)
					.local_tee(l_len);
				ctx.cb.i32_const(0).op(OP_I32_LT_S).if_(T_I64);
				ctx.block_depth += 1;
				ctx.cb.i64_const(VAL_NULL);
				ctx.cb.else_();
				ctx.cb
					.local_get(l_len)
					.i32_const(8)
					.op(OP_I32_ADD)
					.call(self.fn_alloc)
					.local_tee(l_str);
				ctx.cb.i32_const(HEAP_TAG_STR).i32_store(0);
				ctx.cb.local_get(l_str).local_get(l_len).i32_store(4);
				ctx.cb
					.local_get(l_target)
					.op(OP_I32_WRAP_I64)
					.local_get(l_name_str)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_name_str)
					.i32_load(4)
					.local_get(l_str)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_len)
					.call(IMP_VDOM_GET_ATTR)
					.op(OP_DROP);
				ctx.cb.local_get(l_str).box_tag_from_payload(TAG_HI_STR);
				ctx.block_depth -= 1;
				ctx.cb.end();
				ctx.cb.else_();
				ctx.cb.i64_const(VAL_NULL);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(());
			}

			// arr.push(...items)
			if prop_name == "push" {
				let l_arr = ctx.cb.add_local(T_I64);
				let l_res = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_arr);
				if args.is_empty() {
					ctx.cb
						.local_get(l_arr)
						.i32_const(self.str_length as i32)
						.call(self.fn_obj_get);
					return Ok(());
				}
				for arg in args {
					ctx.cb.local_get(l_arr);
					if let Some(e) = arg.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_arr_push).local_set(l_res);
				}
				ctx.cb.local_get(l_res);
				return Ok(());
			}
		}

		// Direct bridged global function call (identifier not in lexical scope)
		if let Expression::Identifier(id) = &call.callee
			&& self.resolve_var(ctx.plan_idx, id.name.as_str()).is_none()
		{
			return self.emit_global_call_by_name(id.name.as_str(), args, ctx);
		}

		// General closure call
		let l_callee = ctx.cb.add_local(T_I64);
		self.emit_expr(&call.callee, ctx)?;
		ctx.cb.local_set(l_callee);

		let argc = args.len().min(MAX_CLOSURE_ARGS);
		let mut arg_locals = Vec::with_capacity(argc);
		for arg in args.iter().take(argc) {
			let l_arg = ctx.cb.add_local(T_I64);
			if let Some(e) = arg.as_expression() {
				self.emit_expr(e, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_arg);
			arg_locals.push(l_arg);
		}
		for arg in args.iter().skip(argc) {
			if let Some(e) = arg.as_expression() {
				self.emit_expr(e, ctx)?;
				ctx.cb.op(OP_DROP);
			}
		}

		ctx.cb.local_get(l_callee).i32_const(argc as i32);
		for i in 0..MAX_CLOSURE_ARGS {
			if i < argc {
				ctx.cb.local_get(arg_locals[i]);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
		}
		ctx.cb.call(self.fn_call_closure);
		Ok(())
	}

	fn compile_program(&mut self, program: &'a Program<'a>) -> Result<CompileOutput, String> {
		// 1. Pre-intern well-known runtime strings
		self.str_empty = self.intern_string("");
		self.str_space = self.intern_string(" ");
		self.str_undefined = self.intern_string("undefined");
		self.str_null = self.intern_string("null");
		self.str_true = self.intern_string("true");
		self.str_false = self.intern_string("false");
		self.str_nan = self.intern_string("NaN");
		self.str_infinity = self.intern_string("Infinity");
		self.str_neg_infinity = self.intern_string("-Infinity");
		self.str_object = self.intern_string("[object Object]");
		self.str_array = self.intern_string("[object Array]");
		self.str_function = self.intern_string("[Function]");
		self.str_dom_node = self.intern_string("[DOMNode]");
		self.str_text_content = self.intern_string("textContent");
		self.str_inner_text = self.intern_string("innerText");
		self.str_length = self.intern_string("length");
		self.str_error = self.intern_string("Error");

		// 2. Register import types & closure signature type
		let t_vdom_get_by_id = self.add_type(&[T_I32, T_I32], &[T_I32]);
		let t_vdom_create_el = self.add_type(&[T_I32, T_I32], &[T_I32]);
		let t_vdom_append_child = self.add_type(&[T_I32, T_I32], &[T_I32]);
		let t_vdom_set_text = self.add_type(&[T_I32, T_I32, T_I32], &[]);
		let t_vdom_get_text = self.add_type(&[T_I32, T_I32, T_I32], &[T_I32]);
		let t_vdom_set_attr = self.add_type(&[T_I32, T_I32, T_I32, T_I32, T_I32], &[]);
		let t_vdom_get_attr = self.add_type(&[T_I32, T_I32, T_I32, T_I32, T_I32], &[T_I32]);
		let t_vdom_add_listener = self.add_type(&[T_I32, T_I32, T_I32, T_I32], &[]);
		let t_global_get = self.add_type(&[T_I32, T_I32], &[T_I64]);
		let t_global_set = self.add_type(&[T_I32, T_I32, T_I64], &[]);
		let t_global_call = self.add_type(&[T_I32, T_I32, T_I64, T_I64], &[T_I64]);
		let t_throw_error = self.add_type(&[T_I32, T_I32, T_I32, T_I32, T_I32], &[]);
		let t_log = self.add_type(&[T_I32, T_I32], &[]);

		self.fn_closure_sig_type_idx = self.add_type(
			&[T_I32, T_I32, T_I64, T_I64, T_I64, T_I64, T_I64, T_I64],
			&[T_I64],
		);

		// 3. Analyze AST: discover all functions, lexical variable slots, and debug locations
		let top_plan = self.plan_function(
			program.span,
			FnBodyRef::Stmts(&program.body),
			None,
			"<anonymous>".to_owned(),
			Vec::new(),
			true,
		);
		self.collect_stmts(&program.body, top_plan);

		// 4. Reserve runtime helper function indices
		let mut next_idx = IMPORT_COUNT;
		self.fn_alloc = next_idx;
		next_idx += 1;
		self.fn_new_env = next_idx;
		next_idx += 1;
		self.fn_new_closure = next_idx;
		next_idx += 1;
		self.fn_str_eq = next_idx;
		next_idx += 1;
		self.fn_str_concat = next_idx;
		next_idx += 1;
		self.fn_f64_to_str = next_idx;
		next_idx += 1;
		self.fn_to_str = next_idx;
		next_idx += 1;
		self.fn_to_f64 = next_idx;
		next_idx += 1;
		self.fn_is_truthy = next_idx;
		next_idx += 1;
		self.fn_add = next_idx;
		next_idx += 1;
		self.fn_strict_eq = next_idx;
		next_idx += 1;
		self.fn_new_obj = next_idx;
		next_idx += 1;
		self.fn_obj_get = next_idx;
		next_idx += 1;
		self.fn_obj_set = next_idx;
		next_idx += 1;
		self.fn_new_arr = next_idx;
		next_idx += 1;
		self.fn_arr_push = next_idx;
		next_idx += 1;
		self.fn_arr_get = next_idx;
		next_idx += 1;
		self.fn_arr_set = next_idx;
		next_idx += 1;
		self.fn_call_closure = next_idx;
		next_idx += 1;
		self.fn_push_frame = next_idx;
		next_idx += 1;
		self.fn_set_frame_loc = next_idx;
		next_idx += 1;
		self.fn_pop_frame = next_idx;

		// 5. Emit runtime helper functions
		self.emit_runtime_helpers();

		// 6. Emit compiled JS functions
		let plan_count = self.plans.len();
		let mut js_func_indices = Vec::with_capacity(plan_count);
		for plan_idx in 0..plan_count {
			let body = self.compile_function_plan(plan_idx)?;
			let idx = self.add_func(self.fn_closure_sig_type_idx, body);
			js_func_indices.push(idx);
		}

		// 7. Emit exported entrypoints
		let fn_main = self.emit_stomp_main(js_func_indices[0]);
		let fn_invoke = self.emit_stomp_invoke();
		let fn_invoke_val = self.emit_stomp_invoke_val();
		let fn_get_heap_top = self.emit_get_heap_top();
		let fn_set_heap_top = self.emit_set_heap_top();
		let fn_alloc_str = self.emit_alloc_str();

		// 8. Assemble WASM binary sections
		let mut wasm_bytes = Vec::with_capacity(8192);
		wasm_bytes.extend_from_slice(&WASM_MAGIC);

		// Section 1: Type
		let mut type_payload = Vec::new();
		push_uleb128(&mut type_payload, self.types.len() as u32);
		for sig in &self.types {
			type_payload.push(0x60);
			push_uleb128(&mut type_payload, sig.params.len() as u32);
			type_payload.extend_from_slice(&sig.params);
			push_uleb128(&mut type_payload, sig.results.len() as u32);
			type_payload.extend_from_slice(&sig.results);
		}
		encode_section(&mut wasm_bytes, SEC_TYPE, &type_payload);

		// Section 2: Import
		let imports: [(&str, &str, u32); 13] = [
			("env", "vdom_get_by_id", t_vdom_get_by_id),
			("env", "vdom_create_el", t_vdom_create_el),
			("env", "vdom_append_child", t_vdom_append_child),
			("env", "vdom_set_text", t_vdom_set_text),
			("env", "vdom_get_text", t_vdom_get_text),
			("env", "vdom_set_attr", t_vdom_set_attr),
			("env", "vdom_get_attr", t_vdom_get_attr),
			("env", "vdom_add_listener", t_vdom_add_listener),
			("env", "global_get", t_global_get),
			("env", "global_set", t_global_set),
			("env", "global_call", t_global_call),
			("env", "throw_error", t_throw_error),
			("env", "log", t_log),
		];
		let mut import_payload = Vec::new();
		push_uleb128(&mut import_payload, imports.len() as u32);
		for (mod_name, name, type_idx) in imports {
			push_str(&mut import_payload, mod_name);
			push_str(&mut import_payload, name);
			import_payload.push(0x00);
			push_uleb128(&mut import_payload, type_idx);
		}
		encode_section(&mut wasm_bytes, SEC_IMPORT, &import_payload);

		// Section 3: Function
		let mut func_payload = Vec::new();
		push_uleb128(&mut func_payload, self.func_type_indices.len() as u32);
		for &ti in &self.func_type_indices {
			push_uleb128(&mut func_payload, ti);
		}
		encode_section(&mut wasm_bytes, SEC_FUNCTION, &func_payload);

		// Section 4: Table
		let mut table_payload = Vec::new();
		push_uleb128(&mut table_payload, 1);
		table_payload.push(T_FUNCREF);
		table_payload.push(0x01);
		push_uleb128(&mut table_payload, js_func_indices.len() as u32);
		push_uleb128(&mut table_payload, js_func_indices.len() as u32);
		encode_section(&mut wasm_bytes, SEC_TABLE, &table_payload);

		// Section 5: Memory (min 1 page = 64 KiB for small scripts, or enough pages
		// to hold static data; grows on demand up to max 1024 pages = 64 MiB)
		let initial_heap_top = align8(self.static_cursor);
		let initial_pages = std::cmp::max(1, initial_heap_top.div_ceil(65536));
		let max_pages = std::cmp::max(1024, initial_pages);
		let mut mem_payload = Vec::new();
		push_uleb128(&mut mem_payload, 1);
		mem_payload.push(0x01);
		push_uleb128(&mut mem_payload, initial_pages);
		push_uleb128(&mut mem_payload, max_pages);
		encode_section(&mut wasm_bytes, SEC_MEMORY, &mem_payload);

		// Section 7: Export
		let exports_list: [(&str, u8, u32); 7] = [
			("memory", 0x02, 0),
			("__stomp_main", 0x00, fn_main),
			("__stomp_invoke", 0x00, fn_invoke),
			("__stomp_invoke_val", 0x00, fn_invoke_val),
			("__stomp_get_heap_top", 0x00, fn_get_heap_top),
			("__stomp_set_heap_top", 0x00, fn_set_heap_top),
			("__stomp_alloc_str", 0x00, fn_alloc_str),
		];
		let mut export_payload = Vec::new();
		push_uleb128(&mut export_payload, exports_list.len() as u32);
		for (name, kind, idx) in exports_list {
			push_str(&mut export_payload, name);
			export_payload.push(kind);
			push_uleb128(&mut export_payload, idx);
		}
		encode_section(&mut wasm_bytes, SEC_EXPORT, &export_payload);

		// Section 9: Element
		let mut elem_payload = Vec::new();
		push_uleb128(&mut elem_payload, 1);
		elem_payload.push(0x00);
		elem_payload.push(OP_I32_CONST);
		push_sleb128_i32(&mut elem_payload, 0);
		elem_payload.push(OP_END);
		push_uleb128(&mut elem_payload, js_func_indices.len() as u32);
		for &fidx in &js_func_indices {
			push_uleb128(&mut elem_payload, fidx);
		}
		encode_section(&mut wasm_bytes, SEC_ELEMENT, &elem_payload);

		// Section 10: Code
		let mut code_payload = Vec::new();
		push_uleb128(&mut code_payload, self.func_bodies.len() as u32);
		for body in &self.func_bodies {
			code_payload.extend_from_slice(body);
		}
		encode_section(&mut wasm_bytes, SEC_CODE, &code_payload);

		// Section 11: Data
		let mut header_bytes = Vec::with_capacity(20);
		header_bytes.extend_from_slice(&initial_heap_top.to_le_bytes());
		header_bytes.extend_from_slice(&0u32.to_le_bytes());
		header_bytes.extend_from_slice(&0u32.to_le_bytes());
		header_bytes.extend_from_slice(&0u32.to_le_bytes());
		header_bytes.extend_from_slice(&0u32.to_le_bytes());

		let mut data_payload = Vec::new();
		push_uleb128(&mut data_payload, 2);

		// Segment 0: header
		data_payload.push(0x00);
		data_payload.push(OP_I32_CONST);
		push_sleb128_i32(&mut data_payload, 0);
		data_payload.push(OP_END);
		push_uleb128(&mut data_payload, header_bytes.len() as u32);
		data_payload.extend_from_slice(&header_bytes);

		// Segment 1: pre-baked static strings
		data_payload.push(0x00);
		data_payload.push(OP_I32_CONST);
		push_sleb128_i32(&mut data_payload, STATIC_DATA_START as i32);
		data_payload.push(OP_END);
		push_uleb128(&mut data_payload, self.static_bytes.len() as u32);
		data_payload.extend_from_slice(&self.static_bytes);

		encode_section(&mut wasm_bytes, SEC_DATA, &data_payload);

		let functions = self
			.plans
			.iter()
			.map(|p| DebugFunctionInfo {
				fn_table_idx: p.table_idx,
				name: p.name.clone(),
				line: p.line,
				col: p.col,
				source: p.source_slice.clone(),
			})
			.collect();

		Ok(CompileOutput {
			wasm_binary: wasm_bytes,
			function_count: js_func_indices.len() as u32,
			static_string_count: self.static_strings.len() as u32,
			initial_heap_top,
			script_url: self.script_url.to_owned(),
			functions,
			locations: self.debug_locations.clone(),
		})
	}
}

pub fn compile_js_to_wasm(source: &str, script_url: &str) -> Result<CompileOutput, String> {
	let allocator = Allocator::default();
	let ret = Parser::new(&allocator, source, SourceType::script())
		.with_options(ParseOptions {
			preserve_parens: false,
			..ParseOptions::default()
		})
		.parse();

	if !ret.diagnostics.is_empty() {
		// Retry as ESM if script parse failed (e.g. module syntax)
		let ret_mjs = Parser::new(&allocator, source, SourceType::mjs())
			.with_options(ParseOptions {
				preserve_parens: false,
				..ParseOptions::default()
			})
			.parse();
		if !ret_mjs.diagnostics.is_empty() {
			return Err(ret.diagnostics[0].to_string());
		}
		let mut compiler = Compiler::new(source, script_url);
		return compiler.compile_program(&ret_mjs.program);
	}

	let mut compiler = Compiler::new(source, script_url);
	compiler.compile_program(&ret.program)
}
