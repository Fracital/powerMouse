//! OXC-powered JS-to-WASM AOT Compiler (`compile_js_to_wasm`).
//!
//! Parses JavaScript with `oxc::parser::Parser` and emits a valid MVP
//! WebAssembly binary (`\0asm\x01\0\0\0`) with 64-bit NaN-boxed tagged values,
//! bump-allocated linear-memory heap (`STR`/`ENV`/`CLOSURE`/`OBJ`/`ARR`),
//! shadow call-stack for V8-style JS stack traces, verbatim `fn.toString()`
//! source slices, and direct VDOM + global host imports.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicI32, Ordering};

use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::parser::{ParseOptions, Parser, ParserReturn};
use oxc::span::{GetSpan, SourceType, Span};

use crate::json::push_json_str;

#[inline]
fn push_u32(out: &mut String, mut n: u32) {
	let mut buf = [0u8; 10];
	let mut pos = 10usize;
	if n == 0 {
		pos -= 1;
		buf[pos] = b'0';
	} else {
		while n > 0 {
			pos -= 1;
			buf[pos] = b'0' + (n % 10) as u8;
			n /= 10;
		}
	}
	// SAFETY: buf[pos..10] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..10]) });
}

#[path = "compiler_w3.rs"]
pub(crate) mod compiler_w3;
#[path = "async_gen.rs"]
mod async_gen;
use crate::stdlib::{
	BUILTIN_SLOT_AGG_ERROR, BUILTIN_SLOT_DATE, BUILTIN_SLOT_ERROR, BUILTIN_SLOT_EVAL_ERROR,
	BUILTIN_SLOT_RANGE_ERROR, BUILTIN_SLOT_REFERENCE_ERROR, BUILTIN_SLOT_REGEXP,
	BUILTIN_SLOT_SYNTAX_ERROR, BUILTIN_SLOT_TYPE_ERROR, BUILTIN_SLOT_URI_ERROR, HEAP_TAG_SYMBOL,
	RE_FLAG_G, RE_FLAG_I, RE_FLAG_M, RE_FLAG_S, RE_FLAG_Y, STDLIB_WRAP_COUNT,
	STDLIB_WRAP_ITER_NEXT, STDLIB_WRAP_ITER_SELF,
	STDLIB_WRAP_PROMISE_PROTO_CATCH, STDLIB_WRAP_PROMISE_PROTO_FINALLY,
	STDLIB_WRAP_PROMISE_PROTO_THEN, StdlibIds, parse_regexp_flags,
};

// ---------------------------------------------------------------------------
// Tagged Value Constants (NaN-boxed i64)
// ---------------------------------------------------------------------------

pub(crate) const TAG_HI_UNDEF: i32 = 0xfff8_0001_u32 as i32;
pub(crate) const TAG_HI_NULL: i32 = 0xfff8_0002_u32 as i32;
pub(crate) const TAG_HI_BOOL: i32 = 0xfff8_0003_u32 as i32;
pub(crate) const TAG_HI_STR: i32 = 0xfff8_0004_u32 as i32;
pub(crate) const TAG_HI_OBJ: i32 = 0xfff8_0005_u32 as i32;
pub(crate) const TAG_HI_ARR: i32 = 0xfff8_0006_u32 as i32;
pub(crate) const TAG_HI_CLOSURE: i32 = 0xfff8_0007_u32 as i32;
pub(crate) const TAG_HI_DOM: i32 = 0xfff8_0008_u32 as i32;
pub(crate) const TAG_HI_BIGINT: i32 = 0xfff8_0009_u32 as i32;
pub(crate) const TAG_HI_ARRAYBUF: i32 = 0xfff8_000a_u32 as i32;
pub(crate) const TAG_HI_TA: i32 = 0xfff8_000b_u32 as i32;

pub(crate) const VAL_UNDEF: u64 = 0xfff8_0001_0000_0000;
pub(crate) const VAL_HOLE: u64 = 0xfff8_0001_0000_0001;
pub(crate) const VAL_NULL: u64 = 0xfff8_0002_0000_0000;
#[allow(dead_code)]
const VAL_FALSE: u64 = 0xfff8_0003_0000_0000;
#[allow(dead_code)]
const VAL_TRUE: u64 = 0xfff8_0003_0000_0001;
const VAL_DOM_DOC: u64 = 0xfff8_0008_0000_0000;

// Heap object header tags (stored as i32 at offset 0 of every heap object)
pub(crate) const HEAP_TAG_STR: i32 = 1;
const HEAP_TAG_ENV: i32 = 2;
const HEAP_TAG_CLOSURE: i32 = 3;
pub(crate) const HEAP_TAG_BOUND_CLOSURE: i32 = 20;
pub(crate) const HEAP_TAG_OBJ: i32 = 4;
pub(crate) const HEAP_TAG_ARR: i32 = 5;
const HEAP_TAG_BIGINT: i32 = 6;
const HEAP_TAG_ARRAYBUF: i32 = 7;
const HEAP_TAG_TA: i32 = 8;
// Sub-tags sharing TAG_HI_OBJ / TAG_HI_ARR so host decoders stay compatible
// without changing TAG_HI_* or runtime.rs layout fingerprints.
pub(crate) const HEAP_TAG_MAP: i32 = 9;
pub(crate) const HEAP_TAG_MATCH_ARR: i32 = 10;
pub(crate) const HEAP_TAG_ITER: i32 = 11;
pub(crate) const HEAP_TAG_REGEXP: i32 = 12;
pub(crate) const HEAP_TAG_PROMISE: i32 = 13;
pub(crate) const HEAP_TAG_SET: i32 = 14;
pub(crate) const HEAP_TAG_DATE: i32 = 15;
pub(crate) const HEAP_TAG_PROXY: i32 = 16;
pub(crate) const HEAP_TAG_ACCESSOR: i32 = 17;

pub const COMPILER_HEAP_TAG_ARR: u32 = HEAP_TAG_ARR as u32;
pub const COMPILER_HEAP_TAG_ARRAYBUF: u32 = HEAP_TAG_ARRAYBUF as u32;
pub const COMPILER_HEAP_TAG_TA: u32 = HEAP_TAG_TA as u32;
pub const COMPILER_TAG_HI_ARR: u32 = TAG_HI_ARR as u32;
pub const COMPILER_TAG_HI_ARRAYBUF: u32 = TAG_HI_ARRAYBUF as u32;
pub const COMPILER_TAG_HI_TA: u32 = TAG_HI_TA as u32;

// Generic TypedArray / DataView view kinds (stored at offset 4 of HEAP_TAG_TA)
const TA_KIND_U8: i32 = 0;
const TA_KIND_I8: i32 = 1;
const TA_KIND_U16: i32 = 2;
const TA_KIND_I16: i32 = 3;
const TA_KIND_U32: i32 = 4;
const TA_KIND_I32: i32 = 5;
const TA_KIND_F32: i32 = 6;
const TA_KIND_F64: i32 = 7;
const TA_KIND_U8C: i32 = 8;
const TA_KIND_DATAVIEW: i32 = 9;

// Linear memory header offsets (0..1023)
const HDR_HEAP_PTR: i32 = 0;
const HDR_GLOBAL_ENV: i32 = 4;
const HDR_LISTENER_COUNT: i32 = 8;
const HDR_STACK_DEPTH: i32 = 16;
pub(crate) const HDR_THIS_VAL: i32 = 24;
const HDR_ARENA_PTR: i32 = 32;
const HDR_ARENA_END: i32 = 36;
const HDR_FREE_HEAD_16: i32 = 40;
const HDR_FREE_HEAD_32: i32 = 44;
const HDR_FREE_HEAD_64: i32 = 48;
const HDR_FREE_HEAD_LARGE: i32 = 52;
const HDR_GLOBAL_OBJ: i32 = 56;
pub(crate) const HDR_CTOR_OBJECT: i32 = 60;
pub(crate) const HDR_CTOR_ARRAY: i32 = 64;
pub(crate) const HDR_CTOR_NUMBER: i32 = 68;
pub(crate) const HDR_CTOR_MAP: i32 = 72;
pub(crate) const HDR_OBJ_JSON: i32 = 76;
pub(crate) const HDR_CTOR_PROMISE: i32 = 80;
pub(crate) const HDR_PROMISE_JOB_HEAD: i32 = 84;
pub(crate) const HDR_PROMISE_JOB_TAIL: i32 = 88;
pub(crate) const HDR_PROMISE_UNHANDLED_HEAD: i32 = 92;
pub(crate) const HDR_EXC_ACTIVE: i32 = 96;
pub(crate) const HDR_EXC_VAL: i32 = 104;
pub(crate) const HDR_EXC_LOC: i32 = 112;
pub(crate) const HDR_EXC_DEPTH: i32 = 116;
#[allow(dead_code)]
pub(crate) const HDR_CTOR_SET: i32 = 120;
#[allow(dead_code)]
pub(crate) const HDR_BUILTINS_TABLE: i32 = 124;
const HDR_OBJ_MATH: i32 = 896;
pub(crate) const HDR_OVERFLOW_ARGS: i32 = 900;
pub(crate) const HDR_NEW_FLAG: i32 = 980;
const HDR_FREE_HEAD_HUGE: i32 = 984;
/// First walkable heap block (initial heap top, written once by the header segment).
#[allow(dead_code)]
pub(crate) const HDR_HEAP_BASE: i32 = 1008;
// Sole-owned growable string pointer slots (bit 0 = in-flight LHS of `+=`).
const HDR_STR_OWN_0: i32 = 1012;
const HDR_STR_OWN_1: i32 = 1016;
const HDR_STR_OWN_2: i32 = 1020;
// Block size-word flag bits: bit0 INUSE, bit1 GC mark, bit2 GC pinned (sizes are 8-aligned).
pub(crate) const HDR_NEW_TARGET: i32 = 992;
// 1000..1003: HDR_REGEXP_LAST_MATCH (used by stdlib.rs for legacy RegExp.$1..$9)
// 1004..1007: HDR_RE_TEST_CAPS (scratch captures buffer reused by stdlib.rs fn_re_test)

// Builtin prototype slots inside HDR_BUILTINS_TABLE (slots 0..=17 are used by stdlib.rs).
const PROTO_SLOT_OBJECT: i32 = 18;
const PROTO_SLOT_ARRAY: i32 = 19;
const PROTO_SLOT_STRING: i32 = 20;
const PROTO_SLOT_NUMBER: i32 = 21;
const PROTO_SLOT_BOOLEAN: i32 = 22;
const PROTO_SLOT_FUNCTION: i32 = 23;
const PROTO_SLOT_MAP: i32 = 24;
const PROTO_SLOT_SET: i32 = 25;
const PROTO_SLOT_REGEXP: i32 = 26;
const PROTO_SLOT_DATE: i32 = 27;
const PROTO_SLOT_PROMISE: i32 = 28;
const PROTO_SLOT_ARRAYBUF: i32 = 29;
const PROTO_SLOT_TA_BASE: i32 = 30; // 30..=39 for TA_KIND_U8..=TA_KIND_DATAVIEW
// Extra builtin constructor slots inside HDR_BUILTINS_TABLE.
const CTOR_SLOT_STRING: i32 = 40;
const CTOR_SLOT_BOOLEAN: i32 = 41;
const CTOR_SLOT_FUNCTION: i32 = 42;
const CTOR_SLOT_ARRAYBUF: i32 = 43;
const CTOR_SLOT_TA_BASE: i32 = 44; // 44..=53
pub(crate) const PROTO_SLOT_SYMBOL: i32 = 58;
pub(crate) const PROTO_SLOT_ASYNC_FUNCTION: i32 = 60;
pub(crate) const CTOR_SLOT_ASYNC_FUNCTION: i32 = 61;
const ALLOC_MAGIC: i32 = 0x5a4c_3100_u32 as i32;
const ARENA_SLAB_BYTES: i32 = 32768;
const SHADOW_STACK_BASE: i32 = 128;
const SHADOW_STACK_MAX: i32 = 48;
// Each JS closure call consumes up to 2 WASM frames (fn_call_closure -> callee),
// so keep MAX_JS_CALL_DEPTH safely below MAX_JIT_CALL_DEPTH / 2 (2048 / 2 = 1024)
// to ensure stack overflows throw a catchable JS RangeError before hitting TRAP_STACK_OVERFLOW.
const MAX_JS_CALL_DEPTH: i32 = 960;
const MSG_STACK_OVERFLOW: &str = "Maximum call stack size exceeded";
const SCRATCH_BUF_OFFSET: i32 = 512;
pub(crate) const STR_BUILDER_CAP_OUT: i32 = 636;
pub(crate) const STR_CONCAT_SCRATCH_OFFSET: i32 = 640;
const STR_CONCAT_MAX_PARTS: usize = 64;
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

pub(crate) const T_I32: u8 = 0x7f;
pub(crate) const T_I64: u8 = 0x7e;
pub(crate) const T_F64: u8 = 0x7c;
const T_FUNCREF: u8 = 0x70;
pub(crate) const T_VOID: u8 = 0x40;

const OP_UNREACHABLE: u8 = 0x00;
const OP_BLOCK: u8 = 0x02;
const OP_LOOP: u8 = 0x03;
const OP_IF: u8 = 0x04;
const OP_ELSE: u8 = 0x05;
const OP_END: u8 = 0x0b;
const OP_BR: u8 = 0x0c;
const OP_BR_IF: u8 = 0x0d;
pub(crate) const OP_RETURN: u8 = 0x0f;
const OP_CALL: u8 = 0x10;
const OP_CALL_INDIRECT: u8 = 0x11;
pub(crate) const OP_DROP: u8 = 0x1a;
pub(crate) const OP_SELECT: u8 = 0x1b;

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

pub(crate) const OP_I32_EQZ: u8 = 0x45;
pub(crate) const OP_I32_EQ: u8 = 0x46;
pub(crate) const OP_I32_NE: u8 = 0x47;
pub(crate) const OP_I32_LT_S: u8 = 0x48;
pub(crate) const OP_I32_LT_U: u8 = 0x49;
pub(crate) const OP_I32_GT_S: u8 = 0x4a;
pub(crate) const OP_I32_GT_U: u8 = 0x4b;
pub(crate) const OP_I32_LE_S: u8 = 0x4c;
pub(crate) const OP_I32_LE_U: u8 = 0x4d;
pub(crate) const OP_I32_GE_S: u8 = 0x4e;
pub(crate) const OP_I32_GE_U: u8 = 0x4f;

const OP_I64_EQZ: u8 = 0x50;
pub(crate) const OP_I64_EQ: u8 = 0x51;

pub(crate) const OP_F64_EQ: u8 = 0x61;
pub(crate) const OP_F64_NE: u8 = 0x62;
const OP_F64_LT: u8 = 0x63;
const OP_F64_GT: u8 = 0x64;
const OP_F64_LE: u8 = 0x65;
const OP_F64_GE: u8 = 0x66;

pub(crate) const OP_I32_CLZ: u8 = 0x67;
pub(crate) const OP_I32_ADD: u8 = 0x6a;
pub(crate) const OP_I32_SUB: u8 = 0x6b;
pub(crate) const OP_I32_MUL: u8 = 0x6c;
const OP_I32_REM_S: u8 = 0x6f;
pub(crate) const OP_I32_AND: u8 = 0x71;
pub(crate) const OP_I32_OR: u8 = 0x72;
pub(crate) const OP_I32_XOR: u8 = 0x73;
pub(crate) const OP_I32_SHL: u8 = 0x74;
const OP_I32_SHR_S: u8 = 0x75;
pub(crate) const OP_I32_SHR_U: u8 = 0x76;

const OP_I64_ADD: u8 = 0x7c;
const OP_I64_SUB: u8 = 0x7d;
const OP_I64_MUL: u8 = 0x7e;
const OP_I64_DIV_S: u8 = 0x7f;
const OP_I64_DIV_U: u8 = 0x80;
const OP_I64_REM_S: u8 = 0x81;
const OP_I64_REM_U: u8 = 0x82;
const OP_I64_AND: u8 = 0x83;
const OP_I64_OR: u8 = 0x84;
const OP_I64_XOR: u8 = 0x85;
const OP_I64_SHL: u8 = 0x86;
const OP_I64_SHR_S: u8 = 0x87;
pub(crate) const OP_I64_SHR_U: u8 = 0x88;

const OP_F64_ABS: u8 = 0x99;
const OP_F64_NEG: u8 = 0x9a;
const OP_F64_CEIL: u8 = 0x9b;
const OP_F64_FLOOR: u8 = 0x9c;
pub(crate) const OP_F64_TRUNC: u8 = 0x9d;
const OP_F64_SQRT: u8 = 0x9f;
const OP_F64_ADD: u8 = 0xa0;
pub(crate) const OP_F64_SUB: u8 = 0xa1;
const OP_F64_MUL: u8 = 0xa2;
const OP_F64_DIV: u8 = 0xa3;
const OP_F64_MIN: u8 = 0xa4;
const OP_F64_MAX: u8 = 0xa5;
#[allow(dead_code)]
const OP_F64_COPYSIGN: u8 = 0xa6;

pub(crate) const OP_I32_WRAP_I64: u8 = 0xa7;
const OP_I32_TRUNC_F64_S: u8 = 0xaa;
const OP_I64_EXTEND_I32_S: u8 = 0xac;
pub(crate) const OP_I64_EXTEND_I32_U: u8 = 0xad;
const OP_I64_TRUNC_F64_S: u8 = 0xb0;
const OP_F32_DEMOTE_F64: u8 = 0xb6;
const OP_F64_CONVERT_I32_S: u8 = 0xb7;
pub(crate) const OP_F64_CONVERT_I32_U: u8 = 0xb8;
const OP_F64_CONVERT_I64_S: u8 = 0xb9;
const OP_F64_PROMOTE_F32: u8 = 0xbb;
const OP_I32_REINTERPRET_F32: u8 = 0xbc;
pub(crate) const OP_I64_REINTERPRET_F64: u8 = 0xbd;
const OP_F32_REINTERPRET_I32: u8 = 0xbe;
pub(crate) const OP_F64_REINTERPRET_I64: u8 = 0xbf;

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
pub(crate) const IMP_EXT_AB_READ: u32 = 13;
pub(crate) const IMP_EXT_AB_WRITE: u32 = 14;
pub(crate) const IMP_EXT_AB_COPY_TO_JS: u32 = 15;
const IMPORT_COUNT: u32 = 16;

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
		fn push_u32(out: &mut String, mut v: u32) {
			if v < 10 {
				out.push((b'0' + v as u8) as char);
				return;
			}
			let mut buf = [0u8; 10];
			let mut i = 10;
			while v > 0 {
				i -= 1;
				buf[i] = b'0' + (v % 10) as u8;
				v /= 10;
			}
			out.push_str(std::str::from_utf8(&buf[i..]).unwrap());
		}
		out.push_str("{\"functionCount\":");
		push_u32(&mut out, self.function_count);
		out.push_str(",\"staticStringCount\":");
		push_u32(&mut out, self.static_string_count);
		out.push_str(",\"initialHeapTop\":");
		push_u32(&mut out, self.initial_heap_top);
		out.push_str(",\"debugInfo\":{\"scriptUrl\":");
		push_json_str(&mut out, &self.script_url);
		out.push_str(",\"functions\":[");
		for (i, f) in self.functions.iter().enumerate() {
			if i > 0 {
				out.push(',');
			}
			out.push_str("{\"fnTableIdx\":");
			push_u32(&mut out, f.fn_table_idx);
			out.push_str(",\"name\":");
			push_json_str(&mut out, &f.name);
			out.push_str(",\"line\":");
			push_u32(&mut out, f.line);
			out.push_str(",\"col\":");
			push_u32(&mut out, f.col);
			out.push_str(",\"source\":");
			push_json_str(&mut out, &f.source);
			out.push('}');
		}
		out.push_str("],\"locations\":[");
		for (i, l) in self.locations.iter().enumerate() {
			if i > 0 {
				out.push(',');
			}
			out.push_str("{\"fnTableIdx\":");
			push_u32(&mut out, l.fn_table_idx);
			out.push_str(",\"line\":");
			push_u32(&mut out, l.line);
			out.push_str(",\"col\":");
			push_u32(&mut out, l.col);
			out.push('}');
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

pub(crate) struct CodeBuilder {
	code: Vec<u8>,
	local_types: Vec<u8>,
	param_count: u32,
}

impl CodeBuilder {
	pub(crate) fn new(param_count: u32) -> Self {
		Self {
			code: Vec::with_capacity(256),
			local_types: Vec::new(),
			param_count,
		}
	}

	pub(crate) fn add_local(&mut self, ty: u8) -> u32 {
		let idx = self.param_count + self.local_types.len() as u32;
		self.local_types.push(ty);
		idx
	}

	pub(crate) fn op(&mut self, opcode: u8) -> &mut Self {
		self.code.push(opcode);
		self
	}

	pub(crate) fn i32_const(&mut self, n: i32) -> &mut Self {
		self.code.push(OP_I32_CONST);
		push_sleb128_i32(&mut self.code, n);
		self
	}

	pub(crate) fn i64_const(&mut self, n: u64) -> &mut Self {
		self.code.push(OP_I64_CONST);
		push_sleb128_i64(&mut self.code, n as i64);
		self
	}

	pub(crate) fn f64_const(&mut self, n: f64) -> &mut Self {
		self.code.push(OP_F64_CONST);
		push_f64(&mut self.code, n);
		self
	}

	pub(crate) fn local_get(&mut self, idx: u32) -> &mut Self {
		self.code.push(OP_LOCAL_GET);
		push_uleb128(&mut self.code, idx);
		self
	}

	pub(crate) fn local_set(&mut self, idx: u32) -> &mut Self {
		self.code.push(OP_LOCAL_SET);
		push_uleb128(&mut self.code, idx);
		self
	}

	pub(crate) fn local_tee(&mut self, idx: u32) -> &mut Self {
		self.code.push(OP_LOCAL_TEE);
		push_uleb128(&mut self.code, idx);
		self
	}

	pub(crate) fn i32_load(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I32_LOAD);
		push_uleb128(&mut self.code, 2);
		push_uleb128(&mut self.code, offset);
		self
	}

	pub(crate) fn i32_load8_u(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I32_LOAD8_U);
		self.code.push(0);
		push_uleb128(&mut self.code, offset);
		self
	}

	pub(crate) fn i64_load(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I64_LOAD);
		push_uleb128(&mut self.code, 3);
		push_uleb128(&mut self.code, offset);
		self
	}

	pub(crate) fn i32_store(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I32_STORE);
		push_uleb128(&mut self.code, 2);
		push_uleb128(&mut self.code, offset);
		self
	}

	pub(crate) fn i32_store8(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I32_STORE8);
		self.code.push(0);
		push_uleb128(&mut self.code, offset);
		self
	}

	pub(crate) fn i64_store(&mut self, offset: u32) -> &mut Self {
		self.code.push(OP_I64_STORE);
		push_uleb128(&mut self.code, 3);
		push_uleb128(&mut self.code, offset);
		self
	}

	pub(crate) fn call(&mut self, func_idx: u32) -> &mut Self {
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

	pub(crate) fn block(&mut self, block_type: u8) -> &mut Self {
		self.code.push(OP_BLOCK);
		self.code.push(block_type);
		self
	}

	pub(crate) fn loop_(&mut self, block_type: u8) -> &mut Self {
		self.code.push(OP_LOOP);
		self.code.push(block_type);
		self
	}

	pub(crate) fn if_(&mut self, block_type: u8) -> &mut Self {
		self.code.push(OP_IF);
		self.code.push(block_type);
		self
	}

	pub(crate) fn else_(&mut self) -> &mut Self {
		self.code.push(OP_ELSE);
		self
	}

	pub(crate) fn end(&mut self) -> &mut Self {
		self.code.push(OP_END);
		self
	}

	pub(crate) fn br(&mut self, depth: u32) -> &mut Self {
		self.code.push(OP_BR);
		push_uleb128(&mut self.code, depth);
		self
	}

	pub(crate) fn br_if(&mut self, depth: u32) -> &mut Self {
		self.code.push(OP_BR_IF);
		push_uleb128(&mut self.code, depth);
		self
	}

	pub(crate) fn box_tag_from_payload(&mut self, tag_hi: i32) -> &mut Self {
		self.op(OP_I64_EXTEND_I32_U);
		self.i64_const(((tag_hi as u32) as u64) << 32);
		self.op(OP_I64_OR)
	}

	pub(crate) fn extract_tag_hi(&mut self) -> &mut Self {
		self.i64_const(32);
		self.op(OP_I64_SHR_U);
		self.op(OP_I32_WRAP_I64)
	}

	pub(crate) fn encode_body(&self) -> Vec<u8> {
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PromotedSlotKind {
	I32,
	F64,
	StringBuilder,
}

struct LexScope {
	parent_lex: Option<usize>,
	slots: HashMap<String, u32>,
	head_slots: Vec<u32>,
}

struct PrivateScope {
	parent: Option<usize>,
	names: HashSet<String>,
}

struct FunctionPlan {
	table_idx: u32,
	name: String,
	line: u32,
	col: u32,
	entry_loc_idx: u32,
	source_slice: String,
	parent: Option<usize>,
	parent_lex: Option<usize>,
	private_scope: Option<usize>,
	params: Vec<String>,
	js_length: u32,
	is_top_level: bool,
	slots: HashMap<String, u32>,
	hoisted_fns: Vec<(String, u32)>,
	captured_by_child: HashSet<String>,
	promoted_slots: HashMap<String, PromotedSlotKind>,
	has_child_fns: bool,
	is_async: bool,
	is_generator: bool,
	is_default_derived_ctor: bool,
	is_arrow: bool,
	is_strict: bool,
	has_complex_params: bool,
	rest_param: Option<String>,
	uses_arguments: bool,
	super_slot: Option<String>,
	is_static_method: bool,
	self_name: Option<String>,
	with_slots: Vec<(usize, String)>,
	parent_coro_renames: Vec<(String, String)>,
}

struct LoopContext {
	break_depth: u32,
	continue_depth: Option<u32>,
	labels: Vec<String>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct FuncTypeSig {
	params: Vec<u8>,
	results: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExprRepr {
	BoxedI64,
	UnboxedF64,
	UnboxedI32,
	BoolI32,
}

struct TryFrame {
	unwind_depth: u32,
	finally_dispatch_depth: Option<u32>,
	l_pending_action: Option<u32>,
	l_pending_ret: Option<u32>,
	loop_len_at_entry: usize,
}

#[derive(Clone, Copy)]
pub(super) struct CoroSyncExit {
	pub(super) is_async: bool,
	pub(super) is_generator: bool,
	pub(super) l_frame: u32,
	pub(super) l_ret_val: u32,
	pub(super) catch_target: Option<u32>,
	pub(super) finally_target: Option<u32>,
	pub(super) dispatch_depth: u32,
	pub(super) exit_depth: u32,
}

struct EmitCtx {
	cb: CodeBuilder,
	plan_idx: usize,
	l_env: u32,
	l_this: u32,
	l_arena_mark: Option<u32>,
	cur_lex_scope: Option<usize>,
	cur_priv_scope: Option<usize>,
	with_slots: Vec<(usize, String)>,
	l_tmp_i32: u32,
	l_tmp_i64_a: u32,
	l_tmp_i64_b: u32,
	l_tmp_f64: u32,
	promoted_locals: HashMap<String, (PromotedSlotKind, u32)>,
	str_builder_caps: HashMap<String, u32>,
	inline_params: HashMap<String, (ExprRepr, u32)>,
	block_depth: u32,
	loops: Vec<LoopContext>,
	pending_labels: Vec<String>,
	try_stack: Vec<TryFrame>,
	opt_short_target: Option<u32>,
	l_coro_frame: Option<u32>,
	coro_exit: Option<CoroSyncExit>,
	temp_overrides: HashMap<(u32, u32), u32>,
	coro_renames: Vec<(String, String)>,
}

// ---------------------------------------------------------------------------
// WASM Module Compiler
// ---------------------------------------------------------------------------

pub(crate) struct Compiler<'s, 'a> {
	source: &'s str,
	script_url: &'s str,
	line_index: LineIndex,

	types: Vec<FuncTypeSig>,
	type_map: HashMap<FuncTypeSig, u32>,

	static_strings: HashMap<Vec<u8>, u32>,
	static_bytes: Vec<u8>,
	static_data_base: u32,
	static_cursor: u32,
	table_base: u32,
	pub(crate) stdlib_table_base: u32,
	async_gen_table_base: u32,
	pub(crate) compiler_table_base: u32,

	debug_locations: Vec<DebugLocation>,

	// Runtime helper function indices
	pub(crate) fn_alloc: u32,
	pub(crate) fn_free: u32,
	fn_realloc: u32,
	fn_stack_mark: u32,
	fn_stack_alloc: u32,
	fn_stack_reset: u32,
	fn_new_env: u32,
	fn_new_env_arena: u32,
	pub(crate) fn_new_closure: u32,
	pub(crate) fn_str_eq: u32,
	pub(crate) fn_str_concat: u32,
	fn_str_concat_n: u32,
	pub(crate) fn_str_builder_append: u32,
	fn_str_disown: u32,
	fn_str_own_take: u32,
	fn_str_concat_owned: u32,
	pub(crate) fn_f64_to_str: u32,
	pub(crate) fn_to_str: u32,
	pub(crate) fn_to_f64: u32,
	pub(crate) fn_f64_to_i32: u32,
	pub(crate) fn_is_truthy: u32,
	fn_add: u32,
	fn_add_owned: u32,
	fn_strict_eq: u32,
	pub(crate) fn_new_obj: u32,
	pub(crate) fn_obj_get: u32,
	pub(crate) fn_obj_set: u32,
	pub(crate) fn_new_arr: u32,
	pub(crate) fn_arr_push: u32,
	pub(crate) fn_arr_get: u32,
	fn_arr_set: u32,
	pub(crate) fn_call_closure: u32,
	fn_new_bigint: u32,
	fn_bigint_binop: u32,
	fn_typeof: u32,
	fn_new_ab: u32,
	fn_arr_to_ab: u32,
	fn_new_ta: u32,
	fn_ta_subarray: u32,
	fn_ta_slice: u32,
	fn_ta_set: u32,
	fn_dv_get: u32,
	fn_dv_set: u32,
	fn_str_cmp: u32,
	fn_global_obj: u32,
	fn_str_from_char_code: u32,
	fn_push_frame: u32,
	fn_set_frame_loc: u32,
	fn_pop_frame: u32,
	fn_loose_eq: u32,
	fn_obj_delete: u32,
	fn_obj_has_own: u32,
	fn_obj_in: u32,
	fn_ensure_builtins_table: u32,
	pub(crate) fn_ensure_builtin_proto: u32,
	fn_proto_slot_for_val: u32,
	fn_get_extra_ctor: u32,
	fn_get_obj_math: u32,
	fn_obj_values: u32,
	fn_obj_define_prop: u32,
	fn_obj_define_props: u32,
	pub(crate) fn_obj_get_own_prop_desc: u32,
	fn_obj_get_own_prop_descs: u32,
	fn_obj_create: u32,
	fn_obj_get_proto: u32,
	fn_obj_set_proto: u32,
	fn_obj_from_entries: u32,
	fn_promise_get_state: u32,
	fn_promise_get_value: u32,
	fn_obj_set_accessor: u32,
	fn_arr_from_compat: u32,
	fn_obj_define_data: u32,
	fn_super_get: u32,
	fn_super_set: u32,
	fn_str_char_code_at_fast: u32,
	fn_str_at_fast: u32,
	pub(crate) fn_str_u16_len: u32,
	pub(crate) fn_str_u16_to_byte: u32,
	pub(crate) fn_str_byte_to_u16: u32,
	fn_str_slice_u16: u32,
	pub(crate) fn_str_index_of_u16: u32,
	fn_str_last_index_of_u16: u32,
	pub(crate) fn_str_hash: u32,
	pub(crate) fn_obj_rehash: u32,
	pub(crate) fn_obj_find_slot: u32,
	pub(crate) stdlib: StdlibIds,
	pub(crate) async_gen: async_gen::AsyncGenIds,

	pub(crate) fn_closure_sig_type_idx: u32,

	// Well-known static string pointers
	pub(crate) str_empty: u32,
	str_space: u32,
	str_undefined: u32,
	pub(crate) str_null: u32,
	pub(crate) str_true: u32,
	pub(crate) str_false: u32,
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
	pub(crate) str_prototype: u32,
	str_proto: u32,
	str_super: u32,
	str_type_boolean: u32,
	str_type_number: u32,
	str_type_string: u32,
	str_type_object: u32,
	str_type_function: u32,
	str_type_bigint: u32,
	str_type_symbol: u32,
	str_buffer: u32,
	str_byte_offset: u32,
	str_byte_length: u32,
	str_bytes_per_element: u32,
	str_has_instance: u32,
	str_slice: u32,
	str_subarray: u32,

	plans: Vec<FunctionPlan>,
	lex_scopes: Vec<LexScope>,
	private_scopes: Vec<PrivateScope>,
	class_span_to_priv_scope: HashMap<(u32, u32), usize>,
	cur_collect_priv_scope: Option<usize>,
	loop_span_to_lex: HashMap<(u32, u32), usize>,
	for_body_span_to_lex: HashMap<(u32, u32), usize>,
	pub(super) coro_loop_renames: HashMap<(u32, u32), Vec<(String, String)>>,
	pub(super) coro_rename_owner: HashMap<(u32, u32), usize>,
	cur_coro_renames: Vec<(usize, String, String)>,
	next_coro_rename_id: u32,
	cur_collect_lex: Option<usize>,
	cur_collect_with: Vec<(usize, String)>,
	fn_bodies_ast: Vec<FnBodyRef<'a>>,
	fn_params_ast: Vec<Option<&'a FormalParameters<'a>>>,
	fn_span_to_plan: HashMap<(u32, u32), usize>,
	inlineable_fns: HashMap<usize, HashMap<String, usize>>,
	global_aliases: HashSet<(usize, String)>,
	ctor_inst_fields: HashMap<usize, Vec<&'a PropertyDefinition<'a>>>,
	ctor_has_super: HashSet<usize>,

	func_type_indices: Vec<u32>,
	func_bodies: Vec<Vec<u8>>,
	cancel_flag: Option<*const AtomicI32>,
}

impl<'s, 'a> Compiler<'s, 'a> {
	fn new(source: &'s str, script_url: &'s str, static_data_base: u32, table_base: u32) -> Self {
		let static_base = static_data_base.max(STATIC_DATA_START);
		Self {
			source,
			script_url,
			line_index: LineIndex::new(source),
			types: Vec::new(),
			type_map: HashMap::new(),
			static_strings: HashMap::new(),
			static_bytes: Vec::with_capacity(512),
			static_data_base: static_base,
			static_cursor: static_base,
			table_base,
			stdlib_table_base: table_base,
			async_gen_table_base: table_base,
			compiler_table_base: table_base,
			debug_locations: Vec::new(),
			fn_alloc: 0,
			fn_free: 0,
			fn_realloc: 0,
			fn_stack_mark: 0,
			fn_stack_alloc: 0,
			fn_stack_reset: 0,
			fn_new_env: 0,
			fn_new_env_arena: 0,
			fn_new_closure: 0,
			fn_str_eq: 0,
			fn_str_concat: 0,
			fn_str_concat_n: 0,
			fn_str_builder_append: 0,
			fn_str_disown: 0,
			fn_str_own_take: 0,
			fn_str_concat_owned: 0,
			fn_f64_to_str: 0,
			fn_to_str: 0,
			fn_to_f64: 0,
			fn_f64_to_i32: 0,
			fn_is_truthy: 0,
			fn_add: 0,
			fn_add_owned: 0,
			fn_strict_eq: 0,
			fn_new_obj: 0,
			fn_obj_get: 0,
			fn_obj_set: 0,
			fn_new_arr: 0,
			fn_arr_push: 0,
			fn_arr_get: 0,
			fn_arr_set: 0,
			fn_call_closure: 0,
			fn_new_bigint: 0,
			fn_bigint_binop: 0,
			fn_typeof: 0,
			fn_new_ab: 0,
			fn_arr_to_ab: 0,
			fn_new_ta: 0,
			fn_ta_subarray: 0,
			fn_ta_slice: 0,
			fn_ta_set: 0,
			fn_dv_get: 0,
			fn_dv_set: 0,
			fn_str_cmp: 0,
			fn_global_obj: 0,
			fn_str_from_char_code: 0,
			fn_push_frame: 0,
			fn_set_frame_loc: 0,
			fn_pop_frame: 0,
			fn_loose_eq: 0,
			fn_obj_delete: 0,
			fn_obj_has_own: 0,
			fn_obj_in: 0,
			fn_ensure_builtins_table: 0,
			fn_ensure_builtin_proto: 0,
			fn_proto_slot_for_val: 0,
			fn_get_extra_ctor: 0,
			fn_get_obj_math: 0,
			fn_obj_values: 0,
			fn_obj_define_prop: 0,
			fn_obj_define_props: 0,
			fn_obj_get_own_prop_desc: 0,
			fn_obj_get_own_prop_descs: 0,
			fn_obj_create: 0,
			fn_obj_get_proto: 0,
			fn_obj_set_proto: 0,
			fn_obj_from_entries: 0,
			fn_promise_get_state: 0,
			fn_promise_get_value: 0,
			fn_obj_set_accessor: 0,
			fn_arr_from_compat: 0,
			fn_obj_define_data: 0,
			fn_super_get: 0,
			fn_super_set: 0,
			fn_str_char_code_at_fast: 0,
			fn_str_at_fast: 0,
			fn_str_u16_len: 0,
			fn_str_u16_to_byte: 0,
			fn_str_byte_to_u16: 0,
			fn_str_slice_u16: 0,
			fn_str_index_of_u16: 0,
			fn_str_last_index_of_u16: 0,
			fn_str_hash: 0,
			fn_obj_rehash: 0,
			fn_obj_find_slot: 0,
			stdlib: StdlibIds::default(),
			async_gen: async_gen::AsyncGenIds::default(),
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
			str_prototype: 0,
			str_proto: 0,
			str_super: 0,
			str_type_boolean: 0,
			str_type_number: 0,
			str_type_string: 0,
			str_type_object: 0,
			str_type_function: 0,
			str_type_bigint: 0,
			str_type_symbol: 0,
			str_buffer: 0,
			str_byte_offset: 0,
			str_byte_length: 0,
			str_bytes_per_element: 0,
			str_has_instance: 0,
			str_slice: 0,
			str_subarray: 0,
			plans: Vec::new(),
			lex_scopes: Vec::new(),
			private_scopes: Vec::new(),
			class_span_to_priv_scope: HashMap::new(),
			cur_collect_priv_scope: None,
			loop_span_to_lex: HashMap::new(),
			for_body_span_to_lex: HashMap::new(),
			coro_loop_renames: HashMap::new(),
			coro_rename_owner: HashMap::new(),
			cur_coro_renames: Vec::new(),
			next_coro_rename_id: 0,
			cur_collect_lex: None,
			cur_collect_with: Vec::new(),
			fn_bodies_ast: Vec::new(),
			fn_params_ast: Vec::new(),
			fn_span_to_plan: HashMap::new(),
			inlineable_fns: HashMap::new(),
			global_aliases: HashSet::new(),
			ctor_inst_fields: HashMap::new(),
			ctor_has_super: HashSet::new(),
			func_type_indices: Vec::new(),
			func_bodies: Vec::new(),
			cancel_flag: None,
		}
	}

	#[inline]
	fn is_cancelled(&self) -> bool {
		if let Some(ptr) = self.cancel_flag {
			// SAFETY: pointer is borrowed for the duration of `compile_js_to_wasm_with_bases_and_cancel`.
			unsafe { (*ptr).load(Ordering::Relaxed) != 0 }
		} else {
			false
		}
	}

	pub(crate) fn intern_bytes(&mut self, bytes: &[u8]) -> u32 {
		if let Some(&existing) = self.static_strings.get(bytes) {
			return existing;
		}
		let ptr = self.static_cursor;
		let total_size = align8(8 + bytes.len() as u32);
		self.static_bytes
			.extend_from_slice(&(HEAP_TAG_STR as u32).to_le_bytes());
		self.static_bytes
			.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
		self.static_bytes.extend_from_slice(bytes);
		let pad = (total_size as usize) - (8 + bytes.len());
		self.static_bytes.resize(self.static_bytes.len() + pad, 0);
		self.static_cursor += total_size;
		self.static_strings.insert(bytes.to_vec(), ptr);
		ptr
	}

	pub(crate) fn intern_string(&mut self, s: &str) -> u32 {
		self.intern_bytes(s.as_bytes())
	}

	fn alloc_static_i64_slot(&mut self) -> u32 {
		let ptr = self.static_cursor;
		self.static_bytes.extend_from_slice(&0u64.to_le_bytes());
		self.static_cursor += 8;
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

	pub(crate) fn add_type(&mut self, params: &[u8], results: &[u8]) -> u32 {
		if self.types.len() <= 32 {
			for (i, t) in self.types.iter().enumerate() {
				if t.params.as_slice() == params && t.results.as_slice() == results {
					return i as u32;
				}
			}
			let sig = FuncTypeSig {
				params: params.to_vec(),
				results: results.to_vec(),
			};
			let idx = self.types.len() as u32;
			self.types.push(sig.clone());
			self.type_map.insert(sig, idx);
			return idx;
		}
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

	pub(crate) fn add_func(&mut self, type_idx: u32, body: Vec<u8>) -> u32 {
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
		let mut slots = HashMap::with_capacity(params.len());
		for p in &params {
			if !slots.contains_key(p) {
				let next = slots.len() as u32;
				slots.insert(p.clone(), next);
			}
		}
		let (line, col) = self.line_index.line_col(span.start);
		let entry_loc_idx = self.debug_locations.len() as u32;
		let table_idx = self.table_base + id as u32;
		self.debug_locations.push(DebugLocation {
			fn_table_idx: table_idx,
			line,
			col,
		});
		let start = (span.start as usize).min(self.source.len());
		let end = (span.end as usize).min(self.source.len());
		let source_slice = self.source[start..end].to_owned();

		if let Some(p) = parent {
			self.plans[p].has_child_fns = true;
		}
		let parent_lex = if parent.is_some() {
			self.cur_collect_lex
		} else {
			None
		};
		let parent_coro_renames = if let Some(p) = parent {
			self.cur_coro_renames
				.iter()
				.filter(|(owner, _, _)| *owner == p)
				.map(|(_, orig, hidden)| (orig.clone(), hidden.clone()))
				.collect()
		} else {
			Vec::new()
		};
		let is_strict = parent.is_some_and(|p| self.plans[p].is_strict);
		self.plans.push(FunctionPlan {
			table_idx,
			name,
			line,
			col,
			entry_loc_idx,
			source_slice,
			parent,
			parent_lex,
			private_scope: self.cur_collect_priv_scope,
			js_length: params.len() as u32,
			params,
			is_top_level,
			slots,
			hoisted_fns: Vec::new(),
			captured_by_child: HashSet::new(),
			promoted_slots: HashMap::new(),
			has_child_fns: false,
			is_async: false,
			is_generator: false,
			is_default_derived_ctor: false,
			is_arrow: false,
			is_strict,
			has_complex_params: false,
			rest_param: None,
			uses_arguments: false,
			super_slot: None,
			is_static_method: false,
			self_name: None,
			with_slots: self.cur_collect_with.clone(),
			parent_coro_renames,
		});
		self.fn_bodies_ast.push(body_ref);
		self.fn_params_ast.push(None);
		id
	}

	fn ensure_slot(&mut self, plan_idx: usize, name: &str) -> u32 {
		if let Some((_, slot)) = self.resolve_lex_only(self.cur_collect_lex, name) {
			return slot;
		}
		let slots = &mut self.plans[plan_idx].slots;
		if let Some(&existing) = slots.get(name) {
			return existing;
		}
		let idx = slots.len() as u32;
		slots.insert(name.to_owned(), idx);
		idx
	}

	fn alloc_coro_loop_renames(
		&mut self,
		plan_idx: usize,
		span: Span,
		head_names: &[String],
	) -> usize {
		let prev_len = self.cur_coro_renames.len();
		let mut renames: Vec<(String, String)> = Vec::new();
		for name in head_names {
			if renames.iter().any(|(orig, _)| orig == name) {
				continue;
			}
			let shadows_local = self.plans[plan_idx].slots.contains_key(name)
				|| self
					.cur_coro_renames
					.iter()
					.any(|(p, orig, _)| *p == plan_idx && orig == name);
			if shadows_local {
				let id = self.next_coro_rename_id;
				self.next_coro_rename_id += 1;
				let mut hidden = String::with_capacity(name.len() + 14);
				hidden.push_str("\x01c");
				push_u32(&mut hidden, id);
				hidden.push('_');
				hidden.push_str(name);
				self.ensure_slot(plan_idx, &hidden);
				renames.push((name.clone(), hidden.clone()));
				self.cur_coro_renames
					.push((plan_idx, name.clone(), hidden));
			}
		}
		if !renames.is_empty() {
			self.coro_rename_owner.insert((span.start, span.end), plan_idx);
			self.coro_loop_renames
				.insert((span.start, span.end), renames);
		}
		prev_len
	}

	/// Block-scoped `let`/`const`/`class` names of a block inside an async or
	/// generator function get a hidden slot of their own: the coroutine keeps
	/// every local in one flat slot table, so an inner `let n` would otherwise
	/// share the slot of (or hide) an outer `n`.
	fn alloc_coro_block_renames(&mut self, plan_idx: usize, span: Span, names: &[String]) -> usize {
		let prev_len = self.cur_coro_renames.len();
		let mut renames: Vec<(String, String)> = Vec::new();
		for name in names {
			if renames.iter().any(|(orig, _)| orig == name)
				|| self.resolve_lex_only(self.cur_collect_lex, name).is_some()
			{
				continue;
			}
			let id = self.next_coro_rename_id;
			self.next_coro_rename_id += 1;
			let mut hidden = String::with_capacity(name.len() + 14);
			hidden.push_str("\x01c");
			push_u32(&mut hidden, id);
			hidden.push('_');
			hidden.push_str(name);
			self.ensure_slot(plan_idx, &hidden);
			renames.push((name.clone(), hidden.clone()));
			self.cur_coro_renames.push((plan_idx, name.clone(), hidden));
		}
		if !renames.is_empty() {
			self.coro_rename_owner.insert((span.start, span.end), plan_idx);
			self.coro_loop_renames
				.insert((span.start, span.end), renames);
		}
		prev_len
	}

	fn alloc_lex_scope(&mut self, head_names: &[String], body_names: &[String]) -> usize {
		let mut slots: HashMap<String, u32> =
			HashMap::with_capacity(head_names.len() + body_names.len());
		let mut head_slots = Vec::with_capacity(head_names.len());
		for n in head_names {
			if !slots.contains_key(n) {
				let idx = slots.len() as u32;
				slots.insert(n.clone(), idx);
				head_slots.push(idx);
			}
		}
		for n in body_names {
			if !slots.contains_key(n) {
				let idx = slots.len() as u32;
				slots.insert(n.clone(), idx);
			}
		}
		let id = self.lex_scopes.len();
		self.lex_scopes.push(LexScope {
			parent_lex: self.cur_collect_lex,
			slots,
			head_slots,
		});
		id
	}

	fn collect_binding_names(pat: &BindingPattern<'_>, out: &mut Vec<String>) {
		match pat {
			BindingPattern::BindingIdentifier(id) => out.push(id.name.as_str().to_owned()),
			BindingPattern::AssignmentPattern(ap) => Self::collect_binding_names(&ap.left, out),
			BindingPattern::ObjectPattern(op) => {
				for prop in &op.properties {
					Self::collect_binding_names(&prop.value, out);
				}
				if let Some(rest) = &op.rest {
					Self::collect_binding_names(&rest.argument, out);
				}
			}
			BindingPattern::ArrayPattern(ap) => {
				for elem in ap.elements.iter().flatten() {
					Self::collect_binding_names(elem, out);
				}
				if let Some(rest) = &ap.rest {
					Self::collect_binding_names(&rest.argument, out);
				}
			}
		}
	}

	fn collect_loop_lex_names(stmt: &Statement<'_>, out: &mut Vec<String>) {
		match stmt {
			Statement::VariableDeclaration(decl) if decl.kind.is_lexical() => {
				for d in &decl.declarations {
					Self::collect_binding_names(&d.id, out);
				}
			}
			Statement::ClassDeclaration(cls) => {
				if let Some(id) = &cls.id {
					out.push(id.name.as_str().to_owned());
				}
			}
			Statement::BlockStatement(b) => {
				out.extend(Self::collect_direct_lex_names(&b.body));
			}
			Statement::LabeledStatement(ls) => {
				Self::collect_loop_lex_names(&ls.body, out);
			}
			_ => {}
		}
	}

	fn stmt_has_closure(stmt: &Statement<'_>) -> bool {
		match stmt {
			Statement::FunctionDeclaration(_) | Statement::ClassDeclaration(_) => true,
			Statement::BlockStatement(b) => b.body.iter().any(Self::stmt_has_closure),
			Statement::VariableDeclaration(decl) => decl
				.declarations
				.iter()
				.any(|d| d.init.as_ref().is_some_and(Self::expr_has_closure)),
			Statement::ExpressionStatement(e) => Self::expr_has_closure(&e.expression),
			Statement::ReturnStatement(r) => r.argument.as_ref().is_some_and(Self::expr_has_closure),
			Statement::ThrowStatement(t) => Self::expr_has_closure(&t.argument),
			Statement::IfStatement(if_s) => {
				Self::expr_has_closure(&if_s.test)
					|| Self::stmt_has_closure(&if_s.consequent)
					|| if_s.alternate.as_ref().is_some_and(Self::stmt_has_closure)
			}
			Statement::WhileStatement(w) => {
				Self::expr_has_closure(&w.test) || Self::stmt_has_closure(&w.body)
			}
			Statement::DoWhileStatement(dw) => {
				Self::stmt_has_closure(&dw.body) || Self::expr_has_closure(&dw.test)
			}
			Statement::ForOfStatement(fo) => {
				Self::expr_has_closure(&fo.right) || Self::stmt_has_closure(&fo.body)
			}
			Statement::ForInStatement(fi) => {
				Self::expr_has_closure(&fi.right) || Self::stmt_has_closure(&fi.body)
			}
			Statement::ForStatement(f) => {
				let init_has = match &f.init {
					Some(ForStatementInit::VariableDeclaration(decl)) => decl
						.declarations
						.iter()
						.any(|d| d.init.as_ref().is_some_and(Self::expr_has_closure)),
					Some(other) => other.as_expression().is_some_and(Self::expr_has_closure),
					None => false,
				};
				init_has
					|| f.test.as_ref().is_some_and(Self::expr_has_closure)
					|| f.update.as_ref().is_some_and(Self::expr_has_closure)
					|| Self::stmt_has_closure(&f.body)
			}
			Statement::TryStatement(tr) => {
				tr.block.body.iter().any(Self::stmt_has_closure)
					|| tr.handler.as_ref().is_some_and(|h| {
						h.body.body.iter().any(Self::stmt_has_closure)
					})
					|| tr.finalizer.as_ref().is_some_and(|f| {
						f.body.iter().any(Self::stmt_has_closure)
					})
			}
			Statement::SwitchStatement(sw) => {
				Self::expr_has_closure(&sw.discriminant)
					|| sw.cases.iter().any(|c| {
						c.test.as_ref().is_some_and(Self::expr_has_closure)
							|| c.consequent.iter().any(Self::stmt_has_closure)
					})
			}
			Statement::LabeledStatement(ls) => Self::stmt_has_closure(&ls.body),
			_ => false,
		}
	}

	fn expr_has_closure(expr: &Expression<'_>) -> bool {
		match expr {
			Expression::FunctionExpression(_)
			| Expression::ArrowFunctionExpression(_)
			| Expression::ClassExpression(_) => true,
			Expression::ParenthesizedExpression(p) => Self::expr_has_closure(&p.expression),
			Expression::CallExpression(c) => {
				Self::expr_has_closure(&c.callee)
					|| c.arguments.iter().any(|a| match a {
						Argument::SpreadElement(sp) => Self::expr_has_closure(&sp.argument),
						other => other.as_expression().is_some_and(Self::expr_has_closure),
					})
			}
			Expression::NewExpression(n) => {
				Self::expr_has_closure(&n.callee)
					|| n.arguments.iter().any(|a| match a {
						Argument::SpreadElement(sp) => Self::expr_has_closure(&sp.argument),
						other => other.as_expression().is_some_and(Self::expr_has_closure),
					})
			}
			Expression::AssignmentExpression(a) => Self::expr_has_closure(&a.right),
			Expression::BinaryExpression(b) => {
				Self::expr_has_closure(&b.left) || Self::expr_has_closure(&b.right)
			}
			Expression::LogicalExpression(l) => {
				Self::expr_has_closure(&l.left) || Self::expr_has_closure(&l.right)
			}
			Expression::UnaryExpression(u) => Self::expr_has_closure(&u.argument),
			Expression::ConditionalExpression(c) => {
				Self::expr_has_closure(&c.test)
					|| Self::expr_has_closure(&c.consequent)
					|| Self::expr_has_closure(&c.alternate)
			}
			Expression::ArrayExpression(a) => a.elements.iter().any(|e| match e {
				ArrayExpressionElement::SpreadElement(sp) => Self::expr_has_closure(&sp.argument),
				other => other.as_expression().is_some_and(Self::expr_has_closure),
			}),
			Expression::ObjectExpression(o) => o.properties.iter().any(|p| match p {
				ObjectPropertyKind::ObjectProperty(prop) => Self::expr_has_closure(&prop.value),
				ObjectPropertyKind::SpreadProperty(sp) => Self::expr_has_closure(&sp.argument),
			}),
			Expression::SequenceExpression(s) => s.expressions.iter().any(Self::expr_has_closure),
			Expression::StaticMemberExpression(m) => Self::expr_has_closure(&m.object),
			Expression::PrivateFieldExpression(m) => Self::expr_has_closure(&m.object),
			Expression::ComputedMemberExpression(m) => {
				Self::expr_has_closure(&m.object) || Self::expr_has_closure(&m.expression)
			}
			Expression::AwaitExpression(a) => Self::expr_has_closure(&a.argument),
			Expression::ChainExpression(c) => match &c.expression {
				ChainElement::CallExpression(call) => {
					Self::expr_has_closure(&call.callee)
						|| call.arguments.iter().any(|a| match a {
							Argument::SpreadElement(sp) => Self::expr_has_closure(&sp.argument),
							other => other.as_expression().is_some_and(Self::expr_has_closure),
						})
				}
				ChainElement::TSNonNullExpression(ne) => Self::expr_has_closure(&ne.expression),
				_ => false,
			},
			Expression::TemplateLiteral(t) => t.expressions.iter().any(Self::expr_has_closure),
			Expression::TaggedTemplateExpression(t) => {
				Self::expr_has_closure(&t.tag)
					|| t.quasi.expressions.iter().any(Self::expr_has_closure)
			}
			_ => false,
		}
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

	fn extract_rest_param(params: &FormalParameters<'_>) -> Option<String> {
		let rest = params.rest.as_ref()?;
		match &rest.rest.argument {
			BindingPattern::BindingIdentifier(id) => Some(id.name.as_str().to_owned()),
			_ => Some("\x01rest_pat".to_owned()),
		}
	}

	fn bind_rest_param(&mut self, plan_idx: usize, params: &'a FormalParameters<'a>) {
		self.fn_params_ast[plan_idx] = Some(params);
		let prev_lex = self.cur_collect_lex.take();
		for item in &params.items {
			if item.initializer.is_some()
				|| !matches!(&item.pattern, BindingPattern::BindingIdentifier(_))
			{
				self.plans[plan_idx].has_complex_params = true;
			}
			self.collect_binding_pattern(&item.pattern, plan_idx, false);
			if let Some(init) = &item.initializer {
				self.collect_expr(init, plan_idx, None);
			}
		}
		if let Some(rest_node) = &params.rest {
			if !matches!(&rest_node.rest.argument, BindingPattern::BindingIdentifier(_)) {
				self.plans[plan_idx].has_complex_params = true;
				self.collect_binding_pattern(&rest_node.rest.argument, plan_idx, false);
			}
			if let Some(rest) = Self::extract_rest_param(params) {
				self.ensure_slot(plan_idx, &rest);
				self.plans[plan_idx].rest_param = Some(rest);
			}
		}
		self.cur_collect_lex = prev_lex;
	}

	fn collect_direct_lex_names(stmts: &[Statement<'_>]) -> Vec<String> {
		let mut out = Vec::new();
		for s in stmts {
			match s {
				Statement::VariableDeclaration(decl) if decl.kind.is_lexical() => {
					for d in &decl.declarations {
						Self::collect_binding_names(&d.id, &mut out);
					}
				}
				Statement::ClassDeclaration(cls) => {
					if let Some(id) = &cls.id {
						out.push(id.name.as_str().to_owned());
					}
				}
				Statement::FunctionDeclaration(func) => {
					if let Some(id) = &func.id {
						out.push(id.name.as_str().to_owned());
					}
				}
				_ => {}
			}
		}
		out
	}

	fn name_exists_in_outer_scope(&self, plan_idx: usize, name: &str) -> bool {
		if self.plans[plan_idx].slots.contains_key(name)
			|| self.resolve_lex_only(self.cur_collect_lex, name).is_some()
			|| self
				.resolve_lex_only(self.plans[plan_idx].parent_lex, name)
				.is_some()
		{
			return true;
		}
		let mut cur = self.plans[plan_idx].parent;
		while let Some(p) = cur {
			if self.plans[p].slots.contains_key(name)
				|| self.resolve_lex_only(self.plans[p].parent_lex, name).is_some()
			{
				return true;
			}
			cur = self.plans[p].parent;
		}
		false
	}

	fn collect_hoisted_var_names_stmts(stmts: &[Statement<'_>], out: &mut Vec<String>) {
		for stmt in stmts {
			Self::collect_hoisted_var_names_stmt(stmt, out);
		}
	}

	fn collect_hoisted_var_names_stmt(stmt: &Statement<'_>, out: &mut Vec<String>) {
		match stmt {
			Statement::VariableDeclaration(decl) if !decl.kind.is_lexical() => {
				for d in &decl.declarations {
					Self::collect_binding_names(&d.id, out);
				}
			}
			Statement::BlockStatement(b) => {
				Self::collect_hoisted_var_names_stmts(&b.body, out);
			}
			Statement::IfStatement(if_s) => {
				Self::collect_hoisted_var_names_stmt(&if_s.consequent, out);
				if let Some(alt) = &if_s.alternate {
					Self::collect_hoisted_var_names_stmt(alt, out);
				}
			}
			Statement::WhileStatement(w) => {
				Self::collect_hoisted_var_names_stmt(&w.body, out);
			}
			Statement::DoWhileStatement(dw) => {
				Self::collect_hoisted_var_names_stmt(&dw.body, out);
			}
			Statement::ForStatement(f) => {
				if let Some(ForStatementInit::VariableDeclaration(decl)) = &f.init
					&& !decl.kind.is_lexical()
				{
					for d in &decl.declarations {
						Self::collect_binding_names(&d.id, out);
					}
				}
				Self::collect_hoisted_var_names_stmt(&f.body, out);
			}
			Statement::ForInStatement(fi) => {
				if let ForStatementLeft::VariableDeclaration(decl) = &fi.left
					&& !decl.kind.is_lexical()
				{
					for d in &decl.declarations {
						Self::collect_binding_names(&d.id, out);
					}
				}
				Self::collect_hoisted_var_names_stmt(&fi.body, out);
			}
			Statement::ForOfStatement(fo) => {
				if let ForStatementLeft::VariableDeclaration(decl) = &fo.left
					&& !decl.kind.is_lexical()
				{
					for d in &decl.declarations {
						Self::collect_binding_names(&d.id, out);
					}
				}
				Self::collect_hoisted_var_names_stmt(&fo.body, out);
			}
			Statement::TryStatement(tr) => {
				Self::collect_hoisted_var_names_stmts(&tr.block.body, out);
				if let Some(h) = &tr.handler {
					Self::collect_hoisted_var_names_stmts(&h.body.body, out);
				}
				if let Some(f) = &tr.finalizer {
					Self::collect_hoisted_var_names_stmts(&f.body, out);
				}
			}
			Statement::SwitchStatement(sw) => {
				for c in &sw.cases {
					Self::collect_hoisted_var_names_stmts(&c.consequent, out);
				}
			}
			Statement::LabeledStatement(ls) => {
				Self::collect_hoisted_var_names_stmt(&ls.body, out);
			}
			Statement::WithStatement(w) => {
				Self::collect_hoisted_var_names_stmt(&w.body, out);
			}
			_ => {}
		}
	}

	fn collect_fn_stmts(&mut self, stmts: &'a [Statement<'a>], plan_idx: usize) {
		let mut hoisted_vars = Vec::new();
		Self::collect_hoisted_var_names_stmts(stmts, &mut hoisted_vars);
		for name in hoisted_vars {
			self.ensure_slot(plan_idx, &name);
		}
		self.collect_stmts(stmts, plan_idx);
	}

	fn collect_stmts(&mut self, stmts: &'a [Statement<'a>], plan_idx: usize) {
		for name in Self::collect_direct_lex_names(stmts) {
			if self.resolve_lex_only(self.cur_collect_lex, &name).is_none()
				&& !self
					.cur_coro_renames
					.iter()
					.any(|(p, orig, _)| *p == plan_idx && orig == &name)
			{
				self.ensure_slot(plan_idx, &name);
			}
		}
		for stmt in stmts {
			self.collect_stmt(stmt, plan_idx);
		}
	}

	fn collect_binding_pattern(
		&mut self,
		pat: &'a BindingPattern<'a>,
		plan_idx: usize,
		is_lexical: bool,
	) {
		match pat {
			BindingPattern::BindingIdentifier(id) => {
				if !is_lexical
					|| self
						.resolve_lex_only(self.cur_collect_lex, id.name.as_str())
						.is_none()
				{
					let slot_name = if is_lexical
						&& let Some((_, _, hidden)) = self
							.cur_coro_renames
							.iter()
							.rev()
							.find(|(p, orig, _)| *p == plan_idx && orig == id.name.as_str())
					{
						hidden.clone()
					} else {
						id.name.as_str().to_owned()
					};
					self.ensure_slot(plan_idx, &slot_name);
				}
			}
			BindingPattern::ObjectPattern(op) => {
				for prop in &op.properties {
					if prop.computed
						&& let Some(k) = prop.key.as_expression()
					{
						self.collect_expr(k, plan_idx, None);
					}
					self.collect_binding_pattern(&prop.value, plan_idx, is_lexical);
				}
				if let Some(rest) = &op.rest {
					self.collect_binding_pattern(&rest.argument, plan_idx, is_lexical);
				}
			}
			BindingPattern::ArrayPattern(ap) => {
				for el in ap.elements.iter().flatten() {
					self.collect_binding_pattern(el, plan_idx, is_lexical);
				}
				if let Some(rest) = &ap.rest {
					self.collect_binding_pattern(&rest.argument, plan_idx, is_lexical);
				}
			}
			BindingPattern::AssignmentPattern(asgn) => {
				self.collect_binding_pattern(&asgn.left, plan_idx, is_lexical);
				self.collect_expr(&asgn.right, plan_idx, None);
			}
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
					self.collect_binding_pattern(&d.id, plan_idx, decl.kind.is_lexical());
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
				self.bind_rest_param(child, &func.params);
				self.plans[child].is_async = func.r#async;
				self.plans[child].is_generator = func.generator;
				if func
					.body
					.as_ref()
					.is_some_and(|b| b.directives.iter().any(|d| d.directive.as_str() == "use strict"))
				{
					self.plans[child].is_strict = true;
				}
				self.fn_span_to_plan
					.insert((func.span.start, func.span.end), child);
				if fn_name != "<anonymous>" {
					let in_lex = self
						.resolve_lex_only(self.cur_collect_lex, fn_name)
						.is_some();
					let is_coro_renamed = self
						.cur_coro_renames
						.iter()
						.any(|(p, orig, _)| *p == plan_idx && orig == fn_name);
					if !in_lex && !is_coro_renamed {
						self.ensure_slot(plan_idx, fn_name);
					}
					if self.cur_collect_lex.is_none() && !is_coro_renamed {
						let table_idx = self.plans[child].table_idx;
						self.plans[plan_idx]
							.hoisted_fns
							.push((fn_name.to_owned(), table_idx));
					}
				}
				let prev_lex = self.cur_collect_lex.take();
				self.collect_fn_stmts(body_stmts, child);
				self.cur_collect_lex = prev_lex;
			}
			Statement::ClassDeclaration(cls) => {
				if let Some(id) = &cls.id
					&& self
						.resolve_lex_only(self.cur_collect_lex, id.name.as_str())
						.is_none()
				{
					let slot_name = if let Some((_, _, hidden)) = self
						.cur_coro_renames
						.iter()
						.rev()
						.find(|(p, orig, _)| *p == plan_idx && orig == id.name.as_str())
					{
						hidden.clone()
					} else {
						id.name.as_str().to_owned()
					};
					self.ensure_slot(plan_idx, &slot_name);
				}
				self.collect_class(cls, plan_idx, false);
			}
			Statement::BlockStatement(block) => {
				let is_async_or_gen =
					self.plans[plan_idx].is_async || self.plans[plan_idx].is_generator;
				let prev_lex = self.cur_collect_lex;
				if !is_async_or_gen {
					let direct_lex = Self::collect_direct_lex_names(&block.body);
					let in_loop_with_closure =
						self.cur_collect_lex.is_some() && block.body.iter().any(Self::stmt_has_closure);
					let strict_fn_names: Vec<&str> = if self.plans[plan_idx].is_strict {
						block
							.body
							.iter()
							.filter_map(|s| match s {
								Statement::FunctionDeclaration(f) => {
									f.id.as_ref().map(|id| id.name.as_str())
								}
								_ => None,
							})
							.collect()
					} else {
						Vec::new()
					};
					let mut shadow_names = Vec::new();
					for name in direct_lex {
						if in_loop_with_closure
							|| strict_fn_names.contains(&name.as_str())
							|| self.name_exists_in_outer_scope(plan_idx, &name)
						{
							if !shadow_names.contains(&name) {
								shadow_names.push(name);
							}
						}
					}
					if !shadow_names.is_empty() {
						let s_id = self.alloc_lex_scope(&[], &shadow_names);
						self.loop_span_to_lex
							.insert((block.span.start, block.span.end), s_id);
						self.cur_collect_lex = Some(s_id);
					}
				}
				let prev_cr = if is_async_or_gen {
					let names = Self::collect_direct_lex_names(&block.body);
					Some(self.alloc_coro_block_renames(plan_idx, block.span, &names))
				} else {
					None
				};
				self.collect_stmts(&block.body, plan_idx);
				if let Some(l) = prev_cr {
					self.cur_coro_renames.truncate(l);
				}
				self.cur_collect_lex = prev_lex;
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
			Statement::DoWhileStatement(dw) => {
				self.collect_stmt(&dw.body, plan_idx);
				self.collect_expr(&dw.test, plan_idx, None);
			}
			Statement::ForOfStatement(fo) => {
				self.collect_expr(&fo.right, plan_idx, None);
				let mut head_names = Vec::new();
				if let ForStatementLeft::VariableDeclaration(decl) = &fo.left
					&& decl.kind.is_lexical()
				{
					for d in &decl.declarations {
						Self::collect_binding_names(&d.id, &mut head_names);
					}
				}
				let mut body_names = Vec::new();
				Self::collect_loop_lex_names(&fo.body, &mut body_names);
				let prev_lex = self.cur_collect_lex;
				let coro_flattened = (self.plans[plan_idx].is_async
					|| self.plans[plan_idx].is_generator)
					&& async_gen::stmt_has_suspend(stmt);
				let has_closure = Self::stmt_has_closure(&fo.body);
				let head_shadows_outer = head_names
					.iter()
					.any(|n| self.name_exists_in_outer_scope(plan_idx, n));
				if !coro_flattened {
					if has_closure && (!head_names.is_empty() || !body_names.is_empty()) {
						let s_id = self.alloc_lex_scope(&head_names, &body_names);
						self.loop_span_to_lex
							.insert((fo.span.start, fo.span.end), s_id);
						self.cur_collect_lex = Some(s_id);
					} else if head_shadows_outer && !head_names.is_empty() {
						let s_id = self.alloc_lex_scope(&head_names, &[]);
						self.loop_span_to_lex
							.insert((fo.span.start, fo.span.end), s_id);
						self.cur_collect_lex = Some(s_id);
					}
				}
				let prev_coro_renames = if coro_flattened && !head_names.is_empty() {
					Some(self.alloc_coro_loop_renames(plan_idx, fo.span, &head_names))
				} else {
					None
				};
				if let ForStatementLeft::VariableDeclaration(decl) = &fo.left {
					for d in &decl.declarations {
						self.collect_binding_pattern(&d.id, plan_idx, decl.kind.is_lexical());
					}
				}
				self.collect_stmt(&fo.body, plan_idx);
				if let Some(prev_len) = prev_coro_renames {
					self.cur_coro_renames.truncate(prev_len);
				}
				self.cur_collect_lex = prev_lex;
			}
			Statement::ForInStatement(fi) => {
				self.collect_expr(&fi.right, plan_idx, None);
				let mut head_names = Vec::new();
				if let ForStatementLeft::VariableDeclaration(decl) = &fi.left
					&& decl.kind.is_lexical()
				{
					for d in &decl.declarations {
						if let BindingPattern::BindingIdentifier(id) = &d.id {
							head_names.push(id.name.as_str().to_owned());
						}
					}
				}
				let mut body_names = Vec::new();
				Self::collect_loop_lex_names(&fi.body, &mut body_names);
				let prev_lex = self.cur_collect_lex;
				let coro_flattened = (self.plans[plan_idx].is_async
					|| self.plans[plan_idx].is_generator)
					&& async_gen::stmt_has_suspend(stmt);
				let has_closure = Self::stmt_has_closure(&fi.body);
				let head_shadows_outer = head_names
					.iter()
					.any(|n| self.name_exists_in_outer_scope(plan_idx, n));
				if !coro_flattened {
					if has_closure && (!head_names.is_empty() || !body_names.is_empty()) {
						let s_id = self.alloc_lex_scope(&head_names, &body_names);
						self.loop_span_to_lex
							.insert((fi.span.start, fi.span.end), s_id);
						self.cur_collect_lex = Some(s_id);
					} else if head_shadows_outer && !head_names.is_empty() {
						let s_id = self.alloc_lex_scope(&head_names, &[]);
						self.loop_span_to_lex
							.insert((fi.span.start, fi.span.end), s_id);
						self.cur_collect_lex = Some(s_id);
					}
				}
				if let ForStatementLeft::VariableDeclaration(decl) = &fi.left {
					for d in &decl.declarations {
						if let BindingPattern::BindingIdentifier(id) = &d.id
							&& (!decl.kind.is_lexical()
								|| self
									.resolve_lex_only(self.cur_collect_lex, id.name.as_str())
									.is_none())
						{
							self.ensure_slot(plan_idx, id.name.as_str());
						}
					}
				}
				self.collect_stmt(&fi.body, plan_idx);
				self.cur_collect_lex = prev_lex;
			}
			Statement::TryStatement(tr) => {
				let is_async_or_gen =
					self.plans[plan_idx].is_async || self.plans[plan_idx].is_generator;
				let prev_try_lex = self.cur_collect_lex;
				if !is_async_or_gen {
					let try_lex = Self::collect_direct_lex_names(&tr.block.body);
					let strict_fn_names: Vec<&str> = if self.plans[plan_idx].is_strict {
						tr.block
							.body
							.iter()
							.filter_map(|s| match s {
								Statement::FunctionDeclaration(f) => {
									f.id.as_ref().map(|id| id.name.as_str())
								}
								_ => None,
							})
							.collect()
					} else {
						Vec::new()
					};
					let mut try_shadows = Vec::new();
					for name in try_lex {
						if (strict_fn_names.contains(&name.as_str())
							|| self.name_exists_in_outer_scope(plan_idx, &name))
							&& !try_shadows.contains(&name)
						{
							try_shadows.push(name);
						}
					}
					if !try_shadows.is_empty() {
						let s_id = self.alloc_lex_scope(&[], &try_shadows);
						self.loop_span_to_lex
							.insert((tr.block.span.start, tr.block.span.end), s_id);
						self.cur_collect_lex = Some(s_id);
					}
				}
				let prev_cr = if is_async_or_gen {
					let names = Self::collect_direct_lex_names(&tr.block.body);
					Some(self.alloc_coro_block_renames(plan_idx, tr.block.span, &names))
				} else {
					None
				};
				self.collect_stmts(&tr.block.body, plan_idx);
				if let Some(l) = prev_cr {
					self.cur_coro_renames.truncate(l);
				}
				self.cur_collect_lex = prev_try_lex;
				if let Some(h) = &tr.handler {
					let mut head_names = Vec::new();
					if let Some(p) = &h.param {
						Self::collect_binding_names(&p.pattern, &mut head_names);
					}
					let prev_lex = self.cur_collect_lex;
					let prev_cr = if !is_async_or_gen || !async_gen::stmts_have_suspend(&h.body.body)
					{
						let body_lex = Self::collect_direct_lex_names(&h.body.body);
						if !head_names.is_empty() || !body_lex.is_empty() {
							let s_id = self.alloc_lex_scope(&head_names, &body_lex);
							self.loop_span_to_lex
								.insert((h.span.start, h.span.end), s_id);
							self.cur_collect_lex = Some(s_id);
						}
						None
					} else {
						let mut names = head_names;
						names.extend(Self::collect_direct_lex_names(&h.body.body));
						let cr = self.alloc_coro_block_renames(plan_idx, h.body.span, &names);
						if let Some(p) = &h.param {
							self.collect_binding_pattern(&p.pattern, plan_idx, true);
						}
						Some(cr)
					};
					self.collect_stmts(&h.body.body, plan_idx);
					if let Some(l) = prev_cr {
						self.cur_coro_renames.truncate(l);
					}
					self.cur_collect_lex = prev_lex;
				}
				if let Some(f) = &tr.finalizer {
					let prev_fin_lex = self.cur_collect_lex;
					if !is_async_or_gen {
						let fin_lex = Self::collect_direct_lex_names(&f.body);
						if !fin_lex.is_empty() {
							let s_id = self.alloc_lex_scope(&[], &fin_lex);
							self.loop_span_to_lex
								.insert((f.span.start, f.span.end), s_id);
							self.cur_collect_lex = Some(s_id);
						}
					}
					let prev_cr = if is_async_or_gen {
						let names = Self::collect_direct_lex_names(&f.body);
						Some(self.alloc_coro_block_renames(plan_idx, f.span, &names))
					} else {
						None
					};
					self.collect_stmts(&f.body, plan_idx);
					if let Some(l) = prev_cr {
						self.cur_coro_renames.truncate(l);
					}
					self.cur_collect_lex = prev_fin_lex;
				}
			}
			Statement::SwitchStatement(sw) => {
				self.collect_expr(&sw.discriminant, plan_idx, None);
				let prev_cr = if self.plans[plan_idx].is_async || self.plans[plan_idx].is_generator {
					let mut names = Vec::new();
					for c in &sw.cases {
						names.extend(Self::collect_direct_lex_names(&c.consequent));
					}
					Some(self.alloc_coro_block_renames(plan_idx, sw.span, &names))
				} else {
					None
				};
				for c in &sw.cases {
					if let Some(t) = &c.test {
						self.collect_expr(t, plan_idx, None);
					}
					self.collect_stmts(&c.consequent, plan_idx);
				}
				if let Some(l) = prev_cr {
					self.cur_coro_renames.truncate(l);
				}
			}
			Statement::LabeledStatement(ls) => {
				self.collect_stmt(&ls.body, plan_idx);
			}
			Statement::ForStatement(f) => {
				let mut head_names = Vec::new();
				if let Some(ForStatementInit::VariableDeclaration(decl)) = &f.init
					&& decl.kind.is_lexical()
				{
					for d in &decl.declarations {
						Self::collect_binding_names(&d.id, &mut head_names);
					}
				}
				let mut body_names = Vec::new();
				Self::collect_loop_lex_names(&f.body, &mut body_names);
				let prev_lex = self.cur_collect_lex;
				let loop_has_fn = match &f.init {
					Some(ForStatementInit::VariableDeclaration(decl)) => decl
						.declarations
						.iter()
						.any(|d| d.init.as_ref().is_some_and(Self::expr_has_closure)),
					Some(other) => other.as_expression().is_some_and(Self::expr_has_closure),
					None => false,
				} || f.test.as_ref().is_some_and(Self::expr_has_closure)
					|| f.update.as_ref().is_some_and(Self::expr_has_closure)
					|| Self::stmt_has_closure(&f.body);
				let coro_flattened = (self.plans[plan_idx].is_async
					|| self.plans[plan_idx].is_generator)
					&& async_gen::stmt_has_suspend(stmt);
				let head_shadows_outer = head_names
					.iter()
					.any(|n| self.name_exists_in_outer_scope(plan_idx, n));
				let body_shadows_outer = body_names
					.iter()
					.any(|n| self.name_exists_in_outer_scope(plan_idx, n));
				if !coro_flattened && (loop_has_fn || head_shadows_outer) && !head_names.is_empty()
				{
					let s_id = self.alloc_lex_scope(&head_names, &[]);
					self.loop_span_to_lex
						.insert((f.span.start, f.span.end), s_id);
					self.cur_collect_lex = Some(s_id);
				}
				let prev_coro_renames = if coro_flattened && !head_names.is_empty() {
					Some(self.alloc_coro_loop_renames(plan_idx, f.span, &head_names))
				} else {
					None
				};
				if let Some(init) = &f.init {
					match init {
						ForStatementInit::VariableDeclaration(decl) => {
							for d in &decl.declarations {
								let var_name = match &d.id {
									BindingPattern::BindingIdentifier(id) => Some(id.name.as_str()),
									_ => None,
								};
								if let Some(name) = var_name
									&& (!decl.kind.is_lexical()
										|| self
											.resolve_lex_only(self.cur_collect_lex, name)
											.is_none())
								{
									let is_coro_renamed = decl.kind.is_lexical()
										&& self
											.cur_coro_renames
											.iter()
											.any(|(p, orig, _)| *p == plan_idx && orig == name);
									if !is_coro_renamed {
										self.ensure_slot(plan_idx, name);
									}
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
				let head_lex = self.cur_collect_lex;
				if !coro_flattened && (loop_has_fn || body_shadows_outer) && !body_names.is_empty()
				{
					let b_id = self.alloc_lex_scope(&[], &body_names);
					self.for_body_span_to_lex
						.insert((f.span.start, f.span.end), b_id);
					self.cur_collect_lex = Some(b_id);
				}
				self.collect_stmt(&f.body, plan_idx);
				if let Some(prev_len) = prev_coro_renames {
					self.cur_coro_renames.truncate(prev_len);
				}
				self.cur_collect_lex = head_lex;
				self.cur_collect_lex = prev_lex;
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
			Statement::WithStatement(w) => {
				self.collect_expr(&w.object, plan_idx, None);
				let mut wname = String::with_capacity(16);
				wname.push_str("\x01with_");
				push_u32(&mut wname, w.span.start);
				self.ensure_slot(plan_idx, &wname);
				self.plans[plan_idx]
					.captured_by_child
					.insert(wname.clone());
				self.cur_collect_with.push((plan_idx, wname));
				self.collect_stmt(&w.body, plan_idx);
				self.cur_collect_with.pop();
			}
			Statement::ExportDefaultDeclaration(ex) => match &ex.declaration {
				ExportDefaultDeclarationKind::FunctionDeclaration(func) => {
					let fn_name = func
						.id
						.as_ref()
						.map(|id| id.name.as_str())
						.unwrap_or("default");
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
					self.bind_rest_param(child, &func.params);
					self.plans[child].is_async = func.r#async;
					self.plans[child].is_generator = func.generator;
					self.fn_span_to_plan
						.insert((func.span.start, func.span.end), child);
					let prev_lex = self.cur_collect_lex.take();
					self.collect_fn_stmts(body_stmts, child);
					self.cur_collect_lex = prev_lex;
				}
				ExportDefaultDeclarationKind::ClassDeclaration(cls) => {
					if let Some(id) = &cls.id {
						self.ensure_slot(plan_idx, id.name.as_str());
					}
					self.collect_class(cls, plan_idx, false);
				}
				other => {
					if let Some(e) = other.as_expression() {
						self.collect_expr(e, plan_idx, None);
					}
				}
			},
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
				let prev_lex = self.cur_collect_lex;
				if let Some(name) = explicit {
					let scope_id = self.alloc_lex_scope(&[], &[name.to_owned()]);
					self.loop_span_to_lex
						.insert((func.span.start, func.span.end), scope_id);
					self.cur_collect_lex = Some(scope_id);
				}
				let child = self.plan_function(
					func.span,
					FnBodyRef::Stmts(body_stmts),
					Some(plan_idx),
					fn_name.to_owned(),
					params,
					false,
				);
				self.bind_rest_param(child, &func.params);
				self.plans[child].is_async = func.r#async;
				self.plans[child].is_generator = func.generator;
				if func
					.body
					.as_ref()
					.is_some_and(|b| b.directives.iter().any(|d| d.directive.as_str() == "use strict"))
				{
					self.plans[child].is_strict = true;
				}
				self.fn_span_to_plan
					.insert((func.span.start, func.span.end), child);
				self.cur_collect_lex = None;
				self.collect_fn_stmts(body_stmts, child);
				self.cur_collect_lex = prev_lex;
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
				self.bind_rest_param(child, &arrow.params);
				self.plans[child].is_async = arrow.r#async;
				self.plans[child].is_arrow = true;
				self.fn_span_to_plan
					.insert((arrow.span.start, arrow.span.end), child);
				let prev_lex = self.cur_collect_lex.take();
				match body_ref {
					FnBodyRef::Expr(e) => self.collect_expr(e, child, None),
					FnBodyRef::Stmts(s) => self.collect_fn_stmts(s, child),
				}
				self.cur_collect_lex = prev_lex;
			}
			Expression::CallExpression(call) => {
				self.collect_expr(&call.callee, plan_idx, None);
				for arg in &call.arguments {
					match arg {
						Argument::SpreadElement(sp) => {
							self.collect_expr(&sp.argument, plan_idx, None);
						}
						other => {
							if let Some(e) = other.as_expression() {
								self.collect_expr(e, plan_idx, None);
							}
						}
					}
				}
			}
			Expression::NewExpression(new_e) => {
				self.collect_expr(&new_e.callee, plan_idx, None);
				for arg in &new_e.arguments {
					match arg {
						Argument::SpreadElement(sp) => {
							self.collect_expr(&sp.argument, plan_idx, None);
						}
						other => {
							if let Some(e) = other.as_expression() {
								self.collect_expr(e, plan_idx, None);
							}
						}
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
					AssignmentTarget::PrivateFieldExpression(pe) => {
						self.collect_expr(&pe.object, plan_idx, None);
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
				SimpleAssignmentTarget::PrivateFieldExpression(pe) => {
					self.collect_expr(&pe.object, plan_idx, None);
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
			Expression::PrivateFieldExpression(pe) => {
				self.collect_expr(&pe.object, plan_idx, None);
			}
			Expression::ComputedMemberExpression(me) => {
				self.collect_expr(&me.object, plan_idx, None);
				self.collect_expr(&me.expression, plan_idx, None);
			}
			Expression::ObjectExpression(obj) => {
				for prop_kind in &obj.properties {
					match prop_kind {
						ObjectPropertyKind::ObjectProperty(prop) => {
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
						ObjectPropertyKind::SpreadProperty(sp) => {
							self.collect_expr(&sp.argument, plan_idx, None);
						}
					}
				}
			}
			Expression::ArrayExpression(arr) => {
				for el in &arr.elements {
					match el {
						ArrayExpressionElement::SpreadElement(sp) => {
							self.collect_expr(&sp.argument, plan_idx, None);
						}
						other => {
							if let Some(e) = other.as_expression() {
								self.collect_expr(e, plan_idx, None);
							}
						}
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
			Expression::TaggedTemplateExpression(tt) => {
				self.collect_expr(&tt.tag, plan_idx, None);
				for e in &tt.quasi.expressions {
					self.collect_expr(e, plan_idx, None);
				}
			}
			Expression::ClassExpression(cls) => {
				self.collect_class(cls, plan_idx, true);
			}
			Expression::AwaitExpression(aw) => {
				self.collect_expr(&aw.argument, plan_idx, None);
			}
			Expression::YieldExpression(y) => {
				if let Some(arg) = &y.argument {
					self.collect_expr(arg, plan_idx, None);
				}
			}
			Expression::ChainExpression(ch) => {
				if let Some(m) = ch.expression.as_member_expression() {
					self.collect_expr(m.object(), plan_idx, None);
					if let MemberExpression::ComputedMemberExpression(cm) = m {
						self.collect_expr(&cm.expression, plan_idx, None);
					}
				} else if let ChainElement::CallExpression(c) = &ch.expression {
					self.collect_expr(&c.callee, plan_idx, None);
					for arg in &c.arguments {
						if let Some(e) = arg.as_expression() {
							self.collect_expr(e, plan_idx, None);
						}
					}
				}
			}
			Expression::Identifier(id) if id.name.as_str() == "arguments" => {
				let mut cur = Some(plan_idx);
				while let Some(p) = cur {
					if !self.plans[p].is_arrow && self.plans[p].parent.is_some() {
						if !self.plans[p].params.iter().any(|x| x == "arguments") {
							self.plans[p].uses_arguments = true;
							self.ensure_slot(p, "arguments");
							if p != plan_idx {
								self.plans[p]
									.captured_by_child
									.insert("arguments".to_owned());
							}
						}
						break;
					}
					cur = self.plans[p].parent;
				}
			}
			Expression::ThisExpression(_) | Expression::Super(_) => {
				if self.plans[plan_idx].is_arrow {
					let mut cur = self.plans[plan_idx].parent;
					while let Some(p) = cur {
						if !self.plans[p].is_arrow || self.plans[p].parent.is_none() {
							self.ensure_slot(p, "\x01this");
							self.plans[p]
								.captured_by_child
								.insert("\x01this".to_owned());
							break;
						}
						cur = self.plans[p].parent;
					}
				}
			}
			Expression::NewTarget(_) => {
				let mut cur = Some(plan_idx);
				while let Some(p) = cur {
					if !self.plans[p].is_arrow || self.plans[p].parent.is_none() {
						self.ensure_slot(p, "\x01new_target");
						if p != plan_idx {
							self.plans[p]
								.captured_by_child
								.insert("\x01new_target".to_owned());
						}
						break;
					}
					cur = self.plans[p].parent;
				}
			}
			_ => {}
		}
	}

	fn collect_class(&mut self, cls: &'a Class<'a>, plan_idx: usize, is_expr: bool) {
		let class_name = cls
			.id
			.as_ref()
			.map(|id| id.name.as_str())
			.unwrap_or("<class>");
		if let Some(heritage) = &cls.heritage {
			self.collect_expr(&heritage.expression, plan_idx, None);
		}
		let super_slot_name = if cls.heritage.is_some() {
			let mut sname = String::with_capacity(17);
			sname.push_str("\x01super_");
			push_u32(&mut sname, cls.span.start);
			self.ensure_slot(plan_idx, &sname);
			self.plans[plan_idx]
				.captured_by_child
				.insert(sname.clone());
			Some(sname)
		} else {
			None
		};
		let prev_lex_for_cls = self.cur_collect_lex;
		if is_expr
			&& let Some(id) = &cls.id
		{
			let s_id = self.alloc_lex_scope(&[], &[id.name.as_str().to_owned()]);
			self.loop_span_to_lex
				.insert((cls.span.start, cls.span.end), s_id);
			self.cur_collect_lex = Some(s_id);
		}
		// Allocate a dedicated per-class private scope after evaluating `extends`
		// so subclass and superclass private identifiers (e.g. both minified to `#e`)
		// never collide, while nested classes and closures resolve lexically.
		let mut priv_names = HashSet::new();
		for elem in &cls.body.body {
			match elem {
				ClassElement::MethodDefinition(m) => {
					if !m.computed
						&& let PropertyKey::PrivateIdentifier(id) = &m.key
					{
						priv_names.insert(id.name.as_str().to_owned());
					}
				}
				ClassElement::PropertyDefinition(p) => {
					if !p.computed
						&& let PropertyKey::PrivateIdentifier(id) = &p.key
					{
						priv_names.insert(id.name.as_str().to_owned());
					}
				}
				ClassElement::AccessorProperty(a) => {
					if !a.computed
						&& let PropertyKey::PrivateIdentifier(id) = &a.key
					{
						priv_names.insert(id.name.as_str().to_owned());
					}
				}
				_ => {}
			}
		}
		let priv_scope_id = self.private_scopes.len();
		self.private_scopes.push(PrivateScope {
			parent: self.cur_collect_priv_scope,
			names: priv_names,
		});
		self.class_span_to_priv_scope
			.insert((cls.span.start, cls.span.end), priv_scope_id);
		let prev_priv_scope = self.cur_collect_priv_scope;
		self.cur_collect_priv_scope = Some(priv_scope_id);
		let mut ctor_plan_idx: Option<usize> = None;
		let mut inst_fields: Vec<&'a PropertyDefinition<'a>> = Vec::new();
		for elem in &cls.body.body {
			match elem {
				ClassElement::MethodDefinition(m) => {
					if m.computed
						&& let Some(k) = m.key.as_expression()
					{
						self.collect_expr(k, plan_idx, None);
					}
					let func = &m.value;
					let params = Self::extract_param_names(&func.params);
					let body_stmts = func
						.body
						.as_ref()
						.map(|b| b.statements.as_slice())
						.unwrap_or(&[]);
					let is_ctor = m.kind == MethodDefinitionKind::Constructor;
					let m_name = if is_ctor {
						class_name.to_owned()
					} else {
						match &m.key {
							PropertyKey::StaticIdentifier(id) => id.name.as_str().to_owned(),
							PropertyKey::PrivateIdentifier(id) => {
								let s = id.name.as_str();
								let mut out = String::with_capacity(s.len() + 1);
								out.push('#');
								out.push_str(s);
								out
							}
							_ => "<method>".to_owned(),
						}
					};
					let child = self.plan_function(
						func.span,
						FnBodyRef::Stmts(body_stmts),
						Some(plan_idx),
						m_name,
						params,
						false,
					);
					self.bind_rest_param(child, &func.params);
					if is_ctor {
						ctor_plan_idx = Some(child);
						if cls.heritage.is_some() {
							self.ensure_slot(child, "\x01new_target");
						}
					}
					self.plans[child].is_async = func.r#async;
					self.plans[child].is_generator = func.generator;
					self.plans[child].super_slot = super_slot_name.clone();
					self.plans[child].is_static_method = m.r#static;
					self.fn_span_to_plan
						.insert((func.span.start, func.span.end), child);
					let prev_lex = self.cur_collect_lex.take();
					self.collect_fn_stmts(body_stmts, child);
					self.cur_collect_lex = prev_lex;
				}
				ClassElement::PropertyDefinition(p) => {
					if p.r#static {
						if p.computed
							&& let Some(k) = p.key.as_expression()
						{
							self.collect_expr(k, plan_idx, None);
						}
						if let Some(val) = &p.value {
							self.collect_expr(val, plan_idx, None);
						}
					} else {
						inst_fields.push(p);
					}
				}
				ClassElement::StaticBlock(sb) => {
					self.collect_fn_stmts(&sb.body, plan_idx);
				}
				_ => {}
			}
		}
		let ctor_plan = match ctor_plan_idx {
			Some(idx) => idx,
			None => {
				// Synthesize a default empty constructor FunctionPlan keyed by class span
				let child = self.plan_function(
					cls.span,
					FnBodyRef::Stmts(&[]),
					Some(plan_idx),
					class_name.to_owned(),
					Vec::new(),
					false,
				);
				self.plans[child].is_default_derived_ctor = cls.heritage.is_some();
				if cls.heritage.is_some() {
					self.ensure_slot(child, "\x01new_target");
				}
				self.plans[child].super_slot = super_slot_name.clone();
				self.fn_span_to_plan
					.insert((cls.span.start, cls.span.end), child);
				child
			}
		};
		if cls.heritage.is_some() {
			self.ctor_has_super.insert(ctor_plan);
		}
		if !inst_fields.is_empty() {
			let prev_lex = self.cur_collect_lex.take();
			for p in &inst_fields {
				if p.computed
					&& let Some(k) = p.key.as_expression()
				{
					self.collect_expr(k, ctor_plan, None);
				}
				if let Some(val) = &p.value {
					self.collect_expr(val, ctor_plan, None);
				}
			}
			self.cur_collect_lex = prev_lex;
			self.ctor_inst_fields.insert(ctor_plan, inst_fields);
		}
		self.cur_collect_priv_scope = prev_priv_scope;
		self.cur_collect_lex = prev_lex_for_cls;
	}

	pub(super) fn resolve_private_key(&self, name: &str, mut scope: Option<usize>) -> String {
		while let Some(s_id) = scope {
			let ps = &self.private_scopes[s_id];
			if ps.names.contains(name) {
				let mut out = String::with_capacity(name.len() + 14);
				out.push_str("\x01#");
				push_u32(&mut out, s_id as u32);
				out.push('#');
				out.push_str(name);
				return out;
			}
			scope = ps.parent;
		}
		let mut out = String::with_capacity(name.len() + 2);
		out.push_str("\x01#");
		out.push_str(name);
		out
	}

	fn resolve_lex_only(&self, mut cur_lex: Option<usize>, name: &str) -> Option<(u32, u32)> {
		let mut depth = 0u32;
		while let Some(s_id) = cur_lex {
			if let Some(&slot) = self.lex_scopes[s_id].slots.get(name) {
				return Some((depth, slot));
			}
			cur_lex = self.lex_scopes[s_id].parent_lex;
			depth += 1;
		}
		None
	}

	fn lex_chain_depth(&self, mut cur_lex: Option<usize>) -> u32 {
		let mut depth = 0u32;
		while let Some(s_id) = cur_lex {
			depth += 1;
			cur_lex = self.lex_scopes[s_id].parent_lex;
		}
		depth
	}

	fn resolve_var(&self, plan_idx: usize, name: &str) -> Option<(u32, u32)> {
		self.resolve_var_with_renames(plan_idx, name, &[])
	}

	fn resolve_var_with_renames(
		&self,
		plan_idx: usize,
		name: &str,
		coro_renames: &[(String, String)],
	) -> Option<(u32, u32)> {
		let mut cur = Some(plan_idx);
		let mut depth = 0u32;
		let mut active_renames: &[(String, String)] = coro_renames;
		while let Some(idx) = cur {
			let lookup_name = active_renames
				.iter()
				.rev()
				.find(|(orig, _)| orig == name)
				.map(|(_, hidden)| hidden.as_str())
				.unwrap_or(name);
			if let Some(&slot) = self.plans[idx].slots.get(lookup_name) {
				return Some((depth, slot));
			}
			depth += 1;
			let mut lex = self.plans[idx].parent_lex;
			while let Some(s_id) = lex {
				if let Some(&slot) = self.lex_scopes[s_id].slots.get(name) {
					return Some((depth, slot));
				}
				depth += 1;
				lex = self.lex_scopes[s_id].parent_lex;
			}
			active_renames = &self.plans[idx].parent_coro_renames;
			cur = self.plans[idx].parent;
		}
		None
	}

	fn resolve_var_in_ctx(
		&self,
		plan_idx: usize,
		cur_lex: Option<usize>,
		name: &str,
	) -> Option<(u32, u32)> {
		self.resolve_var_in_ctx_renames(plan_idx, cur_lex, name, &[])
	}

	fn resolve_var_in_ctx_renames(
		&self,
		plan_idx: usize,
		cur_lex: Option<usize>,
		name: &str,
		coro_renames: &[(String, String)],
	) -> Option<(u32, u32)> {
		if let Some(hit) = self.resolve_lex_only(cur_lex, name) {
			return Some(hit);
		}
		let extra = self.lex_chain_depth(cur_lex);
		self.resolve_var_with_renames(plan_idx, name, coro_renames)
			.map(|(depth, slot)| (depth + extra, slot))
	}

	fn resolve_var_ctx(&self, ctx: &EmitCtx, name: &str) -> Option<(u32, u32)> {
		self.resolve_var_in_ctx_renames(ctx.plan_idx, ctx.cur_lex_scope, name, &ctx.coro_renames)
	}

	fn active_with_slots(&self, name: &str, ctx: &EmitCtx) -> Vec<String> {
		if ctx.with_slots.is_empty() || name.starts_with('\x01') {
			return Vec::new();
		}
		if self.resolve_lex_only(ctx.cur_lex_scope, name).is_some() {
			return Vec::new();
		}
		// Walk lexical/function environments from ctx.plan_idx outward; stop as soon as
		// either a function's own slots OR a function's enclosing_lex (named FunctionExpression,
		// named ClassExpression, or block LexScope) binds `name`.
		let mut allowed_plans = Vec::new();
		let mut cur = Some(ctx.plan_idx);
		while let Some(p) = cur {
			allowed_plans.push(p);
			if self.plans[p].slots.contains_key(name)
				|| self.resolve_lex_only(self.plans[p].parent_lex, name).is_some()
			{
				break;
			}
			cur = self.plans[p].parent;
		}
		ctx.with_slots
			.iter()
			.rev()
			.filter(|(wp, _)| allowed_plans.contains(wp))
			.map(|(_, s)| s.clone())
			.collect()
	}

	fn get_promoted_local(&self, ctx: &EmitCtx, name: &str) -> Option<(PromotedSlotKind, u32)> {
		if !self.active_with_slots(name, ctx).is_empty() {
			return None;
		}
		if self.resolve_lex_only(ctx.cur_lex_scope, name).is_some() {
			return None;
		}
		ctx.promoted_locals.get(name).copied()
	}

	fn resolve_var_owner(&self, plan_idx: usize, name: &str) -> Option<usize> {
		let mut cur = Some(plan_idx);
		while let Some(idx) = cur {
			if self.plans[idx].slots.contains_key(name) {
				return Some(idx);
			}
			let mut lex = self.plans[idx].parent_lex;
			while let Some(s_id) = lex {
				if self.lex_scopes[s_id].slots.contains_key(name) {
					return None;
				}
				lex = self.lex_scopes[s_id].parent_lex;
			}
			cur = self.plans[idx].parent;
		}
		None
	}

	/// Resolve the lexical [[HomeObject]] superclass constructor slot for `super`
	/// inside a class method, constructor, or arrow function nested inside one.
	pub(super) fn resolve_super_slot(&self, plan_idx: usize) -> Option<(u32, u32, bool)> {
		self.resolve_super_slot_in_ctx(plan_idx, None)
	}

	fn resolve_super_slot_in_ctx(
		&self,
		plan_idx: usize,
		cur_lex: Option<usize>,
	) -> Option<(u32, u32, bool)> {
		let mut cur = Some(plan_idx);
		while let Some(idx) = cur {
			if let Some(ref sname) = self.plans[idx].super_slot {
				let is_static = self.plans[idx].is_static_method;
				return self
					.resolve_var_in_ctx(plan_idx, cur_lex, sname)
					.map(|(depth, slot)| (depth, slot, is_static));
			}
			if !self.plans[idx].is_arrow {
				return None;
			}
			cur = self.plans[idx].parent;
		}
		None
	}

	fn is_exact_i32_literal(expr: &Expression<'_>) -> Option<i32> {
		match expr {
			Expression::ParenthesizedExpression(p) => Self::is_exact_i32_literal(&p.expression),
			Expression::NumericLiteral(n) => {
				let v = n.value;
				if v.is_finite()
					&& v.fract() == 0.0
					&& v >= i32::MIN as f64
					&& v <= i32::MAX as f64
				{
					// Reject -0.0 so Object.is(-0, 0) / division sign is preserved
					if v == 0.0 && v.is_sign_negative() {
						return None;
					}
					Some(v as i32)
				} else {
					None
				}
			}
			Expression::UnaryExpression(u) if u.operator == UnaryOperator::UnaryNegation => {
				Self::is_exact_i32_literal(&u.argument).and_then(|v| v.checked_neg())
			}
			_ => None,
		}
	}

	fn js_to_i32_const(v: f64) -> i32 {
		if !v.is_finite() || v == 0.0 {
			return 0;
		}
		let t = v.trunc();
		let rem = t.rem_euclid(4294967296.0);
		(rem as u32) as i32
	}

	fn analyze_slot_promotions(&mut self) {
		// Pass 1: mark variables captured by nested descendant functions
		fn collect_param_default_refs<'a>(pat: &'a BindingPattern<'a>, refs: &mut Vec<String>) {
			match pat {
				BindingPattern::AssignmentPattern(ap) => {
					collect_param_default_refs(&ap.left, refs);
					Compiler::collect_direct_ident_refs_expr(&ap.right, refs);
				}
				BindingPattern::ObjectPattern(op) => {
					for prop in &op.properties {
						if prop.computed
							&& let Some(k) = prop.key.as_expression()
						{
							Compiler::collect_direct_ident_refs_expr(k, refs);
						}
						collect_param_default_refs(&prop.value, refs);
					}
					if let Some(rest) = &op.rest {
						collect_param_default_refs(&rest.argument, refs);
					}
				}
				BindingPattern::ArrayPattern(ap) => {
					for el in ap.elements.iter().flatten() {
						collect_param_default_refs(el, refs);
					}
					if let Some(rest) = &ap.rest {
						collect_param_default_refs(&rest.argument, refs);
					}
				}
				BindingPattern::BindingIdentifier(_) => {}
			}
		}
		let plan_count = self.plans.len();
		for plan_idx in 0..plan_count {
			let body = self.fn_bodies_ast[plan_idx];
			let mut refs = Vec::new();
			if let Some(params) = self.fn_params_ast[plan_idx] {
				for item in &params.items {
					collect_param_default_refs(&item.pattern, &mut refs);
					if let Some(init) = &item.initializer {
						Compiler::collect_direct_ident_refs_expr(init, &mut refs);
					}
				}
			}
			match body {
				FnBodyRef::Stmts(stmts) => Self::collect_direct_ident_refs_stmts(stmts, &mut refs),
				FnBodyRef::Expr(e) => Self::collect_direct_ident_refs_expr(e, &mut refs),
			}
			for name in refs {
				if let Some(owner) = self.resolve_var_owner(plan_idx, &name)
					&& owner != plan_idx
				{
					self.plans[owner].captured_by_child.insert(name);
				}
			}
		}

		// Pass 2: for each function plan, prove I32 and F64 local slot promotions
		for plan_idx in 0..plan_count {
			if self.plans[plan_idx].is_async || self.plans[plan_idx].is_generator {
				continue;
			}
			let body = self.fn_bodies_ast[plan_idx];
			let FnBodyRef::Stmts(stmts) = body else {
				continue;
			};

			let mut excluded: HashSet<String> = self.plans[plan_idx].captured_by_child.clone();
			for p in &self.plans[plan_idx].params {
				excluded.insert(p.clone());
			}
			if self.plans[plan_idx].has_complex_params
				&& let Some(params) = self.fn_params_ast[plan_idx]
			{
				let mut names = Vec::new();
				for item in &params.items {
					Self::collect_binding_names(&item.pattern, &mut names);
				}
				for n in names {
					excluded.insert(n);
				}
			}
			if let Some(rest) = &self.plans[plan_idx].rest_param {
				excluded.insert(rest.clone());
			}
			if self.plans[plan_idx].uses_arguments {
				excluded.insert("arguments".to_owned());
			}
			for (h, _) in &self.plans[plan_idx].hoisted_fns {
				excluded.insert(h.clone());
			}
			if let Some(self_name) = &self.plans[plan_idx].self_name {
				excluded.insert(self_name.clone());
			}

			#[derive(Default)]
			struct VarWriteInfo<'a> {
				decl_count: u32,
				has_uninit_decl: bool,
				canonical_for_count: u32,
				assigns: Vec<&'a Expression<'a>>,
				compounds: Vec<(AssignmentOperator, &'a Expression<'a>)>,
				updates: u32,
			}

			fn visit_stmts<'a>(stmts: &'a [Statement<'a>], info: &mut HashMap<&'a str, VarWriteInfo<'a>>) {
				for s in stmts {
					visit_stmt(s, info);
				}
			}

			fn match_canonical_for<'a>(f: &'a ForStatement<'a>) -> Option<(&'a str, bool)> {
				// for (let i = start; i < bound | i <= bound; i++ | ++i | i += 1 | i = i + 1)
				let init = f.init.as_ref()?;
				let ForStatementInit::VariableDeclaration(decl) = init else {
					return None;
				};
				if decl.declarations.len() != 1 {
					return None;
				}
				let d = &decl.declarations[0];
				let BindingPattern::BindingIdentifier(id) = &d.id else {
					return None;
				};
				let name = id.name.as_str();
				let init_expr = d.init.as_ref()?;
				let start = Compiler::is_exact_i32_literal(init_expr)?;
				let test = f.test.as_ref()?;
				let Expression::BinaryExpression(b) = test else {
					return None;
				};
				let Expression::Identifier(tid) = &b.left else {
					return None;
				};
				if tid.name.as_str() != name {
					return None;
				}
				let bound = Compiler::is_exact_i32_literal(&b.right)?;
				let update = f.update.as_ref()?;

				// Ascending: start >= 0, i < bound (bound <= i32::MAX) or i <= bound (bound < i32::MAX)
				let is_inc = match update {
					Expression::UpdateExpression(u) => {
						u.operator == UpdateOperator::Increment
							&& matches!(&u.argument, SimpleAssignmentTarget::AssignmentTargetIdentifier(uid) if uid.name.as_str() == name)
					}
					Expression::AssignmentExpression(a) => {
						let target_ok = matches!(&a.left, AssignmentTarget::AssignmentTargetIdentifier(aid) if aid.name.as_str() == name);
						if !target_ok {
							false
						} else if a.operator == AssignmentOperator::Addition {
							Compiler::is_exact_i32_literal(&a.right) == Some(1)
						} else if a.operator == AssignmentOperator::Assign {
							if let Expression::BinaryExpression(ab) = &a.right {
								ab.operator == BinaryOperator::Addition
									&& matches!(&ab.left, Expression::Identifier(lid) if lid.name.as_str() == name)
									&& Compiler::is_exact_i32_literal(&ab.right) == Some(1)
							} else {
								false
							}
						} else {
							false
						}
					}
					_ => false,
				};
				if is_inc
					&& start >= 0
					&& matches!(
						b.operator,
						BinaryOperator::LessThan | BinaryOperator::LessEqualThan
					) && (b.operator == BinaryOperator::LessThan || bound < i32::MAX)
				{
					return Some((name, true));
				}

				// Descending: i-- with i > bound (bound >= i32::MIN + 1) or i >= bound (bound > i32::MIN)
				let is_dec = match update {
					Expression::UpdateExpression(u) => {
						u.operator == UpdateOperator::Decrement
							&& matches!(&u.argument, SimpleAssignmentTarget::AssignmentTargetIdentifier(uid) if uid.name.as_str() == name)
					}
					_ => false,
				};
				if is_dec
					&& matches!(
						b.operator,
						BinaryOperator::GreaterThan | BinaryOperator::GreaterEqualThan
					) && bound > i32::MIN
				{
					return Some((name, false));
				}
				None
			}

			fn mark_binding_unknown<'a>(
				pat: &'a BindingPattern<'a>,
				info: &mut HashMap<&'a str, VarWriteInfo<'a>>,
			) {
				match pat {
					BindingPattern::BindingIdentifier(id) => {
						let e = info.entry(id.name.as_str()).or_default();
						e.decl_count += 1;
						e.has_uninit_decl = true;
					}
					BindingPattern::AssignmentPattern(ap) => {
						mark_binding_unknown(&ap.left, info);
						visit_expr(&ap.right, info);
					}
					BindingPattern::ArrayPattern(ap) => {
						for el in ap.elements.iter().flatten() {
							mark_binding_unknown(el, info);
						}
						if let Some(rest) = &ap.rest {
							mark_binding_unknown(&rest.argument, info);
						}
					}
					BindingPattern::ObjectPattern(op) => {
						for prop in &op.properties {
							if prop.computed
								&& let Some(k) = prop.key.as_expression()
							{
								visit_expr(k, info);
							}
							mark_binding_unknown(&prop.value, info);
						}
						if let Some(rest) = &op.rest {
							mark_binding_unknown(&rest.argument, info);
						}
					}
				}
			}

			fn mark_assign_target_unknown<'a>(
				target: &'a AssignmentTarget<'a>,
				info: &mut HashMap<&'a str, VarWriteInfo<'a>>,
			) {
				match target {
					AssignmentTarget::AssignmentTargetIdentifier(id) => {
						info.entry(id.name.as_str())
							.or_default()
							.has_uninit_decl = true;
					}
					AssignmentTarget::StaticMemberExpression(me) => {
						visit_expr(&me.object, info);
					}
					AssignmentTarget::ComputedMemberExpression(me) => {
						visit_expr(&me.object, info);
						visit_expr(&me.expression, info);
					}
					AssignmentTarget::PrivateFieldExpression(pe) => {
						visit_expr(&pe.object, info);
					}
					AssignmentTarget::TSAsExpression(e) => visit_expr(&e.expression, info),
					AssignmentTarget::TSSatisfiesExpression(e) => visit_expr(&e.expression, info),
					AssignmentTarget::TSNonNullExpression(e) => visit_expr(&e.expression, info),
					AssignmentTarget::TSTypeAssertion(e) => visit_expr(&e.expression, info),
					AssignmentTarget::ArrayAssignmentTarget(arr) => {
						for el in arr.elements.iter().flatten() {
							mark_assign_target_maybe_default_unknown(el, info);
						}
						if let Some(rest) = &arr.rest {
							mark_assign_target_unknown(&rest.target, info);
						}
					}
					AssignmentTarget::ObjectAssignmentTarget(obj) => {
						for prop in &obj.properties {
							match prop {
								AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(p) => {
									info.entry(p.binding.name.as_str())
										.or_default()
										.has_uninit_decl = true;
									if let Some(init) = &p.init {
										visit_expr(init, info);
									}
								}
								AssignmentTargetProperty::AssignmentTargetPropertyProperty(p) => {
									if p.computed
										&& let Some(k) = p.name.as_expression()
									{
										visit_expr(k, info);
									}
									mark_assign_target_maybe_default_unknown(&p.binding, info);
								}
							}
						}
						if let Some(rest) = &obj.rest {
							mark_assign_target_unknown(&rest.target, info);
						}
					}
				}
			}

			fn mark_assign_target_maybe_default_unknown<'a>(
				target: &'a AssignmentTargetMaybeDefault<'a>,
				info: &mut HashMap<&'a str, VarWriteInfo<'a>>,
			) {
				match target {
					AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(wd) => {
						mark_assign_target_unknown(&wd.binding, info);
						visit_expr(&wd.init, info);
					}
					other => {
						if let Some(at) = other.as_assignment_target() {
							mark_assign_target_unknown(at, info);
						}
					}
				}
			}

			fn visit_stmt<'a>(stmt: &'a Statement<'a>, info: &mut HashMap<&'a str, VarWriteInfo<'a>>) {
				match stmt {
					Statement::VariableDeclaration(decl) => {
						for d in &decl.declarations {
							if let BindingPattern::BindingIdentifier(id) = &d.id {
								let e = info.entry(id.name.as_str()).or_default();
								e.decl_count += 1;
								if let Some(init) = &d.init {
									e.assigns.push(init);
									visit_expr(init, info);
								} else {
									e.has_uninit_decl = true;
								}
							} else {
								mark_binding_unknown(&d.id, info);
								if let Some(init) = &d.init {
									visit_expr(init, info);
								}
							}
						}
					}
					Statement::ClassDeclaration(c) => {
						if let Some(id) = &c.id {
							let e = info.entry(id.name.as_str()).or_default();
							e.decl_count += 1;
							e.has_uninit_decl = true;
						}
					}
					Statement::FunctionDeclaration(f) => {
						if let Some(id) = &f.id {
							let e = info.entry(id.name.as_str()).or_default();
							e.decl_count += 1;
							e.has_uninit_decl = true;
						}
					}
					Statement::BlockStatement(b) => visit_stmts(&b.body, info),
					Statement::IfStatement(i) => {
						visit_expr(&i.test, info);
						visit_stmt(&i.consequent, info);
						if let Some(alt) = &i.alternate {
							visit_stmt(alt, info);
						}
					}
					Statement::WhileStatement(w) => {
						visit_expr(&w.test, info);
						visit_stmt(&w.body, info);
					}
					Statement::ForStatement(f) => {
						if let Some((loop_var, _)) = match_canonical_for(f) {
							let e = info.entry(loop_var).or_default();
							e.decl_count += 1;
							e.canonical_for_count += 1;
							// Only visit body (init/test/update are canonical for loop_var)
							visit_stmt(&f.body, info);
						} else {
							if let Some(init) = &f.init {
								match init {
									ForStatementInit::VariableDeclaration(decl) => {
										for d in &decl.declarations {
											if let BindingPattern::BindingIdentifier(id) = &d.id {
												let e = info.entry(id.name.as_str()).or_default();
												e.decl_count += 1;
												if let Some(init_e) = &d.init {
													e.assigns.push(init_e);
													visit_expr(init_e, info);
												} else {
													e.has_uninit_decl = true;
												}
											} else {
												mark_binding_unknown(&d.id, info);
												if let Some(init_e) = &d.init {
													visit_expr(init_e, info);
												}
											}
										}
									}
									_ => {
										if let Some(e) = init.as_expression() {
											visit_expr(e, info);
										}
									}
								}
							}
							if let Some(t) = &f.test {
								visit_expr(t, info);
							}
							if let Some(u) = &f.update {
								visit_expr(u, info);
							}
							visit_stmt(&f.body, info);
						}
					}
					Statement::ReturnStatement(r) => {
						if let Some(a) = &r.argument {
							visit_expr(a, info);
						}
					}
					Statement::ThrowStatement(t) => visit_expr(&t.argument, info),
					Statement::ExpressionStatement(e) => visit_expr(&e.expression, info),
					Statement::DoWhileStatement(dw) => {
						visit_stmt(&dw.body, info);
						visit_expr(&dw.test, info);
					}
					Statement::ForOfStatement(fo) => {
						if let ForStatementLeft::VariableDeclaration(decl) = &fo.left {
							for d in &decl.declarations {
								mark_binding_unknown(&d.id, info);
								if let Some(init) = &d.init {
									visit_expr(init, info);
								}
							}
						} else if let Some(at) = fo.left.as_assignment_target() {
							mark_assign_target_unknown(at, info);
						}
						visit_expr(&fo.right, info);
						visit_stmt(&fo.body, info);
					}
					Statement::ForInStatement(fi) => {
						if let ForStatementLeft::VariableDeclaration(decl) = &fi.left {
							for d in &decl.declarations {
								mark_binding_unknown(&d.id, info);
								if let Some(init) = &d.init {
									visit_expr(init, info);
								}
							}
						} else if let Some(at) = fi.left.as_assignment_target() {
							mark_assign_target_unknown(at, info);
						}
						visit_expr(&fi.right, info);
						visit_stmt(&fi.body, info);
					}
					Statement::TryStatement(tr) => {
						visit_stmts(&tr.block.body, info);
						if let Some(h) = &tr.handler {
							if let Some(p) = &h.param {
								mark_binding_unknown(&p.pattern, info);
							}
							visit_stmts(&h.body.body, info);
						}
						if let Some(f) = &tr.finalizer {
							visit_stmts(&f.body, info);
						}
					}
					Statement::SwitchStatement(sw) => {
						visit_expr(&sw.discriminant, info);
						for c in &sw.cases {
							if let Some(t) = &c.test {
								visit_expr(t, info);
							}
							visit_stmts(&c.consequent, info);
						}
					}
					Statement::LabeledStatement(ls) => visit_stmt(&ls.body, info),
					_ => {}
				}
			}

			fn visit_expr<'a>(expr: &'a Expression<'a>, info: &mut HashMap<&'a str, VarWriteInfo<'a>>) {
				match expr {
					Expression::ParenthesizedExpression(p) => visit_expr(&p.expression, info),
					Expression::FunctionExpression(_) | Expression::ArrowFunctionExpression(_) => {}
					Expression::AssignmentExpression(a) => {
						match &a.left {
							AssignmentTarget::AssignmentTargetIdentifier(id) => {
								let e = info.entry(id.name.as_str()).or_default();
								if a.operator == AssignmentOperator::Assign {
									e.assigns.push(&a.right);
								} else {
									e.compounds.push((a.operator, &a.right));
								}
							}
							other => {
								mark_assign_target_unknown(other, info);
							}
						}
						visit_expr(&a.right, info);
					}
					Expression::UpdateExpression(u) => match &u.argument {
						SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
							info.entry(id.name.as_str()).or_default().updates += 1;
						}
						SimpleAssignmentTarget::StaticMemberExpression(me) => {
							visit_expr(&me.object, info);
						}
						SimpleAssignmentTarget::PrivateFieldExpression(pe) => {
							visit_expr(&pe.object, info);
						}
						SimpleAssignmentTarget::ComputedMemberExpression(me) => {
							visit_expr(&me.object, info);
							visit_expr(&me.expression, info);
						}
						_ => {}
					},
					Expression::BinaryExpression(b) => {
						visit_expr(&b.left, info);
						visit_expr(&b.right, info);
					}
					Expression::LogicalExpression(l) => {
						visit_expr(&l.left, info);
						visit_expr(&l.right, info);
					}
					Expression::UnaryExpression(u) => visit_expr(&u.argument, info),
					Expression::ConditionalExpression(c) => {
						visit_expr(&c.test, info);
						visit_expr(&c.consequent, info);
						visit_expr(&c.alternate, info);
					}
					Expression::CallExpression(c) => {
						visit_expr(&c.callee, info);
						for arg in &c.arguments {
							match arg {
								Argument::SpreadElement(sp) => visit_expr(&sp.argument, info),
								other => {
									if let Some(e) = other.as_expression() {
										visit_expr(e, info);
									}
								}
							}
						}
					}
					Expression::NewExpression(n) => {
						visit_expr(&n.callee, info);
						for arg in &n.arguments {
							match arg {
								Argument::SpreadElement(sp) => visit_expr(&sp.argument, info),
								other => {
									if let Some(e) = other.as_expression() {
										visit_expr(e, info);
									}
								}
							}
						}
					}
					Expression::StaticMemberExpression(me) => visit_expr(&me.object, info),
					Expression::PrivateFieldExpression(pe) => visit_expr(&pe.object, info),
					Expression::ComputedMemberExpression(me) => {
						visit_expr(&me.object, info);
						visit_expr(&me.expression, info);
					}
					Expression::ObjectExpression(o) => {
						for p in &o.properties {
							match p {
								ObjectPropertyKind::ObjectProperty(prop) => {
									if prop.computed
										&& let Some(k) = prop.key.as_expression()
									{
										visit_expr(k, info);
									}
									visit_expr(&prop.value, info);
								}
								ObjectPropertyKind::SpreadProperty(sp) => {
									visit_expr(&sp.argument, info);
								}
							}
						}
					}
					Expression::ArrayExpression(a) => {
						for el in &a.elements {
							match el {
								ArrayExpressionElement::SpreadElement(sp) => {
									visit_expr(&sp.argument, info);
								}
								other => {
									if let Some(e) = other.as_expression() {
										visit_expr(e, info);
									}
								}
							}
						}
					}
					Expression::SequenceExpression(s) => {
						for e in &s.expressions {
							visit_expr(e, info);
						}
					}
					Expression::TemplateLiteral(t) => {
						for e in &t.expressions {
							visit_expr(e, info);
						}
					}
					Expression::TaggedTemplateExpression(t) => {
						visit_expr(&t.tag, info);
						for e in &t.quasi.expressions {
							visit_expr(e, info);
						}
					}
					Expression::ChainExpression(c) => match &c.expression {
						ChainElement::CallExpression(ce) => {
							visit_expr(&ce.callee, info);
							for arg in &ce.arguments {
								match arg {
									Argument::SpreadElement(sp) => visit_expr(&sp.argument, info),
									other => {
										if let Some(e) = other.as_expression() {
											visit_expr(e, info);
										}
									}
								}
							}
						}
						ChainElement::StaticMemberExpression(me) => visit_expr(&me.object, info),
						ChainElement::ComputedMemberExpression(me) => {
							visit_expr(&me.object, info);
							visit_expr(&me.expression, info);
						}
						ChainElement::PrivateFieldExpression(pe) => visit_expr(&pe.object, info),
						ChainElement::TSNonNullExpression(ne) => visit_expr(&ne.expression, info),
					},
					Expression::AwaitExpression(a) => visit_expr(&a.argument, info),
					Expression::YieldExpression(y) => {
						if let Some(arg) = &y.argument {
							visit_expr(arg, info);
						}
					}
					Expression::ImportExpression(im) => {
						visit_expr(&im.source, info);
						if let Some(opts) = &im.options {
							visit_expr(opts, info);
						}
					}
					_ => {}
				}
			}

			let mut info: HashMap<&'a str, VarWriteInfo<'a>> = HashMap::new();
			visit_stmts(stmts, &mut info);

			let mut promoted: HashMap<String, PromotedSlotKind> = HashMap::new();
			for _iter in 0..4 {
				let mut changed = false;
				for (&name, wi) in &info {
					if excluded.contains(name) || !self.plans[plan_idx].slots.contains_key(name) {
						continue;
					}
					if wi.decl_count == 0 || wi.has_uninit_decl {
						continue;
					}
					if promoted.get(name) == Some(&PromotedSlotKind::I32) {
						continue;
					}

					// Check I32 eligibility
					let all_i32_compounds = wi.compounds.iter().all(|(op, _)| {
						matches!(
							op,
							AssignmentOperator::BitwiseAnd
								| AssignmentOperator::BitwiseOR
								| AssignmentOperator::BitwiseXOR
								| AssignmentOperator::ShiftLeft
								| AssignmentOperator::ShiftRight
						)
					});
					let all_i32_assigns = wi
						.assigns
						.iter()
						.all(|e| Self::is_known_i32_expr_with(e, &promoted));
					if wi.updates == 0
						&& all_i32_compounds
						&& all_i32_assigns
						&& (wi.canonical_for_count > 0 || !wi.assigns.is_empty())
					{
						promoted.insert(name.to_owned(), PromotedSlotKind::I32);
						changed = true;
						continue;
					}

					if promoted.contains_key(name) {
						continue;
					}

					// Check F64 eligibility (allowing self-referential inductive updates
					// like `let s = 0; s = s + i;` when initial value is numeric)
					let has_num_init = wi
						.assigns
						.first()
						.is_some_and(|e| Self::is_known_numeric_expr_with(e, &promoted, None, &self.inlineable_fns, plan_idx));
					let all_num_assigns = wi
						.assigns
						.iter()
						.all(|e| Self::is_known_numeric_expr_with(e, &promoted, Some(name), &self.inlineable_fns, plan_idx));
					let all_num_compounds = wi.compounds.iter().all(|(op, e)| {
						*op != AssignmentOperator::Addition
							|| Self::is_known_numeric_expr_with(e, &promoted, Some(name), &self.inlineable_fns, plan_idx)
					});
					if has_num_init && all_num_assigns && all_num_compounds {
						promoted.insert(name.to_owned(), PromotedSlotKind::F64);
						changed = true;
						continue;
					}

					// Check StringBuilder eligibility: initialized to string literal,
					// only mutated via `s = s + ...` or `s += ...` (copy-on-write on escaping reads).
					let is_str_builder_assign = |e: &Expression<'_>| -> bool {
						match e {
							Expression::StringLiteral(_) => true,
							Expression::BinaryExpression(b) if b.operator == BinaryOperator::Addition => {
								let mut cur = &b.left;
								while let Expression::BinaryExpression(lb) = cur {
									if lb.operator == BinaryOperator::Addition {
										cur = &lb.left;
									} else {
										break;
									}
								}
								matches!(cur, Expression::Identifier(id) if id.name.as_str() == name)
							}
							_ => false,
						}
					};
					let has_str_init = wi
						.assigns
						.first()
						.is_some_and(|e| matches!(e, Expression::StringLiteral(_)));
					let has_str_append = wi.assigns.iter().skip(1).any(|e| {
						matches!(e, Expression::BinaryExpression(b) if b.operator == BinaryOperator::Addition)
					}) || !wi.compounds.is_empty();
					if wi.updates == 0
						&& wi.canonical_for_count == 0
						&& has_str_init
						&& has_str_append
						&& wi.assigns.iter().all(|e| is_str_builder_assign(e))
						&& wi
							.compounds
							.iter()
							.all(|(op, _)| *op == AssignmentOperator::Addition)
					{
						promoted.insert(name.to_owned(), PromotedSlotKind::StringBuilder);
						changed = true;
					}
				}
				if !changed {
					break;
				}
			}

			self.plans[plan_idx].promoted_slots = promoted;
		}
	}

	fn analyze_inlineable_functions(&mut self) {
		// Detect small, non-recursive, single-return leaf FunctionDeclarations
		// whose bodies only reference their own parameters (pure expression helpers).
		let plan_count = self.plans.len();
		for parent_idx in 0..plan_count {
			let hoisted: Vec<(String, u32)> = self.plans[parent_idx].hoisted_fns.clone();
			for (fn_name, table_idx) in hoisted {
				let Some(child_idx) = self.plans.iter().position(|p| p.table_idx == table_idx) else {
					continue;
				};
				if self.plans[child_idx].has_child_fns
					|| self.plans[child_idx].is_async
					|| self.plans[child_idx].is_generator
					|| self.plans[child_idx].has_complex_params
					|| self.plans[child_idx].rest_param.is_some()
					|| self.plans[child_idx].uses_arguments
					|| self.plans[child_idx].self_name.is_some()
					|| self.plans[child_idx].params.len() > MAX_CLOSURE_ARGS
				{
					continue;
				}
				let ret_expr = match self.fn_bodies_ast[child_idx] {
					FnBodyRef::Expr(e) => e,
					FnBodyRef::Stmts(stmts) if stmts.len() == 1 => {
						if let Statement::ReturnStatement(r) = &stmts[0]
							&& let Some(arg) = &r.argument
						{
							arg
						} else {
							continue;
						}
					}
					_ => continue,
				};
				let param_set: HashSet<&str> = self.plans[child_idx]
					.params
					.iter()
					.map(|s| s.as_str())
					.collect();
				let mut node_count = 0usize;
				if Self::is_inlineable_expr(ret_expr, &param_set, &mut node_count)
					&& node_count <= 16
				{
					self.inlineable_fns.entry(parent_idx).or_default().insert(fn_name, child_idx);
				}
			}
		}
	}

	fn is_inlineable_expr(
		expr: &Expression<'_>,
		params: &HashSet<&str>,
		count: &mut usize,
	) -> bool {
		*count += 1;
		if *count > 16 {
			return false;
		}
		match expr {
			Expression::ParenthesizedExpression(p) => {
				Self::is_inlineable_expr(&p.expression, params, count)
			}
			Expression::NumericLiteral(_)
			| Expression::BooleanLiteral(_)
			| Expression::StringLiteral(_)
			| Expression::NullLiteral(_) => true,
			Expression::Identifier(id) => params.contains(id.name.as_str()),
			Expression::UnaryExpression(u) => Self::is_inlineable_expr(&u.argument, params, count),
			Expression::BinaryExpression(b) => {
				Self::is_inlineable_expr(&b.left, params, count)
					&& Self::is_inlineable_expr(&b.right, params, count)
			}
			Expression::ConditionalExpression(c) => {
				Self::is_inlineable_expr(&c.test, params, count)
					&& Self::is_inlineable_expr(&c.consequent, params, count)
					&& Self::is_inlineable_expr(&c.alternate, params, count)
			}
			_ => false,
		}
	}

	fn is_known_i32_expr_with(
		expr: &Expression<'_>,
		promoted: &HashMap<String, PromotedSlotKind>,
	) -> bool {
		match expr {
			Expression::ParenthesizedExpression(p) => {
				Self::is_known_i32_expr_with(&p.expression, promoted)
			}
			Expression::NumericLiteral(_) => Self::is_exact_i32_literal(expr).is_some(),
			Expression::Identifier(id) => {
				promoted.get(id.name.as_str()) == Some(&PromotedSlotKind::I32)
			}
			Expression::UnaryExpression(u) => {
				u.operator == UnaryOperator::BitwiseNot
					|| (u.operator == UnaryOperator::UnaryNegation
						&& Self::is_exact_i32_literal(expr).is_some())
			}
			Expression::BinaryExpression(b) => matches!(
				b.operator,
				BinaryOperator::BitwiseAnd
					| BinaryOperator::BitwiseOR
					| BinaryOperator::BitwiseXOR
					| BinaryOperator::ShiftLeft
					| BinaryOperator::ShiftRight
			),
			_ => false,
		}
	}

	fn is_known_numeric_expr_with(
		expr: &Expression<'_>,
		promoted: &HashMap<String, PromotedSlotKind>,
		self_name: Option<&str>,
		inlineable_fns: &HashMap<usize, HashMap<String, usize>>,
		plan_idx: usize,
	) -> bool {
		match expr {
			Expression::ParenthesizedExpression(p) => {
				Self::is_known_numeric_expr_with(&p.expression, promoted, self_name, inlineable_fns, plan_idx)
			}
			Expression::NumericLiteral(_) | Expression::UpdateExpression(_) => true,
			Expression::Identifier(id) => {
				if self_name == Some(id.name.as_str()) {
					return true;
				}
				matches!(
					promoted.get(id.name.as_str()),
					Some(PromotedSlotKind::I32 | PromotedSlotKind::F64)
				)
			}
			Expression::UnaryExpression(u) => matches!(
				u.operator,
				UnaryOperator::UnaryNegation
					| UnaryOperator::UnaryPlus
					| UnaryOperator::BitwiseNot
			),
			Expression::BinaryExpression(b) => match b.operator {
				BinaryOperator::Subtraction
				| BinaryOperator::Multiplication
				| BinaryOperator::Division
				| BinaryOperator::Remainder
				| BinaryOperator::BitwiseAnd
				| BinaryOperator::BitwiseOR
				| BinaryOperator::BitwiseXOR
				| BinaryOperator::ShiftLeft
				| BinaryOperator::ShiftRight
				| BinaryOperator::ShiftRightZeroFill => true,
				BinaryOperator::Addition => {
					Self::is_known_numeric_expr_with(&b.left, promoted, self_name, inlineable_fns, plan_idx)
						&& Self::is_known_numeric_expr_with(&b.right, promoted, self_name, inlineable_fns, plan_idx)
				}
				_ => false,
			},
			Expression::CallExpression(call) => {
				if let Expression::StaticMemberExpression(me) = &call.callee
					&& matches!(&me.object, Expression::Identifier(id) if id.name.as_str() == "Math")
					&& matches!(
						me.property.name.as_str(),
						"floor" | "ceil" | "abs" | "sqrt" | "min" | "max"
					) {
					return true;
				}
				if let Expression::Identifier(id) = &call.callee
					&& inlineable_fns
						.get(&plan_idx)
						.is_some_and(|m| m.contains_key(id.name.as_str()))
					&& call.arguments.iter().all(|a| {
						a.as_expression().is_some_and(|e| {
							Self::is_known_numeric_expr_with(e, promoted, self_name, inlineable_fns, plan_idx)
						})
					}) {
					return true;
				}
				false
			}
			_ => false,
		}
	}

	fn collect_direct_ident_refs_stmts(stmts: &[Statement<'_>], out: &mut Vec<String>) {
		for s in stmts {
			Self::collect_direct_ident_refs_stmt(s, out);
		}
	}

	fn collect_direct_ident_refs_stmt(stmt: &Statement<'_>, out: &mut Vec<String>) {
		match stmt {
			Statement::VariableDeclaration(decl) => {
				for d in &decl.declarations {
					if let Some(init) = &d.init {
						Self::collect_direct_ident_refs_expr(init, out);
					}
				}
			}
			Statement::BlockStatement(b) => Self::collect_direct_ident_refs_stmts(&b.body, out),
			Statement::IfStatement(i) => {
				Self::collect_direct_ident_refs_expr(&i.test, out);
				Self::collect_direct_ident_refs_stmt(&i.consequent, out);
				if let Some(alt) = &i.alternate {
					Self::collect_direct_ident_refs_stmt(alt, out);
				}
			}
			Statement::WhileStatement(w) => {
				Self::collect_direct_ident_refs_expr(&w.test, out);
				Self::collect_direct_ident_refs_stmt(&w.body, out);
			}
			Statement::ForStatement(f) => {
				if let Some(init) = &f.init {
					match init {
						ForStatementInit::VariableDeclaration(decl) => {
							for d in &decl.declarations {
								if let Some(e) = &d.init {
									Self::collect_direct_ident_refs_expr(e, out);
								}
							}
						}
						_ => {
							if let Some(e) = init.as_expression() {
								Self::collect_direct_ident_refs_expr(e, out);
							}
						}
					}
				}
				if let Some(t) = &f.test {
					Self::collect_direct_ident_refs_expr(t, out);
				}
				if let Some(u) = &f.update {
					Self::collect_direct_ident_refs_expr(u, out);
				}
				Self::collect_direct_ident_refs_stmt(&f.body, out);
			}
			Statement::ReturnStatement(r) => {
				if let Some(a) = &r.argument {
					Self::collect_direct_ident_refs_expr(a, out);
				}
			}
			Statement::ThrowStatement(t) => Self::collect_direct_ident_refs_expr(&t.argument, out),
			Statement::ExpressionStatement(e) => {
				Self::collect_direct_ident_refs_expr(&e.expression, out);
			}
			Statement::DoWhileStatement(dw) => {
				Self::collect_direct_ident_refs_stmt(&dw.body, out);
				Self::collect_direct_ident_refs_expr(&dw.test, out);
			}
			Statement::ForOfStatement(fo) => {
				Self::collect_direct_ident_refs_expr(&fo.right, out);
				Self::collect_direct_ident_refs_stmt(&fo.body, out);
			}
			Statement::ForInStatement(fi) => {
				Self::collect_direct_ident_refs_expr(&fi.right, out);
				Self::collect_direct_ident_refs_stmt(&fi.body, out);
			}
			Statement::TryStatement(tr) => {
				Self::collect_direct_ident_refs_stmts(&tr.block.body, out);
				if let Some(h) = &tr.handler {
					Self::collect_direct_ident_refs_stmts(&h.body.body, out);
				}
				if let Some(f) = &tr.finalizer {
					Self::collect_direct_ident_refs_stmts(&f.body, out);
				}
			}
			Statement::SwitchStatement(sw) => {
				Self::collect_direct_ident_refs_expr(&sw.discriminant, out);
				for c in &sw.cases {
					if let Some(t) = &c.test {
						Self::collect_direct_ident_refs_expr(t, out);
					}
					Self::collect_direct_ident_refs_stmts(&c.consequent, out);
				}
			}
			Statement::LabeledStatement(ls) => {
				Self::collect_direct_ident_refs_stmt(&ls.body, out);
			}
			_ => {}
		}
	}

	fn collect_direct_ident_refs_expr(expr: &Expression<'_>, out: &mut Vec<String>) {
		match expr {
			Expression::ParenthesizedExpression(p) => {
				Self::collect_direct_ident_refs_expr(&p.expression, out);
			}
			Expression::Identifier(id) => out.push(id.name.as_str().to_owned()),
			Expression::FunctionExpression(_) | Expression::ArrowFunctionExpression(_) => {}
			Expression::AssignmentExpression(a) => {
				match &a.left {
					AssignmentTarget::AssignmentTargetIdentifier(id) => {
						out.push(id.name.as_str().to_owned());
					}
					AssignmentTarget::StaticMemberExpression(me) => {
						Self::collect_direct_ident_refs_expr(&me.object, out);
					}
					AssignmentTarget::PrivateFieldExpression(pe) => {
						Self::collect_direct_ident_refs_expr(&pe.object, out);
					}
					AssignmentTarget::ComputedMemberExpression(me) => {
						Self::collect_direct_ident_refs_expr(&me.object, out);
						Self::collect_direct_ident_refs_expr(&me.expression, out);
					}
					_ => {}
				}
				Self::collect_direct_ident_refs_expr(&a.right, out);
			}
			Expression::UpdateExpression(u) => match &u.argument {
				SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
					out.push(id.name.as_str().to_owned());
				}
				SimpleAssignmentTarget::StaticMemberExpression(me) => {
					Self::collect_direct_ident_refs_expr(&me.object, out);
				}
				SimpleAssignmentTarget::PrivateFieldExpression(pe) => {
					Self::collect_direct_ident_refs_expr(&pe.object, out);
				}
				SimpleAssignmentTarget::ComputedMemberExpression(me) => {
					Self::collect_direct_ident_refs_expr(&me.object, out);
					Self::collect_direct_ident_refs_expr(&me.expression, out);
				}
				_ => {}
			},
			Expression::BinaryExpression(b) => {
				Self::collect_direct_ident_refs_expr(&b.left, out);
				Self::collect_direct_ident_refs_expr(&b.right, out);
			}
			Expression::LogicalExpression(l) => {
				Self::collect_direct_ident_refs_expr(&l.left, out);
				Self::collect_direct_ident_refs_expr(&l.right, out);
			}
			Expression::UnaryExpression(u) => {
				Self::collect_direct_ident_refs_expr(&u.argument, out);
			}
			Expression::ConditionalExpression(c) => {
				Self::collect_direct_ident_refs_expr(&c.test, out);
				Self::collect_direct_ident_refs_expr(&c.consequent, out);
				Self::collect_direct_ident_refs_expr(&c.alternate, out);
			}
			Expression::CallExpression(c) => {
				Self::collect_direct_ident_refs_expr(&c.callee, out);
				for arg in &c.arguments {
					match arg {
						Argument::SpreadElement(sp) => {
							Self::collect_direct_ident_refs_expr(&sp.argument, out);
						}
						other => {
							if let Some(e) = other.as_expression() {
								Self::collect_direct_ident_refs_expr(e, out);
							}
						}
					}
				}
			}
			Expression::NewExpression(n) => {
				Self::collect_direct_ident_refs_expr(&n.callee, out);
				for arg in &n.arguments {
					match arg {
						Argument::SpreadElement(sp) => {
							Self::collect_direct_ident_refs_expr(&sp.argument, out);
						}
						other => {
							if let Some(e) = other.as_expression() {
								Self::collect_direct_ident_refs_expr(e, out);
							}
						}
					}
				}
			}
			Expression::StaticMemberExpression(me) => {
				Self::collect_direct_ident_refs_expr(&me.object, out);
			}
			Expression::PrivateFieldExpression(pe) => {
				Self::collect_direct_ident_refs_expr(&pe.object, out);
			}
			Expression::ComputedMemberExpression(me) => {
				Self::collect_direct_ident_refs_expr(&me.object, out);
				Self::collect_direct_ident_refs_expr(&me.expression, out);
			}
			Expression::ObjectExpression(o) => {
				for p in &o.properties {
					match p {
						ObjectPropertyKind::ObjectProperty(prop) => {
							if prop.computed
								&& let Some(k) = prop.key.as_expression()
							{
								Self::collect_direct_ident_refs_expr(k, out);
							}
							Self::collect_direct_ident_refs_expr(&prop.value, out);
						}
						ObjectPropertyKind::SpreadProperty(sp) => {
							Self::collect_direct_ident_refs_expr(&sp.argument, out);
						}
					}
				}
			}
			Expression::ArrayExpression(a) => {
				for el in &a.elements {
					match el {
						ArrayExpressionElement::SpreadElement(sp) => {
							Self::collect_direct_ident_refs_expr(&sp.argument, out);
						}
						other => {
							if let Some(e) = other.as_expression() {
								Self::collect_direct_ident_refs_expr(e, out);
							}
						}
					}
				}
			}
			Expression::SequenceExpression(s) => {
				for e in &s.expressions {
					Self::collect_direct_ident_refs_expr(e, out);
				}
			}
			Expression::TemplateLiteral(t) => {
				for e in &t.expressions {
					Self::collect_direct_ident_refs_expr(e, out);
				}
			}
			Expression::TaggedTemplateExpression(tt) => {
				Self::collect_direct_ident_refs_expr(&tt.tag, out);
				for e in &tt.quasi.expressions {
					Self::collect_direct_ident_refs_expr(e, out);
				}
			}
			Expression::AwaitExpression(aw) => {
				Self::collect_direct_ident_refs_expr(&aw.argument, out);
			}
			Expression::YieldExpression(y) => {
				if let Some(arg) = &y.argument {
					Self::collect_direct_ident_refs_expr(arg, out);
				}
			}
			Expression::ChainExpression(ch) => {
				if let Some(e) = ch.expression.as_member_expression() {
					Self::collect_direct_ident_refs_expr(e.object(), out);
				} else if let ChainElement::CallExpression(c) = &ch.expression {
					Self::collect_direct_ident_refs_expr(&c.callee, out);
					for arg in &c.arguments {
						if let Some(e) = arg.as_expression() {
							Self::collect_direct_ident_refs_expr(e, out);
						}
					}
				}
			}
			Expression::TSAsExpression(ts) => {
				Self::collect_direct_ident_refs_expr(&ts.expression, out);
			}
			_ => {}
		}
	}

	// -----------------------------------------------------------------------
	// Runtime Helper Functions (Emitted directly in WASM)
	// -----------------------------------------------------------------------

	fn emit_runtime_helpers(&mut self) {
		// 1. __alloc(size: i32) -> i32
		// Real free-list allocator with 8-byte boundary tags, exact small bins
		// (16/32/64 bytes), doubly-linked large bin with first-fit + splitting,
		// and bump-heap fallback.
		{
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_size = 0;
			let l_req = cb.add_local(T_I32);
			let l_total = cb.add_local(T_I32);
			let l_hdr = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_next = cb.add_local(T_I32);
			let l_cur_bytes = cb.add_local(T_I32);
			let l_cur = cb.add_local(T_I32);
			let l_prev = cb.add_local(T_I32);
			let l_steps = cb.add_local(T_I32);
			let l_blk_total = cb.add_local(T_I32);
			let l_rem = cb.add_local(T_I32);
			let l_rem_hdr = cb.add_local(T_I32);

			// Align requested payload size up to 8, minimum 16 bytes
			cb.local_get(p_size)
				.i32_const(7)
				.op(OP_I32_ADD)
				.i32_const(-8)
				.op(OP_I32_AND)
				.local_tee(l_req);
			cb.i32_const(16).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(16).local_set(l_req);
			cb.end();

			// Exact small bins (16, 32, 64)
			cb.block(T_VOID);
			for (bin_size, bin_hdr) in [
				(16i32, HDR_FREE_HEAD_16),
				(32i32, HDR_FREE_HEAD_32),
				(64i32, HDR_FREE_HEAD_64),
			] {
				cb.local_get(l_req)
					.i32_const(bin_size)
					.op(OP_I32_LE_U)
					.if_(T_VOID);
				cb.i32_const(bin_hdr).i32_load(0).local_tee(l_ptr);
				cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
				// Pop head
				cb.i32_const(bin_hdr)
					.local_get(l_ptr)
					.i32_load(0)
					.i32_store(0);
				// Mark in-use in header and footer
				cb.local_get(l_ptr)
					.i32_const(8)
					.op(OP_I32_SUB)
					.local_tee(l_hdr);
				cb.i32_const((bin_size + 16) | 1).i32_store(0);
				cb.local_get(l_hdr)
					.i32_const(bin_size + 8)
					.op(OP_I32_ADD)
					.i32_const((bin_size + 16) | 1)
					.i32_store(0);
				cb.local_get(l_ptr).op(OP_RETURN);
				cb.end();
				// Bucket up to exact bin size so freed block returns to its bin,
				// then exit the chain so 16 does not cascade into 32 and 64.
				cb.i32_const(bin_size).local_set(l_req);
				cb.br(1);
				cb.end();
			}
			cb.end();

			// Total block size = header (8) + payload (l_req) + footer (8)
			cb.local_get(l_req)
				.i32_const(16)
				.op(OP_I32_ADD)
				.local_set(l_total);

			// Large/huge free-list first-fit scan (bounded to 64 nodes per bin).
			// Small-bin misses and LARGE misses fall back to HDR_FREE_HEAD_HUGE so
			// coalesced free runs are reused instead of ratcheting HDR_HEAP_PTR.
			let l_bin_hdr = cb.add_local(T_I32);
			let l_rem_bin = cb.add_local(T_I32);
			let l_attempt = cb.add_local(T_I32);
			cb.i32_const(0).local_set(l_attempt);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_total)
				.i32_const(4096)
				.op(OP_I32_GE_U)
				.local_get(l_attempt)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_I32_OR)
				.if_(T_I32);
			cb.i32_const(HDR_FREE_HEAD_HUGE);
			cb.else_();
			cb.i32_const(HDR_FREE_HEAD_LARGE);
			cb.end();
			cb.local_tee(l_bin_hdr).i32_load(0).local_set(l_cur);
			cb.i32_const(0).local_set(l_steps);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_cur).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_steps).i32_const(64).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_cur)
				.i32_const(8)
				.op(OP_I32_SUB)
				.local_tee(l_hdr)
				.i32_load(0)
				.local_tee(l_blk_total);
			cb.local_get(l_total).op(OP_I32_GE_U).if_(T_VOID);
			// Unlink l_cur from doubly-linked bin list
			cb.local_get(l_cur).i32_load(0).local_set(l_next);
			cb.local_get(l_cur).i32_load(4).local_set(l_prev);
			cb.local_get(l_prev).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_bin_hdr)
				.local_get(l_next)
				.i32_store(0);
			cb.else_();
			cb.local_get(l_prev).local_get(l_next).i32_store(0);
			cb.end();
			cb.local_get(l_next).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_next).local_get(l_prev).i32_store(4);
			cb.end();

			// Split block if remainder >= 96 bytes (so remainder stays in large/huge bin)
			cb.local_get(l_blk_total)
				.local_get(l_total)
				.op(OP_I32_SUB)
				.local_tee(l_rem);
			cb.i32_const(96).op(OP_I32_GE_U).if_(T_VOID);
			// Shrink allocated block to l_total
			cb.local_get(l_total).local_set(l_blk_total);
			cb.local_get(l_hdr)
				.local_get(l_total)
				.op(OP_I32_ADD)
				.local_tee(l_rem_hdr);
			cb.local_get(l_rem).i32_store(0);
			cb.local_get(l_rem_hdr).i32_const(ALLOC_MAGIC).i32_store(4);
			cb.local_get(l_rem_hdr)
				.local_get(l_rem)
				.op(OP_I32_ADD)
				.i32_const(8)
				.op(OP_I32_SUB)
				.local_get(l_rem)
				.i32_store(0);
			// Push remainder onto appropriate bin (huge if >= 4096, else large)
			cb.local_get(l_rem_hdr)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_set(l_ptr);
			cb.local_get(l_rem)
				.i32_const(4096)
				.op(OP_I32_GE_U)
				.if_(T_I32);
			cb.i32_const(HDR_FREE_HEAD_HUGE);
			cb.else_();
			cb.i32_const(HDR_FREE_HEAD_LARGE);
			cb.end();
			cb.local_tee(l_rem_bin).i32_load(0).local_set(l_next);
			cb.local_get(l_ptr).local_get(l_next).i32_store(0);
			cb.local_get(l_ptr).i32_const(0).i32_store(4);
			cb.local_get(l_next).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_next).local_get(l_ptr).i32_store(4);
			cb.end();
			cb.local_get(l_rem_bin)
				.local_get(l_ptr)
				.i32_store(0);
			cb.end();

			// Mark l_hdr in-use and return l_cur
			cb.local_get(l_hdr)
				.local_get(l_blk_total)
				.i32_const(1)
				.op(OP_I32_OR)
				.i32_store(0);
			cb.local_get(l_hdr)
				.local_get(l_blk_total)
				.op(OP_I32_ADD)
				.i32_const(8)
				.op(OP_I32_SUB)
				.local_get(l_blk_total)
				.i32_const(1)
				.op(OP_I32_OR)
				.i32_store(0);
			cb.local_get(l_cur).op(OP_RETURN);
			cb.end();
			cb.local_get(l_cur).i32_load(0).local_set(l_cur);
			cb.local_get(l_steps)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_steps);
			cb.br(0);
			cb.end().end();
			// If we scanned LARGE and missed, fall back to HUGE once.
			cb.local_get(l_bin_hdr)
				.i32_const(HDR_FREE_HEAD_LARGE)
				.op(OP_I32_EQ)
				.local_get(l_attempt)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_attempt);
			cb.br(1);
			cb.end();
			cb.end().end();

			// Bump fallback from HDR_HEAP_PTR
			cb.i32_const(HDR_HEAP_PTR).i32_load(0).local_tee(l_hdr);
			cb.local_get(l_total).op(OP_I32_ADD).local_set(l_next);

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
				.op(OP_MEMORY_GROW)
				.op(0x00)
				.i32_const(-1)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.op(OP_UNREACHABLE);
			cb.end();
			cb.end();

			cb.i32_const(HDR_HEAP_PTR).local_get(l_next).i32_store(0);
			// Write boundary tags (header + magic + footer)
			cb.local_get(l_hdr)
				.local_get(l_total)
				.i32_const(1)
				.op(OP_I32_OR)
				.i32_store(0);
			cb.local_get(l_hdr).i32_const(ALLOC_MAGIC).i32_store(4);
			cb.local_get(l_next)
				.i32_const(8)
				.op(OP_I32_SUB)
				.local_get(l_total)
				.i32_const(1)
				.op(OP_I32_OR)
				.i32_store(0);
			cb.local_get(l_hdr).i32_const(8).op(OP_I32_ADD);
			self.add_func(t, cb.encode_body());
		}

		// 1b. __free(ptr: i32) -> void
		// Returns block to exact small bin (16/32/64) or coalesces forward and
		// pushes to doubly-linked HDR_FREE_HEAD_LARGE.
		{
			let t = self.add_type(&[T_I32], &[]);
			let mut cb = CodeBuilder::new(1);
			let p_ptr = 0;
			let l_hdr = cb.add_local(T_I32);
			let l_size_flags = cb.add_local(T_I32);
			let l_total = cb.add_local(T_I32);
			let l_payload = cb.add_local(T_I32);
			let l_next_hdr = cb.add_local(T_I32);
			let l_next_sf = cb.add_local(T_I32);
			let l_next_ptr = cb.add_local(T_I32);
			let l_nn = cb.add_local(T_I32);
			let l_np = cb.add_local(T_I32);
			let l_head = cb.add_local(T_I32);

			// Ignore null, static strings, or pointers outside heap
			cb.local_get(p_ptr)
				.i32_const((STATIC_DATA_START + 8) as i32)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.op(OP_RETURN);
			cb.end();

			cb.local_get(p_ptr)
				.i32_const(8)
				.op(OP_I32_SUB)
				.local_tee(l_hdr);
			cb.i32_load(4)
				.i32_const(ALLOC_MAGIC)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.op(OP_RETURN);
			cb.end();

			cb.local_get(l_hdr).i32_load(0).local_tee(l_size_flags);
			cb.i32_const(1).op(OP_I32_AND).op(OP_I32_EQZ).if_(T_VOID);
			cb.op(OP_RETURN);
			cb.end();

			cb.local_get(l_size_flags)
				.i32_const(-8)
				.op(OP_I32_AND)
				.local_tee(l_total);
			cb.i32_const(16).op(OP_I32_SUB).local_set(l_payload);

			// Invalidate string cursor/length caches so reused heap addresses cannot alias.
			for cache_hdr in [904i32, 920, 936, 948, 964] {
				cb.i32_const(cache_hdr)
					.i32_load(0)
					.local_get(p_ptr)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.i32_const(cache_hdr).i32_const(0).i32_store(0);
				cb.end();
			}
			for own_hdr in [HDR_STR_OWN_0, HDR_STR_OWN_1, HDR_STR_OWN_2] {
				cb.i32_const(own_hdr)
					.i32_load(0)
					.i32_const(-2)
					.op(OP_I32_AND)
					.local_get(p_ptr)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.i32_const(own_hdr).i32_const(0).i32_store(0);
				cb.end();
			}

			// Mark header & footer free
			cb.local_get(l_hdr).local_get(l_total).i32_store(0);
			cb.local_get(l_hdr)
				.local_get(l_total)
				.op(OP_I32_ADD)
				.i32_const(8)
				.op(OP_I32_SUB)
				.local_get(l_total)
				.i32_store(0);

			// Exact small bins
			for (bin_size, bin_hdr) in [
				(16i32, HDR_FREE_HEAD_16),
				(32i32, HDR_FREE_HEAD_32),
				(64i32, HDR_FREE_HEAD_64),
			] {
				cb.local_get(l_payload)
					.i32_const(bin_size)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.local_get(p_ptr)
					.i32_const(bin_hdr)
					.i32_load(0)
					.i32_store(0);
				cb.i32_const(bin_hdr).local_get(p_ptr).i32_store(0);
				cb.op(OP_RETURN);
				cb.end();
			}

			// Forward coalescing with next physical block if it is a free large/huge block
			let l_coal_bin = cb.add_local(T_I32);
			let l_push_bin = cb.add_local(T_I32);
			cb.local_get(l_hdr)
				.local_get(l_total)
				.op(OP_I32_ADD)
				.local_tee(l_next_hdr);
			cb.i32_const(HDR_HEAP_PTR)
				.i32_load(0)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_next_hdr)
				.i32_load(4)
				.i32_const(ALLOC_MAGIC)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_next_hdr).i32_load(0).local_tee(l_next_sf);
			cb.i32_const(1).op(OP_I32_AND).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_next_sf)
				.i32_const(80)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			// Unlink next_ptr from huge or large free list
			cb.local_get(l_next_sf)
				.i32_const(4096)
				.op(OP_I32_GE_U)
				.if_(T_I32);
			cb.i32_const(HDR_FREE_HEAD_HUGE);
			cb.else_();
			cb.i32_const(HDR_FREE_HEAD_LARGE);
			cb.end();
			cb.local_set(l_coal_bin);
			cb.local_get(l_next_hdr)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_tee(l_next_ptr);
			cb.i32_load(0).local_set(l_nn);
			cb.local_get(l_next_ptr).i32_load(4).local_set(l_np);
			cb.local_get(l_np).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_coal_bin)
				.local_get(l_nn)
				.i32_store(0);
			cb.else_();
			cb.local_get(l_np).local_get(l_nn).i32_store(0);
			cb.end();
			cb.local_get(l_nn).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_nn).local_get(l_np).i32_store(4);
			cb.end();
			// Merge sizes and update boundary tags
			cb.local_get(l_total)
				.local_get(l_next_sf)
				.op(OP_I32_ADD)
				.local_set(l_total);
			cb.local_get(l_hdr).local_get(l_total).i32_store(0);
			cb.local_get(l_hdr)
				.local_get(l_total)
				.op(OP_I32_ADD)
				.i32_const(8)
				.op(OP_I32_SUB)
				.local_get(l_total)
				.i32_store(0);
			cb.end();
			cb.end();
			cb.end();
			cb.end();

			// Push onto huge (>= 4096) or large free list
			cb.local_get(l_total)
				.i32_const(4096)
				.op(OP_I32_GE_U)
				.if_(T_I32);
			cb.i32_const(HDR_FREE_HEAD_HUGE);
			cb.else_();
			cb.i32_const(HDR_FREE_HEAD_LARGE);
			cb.end();
			cb.local_tee(l_push_bin).i32_load(0).local_set(l_head);
			cb.local_get(p_ptr).local_get(l_head).i32_store(0);
			cb.local_get(p_ptr).i32_const(0).i32_store(4);
			cb.local_get(l_head).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_head).local_get(p_ptr).i32_store(4);
			cb.end();
			cb.local_get(l_push_bin)
				.local_get(p_ptr)
				.i32_store(0);
			self.add_func(t, cb.encode_body());
		}

		// 1c. __realloc(ptr: i32, newSize: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let p_ptr = 0;
			let p_new = 1;
			let l_old_payload = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);

			cb.local_get(p_ptr).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(p_new).call(self.fn_alloc).op(OP_RETURN);
			cb.end();

			cb.local_get(p_ptr)
				.i32_const(8)
				.op(OP_I32_SUB)
				.i32_load(0)
				.i32_const(-8)
				.op(OP_I32_AND)
				.i32_const(16)
				.op(OP_I32_SUB)
				.local_tee(l_old_payload);
			cb.local_get(p_new).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(p_ptr).op(OP_RETURN);
			cb.end();

			cb.local_get(p_new).call(self.fn_alloc).local_set(l_out);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i)
				.local_get(l_old_payload)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_out)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.local_get(p_ptr)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i64_load(0)
				.i64_store(0);
			cb.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(p_ptr).call(self.fn_free);
			cb.local_get(l_out);
			self.add_func(t, cb.encode_body());
		}

		// 1d. __stack_mark() -> i32
		// Lazily initializes a 32 KiB function-scoped bump arena slab on first use.
		{
			let t = self.add_type(&[], &[T_I32]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			cb.i32_const(HDR_ARENA_PTR).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(ARENA_SLAB_BYTES)
				.call(self.fn_alloc)
				.local_tee(l_ptr);
			cb.i32_const(HDR_ARENA_PTR).local_get(l_ptr).i32_store(0);
			cb.i32_const(HDR_ARENA_END)
				.local_get(l_ptr)
				.i32_const(ARENA_SLAB_BYTES)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_ptr);
			self.add_func(t, cb.encode_body());
		}

		// 1e. __stack_alloc(size: i32) -> i32
		{
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_size = 0;
			let l_ptr = cb.add_local(T_I32);
			let l_next = cb.add_local(T_I32);
			cb.local_get(p_size)
				.i32_const(7)
				.op(OP_I32_ADD)
				.i32_const(-8)
				.op(OP_I32_AND)
				.local_set(p_size);
			cb.i32_const(HDR_ARENA_PTR).i32_load(0).local_tee(l_ptr);
			cb.local_get(p_size).op(OP_I32_ADD).local_set(l_next);
			cb.local_get(l_ptr)
				.i32_const(0)
				.op(OP_I32_NE)
				.local_get(l_next)
				.i32_const(HDR_ARENA_END)
				.i32_load(0)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(HDR_ARENA_PTR).local_get(l_next).i32_store(0);
			cb.local_get(l_ptr).op(OP_RETURN);
			cb.end();
			cb.local_get(p_size).call(self.fn_alloc);
			self.add_func(t, cb.encode_body());
		}

		// 1f. __stack_reset(mark: i32) -> void
		{
			let t = self.add_type(&[T_I32], &[]);
			let mut cb = CodeBuilder::new(1);
			cb.i32_const(HDR_ARENA_PTR).local_get(0).i32_store(0);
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

		// 2b. __new_env_arena(parentPtr: i32, slotCount: i32) -> i32
		// Non-escaping ENV frame allocated in the function-scoped stack arena.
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
				.call(self.fn_stack_alloc)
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

			cb.i32_const(20).call(self.fn_alloc).local_tee(l_ptr);
			cb.i32_const(HEAP_TAG_CLOSURE).i32_store(0);
			cb.local_get(l_ptr).local_get(p_fn_idx).i32_store(4);
			cb.local_get(l_ptr).local_get(p_env).i32_store(8);
			cb.local_get(l_ptr).i32_const(0).i32_store(12);
			cb.local_get(l_ptr).i32_const(0).i32_store(16);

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

		// 5b. __str_concat_n(count: i32) -> i32
		// Reads `count` HEAP_TAG_STR pointers from STR_CONCAT_SCRATCH_OFFSET[0..count].
		{
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_count = 0;
			let l_i = cb.add_local(T_I32);
			let l_total = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_part = cb.add_local(T_I32);
			let l_plen = cb.add_local(T_I32);
			let l_j = cb.add_local(T_I32);

			// Pass 1: sum lengths
			cb.i32_const(0).local_set(l_total);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(p_count).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_total)
				.i32_const(STR_CONCAT_SCRATCH_OFFSET)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.i32_load(4)
				.op(OP_I32_ADD)
				.local_set(l_total);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			// Allocate single output string
			cb.local_get(l_total)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).local_get(l_total).i32_store(4);

			// Pass 2: copy bytes of each part
			cb.i32_const(0).local_set(l_pos);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(p_count).op(OP_I32_GE_U).br_if(1);
			cb.i32_const(STR_CONCAT_SCRATCH_OFFSET)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_part)
				.i32_load(4)
				.local_set(l_plen);

			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j).local_get(l_plen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_out)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.local_get(l_part)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_store8(8);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_pos)
				.local_get(l_plen)
				.op(OP_I32_ADD)
				.local_set(l_pos);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_out);
			self.add_func(t, cb.encode_body());
		}

		// 5c. __str_builder_append(bufPtr: i32, cap: i32, count: i32) -> i32
		// Appends `count` parts from STR_CONCAT_SCRATCH_OFFSET[0..count] to `bufPtr`,
		// growing geometrically when `curLen + addLen > cap` (or `cap == 0` for CoW).
		// Writes updated capacity to STR_BUILDER_CAP_OUT and returns (possibly new) bufPtr.
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let p_buf = 0;
			let p_cap = 1;
			let p_count = 2;
			let l_cur_len = cb.add_local(T_I32);
			let l_add_len = cb.add_local(T_I32);
			let l_new_len = cb.add_local(T_I32);
			let l_new_cap = cb.add_local(T_I32);
			let l_new_buf = cb.add_local(T_I32);
			let l_old_buf = cb.add_local(T_I32);
			let l_old_cap = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_j = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_part = cb.add_local(T_I32);
			let l_plen = cb.add_local(T_I32);

			cb.local_get(p_buf).i32_load(4).local_set(l_cur_len);

			// Sum add_len
			cb.i32_const(0).local_set(l_add_len);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(p_count).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_add_len)
				.i32_const(STR_CONCAT_SCRATCH_OFFSET)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.i32_load(4)
				.op(OP_I32_ADD)
				.local_set(l_add_len);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_cur_len)
				.local_get(l_add_len)
				.op(OP_I32_ADD)
				.local_set(l_new_len);

			// Grow if new_len > p_cap (also triggers when p_cap == 0 for CoW)
			cb.local_get(l_new_len)
				.local_get(p_cap)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(p_cap)
				.i32_const(1)
				.op(OP_I32_SHL)
				.local_set(l_new_cap);
			cb.local_get(l_new_cap)
				.i32_const(256)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.i32_const(256).local_set(l_new_cap);
			cb.end();
			cb.local_get(l_new_cap)
				.local_get(l_new_len)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_new_len).local_set(l_new_cap);
			cb.end();

			cb.local_get(l_new_cap)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_new_buf);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_new_buf).local_get(l_new_len).i32_store(4);

			// Copy existing bytes
			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j)
				.local_get(l_cur_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_new_buf)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.local_get(p_buf)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_store8(8);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();

			// Defer freeing old p_buf until after parts are copied so `s = s + s`
			// cannot read a freed buffer header/body during the append loop.
			cb.local_get(p_buf).local_set(l_old_buf);
			cb.local_get(p_cap).local_set(l_old_cap);
			cb.local_get(l_new_buf).local_set(p_buf);
			cb.local_get(l_new_cap).local_set(p_cap);
			cb.end();

			// Append parts at p_buf + 8 + cur_len
			cb.local_get(l_cur_len).local_set(l_pos);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(p_count).op(OP_I32_GE_U).br_if(1);
			cb.i32_const(STR_CONCAT_SCRATCH_OFFSET)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_part)
				.i32_load(4)
				.local_set(l_plen);

			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j).local_get(l_plen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(p_buf)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.local_get(l_part)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_store8(8);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_pos)
				.local_get(l_plen)
				.op(OP_I32_ADD)
				.local_set(l_pos);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_old_cap).i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(l_old_buf).call(self.fn_free);
			cb.end();
			cb.local_get(p_buf).local_get(l_new_len).i32_store(4);
			cb.i32_const(STR_BUILDER_CAP_OUT).local_get(p_cap).i32_store(0);
			cb.local_get(p_buf);
			self.add_func(t, cb.encode_body());
		}

		// 5d. __str_disown(val: i64) -> i64
		// Removes `val`'s string pointer from HDR_STR_OWN_* on any escaping variable read
		// so aliased strings are never mutated in place.
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let p_val = 0;
			let l_ptr = cb.add_local(T_I32);

			cb.local_get(p_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_val)
				.op(OP_I32_WRAP_I64)
				.local_set(l_ptr);
			for own_hdr in [HDR_STR_OWN_0, HDR_STR_OWN_1, HDR_STR_OWN_2] {
				cb.i32_const(own_hdr)
					.i32_load(0)
					.i32_const(-2)
					.op(OP_I32_AND)
					.local_get(l_ptr)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.i32_const(own_hdr).i32_const(0).i32_store(0);
				cb.end();
			}
			cb.end();

			cb.local_get(p_val);
			self.add_func(t, cb.encode_body());
		}

		// 5e. __str_own_take(val: i64) -> i64
		// Marks an owned string pointer as in-flight (bit 0) for LHS of statement-level
		// `H += rhs` / `H = H + rhs`. If already in-flight (re-entrant append), disowns it.
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let p_val = 0;
			let l_ptr = cb.add_local(T_I32);
			let l_cur = cb.add_local(T_I32);

			cb.local_get(p_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_val)
				.op(OP_I32_WRAP_I64)
				.local_set(l_ptr);
			for own_hdr in [HDR_STR_OWN_0, HDR_STR_OWN_1, HDR_STR_OWN_2] {
				cb.i32_const(own_hdr).i32_load(0).local_tee(l_cur);
				cb.local_get(l_ptr).op(OP_I32_EQ).if_(T_VOID);
				cb.i32_const(own_hdr)
					.local_get(l_ptr)
					.i32_const(1)
					.op(OP_I32_OR)
					.i32_store(0);
				cb.else_();
				cb.local_get(l_cur)
					.local_get(l_ptr)
					.i32_const(1)
					.op(OP_I32_OR)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.i32_const(own_hdr).i32_const(0).i32_store(0);
				cb.end();
				cb.end();
			}
			cb.end();

			cb.local_get(p_val);
			self.add_func(t, cb.encode_body());
		}

		// 5f. __str_concat_owned(p1: i32, p2: i32) -> i32
		// Amortized 2x-capacity append for sole-owned strings in statement-level `H += rhs`.
		// Mutates `p1` in place (or grows 2x and frees `p1`) only if `p1 | 1` is still in
		// HDR_STR_OWN_* and `p1 != p2`; otherwise allocates a fresh growable buffer.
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
			let l_slot = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_new_cap = cb.add_local(T_I32);
			let l_p1_mark = cb.add_local(T_I32);

			cb.local_get(p1).i32_load(4).local_set(l_len1);
			cb.local_get(p2).i32_load(4).local_set(l_len2);
			cb.local_get(l_len1)
				.local_get(l_len2)
				.op(OP_I32_ADD)
				.local_set(l_total);

			cb.i32_const(0).local_set(l_slot);
			cb.local_get(p1).local_get(p2).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(p1)
				.i32_const(1)
				.op(OP_I32_OR)
				.local_set(l_p1_mark);
			for own_hdr in [HDR_STR_OWN_0, HDR_STR_OWN_1, HDR_STR_OWN_2] {
				cb.i32_const(own_hdr)
					.i32_load(0)
					.local_get(l_p1_mark)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.i32_const(own_hdr).local_set(l_slot);
				cb.end();
			}
			cb.end();

			cb.local_get(l_slot).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			// Fast path: appending empty string
			cb.local_get(l_len2).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_slot).local_get(p1).i32_store(0);
			cb.local_get(p1).op(OP_RETURN);
			cb.end();

			// Block payload capacity minus 8-byte string header = (*(p1 - 8) & -8) - 24
			cb.local_get(p1)
				.i32_const(8)
				.op(OP_I32_SUB)
				.i32_load(0)
				.i32_const(-8)
				.op(OP_I32_AND)
				.i32_const(24)
				.op(OP_I32_SUB)
				.local_set(l_cap);

			cb.local_get(l_total)
				.local_get(l_cap)
				.op(OP_I32_LE_U)
				.if_(T_VOID);
			// Fits in place: invalidate cached UTF-16 length/cursor for p1
			for cache_hdr in [904i32, 920, 936, 948, 964] {
				cb.i32_const(cache_hdr)
					.i32_load(0)
					.local_get(p1)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.i32_const(cache_hdr).i32_const(0).i32_store(0);
				cb.end();
			}
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_len2)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(p1)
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
			cb.local_get(p1).local_get(l_total).i32_store(4);
			cb.local_get(l_slot).local_get(p1).i32_store(0);
			cb.local_get(p1).op(OP_RETURN);
			cb.end();

			// Grow 2x and free old sole-owned buffer
			cb.local_get(l_cap)
				.i32_const(1)
				.op(OP_I32_SHL)
				.local_set(l_new_cap);
			cb.local_get(l_new_cap)
				.i32_const(256)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.i32_const(256).local_set(l_new_cap);
			cb.end();
			cb.local_get(l_new_cap)
				.local_get(l_total)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_total).local_set(l_new_cap);
			cb.end();

			cb.local_get(l_new_cap)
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

			cb.local_get(p1).call(self.fn_free);
			cb.local_get(l_slot).local_get(l_out).i32_store(0);
			cb.local_get(l_out).op(OP_RETURN);
			cb.end();

			// Not owned (static literal, aliased, or self-append): allocate fresh growable buffer
			cb.local_get(l_total)
				.i32_const(56)
				.op(OP_I32_LE_U)
				.if_(T_VOID);
			cb.i32_const(56).local_set(l_new_cap);
			cb.else_();
			cb.local_get(l_total)
				.i32_const(1)
				.op(OP_I32_SHL)
				.local_set(l_new_cap);
			cb.local_get(l_new_cap)
				.i32_const(256)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.i32_const(256).local_set(l_new_cap);
			cb.end();
			cb.local_get(l_new_cap)
				.local_get(l_total)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_total).local_set(l_new_cap);
			cb.end();
			cb.end();

			cb.local_get(l_new_cap)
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

			// Register l_out in an open ownership slot (or rotate LRU)
			cb.i32_const(HDR_STR_OWN_0).i32_load(0).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(HDR_STR_OWN_0).local_get(l_out).i32_store(0);
			cb.else_();
			cb.i32_const(HDR_STR_OWN_1).i32_load(0).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(HDR_STR_OWN_1).local_get(l_out).i32_store(0);
			cb.else_();
			cb.i32_const(HDR_STR_OWN_2).i32_load(0).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(HDR_STR_OWN_2).local_get(l_out).i32_store(0);
			cb.else_();
			cb.i32_const(HDR_STR_OWN_2)
				.i32_const(HDR_STR_OWN_1)
				.i32_load(0)
				.i32_store(0);
			cb.i32_const(HDR_STR_OWN_1)
				.i32_const(HDR_STR_OWN_0)
				.i32_load(0)
				.i32_store(0);
			cb.i32_const(HDR_STR_OWN_0).local_get(l_out).i32_store(0);
			cb.end();
			cb.end();
			cb.end();

			cb.local_get(l_out);
			self.add_func(t, cb.encode_body());
		}

		// 6. __f64_to_str(x: f64) -> i32
		{
			let t = self.add_type(&[T_F64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_x = 0;
			let l_host = cb.add_local(T_I64);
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

			// Delegate to host ECMAScript shortest round-trip formatter when available.
			let host_fmt_name = self.intern_string("__js_f64_to_str");
			cb.i32_const((host_fmt_name + 8) as i32)
				.i32_const("__js_f64_to_str".len() as i32)
				.local_get(p_x)
				.op(OP_I64_REINTERPRET_F64)
				.i64_const(VAL_UNDEF)
				.call(IMP_GLOBAL_CALL)
				.local_tee(l_host);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_host).op(OP_I32_WRAP_I64).op(OP_RETURN);
			cb.end();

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
			let l_htag = cb.add_local(T_I32);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.local_set(l_htag);
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_MAP)
				.op(OP_I32_EQ)
				.local_get(l_htag)
				.i32_const(HEAP_TAG_SET)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(self.stdlib.str_map_tag as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_ITER)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.stdlib.str_iter_tag as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_REGEXP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.call(self.stdlib.fn_re_to_str)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.stdlib.str_promise_tag as i32)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_SET)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let set_tag = self.intern_string("[object Set]");
			cb.i32_const(set_tag as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_DATE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.call(self.stdlib.fn_date_to_string)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.call(self.stdlib.fn_sym_to_str)
				.op(OP_RETURN);
			cb.end();
			// Call custom own/prototype `toString()` on plain objects when present.
			{
				let str_to_string = self.intern_string("toString");
				let l_ts = cb.add_local(T_I64);
				let l_prev_this = cb.add_local(T_I64);
				let l_ts_res = cb.add_local(T_I64);
				cb.local_get(p_v)
					.i32_const(str_to_string as i32)
					.call(self.fn_obj_get)
					.local_tee(l_ts)
					.extract_tag_hi()
					.i32_const(TAG_HI_CLOSURE)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
				cb.i32_const(HDR_THIS_VAL).local_get(p_v).i64_store(0);
				cb.local_get(l_ts)
					.i32_const(0)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure)
					.local_set(l_ts_res);
				cb.i32_const(HDR_THIS_VAL)
					.local_get(l_prev_this)
					.i64_store(0);
				cb.local_get(l_ts_res)
					.extract_tag_hi()
					.i32_const(TAG_HI_STR)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.local_get(l_ts_res).op(OP_I32_WRAP_I64).op(OP_RETURN);
				cb.end();
				cb.end();
			}
			cb.i32_const(self.str_object as i32).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.i32_const(self.stdlib.str_comma as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.stdlib.fn_arr_join)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let str_fn_pfx = self.intern_string("function ");
			{
				let str_to_string = self.intern_string("toString");
				let l_cts = cb.add_local(T_I64);
				let l_cprev = cb.add_local(T_I64);
				let l_cres = cb.add_local(T_I64);
				cb.local_get(p_v)
					.i32_const(str_to_string as i32)
					.call(self.fn_obj_get)
					.local_tee(l_cts)
					.extract_tag_hi()
					.i32_const(TAG_HI_CLOSURE)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_cprev);
				cb.i32_const(HDR_THIS_VAL).local_get(p_v).i64_store(0);
				cb.local_get(l_cts)
					.i32_const(0)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure)
					.local_set(l_cres);
				cb.i32_const(HDR_THIS_VAL).local_get(l_cprev).i64_store(0);
				cb.local_get(l_cres)
					.extract_tag_hi()
					.i32_const(TAG_HI_STR)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				cb.local_get(l_cres).op(OP_I32_WRAP_I64).op(OP_RETURN);
				cb.end();
				cb.end();
			}
			let str_fn_sfx = self.intern_string("() { [native code] }");
			let str_name_k = self.intern_string("name");
			let l_fn_nv = cb.add_local(T_I64);
			let l_fn_np = cb.add_local(T_I32);
			cb.local_get(p_v)
				.i32_const(str_name_k as i32)
				.call(self.fn_obj_get)
				.local_tee(l_fn_nv)
				.extract_tag_hi()
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.i32_const(self.str_empty as i32);
			cb.else_();
			cb.local_get(l_fn_nv).call(self.fn_to_str);
			cb.end();
			cb.local_set(l_fn_np);
			cb.i32_const(str_fn_pfx as i32)
				.local_get(l_fn_np)
				.call(self.fn_str_concat)
				.i32_const(str_fn_sfx as i32)
				.call(self.fn_str_concat)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_dom_node as i32).op(OP_RETURN);
			cb.end();

			// BigInt -> exact unsigned/signed 64-bit decimal string
			cb.local_get(l_tag)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_bi = cb.add_local(T_I64);
			let l_cnt = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.i64_load(8)
				.local_set(l_bi);
			cb.i32_const(0).local_set(l_cnt);
			cb.local_get(l_bi).op(OP_I64_EQZ).if_(T_VOID);
			cb.i32_const(SCRATCH_BUF_OFFSET)
				.i32_const(48)
				.i32_store8(0);
			cb.i32_const(1).local_set(l_cnt);
			cb.else_();
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_bi).op(OP_I64_EQZ).br_if(1);
			cb.i32_const(SCRATCH_BUF_OFFSET)
				.local_get(l_cnt)
				.op(OP_I32_ADD)
				.local_get(l_bi)
				.i64_const(10)
				.op(OP_I64_REM_U)
				.op(OP_I32_WRAP_I64)
				.i32_const(48)
				.op(OP_I32_ADD)
				.i32_store8(0);
			cb.local_get(l_bi)
				.i64_const(10)
				.op(OP_I64_DIV_U)
				.local_set(l_bi);
			cb.local_get(l_cnt)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_cnt);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_cnt)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).local_get(l_cnt).i32_store(4);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_out)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.i32_const(SCRATCH_BUF_OFFSET)
				.local_get(l_cnt)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_get(l_idx)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_store8(8);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_out).op(OP_RETURN);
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
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(p_v).op(OP_F64_REINTERPRET_I64).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.i64_load(8)
				.op(OP_F64_CONVERT_I64_S)
				.op(OP_RETURN);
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

			let host_parse_str = self.intern_string("__js_str_to_f64");
			cb.local_get(l_tag)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const((host_parse_str + 8) as i32)
				.i32_const("__js_str_to_f64".len() as i32)
				.local_get(p_v)
				.i64_const(VAL_UNDEF)
				.call(IMP_GLOBAL_CALL)
				.op(OP_F64_REINTERPRET_I64)
				.op(OP_RETURN);
			cb.end();

			// Boxed primitive wrappers (new Number / new Boolean / new String):
			// unwrap internal "\x01prim" slot when present on plain objects.
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_DATE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.i64_load(16)
				.op(OP_F64_REINTERPRET_I64)
				.op(OP_RETURN);
			cb.end();
			let str_prim_k = self.intern_string("\x01prim");
			let l_prim = cb.add_local(T_I64);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.i32_const(str_prim_k as i32)
				.call(self.fn_obj_get)
				.local_tee(l_prim)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_prim).call(self.fn_to_f64).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();

			cb.f64_const(f64::NAN);
			self.add_func(t, cb.encode_body());
		}

		// 8b. __f64_to_i32(x: f64) -> i32 (JS ToInt32 without WASM traps)
		{
			let t = self.add_type(&[T_F64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_x = 0;
			let l_t = cb.add_local(T_F64);

			// NaN or 0 -> 0
			cb.local_get(p_x).local_get(p_x).op(OP_F64_NE).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();

			// Fast path: in signed i32 range [-2147483648.0, 2147483647.0]
			cb.local_get(p_x)
				.f64_const(-2147483648.0)
				.op(OP_F64_GE)
				.local_get(p_x)
				.f64_const(2147483647.0)
				.op(OP_F64_LE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_x).op(OP_I32_TRUNC_F64_S).op(OP_RETURN);
			cb.end();

			// +/-Infinity -> 0
			cb.local_get(p_x)
				.op(OP_F64_ABS)
				.f64_const(f64::INFINITY)
				.op(OP_F64_EQ)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();

			// General finite JS ToInt32: trunc(x) mod 2^32, wrapped to i32
			cb.local_get(p_x).op(OP_F64_TRUNC).local_set(l_t);
			cb.local_get(l_t)
				.local_get(l_t)
				.f64_const(4294967296.0)
				.op(OP_F64_DIV)
				.op(OP_F64_TRUNC)
				.f64_const(4294967296.0)
				.op(OP_F64_MUL)
				.op(OP_F64_SUB)
				.op(OP_I64_TRUNC_F64_S)
				.op(OP_I32_WRAP_I64);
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
				.i32_const(TAG_HI_TA)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.local_get(l_tag)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_v)
				.op(OP_I32_WRAP_I64)
				.i64_load(8)
				.op(OP_I64_EQZ)
				.op(OP_I32_EQZ)
				.op(OP_RETURN);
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
				.extract_tag_hi()
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.local_get(p_b)
				.extract_tag_hi()
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_a)
				.local_get(p_b)
				.i32_const(0)
				.call(self.fn_bigint_binop)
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

		// 10b. __add_owned(a: i64, b: i64) -> i64
		// Like __add, but routes string concatenation through __str_concat_owned.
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
				.call(self.fn_str_concat_owned)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(p_a)
				.local_get(p_b)
				.call(self.fn_add);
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
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.local_get(l_tag_b)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_a)
				.op(OP_I32_WRAP_I64)
				.i64_load(8)
				.local_get(p_b)
				.op(OP_I32_WRAP_I64)
				.i64_load(8)
				.op(OP_I64_EQ)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag_a)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_GE_U)
				.local_get(l_tag_a)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.local_get(l_tag_b)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_GE_U)
				.local_get(l_tag_b)
				.i32_const(TAG_HI_TA)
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
			let l_ht = cb.add_local(T_I32);
			let l_need = cb.add_local(T_I32);

			cb.local_get(p_cap).i32_const(4).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(4).local_set(p_cap);
			cb.end();
			cb.local_get(p_cap).i32_const(16_777_216).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(16_777_216).local_set(p_cap);
			cb.end();

			cb.i32_const(24).call(self.fn_alloc).local_set(l_obj);
			cb.local_get(p_cap)
				.i32_const(16)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_entries);

			cb.local_get(l_obj).i32_const(HEAP_TAG_OBJ).i32_store(0);
			cb.local_get(l_obj).i32_const(0).i32_store(4);
			cb.local_get(l_obj).local_get(p_cap).i32_store(8);
			cb.local_get(l_obj).local_get(l_entries).i32_store(12);
			cb.local_get(l_obj).i32_const(0).i32_store(16);
			cb.local_get(l_obj).i32_const(0).i32_store(20);

			// Pre-size hash table for large object literals (cap >= 32) to avoid
			// repeated rehash cascades during bulk property initialization.
			cb.local_get(p_cap).i32_const(32).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(p_cap).i32_const(1).op(OP_I32_SHL).local_set(l_need);
			cb.i32_const(64).local_set(l_ht);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ht).local_get(l_need).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ht).i32_const(16_777_216).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ht).i32_const(1).op(OP_I32_SHL).local_set(l_ht);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_obj).local_get(l_ht).call(self.fn_obj_rehash);
			cb.end();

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

			// Mirror reads on `globalThis` / `self` from host globals first so writes via
			// `globalThis.Foo = ...` and `(function(g){ g.Foo = ... })(globalThis)` agree.
			let l_hdr_glob = cb.add_local(T_I32);
			let l_glob_val = cb.add_local(T_I64);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_GLOBAL_OBJ).i32_load(0).local_tee(l_hdr_glob);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr).local_get(l_hdr_glob).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(p_key).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_proto as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(p_key)
				.i32_load(4)
				.call(IMP_GLOBAL_GET)
				.local_tee(l_glob_val);
			cb.i64_const(VAL_UNDEF).op(OP_I64_EQ).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_glob_val).op(OP_RETURN);
			cb.end();
			let str_array_buffer = self.intern_string("ArrayBuffer");
			cb.local_get(p_key)
				.i32_const(str_array_buffer as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const(CTOR_SLOT_ARRAYBUF)
				.call(self.fn_get_extra_ctor)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();

			// Array: .length, .byteLength, .byteOffset, .buffer, numeric index string, .slice, .subarray
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Canonical numeric index string (e.g. arr["0"], arr["1"] in React Flight / Reflect.get)
			{
				let l_klen = cb.add_local(T_I32);
				let l_kb0 = cb.add_local(T_I32);
				let l_ki = cb.add_local(T_I32);
				let l_kch = cb.add_local(T_I32);
				let l_all_dig = cb.add_local(T_I32);
				let l_idx_u = cb.add_local(T_I64);
				let l_idx_i = cb.add_local(T_I32);
				cb.local_get(p_key).i32_load(4).local_tee(l_klen);
				cb.i32_const(0)
					.op(OP_I32_GT_U)
					.local_get(l_klen)
					.i32_const(10)
					.op(OP_I32_LE_U)
					.op(OP_I32_AND)
					.if_(T_VOID);
				cb.local_get(p_key).i32_load8_u(8).local_tee(l_kb0);
				cb.i32_const(b'0' as i32)
					.op(OP_I32_GE_U)
					.local_get(l_kb0)
					.i32_const(b'9' as i32)
					.op(OP_I32_LE_U)
					.op(OP_I32_AND)
					.local_get(l_klen)
					.i32_const(1)
					.op(OP_I32_EQ)
					.local_get(l_kb0)
					.i32_const(b'0' as i32)
					.op(OP_I32_NE)
					.op(OP_I32_OR)
					.op(OP_I32_AND)
					.if_(T_VOID);
				cb.i32_const(1).local_set(l_all_dig);
				cb.i64_const(0).local_set(l_idx_u);
				cb.i32_const(0).local_set(l_ki);
				cb.block(T_VOID).loop_(T_VOID);
				cb.local_get(l_ki).local_get(l_klen).op(OP_I32_GE_U).br_if(1);
				cb.local_get(p_key)
					.local_get(l_ki)
					.op(OP_I32_ADD)
					.i32_load8_u(8)
					.local_tee(l_kch);
				cb.i32_const(b'0' as i32)
					.op(OP_I32_LT_U)
					.local_get(l_kch)
					.i32_const(b'9' as i32)
					.op(OP_I32_GT_U)
					.op(OP_I32_OR)
					.if_(T_VOID);
				cb.i32_const(0).local_set(l_all_dig);
				cb.br(2);
				cb.end();
				cb.local_get(l_idx_u)
					.i64_const(10)
					.op(OP_I64_MUL)
					.local_get(l_kch)
					.i32_const(b'0' as i32)
					.op(OP_I32_SUB)
					.op(OP_I64_EXTEND_I32_U)
					.op(OP_I64_ADD)
					.local_set(l_idx_u);
				cb.local_get(l_ki).i32_const(1).op(OP_I32_ADD).local_set(l_ki);
				cb.br(0);
				cb.end().end();
				cb.local_get(l_all_dig)
					.local_get(l_idx_u)
					.i64_const(0x7fff_ffff)
					.op(0x58) // i64.le_u
					.op(OP_I32_AND)
					.if_(T_VOID);
				cb.local_get(l_idx_u)
					.op(OP_I32_WRAP_I64)
					.local_set(l_idx_i);
				cb.local_get(l_idx_i)
					.local_get(l_ptr)
					.i32_load(4)
					.op(OP_I32_LT_S)
					.if_(T_VOID);
				cb.local_get(l_idx_i)
					.local_get(l_ptr)
					.i32_load(8)
					.op(OP_I32_LT_S)
					.if_(T_VOID);
				let l_av = cb.add_local(T_I64);
				cb.local_get(l_ptr)
					.i32_load(12)
					.local_get(l_idx_i)
					.i32_const(3)
					.op(OP_I32_SHL)
					.op(OP_I32_ADD)
					.i64_load(0)
					.local_tee(l_av);
				cb.i64_const(VAL_HOLE).op(OP_I64_EQ).if_(T_VOID);
				cb.i64_const(VAL_UNDEF).op(OP_RETURN);
				cb.end();
				cb.local_get(l_av).op(OP_RETURN);
				cb.end();
				cb.end();
				// If sparse (>= cap), fall through to expando bag lookup below.
				cb.local_get(l_idx_i)
					.local_get(l_ptr)
					.i32_load(8)
					.op(OP_I32_LT_S)
					.if_(T_VOID);
				cb.i64_const(VAL_UNDEF).op(OP_RETURN);
				cb.end();
				cb.end();
				cb.end();
				cb.end();
			}
			cb.local_get(p_key)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.local_get(p_key)
				.i32_const(self.str_byte_length as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(4)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.str_byte_offset as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.f64_const(0.0).op(OP_I64_REINTERPRET_F64).op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.str_buffer as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr).call(self.fn_arr_to_ab).op(OP_RETURN);
			cb.end();
			// Regex match array metadata (.index, .input, .groups)
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_MATCH_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let str_groups = self.intern_string("groups");
			cb.local_get(p_key)
				.i32_const(self.stdlib.str_index as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(16)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.stdlib.str_input as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(20)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(str_groups as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr).i64_load(24).op(OP_RETURN);
			cb.end();
			cb.end();
			// Regular Array: optional backing HEAP_TAG_OBJ at offset 16 (own properties like webpackChunk.push)
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(16).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.end();
			cb.end();

			// ArrayBuffer: .byteLength
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_byte_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(4)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.end();

			// TypedArray / DataView: .buffer, .byteOffset, .byteLength, .length, .BYTES_PER_ELEMENT
			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_buffer as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(8)
				.box_tag_from_payload(TAG_HI_ARRAYBUF)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.str_byte_offset as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(12)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.str_byte_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(16)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(20)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.str_bytes_per_element as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			let l_k = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(4).local_set(l_k);
			cb.local_get(l_k).i32_const(TA_KIND_F64).op(OP_I32_EQ).if_(T_VOID);
			cb.f64_const(8.0).op(OP_I64_REINTERPRET_F64).op(OP_RETURN);
			cb.end();
			cb.local_get(l_k)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_GE_S)
				.local_get(l_k)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.f64_const(4.0).op(OP_I64_REINTERPRET_F64).op(OP_RETURN);
			cb.end();
			cb.local_get(l_k)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_GE_S)
				.local_get(l_k)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.f64_const(2.0).op(OP_I64_REINTERPRET_F64).op(OP_RETURN);
			cb.end();
			cb.f64_const(1.0).op(OP_I64_REINTERPRET_F64).op(OP_RETURN);
			cb.end();
			// TypedArray dynamic/first-class methods: .set, .slice, .subarray
			cb.local_get(l_ptr)
				.i32_load(4)
				.i32_const(TA_KIND_DATAVIEW)
				.op(OP_I32_NE)
				.if_(T_VOID);
			let str_set = self.intern_string("set");
			cb.local_get(p_key)
				.i32_const(str_set as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const((self.compiler_table_base + compiler_w3::CW_TA_SET) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.str_slice as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const((self.compiler_table_base + compiler_w3::CW_ARR_SLICE) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.str_subarray as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const((self.compiler_table_base + compiler_w3::CW_TA_SUBARRAY) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			// Optional backing HEAP_TAG_OBJ at offset 24 for custom __proto__ / expando props.
			cb.local_get(l_ptr).i32_load(24).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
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
				.call(self.fn_str_u16_len)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.end();

			// Closure: optional properties object at offset 12 (for class prototype / statics)
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.end();

			// Object: dispatch Map / Iter / RegExp sub-tags, else scan entries and walk __proto__ chain (up to 8 hops)
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_htag = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(0).local_set(l_htag);
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_MAP)
				.op(OP_I32_EQ)
				.local_get(l_htag)
				.i32_const(HEAP_TAG_SET)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.stdlib.str_size as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(16)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			// Check optional expando properties object at offset 12 (e.g. sqlite-wasm `xArg.FuncPtrAdapter`).
			let l_ms_exp = cb.add_local(T_I32);
			let l_ms_val = cb.add_local(T_I64);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ms_exp);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ms_exp)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(p_key)
				.call(self.fn_obj_get)
				.local_tee(l_ms_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_ms_val).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_ITER)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.stdlib.str_next as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_ITER_NEXT) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.async_gen.str_sym_iterator as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_ITER_SELF) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.op(OP_RETURN);
			cb.end();
			cb.else_();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_REGEXP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.stdlib.str_source as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(16)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(self.stdlib.str_flags as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(20)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			let li_str = self.intern_string("lastIndex");
			cb.local_get(p_key)
				.i32_const(li_str as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(28)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			let k_sticky = self.intern_string("sticky");
			for (flag_str, mask) in [
				(self.stdlib.str_global, RE_FLAG_G),
				(self.stdlib.str_ignore_case, RE_FLAG_I),
				(self.stdlib.str_multiline, RE_FLAG_M),
				(self.stdlib.str_dot_all, RE_FLAG_S),
				(k_sticky, RE_FLAG_Y),
			] {
				cb.local_get(p_key)
					.i32_const(flag_str as i32)
					.call(self.fn_str_eq)
					.if_(T_VOID);
				cb.local_get(l_ptr)
					.i32_load(24)
					.i32_const(mask)
					.op(OP_I32_AND)
					.i32_const(0)
					.op(OP_I32_NE)
					.box_tag_from_payload(TAG_HI_BOOL)
					.op(OP_RETURN);
				cb.end();
			}
			// Check optional expando properties object at offset 12 (e.g. XRegExp `re.xregexp`).
			let l_re_exp = cb.add_local(T_I32);
			let l_re_val = cb.add_local(T_I64);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_re_exp);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_re_exp)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(p_key)
				.call(self.fn_obj_get)
				.local_tee(l_re_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_re_val).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.else_();
			// Promise: check optional expando properties object at offset 32 (e.g. React 18/19
			// Suspense `thenable.status` / `thenable.value` / `thenable.reason`), then expose
			// .then / .catch / .finally closures so Reflect.get / Proxy-wrapped Promises work.
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_pr_exp = cb.add_local(T_I32);
			let l_pr_val = cb.add_local(T_I64);
			cb.local_get(l_ptr).i32_load(32).local_tee(l_pr_exp);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_pr_exp)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(p_key)
				.call(self.fn_obj_get)
				.local_tee(l_pr_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_pr_val).op(OP_RETURN);
			cb.end();
			cb.end();
			let k_pthen = self.intern_string("then");
			let k_pcatch = self.intern_string("catch");
			let k_pfinally = self.intern_string("finally");
			cb.local_get(p_key)
				.i32_const(k_pthen as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_PROTO_THEN) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(k_pcatch as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_PROTO_CATCH) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(k_pfinally as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_PROTO_FINALLY) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			// Proxy: route property reads through handler.get (and __proto__ through handler.getPrototypeOf)
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let k_get = self.intern_string("get");
			let k_get_proto = self.intern_string("getPrototypeOf");
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(p_key)
				.i32_const(self.str_proto as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_phandler)
				.i32_const(k_get_proto as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(1)
				.local_get(l_ptarget)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(p_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_phandler)
				.i32_const(k_get as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(3)
				.local_get(l_ptarget)
				.local_get(p_key)
				.call(self.stdlib.fn_prop_key_to_val)
				.local_get(p_obj)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(p_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_hops = cb.add_local(T_I32);
			let l_proto_val = cb.add_local(T_I64);
			cb.i32_const(0).local_set(l_hops);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_hops).i32_const(32).op(OP_I32_GE_U).br_if(1);
			// Prototype hop landed on a Proxy (e.g. Object.create(windowProxy)) -> delegate via fn_obj_get.
			cb.local_get(l_hops).i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(p_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			// Prototype hop landed on HDR_GLOBAL_OBJ (e.g. Object.create(globalThis)) -> mirror IMP_GLOBAL_GET.
			cb.i32_const(HDR_GLOBAL_OBJ).i32_load(0).local_tee(l_hdr_glob);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr).local_get(l_hdr_glob).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(p_key).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_proto as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(p_key)
				.i32_load(4)
				.call(IMP_GLOBAL_GET)
				.local_tee(l_glob_val);
			cb.i64_const(VAL_UNDEF).op(OP_I64_EQ).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_glob_val).op(OP_RETURN);
			cb.end();
			let str_array_buffer = self.intern_string("ArrayBuffer");
			cb.local_get(p_key)
				.i32_const(str_array_buffer as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const(CTOR_SLOT_ARRAYBUF)
				.call(self.fn_get_extra_ctor)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i64_const(VAL_UNDEF).local_set(l_proto_val);
			cb.local_get(l_ptr)
				.local_get(p_key)
				.call(self.fn_obj_find_slot)
				.local_tee(l_idx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_entry_ptr);
			cb.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.i32_const(1)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(p_obj).i64_store(0);
			cb.local_get(l_entry_ptr)
				.i64_load(8)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_entry_ptr)
				.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.i32_const(2)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_acc_g = cb.add_local(T_I64);
			cb.local_get(l_entry_ptr)
				.i32_load(8)
				.i64_load(4)
				.local_tee(l_acc_g)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(p_obj).i64_store(0);
			cb.local_get(l_acc_g)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_entry_ptr).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_const(self.str_proto as i32)
				.call(self.fn_obj_find_slot)
				.local_tee(l_idx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.local_set(l_proto_val);
			cb.end();
			// Follow __proto__ hops through both plain objects (TAG_HI_OBJ) and
			// functions/classes (TAG_HI_CLOSURE -> optional expando bag at offset 12).
			cb.local_get(l_proto_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_proto_val)
				.op(OP_I32_WRAP_I64)
				.i32_load(12)
				.local_tee(l_ptr);
			cb.op(OP_I32_EQZ).br_if(2);
			cb.else_();
			cb.local_get(l_proto_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.br_if(2);
			cb.local_get(l_proto_val)
				.op(OP_I32_WRAP_I64)
				.local_set(l_ptr);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.br_if(1);
			cb.local_get(l_hops)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_hops);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();

			cb.end();
			cb.end();
			cb.end();
			// Fall through to built-in prototype chain lookup on own-property miss.
			let l_btbl = cb.add_local(T_I32);
			let l_bslot = cb.add_local(T_I32);
			let l_bproto = cb.add_local(T_I32);
			let l_obj_proto_ptr = cb.add_local(T_I32);
			let l_re_stat = cb.add_local(T_I64);
			// Legacy static RegExp.$1..$9, input/$_, lastMatch/$&, lastParen/$+, leftContext/$`, rightContext/$'.
			cb.local_get(p_obj)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.i32_const(HDR_BUILTINS_TABLE)
				.i32_load(0)
				.local_tee(l_btbl)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_obj)
				.op(OP_I32_WRAP_I64)
				.local_get(l_btbl)
				.i32_load((BUILTIN_SLOT_REGEXP * 4) as u32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.call(self.stdlib.fn_re_get_static)
				.local_tee(l_re_stat);
			cb.i64_const(VAL_UNDEF).op(OP_I64_EQ).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_re_stat).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			// Lazy .prototype attachment on builtin ctor closures (Object/Array/Number/Map/Set/Promise/RegExp/Date).
			// Check p_obj's original tag because l_tag was rewritten to TAG_HI_OBJ when offset 12 is non-null.
			cb.local_get(p_obj)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.local_get(p_key)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_AND)
				.if_(T_VOID);
			let l_cptr = cb.add_local(T_I32);
			let l_cproto = cb.add_local(T_I64);
			cb.local_get(p_obj).op(OP_I32_WRAP_I64).local_set(l_cptr);
			cb.i32_const(-1).local_set(l_bslot);
			for (hdr, slot) in [
				(HDR_CTOR_OBJECT, PROTO_SLOT_OBJECT),
				(HDR_CTOR_ARRAY, PROTO_SLOT_ARRAY),
				(HDR_CTOR_NUMBER, PROTO_SLOT_NUMBER),
				(HDR_CTOR_MAP, PROTO_SLOT_MAP),
				(HDR_CTOR_SET, PROTO_SLOT_SET),
				(HDR_CTOR_PROMISE, PROTO_SLOT_PROMISE),
			] {
				cb.local_get(l_cptr)
					.i32_const(hdr)
					.i32_load(0)
					.op(OP_I32_EQ)
					.local_get(l_cptr)
					.i32_const(0)
					.op(OP_I32_NE)
					.op(OP_I32_AND)
					.if_(T_VOID);
				cb.i32_const(slot).local_set(l_bslot);
				cb.end();
			}
			cb.i32_const(HDR_BUILTINS_TABLE)
				.i32_load(0)
				.local_tee(l_btbl);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			for (btbl_slot, proto_slot) in [
				(BUILTIN_SLOT_REGEXP, PROTO_SLOT_REGEXP),
				(BUILTIN_SLOT_DATE, PROTO_SLOT_DATE),
				(CTOR_SLOT_STRING, PROTO_SLOT_STRING),
				(CTOR_SLOT_BOOLEAN, PROTO_SLOT_BOOLEAN),
				(CTOR_SLOT_FUNCTION, PROTO_SLOT_FUNCTION),
				(CTOR_SLOT_ARRAYBUF, PROTO_SLOT_ARRAYBUF),
			] {
				cb.local_get(l_cptr)
					.local_get(l_btbl)
					.i32_load((btbl_slot * 4) as u32)
					.op(OP_I32_EQ)
					.local_get(l_cptr)
					.i32_const(0)
					.op(OP_I32_NE)
					.op(OP_I32_AND)
					.if_(T_VOID);
				cb.i32_const(proto_slot).local_set(l_bslot);
				cb.end();
			}
			cb.end();
			cb.local_get(l_bslot).i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_bslot)
				.call(self.fn_ensure_builtin_proto)
				.local_set(l_cproto);
			cb.local_get(p_obj)
				.i32_const(self.str_prototype as i32)
				.local_get(l_cproto)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_cproto).op(OP_RETURN);
			cb.else_();
			// Regular JS constructor functions lazily materialize `.prototype = { constructor: fn }`.
			let str_ctor = self.intern_string("constructor");
			cb.i32_const(2).call(self.fn_new_obj).local_set(l_cproto);
			cb.local_get(l_cproto)
				.i32_const(str_ctor as i32)
				.local_get(p_obj)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(p_obj)
				.i32_const(self.str_prototype as i32)
				.local_get(l_cproto)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_cproto).op(OP_RETURN);
			cb.end();
			cb.end();

			// Functions carry own virtual `.length` (default 0) and `.name` (default "")
			// when not overridden in the closure's expando bag.
			let str_fn_name = self.intern_string("name");
			let str_empty = self.intern_string("");
			cb.local_get(p_obj)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(p_obj)
				.op(OP_I32_WRAP_I64)
				.i32_load(16)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_key)
				.i32_const(str_fn_name as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const(str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.end();

			// Missing __proto__ on any non-null/non-undef/non-dom value resolves to its builtin prototype.
			cb.local_get(p_key)
				.i32_const(self.str_proto as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(p_obj)
				.call(self.fn_proto_slot_for_val)
				.local_tee(l_bslot);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_bslot)
				.i32_const(PROTO_SLOT_OBJECT)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_BUILTINS_TABLE)
				.i32_load(0)
				.local_tee(l_btbl);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(p_obj)
				.op(OP_I32_WRAP_I64)
				.local_get(l_btbl)
				.i32_load((PROTO_SLOT_OBJECT * 4) as u32)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i64_const(VAL_NULL).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_bslot)
				.call(self.fn_ensure_builtin_proto)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			// Walk materialized builtin prototype (and fallback Object.prototype) if any exist.
			cb.local_get(p_obj)
				.call(self.fn_proto_slot_for_val)
				.local_set(l_bslot);
			cb.local_get(l_bslot)
				.i32_const(PROTO_SLOT_ARRAY)
				.op(OP_I32_EQ)
				.local_get(l_bslot)
				.i32_const(PROTO_SLOT_STRING)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_bslot)
				.i32_const(PROTO_SLOT_NUMBER)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_bslot)
				.i32_const(PROTO_SLOT_FUNCTION)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_bslot)
				.i32_const(PROTO_SLOT_SYMBOL)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_bslot)
				.i32_const(PROTO_SLOT_OBJECT)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_bslot)
				.i32_const(PROTO_SLOT_MAP)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_bslot)
				.i32_const(PROTO_SLOT_SET)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_bslot)
				.call(self.fn_ensure_builtin_proto)
				.op(OP_DROP);
			cb.end();
			cb.i32_const(HDR_BUILTINS_TABLE)
				.i32_load(0)
				.local_tee(l_btbl);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_btbl)
				.i32_load((PROTO_SLOT_OBJECT * 4) as u32)
				.local_set(l_obj_proto_ptr);
			cb.local_get(l_bslot).i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_btbl)
				.local_get(l_bslot)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_bproto);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_obj_proto_ptr).local_set(l_bproto);
			cb.end();
			// Restore original l_tag/l_ptr lookup semantics for builtin fallback on closures with props.
			cb.local_get(p_obj).extract_tag_hi().local_set(l_tag);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(p_obj)
				.op(OP_I32_WRAP_I64)
				.local_get(l_bproto)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.op(OP_I32_OR)
				.local_get(l_bproto)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_bproto).local_set(l_ptr);
			cb.i32_const(0).local_set(l_hops);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_hops).i32_const(32).op(OP_I32_GE_U).br_if(1);
			// Prototype hop landed on a Proxy (e.g. Object.create(windowProxy)) -> delegate via fn_obj_get.
			cb.local_get(l_hops).i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(p_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			// Prototype hop landed on HDR_GLOBAL_OBJ (e.g. Object.create(globalThis)) -> mirror IMP_GLOBAL_GET.
			cb.i32_const(HDR_GLOBAL_OBJ).i32_load(0).local_tee(l_hdr_glob);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr).local_get(l_hdr_glob).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(p_key).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_proto as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(p_key)
				.i32_load(4)
				.call(IMP_GLOBAL_GET)
				.local_tee(l_glob_val);
			cb.i64_const(VAL_UNDEF).op(OP_I64_EQ).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_glob_val).op(OP_RETURN);
			cb.end();
			let str_array_buffer = self.intern_string("ArrayBuffer");
			cb.local_get(p_key)
				.i32_const(str_array_buffer as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const(CTOR_SLOT_ARRAYBUF)
				.call(self.fn_get_extra_ctor)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i64_const(VAL_UNDEF).local_set(l_proto_val);
			cb.local_get(l_ptr)
				.local_get(p_key)
				.call(self.fn_obj_find_slot)
				.local_tee(l_idx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_entry_ptr);
			cb.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.i32_const(1)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(p_obj).i64_store(0);
			cb.local_get(l_entry_ptr)
				.i64_load(8)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_entry_ptr)
				.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.i32_const(2)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_acc_g = cb.add_local(T_I64);
			cb.local_get(l_entry_ptr)
				.i32_load(8)
				.i64_load(4)
				.local_tee(l_acc_g)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(p_obj).i64_store(0);
			cb.local_get(l_acc_g)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_entry_ptr).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_const(self.str_proto as i32)
				.call(self.fn_obj_find_slot)
				.local_tee(l_idx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.local_set(l_proto_val);
			cb.end();
			cb.local_get(l_proto_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			// Chain fallback to Object.prototype if we have not checked it yet (e.g. Error.prototype).
			cb.local_get(l_obj_proto_ptr)
				.i32_const(0)
				.op(OP_I32_NE)
				.local_get(l_ptr)
				.local_get(l_obj_proto_ptr)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_obj_proto_ptr).local_set(l_ptr);
			cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
			cb.br(2);
			cb.end();
			cb.br(2);
			cb.end();
			cb.local_get(l_proto_val).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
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
			let l_hdr_glob_s = cb.add_local(T_I32);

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

			// Closure: lazily attach a backing HEAP_TAG_OBJ at offset 12
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_cprops = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_cprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_cprops);
			cb.local_get(l_ptr)
				.local_get(l_cprops)
				.i32_store(12);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_cprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();

			// TypedArray / DataView: lazily attach a backing HEAP_TAG_OBJ at offset 24
			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_tprops = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(24).local_tee(l_tprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_tprops);
			cb.local_get(l_ptr)
				.local_get(l_tprops)
				.i32_store(24);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_tprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();

			// Array: support `.length = n` (truncation and zero/undef-extended growth)
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			let l_new_len = cb.add_local(T_I32);
			let l_old_len = cb.add_local(T_I32);
			let l_new_items = cb.add_local(T_I32);
			let l_len_f = cb.add_local(T_F64);
			let l_len_err = cb.add_local(T_I64);
			let str_inv_arr_len = self.intern_string("Invalid array length");
			cb.local_get(p_val).call(self.fn_to_f64).local_set(l_len_f);
			// Validate 0 <= f <= 16_777_216 && f === floor(f) && !isNaN(f), else throw RangeError.
			cb.local_get(l_len_f)
				.f64_const(0.0)
				.op(OP_F64_LT)
				.local_get(l_len_f)
				.local_get(l_len_f)
				.op(OP_F64_NE)
				.op(OP_I32_OR)
				.local_get(l_len_f)
				.f64_const(16_777_216.0)
				.op(OP_F64_GT)
				.op(OP_I32_OR)
				.local_get(l_len_f)
				.local_get(l_len_f)
				.op(OP_F64_FLOOR)
				.op(OP_F64_NE)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
				.i32_const(str_inv_arr_len as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.local_set(l_len_err);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL).local_get(l_len_err).i64_store(0);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_len_f)
				.call(self.fn_f64_to_i32)
				.local_tee(l_new_len);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_old_len);
			cb.local_get(l_ptr).i32_load(8).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.local_get(l_new_len)
				.local_get(l_cap)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_cap)
				.i32_const(2)
				.op(OP_I32_MUL)
				.local_set(l_cap);
			cb.local_get(l_cap).i32_const(8).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(8).local_set(l_cap);
			cb.end();
			cb.local_get(l_cap)
				.local_get(l_new_len)
				.op(OP_I32_LT_S)
				.if_(T_VOID);
			cb.local_get(l_new_len).local_set(l_cap);
			cb.end();
			cb.local_get(l_cap).i32_const(16_777_216).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(16_777_216).local_set(l_cap);
			cb.end();
			cb.local_get(l_cap)
				.i32_const(8)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_new_items);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_old_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_new_items)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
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
			cb.local_get(l_new_items).local_set(l_entries);
			cb.local_get(l_ptr).local_get(l_cap).i32_store(8);
			cb.local_get(l_ptr).local_get(l_entries).i32_store(12);
			cb.end();
			cb.local_get(l_new_len)
				.local_get(l_old_len)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_old_len).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx)
				.local_get(l_new_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_const(VAL_HOLE)
				.i64_store(0);
			cb.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_ptr).local_get(l_new_len).i32_store(4);
			cb.end();
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Regular Array: lazily attach a backing HEAP_TAG_OBJ at offset 16 for own properties
			// (e.g. webpack 5's `webpackChunkdiscord_app.push = f.bind(...)`).
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_aprops = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(16).local_tee(l_aprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_aprops);
			cb.local_get(l_ptr).local_get(l_aprops).i32_store(16);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_aprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.else_();
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.end();

			// Object (route HEAP_TAG_PROXY writes through handler.set; leave other internal tags untouched)
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let k_set = self.intern_string("set");
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_set as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(4)
				.local_get(l_ptarget)
				.local_get(p_key)
				.call(self.stdlib.fn_prop_key_to_val)
				.local_get(p_val)
				.local_get(p_obj)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(p_key)
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_RETURN);
			cb.end();
			// RegExp: writable lastIndex at offset 28, lazy expando HEAP_TAG_OBJ at offset 12.
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_REGEXP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let k_last_index = self.intern_string("lastIndex");
			cb.local_get(p_key)
				.i32_const(k_last_index as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			let l_li_num = cb.add_local(T_F64);
			let l_li_i32 = cb.add_local(T_I32);
			cb.local_get(p_val).call(self.fn_to_f64).local_set(l_li_num);
			cb.local_get(l_li_num)
				.f64_const(0.0)
				.op(OP_F64_LT)
				.if_(T_I32);
			cb.i32_const(0);
			cb.else_();
			cb.local_get(l_li_num).op(OP_I32_TRUNC_F64_S);
			cb.end();
			cb.local_set(l_li_i32);
			cb.local_get(l_ptr).local_get(l_li_i32).i32_store(28);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			let l_re_props = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_re_props);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_re_props);
			cb.local_get(l_ptr).local_get(l_re_props).i32_store(12);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_re_props).local_set(l_ptr);
			cb.end();
			// Promise: lazy expando HEAP_TAG_OBJ at offset 32 (e.g. React 18/19 Suspense `thenable.status` / `thenable.value`).
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_pr_props = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(32).local_tee(l_pr_props);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_pr_props);
			cb.local_get(l_ptr).local_get(l_pr_props).i32_store(32);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_pr_props).local_set(l_ptr);
			cb.end();
			// Map / Set: lazy expando HEAP_TAG_OBJ at unused offset 12 (zeroed by fn_map_new / fn_set_new).
			let l_ms_tag = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(0).local_tee(l_ms_tag);
			cb.i32_const(HEAP_TAG_MAP)
				.op(OP_I32_EQ)
				.local_get(l_ms_tag)
				.i32_const(HEAP_TAG_SET)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			let l_ms_props = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ms_props);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_ms_props);
			cb.local_get(l_ptr).local_get(l_ms_props).i32_store(12);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_ms_props).local_set(l_ptr);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr).i32_load(4).local_set(l_count);
			cb.local_get(l_ptr).i32_load(8).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);

			let l_proto_val = cb.add_local(T_I64);
			let l_walk_ptr = cb.add_local(T_I32);
			let l_wcnt = cb.add_local(T_I32);
			let l_wentries = cb.add_local(T_I32);
			let l_widx = cb.add_local(T_I32);
			let l_hops = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_setter = cb.add_local(T_I64);
			let l_found_own = cb.add_local(T_I32);
			cb.i64_const(VAL_UNDEF).local_set(l_proto_val);
			cb.i32_const(0).local_set(l_found_own);

			cb.local_get(l_ptr)
				.local_get(p_key)
				.call(self.fn_obj_find_slot)
				.local_tee(l_idx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_entry_ptr);
			cb.i32_load(4).i32_const(3).op(OP_I32_AND).local_tee(l_flags);
			cb.i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_entry_ptr)
				.i32_load(8)
				.i64_load(12)
				.local_tee(l_setter)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(p_obj).i64_store(0);
			cb.local_get(l_setter)
				.i32_const(1)
				.local_get(p_val)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.end();
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_flags)
				.i32_const(1)
				.op(OP_I32_EQ)
				.local_get(l_entry_ptr)
				.i32_load(4)
				.i32_const(8)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_entry_ptr).local_get(p_val).i64_store(8);
			// Preserve non-enumerable (bit 2 = 4) and other upper flags; clear only accessor bits (0..1).
			cb.local_get(l_entry_ptr)
				.local_get(l_entry_ptr)
				.i32_load(4)
				.i32_const(!3i32)
				.op(OP_I32_AND)
				.i32_store(4);
			cb.i32_const(1).local_set(l_found_own);
			cb.i32_const(HDR_GLOBAL_OBJ).i32_load(0).local_set(l_hdr_glob_s);
			cb.local_get(p_obj)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(l_hdr_glob_s)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.local_get(p_obj)
				.op(OP_I32_WRAP_I64)
				.local_get(l_hdr_glob_s)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.local_get(p_key)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(p_key)
				.i32_load(4)
				.local_get(p_val)
				.call(IMP_GLOBAL_SET);
			cb.end();
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_const(self.str_proto as i32)
				.call(self.fn_obj_find_slot)
				.local_tee(l_idx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.local_set(l_proto_val);
			cb.end();

			// Walk prototype chain for inherited setters / getter-only accessors.
			cb.local_get(l_found_own).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(0).local_set(l_hops);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_hops).i32_const(32).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_proto_val)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_proto_val)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_walk_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_walk_ptr).i32_load(12).local_set(l_wentries);
			cb.i64_const(VAL_UNDEF).local_set(l_proto_val);
			cb.local_get(l_walk_ptr)
				.local_get(p_key)
				.call(self.fn_obj_find_slot)
				.local_tee(l_widx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_wentries)
				.local_get(l_widx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_entry_ptr);
			cb.i32_load(4).i32_const(3).op(OP_I32_AND).local_tee(l_flags);
			cb.i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_entry_ptr)
				.i32_load(8)
				.i64_load(12)
				.local_tee(l_setter)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(p_obj).i64_store(0);
			cb.local_get(l_setter)
				.i32_const(1)
				.local_get(p_val)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.end();
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_flags)
				.i32_const(1)
				.op(OP_I32_EQ)
				.local_get(l_entry_ptr)
				.i32_load(4)
				.i32_const(8)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Data property on prototype shadows further chain; write own property.
			cb.br(2);
			cb.end();
			cb.local_get(l_walk_ptr)
				.i32_const(self.str_proto as i32)
				.call(self.fn_obj_find_slot)
				.local_tee(l_widx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_wentries)
				.local_get(l_widx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.local_set(l_proto_val);
			cb.end();
			cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
			cb.br(0);
			cb.end().end();
			cb.end();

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
				.i32_load(4)
				.i32_store(4);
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
			// Function .prototype is non-enumerable (ENTRY_FLAG_NON_ENUM = 4) per ECMA-262.
			cb.local_get(l_entry_ptr);
			cb.local_get(p_obj)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.local_get(p_key)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_AND)
				.if_(T_I32);
			cb.i32_const(4);
			cb.else_();
			cb.i32_const(0);
			cb.end();
			cb.i32_store(4);
			cb.local_get(l_entry_ptr).local_get(p_val).i64_store(8);
			cb.local_get(l_ptr)
				.local_get(l_count)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(4);
			// Maintain lazy O(1) hash table when object reaches >= 16 properties.
			let l_new_cnt_h = cb.add_local(T_I32);
			let l_ht_cap_h = cb.add_local(T_I32);
			let l_ht_ptr_h = cb.add_local(T_I32);
			let l_ht_mask_h = cb.add_local(T_I32);
			let l_ht_slot_h = cb.add_local(T_I32);
			cb.local_get(l_count).i32_const(1).op(OP_I32_ADD).local_set(l_new_cnt_h);
			cb.local_get(l_ptr).i32_load(16).local_set(l_ht_cap_h);
			cb.local_get(l_ptr).i32_load(20).local_set(l_ht_ptr_h);
			cb.local_get(l_ht_cap_h).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_new_cnt_h).i32_const(16).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(l_ptr).i32_const(64).call(self.fn_obj_rehash);
			cb.end();
			cb.else_();
			cb.local_get(l_new_cnt_h)
				.i32_const(1)
				.op(OP_I32_SHL)
				.local_get(l_ht_cap_h)
				.op(OP_I32_GE_U)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_ht_cap_h)
				.i32_const(1)
				.op(OP_I32_SHL)
				.call(self.fn_obj_rehash);
			cb.else_();
			cb.local_get(l_ht_cap_h)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_ht_mask_h);
			cb.local_get(p_key)
				.call(self.fn_str_hash)
				.local_get(l_ht_mask_h)
				.op(OP_I32_AND)
				.local_set(l_ht_slot_h);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ht_ptr_h)
				.local_get(l_ht_slot_h)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_ht_slot_h)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_ht_mask_h)
				.op(OP_I32_AND)
				.local_set(l_ht_slot_h);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ht_ptr_h)
				.local_get(l_ht_slot_h)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_new_cnt_h)
				.i32_store(0);
			cb.end();
			cb.end();
			cb.i32_const(HDR_GLOBAL_OBJ).i32_load(0).local_set(l_hdr_glob_s);
			cb.local_get(p_obj)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(l_hdr_glob_s)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.local_get(p_obj)
				.op(OP_I32_WRAP_I64)
				.local_get(l_hdr_glob_s)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.local_get(p_key)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_key)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(p_key)
				.i32_load(4)
				.local_get(p_val)
				.call(IMP_GLOBAL_SET);
			cb.end();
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

			cb.local_get(p_cap).i32_const(4).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(4).local_set(p_cap);
			cb.end();
			cb.local_get(p_cap).i32_const(16_777_216).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(16_777_216).local_set(p_cap);
			cb.end();

			cb.i32_const(24).call(self.fn_alloc).local_set(l_arr);
			cb.local_get(p_cap)
				.i32_const(8)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_items);

			cb.local_get(l_arr).i32_const(HEAP_TAG_ARR).i32_store(0);
			cb.local_get(l_arr).i32_const(0).i32_store(4);
			cb.local_get(l_arr).local_get(p_cap).i32_store(8);
			cb.local_get(l_arr).local_get(l_items).i32_store(12);
			cb.local_get(l_arr).i32_const(0).i32_store(16);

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
				.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();

			// String bracket indexing: s[i] returns the code point at i >= 0 or undefined.
			cb.local_get(l_tag)
				.i32_const(TAG_HI_STR)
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
			// Route Symbol keys (e.g. "required"[Symbol.for("@hapi/joi/schema")]) through
			// fn_obj_get instead of fn_to_f64(sym) -> NaN -> index 0 ("r")!
			cb.local_get(p_idx)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_idx)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			// Guard against NaN / non-integer / out-of-range keys coercing to index 0.
			let l_sf = cb.add_local(T_F64);
			cb.local_get(p_idx).call(self.fn_to_f64).local_tee(l_sf);
			cb.local_get(l_sf).op(OP_F64_NE).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_sf).call(self.fn_f64_to_i32).local_tee(l_idx);
			cb.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_idx)
				.op(OP_F64_CONVERT_I32_S)
				.local_get(l_sf)
				.op(OP_F64_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_target)
				.op(OP_I32_WRAP_I64)
				.local_get(p_idx)
				.call(self.fn_str_at_fast)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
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
			// Route Symbol keys (e.g. Google xjs a[Symbol.for("jas")]) through expando
			// properties instead of fn_to_f64(sym) -> NaN -> index 0!
			cb.local_get(p_idx)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_idx)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(p_target).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(p_idx)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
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
			// Sparse array safety: only read dense backing buffer when l_idx < l_cap;
			// otherwise look up on the array's expando object (or return undefined).
			cb.local_get(l_idx)
				.local_get(l_ptr)
				.i32_load(8)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			let l_av = cb.add_local(T_I64);
			cb.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_tee(l_av);
			cb.i64_const(VAL_HOLE).op(OP_I64_EQ).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_av).op(OP_RETURN);
			cb.else_();
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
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
			// Route Symbol keys through fn_obj_get instead of trapping in i32.trunc_f64_s(NaN)!
			cb.local_get(p_idx)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_idx)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			let l_tkind = cb.add_local(T_I32);
			let l_tbase = cb.add_local(T_I32);
			let l_taddr = cb.add_local(T_I32);
			let l_tf = cb.add_local(T_F64);
			let l_tab = cb.add_local(T_I32);
			let l_text_id = cb.add_local(T_I32);
			let l_tshift = cb.add_local(T_I32);
			cb.local_get(p_target).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(4).local_set(l_tkind);
			cb.local_get(p_idx).call(self.fn_to_f64).local_tee(l_tf);
			cb.local_get(l_tf).op(OP_F64_NE).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tf)
				.call(self.fn_f64_to_i32)
				.local_set(l_idx);
			cb.local_get(l_idx)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_idx)
				.local_get(l_ptr)
				.i32_load(20)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.local_get(l_tkind)
				.i32_const(TA_KIND_DATAVIEW)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			// External-backed ArrayBuffer (offset +12 != 0): zero-copy direct read.
			cb.local_get(l_ptr).i32_load(8).local_tee(l_tab);
			cb.i32_load(12).local_tee(l_text_id);
			cb.if_(T_VOID);
			cb.i32_const(0).local_set(l_tshift);
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_GE_S)
				.local_get(l_tkind)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_tshift);
			cb.end();
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_GE_S)
				.local_get(l_tkind)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(2).local_set(l_tshift);
			cb.end();
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_F64)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(3).local_set(l_tshift);
			cb.end();
			cb.local_get(l_text_id)
				.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_idx)
				.local_get(l_tshift)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_tkind)
				.i32_const(1)
				.call(IMP_EXT_AB_READ)
				.op(OP_RETURN);
			cb.end();
			// Detached ArrayBuffer (ext_id == 0 && data_ptr == 0)
			cb.local_get(l_tab).i32_load(8).op(OP_I32_EQZ).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			// base = ab.data_ptr + ta.byte_offset
			cb.local_get(l_tab)
				.i32_load(8)
				.local_get(l_ptr)
				.i32_load(12)
				.op(OP_I32_ADD)
				.local_set(l_tbase);
			// Uint8 / Uint8Clamped (kind 0, 8)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U8)
				.op(OP_I32_EQ)
				.local_get(l_tkind)
				.i32_const(TA_KIND_U8C)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			// Int8 (kind 1)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_I8)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(24)
				.op(OP_I32_SHL)
				.i32_const(24)
				.op(OP_I32_SHR_S)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			// Uint16 (kind 2)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_taddr);
			cb.i32_load8_u(0)
				.local_get(l_taddr)
				.i32_load8_u(1)
				.i32_const(8)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			// Int16 (kind 3)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_taddr);
			cb.i32_load8_u(0)
				.local_get(l_taddr)
				.i32_load8_u(1)
				.i32_const(8)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.i32_const(16)
				.op(OP_I32_SHL)
				.i32_const(16)
				.op(OP_I32_SHR_S)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			// Uint32 (kind 4)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			// Int32 (kind 5)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_I32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			// Float32 (kind 6) -> delegate to __dv_get(target, idx*4, TA_KIND_F32, 1)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(l_idx)
				.i32_const(2)
				.op(OP_I32_SHL)
				.i32_const(TA_KIND_F32)
				.i32_const(1)
				.call(self.fn_dv_get)
				.op(OP_RETURN);
			cb.end();
			// Float64 (kind 7)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_F64)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			// Numbers and booleans fall through to fn_obj_get so dynamic bracket lookups
			// like `(99)[k](16)` resolve Number.prototype / Boolean.prototype methods.
			cb.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_NE)
				.local_get(l_tag)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.op(OP_RETURN);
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
				.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Route non-numeric string keys (e.g. arr["foo"] = v) through fn_obj_set
			// instead of truncating NaN to index 0 and corrupting arr[0]!
			// Numeric string keys (e.g. arr["0"] = v) still fall through to indexed storage.
			cb.local_get(p_idx)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_kptr = cb.add_local(T_I32);
			let l_klen = cb.add_local(T_I32);
			let l_kb0 = cb.add_local(T_I32);
			cb.local_get(p_idx).op(OP_I32_WRAP_I64).local_tee(l_kptr);
			cb.i32_load(4).local_set(l_klen);
			cb.local_get(l_klen).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(p_target)
				.local_get(l_kptr)
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_kptr).i32_load8_u(8).local_set(l_kb0);
			cb.local_get(l_kb0)
				.i32_const(48)
				.op(OP_I32_LT_U)
				.local_get(l_kb0)
				.i32_const(57)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(l_kptr)
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			// Route Symbol keys through expando storage instead of truncating NaN to index 0!
			cb.local_get(p_idx)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_idx)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(p_target).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(p_idx)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_idx);
			cb.local_get(l_idx).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Sparse array index (>= 1M): store on expando object to avoid dense OOM-cap
			// and i32 wraparound in `(l_idx + 1) * 16`.
			cb.local_get(l_idx).i32_const(1_048_576).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_ptr).i32_load(4).local_set(l_len);
			cb.local_get(l_ptr).i32_load(8).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(12).local_set(l_items);
			cb.local_get(l_len).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cap).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_const(VAL_HOLE)
				.i64_store(0);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_idx).local_get(l_len).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(4);
			cb.end();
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
				.i64_const(VAL_HOLE)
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

			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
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
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_idx)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_idx)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(p_idx)
				.call(self.stdlib.fn_to_prop_key)
				.local_get(p_val)
				.call(self.fn_obj_set)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			let l_tkind = cb.add_local(T_I32);
			let l_tbase = cb.add_local(T_I32);
			let l_taddr = cb.add_local(T_I32);
			let l_iv = cb.add_local(T_I32);
			let l_tf = cb.add_local(T_F64);
			let l_tab = cb.add_local(T_I32);
			let l_text_id = cb.add_local(T_I32);
			let l_tshift = cb.add_local(T_I32);
			cb.local_get(p_target).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(4).local_set(l_tkind);
			cb.local_get(p_idx).call(self.fn_to_f64).local_tee(l_tf);
			cb.local_get(l_tf).op(OP_F64_NE).if_(T_VOID);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tf)
				.call(self.fn_f64_to_i32)
				.local_set(l_idx);
			cb.local_get(l_idx)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_idx)
				.local_get(l_ptr)
				.i32_load(20)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.local_get(l_tkind)
				.i32_const(TA_KIND_DATAVIEW)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			// External-backed ArrayBuffer (offset +12 != 0): zero-copy direct write.
			cb.local_get(l_ptr).i32_load(8).local_tee(l_tab);
			cb.i32_load(12).local_tee(l_text_id);
			cb.if_(T_VOID);
			cb.i32_const(0).local_set(l_tshift);
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_GE_S)
				.local_get(l_tkind)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_tshift);
			cb.end();
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_GE_S)
				.local_get(l_tkind)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(2).local_set(l_tshift);
			cb.end();
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_F64)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(3).local_set(l_tshift);
			cb.end();
			cb.local_get(l_text_id)
				.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_idx)
				.local_get(l_tshift)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_tkind)
				.i32_const(1)
				.local_get(p_val)
				.call(self.fn_to_f64)
				.op(OP_I64_REINTERPRET_F64)
				.call(IMP_EXT_AB_WRITE);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Detached ArrayBuffer (ext_id == 0 && data_ptr == 0): no-op
			cb.local_get(l_tab).i32_load(8).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tab)
				.i32_load(8)
				.local_get(l_ptr)
				.i32_load(12)
				.op(OP_I32_ADD)
				.local_set(l_tbase);
			// Uint8 / Int8 (kind 0, 1)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U8)
				.op(OP_I32_EQ)
				.local_get(l_tkind)
				.i32_const(TA_KIND_I8)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.local_get(p_val)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.i32_store8(0);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Uint8Clamped (kind 8): ECMAScript ToUint8Clamp (round half to even)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U8C)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_val)
				.call(self.fn_to_f64)
				.call(self.stdlib.fn_clamp_u8_even)
				.local_set(l_iv);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.local_get(l_iv)
				.i32_store8(0);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Uint16 / Int16 (kind 2, 3)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_EQ)
				.local_get(l_tkind)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_val)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_iv);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_taddr);
			cb.local_get(l_iv).i32_store8(0);
			cb.local_get(l_taddr)
				.local_get(l_iv)
				.i32_const(8)
				.op(OP_I32_SHR_U)
				.i32_store8(1);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Uint32 / Int32 (kind 4, 5)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_EQ)
				.local_get(l_tkind)
				.i32_const(TA_KIND_I32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(p_val)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.i32_store(0);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Float32 (kind 6)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_target)
				.local_get(l_idx)
				.i32_const(2)
				.op(OP_I32_SHL)
				.local_get(p_val)
				.i32_const(TA_KIND_F32)
				.i32_const(1)
				.call(self.fn_dv_set);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			// Float64 (kind 7)
			cb.local_get(l_tkind)
				.i32_const(TA_KIND_F64)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_tbase)
				.local_get(l_idx)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(p_val)
				.call(self.fn_to_f64)
				.op(OP_I64_REINTERPRET_F64)
				.i64_store(0);
			cb.local_get(p_val).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(p_val).op(OP_RETURN);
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
			let l_tag = cb.add_local(T_I32);
			let l_target = cb.add_local(T_I64);
			let l_handler = cb.add_local(T_I64);
			let l_trap = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			let l_saved_ovf = cb.add_local(T_I32);
			let l_args_arr = cb.add_local(T_I64);
			let l_j = cb.add_local(T_I32);
			let l_ovf_len = cb.add_local(T_I32);
			let l_ovf_items = cb.add_local(T_I32);
			let l_res = cb.add_local(T_I64);
			let k_apply = self.intern_string("apply");

			cb.local_get(0).extract_tag_hi().local_tee(l_tag);
			cb.i32_const(TAG_HI_CLOSURE).op(OP_I32_NE).if_(T_VOID);
			// Handle callable Proxy (TAG_HI_OBJ + HEAP_TAG_PROXY)
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_saved_ovf);
			cb.local_get(l_ptr).i64_load(4).local_set(l_target);
			cb.local_get(l_ptr).i64_load(12).local_set(l_handler);
			cb.local_get(l_handler)
				.i32_const(k_apply as i32)
				.call(self.fn_obj_get)
				.local_set(l_trap);
			cb.local_get(l_trap)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.local_get(l_trap)
				.i64_const(VAL_NULL)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			// Pack incoming args into an Array for handler.apply(target, thisArg, argumentsList)
			cb.local_get(1).call(self.fn_new_arr).local_set(l_args_arr);
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				cb.local_get(l_args_arr)
					.local_get((2 + i) as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.local_get(l_saved_ovf)
				.i32_const(0)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_saved_ovf).i32_load(4).local_set(l_ovf_len);
			cb.local_get(l_saved_ovf).i32_load(12).local_set(l_ovf_items);
			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j)
				.local_get(l_ovf_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_args_arr)
				.local_get(l_ovf_items)
				.local_get(l_j)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.end();
			// Invoke trap.call(handler, target, saved_this, args_arr)
			cb.i32_const(HDR_THIS_VAL).local_get(l_handler).i64_store(0);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.local_get(l_trap)
				.i32_const(3)
				.local_get(l_target)
				.local_get(l_saved_this)
				.local_get(l_args_arr)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_res);
			cb.i32_const(HDR_OVERFLOW_ARGS).local_get(l_saved_ovf).i32_store(0);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.local_get(l_res).op(OP_RETURN);
			cb.end();
			// No apply trap: forward call directly to target with HDR_THIS_VAL and HDR_OVERFLOW_ARGS intact
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.i32_const(HDR_OVERFLOW_ARGS).local_get(l_saved_ovf).i32_store(0);
			cb.local_get(l_target)
				.local_get(1)
				.local_get(2)
				.local_get(3)
				.local_get(4)
				.local_get(5)
				.local_get(6)
				.local_get(7)
				.call(self.fn_call_closure)
				.op(OP_RETURN);
			cb.end();
			cb.end();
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

		// 19b. __new_bigint(val: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_ptr);
			cb.i32_const(HEAP_TAG_BIGINT).i32_store(0);
			cb.local_get(l_ptr).i32_const(0).i32_store(4);
			cb.local_get(l_ptr).local_get(0).i64_store(8);
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_BIGINT);
			self.add_func(t, cb.encode_body());
		}

		// 19c. __bigint_binop(a: i64, b: i64, op: i32) -> i64
		// op: 0=add, 1=sub, 2=mul, 3=div_s, 4=rem_s, 5=and, 6=or, 7=xor, 8=shl, 9=shr_s
		{
			let t = self.add_type(&[T_I64, T_I64, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let p_a = 0;
			let p_b = 1;
			let p_op = 2;
			let l_a = cb.add_local(T_I64);
			let l_b = cb.add_local(T_I64);
			let l_res = cb.add_local(T_I64);

			// Unwrap a
			cb.local_get(p_a)
				.extract_tag_hi()
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.if_(T_I64);
			cb.local_get(p_a).op(OP_I32_WRAP_I64).i64_load(8);
			cb.else_();
			cb.local_get(p_a).call(self.fn_to_f64).op(OP_I64_TRUNC_F64_S);
			cb.end();
			cb.local_set(l_a);

			// Unwrap b
			cb.local_get(p_b)
				.extract_tag_hi()
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.if_(T_I64);
			cb.local_get(p_b).op(OP_I32_WRAP_I64).i64_load(8);
			cb.else_();
			cb.local_get(p_b).call(self.fn_to_f64).op(OP_I64_TRUNC_F64_S);
			cb.end();
			cb.local_set(l_b);

			cb.i64_const(0).local_set(l_res);
			let ops: [(i32, u8); 10] = [
				(0, OP_I64_ADD),
				(1, OP_I64_SUB),
				(2, OP_I64_MUL),
				(3, OP_I64_DIV_S),
				(4, OP_I64_REM_S),
				(5, OP_I64_AND),
				(6, OP_I64_OR),
				(7, OP_I64_XOR),
				(8, OP_I64_SHL),
				(9, OP_I64_SHR_S),
			];
			for (code, wasm_op) in ops {
				cb.local_get(p_op).i32_const(code).op(OP_I32_EQ).if_(T_VOID);
				cb.local_get(l_a)
					.local_get(l_b)
					.op(wasm_op)
					.call(self.fn_new_bigint)
					.op(OP_RETURN);
				cb.end();
			}
			cb.local_get(l_res).call(self.fn_new_bigint);
			self.add_func(t, cb.encode_body());
		}

		// 19d. __typeof(v: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_tag = cb.add_local(T_I32);
			let l_cur = cb.add_local(T_I64);
			let l_hops = cb.add_local(T_I32);
			cb.local_get(0).extract_tag_hi().local_tee(l_tag);
			cb.i32_const(TAG_HI_UNDEF).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(self.str_undefined as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag).i32_const(TAG_HI_NULL).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(self.str_type_object as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag).i32_const(TAG_HI_BOOL).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(self.str_type_boolean as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag).i32_const(TAG_HI_STR).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(self.str_type_string as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_type_function as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_type_bigint as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_GE_U)
				.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_type_symbol as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			// Unwrap Proxy chain: typeof new Proxy(fn, handler) === "function"
			cb.local_get(0).local_set(l_cur);
			cb.i32_const(0).local_set(l_hops);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_hops).i32_const(16).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_cur)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_cur)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_cur)
				.op(OP_I32_WRAP_I64)
				.i64_load(4)
				.local_set(l_cur);
			cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_cur)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(self.str_type_function as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.i32_const(self.str_type_object as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.i32_const(self.str_type_number as i32)
				.box_tag_from_payload(TAG_HI_STR);
			self.add_func(t, cb.encode_body());
		}

		// Helper closure: compute element-size log2 shift (0,1,2,3) from `kind` local
		let emit_kind_shift = |cb: &mut CodeBuilder, l_kind: u32, l_shift: u32| {
			cb.i32_const(0).local_set(l_shift);
			cb.local_get(l_kind)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_GE_S)
				.local_get(l_kind)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_shift);
			cb.end();
			cb.local_get(l_kind)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_GE_S)
				.local_get(l_kind)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(2).local_set(l_shift);
			cb.end();
			cb.local_get(l_kind)
				.i32_const(TA_KIND_F64)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(3).local_set(l_shift);
			cb.end();
		};

		// 19e. __new_ab(byteLen: i32) -> i64
		// Allocates a zero-initialized byte-backed ArrayBuffer in linear memory.
		{
			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let p_len = 0;
			let l_ab = cb.add_local(T_I32);
			let l_data = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);

			let l_ab_err = cb.add_local(T_I64);
			let str_inv_ab_len = self.intern_string("Invalid array buffer length");
			cb.local_get(p_len)
				.i32_const(0)
				.op(OP_I32_LT_S)
				.local_get(p_len)
				.i32_const(268_435_456)
				.op(OP_I32_GT_S)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
				.i32_const(str_inv_ab_len as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.local_set(l_ab_err);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL).local_get(l_ab_err).i64_store(0);
			cb.i32_const(0).local_set(p_len);
			cb.end();

			cb.i32_const(16).call(self.fn_alloc).local_set(l_ab);
			cb.local_get(p_len).call(self.fn_alloc).local_set(l_data);

			// Zero-initialize byte buffer
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(p_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_data)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_const(0)
				.i32_store8(0);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_ab).i32_const(HEAP_TAG_ARRAYBUF).i32_store(0);
			cb.local_get(l_ab).local_get(p_len).i32_store(4);
			cb.local_get(l_ab).local_get(l_data).i32_store(8);
			cb.local_get(l_ab).i32_const(0).i32_store(12);
			cb.local_get(l_ab).box_tag_from_payload(TAG_HI_ARRAYBUF);
			self.add_func(t, cb.encode_body());
		}

		// 19f. __arr_to_ab(arrPtr: i32) -> i64
		// Converts a TAG_HI_ARR of numbers into a byte-backed ArrayBuffer.
		{
			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let p_arr = 0;
			let l_len = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_ab_val = cb.add_local(T_I64);
			let l_data = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);

			cb.local_get(p_arr).i32_load(4).local_set(l_len);
			cb.local_get(p_arr).i32_load(12).local_set(l_items);
			cb.local_get(l_len).call(self.fn_new_ab).local_tee(l_ab_val);
			cb.op(OP_I32_WRAP_I64).i32_load(8).local_set(l_data);

			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_data)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.local_get(l_items)
				.local_get(l_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.i32_store8(0);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_ab_val);
			self.add_func(t, cb.encode_body());
		}

		// 19g. __new_ta(kind: i32, a0: i64, a1: i64, a2: i64) -> i64
		// Generic constructor for all TypedArrays (0..8) and DataView (9).
		{
			let t = self.add_type(&[T_I32, T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(4);
			let p_kind = 0;
			let p_a0 = 1;
			let p_a1 = 2;
			let p_a2 = 3;
			let l_shift = cb.add_local(T_I32);
			let l_tag0 = cb.add_local(T_I32);
			let l_ab_ptr = cb.add_local(T_I32);
			let l_byte_off = cb.add_local(T_I32);
			let l_byte_len = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_ta = cb.add_local(T_I32);
			let l_ta_val = cb.add_local(T_I64);
			let l_ab_bl = cb.add_local(T_I32);

			emit_kind_shift(&mut cb, p_kind, l_shift);
			cb.local_get(p_a0).extract_tag_hi().local_set(l_tag0);

			// Case 1: a0 is ArrayBuffer -> create zero-copy VIEW over a0
			cb.local_get(l_tag0)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_a0).op(OP_I32_WRAP_I64).local_tee(l_ab_ptr);
			cb.i32_load(4).local_set(l_ab_bl);
			// byteOffset = a1 !== undefined ? toI32(a1) : 0
			cb.i32_const(0).local_set(l_byte_off);
			cb.local_get(p_a1)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_a1)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_byte_off);
			cb.end();
			cb.local_get(l_byte_off)
				.i32_const(0)
				.op(OP_I32_LT_S)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_byte_off);
			cb.end();
			cb.local_get(l_byte_off)
				.local_get(l_ab_bl)
				.op(OP_I32_GT_S)
				.if_(T_VOID);
			cb.local_get(l_ab_bl).local_set(l_byte_off);
			cb.end();
			// length / byteLength from a2 or remaining bytes
			cb.local_get(p_a2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.if_(T_VOID);
			cb.local_get(l_ab_bl)
				.local_get(l_byte_off)
				.op(OP_I32_SUB)
				.local_get(l_shift)
				.op(OP_I32_SHR_U)
				.local_tee(l_len);
			cb.local_get(l_shift)
				.op(OP_I32_SHL)
				.local_set(l_byte_len);
			cb.else_();
			cb.local_get(p_a2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_len);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_len);
			cb.end();
			cb.local_get(l_len)
				.local_get(l_shift)
				.op(OP_I32_SHL)
				.local_set(l_byte_len);
			cb.end();
			cb.i32_const(28).call(self.fn_alloc).local_tee(l_ta);
			cb.i32_const(HEAP_TAG_TA).i32_store(0);
			cb.local_get(l_ta).local_get(p_kind).i32_store(4);
			cb.local_get(l_ta).local_get(l_ab_ptr).i32_store(8);
			cb.local_get(l_ta).local_get(l_byte_off).i32_store(12);
			cb.local_get(l_ta).local_get(l_byte_len).i32_store(16);
			cb.local_get(l_ta).local_get(l_len).i32_store(20);
			cb.local_get(l_ta).i32_const(0).i32_store(24);
			cb.local_get(l_ta)
				.box_tag_from_payload(TAG_HI_TA)
				.op(OP_RETURN);
			cb.end();

			// Case 2: a0 is TypedArray or Array -> allocate fresh buffer & copy elements
			cb.local_get(l_tag0)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.local_get(l_tag0)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_tag0)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.local_get(p_a0).op(OP_I32_WRAP_I64).i32_load(20);
			cb.else_();
			cb.local_get(p_a0).op(OP_I32_WRAP_I64).i32_load(4);
			cb.end();
			cb.local_tee(l_len);
			cb.local_get(l_shift)
				.op(OP_I32_SHL)
				.local_tee(l_byte_len);
			cb.call(self.fn_new_ab)
				.op(OP_I32_WRAP_I64)
				.local_set(l_ab_ptr);
			cb.i32_const(28).call(self.fn_alloc).local_tee(l_ta);
			cb.i32_const(HEAP_TAG_TA).i32_store(0);
			cb.local_get(l_ta).local_get(p_kind).i32_store(4);
			cb.local_get(l_ta).local_get(l_ab_ptr).i32_store(8);
			cb.local_get(l_ta).i32_const(0).i32_store(12);
			cb.local_get(l_ta).local_get(l_byte_len).i32_store(16);
			cb.local_get(l_ta).local_get(l_len).i32_store(20);
			cb.local_get(l_ta).i32_const(0).i32_store(24);
			cb.local_get(l_ta)
				.box_tag_from_payload(TAG_HI_TA)
				.local_tee(l_ta_val);
			cb.local_get(p_a0)
				.f64_const(0.0)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_ta_set);
			cb.local_get(l_ta_val).op(OP_RETURN);
			cb.end();

			// Case 3: a0 is length (number or undefined)
			let l_ta_f = cb.add_local(T_F64);
			let l_ta_max = cb.add_local(T_I32);
			let l_ta_err = cb.add_local(T_I64);
			let str_inv_ta_len = self.intern_string("Invalid typed array length");
			cb.i32_const(0).local_set(l_len);
			cb.local_get(p_a0)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_a0).call(self.fn_to_f64).local_set(l_ta_f);
			cb.i32_const(268_435_456)
				.local_get(l_shift)
				.op(OP_I32_SHR_U)
				.local_set(l_ta_max);
			cb.local_get(l_ta_f)
				.f64_const(0.0)
				.op(OP_F64_LT)
				.local_get(l_ta_f)
				.local_get(l_ta_max)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_F64_GT)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
				.i32_const(str_inv_ta_len as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.local_set(l_ta_err);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL).local_get(l_ta_err).i64_store(0);
			cb.i32_const(0).local_set(l_len);
			cb.else_();
			cb.local_get(l_ta_f)
				.call(self.fn_f64_to_i32)
				.local_set(l_len);
			cb.end();
			cb.end();
			cb.local_get(l_len).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_len);
			cb.end();
			cb.local_get(l_len)
				.local_get(l_shift)
				.op(OP_I32_SHL)
				.local_tee(l_byte_len);
			cb.call(self.fn_new_ab)
				.op(OP_I32_WRAP_I64)
				.local_set(l_ab_ptr);
			cb.i32_const(28).call(self.fn_alloc).local_tee(l_ta);
			cb.i32_const(HEAP_TAG_TA).i32_store(0);
			cb.local_get(l_ta).local_get(p_kind).i32_store(4);
			cb.local_get(l_ta).local_get(l_ab_ptr).i32_store(8);
			cb.local_get(l_ta).i32_const(0).i32_store(12);
			cb.local_get(l_ta).local_get(l_byte_len).i32_store(16);
			cb.local_get(l_ta).local_get(l_len).i32_store(20);
			cb.local_get(l_ta).i32_const(0).i32_store(24);
			cb.local_get(l_ta).box_tag_from_payload(TAG_HI_TA);
			self.add_func(t, cb.encode_body());
		}

		// 19h. __ta_subarray(taVal: i64, beginVal: i64, endVal: i64) -> i64
		// Returns a zero-copy VIEW over the same ArrayBuffer.
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let p_ta = 0;
			let p_begin = 1;
			let p_end = 2;
			let l_ptr = cb.add_local(T_I32);
			let l_kind = cb.add_local(T_I32);
			let l_shift = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_e = cb.add_local(T_I32);
			let l_new_len = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);

			// If plain TAG_HI_ARR, upgrade via __ta_slice
			cb.local_get(p_ta)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_ta)
				.local_get(p_begin)
				.local_get(p_end)
				.call(self.fn_ta_slice)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(p_ta)
				.extract_tag_hi()
				.i32_const(TAG_HI_TA)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			cb.local_get(p_ta).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(4).local_set(l_kind);
			cb.local_get(l_ptr).i32_load(20).local_set(l_len);
			emit_kind_shift(&mut cb, l_kind, l_shift);

			// Clamp begin
			cb.i32_const(0).local_set(l_b);
			cb.local_get(p_begin)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_begin)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_b);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_len)
				.local_get(l_b)
				.op(OP_I32_ADD)
				.local_set(l_b);
			cb.end();
			cb.local_get(l_b).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_b);
			cb.end();
			cb.local_get(l_b)
				.local_get(l_len)
				.op(OP_I32_GT_S)
				.if_(T_VOID);
			cb.local_get(l_len).local_set(l_b);
			cb.end();
			cb.end();

			// Clamp end
			cb.local_get(l_len).local_set(l_e);
			cb.local_get(p_end)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_end)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_e);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_len)
				.local_get(l_e)
				.op(OP_I32_ADD)
				.local_set(l_e);
			cb.end();
			cb.local_get(l_e).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_e);
			cb.end();
			cb.local_get(l_e)
				.local_get(l_len)
				.op(OP_I32_GT_S)
				.if_(T_VOID);
			cb.local_get(l_len).local_set(l_e);
			cb.end();
			cb.end();

			cb.local_get(l_e)
				.local_get(l_b)
				.op(OP_I32_SUB)
				.local_tee(l_new_len);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_new_len);
			cb.end();

			cb.i32_const(28).call(self.fn_alloc).local_tee(l_out);
			cb.i32_const(HEAP_TAG_TA).i32_store(0);
			cb.local_get(l_out).local_get(l_kind).i32_store(4);
			cb.local_get(l_out)
				.local_get(l_ptr)
				.i32_load(8)
				.i32_store(8);
			cb.local_get(l_out)
				.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_b)
				.local_get(l_shift)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_store(12);
			cb.local_get(l_out)
				.local_get(l_new_len)
				.local_get(l_shift)
				.op(OP_I32_SHL)
				.i32_store(16);
			cb.local_get(l_out).local_get(l_new_len).i32_store(20);
			cb.local_get(l_out).i32_const(0).i32_store(24);
			cb.local_get(l_out).box_tag_from_payload(TAG_HI_TA);
			self.add_func(t, cb.encode_body());
		}

		// 19i. __ta_slice(val: i64, beginVal: i64, endVal: i64) -> i64
		// Copies slice of TypedArray, ArrayBuffer, or plain Array into a fresh buffer/array.
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let p_val = 0;
			let p_begin = 1;
			let p_end = 2;
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_kind = cb.add_local(T_I32);
			let l_shift = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_e = cb.add_local(T_I32);
			let l_new_len = cb.add_local(T_I32);
			let l_new_bl = cb.add_local(T_I32);
			let l_ab_val = cb.add_local(T_I64);
			let l_src_data = cb.add_local(T_I32);
			let l_dst_data = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);

			cb.local_get(p_val).extract_tag_hi().local_set(l_tag);
			cb.local_get(p_val).op(OP_I32_WRAP_I64).local_set(l_ptr);

			// Plain Array.prototype.slice
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_len);
			cb.local_get(l_len)
				.local_get(l_ptr)
				.i32_load(8)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(8).local_set(l_len);
			cb.end();
			cb.i32_const(0).local_set(l_b);
			cb.local_get(p_begin)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_begin)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_b);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_len).local_get(l_b).op(OP_I32_ADD).local_set(l_b);
			cb.end();
			cb.local_get(l_b).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_b);
			cb.end();
			cb.local_get(l_b).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_len).local_set(l_b);
			cb.end();
			cb.end();
			cb.local_get(l_len).local_set(l_e);
			cb.local_get(p_end)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_end)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_e);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_len).local_get(l_e).op(OP_I32_ADD).local_set(l_e);
			cb.end();
			cb.local_get(l_e).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_e);
			cb.end();
			cb.local_get(l_e).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_len).local_set(l_e);
			cb.end();
			cb.end();
			cb.local_get(l_e).local_get(l_b).op(OP_I32_SUB).local_tee(l_new_len);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_new_len);
			cb.end();
			cb.local_get(l_new_len).call(self.fn_new_arr).local_set(l_ab_val);
			cb.local_get(l_ptr).i32_load(12).local_set(l_src_data);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_new_len).op(OP_I32_GE_S).br_if(1);
			cb.local_get(l_ab_val)
				.local_get(l_src_data)
				.local_get(l_b)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ab_val).op(OP_RETURN);
			cb.end();

			// TypedArray or ArrayBuffer slice
			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_NE)
				.local_get(l_tag)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			let l_src_ab = cb.add_local(T_I32);
			let l_ext_id = cb.add_local(T_I32);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(TA_KIND_U8).local_set(l_kind);
			cb.i32_const(0).local_set(l_shift);
			cb.local_get(l_ptr).i32_load(4).local_set(l_len);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ext_id);
			cb.if_(T_VOID);
			cb.i32_const(0).local_set(l_src_data);
			cb.else_();
			cb.local_get(l_ptr).i32_load(8).local_set(l_src_data);
			cb.end();
			cb.else_();
			cb.local_get(l_ptr).i32_load(4).local_set(l_kind);
			emit_kind_shift(&mut cb, l_kind, l_shift);
			cb.local_get(l_ptr).i32_load(8).local_tee(l_src_ab);
			cb.i32_load(12).local_tee(l_ext_id);
			cb.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(20).local_set(l_len);
			cb.local_get(l_ptr).i32_load(12).local_set(l_src_data);
			cb.else_();
			cb.local_get(l_src_ab).i32_load(8).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(0).local_set(l_len);
			cb.i32_const(0).local_set(l_src_data);
			cb.else_();
			cb.local_get(l_ptr).i32_load(20).local_set(l_len);
			cb.local_get(l_src_ab)
				.i32_load(8)
				.local_get(l_ptr)
				.i32_load(12)
				.op(OP_I32_ADD)
				.local_set(l_src_data);
			cb.end();
			cb.end();
			cb.end();

			// Clamp begin/end
			cb.i32_const(0).local_set(l_b);
			cb.local_get(p_begin)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_begin)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_b);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_len).local_get(l_b).op(OP_I32_ADD).local_set(l_b);
			cb.end();
			cb.local_get(l_b).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_b);
			cb.end();
			cb.local_get(l_b).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_len).local_set(l_b);
			cb.end();
			cb.end();

			cb.local_get(l_len).local_set(l_e);
			cb.local_get(p_end)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_end)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_e);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_len).local_get(l_e).op(OP_I32_ADD).local_set(l_e);
			cb.end();
			cb.local_get(l_e).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_e);
			cb.end();
			cb.local_get(l_e).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_len).local_set(l_e);
			cb.end();
			cb.end();

			cb.local_get(l_e).local_get(l_b).op(OP_I32_SUB).local_tee(l_new_len);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_new_len);
			cb.end();

			cb.local_get(l_new_len)
				.local_get(l_shift)
				.op(OP_I32_SHL)
				.local_tee(l_new_bl);
			cb.call(self.fn_new_ab).local_tee(l_ab_val);
			cb.op(OP_I32_WRAP_I64).i32_load(8).local_set(l_dst_data);

			// Advance src_data by begin * elem_size
			cb.local_get(l_src_data)
				.local_get(l_b)
				.local_get(l_shift)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_set(l_src_data);

			cb.local_get(l_ext_id).if_(T_VOID);
			cb.local_get(l_ext_id)
				.local_get(l_src_data)
				.local_get(l_dst_data)
				.local_get(l_new_bl)
				.call(IMP_EXT_AB_COPY_TO_JS);
			cb.else_();
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_new_bl).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_dst_data)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.local_get(l_src_data)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_store8(0);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ab_val).op(OP_RETURN);
			cb.end();

			cb.i32_const(28).call(self.fn_alloc).local_tee(l_out);
			cb.i32_const(HEAP_TAG_TA).i32_store(0);
			cb.local_get(l_out).local_get(l_kind).i32_store(4);
			cb.local_get(l_out)
				.local_get(l_ab_val)
				.op(OP_I32_WRAP_I64)
				.i32_store(8);
			cb.local_get(l_out).i32_const(0).i32_store(12);
			cb.local_get(l_out).local_get(l_new_bl).i32_store(16);
			cb.local_get(l_out).local_get(l_new_len).i32_store(20);
			cb.local_get(l_out).i32_const(0).i32_store(24);
			cb.local_get(l_out).box_tag_from_payload(TAG_HI_TA);
			self.add_func(t, cb.encode_body());
		}

		// 19j. __ta_set(dstVal: i64, srcVal: i64, offsetVal: i64) -> void
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[]);
			let mut cb = CodeBuilder::new(3);
			let p_dst = 0;
			let p_src = 1;
			let p_off = 2;
			let l_off = cb.add_local(T_I32);
			let l_stag = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);

			cb.local_get(p_dst)
				.extract_tag_hi()
				.i32_const(TAG_HI_TA)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_off);
			cb.local_get(p_off)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(p_off)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_off);
			cb.end();

			cb.local_get(p_src).extract_tag_hi().local_set(l_stag);
			cb.local_get(l_stag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_src).op(OP_I32_WRAP_I64).i32_load(20).local_set(l_slen);
			cb.else_();
			cb.local_get(l_stag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(p_src).op(OP_I32_WRAP_I64).i32_load(4).local_set(l_slen);
			cb.else_();
			cb.op(OP_RETURN);
			cb.end();
			cb.end();

			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_slen).op(OP_I32_GE_S).br_if(1);
			cb.local_get(p_dst)
				.local_get(l_off)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.local_get(p_src)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.fn_arr_set)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			self.add_func(t, cb.encode_body());
		}

		// 19k. __dv_get(dvVal: i64, byteOffset: i32, kind: i32, littleEndian: i32) -> i64
		// Unaligned endian-aware DataView getter for u8/i8/u16/i16/u32/i32/f32/f64.
		{
			let t = self.add_type(&[T_I64, T_I32, T_I32, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(4);
			let p_dv = 0;
			let p_off = 1;
			let p_kind = 2;
			let p_le = 3;
			let l_ptr = cb.add_local(T_I32);
			let l_addr = cb.add_local(T_I32);
			let l_v32 = cb.add_local(T_I32);
			let l_v64 = cb.add_local(T_I64);
			let l_b = cb.add_local(T_I32);
			let l_ab = cb.add_local(T_I32);
			let l_ext_id = cb.add_local(T_I32);

			cb.local_get(p_dv)
				.extract_tag_hi()
				.i32_const(TAG_HI_TA)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.f64_const(f64::NAN).op(OP_I64_REINTERPRET_F64).op(OP_RETURN);
			cb.end();

			cb.local_get(p_dv).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(8).local_tee(l_ab);
			cb.i32_load(12).local_tee(l_ext_id);
			cb.if_(T_VOID);
			cb.local_get(l_ext_id)
				.local_get(l_ptr)
				.i32_load(12)
				.local_get(p_off)
				.op(OP_I32_ADD)
				.local_get(p_kind)
				.local_get(p_le)
				.call(IMP_EXT_AB_READ)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ab).i32_load(8).op(OP_I32_EQZ).if_(T_VOID);
			cb.f64_const(f64::NAN).op(OP_I64_REINTERPRET_F64).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ab)
				.i32_load(8)
				.local_get(l_ptr)
				.i32_load(12)
				.op(OP_I32_ADD)
				.local_get(p_off)
				.op(OP_I32_ADD)
				.local_set(l_addr);

			// u8 / i8
			cb.local_get(p_kind).i32_const(TA_KIND_U8).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_addr)
				.i32_load8_u(0)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_kind).i32_const(TA_KIND_I8).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_addr)
				.i32_load8_u(0)
				.i32_const(24)
				.op(OP_I32_SHL)
				.i32_const(24)
				.op(OP_I32_SHR_S)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();

			// u16 / i16
			cb.local_get(p_kind)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_EQ)
				.local_get(p_kind)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_le).if_(T_I32);
			cb.local_get(l_addr)
				.i32_load8_u(0)
				.local_get(l_addr)
				.i32_load8_u(1)
				.i32_const(8)
				.op(OP_I32_SHL)
				.op(OP_I32_OR);
			cb.else_();
			cb.local_get(l_addr)
				.i32_load8_u(0)
				.i32_const(8)
				.op(OP_I32_SHL)
				.local_get(l_addr)
				.i32_load8_u(1)
				.op(OP_I32_OR);
			cb.end();
			cb.local_set(l_v32);
			cb.local_get(p_kind).i32_const(TA_KIND_I16).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_v32)
				.i32_const(16)
				.op(OP_I32_SHL)
				.i32_const(16)
				.op(OP_I32_SHR_S)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_v32)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();

			// u32 / i32 / f32
			cb.local_get(p_kind)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_GE_S)
				.local_get(p_kind)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_le).if_(T_I32);
			cb.local_get(l_addr)
				.i32_load8_u(0)
				.local_get(l_addr)
				.i32_load8_u(1)
				.i32_const(8)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_addr)
				.i32_load8_u(2)
				.i32_const(16)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_addr)
				.i32_load8_u(3)
				.i32_const(24)
				.op(OP_I32_SHL)
				.op(OP_I32_OR);
			cb.else_();
			cb.local_get(l_addr)
				.i32_load8_u(0)
				.i32_const(24)
				.op(OP_I32_SHL)
				.local_get(l_addr)
				.i32_load8_u(1)
				.i32_const(16)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_addr)
				.i32_load8_u(2)
				.i32_const(8)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_addr)
				.i32_load8_u(3)
				.op(OP_I32_OR);
			cb.end();
			cb.local_set(l_v32);
			cb.local_get(p_kind).i32_const(TA_KIND_U32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_v32)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_kind).i32_const(TA_KIND_I32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_v32)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();
			// Exact IEEE 754 f32 -> f64 promotion (handles round-trip, subnormals, -0, Inf, NaN)
			cb.local_get(l_v32)
				.op(OP_F32_REINTERPRET_I32)
				.op(OP_F64_PROMOTE_F32)
				.op(OP_I64_REINTERPRET_F64)
				.op(OP_RETURN);
			cb.end();

			// f64 (8 bytes, unaligned, LE or BE)
			cb.i64_const(0).local_set(l_v64);
			cb.i32_const(0).local_set(l_b);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_b).i32_const(8).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_v64)
				.local_get(l_addr)
				.local_get(p_le)
				.if_(T_I32);
			cb.local_get(l_b);
			cb.else_();
			cb.i32_const(7).local_get(l_b).op(OP_I32_SUB);
			cb.end();
			cb.op(OP_I32_ADD)
				.i32_load8_u(0)
				.op(OP_I64_EXTEND_I32_U)
				.local_get(l_b)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I64_EXTEND_I32_U)
				.op(OP_I64_SHL)
				.op(OP_I64_OR)
				.local_set(l_v64);
			cb.local_get(l_b).i32_const(1).op(OP_I32_ADD).local_set(l_b);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_v64);
			self.add_func(t, cb.encode_body());
		}

		// 19l. __dv_set(dvVal: i64, byteOffset: i32, val: i64, kind: i32, littleEndian: i32) -> void
		{
			let t = self.add_type(&[T_I64, T_I32, T_I64, T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(5);
			let p_dv = 0;
			let p_off = 1;
			let p_val = 2;
			let p_kind = 3;
			let p_le = 4;
			let l_ptr = cb.add_local(T_I32);
			let l_addr = cb.add_local(T_I32);
			let l_v32 = cb.add_local(T_I32);
			let l_v64 = cb.add_local(T_I64);
			let l_b = cb.add_local(T_I32);
			let _l_exp = cb.add_local(T_I32);
			let l_ab = cb.add_local(T_I32);
			let l_ext_id = cb.add_local(T_I32);

			cb.local_get(p_dv)
				.extract_tag_hi()
				.i32_const(TAG_HI_TA)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.op(OP_RETURN);
			cb.end();

			cb.local_get(p_dv).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(8).local_tee(l_ab);
			cb.i32_load(12).local_tee(l_ext_id);
			cb.if_(T_VOID);
			cb.local_get(l_ext_id)
				.local_get(l_ptr)
				.i32_load(12)
				.local_get(p_off)
				.op(OP_I32_ADD)
				.local_get(p_kind)
				.local_get(p_le)
				.local_get(p_val)
				.call(self.fn_to_f64)
				.op(OP_I64_REINTERPRET_F64)
				.call(IMP_EXT_AB_WRITE);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ab).i32_load(8).op(OP_I32_EQZ).if_(T_VOID);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ab)
				.i32_load(8)
				.local_get(l_ptr)
				.i32_load(12)
				.op(OP_I32_ADD)
				.local_get(p_off)
				.op(OP_I32_ADD)
				.local_set(l_addr);

			// u8 / i8
			cb.local_get(p_kind)
				.i32_const(TA_KIND_U8)
				.op(OP_I32_EQ)
				.local_get(p_kind)
				.i32_const(TA_KIND_I8)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_addr)
				.local_get(p_val)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.i32_store8(0);
			cb.op(OP_RETURN);
			cb.end();

			// u16 / i16
			cb.local_get(p_kind)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_EQ)
				.local_get(p_kind)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(p_val)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_v32);
			cb.local_get(p_le).if_(T_VOID);
			cb.local_get(l_addr).local_get(l_v32).i32_store8(0);
			cb.local_get(l_addr)
				.local_get(l_v32)
				.i32_const(8)
				.op(OP_I32_SHR_U)
				.i32_store8(1);
			cb.else_();
			cb.local_get(l_addr)
				.local_get(l_v32)
				.i32_const(8)
				.op(OP_I32_SHR_U)
				.i32_store8(0);
			cb.local_get(l_addr).local_get(l_v32).i32_store8(1);
			cb.end();
			cb.op(OP_RETURN);
			cb.end();

			// u32 / i32 / f32
			cb.local_get(p_kind)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_GE_S)
				.local_get(p_kind)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(p_kind).i32_const(TA_KIND_F32).op(OP_I32_EQ).if_(T_VOID);
			// Exact IEEE 754 round-to-nearest-even f64 -> f32 demotion (1e40 -> Infinity)
			cb.local_get(p_val)
				.call(self.fn_to_f64)
				.op(OP_F32_DEMOTE_F64)
				.op(OP_I32_REINTERPRET_F32)
				.local_set(l_v32);
			cb.else_();
			cb.local_get(p_val)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_v32);
			cb.end();
			cb.local_get(p_le).if_(T_VOID);
			cb.local_get(l_addr).local_get(l_v32).i32_store8(0);
			cb.local_get(l_addr)
				.local_get(l_v32)
				.i32_const(8)
				.op(OP_I32_SHR_U)
				.i32_store8(1);
			cb.local_get(l_addr)
				.local_get(l_v32)
				.i32_const(16)
				.op(OP_I32_SHR_U)
				.i32_store8(2);
			cb.local_get(l_addr)
				.local_get(l_v32)
				.i32_const(24)
				.op(OP_I32_SHR_U)
				.i32_store8(3);
			cb.else_();
			cb.local_get(l_addr)
				.local_get(l_v32)
				.i32_const(24)
				.op(OP_I32_SHR_U)
				.i32_store8(0);
			cb.local_get(l_addr)
				.local_get(l_v32)
				.i32_const(16)
				.op(OP_I32_SHR_U)
				.i32_store8(1);
			cb.local_get(l_addr)
				.local_get(l_v32)
				.i32_const(8)
				.op(OP_I32_SHR_U)
				.i32_store8(2);
			cb.local_get(l_addr).local_get(l_v32).i32_store8(3);
			cb.end();
			cb.op(OP_RETURN);
			cb.end();

			// f64 (8 bytes, unaligned, LE or BE)
			cb.local_get(p_val)
				.call(self.fn_to_f64)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_v64);
			cb.i32_const(0).local_set(l_b);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_b).i32_const(8).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_addr)
				.local_get(p_le)
				.if_(T_I32);
			cb.local_get(l_b);
			cb.else_();
			cb.i32_const(7).local_get(l_b).op(OP_I32_SUB);
			cb.end();
			cb.op(OP_I32_ADD)
				.local_get(l_v64)
				.local_get(l_b)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I64_EXTEND_I32_U)
				.op(OP_I64_SHR_U)
				.op(OP_I32_WRAP_I64)
				.i32_store8(0);
			cb.local_get(l_b).i32_const(1).op(OP_I32_ADD).local_set(l_b);
			cb.br(0);
			cb.end().end();

			self.add_func(t, cb.encode_body());
		}

		// 19m. __str_cmp(p1: i32, p2: i32) -> i32 (-1 if p1 < p2, 0 if eq, 1 if p1 > p2)
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let p1 = 0;
			let p2 = 1;
			let l_len1 = cb.add_local(T_I32);
			let l_len2 = cb.add_local(T_I32);
			let l_min = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_c1 = cb.add_local(T_I32);
			let l_c2 = cb.add_local(T_I32);

			cb.local_get(p1).i32_load(4).local_tee(l_len1);
			cb.local_get(p2).i32_load(4).local_tee(l_len2);
			cb.op(OP_I32_LT_U).if_(T_I32);
			cb.local_get(l_len1);
			cb.else_();
			cb.local_get(l_len2);
			cb.end();
			cb.local_set(l_min);

			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_min).op(OP_I32_GE_U).br_if(1);
			cb.local_get(p1)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_c1);
			cb.local_get(p2)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_c2);
			cb.local_get(l_c1).local_get(l_c2).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(-1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_c1).local_get(l_c2).op(OP_I32_GT_U).if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_len1).local_get(l_len2).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(-1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_len1).local_get(l_len2).op(OP_I32_GT_U).if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.i32_const(0);
			self.add_func(t, cb.encode_body());
		}

		// 19n. __global_obj() -> i64
		// Returns a consistent singleton HEAP_TAG_OBJ for `globalThis` / `self` so
		// `typeof self === "object"` and `self === globalThis` hold across scripts.
		{
			let t = self.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			cb.i32_const(HDR_GLOBAL_OBJ).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_ptr);
			cb.i32_const(HDR_GLOBAL_OBJ).local_get(l_ptr).i32_store(0);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_OBJ);
			self.add_func(t, cb.encode_body());
		}

		// 19o. __str_from_char_code(code: i32) -> i32
		// Static 256-entry UTF-8 table (16 B per entry, 8 zero pad bytes ahead so
		// __free never matches ALLOC_MAGIC) avoids heap allocation for 0..=255.
		let cc_table_base = {
			let cur = self.static_cursor;
			let aligned = align8(cur);
			let lead = (aligned - cur) as usize + 8;
			self.static_bytes.resize(self.static_bytes.len() + lead, 0);
			self.static_cursor = aligned + 8;
			let base = self.static_cursor;
			for c in 0u32..256 {
				let mut entry = [0u8; 16];
				entry[0..4].copy_from_slice(&(HEAP_TAG_STR as u32).to_le_bytes());
				if c < 0x80 {
					entry[4..8].copy_from_slice(&1u32.to_le_bytes());
					entry[8] = c as u8;
				} else {
					entry[4..8].copy_from_slice(&2u32.to_le_bytes());
					entry[8] = (0xc0 | (c >> 6)) as u8;
					entry[9] = (0x80 | (c & 0x3f)) as u8;
				}
				self.static_bytes.extend_from_slice(&entry);
				self.static_cursor += 16;
			}
			base
		};
		// Encodes a UTF-16 code unit (static 0..=255 fast path + 2/3-byte UTF-8) as HEAP_TAG_STR.
		{
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let p_c = 0;
			let l_out = cb.add_local(T_I32);
			cb.local_get(p_c).i32_const(0xffff).op(OP_I32_AND).local_set(p_c);
			cb.local_get(p_c).i32_const(256).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(cc_table_base as i32)
				.local_get(p_c)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(p_c).i32_const(0x800).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(10).call(self.fn_alloc).local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).i32_const(2).i32_store(4);
			cb.local_get(l_out)
				.i32_const(0xc0)
				.local_get(p_c)
				.i32_const(6)
				.op(OP_I32_SHR_U)
				.op(OP_I32_OR)
				.i32_store8(8);
			cb.local_get(l_out)
				.i32_const(0x80)
				.local_get(p_c)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.i32_store8(9);
			cb.local_get(l_out).op(OP_RETURN);
			cb.end();
			cb.i32_const(11).call(self.fn_alloc).local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).i32_const(3).i32_store(4);
			cb.local_get(l_out)
				.i32_const(0xe0)
				.local_get(p_c)
				.i32_const(12)
				.op(OP_I32_SHR_U)
				.op(OP_I32_OR)
				.i32_store8(8);
			cb.local_get(l_out)
				.i32_const(0x80)
				.local_get(p_c)
				.i32_const(6)
				.op(OP_I32_SHR_U)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.i32_store8(9);
			cb.local_get(l_out)
				.i32_const(0x80)
				.local_get(p_c)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.i32_store8(10);
			cb.local_get(l_out);
			self.add_func(t, cb.encode_body());
		}

		// 20. __push_frame(fnTableIdx: i32, locIdx: i32) -> void
		{
			let str_so = self.intern_string(MSG_STACK_OVERFLOW);
			let t = self.add_type(&[T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(2);
			let l_depth = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			let l_addr = cb.add_local(T_I32);

			cb.i32_const(HDR_STACK_DEPTH)
				.i32_load(0)
				.local_tee(l_depth);
			cb.i32_const(SHADOW_STACK_MAX)
				.op(OP_I32_REM_S)
				.local_set(l_slot);
			cb.i32_const(SHADOW_STACK_BASE)
				.local_get(l_slot)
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
			cb.local_get(l_depth)
				.i32_const(MAX_JS_CALL_DEPTH)
				.op(OP_I32_GE_U)
				.if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL)
				.i32_const(BUILTIN_SLOT_RANGE_ERROR)
				.i32_const(str_so as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.i64_store(0);
			cb.i32_const(HDR_EXC_LOC).local_get(1).i32_store(0);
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
			cb.i32_const(0)
				.op(OP_I32_GT_U)
				.local_get(l_depth)
				.i32_const(SHADOW_STACK_MAX)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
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

	fn emit_vdom_main(&mut self, top_func_idx: u32) -> u32 {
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

	fn emit_vdom_invoke(&mut self) -> u32 {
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

	fn emit_vdom_invoke_val(&mut self) -> u32 {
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

	fn emit_vdom_invoke_val_n(&mut self) -> u32 {
		let t = self.add_type(
			&[T_I32, T_I32, T_I64, T_I64, T_I64, T_I64, T_I64, T_I64],
			&[T_I64],
		);
		let mut cb = CodeBuilder::new(8);
		cb.local_get(0)
			.box_tag_from_payload(TAG_HI_CLOSURE)
			.local_get(1)
			.local_get(2)
			.local_get(3)
			.local_get(4)
			.local_get(5)
			.local_get(6)
			.local_get(7)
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
		let l_this = cb.add_local(T_I64);
		let l_tmp_i32 = cb.add_local(T_I32);
		let l_tmp_i64_a = cb.add_local(T_I64);
		let l_tmp_i64_b = cb.add_local(T_I64);
		let l_tmp_f64 = cb.add_local(T_F64);

		// Capture incoming `this` from HDR_THIS_VAL and reset it to undefined
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_this);
		cb.i32_const(HDR_THIS_VAL)
			.i64_const(VAL_UNDEF)
			.i64_store(0);
		// Sloppy-mode `this` coercion: non-arrow, non-strict functions coerce
		// `undefined`/`null` `this` to `globalThis` (fixes `(function(){var window=this})()`).
		if !self.plans[plan_idx].is_arrow && !self.plans[plan_idx].is_strict {
			cb.local_get(l_this)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.local_get(l_this)
				.i64_const(VAL_NULL)
				.op(OP_I64_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.call(self.fn_global_obj).local_set(l_this);
			cb.end();
		}

		let table_idx = self.plans[plan_idx].table_idx;
		let entry_loc_idx = self.plans[plan_idx].entry_loc_idx;
		let slot_count = self.plans[plan_idx].slots.len() as i32;
		let is_top_level = self.plans[plan_idx].is_top_level;

		// Push shadow stack frame and unwind immediately on JS call-stack overflow
		let str_so = self.intern_string(MSG_STACK_OVERFLOW);
		cb.i32_const(table_idx as i32)
			.i32_const(entry_loc_idx as i32)
			.call(self.fn_push_frame);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(HDR_EXC_DEPTH).i32_load(0).if_(T_VOID);
		cb.call(self.fn_pop_frame);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.else_();
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
		cb.call(self.fn_pop_frame);
		cb.i32_const(self.stdlib.str_err_range as i32 + 8)
			.i32_const(self.stdlib.str_err_range as i32)
			.i32_load(4)
			.i32_const(str_so as i32 + 8)
			.i32_const(str_so as i32)
			.i32_load(4)
			.i32_const(entry_loc_idx as i32)
			.call(IMP_THROW_ERROR);
		cb.op(OP_UNREACHABLE);
		cb.end();
		cb.end();

		// Conservative escape check: leaf non-top-level functions with no nested
		// closures allocate their ENV frame in the function-scoped stack arena.
		let use_arena_env = !is_top_level && !self.plans[plan_idx].has_child_fns;
		let l_arena_mark = if use_arena_env {
			let mark = cb.add_local(T_I32);
			cb.call(self.fn_stack_mark).local_set(mark);
			cb.local_get(0)
				.i32_const(slot_count)
				.call(self.fn_new_env_arena)
				.local_set(l_env);
			Some(mark)
		} else {
			cb.local_get(0)
				.i32_const(slot_count)
				.call(self.fn_new_env)
				.local_set(l_env);
			None
		};

		if is_top_level {
			cb.i32_const(HDR_GLOBAL_ENV).local_get(l_env).i32_store(0);
		}

		// Lexical `this`: non-arrow functions spill `this` into `\x01this` when a nested
		// arrow captures it; arrow functions load `this` from the nearest non-arrow ancestor.
		if self.plans[plan_idx].is_arrow {
			if let Some((depth, slot)) = self.resolve_var(plan_idx, "\x01this") {
				cb.local_get(l_env);
				for _ in 0..depth {
					cb.i32_load(4);
				}
				cb.i64_load(16 + slot * 8).local_set(l_this);
			} else {
				cb.i64_const(VAL_UNDEF).local_set(l_this);
			}
		} else if let Some(&slot) = self.plans[plan_idx].slots.get("\x01this") {
			cb.local_get(l_env)
				.local_get(l_this)
				.i64_store(16 + slot * 8);
		}
		if !self.plans[plan_idx].is_arrow {
			if let Some(&slot) = self.plans[plan_idx].slots.get("\x01new_target") {
				let l_nt = cb.add_local(T_I64);
				cb.i32_const(HDR_NEW_TARGET).i64_load(0).local_tee(l_nt);
				cb.op(OP_I64_EQZ).if_(T_VOID);
				cb.i64_const(VAL_UNDEF).local_set(l_nt);
				cb.end();
				cb.local_get(l_env)
					.local_get(l_nt)
					.i64_store(16 + slot * 8);
			}
			// Always clear HDR_NEW_TARGET on non-arrow entry so nested plain calls see undefined.
			cb.i32_const(HDR_NEW_TARGET)
				.i64_const(VAL_UNDEF)
				.i64_store(0);
		}
		if let Some(self_name) = self.plans[plan_idx].self_name.clone()
			&& let Some(&slot) = self.plans[plan_idx].slots.get(&self_name)
		{
			let table_idx = self.plans[plan_idx].table_idx;
			cb.local_get(l_env)
				.i32_const(table_idx as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.i64_store(16 + slot * 8);
		}

		// Capture overflow args (> MAX_CLOSURE_ARGS) immediately on entry before any body runs.
		let needs_ovf = self.plans[plan_idx].params.len() > MAX_CLOSURE_ARGS
			|| self.plans[plan_idx].rest_param.is_some()
			|| self.plans[plan_idx].uses_arguments
			|| self.plans[plan_idx].has_complex_params;
		let l_ovf_ptr: Option<u32> = if needs_ovf {
			let l_ovf = cb.add_local(T_I32);
			cb.i32_const(0).local_set(l_ovf);
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_ovf);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.end();
			Some(l_ovf)
		} else {
			None
		};

		// Bind incoming parameters (complex defaults/destructured patterns run below once ctx is ready)
		if !self.plans[plan_idx].has_complex_params {
			let param_slots: Vec<(u32, u32)> = self.plans[plan_idx]
				.params
				.iter()
				.enumerate()
				.filter_map(|(i, p)| {
					self.plans[plan_idx]
						.slots
						.get(p)
						.map(|&slot| (i as u32, slot))
				})
				.collect();
			for (i, slot) in param_slots {
				if (i as usize) < MAX_CLOSURE_ARGS {
					cb.local_get(1)
						.i32_const(i as i32)
						.op(OP_I32_GT_U)
						.if_(T_VOID);
					cb.local_get(l_env)
						.local_get(2 + i)
						.i64_store(16 + slot * 8);
					cb.end();
				} else if let Some(l_ovf) = l_ovf_ptr {
					cb.local_get(l_ovf)
						.i32_const(0)
						.op(OP_I32_NE)
						.local_get(1)
						.i32_const(i as i32)
						.op(OP_I32_GT_U)
						.op(OP_I32_AND)
						.if_(T_VOID);
					cb.local_get(l_env)
						.local_get(l_ovf)
						.box_tag_from_payload(TAG_HI_ARR)
						.i32_const((i as usize - MAX_CLOSURE_ARGS) as i32)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.i64_store(16 + slot * 8);
					cb.end();
				}
			}
		}
		if let Some(rest_name) = self.plans[plan_idx].rest_param.clone()
			&& let Some(&rest_slot) = self.plans[plan_idx].slots.get(&rest_name)
		{
			let start = self.fn_params_ast[plan_idx]
				.map(|p| p.items.len())
				.unwrap_or(self.plans[plan_idx].params.len());
			let l_rest = cb.add_local(T_I64);
			let cap = MAX_CLOSURE_ARGS.saturating_sub(start).max(1) as i32;
			cb.i32_const(cap).call(self.fn_new_arr).local_set(l_rest);
			for i in start..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				cb.local_get(l_rest)
					.local_get(2 + i as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			if let Some(l_ovf) = l_ovf_ptr {
				let l_oi = cb.add_local(T_I32);
				let l_olen = cb.add_local(T_I32);
				let ovf_start = start.saturating_sub(MAX_CLOSURE_ARGS) as i32;
				cb.local_get(l_ovf).i32_const(0).op(OP_I32_NE).if_(T_VOID);
				cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
				cb.i32_const(ovf_start).local_set(l_oi);
				cb.block(T_VOID).loop_(T_VOID);
				cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
				cb.local_get(l_rest)
					.local_get(l_ovf)
					.box_tag_from_payload(TAG_HI_ARR)
					.local_get(l_oi)
					.op(OP_F64_CONVERT_I32_U)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
				cb.br(0);
				cb.end().end();
				cb.end();
			}
			cb.local_get(l_env)
				.local_get(l_rest)
				.i64_store(16 + rest_slot * 8);
		}
		if self.plans[plan_idx].uses_arguments
			&& let Some(&args_slot) = self.plans[plan_idx].slots.get("arguments")
		{
			let l_args = cb.add_local(T_I64);
			cb.i32_const(MAX_CLOSURE_ARGS as i32)
				.call(self.fn_new_arr)
				.local_set(l_args);
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				cb.local_get(l_args)
					.local_get(2 + i as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			if let Some(l_ovf) = l_ovf_ptr {
				let l_oi = cb.add_local(T_I32);
				let l_olen = cb.add_local(T_I32);
				cb.local_get(l_ovf).i32_const(0).op(OP_I32_NE).if_(T_VOID);
				cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
				cb.i32_const(0).local_set(l_oi);
				cb.block(T_VOID).loop_(T_VOID);
				cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
				cb.local_get(l_args)
					.local_get(l_ovf)
					.box_tag_from_payload(TAG_HI_ARR)
					.local_get(l_oi)
					.op(OP_F64_CONVERT_I32_U)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
				cb.br(0);
				cb.end().end();
				cb.end();
			}
			cb.local_get(l_env)
				.local_get(l_args)
				.i64_store(16 + args_slot * 8);
		}

		// Hoist nested FunctionDeclarations
		let hoisted_slots: Vec<(String, u32, u32)> = self.plans[plan_idx]
			.hoisted_fns
			.iter()
			.filter_map(|(name, fn_table_idx)| {
				self.plans[plan_idx]
					.slots
					.get(name)
					.map(|&slot| (name.clone(), *fn_table_idx, slot))
			})
			.collect();
		for (fn_name, fn_table_idx, slot) in hoisted_slots {
			let (fn_js_len, fn_is_async, fn_is_gen) = self
				.plans
				.iter()
				.find(|p| p.table_idx == fn_table_idx)
				.map(|p| (p.js_length, p.is_async, p.is_generator))
				.unwrap_or((0, false, false));
			cb.i32_const(fn_table_idx as i32)
				.local_get(l_env)
				.call(self.fn_new_closure)
				.local_set(l_tmp_i64_a);
			if fn_js_len > 0 {
				cb.local_get(l_tmp_i64_a)
					.op(OP_I32_WRAP_I64)
					.i32_const(fn_js_len as i32)
					.i32_store(16);
			}
			if fn_is_async && !fn_is_gen {
				cb.local_get(l_tmp_i64_a)
					.i32_const(self.str_proto as i32)
					.i32_const(PROTO_SLOT_ASYNC_FUNCTION)
					.call(self.fn_ensure_builtin_proto)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.local_get(l_env)
				.local_get(l_tmp_i64_a)
				.i64_store(16 + slot * 8);
			if is_top_level {
				let str_ptr = self.intern_string(&fn_name);
				let byte_len = fn_name.len() as i32;
				cb.i32_const((str_ptr + 8) as i32)
					.i32_const(byte_len)
					.local_get(l_tmp_i64_a)
					.call(IMP_GLOBAL_SET);
			}
		}

		let mut promoted_locals = HashMap::new();
		let mut str_builder_caps = HashMap::new();
		let mut promoted_entries: Vec<(String, PromotedSlotKind)> = self.plans[plan_idx]
			.promoted_slots
			.iter()
			.map(|(k, &v)| (k.clone(), v))
			.collect();
		promoted_entries.sort_by(|a, b| a.0.cmp(&b.0));
		for (name, kind) in promoted_entries {
			let local_idx = match kind {
				PromotedSlotKind::I32 => cb.add_local(T_I32),
				PromotedSlotKind::F64 => cb.add_local(T_F64),
				PromotedSlotKind::StringBuilder => {
					let cap_local = cb.add_local(T_I32);
					str_builder_caps.insert(name.clone(), cap_local);
					cb.add_local(T_I32)
				}
			};
			promoted_locals.insert(name, (kind, local_idx));
		}

		let mut ctx = EmitCtx {
			cb,
			plan_idx,
			l_env,
			l_this,
			l_arena_mark,
			cur_lex_scope: None,
			cur_priv_scope: self.plans[plan_idx].private_scope,
			with_slots: self.plans[plan_idx].with_slots.clone(),
			l_tmp_i32,
			l_tmp_i64_a,
			l_tmp_i64_b,
			l_tmp_f64,
			promoted_locals,
			str_builder_caps,
			inline_params: HashMap::new(),
			block_depth: 0,
			loops: Vec::new(),
			pending_labels: Vec::new(),
			try_stack: Vec::new(),
			opt_short_target: None,
			l_coro_frame: None,
			coro_exit: None,
			temp_overrides: HashMap::new(),
			coro_renames: Vec::new(),
		};

		// Bind default and destructured parameters in order so later defaults see earlier bindings.
		if self.plans[plan_idx].has_complex_params
			&& let Some(params) = self.fn_params_ast[plan_idx]
		{
			let l_arg = ctx.cb.add_local(T_I64);
			for (i, item) in params.items.iter().enumerate() {
				if i < MAX_CLOSURE_ARGS {
					ctx.cb
						.local_get(1)
						.i32_const(i as i32)
						.op(OP_I32_GT_U)
						.if_(T_I64);
					ctx.cb.local_get(2 + i as u32);
					ctx.cb.else_();
					ctx.cb.i64_const(VAL_UNDEF);
					ctx.cb.end();
					ctx.cb.local_set(l_arg);
				} else if let Some(l_ovf) = l_ovf_ptr {
					ctx.cb
						.local_get(l_ovf)
						.i32_const(0)
						.op(OP_I32_NE)
						.local_get(1)
						.i32_const(i as i32)
						.op(OP_I32_GT_U)
						.op(OP_I32_AND)
						.if_(T_I64);
					ctx.cb
						.local_get(l_ovf)
						.box_tag_from_payload(TAG_HI_ARR)
						.i32_const((i - MAX_CLOSURE_ARGS) as i32)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get);
					ctx.cb.else_();
					ctx.cb.i64_const(VAL_UNDEF);
					ctx.cb.end();
					ctx.cb.local_set(l_arg);
				} else {
					ctx.cb.i64_const(VAL_UNDEF).local_set(l_arg);
				}
				if let Some(init) = &item.initializer {
					ctx.cb
						.local_get(l_arg)
						.i64_const(VAL_UNDEF)
						.op(OP_I64_EQ)
						.if_(T_I64);
					ctx.block_depth += 1;
					self.emit_expr(init, &mut ctx)?;
					ctx.cb.else_();
					ctx.cb.local_get(l_arg);
					ctx.block_depth -= 1;
					ctx.cb.end();
					ctx.cb.local_set(l_arg);
				}
				self.emit_binding_pattern_from_local(&item.pattern, l_arg, &mut ctx)?;
			}
			if let Some(rest_node) = &params.rest
				&& !matches!(&rest_node.rest.argument, BindingPattern::BindingIdentifier(_))
				&& let Some(rest_name) = self.plans[plan_idx].rest_param.clone()
				&& let Some(&rest_slot) = self.plans[plan_idx].slots.get(&rest_name)
			{
				ctx.cb
					.local_get(ctx.l_env)
					.i64_load(16 + rest_slot * 8)
					.local_set(l_arg);
				self.emit_binding_pattern_from_local(&rest_node.rest.argument, l_arg, &mut ctx)?;
			}
		}

		let body_ref = self.fn_bodies_ast[plan_idx];
		match body_ref {
			FnBodyRef::Expr(expr) => {
				self.emit_expr(expr, &mut ctx)?;
				ctx.cb.local_set(ctx.l_tmp_i64_a);
				if let Some(mark) = ctx.l_arena_mark {
					ctx.cb.local_get(mark).call(self.fn_stack_reset);
				}
				ctx.cb.call(self.fn_pop_frame);
				ctx.cb.local_get(ctx.l_tmp_i64_a).op(OP_RETURN);
			}
			FnBodyRef::Stmts(stmts) => {
				if self.plans[plan_idx].is_default_derived_ctor {
					// Default derived class constructor forwards `super(...arguments)` with `this`.
					// Prefer lexical [[HomeObject]] super slot (works with Object.setPrototypeOf).
					if let Some((depth, slot, _)) = self.resolve_super_slot(plan_idx) {
						Self::emit_env_ptr(depth, &mut ctx);
						ctx.cb.i64_load(16 + slot * 8).local_tee(ctx.l_tmp_i64_a);
					} else {
						ctx.cb
							.local_get(ctx.l_this)
							.i32_const(self.str_super as i32)
							.call(self.fn_obj_get)
							.local_tee(ctx.l_tmp_i64_a);
					}
					ctx.cb
						.extract_tag_hi()
						.i32_const(TAG_HI_CLOSURE)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					ctx.block_depth += 1;
					ctx.cb
						.i32_const(HDR_THIS_VAL)
						.local_get(ctx.l_this)
						.i64_store(0);
					let l_prev_nt = ctx.cb.add_local(T_I64);
					ctx.cb.i32_const(HDR_NEW_TARGET).i64_load(0).local_set(l_prev_nt);
					if let Some(&nt_slot) = self.plans[plan_idx].slots.get("\x01new_target") {
						ctx.cb
							.i32_const(HDR_NEW_TARGET)
							.local_get(ctx.l_env)
							.i64_load(16 + nt_slot * 8)
							.i64_store(0);
					}
					let l_super_ret = ctx.cb.add_local(T_I64);
					let l_super_tag = ctx.cb.add_local(T_I32);
					ctx.cb
						.local_get(ctx.l_tmp_i64_a)
						.local_get(1)
						.local_get(2)
						.local_get(3)
						.local_get(4)
						.local_get(5)
						.local_get(6)
						.local_get(7)
						.call(self.fn_call_closure)
						.local_set(l_super_ret);
					ctx.cb
						.i32_const(HDR_NEW_TARGET)
						.local_get(l_prev_nt)
						.i64_store(0);
					self.emit_check_exc_void(&mut ctx);
					ctx.cb
						.local_get(l_super_ret)
						.extract_tag_hi()
						.local_tee(l_super_tag)
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.local_get(l_super_tag)
						.i32_const(TAG_HI_ARR)
						.op(OP_I32_EQ)
						.op(OP_I32_OR)
						.local_get(l_super_tag)
						.i32_const(TAG_HI_CLOSURE)
						.op(OP_I32_EQ)
						.op(OP_I32_OR)
						.local_get(l_super_tag)
						.i32_const(TAG_HI_TA)
						.op(OP_I32_EQ)
						.op(OP_I32_OR)
						.local_get(l_super_tag)
						.i32_const(TAG_HI_ARRAYBUF)
						.op(OP_I32_EQ)
						.op(OP_I32_OR)
						.if_(T_VOID);
					ctx.cb.local_get(l_super_ret).local_set(ctx.l_this);
					ctx.cb
						.i32_const(HDR_THIS_VAL)
						.local_get(ctx.l_this)
						.i64_store(0);
					if let Some(&slot) = self.plans[plan_idx].slots.get("\x01this") {
						ctx.cb
							.local_get(ctx.l_env)
							.local_get(ctx.l_this)
							.i64_store(16 + slot * 8);
					}
					ctx.cb.end();
					ctx.block_depth -= 1;
					ctx.cb.end();
					self.emit_instance_field_inits(plan_idx, &mut ctx)?;
				} else if !self.ctor_has_super.contains(&plan_idx) {
					self.emit_instance_field_inits(plan_idx, &mut ctx)?;
				}
				for stmt in stmts {
					self.emit_stmt(stmt, &mut ctx)?;
				}
				// Publish top-level promoted locals to host globals at script end
				// so subsequent eval calls in a persistent session see them.
				if is_top_level {
					let mut flushed: Vec<(String, PromotedSlotKind, u32)> = ctx
						.promoted_locals
						.iter()
						.map(|(n, &(k, l))| (n.clone(), k, l))
						.collect();
					flushed.sort_by(|a, b| a.0.cmp(&b.0));
					for (name, kind, local_idx) in flushed {
						match kind {
							PromotedSlotKind::I32 => {
								ctx.cb
									.local_get(local_idx)
									.op(OP_F64_CONVERT_I32_S)
									.op(OP_I64_REINTERPRET_F64)
									.local_set(ctx.l_tmp_i64_a);
							}
							PromotedSlotKind::F64 => {
								ctx.cb
									.local_get(local_idx)
									.op(OP_I64_REINTERPRET_F64)
									.local_set(ctx.l_tmp_i64_a);
							}
							PromotedSlotKind::StringBuilder => {
								ctx.cb
									.local_get(local_idx)
									.box_tag_from_payload(TAG_HI_STR)
									.local_set(ctx.l_tmp_i64_a);
							}
						}
						self.emit_global_set_by_name(&name, ctx.l_tmp_i64_a, &mut ctx);
					}
					// Clear sole-owned string slots before flushing top-level env to globals.
					for own_hdr in [HDR_STR_OWN_0, HDR_STR_OWN_1, HDR_STR_OWN_2] {
						ctx.cb.i32_const(own_hdr).i32_const(0).i32_store(0);
					}
					// Also flush any non-promoted top-level env slots modified inside loops
					let mut env_slots: Vec<(String, u32)> = self.plans[plan_idx]
						.slots
						.iter()
						.filter(|(n, _)| !ctx.promoted_locals.contains_key(*n))
						.map(|(n, &s)| (n.clone(), s))
						.collect();
					env_slots.sort_by(|a, b| a.0.cmp(&b.0));
					for (name, slot) in env_slots {
						ctx.cb
							.local_get(ctx.l_env)
							.i64_load(16 + slot * 8)
							.local_set(ctx.l_tmp_i64_a);
						self.emit_global_set_by_name(&name, ctx.l_tmp_i64_a, &mut ctx);
					}
				}
				if let Some(mark) = ctx.l_arena_mark {
					ctx.cb.local_get(mark).call(self.fn_stack_reset);
				}
				ctx.cb.call(self.fn_pop_frame);
				if self.ctor_has_super.contains(&plan_idx)
					|| self.plans[plan_idx].is_default_derived_ctor
				{
					ctx.cb.local_get(ctx.l_this);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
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
		let withs = self.active_with_slots(name, ctx);
		if !withs.is_empty() {
			let key_ptr = self.intern_string(name);
			let l_wobj = ctx.cb.add_local(T_I64);
			let l_res = ctx.cb.add_local(T_I64);
			ctx.cb.block(T_VOID);
			ctx.block_depth += 1;
			for wname in &withs {
				if let Some((depth, slot)) =
					self.resolve_var_in_ctx(ctx.plan_idx, ctx.cur_lex_scope, wname)
				{
					Self::emit_env_ptr(depth, ctx);
					ctx.cb.i64_load(16 + slot * 8).local_tee(l_wobj);
					ctx.cb.i32_const(key_ptr as i32).call(self.fn_obj_in).if_(T_VOID);
					ctx.cb
						.local_get(l_wobj)
						.i32_const(key_ptr as i32)
						.call(self.fn_obj_get)
						.local_set(l_res);
					ctx.cb.br(1);
					ctx.cb.end();
				}
			}
			self.emit_load_var_no_with(name, ctx);
			ctx.cb.local_set(l_res);
			ctx.block_depth -= 1;
			ctx.cb.end();
			ctx.cb.local_get(l_res);
			return;
		}
		self.emit_load_var_no_with(name, ctx);
	}

	fn emit_load_var_no_with(&mut self, name: &str, ctx: &mut EmitCtx) {
		if let Some((depth, slot)) = self.resolve_var_in_ctx_renames(
			ctx.plan_idx,
			ctx.cur_lex_scope,
			name,
			&ctx.coro_renames,
		) {
			Self::emit_env_ptr(depth, ctx);
			ctx.cb.i64_load(16 + slot * 8).call(self.fn_str_disown);
			return;
		}
		self.emit_load_builtin_or_global(name, ctx);
	}

	fn emit_load_builtin_or_global(&mut self, name: &str, ctx: &mut EmitCtx) {
		match name {
			"document" => {
				self.emit_global_get_by_name(name, ctx);
				ctx.cb.local_tee(ctx.l_tmp_i64_a);
				ctx.cb
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.if_(T_I64);
				ctx.cb.i64_const(VAL_DOM_DOC);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.end();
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
			"globalThis" | "self" => {
				self.emit_global_get_by_name(name, ctx);
				ctx.cb.local_tee(ctx.l_tmp_i64_a);
				ctx.cb
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.if_(T_I64);
				ctx.cb.call(self.fn_global_obj);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.end();
			}
			"Object" | "Array" | "Number" | "Map" | "WeakMap" | "Set" | "WeakSet" | "RegExp"
			| "Date" | "JSON" | "Promise" | "Symbol" => {
				let getter = match name {
					"Object" => self.stdlib.fn_get_ctor_object,
					"Array" => self.stdlib.fn_get_ctor_array,
					"Number" => self.stdlib.fn_get_ctor_number,
					"Map" | "WeakMap" => self.stdlib.fn_get_ctor_map,
					"Set" | "WeakSet" => self.stdlib.fn_get_ctor_set,
					"RegExp" => self.stdlib.fn_get_ctor_regexp,
					"Date" => self.stdlib.fn_get_ctor_date,
					"Promise" => self.stdlib.fn_promise_ctor_get,
					"Symbol" => self.stdlib.fn_get_ctor_symbol,
					_ => self.stdlib.fn_get_obj_json,
				};
				self.emit_global_get_by_name(name, ctx);
				ctx.cb.local_tee(ctx.l_tmp_i64_a);
				ctx.cb
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.if_(T_I64);
				ctx.cb.call(getter);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.end();
			}
			"Error" | "TypeError" | "RangeError" | "SyntaxError" | "ReferenceError"
			| "EvalError" | "URIError" | "AggregateError" => {
				let kind = match name {
					"Error" => BUILTIN_SLOT_ERROR,
					"TypeError" => BUILTIN_SLOT_TYPE_ERROR,
					"RangeError" => BUILTIN_SLOT_RANGE_ERROR,
					"SyntaxError" => BUILTIN_SLOT_SYNTAX_ERROR,
					"ReferenceError" => BUILTIN_SLOT_REFERENCE_ERROR,
					"EvalError" => BUILTIN_SLOT_EVAL_ERROR,
					"URIError" => BUILTIN_SLOT_URI_ERROR,
					_ => BUILTIN_SLOT_AGG_ERROR,
				};
				self.emit_global_get_by_name(name, ctx);
				ctx.cb.local_tee(ctx.l_tmp_i64_a);
				ctx.cb
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.if_(T_I64);
				ctx.cb.i32_const(kind).call(self.stdlib.fn_get_ctor_error);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.end();
			}
			"Math" => {
				self.emit_global_get_by_name(name, ctx);
				ctx.cb.local_tee(ctx.l_tmp_i64_a);
				ctx.cb
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.if_(T_I64);
				ctx.cb.call(self.fn_get_obj_math);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.end();
			}
			"String" | "Boolean" | "Function" | "ArrayBuffer" | "Uint8Array" | "Int8Array"
			| "Uint16Array" | "Int16Array" | "Uint32Array" | "Int32Array" | "Float32Array"
			| "Float64Array" | "Uint8ClampedArray" | "DataView" => {
				let ctor_slot = match name {
					"String" => CTOR_SLOT_STRING,
					"Boolean" => CTOR_SLOT_BOOLEAN,
					"Function" => CTOR_SLOT_FUNCTION,
					"ArrayBuffer" => CTOR_SLOT_ARRAYBUF,
					other => CTOR_SLOT_TA_BASE + Self::ta_kind_from_name(other).unwrap_or(0),
				};
				self.emit_global_get_by_name(name, ctx);
				ctx.cb.local_tee(ctx.l_tmp_i64_a);
				ctx.cb
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.if_(T_I64);
				ctx.cb.i32_const(ctor_slot).call(self.fn_get_extra_ctor);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.end();
			}
			_ => {
				self.emit_global_get_by_name(name, ctx);
			}
		}
	}

	fn emit_store_var(&mut self, name: &str, value_local: u32, ctx: &mut EmitCtx) {
		let withs = self.active_with_slots(name, ctx);
		if !withs.is_empty() {
			let key_ptr = self.intern_string(name);
			let l_wobj = ctx.cb.add_local(T_I64);
			ctx.cb.block(T_VOID);
			ctx.block_depth += 1;
			for wname in &withs {
				if let Some((depth, slot)) =
					self.resolve_var_in_ctx(ctx.plan_idx, ctx.cur_lex_scope, wname)
				{
					Self::emit_env_ptr(depth, ctx);
					ctx.cb.i64_load(16 + slot * 8).local_tee(l_wobj);
					ctx.cb.i32_const(key_ptr as i32).call(self.fn_obj_in).if_(T_VOID);
					ctx.cb
						.local_get(l_wobj)
						.i32_const(key_ptr as i32)
						.local_get(value_local)
						.call(self.fn_obj_set)
						.op(OP_DROP);
					ctx.cb.br(1);
					ctx.cb.end();
				}
			}
			self.emit_store_var_no_with(name, value_local, ctx);
			ctx.block_depth -= 1;
			ctx.cb.end();
			return;
		}
		self.emit_store_var_no_with(name, value_local, ctx);
	}

	fn emit_store_var_no_with(&mut self, name: &str, value_local: u32, ctx: &mut EmitCtx) {
		if let Some((depth, slot)) = self.resolve_var_in_ctx_renames(
			ctx.plan_idx,
			ctx.cur_lex_scope,
			name,
			&ctx.coro_renames,
		) {
			Self::emit_env_ptr(depth, ctx);
			ctx.cb.local_get(value_local).i64_store(16 + slot * 8);
			// Top-level script bindings outside loops are published immediately to
			// host globals; bindings mutated inside loops are flushed at script exit.
			if depth == 0
				&& ctx.cur_lex_scope.is_none()
				&& self.plans[ctx.plan_idx].is_top_level
				&& ctx.loops.is_empty()
			{
				self.emit_global_set_by_name(name, value_local, ctx);
			}
			return;
		}
		self.emit_global_set_by_name(name, value_local, ctx);
	}

	fn emit_load_var_repr(&mut self, name: &str, ctx: &mut EmitCtx) -> ExprRepr {
		if !self.active_with_slots(name, ctx).is_empty() {
			self.emit_load_var(name, ctx);
			return ExprRepr::BoxedI64;
		}
		if let Some(&(repr, local_idx)) = ctx.inline_params.get(name) {
			ctx.cb.local_get(local_idx);
			return repr;
		}
		if let Some((kind, local_idx)) = self.get_promoted_local(ctx, name) {
			return match kind {
				PromotedSlotKind::I32 => {
					ctx.cb.local_get(local_idx);
					ExprRepr::UnboxedI32
				}
				PromotedSlotKind::F64 => {
					ctx.cb.local_get(local_idx);
					ExprRepr::UnboxedF64
				}
				PromotedSlotKind::StringBuilder => {
					// Copy-on-write: any escaping read clears capacity so future
					// appends allocate a new buffer instead of mutating an alias.
					if let Some(&cap_local) = ctx.str_builder_caps.get(name) {
						ctx.cb.i32_const(0).local_set(cap_local);
					}
					ctx.cb.local_get(local_idx).box_tag_from_payload(TAG_HI_STR);
					ExprRepr::BoxedI64
				}
			};
		}
		self.emit_load_var(name, ctx);
		ExprRepr::BoxedI64
	}

	fn emit_binding_pattern_from_local(
		&mut self,
		pat: &'a BindingPattern<'a>,
		val_local: u32,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match pat {
			BindingPattern::BindingIdentifier(id) => {
				self.emit_store_var(id.name.as_str(), val_local, ctx);
				Ok(())
			}
			BindingPattern::AssignmentPattern(ap) => {
				let l_val = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(val_local)
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.if_(T_I64);
				ctx.block_depth += 1;
				self.emit_expr(&ap.right, ctx)?;
				ctx.cb.else_();
				ctx.cb.local_get(val_local);
				ctx.block_depth -= 1;
				ctx.cb.end();
				ctx.cb.local_set(l_val);
				self.emit_binding_pattern_from_local(&ap.left, l_val, ctx)
			}
			BindingPattern::ObjectPattern(op) => {
				let mut excluded_keys: Vec<Result<u32, u32>> = Vec::new();
				for prop in &op.properties {
					let l_prop = ctx.cb.add_local(T_I64);
					if prop.computed {
						if let Some(k) = prop.key.as_expression() {
							let l_key = ctx.cb.add_local(T_I32);
							self.emit_expr_to_prop_key_ptr(k, ctx)?;
							ctx.cb.local_set(l_key);
							ctx.cb
								.local_get(val_local)
								.local_get(l_key)
								.call(self.fn_obj_get)
								.local_set(l_prop);
							if op.rest.is_some() {
								excluded_keys.push(Err(l_key));
							}
						} else {
							ctx.cb.i64_const(VAL_UNDEF).local_set(l_prop);
						}
					} else {
						let key_name: std::borrow::Cow<'_, str> = match &prop.key {
							PropertyKey::StaticIdentifier(id) => std::borrow::Cow::Borrowed(id.name.as_str()),
							PropertyKey::StringLiteral(s) => {
								std::borrow::Cow::Borrowed(s.value.as_str().unwrap_or_default())
							}
							PropertyKey::NumericLiteral(n) => std::borrow::Cow::Owned(n.value.to_string()),
							_ => std::borrow::Cow::Borrowed(""),
						};
						let key_ptr = self.intern_string(&key_name);
						ctx.cb
							.local_get(val_local)
							.i32_const(key_ptr as i32)
							.call(self.fn_obj_get)
							.local_set(l_prop);
						if op.rest.is_some() {
							excluded_keys.push(Ok(key_ptr));
						}
					}
					self.emit_binding_pattern_from_local(&prop.value, l_prop, ctx)?;
				}
				if let Some(rest) = &op.rest {
					let l_rest = ctx.cb.add_local(T_I64);
					ctx.cb
						.i32_const(4)
						.call(self.fn_new_obj)
						.local_tee(l_rest)
						.local_get(val_local)
						.call(self.stdlib.fn_obj_assign_one);
					for ex in excluded_keys {
						ctx.cb.local_get(l_rest);
						match ex {
							Ok(key_ptr) => {
								ctx.cb.i32_const(key_ptr as i32);
							}
							Err(l_key) => {
								ctx.cb.local_get(l_key);
							}
						}
						ctx.cb.call(self.fn_obj_delete).op(OP_DROP);
					}
					self.emit_binding_pattern_from_local(&rest.argument, l_rest, ctx)?;
				}
				Ok(())
			}
			BindingPattern::ArrayPattern(ap) => {
				// Materialize non-Array iterables (Map.prototype.entries(), Set, generators, etc.)
				let l_arr = ctx.cb.add_local(T_I64);
				ctx.cb.local_get(val_local).local_set(l_arr);
				ctx.cb
					.local_get(l_arr)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARR)
					.op(OP_I32_NE)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_arr)
					.call(self.async_gen.fn_to_iter_array_ext)
					.local_set(l_arr);
				ctx.cb.end();
				for (i, el_opt) in ap.elements.iter().enumerate() {
					let Some(el) = el_opt else {
						continue;
					};
					let l_el = ctx.cb.add_local(T_I64);
					ctx.cb
						.local_get(l_arr)
						.f64_const(i as f64)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.local_set(l_el);
					self.emit_binding_pattern_from_local(el, l_el, ctx)?;
				}
				if let Some(rest) = &ap.rest {
					let l_rest = ctx.cb.add_local(T_I64);
					ctx.cb.i32_const(4).call(self.fn_new_arr).local_set(l_rest);
					ctx.cb
						.local_get(l_arr)
						.extract_tag_hi()
						.i32_const(TAG_HI_ARR)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					let l_len = ctx.cb.add_local(T_I32);
					let l_i = ctx.cb.add_local(T_I32);
					ctx.cb
						.local_get(l_arr)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.local_set(l_len);
					ctx.cb.i32_const(ap.elements.len() as i32).local_set(l_i);
					ctx.cb.block(T_VOID).loop_(T_VOID);
					ctx.cb
						.local_get(l_i)
						.local_get(l_len)
						.op(OP_I32_GE_U)
						.br_if(1);
					ctx.cb
						.local_get(l_rest)
						.local_get(l_arr)
						.local_get(l_i)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.call(self.fn_arr_push)
						.op(OP_DROP);
					ctx.cb
						.local_get(l_i)
						.i32_const(1)
						.op(OP_I32_ADD)
						.local_set(l_i);
					ctx.cb.br(0).end().end();
					ctx.cb.end();
					self.emit_binding_pattern_from_local(&rest.argument, l_rest, ctx)?;
				}
				Ok(())
			}
		}
	}

	fn emit_assign_target_maybe_default(
		&mut self,
		target: &'a AssignmentTargetMaybeDefault<'a>,
		val_local: u32,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match target {
			AssignmentTargetMaybeDefault::AssignmentTargetIdentifier(id) => {
				self.emit_store_var(id.name.as_str(), val_local, ctx);
				Ok(())
			}
			AssignmentTargetMaybeDefault::StaticMemberExpression(me) => {
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_expr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				let key_ptr = self.intern_string(me.property.name.as_str());
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.local_get(val_local)
					.call(self.fn_obj_set)
					.op(OP_DROP);
				Ok(())
			}
			AssignmentTargetMaybeDefault::ComputedMemberExpression(me) => {
				let l_obj = ctx.cb.add_local(T_I64);
				let l_key = ctx.cb.add_local(T_I64);
				self.emit_expr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				self.emit_expr(&me.expression, ctx)?;
				ctx.cb.local_set(l_key);
				ctx.cb
					.local_get(l_obj)
					.local_get(l_key)
					.local_get(val_local)
					.call(self.fn_arr_set)
					.op(OP_DROP);
				Ok(())
			}
			AssignmentTargetMaybeDefault::PrivateFieldExpression(pf) => {
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_expr(&pf.object, ctx)?;
				ctx.cb.local_set(l_obj);
				let key_name = self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
				let key_ptr = self.intern_string(&key_name);
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.local_get(val_local)
					.call(self.fn_obj_set)
					.op(OP_DROP);
				Ok(())
			}
			AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(def) => {
				let l_val = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(val_local)
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.if_(T_I64);
				ctx.block_depth += 1;
				self.emit_expr(&def.init, ctx)?;
				ctx.cb.else_();
				ctx.cb.local_get(val_local);
				ctx.block_depth -= 1;
				ctx.cb.end();
				ctx.cb.local_set(l_val);
				self.emit_assign_target_from_local(&def.binding, l_val, ctx)
			}
			AssignmentTargetMaybeDefault::ArrayAssignmentTarget(arr_t) => {
				let l_arr = ctx.cb.add_local(T_I64);
				ctx.cb.local_get(val_local).local_set(l_arr);
				ctx.cb
					.local_get(l_arr)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARR)
					.op(OP_I32_NE)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_arr)
					.call(self.async_gen.fn_to_iter_array_ext)
					.local_set(l_arr);
				ctx.cb.end();
				for (i, el_opt) in arr_t.elements.iter().enumerate() {
					let Some(el) = el_opt else {
						continue;
					};
					let l_el = ctx.cb.add_local(T_I64);
					ctx.cb
						.local_get(l_arr)
						.f64_const(i as f64)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.local_set(l_el);
					self.emit_assign_target_maybe_default(el, l_el, ctx)?;
				}
				Ok(())
			}
			AssignmentTargetMaybeDefault::ObjectAssignmentTarget(obj_t) => {
				self.emit_object_assign_target(obj_t, val_local, ctx)
			}
			_ => Ok(()),
		}
	}

	fn emit_assign_target_from_local(
		&mut self,
		target: &'a AssignmentTarget<'a>,
		val_local: u32,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match target {
			AssignmentTarget::AssignmentTargetIdentifier(id) => {
				self.emit_store_var(id.name.as_str(), val_local, ctx);
				Ok(())
			}
			AssignmentTarget::StaticMemberExpression(me) => {
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_expr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				let key_ptr = self.intern_string(me.property.name.as_str());
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.local_get(val_local)
					.call(self.fn_obj_set)
					.op(OP_DROP);
				Ok(())
			}
			AssignmentTarget::ComputedMemberExpression(me) => {
				let l_obj = ctx.cb.add_local(T_I64);
				let l_key = ctx.cb.add_local(T_I64);
				self.emit_expr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				self.emit_expr(&me.expression, ctx)?;
				ctx.cb.local_set(l_key);
				ctx.cb
					.local_get(l_obj)
					.local_get(l_key)
					.local_get(val_local)
					.call(self.fn_arr_set)
					.op(OP_DROP);
				Ok(())
			}
			AssignmentTarget::ArrayAssignmentTarget(arr_t) => {
				let l_arr = ctx.cb.add_local(T_I64);
				ctx.cb.local_get(val_local).local_set(l_arr);
				ctx.cb
					.local_get(l_arr)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARR)
					.op(OP_I32_NE)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_arr)
					.call(self.async_gen.fn_to_iter_array_ext)
					.local_set(l_arr);
				ctx.cb.end();
				for (i, el_opt) in arr_t.elements.iter().enumerate() {
					let Some(el) = el_opt else {
						continue;
					};
					let l_el = ctx.cb.add_local(T_I64);
					ctx.cb
						.local_get(l_arr)
						.f64_const(i as f64)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.local_set(l_el);
					self.emit_assign_target_maybe_default(el, l_el, ctx)?;
				}
				Ok(())
			}
			AssignmentTarget::ObjectAssignmentTarget(obj_t) => {
				self.emit_object_assign_target(obj_t, val_local, ctx)
			}
			_ => Ok(()),
		}
	}

	fn emit_object_assign_target(
		&mut self,
		obj_t: &'a ObjectAssignmentTarget<'a>,
		val_local: u32,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		let track_rest = obj_t.rest.is_some();
		let mut excluded_keys: Vec<Result<u32, u32>> = Vec::new();
		for prop in &obj_t.properties {
			match prop {
				AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(p) => {
					let name = p.binding.name.as_str();
					let key_ptr = self.intern_string(name);
					if track_rest {
						excluded_keys.push(Ok(key_ptr));
					}
					let l_val = ctx.cb.add_local(T_I64);
					ctx.cb
						.local_get(val_local)
						.i32_const(key_ptr as i32)
						.call(self.fn_obj_get)
						.local_set(l_val);
					if let Some(init) = &p.init {
						ctx.cb
							.local_get(l_val)
							.i64_const(VAL_UNDEF)
							.op(OP_I64_EQ)
							.if_(T_VOID);
						ctx.block_depth += 1;
						self.emit_expr(init, ctx)?;
						ctx.cb.local_set(l_val);
						ctx.block_depth -= 1;
						ctx.cb.end();
					}
					self.emit_store_var(name, l_val, ctx);
				}
				AssignmentTargetProperty::AssignmentTargetPropertyProperty(p) => {
					let l_val = ctx.cb.add_local(T_I64);
					if p.computed {
						if let Some(k) = p.name.as_expression() {
							let l_key = ctx.cb.add_local(T_I32);
							self.emit_expr_to_prop_key_ptr(k, ctx)?;
							ctx.cb.local_set(l_key);
							if track_rest {
								excluded_keys.push(Err(l_key));
							}
							ctx.cb
								.local_get(val_local)
								.local_get(l_key)
								.call(self.fn_obj_get)
								.local_set(l_val);
						} else {
							ctx.cb.i64_const(VAL_UNDEF).local_set(l_val);
						}
					} else {
						let key_name: std::borrow::Cow<'_, str> = match &p.name {
							PropertyKey::StaticIdentifier(id) => std::borrow::Cow::Borrowed(id.name.as_str()),
							PropertyKey::StringLiteral(s) => {
								std::borrow::Cow::Borrowed(s.value.as_str().unwrap_or_default())
							}
							PropertyKey::NumericLiteral(n) => std::borrow::Cow::Owned(n.value.to_string()),
							_ => std::borrow::Cow::Borrowed(""),
						};
						let key_ptr = self.intern_string(&key_name);
						if track_rest {
							excluded_keys.push(Ok(key_ptr));
						}
						ctx.cb
							.local_get(val_local)
							.i32_const(key_ptr as i32)
							.call(self.fn_obj_get)
							.local_set(l_val);
					}
					self.emit_assign_target_maybe_default(&p.binding, l_val, ctx)?;
				}
			}
		}
		if let Some(rest) = &obj_t.rest {
			let l_rest = ctx.cb.add_local(T_I64);
			ctx.cb
				.i32_const(4)
				.call(self.fn_new_obj)
				.local_tee(l_rest)
				.local_get(val_local)
				.call(self.stdlib.fn_obj_assign_one);
			for ex in excluded_keys {
				ctx.cb.local_get(l_rest);
				match ex {
					Ok(key_ptr) => {
						ctx.cb.i32_const(key_ptr as i32);
					}
					Err(l_key) => {
						ctx.cb.local_get(l_key);
					}
				}
				ctx.cb.call(self.fn_obj_delete).op(OP_DROP);
			}
			self.emit_assign_target_from_local(&rest.target, l_rest, ctx)?;
		}
		Ok(())
	}

	fn emit_var_decl(&mut self, decl: &'a VariableDeclaration<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		for d in &decl.declarations {
			let Some(init) = &d.init else {
				continue;
			};
			if let BindingPattern::BindingIdentifier(id) = &d.id {
				let name = id.name.as_str();
				if self.resolve_lex_only(ctx.cur_lex_scope, name).is_none() {
					if self.is_global_container(init, ctx) {
						self.global_aliases.insert((ctx.plan_idx, name.to_owned()));
					} else {
						self.global_aliases.remove(&(ctx.plan_idx, name.to_owned()));
					}
				}
				if let Some((kind, local_idx)) = self.get_promoted_local(ctx, name) {
					match kind {
						PromotedSlotKind::I32 => {
							self.emit_expr_i32(init, ctx)?;
							ctx.cb.local_set(local_idx);
						}
						PromotedSlotKind::F64 => {
							self.emit_expr_f64(init, ctx)?;
							ctx.cb.local_set(local_idx);
						}
						PromotedSlotKind::StringBuilder => {
							self.emit_expr_to_str_ptr(init, ctx)?;
							ctx.cb.local_set(local_idx);
							if let Some(&cap_local) = ctx.str_builder_caps.get(name) {
								ctx.cb.i32_const(0).local_set(cap_local);
							}
						}
					}
				} else {
					self.emit_expr(init, ctx)?;
					ctx.cb.local_set(ctx.l_tmp_i64_a);
					self.emit_store_var(name, ctx.l_tmp_i64_a, ctx);
				}
			} else {
				let l_init = ctx.cb.add_local(T_I64);
				self.emit_expr(init, ctx)?;
				ctx.cb.local_set(l_init);
				self.emit_binding_pattern_from_local(&d.id, l_init, ctx)?;
			}
		}
		Ok(())
	}

	/// Check `HDR_EXC_ACTIVE` and unwind immediately when set (void stack effect).
	pub(super) fn emit_check_exc_void(&mut self, ctx: &mut EmitCtx) {
		ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		ctx.block_depth += 1;
		self.emit_exc_unwind(ctx);
		ctx.block_depth -= 1;
		ctx.cb.end();
	}

	/// Check `HDR_EXC_ACTIVE` after an `i64`-returning call and unwind immediately when set.
	pub(super) fn emit_check_exc_i64(&mut self, ctx: &mut EmitCtx) {
		let l_ret = ctx.cb.add_local(T_I64);
		ctx.cb.local_set(l_ret);
		self.emit_check_exc_void(ctx);
		ctx.cb.local_get(l_ret);
	}

	/// Check if `__rw_new_function` returned an error string (`TAG_HI_STR`) or
	/// `VAL_UNDEF`; if so, construct a `SyntaxError` and unwind.
	pub(super) fn emit_check_new_function_exc(&mut self, ctx: &mut EmitCtx) {
		let l_ret = ctx.cb.add_local(T_I64);
		ctx.cb.local_set(l_ret);
		ctx.cb
			.local_get(l_ret)
			.extract_tag_hi()
			.i32_const(TAG_HI_STR as i32)
			.op(OP_I32_EQ)
			.local_get(l_ret)
			.i64_const(VAL_UNDEF)
			.op(OP_I64_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		ctx.block_depth += 1;
		ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		ctx.cb
			.i32_const(HDR_EXC_VAL)
			.i32_const(BUILTIN_SLOT_SYNTAX_ERROR)
			.local_get(l_ret)
			.i64_const(VAL_UNDEF)
			.call(self.stdlib.fn_new_error)
			.i64_store(0);
		ctx.cb.i32_const(HDR_EXC_LOC).i32_const(0).i32_store(0);
		self.emit_exc_unwind(ctx);
		ctx.block_depth -= 1;
		ctx.cb.end();
		ctx.cb.local_get(l_ret);
	}

	/// Unwind the active exception at `HDR_EXC_ACTIVE`/`HDR_EXC_VAL`/`HDR_EXC_LOC`.
	/// Branches to the innermost in-function `try` target when present; otherwise
	/// returns cleanly to a caller with an active `try` (`HDR_EXC_DEPTH > 0`) or
	/// reports an uncaught error through `IMP_THROW_ERROR`.
	fn emit_exc_unwind(&mut self, ctx: &mut EmitCtx) {
		if let Some(frame) = ctx.try_stack.last() {
			let target_depth = frame.unwind_depth;
			ctx.cb.br(ctx.block_depth - target_depth - 1);
			return;
		}
		if let Some(ce) = ctx.coro_exit {
			let l_exc = ctx.cb.add_local(T_I64);
			ctx.cb.i32_const(HDR_EXC_VAL).i64_load(0).local_set(l_exc);
			ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
			self.emit_exc_dispatch(
				ce.catch_target,
				ce.finally_target,
				ce.is_async,
				ce.is_generator,
				ce.l_frame,
				l_exc,
				ce.l_ret_val,
				ce.dispatch_depth,
				ce.exit_depth,
				ctx,
			);
			return;
		}
		ctx.cb.i32_const(HDR_EXC_DEPTH).i32_load(0).if_(T_VOID);
		if let Some(mark) = ctx.l_arena_mark {
			ctx.cb.local_get(mark).call(self.fn_stack_reset);
		}
		ctx.cb.call(self.fn_pop_frame);
		ctx.cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		ctx.cb.else_();
		let key_name = self.intern_string("name");
		let key_message = self.intern_string("message");
		let l_val = ctx.cb.add_local(T_I64);
		let l_loc = ctx.cb.add_local(T_I32);
		let l_name_ptr = ctx.cb.add_local(T_I32);
		let l_msg_ptr = ctx.cb.add_local(T_I32);
		let l_prop = ctx.cb.add_local(T_I64);
		ctx.cb.i32_const(HDR_EXC_VAL).i64_load(0).local_set(l_val);
		ctx.cb.i32_const(HDR_EXC_LOC).i32_load(0).local_set(l_loc);
		ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
		ctx.cb
			.i32_const(self.str_error as i32)
			.local_set(l_name_ptr);
		ctx.cb
			.i32_const(self.str_empty as i32)
			.local_set(l_msg_ptr);
		ctx.cb
			.local_get(l_val)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		ctx.cb
			.local_get(l_val)
			.i32_const(key_name as i32)
			.call(self.fn_obj_get)
			.local_tee(l_prop)
			.extract_tag_hi()
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		ctx.cb.local_get(l_prop).op(OP_I32_WRAP_I64).local_set(l_name_ptr);
		ctx.cb.end();
		ctx.cb
			.local_get(l_val)
			.i32_const(key_message as i32)
			.call(self.fn_obj_get)
			.local_tee(l_prop)
			.extract_tag_hi()
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		ctx.cb.local_get(l_prop).op(OP_I32_WRAP_I64).local_set(l_msg_ptr);
		ctx.cb.else_();
		ctx.cb
			.local_get(l_val)
			.call(self.fn_to_str)
			.local_set(l_msg_ptr);
		ctx.cb.end();
		ctx.cb.else_();
		ctx.cb
			.local_get(l_val)
			.call(self.fn_to_str)
			.local_set(l_msg_ptr);
		ctx.cb.end();
		ctx.cb
			.local_get(l_name_ptr)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_name_ptr)
			.i32_load(4)
			.local_get(l_msg_ptr)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_msg_ptr)
			.i32_load(4)
			.local_get(l_loc)
			.call(IMP_THROW_ERROR);
		ctx.cb.op(OP_UNREACHABLE);
		ctx.cb.end();
	}

	fn emit_lex_fn_decl(&mut self, func: &'a Function<'a>, ctx: &mut EmitCtx) {
		let Some(&child_idx) = self.fn_span_to_plan.get(&(func.span.start, func.span.end)) else {
			return;
		};
		let Some(id) = &func.id else {
			return;
		};
		let is_coro_renamed = ctx
			.coro_renames
			.iter()
			.any(|(orig, _)| orig == id.name.as_str());
		if self.plans[child_idx].parent_lex.is_none() && !is_coro_renamed {
			return;
		}
		let table_idx = self.plans[child_idx].table_idx;
		let fn_js_len = self.plans[child_idx].js_length;
		let fn_is_async = self.plans[child_idx].is_async && !self.plans[child_idx].is_generator;
		ctx.cb
			.i32_const(table_idx as i32)
			.local_get(ctx.l_env)
			.call(self.fn_new_closure)
			.local_set(ctx.l_tmp_i64_a);
		if fn_js_len > 0 {
			ctx.cb
				.local_get(ctx.l_tmp_i64_a)
				.op(OP_I32_WRAP_I64)
				.i32_const(fn_js_len as i32)
				.i32_store(16);
		}
		if fn_is_async {
			ctx.cb
				.local_get(ctx.l_tmp_i64_a)
				.i32_const(self.str_proto as i32)
				.i32_const(PROTO_SLOT_ASYNC_FUNCTION)
				.call(self.fn_ensure_builtin_proto)
				.call(self.fn_obj_set)
				.op(OP_DROP);
		}
		self.emit_store_var_no_with(id.name.as_str(), ctx.l_tmp_i64_a, ctx);
	}

	fn emit_block_hoisted_fns(&mut self, stmts: &'a [Statement<'a>], ctx: &mut EmitCtx) {
		if ctx.cur_lex_scope.is_none() && ctx.coro_renames.is_empty() {
			return;
		}
		for s in stmts {
			if let Statement::FunctionDeclaration(func) = s {
				self.emit_lex_fn_decl(func, ctx);
			}
		}
	}

	fn push_emit_renames(&self, ctx: &mut EmitCtx, span: Span) -> usize {
		let prev = ctx.coro_renames.len();
		let key = (span.start, span.end);
		if self.coro_rename_owner.get(&key) == Some(&ctx.plan_idx) {
			if let Some(r) = self.coro_loop_renames.get(&key) {
				ctx.coro_renames.extend(r.iter().cloned());
			}
		}
		prev
	}

	fn emit_stmt(&mut self, stmt: &'a Statement<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		match stmt {
			Statement::EmptyStatement(_) => Ok(()),
			Statement::FunctionDeclaration(func) => {
				self.emit_lex_fn_decl(func, ctx);
				Ok(())
			}
			Statement::ClassDeclaration(cls) => {
				self.emit_class(cls, true, ctx)?;
				if let Some(id) = &cls.id {
					ctx.cb.local_set(ctx.l_tmp_i64_a);
					self.emit_store_var(id.name.as_str(), ctx.l_tmp_i64_a, ctx);
				} else {
					ctx.cb.op(OP_DROP);
				}
				Ok(())
			}
			Statement::BlockStatement(block) => {
				let blk_lex = self
					.loop_span_to_lex
					.get(&(block.span.start, block.span.end))
					.copied();
				let prev_lex = ctx.cur_lex_scope;
				let prev_env = ctx.l_env;
				let l_blk_mark = if blk_lex.is_some() && ctx.l_arena_mark.is_some() {
					let m = ctx.cb.add_local(T_I32);
					ctx.cb.call(self.fn_stack_mark).local_set(m);
					Some(m)
				} else {
					None
				};
				if let Some(s_id) = blk_lex {
					let slot_count = self.lex_scopes[s_id].slots.len() as i32;
					let l_blk_env = ctx.cb.add_local(T_I32);
					let env_fn = if l_blk_mark.is_some() {
						self.fn_new_env_arena
					} else {
						self.fn_new_env
					};
					ctx.cb
						.local_get(prev_env)
						.i32_const(slot_count)
						.call(env_fn)
						.local_set(l_blk_env);
					ctx.cur_lex_scope = Some(s_id);
					ctx.l_env = l_blk_env;
				}
				let rn_prev = self.push_emit_renames(ctx, block.span);
				self.emit_block_hoisted_fns(&block.body, ctx);
				for s in &block.body {
					if !matches!(s, Statement::FunctionDeclaration(_)) {
						self.emit_stmt(s, ctx)?;
					}
				}
				ctx.coro_renames.truncate(rn_prev);
				ctx.cur_lex_scope = prev_lex;
				ctx.l_env = prev_env;
				if let Some(m) = l_blk_mark {
					ctx.cb.local_get(m).call(self.fn_stack_reset);
				}
				Ok(())
			}
			Statement::VariableDeclaration(decl) => self.emit_var_decl(decl, ctx),
			Statement::ExpressionStatement(es) => {
				self.emit_discarded_expr(&es.expression, ctx)
			}
			Statement::ReturnStatement(ret) => {
				if let Some(arg) = &ret.argument {
					self.emit_expr(arg, ctx)?;
					ctx.cb.local_set(ctx.l_tmp_i64_a);
					if self.ctor_has_super.contains(&ctx.plan_idx) {
						ctx.cb
							.local_get(ctx.l_tmp_i64_a)
							.i64_const(VAL_UNDEF)
							.op(OP_I64_EQ)
							.if_(T_VOID);
						ctx.cb.local_get(ctx.l_this).local_set(ctx.l_tmp_i64_a);
						ctx.cb.end();
					}
				} else if self.ctor_has_super.contains(&ctx.plan_idx) {
					ctx.cb.local_get(ctx.l_this).local_set(ctx.l_tmp_i64_a);
				} else {
					ctx.cb.i64_const(VAL_UNDEF).local_set(ctx.l_tmp_i64_a);
				}
				self.emit_return_from_local(ctx.l_tmp_i64_a, ctx);
				Ok(())
			}
			Statement::ThrowStatement(thr) => {
				let loc_idx = self.record_location(ctx.plan_idx, thr.span);
				ctx.cb
					.i32_const(loc_idx as i32)
					.call(self.fn_set_frame_loc);
				let l_err_val = ctx.cb.add_local(T_I64);

				if let Expression::NewExpression(new_e) = &thr.argument
					&& let Expression::Identifier(id) = &new_e.callee
					&& let Some(kind) = match id.name.as_str() {
						"Error" => Some(BUILTIN_SLOT_ERROR),
						"TypeError" => Some(BUILTIN_SLOT_TYPE_ERROR),
						"RangeError" => Some(BUILTIN_SLOT_RANGE_ERROR),
						"SyntaxError" => Some(BUILTIN_SLOT_SYNTAX_ERROR),
						"ReferenceError" => Some(BUILTIN_SLOT_REFERENCE_ERROR),
						"EvalError" => Some(BUILTIN_SLOT_EVAL_ERROR),
						"URIError" => Some(BUILTIN_SLOT_URI_ERROR),
						"AggregateError" => Some(BUILTIN_SLOT_AGG_ERROR),
						_ => None,
					}
					&& self.resolve_var_ctx(ctx, id.name.as_str()).is_none()
				{
					let l_a0 = ctx.cb.add_local(T_I64);
					let l_a1 = ctx.cb.add_local(T_I64);
					if let Some(first_arg) =
						new_e.arguments.first().and_then(|a| a.as_expression())
					{
						self.emit_expr(first_arg, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.local_set(l_a0);
					if let Some(second_arg) =
						new_e.arguments.get(1).and_then(|a| a.as_expression())
					{
						self.emit_expr(second_arg, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.local_set(l_a1);
					ctx.cb
						.i32_const(kind)
						.local_get(l_a0)
						.local_get(l_a1)
						.call(self.stdlib.fn_new_error)
						.local_set(l_err_val);
				} else {
					self.emit_expr(&thr.argument, ctx)?;
					ctx.cb.local_set(l_err_val);
				}

				ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
				ctx.cb
					.i32_const(HDR_EXC_VAL)
					.local_get(l_err_val)
					.i64_store(0);
				ctx.cb
					.i32_const(HDR_EXC_LOC)
					.i32_const(loc_idx as i32)
					.i32_store(0);
				self.emit_exc_unwind(ctx);
				Ok(())
			}
			Statement::IfStatement(if_s) => {
				self.emit_expr_bool(&if_s.test, ctx)?;
				ctx.cb.if_(T_VOID);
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
					continue_depth: Some(continue_depth),
					labels: std::mem::take(&mut ctx.pending_labels),
				});

				self.emit_expr_bool(&w.test, ctx)?;
				ctx.cb
					.op(OP_I32_EQZ)
					.br_if(ctx.block_depth - break_depth - 1);

				self.emit_stmt(&w.body, ctx)?;
				self.emit_check_exc_void(ctx);
				ctx.cb.br(ctx.block_depth - continue_depth - 1);

				ctx.loops.pop();
				ctx.block_depth -= 2;
				ctx.cb.end().end();
				Ok(())
			}
			Statement::ForStatement(f) => {
				let loop_lex = self.loop_span_to_lex.get(&(f.span.start, f.span.end)).copied();
				let body_lex = self
					.for_body_span_to_lex
					.get(&(f.span.start, f.span.end))
					.copied();
				let prev_lex = ctx.cur_lex_scope;
				let prev_env = ctx.l_env;
				let use_arena = ctx.l_arena_mark.is_some();
				let l_loop_mark = if use_arena && (loop_lex.is_some() || body_lex.is_some()) {
					let m = ctx.cb.add_local(T_I32);
					ctx.cb.call(self.fn_stack_mark).local_set(m);
					Some(m)
				} else {
					None
				};
				let head_slots: Vec<u32> = if let Some(s_id) = loop_lex {
					let slot_count = self.lex_scopes[s_id].slots.len() as i32;
					let l_iter_env = ctx.cb.add_local(T_I32);
					let env_fn = if use_arena {
						self.fn_new_env_arena
					} else {
						self.fn_new_env
					};
					ctx.cb
						.local_get(prev_env)
						.i32_const(slot_count)
						.call(env_fn)
						.local_set(l_iter_env);
					ctx.cur_lex_scope = Some(s_id);
					ctx.l_env = l_iter_env;
					self.lex_scopes[s_id].head_slots.clone()
				} else {
					Vec::new()
				};

				if let Some(init) = &f.init {
					match init {
						ForStatementInit::VariableDeclaration(decl) => {
							self.emit_var_decl(decl, ctx)?;
						}
						_ => {
							if let Some(expr) = init.as_expression() {
								self.emit_expr_repr(expr, ctx)?;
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
					self.emit_expr_bool(test, ctx)?;
					ctx.cb
						.op(OP_I32_EQZ)
						.br_if(ctx.block_depth - break_depth - 1);
				}

				ctx.cb.block(T_VOID);
				ctx.block_depth += 1;
				ctx.loops.push(LoopContext {
					break_depth,
					continue_depth: Some(continue_depth),
					labels: std::mem::take(&mut ctx.pending_labels),
				});
				let head_lex_ctx = ctx.cur_lex_scope;
				let head_env_ctx = ctx.l_env;
				let l_body_mark = if use_arena && body_lex.is_some() {
					let m = ctx.cb.add_local(T_I32);
					ctx.cb.call(self.fn_stack_mark).local_set(m);
					Some(m)
				} else {
					None
				};
				if let Some(b_id) = body_lex {
					let b_slots = self.lex_scopes[b_id].slots.len() as i32;
					let l_body_env = ctx.cb.add_local(T_I32);
					let env_fn = if use_arena {
						self.fn_new_env_arena
					} else {
						self.fn_new_env
					};
					ctx.cb
						.local_get(head_env_ctx)
						.i32_const(b_slots)
						.call(env_fn)
						.local_set(l_body_env);
					ctx.cur_lex_scope = Some(b_id);
					ctx.l_env = l_body_env;
				}
				self.emit_stmt(&f.body, ctx)?;
				ctx.cur_lex_scope = head_lex_ctx;
				ctx.l_env = head_env_ctx;
				self.emit_check_exc_void(ctx);
				ctx.loops.pop();
				ctx.block_depth -= 1;
				ctx.cb.end();

				if let Some(m) = l_body_mark {
					ctx.cb.local_get(m).call(self.fn_stack_reset);
				}

				if let Some(s_id) = loop_lex
					&& !use_arena
				{
					// Copying per-iteration env slots aliases any string in those slots.
					for own_hdr in [HDR_STR_OWN_0, HDR_STR_OWN_1, HDR_STR_OWN_2] {
						ctx.cb.i32_const(own_hdr).i32_const(0).i32_store(0);
					}
					let slot_count = self.lex_scopes[s_id].slots.len() as i32;
					let l_next_env = ctx.cb.add_local(T_I32);
					ctx.cb
						.local_get(prev_env)
						.i32_const(slot_count)
						.call(self.fn_new_env)
						.local_set(l_next_env);
					for slot in &head_slots {
						ctx.cb
							.local_get(l_next_env)
							.local_get(ctx.l_env)
							.i64_load(16 + slot * 8)
							.i64_store(16 + slot * 8);
					}
					ctx.cb.local_get(l_next_env).local_set(ctx.l_env);
				}

				if let Some(update) = &f.update {
					self.emit_discarded_expr(update, ctx)?;
				}
				ctx.cb.br(ctx.block_depth - loop_depth - 1);

				ctx.block_depth -= 2;
				ctx.cb.end().end();
				ctx.cur_lex_scope = prev_lex;
				ctx.l_env = prev_env;
				if let Some(m) = l_loop_mark {
					ctx.cb.local_get(m).call(self.fn_stack_reset);
				}
				Ok(())
			}
			Statement::BreakStatement(bs) => {
				self.emit_loop_jump(false, bs.label.as_ref().map(|l| l.name.as_str()), ctx);
				Ok(())
			}
			Statement::ContinueStatement(cs) => {
				self.emit_loop_jump(true, cs.label.as_ref().map(|l| l.name.as_str()), ctx);
				Ok(())
			}
			Statement::DoWhileStatement(dw) => {
				let break_depth = ctx.block_depth;
				let loop_depth = ctx.block_depth + 1;
				let continue_depth = ctx.block_depth + 2;
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.block_depth += 2;
				ctx.cb.block(T_VOID);
				ctx.block_depth += 1;
				ctx.loops.push(LoopContext {
					break_depth,
					continue_depth: Some(continue_depth),
					labels: std::mem::take(&mut ctx.pending_labels),
				});
				self.emit_stmt(&dw.body, ctx)?;
				self.emit_check_exc_void(ctx);
				ctx.loops.pop();
				ctx.block_depth -= 1;
				ctx.cb.end();
				self.emit_expr_bool(&dw.test, ctx)?;
				ctx.cb.br_if(ctx.block_depth - loop_depth - 1);
				ctx.block_depth -= 2;
				ctx.cb.end().end();
				Ok(())
			}
			Statement::ForOfStatement(fo) => {
				let loop_lex = self.loop_span_to_lex.get(&(fo.span.start, fo.span.end)).copied();
				let prev_lex = ctx.cur_lex_scope;
				let prev_env = ctx.l_env;
				let l_iter = ctx.cb.add_local(T_I64);
				let l_elem = ctx.cb.add_local(T_I64);
				let l_idx = ctx.cb.add_local(T_I32);
				let l_len = ctx.cb.add_local(T_I32);
				self.emit_expr(&fo.right, ctx)?;
				ctx.cb.call(self.async_gen.fn_to_iter_array_ext).local_tee(l_iter);
				ctx.cb
					.i32_const(self.str_length as i32)
					.call(self.fn_obj_get)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.local_set(l_len);
				ctx.cb.i32_const(0).local_set(l_idx);

				let use_arena = ctx.l_arena_mark.is_some();
				let l_loop_mark = if use_arena && loop_lex.is_some() {
					let m = ctx.cb.add_local(T_I32);
					ctx.cb.call(self.fn_stack_mark).local_set(m);
					Some(m)
				} else {
					None
				};
				let break_depth = ctx.block_depth;
				let loop_depth = ctx.block_depth + 1;
				let continue_depth = ctx.block_depth + 2;
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.block_depth += 2;

				ctx.cb
					.local_get(l_idx)
					.local_get(l_len)
					.op(OP_I32_GE_S)
					.br_if(ctx.block_depth - break_depth - 1);

				let l_iter_mark = if use_arena && loop_lex.is_some() {
					let m = ctx.cb.add_local(T_I32);
					ctx.cb.call(self.fn_stack_mark).local_set(m);
					Some(m)
				} else {
					None
				};
				if let Some(s_id) = loop_lex {
					let slot_count = self.lex_scopes[s_id].slots.len() as i32;
					let l_iter_env = ctx.cb.add_local(T_I32);
					let env_fn = if use_arena {
						self.fn_new_env_arena
					} else {
						self.fn_new_env
					};
					ctx.cb
						.local_get(prev_env)
						.i32_const(slot_count)
						.call(env_fn)
						.local_set(l_iter_env);
					ctx.cur_lex_scope = Some(s_id);
					ctx.l_env = l_iter_env;
				}

				// Load element iter[idx] and bind to loop variable or destructuring pattern
				ctx.cb
					.local_get(l_iter)
					.local_get(l_idx)
					.op(OP_F64_CONVERT_I32_S)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.local_set(l_elem);
				if let ForStatementLeft::VariableDeclaration(decl) = &fo.left
					&& let Some(d) = decl.declarations.first()
				{
					self.emit_binding_pattern_from_local(&d.id, l_elem, ctx)?;
				} else if let Some(target) = fo.left.as_assignment_target() {
					self.emit_assign_target_from_local(target, l_elem, ctx)?;
				}

				ctx.cb.block(T_VOID);
				ctx.block_depth += 1;
				ctx.loops.push(LoopContext {
					break_depth,
					continue_depth: Some(continue_depth),
					labels: std::mem::take(&mut ctx.pending_labels),
				});
				self.emit_stmt(&fo.body, ctx)?;
				ctx.loops.pop();
				ctx.block_depth -= 1;
				ctx.cb.end();

				ctx.cur_lex_scope = prev_lex;
				ctx.l_env = prev_env;
				if let Some(m) = l_iter_mark {
					ctx.cb.local_get(m).call(self.fn_stack_reset);
				}

				ctx.cb
					.local_get(l_idx)
					.i32_const(1)
					.op(OP_I32_ADD)
					.local_set(l_idx);
				ctx.cb.br(ctx.block_depth - loop_depth - 1);
				ctx.block_depth -= 2;
				ctx.cb.end().end();
				if let Some(m) = l_loop_mark {
					ctx.cb.local_get(m).call(self.fn_stack_reset);
				}
				Ok(())
			}
			Statement::ForInStatement(fi) => {
				let loop_lex = self.loop_span_to_lex.get(&(fi.span.start, fi.span.end)).copied();
				let prev_lex = ctx.cur_lex_scope;
				let prev_env = ctx.l_env;
				let l_obj = ctx.cb.add_local(T_I64);
				let l_tag = ctx.cb.add_local(T_I32);
				let l_keys = ctx.cb.add_local(T_I64);
				let l_cnt = ctx.cb.add_local(T_I32);
				let l_idx = ctx.cb.add_local(T_I32);
				self.emit_expr(&fi.right, ctx)?;
				ctx.cb.local_tee(l_obj);
				ctx.cb
					.extract_tag_hi()
					.local_tee(l_tag)
					.i32_const(TAG_HI_NULL)
					.op(OP_I32_NE)
					.local_get(l_tag)
					.i32_const(TAG_HI_UNDEF)
					.op(OP_I32_NE)
					.op(OP_I32_AND)
					.if_(T_VOID);
				ctx.block_depth += 1;
				ctx.cb
					.local_get(l_obj)
					.call(self.stdlib.fn_obj_keys)
					.local_tee(l_keys);
				self.emit_check_exc_void(ctx);
				ctx.cb
					.local_get(l_keys)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARR)
					.op(OP_I32_EQ)
					.if_(T_I32);
				ctx.cb.local_get(l_keys).op(OP_I32_WRAP_I64).i32_load(4);
				ctx.cb.else_();
				ctx.cb.i32_const(0);
				ctx.cb.end();
				ctx.cb.local_set(l_cnt);
				ctx.cb.i32_const(0).local_set(l_idx);

				let use_arena = ctx.l_arena_mark.is_some();
				let l_loop_mark = if use_arena && loop_lex.is_some() {
					let m = ctx.cb.add_local(T_I32);
					ctx.cb.call(self.fn_stack_mark).local_set(m);
					Some(m)
				} else {
					None
				};
				let break_depth = ctx.block_depth;
				let loop_depth = ctx.block_depth + 1;
				let continue_depth = ctx.block_depth + 2;
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.block_depth += 2;
				ctx.cb
					.local_get(l_idx)
					.local_get(l_cnt)
					.op(OP_I32_GE_U)
					.br_if(ctx.block_depth - break_depth - 1);

				let l_iter_mark = if use_arena && loop_lex.is_some() {
					let m = ctx.cb.add_local(T_I32);
					ctx.cb.call(self.fn_stack_mark).local_set(m);
					Some(m)
				} else {
					None
				};
				if let Some(s_id) = loop_lex {
					let slot_count = self.lex_scopes[s_id].slots.len() as i32;
					let l_iter_env = ctx.cb.add_local(T_I32);
					let env_fn = if use_arena {
						self.fn_new_env_arena
					} else {
						self.fn_new_env
					};
					ctx.cb
						.local_get(prev_env)
						.i32_const(slot_count)
						.call(env_fn)
						.local_set(l_iter_env);
					ctx.cur_lex_scope = Some(s_id);
					ctx.l_env = l_iter_env;
				}

				let l_key = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_keys)
					.local_get(l_idx)
					.op(OP_F64_CONVERT_I32_U)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.local_set(l_key);
				if let ForStatementLeft::VariableDeclaration(decl) = &fi.left
					&& let Some(d) = decl.declarations.first()
				{
					self.emit_binding_pattern_from_local(&d.id, l_key, ctx)?;
				} else if let Some(target) = fi.left.as_assignment_target() {
					self.emit_assign_target_from_local(target, l_key, ctx)?;
				}

				ctx.cb.block(T_VOID);
				ctx.block_depth += 1;
				ctx.loops.push(LoopContext {
					break_depth,
					continue_depth: Some(continue_depth),
					labels: std::mem::take(&mut ctx.pending_labels),
				});
				self.emit_stmt(&fi.body, ctx)?;
				ctx.loops.pop();
				ctx.block_depth -= 1;
				ctx.cb.end();

				ctx.cur_lex_scope = prev_lex;
				ctx.l_env = prev_env;
				if let Some(m) = l_iter_mark {
					ctx.cb.local_get(m).call(self.fn_stack_reset);
				}

				ctx.cb
					.local_get(l_idx)
					.i32_const(1)
					.op(OP_I32_ADD)
					.local_set(l_idx);
				ctx.cb.br(ctx.block_depth - loop_depth - 1);
				ctx.block_depth -= 2;
				ctx.cb.end().end();
				if let Some(m) = l_loop_mark {
					ctx.cb.local_get(m).call(self.fn_stack_reset);
				}
				ctx.block_depth -= 1;
				ctx.cb.end();
				Ok(())
			}
			Statement::TryStatement(tr) => {
				let has_fin = tr.finalizer.is_some();
				let l_saved_exc_depth = if has_fin {
					let l = ctx.cb.add_local(T_I32);
					ctx.cb
						.i32_const(HDR_EXC_DEPTH)
						.i32_load(0)
						.local_set(l);
					Some(l)
				} else {
					None
				};
				let l_pending_action = if has_fin {
					let l = ctx.cb.add_local(T_I32);
					ctx.cb.i32_const(0).local_set(l);
					Some(l)
				} else {
					None
				};
				let l_pending_ret = if has_fin {
					let l = ctx.cb.add_local(T_I64);
					ctx.cb.i64_const(VAL_UNDEF).local_set(l);
					Some(l)
				} else {
					None
				};
				let finally_dispatch_depth = if has_fin {
					let d = ctx.block_depth;
					ctx.cb.block(T_VOID);
					ctx.block_depth += 1;
					Some(d)
				} else {
					None
				};
				let loop_len_at_entry = ctx.loops.len();

				let try_target = ctx.block_depth;
				ctx.cb
					.i32_const(HDR_EXC_DEPTH)
					.i32_const(HDR_EXC_DEPTH)
					.i32_load(0)
					.i32_const(1)
					.op(OP_I32_ADD)
					.i32_store(0);
				let try_blk_lex = self
					.loop_span_to_lex
					.get(&(tr.block.span.start, tr.block.span.end))
					.copied();
				let l_try_mark = if try_blk_lex.is_some() && ctx.l_arena_mark.is_some() {
					let m = ctx.cb.add_local(T_I32);
					ctx.cb.call(self.fn_stack_mark).local_set(m);
					Some(m)
				} else {
					None
				};
				ctx.cb.block(T_VOID);
				ctx.block_depth += 1;
				ctx.try_stack.push(TryFrame {
					unwind_depth: try_target,
					finally_dispatch_depth,
					l_pending_action,
					l_pending_ret,
					loop_len_at_entry,
				});
				let prev_try_lex = ctx.cur_lex_scope;
				let prev_try_env = ctx.l_env;
				if let Some(s_id) = try_blk_lex {
					let slot_count = self.lex_scopes[s_id].slots.len() as i32;
					let l_try_env = ctx.cb.add_local(T_I32);
					let env_fn = if l_try_mark.is_some() {
						self.fn_new_env_arena
					} else {
						self.fn_new_env
					};
					ctx.cb
						.local_get(prev_try_env)
						.i32_const(slot_count)
						.call(env_fn)
						.local_set(l_try_env);
					ctx.cur_lex_scope = Some(s_id);
					ctx.l_env = l_try_env;
				}
				let rn_prev = self.push_emit_renames(ctx, tr.block.span);
				self.emit_block_hoisted_fns(&tr.block.body, ctx);
				for s in &tr.block.body {
					if matches!(s, Statement::FunctionDeclaration(_)) {
						continue;
					}
					self.emit_stmt(s, ctx)?;
					ctx.cb
						.i32_const(HDR_EXC_ACTIVE)
						.i32_load(0)
						.br_if(ctx.block_depth - try_target - 1);
				}
				ctx.coro_renames.truncate(rn_prev);
				ctx.cur_lex_scope = prev_try_lex;
				ctx.l_env = prev_try_env;
				ctx.try_stack.pop();
				ctx.block_depth -= 1;
				ctx.cb.end();
				if let Some(m) = l_try_mark {
					ctx.cb.local_get(m).call(self.fn_stack_reset);
				}
				ctx.cb
					.i32_const(HDR_EXC_DEPTH)
					.i32_const(HDR_EXC_DEPTH)
					.i32_load(0)
					.i32_const(1)
					.op(OP_I32_SUB)
					.i32_store(0);

				if let Some(h) = &tr.handler {
					ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
					ctx.block_depth += 1;
					let l_err = ctx.cb.add_local(T_I64);
					ctx.cb
						.i32_const(HDR_EXC_VAL)
						.i64_load(0)
						.local_set(l_err);
					ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
					let catch_lex = self
						.loop_span_to_lex
						.get(&(h.span.start, h.span.end))
						.copied();
					let prev_lex = ctx.cur_lex_scope;
					let prev_env = ctx.l_env;
					let l_catch_mark = if catch_lex.is_some() && ctx.l_arena_mark.is_some() {
						let m = ctx.cb.add_local(T_I32);
						ctx.cb.call(self.fn_stack_mark).local_set(m);
						Some(m)
					} else {
						None
					};
					if let Some(s_id) = catch_lex {
						let slot_count = self.lex_scopes[s_id].slots.len() as i32;
						let l_catch_env = ctx.cb.add_local(T_I32);
						let env_fn = if l_catch_mark.is_some() {
							self.fn_new_env_arena
						} else {
							self.fn_new_env
						};
						ctx.cb
							.local_get(prev_env)
							.i32_const(slot_count)
							.call(env_fn)
							.local_set(l_catch_env);
						ctx.cur_lex_scope = Some(s_id);
						ctx.l_env = l_catch_env;
					}
					if let Some(p) = &h.param {
						self.emit_binding_pattern_from_local(&p.pattern, l_err, ctx)?;
					}
					if has_fin {
						let catch_end = ctx.block_depth;
						ctx.cb
							.i32_const(HDR_EXC_DEPTH)
							.i32_const(HDR_EXC_DEPTH)
							.i32_load(0)
							.i32_const(1)
							.op(OP_I32_ADD)
							.i32_store(0);
						ctx.cb.block(T_VOID);
						ctx.block_depth += 1;
						ctx.try_stack.push(TryFrame {
							unwind_depth: catch_end,
							finally_dispatch_depth,
							l_pending_action,
							l_pending_ret,
							loop_len_at_entry,
						});
						let rn_prev = self.push_emit_renames(ctx, h.body.span);
						self.emit_block_hoisted_fns(&h.body.body, ctx);
						for s in &h.body.body {
							if matches!(s, Statement::FunctionDeclaration(_)) {
								continue;
							}
							self.emit_stmt(s, ctx)?;
							ctx.cb
								.i32_const(HDR_EXC_ACTIVE)
								.i32_load(0)
								.br_if(ctx.block_depth - catch_end - 1);
						}
						ctx.coro_renames.truncate(rn_prev);
						ctx.try_stack.pop();
						ctx.block_depth -= 1;
						ctx.cb.end();
						ctx.cb
							.i32_const(HDR_EXC_DEPTH)
							.i32_const(HDR_EXC_DEPTH)
							.i32_load(0)
							.i32_const(1)
							.op(OP_I32_SUB)
							.i32_store(0);
					} else {
						let rn_prev = self.push_emit_renames(ctx, h.body.span);
						self.emit_block_hoisted_fns(&h.body.body, ctx);
						for s in &h.body.body {
							if matches!(s, Statement::FunctionDeclaration(_)) {
								continue;
							}
							self.emit_stmt(s, ctx)?;
							ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
							ctx.block_depth += 1;
							self.emit_exc_unwind(ctx);
							ctx.block_depth -= 1;
							ctx.cb.end();
						}
						ctx.coro_renames.truncate(rn_prev);
					}
					ctx.cur_lex_scope = prev_lex;
					ctx.l_env = prev_env;
					if let Some(m) = l_catch_mark {
						ctx.cb.local_get(m).call(self.fn_stack_reset);
					}
					ctx.block_depth -= 1;
					ctx.cb.end();
				}

				if let Some(f) = &tr.finalizer {
					// Close the finally dispatch block (reached on normal exit, exc, return, break, continue).
					ctx.block_depth -= 1;
					ctx.cb.end();
					if let Some(l_depth) = l_saved_exc_depth {
						ctx.cb
							.i32_const(HDR_EXC_DEPTH)
							.local_get(l_depth)
							.i32_store(0);
					}
					let l_was_exc = ctx.cb.add_local(T_I32);
					let l_saved_val = ctx.cb.add_local(T_I64);
					let l_saved_loc = ctx.cb.add_local(T_I32);
					ctx.cb
						.i32_const(HDR_EXC_ACTIVE)
						.i32_load(0)
						.local_set(l_was_exc);
					ctx.cb
						.i32_const(HDR_EXC_VAL)
						.i64_load(0)
						.local_set(l_saved_val);
					ctx.cb
						.i32_const(HDR_EXC_LOC)
						.i32_load(0)
						.local_set(l_saved_loc);
					ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
					let fin_blk_lex = self
						.loop_span_to_lex
						.get(&(f.span.start, f.span.end))
						.copied();
					let prev_fin_lex = ctx.cur_lex_scope;
					let prev_fin_env = ctx.l_env;
					let l_fin_mark = if fin_blk_lex.is_some() && ctx.l_arena_mark.is_some() {
						let m = ctx.cb.add_local(T_I32);
						ctx.cb.call(self.fn_stack_mark).local_set(m);
						Some(m)
					} else {
						None
					};
					if let Some(s_id) = fin_blk_lex {
						let slot_count = self.lex_scopes[s_id].slots.len() as i32;
						let l_fin_env = ctx.cb.add_local(T_I32);
						let env_fn = if l_fin_mark.is_some() {
							self.fn_new_env_arena
						} else {
							self.fn_new_env
						};
						ctx.cb
							.local_get(prev_fin_env)
							.i32_const(slot_count)
							.call(env_fn)
							.local_set(l_fin_env);
						ctx.cur_lex_scope = Some(s_id);
						ctx.l_env = l_fin_env;
					}
					let rn_prev = self.push_emit_renames(ctx, f.span);
					self.emit_block_hoisted_fns(&f.body, ctx);
					for s in &f.body {
						if matches!(s, Statement::FunctionDeclaration(_)) {
							continue;
						}
						self.emit_stmt(s, ctx)?;
						if let Some(outer) = ctx.try_stack.last() {
							let od = outer.unwind_depth;
							ctx.cb
								.i32_const(HDR_EXC_ACTIVE)
								.i32_load(0)
								.br_if(ctx.block_depth - od - 1);
						}
					}
					ctx.coro_renames.truncate(rn_prev);
					ctx.cur_lex_scope = prev_fin_lex;
					ctx.l_env = prev_fin_env;
					if let Some(m) = l_fin_mark {
						ctx.cb.local_get(m).call(self.fn_stack_reset);
					}
					ctx.cb
						.i32_const(HDR_EXC_ACTIVE)
						.i32_load(0)
						.op(OP_I32_EQZ)
						.local_get(l_was_exc)
						.op(OP_I32_AND)
						.if_(T_VOID);
					ctx.block_depth += 1;
					ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
					ctx.cb
						.i32_const(HDR_EXC_VAL)
						.local_get(l_saved_val)
						.i64_store(0);
					ctx.cb
						.i32_const(HDR_EXC_LOC)
						.local_get(l_saved_loc)
						.i32_store(0);
					self.emit_exc_unwind(ctx);
					ctx.block_depth -= 1;
					ctx.cb.end();
					ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
					ctx.block_depth += 1;
					self.emit_exc_unwind(ctx);
					ctx.block_depth -= 1;
					ctx.cb.end();

					// Replay any deferred return / break / continue saved before finally ran.
					if let (Some(l_act), Some(l_ret)) = (l_pending_action, l_pending_ret) {
						ctx.cb.local_get(l_act).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
						ctx.block_depth += 1;
						self.emit_return_from_local(l_ret, ctx);
						ctx.block_depth -= 1;
						ctx.cb.end();

						ctx.cb.local_get(l_act).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
						ctx.block_depth += 1;
						self.emit_loop_jump(false, None, ctx);
						ctx.block_depth -= 1;
						ctx.cb.end();

						ctx.cb.local_get(l_act).i32_const(3).op(OP_I32_EQ).if_(T_VOID);
						ctx.block_depth += 1;
						self.emit_loop_jump(true, None, ctx);
						ctx.block_depth -= 1;
						ctx.cb.end();
					}
				} else if tr.handler.is_none() {
					ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
					ctx.block_depth += 1;
					self.emit_exc_unwind(ctx);
					ctx.block_depth -= 1;
					ctx.cb.end();
				}
				Ok(())
			}
			Statement::SwitchStatement(sw) => {
				let l_disc = ctx.cb.add_local(T_I64);
				let l_matched = ctx.cb.add_local(T_I32);
				self.emit_expr(&sw.discriminant, ctx)?;
				ctx.cb.local_set(l_disc);
				ctx.cb.i32_const(0).local_set(l_matched);
				let sw_rn_prev = self.push_emit_renames(ctx, sw.span);

				let non_final_default = sw
					.cases
					.iter()
					.position(|c| c.test.is_none())
					.filter(|&idx| idx + 1 < sw.cases.len());

				let break_depth = ctx.block_depth;
				ctx.cb.block(T_VOID);
				ctx.block_depth += 1;
				ctx.loops.push(LoopContext {
					break_depth,
					continue_depth: None,
					labels: std::mem::take(&mut ctx.pending_labels),
				});
				if let Some(def_idx) = non_final_default {
					// ES §14.12.4: when `default:` precedes one or more `case` clauses
					// (e.g. React 19 `commitMutationEffectsOnFiber` with `case 12: default: ... case 13:`),
					// all `case` tests must be evaluated in source order before falling back to `default:`.
					let l_target = ctx.cb.add_local(T_I32);
					ctx.cb.i32_const(-1).local_set(l_target);
					for (idx, case) in sw.cases.iter().enumerate() {
						if let Some(test) = &case.test {
							ctx.cb
								.local_get(l_target)
								.i32_const(0)
								.op(OP_I32_LT_S)
								.if_(T_VOID);
							ctx.block_depth += 1;
							ctx.cb.local_get(l_disc);
							self.emit_expr(test, ctx)?;
							ctx.cb.call(self.fn_strict_eq).if_(T_VOID);
							ctx.cb.i32_const(idx as i32).local_set(l_target);
							ctx.cb.end();
							ctx.block_depth -= 1;
							ctx.cb.end();
						}
					}
					ctx.cb
						.local_get(l_target)
						.i32_const(0)
						.op(OP_I32_LT_S)
						.if_(T_VOID);
					ctx.cb.i32_const(def_idx as i32).local_set(l_target);
					ctx.cb.end();
					for (idx, case) in sw.cases.iter().enumerate() {
						ctx.cb
							.local_get(l_target)
							.i32_const(idx as i32)
							.op(OP_I32_EQ)
							.if_(T_VOID);
						ctx.cb.i32_const(1).local_set(l_matched);
						ctx.cb.end();
						ctx.cb.local_get(l_matched).if_(T_VOID);
						ctx.block_depth += 1;
						for s in &case.consequent {
							self.emit_stmt(s, ctx)?;
						}
						ctx.block_depth -= 1;
						ctx.cb.end();
					}
				} else {
					for case in &sw.cases {
						if let Some(test) = &case.test {
							ctx.cb.local_get(l_matched).op(OP_I32_EQZ).if_(T_VOID);
							ctx.block_depth += 1;
							ctx.cb.local_get(l_disc);
							self.emit_expr(test, ctx)?;
							ctx.cb.call(self.fn_strict_eq).if_(T_VOID);
							ctx.cb.i32_const(1).local_set(l_matched);
							ctx.cb.end();
							ctx.block_depth -= 1;
							ctx.cb.end();
						} else {
							ctx.cb.i32_const(1).local_set(l_matched);
						}
						ctx.cb.local_get(l_matched).if_(T_VOID);
						ctx.block_depth += 1;
						for s in &case.consequent {
							self.emit_stmt(s, ctx)?;
						}
						ctx.block_depth -= 1;
						ctx.cb.end();
					}
				}
				ctx.loops.pop();
				ctx.block_depth -= 1;
				ctx.cb.end();
				ctx.coro_renames.truncate(sw_rn_prev);
				Ok(())
			}
			Statement::LabeledStatement(ls) => {
				let lbl = ls.label.name.as_str().to_owned();
				if matches!(
					&ls.body,
					Statement::ForStatement(_)
						| Statement::ForInStatement(_)
						| Statement::ForOfStatement(_)
						| Statement::WhileStatement(_)
						| Statement::DoWhileStatement(_)
						| Statement::SwitchStatement(_)
				) {
					let prev_len = ctx.pending_labels.len();
					ctx.pending_labels.push(lbl);
					let r = self.emit_stmt(&ls.body, ctx);
					ctx.pending_labels.truncate(prev_len);
					r
				} else {
					let break_depth = ctx.block_depth;
					ctx.cb.block(T_VOID);
					ctx.block_depth += 1;
					let mut labels = std::mem::take(&mut ctx.pending_labels);
					labels.push(lbl);
					ctx.loops.push(LoopContext {
						break_depth,
						continue_depth: None,
						labels,
					});
					let r = self.emit_stmt(&ls.body, ctx);
					ctx.loops.pop();
					ctx.block_depth -= 1;
					ctx.cb.end();
					r
				}
			}
			Statement::DebuggerStatement(_)
			| Statement::ImportDeclaration(_)
			| Statement::ExportNamedDeclaration(_)
			| Statement::ExportAllDeclaration(_) => Ok(()),
			Statement::WithStatement(w) => {
				let l_wobj = ctx.cb.add_local(T_I64);
				self.emit_expr(&w.object, ctx)?;
				ctx.cb.local_set(l_wobj);
				let mut wname = String::with_capacity(16);
				wname.push_str("\x01with_");
				push_u32(&mut wname, w.span.start);
				if let Some((depth, slot)) =
					self.resolve_var_in_ctx(ctx.plan_idx, ctx.cur_lex_scope, &wname)
				{
					Self::emit_env_ptr(depth, ctx);
					ctx.cb.local_get(l_wobj).i64_store(16 + slot * 8);
				}
				ctx.with_slots.push((ctx.plan_idx, wname));
				let res = self.emit_stmt(&w.body, ctx);
				ctx.with_slots.pop();
				res
			}
			Statement::ExportDefaultDeclaration(ex) => {
				match &ex.declaration {
					ExportDefaultDeclarationKind::FunctionDeclaration(_) => {}
					ExportDefaultDeclarationKind::ClassDeclaration(cls) => {
						self.emit_class(cls, true, ctx)?;
						if let Some(id) = &cls.id {
							ctx.cb.local_set(ctx.l_tmp_i64_a);
							self.emit_store_var(id.name.as_str(), ctx.l_tmp_i64_a, ctx);
						} else {
							ctx.cb.op(OP_DROP);
						}
					}
					other => {
						if let Some(e) = other.as_expression() {
							self.emit_expr_repr(e, ctx)?;
							ctx.cb.op(OP_DROP);
						}
					}
				}
				Ok(())
			}
			_ => {
				let mut msg = String::with_capacity(56);
				msg.push_str("JsToWasm: unsupported statement node at offset ");
				push_u32(&mut msg, stmt.span().start);
				Err(msg)
			}
		}
	}

	fn is_global_container(&self, expr: &Expression<'_>, ctx: &EmitCtx) -> bool {
		if !ctx.with_slots.is_empty() {
			return false;
		}
		match expr {
			Expression::ParenthesizedExpression(p) => self.is_global_container(&p.expression, ctx),
			Expression::Identifier(id) => {
				let name = id.name.as_str();
				if matches!(name, "window" | "globalThis" | "self")
					&& self.resolve_var_ctx(ctx, name).is_none()
				{
					return true;
				}
				if let Some(owner) = self.resolve_var_owner(ctx.plan_idx, name) {
					return self.global_aliases.contains(&(owner, name.to_owned()));
				}
				false
			}
			_ => false,
		}
	}

	fn is_known_numeric_expr(&self, expr: &Expression<'_>, ctx: &EmitCtx) -> bool {
		if !ctx.inline_params.is_empty() {
			return self.is_known_numeric_expr_inlined(expr, ctx);
		}
		Self::is_known_numeric_expr_with(
			expr,
			&self.plans[ctx.plan_idx].promoted_slots,
			None,
			&self.inlineable_fns,
			ctx.plan_idx,
		)
	}

	fn is_known_numeric_expr_inlined(&self, expr: &Expression<'_>, ctx: &EmitCtx) -> bool {
		match expr {
			Expression::ParenthesizedExpression(p) => {
				self.is_known_numeric_expr_inlined(&p.expression, ctx)
			}
			Expression::NumericLiteral(_) | Expression::UpdateExpression(_) => true,
			Expression::Identifier(id) => {
				if let Some(&(repr, _)) = ctx.inline_params.get(id.name.as_str()) {
					matches!(repr, ExprRepr::UnboxedI32 | ExprRepr::UnboxedF64)
				} else {
					false
				}
			}
			Expression::UnaryExpression(u) => matches!(
				u.operator,
				UnaryOperator::UnaryNegation
					| UnaryOperator::UnaryPlus
					| UnaryOperator::BitwiseNot
			),
			Expression::BinaryExpression(b) => match b.operator {
				BinaryOperator::Subtraction
				| BinaryOperator::Multiplication
				| BinaryOperator::Division
				| BinaryOperator::Remainder
				| BinaryOperator::BitwiseAnd
				| BinaryOperator::BitwiseOR
				| BinaryOperator::BitwiseXOR
				| BinaryOperator::ShiftLeft
				| BinaryOperator::ShiftRight
				| BinaryOperator::ShiftRightZeroFill => true,
				BinaryOperator::Addition => {
					self.is_known_numeric_expr_inlined(&b.left, ctx)
						&& self.is_known_numeric_expr_inlined(&b.right, ctx)
				}
				_ => false,
			},
			_ => false,
		}
	}

	fn is_known_i32_expr(&self, expr: &Expression<'_>, ctx: &EmitCtx) -> bool {
		if !ctx.inline_params.is_empty()
			&& let Expression::Identifier(id) = expr
		{
			return matches!(
				ctx.inline_params.get(id.name.as_str()),
				Some((ExprRepr::UnboxedI32, _))
			);
		}
		Self::is_known_i32_expr_with(expr, &self.plans[ctx.plan_idx].promoted_slots)
	}

	fn coerce_repr(&self, from: ExprRepr, to: ExprRepr, ctx: &mut EmitCtx) {
		if from == to {
			return;
		}
		match (from, to) {
			(ExprRepr::UnboxedF64, ExprRepr::BoxedI64) => {
				ctx.cb.op(OP_I64_REINTERPRET_F64);
			}
			(ExprRepr::UnboxedI32, ExprRepr::BoxedI64) => {
				ctx.cb.op(OP_F64_CONVERT_I32_S).op(OP_I64_REINTERPRET_F64);
			}
			(ExprRepr::BoolI32, ExprRepr::BoxedI64) => {
				ctx.cb.box_tag_from_payload(TAG_HI_BOOL);
			}
			(ExprRepr::BoxedI64, ExprRepr::UnboxedF64) => {
				ctx.cb.call(self.fn_to_f64);
			}
			(ExprRepr::UnboxedI32, ExprRepr::UnboxedF64) => {
				ctx.cb.op(OP_F64_CONVERT_I32_S);
			}
			(ExprRepr::BoolI32, ExprRepr::UnboxedF64) => {
				ctx.cb.op(OP_F64_CONVERT_I32_U);
			}
			(ExprRepr::BoxedI64, ExprRepr::UnboxedI32) => {
				ctx.cb.call(self.fn_to_f64).call(self.fn_f64_to_i32);
			}
			(ExprRepr::UnboxedF64, ExprRepr::UnboxedI32) => {
				ctx.cb.call(self.fn_f64_to_i32);
			}
			(ExprRepr::BoolI32, ExprRepr::UnboxedI32) => {}
			(ExprRepr::BoxedI64, ExprRepr::BoolI32) => {
				ctx.cb.call(self.fn_is_truthy);
			}
			(ExprRepr::UnboxedF64, ExprRepr::BoolI32) => {
				// truthy iff x != 0.0 && x == x (not NaN)
				ctx.cb
					.local_tee(ctx.l_tmp_f64)
					.f64_const(0.0)
					.op(OP_F64_NE)
					.local_get(ctx.l_tmp_f64)
					.local_get(ctx.l_tmp_f64)
					.op(OP_F64_EQ)
					.op(OP_I32_AND);
			}
			(ExprRepr::UnboxedI32, ExprRepr::BoolI32) => {
				ctx.cb.i32_const(0).op(OP_I32_NE);
			}
			_ => {}
		}
	}

	fn emit_expr(&mut self, expr: &'a Expression<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		let r = self.emit_expr_repr(expr, ctx)?;
		self.coerce_repr(r, ExprRepr::BoxedI64, ctx);
		Ok(())
	}

	fn emit_expr_f64(&mut self, expr: &'a Expression<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		let r = self.emit_expr_repr(expr, ctx)?;
		self.coerce_repr(r, ExprRepr::UnboxedF64, ctx);
		Ok(())
	}

	fn emit_expr_i32(&mut self, expr: &'a Expression<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		match expr {
			Expression::ParenthesizedExpression(p) => return self.emit_expr_i32(&p.expression, ctx),
			Expression::NumericLiteral(n) => {
				ctx.cb.i32_const(Self::js_to_i32_const(n.value));
				return Ok(());
			}
			Expression::BinaryExpression(b) => match b.operator {
				BinaryOperator::Addition | BinaryOperator::Subtraction
					if self.is_known_i32_expr(&b.left, ctx)
						&& self.is_known_i32_expr(&b.right, ctx) =>
				{
					// Sum/diff of two signed i32 values fits exactly in f64 (<= 2^32),
					// so JS ToInt32(a +/- b) is bit-exact with wrapping i32 add/sub.
					self.emit_expr_i32(&b.left, ctx)?;
					self.emit_expr_i32(&b.right, ctx)?;
					ctx.cb.op(if b.operator == BinaryOperator::Addition {
						OP_I32_ADD
					} else {
						OP_I32_SUB
					});
					return Ok(());
				}
				BinaryOperator::ShiftRightZeroFill => {
					// Stay in i32 when feeding another bitwise/i32 consumer.
					self.emit_expr_i32(&b.left, ctx)?;
					self.emit_expr_i32(&b.right, ctx)?;
					ctx.cb.op(OP_I32_SHR_U);
					return Ok(());
				}
				BinaryOperator::BitwiseOR => {
					if Self::is_exact_i32_literal(&b.right) == Some(0) {
						return self.emit_expr_i32(&b.left, ctx);
					}
					if Self::is_exact_i32_literal(&b.left) == Some(0) {
						return self.emit_expr_i32(&b.right, ctx);
					}
				}
				_ => {}
			},
			_ => {}
		}
		if let Some(n) = Self::is_exact_i32_literal(expr) {
			ctx.cb.i32_const(n);
			return Ok(());
		}
		let r = self.emit_expr_repr(expr, ctx)?;
		self.coerce_repr(r, ExprRepr::UnboxedI32, ctx);
		Ok(())
	}

	fn is_known_string_expr(&self, expr: &Expression<'_>, plan_idx: usize) -> bool {
		match expr {
			Expression::ParenthesizedExpression(p) => {
				self.is_known_string_expr(&p.expression, plan_idx)
			}
			Expression::StringLiteral(_) | Expression::TemplateLiteral(_) => true,
			Expression::Identifier(id) => {
				self.plans[plan_idx].promoted_slots.get(id.name.as_str())
					== Some(&PromotedSlotKind::StringBuilder)
			}
			Expression::BinaryExpression(b) if b.operator == BinaryOperator::Addition => {
				self.is_known_string_expr(&b.left, plan_idx)
					|| self.is_known_string_expr(&b.right, plan_idx)
			}
			_ => false,
		}
	}

	fn flatten_add_chain<'b>(expr: &'b Expression<'b>, out: &mut Vec<&'b Expression<'b>>) {
		match expr {
			Expression::ParenthesizedExpression(p) => Self::flatten_add_chain(&p.expression, out),
			Expression::BinaryExpression(b) if b.operator == BinaryOperator::Addition => {
				Self::flatten_add_chain(&b.left, out);
				out.push(&b.right);
			}
			other => out.push(other),
		}
	}

	fn emit_expr_to_str_ptr(
		&mut self,
		expr: &'a Expression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match expr {
			Expression::ParenthesizedExpression(p) => {
				return self.emit_expr_to_str_ptr(&p.expression, ctx);
			}
			Expression::StringLiteral(s) => {
				let ptr = self.intern_bytes(s.value.as_bytes());
				ctx.cb.i32_const(ptr as i32);
				return Ok(());
			}
			Expression::Identifier(id) => {
				if let Some((PromotedSlotKind::StringBuilder, local_idx)) =
					self.get_promoted_local(ctx, id.name.as_str())
				{
					ctx.cb.local_get(local_idx);
					return Ok(());
				}
			}
			_ => {}
		}
		let r = self.emit_expr_repr(expr, ctx)?;
		match r {
			ExprRepr::UnboxedF64 => {
				ctx.cb.call(self.fn_f64_to_str);
			}
			ExprRepr::UnboxedI32 => {
				ctx.cb.op(OP_F64_CONVERT_I32_S).call(self.fn_f64_to_str);
			}
			ExprRepr::BoolI32 => {
				ctx.cb
					.local_set(ctx.l_tmp_i32)
					.i32_const(self.str_true as i32)
					.i32_const(self.str_false as i32)
					.local_get(ctx.l_tmp_i32)
					.op(OP_SELECT);
			}
			ExprRepr::BoxedI64 => {
				ctx.cb.call(self.fn_to_str);
			}
		}
		Ok(())
	}

	fn emit_expr_to_prop_key_ptr(
		&mut self,
		expr: &'a Expression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match expr {
			Expression::ParenthesizedExpression(p) => {
				return self.emit_expr_to_prop_key_ptr(&p.expression, ctx);
			}
			Expression::StringLiteral(s) => {
				let ptr = self.intern_bytes(s.value.as_bytes());
				ctx.cb.i32_const(ptr as i32);
				return Ok(());
			}
			Expression::Identifier(id) => {
				if let Some((PromotedSlotKind::StringBuilder, local_idx)) =
					self.get_promoted_local(ctx, id.name.as_str())
				{
					ctx.cb.local_get(local_idx);
					return Ok(());
				}
			}
			_ => {}
		}
		let r = self.emit_expr_repr(expr, ctx)?;
		match r {
			ExprRepr::UnboxedF64 => {
				ctx.cb.call(self.fn_f64_to_str);
			}
			ExprRepr::UnboxedI32 => {
				ctx.cb.op(OP_F64_CONVERT_I32_S).call(self.fn_f64_to_str);
			}
			ExprRepr::BoolI32 => {
				ctx.cb
					.local_set(ctx.l_tmp_i32)
					.i32_const(self.str_true as i32)
					.i32_const(self.str_false as i32)
					.local_get(ctx.l_tmp_i32)
					.op(OP_SELECT);
			}
			ExprRepr::BoxedI64 => {
				ctx.cb.call(self.stdlib.fn_to_prop_key);
			}
		}
		Ok(())
	}

	/// Coalesce adjacent string literals and emit all parts as i32 string pointers
	/// into STR_CONCAT_SCRATCH_OFFSET[0..count], returning `count`.
	fn emit_coalesced_str_parts(
		&mut self,
		parts: &[&'a Expression<'a>],
		ctx: &mut EmitCtx,
	) -> Result<usize, String> {
		enum StrPart<'a> {
			Lit(Vec<u8>),
			Dyn(&'a Expression<'a>),
		}
		let mut coalesced: Vec<StrPart<'a>> = Vec::with_capacity(parts.len());
		for &p in parts {
			let mut cur = p;
			while let Expression::ParenthesizedExpression(par) = cur {
				cur = &par.expression;
			}
			if let Expression::StringLiteral(s) = cur {
				let txt = s.value.as_bytes();
				if let Some(StrPart::Lit(prev)) = coalesced.last_mut() {
					prev.extend_from_slice(txt);
				} else {
					coalesced.push(StrPart::Lit(txt.to_vec()));
				}
			} else {
				coalesced.push(StrPart::Dyn(cur));
			}
		}
		// Drop empty literal segments when there are other parts
		if coalesced.len() > 1 {
			coalesced.retain(|p| !matches!(p, StrPart::Lit(s) if s.is_empty()));
		}
		if coalesced.is_empty() {
			coalesced.push(StrPart::Lit(Vec::new()));
		}

		// Evaluate all parts into WASM locals FIRST (so nested concats cannot
		// clobber STR_CONCAT_SCRATCH_OFFSET during evaluation).
		let mut part_locals: Vec<u32> = Vec::with_capacity(coalesced.len());
		for part in &coalesced {
			let l = ctx.cb.add_local(T_I32);
			match part {
				StrPart::Lit(b) => {
					let ptr = self.intern_bytes(b);
					ctx.cb.i32_const(ptr as i32).local_set(l);
				}
				StrPart::Dyn(e) => {
					self.emit_expr_to_str_ptr(e, ctx)?;
					ctx.cb.local_set(l);
				}
			}
			part_locals.push(l);
		}
		for (i, &l) in part_locals.iter().enumerate() {
			ctx.cb
				.i32_const(STR_CONCAT_SCRATCH_OFFSET + (i as i32) * 4)
				.local_get(l)
				.i32_store(0);
		}
		Ok(part_locals.len())
	}

	fn emit_expr_bool(
		&mut self,
		expr: &'a Expression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		let r = self.emit_expr_repr(expr, ctx)?;
		self.coerce_repr(r, ExprRepr::BoolI32, ctx);
		Ok(())
	}

	fn emit_expr_repr(
		&mut self,
		expr: &'a Expression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<ExprRepr, String> {
		if let Some(l_frame) = ctx.l_coro_frame {
			let sp = expr.span();
			if let Some(&slot) = ctx.temp_overrides.get(&(sp.start, sp.end)) {
				ctx.cb
					.local_get(l_frame)
					.i64_load(async_gen::CORO_FRAME_HEADER_BYTES + slot * 8);
				return Ok(ExprRepr::BoxedI64);
			}
		}
		match expr {
			Expression::ParenthesizedExpression(p) => self.emit_expr_repr(&p.expression, ctx),
			Expression::NumericLiteral(n) => {
				ctx.cb.f64_const(n.value);
				Ok(ExprRepr::UnboxedF64)
			}
			Expression::StringLiteral(s) => {
				let ptr = self.intern_bytes(s.value.as_bytes());
				ctx.cb.i32_const(ptr as i32).box_tag_from_payload(TAG_HI_STR);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::BooleanLiteral(b) => {
				ctx.cb.i32_const(if b.value { 1 } else { 0 });
				Ok(ExprRepr::BoolI32)
			}
			Expression::NullLiteral(_) => {
				ctx.cb.i64_const(VAL_NULL);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::BigIntLiteral(bi) => {
				let val = Self::parse_bigint_u64(bi.value.as_str())?;
				ctx.cb.i64_const(val).call(self.fn_new_bigint);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::RegExpLiteral(re) => {
				let pat_str = re.regex.pattern.text.as_str();
				let mut fbuf = [0u8; 8];
				let mut flen = 0usize;
				let flags = re.regex.flags;
				for (flag, ch) in [
					(RegExpFlags::D, b'd'),
					(RegExpFlags::G, b'g'),
					(RegExpFlags::I, b'i'),
					(RegExpFlags::M, b'm'),
					(RegExpFlags::S, b's'),
					(RegExpFlags::U, b'u'),
					(RegExpFlags::V, b'v'),
					(RegExpFlags::Y, b'y'),
				] {
					if flags.contains(flag) {
						fbuf[flen] = ch;
						flen += 1;
					}
				}
				// SAFETY: fbuf[..flen] contains only ASCII flag letters.
				let flags_str = unsafe { std::str::from_utf8_unchecked(&fbuf[..flen]) };
				let flags_mask = parse_regexp_flags(flags_str);
				let pat_ptr = self.intern_string(pat_str);
				let flags_ptr = self.intern_string(flags_str);
				ctx.cb
					.i32_const(pat_ptr as i32)
					.i32_const(flags_ptr as i32)
					.i32_const(flags_mask)
					.call(self.stdlib.fn_new_regexp);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::ChainExpression(ch) => {
				let prev_target = ctx.opt_short_target;
				let short_depth = ctx.block_depth;
				ctx.cb.block(T_I64);
				ctx.block_depth += 1;
				ctx.opt_short_target = Some(short_depth);
				self.emit_chain_elem(&ch.expression, ctx)?;
				ctx.opt_short_target = prev_target;
				ctx.block_depth -= 1;
				ctx.cb.end();
				Ok(ExprRepr::BoxedI64)
			}
			Expression::AwaitExpression(aw) => {
				let loc_idx = self.record_location(ctx.plan_idx, aw.span);
				let await_name = self.intern_string("__rw_coro_await_promise");
				let l_val = ctx.cb.add_local(T_I64);
				let l_ptr = ctx.cb.add_local(T_I32);
				let l_tag = ctx.cb.add_local(T_I32);
				self.emit_expr(&aw.argument, ctx)?;
				ctx.cb.local_set(l_val);
				// Normalize Proxy-wrapped Promises and arbitrary thenables (objects/functions
				// that are not already a native HEAP_TAG_PROMISE) via Promise.resolve so
				// `await proxyPromise` and `await thenable` suspend and unwrap properly.
				ctx.cb.local_get(l_val).extract_tag_hi().local_set(l_tag);
				ctx.cb
					.local_get(l_tag)
					.i32_const(TAG_HI_OBJ)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_val)
					.op(OP_I32_WRAP_I64)
					.i32_load(0)
					.i32_const(HEAP_TAG_PROMISE)
					.op(OP_I32_NE)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_val)
					.call(self.stdlib.fn_promise_resolve)
					.local_set(l_val);
				ctx.cb.end();
				ctx.cb.else_();
				ctx.cb
					.local_get(l_tag)
					.i32_const(TAG_HI_CLOSURE)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_val)
					.call(self.stdlib.fn_promise_resolve)
					.local_set(l_val);
				ctx.cb.end();
				ctx.cb.end();
				ctx.cb
					.local_get(l_val)
					.extract_tag_hi()
					.i32_const(TAG_HI_OBJ)
					.op(OP_I32_EQ)
					.if_(T_I32);
				ctx.cb
					.local_get(l_val)
					.op(OP_I32_WRAP_I64)
					.local_tee(l_ptr)
					.i32_load(0)
					.i32_const(HEAP_TAG_PROMISE)
					.op(OP_I32_EQ);
				ctx.cb.else_().i32_const(0).end();
				ctx.cb.if_(T_I64);
				ctx.block_depth += 1;
				ctx.cb
					.local_get(l_val)
					.call(self.stdlib.fn_promise_mark_handled);
				ctx.cb.call(self.stdlib.fn_promise_drain).op(OP_DROP);
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.block_depth += 2;
				ctx.cb.local_get(l_ptr).i32_load(4).br_if(1);
				ctx.cb
					.i32_const((await_name + 8) as i32)
					.i32_const("__rw_coro_await_promise".len() as i32)
					.local_get(l_val)
					.i64_const(VAL_UNDEF)
					.call(IMP_GLOBAL_CALL)
					.i64_const(VAL_TRUE)
					.op(OP_I64_EQ)
					.op(OP_I32_EQZ)
					.br_if(1);
				ctx.cb.call(self.stdlib.fn_promise_drain).op(OP_DROP);
				ctx.cb.br(0);
				ctx.block_depth -= 2;
				ctx.cb.end().end();
				ctx.cb
					.local_get(l_ptr)
					.i32_load(4)
					.i32_const(2)
					.op(OP_I32_EQ)
					.if_(T_I64);
				ctx.block_depth += 1;
				ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
				ctx.cb
					.i32_const(HDR_EXC_VAL)
					.local_get(l_ptr)
					.i64_load(16)
					.i64_store(0);
				ctx.cb
					.i32_const(HDR_EXC_LOC)
					.i32_const(loc_idx as i32)
					.i32_store(0);
				self.emit_exc_unwind(ctx);
				ctx.cb.i64_const(VAL_UNDEF);
				ctx.cb.else_();
				ctx.cb.local_get(l_ptr).i64_load(16);
				ctx.block_depth -= 1;
				ctx.cb.end();
				ctx.cb.else_();
				ctx.cb.local_get(l_val);
				ctx.block_depth -= 1;
				ctx.cb.end();
				Ok(ExprRepr::BoxedI64)
			}
			Expression::YieldExpression(y) => {
				if let Some(arg) = &y.argument {
					self.emit_expr_repr(arg, ctx)
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
					Ok(ExprRepr::BoxedI64)
				}
			}
			Expression::ImportMeta(_) => {
				return Err("SyntaxError: Cannot use 'import.meta' outside a module".to_owned());
			}
			Expression::NewTarget(_) => {
				if let Some((depth, slot)) = self.resolve_var(ctx.plan_idx, "\x01new_target") {
					ctx.cb.local_get(ctx.l_env);
					for _ in 0..depth {
						ctx.cb.i32_load(4);
					}
					ctx.cb.i64_load(16 + slot * 8);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				Ok(ExprRepr::BoxedI64)
			}
			Expression::ImportExpression(imp) => {
				self.emit_expr(&imp.source, ctx)?;
				ctx.cb.op(OP_DROP).i64_const(VAL_UNDEF);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::PrivateInExpression(pi) => {
				self.emit_expr(&pi.right, ctx)?;
				let key_name = self.resolve_private_key(pi.left.name.as_str(), ctx.cur_priv_scope);
				let key_ptr = self.intern_string(&key_name);
				ctx.cb.i32_const(key_ptr as i32).call(self.fn_obj_in);
				Ok(ExprRepr::BoolI32)
			}
			Expression::TaggedTemplateExpression(tt) => {
				let l_callee = ctx.cb.add_local(T_I64);
				let recv_local: Option<u32> = match &tt.tag {
					Expression::StaticMemberExpression(m) => {
						let l_recv = ctx.cb.add_local(T_I64);
						self.emit_expr(&m.object, ctx)?;
						ctx.cb.local_tee(l_recv);
						let key_ptr = self.intern_string(m.property.name.as_str());
						ctx.cb
							.i32_const(key_ptr as i32)
							.call(self.fn_obj_get)
							.local_set(l_callee);
						Some(l_recv)
					}
					Expression::PrivateFieldExpression(pf) => {
						let l_recv = ctx.cb.add_local(T_I64);
						self.emit_expr(&pf.object, ctx)?;
						ctx.cb.local_tee(l_recv);
						let key_name =
							self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
						let key_ptr = self.intern_string(&key_name);
						ctx.cb
							.i32_const(key_ptr as i32)
							.call(self.fn_obj_get)
							.local_set(l_callee);
						Some(l_recv)
					}
					Expression::ComputedMemberExpression(m) => {
						let l_recv = ctx.cb.add_local(T_I64);
						self.emit_expr(&m.object, ctx)?;
						ctx.cb.local_tee(l_recv);
						self.emit_expr(&m.expression, ctx)?;
						ctx.cb
							.call(self.stdlib.fn_to_prop_key)
							.call(self.fn_obj_get)
							.local_set(l_callee);
						Some(l_recv)
					}
					_ => {
						self.emit_expr(&tt.tag, ctx)?;
						ctx.cb.local_set(l_callee);
						None
					}
				};

				let qlen = tt.quasi.quasis.len();
				let l_cooked = ctx.cb.add_local(T_I64);
				let l_raw = ctx.cb.add_local(T_I64);
				let slot_ptr = self.alloc_static_i64_slot();
				ctx.cb
					.i32_const(slot_ptr as i32)
					.i64_load(0)
					.local_tee(l_cooked)
					.i64_const(0)
					.op(OP_I64_EQ)
					.if_(T_VOID);
				ctx.cb
					.i32_const(qlen.max(1) as i32)
					.call(self.fn_new_arr)
					.local_set(l_cooked);
				ctx.cb
					.i32_const(qlen.max(1) as i32)
					.call(self.fn_new_arr)
					.local_set(l_raw);
				for q in &tt.quasi.quasis {
					ctx.cb.local_get(l_cooked);
					if let Some(cooked) = q.value.cooked.as_ref() {
						let s_ptr = self.intern_bytes(cooked.as_bytes());
						ctx.cb
							.i32_const(s_ptr as i32)
							.box_tag_from_payload(TAG_HI_STR);
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);

					let r_ptr = self.intern_string(q.value.raw.as_str());
					ctx.cb
						.local_get(l_raw)
						.i32_const(r_ptr as i32)
						.box_tag_from_payload(TAG_HI_STR)
						.call(self.fn_arr_push)
						.op(OP_DROP);
				}
				let str_raw = self.intern_string("raw");
				ctx.cb
					.local_get(l_cooked)
					.i32_const(str_raw as i32)
					.local_get(l_raw)
					.call(self.fn_obj_set)
					.op(OP_DROP);
				ctx.cb
					.i32_const(slot_ptr as i32)
					.local_get(l_cooked)
					.i64_store(0);
				ctx.cb.end();

				let total_argc = 1 + tt.quasi.expressions.len();
				let argc = total_argc.min(MAX_CLOSURE_ARGS);
				let mut arg_locals = Vec::with_capacity(argc);
				arg_locals.push(l_cooked);
				for expr in tt.quasi.expressions.iter().take(argc - 1) {
					let l_arg = ctx.cb.add_local(T_I64);
					self.emit_expr(expr, ctx)?;
					ctx.cb.local_set(l_arg);
					arg_locals.push(l_arg);
				}
				let l_saved_ovf: Option<u32> = if total_argc > MAX_CLOSURE_ARGS {
					let l_ovf = ctx.cb.add_local(T_I64);
					let l_prev = ctx.cb.add_local(T_I32);
					ctx.cb
						.i32_const((total_argc - MAX_CLOSURE_ARGS) as i32)
						.call(self.fn_new_arr)
						.local_set(l_ovf);
					for expr in tt.quasi.expressions.iter().skip(MAX_CLOSURE_ARGS - 1) {
						ctx.cb.local_get(l_ovf);
						self.emit_expr(expr, ctx)?;
						ctx.cb.call(self.fn_arr_push).op(OP_DROP);
					}
					ctx.cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_prev);
					ctx.cb
						.i32_const(HDR_OVERFLOW_ARGS)
						.local_get(l_ovf)
						.op(OP_I32_WRAP_I64)
						.i32_store(0);
					Some(l_prev)
				} else {
					None
				};

				if let Some(l_recv) = recv_local {
					ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
				} else {
					ctx.cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
				}
				ctx.cb.local_get(l_callee).i32_const(total_argc as i32);
				for i in 0..MAX_CLOSURE_ARGS {
					if i < argc {
						ctx.cb.local_get(arg_locals[i]);
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
				}
				ctx.cb.call(self.fn_call_closure);
				if let Some(l_prev) = l_saved_ovf {
					let l_res = ctx.cb.add_local(T_I64);
					ctx.cb.local_set(l_res);
					ctx.cb.i32_const(HDR_OVERFLOW_ARGS).local_get(l_prev).i32_store(0);
					ctx.cb.local_get(l_res);
				}
				self.emit_check_exc_i64(ctx);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::ThisExpression(_) => {
				ctx.cb.local_get(ctx.l_this);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::Super(_) => {
				if let Some((depth, slot, _)) = self.resolve_super_slot(ctx.plan_idx) {
					Self::emit_env_ptr(depth, ctx);
					ctx.cb.i64_load(16 + slot * 8);
				} else {
					ctx.cb
						.local_get(ctx.l_this)
						.i32_const(self.str_super as i32)
						.call(self.fn_obj_get);
				}
				Ok(ExprRepr::BoxedI64)
			}
			Expression::ClassExpression(cls) => {
				self.emit_class(cls, false, ctx)?;
				Ok(ExprRepr::BoxedI64)
			}
			Expression::NewExpression(new_e) => self.emit_new_expr(new_e, ctx),
			Expression::TemplateLiteral(tpl) => {
				// Fuse template literal into a single N-ary __str_concat_n call
				enum TplPart<'a> {
					Lit(Vec<u8>),
					Dyn(&'a Expression<'a>),
				}
				let mut parts: Vec<TplPart<'a>> = Vec::with_capacity(tpl.quasis.len() + tpl.expressions.len());
				for (i, q) in tpl.quasis.iter().enumerate() {
					let cooked = q
						.value
						.cooked
						.as_ref()
						.map(|a| a.as_bytes())
						.unwrap_or_else(|| q.value.raw.as_bytes());
					if !cooked.is_empty() {
						if let Some(TplPart::Lit(prev)) = parts.last_mut() {
							prev.extend_from_slice(cooked);
						} else {
							parts.push(TplPart::Lit(cooked.to_vec()));
						}
					}
					if let Some(e) = tpl.expressions.get(i) {
						parts.push(TplPart::Dyn(e));
					}
				}
				if parts.is_empty() {
					ctx.cb
						.i32_const(self.str_empty as i32)
						.box_tag_from_payload(TAG_HI_STR);
					return Ok(ExprRepr::BoxedI64);
				}
				if parts.len() == 1 {
					match &parts[0] {
						TplPart::Lit(b) => {
							let ptr = self.intern_bytes(b);
							ctx.cb.i32_const(ptr as i32).box_tag_from_payload(TAG_HI_STR);
						}
						TplPart::Dyn(e) => {
							self.emit_expr_to_str_ptr(e, ctx)?;
							ctx.cb.box_tag_from_payload(TAG_HI_STR);
						}
					}
					return Ok(ExprRepr::BoxedI64);
				}
				if parts.len() <= STR_CONCAT_MAX_PARTS {
					let mut locals = Vec::with_capacity(parts.len());
					for part in &parts {
						let l = ctx.cb.add_local(T_I32);
						match part {
							TplPart::Lit(b) => {
								let ptr = self.intern_bytes(b);
								ctx.cb.i32_const(ptr as i32).local_set(l);
							}
							TplPart::Dyn(e) => {
								self.emit_expr_to_str_ptr(e, ctx)?;
								ctx.cb.local_set(l);
							}
						}
						locals.push(l);
					}
					for (i, &l) in locals.iter().enumerate() {
						ctx.cb
							.i32_const(STR_CONCAT_SCRATCH_OFFSET + (i as i32) * 4)
							.local_get(l)
							.i32_store(0);
					}
					ctx.cb
						.i32_const(locals.len() as i32)
						.call(self.fn_str_concat_n)
						.box_tag_from_payload(TAG_HI_STR);
					return Ok(ExprRepr::BoxedI64);
				}
				// Fallback for very long template literals (>64 parts)
				let first_ptr = self.str_empty;
				ctx.cb
					.i32_const(first_ptr as i32)
					.box_tag_from_payload(TAG_HI_STR);
				for part in &parts {
					match part {
						TplPart::Lit(b) => {
							let ptr = self.intern_bytes(b);
							ctx.cb
								.i32_const(ptr as i32)
								.box_tag_from_payload(TAG_HI_STR)
								.call(self.fn_add);
						}
						TplPart::Dyn(e) => {
							self.emit_expr(e, ctx)?;
							ctx.cb.call(self.fn_add);
						}
					}
				}
				Ok(ExprRepr::BoxedI64)
			}
			Expression::Identifier(id) => {
				Ok(self.emit_load_var_repr(id.name.as_str(), ctx))
			}
			Expression::FunctionExpression(func) => {
				if let Some(&child_idx) = self.fn_span_to_plan.get(&(func.span.start, func.span.end))
				{
					let table_idx = self.plans[child_idx].table_idx;
					let fn_js_len = self.plans[child_idx].js_length;
					let fn_is_async =
						self.plans[child_idx].is_async && !self.plans[child_idx].is_generator;
					if let Some(&s_id) = self.loop_span_to_lex.get(&(func.span.start, func.span.end))
					{
						let slot_count = self.lex_scopes[s_id].slots.len() as i32;
						let l_fn_env = ctx.cb.add_local(T_I32);
						let l_fn = ctx.cb.add_local(T_I64);
						ctx.cb
							.local_get(ctx.l_env)
							.i32_const(slot_count)
							.call(self.fn_new_env)
							.local_set(l_fn_env);
						ctx.cb
							.i32_const(table_idx as i32)
							.local_get(l_fn_env)
							.call(self.fn_new_closure)
							.local_tee(l_fn);
						if fn_js_len > 0 {
							ctx.cb
								.local_get(l_fn)
								.op(OP_I32_WRAP_I64)
								.i32_const(fn_js_len as i32)
								.i32_store(16);
						}
						if fn_is_async {
							ctx.cb
								.local_get(l_fn)
								.i32_const(self.str_proto as i32)
								.i32_const(PROTO_SLOT_ASYNC_FUNCTION)
								.call(self.fn_ensure_builtin_proto)
								.call(self.fn_obj_set)
								.op(OP_DROP);
						}
						ctx.cb.local_get(l_fn_env).local_get(l_fn).i64_store(16);
					} else {
						ctx.cb
							.i32_const(table_idx as i32)
							.local_get(ctx.l_env)
							.call(self.fn_new_closure);
						if fn_js_len > 0 || fn_is_async {
							let l_fn = ctx.cb.add_local(T_I64);
							ctx.cb.local_tee(l_fn);
							if fn_js_len > 0 {
								ctx.cb
									.op(OP_I32_WRAP_I64)
									.i32_const(fn_js_len as i32)
									.i32_store(16);
							} else {
								ctx.cb.op(OP_DROP);
							}
							if fn_is_async {
								ctx.cb
									.local_get(l_fn)
									.i32_const(self.str_proto as i32)
									.i32_const(PROTO_SLOT_ASYNC_FUNCTION)
									.call(self.fn_ensure_builtin_proto)
									.call(self.fn_obj_set)
									.op(OP_DROP);
							}
							ctx.cb.local_get(l_fn);
						}
					}
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				Ok(ExprRepr::BoxedI64)
			}
			Expression::ArrowFunctionExpression(arrow) => {
				if let Some(&child_idx) =
					self.fn_span_to_plan
						.get(&(arrow.span.start, arrow.span.end))
				{
					let table_idx = self.plans[child_idx].table_idx;
					let fn_js_len = self.plans[child_idx].js_length;
					let fn_is_async =
						self.plans[child_idx].is_async && !self.plans[child_idx].is_generator;
					ctx.cb
						.i32_const(table_idx as i32)
						.local_get(ctx.l_env)
						.call(self.fn_new_closure);
					if fn_js_len > 0 || fn_is_async {
						let l_fn = ctx.cb.add_local(T_I64);
						ctx.cb.local_tee(l_fn);
						if fn_js_len > 0 {
							ctx.cb
								.op(OP_I32_WRAP_I64)
								.i32_const(fn_js_len as i32)
								.i32_store(16);
						} else {
							ctx.cb.op(OP_DROP);
						}
						if fn_is_async {
							ctx.cb
								.local_get(l_fn)
								.i32_const(self.str_proto as i32)
								.i32_const(PROTO_SLOT_ASYNC_FUNCTION)
								.call(self.fn_ensure_builtin_proto)
								.call(self.fn_obj_set)
								.op(OP_DROP);
						}
						ctx.cb.local_get(l_fn);
					}
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				Ok(ExprRepr::BoxedI64)
			}
			Expression::ObjectExpression(obj) => {
				let cap = obj.properties.len().max(4) as i32;
				ctx.cb.i32_const(cap).call(self.fn_new_obj);
				let l_obj = ctx.cb.add_local(T_I64);
				ctx.cb.local_set(l_obj);
				for prop_kind in &obj.properties {
					match prop_kind {
						ObjectPropertyKind::SpreadProperty(sp) => {
							let l_src = ctx.cb.add_local(T_I64);
							self.emit_expr(&sp.argument, ctx)?;
							ctx.cb.local_set(l_src);
							ctx.cb
								.local_get(l_obj)
								.local_get(l_src)
								.call(self.stdlib.fn_obj_assign_one);
						}
						ObjectPropertyKind::ObjectProperty(prop) => {
							if prop.computed {
								if let Some(k_expr) = prop.key.as_expression() {
									ctx.cb.local_get(l_obj);
									self.emit_expr(k_expr, ctx)?;
									ctx.cb.call(self.stdlib.fn_to_prop_key);
									self.emit_expr(&prop.value, ctx)?;
									match prop.kind {
										PropertyKind::Get => {
											ctx.cb.i32_const(0).call(self.fn_obj_set_accessor);
										}
										PropertyKind::Set => {
											ctx.cb.i32_const(1).call(self.fn_obj_set_accessor);
										}
										PropertyKind::Init => {
											ctx.cb.call(self.fn_obj_set);
										}
									}
									ctx.cb.op(OP_DROP);
								}
							} else {
								let key_name: std::borrow::Cow<'_, str> = match &prop.key {
									PropertyKey::StaticIdentifier(id) => std::borrow::Cow::Borrowed(id.name.as_str()),
									PropertyKey::StringLiteral(s) => {
										std::borrow::Cow::Borrowed(s.value.as_str().unwrap_or_default())
									}
									PropertyKey::NumericLiteral(n) => std::borrow::Cow::Owned(n.value.to_string()),
									_ => std::borrow::Cow::Borrowed(""),
								};
								let key_ptr = self.intern_string(&key_name);
								ctx.cb.local_get(l_obj).i32_const(key_ptr as i32);
								self.emit_expr(&prop.value, ctx)?;
								match prop.kind {
									PropertyKind::Get => {
										ctx.cb.i32_const(0).call(self.fn_obj_set_accessor);
									}
									PropertyKind::Set => {
										ctx.cb.i32_const(1).call(self.fn_obj_set_accessor);
									}
									PropertyKind::Init => {
										ctx.cb.call(self.fn_obj_set);
									}
								}
								ctx.cb.op(OP_DROP);
							}
						}
					}
				}
				ctx.cb.local_get(l_obj);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::ArrayExpression(arr) => {
				let cap = arr.elements.len().max(4) as i32;
				ctx.cb.i32_const(cap).call(self.fn_new_arr);
				let l_arr = ctx.cb.add_local(T_I64);
				ctx.cb.local_set(l_arr);
				for el in &arr.elements {
					if let ArrayExpressionElement::SpreadElement(sp) = el {
						let l_src = ctx.cb.add_local(T_I64);
						let l_len = ctx.cb.add_local(T_I32);
						let l_idx = ctx.cb.add_local(T_I32);
						self.emit_expr(&sp.argument, ctx)?;
						ctx.cb.call(self.async_gen.fn_to_iter_array_ext).local_tee(l_src);
						ctx.cb
							.i32_const(self.str_length as i32)
							.call(self.fn_obj_get)
							.call(self.fn_to_f64)
							.call(self.fn_f64_to_i32)
							.local_set(l_len);
						ctx.cb.i32_const(0).local_set(l_idx);
						ctx.cb.block(T_VOID).loop_(T_VOID);
						ctx.cb.local_get(l_idx).local_get(l_len).op(OP_I32_GE_S).br_if(1);
						ctx.cb
							.local_get(l_arr)
							.local_get(l_src)
							.local_get(l_idx)
							.op(OP_F64_CONVERT_I32_S)
							.op(OP_I64_REINTERPRET_F64)
							.call(self.fn_arr_get)
							.call(self.fn_arr_push)
							.op(OP_DROP);
						ctx.cb
							.local_get(l_idx)
							.i32_const(1)
							.op(OP_I32_ADD)
							.local_set(l_idx);
						ctx.cb.br(0);
						ctx.cb.end().end();
						continue;
					}
					ctx.cb.local_get(l_arr);
					if let Some(e) = el.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_HOLE);
					}
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
				ctx.cb.local_get(l_arr);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::StaticMemberExpression(me) => {
				let prop_name = me.property.name.as_str();
				if matches!(&me.object, Expression::Identifier(id) if id.name.as_str() == "Symbol") {
					if prop_name == "hasInstance" {
						ctx.cb
							.i32_const(self.str_has_instance as i32)
							.box_tag_from_payload(TAG_HI_STR);
						return Ok(ExprRepr::BoxedI64);
					}
					if prop_name == "iterator" {
						ctx.cb
							.i32_const(self.async_gen.str_sym_iterator as i32)
							.box_tag_from_payload(TAG_HI_STR);
						return Ok(ExprRepr::BoxedI64);
					}
					if prop_name == "asyncIterator" {
						ctx.cb
							.i32_const(self.async_gen.str_sym_async_iterator as i32)
							.box_tag_from_payload(TAG_HI_STR);
						return Ok(ExprRepr::BoxedI64);
					}
				}
				if matches!(&me.object, Expression::Super(_)) {
					let key_ptr = self.intern_string(prop_name);
					let l_super = ctx.cb.add_local(T_I64);
					if let Some((depth, slot, is_static)) =
						self.resolve_super_slot_in_ctx(ctx.plan_idx, ctx.cur_lex_scope)
					{
						Self::emit_env_ptr(depth, ctx);
						ctx.cb.i64_load(16 + slot * 8);
						if !is_static {
							ctx.cb
								.i32_const(self.str_prototype as i32)
								.call(self.fn_obj_get);
						}
					} else {
						ctx.cb
							.local_get(ctx.l_this)
							.i32_const(self.str_super as i32)
							.call(self.fn_obj_get)
							.i32_const(self.str_prototype as i32)
							.call(self.fn_obj_get);
					}
					ctx.cb.local_set(l_super);
					ctx.cb
						.local_get(ctx.l_this)
						.local_get(l_super)
						.i32_const(key_ptr as i32)
						.call(self.fn_super_get);
					return Ok(ExprRepr::BoxedI64);
				}
				if self.is_global_container(&me.object, ctx) {
					self.emit_load_builtin_or_global(prop_name, ctx);
					return Ok(ExprRepr::BoxedI64);
				}
				// Fast path: s.length on a StringBuilder local (no CoW invalidation or __obj_get)
				if prop_name == "length"
					&& let Expression::Identifier(id) = &me.object
					&& let Some((PromotedSlotKind::StringBuilder, local_idx)) =
						self.get_promoted_local(ctx, id.name.as_str())
				{
					ctx.cb
						.local_get(local_idx)
						.i32_load(4)
						.op(OP_F64_CONVERT_I32_U);
					return Ok(ExprRepr::UnboxedF64);
				}
				self.emit_expr(&me.object, ctx)?;
				let key_ptr = self.intern_string(prop_name);
				ctx.cb.i32_const(key_ptr as i32).call(self.fn_obj_get);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::ComputedMemberExpression(me) => {
				self.emit_expr(&me.object, ctx)?;
				self.emit_expr(&me.expression, ctx)?;
				ctx.cb.call(self.fn_arr_get);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::PrivateFieldExpression(pf) => {
				self.emit_expr(&pf.object, ctx)?;
				let key_name = self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
				let key_ptr = self.intern_string(&key_name);
				ctx.cb.i32_const(key_ptr as i32).call(self.fn_obj_get);
				Ok(ExprRepr::BoxedI64)
			}
			Expression::AssignmentExpression(assign) => {
				let op = assign.operator;
				if matches!(
					op,
					AssignmentOperator::LogicalNullish
						| AssignmentOperator::LogicalAnd
						| AssignmentOperator::LogicalOr
				) {
					if let Some(r) = self.emit_logical_assign(assign, ctx)? {
						return Ok(r);
					}
				}
				match &assign.left {
					AssignmentTarget::AssignmentTargetIdentifier(id) => {
						let name = id.name.as_str();
						if let Some((kind, local_idx)) = self.get_promoted_local(ctx, name) {
							match kind {
								PromotedSlotKind::I32 => {
									if op == AssignmentOperator::Assign {
										self.emit_expr_i32(&assign.right, ctx)?;
									} else {
										ctx.cb.local_get(local_idx);
										match op {
											AssignmentOperator::Addition => {
												self.emit_expr_i32(&assign.right, ctx)?;
												ctx.cb.op(OP_I32_ADD);
											}
											AssignmentOperator::Subtraction => {
												self.emit_expr_i32(&assign.right, ctx)?;
												ctx.cb.op(OP_I32_SUB);
											}
											AssignmentOperator::BitwiseAnd => {
												self.emit_expr_i32(&assign.right, ctx)?;
												ctx.cb.op(OP_I32_AND);
											}
											AssignmentOperator::BitwiseOR => {
												self.emit_expr_i32(&assign.right, ctx)?;
												ctx.cb.op(OP_I32_OR);
											}
											AssignmentOperator::BitwiseXOR => {
												self.emit_expr_i32(&assign.right, ctx)?;
												ctx.cb.op(OP_I32_XOR);
											}
											AssignmentOperator::ShiftLeft => {
												self.emit_expr_i32(&assign.right, ctx)?;
												ctx.cb.op(OP_I32_SHL);
											}
											AssignmentOperator::ShiftRight => {
												self.emit_expr_i32(&assign.right, ctx)?;
												ctx.cb.op(OP_I32_SHR_S);
											}
											_ => {
												ctx.cb.op(OP_F64_CONVERT_I32_S).op(OP_I64_REINTERPRET_F64);
												self.emit_expr(&assign.right, ctx)?;
												self.emit_compound_op(op, ctx)?;
												self.coerce_repr(ExprRepr::BoxedI64, ExprRepr::UnboxedI32, ctx);
											}
										}
									}
									ctx.cb.local_tee(local_idx);
									return Ok(ExprRepr::UnboxedI32);
								}
								PromotedSlotKind::F64 => {
									if op == AssignmentOperator::Assign {
										self.emit_expr_f64(&assign.right, ctx)?;
									} else {
										ctx.cb.local_get(local_idx);
										match op {
											AssignmentOperator::Addition => {
												self.emit_expr_f64(&assign.right, ctx)?;
												ctx.cb.op(OP_F64_ADD);
											}
											AssignmentOperator::Subtraction => {
												self.emit_expr_f64(&assign.right, ctx)?;
												ctx.cb.op(OP_F64_SUB);
											}
											AssignmentOperator::Multiplication => {
												self.emit_expr_f64(&assign.right, ctx)?;
												ctx.cb.op(OP_F64_MUL);
											}
											AssignmentOperator::Division => {
												self.emit_expr_f64(&assign.right, ctx)?;
												ctx.cb.op(OP_F64_DIV);
											}
											_ => {
												ctx.cb.op(OP_I64_REINTERPRET_F64);
												self.emit_expr(&assign.right, ctx)?;
												self.emit_compound_op(op, ctx)?;
												self.coerce_repr(ExprRepr::BoxedI64, ExprRepr::UnboxedF64, ctx);
											}
										}
									}
									ctx.cb.local_tee(local_idx);
									return Ok(ExprRepr::UnboxedF64);
								}
								PromotedSlotKind::StringBuilder => {
									let cap_local = ctx.str_builder_caps[name];
									let mut tail_parts: Vec<&'a Expression<'a>> = Vec::new();
									let is_append = if op == AssignmentOperator::Addition {
										Self::flatten_add_chain(&assign.right, &mut tail_parts);
										true
									} else if op == AssignmentOperator::Assign {
										let mut all_parts = Vec::new();
										Self::flatten_add_chain(&assign.right, &mut all_parts);
										if all_parts.len() >= 2
											&& matches!(all_parts[0], Expression::Identifier(lid) if lid.name.as_str() == name)
										{
											tail_parts.extend_from_slice(&all_parts[1..]);
											true
										} else {
											false
										}
									} else {
										false
									};
									if is_append
										&& !tail_parts.is_empty()
										&& tail_parts.len() <= STR_CONCAT_MAX_PARTS
									{
										let count = self.emit_coalesced_str_parts(&tail_parts, ctx)?;
										ctx.cb
											.local_get(local_idx)
											.local_get(cap_local)
											.i32_const(count as i32)
											.call(self.fn_str_builder_append)
											.local_set(local_idx);
										ctx.cb
											.i32_const(STR_BUILDER_CAP_OUT)
											.i32_load(0)
											.local_set(cap_local);
										ctx.cb
											.local_get(local_idx)
											.box_tag_from_payload(TAG_HI_STR);
										return Ok(ExprRepr::BoxedI64);
									}
									self.emit_expr_to_str_ptr(&assign.right, ctx)?;
									ctx.cb.local_set(local_idx);
									ctx.cb.i32_const(0).local_set(cap_local);
									ctx.cb
										.local_get(local_idx)
										.box_tag_from_payload(TAG_HI_STR);
									return Ok(ExprRepr::BoxedI64);
								}
							}
						}
						if op == AssignmentOperator::Assign {
							self.emit_expr(&assign.right, ctx)?;
						} else {
							self.emit_load_var(name, ctx);
							self.emit_expr(&assign.right, ctx)?;
							self.emit_compound_op(op, ctx)?;
						}
						ctx.cb.local_tee(ctx.l_tmp_i64_a);
						self.emit_store_var(name, ctx.l_tmp_i64_a, ctx);
						Ok(ExprRepr::BoxedI64)
					}
					AssignmentTarget::StaticMemberExpression(me) => {
						let prop_name = me.property.name.as_str();
						if matches!(&me.object, Expression::Super(_)) {
							let key_ptr = self.intern_string(prop_name);
							let l_super = ctx.cb.add_local(T_I64);
							let l_val = ctx.cb.add_local(T_I64);
							if let Some((depth, slot, is_static)) =
								self.resolve_super_slot_in_ctx(ctx.plan_idx, ctx.cur_lex_scope)
							{
								Self::emit_env_ptr(depth, ctx);
								ctx.cb.i64_load(16 + slot * 8);
								if !is_static {
									ctx.cb
										.i32_const(self.str_prototype as i32)
										.call(self.fn_obj_get);
								}
							} else {
								ctx.cb
									.local_get(ctx.l_this)
									.i32_const(self.str_super as i32)
									.call(self.fn_obj_get)
									.i32_const(self.str_prototype as i32)
									.call(self.fn_obj_get);
							}
							ctx.cb.local_set(l_super);
							if op == AssignmentOperator::Assign {
								self.emit_expr(&assign.right, ctx)?;
							} else {
								ctx.cb
									.local_get(l_super)
									.i32_const(key_ptr as i32)
									.call(self.fn_obj_get);
								self.emit_expr(&assign.right, ctx)?;
								self.emit_compound_op(op, ctx)?;
							}
							ctx.cb.local_set(l_val);
							ctx.cb
								.local_get(ctx.l_this)
								.local_get(l_super)
								.i32_const(key_ptr as i32)
								.local_get(l_val)
								.call(self.fn_super_set);
							return Ok(ExprRepr::BoxedI64);
						}
				if self.is_global_container(&me.object, ctx) {
							if op == AssignmentOperator::Assign {
								self.emit_expr(&assign.right, ctx)?;
							} else {
								self.emit_global_get_by_name(prop_name, ctx);
								self.emit_expr(&assign.right, ctx)?;
								self.emit_compound_op(op, ctx)?;
							}
							ctx.cb.local_tee(ctx.l_tmp_i64_a);
							self.emit_global_set_by_name(prop_name, ctx.l_tmp_i64_a, ctx);
							return Ok(ExprRepr::BoxedI64);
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
						Ok(ExprRepr::BoxedI64)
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
						Ok(ExprRepr::BoxedI64)
					}
					AssignmentTarget::PrivateFieldExpression(pf) => {
						let l_obj = ctx.cb.add_local(T_I64);
						self.emit_expr(&pf.object, ctx)?;
						ctx.cb.local_set(l_obj);
						let key_name =
							self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
						let key_ptr = self.intern_string(&key_name);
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
						Ok(ExprRepr::BoxedI64)
					}
					AssignmentTarget::ArrayAssignmentTarget(arr_t) => {
						let l_rhs = ctx.cb.add_local(T_I64);
						let l_arr = ctx.cb.add_local(T_I64);
						self.emit_expr(&assign.right, ctx)?;
						ctx.cb.local_tee(l_rhs).local_set(l_arr);
						ctx.cb
							.local_get(l_arr)
							.extract_tag_hi()
							.i32_const(TAG_HI_ARR)
							.op(OP_I32_NE)
							.if_(T_VOID);
						ctx.cb
							.local_get(l_arr)
							.call(self.async_gen.fn_to_iter_array_ext)
							.local_set(l_arr);
						ctx.cb.end();
						for (i, el_opt) in arr_t.elements.iter().enumerate() {
							let Some(el) = el_opt else {
								continue;
							};
							let l_el = ctx.cb.add_local(T_I64);
							ctx.cb
								.local_get(l_arr)
								.f64_const(i as f64)
								.op(OP_I64_REINTERPRET_F64)
								.call(self.fn_arr_get)
								.local_set(l_el);
							self.emit_assign_target_maybe_default(el, l_el, ctx)?;
						}
						ctx.cb.local_get(l_rhs);
						Ok(ExprRepr::BoxedI64)
					}
					AssignmentTarget::ObjectAssignmentTarget(_) => {
						let l_rhs = ctx.cb.add_local(T_I64);
						self.emit_expr(&assign.right, ctx)?;
						ctx.cb.local_set(l_rhs);
						self.emit_assign_target_from_local(&assign.left, l_rhs, ctx)?;
						ctx.cb.local_get(l_rhs);
						Ok(ExprRepr::BoxedI64)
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
						if let Some((kind, local_idx)) = self.get_promoted_local(ctx, name) {
							match kind {
								PromotedSlotKind::I32 => {
									let step = if upd.operator == UpdateOperator::Increment { 1 } else { -1 };
									if upd.prefix {
										ctx.cb
											.local_get(local_idx)
											.i32_const(step)
											.op(OP_I32_ADD)
											.local_tee(local_idx);
									} else {
										let l_prev = ctx.cb.add_local(T_I32);
										ctx.cb
											.local_get(local_idx)
											.local_tee(l_prev)
											.i32_const(step)
											.op(OP_I32_ADD)
											.local_set(local_idx);
										ctx.cb.local_get(l_prev);
									}
									return Ok(ExprRepr::UnboxedI32);
								}
								PromotedSlotKind::F64 => {
									if upd.prefix {
										ctx.cb
											.local_get(local_idx)
											.f64_const(delta)
											.op(OP_F64_ADD)
											.local_tee(local_idx);
									} else {
										let l_prev = ctx.cb.add_local(T_F64);
										ctx.cb
											.local_get(local_idx)
											.local_tee(l_prev)
											.f64_const(delta)
											.op(OP_F64_ADD)
											.local_set(local_idx);
										ctx.cb.local_get(l_prev);
									}
									return Ok(ExprRepr::UnboxedF64);
								}
								PromotedSlotKind::StringBuilder => {}
							}
						}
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
						Ok(ExprRepr::BoxedI64)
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
						Ok(ExprRepr::BoxedI64)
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
						Ok(ExprRepr::BoxedI64)
					}
					SimpleAssignmentTarget::PrivateFieldExpression(pf) => {
						let l_obj = ctx.cb.add_local(T_I64);
						self.emit_expr(&pf.object, ctx)?;
						ctx.cb.local_set(l_obj);
						let key_name =
							self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
						let key_ptr = self.intern_string(&key_name);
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
						Ok(ExprRepr::BoxedI64)
					}
					_ => Err("JsToWasm: unsupported update target".to_owned()),
				}
			}
			Expression::UnaryExpression(u) => match u.operator {
				UnaryOperator::LogicalNot => {
					self.emit_expr_bool(&u.argument, ctx)?;
					ctx.cb.op(OP_I32_EQZ);
					Ok(ExprRepr::BoolI32)
				}
				UnaryOperator::UnaryNegation => {
					self.emit_expr_f64(&u.argument, ctx)?;
					ctx.cb.op(OP_F64_NEG);
					Ok(ExprRepr::UnboxedF64)
				}
				UnaryOperator::UnaryPlus => {
					self.emit_expr_f64(&u.argument, ctx)?;
					Ok(ExprRepr::UnboxedF64)
				}
				UnaryOperator::BitwiseNot => {
					self.emit_expr_i32(&u.argument, ctx)?;
					ctx.cb.i32_const(-1).op(OP_I32_XOR);
					Ok(ExprRepr::UnboxedI32)
				}
				UnaryOperator::Void => {
					self.emit_expr_repr(&u.argument, ctx)?;
					ctx.cb.op(OP_DROP).i64_const(VAL_UNDEF);
					Ok(ExprRepr::BoxedI64)
				}
				UnaryOperator::Typeof => {
					self.emit_expr(&u.argument, ctx)?;
					ctx.cb.call(self.fn_typeof);
					Ok(ExprRepr::BoxedI64)
				}
				UnaryOperator::Delete => {
					match &u.argument {
						Expression::StaticMemberExpression(me) => {
							let key_ptr = self.intern_string(me.property.name.as_str());
							self.emit_expr(&me.object, ctx)?;
							ctx.cb
								.i32_const(key_ptr as i32)
								.call(self.fn_obj_delete);
						}
						Expression::ComputedMemberExpression(me) => {
							let l_obj = ctx.cb.add_local(T_I64);
							self.emit_expr(&me.object, ctx)?;
							ctx.cb.local_set(l_obj);
							self.emit_expr_to_prop_key_ptr(&me.expression, ctx)?;
							let l_key = ctx.cb.add_local(T_I32);
							ctx.cb.local_set(l_key);
							ctx.cb
								.local_get(l_obj)
								.local_get(l_key)
								.call(self.fn_obj_delete);
						}
						_ => {
							self.emit_expr_repr(&u.argument, ctx)?;
							ctx.cb.op(OP_DROP).i32_const(1);
						}
					}
					Ok(ExprRepr::BoolI32)
				}
			},
			Expression::BinaryExpression(bin) => self.emit_binary_expr_repr(bin, ctx),
			Expression::LogicalExpression(log) => {
				let l_left = ctx.cb.add_local(T_I64);
				self.emit_expr(&log.left, ctx)?;
				match log.operator {
					LogicalOperator::And => {
						ctx.cb.local_tee(l_left).call(self.fn_is_truthy);
						ctx.cb.if_(T_I64);
						ctx.block_depth += 1;
						self.emit_expr(&log.right, ctx)?;
						ctx.cb.else_();
						ctx.cb.local_get(l_left);
						ctx.block_depth -= 1;
						ctx.cb.end();
						Ok(ExprRepr::BoxedI64)
					}
					LogicalOperator::Or => {
						ctx.cb.local_tee(l_left).call(self.fn_is_truthy);
						ctx.cb.if_(T_I64);
						ctx.block_depth += 1;
						ctx.cb.local_get(l_left);
						ctx.cb.else_();
						self.emit_expr(&log.right, ctx)?;
						ctx.block_depth -= 1;
						ctx.cb.end();
						Ok(ExprRepr::BoxedI64)
					}
					LogicalOperator::Coalesce => {
						// left ?? right: evaluate right iff left is undefined or null
						ctx.cb.local_set(l_left);
						ctx.cb
							.local_get(l_left)
							.i64_const(VAL_UNDEF)
							.op(OP_I64_EQ)
							.local_get(l_left)
							.i64_const(VAL_NULL)
							.op(OP_I64_EQ)
							.op(OP_I32_OR)
							.if_(T_I64);
						ctx.block_depth += 1;
						self.emit_expr(&log.right, ctx)?;
						ctx.cb.else_();
						ctx.cb.local_get(l_left);
						ctx.block_depth -= 1;
						ctx.cb.end();
						Ok(ExprRepr::BoxedI64)
					}
				}
			}
			Expression::ConditionalExpression(cond) => {
				self.emit_expr_bool(&cond.test, ctx)?;
				ctx.cb.if_(T_I64);
				ctx.block_depth += 1;
				self.emit_expr(&cond.consequent, ctx)?;
				ctx.cb.else_();
				self.emit_expr(&cond.alternate, ctx)?;
				ctx.block_depth -= 1;
				ctx.cb.end();
				Ok(ExprRepr::BoxedI64)
			}
			Expression::SequenceExpression(seq) => {
				let mut last_repr = ExprRepr::BoxedI64;
				for (i, e) in seq.expressions.iter().enumerate() {
					if i + 1 < seq.expressions.len() {
						self.emit_discarded_expr(e, ctx)?;
					} else {
						last_repr = self.emit_expr_repr(e, ctx)?;
					}
				}
				Ok(last_repr)
			}
			Expression::CallExpression(call) => self.emit_call_repr(call, ctx),
			_ => {
				let mut msg = String::with_capacity(56);
				msg.push_str("JsToWasm: unsupported expression node at offset ");
				push_u32(&mut msg, expr.span().start);
				Err(msg)
			}
		}
	}

	/// Emit an expression whose result is discarded. Routes statement-level
	/// `H += rhs` / `H = H + rhs` on non-promoted env-slot variables through
	/// `__str_own_take` + `__add_owned` so repeated string appends amortize in O(N).
	fn emit_discarded_expr(
		&mut self,
		expr: &'a Expression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match expr {
			Expression::ParenthesizedExpression(p) => self.emit_discarded_expr(&p.expression, ctx),
			Expression::SequenceExpression(seq) => {
				for e in &seq.expressions {
					self.emit_discarded_expr(e, ctx)?;
				}
				Ok(())
			}
			Expression::AssignmentExpression(assign) => {
				if let AssignmentTarget::AssignmentTargetIdentifier(id) = &assign.left {
					let name = id.name.as_str();
					let rhs = match assign.operator {
						AssignmentOperator::Addition => Some(&assign.right),
						AssignmentOperator::Assign => {
							if let Expression::BinaryExpression(b) = &assign.right
								&& b.operator == BinaryOperator::Addition
								&& matches!(&b.left, Expression::Identifier(lid) if lid.name.as_str() == name)
							{
								Some(&b.right)
							} else {
								None
							}
						}
						_ => None,
					};
					if let Some(rhs_expr) = rhs
						&& self.get_promoted_local(ctx, name).is_none()
						&& self.active_with_slots(name, ctx).is_empty()
						&& let Some((depth, slot)) = self.resolve_var_in_ctx_renames(
							ctx.plan_idx,
							ctx.cur_lex_scope,
							name,
							&ctx.coro_renames,
						) && !(depth == 0
							&& ctx.cur_lex_scope.is_none()
							&& self.plans[ctx.plan_idx].is_top_level
							&& ctx.loops.is_empty())
					{
						Self::emit_env_ptr(depth, ctx);
						ctx.cb.i64_load(16 + slot * 8).call(self.fn_str_own_take);
						self.emit_expr(rhs_expr, ctx)?;
						ctx.cb.call(self.fn_add_owned).local_set(ctx.l_tmp_i64_a);
						Self::emit_env_ptr(depth, ctx);
						ctx.cb
							.local_get(ctx.l_tmp_i64_a)
							.i64_store(16 + slot * 8);
						return Ok(());
					}
				}
				self.emit_expr_repr(expr, ctx)?;
				ctx.cb.op(OP_DROP);
				Ok(())
			}
			_ => {
				self.emit_expr_repr(expr, ctx)?;
				ctx.cb.op(OP_DROP);
				Ok(())
			}
		}
	}

	fn emit_binary_expr_repr(
		&mut self,
		bin: &'a BinaryExpression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<ExprRepr, String> {
		match bin.operator {
			BinaryOperator::Addition => {
				if self.is_known_numeric_expr(&bin.left, ctx)
					&& self.is_known_numeric_expr(&bin.right, ctx)
				{
					self.emit_expr_f64(&bin.left, ctx)?;
					self.emit_expr_f64(&bin.right, ctx)?;
					ctx.cb.op(OP_F64_ADD);
					Ok(ExprRepr::UnboxedF64)
				} else if self.is_known_string_expr(&bin.left, ctx.plan_idx)
					|| self.is_known_string_expr(&bin.right, ctx.plan_idx)
				{
					// N-ary string concat fusion + adjacent literal coalescing
					let mut parts = Vec::new();
					Self::flatten_add_chain(&bin.left, &mut parts);
					parts.push(&bin.right);
					// Only fuse if the leftmost two operands are guaranteed string-concat
					// (otherwise e.g. `1 + 2 + "x"` must add 1+2 numerically first!)
					let left_is_str = self.is_known_string_expr(parts[0], ctx.plan_idx)
						|| (parts.len() >= 2 && self.is_known_string_expr(parts[1], ctx.plan_idx));
					if left_is_str && parts.len() <= STR_CONCAT_MAX_PARTS {
						let count = self.emit_coalesced_str_parts(&parts, ctx)?;
						if count == 1 {
							ctx.cb
								.i32_const(STR_CONCAT_SCRATCH_OFFSET)
								.i32_load(0)
								.box_tag_from_payload(TAG_HI_STR);
						} else {
							ctx.cb
								.i32_const(count as i32)
								.call(self.fn_str_concat_n)
								.box_tag_from_payload(TAG_HI_STR);
						}
						Ok(ExprRepr::BoxedI64)
					} else {
						self.emit_expr(&bin.left, ctx)?;
						self.emit_expr(&bin.right, ctx)?;
						ctx.cb.call(self.fn_add);
						Ok(ExprRepr::BoxedI64)
					}
				} else {
					self.emit_expr(&bin.left, ctx)?;
					self.emit_expr(&bin.right, ctx)?;
					ctx.cb.call(self.fn_add);
					Ok(ExprRepr::BoxedI64)
				}
			}
			BinaryOperator::Subtraction
			| BinaryOperator::Multiplication
			| BinaryOperator::Division => {
				if self.is_known_numeric_expr(&bin.left, ctx)
					&& self.is_known_numeric_expr(&bin.right, ctx)
				{
					self.emit_expr_f64(&bin.left, ctx)?;
					self.emit_expr_f64(&bin.right, ctx)?;
					let fop = match bin.operator {
						BinaryOperator::Subtraction => OP_F64_SUB,
						BinaryOperator::Multiplication => OP_F64_MUL,
						_ => OP_F64_DIV,
					};
					ctx.cb.op(fop);
					Ok(ExprRepr::UnboxedF64)
				} else {
					self.emit_expr(&bin.left, ctx)?;
					self.emit_expr(&bin.right, ctx)?;
					self.emit_binary_op(bin.operator, ctx)?;
					Ok(ExprRepr::BoxedI64)
				}
			}
			BinaryOperator::Remainder => {
				// Step 8: Range-proven `%` fast path -> single i32.rem_s when
				// dividend is proven i32 and divisor is a non-zero, non-(-1) i32 literal
				// (so i32.rem_s can never trap on /0 or INT_MIN % -1).
				if self.is_known_i32_expr(&bin.left, ctx)
					&& let Some(divisor) = Self::is_exact_i32_literal(&bin.right)
					&& divisor != 0
					&& divisor != -1
				{
					self.emit_expr_i32(&bin.left, ctx)?;
					ctx.cb.i32_const(divisor).op(OP_I32_REM_S);
					return Ok(ExprRepr::UnboxedI32);
				}
				let l_a = ctx.cb.add_local(T_F64);
				let l_b = ctx.cb.add_local(T_F64);
				self.emit_expr_f64(&bin.left, ctx)?;
				ctx.cb.local_set(l_a);
				self.emit_expr_f64(&bin.right, ctx)?;
				ctx.cb.local_set(l_b);
				ctx.cb
					.local_get(l_a)
					.local_get(l_a)
					.local_get(l_b)
					.op(OP_F64_DIV)
					.op(OP_F64_TRUNC)
					.local_get(l_b)
					.op(OP_F64_MUL)
					.op(OP_F64_SUB);
				Ok(ExprRepr::UnboxedF64)
			}
			BinaryOperator::StrictEquality | BinaryOperator::Equality => {
				let is_loose = bin.operator == BinaryOperator::Equality;
				if self.is_known_i32_expr(&bin.left, ctx)
					&& self.is_known_i32_expr(&bin.right, ctx)
				{
					self.emit_expr_i32(&bin.left, ctx)?;
					self.emit_expr_i32(&bin.right, ctx)?;
					ctx.cb.op(OP_I32_EQ);
				} else if self.is_known_numeric_expr(&bin.left, ctx)
					&& self.is_known_numeric_expr(&bin.right, ctx)
				{
					self.emit_expr_f64(&bin.left, ctx)?;
					self.emit_expr_f64(&bin.right, ctx)?;
					ctx.cb.op(OP_F64_EQ);
				} else {
					self.emit_expr(&bin.left, ctx)?;
					self.emit_expr(&bin.right, ctx)?;
					ctx.cb.call(if is_loose {
						self.fn_loose_eq
					} else {
						self.fn_strict_eq
					});
				}
				Ok(ExprRepr::BoolI32)
			}
			BinaryOperator::StrictInequality | BinaryOperator::Inequality => {
				let is_loose = bin.operator == BinaryOperator::Inequality;
				if self.is_known_i32_expr(&bin.left, ctx)
					&& self.is_known_i32_expr(&bin.right, ctx)
				{
					self.emit_expr_i32(&bin.left, ctx)?;
					self.emit_expr_i32(&bin.right, ctx)?;
					ctx.cb.op(OP_I32_NE);
				} else if self.is_known_numeric_expr(&bin.left, ctx)
					&& self.is_known_numeric_expr(&bin.right, ctx)
				{
					self.emit_expr_f64(&bin.left, ctx)?;
					self.emit_expr_f64(&bin.right, ctx)?;
					ctx.cb.op(OP_F64_NE);
				} else {
					self.emit_expr(&bin.left, ctx)?;
					self.emit_expr(&bin.right, ctx)?;
					ctx.cb
						.call(if is_loose {
							self.fn_loose_eq
						} else {
							self.fn_strict_eq
						})
						.op(OP_I32_EQZ);
				}
				Ok(ExprRepr::BoolI32)
			}
			BinaryOperator::LessThan
			| BinaryOperator::LessEqualThan
			| BinaryOperator::GreaterThan
			| BinaryOperator::GreaterEqualThan => {
				if self.is_known_i32_expr(&bin.left, ctx)
					&& self.is_known_i32_expr(&bin.right, ctx)
				{
					self.emit_expr_i32(&bin.left, ctx)?;
					self.emit_expr_i32(&bin.right, ctx)?;
					let cmp_op = match bin.operator {
						BinaryOperator::LessThan => OP_I32_LT_S,
						BinaryOperator::LessEqualThan => OP_I32_LE_S,
						BinaryOperator::GreaterThan => OP_I32_GT_S,
						_ => OP_I32_GE_S,
					};
					ctx.cb.op(cmp_op);
				} else if self.is_known_numeric_expr(&bin.left, ctx)
					&& self.is_known_numeric_expr(&bin.right, ctx)
				{
					self.emit_expr_f64(&bin.left, ctx)?;
					self.emit_expr_f64(&bin.right, ctx)?;
					let cmp_op = match bin.operator {
						BinaryOperator::LessThan => OP_F64_LT,
						BinaryOperator::LessEqualThan => OP_F64_LE,
						BinaryOperator::GreaterThan => OP_F64_GT,
						_ => OP_F64_GE,
					};
					ctx.cb.op(cmp_op);
				} else {
					let l_a = ctx.cb.add_local(T_I64);
					let l_b = ctx.cb.add_local(T_I64);
					self.emit_expr(&bin.left, ctx)?;
					ctx.cb.local_set(l_a);
					self.emit_expr(&bin.right, ctx)?;
					ctx.cb.local_set(l_b);
					// Lexicographic string comparison when both operands are TAG_HI_STR
					// (e.g. esbuild's `typeof X < "u"`).
					ctx.cb
						.local_get(l_a)
						.extract_tag_hi()
						.i32_const(TAG_HI_STR)
						.op(OP_I32_EQ)
						.local_get(l_b)
						.extract_tag_hi()
						.i32_const(TAG_HI_STR)
						.op(OP_I32_EQ)
						.op(OP_I32_AND)
						.if_(T_I32);
					let scmp_op = match bin.operator {
						BinaryOperator::LessThan => OP_I32_LT_S,
						BinaryOperator::LessEqualThan => OP_I32_LE_S,
						BinaryOperator::GreaterThan => OP_I32_GT_S,
						_ => OP_I32_GE_S,
					};
					ctx.cb
						.local_get(l_a)
						.op(OP_I32_WRAP_I64)
						.local_get(l_b)
						.op(OP_I32_WRAP_I64)
						.call(self.fn_str_cmp)
						.i32_const(0)
						.op(scmp_op);
					ctx.cb.else_();
					let fcmp_op = match bin.operator {
						BinaryOperator::LessThan => OP_F64_LT,
						BinaryOperator::LessEqualThan => OP_F64_LE,
						BinaryOperator::GreaterThan => OP_F64_GT,
						_ => OP_F64_GE,
					};
					ctx.cb
						.local_get(l_a)
						.call(self.fn_to_f64)
						.local_get(l_b)
						.call(self.fn_to_f64)
						.op(fcmp_op);
					ctx.cb.end();
				}
				Ok(ExprRepr::BoolI32)
			}
			BinaryOperator::BitwiseOR => {
				if Self::is_exact_i32_literal(&bin.right) == Some(0) {
					self.emit_expr_i32(&bin.left, ctx)?;
				} else if Self::is_exact_i32_literal(&bin.left) == Some(0) {
					self.emit_expr_i32(&bin.right, ctx)?;
				} else {
					self.emit_expr_i32(&bin.left, ctx)?;
					self.emit_expr_i32(&bin.right, ctx)?;
					ctx.cb.op(OP_I32_OR);
				}
				Ok(ExprRepr::UnboxedI32)
			}
			BinaryOperator::BitwiseAnd
			| BinaryOperator::BitwiseXOR
			| BinaryOperator::ShiftLeft
			| BinaryOperator::ShiftRight => {
				if self.is_known_numeric_expr(&bin.left, ctx)
					&& self.is_known_numeric_expr(&bin.right, ctx)
				{
					self.emit_expr_i32(&bin.left, ctx)?;
					self.emit_expr_i32(&bin.right, ctx)?;
					let bw_op = match bin.operator {
						BinaryOperator::BitwiseAnd => OP_I32_AND,
						BinaryOperator::BitwiseXOR => OP_I32_XOR,
						BinaryOperator::ShiftLeft => OP_I32_SHL,
						_ => OP_I32_SHR_S,
					};
					ctx.cb.op(bw_op);
					Ok(ExprRepr::UnboxedI32)
				} else {
					self.emit_expr(&bin.left, ctx)?;
					self.emit_expr(&bin.right, ctx)?;
					self.emit_binary_op(bin.operator, ctx)?;
					Ok(ExprRepr::BoxedI64)
				}
			}
			BinaryOperator::ShiftRightZeroFill => {
				self.emit_expr_i32(&bin.left, ctx)?;
				self.emit_expr_i32(&bin.right, ctx)?;
				ctx.cb.op(OP_I32_SHR_U).op(OP_F64_CONVERT_I32_U);
				Ok(ExprRepr::UnboxedF64)
			}
			BinaryOperator::Exponential => {
				self.emit_expr(&bin.left, ctx)?;
				self.emit_expr(&bin.right, ctx)?;
				self.emit_binary_op(BinaryOperator::Exponential, ctx)?;
				Ok(ExprRepr::BoxedI64)
			}
			BinaryOperator::In => {
				// key in obj -> walk own + prototype chain without invoking getters
				let l_key = ctx.cb.add_local(T_I32);
				self.emit_expr_to_prop_key_ptr(&bin.left, ctx)?;
				ctx.cb.local_set(l_key);
				self.emit_expr(&bin.right, ctx)?;
				ctx.cb.local_get(l_key).call(self.fn_obj_in);
				Ok(ExprRepr::BoolI32)
			}
			BinaryOperator::Instanceof => {
				// Fast path for builtin ArrayBuffer / TypedArray / DataView instanceof checks
				let builtin_ta_kind = match &bin.right {
					Expression::Identifier(id) => Self::ta_kind_from_name(id.name.as_str()),
					Expression::StaticMemberExpression(me)
						if self.is_global_container(&me.object, ctx) =>
					{
						Self::ta_kind_from_name(me.property.name.as_str())
					}
					_ => None,
				};
				let is_ab_ctor = matches!(
					&bin.right,
					Expression::Identifier(id) if id.name.as_str() == "ArrayBuffer"
				) || matches!(
					&bin.right,
					Expression::StaticMemberExpression(me)
						if self.is_global_container(&me.object, ctx)
							&& me.property.name.as_str() == "ArrayBuffer"
				);
				if is_ab_ctor {
					self.emit_expr(&bin.left, ctx)?;
					ctx.cb
						.extract_tag_hi()
						.i32_const(TAG_HI_ARRAYBUF)
						.op(OP_I32_EQ);
					return Ok(ExprRepr::BoolI32);
				}
				if let Some(kind) = builtin_ta_kind {
					let l_obj = ctx.cb.add_local(T_I64);
					self.emit_expr(&bin.left, ctx)?;
					ctx.cb.local_tee(l_obj);
					ctx.cb
						.extract_tag_hi()
						.i32_const(TAG_HI_TA)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb
						.local_get(l_obj)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.i32_const(kind)
						.op(OP_I32_EQ);
					ctx.cb.else_();
					ctx.cb.i32_const(0);
					ctx.cb.end();
					return Ok(ExprRepr::BoolI32);
				}
				// obj instanceof Ctor:
				// 1. Honor Ctor[Symbol.hasInstance](obj) if present and callable.
				// 2. Otherwise walk __proto__ chain looking for Ctor.prototype.
				let l_obj = ctx.cb.add_local(T_I64);
				let l_ctor = ctx.cb.add_local(T_I64);
				let l_has_inst = ctx.cb.add_local(T_I64);
				let l_target_proto = ctx.cb.add_local(T_I64);
				let l_cur = ctx.cb.add_local(T_I64);
				let l_hops = ctx.cb.add_local(T_I32);
				self.emit_expr(&bin.left, ctx)?;
				ctx.cb.local_set(l_obj);
				self.emit_expr(&bin.right, ctx)?;
				ctx.cb.local_set(l_ctor);

				ctx.cb
					.local_get(l_ctor)
					.i32_const(self.str_has_instance as i32)
					.call(self.fn_obj_get)
					.local_tee(l_has_inst);
				ctx.cb
					.extract_tag_hi()
					.i32_const(TAG_HI_CLOSURE)
					.op(OP_I32_EQ)
					.if_(T_I32);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_ctor).i64_store(0);
				ctx.cb
					.local_get(l_has_inst)
					.i32_const(1)
					.local_get(l_obj)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure)
					.call(self.fn_is_truthy);
				ctx.cb.else_();
				ctx.cb.i32_const(0).local_set(ctx.l_tmp_i32);
				// OrdinaryHasInstance step 3: If Type(O) is not Object, return false.
				let l_obj_tag = ctx.cb.add_local(T_I32);
				ctx.cb.block(T_VOID);
				ctx.cb.local_get(l_obj).extract_tag_hi().local_tee(l_obj_tag);
				ctx.cb
					.i32_const(TAG_HI_OBJ)
					.op(OP_I32_LT_U)
					.local_get(l_obj_tag)
					.i32_const(TAG_HI_TA)
					.op(OP_I32_GT_U)
					.op(OP_I32_OR)
					.local_get(l_obj_tag)
					.i32_const(TAG_HI_BIGINT)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.br_if(0);
				ctx.cb
					.local_get(l_obj_tag)
					.i32_const(TAG_HI_OBJ)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_obj)
					.op(OP_I32_WRAP_I64)
					.i32_load(0)
					.i32_const(HEAP_TAG_SYMBOL)
					.op(OP_I32_EQ)
					.br_if(1);
				ctx.cb.end();
				ctx.cb
					.local_get(l_ctor)
					.i32_const(self.str_prototype as i32)
					.call(self.fn_obj_get)
					.local_set(l_target_proto);

				ctx.cb
					.local_get(l_target_proto)
					.extract_tag_hi()
					.i32_const(TAG_HI_OBJ)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.cb.local_get(l_obj).local_set(l_cur);
				ctx.cb.i32_const(0).local_set(l_hops);
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.cb.local_get(l_hops).i32_const(32).op(OP_I32_GE_U).br_if(1);
				ctx.cb
					.local_get(l_cur)
					.i32_const(self.str_proto as i32)
					.call(self.fn_obj_get)
					.local_tee(l_cur);
				ctx.cb
					.extract_tag_hi()
					.i32_const(TAG_HI_OBJ)
					.op(OP_I32_NE)
					.br_if(1);
				ctx.cb
					.local_get(l_cur)
					.local_get(l_target_proto)
					.op(OP_I64_EQ)
					.if_(T_VOID);
				ctx.cb.i32_const(1).local_set(ctx.l_tmp_i32);
				ctx.cb.br(2);
				ctx.cb.end();
				ctx.cb
					.local_get(l_hops)
					.i32_const(1)
					.op(OP_I32_ADD)
					.local_set(l_hops);
				ctx.cb.br(0);
				ctx.cb.end().end();
				ctx.cb.end();
				ctx.cb.end();
				ctx.cb.local_get(ctx.l_tmp_i32);
				ctx.cb.end();
				Ok(ExprRepr::BoolI32)
			}
		}
	}

	/// Spread operand normalisation: leave an Array (TAG_HI_ARR) in `l_sp`, materialising
	/// any other iterable (typed arrays, Map/Set, generators, array-likes) into one.
	pub(crate) fn emit_spread_normalize(&mut self, ctx: &mut EmitCtx, l_sp: u32) {
		let l_tmp = ctx.cb.add_local(T_I64);
		let l_len = ctx.cb.add_local(T_I32);
		let l_idx = ctx.cb.add_local(T_I32);
		ctx.cb
			.local_get(l_sp)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_NE)
			.if_(T_VOID);
		ctx.cb
			.local_get(l_sp)
			.call(self.async_gen.fn_to_iter_array_ext)
			.local_set(l_sp);
		ctx.cb
			.local_get(l_sp)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_NE)
			.if_(T_VOID);
		ctx.cb.i32_const(8).call(self.fn_new_arr).local_set(l_tmp);
		ctx.cb
			.local_get(l_sp)
			.i32_const(self.str_length as i32)
			.call(self.fn_obj_get)
			.call(self.fn_to_f64)
			.call(self.fn_f64_to_i32)
			.local_set(l_len);
		ctx.cb.i32_const(0).local_set(l_idx);
		ctx.cb.block(T_VOID).loop_(T_VOID);
		ctx.cb.local_get(l_idx).local_get(l_len).op(OP_I32_GE_S).br_if(1);
		ctx.cb
			.local_get(l_tmp)
			.local_get(l_sp)
			.local_get(l_idx)
			.op(OP_F64_CONVERT_I32_S)
			.op(OP_I64_REINTERPRET_F64)
			.call(self.fn_arr_get)
			.call(self.fn_arr_push)
			.op(OP_DROP);
		ctx.cb.local_get(l_idx).i32_const(1).op(OP_I32_ADD).local_set(l_idx);
		ctx.cb.br(0);
		ctx.cb.end().end();
		ctx.cb.local_get(l_tmp).local_set(l_sp);
		ctx.cb.end();
		ctx.cb.end();
	}

	fn emit_binary_op(&mut self, op: BinaryOperator, ctx: &mut EmitCtx) -> Result<(), String> {
		match op {
			BinaryOperator::Addition => {
				ctx.cb.call(self.fn_add);
				Ok(())
			}
			BinaryOperator::Subtraction
			| BinaryOperator::Multiplication
			| BinaryOperator::Division => {
				let (fop, bi_code) = match op {
					BinaryOperator::Subtraction => (OP_F64_SUB, 1),
					BinaryOperator::Multiplication => (OP_F64_MUL, 2),
					_ => (OP_F64_DIV, 3),
				};
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.extract_tag_hi()
					.i32_const(TAG_HI_BIGINT)
					.op(OP_I32_EQ)
					.local_get(ctx.l_tmp_i64_b)
					.extract_tag_hi()
					.i32_const(TAG_HI_BIGINT)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.if_(T_I64);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.local_get(ctx.l_tmp_i64_b)
					.i32_const(bi_code)
					.call(self.fn_bigint_binop);
				ctx.cb.else_();
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64)
					.op(fop)
					.op(OP_I64_REINTERPRET_F64);
				ctx.cb.end();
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
			BinaryOperator::StrictEquality => {
				ctx.cb
					.call(self.fn_strict_eq)
					.box_tag_from_payload(TAG_HI_BOOL);
				Ok(())
			}
			BinaryOperator::Equality => {
				ctx.cb
					.call(self.fn_loose_eq)
					.box_tag_from_payload(TAG_HI_BOOL);
				Ok(())
			}
			BinaryOperator::StrictInequality => {
				ctx.cb
					.call(self.fn_strict_eq)
					.op(OP_I32_EQZ)
					.box_tag_from_payload(TAG_HI_BOOL);
				Ok(())
			}
			BinaryOperator::Inequality => {
				ctx.cb
					.call(self.fn_loose_eq)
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
			BinaryOperator::BitwiseAnd
			| BinaryOperator::BitwiseOR
			| BinaryOperator::BitwiseXOR
			| BinaryOperator::ShiftLeft
			| BinaryOperator::ShiftRight => {
				let (bw_op, bi_code) = match op {
					BinaryOperator::BitwiseAnd => (OP_I32_AND, 5),
					BinaryOperator::BitwiseOR => (OP_I32_OR, 6),
					BinaryOperator::BitwiseXOR => (OP_I32_XOR, 7),
					BinaryOperator::ShiftLeft => (OP_I32_SHL, 8),
					_ => (OP_I32_SHR_S, 9),
				};
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.extract_tag_hi()
					.i32_const(TAG_HI_BIGINT)
					.op(OP_I32_EQ)
					.local_get(ctx.l_tmp_i64_b)
					.extract_tag_hi()
					.i32_const(TAG_HI_BIGINT)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.if_(T_I64);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.local_get(ctx.l_tmp_i64_b)
					.i32_const(bi_code)
					.call(self.fn_bigint_binop);
				ctx.cb.else_();
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.op(bw_op)
					.op(OP_F64_CONVERT_I32_S)
					.op(OP_I64_REINTERPRET_F64);
				ctx.cb.end();
				Ok(())
			}
			BinaryOperator::ShiftRightZeroFill => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.op(OP_I32_SHR_U)
					.op(OP_F64_CONVERT_I32_U)
					.op(OP_I64_REINTERPRET_F64);
				Ok(())
			}
			BinaryOperator::Exponential => {
				// Integer/positive exponentiation loop in f64 (handles 2 ** n, 10 ** k, etc.)
				let l_base = ctx.cb.add_local(T_F64);
				let l_exp = ctx.cb.add_local(T_I32);
				let l_acc = ctx.cb.add_local(T_F64);
				let l_neg = ctx.cb.add_local(T_I32);
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_to_f64)
					.local_set(l_base);
				ctx.cb
					.local_get(ctx.l_tmp_i64_b)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.local_set(l_exp);
				ctx.cb.i32_const(0).local_set(l_neg);
				ctx.cb.local_get(l_exp).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
				ctx.cb.i32_const(1).local_set(l_neg);
				ctx.cb.i32_const(0).local_get(l_exp).op(OP_I32_SUB).local_set(l_exp);
				ctx.cb.end();
				ctx.cb.f64_const(1.0).local_set(l_acc);
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.cb.local_get(l_exp).i32_const(0).op(OP_I32_LE_S).br_if(1);
				ctx.cb
					.local_get(l_exp)
					.i32_const(1)
					.op(OP_I32_AND)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_acc)
					.local_get(l_base)
					.op(OP_F64_MUL)
					.local_set(l_acc);
				ctx.cb.end();
				ctx.cb
					.local_get(l_base)
					.local_get(l_base)
					.op(OP_F64_MUL)
					.local_set(l_base);
				ctx.cb
					.local_get(l_exp)
					.i32_const(1)
					.op(OP_I32_SHR_U)
					.local_set(l_exp);
				ctx.cb.br(0);
				ctx.cb.end().end();
				ctx.cb.local_get(l_neg).if_(T_VOID);
				ctx.cb
					.f64_const(1.0)
					.local_get(l_acc)
					.op(OP_F64_DIV)
					.local_set(l_acc);
				ctx.cb.end();
				ctx.cb.local_get(l_acc).op(OP_I64_REINTERPRET_F64);
				Ok(())
			}
			BinaryOperator::In => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_b)
					.local_get(ctx.l_tmp_i64_a)
					.call(self.stdlib.fn_to_prop_key)
					.call(self.fn_obj_in)
					.box_tag_from_payload(TAG_HI_BOOL);
				Ok(())
			}
			BinaryOperator::Instanceof => {
				ctx.cb
					.op(OP_DROP)
					.op(OP_DROP)
					.i32_const(0)
					.box_tag_from_payload(TAG_HI_BOOL);
				Ok(())
			}
		}
	}

	/// Opens the branch of a logical assignment that performs the store:
	/// leaves an `if (result i64)` open whose then-arm runs when `cur` takes it.
	fn emit_logical_assign_test(&mut self, op: AssignmentOperator, cur: u32, ctx: &mut EmitCtx) {
		match op {
			AssignmentOperator::LogicalNullish => {
				ctx.cb
					.local_get(cur)
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.local_get(cur)
					.i64_const(VAL_NULL)
					.op(OP_I64_EQ)
					.op(OP_I32_OR);
			}
			AssignmentOperator::LogicalAnd => {
				ctx.cb.local_get(cur).call(self.fn_is_truthy);
			}
			_ => {
				ctx.cb.local_get(cur).call(self.fn_is_truthy).op(OP_I32_EQZ);
			}
		}
		ctx.cb.if_(T_I64);
	}

	/// `a ??= b`, `a &&= b`, `a ||= b`: reads the target once, evaluates the
	/// right side and stores only when the operator takes it. Returns None for
	/// a target it does not handle.
	fn emit_logical_assign(
		&mut self,
		assign: &'a AssignmentExpression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<Option<ExprRepr>, String> {
		let op = assign.operator;
		let l_cur = ctx.cb.add_local(T_I64);
		let l_rhs = ctx.cb.add_local(T_I64);
		match &assign.left {
			AssignmentTarget::AssignmentTargetIdentifier(id) => {
				let name = id.name.as_str();
				if self.get_promoted_local(ctx, name).is_some() {
					return Ok(None);
				}
				self.emit_load_var(name, ctx);
				ctx.cb.local_set(l_cur);
				self.emit_logical_assign_test(op, l_cur, ctx);
				self.emit_expr(&assign.right, ctx)?;
				ctx.cb.local_set(l_rhs);
				self.emit_store_var(name, l_rhs, ctx);
				ctx.cb.local_get(l_rhs);
			}
			AssignmentTarget::StaticMemberExpression(me) => {
				let prop_name = me.property.name.as_str();
				let key_ptr = self.intern_string(prop_name);
				if matches!(&me.object, Expression::Super(_)) {
					let l_super = ctx.cb.add_local(T_I64);
					if let Some((depth, slot, is_static)) =
						self.resolve_super_slot_in_ctx(ctx.plan_idx, ctx.cur_lex_scope)
					{
						Self::emit_env_ptr(depth, ctx);
						ctx.cb.i64_load(16 + slot * 8);
						if !is_static {
							ctx.cb
								.i32_const(self.str_prototype as i32)
								.call(self.fn_obj_get);
						}
					} else {
						ctx.cb
							.local_get(ctx.l_this)
							.i32_const(self.str_super as i32)
							.call(self.fn_obj_get)
							.i32_const(self.str_prototype as i32)
							.call(self.fn_obj_get);
					}
					ctx.cb.local_set(l_super);
					ctx.cb
						.local_get(l_super)
						.i32_const(key_ptr as i32)
						.call(self.fn_obj_get)
						.local_set(l_cur);
					self.emit_logical_assign_test(op, l_cur, ctx);
					self.emit_expr(&assign.right, ctx)?;
					ctx.cb.local_set(l_rhs);
					ctx.cb
						.local_get(ctx.l_this)
						.local_get(l_super)
						.i32_const(key_ptr as i32)
						.local_get(l_rhs)
						.call(self.fn_super_set)
						.op(OP_DROP);
					ctx.cb.local_get(l_rhs);
				} else if self.is_global_container(&me.object, ctx) {
					self.emit_global_get_by_name(prop_name, ctx);
					ctx.cb.local_set(l_cur);
					self.emit_logical_assign_test(op, l_cur, ctx);
					self.emit_expr(&assign.right, ctx)?;
					ctx.cb.local_set(l_rhs);
					self.emit_global_set_by_name(prop_name, l_rhs, ctx);
					ctx.cb.local_get(l_rhs);
				} else {
					let l_obj = ctx.cb.add_local(T_I64);
					self.emit_expr(&me.object, ctx)?;
					ctx.cb.local_set(l_obj);
					ctx.cb
						.local_get(l_obj)
						.i32_const(key_ptr as i32)
						.call(self.fn_obj_get)
						.local_set(l_cur);
					self.emit_logical_assign_test(op, l_cur, ctx);
					self.emit_expr(&assign.right, ctx)?;
					ctx.cb.local_set(l_rhs);
					ctx.cb
						.local_get(l_obj)
						.i32_const(key_ptr as i32)
						.local_get(l_rhs)
						.call(self.fn_obj_set)
						.op(OP_DROP);
					ctx.cb.local_get(l_rhs);
				}
			}
			AssignmentTarget::ComputedMemberExpression(me) => {
				let l_obj = ctx.cb.add_local(T_I64);
				let l_key = ctx.cb.add_local(T_I64);
				self.emit_expr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				self.emit_expr(&me.expression, ctx)?;
				ctx.cb.local_set(l_key);
				ctx.cb
					.local_get(l_obj)
					.local_get(l_key)
					.call(self.fn_arr_get)
					.local_set(l_cur);
				self.emit_logical_assign_test(op, l_cur, ctx);
				self.emit_expr(&assign.right, ctx)?;
				ctx.cb.local_set(l_rhs);
				ctx.cb
					.local_get(l_obj)
					.local_get(l_key)
					.local_get(l_rhs)
					.call(self.fn_arr_set)
					.op(OP_DROP);
				ctx.cb.local_get(l_rhs);
			}
			AssignmentTarget::PrivateFieldExpression(pf) => {
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_expr(&pf.object, ctx)?;
				ctx.cb.local_set(l_obj);
				let key_name = self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
				let key_ptr = self.intern_string(&key_name);
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_cur);
				self.emit_logical_assign_test(op, l_cur, ctx);
				self.emit_expr(&assign.right, ctx)?;
				ctx.cb.local_set(l_rhs);
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.local_get(l_rhs)
					.call(self.fn_obj_set)
					.op(OP_DROP);
				ctx.cb.local_get(l_rhs);
			}
			_ => return Ok(None),
		}
		ctx.cb.else_().local_get(l_cur).end();
		Ok(Some(ExprRepr::BoxedI64))
	}

	fn emit_compound_op(
		&mut self,
		op: AssignmentOperator,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match op {
			AssignmentOperator::LogicalNullish => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.i64_const(VAL_UNDEF)
					.op(OP_I64_EQ)
					.local_get(ctx.l_tmp_i64_a)
					.i64_const(VAL_NULL)
					.op(OP_I64_EQ)
					.op(OP_I32_OR)
					.if_(T_I64);
				ctx.cb.local_get(ctx.l_tmp_i64_b);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.end();
				return Ok(());
			}
			AssignmentOperator::LogicalAnd => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_is_truthy)
					.if_(T_I64);
				ctx.cb.local_get(ctx.l_tmp_i64_b);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.end();
				return Ok(());
			}
			AssignmentOperator::LogicalOr => {
				ctx.cb.local_set(ctx.l_tmp_i64_b).local_set(ctx.l_tmp_i64_a);
				ctx.cb
					.local_get(ctx.l_tmp_i64_a)
					.call(self.fn_is_truthy)
					.if_(T_I64);
				ctx.cb.local_get(ctx.l_tmp_i64_a);
				ctx.cb.else_();
				ctx.cb.local_get(ctx.l_tmp_i64_b);
				ctx.cb.end();
				return Ok(());
			}
			_ => {}
		}
		let bin = match op {
			AssignmentOperator::Addition => BinaryOperator::Addition,
			AssignmentOperator::Subtraction => BinaryOperator::Subtraction,
			AssignmentOperator::Multiplication => BinaryOperator::Multiplication,
			AssignmentOperator::Division => BinaryOperator::Division,
			AssignmentOperator::Remainder => BinaryOperator::Remainder,
			AssignmentOperator::BitwiseAnd => BinaryOperator::BitwiseAnd,
			AssignmentOperator::BitwiseOR => BinaryOperator::BitwiseOR,
			AssignmentOperator::BitwiseXOR => BinaryOperator::BitwiseXOR,
			AssignmentOperator::ShiftLeft => BinaryOperator::ShiftLeft,
			AssignmentOperator::ShiftRight => BinaryOperator::ShiftRight,
			AssignmentOperator::ShiftRightZeroFill => BinaryOperator::ShiftRightZeroFill,
			AssignmentOperator::Exponential => BinaryOperator::Exponential,
			other => {
				let op = other.as_str();
				let mut msg = String::with_capacity(44 + op.len());
				msg.push_str("JsToWasm: unsupported assignment operator \"");
				msg.push_str(op);
				msg.push('"');
				return Err(msg);
			}
		};
		self.emit_binary_op(bin, ctx)
	}

	fn parse_bigint_u64(raw: &str) -> Result<u64, String> {
		let trimmed = raw.trim().trim_end_matches('n');
		let s: std::borrow::Cow<'_, str> = if !trimmed.as_bytes().contains(&b'_') {
			std::borrow::Cow::Borrowed(trimmed)
		} else {
			std::borrow::Cow::Owned(trimmed.replace('_', ""))
		};
		let invalid = |prefix: &str| {
			let mut msg = String::with_capacity(prefix.len() + raw.len() + 1);
			msg.push_str(prefix);
			msg.push_str(raw);
			msg.push('"');
			msg
		};
		if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
			u64::from_str_radix(hex, 16)
				.map_err(|_| invalid("JsToWasm: invalid hex BigInt literal \""))
		} else if let Some(bin) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
			u64::from_str_radix(bin, 2)
				.map_err(|_| invalid("JsToWasm: invalid binary BigInt literal \""))
		} else if let Some(oct) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
			u64::from_str_radix(oct, 8)
				.map_err(|_| invalid("JsToWasm: invalid octal BigInt literal \""))
		} else {
			s.parse::<u64>()
				.map_err(|_| invalid("JsToWasm: invalid BigInt literal \""))
		}
	}

	fn emit_instance_field_inits(
		&mut self,
		ctor_plan_idx: usize,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		let Some(fields) = self.ctor_inst_fields.get(&ctor_plan_idx).cloned() else {
			return Ok(());
		};
		for p in fields {
			if p.computed {
				if let Some(k_expr) = p.key.as_expression() {
					let l_key = ctx.cb.add_local(T_I32);
					self.emit_expr_to_prop_key_ptr(k_expr, ctx)?;
					ctx.cb.local_set(l_key);
					ctx.cb.local_get(ctx.l_this).local_get(l_key);
					if let Some(v) = &p.value {
						self.emit_expr(v, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_obj_set).op(OP_DROP);
				}
			} else {
				let key_name: std::borrow::Cow<'_, str> = match &p.key {
					PropertyKey::StaticIdentifier(id) => std::borrow::Cow::Borrowed(id.name.as_str()),
					PropertyKey::PrivateIdentifier(id) => {
						std::borrow::Cow::Owned(self.resolve_private_key(id.name.as_str(), ctx.cur_priv_scope))
					}
					PropertyKey::StringLiteral(s) => {
						std::borrow::Cow::Borrowed(s.value.as_str().unwrap_or_default())
					}
					PropertyKey::NumericLiteral(n) => std::borrow::Cow::Owned(n.value.to_string()),
					_ => std::borrow::Cow::Borrowed(""),
				};
				let key_ptr = self.intern_string(&key_name);
				ctx.cb.local_get(ctx.l_this).i32_const(key_ptr as i32);
				if let Some(v) = &p.value {
					self.emit_expr(v, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_obj_set).op(OP_DROP);
			}
		}
		Ok(())
	}

	fn emit_class(
		&mut self,
		cls: &'a Class<'a>,
		bind_outer: bool,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		// 1. Find constructor FunctionPlan (explicit or synthesized at cls.span)
		let mut ctor_plan_idx = self.fn_span_to_plan.get(&(cls.span.start, cls.span.end)).copied();
		for elem in &cls.body.body {
			if let ClassElement::MethodDefinition(m) = elem
				&& m.kind == MethodDefinitionKind::Constructor
				&& let Some(&idx) = self.fn_span_to_plan.get(&(m.value.span.start, m.value.span.end))
			{
				ctor_plan_idx = Some(idx);
				break;
			}
		}
		let ctor_table_idx = ctor_plan_idx
			.map(|i| self.plans[i].table_idx)
			.unwrap_or(0);

		let l_ctor = ctx.cb.add_local(T_I64);
		let l_proto = ctx.cb.add_local(T_I64);

		// Evaluate `extends SuperClass` in the enclosing scope before entering any
		// inner class-expression lexical scope.
		let l_super = if let Some(heritage) = &cls.heritage {
			let l_s = ctx.cb.add_local(T_I64);
			self.emit_expr(&heritage.expression, ctx)?;
			ctx.cb.local_set(l_s);

			let mut sname = String::with_capacity(17);
			sname.push_str("\x01super_");
			push_u32(&mut sname, cls.span.start);
			if let Some((depth, slot)) =
				self.resolve_var_in_ctx(ctx.plan_idx, ctx.cur_lex_scope, &sname)
			{
				Self::emit_env_ptr(depth, ctx);
				ctx.cb.local_get(l_s).i64_store(16 + slot * 8);
			}
			Some(l_s)
		} else {
			None
		};

		// Bind named ClassExpression identifier in its dedicated inner lexical scope.
		let cls_lex = self
			.loop_span_to_lex
			.get(&(cls.span.start, cls.span.end))
			.copied();
		let prev_lex = ctx.cur_lex_scope;
		let prev_env = ctx.l_env;
		let prev_priv_scope = ctx.cur_priv_scope;
		if let Some(&priv_id) = self
			.class_span_to_priv_scope
			.get(&(cls.span.start, cls.span.end))
		{
			ctx.cur_priv_scope = Some(priv_id);
		}
		if let Some(s_id) = cls_lex {
			let slot_count = self.lex_scopes[s_id].slots.len() as i32;
			let l_cls_env = ctx.cb.add_local(T_I32);
			ctx.cb
				.local_get(prev_env)
				.i32_const(slot_count)
				.call(self.fn_new_env)
				.local_set(l_cls_env);
			ctx.cur_lex_scope = Some(s_id);
			ctx.l_env = l_cls_env;
		}

		// Create constructor closure
		ctx.cb
			.i32_const(ctor_table_idx as i32)
			.local_get(ctx.l_env)
			.call(self.fn_new_closure)
			.local_set(l_ctor);

		if cls_lex.is_some() {
			ctx.cb
				.local_get(ctx.l_env)
				.local_get(l_ctor)
				.i64_store(16);
		}

		// Set default ctor.name before static fields so an explicit `static name = ...` overrides it.
		if let Some(id) = &cls.id {
			let str_name_key = self.intern_string("name");
			let str_cls_name = self.intern_string(id.name.as_str());
			ctx.cb
				.local_get(l_ctor)
				.i32_const(str_name_key as i32)
				.i32_const(str_cls_name as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
		}

		// Create prototype object
		let method_count = cls.body.body.len().max(4) as i32;
		ctx.cb
			.i32_const(method_count)
			.call(self.fn_new_obj)
			.local_set(l_proto);

		// Set proto.constructor = ctor and ctor.prototype = l_proto BEFORE running
		// static fields / ClassElement::StaticBlock so `this.prototype` is defined inside `static {}`.
		let str_ctor = self.intern_string("constructor");
		ctx.cb
			.local_get(l_proto)
			.i32_const(str_ctor as i32)
			.local_get(l_ctor)
			.call(self.fn_obj_set)
			.op(OP_DROP);
		ctx.cb
			.local_get(l_ctor)
			.i32_const(self.str_prototype as i32)
			.local_get(l_proto)
			.call(self.fn_obj_set)
			.op(OP_DROP);

		// Handle `extends SuperClass`
		if let Some(l_super) = l_super {
			// Store ctor.__super__ = super_cls
			ctx.cb
				.local_get(l_ctor)
				.i32_const(self.str_super as i32)
				.local_get(l_super)
				.call(self.fn_obj_set)
				.op(OP_DROP);

			// Static inheritance: ctor.__proto__ = super_cls so Object.getPrototypeOf(Sub) === Base
			// and static properties/methods resolve through the class prototype chain.
			ctx.cb
				.local_get(l_ctor)
				.i32_const(self.str_proto as i32)
				.local_get(l_super)
				.call(self.fn_obj_set)
				.op(OP_DROP);

			// Link proto.__proto__ = super_cls.prototype
			let l_super_proto = ctx.cb.add_local(T_I64);
			ctx.cb
				.local_get(l_super)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_obj_get)
				.local_set(l_super_proto);
			ctx.cb
				.local_get(l_super_proto)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			ctx.cb
				.local_get(l_proto)
				.i32_const(self.str_proto as i32)
				.local_get(l_super_proto)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			ctx.cb.end();
		}

		// For ClassDeclaration / export default class, bind the outer identifier
		// before evaluating static fields and static {} blocks so `static { S({ type: C }) }`
		// observes `C` (and `C.prototype`) rather than `undefined`.
		if bind_outer
			&& cls_lex.is_none()
			&& let Some(id) = &cls.id
		{
			self.emit_store_var(id.name.as_str(), l_ctor, ctx);
		}

		// Pass 1 (ECMA-262 ClassDefinitionEvaluation): install all non-constructor
		// prototype and static methods/getters/setters BEFORE running any static field
		// initializers or `static {}` blocks (e.g. TS 5 decorator lowering where
		// `static { ... }` precedes `render()`).
		for elem in &cls.body.body {
			if let ClassElement::MethodDefinition(m) = elem {
				if m.kind == MethodDefinitionKind::Constructor {
					continue;
				}
				let Some(&m_plan_idx) = self
					.fn_span_to_plan
					.get(&(m.value.span.start, m.value.span.end))
				else {
					continue;
				};
				let m_table_idx = self.plans[m_plan_idx].table_idx;
				let m_js_len = self.plans[m_plan_idx].js_length;
				let target_local = if m.r#static { l_ctor } else { l_proto };
				if m.computed {
					if let Some(k_expr) = m.key.as_expression() {
						let l_key = ctx.cb.add_local(T_I32);
						self.emit_expr_to_prop_key_ptr(k_expr, ctx)?;
						ctx.cb.local_set(l_key);
						ctx.cb
							.local_get(target_local)
							.local_get(l_key)
							.i32_const(m_table_idx as i32)
							.local_get(ctx.l_env)
							.call(self.fn_new_closure);
						if m_js_len > 0 {
							let l_mfn = ctx.cb.add_local(T_I64);
							ctx.cb
								.local_tee(l_mfn)
								.op(OP_I32_WRAP_I64)
								.i32_const(m_js_len as i32)
								.i32_store(16);
							ctx.cb.local_get(l_mfn);
						}
						if m.kind == MethodDefinitionKind::Get {
							ctx.cb.i32_const(0).call(self.fn_obj_set_accessor);
						} else if m.kind == MethodDefinitionKind::Set {
							ctx.cb.i32_const(1).call(self.fn_obj_set_accessor);
						} else {
							ctx.cb.call(self.fn_obj_set);
						}
						ctx.cb.op(OP_DROP);
					}
				} else {
					let key_name: std::borrow::Cow<'_, str> = match &m.key {
						PropertyKey::StaticIdentifier(id) => std::borrow::Cow::Borrowed(id.name.as_str()),
						PropertyKey::PrivateIdentifier(id) => {
							std::borrow::Cow::Owned(self.resolve_private_key(id.name.as_str(), ctx.cur_priv_scope))
						}
						PropertyKey::StringLiteral(s) => {
							std::borrow::Cow::Borrowed(s.value.as_str().unwrap_or_default())
						}
						PropertyKey::NumericLiteral(n) => std::borrow::Cow::Owned(n.value.to_string()),
						_ => std::borrow::Cow::Borrowed(""),
					};
					let key_ptr = self.intern_string(&key_name);
					ctx.cb
						.local_get(target_local)
						.i32_const(key_ptr as i32)
						.i32_const(m_table_idx as i32)
						.local_get(ctx.l_env)
						.call(self.fn_new_closure);
					if m_js_len > 0 {
						let l_mfn = ctx.cb.add_local(T_I64);
						ctx.cb
							.local_tee(l_mfn)
							.op(OP_I32_WRAP_I64)
							.i32_const(m_js_len as i32)
							.i32_store(16);
						ctx.cb.local_get(l_mfn);
					}
					if m.kind == MethodDefinitionKind::Get {
						ctx.cb.i32_const(0).call(self.fn_obj_set_accessor);
					} else if m.kind == MethodDefinitionKind::Set {
						ctx.cb.i32_const(1).call(self.fn_obj_set_accessor);
					} else {
						ctx.cb.call(self.fn_obj_set);
					}
					ctx.cb.op(OP_DROP);
				}
			}
		}

		// Pass 2: evaluate static fields and static {} blocks in source order.
		for elem in &cls.body.body {
			match elem {
				ClassElement::PropertyDefinition(p) => {
					// Instance field initializers run per-instance in the constructor,
					// never on the shared prototype object.
					if !p.r#static {
						continue;
					}
					let target_local = l_ctor;
					if p.computed {
						if let Some(k_expr) = p.key.as_expression() {
							let l_key = ctx.cb.add_local(T_I32);
							self.emit_expr_to_prop_key_ptr(k_expr, ctx)?;
							ctx.cb.local_set(l_key);
							ctx.cb.local_get(target_local).local_get(l_key);
							if let Some(v) = &p.value {
								self.emit_expr(v, ctx)?;
							} else {
								ctx.cb.i64_const(VAL_UNDEF);
							}
							ctx.cb.call(self.fn_obj_set).op(OP_DROP);
						}
					} else {
						let key_name: std::borrow::Cow<'_, str> = match &p.key {
							PropertyKey::StaticIdentifier(id) => std::borrow::Cow::Borrowed(id.name.as_str()),
							PropertyKey::PrivateIdentifier(id) => {
								std::borrow::Cow::Owned(self.resolve_private_key(id.name.as_str(), ctx.cur_priv_scope))
							}
							PropertyKey::StringLiteral(s) => {
								std::borrow::Cow::Borrowed(s.value.as_str().unwrap_or_default())
							}
							PropertyKey::NumericLiteral(n) => std::borrow::Cow::Owned(n.value.to_string()),
							_ => std::borrow::Cow::Borrowed(""),
						};
						let key_ptr = self.intern_string(&key_name);
						ctx.cb.local_get(target_local).i32_const(key_ptr as i32);
						if let Some(v) = &p.value {
							self.emit_expr(v, ctx)?;
						} else {
							ctx.cb.i64_const(VAL_UNDEF);
						}
						ctx.cb.call(self.fn_obj_set).op(OP_DROP);
					}
				}
				ClassElement::StaticBlock(sb) => {
					let l_saved_this = ctx.cb.add_local(T_I64);
					ctx.cb.local_get(ctx.l_this).local_set(l_saved_this);
					ctx.cb.local_get(l_ctor).local_set(ctx.l_this);
					for s in &sb.body {
						self.emit_stmt(s, ctx)?;
					}
					ctx.cb.local_get(l_saved_this).local_set(ctx.l_this);
				}
				_ => {}
			}
		}

		ctx.cur_priv_scope = prev_priv_scope;
		ctx.cur_lex_scope = prev_lex;
		ctx.l_env = prev_env;

		ctx.cb.local_get(l_ctor);
		Ok(())
	}

	fn ta_kind_from_name(name: &str) -> Option<i32> {
		match name {
			"Uint8Array" => Some(TA_KIND_U8),
			"Int8Array" => Some(TA_KIND_I8),
			"Uint16Array" => Some(TA_KIND_U16),
			"Int16Array" => Some(TA_KIND_I16),
			"Uint32Array" => Some(TA_KIND_U32),
			"Int32Array" => Some(TA_KIND_I32),
			"Float32Array" => Some(TA_KIND_F32),
			"Float64Array" => Some(TA_KIND_F64),
			"Uint8ClampedArray" => Some(TA_KIND_U8C),
			"DataView" => Some(TA_KIND_DATAVIEW),
			_ => None,
		}
	}

	fn emit_new_expr(
		&mut self,
		new_e: &'a NewExpression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<ExprRepr, String> {
		// Direct builtin constructors: ArrayBuffer, TypedArrays, DataView, Array
		let builtin_name: Option<&str> = match &new_e.callee {
			Expression::Identifier(id) if self.resolve_var_ctx(ctx, id.name.as_str()).is_none() => {
				Some(id.name.as_str())
			}
			Expression::StaticMemberExpression(me) if self.is_global_container(&me.object, ctx) => {
				Some(me.property.name.as_str())
			}
			Expression::ComputedMemberExpression(me) if self.is_global_container(&me.object, ctx) => {
				match &me.expression {
					Expression::StringLiteral(lit) => lit.value.as_str(),
					_ => None,
				}
			}
			_ => None,
		};
		if let Some("Function") = builtin_name {
			let l_arr = ctx.cb.add_local(T_I64);
			let cap = new_e.arguments.len().max(1) as i32;
			ctx.cb.i32_const(cap).call(self.fn_new_arr).local_set(l_arr);
			for arg in &new_e.arguments {
				if let Argument::SpreadElement(sp) = arg {
					let l_sp = ctx.cb.add_local(T_I64);
					let l_slen = ctx.cb.add_local(T_I32);
					let l_si = ctx.cb.add_local(T_I32);
					self.emit_expr(&sp.argument, ctx)?;
					ctx.cb.local_set(l_sp);
					self.emit_spread_normalize(ctx, l_sp);
					ctx.cb
						.local_get(l_sp)
						.extract_tag_hi()
						.i32_const(TAG_HI_ARR)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_sp)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.local_set(l_slen);
					ctx.cb.i32_const(0).local_set(l_si);
					ctx.cb.block(T_VOID).loop_(T_VOID);
					ctx.cb.local_get(l_si).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
					ctx.cb
						.local_get(l_arr)
						.local_get(l_sp)
						.local_get(l_si)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.call(self.fn_arr_push)
						.op(OP_DROP);
					ctx.cb.local_get(l_si).i32_const(1).op(OP_I32_ADD).local_set(l_si);
					ctx.cb.br(0);
					ctx.cb.end().end();
					ctx.cb.end();
				} else if let Some(e) = arg.as_expression() {
					ctx.cb.local_get(l_arr);
					self.emit_expr(e, ctx)?;
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
			}
			let fn_name_ptr = self.intern_string("__rw_new_function");
			ctx.cb
				.i32_const((fn_name_ptr + 8) as i32)
				.i32_const("__rw_new_function".len() as i32)
				.local_get(l_arr)
				.i64_const(VAL_UNDEF)
				.call(IMP_GLOBAL_CALL);
			self.emit_check_new_function_exc(ctx);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some("ArrayBuffer") = builtin_name {
			if let Some(a0) = new_e.arguments.first().and_then(|a| a.as_expression()) {
				self.emit_expr_i32(a0, ctx)?;
			} else {
				ctx.cb.i32_const(0);
			}
			ctx.cb.call(self.fn_new_ab);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some(name) = builtin_name
			&& let Some(kind) = Self::ta_kind_from_name(name)
		{
			let l_a0 = ctx.cb.add_local(T_I64);
			let l_a1 = ctx.cb.add_local(T_I64);
			let l_a2 = ctx.cb.add_local(T_I64);
			for (idx, dst) in [(0, l_a0), (1, l_a1), (2, l_a2)] {
				if let Some(e) = new_e.arguments.get(idx).and_then(|a| a.as_expression()) {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(dst);
			}
			ctx.cb
				.i32_const(kind)
				.local_get(l_a0)
				.local_get(l_a1)
				.local_get(l_a2)
				.call(self.fn_new_ta);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some("Proxy") = builtin_name {
			let l_target = ctx.cb.add_local(T_I64);
			let l_handler = ctx.cb.add_local(T_I64);
			let l_t_tag = ctx.cb.add_local(T_I32);
			let l_h_tag = ctx.cb.add_local(T_I32);
			let l_ptr = ctx.cb.add_local(T_I32);
			let l_err = ctx.cb.add_local(T_I64);
			let l_res = ctx.cb.add_local(T_I64);
			if let Some(a0) = new_e.arguments.first().and_then(|a| a.as_expression()) {
				self.emit_expr(a0, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_target);
			if let Some(a1) = new_e.arguments.get(1).and_then(|a| a.as_expression()) {
				self.emit_expr(a1, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_handler);
			// ES ProxyCreate requires both target and handler to be Object values;
			// wrapping primitives breaks try { new Proxy(v, h) } catch (TypeError) patterns.
			ctx.cb.local_get(l_target).i64_const(32).op(OP_I64_SHR_U).op(OP_I32_WRAP_I64).local_set(l_t_tag);
			ctx.cb.local_get(l_handler).i64_const(32).op(OP_I64_SHR_U).op(OP_I32_WRAP_I64).local_set(l_h_tag);
			let str_proxy_err = self.intern_string("Cannot create proxy with a non-object as target or handler");
			// Invalid iff tag < TAG_HI_OBJ || tag > TAG_HI_TA || tag == TAG_HI_BIGINT
			ctx.cb
				.local_get(l_t_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_LT_U)
				.local_get(l_t_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.local_get(l_t_tag)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_h_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_LT_U)
				.op(OP_I32_OR)
				.local_get(l_h_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.local_get(l_h_tag)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			ctx.block_depth += 1;
			ctx.cb
				.i32_const(BUILTIN_SLOT_TYPE_ERROR)
				.i32_const(str_proxy_err as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.local_set(l_err);
			ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			ctx.cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
			self.emit_exc_unwind(ctx);
			ctx.cb.i64_const(VAL_UNDEF).local_set(l_res);
			ctx.cb.else_();
			ctx.cb.i32_const(24).call(self.fn_alloc).local_tee(l_ptr);
			ctx.cb.i32_const(HEAP_TAG_PROXY).i32_store(0);
			ctx.cb.local_get(l_ptr).local_get(l_target).i64_store(4);
			ctx.cb.local_get(l_ptr).local_get(l_handler).i64_store(12);
			ctx.cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_OBJ).local_set(l_res);
			ctx.cb.end();
			ctx.block_depth -= 1;
			ctx.cb.local_get(l_res);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some("Map" | "WeakMap") = builtin_name {
			if let Some(a0) = new_e.arguments.first().and_then(|a| a.as_expression()) {
				self.emit_expr(a0, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.call(self.stdlib.fn_map_new);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some("Set" | "WeakSet") = builtin_name {
			if let Some(a0) = new_e.arguments.first().and_then(|a| a.as_expression()) {
				self.emit_expr(a0, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.call(self.stdlib.fn_set_new);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some("RegExp") = builtin_name {
			let l_pat = ctx.cb.add_local(T_I64);
			let l_fl = ctx.cb.add_local(T_I64);
			if let Some(a0) = new_e.arguments.first().and_then(|a| a.as_expression()) {
				self.emit_expr(a0, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_pat);
			if let Some(a1) = new_e.arguments.get(1).and_then(|a| a.as_expression()) {
				self.emit_expr(a1, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_fl);
			ctx.cb
				.local_get(l_pat)
				.local_get(l_fl)
				.call(self.stdlib.fn_re_construct);
			self.emit_check_exc_i64(ctx);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some("Date") = builtin_name {
			let argc = new_e.arguments.len().min(6);
			let mut als = [0u32; 6];
			for (i, slot) in als.iter_mut().enumerate() {
				let l = ctx.cb.add_local(T_I64);
				if let Some(e) = new_e.arguments.get(i).and_then(|a| a.as_expression()) {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l);
				*slot = l;
			}
			ctx.cb.i32_const(argc as i32);
			for l in als {
				ctx.cb.local_get(l);
			}
			ctx.cb.call(self.stdlib.fn_date_new);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some(name) = builtin_name
			&& let Some(kind) = match name {
				"Error" => Some(BUILTIN_SLOT_ERROR),
				"TypeError" => Some(BUILTIN_SLOT_TYPE_ERROR),
				"RangeError" => Some(BUILTIN_SLOT_RANGE_ERROR),
				"SyntaxError" => Some(BUILTIN_SLOT_SYNTAX_ERROR),
				"ReferenceError" => Some(BUILTIN_SLOT_REFERENCE_ERROR),
				"EvalError" => Some(BUILTIN_SLOT_EVAL_ERROR),
				"URIError" => Some(BUILTIN_SLOT_URI_ERROR),
				"AggregateError" => Some(BUILTIN_SLOT_AGG_ERROR),
				_ => None,
			}
		{
			let l_a0 = ctx.cb.add_local(T_I64);
			let l_a1 = ctx.cb.add_local(T_I64);
			if let Some(e) = new_e.arguments.first().and_then(|a| a.as_expression()) {
				self.emit_expr(e, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_a0);
			if let Some(e) = new_e.arguments.get(1).and_then(|a| a.as_expression()) {
				self.emit_expr(e, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_a1);
			ctx.cb
				.i32_const(kind)
				.local_get(l_a0)
				.local_get(l_a1)
				.call(self.stdlib.fn_new_error);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some("Promise") = builtin_name {
			if let Some(a0) = new_e.arguments.first().and_then(|a| a.as_expression()) {
				self.emit_expr(a0, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.call(self.stdlib.fn_promise_new);
			return Ok(ExprRepr::BoxedI64);
		}
		if let Some("Array") = builtin_name {
			if new_e.arguments.len() == 1
				&& let Some(a0) = new_e.arguments[0].as_expression()
			{
				let l_a0 = ctx.cb.add_local(T_I64);
				let l_tag = ctx.cb.add_local(T_I32);
				let l_f = ctx.cb.add_local(T_F64);
				let l_n = ctx.cb.add_local(T_I32);
				let l_arr = ctx.cb.add_local(T_I64);
				let l_i = ctx.cb.add_local(T_I32);
				let l_err = ctx.cb.add_local(T_I64);
				let str_inv_arr = self.intern_string("Invalid array length");
				self.emit_expr(a0, ctx)?;
				ctx.cb.local_tee(l_a0).extract_tag_hi().local_set(l_tag);
				// NaN-boxed number iff tag < TAG_HI_UNDEF || tag > TAG_HI_TA.
				ctx.cb
					.local_get(l_tag)
					.i32_const(TAG_HI_UNDEF)
					.op(OP_I32_GE_U)
					.local_get(l_tag)
					.i32_const(TAG_HI_TA)
					.op(OP_I32_LE_U)
					.op(OP_I32_AND)
					.if_(T_VOID);
				// Non-number single arg: [a0]
				ctx.cb.i32_const(4).call(self.fn_new_arr).local_set(l_arr);
				ctx.cb
					.local_get(l_arr)
					.local_get(l_a0)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				ctx.cb.else_();
				ctx.cb
					.local_get(l_a0)
					.op(OP_F64_REINTERPRET_I64)
					.local_set(l_f);
				ctx.cb
					.local_get(l_f)
					.f64_const(0.0)
					.op(OP_F64_LT)
					.local_get(l_f)
					.local_get(l_f)
					.op(OP_F64_NE)
					.op(OP_I32_OR)
					.local_get(l_f)
					.f64_const(16_777_216.0)
					.op(OP_F64_GT)
					.op(OP_I32_OR)
					.local_get(l_f)
					.local_get(l_f)
					.op(OP_F64_FLOOR)
					.op(OP_F64_NE)
					.op(OP_I32_OR)
					.if_(T_VOID);
				ctx.cb
					.i32_const(BUILTIN_SLOT_RANGE_ERROR)
					.i32_const(str_inv_arr as i32)
					.box_tag_from_payload(TAG_HI_STR)
					.i64_const(VAL_UNDEF)
					.call(self.stdlib.fn_new_error)
					.local_set(l_err);
				ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
				ctx.cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
				self.emit_exc_unwind(ctx);
				ctx.cb.i32_const(4).call(self.fn_new_arr).local_set(l_arr);
				ctx.cb.else_();
				ctx.cb
					.local_get(l_f)
					.call(self.fn_f64_to_i32)
					.local_tee(l_n)
					.call(self.fn_new_arr)
					.local_set(l_arr);
				ctx.cb.i32_const(0).local_set(l_i);
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.cb.local_get(l_i).local_get(l_n).op(OP_I32_GE_S).br_if(1);
				ctx.cb
					.local_get(l_arr)
					.i64_const(VAL_HOLE)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				ctx.cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
				ctx.cb.br(0);
				ctx.cb.end().end();
				ctx.cb.end();
				ctx.cb.end();
				ctx.cb.local_get(l_arr);
			} else {
				let cap = new_e.arguments.len().max(4) as i32;
				let l_arr = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(cap).call(self.fn_new_arr).local_set(l_arr);
				for arg in &new_e.arguments {
					ctx.cb.local_get(l_arr);
					if let Some(e) = arg.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
				ctx.cb.local_get(l_arr);
			}
			return Ok(ExprRepr::BoxedI64);
		}

		let l_callee = ctx.cb.add_local(T_I64);
		self.emit_expr(&new_e.callee, ctx)?;
		ctx.cb.local_set(l_callee);

		let has_spread = new_e
			.arguments
			.iter()
			.any(|a| matches!(a, Argument::SpreadElement(_)));
		let total_argc = new_e.arguments.len();
		let argc = if has_spread {
			MAX_CLOSURE_ARGS
		} else {
			total_argc.min(MAX_CLOSURE_ARGS)
		};
		let mut arg_locals = Vec::with_capacity(argc);
		let mut l_dyn_argc: Option<u32> = None;
		let l_ovf_arr: Option<u32>;
		if has_spread {
			let l_sarr = ctx.cb.add_local(T_I64);
			let l_sp = ctx.cb.add_local(T_I64);
			let l_slen = ctx.cb.add_local(T_I32);
			let l_si = ctx.cb.add_local(T_I32);
			let l_dargc = ctx.cb.add_local(T_I32);
			let l_ovf = ctx.cb.add_local(T_I64);
			ctx.cb.i32_const(8).call(self.fn_new_arr).local_set(l_sarr);
			for arg in &new_e.arguments {
				if let Argument::SpreadElement(sp) = arg {
					self.emit_expr(&sp.argument, ctx)?;
					ctx.cb.local_set(l_sp);
					self.emit_spread_normalize(ctx, l_sp);
					ctx.cb
						.local_get(l_sp)
						.extract_tag_hi()
						.i32_const(TAG_HI_ARR)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_sp)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.local_set(l_slen);
					ctx.cb.i32_const(0).local_set(l_si);
					ctx.cb.block(T_VOID).loop_(T_VOID);
					ctx.cb.local_get(l_si).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
					ctx.cb
						.local_get(l_sarr)
						.local_get(l_sp)
						.local_get(l_si)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.call(self.fn_arr_push)
						.op(OP_DROP);
					ctx.cb.local_get(l_si).i32_const(1).op(OP_I32_ADD).local_set(l_si);
					ctx.cb.br(0);
					ctx.cb.end().end();
					ctx.cb.end();
				} else if let Some(e) = arg.as_expression() {
					ctx.cb.local_get(l_sarr);
					self.emit_expr(e, ctx)?;
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
			}
			ctx.cb
				.local_get(l_sarr)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_dargc);
			for i in 0..MAX_CLOSURE_ARGS {
				let l_arg = ctx.cb.add_local(T_I64);
				ctx.cb.i64_const(VAL_UNDEF).local_set(l_arg);
				ctx.cb
					.local_get(l_dargc)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_sarr)
					.i32_const(i as i32)
					.op(OP_F64_CONVERT_I32_U)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.local_set(l_arg);
				ctx.cb.end();
				arg_locals.push(l_arg);
			}
			ctx.cb.i64_const(0).local_set(l_ovf);
			ctx.cb
				.local_get(l_dargc)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			ctx.cb
				.local_get(l_dargc)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_SUB)
				.call(self.fn_new_arr)
				.local_set(l_ovf);
			ctx.cb.i32_const(MAX_CLOSURE_ARGS as i32).local_set(l_si);
			ctx.cb.block(T_VOID).loop_(T_VOID);
			ctx.cb.local_get(l_si).local_get(l_dargc).op(OP_I32_GE_U).br_if(1);
			ctx.cb
				.local_get(l_ovf)
				.local_get(l_sarr)
				.local_get(l_si)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			ctx.cb.local_get(l_si).i32_const(1).op(OP_I32_ADD).local_set(l_si);
			ctx.cb.br(0);
			ctx.cb.end().end();
			ctx.cb.end();
			l_dyn_argc = Some(l_dargc);
			l_ovf_arr = Some(l_ovf);
		} else {
			for arg in new_e.arguments.iter().take(argc) {
				let l_arg = ctx.cb.add_local(T_I64);
				if let Some(e) = arg.as_expression() {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_arg);
				arg_locals.push(l_arg);
			}
			l_ovf_arr = if total_argc > MAX_CLOSURE_ARGS {
				let l_ovf = ctx.cb.add_local(T_I64);
				ctx.cb
					.i32_const((total_argc - MAX_CLOSURE_ARGS) as i32)
					.call(self.fn_new_arr)
					.local_set(l_ovf);
				for arg in new_e.arguments.iter().skip(MAX_CLOSURE_ARGS) {
					ctx.cb.local_get(l_ovf);
					if let Some(e) = arg.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
				Some(l_ovf)
			} else {
				None
			};
		}

		let l_inst = ctx.cb.add_local(T_I64);
		let l_proto = ctx.cb.add_local(T_I64);
		let l_super = ctx.cb.add_local(T_I64);
		let l_ret = ctx.cb.add_local(T_I64);

		// Handle constructable Proxy (TAG_HI_OBJ + HEAP_TAG_PROXY):
		// if handler.construct exists, invoke it; otherwise unwrap to target.
		let l_proxy_done = ctx.cb.add_local(T_I32);
		let l_proxy_hops = ctx.cb.add_local(T_I32);
		let l_proxy_ptr = ctx.cb.add_local(T_I32);
		let l_proxy_target = ctx.cb.add_local(T_I64);
		let l_proxy_handler = ctx.cb.add_local(T_I64);
		let l_proxy_trap = ctx.cb.add_local(T_I64);
		let l_proxy_args = ctx.cb.add_local(T_I64);
		let k_construct = self.intern_string("construct");
		ctx.cb.i32_const(0).local_set(l_proxy_done);
		ctx.cb.i32_const(0).local_set(l_proxy_hops);
		ctx.cb.block(T_VOID).loop_(T_VOID);
		ctx.block_depth += 2;
		ctx.cb
			.local_get(l_proxy_hops)
			.i32_const(16)
			.op(OP_I32_GE_U)
			.br_if(1);
		ctx.cb
			.local_get(l_callee)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_NE)
			.br_if(1);
		ctx.cb
			.local_get(l_callee)
			.op(OP_I32_WRAP_I64)
			.local_tee(l_proxy_ptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_NE)
			.br_if(1);
		ctx.cb.local_get(l_proxy_ptr).i64_load(4).local_set(l_proxy_target);
		ctx.cb
			.local_get(l_proxy_ptr)
			.i64_load(12)
			.local_set(l_proxy_handler);
		ctx.cb
			.local_get(l_proxy_handler)
			.i32_const(k_construct as i32)
			.call(self.fn_obj_get)
			.local_set(l_proxy_trap);
		ctx.cb
			.local_get(l_proxy_trap)
			.i64_const(VAL_UNDEF)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.local_get(l_proxy_trap)
			.i64_const(VAL_NULL)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.op(OP_I32_AND)
			.if_(T_VOID);
		ctx.block_depth += 1;
		ctx.cb
			.i32_const(total_argc.max(4) as i32)
			.call(self.fn_new_arr)
			.local_set(l_proxy_args);
		for i in 0..argc {
			ctx.cb
				.local_get(l_proxy_args)
				.local_get(arg_locals[i])
				.call(self.fn_arr_push)
				.op(OP_DROP);
		}
		if let Some(l_ovf) = l_ovf_arr {
			let l_pj = ctx.cb.add_local(T_I32);
			let l_plen = ctx.cb.add_local(T_I32);
			let l_pitems = ctx.cb.add_local(T_I32);
			ctx.cb
				.local_get(l_ovf)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_plen);
			ctx.cb
				.local_get(l_ovf)
				.op(OP_I32_WRAP_I64)
				.i32_load(12)
				.local_set(l_pitems);
			ctx.cb.i32_const(0).local_set(l_pj);
			ctx.cb.block(T_VOID).loop_(T_VOID);
			ctx.cb
				.local_get(l_pj)
				.local_get(l_plen)
				.op(OP_I32_GE_U)
				.br_if(1);
			ctx.cb
				.local_get(l_proxy_args)
				.local_get(l_pitems)
				.local_get(l_pj)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			ctx.cb.local_get(l_pj).i32_const(1).op(OP_I32_ADD).local_set(l_pj);
			ctx.cb.br(0);
			ctx.cb.end().end();
		}
		ctx.cb
			.i32_const(HDR_THIS_VAL)
			.local_get(l_proxy_handler)
			.i64_store(0);
		ctx.cb
			.local_get(l_proxy_trap)
			.i32_const(3)
			.local_get(l_proxy_target)
			.local_get(l_proxy_args)
			.local_get(l_callee)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(self.fn_call_closure)
			.local_set(l_ret);
		self.emit_check_exc_void(ctx);
		ctx.cb.i32_const(1).local_set(l_proxy_done);
		ctx.cb.br(2);
		ctx.block_depth -= 1;
		ctx.cb.end();
		ctx.cb.local_get(l_proxy_target).local_set(l_callee);
		ctx.cb
			.local_get(l_proxy_hops)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_set(l_proxy_hops);
		ctx.cb.br(0);
		ctx.block_depth -= 2;
		ctx.cb.end().end();

		ctx.cb.local_get(l_proxy_done).if_(T_I64);
		ctx.cb.local_get(l_ret);
		ctx.cb.else_();
		ctx.block_depth += 1;

		ctx.cb
			.local_get(l_callee)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.if_(T_I64);
		ctx.block_depth += 1;

		// Allocate instance object and wire __proto__ and __super__.
		// For bound functions (Function.prototype.bind), unwrap [[BoundTargetFunction]]
		// using module-independent HEAP_TAG_BOUND_CLOSURE so `new BoundFn(...)` works
		// across `new Function(...)` / `eval` WASM modules (ES §10.4.1.2).
		let l_proto_ctor = ctx.cb.add_local(T_I64);
		let l_bhops = ctx.cb.add_local(T_I32);
		let l_bcptr = ctx.cb.add_local(T_I32);
		ctx.cb.local_get(l_callee).local_set(l_proto_ctor);
		ctx.cb.i32_const(0).local_set(l_bhops);
		ctx.cb.block(T_VOID).loop_(T_VOID);
		ctx.cb.local_get(l_bhops).i32_const(16).op(OP_I32_GE_U).br_if(1);
		ctx.cb
			.local_get(l_proto_ctor)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_NE)
			.br_if(1);
		ctx.cb
			.local_get(l_proto_ctor)
			.op(OP_I32_WRAP_I64)
			.local_tee(l_bcptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_BOUND_CLOSURE)
			.op(OP_I32_NE)
			.br_if(1);
		ctx.cb
			.local_get(l_bcptr)
			.i32_load(8)
			.i64_load(0)
			.local_set(l_proto_ctor);
		ctx.cb.local_get(l_bhops).i32_const(1).op(OP_I32_ADD).local_set(l_bhops);
		ctx.cb.br(0);
		ctx.cb.end().end();

		ctx.cb.i32_const(4).call(self.fn_new_obj).local_set(l_inst);
		ctx.cb
			.local_get(l_proto_ctor)
			.i32_const(self.str_prototype as i32)
			.call(self.fn_obj_get)
			.local_set(l_proto);
		ctx.cb
			.local_get(l_proto)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		ctx.cb
			.local_get(l_inst)
			.i32_const(self.str_proto as i32)
			.local_get(l_proto)
			.call(self.fn_obj_set)
			.op(OP_DROP);
		ctx.cb.end();

		ctx.cb
			.local_get(l_proto_ctor)
			.i32_const(self.str_super as i32)
			.call(self.fn_obj_get)
			.local_set(l_super);
		ctx.cb
			.local_get(l_super)
			.i64_const(VAL_UNDEF)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		ctx.cb
			.local_get(l_inst)
			.i32_const(self.str_super as i32)
			.local_get(l_super)
			.call(self.fn_obj_set)
			.op(OP_DROP);
		ctx.cb.end();

		// Set HDR_THIS_VAL = l_inst, HDR_NEW_FLAG = 1 and call constructor
		let l_prev_ovf: Option<u32> = if let Some(l_ovf) = l_ovf_arr {
			let l_prev = ctx.cb.add_local(T_I32);
			ctx.cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_prev);
			ctx.cb
				.i32_const(HDR_OVERFLOW_ARGS)
				.local_get(l_ovf)
				.op(OP_I32_WRAP_I64)
				.i32_store(0);
			Some(l_prev)
		} else {
			None
		};
		let l_prev_new_flag = ctx.cb.add_local(T_I32);
		let l_prev_new_target = ctx.cb.add_local(T_I64);
		ctx.cb
			.i32_const(HDR_NEW_FLAG)
			.i32_load(0)
			.local_set(l_prev_new_flag);
		ctx.cb
			.i32_const(HDR_NEW_TARGET)
			.i64_load(0)
			.local_set(l_prev_new_target);
		ctx.cb
			.i32_const(HDR_NEW_FLAG)
			.local_get(l_bhops)
			.i32_const(0)
			.op(OP_I32_NE)
			.i32_store(0);
		ctx.cb
			.i32_const(HDR_NEW_TARGET)
			.local_get(l_callee)
			.i64_store(0);
		ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_inst).i64_store(0);
		ctx.cb.local_get(l_callee);
		if let Some(l_dargc) = l_dyn_argc {
			ctx.cb.local_get(l_dargc);
		} else {
			ctx.cb.i32_const(total_argc as i32);
		}
		for i in 0..MAX_CLOSURE_ARGS {
			if i < argc {
				ctx.cb.local_get(arg_locals[i]);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
		}
		ctx.cb.call(self.fn_call_closure).local_set(l_ret);
		ctx.cb
			.i32_const(HDR_NEW_FLAG)
			.local_get(l_prev_new_flag)
			.i32_store(0);
		ctx.cb
			.i32_const(HDR_NEW_TARGET)
			.local_get(l_prev_new_target)
			.i64_store(0);
		if let Some(l_prev) = l_prev_ovf {
			ctx.cb.i32_const(HDR_OVERFLOW_ARGS).local_get(l_prev).i32_store(0);
		}
		self.emit_check_exc_void(ctx);

		// If constructor returned an object/array/closure/dom/bigint/arraybuf/ta, return it; else l_inst
		ctx.cb
			.local_get(l_ret)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_GE_U)
			.local_get(l_ret)
			.extract_tag_hi()
			.i32_const(TAG_HI_TA)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_I64);
		ctx.cb.local_get(l_ret);
		ctx.cb.else_();
		ctx.cb.local_get(l_inst);
		ctx.cb.end();

		ctx.cb.else_();
		// Non-closure constructor (host builtin e.g. `new g.TextEncoder()`, `new Uint8Array(n)`):
		// try host global_call if callee has a static name, else return a fresh object.
		let host_name = match &new_e.callee {
			Expression::Identifier(id) => Some(id.name.as_str()),
			Expression::StaticMemberExpression(me) => Some(me.property.name.as_str()),
			Expression::ComputedMemberExpression(me) => match &me.expression {
				Expression::StringLiteral(lit) => lit.value.as_str(),
				_ => None,
			},
			_ => None,
		};
		if let Some(name) = host_name {
			let str_ptr = self.intern_string(name);
			let byte_len = name.len() as i32;
			ctx.cb
				.i32_const((str_ptr + 8) as i32)
				.i32_const(byte_len);
			if !arg_locals.is_empty() {
				ctx.cb.local_get(arg_locals[0]);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			if arg_locals.len() >= 2 {
				ctx.cb.local_get(arg_locals[1]);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.call(IMP_GLOBAL_CALL).local_set(l_ret);
			ctx.cb
				.local_get(l_ret)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.if_(T_I64);
			ctx.cb.i32_const(4).call(self.fn_new_obj);
			ctx.cb.else_();
			ctx.cb.local_get(l_ret);
			ctx.cb.end();
		} else {
			ctx.cb.i32_const(4).call(self.fn_new_obj);
		}
		ctx.block_depth -= 1;
		ctx.cb.end();
		ctx.block_depth -= 1;
		ctx.cb.end();
		Ok(ExprRepr::BoxedI64)
	}

	fn emit_global_call_by_name(
		&mut self,
		name: &str,
		args: &'a [Argument<'a>],
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		let str_ptr = self.intern_string(name);
		let byte_len = name.len() as i32;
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

		// If the global holds a JS closure (e.g. `g.onmessage = fn` from another eval),
		// invoke it via `__call_closure`; otherwise dispatch to host `IMP_GLOBAL_CALL`.
		let l_callee = ctx.cb.add_local(T_I64);
		ctx.cb
			.i32_const((str_ptr + 8) as i32)
			.i32_const(byte_len)
			.call(IMP_GLOBAL_GET)
			.local_tee(l_callee);
		let l_callee_tag = ctx.cb.add_local(T_I32);
		ctx.cb.extract_tag_hi().local_tee(l_callee_tag);
		ctx.cb.i32_const(TAG_HI_CLOSURE).op(OP_I32_EQ).if_(T_I32);
		ctx.cb.i32_const(1);
		ctx.cb.else_();
		ctx.cb
			.local_get(l_callee_tag)
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_I32);
		ctx.cb
			.local_get(l_callee)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_EQ);
		ctx.cb.else_().i32_const(0).end();
		ctx.cb.end();
		ctx.cb.if_(T_I64);
		ctx.cb.local_get(l_callee).i32_const(argc as i32);
		for i in 0..MAX_CLOSURE_ARGS {
			if i < argc {
				ctx.cb.local_get(arg_locals[i]);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
		}
		ctx.cb.call(self.fn_call_closure);
		ctx.block_depth += 1;
		self.emit_check_exc_i64(ctx);
		ctx.block_depth -= 1;
		ctx.cb.else_();
		if arg_locals.len() > 2 {
			// Pack 3+ arg host calls via "__rw_call_n" so IMP_GLOBAL_CALL keeps its
			// 4-arg ABI while delivering every argument to host_global_call_n.
			let l_arr = ctx.cb.add_local(T_I64);
			ctx.cb
				.i32_const(arg_locals.len() as i32)
				.call(self.fn_new_arr)
				.local_set(l_arr);
			for &l_a in &arg_locals {
				ctx.cb
					.local_get(l_arr)
					.local_get(l_a)
					.call(self.fn_arr_push)
					.op(OP_DROP);
			}
			let call_n_ptr = self.intern_string("__rw_call_n");
			ctx.cb
				.i32_const((call_n_ptr + 8) as i32)
				.i32_const("__rw_call_n".len() as i32)
				.i32_const(str_ptr as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.local_get(l_arr)
				.call(IMP_GLOBAL_CALL);
		} else {
			ctx.cb
				.i32_const((str_ptr + 8) as i32)
				.i32_const(byte_len);
			if !arg_locals.is_empty() {
				ctx.cb.local_get(arg_locals[0]);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			if arg_locals.len() >= 2 {
				ctx.cb.local_get(arg_locals[1]);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.call(IMP_GLOBAL_CALL);
		}
		ctx.cb.end();
		Ok(())
	}

	fn emit_call_repr(
		&mut self,
		call: &'a CallExpression<'a>,
		ctx: &mut EmitCtx,
	) -> Result<ExprRepr, String> {
		let args = &call.arguments;

		// Annex B call-expression assignment target sentinel:
		// `f() = x`, `f() += x`, `f()++`, `--f()`, `for (f() in/of o)` compile
		// cleanly and throw ReferenceError at runtime when reached after
		// evaluating `f()`.
		if let Expression::Identifier(id) = &call.callee
			&& id.name.as_str() == ANNEX_B_REF_ERR_SENTINEL
			&& args.len() == 1
			&& let Some(arg_expr) = args[0].as_expression()
		{
			self.emit_expr(arg_expr, ctx)?;
			ctx.cb.op(OP_DROP);
			let msg_ptr = self.intern_string("Invalid left-hand side in assignment");
			ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			ctx.cb
				.i32_const(HDR_EXC_VAL)
				.i32_const(BUILTIN_SLOT_REFERENCE_ERROR)
				.i32_const(msg_ptr as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.i64_store(0);
			ctx.cb.i32_const(HDR_EXC_LOC).i32_const(0).i32_store(0);
			self.emit_exc_unwind(ctx);
			ctx.cb.i64_const(VAL_UNDEF);
			return Ok(ExprRepr::BoxedI64);
		}

		// Step 7: Small-function inlining for non-recursive single-return leaf helpers
		if ctx.inline_params.is_empty()
			&& ctx.cur_lex_scope.is_none()
			&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			&& let Expression::Identifier(id) = &call.callee
			&& let Some(&child_idx) = self
				.inlineable_fns
				.get(&ctx.plan_idx)
				.and_then(|m| m.get(id.name.as_str()))
		{
			let ret_expr = match self.fn_bodies_ast[child_idx] {
				FnBodyRef::Expr(e) => Some(e),
				FnBodyRef::Stmts(stmts) if stmts.len() == 1 => {
					if let Statement::ReturnStatement(r) = &stmts[0] {
						r.argument.as_ref()
					} else {
						None
					}
				}
				_ => None,
			};
			if let Some(body_expr) = ret_expr {
				let param_names = self.plans[child_idx].params.clone();
				let mut bound = HashMap::with_capacity(param_names.len());
				for (i, pname) in param_names.iter().enumerate() {
					if let Some(arg_expr) = args.get(i).and_then(|a| a.as_expression()) {
						let r = self.emit_expr_repr(arg_expr, ctx)?;
						let ty = match r {
							ExprRepr::UnboxedI32 | ExprRepr::BoolI32 => T_I32,
							ExprRepr::UnboxedF64 => T_F64,
							ExprRepr::BoxedI64 => T_I64,
						};
						let l = ctx.cb.add_local(ty);
						ctx.cb.local_set(l);
						bound.insert(pname.clone(), (r, l));
					} else {
						let l = ctx.cb.add_local(T_I64);
						ctx.cb.i64_const(VAL_UNDEF).local_set(l);
						bound.insert(pname.clone(), (ExprRepr::BoxedI64, l));
					}
				}
				for extra in args.iter().skip(param_names.len()) {
					if let Some(e) = extra.as_expression() {
						self.emit_expr_repr(e, ctx)?;
						ctx.cb.op(OP_DROP);
					}
				}
				let prev_inline = std::mem::replace(&mut ctx.inline_params, bound);
				let res = self.emit_expr_repr(body_expr, ctx);
				ctx.inline_params = prev_inline;
				return res;
			}
		}

		// Update current shadow stack frame to exact call-site location
		let call_loc_idx = self.record_location(ctx.plan_idx, call.span);
		ctx.cb
			.i32_const(call_loc_idx as i32)
			.call(self.fn_set_frame_loc);

		// Member calls: document.*, el.*, arr.push, console.log, Math.*, window.*
		// Match both dot notation (`obj.prop(...)`) and constant bracket notation (`obj["prop"](...)`).
		let member_call: Option<(&Expression<'a>, &str)> = match &call.callee {
			Expression::StaticMemberExpression(me) => Some((&me.object, me.property.name.as_str())),
			Expression::ComputedMemberExpression(me) => match &me.expression {
				Expression::StringLiteral(lit) => lit.value.as_str().map(|s| (&me.object, s)),
				_ => None,
			},
			_ => None,
		};
		if let Some((obj_node, prop_name)) = member_call {

			if let Some(repr) = self.emit_w3_call_dispatch(obj_node, prop_name, args, ctx)? {
				return Ok(repr);
			}

			// window.fn(...) / globalThis.fn(...)
			if self.is_global_container(obj_node, ctx) {
				if let Some(repr) =
					self.emit_w3_global_call_dispatch_inner(prop_name, args, ctx)?
				{
					return Ok(repr);
				}
				self.emit_global_call_by_name(prop_name, args, ctx)?;
				return Ok(ExprRepr::BoxedI64);
			}

			// console.log(...args)
			if matches!(obj_node, Expression::Identifier(id) if id.name.as_str() == "console")
				&& prop_name == "log"
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				if args.is_empty() {
					ctx.cb
						.i32_const((self.str_empty + 8) as i32)
						.i32_const(0)
						.call(IMP_LOG);
					ctx.cb.i64_const(VAL_UNDEF);
					return Ok(ExprRepr::BoxedI64);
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
				return Ok(ExprRepr::BoxedI64);
			}

			// Math.*
			if matches!(obj_node, Expression::Identifier(id) if id.name.as_str() == "Math")
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				if matches!(prop_name, "floor" | "ceil" | "abs" | "sqrt") && !args.is_empty() {
					if let Some(a0) = args[0].as_expression() {
						self.emit_expr_f64(a0, ctx)?;
					} else {
						ctx.cb.f64_const(f64::NAN);
					}
					let op = match prop_name {
						"floor" => OP_F64_FLOOR,
						"ceil" => OP_F64_CEIL,
						"abs" => OP_F64_ABS,
						_ => OP_F64_SQRT,
					};
					ctx.cb.op(op);
					return Ok(ExprRepr::UnboxedF64);
				}
				if matches!(prop_name, "min" | "max") && args.len() >= 2 {
					if let Some(a0) = args[0].as_expression() {
						self.emit_expr_f64(a0, ctx)?;
					} else {
						ctx.cb.f64_const(f64::NAN);
					}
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
							self.emit_expr_f64(e, ctx)?;
						} else {
							ctx.cb.f64_const(f64::NAN);
						}
						ctx.cb.op(op).local_set(l_acc);
					}
					ctx.cb.local_get(l_acc);
					return Ok(ExprRepr::UnboxedF64);
				}
			}

			// DOM fast-paths: only intercept when receiver is a native TAG_HI_DOM node.
			// User/virtual DOM objects (e.g. VirtualDocument, VirtualElement) are TAG_HI_OBJ
			// and must dispatch through fn_obj_get + fn_call_closure with all args preserved.
			if matches!(
				prop_name,
				"getElementById"
					| "createElement" | "appendChild"
					| "addEventListener" | "setAttribute"
					| "getAttribute"
			) && args.len() <= MAX_CLOSURE_ARGS
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
				&& ((matches!(prop_name, "addEventListener" | "setAttribute") && args.len() >= 2)
					|| (!matches!(prop_name, "addEventListener" | "setAttribute")
						&& !args.is_empty()))
			{
				let l_recv = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_recv);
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

				ctx.cb
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_DOM)
					.op(OP_I32_EQ)
					.if_(T_I64);
				ctx.block_depth += 1;

				match prop_name {
					"getElementById" | "createElement" => {
						let l_str = ctx.cb.add_local(T_I32);
						let l_node_id = ctx.cb.add_local(T_I32);
						let imp = if prop_name == "getElementById" {
							IMP_VDOM_GET_BY_ID
						} else {
							IMP_VDOM_CREATE_EL
						};
						ctx.cb
							.local_get(arg_locals[0])
							.call(self.fn_to_str)
							.local_tee(l_str);
						ctx.cb
							.i32_const(8)
							.op(OP_I32_ADD)
							.local_get(l_str)
							.i32_load(4)
							.call(imp)
							.local_tee(l_node_id);
						ctx.cb.op(OP_I32_EQZ).if_(T_I64);
						ctx.block_depth += 1;
						ctx.cb.i64_const(VAL_NULL);
						ctx.cb.else_();
						ctx.cb.local_get(l_node_id).box_tag_from_payload(TAG_HI_DOM);
						ctx.block_depth -= 1;
						ctx.cb.end();
					}
					"appendChild" => {
						let l_child = arg_locals[0];
						ctx.cb
							.local_get(l_child)
							.extract_tag_hi()
							.i32_const(TAG_HI_DOM)
							.op(OP_I32_EQ)
							.if_(T_VOID);
						ctx.cb
							.local_get(l_recv)
							.op(OP_I32_WRAP_I64)
							.local_get(l_child)
							.op(OP_I32_WRAP_I64)
							.call(IMP_VDOM_APPEND_CHILD)
							.op(OP_DROP);
						ctx.cb.end();
						ctx.cb.local_get(l_child);
					}
					"addEventListener" => {
						let l_type_str = ctx.cb.add_local(T_I32);
						let l_fn = arg_locals[1];
						ctx.cb
							.local_get(l_fn)
							.extract_tag_hi()
							.i32_const(TAG_HI_CLOSURE)
							.op(OP_I32_EQ)
							.if_(T_VOID);
						ctx.cb
							.local_get(arg_locals[0])
							.call(self.fn_to_str)
							.local_set(l_type_str);
						ctx.cb
							.local_get(l_recv)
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
					}
					"setAttribute" => {
						let l_name_str = ctx.cb.add_local(T_I32);
						let l_val_str = ctx.cb.add_local(T_I32);
						ctx.cb
							.local_get(arg_locals[0])
							.call(self.fn_to_str)
							.local_set(l_name_str);
						ctx.cb
							.local_get(arg_locals[1])
							.call(self.fn_to_str)
							.local_set(l_val_str);
						ctx.cb
							.local_get(l_recv)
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
						ctx.cb.i64_const(VAL_UNDEF);
					}
					"getAttribute" => {
						let l_name_str = ctx.cb.add_local(T_I32);
						let l_len = ctx.cb.add_local(T_I32);
						let l_str = ctx.cb.add_local(T_I32);
						ctx.cb
							.local_get(arg_locals[0])
							.call(self.fn_to_str)
							.local_set(l_name_str);
						ctx.cb
							.local_get(l_recv)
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
							.local_get(l_recv)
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
					}
					_ => unreachable!(),
				}

				ctx.cb.else_();
				let key_ptr = self.intern_string(prop_name);
				let l_callee = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
				ctx.cb
					.local_get(l_recv)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_callee);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
				ctx.cb.local_get(l_callee).i32_const(argc as i32);
				for i in 0..MAX_CLOSURE_ARGS {
					if i < argc {
						ctx.cb.local_get(arg_locals[i]);
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
				}
				ctx.cb.call(self.fn_call_closure);
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(ExprRepr::BoxedI64);
			}

			// String.fromCharCode(...codes)
			if matches!(obj_node, Expression::Identifier(id) if id.name.as_str() == "String")
				&& prop_name == "fromCharCode"
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				if args.is_empty() {
					ctx.cb
						.i32_const(self.str_empty as i32)
						.box_tag_from_payload(TAG_HI_STR);
					return Ok(ExprRepr::BoxedI64);
				}
				let l_acc = ctx.cb.add_local(T_I32);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr_i32(a0, ctx)?;
				} else {
					ctx.cb.i32_const(0);
				}
				ctx.cb.call(self.fn_str_from_char_code).local_set(l_acc);
				for arg in args.iter().skip(1) {
					if let Some(e) = arg.as_expression() {
						self.emit_expr_i32(e, ctx)?;
					} else {
						ctx.cb.i32_const(0);
					}
					ctx.cb
						.call(self.fn_str_from_char_code)
						.local_set(ctx.l_tmp_i32);
					ctx.cb
						.local_get(l_acc)
						.local_get(ctx.l_tmp_i32)
						.call(self.fn_str_concat)
						.local_set(l_acc);
				}
				ctx.cb.local_get(l_acc).box_tag_from_payload(TAG_HI_STR);
				return Ok(ExprRepr::BoxedI64);
			}

			// Object.keys / Object.entries / Object.assign
			if let Expression::Identifier(id) = obj_node
				&& id.name.as_str() == "Object"
				&& self.resolve_var_ctx(ctx, "Object").is_none()
			{
				if prop_name == "keys" {
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.stdlib.fn_obj_keys);
					self.emit_check_exc_i64(ctx);
					return Ok(ExprRepr::BoxedI64);
				}
				if prop_name == "entries" {
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.stdlib.fn_obj_entries);
					self.emit_check_exc_i64(ctx);
					return Ok(ExprRepr::BoxedI64);
				}
				if prop_name == "assign" {
					let l_target = ctx.cb.add_local(T_I64);
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.local_set(l_target);
					for src_arg in args.iter().skip(1) {
						if let Some(e) = src_arg.as_expression() {
							ctx.cb.local_get(l_target);
							self.emit_expr(e, ctx)?;
							ctx.cb.call(self.stdlib.fn_obj_assign_one);
						}
					}
					ctx.cb.local_get(l_target);
					return Ok(ExprRepr::BoxedI64);
				}
			}

			// Array.isArray(x)
			if let Expression::Identifier(id) = obj_node
				&& id.name.as_str() == "Array"
				&& prop_name == "isArray"
				&& self.resolve_var_ctx(ctx, "Array").is_none()
			{
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
					ctx.cb.call(self.stdlib.fn_is_array);
				} else {
					ctx.cb.i32_const(0);
				}
				return Ok(ExprRepr::BoolI32);
			}

			// Number.isInteger(x)
			if let Expression::Identifier(id) = obj_node
				&& id.name.as_str() == "Number"
				&& prop_name == "isInteger"
				&& self.resolve_var_ctx(ctx, "Number").is_none()
			{
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
					ctx.cb.call(self.stdlib.fn_num_is_integer);
				} else {
					ctx.cb.i32_const(0);
				}
				return Ok(ExprRepr::BoolI32);
			}

			// JSON.stringify(x)
			if let Expression::Identifier(id) = obj_node
				&& id.name.as_str() == "JSON"
				&& prop_name == "stringify"
				&& self.resolve_var_ctx(ctx, "JSON").is_none()
			{
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.stdlib.fn_json_stringify_val);
				return Ok(ExprRepr::BoxedI64);
			}

			// Promise static methods
			if let Expression::Identifier(id) = obj_node
				&& id.name.as_str() == "Promise"
				&& self.resolve_var_ctx(ctx, "Promise").is_none()
			{
				let target_fn = match prop_name {
					"resolve" => Some(self.stdlib.fn_promise_resolve),
					"reject" => Some(self.stdlib.fn_promise_reject),
					"all" => Some(self.stdlib.fn_promise_all),
					"allSettled" => Some(self.stdlib.fn_promise_all_settled),
					"race" => Some(self.stdlib.fn_promise_race),
					"any" => Some(self.stdlib.fn_promise_any),
					_ => None,
				};
				if let Some(fidx) = target_fn {
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(fidx);
					return Ok(ExprRepr::BoxedI64);
				}
			}

			// ArrayBuffer.isView(x)
			if matches!(obj_node, Expression::Identifier(id) if id.name.as_str() == "ArrayBuffer")
				&& prop_name == "isView"
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
					ctx.cb
						.extract_tag_hi()
						.i32_const(TAG_HI_TA)
						.op(OP_I32_EQ);
				} else {
					ctx.cb.i32_const(0);
				}
				return Ok(ExprRepr::BoolI32);
			}

			// TypedArray / ArrayBuffer / Array: .subarray(begin, end)
			if prop_name == "subarray"
				&& args.len() <= 2
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				let l_recv = ctx.cb.add_local(T_I64);
				let l_b = ctx.cb.add_local(T_I64);
				let l_e = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_recv);
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_b);
				if let Some(a1) = args.get(1).and_then(|a| a.as_expression()) {
					self.emit_expr(a1, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_e);
				ctx.cb
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_TA)
					.op(OP_I32_EQ)
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARRAYBUF)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARR)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.if_(T_I64);
				ctx.cb
					.local_get(l_recv)
					.local_get(l_b)
					.local_get(l_e)
					.call(self.fn_ta_subarray);
				ctx.cb.else_();
				let key_ptr = self.intern_string("subarray");
				let l_callee = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
				ctx.cb
					.local_get(l_recv)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_callee);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
				ctx.cb
					.local_get(l_callee)
					.i32_const(args.len().min(2) as i32)
					.local_get(l_b)
					.local_get(l_e)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure);
				ctx.block_depth += 1;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(ExprRepr::BoxedI64);
			}

			// TypedArray / ArrayBuffer / Array: .slice(begin, end)
			if prop_name == "slice"
				&& args.len() <= 2
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				let l_recv = ctx.cb.add_local(T_I64);
				let l_b = ctx.cb.add_local(T_I64);
				let l_e = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_recv);
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_b);
				if let Some(a1) = args.get(1).and_then(|a| a.as_expression()) {
					self.emit_expr(a1, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_e);
				// Fast-path TAG_HI_TA / TAG_HI_ARRAYBUF / TAG_HI_ARR / TAG_HI_STR;
				// fall through to closure method if receiver is a user object.
				ctx.cb
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_TA)
					.op(OP_I32_EQ)
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARRAYBUF)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARR)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.if_(T_I64);
				ctx.cb
					.local_get(l_recv)
					.local_get(l_b)
					.local_get(l_e)
					.call(self.fn_ta_slice);
				ctx.cb.else_();
				ctx.cb
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_STR)
					.op(OP_I32_EQ)
					.if_(T_I64);
				ctx.cb
					.local_get(l_recv)
					.local_get(l_b)
					.local_get(l_e)
					.call(self.fn_str_slice_u16);
				ctx.cb.else_();
				let key_ptr = self.intern_string("slice");
				let l_callee = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_recv)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_callee);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
				ctx.cb
					.local_get(l_callee)
					.i32_const(args.len().min(2) as i32)
					.local_get(l_b)
					.local_get(l_e)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure);
				ctx.block_depth += 2;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 2;
				ctx.cb.end();
				ctx.cb.end();
				return Ok(ExprRepr::BoxedI64);
			}

			// String.prototype.* and RegExp.prototype.test and Map.prototype.* and MapIterator.prototype.next
			if matches!(
				prop_name,
				"match"
					| "test" | "replace"
					| "split" | "toLowerCase"
					| "toUpperCase" | "startsWith"
					| "endsWith" | "indexOf"
					| "lastIndexOf" | "charCodeAt"
					| "get" | "has"
					| "delete" | "clear"
					| "entries" | "keys"
					| "values" | "forEach"
					| "next" | "join"
					| "pop" | "then"
					| "catch" | "finally"
					| "exec" | "add"
					| "getTime" | "getTimezoneOffset" | "toISOString" | "toJSON"
					| "toDateString" | "toUTCString" | "toGMTString" | "setTime"
					| "getYear" | "setYear"
					| "getFullYear" | "getMonth" | "getDate" | "getDay"
					| "getHours" | "getMinutes" | "getSeconds" | "getMilliseconds"
					| "getUTCFullYear" | "getUTCMonth" | "getUTCDate" | "getUTCDay"
					| "getUTCHours" | "getUTCMinutes" | "getUTCSeconds" | "getUTCMilliseconds"
					| "setFullYear" | "setMonth" | "setDate"
					| "setHours" | "setMinutes" | "setSeconds" | "setMilliseconds"
					| "setUTCFullYear" | "setUTCMonth" | "setUTCDate"
					| "setUTCHours" | "setUTCMinutes" | "setUTCSeconds" | "setUTCMilliseconds"
			) && args.len() <= MAX_CLOSURE_ARGS
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				let l_recv = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_recv);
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
				let l_a0 = arg_locals.first().copied();
				let l_a1 = arg_locals.get(1).copied();
				let l_a2 = arg_locals.get(2).copied();
				let l_a3 = arg_locals.get(3).copied();
				let emit_a = |cb: &mut CodeBuilder, l: Option<u32>| {
					if let Some(idx) = l {
						cb.local_get(idx);
					} else {
						cb.i64_const(VAL_UNDEF);
					}
				};
				let is_str_method = matches!(
					prop_name,
					"match"
						| "replace" | "split"
						| "toLowerCase" | "toUpperCase"
						| "startsWith" | "endsWith"
						| "indexOf" | "lastIndexOf"
						| "charCodeAt"
				);
				let is_map_method = matches!(
					prop_name,
					"get" | "has" | "delete" | "clear" | "entries" | "keys" | "values" | "forEach"
				);
				if is_str_method {
					ctx.cb
						.local_get(l_recv)
						.extract_tag_hi()
						.i32_const(TAG_HI_STR)
						.op(OP_I32_EQ)
						.if_(T_I64);
					match prop_name {
						"match" => {
							ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
							emit_a(&mut ctx.cb, l_a0);
							ctx.cb.call(self.stdlib.fn_str_match);
						}
						"replace" => {
							ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
							emit_a(&mut ctx.cb, l_a0);
							emit_a(&mut ctx.cb, l_a1);
							ctx.cb
								.call(self.stdlib.fn_str_replace)
								.box_tag_from_payload(TAG_HI_STR);
						}
						"split" => {
							ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
							emit_a(&mut ctx.cb, l_a0);
							emit_a(&mut ctx.cb, l_a1);
							ctx.cb.call(self.stdlib.fn_str_split);
						}
						"toLowerCase" | "toUpperCase" => {
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.i32_const(if prop_name == "toUpperCase" { 1 } else { 0 })
								.call(self.stdlib.fn_str_case)
								.box_tag_from_payload(TAG_HI_STR);
						}
						"startsWith" | "endsWith" => {
							ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
							emit_a(&mut ctx.cb, l_a0);
							ctx.cb.call(self.fn_to_str);
							emit_a(&mut ctx.cb, l_a1);
							ctx.cb
								.call(if prop_name == "startsWith" {
									self.stdlib.fn_str_starts_with
								} else {
									self.stdlib.fn_str_ends_with
								})
								.box_tag_from_payload(TAG_HI_BOOL);
						}
						"indexOf" | "lastIndexOf" => {
							ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
							emit_a(&mut ctx.cb, l_a0);
							ctx.cb.call(self.fn_to_str);
							emit_a(&mut ctx.cb, l_a1);
							ctx.cb
								.call(if prop_name == "indexOf" {
									self.fn_str_index_of_u16
								} else {
									self.fn_str_last_index_of_u16
								})
								.op(OP_F64_CONVERT_I32_S)
								.op(OP_I64_REINTERPRET_F64);
						}
						_ => {
							ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
							emit_a(&mut ctx.cb, l_a0);
							ctx.cb
								.call(self.fn_str_char_code_at_fast)
								.op(OP_I64_REINTERPRET_F64);
						}
					}
					ctx.cb.else_();
				} else if prop_name == "test" || prop_name == "exec" {
					ctx.cb
						.local_get(l_recv)
						.extract_tag_hi()
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.i32_load(0)
						.i32_const(HEAP_TAG_REGEXP)
						.op(OP_I32_EQ);
					ctx.cb.else_().i32_const(0).end();
					ctx.cb.if_(T_I64);
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					emit_a(&mut ctx.cb, l_a0);
					if prop_name == "test" {
						ctx.cb
							.call(self.stdlib.fn_re_test)
							.box_tag_from_payload(TAG_HI_BOOL);
					} else {
						ctx.cb.call(self.stdlib.fn_re_exec);
					}
					ctx.cb.else_();
				} else if prop_name == "add" {
					ctx.cb
						.local_get(l_recv)
						.extract_tag_hi()
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.i32_load(0)
						.i32_const(HEAP_TAG_SET)
						.op(OP_I32_EQ);
					ctx.cb.else_().i32_const(0).end();
					ctx.cb.if_(T_I64);
					ctx.cb.local_get(l_recv);
					emit_a(&mut ctx.cb, l_a0);
					ctx.cb.call(self.stdlib.fn_set_add);
					ctx.cb.else_();
				} else if is_map_method {
					let l_htag = ctx.cb.add_local(T_I32);
					ctx.cb
						.local_get(l_recv)
						.extract_tag_hi()
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.i32_load(0)
						.local_tee(l_htag)
						.i32_const(HEAP_TAG_MAP)
						.op(OP_I32_EQ);
					if prop_name != "get" {
						ctx.cb
							.local_get(l_htag)
							.i32_const(HEAP_TAG_SET)
							.op(OP_I32_EQ)
							.op(OP_I32_OR);
					}
					ctx.cb.else_().i32_const(0).end();
					ctx.cb.if_(T_I64);
					if prop_name == "get" {
						ctx.cb.local_get(l_recv);
						emit_a(&mut ctx.cb, l_a0);
						ctx.cb.call(self.stdlib.fn_map_get);
					} else {
						ctx.cb
							.local_get(l_htag)
							.i32_const(HEAP_TAG_MAP)
							.op(OP_I32_EQ)
							.if_(T_I64);
						match prop_name {
							"has" => {
								ctx.cb.local_get(l_recv);
								emit_a(&mut ctx.cb, l_a0);
								ctx.cb
									.call(self.stdlib.fn_map_has)
									.box_tag_from_payload(TAG_HI_BOOL);
							}
							"delete" => {
								ctx.cb.local_get(l_recv);
								emit_a(&mut ctx.cb, l_a0);
								ctx.cb
									.call(self.stdlib.fn_map_delete)
									.box_tag_from_payload(TAG_HI_BOOL);
							}
							"clear" => {
								ctx.cb
									.local_get(l_recv)
									.call(self.stdlib.fn_map_clear)
									.i64_const(VAL_UNDEF);
							}
							"entries" => {
								ctx.cb
									.local_get(l_recv)
									.call(self.stdlib.fn_map_entries_arr)
									.call(self.stdlib.fn_new_iter);
							}
							"keys" => {
								ctx.cb
									.local_get(l_recv)
									.call(self.stdlib.fn_map_keys_arr)
									.call(self.stdlib.fn_new_iter);
							}
							"values" => {
								ctx.cb
									.local_get(l_recv)
									.call(self.stdlib.fn_map_values_arr)
									.call(self.stdlib.fn_new_iter);
							}
							_ => {
								ctx.cb.local_get(l_recv);
								emit_a(&mut ctx.cb, l_a0);
								emit_a(&mut ctx.cb, l_a1);
								ctx.cb
									.call(self.stdlib.fn_map_foreach)
									.i64_const(VAL_UNDEF);
							}
						}
						ctx.cb.else_();
						match prop_name {
							"has" => {
								ctx.cb.local_get(l_recv);
								emit_a(&mut ctx.cb, l_a0);
								ctx.cb
									.call(self.stdlib.fn_set_has)
									.box_tag_from_payload(TAG_HI_BOOL);
							}
							"delete" => {
								ctx.cb.local_get(l_recv);
								emit_a(&mut ctx.cb, l_a0);
								ctx.cb
									.call(self.stdlib.fn_set_delete)
									.box_tag_from_payload(TAG_HI_BOOL);
							}
							"clear" => {
								ctx.cb
									.local_get(l_recv)
									.call(self.stdlib.fn_set_clear)
									.i64_const(VAL_UNDEF);
							}
							"entries" => {
								ctx.cb
									.local_get(l_recv)
									.call(self.stdlib.fn_set_entries_arr)
									.call(self.stdlib.fn_new_iter);
							}
							"keys" => {
								ctx.cb
									.local_get(l_recv)
									.call(self.stdlib.fn_set_keys_arr)
									.call(self.stdlib.fn_new_iter);
							}
							"values" => {
								ctx.cb
									.local_get(l_recv)
									.call(self.stdlib.fn_set_values_arr)
									.call(self.stdlib.fn_new_iter);
							}
							_ => {
								ctx.cb.local_get(l_recv);
								emit_a(&mut ctx.cb, l_a0);
								emit_a(&mut ctx.cb, l_a1);
								ctx.cb
									.call(self.stdlib.fn_set_foreach)
									.i64_const(VAL_UNDEF);
							}
						}
						ctx.cb.end();
					}
					ctx.cb.else_();
				} else if matches!(
					prop_name,
					"getTime"
						| "getTimezoneOffset" | "toISOString" | "toJSON"
						| "toDateString" | "toUTCString" | "toGMTString" | "setTime"
						| "getYear" | "setYear"
						| "getFullYear" | "getMonth" | "getDate" | "getDay"
						| "getHours" | "getMinutes" | "getSeconds" | "getMilliseconds"
						| "getUTCFullYear" | "getUTCMonth" | "getUTCDate" | "getUTCDay"
						| "getUTCHours" | "getUTCMinutes" | "getUTCSeconds" | "getUTCMilliseconds"
						| "setFullYear" | "setMonth" | "setDate"
						| "setHours" | "setMinutes" | "setSeconds" | "setMilliseconds"
						| "setUTCFullYear" | "setUTCMonth" | "setUTCDate"
						| "setUTCHours" | "setUTCMinutes" | "setUTCSeconds" | "setUTCMilliseconds"
				) {
					ctx.cb
						.local_get(l_recv)
						.extract_tag_hi()
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.i32_load(0)
						.i32_const(HEAP_TAG_DATE)
						.op(OP_I32_EQ);
					ctx.cb.else_().i32_const(0).end();
					ctx.cb.if_(T_I64);
					match prop_name {
						"getTime" => {
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.i64_load(16);
						}
						"getTimezoneOffset" => {
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.i64_load(16)
								.op(OP_F64_REINTERPRET_I64)
								.call(self.stdlib.fn_date_tz_offset)
								.op(OP_F64_CONVERT_I32_S)
								.op(OP_I64_REINTERPRET_F64);
						}
						"toISOString" => {
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.call(self.stdlib.fn_date_to_iso_string)
								.box_tag_from_payload(TAG_HI_STR);
						}
						"toJSON" => {
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.call(self.stdlib.fn_date_to_json);
						}
						"toDateString" => {
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.call(self.stdlib.fn_date_to_date_string)
								.box_tag_from_payload(TAG_HI_STR);
						}
						"toUTCString" | "toGMTString" => {
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.call(self.stdlib.fn_date_to_utc_string)
								.box_tag_from_payload(TAG_HI_STR);
						}
						"getYear" => {
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.i32_const(0)
								.i32_const(0)
								.call(self.stdlib.fn_date_get_part)
								.f64_const(1900.0)
								.op(OP_F64_SUB)
								.op(OP_I64_REINTERPRET_F64);
						}
						"setYear" => {
							let l_ptr = ctx.cb.add_local(T_I32);
							let l_y = ctx.cb.add_local(T_F64);
							let l_t = ctx.cb.add_local(T_F64);
							let l_ms = ctx.cb.add_local(T_F64);
							ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64).local_set(l_ptr);
							emit_a(&mut ctx.cb, l_a0);
							ctx.cb.call(self.fn_to_f64).local_set(l_y);
							ctx.cb.local_get(l_y).local_get(l_y).op(OP_F64_NE).if_(T_I64);
							ctx.cb
								.local_get(l_ptr)
								.f64_const(f64::NAN)
								.op(OP_I64_REINTERPRET_F64)
								.i64_store(16);
							ctx.cb.f64_const(f64::NAN).op(OP_I64_REINTERPRET_F64);
							ctx.cb.else_();
							ctx.cb
								.local_get(l_y)
								.op(OP_F64_TRUNC)
								.local_tee(l_t)
								.f64_const(0.0)
								.op(OP_F64_GE)
								.local_get(l_t)
								.f64_const(99.0)
								.op(OP_F64_LE)
								.op(OP_I32_AND)
								.if_(T_VOID);
							ctx.cb
								.local_get(l_t)
								.f64_const(1900.0)
								.op(OP_F64_ADD)
								.local_set(l_y);
							ctx.cb.end();
							ctx.cb
								.local_get(l_ptr)
								.i64_load(16)
								.op(OP_F64_REINTERPRET_I64)
								.local_tee(l_ms)
								.local_get(l_ms)
								.op(OP_F64_NE)
								.if_(T_VOID);
							ctx.cb
								.local_get(l_ptr)
								.f64_const(0.0)
								.op(OP_I64_REINTERPRET_F64)
								.i64_store(16);
							ctx.cb.end();
							ctx.cb
								.local_get(l_ptr)
								.i32_const(1)
								.i32_const(0)
								.local_get(l_y)
								.op(OP_I64_REINTERPRET_F64)
								.i64_const(VAL_UNDEF)
								.i64_const(VAL_UNDEF)
								.i64_const(VAL_UNDEF)
								.i32_const(0)
								.call(self.stdlib.fn_date_set_part)
								.op(OP_I64_REINTERPRET_F64);
							ctx.cb.end();
						}
						"setTime" => {
							ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
							emit_a(&mut ctx.cb, l_a0);
							ctx.cb
								.call(self.stdlib.fn_date_set_time)
								.op(OP_I64_REINTERPRET_F64);
						}
						other
							if matches!(
								other,
								"setFullYear"
									| "setMonth" | "setDate"
									| "setHours" | "setMinutes"
									| "setSeconds" | "setMilliseconds"
									| "setUTCFullYear" | "setUTCMonth"
									| "setUTCDate" | "setUTCHours"
									| "setUTCMinutes" | "setUTCSeconds"
									| "setUTCMilliseconds"
							) =>
						{
							let (part, utc) = match other {
								"setFullYear" => (0, 0),
								"setMonth" => (1, 0),
								"setDate" => (2, 0),
								"setHours" => (4, 0),
								"setMinutes" => (5, 0),
								"setSeconds" => (6, 0),
								"setMilliseconds" => (7, 0),
								"setUTCFullYear" => (0, 1),
								"setUTCMonth" => (1, 1),
								"setUTCDate" => (2, 1),
								"setUTCHours" => (4, 1),
								"setUTCMinutes" => (5, 1),
								"setUTCSeconds" => (6, 1),
								_ => (7, 1),
							};
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.i32_const(args.len().min(4) as i32)
								.i32_const(part);
							emit_a(&mut ctx.cb, l_a0);
							emit_a(&mut ctx.cb, l_a1);
							emit_a(&mut ctx.cb, l_a2);
							emit_a(&mut ctx.cb, l_a3);
							ctx.cb
								.i32_const(utc)
								.call(self.stdlib.fn_date_set_part)
								.op(OP_I64_REINTERPRET_F64);
						}
						other => {
							let (part, utc) = match other {
								"getFullYear" => (0, 0),
								"getMonth" => (1, 0),
								"getDate" => (2, 0),
								"getDay" => (3, 0),
								"getHours" => (4, 0),
								"getMinutes" => (5, 0),
								"getSeconds" => (6, 0),
								"getMilliseconds" => (7, 0),
								"getUTCFullYear" => (0, 1),
								"getUTCMonth" => (1, 1),
								"getUTCDate" => (2, 1),
								"getUTCDay" => (3, 1),
								"getUTCHours" => (4, 1),
								"getUTCMinutes" => (5, 1),
								"getUTCSeconds" => (6, 1),
								_ => (7, 1),
							};
							ctx.cb
								.local_get(l_recv)
								.op(OP_I32_WRAP_I64)
								.i32_const(part)
								.i32_const(utc)
								.call(self.stdlib.fn_date_get_part)
								.op(OP_I64_REINTERPRET_F64);
						}
					}
					ctx.cb.else_();
				} else if prop_name == "join" || prop_name == "pop" {
					ctx.cb
						.local_get(l_recv)
						.extract_tag_hi()
						.i32_const(TAG_HI_ARR)
						.op(OP_I32_EQ)
						.if_(T_I64);
					if prop_name == "join" {
						ctx.cb.local_get(l_recv);
						emit_a(&mut ctx.cb, l_a0);
						ctx.cb
							.call(self.stdlib.fn_arr_join)
							.box_tag_from_payload(TAG_HI_STR);
					} else {
						ctx.cb.local_get(l_recv).call(self.stdlib.fn_arr_pop);
					}
					ctx.cb.else_();
				} else if prop_name == "then" || prop_name == "catch" || prop_name == "finally" {
					ctx.cb
						.local_get(l_recv)
						.extract_tag_hi()
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.i32_load(0)
						.i32_const(HEAP_TAG_PROMISE)
						.op(OP_I32_EQ);
					ctx.cb.else_().i32_const(0).end();
					ctx.cb.if_(T_I64);
					ctx.cb.local_get(l_recv);
					emit_a(&mut ctx.cb, l_a0);
					match prop_name {
						"then" => {
							emit_a(&mut ctx.cb, l_a1);
							ctx.cb.call(self.stdlib.fn_promise_then);
						}
						"catch" => {
							ctx.cb.call(self.stdlib.fn_promise_catch);
						}
						_ => {
							ctx.cb.call(self.stdlib.fn_promise_finally);
						}
					}
					ctx.cb.else_();
				} else {
					// "next" on HEAP_TAG_ITER
					ctx.cb
						.local_get(l_recv)
						.extract_tag_hi()
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.i32_load(0)
						.i32_const(HEAP_TAG_ITER)
						.op(OP_I32_EQ);
					ctx.cb.else_().i32_const(0).end();
					ctx.cb.if_(T_I64);
					ctx.cb.local_get(l_recv).call(self.stdlib.fn_iter_next);
					ctx.cb.else_();
				}
				let key_ptr = self.intern_string(prop_name);
				if prop_name == "getTime" {
					let l_fn = ctx.cb.add_local(T_I64);
					let l_fn_tag = ctx.cb.add_local(T_I32);
					ctx.cb
						.local_get(l_recv)
						.i32_const(key_ptr as i32)
						.call(self.fn_obj_get)
						.local_tee(l_fn)
						.extract_tag_hi()
						.local_set(l_fn_tag);
					ctx.cb
						.local_get(l_fn_tag)
						.i32_const(TAG_HI_CLOSURE)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb.i32_const(1);
					ctx.cb.else_();
					ctx.cb
						.local_get(l_fn_tag)
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.if_(T_I32);
					ctx.cb
						.local_get(l_fn)
						.op(OP_I32_WRAP_I64)
						.i32_load(0)
						.i32_const(HEAP_TAG_PROXY)
						.op(OP_I32_EQ);
					ctx.cb.else_().i32_const(0).end();
					ctx.cb.end();
					ctx.cb.if_(T_I64);
					ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
					ctx.cb.local_get(l_fn).i32_const(argc as i32);
					for i in 0..MAX_CLOSURE_ARGS {
						if i < argc {
							ctx.cb.local_get(arg_locals[i]);
						} else {
							ctx.cb.i64_const(VAL_UNDEF);
						}
					}
					ctx.cb.call(self.fn_call_closure);
					ctx.cb.else_();
					ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
					ctx.cb
						.i32_const(HDR_EXC_VAL)
						.i32_const(BUILTIN_SLOT_TYPE_ERROR)
						.i32_const(self.stdlib.str_err_not_fn as i32)
						.box_tag_from_payload(TAG_HI_STR)
						.i64_const(VAL_UNDEF)
						.call(self.stdlib.fn_new_error)
						.i64_store(0);
					ctx.cb.i64_const(VAL_UNDEF);
					ctx.cb.end();
				} else {
					let l_callee = ctx.cb.add_local(T_I64);
					ctx.cb
						.local_get(l_recv)
						.i32_const(key_ptr as i32)
						.call(self.fn_obj_get)
						.local_set(l_callee);
					ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
					ctx.cb.local_get(l_callee).i32_const(argc as i32);
					for i in 0..MAX_CLOSURE_ARGS {
						if i < argc {
							ctx.cb.local_get(arg_locals[i]);
						} else {
							ctx.cb.i64_const(VAL_UNDEF);
						}
					}
					ctx.cb.call(self.fn_call_closure);
				}
				ctx.block_depth += 1;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(ExprRepr::BoxedI64);
			}

			// TypedArray.prototype.set(source, offset) vs Map.prototype.set(k, v)
			if prop_name == "set"
				&& !args.is_empty()
				&& args.len() <= 2
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				let l_recv = ctx.cb.add_local(T_I64);
				let l_a0 = ctx.cb.add_local(T_I64);
				let l_a1 = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_recv);
				if let Some(a0) = args[0].as_expression() {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a0);
				if let Some(a1) = args.get(1).and_then(|a| a.as_expression()) {
					self.emit_expr(a1, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a1);
				ctx.cb
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_TA)
					.op(OP_I32_EQ)
					.if_(T_I64);
				ctx.cb
					.local_get(l_recv)
					.local_get(l_a0)
					.local_get(l_a1)
					.call(self.fn_ta_set);
				ctx.cb.i64_const(VAL_UNDEF);
				ctx.cb.else_();
				ctx.cb
					.local_get(l_recv)
					.extract_tag_hi()
					.i32_const(TAG_HI_OBJ)
					.op(OP_I32_EQ)
					.if_(T_I32);
				ctx.cb
					.local_get(l_recv)
					.op(OP_I32_WRAP_I64)
					.i32_load(0)
					.i32_const(HEAP_TAG_MAP)
					.op(OP_I32_EQ);
				ctx.cb.else_().i32_const(0).end();
				ctx.cb.if_(T_I64);
				ctx.cb
					.local_get(l_recv)
					.local_get(l_a0)
					.local_get(l_a1)
					.call(self.stdlib.fn_map_set);
				ctx.cb.else_();
				let key_ptr = self.intern_string("set");
				let l_callee = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_recv)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_callee);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
				ctx.cb
					.local_get(l_callee)
					.i32_const(args.len().min(2) as i32)
					.local_get(l_a0)
					.local_get(l_a1)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure);
				ctx.block_depth += 2;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 2;
				ctx.cb.end();
				ctx.cb.end();
				return Ok(ExprRepr::BoxedI64);
			}

			// DataView getters: getUint8, getInt8, getUint16, getInt16, getUint32, getInt32, getFloat32, getFloat64
			let dv_get_kind = match prop_name {
				"getUint8" => Some(TA_KIND_U8),
				"getInt8" => Some(TA_KIND_I8),
				"getUint16" => Some(TA_KIND_U16),
				"getInt16" => Some(TA_KIND_I16),
				"getUint32" => Some(TA_KIND_U32),
				"getInt32" => Some(TA_KIND_I32),
				"getFloat32" => Some(TA_KIND_F32),
				"getFloat64" => Some(TA_KIND_F64),
				_ => None,
			};
			if let Some(kind) = dv_get_kind
				&& args.len() <= 2
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				let l_dv = ctx.cb.add_local(T_I64);
				let l_a0 = ctx.cb.add_local(T_I64);
				let l_a1 = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_dv);
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a0);
				if let Some(a1) = args.get(1).and_then(|a| a.as_expression()) {
					self.emit_expr(a1, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a1);
				ctx.cb
					.local_get(l_dv)
					.extract_tag_hi()
					.i32_const(TAG_HI_TA)
					.op(OP_I32_EQ)
					.if_(T_I64);
				ctx.cb
					.local_get(l_dv)
					.local_get(l_a0)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.i32_const(kind)
					.local_get(l_a1)
					.call(self.fn_is_truthy)
					.call(self.fn_dv_get);
				ctx.cb.else_();
				let key_ptr = self.intern_string(prop_name);
				let l_callee = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_dv).i64_store(0);
				ctx.cb
					.local_get(l_dv)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_callee);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_dv).i64_store(0);
				ctx.cb
					.local_get(l_callee)
					.i32_const(args.len().min(2) as i32)
					.local_get(l_a0)
					.local_get(l_a1)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure);
				ctx.block_depth += 1;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(ExprRepr::BoxedI64);
			}

			// DataView setters: setUint8, setInt8, setUint16, setInt16, setUint32, setInt32, setFloat32, setFloat64
			let dv_set_kind = match prop_name {
				"setUint8" => Some(TA_KIND_U8),
				"setInt8" => Some(TA_KIND_I8),
				"setUint16" => Some(TA_KIND_U16),
				"setInt16" => Some(TA_KIND_I16),
				"setUint32" => Some(TA_KIND_U32),
				"setInt32" => Some(TA_KIND_I32),
				"setFloat32" => Some(TA_KIND_F32),
				"setFloat64" => Some(TA_KIND_F64),
				_ => None,
			};
			if let Some(kind) = dv_set_kind
				&& args.len() <= 3
				&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			{
				let l_dv = ctx.cb.add_local(T_I64);
				let l_a0 = ctx.cb.add_local(T_I64);
				let l_a1 = ctx.cb.add_local(T_I64);
				let l_a2 = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_dv);
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a0);
				if let Some(a1) = args.get(1).and_then(|a| a.as_expression()) {
					self.emit_expr(a1, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a1);
				if let Some(a2) = args.get(2).and_then(|a| a.as_expression()) {
					self.emit_expr(a2, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a2);
				ctx.cb
					.local_get(l_dv)
					.extract_tag_hi()
					.i32_const(TAG_HI_TA)
					.op(OP_I32_EQ)
					.if_(T_I64);
				ctx.cb
					.local_get(l_dv)
					.local_get(l_a0)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.local_get(l_a1)
					.i32_const(kind)
					.local_get(l_a2)
					.call(self.fn_is_truthy)
					.call(self.fn_dv_set);
				ctx.cb.i64_const(VAL_UNDEF);
				ctx.cb.else_();
				let key_ptr = self.intern_string(prop_name);
				let l_callee = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_dv).i64_store(0);
				ctx.cb
					.local_get(l_dv)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_callee);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_dv).i64_store(0);
				ctx.cb
					.local_get(l_callee)
					.i32_const(args.len().min(3) as i32)
					.local_get(l_a0)
					.local_get(l_a1)
					.local_get(l_a2)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure);
				ctx.block_depth += 1;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(ExprRepr::BoxedI64);
			}

			// arr.push(...items): fast-path TAG_HI_ARR; dispatch custom .push() on objects
			// (e.g. MutationRing.push(cmd)).
			if prop_name == "push" && !args.iter().any(|a| matches!(a, Argument::SpreadElement(_))) {
				let l_arr = ctx.cb.add_local(T_I64);
				let l_res = ctx.cb.add_local(T_I64);
				self.emit_expr(obj_node, ctx)?;
				ctx.cb.local_set(l_arr);
				let mut arg_locals = Vec::with_capacity(args.len());
				for arg in args {
					let l_arg = ctx.cb.add_local(T_I64);
					if let Some(e) = arg.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.local_set(l_arg);
					arg_locals.push(l_arg);
				}
				// Only take the native arr.push fast path when the array has no backing
				// props object (offset 16 == 0); otherwise dispatch the own `.push` override
				// (e.g. webpack 5's `webpackChunkdiscord_app.push = f.bind(...)`).
				let l_fast_push = ctx.cb.add_local(T_I32);
				ctx.cb.i32_const(0).local_set(l_fast_push);
				ctx.cb
					.local_get(l_arr)
					.extract_tag_hi()
					.i32_const(TAG_HI_ARR)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				let l_aptr = ctx.cb.add_local(T_I32);
				ctx.cb
					.local_get(l_arr)
					.op(OP_I32_WRAP_I64)
					.local_tee(l_aptr);
				ctx.cb
					.i32_load(0)
					.i32_const(HEAP_TAG_ARR)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_aptr)
					.i32_load(16)
					.op(OP_I32_EQZ)
					.local_set(l_fast_push);
				ctx.cb.else_();
				ctx.cb.i32_const(1).local_set(l_fast_push);
				ctx.cb.end();
				ctx.cb.end();
				ctx.cb.local_get(l_fast_push).if_(T_I64);
				if arg_locals.is_empty() {
					ctx.cb
						.local_get(l_arr)
						.i32_const(self.str_length as i32)
						.call(self.fn_obj_get);
				} else {
					for &l_arg in &arg_locals {
						ctx.cb
							.local_get(l_arr)
							.local_get(l_arg)
							.call(self.fn_arr_push)
							.local_set(l_res);
					}
					ctx.cb.local_get(l_res);
				}
				ctx.cb.else_();
				let key_ptr = self.intern_string("push");
				let l_callee = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_arr).i64_store(0);
				ctx.cb
					.local_get(l_arr)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_callee);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_arr).i64_store(0);
				let total_argc = arg_locals.len();
				let argc = total_argc.min(MAX_CLOSURE_ARGS);
				let l_saved_ovf: Option<u32> = if total_argc > MAX_CLOSURE_ARGS {
					let l_ovf = ctx.cb.add_local(T_I64);
					let l_prev = ctx.cb.add_local(T_I32);
					ctx.cb
						.i32_const((total_argc - MAX_CLOSURE_ARGS) as i32)
						.call(self.fn_new_arr)
						.local_set(l_ovf);
					for &l_a in &arg_locals[MAX_CLOSURE_ARGS..] {
						ctx.cb
							.local_get(l_ovf)
							.local_get(l_a)
							.call(self.fn_arr_push)
							.op(OP_DROP);
					}
					ctx.cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_prev);
					ctx.cb
						.i32_const(HDR_OVERFLOW_ARGS)
						.local_get(l_ovf)
						.op(OP_I32_WRAP_I64)
						.i32_store(0);
					Some(l_prev)
				} else {
					None
				};
				ctx.cb.local_get(l_callee).i32_const(total_argc as i32);
				for i in 0..MAX_CLOSURE_ARGS {
					if i < argc {
						ctx.cb.local_get(arg_locals[i]);
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
				}
				ctx.cb.call(self.fn_call_closure);
				if let Some(l_prev) = l_saved_ovf {
					let l_push_res = ctx.cb.add_local(T_I64);
					ctx.cb.local_set(l_push_res);
					ctx.cb
						.i32_const(HDR_OVERFLOW_ARGS)
						.local_get(l_prev)
						.i32_store(0);
					ctx.cb.local_get(l_push_res);
				}
				ctx.block_depth += 1;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(ExprRepr::BoxedI64);
			}
		}

		// String(x) builtin call
		if let Expression::Identifier(id) = &call.callee
			&& id.name.as_str() == "String"
			&& self.resolve_var_ctx(ctx, "String").is_none()
		{
			if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
				self.emit_expr_to_str_ptr(a0, ctx)?;
				ctx.cb.box_tag_from_payload(TAG_HI_STR);
			} else {
				ctx.cb
					.i32_const(self.str_empty as i32)
					.box_tag_from_payload(TAG_HI_STR);
			}
			return Ok(ExprRepr::BoxedI64);
		}

		// RegExp(pat, flags) builtin call without `new`
		if let Expression::Identifier(id) = &call.callee
			&& id.name.as_str() == "RegExp"
			&& self.resolve_var_ctx(ctx, "RegExp").is_none()
		{
			let l_pat = ctx.cb.add_local(T_I64);
			let l_fl = ctx.cb.add_local(T_I64);
			if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
				self.emit_expr(a0, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_pat);
			if let Some(a1) = args.get(1).and_then(|a| a.as_expression()) {
				self.emit_expr(a1, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_fl);
			ctx.cb
				.local_get(l_pat)
				.local_get(l_fl)
				.call(self.stdlib.fn_re_construct);
			self.emit_check_exc_i64(ctx);
			return Ok(ExprRepr::BoxedI64);
		}

		// BigInt(x) builtin call
		if let Expression::Identifier(id) = &call.callee
			&& id.name.as_str() == "BigInt"
			&& !args.is_empty()
			&& self.resolve_var_ctx(ctx, "BigInt").is_none()
		{
			if let Some(a0) = args[0].as_expression() {
				let r = self.emit_expr_repr(a0, ctx)?;
				match r {
					ExprRepr::UnboxedI32 => {
						ctx.cb.op(OP_I64_EXTEND_I32_S).call(self.fn_new_bigint);
					}
					ExprRepr::UnboxedF64 => {
						ctx.cb.op(OP_I64_TRUNC_F64_S).call(self.fn_new_bigint);
					}
					ExprRepr::BoolI32 => {
						ctx.cb.op(OP_I64_EXTEND_I32_U).call(self.fn_new_bigint);
					}
					ExprRepr::BoxedI64 => {
						let l_v = ctx.cb.add_local(T_I64);
						ctx.cb.local_tee(l_v);
						ctx.cb
							.extract_tag_hi()
							.i32_const(TAG_HI_BIGINT)
							.op(OP_I32_EQ)
							.if_(T_I64);
						ctx.cb.local_get(l_v);
						ctx.cb.else_();
						ctx.cb
							.local_get(l_v)
							.call(self.fn_to_f64)
							.op(OP_I64_TRUNC_F64_S)
							.call(self.fn_new_bigint);
						ctx.cb.end();
					}
				}
			} else {
				ctx.cb.i64_const(0).call(self.fn_new_bigint);
			}
			return Ok(ExprRepr::BoxedI64);
		}

		// super(...args) constructor call
		if matches!(&call.callee, Expression::Super(_)) {
			let l_super = ctx.cb.add_local(T_I64);
			let l_ret = ctx.cb.add_local(T_I64);
			if let Some((depth, slot, _)) = self.resolve_super_slot(ctx.plan_idx) {
				Self::emit_env_ptr(depth, ctx);
				ctx.cb.i64_load(16 + slot * 8).local_set(l_super);
			} else {
				ctx.cb
					.local_get(ctx.l_this)
					.i32_const(self.str_super as i32)
					.call(self.fn_obj_get)
					.local_set(l_super);
			}
			if args.iter().any(|a| matches!(a, Argument::SpreadElement(_))) {
				let l_sarr = ctx.cb.add_local(T_I64);
				let l_slen = ctx.cb.add_local(T_I32);
				let l_si = ctx.cb.add_local(T_I32);
				let l_argc = ctx.cb.add_local(T_I32);
				let mut slots = [0u32; MAX_CLOSURE_ARGS];
				for slot in &mut slots {
					let l = ctx.cb.add_local(T_I64);
					ctx.cb.i64_const(VAL_UNDEF).local_set(l);
					*slot = l;
				}
				ctx.cb
					.i32_const(args.len().max(4) as i32)
					.call(self.fn_new_arr)
					.local_set(l_sarr);
				for arg in args {
					if let Argument::SpreadElement(sp) = arg {
						let l_sp = ctx.cb.add_local(T_I64);
						self.emit_expr(&sp.argument, ctx)?;
						ctx.cb.local_set(l_sp);
						self.emit_spread_normalize(ctx, l_sp);
						ctx.cb
							.local_get(l_sp)
							.extract_tag_hi()
							.i32_const(TAG_HI_ARR)
							.op(OP_I32_EQ)
							.if_(T_VOID);
						ctx.cb
							.local_get(l_sp)
							.op(OP_I32_WRAP_I64)
							.i32_load(4)
							.local_set(l_slen);
						ctx.cb.i32_const(0).local_set(l_si);
						ctx.cb.block(T_VOID).loop_(T_VOID);
						ctx.cb.local_get(l_si).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
						ctx.cb
							.local_get(l_sarr)
							.local_get(l_sp)
							.local_get(l_si)
							.op(OP_F64_CONVERT_I32_U)
							.op(OP_I64_REINTERPRET_F64)
							.call(self.fn_arr_get)
							.call(self.fn_arr_push)
							.op(OP_DROP);
						ctx.cb.local_get(l_si).i32_const(1).op(OP_I32_ADD).local_set(l_si);
						ctx.cb.br(0);
						ctx.cb.end().end();
						ctx.cb.end();
					} else if let Some(e) = arg.as_expression() {
						ctx.cb.local_get(l_sarr);
						self.emit_expr(e, ctx)?;
						ctx.cb.call(self.fn_arr_push).op(OP_DROP);
					}
				}
				let l_prev_ovf = ctx.cb.add_local(T_I32);
				let l_ovf = ctx.cb.add_local(T_I64);
				let l_oi = ctx.cb.add_local(T_I32);
				ctx.cb
					.local_get(l_sarr)
					.op(OP_I32_WRAP_I64)
					.i32_load(4)
					.local_set(l_argc);
				for (i, &sl) in slots.iter().enumerate() {
					ctx.cb
						.local_get(l_argc)
						.i32_const(i as i32)
						.op(OP_I32_GT_U)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_sarr)
						.i32_const(i as i32)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.local_set(sl);
					ctx.cb.end();
				}
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.i32_load(0)
					.local_set(l_prev_ovf);
				ctx.cb
					.local_get(l_argc)
					.i32_const(MAX_CLOSURE_ARGS as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_argc)
					.i32_const(MAX_CLOSURE_ARGS as i32)
					.op(OP_I32_SUB)
					.call(self.fn_new_arr)
					.local_set(l_ovf);
				ctx.cb.i32_const(MAX_CLOSURE_ARGS as i32).local_set(l_oi);
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.cb.local_get(l_oi).local_get(l_argc).op(OP_I32_GE_U).br_if(1);
				ctx.cb
					.local_get(l_ovf)
					.local_get(l_sarr)
					.local_get(l_oi)
					.op(OP_F64_CONVERT_I32_U)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				ctx.cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
				ctx.cb.br(0);
				ctx.cb.end().end();
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_ovf)
					.op(OP_I32_WRAP_I64)
					.i32_store(0);
				ctx.cb.end();
				let l_prev_nt = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(HDR_NEW_TARGET).i64_load(0).local_set(l_prev_nt);
				if let Some((depth, nt_slot)) = self.resolve_var(ctx.plan_idx, "\x01new_target") {
					ctx.cb.i32_const(HDR_NEW_TARGET);
					Self::emit_env_ptr(depth, ctx);
					ctx.cb.i64_load(16 + nt_slot * 8).i64_store(0);
				}
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(ctx.l_this).i64_store(0);
				ctx.cb.local_get(l_super).local_get(l_argc);
				for sl in slots {
					ctx.cb.local_get(sl);
				}
				ctx.cb.call(self.fn_call_closure).local_set(l_ret);
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_prev_ovf)
					.i32_store(0);
				ctx.cb
					.i32_const(HDR_NEW_TARGET)
					.local_get(l_prev_nt)
					.i64_store(0);
			} else {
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
				let l_prev_nt = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(HDR_NEW_TARGET).i64_load(0).local_set(l_prev_nt);
				if let Some((depth, nt_slot)) = self.resolve_var(ctx.plan_idx, "\x01new_target") {
					ctx.cb.i32_const(HDR_NEW_TARGET);
					Self::emit_env_ptr(depth, ctx);
					ctx.cb.i64_load(16 + nt_slot * 8).i64_store(0);
				}
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(ctx.l_this).i64_store(0);
				ctx.cb.local_get(l_super).i32_const(argc as i32);
				for i in 0..MAX_CLOSURE_ARGS {
					if i < argc {
						ctx.cb.local_get(arg_locals[i]);
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
				}
				ctx.cb.call(self.fn_call_closure).local_set(l_ret);
				ctx.cb
					.i32_const(HDR_NEW_TARGET)
					.local_get(l_prev_nt)
					.i64_store(0);
			}
			self.emit_check_exc_void(ctx);
			let l_ret_tag = ctx.cb.add_local(T_I32);
			ctx.cb
				.local_get(l_ret)
				.extract_tag_hi()
				.local_tee(l_ret_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(l_ret_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_ret_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_ret_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_ret_tag)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			ctx.cb.local_get(l_ret).local_set(ctx.l_this);
			ctx.cb
				.i32_const(HDR_THIS_VAL)
				.local_get(ctx.l_this)
				.i64_store(0);
			if let Some(&slot) = self.plans[ctx.plan_idx].slots.get("\x01this") {
				ctx.cb
					.local_get(ctx.l_env)
					.local_get(ctx.l_this)
					.i64_store(16 + slot * 8);
			}
			ctx.cb.end();
			if self.ctor_has_super.contains(&ctx.plan_idx) {
				self.emit_instance_field_inits(ctx.plan_idx, ctx)?;
			}
			ctx.cb.local_get(ctx.l_this);
			return Ok(ExprRepr::BoxedI64);
		}

		// Direct `eval(src)` call (with or without enclosing `with (__scope__)`)
		if let Expression::Identifier(id) = &call.callee
			&& id.name.as_str() == "eval"
			&& self.resolve_var_ctx(ctx, "eval").is_none()
		{
			let l_arg0 = ctx.cb.add_local(T_I64);
			if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
				self.emit_expr(a0, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_arg0);
			for extra in args.iter().skip(1) {
				if let Some(e) = extra.as_expression() {
					self.emit_expr(e, ctx)?;
					ctx.cb.op(OP_DROP);
				}
			}
			let withs = self.active_with_slots("eval", ctx);
			let l_res = ctx.cb.add_local(T_I64);
			let l_eval_fn = ctx.cb.add_local(T_I64);
			let eval_key = self.intern_string("eval");
			let host_name = self.intern_string("__rw_compile_eval_with");

			ctx.cb.block(T_VOID);
			ctx.block_depth += 1;
			// If an enclosing `with` object actually owns `eval`, call `withObj.eval(arg0)`.
			for wname in &withs {
				if let Some((depth, slot)) =
					self.resolve_var_in_ctx(ctx.plan_idx, ctx.cur_lex_scope, wname)
				{
					let l_wobj = ctx.cb.add_local(T_I64);
					Self::emit_env_ptr(depth, ctx);
					ctx.cb.i64_load(16 + slot * 8).local_tee(l_wobj);
					ctx.cb.i32_const(eval_key as i32).call(self.fn_obj_in).if_(T_VOID);
					ctx.cb
						.local_get(l_wobj)
						.i32_const(eval_key as i32)
						.call(self.fn_obj_get)
						.local_tee(l_eval_fn);
					ctx.cb
						.extract_tag_hi()
						.i32_const(TAG_HI_CLOSURE)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_wobj).i64_store(0);
					ctx.cb
						.local_get(l_eval_fn)
						.i32_const(if args.is_empty() { 0 } else { 1 })
						.local_get(l_arg0)
						.i64_const(VAL_UNDEF)
						.i64_const(VAL_UNDEF)
						.i64_const(VAL_UNDEF)
						.i64_const(VAL_UNDEF)
						.i64_const(VAL_UNDEF)
						.call(self.fn_call_closure)
						.local_set(l_res);
					ctx.block_depth += 2;
					self.emit_check_exc_void(ctx);
					ctx.block_depth -= 2;
					ctx.cb.br(2);
					ctx.cb.end();
					ctx.cb.end();
				}
			}
			// Non-string argument to eval(x) returns x unchanged per spec.
			ctx.cb
				.local_get(l_arg0)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_NE)
				.if_(T_VOID);
			ctx.cb.local_get(l_arg0).local_set(l_res);
			ctx.cb.br(1);
			ctx.cb.end();

			// Compile eval body (wrapped in `with (__rw_with_0__)` if inside `with`).
			let inner_with = withs.first().and_then(|wname| {
				self.resolve_var_in_ctx(ctx.plan_idx, ctx.cur_lex_scope, wname)
			});
			ctx.cb
				.i32_const((host_name + 8) as i32)
				.i32_const("__rw_compile_eval_with".len() as i32)
				.local_get(l_arg0)
				.i64_const(if inner_with.is_some() { 1 } else { 0 })
				.call(IMP_GLOBAL_CALL)
				.local_tee(l_eval_fn);
			ctx.cb
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			ctx.cb
				.i32_const(HDR_THIS_VAL)
				.local_get(ctx.l_this)
				.i64_store(0);
			if let Some((depth, slot)) = inner_with {
				let l_wobj = ctx.cb.add_local(T_I64);
				Self::emit_env_ptr(depth, ctx);
				ctx.cb.i64_load(16 + slot * 8).local_set(l_wobj);
				ctx.cb
					.local_get(l_eval_fn)
					.i32_const(1)
					.local_get(l_wobj)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure)
					.local_set(l_res);
			} else {
				ctx.cb
					.local_get(l_eval_fn)
					.i32_const(0)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.i64_const(VAL_UNDEF)
					.call(self.fn_call_closure)
					.local_set(l_res);
			}
			ctx.block_depth += 1;
			self.emit_check_exc_void(ctx);
			ctx.block_depth -= 1;
			ctx.cb.else_();
			ctx.cb.i64_const(VAL_UNDEF).local_set(l_res);
			ctx.cb.end();
			ctx.block_depth -= 1;
			ctx.cb.end();
			ctx.cb.local_get(l_res);
			return Ok(ExprRepr::BoxedI64);
		}

		// Direct bridged global function call (identifier not in lexical scope or active `with`)
		if let Expression::Identifier(id) = &call.callee
			&& self.resolve_var_ctx(ctx, id.name.as_str()).is_none()
			&& self.active_with_slots(id.name.as_str(), ctx).is_empty()
		{
			if let Some(repr) = self.emit_w3_global_call_dispatch(id.name.as_str(), args, ctx)? {
				return Ok(repr);
			}
			self.emit_global_call_by_name(id.name.as_str(), args, ctx)?;
			return Ok(ExprRepr::BoxedI64);
		}

		// General closure call (bind `this` when callee is a member expression)
		let l_callee = ctx.cb.add_local(T_I64);
		let mut recv_local: Option<u32> = None;
		if let Expression::StaticMemberExpression(me) = &call.callee {
			let l_recv = ctx.cb.add_local(T_I64);
			self.emit_expr(&me.object, ctx)?;
			ctx.cb.local_set(l_recv);
			let key_ptr = self.intern_string(me.property.name.as_str());
			ctx.cb
				.local_get(l_recv)
				.i32_const(key_ptr as i32)
				.call(self.fn_obj_get)
				.local_set(l_callee);
			recv_local = Some(l_recv);
		} else if let Expression::ComputedMemberExpression(me) = &call.callee {
			let l_recv = ctx.cb.add_local(T_I64);
			self.emit_expr(&me.object, ctx)?;
			ctx.cb.local_set(l_recv);
			let msg_null = self.intern_string("Cannot read properties of null");
			let l_null_err = ctx.cb.add_local(T_I64);
			ctx.cb
				.local_get(l_recv)
				.extract_tag_hi()
				.i32_const(TAG_HI_NULL as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			ctx.block_depth += 1;
			ctx.cb
				.i32_const(BUILTIN_SLOT_TYPE_ERROR)
				.i32_const(msg_null as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.local_set(l_null_err);
			ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			ctx.cb.i32_const(HDR_EXC_VAL).local_get(l_null_err).i64_store(0);
			self.emit_exc_unwind(ctx);
			ctx.block_depth -= 1;
			ctx.cb.end();
			ctx.cb.local_get(l_recv);
			self.emit_expr(&me.expression, ctx)?;
			ctx.cb.call(self.fn_arr_get).local_set(l_callee);
			recv_local = Some(l_recv);
		} else if let Expression::PrivateFieldExpression(pf) = &call.callee {
			let l_recv = ctx.cb.add_local(T_I64);
			self.emit_expr(&pf.object, ctx)?;
			ctx.cb.local_set(l_recv);
			let key_name = self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
			let key_ptr = self.intern_string(&key_name);
			ctx.cb
				.local_get(l_recv)
				.i32_const(key_ptr as i32)
				.call(self.fn_obj_get)
				.local_set(l_callee);
			recv_local = Some(l_recv);
		} else {
			self.emit_expr(&call.callee, ctx)?;
			ctx.cb.local_set(l_callee);
		}

		if args.iter().any(|a| matches!(a, Argument::SpreadElement(_))) {
			let l_sarr = ctx.cb.add_local(T_I64);
			let l_slen = ctx.cb.add_local(T_I32);
			let l_si = ctx.cb.add_local(T_I32);
			let l_argc = ctx.cb.add_local(T_I32);
			let mut slots = [0u32; MAX_CLOSURE_ARGS];
			for slot in &mut slots {
				let l = ctx.cb.add_local(T_I64);
				ctx.cb.i64_const(VAL_UNDEF).local_set(l);
				*slot = l;
			}
			ctx.cb
				.i32_const(args.len().max(4) as i32)
				.call(self.fn_new_arr)
				.local_set(l_sarr);
			for arg in args {
				if let Argument::SpreadElement(sp) = arg {
					let l_sp = ctx.cb.add_local(T_I64);
					self.emit_expr(&sp.argument, ctx)?;
					ctx.cb.local_set(l_sp);
					self.emit_spread_normalize(ctx, l_sp);
					ctx.cb
						.local_get(l_sp)
						.extract_tag_hi()
						.i32_const(TAG_HI_ARR)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_sp)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.local_set(l_slen);
					ctx.cb.i32_const(0).local_set(l_si);
					ctx.cb.block(T_VOID).loop_(T_VOID);
					ctx.cb.local_get(l_si).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
					ctx.cb
						.local_get(l_sarr)
						.local_get(l_sp)
						.local_get(l_si)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.call(self.fn_arr_push)
						.op(OP_DROP);
					ctx.cb.local_get(l_si).i32_const(1).op(OP_I32_ADD).local_set(l_si);
					ctx.cb.br(0);
					ctx.cb.end().end();
					ctx.cb.end();
				} else if let Some(e) = arg.as_expression() {
					ctx.cb.local_get(l_sarr);
					self.emit_expr(e, ctx)?;
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
			}
			let l_prev_ovf = ctx.cb.add_local(T_I32);
			let l_ovf = ctx.cb.add_local(T_I64);
			let l_oi = ctx.cb.add_local(T_I32);
			let l_sres = ctx.cb.add_local(T_I64);
			ctx.cb
				.local_get(l_sarr)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_argc);
			for (i, &sl) in slots.iter().enumerate() {
				ctx.cb
					.local_get(l_argc)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_sarr)
					.i32_const(i as i32)
					.op(OP_F64_CONVERT_I32_U)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.local_set(sl);
				ctx.cb.end();
			}
			ctx.cb
				.i32_const(HDR_OVERFLOW_ARGS)
				.i32_load(0)
				.local_set(l_prev_ovf);
			ctx.cb
				.local_get(l_argc)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			ctx.cb
				.local_get(l_argc)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_SUB)
				.call(self.fn_new_arr)
				.local_set(l_ovf);
			ctx.cb.i32_const(MAX_CLOSURE_ARGS as i32).local_set(l_oi);
			ctx.cb.block(T_VOID).loop_(T_VOID);
			ctx.cb.local_get(l_oi).local_get(l_argc).op(OP_I32_GE_U).br_if(1);
			ctx.cb
				.local_get(l_ovf)
				.local_get(l_sarr)
				.local_get(l_oi)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			ctx.cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
			ctx.cb.br(0);
			ctx.cb.end().end();
			ctx.cb
				.i32_const(HDR_OVERFLOW_ARGS)
				.local_get(l_ovf)
				.op(OP_I32_WRAP_I64)
				.i32_store(0);
			ctx.cb.end();
			if let Some(l_recv) = recv_local {
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
			} else {
				ctx.cb
					.i32_const(HDR_THIS_VAL)
					.i64_const(VAL_UNDEF)
					.i64_store(0);
			}
			ctx.cb.local_get(l_callee).local_get(l_argc);
			for sl in slots {
				ctx.cb.local_get(sl);
			}
			ctx.cb.call(self.fn_call_closure).local_set(l_sres);
			ctx.cb
				.i32_const(HDR_OVERFLOW_ARGS)
				.local_get(l_prev_ovf)
				.i32_store(0);
			ctx.cb.local_get(l_sres);
			self.emit_check_exc_i64(ctx);
			return Ok(ExprRepr::BoxedI64);
		}

		let total_argc = args.len();
		let argc = total_argc.min(MAX_CLOSURE_ARGS);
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
		let l_saved_ovf: Option<u32> = if total_argc > MAX_CLOSURE_ARGS {
			let l_ovf = ctx.cb.add_local(T_I64);
			let l_prev = ctx.cb.add_local(T_I32);
			ctx.cb
				.i32_const((total_argc - MAX_CLOSURE_ARGS) as i32)
				.call(self.fn_new_arr)
				.local_set(l_ovf);
			for arg in args.iter().skip(MAX_CLOSURE_ARGS) {
				ctx.cb.local_get(l_ovf);
				if let Some(e) = arg.as_expression() {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_arr_push).op(OP_DROP);
			}
			ctx.cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_prev);
			ctx.cb
				.i32_const(HDR_OVERFLOW_ARGS)
				.local_get(l_ovf)
				.op(OP_I32_WRAP_I64)
				.i32_store(0);
			Some(l_prev)
		} else {
			None
		};

		if let Some(l_recv) = recv_local {
			ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
		} else {
			ctx.cb
				.i32_const(HDR_THIS_VAL)
				.i64_const(VAL_UNDEF)
				.i64_store(0);
		}
		ctx.cb.local_get(l_callee).i32_const(total_argc as i32);
		for i in 0..MAX_CLOSURE_ARGS {
			if i < argc {
				ctx.cb.local_get(arg_locals[i]);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
		}
		ctx.cb.call(self.fn_call_closure);
		if let Some(l_prev) = l_saved_ovf {
			let l_res = ctx.cb.add_local(T_I64);
			ctx.cb.local_set(l_res);
			ctx.cb.i32_const(HDR_OVERFLOW_ARGS).local_get(l_prev).i32_store(0);
			ctx.cb.local_get(l_res);
		}
		self.emit_check_exc_i64(ctx);
		Ok(ExprRepr::BoxedI64)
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
		self.str_prototype = self.intern_string("prototype");
		self.str_proto = self.intern_string("__proto__");
		self.str_super = self.intern_string("__super__");
		self.str_type_boolean = self.intern_string("boolean");
		self.str_type_number = self.intern_string("number");
		self.str_type_string = self.intern_string("string");
		self.str_type_object = self.intern_string("object");
		self.str_type_function = self.intern_string("function");
		self.str_type_bigint = self.intern_string("bigint");
		self.str_type_symbol = self.intern_string("symbol");
		self.str_buffer = self.intern_string("buffer");
		self.str_byte_offset = self.intern_string("byteOffset");
		self.str_byte_length = self.intern_string("byteLength");
		self.str_bytes_per_element = self.intern_string("BYTES_PER_ELEMENT");
		self.str_has_instance = self.intern_string("@@hasInstance");
		self.str_slice = self.intern_string("slice");
		self.str_subarray = self.intern_string("subarray");
		self.intern_stdlib_strings();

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
		let t_ext_ab_read = self.add_type(&[T_I32, T_I32, T_I32, T_I32], &[T_I64]);
		let t_ext_ab_write = self.add_type(&[T_I32, T_I32, T_I32, T_I32, T_I64], &[]);
		let t_ext_ab_copy_to_js = self.add_type(&[T_I32, T_I32, T_I32, T_I32], &[]);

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
		if program
			.directives
			.iter()
			.any(|d| d.directive.as_str() == "use strict")
		{
			self.plans[top_plan].is_strict = true;
		}
		self.collect_fn_stmts(&program.body, top_plan);
		self.analyze_inlineable_functions();
		self.analyze_slot_promotions();

		// 4. Reserve runtime helper function indices
		let mut next_idx = IMPORT_COUNT;
		self.fn_alloc = next_idx;
		next_idx += 1;
		self.fn_free = next_idx;
		next_idx += 1;
		self.fn_realloc = next_idx;
		next_idx += 1;
		self.fn_stack_mark = next_idx;
		next_idx += 1;
		self.fn_stack_alloc = next_idx;
		next_idx += 1;
		self.fn_stack_reset = next_idx;
		next_idx += 1;
		self.fn_new_env = next_idx;
		next_idx += 1;
		self.fn_new_env_arena = next_idx;
		next_idx += 1;
		self.fn_new_closure = next_idx;
		next_idx += 1;
		self.fn_str_eq = next_idx;
		next_idx += 1;
		self.fn_str_concat = next_idx;
		next_idx += 1;
		self.fn_str_concat_n = next_idx;
		next_idx += 1;
		self.fn_str_builder_append = next_idx;
		next_idx += 1;
		self.fn_str_disown = next_idx;
		next_idx += 1;
		self.fn_str_own_take = next_idx;
		next_idx += 1;
		self.fn_str_concat_owned = next_idx;
		next_idx += 1;
		self.fn_f64_to_str = next_idx;
		next_idx += 1;
		self.fn_to_str = next_idx;
		next_idx += 1;
		self.fn_to_f64 = next_idx;
		next_idx += 1;
		self.fn_f64_to_i32 = next_idx;
		next_idx += 1;
		self.fn_is_truthy = next_idx;
		next_idx += 1;
		self.fn_add = next_idx;
		next_idx += 1;
		self.fn_add_owned = next_idx;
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
		self.fn_new_bigint = next_idx;
		next_idx += 1;
		self.fn_bigint_binop = next_idx;
		next_idx += 1;
		self.fn_typeof = next_idx;
		next_idx += 1;
		self.fn_new_ab = next_idx;
		next_idx += 1;
		self.fn_arr_to_ab = next_idx;
		next_idx += 1;
		self.fn_new_ta = next_idx;
		next_idx += 1;
		self.fn_ta_subarray = next_idx;
		next_idx += 1;
		self.fn_ta_slice = next_idx;
		next_idx += 1;
		self.fn_ta_set = next_idx;
		next_idx += 1;
		self.fn_dv_get = next_idx;
		next_idx += 1;
		self.fn_dv_set = next_idx;
		next_idx += 1;
		self.fn_str_cmp = next_idx;
		next_idx += 1;
		self.fn_global_obj = next_idx;
		next_idx += 1;
		self.fn_str_from_char_code = next_idx;
		next_idx += 1;
		self.fn_push_frame = next_idx;
		next_idx += 1;
		self.fn_set_frame_loc = next_idx;
		next_idx += 1;
		self.fn_pop_frame = next_idx;
		next_idx += 1;
		self.reserve_extra_runtime_funcs(&mut next_idx);
		let async_gen_plan_count = self
			.plans
			.iter()
			.filter(|p| p.is_async || p.is_generator)
			.count() as u32;
		self.stdlib_table_base = self.table_base + self.plans.len() as u32;
		self.async_gen_table_base = self.stdlib_table_base + STDLIB_WRAP_COUNT;
		let async_gen_step_base = self.async_gen_table_base + async_gen::ASYNC_GEN_WRAP_COUNT;
		self.compiler_table_base = async_gen_step_base + async_gen_plan_count;
		self.reserve_stdlib_funcs(&mut next_idx);
		self.reserve_async_gen_funcs(&mut next_idx);

		// 5. Emit runtime helper functions
		self.emit_runtime_helpers();
		self.emit_extra_runtime_helpers();
		self.emit_stdlib_helpers();
		self.emit_async_gen_helpers();

		// 6. Emit compiled JS functions (polling cancel_flag between every function)
		let plan_count = self.plans.len();
		let mut js_func_indices = Vec::with_capacity(plan_count);
		let mut async_gen_step_bodies: Vec<Vec<u8>> =
			Vec::with_capacity(async_gen_plan_count as usize);
		let mut next_step_table_idx = async_gen_step_base;
		for plan_idx in 0..plan_count {
			if self.is_cancelled() {
				return Err("JsToWasm: compilation cancelled".to_owned());
			}
			let body = if self.plans[plan_idx].is_async || self.plans[plan_idx].is_generator {
				let step_tidx = next_step_table_idx;
				next_step_table_idx += 1;
				let (entry_body, step_body) =
					self.compile_async_or_gen_plan(plan_idx, step_tidx)?;
				async_gen_step_bodies.push(step_body);
				entry_body
			} else {
				self.compile_function_plan(plan_idx)?
			};
			let idx = self.add_func(self.fn_closure_sig_type_idx, body);
			js_func_indices.push(idx);
		}
		let stdlib_wrappers = self.emit_stdlib_table_wrappers();
		js_func_indices.extend(stdlib_wrappers);
		let async_gen_wrappers = self.emit_async_gen_table_wrappers();
		js_func_indices.extend(async_gen_wrappers);
		for step_body in async_gen_step_bodies {
			let idx = self.add_func(self.fn_closure_sig_type_idx, step_body);
			js_func_indices.push(idx);
		}
		let compiler_wrappers = self.emit_compiler_table_wrappers();
		js_func_indices.extend(compiler_wrappers);

		// 7. Emit exported entrypoints
		let fn_main = self.emit_vdom_main(js_func_indices[0]);
		let fn_invoke = self.emit_vdom_invoke();
		let fn_invoke_val = self.emit_vdom_invoke_val();
		let fn_invoke_val_n = self.emit_vdom_invoke_val_n();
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
		let imports: [(&str, &str, u32); 16] = [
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
			("env", "ext_ab_read", t_ext_ab_read),
			("env", "ext_ab_write", t_ext_ab_write),
			("env", "ext_ab_copy_to_js", t_ext_ab_copy_to_js),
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
		let total_table = self.table_base + js_func_indices.len() as u32;
		push_uleb128(&mut table_payload, total_table);
		push_uleb128(&mut table_payload, total_table);
		encode_section(&mut wasm_bytes, SEC_TABLE, &table_payload);

		// Section 5: Memory (min 1 page = 64 KiB for small scripts, or enough pages
		// to hold static data; grows on demand up to max 16384 pages = 1024 MiB)
		let initial_heap_top = align8(self.static_cursor);
		let initial_pages = std::cmp::max(1, initial_heap_top.div_ceil(65536));
		let max_pages = std::cmp::max(16384, initial_pages);
		let mut mem_payload = Vec::new();
		push_uleb128(&mut mem_payload, 1);
		mem_payload.push(0x01);
		push_uleb128(&mut mem_payload, initial_pages);
		push_uleb128(&mut mem_payload, max_pages);
		encode_section(&mut wasm_bytes, SEC_MEMORY, &mem_payload);

		// Section 7: Export
		let exports_list: [(&str, u8, u32); 12] = [
			("memory", 0x02, 0),
			("__vdom_main", 0x00, fn_main),
			("__vdom_invoke", 0x00, fn_invoke),
			("__vdom_invoke_val", 0x00, fn_invoke_val),
			("__vdom_invoke_val_n", 0x00, fn_invoke_val_n),
			("__vdom_get_heap_top", 0x00, fn_get_heap_top),
			("__vdom_set_heap_top", 0x00, fn_set_heap_top),
			("__vdom_alloc_str", 0x00, fn_alloc_str),
			("__promise_drain", 0x00, self.stdlib.fn_promise_drain),
			(
				"__promise_take_unhandled",
				0x00,
				self.stdlib.fn_promise_take_unhandled,
			),
			("__promise_get_state", 0x00, self.fn_promise_get_state),
			("__promise_get_value", 0x00, self.fn_promise_get_value),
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
		push_sleb128_i32(&mut elem_payload, self.table_base as i32);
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
		let mut header_bytes = vec![0u8; HDR_HEAP_BASE as usize + 4];
		header_bytes[0..4].copy_from_slice(&initial_heap_top.to_le_bytes());
		header_bytes[HDR_HEAP_BASE as usize..HDR_HEAP_BASE as usize + 4]
			.copy_from_slice(&initial_heap_top.to_le_bytes());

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
		push_sleb128_i32(&mut data_payload, self.static_data_base as i32);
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
			function_count: plan_count as u32,
			static_string_count: self.static_strings.len() as u32,
			initial_heap_top,
			script_url: self.script_url.to_owned(),
			functions,
			locations: self.debug_locations.clone(),
		})
	}
}

const ANNEX_B_REF_ERR_SENTINEL: &str = "__js2wasm_annex_b_ref_err__";

fn skip_js_trivia(bytes: &[u8], mut at: usize) -> usize {
	loop {
		while at < bytes.len() && bytes[at].is_ascii_whitespace() {
			at += 1;
		}
		if bytes[at..].starts_with(b"//") {
			while at < bytes.len() && bytes[at] != b'\n' && bytes[at] != b'\r' {
				at += 1;
			}
		} else if bytes[at..].starts_with(b"/*") {
			let mut pos = at + 2;
			let mut closed = false;
			while pos + 1 < bytes.len() {
				let Some(rel) = bytes[pos..bytes.len() - 1]
					.iter()
					.position(|&b| b == b'*')
				else {
					break;
				};
				let star = pos + rel;
				if bytes[star + 1] == b'/' {
					at = star + 2;
					closed = true;
					break;
				}
				pos = star + 1;
			}
			if !closed {
				return bytes.len();
			}
		} else {
			return at;
		}
	}
}

/// Rewrite one Annex B call-expression assignment/update/for-in/of target at
/// `start..end` into valid JS that evaluates the call first and then invokes
/// `ANNEX_B_REF_ERR_SENTINEL()` to throw `ReferenceError` at runtime when
/// reached (matching V8 web compatibility, cf. `rust/rwjs/src/rewrite.rs`).
fn rewrite_annex_b_call_target(
	allocator: &Allocator,
	text: &str,
	start: usize,
	end: usize,
) -> Option<String> {
	let call = text.get(start..end)?;
	let alone = Parser::new(allocator, call, SourceType::cjs()).parse();
	if alone.fatal_error || !alone.diagnostics.is_empty() || !alone.program.directives.is_empty() {
		return None;
	}
	let [Statement::ExpressionStatement(statement)] = alone.program.body.as_slice() else {
		return None;
	};
	let Expression::CallExpression(found) = &statement.expression else {
		return None;
	};
	if found.optional || matches!(found.callee, Expression::Super(_)) {
		return None;
	}
	let bytes = text.as_bytes();
	let mut opened = 0usize;
	let mut before_pos = text[..start].trim_end().len();
	while before_pos > 0 && bytes[before_pos - 1] == b'(' {
		opened += 1;
		before_pos = text[..before_pos - 1].trim_end().len();
	}
	let mut after = skip_js_trivia(bytes, end);
	let mut closed = 0usize;
	while closed < opened && bytes.get(after) == Some(&b')') {
		closed += 1;
		after = skip_js_trivia(bytes, after + 1);
	}
	// Outer span of the (possibly parenthesized) call target: `outer_start..outer_end`.
	let mut outer_start = start;
	let mut scan = start;
	for _ in 0..closed {
		let trimmed = text[..scan].trim_end().len();
		if trimmed == 0 || bytes[trimmed - 1] != b'(' {
			return None;
		}
		outer_start = trimmed - 1;
		scan = outer_start;
	}
	let rest = &text[after..];
	let rb = rest.as_bytes();
	let assign_op_len = match rb.first() {
		Some(b'=') => Some(1),
		Some(b'+' | b'-' | b'/' | b'%' | b'&' | b'|' | b'^') => {
			(rb.get(1) == Some(&b'=')).then_some(2)
		}
		Some(b'*') => {
			if rb.starts_with(b"**=") {
				Some(3)
			} else if rb.get(1) == Some(&b'=') {
				Some(2)
			} else {
				None
			}
		}
		Some(b'<') => rb.starts_with(b"<<=").then_some(3),
		Some(b'>') => {
			if rb.starts_with(b">>>=") {
				Some(4)
			} else if rb.starts_with(b">>=") {
				Some(3)
			} else {
				None
			}
		}
		_ => None,
	};
	let valid_annex_b = if rest.starts_with("++") || rest.starts_with("--") {
		true
	} else if let Some(op_len) = assign_op_len {
		// `==`, `=>`, and logical assignment (`&&=`, `||=`, `??=`) are not valid Annex B targets.
		!matches!(rb.get(op_len), Some(b'=') | Some(b'>'))
	} else if (rest.starts_with("in") || rest.starts_with("of"))
		&& !rest[2..].starts_with(|c: char| c.is_alphanumeric() || c == '_' || c == '$')
	{
		if rest.starts_with("of")
			&& call.starts_with("let")
			&& !call[3..].starts_with(|c: char| c.is_alphanumeric() || c == '_' || c == '$')
		{
			false
		} else {
			let head = text[..outer_start].trim_end();
			head.strip_suffix('(').is_some_and(|h| {
				let h = h.trim_end();
				h.ends_with("for")
					&& !h[..h.len() - 3]
						.ends_with(|c: char| c.is_alphanumeric() || c == '_' || c == '$')
			})
		}
	} else {
		let before_trim = text[..outer_start].trim_end();
		before_trim.ends_with("++") || before_trim.ends_with("--")
	};
	if !valid_annex_b {
		return None;
	}
	// Replace `call` with `__js2wasm_annex_b_ref_err__(call)._` — a valid
	// MemberExpression AssignmentTarget with identical precedence and ASI.
	let mut out = String::with_capacity(text.len() + ANNEX_B_REF_ERR_SENTINEL.len() + 4);
	out.push_str(&text[..start]);
	out.push_str(ANNEX_B_REF_ERR_SENTINEL);
	out.push('(');
	out.push_str(call);
	out.push_str(")._");
	out.push_str(&text[end..]);
	Some(out)
}

fn parse_with_annex_b<'a>(
	allocator: &'a Allocator,
	source: &'a str,
	source_type: SourceType,
	options: &ParseOptions,
) -> (&'a str, ParserReturn<'a>) {
	let mut text = source;
	for _ in 0..64 {
		let parsed = Parser::new(allocator, text, source_type)
			.with_options(options.clone())
			.parse();
		if parsed.diagnostics.is_empty() {
			return (text, parsed);
		}
		let Some(span) = parsed
			.diagnostics
			.iter()
			.find(|d| d.message == "Cannot assign to this expression")
			.and_then(|d| d.labels.first())
			.map(|label| label.span())
		else {
			return (text, parsed);
		};
		let Some(copy) =
			rewrite_annex_b_call_target(allocator, text, span.start as usize, span.end as usize)
		else {
			return (text, parsed);
		};
		text = allocator.alloc_str(&copy);
	}
	let parsed = Parser::new(allocator, text, source_type)
		.with_options(options.clone())
		.parse();
	(text, parsed)
}

/// Wrap an `eval(src)` body so its completion value (last expression statement)
/// is returned from the enclosing wrapper function.
pub fn wrap_eval_body(src: &str, has_with: bool) -> String {
	let alloc = Allocator::default();
	let (parsed_src, ret) = parse_with_annex_b(&alloc, src, SourceType::script(), &ParseOptions::default());
	let mut body = parsed_src.to_owned();
	if ret.diagnostics.is_empty() {
		let mut last_expr_span: Option<(usize, usize)> = None;
		for stmt in &ret.program.body {
			match stmt {
				Statement::ExpressionStatement(es) => {
					last_expr_span = Some((es.span.start as usize, es.span.end as usize));
				}
				Statement::EmptyStatement(_) | Statement::FunctionDeclaration(_) => {}
				_ => {
					last_expr_span = None;
				}
			}
		}
		if let Some((start, end)) = last_expr_span
			&& start <= end
			&& end <= parsed_src.len()
		{
			let mut out = String::with_capacity(parsed_src.len() + 20);
			out.push_str(&parsed_src[..start]);
			out.push_str("return (");
			let expr_slice = parsed_src[start..end].trim_end();
			let expr_no_semi = expr_slice.strip_suffix(';').unwrap_or(expr_slice);
			out.push_str(expr_no_semi);
			out.push_str(");");
			out.push_str(&parsed_src[end..]);
			body = out;
		}
	}
	if has_with {
		const PREFIX: &str = "with (__rw_with_0__) {\n";
		const SUFFIX: &str = "\n}";
		let mut out = String::with_capacity(PREFIX.len() + body.len() + SUFFIX.len());
		out.push_str(PREFIX);
		out.push_str(&body);
		out.push_str(SUFFIX);
		out
	} else {
		body
	}
}

pub fn compile_js_to_wasm(source: &str, script_url: &str) -> Result<CompileOutput, String> {
	compile_js_to_wasm_with_bases(source, script_url, STATIC_DATA_START, 0)
}

pub fn compile_js_to_wasm_with_bases(
	source: &str,
	script_url: &str,
	static_data_base: u32,
	table_base: u32,
) -> Result<CompileOutput, String> {
	compile_js_to_wasm_with_bases_and_cancel(source, script_url, static_data_base, table_base, None)
}

pub fn compile_js_to_wasm_with_bases_and_cancel(
	source: &str,
	script_url: &str,
	static_data_base: u32,
	table_base: u32,
	cancel_flag: Option<&AtomicI32>,
) -> Result<CompileOutput, String> {
	if let Some(flag) = cancel_flag
		&& flag.load(Ordering::Relaxed) != 0
	{
		return Err("JsToWasm: compilation cancelled".to_owned());
	}
	let allocator = Allocator::default();
	let parse_opts = ParseOptions {
		preserve_parens: false,
		..ParseOptions::default()
	};
	let (script_src, ret) = parse_with_annex_b(&allocator, source, SourceType::script(), &parse_opts);

	if !ret.diagnostics.is_empty() {
		// Retry as ESM if script parse failed (e.g. module syntax)
		let (mjs_src, ret_mjs) =
			parse_with_annex_b(&allocator, source, SourceType::mjs(), &parse_opts);
		if !ret_mjs.diagnostics.is_empty() {
			return Err(ret.diagnostics[0].to_string());
		}
		let mut compiler = Compiler::new(mjs_src, script_url, static_data_base, table_base);
		compiler.cancel_flag = cancel_flag.map(|f| f as *const AtomicI32);
		return compiler.compile_program(&ret_mjs.program);
	}

	let mut compiler = Compiler::new(script_src, script_url, static_data_base, table_base);
	compiler.cancel_flag = cancel_flag.map(|f| f as *const AtomicI32);
	compiler.compile_program(&ret.program)
}
