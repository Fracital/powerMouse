//! Standard library runtime helpers emitted directly into MVP WebAssembly.
//!
//! Covers:
//! - RegExp runtime (byte-coded backtracking VM): `String.prototype.match`,
//!   `RegExp.prototype.test`, `String.prototype.replace` (regex and literal).
//! - String methods: `slice`, `toLowerCase`, `toUpperCase`, `startsWith`,
//!   `endsWith`, `indexOf`, `lastIndexOf`, `charCodeAt`, `split`.
//! - `Object.keys`, `Object.entries`, `Object.assign`.
//! - `Array.isArray`, `Number.isInteger`.
//! - `Map` (`HEAP_TAG_MAP` boxed as `TAG_HI_OBJ`) and `MapIterator`
//!   (`HEAP_TAG_ITER` boxed as `TAG_HI_OBJ`).
//! - `JSON.stringify`.
//! - Lazy constructor/namespace singletons (`Object`, `Array`, `Number`, `Map`,
//!   `JSON`) backed by callable table wrappers so `typeof` and first-class
//!   references work alongside direct call fast paths.

use crate::compiler::{
	CodeBuilder, Compiler, HDR_CTOR_ARRAY, HDR_CTOR_MAP, HDR_CTOR_NUMBER, HDR_CTOR_OBJECT,
	HDR_CTOR_PROMISE, HDR_EXC_ACTIVE, HDR_EXC_DEPTH, HDR_EXC_VAL, HDR_OBJ_JSON,
	HDR_PROMISE_JOB_HEAD, HDR_PROMISE_JOB_TAIL, HDR_PROMISE_UNHANDLED_HEAD, HDR_THIS_VAL, HEAP_TAG_ITER, HEAP_TAG_MAP, HEAP_TAG_MATCH_ARR,
	HEAP_TAG_OBJ, HEAP_TAG_PROMISE, HEAP_TAG_PROXY, HEAP_TAG_REGEXP, HEAP_TAG_STR,
	IMP_EXT_AB_WRITE, OP_DROP, OP_F64_CONVERT_I32_U,
	OP_F64_EQ, OP_F64_NE, OP_F64_REINTERPRET_I64, OP_F64_SUB, OP_F64_TRUNC, OP_I32_ADD,
	OP_I32_AND, OP_I32_EQ, OP_I32_EQZ, OP_I32_GE_S, OP_I32_GE_U, OP_I32_GT_S, OP_I32_GT_U,
	OP_I32_LE_S, OP_I32_LE_U, OP_I32_LT_S, OP_I32_LT_U, OP_I32_MUL, OP_I32_NE, OP_I32_OR,
	OP_I32_SHL, OP_I32_SHR_U, OP_I32_SUB, OP_I32_WRAP_I64, OP_I32_XOR, OP_I64_EQ,
	OP_I64_EXTEND_I32_U, OP_I64_REINTERPRET_F64, OP_I64_SHR_U, OP_RETURN, OP_SELECT, T_F64,
	T_I32, T_I64, T_VOID, TAG_HI_ARR, TAG_HI_ARRAYBUF, TAG_HI_BIGINT, TAG_HI_BOOL,
	TAG_HI_CLOSURE, TAG_HI_DOM, TAG_HI_NULL, TAG_HI_OBJ, TAG_HI_STR, TAG_HI_TA, TAG_HI_UNDEF,
	VAL_HOLE, VAL_NULL, VAL_UNDEF,
};

// Regex flag bitmask stored on HEAP_TAG_REGEXP offset 24
pub(crate) const RE_FLAG_G: i32 = 1;
pub(crate) const RE_FLAG_I: i32 = 2;
pub(crate) const RE_FLAG_M: i32 = 4;
pub(crate) const RE_FLAG_S: i32 = 8;
pub(crate) const RE_FLAG_Y: i32 = 16;

// Regex VM opcodes (12 bytes per instruction: op:i32, a:i32, b:i32)
const RE_OP_MATCH: i32 = 0;
const RE_OP_CHAR: i32 = 1;
const RE_OP_ANY: i32 = 2;
const RE_OP_CLASS: i32 = 3;
const RE_OP_SHORTHAND: i32 = 4;
const RE_OP_ANCHOR: i32 = 5;
const RE_OP_JMP: i32 = 6;
const RE_OP_SPLIT: i32 = 7;
const RE_OP_SAVE: i32 = 8;
const RE_OP_LOOKAHEAD: i32 = 9;
const RE_OP_BACKREF: i32 = 10;

const RE_MAX_GROUPS: i32 = 32;
const RE_MAX_QUANT: i32 = 64;
const RE_BT_CAP: i32 = 32768;
const RE_UNDO_CAP: i32 = 4096;
const RE_MAX_STEPS: i32 = 200_000;
const JSON_MAX_DEPTH: i32 = 32;
const JSON_PARSE_MAX_DEPTH: i32 = 64;
const PROMISE_MAX_JOBS: i32 = 100_000;

// Wave 2 constants matching Main Worker's confirmed layout (swap to crate::compiler::*
// once compiler.rs declares them right after the live gate).
pub(crate) const HEAP_TAG_SET: i32 = 14;
pub(crate) const HEAP_TAG_DATE: i32 = 15;
pub(crate) const HEAP_TAG_SYMBOL: i32 = 18;
pub(crate) const HDR_CTOR_SET: i32 = 120;
pub(crate) const HDR_BUILTINS_TABLE: i32 = 124;
const HDR_REGEXP_LAST_MATCH: i32 = 1000;
const HDR_RE_TEST_CAPS: i32 = 1004;
const HDR_RE_VM_SCRATCH: i32 = 988;
const RE_VM_SCRATCH_BYTES: i32 = RE_BT_CAP * 12 + RE_UNDO_CAP * 8;

// Builtins singleton table slots stored inside HDR_BUILTINS_TABLE (64 x i32 = 256B).
// Slots 18..=53 are claimed by compiler.rs / compiler_w3.rs.
pub(crate) const BUILTIN_SLOT_ERROR: i32 = 0;
pub(crate) const BUILTIN_SLOT_TYPE_ERROR: i32 = 1;
pub(crate) const BUILTIN_SLOT_RANGE_ERROR: i32 = 2;
pub(crate) const BUILTIN_SLOT_SYNTAX_ERROR: i32 = 3;
pub(crate) const BUILTIN_SLOT_REFERENCE_ERROR: i32 = 4;
pub(crate) const BUILTIN_SLOT_EVAL_ERROR: i32 = 5;
pub(crate) const BUILTIN_SLOT_URI_ERROR: i32 = 6;
pub(crate) const BUILTIN_SLOT_AGG_ERROR: i32 = 7;
pub(crate) const BUILTIN_SLOT_REGEXP: i32 = 8;
pub(crate) const BUILTIN_SLOT_DATE: i32 = 9;
const BUILTIN_SLOT_ERROR_PROTO_BASE: i32 = 10; // slots 10..=17 hold Error..AggregateError prototypes
const BUILTIN_SLOT_SYMBOL_CTOR: i32 = 54;
const BUILTIN_SLOT_SYMBOL_COUNTER: i32 = 55;
const BUILTIN_SLOT_SYMBOL_REG_MAP: i32 = 56;
const BUILTIN_SLOT_SYMBOL_REV_MAP: i32 = 57;
// Slot 58 is compiler::PROTO_SLOT_SYMBOL; keep BUILTIN_SLOT_SYMBOL_KEY_MAP distinct
// so fn_map_set / fn_map_rehash never overwrite Symbol.prototype's 48B object block.
const BUILTIN_SLOT_SYMBOL_KEY_MAP: i32 = 59;
const _: () = assert!(
	BUILTIN_SLOT_SYMBOL_KEY_MAP != crate::compiler::PROTO_SLOT_SYMBOL
		&& BUILTIN_SLOT_SYMBOL_KEY_MAP != crate::compiler::PROTO_SLOT_ASYNC_FUNCTION
		&& BUILTIN_SLOT_SYMBOL_KEY_MAP != crate::compiler::CTOR_SLOT_ASYNC_FUNCTION
		&& crate::compiler::PROTO_SLOT_ASYNC_FUNCTION != crate::compiler::PROTO_SLOT_SYMBOL
		&& crate::compiler::CTOR_SLOT_ASYNC_FUNCTION != crate::compiler::PROTO_SLOT_SYMBOL
		&& crate::compiler::CTOR_SLOT_ASYNC_FUNCTION < 64
		&& BUILTIN_SLOT_SYMBOL_KEY_MAP < 64
);

// IMP_GLOBAL_CALL index matching compiler.rs:254
const IMP_GLOBAL_CALL_IDX: u32 = 10;

// Extra MVP WASM opcodes not yet re-exported from compiler.rs
const OP_F32_STORE: u8 = 0x38;
const OP_F64_STORE: u8 = 0x39;
const OP_I32_STORE16: u8 = 0x3b;
const OP_F32_DEMOTE_F64: u8 = 0xb6;
const OP_F64_LT: u8 = 0x63;
const OP_F64_GT: u8 = 0x64;
const OP_F64_LE: u8 = 0x65;
const OP_F64_GE: u8 = 0x66;
const OP_F64_NEG: u8 = 0x9a;
const OP_F64_ADD: u8 = 0xa0;
const OP_F64_MUL: u8 = 0xa2;
const OP_F64_DIV: u8 = 0xa3;
const OP_F64_ABS: u8 = 0x99;
const OP_F64_FLOOR: u8 = 0x9c;
const OP_I64_DIV_U: u8 = 0x80;
const OP_I64_REM_U: u8 = 0x82;
const OP_I64_TRUNC_F64_U: u8 = 0xb1;
const OP_F64_CONVERT_I64_U: u8 = 0xba;
const OP_I32_DIV_S: u8 = 0x6d;
const OP_I32_DIV_U: u8 = 0x6e;
const OP_I32_REM_S: u8 = 0x6f;
const OP_I64_EQZ: u8 = 0x50;

// Promise flag bits stored at HEAP_TAG_PROMISE offset 8
const PROMISE_FLAG_HANDLED: i32 = 1;
const PROMISE_FLAG_UNHANDLED_QUEUED: i32 = 2;
const PROMISE_FLAG_UNHANDLED_ADDED: i32 = 4;
const PROMISE_FLAG_UNHANDLED_CONSUMED: i32 = 8;

// Microtask job kinds stored at job node offset 4
const PROMISE_JOB_FULFILL: i32 = 0;
const PROMISE_JOB_UNHANDLED: i32 = 1;
const PROMISE_JOB_REJECT: i32 = 2;

// Synthetic closure table offsets relative to Compiler::stdlib_table_base
pub(crate) const STDLIB_WRAP_OBJ_KEYS: u32 = 0;
pub(crate) const STDLIB_WRAP_OBJ_ENTRIES: u32 = 1;
pub(crate) const STDLIB_WRAP_OBJ_ASSIGN: u32 = 2;
pub(crate) const STDLIB_WRAP_ARR_IS_ARRAY: u32 = 3;
pub(crate) const STDLIB_WRAP_NUM_IS_INTEGER: u32 = 4;
pub(crate) const STDLIB_WRAP_JSON_STRINGIFY: u32 = 5;
pub(crate) const STDLIB_WRAP_MAP_CTOR: u32 = 6;
pub(crate) const STDLIB_WRAP_NOOP_CTOR: u32 = 7;
pub(crate) const STDLIB_WRAP_ITER_NEXT: u32 = 8;
pub(crate) const STDLIB_WRAP_PROMISE_CTOR: u32 = 9;
pub(crate) const STDLIB_WRAP_PROMISE_RESOLVE_STATIC: u32 = 10;
pub(crate) const STDLIB_WRAP_PROMISE_REJECT_STATIC: u32 = 11;
pub(crate) const STDLIB_WRAP_PROMISE_ALL: u32 = 12;
pub(crate) const STDLIB_WRAP_PROMISE_ALL_SETTLED: u32 = 13;
pub(crate) const STDLIB_WRAP_PROMISE_RACE: u32 = 14;
pub(crate) const STDLIB_WRAP_PROMISE_ANY: u32 = 15;
pub(crate) const STDLIB_WRAP_PROMISE_RESOLVE_FN: u32 = 16;
pub(crate) const STDLIB_WRAP_PROMISE_REJECT_FN: u32 = 17;
pub(crate) const STDLIB_WRAP_PROMISE_ALL_FULFILL: u32 = 18;
pub(crate) const STDLIB_WRAP_PROMISE_ALL_SETTLED_FULFILL: u32 = 19;
pub(crate) const STDLIB_WRAP_PROMISE_ALL_SETTLED_REJECT: u32 = 20;
pub(crate) const STDLIB_WRAP_PROMISE_ANY_REJECT: u32 = 21;
pub(crate) const STDLIB_WRAP_PROMISE_RACE_FULFILL: u32 = 22;
pub(crate) const STDLIB_WRAP_PROMISE_RACE_REJECT: u32 = 23;
pub(crate) const STDLIB_WRAP_PROMISE_FINALLY_CB: u32 = 24;
pub(crate) const STDLIB_WRAP_PROMISE_FINALLY_RESTORE: u32 = 25;
pub(crate) const STDLIB_WRAP_SET_CTOR: u32 = 26;
pub(crate) const STDLIB_WRAP_JSON_PARSE: u32 = 27;
pub(crate) const STDLIB_WRAP_ERROR_CTOR: u32 = 28;
pub(crate) const STDLIB_WRAP_REGEXP_CTOR: u32 = 29;
pub(crate) const STDLIB_WRAP_NUM_IS_FINITE: u32 = 30;
pub(crate) const STDLIB_WRAP_NUM_IS_NAN: u32 = 31;
pub(crate) const STDLIB_WRAP_NUM_IS_SAFE_INT: u32 = 32;
pub(crate) const STDLIB_WRAP_PARSE_FLOAT: u32 = 33;
pub(crate) const STDLIB_WRAP_PARSE_INT: u32 = 34;
pub(crate) const STDLIB_WRAP_NUM_CTOR: u32 = 35;
pub(crate) const STDLIB_WRAP_DATE_CTOR: u32 = 36;
pub(crate) const STDLIB_WRAP_DATE_NOW: u32 = 37;
pub(crate) const STDLIB_WRAP_DATE_PARSE: u32 = 38;
pub(crate) const STDLIB_WRAP_DATE_UTC: u32 = 39;
pub(crate) const STDLIB_WRAP_SYMBOL_CTOR: u32 = 40;
pub(crate) const STDLIB_WRAP_SYMBOL_FOR: u32 = 41;
pub(crate) const STDLIB_WRAP_SYMBOL_KEY_FOR: u32 = 42;
#[allow(dead_code)]
pub(crate) const STDLIB_WRAP_ENCODE_URI: u32 = 43;
#[allow(dead_code)]
pub(crate) const STDLIB_WRAP_ENCODE_URI_COMPONENT: u32 = 44;
#[allow(dead_code)]
pub(crate) const STDLIB_WRAP_DECODE_URI: u32 = 45;
#[allow(dead_code)]
pub(crate) const STDLIB_WRAP_DECODE_URI_COMPONENT: u32 = 46;
pub(crate) const STDLIB_WRAP_OBJECT_CTOR: u32 = 47;
pub(crate) const STDLIB_WRAP_ARRAY_CTOR: u32 = 48;
pub(crate) const STDLIB_WRAP_PROMISE_PROTO_THEN: u32 = 49;
pub(crate) const STDLIB_WRAP_PROMISE_PROTO_CATCH: u32 = 50;
pub(crate) const STDLIB_WRAP_PROMISE_PROTO_FINALLY: u32 = 51;
pub(crate) const STDLIB_WRAP_ITER_SELF: u32 = 52;
pub(crate) const STDLIB_WRAP_COUNT: u32 = 53;

#[derive(Default)]
pub(crate) struct StdlibIds {
	// Strings
	pub(crate) str_index: u32,
	pub(crate) str_input: u32,
	pub(crate) str_size: u32,
	pub(crate) str_next: u32,
	pub(crate) str_value: u32,
	pub(crate) str_done: u32,
	pub(crate) str_keys: u32,
	pub(crate) str_entries: u32,
	pub(crate) str_assign: u32,
	pub(crate) str_is_array: u32,
	pub(crate) str_is_integer: u32,
	pub(crate) str_stringify: u32,
	pub(crate) str_source: u32,
	pub(crate) str_flags: u32,
	pub(crate) str_global: u32,
	pub(crate) str_ignore_case: u32,
	pub(crate) str_multiline: u32,
	pub(crate) str_dot_all: u32,
	pub(crate) str_map_tag: u32,
	pub(crate) str_iter_tag: u32,
	pub(crate) str_slash: u32,
	pub(crate) str_lbracket: u32,
	pub(crate) str_rbracket: u32,
	pub(crate) str_lbrace: u32,
	pub(crate) str_rbrace: u32,
	pub(crate) str_comma: u32,
	pub(crate) str_colon: u32,
	pub(crate) str_quote: u32,
	pub(crate) str_empty_obj: u32,
	pub(crate) str_esc_quote: u32,
	pub(crate) str_esc_bs: u32,
	pub(crate) str_esc_b: u32,
	pub(crate) str_esc_f: u32,
	pub(crate) str_esc_n: u32,
	pub(crate) str_esc_r: u32,
	pub(crate) str_esc_t: u32,
	pub(crate) str_hex_digits: u32,
	pub(crate) str_resolve: u32,
	pub(crate) str_reject: u32,
	pub(crate) str_all: u32,
	pub(crate) str_all_settled: u32,
	pub(crate) str_race: u32,
	pub(crate) str_any: u32,
	pub(crate) str_status: u32,
	pub(crate) str_fulfilled: u32,
	pub(crate) str_rejected: u32,
	pub(crate) str_reason: u32,
	pub(crate) str_name: u32,
	pub(crate) str_message: u32,
	pub(crate) str_errors: u32,
	pub(crate) str_agg_error: u32,
	pub(crate) str_agg_msg: u32,
	pub(crate) str_promise_cycle: u32,
	pub(crate) str_promise_tag: u32,
	pub(crate) str_set_tag: u32,
	pub(crate) str_parse: u32,
	pub(crate) str_stack: u32,
	pub(crate) str_err_error: u32,
	pub(crate) str_err_type: u32,
	pub(crate) str_err_range: u32,
	pub(crate) str_err_syntax: u32,
	pub(crate) str_err_ref: u32,
	pub(crate) str_err_eval: u32,
	pub(crate) str_err_uri: u32,
	pub(crate) str_err_colon_sp: u32,
	pub(crate) str_err_stack_tail: u32,
	pub(crate) str_json_err: u32,
	pub(crate) str_true_kw: u32,
	pub(crate) str_false_kw: u32,
	pub(crate) str_null_kw: u32,
	pub(crate) str_to_json: u32,
	pub(crate) str_nl: u32,
	pub(crate) str_colon_sp: u32,
	pub(crate) str_space1: u32,
	pub(crate) str_reduce_empty: u32,
	pub(crate) str_repeat_range: u32,
	pub(crate) str_match_all_global: u32,
	pub(crate) str_replace_all_global: u32,
	pub(crate) str_cp_range: u32,
	pub(crate) str_is_finite: u32,
	pub(crate) str_is_nan: u32,
	pub(crate) str_is_safe_int: u32,
	pub(crate) str_parse_float: u32,
	pub(crate) str_parse_int: u32,
	pub(crate) str_epsilon: u32,
	pub(crate) str_max_safe_int: u32,
	pub(crate) str_min_safe_int: u32,
	pub(crate) str_max_value: u32,
	pub(crate) str_min_value: u32,
	pub(crate) str_radix_digits: u32,
	pub(crate) str_nan: u32,
	pub(crate) str_inf: u32,
	pub(crate) str_neg_inf: u32,
	pub(crate) str_dot: u32,
	pub(crate) str_minus: u32,
	pub(crate) str_range_digits: u32,
	pub(crate) str_range_radix: u32,
	pub(crate) str_now_host: u32,
	pub(crate) str_tz_host: u32,
	pub(crate) str_now: u32,
	pub(crate) str_utc: u32,
	pub(crate) str_invalid_time: u32,
	pub(crate) str_invalid_date: u32,
	pub(crate) str_plus: u32,
	pub(crate) str_t_sep: u32,
	pub(crate) str_z_suf: u32,
	pub(crate) str_gmt_suf: u32,
	// Wave 3 additions
	pub(crate) str_err_null_obj: u32,
	pub(crate) str_err_not_fn: u32,
	pub(crate) str_err_invalid_re: u32,
	pub(crate) str_err_uri_malformed: u32,
	pub(crate) str_pos_inf: u32,
	pub(crate) str_neg_inf_const: u32,
	pub(crate) str_hex_upper: u32,
	pub(crate) str_sym_for: u32,
	pub(crate) str_sym_key_for: u32,
	pub(crate) str_sym_prefix: u32,
	pub(crate) str_rparen: u32,
	pub(crate) str_wd_names: u32,
	pub(crate) str_mon_names: u32,
	pub(crate) str_comma_sp: u32,
	pub(crate) str_gmt_sp: u32,
	pub(crate) str_length: u32,
	pub(crate) str_range_exp: u32,

	// Helper function indices
	pub(crate) fn_num_is_integer: u32,
	pub(crate) fn_obj_keys: u32,
	pub(crate) fn_obj_entries: u32,
	pub(crate) fn_obj_assign_one: u32,
	pub(crate) fn_str_slice: u32,
	pub(crate) fn_str_case: u32,
	pub(crate) fn_str_starts_with: u32,
	pub(crate) fn_str_ends_with: u32,
	pub(crate) fn_str_index_of: u32,
	pub(crate) fn_str_last_index_of: u32,
	pub(crate) fn_str_char_code_at: u32,
	pub(crate) fn_str_split: u32,
	pub(crate) fn_str_substr_raw: u32,
	pub(crate) fn_map_key_eq: u32,
	pub(crate) fn_map_key_hash: u32,
	pub(crate) fn_map_rehash: u32,
	pub(crate) fn_map_new: u32,
	pub(crate) fn_map_set: u32,
	pub(crate) fn_map_get: u32,
	pub(crate) fn_map_has: u32,
	pub(crate) fn_map_delete: u32,
	pub(crate) fn_map_clear: u32,
	pub(crate) fn_map_entries_arr: u32,
	pub(crate) fn_map_keys_arr: u32,
	pub(crate) fn_map_values_arr: u32,
	pub(crate) fn_map_foreach: u32,
	pub(crate) fn_new_iter: u32,
	pub(crate) fn_iter_next: u32,
	pub(crate) fn_to_iter_array: u32,
	pub(crate) fn_new_regexp: u32,
	pub(crate) fn_re_to_str: u32,
	pub(crate) fn_re_decode_esc: u32,
	pub(crate) fn_re_is_word: u32,
	pub(crate) fn_re_char_eq: u32,
	pub(crate) fn_re_shorthand: u32,
	pub(crate) fn_re_class_test: u32,
	pub(crate) fn_re_emit: u32,
	pub(crate) fn_re_atom_end: u32,
	pub(crate) fn_re_parse_quant: u32,
	pub(crate) fn_re_compile_atom: u32,
	pub(crate) fn_re_compile_seq: u32,
	pub(crate) fn_re_compile_alt: u32,
	pub(crate) fn_re_record_last_match: u32,
	pub(crate) fn_re_get_static: u32,
	pub(crate) fn_re_vm_run: u32,
	pub(crate) fn_re_vm_search: u32,
	pub(crate) fn_re_compile_buf: u32,
	pub(crate) fn_re_test: u32,
	pub(crate) fn_str_match: u32,
	pub(crate) fn_str_replace: u32,
	pub(crate) fn_json_quote_str: u32,
	pub(crate) fn_json_stringify_rec: u32,
	pub(crate) fn_json_stringify_val: u32,
	pub(crate) fn_get_ctor_object: u32,
	pub(crate) fn_get_ctor_array: u32,
	pub(crate) fn_get_ctor_number: u32,
	pub(crate) fn_get_ctor_map: u32,
	pub(crate) fn_get_obj_json: u32,
	pub(crate) fn_arr_join: u32,
	pub(crate) fn_arr_pop: u32,
	pub(crate) fn_obj_set_getter: u32,
	pub(crate) fn_promise_alloc: u32,
	pub(crate) fn_promise_enqueue_job: u32,
	pub(crate) fn_promise_fire_reactions: u32,
	pub(crate) fn_promise_new: u32,
	pub(crate) fn_promise_resolve: u32,
	pub(crate) fn_promise_reject: u32,
	pub(crate) fn_promise_settle_resolve: u32,
	pub(crate) fn_promise_settle_reject: u32,
	pub(crate) fn_promise_then: u32,
	pub(crate) fn_promise_catch: u32,
	pub(crate) fn_promise_finally: u32,
	pub(crate) fn_promise_all: u32,
	pub(crate) fn_promise_all_settled: u32,
	pub(crate) fn_promise_race: u32,
	pub(crate) fn_promise_any: u32,
	pub(crate) fn_promise_drain: u32,
	pub(crate) fn_promise_mark_handled: u32,
	pub(crate) fn_promise_take_unhandled: u32,
	pub(crate) fn_promise_ctor_get: u32,
	// Wave 2 Batch 1: Set, Error constructors, JSON.parse
	pub(crate) fn_set_new: u32,
	pub(crate) fn_set_add: u32,
	pub(crate) fn_set_has: u32,
	pub(crate) fn_set_delete: u32,
	pub(crate) fn_set_clear: u32,
	pub(crate) fn_set_keys_arr: u32,
	pub(crate) fn_set_values_arr: u32,
	pub(crate) fn_set_entries_arr: u32,
	pub(crate) fn_set_foreach: u32,
	pub(crate) fn_get_ctor_set: u32,
	pub(crate) fn_get_builtins_table: u32,
	pub(crate) fn_new_error: u32,
	pub(crate) fn_get_ctor_error: u32,
	pub(crate) fn_jp_skip_ws: u32,
	pub(crate) fn_jp_buf_push: u32,
	pub(crate) fn_jp_buf_push_cp: u32,
	pub(crate) fn_jp_parse_str: u32,
	pub(crate) fn_jp_pow10: u32,
	pub(crate) fn_jp_parse_num: u32,
	pub(crate) fn_jp_parse_val: u32,
	pub(crate) fn_jp_revive: u32,
	pub(crate) fn_json_parse: u32,
	pub(crate) fn_js_buf_push_str: u32,
	pub(crate) fn_json_stringify_ex: u32,
	pub(crate) fn_json_stringify_full: u32,
	pub(crate) fn_re_exec: u32,
	pub(crate) fn_re_construct: u32,
	pub(crate) fn_get_ctor_regexp: u32,
	// Wave 2 item 6: Array HOFs & mutators
	pub(crate) fn_is_truthy: u32,
	pub(crate) fn_strict_eq: u32,
	pub(crate) fn_arr_norm_idx: u32,
	pub(crate) fn_arr_map: u32,
	pub(crate) fn_arr_filter: u32,
	pub(crate) fn_arr_foreach: u32,
	pub(crate) fn_arr_every: u32,
	pub(crate) fn_arr_some: u32,
	pub(crate) fn_arr_find: u32,
	pub(crate) fn_arr_find_index: u32,
	pub(crate) fn_arr_find_last: u32,
	pub(crate) fn_arr_find_last_index: u32,
	pub(crate) fn_arr_reduce: u32,
	pub(crate) fn_arr_reduce_right: u32,
	pub(crate) fn_arr_includes: u32,
	pub(crate) fn_arr_index_of: u32,
	pub(crate) fn_arr_last_index_of: u32,
	pub(crate) fn_arr_at: u32,
	pub(crate) fn_arr_shift: u32,
	pub(crate) fn_arr_unshift_one: u32,
	pub(crate) fn_arr_reverse: u32,
	pub(crate) fn_arr_fill: u32,
	pub(crate) fn_arr_copy_within: u32,
	pub(crate) fn_arr_concat_one: u32,
	pub(crate) fn_arr_splice: u32,
	pub(crate) fn_arr_flat: u32,
	pub(crate) fn_arr_flat_map: u32,
	pub(crate) fn_arr_sort_cmp: u32,
	pub(crate) fn_arr_sort: u32,
	pub(crate) fn_arr_from: u32,
	// Wave 2 item 5: String methods
	pub(crate) fn_str_trim: u32,
	pub(crate) fn_str_includes: u32,
	pub(crate) fn_str_char_at: u32,
	pub(crate) fn_str_code_point_at: u32,
	pub(crate) fn_str_pad: u32,
	pub(crate) fn_str_repeat: u32,
	pub(crate) fn_str_replace_all: u32,
	pub(crate) fn_str_search: u32,
	pub(crate) fn_str_substring: u32,
	pub(crate) fn_str_substr: u32,
	pub(crate) fn_str_at: u32,
	pub(crate) fn_str_match_all: u32,
	pub(crate) fn_str_locale_compare: u32,
	pub(crate) fn_str_from_code_point: u32,
	pub(crate) fn_str_raw: u32,
	// Wave 2 item 8: Number & globals
	pub(crate) fn_num_is_finite: u32,
	pub(crate) fn_num_is_nan: u32,
	pub(crate) fn_num_is_safe_integer: u32,
	pub(crate) fn_global_is_nan: u32,
	pub(crate) fn_global_is_finite: u32,
	pub(crate) fn_parse_float: u32,
	pub(crate) fn_parse_int: u32,
	pub(crate) fn_num_to_fixed: u32,
	pub(crate) fn_num_to_radix_str: u32,
	pub(crate) fn_num_to_precision: u32,
	// Wave 2 item 3: Date
	pub(crate) fn_date_now: u32,
	pub(crate) fn_date_tz_offset: u32,
	pub(crate) fn_date_days_from_civil: u32,
	pub(crate) fn_date_civil_from_days: u32,
	pub(crate) fn_date_time_clip: u32,
	pub(crate) fn_date_utc: u32,
	pub(crate) fn_date_parse_iso: u32,
	pub(crate) fn_date_new: u32,
	pub(crate) fn_date_get_part: u32,
	pub(crate) fn_date_pad_int: u32,
	pub(crate) fn_date_to_iso_string: u32,
	pub(crate) fn_date_to_json: u32,
	pub(crate) fn_date_to_string: u32,
	pub(crate) fn_get_ctor_date: u32,
	// Wave 2 items 7 & 11: TypedArray methods & Uint8ClampedArray rounding
	pub(crate) fn_clamp_u8_even: u32,
	pub(crate) fn_ta_elem_write: u32,
	pub(crate) fn_ta_fill: u32,
	pub(crate) fn_ta_copy_within: u32,
	pub(crate) fn_ta_index_of: u32,
	pub(crate) fn_ta_includes: u32,
	pub(crate) fn_ta_at: u32,
	pub(crate) fn_ta_foreach: u32,
	pub(crate) fn_ta_map: u32,
	pub(crate) fn_ta_filter: u32,
	pub(crate) fn_ta_reduce: u32,
	// Wave 3 additions: RegExp syntax check, Date mutators/formatters, Symbol, URI, toExponential, concat
	pub(crate) fn_re_validate_syntax: u32,
	pub(crate) fn_date_set_time: u32,
	pub(crate) fn_date_set_part: u32,
	pub(crate) fn_date_to_date_string: u32,
	pub(crate) fn_date_to_utc_string: u32,
	pub(crate) fn_sym_new: u32,
	pub(crate) fn_sym_for: u32,
	pub(crate) fn_sym_key_for: u32,
	pub(crate) fn_sym_to_str: u32,
	pub(crate) fn_get_ctor_symbol: u32,
	pub(crate) fn_uri_encode: u32,
	pub(crate) fn_uri_decode: u32,
	pub(crate) fn_num_to_exponential: u32,
	pub(crate) fn_str_concat_arr: u32,
	pub(crate) fn_to_prop_key: u32,
	pub(crate) fn_prop_key_to_val: u32,
	pub(crate) fn_is_array: u32,
}

pub(crate) fn parse_regexp_flags(flags: &str) -> i32 {
	let mut mask = 0i32;
	for b in flags.bytes() {
		match b {
			b'g' => mask |= RE_FLAG_G,
			b'i' => mask |= RE_FLAG_I,
			b'm' => mask |= RE_FLAG_M,
			b's' => mask |= RE_FLAG_S,
			b'y' => mask |= RE_FLAG_Y,
			_ => {}
		}
	}
	mask
}

impl<'s, 'a> Compiler<'s, 'a> {
	pub(crate) fn intern_stdlib_strings(&mut self) {
		self.stdlib.str_index = self.intern_string("index");
		self.stdlib.str_input = self.intern_string("input");
		self.stdlib.str_size = self.intern_string("size");
		self.stdlib.str_next = self.intern_string("next");
		self.stdlib.str_value = self.intern_string("value");
		self.stdlib.str_done = self.intern_string("done");
		self.stdlib.str_keys = self.intern_string("keys");
		self.stdlib.str_entries = self.intern_string("entries");
		self.stdlib.str_assign = self.intern_string("assign");
		self.stdlib.str_is_array = self.intern_string("isArray");
		self.stdlib.str_is_integer = self.intern_string("isInteger");
		self.stdlib.str_stringify = self.intern_string("stringify");
		self.stdlib.str_source = self.intern_string("source");
		self.stdlib.str_flags = self.intern_string("flags");
		self.stdlib.str_global = self.intern_string("global");
		self.stdlib.str_ignore_case = self.intern_string("ignoreCase");
		self.stdlib.str_multiline = self.intern_string("multiline");
		self.stdlib.str_dot_all = self.intern_string("dotAll");
		self.stdlib.str_map_tag = self.intern_string("[object Map]");
		self.stdlib.str_iter_tag = self.intern_string("[object Map Iterator]");
		self.stdlib.str_slash = self.intern_string("/");
		self.stdlib.str_lbracket = self.intern_string("[");
		self.stdlib.str_rbracket = self.intern_string("]");
		self.stdlib.str_lbrace = self.intern_string("{");
		self.stdlib.str_rbrace = self.intern_string("}");
		self.stdlib.str_comma = self.intern_string(",");
		self.stdlib.str_colon = self.intern_string(":");
		self.stdlib.str_quote = self.intern_string("\"");
		self.stdlib.str_empty_obj = self.intern_string("{}");
		self.stdlib.str_esc_quote = self.intern_string("\\\"");
		self.stdlib.str_esc_bs = self.intern_string("\\\\");
		self.stdlib.str_esc_b = self.intern_string("\\b");
		self.stdlib.str_esc_f = self.intern_string("\\f");
		self.stdlib.str_esc_n = self.intern_string("\\n");
		self.stdlib.str_esc_r = self.intern_string("\\r");
		self.stdlib.str_esc_t = self.intern_string("\\t");
		self.stdlib.str_hex_digits = self.intern_string("0123456789abcdef");
		self.stdlib.str_resolve = self.intern_string("resolve");
		self.stdlib.str_reject = self.intern_string("reject");
		self.stdlib.str_all = self.intern_string("all");
		self.stdlib.str_all_settled = self.intern_string("allSettled");
		self.stdlib.str_race = self.intern_string("race");
		self.stdlib.str_any = self.intern_string("any");
		self.stdlib.str_status = self.intern_string("status");
		self.stdlib.str_fulfilled = self.intern_string("fulfilled");
		self.stdlib.str_rejected = self.intern_string("rejected");
		self.stdlib.str_reason = self.intern_string("reason");
		self.stdlib.str_name = self.intern_string("name");
		self.stdlib.str_message = self.intern_string("message");
		self.stdlib.str_errors = self.intern_string("errors");
		self.stdlib.str_agg_error = self.intern_string("AggregateError");
		self.stdlib.str_agg_msg = self.intern_string("All promises were rejected");
		self.stdlib.str_promise_cycle = self.intern_string("Chaining cycle detected for promise");
		self.stdlib.str_promise_tag = self.intern_string("[object Promise]");
		self.stdlib.str_set_tag = self.intern_string("[object Set]");
		self.stdlib.str_parse = self.intern_string("parse");
		self.stdlib.str_stack = self.intern_string("stack");
		self.stdlib.str_err_error = self.intern_string("Error");
		self.stdlib.str_err_type = self.intern_string("TypeError");
		self.stdlib.str_err_range = self.intern_string("RangeError");
		self.stdlib.str_err_syntax = self.intern_string("SyntaxError");
		self.stdlib.str_err_ref = self.intern_string("ReferenceError");
		self.stdlib.str_err_eval = self.intern_string("EvalError");
		self.stdlib.str_err_uri = self.intern_string("URIError");
		self.stdlib.str_err_colon_sp = self.intern_string(": ");
		self.stdlib.str_err_stack_tail = self.intern_string("\n    at <anonymous>");
		self.stdlib.str_json_err = self.intern_string("Unexpected token in JSON");
		self.stdlib.str_true_kw = self.intern_string("true");
		self.stdlib.str_false_kw = self.intern_string("false");
		self.stdlib.str_null_kw = self.intern_string("null");
		self.stdlib.str_to_json = self.intern_string("toJSON");
		self.stdlib.str_nl = self.intern_string("\n");
		self.stdlib.str_colon_sp = self.intern_string(": ");
		self.stdlib.str_space1 = self.intern_string(" ");
		self.stdlib.str_reduce_empty =
			self.intern_string("Reduce of empty array with no initial value");
		self.stdlib.str_repeat_range = self.intern_string("Invalid count value");
		self.stdlib.str_match_all_global =
			self.intern_string("String.prototype.matchAll called with a non-global RegExp argument");
		self.stdlib.str_replace_all_global =
			self.intern_string("String.prototype.replaceAll called with a non-global RegExp argument");
		self.stdlib.str_cp_range = self.intern_string("Invalid code point");
		self.stdlib.str_is_finite = self.intern_string("isFinite");
		self.stdlib.str_is_nan = self.intern_string("isNaN");
		self.stdlib.str_is_safe_int = self.intern_string("isSafeInteger");
		self.stdlib.str_parse_float = self.intern_string("parseFloat");
		self.stdlib.str_parse_int = self.intern_string("parseInt");
		self.stdlib.str_epsilon = self.intern_string("EPSILON");
		self.stdlib.str_max_safe_int = self.intern_string("MAX_SAFE_INTEGER");
		self.stdlib.str_min_safe_int = self.intern_string("MIN_SAFE_INTEGER");
		self.stdlib.str_max_value = self.intern_string("MAX_VALUE");
		self.stdlib.str_min_value = self.intern_string("MIN_VALUE");
		self.stdlib.str_radix_digits =
			self.intern_string("0123456789abcdefghijklmnopqrstuvwxyz");
		self.stdlib.str_nan = self.intern_string("NaN");
		self.stdlib.str_inf = self.intern_string("Infinity");
		self.stdlib.str_neg_inf = self.intern_string("-Infinity");
		self.stdlib.str_dot = self.intern_string(".");
		self.stdlib.str_minus = self.intern_string("-");
		self.stdlib.str_range_digits =
			self.intern_string("toFixed() digits argument must be between 0 and 100");
		self.stdlib.str_range_radix =
			self.intern_string("toString() radix argument must be between 2 and 36");
		self.stdlib.str_now_host = self.intern_string("__rw_date_now_ms");
		self.stdlib.str_tz_host = self.intern_string("__rw_tz_offset_min");
		self.stdlib.str_now = self.intern_string("now");
		self.stdlib.str_utc = self.intern_string("UTC");
		self.stdlib.str_invalid_time = self.intern_string("Invalid time value");
		self.stdlib.str_invalid_date = self.intern_string("Invalid Date");
		self.stdlib.str_plus = self.intern_string("+");
		self.stdlib.str_t_sep = self.intern_string("T");
		self.stdlib.str_z_suf = self.intern_string("Z");
		self.stdlib.str_gmt_suf = self.intern_string(" UTC");
		self.stdlib.str_err_null_obj =
			self.intern_string("Cannot convert undefined or null to object");
		self.stdlib.str_err_not_fn = self.intern_string("Callback is not a function");
		self.stdlib.str_err_invalid_re = self.intern_string("Invalid regular expression");
		self.stdlib.str_err_uri_malformed = self.intern_string("URI malformed");
		self.stdlib.str_pos_inf = self.intern_string("POSITIVE_INFINITY");
		self.stdlib.str_neg_inf_const = self.intern_string("NEGATIVE_INFINITY");
		self.stdlib.str_hex_upper = self.intern_string("0123456789ABCDEF");
		self.stdlib.str_sym_for = self.intern_string("for");
		self.stdlib.str_sym_key_for = self.intern_string("keyFor");
		self.stdlib.str_sym_prefix = self.intern_string("Symbol(");
		self.stdlib.str_rparen = self.intern_string(")");
		self.stdlib.str_wd_names = self.intern_string("SunMonTueWedThuFriSat");
		self.stdlib.str_mon_names = self.intern_string("JanFebMarAprMayJunJulAugSepOctNovDec");
		self.stdlib.str_comma_sp = self.intern_string(", ");
		self.stdlib.str_gmt_sp = self.intern_string(" GMT");
		self.stdlib.str_length = self.intern_string("length");
		self.stdlib.str_range_exp =
			self.intern_string("toExponential() argument must be between 0 and 100");
	}

	pub(crate) fn reserve_stdlib_funcs(&mut self, next_idx: &mut u32) {
		macro_rules! alloc_fn {
			($field:ident) => {
				self.stdlib.$field = *next_idx;
				*next_idx += 1;
			};
		}
		alloc_fn!(fn_num_is_integer);
		alloc_fn!(fn_obj_keys);
		alloc_fn!(fn_obj_entries);
		alloc_fn!(fn_obj_assign_one);
		alloc_fn!(fn_str_slice);
		alloc_fn!(fn_str_case);
		alloc_fn!(fn_str_starts_with);
		alloc_fn!(fn_str_ends_with);
		alloc_fn!(fn_str_index_of);
		alloc_fn!(fn_str_last_index_of);
		alloc_fn!(fn_str_char_code_at);
		alloc_fn!(fn_str_split);
		alloc_fn!(fn_str_substr_raw);
		alloc_fn!(fn_map_key_eq);
		alloc_fn!(fn_map_key_hash);
		alloc_fn!(fn_map_rehash);
		alloc_fn!(fn_map_new);
		alloc_fn!(fn_map_set);
		alloc_fn!(fn_map_get);
		alloc_fn!(fn_map_has);
		alloc_fn!(fn_map_delete);
		alloc_fn!(fn_map_clear);
		alloc_fn!(fn_map_entries_arr);
		alloc_fn!(fn_map_keys_arr);
		alloc_fn!(fn_map_values_arr);
		alloc_fn!(fn_map_foreach);
		alloc_fn!(fn_new_iter);
		alloc_fn!(fn_iter_next);
		alloc_fn!(fn_to_iter_array);
		alloc_fn!(fn_new_regexp);
		alloc_fn!(fn_re_to_str);
		alloc_fn!(fn_re_decode_esc);
		alloc_fn!(fn_re_is_word);
		alloc_fn!(fn_re_char_eq);
		alloc_fn!(fn_re_shorthand);
		alloc_fn!(fn_re_class_test);
		alloc_fn!(fn_re_emit);
		alloc_fn!(fn_re_atom_end);
		alloc_fn!(fn_re_parse_quant);
		alloc_fn!(fn_re_compile_atom);
		alloc_fn!(fn_re_compile_seq);
		alloc_fn!(fn_re_compile_alt);
		alloc_fn!(fn_re_record_last_match);
		alloc_fn!(fn_re_get_static);
		alloc_fn!(fn_re_vm_run);
		alloc_fn!(fn_re_vm_search);
		alloc_fn!(fn_re_compile_buf);
		alloc_fn!(fn_re_test);
		alloc_fn!(fn_str_match);
		alloc_fn!(fn_str_replace);
		alloc_fn!(fn_json_quote_str);
		alloc_fn!(fn_json_stringify_rec);
		alloc_fn!(fn_json_stringify_val);
		alloc_fn!(fn_get_ctor_object);
		alloc_fn!(fn_get_ctor_array);
		alloc_fn!(fn_get_ctor_number);
		alloc_fn!(fn_get_ctor_map);
		alloc_fn!(fn_get_obj_json);
		alloc_fn!(fn_arr_join);
		alloc_fn!(fn_arr_pop);
		alloc_fn!(fn_obj_set_getter);
		alloc_fn!(fn_promise_alloc);
		alloc_fn!(fn_promise_enqueue_job);
		alloc_fn!(fn_promise_fire_reactions);
		alloc_fn!(fn_promise_new);
		alloc_fn!(fn_promise_resolve);
		alloc_fn!(fn_promise_reject);
		alloc_fn!(fn_promise_settle_resolve);
		alloc_fn!(fn_promise_settle_reject);
		alloc_fn!(fn_promise_then);
		alloc_fn!(fn_promise_catch);
		alloc_fn!(fn_promise_finally);
		alloc_fn!(fn_promise_all);
		alloc_fn!(fn_promise_all_settled);
		alloc_fn!(fn_promise_race);
		alloc_fn!(fn_promise_any);
		alloc_fn!(fn_promise_drain);
		alloc_fn!(fn_promise_mark_handled);
		alloc_fn!(fn_promise_take_unhandled);
		alloc_fn!(fn_promise_ctor_get);
		alloc_fn!(fn_set_new);
		alloc_fn!(fn_set_add);
		alloc_fn!(fn_set_has);
		alloc_fn!(fn_set_delete);
		alloc_fn!(fn_set_clear);
		alloc_fn!(fn_set_keys_arr);
		alloc_fn!(fn_set_values_arr);
		alloc_fn!(fn_set_entries_arr);
		alloc_fn!(fn_set_foreach);
		alloc_fn!(fn_get_ctor_set);
		alloc_fn!(fn_get_builtins_table);
		alloc_fn!(fn_new_error);
		alloc_fn!(fn_get_ctor_error);
		alloc_fn!(fn_jp_skip_ws);
		alloc_fn!(fn_jp_buf_push);
		alloc_fn!(fn_jp_buf_push_cp);
		alloc_fn!(fn_jp_parse_str);
		alloc_fn!(fn_jp_pow10);
		alloc_fn!(fn_jp_parse_num);
		alloc_fn!(fn_jp_parse_val);
		alloc_fn!(fn_jp_revive);
		alloc_fn!(fn_json_parse);
		alloc_fn!(fn_js_buf_push_str);
		alloc_fn!(fn_json_stringify_ex);
		alloc_fn!(fn_json_stringify_full);
		alloc_fn!(fn_re_exec);
		alloc_fn!(fn_re_construct);
		alloc_fn!(fn_get_ctor_regexp);
		alloc_fn!(fn_is_truthy);
		alloc_fn!(fn_strict_eq);
		alloc_fn!(fn_arr_norm_idx);
		alloc_fn!(fn_arr_map);
		alloc_fn!(fn_arr_filter);
		alloc_fn!(fn_arr_foreach);
		alloc_fn!(fn_arr_every);
		alloc_fn!(fn_arr_some);
		alloc_fn!(fn_arr_find);
		alloc_fn!(fn_arr_find_index);
		alloc_fn!(fn_arr_find_last);
		alloc_fn!(fn_arr_find_last_index);
		alloc_fn!(fn_arr_reduce);
		alloc_fn!(fn_arr_reduce_right);
		alloc_fn!(fn_arr_includes);
		alloc_fn!(fn_arr_index_of);
		alloc_fn!(fn_arr_last_index_of);
		alloc_fn!(fn_arr_at);
		alloc_fn!(fn_arr_shift);
		alloc_fn!(fn_arr_unshift_one);
		alloc_fn!(fn_arr_reverse);
		alloc_fn!(fn_arr_fill);
		alloc_fn!(fn_arr_copy_within);
		alloc_fn!(fn_arr_concat_one);
		alloc_fn!(fn_arr_splice);
		alloc_fn!(fn_arr_flat);
		alloc_fn!(fn_arr_flat_map);
		alloc_fn!(fn_arr_sort_cmp);
		alloc_fn!(fn_arr_sort);
		alloc_fn!(fn_arr_from);
		alloc_fn!(fn_str_trim);
		alloc_fn!(fn_str_includes);
		alloc_fn!(fn_str_char_at);
		alloc_fn!(fn_str_code_point_at);
		alloc_fn!(fn_str_pad);
		alloc_fn!(fn_str_repeat);
		alloc_fn!(fn_str_replace_all);
		alloc_fn!(fn_str_search);
		alloc_fn!(fn_str_substring);
		alloc_fn!(fn_str_substr);
		alloc_fn!(fn_str_at);
		alloc_fn!(fn_str_match_all);
		alloc_fn!(fn_str_locale_compare);
		alloc_fn!(fn_str_from_code_point);
		alloc_fn!(fn_str_raw);
		alloc_fn!(fn_num_is_finite);
		alloc_fn!(fn_num_is_nan);
		alloc_fn!(fn_num_is_safe_integer);
		alloc_fn!(fn_global_is_nan);
		alloc_fn!(fn_global_is_finite);
		alloc_fn!(fn_parse_float);
		alloc_fn!(fn_parse_int);
		alloc_fn!(fn_num_to_fixed);
		alloc_fn!(fn_num_to_radix_str);
		alloc_fn!(fn_num_to_precision);
		alloc_fn!(fn_date_now);
		alloc_fn!(fn_date_tz_offset);
		alloc_fn!(fn_date_days_from_civil);
		alloc_fn!(fn_date_civil_from_days);
		alloc_fn!(fn_date_time_clip);
		alloc_fn!(fn_date_utc);
		alloc_fn!(fn_date_parse_iso);
		alloc_fn!(fn_date_new);
		alloc_fn!(fn_date_get_part);
		alloc_fn!(fn_date_pad_int);
		alloc_fn!(fn_date_to_iso_string);
		alloc_fn!(fn_date_to_json);
		alloc_fn!(fn_date_to_string);
		alloc_fn!(fn_get_ctor_date);
		alloc_fn!(fn_clamp_u8_even);
		alloc_fn!(fn_ta_elem_write);
		alloc_fn!(fn_ta_fill);
		alloc_fn!(fn_ta_copy_within);
		alloc_fn!(fn_ta_index_of);
		alloc_fn!(fn_ta_includes);
		alloc_fn!(fn_ta_at);
		alloc_fn!(fn_ta_foreach);
		alloc_fn!(fn_ta_map);
		alloc_fn!(fn_ta_filter);
		alloc_fn!(fn_ta_reduce);
		alloc_fn!(fn_re_validate_syntax);
		alloc_fn!(fn_date_set_time);
		alloc_fn!(fn_date_set_part);
		alloc_fn!(fn_date_to_date_string);
		alloc_fn!(fn_date_to_utc_string);
		alloc_fn!(fn_sym_new);
		alloc_fn!(fn_sym_for);
		alloc_fn!(fn_sym_key_for);
		alloc_fn!(fn_sym_to_str);
		alloc_fn!(fn_get_ctor_symbol);
		alloc_fn!(fn_uri_encode);
		alloc_fn!(fn_uri_decode);
		alloc_fn!(fn_num_to_exponential);
		alloc_fn!(fn_str_concat_arr);
		alloc_fn!(fn_to_prop_key);
		alloc_fn!(fn_prop_key_to_val);
		alloc_fn!(fn_is_array);
	}

	pub(crate) fn emit_stdlib_helpers(&mut self) {
		self.emit_stdlib_obj_num_helpers();
		self.emit_stdlib_str_helpers();
		self.emit_stdlib_map_iter_helpers();
		self.emit_stdlib_re_basics();
		self.emit_stdlib_re_parser();
		self.emit_stdlib_re_vm();
		self.emit_stdlib_re_str_ops();
		self.emit_stdlib_json_helpers();
		self.emit_stdlib_ctor_and_arr_helpers();
		self.emit_stdlib_promise_core();
		self.emit_stdlib_promise_agg();
		emit_w2_set_helpers(self);
		emit_w2_error_helpers(self);
		emit_w2_json_parse_helpers(self);
		emit_w2_stringify_ex_helpers(self);
		emit_w2_regexp_ext_helpers(self);
		emit_w2_array_hof_helpers(self);
		emit_w2_array_mut_helpers(self);
		emit_w2_string_ext_helpers(self);
		emit_w2_number_helpers(self);
		emit_w2_date_helpers(self);
		emit_w2_ta_ext_helpers(self);
		emit_w3_stdlib_additions(self);
	}

	#[inline(never)]
	fn emit_stdlib_obj_num_helpers(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 1. __num_is_integer(v: i64) -> i32
		{
			let t = self.add_type(&[T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let l_tag = cb.add_local(T_I32);
			let l_f = cb.add_local(T_F64);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			// Non-number tags sit in [TAG_HI_UNDEF, TAG_HI_TA] (unsigned).
			cb.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_GE_U)
				.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(0).op(OP_F64_REINTERPRET_I64).local_set(l_f);
			// Reject NaN (f != f) and +/-Infinity (f - f != 0.0).
			cb.local_get(l_f).local_get(l_f).op(OP_F64_NE).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_f)
				.local_get(l_f)
				.op(OP_F64_SUB)
				.f64_const(0.0)
				.op(OP_F64_NE)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_f)
				.op(OP_F64_TRUNC)
				.local_get(l_f)
				.op(OP_F64_EQ);
			check_fn!(fn_num_is_integer, t, cb);
		}

		// 2. __obj_keys(v: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I64);
			let l_i = cb.add_local(T_I32);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_arr);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			// ECMA-262 Object.keys(null | undefined) throws TypeError.
			cb.local_get(l_tag)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL)
				.i32_const(BUILTIN_SLOT_TYPE_ERROR)
				.i32_const(self.stdlib.str_err_null_obj as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.i64_store(0);
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);

			// Closure (TAG_HI_CLOSURE): enumerate its optional expando properties bag at offset 12.
			cb.local_get(l_tag).i32_const(TAG_HI_CLOSURE).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.box_tag_from_payload(TAG_HI_OBJ)
				.call(self.stdlib.fn_obj_keys)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();

			// Proxy (HEAP_TAG_PROXY): honor handler.ownKeys(target), else delegate to target
			cb.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_pown = cb.add_local(T_I64);
			let l_pres = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			let k_own_keys = self.intern_string("ownKeys");
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_own_keys as i32)
				.call(self.fn_obj_get)
				.local_tee(l_pown)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_pown)
				.i32_const(1)
				.local_get(l_ptarget)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_pres);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.local_get(l_pres)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_pres).op(OP_RETURN);
			cb.end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.call(self.stdlib.fn_obj_keys)
				.op(OP_RETURN);
			cb.end();
			// Plain object (HEAP_TAG_OBJ)
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let str_proto_k = self.intern_string("__proto__") as i32;
			let str_super_k = self.intern_string("__super__") as i32;
			let l_kptr = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			let l_ep = cb.add_local(T_I32);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_ep)
				.i32_load(0)
				.local_tee(l_kptr);
			cb.i32_const(str_proto_k)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.local_get(l_kptr)
				.i32_const(str_super_k)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND);
			Self::emit_is_hidden_or_sym_key(&mut cb, l_kptr);
			cb.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.local_get(l_ep)
				.i32_load(4)
				.i32_const(4)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_arr)
				.local_get(l_kptr)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();

			// Array -> ["0", "2", ...] skipping sparse holes (VAL_HOLE)
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_arr_cap = cb.add_local(T_I32);
			let l_arr_items = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.local_get(l_ptr).i32_load(8).local_set(l_arr_cap);
			cb.local_get(l_cnt)
				.local_get(l_arr_cap)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_arr_cap).local_set(l_cnt);
			cb.end();
			cb.local_get(l_ptr).i32_load(12).local_set(l_arr_items);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_arr_items)
				.local_get(l_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.i64_const(VAL_HOLE)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_arr)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.call(self.fn_f64_to_str)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();

			// String -> ["0", "1", ...]
			cb.local_get(l_tag)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_arr)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.call(self.fn_f64_to_str)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_arr);
			check_fn!(fn_obj_keys, t, cb);
		}

		// 3. __obj_entries(v: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I64);
			let l_pair = cb.add_local(T_I64);
			let l_ep = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_arr);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			// ECMA-262 Object.entries(null | undefined) throws TypeError.
			cb.local_get(l_tag)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL)
				.i32_const(BUILTIN_SLOT_TYPE_ERROR)
				.i32_const(self.stdlib.str_err_null_obj as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.i64_store(0);
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);

			// Closure (TAG_HI_CLOSURE): enumerate its optional expando properties bag at offset 12.
			cb.local_get(l_tag).i32_const(TAG_HI_CLOSURE).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.box_tag_from_payload(TAG_HI_OBJ)
				.call(self.stdlib.fn_obj_entries)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();

			// Proxy (HEAP_TAG_PROXY): enumerate via fn_obj_keys (honoring ownKeys trap),
			// skip Symbol keys and non-enumerable properties, and read values via fn_obj_get.
			cb.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let str_enum_k = self.intern_string("enumerable") as i32;
			let l_pkeys = cb.add_local(T_I64);
			let l_pklen = cb.add_local(T_I32);
			let l_pkval = cb.add_local(T_I64);
			let l_pkptr = cb.add_local(T_I32);
			let l_pdesc = cb.add_local(T_I64);
			let l_pskip = cb.add_local(T_I32);
			cb.local_get(0)
				.call(self.stdlib.fn_obj_keys)
				.local_tee(l_pkeys)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_pklen);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_pklen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_pkeys)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_set(l_pkval);
			cb.i32_const(0).local_set(l_pskip);
			// Object.entries ignores Symbol keys.
			cb.local_get(l_pkval)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_pkval)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_pskip);
			cb.end();
			cb.end();
			cb.local_get(l_pskip).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_pkval)
				.call(self.fn_obj_get_own_prop_desc)
				.local_tee(l_pdesc)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_pdesc)
				.i32_const(str_enum_k)
				.call(self.fn_obj_get)
				.call(self.fn_is_truthy)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_pskip);
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_pskip).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pkval)
				.call(self.stdlib.fn_to_prop_key)
				.local_set(l_pkptr);
			cb.i32_const(2).call(self.fn_new_arr).local_set(l_pair);
			cb.local_get(l_pair)
				.local_get(l_pkval)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_pair)
				.local_get(0)
				.local_get(l_pkptr)
				.call(self.fn_obj_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_arr)
				.local_get(l_pair)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let str_proto_k = self.intern_string("__proto__") as i32;
			let str_super_k = self.intern_string("__super__") as i32;
			let l_kptr = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_ep)
				.i32_load(0)
				.local_tee(l_kptr);
			cb.i32_const(str_proto_k)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.local_get(l_kptr)
				.i32_const(str_super_k)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND);
			Self::emit_is_hidden_or_sym_key(&mut cb, l_kptr);
			cb.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.local_get(l_ep)
				.i32_load(4)
				.i32_const(4)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(2).call(self.fn_new_arr).local_set(l_pair);
			cb.local_get(l_pair)
				.local_get(l_kptr)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_pair)
				.local_get(0)
				.local_get(l_kptr)
				.call(self.fn_obj_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_arr)
				.local_get(l_pair)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();

			// Array -> [["0", el0], ...]
			cb.local_get(l_tag).i32_const(TAG_HI_ARR).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.i32_const(2).call(self.fn_new_arr).local_set(l_pair);
			cb.local_get(l_pair)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.call(self.fn_f64_to_str)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_pair)
				.local_get(l_entries)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_arr)
				.local_get(l_pair)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();

			// String -> [["0", ch0], ...]
			cb.local_get(l_tag).i32_const(TAG_HI_STR).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.i32_const(2).call(self.fn_new_arr).local_set(l_pair);
			cb.local_get(l_pair)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.call(self.fn_f64_to_str)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_pair)
				.local_get(l_ptr)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_const(1)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_arr)
				.local_get(l_pair)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_arr);
			check_fn!(fn_obj_entries, t, cb);
		}

		// 4. __obj_assign_one(target: i64, src: i64) -> void
		{
			let str_proto_k = self.intern_string("__proto__") as i32;
			let str_super_k = self.intern_string("__super__") as i32;
			let t = self.add_type(&[T_I64, T_I64], &[]);
			let mut cb = CodeBuilder::new(2);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_kptr = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.local_get(1).extract_tag_hi().local_set(l_tag);
			cb.local_get(1).op(OP_I32_WRAP_I64).local_set(l_ptr);
			// Closure: unwrap optional expando bag at offset 12
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Proxy: enumerate via fn_obj_keys (honoring ownKeys trap), check enumerability
			// via getOwnPropertyDescriptor when present, and read values via fn_obj_get so
			// Proxy targets (e.g. Immer's internal draft state) never leak into Object.assign/{...p}.
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let str_enum_k = self.intern_string("enumerable") as i32;
			let l_pkeys = cb.add_local(T_I64);
			let l_pklen = cb.add_local(T_I32);
			let l_pkval = cb.add_local(T_I64);
			let l_pkptr = cb.add_local(T_I32);
			let l_pdesc = cb.add_local(T_I64);
			let l_pskip = cb.add_local(T_I32);
			cb.local_get(1)
				.call(self.stdlib.fn_obj_keys)
				.local_tee(l_pkeys)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_pklen);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_pklen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_pkeys)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_set(l_pkval);
			cb.i32_const(0).local_set(l_pskip);
			cb.local_get(1)
				.local_get(l_pkval)
				.call(self.fn_obj_get_own_prop_desc)
				.local_tee(l_pdesc)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_pdesc)
				.i32_const(str_enum_k)
				.call(self.fn_obj_get)
				.call(self.fn_is_truthy)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_pskip);
			cb.end();
			cb.end();
			cb.local_get(l_pskip).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pkval)
				.call(self.stdlib.fn_to_prop_key)
				.local_set(l_pkptr);
			cb.local_get(0)
				.local_get(l_pkptr)
				.local_get(1)
				.local_get(l_pkptr)
				.call(self.fn_obj_get)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			// Reload entries pointer each iteration in case a getter mutates src.
			let l_ep = cb.add_local(T_I32);
			cb.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_ep)
				.i32_load(0)
				.local_tee(l_kptr);
			cb.i32_const(str_proto_k)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.local_get(l_kptr)
				.i32_const(str_super_k)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.local_get(l_ep)
				.i32_load(4)
				.i32_const(4)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_kptr)
				.local_get(1)
				.local_get(l_kptr)
				.call(self.fn_obj_get)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			// Array: copy indices "0"..len-1 into target
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.call(self.fn_f64_to_str)
				.local_get(1)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			check_fn!(fn_obj_assign_one, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_str_helpers(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 5. __str_slice(recv: i64, begin: i64, end: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_e = cb.add_local(T_I32);
			cb.local_get(0).call(self.fn_to_str).local_tee(l_ptr);
			cb.i32_load(4).local_set(l_len);

			cb.i32_const(0).local_set(l_b);
			cb.local_get(1)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(1)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_b);
			cb.end();
			cb.local_get(l_b).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_len).local_get(l_b).op(OP_I32_ADD).local_set(l_b);
			cb.local_get(l_b).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_b);
			cb.end();
			cb.else_();
			cb.local_get(l_b).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_len).local_set(l_b);
			cb.end();
			cb.end();

			cb.local_get(l_len).local_set(l_e);
			cb.local_get(2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_e);
			cb.end();
			cb.local_get(l_e).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_len).local_get(l_e).op(OP_I32_ADD).local_set(l_e);
			cb.local_get(l_e).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_e);
			cb.end();
			cb.else_();
			cb.local_get(l_e).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_len).local_set(l_e);
			cb.end();
			cb.end();

			cb.local_get(l_e).local_get(l_b).op(OP_I32_LE_S).if_(T_VOID);
			cb.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_ptr)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_b)
				.op(OP_I32_ADD)
				.local_get(l_e)
				.local_get(l_b)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR);
			check_fn!(fn_str_slice, t, cb);
		}

		// 6. __str_case(strPtr: i32, toUpper: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_len = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_ch = cb.add_local(T_I32);
			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.local_get(l_len)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).local_get(l_len).i32_store(4);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_ch);
			cb.local_get(1).if_(T_VOID);
			cb.local_get(l_ch)
				.i32_const(97)
				.op(OP_I32_GE_U)
				.local_get(l_ch)
				.i32_const(122)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_ch).i32_const(32).op(OP_I32_SUB).local_set(l_ch);
			cb.end();
			cb.else_();
			cb.local_get(l_ch)
				.i32_const(65)
				.op(OP_I32_GE_U)
				.local_get(l_ch)
				.i32_const(90)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_ch).i32_const(32).op(OP_I32_ADD).local_set(l_ch);
			cb.end();
			cb.end();
			cb.local_get(l_out)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.local_get(l_ch)
				.i32_store8(8);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_out);
			check_fn!(fn_str_case, t, cb);
		}

		// 7. __str_starts_with(strPtr: i32, searchPtr: i32, posVal: i64) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_len = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.local_get(1).i32_load(4).local_set(l_slen);
			cb.i32_const(0).local_set(l_pos);
			cb.local_get(2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_pos);
			cb.local_get(l_pos).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_pos);
			cb.end();
			cb.local_get(0)
				.local_get(l_pos)
				.call(self.fn_str_u16_to_byte)
				.local_set(l_pos);
			cb.end();
			cb.local_get(l_pos)
				.local_get(l_slen)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_GT_S)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_get(1)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i32_const(1);
			check_fn!(fn_str_starts_with, t, cb);
		}

		// 8. __str_ends_with(strPtr: i32, searchPtr: i32, endPosVal: i64) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_len = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_end = cb.add_local(T_I32);
			let l_start = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.local_get(1).i32_load(4).local_set(l_slen);
			cb.local_get(l_len).local_set(l_end);
			cb.local_get(2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_end);
			cb.local_get(l_end).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_end);
			cb.end();
			cb.local_get(0)
				.local_get(l_end)
				.call(self.fn_str_u16_to_byte)
				.local_set(l_end);
			cb.end();
			cb.local_get(l_slen).local_get(l_end).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_end)
				.local_get(l_slen)
				.op(OP_I32_SUB)
				.local_set(l_start);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_start)
				.op(OP_I32_ADD)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_get(1)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i32_const(1);
			check_fn!(fn_str_ends_with, t, cb);
		}

		// 9. __str_index_of(strPtr: i32, searchPtr: i32, fromVal: i64) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_len = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_max = cb.add_local(T_I32);
			let l_j = cb.add_local(T_I32);
			let l_ok = cb.add_local(T_I32);
			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.local_get(1).i32_load(4).local_set(l_slen);
			cb.i32_const(0).local_set(l_pos);
			cb.local_get(2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_pos);
			cb.local_get(l_pos).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_pos);
			cb.end();
			cb.local_get(l_pos).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_len).local_set(l_pos);
			cb.end();
			cb.end();
			cb.local_get(l_slen).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pos).op(OP_RETURN);
			cb.end();
			cb.local_get(l_slen).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(-1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_len).local_get(l_slen).op(OP_I32_SUB).local_set(l_max);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pos).local_get(l_max).op(OP_I32_GT_S).br_if(1);
			cb.i32_const(1).local_set(l_ok);
			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_get(1)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_ok);
			cb.br(2);
			cb.end();
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_pos).op(OP_RETURN);
			cb.end();
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.br(0);
			cb.end().end();
			cb.i32_const(-1);
			check_fn!(fn_str_index_of, t, cb);
		}

		// 10. __str_last_index_of(strPtr: i32, searchPtr: i32, fromVal: i64) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_len = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_max = cb.add_local(T_I32);
			let l_f = cb.add_local(T_F64);
			let l_j = cb.add_local(T_I32);
			let l_ok = cb.add_local(T_I32);
			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.local_get(1).i32_load(4).local_set(l_slen);
			cb.local_get(l_slen).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(-1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_len).local_get(l_slen).op(OP_I32_SUB).local_set(l_max);
			cb.local_get(l_max).local_set(l_pos);
			cb.local_get(2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(2).call(self.fn_to_f64).local_tee(l_f);
			// NaN means search from end in JS lastIndexOf
			cb.local_get(l_f).op(OP_F64_EQ).if_(T_VOID);
			cb.local_get(l_f).call(self.fn_f64_to_i32).local_set(l_pos);
			cb.local_get(l_pos).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_pos);
			cb.end();
			cb.local_get(l_pos).local_get(l_max).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_max).local_set(l_pos);
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_slen).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pos).op(OP_RETURN);
			cb.end();
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pos).i32_const(0).op(OP_I32_LT_S).br_if(1);
			cb.i32_const(1).local_set(l_ok);
			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_get(1)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_ok);
			cb.br(2);
			cb.end();
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_pos).op(OP_RETURN);
			cb.end();
			cb.local_get(l_pos).i32_const(1).op(OP_I32_SUB).local_set(l_pos);
			cb.br(0);
			cb.end().end();
			cb.i32_const(-1);
			check_fn!(fn_str_last_index_of, t, cb);
		}

		// 11. __str_char_code_at(strPtr: i32, idxVal: i64) -> f64
		{
			let t = self.add_type(&[T_I32, T_I64], &[T_F64]);
			let mut cb = CodeBuilder::new(2);
			let l_len = cb.add_local(T_I32);
			let l_target = cb.add_local(T_I32);
			let l_bi = cb.add_local(T_I32);
			let l_ui = cb.add_local(T_I32);
			let l_b0 = cb.add_local(T_I32);
			let l_b1 = cb.add_local(T_I32);
			let l_b2 = cb.add_local(T_I32);
			let l_cp = cb.add_local(T_I32);
			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.i32_const(0).local_set(l_target);
			cb.local_get(1)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(1)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_target);
			cb.end();
			cb.local_get(l_target).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.f64_const(f64::NAN).op(OP_RETURN);
			cb.end();
			cb.i32_const(0).local_set(l_bi);
			cb.i32_const(0).local_set(l_ui);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_bi).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_b0);
			cb.local_get(l_b0).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_b0).op(OP_F64_CONVERT_I32_U).op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xe0)
				.op(OP_I32_AND)
				.i32_const(0xc0)
				.op(OP_I32_EQ)
				.local_get(l_bi)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(9)
				.local_set(l_b1);
			cb.local_get(l_b0)
				.i32_const(0x1f)
				.op(OP_I32_AND)
				.i32_const(6)
				.op(OP_I32_SHL)
				.local_get(l_b1)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.local_set(l_cp);
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_cp).op(OP_F64_CONVERT_I32_U).op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(2).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xf0)
				.op(OP_I32_AND)
				.i32_const(0xe0)
				.op(OP_I32_EQ)
				.local_get(l_bi)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(9)
				.local_set(l_b1);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(10)
				.local_set(l_b2);
			cb.local_get(l_b0)
				.i32_const(0x0f)
				.op(OP_I32_AND)
				.i32_const(12)
				.op(OP_I32_SHL)
				.local_get(l_b1)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.i32_const(6)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_b2)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.local_set(l_cp);
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_cp).op(OP_F64_CONVERT_I32_U).op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(3).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_b0).op(OP_F64_CONVERT_I32_U).op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.end();
			cb.end();
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.f64_const(f64::NAN);
			check_fn!(fn_str_char_code_at, t, cb);
		}

		// 12. __str_split(strPtr: i32, sepVal: i64, limitVal: i64) -> i64
		{
			let t = self.add_type(&[T_I32, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_arr = cb.add_local(T_I64);
			let l_len = cb.add_local(T_I32);
			let l_sep = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_lim = cb.add_local(T_I32);
			let l_count = cb.add_local(T_I32);
			let l_start = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_j = cb.add_local(T_I32);
			let l_ok = cb.add_local(T_I32);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_arr);
			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.i32_const(0x7fff_ffff).local_set(l_lim);
			cb.local_get(2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_lim);
			cb.local_get(l_lim).i32_const(0).op(OP_I32_LE_S).if_(T_VOID);
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();
			cb.end();

			cb.local_get(1).i64_const(VAL_UNDEF).op(OP_I64_EQ).if_(T_VOID);
			cb.local_get(l_arr)
				.local_get(0)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();

			// RegExp separator branch (MDN: Global_Objects/String/split):
			// splices capturing groups into result, skips empty match at boundary.
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_REGEXP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_pat = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_re_ptr = cb.add_local(T_I32);
			let l_st = cb.add_local(T_I32);
			let l_caps = cb.add_local(T_I32);
			let l_groups = cb.add_local(T_I32);
			let l_search_from = cb.add_local(T_I32);
			let l_cs = cb.add_local(T_I32);
			let l_ce = cb.add_local(T_I32);
			let l_g = cb.add_local(T_I32);
			let l_gc = cb.add_local(T_I32);
			let l_ge = cb.add_local(T_I32);
			cb.local_get(1).op(OP_I32_WRAP_I64).local_tee(l_re_ptr);
			cb.i32_load(16).local_set(l_pat);
			cb.local_get(l_re_ptr).i32_load(24).local_set(l_flags);
			// Cache compiled regex bytecode on HEAP_TAG_REGEXP offset +4.
			cb.local_get(l_re_ptr).i32_load(4).local_tee(l_st);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pat)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_pat)
				.i32_load(4)
				.local_get(l_flags)
				.call(self.stdlib.fn_re_compile_buf)
				.local_tee(l_st);
			cb.local_get(l_re_ptr).local_get(l_st).i32_store(4);
			cb.end();
			cb.local_get(l_st).i32_load(20).local_set(l_groups);
			cb.local_get(l_groups).i32_const(RE_MAX_GROUPS).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(RE_MAX_GROUPS).local_set(l_groups);
			cb.end();
			cb.i32_const(RE_MAX_GROUPS * 8).call(self.fn_alloc).local_set(l_caps);
			cb.i32_const(0).local_set(l_count);
			cb.i32_const(0).local_set(l_start);
			cb.i32_const(0).local_set(l_search_from);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_count).local_get(l_lim).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_search_from)
				.local_get(l_len)
				.op(OP_I32_GT_U)
				.br_if(1);
			cb.local_get(l_st)
				.i32_load(8)
				.local_get(l_pat)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.local_get(l_search_from)
				.local_get(l_flags)
				.local_get(l_caps)
				.local_get(l_groups)
				.i32_const(1)
				.op(OP_I32_SHL)
				.call(self.stdlib.fn_re_vm_search)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_caps).i32_load(0).local_set(l_cs);
			cb.local_get(l_caps).i32_load(4).local_set(l_ce);
			cb.local_get(l_cs)
				.local_get(l_ce)
				.op(OP_I32_EQ)
				.local_get(l_ce)
				.local_get(l_start)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_search_from).i32_const(1).op(OP_I32_ADD).local_set(l_search_from);
			cb.br(1);
			cb.end();
			cb.local_get(l_cs)
				.local_get(l_len)
				.op(OP_I32_EQ)
				.local_get(l_ce)
				.local_get(l_len)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.br_if(1);
			cb.local_get(l_arr)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_start)
				.op(OP_I32_ADD)
				.local_get(l_cs)
				.local_get(l_start)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_count).i32_const(1).op(OP_I32_ADD).local_set(l_count);
			cb.i32_const(1).local_set(l_g);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_g).local_get(l_groups).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_count).local_get(l_lim).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_caps)
				.local_get(l_g)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_set(l_gc);
			cb.local_get(l_caps)
				.local_get(l_g)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(4)
				.local_set(l_ge);
			cb.local_get(l_gc)
				.i32_const(0)
				.op(OP_I32_LT_S)
				.local_get(l_ge)
				.local_get(l_gc)
				.op(OP_I32_LT_S)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_arr)
				.i64_const(VAL_UNDEF)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.else_();
			cb.local_get(l_arr)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_gc)
				.op(OP_I32_ADD)
				.local_get(l_ge)
				.local_get(l_gc)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_count).i32_const(1).op(OP_I32_ADD).local_set(l_count);
			cb.local_get(l_g).i32_const(1).op(OP_I32_ADD).local_set(l_g);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ce).local_set(l_start);
			cb.local_get(l_ce).local_get(l_cs).op(OP_I32_LE_S).if_(T_VOID);
			cb.local_get(l_ce).i32_const(1).op(OP_I32_ADD).local_set(l_search_from);
			cb.else_();
			cb.local_get(l_ce).local_set(l_search_from);
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.local_get(l_caps).call(self.fn_free);
			cb.local_get(l_count).local_get(l_lim).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_arr)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_start)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.local_get(l_start)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end().end();

			cb.local_get(1).call(self.fn_to_str).local_tee(l_sep);
			cb.i32_load(4).local_set(l_slen);
			cb.i32_const(0).local_set(l_count);

			// Empty separator splits into single-byte/char strings
			cb.local_get(l_slen).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(0).local_set(l_pos);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pos)
				.local_get(l_len)
				.op(OP_I32_GE_U)
				.local_get(l_count)
				.local_get(l_lim)
				.op(OP_I32_GE_U)
				.op(OP_I32_OR)
				.br_if(1);
			cb.local_get(l_arr)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_const(1)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.local_get(l_count).i32_const(1).op(OP_I32_ADD).local_set(l_count);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_start);
			cb.i32_const(0).local_set(l_pos);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pos)
				.local_get(l_slen)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_GT_U)
				.br_if(1);
			cb.local_get(l_count).local_get(l_lim).op(OP_I32_GE_U).br_if(1);
			cb.i32_const(1).local_set(l_ok);
			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_get(l_sep)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_ok);
			cb.br(2);
			cb.end();
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_arr)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_start)
				.op(OP_I32_ADD)
				.local_get(l_pos)
				.local_get(l_start)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_count).i32_const(1).op(OP_I32_ADD).local_set(l_count);
			cb.local_get(l_pos)
				.local_get(l_slen)
				.op(OP_I32_ADD)
				.local_tee(l_pos)
				.local_set(l_start);
			cb.else_();
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.end();
			cb.br(0);
			cb.end().end();

			cb.local_get(l_count).local_get(l_lim).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_arr)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_start)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.local_get(l_start)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_arr);
			check_fn!(fn_str_split, t, cb);
		}

		// 13. __str_substr_raw(baseAddr: i32, len: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_out = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.local_get(1).i32_const(0).op(OP_I32_LE_S).if_(T_VOID);
			cb.i32_const(self.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(1)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).local_get(1).i32_store(4);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(1).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_out)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_store8(8);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_out);
			check_fn!(fn_str_substr_raw, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_map_iter_helpers(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 14. __map_key_eq(a: i64, b: i64) -> i32 (SameValueZero)
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_ta = cb.add_local(T_I32);
			let l_tb = cb.add_local(T_I32);
			let l_fa = cb.add_local(T_F64);
			let l_fb = cb.add_local(T_F64);
			cb.local_get(0).local_get(1).op(OP_I64_EQ).if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(0).extract_tag_hi().local_set(l_ta);
			cb.local_get(1).extract_tag_hi().local_set(l_tb);
			cb.local_get(l_ta)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.local_get(l_tb)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.local_get(1)
				.op(OP_I32_WRAP_I64)
				.call(self.fn_str_eq)
				.op(OP_RETURN);
			cb.end();
			// Numbers: handle -0 === +0 and NaN === NaN
			cb.local_get(l_ta)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_LT_U)
				.local_get(l_ta)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.local_get(l_tb)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_LT_U)
				.local_get(l_tb)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0).op(OP_F64_REINTERPRET_I64).local_set(l_fa);
			cb.local_get(1).op(OP_F64_REINTERPRET_I64).local_set(l_fb);
			cb.local_get(l_fa).local_get(l_fb).op(OP_F64_EQ).if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_fa)
				.local_get(l_fa)
				.op(OP_F64_NE)
				.local_get(l_fb)
				.local_get(l_fb)
				.op(OP_F64_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.i32_const(0);
			check_fn!(fn_map_key_eq, t, cb);
		}

		// 14b. __map_key_hash(key: i64) -> i32 (SameValueZero-compatible hash)
		{
			let t = self.add_type(&[T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_h = cb.add_local(T_I32);
			let l_lo = cb.add_local(T_I32);
			let l_hi = cb.add_local(T_I32);
			let l_f = cb.add_local(T_F64);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			// String: FNV-1a 32-bit over UTF-8 bytes
			cb.local_get(l_tag)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(4).local_set(l_len);
			cb.i32_const(0x811c9dc5u32 as i32).local_set(l_h);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_h)
				.local_get(l_ptr)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.op(OP_I32_XOR)
				.i32_const(16777619)
				.op(OP_I32_MUL)
				.local_set(l_h);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_h).op(OP_RETURN);
			cb.end();
			// Number: normalize -0/+0 and all NaNs
			cb.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_LT_U)
				.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(0).op(OP_F64_REINTERPRET_I64).local_set(l_f);
			cb.local_get(l_f).f64_const(0.0).op(OP_F64_EQ).if_(T_VOID);
			cb.i32_const(0x5a5a5a5a).op(OP_RETURN);
			cb.end();
			cb.local_get(l_f).local_get(l_f).op(OP_F64_NE).if_(T_VOID);
			cb.i32_const(0x7f800001).op(OP_RETURN);
			cb.end();
			cb.end();
			// Default: mix low and high 32-bit words
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_lo);
			cb.local_get(0)
				.i64_const(32)
				.op(OP_I64_SHR_U)
				.op(OP_I32_WRAP_I64)
				.local_set(l_hi);
			cb.local_get(l_lo)
				.local_get(l_lo)
				.i32_const(4)
				.op(OP_I32_SHR_U)
				.op(OP_I32_XOR)
				.i32_const(-1640531535i32)
				.op(OP_I32_MUL)
				.local_get(l_hi)
				.i32_const(-2048144777i32)
				.op(OP_I32_MUL)
				.op(OP_I32_XOR)
				.local_set(l_h);
			cb.local_get(l_h)
				.local_get(l_h)
				.i32_const(16)
				.op(OP_I32_SHR_U)
				.op(OP_I32_XOR);
			check_fn!(fn_map_key_hash, t, cb);
		}

		// 14c. __map_rehash(map_ptr: i32, min_cap: i32) -> void
		{
			let t = self.add_type(&[T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(2);
			let l_cap = cb.add_local(T_I32);
			let l_ht = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_mask = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			let l_old_cap = cb.add_local(T_I32);
			let l_old_ht = cb.add_local(T_I32);
			cb.i32_const(32).local_set(l_cap);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_cap).local_get(1).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_cap).i32_const(1).op(OP_I32_SHL).local_set(l_cap);
			cb.br(0);
			cb.end().end();
			// Reuse existing hash table buffer when it already fits l_cap; otherwise
			// free the old table after allocating the new one so repeated deletes
			// on large Maps (e.g. rottentomatoes.com nodesById) do not leak 512 KiB/op.
			cb.local_get(0).i32_load(28).local_set(l_old_cap);
			cb.local_get(0).i32_load(32).local_set(l_old_ht);
			cb.local_get(l_old_ht)
				.i32_const(0)
				.op(OP_I32_NE)
				.local_get(l_old_cap)
				.local_get(l_cap)
				.op(OP_I32_GE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_old_ht).local_set(l_ht);
			cb.local_get(l_old_cap).local_set(l_cap);
			cb.else_();
			cb.local_get(l_cap)
				.i32_const(2)
				.op(OP_I32_SHL)
				.call(self.fn_alloc)
				.local_set(l_ht);
			cb.local_get(l_old_ht).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_old_ht).call(self.fn_free);
			cb.end();
			cb.end();
			// Zero-fill hash table because fn_alloc does not zero memory.
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cap).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ht)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_const(0)
				.i32_store(0);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(0).i32_load(16).local_set(l_len);
			cb.local_get(0).i32_load(24).local_set(l_entries);
			cb.local_get(l_cap).i32_const(1).op(OP_I32_SUB).local_set(l_mask);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.stdlib.fn_map_key_hash)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ht)
				.local_get(l_slot)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_slot)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ht)
				.local_get(l_slot)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(0).local_get(l_cap).i32_store(28);
			cb.local_get(0).local_get(l_ht).i32_store(32);
			check_fn!(fn_map_rehash, t, cb);
		}

		// 15. __map_new(init: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_map = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_map_val = cb.add_local(T_I64);
			let l_src_val = cb.add_local(T_I64);
			let l_src_ptr = cb.add_local(T_I32);
			let l_src_len = cb.add_local(T_I32);
			let l_pair = cb.add_local(T_I64);
			let l_i = cb.add_local(T_I32);
			cb.i32_const(40).call(self.fn_alloc).local_set(l_map);
			cb.i32_const(64).call(self.fn_alloc).local_set(l_entries);
			cb.local_get(l_map).i32_const(HEAP_TAG_MAP).i32_store(0);
			cb.local_get(l_map).i32_const(0).i32_store(4);
			cb.local_get(l_map).i32_const(0).i32_store(8);
			cb.local_get(l_map).i32_const(0).i32_store(12);
			cb.local_get(l_map).i32_const(0).i32_store(16);
			cb.local_get(l_map).i32_const(4).i32_store(20);
			cb.local_get(l_map).local_get(l_entries).i32_store(24);
			cb.local_get(l_map).i32_const(0).i32_store(28);
			cb.local_get(l_map).i32_const(0).i32_store(32);
			cb.local_get(l_map).i32_const(0).i32_store(36);
			cb.local_get(l_map)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_set(l_map_val);

			cb.local_get(0)
				.call(self.async_gen.fn_to_iter_array_ext)
				.local_tee(l_src_val);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_src_val).op(OP_I32_WRAP_I64).local_tee(l_src_ptr);
			cb.i32_load(4).local_set(l_src_len);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_src_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_src_ptr)
				.i32_load(12)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_set(l_pair);
			cb.local_get(l_map_val)
				.local_get(l_pair)
				.f64_const(0.0)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_get(l_pair)
				.f64_const(1.0)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.stdlib.fn_map_set)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_map_val);
			check_fn!(fn_map_new, t, cb);
		}

		// 16. __map_set(mapVal: i64, key: i64, val: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_new_entries = cb.add_local(T_I32);
			let l_ep = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_ht_cap = cb.add_local(T_I32);
			let l_ht_ptr = cb.add_local(T_I32);
			let l_mask = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			let l_idx1 = cb.add_local(T_I32);
			let l_new_len = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(16).local_set(l_len);
			cb.local_get(l_ptr).i32_load(20).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(24).local_set(l_entries);
			cb.local_get(l_ptr).i32_load(28).local_set(l_ht_cap);
			cb.local_get(l_ptr).i32_load(32).local_set(l_ht_ptr);

			cb.local_get(l_ht_cap)
				.op(OP_I32_EQZ)
				.local_get(l_len)
				.i32_const(16)
				.op(OP_I32_GE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_len)
				.i32_const(2)
				.op(OP_I32_SHL)
				.call(self.stdlib.fn_map_rehash);
			cb.local_get(l_ptr).i32_load(28).local_set(l_ht_cap);
			cb.local_get(l_ptr).i32_load(32).local_set(l_ht_ptr);
			cb.end();

			cb.i32_const(0).local_set(l_slot);
			cb.local_get(l_ht_cap).if_(T_VOID);
			cb.local_get(l_ht_cap)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_mask);
			cb.local_get(1)
				.call(self.stdlib.fn_map_key_hash)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ht_ptr)
				.local_get(l_slot)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_idx1)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx1)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_ep);
			cb.i64_load(0)
				.local_get(1)
				.call(self.stdlib.fn_map_key_eq)
				.if_(T_VOID);
			cb.local_get(l_ep).local_get(2).i64_store(8);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_slot)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.br(0);
			cb.end().end();
			cb.else_();
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_ep);
			cb.i64_load(0)
				.local_get(1)
				.call(self.stdlib.fn_map_key_eq)
				.if_(T_VOID);
			cb.local_get(l_ep).local_get(2).i64_store(8);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_len).local_get(l_cap).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(l_cap).i32_const(2).op(OP_I32_MUL).local_set(l_cap);
			cb.local_get(l_cap).i32_const(4).op(OP_I32_LT_U).if_(T_VOID);
			cb.i32_const(4).local_set(l_cap);
			cb.end();
			cb.local_get(l_cap)
				.i32_const(16)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_new_entries);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_new_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.i64_store(0);
			cb.local_get(l_new_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.i64_store(8);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			// Intentionally skip fn_free(l_entries) to avoid corrupting live buffers.
			cb.local_get(l_new_entries).local_set(l_entries);
			cb.local_get(l_ptr).local_get(l_cap).i32_store(20);
			cb.local_get(l_ptr).local_get(l_entries).i32_store(24);
			cb.end();

			cb.local_get(l_entries)
				.local_get(l_len)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_ep);
			cb.local_get(1).i64_store(0);
			cb.local_get(l_ep).local_get(2).i64_store(8);
			cb.local_get(l_len)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_new_len);
			cb.local_get(l_ptr).local_get(l_new_len).i32_store(16);

			cb.local_get(l_ht_cap).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_new_len).i32_const(16).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_const(64)
				.call(self.stdlib.fn_map_rehash);
			cb.end();
			cb.else_();
			cb.local_get(l_new_len)
				.i32_const(1)
				.op(OP_I32_SHL)
				.local_get(l_ht_cap)
				.op(OP_I32_GE_U)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_ht_cap)
				.i32_const(1)
				.op(OP_I32_SHL)
				.call(self.stdlib.fn_map_rehash);
			cb.else_();
			cb.local_get(l_ht_ptr)
				.local_get(l_slot)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_new_len)
				.i32_store(0);
			cb.end();
			cb.end();
			cb.local_get(0);
			check_fn!(fn_map_set, t, cb);
		}

		// 17. __map_get(mapVal: i64, key: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_ep = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_ht_cap = cb.add_local(T_I32);
			let l_ht_ptr = cb.add_local(T_I32);
			let l_mask = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			let l_idx1 = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(16).local_set(l_len);
			cb.local_get(l_ptr).i32_load(24).local_set(l_entries);
			cb.local_get(l_ptr).i32_load(28).local_set(l_ht_cap);
			cb.local_get(l_ptr).i32_load(32).local_set(l_ht_ptr);
			cb.local_get(l_ht_cap)
				.op(OP_I32_EQZ)
				.local_get(l_len)
				.i32_const(16)
				.op(OP_I32_GE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_len)
				.i32_const(2)
				.op(OP_I32_SHL)
				.call(self.stdlib.fn_map_rehash);
			cb.local_get(l_ptr).i32_load(28).local_set(l_ht_cap);
			cb.local_get(l_ptr).i32_load(32).local_set(l_ht_ptr);
			cb.end();
			cb.local_get(l_ht_cap).if_(T_VOID);
			cb.local_get(l_ht_cap)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_mask);
			cb.local_get(1)
				.call(self.stdlib.fn_map_key_hash)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ht_ptr)
				.local_get(l_slot)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_idx1)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx1)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_ep);
			cb.i64_load(0)
				.local_get(1)
				.call(self.stdlib.fn_map_key_eq)
				.if_(T_VOID);
			cb.local_get(l_ep).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.local_get(l_slot)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.br(0);
			cb.end().end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_ep);
			cb.i64_load(0)
				.local_get(1)
				.call(self.stdlib.fn_map_key_eq)
				.if_(T_VOID);
			cb.local_get(l_ep).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i64_const(VAL_UNDEF);
			check_fn!(fn_map_get, t, cb);
		}

		// 18. __map_has(mapVal: i64, key: i64) -> i32
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_ht_cap = cb.add_local(T_I32);
			let l_ht_ptr = cb.add_local(T_I32);
			let l_mask = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			let l_idx1 = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(16).local_set(l_len);
			cb.local_get(l_ptr).i32_load(24).local_set(l_entries);
			cb.local_get(l_ptr).i32_load(28).local_set(l_ht_cap);
			cb.local_get(l_ptr).i32_load(32).local_set(l_ht_ptr);
			cb.local_get(l_ht_cap)
				.op(OP_I32_EQZ)
				.local_get(l_len)
				.i32_const(16)
				.op(OP_I32_GE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_len)
				.i32_const(2)
				.op(OP_I32_SHL)
				.call(self.stdlib.fn_map_rehash);
			cb.local_get(l_ptr).i32_load(28).local_set(l_ht_cap);
			cb.local_get(l_ptr).i32_load(32).local_set(l_ht_ptr);
			cb.end();
			cb.local_get(l_ht_cap).if_(T_VOID);
			cb.local_get(l_ht_cap)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_mask);
			cb.local_get(1)
				.call(self.stdlib.fn_map_key_hash)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ht_ptr)
				.local_get(l_slot)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_idx1)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx1)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_get(1)
				.call(self.stdlib.fn_map_key_eq)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_slot)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.br(0);
			cb.end().end();
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_get(1)
				.call(self.stdlib.fn_map_key_eq)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i32_const(0);
			check_fn!(fn_map_has, t, cb);
		}

		// 19. __map_delete(mapVal: i64, key: i64) -> i32
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_j = cb.add_local(T_I32);
			let l_ht_cap = cb.add_local(T_I32);
			let l_ht_ptr = cb.add_local(T_I32);
			let l_mask = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			let l_idx1 = cb.add_local(T_I32);
			let l_cur = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(16).local_set(l_len);
			cb.local_get(l_ptr).i32_load(24).local_set(l_entries);
			cb.local_get(l_ptr).i32_load(28).local_set(l_ht_cap);
			cb.local_get(l_ptr).i32_load(32).local_set(l_ht_ptr);
			cb.local_get(l_ht_cap).if_(T_VOID);
			cb.local_get(l_ht_cap)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_mask);
			cb.local_get(1)
				.call(self.stdlib.fn_map_key_hash)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ht_ptr)
				.local_get(l_slot)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_idx1)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx1)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_get(1)
				.call(self.stdlib.fn_map_key_eq)
				.if_(T_VOID);
			cb.local_get(l_idx1)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_j)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
				.local_get(l_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.i64_store(0);
			cb.local_get(l_entries)
				.local_get(l_j)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
				.local_get(l_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.i64_store(8);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ptr)
				.local_get(l_len)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(16);
			// Rebuild existing hash table in place when present so __map_delete
			// neither discards nor leaks the table buffer.
			cb.local_get(l_ptr).i32_load(32).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_ptr)
				.i32_load(28)
				.call(self.stdlib.fn_map_rehash);
			cb.end();
			// Keep active forEach cursors aligned after compacting shifted entries.
			cb.local_get(l_ptr).i32_load(36).local_set(l_cur);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_cur).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_idx1)
				.local_get(l_cur)
				.i32_load(0)
				.op(OP_I32_LE_U)
				.if_(T_VOID);
			cb.local_get(l_cur)
				.local_get(l_cur)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(0);
			cb.end();
			cb.local_get(l_cur).i32_load(4).local_set(l_cur);
			cb.br(0);
			cb.end().end();
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_slot)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_mask)
				.op(OP_I32_AND)
				.local_set(l_slot);
			cb.br(0);
			cb.end().end();
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_get(1)
				.call(self.stdlib.fn_map_key_eq)
				.if_(T_VOID);
			cb.local_get(l_i).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_j)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
				.local_get(l_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.i64_store(0);
			cb.local_get(l_entries)
				.local_get(l_j)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_entries)
				.local_get(l_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.i64_store(8);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ptr)
				.local_get(l_len)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(16);
			// Keep active forEach cursors aligned after compacting shifted entries.
			cb.local_get(l_ptr).i32_load(36).local_set(l_cur);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_cur).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_i)
				.local_get(l_cur)
				.i32_load(0)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_cur)
				.local_get(l_cur)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(0);
			cb.end();
			cb.local_get(l_cur).i32_load(4).local_set(l_cur);
			cb.br(0);
			cb.end().end();
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i32_const(0);
			check_fn!(fn_map_delete, t, cb);
		}

		// 20. __map_clear(mapVal: i64) -> void
		{
			let t = self.add_type(&[T_I64], &[]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_cur = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_const(0).i32_store(16);
			cb.local_get(l_ptr).i32_const(0).i32_store(28);
			cb.local_get(l_ptr).i32_const(0).i32_store(32);
			cb.local_get(l_ptr).i32_load(36).local_set(l_cur);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_cur).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_cur).i32_const(0).i32_store(0);
			cb.local_get(l_cur).i32_load(4).local_set(l_cur);
			cb.br(0);
			cb.end().end();
			check_fn!(fn_map_clear, t, cb);
		}

		// 21. __map_entries_arr(mapVal: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I64);
			let l_pair = cb.add_local(T_I64);
			let l_ep = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(16).local_set(l_len);
			cb.local_get(l_ptr).i32_load(24).local_set(l_entries);
			cb.local_get(l_len).call(self.fn_new_arr).local_set(l_arr);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(l_ep);
			cb.i32_const(2).call(self.fn_new_arr).local_set(l_pair);
			cb.local_get(l_pair)
				.local_get(l_ep)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_pair)
				.local_get(l_ep)
				.i64_load(8)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_arr)
				.local_get(l_pair)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_arr);
			check_fn!(fn_map_entries_arr, t, cb);
		}

		// 22. __map_keys_arr(mapVal: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I64);
			let l_i = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(16).local_set(l_len);
			cb.local_get(l_ptr).i32_load(24).local_set(l_entries);
			cb.local_get(l_len).call(self.fn_new_arr).local_set(l_arr);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_arr)
				.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_arr);
			check_fn!(fn_map_keys_arr, t, cb);
		}

		// 23. __map_values_arr(mapVal: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I64);
			let l_i = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(16).local_set(l_len);
			cb.local_get(l_ptr).i32_load(24).local_set(l_entries);
			cb.local_get(l_len).call(self.fn_new_arr).local_set(l_arr);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_arr)
				.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(8)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_arr);
			check_fn!(fn_map_values_arr, t, cb);
		}

		// 24. __map_foreach(mapVal: i64, cb: i64, thisArg: i64) -> void
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[]);
			let mut cb = CodeBuilder::new(3);
			let l_ptr = cb.add_local(T_I32);
			let l_cur = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_ep = cb.add_local(T_I32);
			let l_key = cb.add_local(T_I64);
			let l_val = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			// Push live cursor { next_idx: i32 @ 0, prev: i32 @ 4 } onto map_ptr[36]
			// so mutations (add/set/delete/clear/rehash) stay ECMA-262 compliant.
			cb.i32_const(8).call(self.fn_alloc).local_set(l_cur);
			cb.local_get(l_cur).i32_const(0).i32_store(0);
			cb.local_get(l_cur)
				.local_get(l_ptr)
				.i32_load(36)
				.i32_store(4);
			cb.local_get(l_ptr).local_get(l_cur).i32_store(36);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_cur).i32_load(0).local_tee(l_idx);
			cb.local_get(l_ptr).i32_load(16).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ptr)
				.i32_load(24)
				.local_get(l_idx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_ep);
			cb.i64_load(0).local_set(l_key);
			cb.local_get(l_ep).i64_load(8).local_set(l_val);
			cb.local_get(l_cur)
				.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
			cb.local_get(1)
				.i32_const(3)
				.local_get(l_val)
				.local_get(l_key)
				.local_get(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).br_if(1);
			cb.br(0);
			cb.end().end();
			// Pop cursor on both normal completion and exception exit.
			cb.local_get(l_ptr)
				.local_get(l_cur)
				.i32_load(4)
				.i32_store(36);
			check_fn!(fn_map_foreach, t, cb);
		}

		// 25. __new_iter(arrVal: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_it = cb.add_local(T_I32);
			cb.i32_const(24).call(self.fn_alloc).local_tee(l_it);
			cb.i32_const(HEAP_TAG_ITER).i32_store(0);
			cb.local_get(l_it).i32_const(0).i32_store(4);
			cb.local_get(l_it).i32_const(0).i32_store(8);
			cb.local_get(l_it).i32_const(0).i32_store(12);
			cb.local_get(l_it)
				.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_store(16);
			cb.local_get(l_it).i32_const(0).i32_store(20);
			cb.local_get(l_it).box_tag_from_payload(TAG_HI_OBJ);
			check_fn!(fn_new_iter, t, cb);
		}

		// 26. __iter_next(iterVal: i64) -> i64 ({ value, done })
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_it = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_obj = cb.add_local(T_I64);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_it);
			cb.i32_load(16).local_set(l_arr);
			cb.local_get(l_it).i32_load(20).local_set(l_idx);
			cb.local_get(l_arr).i32_load(4).local_set(l_len);
			cb.i32_const(2).call(self.fn_new_obj).local_set(l_obj);
			cb.local_get(l_idx).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(l_obj)
				.i32_const(self.stdlib.str_value as i32)
				.i64_const(VAL_UNDEF)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.stdlib.str_done as i32)
				.i32_const(1)
				.box_tag_from_payload(TAG_HI_BOOL)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.else_();
			cb.local_get(l_obj)
				.i32_const(self.stdlib.str_value as i32)
				.local_get(l_arr)
				.i32_load(12)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.stdlib.str_done as i32)
				.i32_const(0)
				.box_tag_from_payload(TAG_HI_BOOL)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_it)
				.local_get(l_idx)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(20);
			cb.end();
			cb.local_get(l_obj);
			check_fn!(fn_iter_next, t, cb);
		}

		// 27. __to_iter_array(val: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_htag = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I64);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0).local_set(l_htag);
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_MAP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.call(self.stdlib.fn_map_entries_arr)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_SET)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.call(self.stdlib.fn_map_keys_arr)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_ITER)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(16).local_set(l_arr);
			cb.local_get(l_ptr).i32_load(20).local_set(l_idx);
			cb.local_get(l_arr).i32_load(4).local_set(l_len);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_out);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_out)
				.local_get(l_arr)
				.i32_load(12)
				.local_get(l_idx)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_idx).i32_const(1).op(OP_I32_ADD).local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ptr).local_get(l_len).i32_store(20);
			cb.local_get(l_out).op(OP_RETURN);
			cb.end();
			cb.end();
			// String iterable: yield array of UTF-8 code-point strings (for..of / spread)
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_sptr = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_b0 = cb.add_local(T_I32);
			let l_clen = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_sptr).i32_load(4).local_set(l_slen);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_out);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_sptr).local_get(l_idx).op(OP_I32_ADD).i32_load8_u(8).local_set(l_b0);
			cb.i32_const(1).local_set(l_clen);
			cb.local_get(l_b0).i32_const(0xf0).op(OP_I32_GE_U).if_(T_VOID);
			cb.i32_const(4).local_set(l_clen);
			cb.else_();
			cb.local_get(l_b0).i32_const(0xe0).op(OP_I32_GE_U).if_(T_VOID);
			cb.i32_const(3).local_set(l_clen);
			cb.else_();
			cb.local_get(l_b0).i32_const(0xc0).op(OP_I32_GE_U).if_(T_VOID);
			cb.i32_const(2).local_set(l_clen);
			cb.end().end().end();
			cb.local_get(l_idx).local_get(l_clen).op(OP_I32_ADD).local_get(l_slen).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(l_slen).local_get(l_idx).op(OP_I32_SUB).local_set(l_clen);
			cb.end();
			cb.local_get(l_out)
				.local_get(l_sptr)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_idx)
				.op(OP_I32_ADD)
				.local_get(l_clen)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_idx).local_get(l_clen).op(OP_I32_ADD).local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_out).op(OP_RETURN);
			cb.end();
			cb.local_get(0);
			check_fn!(fn_to_iter_array, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_re_basics(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 28. __new_regexp(patPtr: i32, flagsPtr: i32, flagsMask: i32) -> i64
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_re = cb.add_local(T_I32);
			cb.i32_const(32).call(self.fn_alloc).local_tee(l_re);
			cb.i32_const(HEAP_TAG_REGEXP).i32_store(0);
			cb.local_get(l_re).i32_const(0).i32_store(4);
			cb.local_get(l_re).i32_const(0).i32_store(8);
			cb.local_get(l_re).i32_const(0).i32_store(12);
			cb.local_get(l_re).local_get(0).i32_store(16);
			cb.local_get(l_re).local_get(1).i32_store(20);
			cb.local_get(l_re).local_get(2).i32_store(24);
			cb.local_get(l_re).i32_const(0).i32_store(28);
			cb.local_get(l_re).box_tag_from_payload(TAG_HI_OBJ);
			check_fn!(fn_new_regexp, t, cb);
		}

		// 29. __re_to_str(rePtr: i32) -> i32
		{
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let l_acc = cb.add_local(T_I32);
			cb.i32_const(self.stdlib.str_slash as i32)
				.local_get(0)
				.i32_load(16)
				.call(self.fn_str_concat)
				.local_set(l_acc);
			cb.local_get(l_acc)
				.i32_const(self.stdlib.str_slash as i32)
				.call(self.fn_str_concat)
				.local_set(l_acc);
			cb.local_get(l_acc)
				.local_get(0)
				.i32_load(20)
				.call(self.fn_str_concat);
			check_fn!(fn_re_to_str, t, cb);
		}

		// 30. __re_decode_esc(patBase: i32, pos: i32, end: i32) -> i64
		// Expects patBase[pos] == '\\'. Returns (byteVal << 32) | nextPos.
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_c = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I32);
			let l_next = cb.add_local(T_I32);
			let l_h0 = cb.add_local(T_I32);
			let l_h1 = cb.add_local(T_I32);
			let l_h2 = cb.add_local(T_I32);
			let l_h3 = cb.add_local(T_I32);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_get(2).op(OP_I32_GE_U).if_(T_VOID);
			cb.i64_const(92u64 << 32)
				.local_get(2)
				.op(OP_I64_EXTEND_I32_U)
				.op(0x84)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(0)
				.local_get(1)
				.i32_const(1)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_tee(l_c)
				.local_set(l_val);
			cb.local_get(1).i32_const(2).op(OP_I32_ADD).local_set(l_next);

			for (esc, ch) in [
				(b'n' as i32, 10i32),
				(b'r' as i32, 13i32),
				(b't' as i32, 9i32),
				(b'f' as i32, 12i32),
				(b'v' as i32, 11i32),
				(b'0' as i32, 0i32),
			] {
				cb.local_get(l_c).i32_const(esc).op(OP_I32_EQ).if_(T_VOID);
				cb.i32_const(ch).local_set(l_val);
				cb.end();
			}

			// \xHH
			cb.local_get(l_c)
				.i32_const(b'x' as i32)
				.op(OP_I32_EQ)
				.local_get(1)
				.i32_const(4)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			emit_hex_nibble(&mut cb, 0, 1, 2, l_h0);
			emit_hex_nibble(&mut cb, 0, 1, 3, l_h1);
			cb.local_get(l_h0)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_h1)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_h0)
				.i32_const(4)
				.op(OP_I32_SHL)
				.local_get(l_h1)
				.op(OP_I32_OR)
				.local_set(l_val);
			cb.local_get(1).i32_const(4).op(OP_I32_ADD).local_set(l_next);
			cb.end();
			cb.end();

			// \uHHHH (preserve full 16-bit code unit so > 0xff never aliases ASCII/Latin-1 bytes)
			cb.local_get(l_c)
				.i32_const(b'u' as i32)
				.op(OP_I32_EQ)
				.local_get(1)
				.i32_const(6)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			emit_hex_nibble(&mut cb, 0, 1, 2, l_h0);
			emit_hex_nibble(&mut cb, 0, 1, 3, l_h1);
			emit_hex_nibble(&mut cb, 0, 1, 4, l_h2);
			emit_hex_nibble(&mut cb, 0, 1, 5, l_h3);
			cb.local_get(l_h0)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_h1)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_I32_AND)
				.local_get(l_h2)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_I32_AND)
				.local_get(l_h3)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_h0)
				.i32_const(12)
				.op(OP_I32_SHL)
				.local_get(l_h1)
				.i32_const(8)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_h2)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_h3)
				.op(OP_I32_OR)
				.local_set(l_val);
			cb.local_get(1).i32_const(6).op(OP_I32_ADD).local_set(l_next);
			cb.end();
			cb.end();

			cb.local_get(l_val)
				.op(OP_I64_EXTEND_I32_U)
				.i64_const(32)
				.op(0x86)
				.local_get(l_next)
				.op(OP_I64_EXTEND_I32_U)
				.op(0x84);
			check_fn!(fn_re_decode_esc, t, cb);
		}

		// 31. __re_is_word(ch: i32) -> i32
		{
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			emit_is_word(&mut cb, 0);
			check_fn!(fn_re_is_word, t, cb);
		}

		// 32. __re_char_eq(a: i32, b: i32, ignoreCase: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			cb.local_get(0).local_get(1).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(2).if_(T_VOID);
			cb.local_get(0)
				.i32_const(65)
				.op(OP_I32_GE_U)
				.local_get(0)
				.i32_const(90)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0).i32_const(32).op(OP_I32_ADD).local_set(0);
			cb.end();
			cb.local_get(1)
				.i32_const(65)
				.op(OP_I32_GE_U)
				.local_get(1)
				.i32_const(90)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(1).i32_const(32).op(OP_I32_ADD).local_set(1);
			cb.end();
			cb.local_get(0).local_get(1).op(OP_I32_EQ).op(OP_RETURN);
			cb.end();
			cb.i32_const(0);
			check_fn!(fn_re_char_eq, t, cb);
		}

		// 33. __re_shorthand(kind: i32, ch: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_d = cb.add_local(T_I32);
			cb.local_get(0).i32_const(b'd' as i32).op(OP_I32_EQ).if_(T_VOID);
			emit_is_digit(&mut cb, 1);
			cb.op(OP_RETURN).end();
			cb.local_get(0).i32_const(b'D' as i32).op(OP_I32_EQ).if_(T_VOID);
			emit_is_digit(&mut cb, 1);
			cb.op(OP_I32_EQZ).op(OP_RETURN).end();
			cb.local_get(0).i32_const(b'w' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(1).call(self.stdlib.fn_re_is_word).op(OP_RETURN).end();
			cb.local_get(0).i32_const(b'W' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(1)
				.call(self.stdlib.fn_re_is_word)
				.op(OP_I32_EQZ)
				.op(OP_RETURN)
				.end();
			cb.local_get(0).i32_const(b's' as i32).op(OP_I32_EQ).if_(T_VOID);
			emit_is_space(&mut cb, 1);
			cb.op(OP_RETURN).end();
			cb.local_get(0).i32_const(b'S' as i32).op(OP_I32_EQ).if_(T_VOID);
			emit_is_space(&mut cb, 1);
			cb.op(OP_I32_EQZ).op(OP_RETURN).end();
			cb.i32_const(0).local_tee(l_d);
			check_fn!(fn_re_shorthand, t, cb);
		}

		// 34. __re_class_test(patBase: i32, off: i32, lenAndNeg: i32, ch: i32, ignoreCase: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32, T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(5);
			let l_neg = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_end = cb.add_local(T_I32);
			let l_hit = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_lo = cb.add_local(T_I32);
			let l_hi = cb.add_local(T_I32);
			let l_packed = cb.add_local(T_I64);
			let l_ch_alt = cb.add_local(T_I32);
			let l_is_short = cb.add_local(T_I32);
			let l_pstart = cb.add_local(T_I32);
			let l_pend = cb.add_local(T_I32);
			let l_plen = cb.add_local(T_I32);
			let l_pinv = cb.add_local(T_I32);
			let l_pmatch = cb.add_local(T_I32);
			cb.local_get(2).i32_const(30).op(OP_I32_SHR_U).local_set(l_neg);
			cb.local_get(1).local_set(l_pos);
			cb.local_get(1)
				.local_get(2)
				.i32_const(0x3fff_ffff)
				.op(OP_I32_AND)
				.op(OP_I32_ADD)
				.local_set(l_end);
			cb.i32_const(0).local_set(l_hit);
			cb.local_get(3).local_set(l_ch_alt);
			cb.local_get(4).if_(T_VOID);
			cb.local_get(3)
				.i32_const(65)
				.op(OP_I32_GE_U)
				.local_get(3)
				.i32_const(90)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(3).i32_const(32).op(OP_I32_ADD).local_set(l_ch_alt);
			cb.else_();
			cb.local_get(3)
				.i32_const(97)
				.op(OP_I32_GE_U)
				.local_get(3)
				.i32_const(122)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(3).i32_const(32).op(OP_I32_SUB).local_set(l_ch_alt);
			cb.end();
			cb.end();
			cb.end();

			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pos).local_get(l_end).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.i32_const(0).local_set(l_is_short);
			cb.local_get(l_b)
				.i32_const(b'\\' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_pos)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_end)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_pos)
				.i32_const(1)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b)
				.i32_const(b'd' as i32)
				.op(OP_I32_EQ)
				.local_get(l_b)
				.i32_const(b'D' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b'w' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b'W' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b's' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b'S' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_b)
				.local_get(3)
				.call(self.stdlib.fn_re_shorthand)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_hit);
			cb.end();
			cb.local_get(l_pos).i32_const(2).op(OP_I32_ADD).local_set(l_pos);
			cb.i32_const(1).local_set(l_is_short);
			cb.else_();
			// Unicode property escape \p{...} / \P{...}
			cb.local_get(l_b)
				.i32_const(b'p' as i32)
				.op(OP_I32_EQ)
				.local_get(l_b)
				.i32_const(b'P' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_pos)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(l_end)
				.op(OP_I32_LT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_pos)
				.i32_const(2)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'{' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_pos).i32_const(3).op(OP_I32_ADD).local_set(l_pstart);
			cb.local_get(l_pstart).local_set(l_pend);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pend).local_get(l_end).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_pend)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'}' as i32)
				.op(OP_I32_EQ)
				.br_if(1);
			cb.local_get(l_pend).i32_const(1).op(OP_I32_ADD).local_set(l_pend);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_pend).local_get(l_end).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_b)
				.i32_const(b'P' as i32)
				.op(OP_I32_EQ)
				.local_set(l_pinv);
			cb.local_get(l_pend)
				.local_get(l_pstart)
				.op(OP_I32_SUB)
				.local_set(l_plen);
			cb.i32_const(0).local_set(l_pmatch);
			emit_unicode_prop_match(&mut cb, 0, l_pstart, l_plen, 3, l_pmatch);
			cb.local_get(l_pmatch).local_get(l_pinv).op(OP_I32_XOR).if_(T_VOID);
			cb.i32_const(1).local_set(l_hit);
			cb.end();
			cb.local_get(l_pend).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.i32_const(1).local_set(l_is_short);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_is_short).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_pos)
				.local_get(l_end)
				.call(self.stdlib.fn_re_decode_esc)
				.local_tee(l_packed);
			cb.i64_const(32)
				.op(OP_I64_SHR_U)
				.op(OP_I32_WRAP_I64)
				.local_set(l_lo);
			cb.local_get(l_packed).op(OP_I32_WRAP_I64).local_set(l_pos);
			cb.end();
			cb.else_();
			cb.local_get(l_b).local_set(l_lo);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.end();

			cb.local_get(l_is_short).op(OP_I32_EQZ).if_(T_VOID);
			// Range lo-hi if '-' followed by another char inside class
			cb.local_get(l_pos)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_end)
				.op(OP_I32_LT_U)
				.local_get(0)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'-' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.local_get(0)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'\\' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_pos)
				.local_get(l_end)
				.call(self.stdlib.fn_re_decode_esc)
				.local_tee(l_packed);
			cb.i64_const(32)
				.op(OP_I64_SHR_U)
				.op(OP_I32_WRAP_I64)
				.local_set(l_hi);
			cb.local_get(l_packed).op(OP_I32_WRAP_I64).local_set(l_pos);
			cb.else_();
			cb.local_get(0)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_hi);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.end();
			cb.local_get(3)
				.local_get(l_lo)
				.op(OP_I32_GE_U)
				.local_get(3)
				.local_get(l_hi)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.local_get(l_ch_alt)
				.local_get(l_lo)
				.op(OP_I32_GE_U)
				.local_get(l_ch_alt)
				.local_get(l_hi)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_hit);
			cb.end();
			cb.else_();
			cb.local_get(3)
				.local_get(l_lo)
				.local_get(4)
				.call(self.stdlib.fn_re_char_eq)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_hit);
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_hit).br_if(1);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_hit).local_get(l_neg).op(OP_I32_XOR);
			check_fn!(fn_re_class_test, t, cb);
		}

		// 35. __re_emit(st: i32, op: i32, a: i32, b: i32) -> i32 (emitted pc)
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(4);
			let l_code = cb.add_local(T_I32);
			let l_pc = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_new_code = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_addr = cb.add_local(T_I32);
			cb.local_get(0).i32_load(8).local_set(l_code);
			cb.local_get(0).i32_load(12).local_set(l_pc);
			cb.local_get(0).i32_load(16).local_set(l_cap);
			cb.local_get(l_pc).local_get(l_cap).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(l_cap).i32_const(2).op(OP_I32_MUL).local_set(l_cap);
			cb.local_get(l_cap)
				.i32_const(12)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_new_code);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i)
				.local_get(l_pc)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_new_code)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.local_get(l_code)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load(0)
				.i32_store(0);
			cb.local_get(l_i).i32_const(4).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_code).call(self.fn_free);
			cb.local_get(l_new_code).local_set(l_code);
			cb.local_get(0).local_get(l_code).i32_store(8);
			cb.local_get(0).local_get(l_cap).i32_store(16);
			cb.end();
			cb.local_get(l_code)
				.local_get(l_pc)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_addr);
			cb.local_get(1).i32_store(0);
			cb.local_get(l_addr).local_get(2).i32_store(4);
			cb.local_get(l_addr).local_get(3).i32_store(8);
			cb.local_get(0)
				.local_get(l_pc)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(12);
			cb.local_get(l_pc);
			check_fn!(fn_re_emit, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_re_parser(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 36. __re_atom_end(patBase: i32, pos: i32, limit: i32) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_b = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_depth = cb.add_local(T_I32);
			let l_in_cls = cb.add_local(T_I32);
			cb.local_get(1).local_get(2).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(2).op(OP_RETURN);
			cb.end();
			cb.local_get(0)
				.local_get(1)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);

			// Group (...)
			cb.local_get(l_b).i32_const(b'(' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.i32_const(1).local_set(l_depth);
			cb.i32_const(0).local_set(l_in_cls);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(2).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b)
				.i32_const(b'\\' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_set(l_i);
			cb.br(1);
			cb.end();
			cb.local_get(l_in_cls).if_(T_VOID);
			cb.local_get(l_b)
				.i32_const(b']' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_in_cls);
			cb.end();
			cb.else_();
			cb.local_get(l_b)
				.i32_const(b'[' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_in_cls);
			cb.local_get(l_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(1)
				.i32_const(b'^' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_b)
				.i32_const(b'(' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_depth).i32_const(1).op(OP_I32_ADD).local_set(l_depth);
			cb.else_();
			cb.local_get(l_b)
				.i32_const(b')' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_depth).i32_const(1).op(OP_I32_SUB).local_set(l_depth);
			cb.local_get(l_depth).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(2).op(OP_RETURN);
			cb.end();

			// Character class [...]
			cb.local_get(l_b).i32_const(b'[' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.local_get(l_i).local_get(2).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'^' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.end();
			cb.end();
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(2).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b)
				.i32_const(b'\\' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_set(l_i);
			cb.else_();
			cb.local_get(l_b)
				.i32_const(b']' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.local_get(2).op(OP_RETURN);
			cb.end();

			// Escape sequence
			cb.local_get(l_b).i32_const(b'\\' as i32).op(OP_I32_EQ).if_(T_VOID);
			// Unicode property escape \p{...} / \P{...}
			cb.local_get(1)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(1)
				.i32_const(1)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b)
				.i32_const(b'p' as i32)
				.op(OP_I32_EQ)
				.local_get(l_b)
				.i32_const(b'P' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(0)
				.local_get(1)
				.i32_const(2)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'{' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(1).i32_const(3).op(OP_I32_ADD).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(2).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'}' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.local_get(0)
				.local_get(1)
				.local_get(2)
				.call(self.stdlib.fn_re_decode_esc)
				.op(OP_I32_WRAP_I64)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(1).i32_const(1).op(OP_I32_ADD);
			check_fn!(fn_re_atom_end, t, cb);
		}

		// 37. __re_parse_quant(patBase: i32, pos: i32, limit: i32, outPtr: i32) -> void
		// Writes [min:i32, max:i32 (-1=inf), lazy:i32, nextPos:i32] to outPtr.
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(4);
			let l_min = cb.add_local(T_I32);
			let l_max = cb.add_local(T_I32);
			let l_lazy = cb.add_local(T_I32);
			let l_next = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_n = cb.add_local(T_I32);
			let l_m = cb.add_local(T_I32);
			let l_has_n = cb.add_local(T_I32);
			let l_has_m = cb.add_local(T_I32);
			cb.i32_const(1).local_set(l_min);
			cb.i32_const(1).local_set(l_max);
			cb.i32_const(0).local_set(l_lazy);
			cb.local_get(1).local_set(l_next);
			cb.local_get(1).local_get(2).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(0)
				.local_get(1)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b).i32_const(b'*' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(0).local_set(l_min);
			cb.i32_const(-1).local_set(l_max);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_set(l_next);
			cb.else_();
			cb.local_get(l_b).i32_const(b'+' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(1).local_set(l_min);
			cb.i32_const(-1).local_set(l_max);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_set(l_next);
			cb.else_();
			cb.local_get(l_b).i32_const(b'?' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(0).local_set(l_min);
			cb.i32_const(1).local_set(l_max);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_set(l_next);
			cb.else_();
			cb.local_get(l_b).i32_const(b'{' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.i32_const(0).local_set(l_n);
			cb.i32_const(0).local_set(l_has_n);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(2).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b)
				.i32_const(48)
				.op(OP_I32_GE_U)
				.local_get(l_b)
				.i32_const(57)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_n)
				.i32_const(10)
				.op(OP_I32_MUL)
				.local_get(l_b)
				.i32_const(48)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.local_set(l_n);
			cb.i32_const(1).local_set(l_has_n);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_has_n)
				.local_get(l_i)
				.local_get(2)
				.op(OP_I32_LT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b).i32_const(b'}' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_n).local_set(l_min);
			cb.local_get(l_n).local_set(l_max);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_next);
			cb.else_();
			cb.local_get(l_b).i32_const(b',' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.i32_const(0).local_set(l_m);
			cb.i32_const(0).local_set(l_has_m);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(2).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b)
				.i32_const(48)
				.op(OP_I32_GE_U)
				.local_get(l_b)
				.i32_const(57)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_m)
				.i32_const(10)
				.op(OP_I32_MUL)
				.local_get(l_b)
				.i32_const(48)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.local_set(l_m);
			cb.i32_const(1).local_set(l_has_m);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_i).local_get(2).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'}' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_n).local_set(l_min);
			cb.local_get(l_has_m).if_(T_VOID);
			cb.local_get(l_m).local_set(l_max);
			cb.else_();
			cb.i32_const(-1).local_set(l_max);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_next);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			// Check optional lazy '?' modifier when a quantifier was parsed
			cb.local_get(l_next)
				.local_get(1)
				.op(OP_I32_GT_U)
				.local_get(l_next)
				.local_get(2)
				.op(OP_I32_LT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_next)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'?' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_lazy);
			cb.local_get(l_next).i32_const(1).op(OP_I32_ADD).local_set(l_next);
			cb.end();
			cb.end();
			cb.local_get(3).local_get(l_min).i32_store(0);
			cb.local_get(3).local_get(l_max).i32_store(4);
			cb.local_get(3).local_get(l_lazy).i32_store(8);
			cb.local_get(3).local_get(l_next).i32_store(12);
			check_fn!(fn_re_parse_quant, t, cb);
		}

		// 38. __re_compile_atom(st: i32, start: i32, end: i32, groupOverride: i32) -> void
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(4);
			let l_pat = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_g = cb.add_local(T_I32);
			let l_neg = cb.add_local(T_I32);
			let l_cs = cb.add_local(T_I32);
			let l_clen = cb.add_local(T_I32);
			let l_packed = cb.add_local(T_I64);
			let l_la_pc = cb.add_local(T_I32);
			let l_la_neg = cb.add_local(T_I32);
			let l_la_b2 = cb.add_local(T_I32);
			cb.local_get(1).local_get(2).op(OP_I32_GE_U).if_(T_VOID);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(0).i32_load(0).local_set(l_pat);
			cb.local_get(l_pat)
				.local_get(1)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);

			// Group (...), (?:...), (?=...), (?!...), or (?<name>...)
			cb.local_get(l_b).i32_const(b'(' as i32).op(OP_I32_EQ).if_(T_VOID);
			let l_body_start = cb.add_local(T_I32);
			let l_scan = cb.add_local(T_I32);
			let l_nstart = cb.add_local(T_I32);
			let l_nend = cb.add_local(T_I32);
			let l_gnames = cb.add_local(T_I32);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_set(l_body_start);
			cb.i32_const(0).local_set(l_nstart);
			cb.i32_const(0).local_set(l_nend);
			cb.local_get(1)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LT_U)
				.local_get(l_pat)
				.local_get(1)
				.op(OP_I32_ADD)
				.i32_load8_u(1)
				.i32_const(b'?' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_pat)
				.local_get(1)
				.op(OP_I32_ADD)
				.i32_load8_u(2)
				.local_set(l_la_b2);
			cb.local_get(l_la_b2)
				.i32_const(b':' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(1)
				.i32_const(3)
				.op(OP_I32_ADD)
				.local_get(2)
				.i32_const(1)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_re_compile_alt);
			cb.op(OP_RETURN).end();
			cb.local_get(l_la_b2)
				.i32_const(b'=' as i32)
				.op(OP_I32_EQ)
				.local_get(l_la_b2)
				.i32_const(b'!' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_la_b2)
				.i32_const(b'!' as i32)
				.op(OP_I32_EQ)
				.local_set(l_la_neg);
			cb.local_get(0)
				.i32_const(RE_OP_LOOKAHEAD)
				.local_get(l_la_neg)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.local_set(l_la_pc);
			cb.local_get(0)
				.local_get(1)
				.i32_const(3)
				.op(OP_I32_ADD)
				.local_get(2)
				.i32_const(1)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_re_compile_alt);
			cb.local_get(0)
				.i32_const(RE_OP_MATCH)
				.i32_const(0)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.local_get(0)
				.i32_load(8)
				.local_get(l_la_pc)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(0)
				.i32_load(12)
				.i32_store(8);
			cb.op(OP_RETURN).end();
			// Named capturing group (?<name>...)
			cb.local_get(l_la_b2)
				.i32_const(b'<' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Distinguish (?<name>...) from lookbehind (?<=...) / (?<!...)
			cb.local_get(1)
				.i32_const(3)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_pat)
				.local_get(1)
				.op(OP_I32_ADD)
				.i32_load8_u(3)
				.local_tee(l_scan);
			cb.i32_const(b'=' as i32)
				.op(OP_I32_NE)
				.local_get(l_scan)
				.i32_const(b'!' as i32)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(1).i32_const(3).op(OP_I32_ADD).local_set(l_scan);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_scan).local_get(2).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_pat)
				.local_get(l_scan)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'>' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1).i32_const(3).op(OP_I32_ADD).local_set(l_nstart);
			cb.local_get(l_scan).local_set(l_nend);
			cb.local_get(l_scan)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_body_start);
			cb.br(2);
			cb.end();
			cb.local_get(l_scan).i32_const(1).op(OP_I32_ADD).local_set(l_scan);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(3).i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(3).local_set(l_g);
			cb.else_();
			cb.local_get(0).i32_load(20).local_set(l_g);
			cb.local_get(0)
				.local_get(l_g)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(20);
			cb.end();
			// Record named group (nameStart, nameLen) in st+28 table (RE_MAX_GROUPS * 8 bytes).
			cb.local_get(l_nend)
				.local_get(l_nstart)
				.op(OP_I32_GT_U)
				.local_get(l_g)
				.i32_const(RE_MAX_GROUPS)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0).i32_load(28).local_tee(l_gnames);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(RE_MAX_GROUPS * 8)
				.call(self.fn_alloc)
				.local_tee(l_gnames);
			cb.local_get(0).local_get(l_gnames).i32_store(28);
			cb.i32_const(0).local_set(l_scan);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_scan)
				.i32_const(RE_MAX_GROUPS * 8)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_gnames)
				.local_get(l_scan)
				.op(OP_I32_ADD)
				.i32_const(0)
				.i32_store(0);
			cb.local_get(l_scan).i32_const(4).op(OP_I32_ADD).local_set(l_scan);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_gnames)
				.local_get(l_g)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_nstart)
				.i32_store(0);
			cb.local_get(l_gnames)
				.local_get(l_g)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_nend)
				.local_get(l_nstart)
				.op(OP_I32_SUB)
				.i32_store(4);
			cb.end();
			cb.local_get(l_g).i32_const(RE_MAX_GROUPS).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_SAVE)
				.local_get(l_g)
				.i32_const(1)
				.op(OP_I32_SHL)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.end();
			cb.local_get(0)
				.local_get(l_body_start)
				.local_get(2)
				.i32_const(1)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_re_compile_alt);
			cb.local_get(l_g).i32_const(RE_MAX_GROUPS).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_SAVE)
				.local_get(l_g)
				.i32_const(1)
				.op(OP_I32_SHL)
				.i32_const(1)
				.op(OP_I32_OR)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.end();
			cb.op(OP_RETURN).end();

			// Character class [...]
			cb.local_get(l_b).i32_const(b'[' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(1).i32_const(1).op(OP_I32_ADD).local_set(l_cs);
			cb.i32_const(0).local_set(l_neg);
			cb.local_get(l_cs).local_get(2).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_pat)
				.local_get(l_cs)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'^' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_neg);
			cb.local_get(l_cs).i32_const(1).op(OP_I32_ADD).local_set(l_cs);
			cb.end();
			cb.end();
			cb.local_get(2)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_get(l_cs)
				.op(OP_I32_SUB)
				.local_set(l_clen);
			cb.local_get(l_clen).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_clen);
			cb.end();
			cb.local_get(0)
				.i32_const(RE_OP_CLASS)
				.local_get(l_cs)
				.local_get(l_clen)
				.local_get(l_neg)
				.i32_const(30)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();

			// Dot
			cb.local_get(l_b).i32_const(b'.' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_ANY)
				.i32_const(0)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();

			// Anchors ^ and $
			cb.local_get(l_b).i32_const(b'^' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_ANCHOR)
				.i32_const(0)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();
			cb.local_get(l_b).i32_const(b'$' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_ANCHOR)
				.i32_const(1)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();

			// Escape
			cb.local_get(l_b).i32_const(b'\\' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(1)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_pat)
				.local_get(1)
				.i32_const(1)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b)
				.i32_const(b'd' as i32)
				.op(OP_I32_EQ)
				.local_get(l_b)
				.i32_const(b'D' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b'w' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b'W' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b's' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b'S' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_SHORTHAND)
				.local_get(l_b)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();
			// Standalone Unicode property escape \p{...} / \P{...}: reuse RE_OP_CLASS
			cb.local_get(l_b)
				.i32_const(b'p' as i32)
				.op(OP_I32_EQ)
				.local_get(l_b)
				.i32_const(b'P' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(1)
				.i32_const(3)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_pat)
				.local_get(1)
				.i32_const(2)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'{' as i32)
				.op(OP_I32_EQ)
				.local_get(l_pat)
				.local_get(2)
				.i32_const(1)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'}' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_CLASS)
				.local_get(1)
				.local_get(2)
				.local_get(1)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();
			cb.end();
			cb.local_get(l_b).i32_const(b'b' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_ANCHOR)
				.i32_const(2)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();
			cb.local_get(l_b).i32_const(b'B' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_ANCHOR)
				.i32_const(3)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();
			// Backreference \1..\9
			cb.local_get(l_b)
				.i32_const(b'1' as i32)
				.op(OP_I32_GE_U)
				.local_get(l_b)
				.i32_const(b'9' as i32)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(RE_OP_BACKREF)
				.local_get(l_b)
				.i32_const(b'0' as i32)
				.op(OP_I32_SUB)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();
			cb.end();
			cb.local_get(l_pat)
				.local_get(1)
				.local_get(2)
				.call(self.stdlib.fn_re_decode_esc)
				.local_tee(l_packed);
			cb.i64_const(32)
				.op(OP_I64_SHR_U)
				.op(OP_I32_WRAP_I64)
				.local_set(l_b);
			cb.local_get(0)
				.i32_const(RE_OP_CHAR)
				.local_get(l_b)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.op(OP_RETURN).end();

			// Literal char
			cb.local_get(0)
				.i32_const(RE_OP_CHAR)
				.local_get(l_b)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			check_fn!(fn_re_compile_atom, t, cb);
		}

		// 39. __re_compile_seq(st: i32, start: i32, end: i32) -> void
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(3);
			let l_pat = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_atom_end = cb.add_local(T_I32);
			let l_qbuf = cb.add_local(T_I32);
			let l_min = cb.add_local(T_I32);
			let l_max = cb.add_local(T_I32);
			let l_lazy = cb.add_local(T_I32);
			let l_after = cb.add_local(T_I32);
			let l_g = cb.add_local(T_I32);
			let l_saved_g = cb.add_local(T_I32);
			let l_b2 = cb.add_local(T_I32);
			let l_k = cb.add_local(T_I32);
			let l_split_pc = cb.add_local(T_I32);
			let l_body_pc = cb.add_local(T_I32);
			let l_end_pc = cb.add_local(T_I32);
			let l_patch = cb.add_local(T_I32);
			let l_split_head = cb.add_local(T_I32);
			let l_next_split = cb.add_local(T_I32);
			cb.local_get(0).i32_load(0).local_set(l_pat);
			cb.i32_const(16).call(self.fn_alloc).local_set(l_qbuf);
			cb.local_get(1).local_set(l_pos);

			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pos).local_get(2).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_pat)
				.local_get(l_pos)
				.local_get(2)
				.call(self.stdlib.fn_re_atom_end)
				.local_set(l_atom_end);
			cb.local_get(l_pat)
				.local_get(l_atom_end)
				.local_get(2)
				.local_get(l_qbuf)
				.call(self.stdlib.fn_re_parse_quant);
			cb.local_get(l_qbuf).i32_load(0).local_set(l_min);
			cb.local_get(l_qbuf).i32_load(4).local_set(l_max);
			cb.local_get(l_qbuf).i32_load(8).local_set(l_lazy);
			cb.local_get(l_qbuf).i32_load(12).local_set(l_after);

			// Cap finite quantifier expansion to keep bytecode bounded
			cb.local_get(l_min).i32_const(RE_MAX_QUANT).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(RE_MAX_QUANT).local_set(l_min);
			cb.end();
			cb.local_get(l_max).i32_const(RE_MAX_QUANT).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(RE_MAX_QUANT).local_set(l_max);
			cb.end();

			// Allocate capturing group index once so repeated copies reuse it
			cb.i32_const(-1).local_set(l_g);
			cb.local_get(0).i32_load(20).local_set(l_saved_g);
			cb.local_get(l_pat)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(b'(' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_b2);
			cb.local_get(l_pos)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(l_atom_end)
				.op(OP_I32_LT_U)
				.local_get(l_pat)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(1)
				.i32_const(b'?' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_pat)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(2)
				.local_set(l_b2);
			cb.end();
			// Lookaheads (?= / (?! and non-capturing (?: do not allocate a capture slot.
			cb.local_get(l_b2)
				.i32_const(b':' as i32)
				.op(OP_I32_EQ)
				.local_get(l_b2)
				.i32_const(b'=' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_b2)
				.i32_const(b'!' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_saved_g).local_set(l_g);
			cb.local_get(l_saved_g)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_saved_g);
			cb.local_get(0).local_get(l_saved_g).i32_store(20);
			cb.end();
			cb.end();

			// Emit mandatory copies (0..min)
			cb.i32_const(0).local_set(l_k);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_k).local_get(l_min).op(OP_I32_GE_S).br_if(1);
			cb.local_get(l_k).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(0).local_get(l_saved_g).i32_store(20);
			cb.end();
			cb.local_get(0)
				.local_get(l_pos)
				.local_get(l_atom_end)
				.local_get(l_g)
				.call(self.stdlib.fn_re_compile_atom);
			cb.local_get(l_k).i32_const(1).op(OP_I32_ADD).local_set(l_k);
			cb.br(0);
			cb.end().end();

			// Unbounded tail (* / + / {n,})
			cb.local_get(l_max).i32_const(-1).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_min).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(0).local_get(l_saved_g).i32_store(20);
			cb.end();
			cb.local_get(0)
				.i32_const(RE_OP_SPLIT)
				.i32_const(0)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.local_set(l_split_pc);
			cb.local_get(0).i32_load(12).local_set(l_body_pc);
			cb.local_get(0)
				.local_get(l_pos)
				.local_get(l_atom_end)
				.local_get(l_g)
				.call(self.stdlib.fn_re_compile_atom);
			cb.local_get(0)
				.i32_const(RE_OP_JMP)
				.local_get(l_split_pc)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.local_get(0).i32_load(12).local_set(l_end_pc);
			cb.local_get(0)
				.i32_load(8)
				.local_get(l_split_pc)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(l_patch);
			cb.local_get(l_lazy).if_(T_VOID);
			cb.local_get(l_patch).local_get(l_end_pc).i32_store(4);
			cb.local_get(l_patch).local_get(l_body_pc).i32_store(8);
			cb.else_();
			cb.local_get(l_patch).local_get(l_body_pc).i32_store(4);
			cb.local_get(l_patch).local_get(l_end_pc).i32_store(8);
			cb.end();
			cb.else_();
			// Optional tail (max - min copies of atom?): chain all RE_OP_SPLIT
			// skip branches so skipping copy k jumps past the entire tail
			// (avoiding exponential C(max-min, k) backtracking).
			cb.i32_const(-1).local_set(l_split_head);
			cb.local_get(l_min).local_set(l_k);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_k).local_get(l_max).op(OP_I32_GE_S).br_if(1);
			cb.local_get(l_k).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(0).local_get(l_saved_g).i32_store(20);
			cb.end();
			cb.local_get(0)
				.i32_const(RE_OP_SPLIT)
				.i32_const(0)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.local_set(l_split_pc);
			cb.local_get(0).i32_load(12).local_set(l_body_pc);
			cb.local_get(0)
				.i32_load(8)
				.local_get(l_split_pc)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(l_patch);
			cb.local_get(l_lazy).if_(T_VOID);
			cb.local_get(l_patch).local_get(l_split_head).i32_store(4);
			cb.local_get(l_patch).local_get(l_body_pc).i32_store(8);
			cb.else_();
			cb.local_get(l_patch).local_get(l_body_pc).i32_store(4);
			cb.local_get(l_patch).local_get(l_split_head).i32_store(8);
			cb.end();
			cb.local_get(l_split_pc).local_set(l_split_head);
			cb.local_get(0)
				.local_get(l_pos)
				.local_get(l_atom_end)
				.local_get(l_g)
				.call(self.stdlib.fn_re_compile_atom);
			cb.local_get(l_k).i32_const(1).op(OP_I32_ADD).local_set(l_k);
			cb.br(0);
			cb.end().end();

			// Patch every chained RE_OP_SPLIT skip branch to the end of the tail.
			cb.local_get(0).i32_load(12).local_set(l_end_pc);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_split_head).i32_const(0).op(OP_I32_LT_S).br_if(1);
			cb.local_get(0)
				.i32_load(8)
				.local_get(l_split_head)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(l_patch);
			cb.local_get(l_lazy).if_(T_VOID);
			cb.local_get(l_patch).i32_load(4).local_set(l_next_split);
			cb.local_get(l_patch).local_get(l_end_pc).i32_store(4);
			cb.else_();
			cb.local_get(l_patch).i32_load(8).local_set(l_next_split);
			cb.local_get(l_patch).local_get(l_end_pc).i32_store(8);
			cb.end();
			cb.local_get(l_next_split).local_set(l_split_head);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_after).local_get(l_pos).op(OP_I32_LE_U).if_(T_VOID);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.else_();
			cb.local_get(l_after).local_set(l_pos);
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.local_get(l_qbuf).call(self.fn_free);
			check_fn!(fn_re_compile_seq, t, cb);
		}

		// 40. __re_compile_alt(st: i32, start: i32, end: i32) -> void
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(3);
			let l_pat = cb.add_local(T_I32);
			let l_start = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_depth = cb.add_local(T_I32);
			let l_in_cls = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_bar = cb.add_local(T_I32);
			let l_split_pc = cb.add_local(T_I32);
			let l_lhs_pc = cb.add_local(T_I32);
			let l_jmp_pc = cb.add_local(T_I32);
			let l_rhs_pc = cb.add_local(T_I32);
			let l_patch = cb.add_local(T_I32);
			let l_jmp_head = cb.add_local(T_I32);
			let l_end_pc = cb.add_local(T_I32);
			let l_next_jmp = cb.add_local(T_I32);
			cb.local_get(0).i32_load(0).local_set(l_pat);
			cb.local_get(1).local_set(l_start);
			cb.i32_const(-1).local_set(l_jmp_head);

			// Iterative alternation loop: O(1) call stack even for 1000+ '|' alternatives.
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_start).local_set(l_i);
			cb.i32_const(0).local_set(l_depth);
			cb.i32_const(0).local_set(l_in_cls);
			cb.i32_const(-1).local_set(l_bar);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(2).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_pat)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_b);
			cb.local_get(l_b)
				.i32_const(b'\\' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_set(l_i);
			cb.br(1);
			cb.end();
			cb.local_get(l_in_cls).if_(T_VOID);
			cb.local_get(l_b)
				.i32_const(b']' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_in_cls);
			cb.end();
			cb.else_();
			cb.local_get(l_b)
				.i32_const(b'[' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_in_cls);
			cb.local_get(l_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(2)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_pat)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(1)
				.i32_const(b'^' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_b)
				.i32_const(b'(' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_depth).i32_const(1).op(OP_I32_ADD).local_set(l_depth);
			cb.else_();
			cb.local_get(l_b)
				.i32_const(b')' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_depth).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_depth).i32_const(1).op(OP_I32_SUB).local_set(l_depth);
			cb.end();
			cb.else_();
			cb.local_get(l_b)
				.i32_const(b'|' as i32)
				.op(OP_I32_EQ)
				.local_get(l_depth)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_i).local_set(l_bar);
			// 0=if('|'), 1=if(')'), 2=if('('), 3=if('['), 4=if(in_cls), 5=loop, 6=block
			cb.br(6);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_bar).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_start)
				.local_get(2)
				.call(self.stdlib.fn_re_compile_seq);
			// 0=if, 1=outer loop, 2=outer block
			cb.br(2);
			cb.end();

			cb.local_get(0)
				.i32_const(RE_OP_SPLIT)
				.i32_const(0)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.local_set(l_split_pc);
			cb.local_get(0).i32_load(12).local_set(l_lhs_pc);
			cb.local_get(0)
				.local_get(l_start)
				.local_get(l_bar)
				.call(self.stdlib.fn_re_compile_seq);
			cb.local_get(0)
				.i32_const(RE_OP_JMP)
				.local_get(l_jmp_head)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.local_set(l_jmp_pc);
			cb.local_get(l_jmp_pc).local_set(l_jmp_head);
			cb.local_get(0).i32_load(12).local_set(l_rhs_pc);
			cb.local_get(0)
				.i32_load(8)
				.local_get(l_split_pc)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(l_patch);
			cb.local_get(l_patch).local_get(l_lhs_pc).i32_store(4);
			cb.local_get(l_patch).local_get(l_rhs_pc).i32_store(8);
			cb.local_get(l_bar).i32_const(1).op(OP_I32_ADD).local_set(l_start);
			cb.br(0);
			cb.end().end();

			// Patch every chained RE_OP_JMP to the end of the alternation.
			cb.local_get(0).i32_load(12).local_set(l_end_pc);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_jmp_head).i32_const(0).op(OP_I32_LT_S).br_if(1);
			cb.local_get(0)
				.i32_load(8)
				.local_get(l_jmp_head)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(l_patch);
			cb.local_get(l_patch).i32_load(4).local_set(l_next_jmp);
			cb.local_get(l_patch).local_get(l_end_pc).i32_store(4);
			cb.local_get(l_next_jmp).local_set(l_jmp_head);
			cb.br(0);
			cb.end().end();
			check_fn!(fn_re_compile_alt, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_re_vm(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 40a. __re_record_last_match(strBase: i32, strLen: i32, caps: i32, numSlots: i32) -> ()
		// Records the most recent successful top-level regex match for legacy static RegExp.$1..$9,
		// input/$_, lastMatch/$&, lastParen/$+, leftContext/$`, and rightContext/$'.
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(4);
			let l_buf = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_g = cb.add_local(T_I32);
			let l_cs = cb.add_local(T_I32);
			let l_ce = cb.add_local(T_I32);

			cb.i32_const(HDR_REGEXP_LAST_MATCH)
				.i32_load(0)
				.local_tee(l_buf);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(100).call(self.fn_alloc).local_set(l_buf);
			cb.i32_const(HDR_REGEXP_LAST_MATCH)
				.local_get(l_buf)
				.i32_store(0);
			cb.end();

			cb.local_get(l_buf).local_get(0).i32_store(0);
			cb.local_get(l_buf).local_get(1).i32_store(4);
			cb.local_get(l_buf).local_get(3).i32_store(8);
			cb.local_get(l_buf).i32_const(-1).i32_store(12);
			cb.local_get(l_buf).i32_const(-1).i32_store(16);

			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).i32_const(20).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_i).local_get(3).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_buf)
				.i32_const(20)
				.op(OP_I32_ADD)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(2)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.i32_store(0);
			cb.else_();
			cb.local_get(l_buf)
				.i32_const(20)
				.op(OP_I32_ADD)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_const(-1)
				.i32_store(0);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			// RegExp.lastParen ($+) is the highest-numbered capturing group (empty if unmatched).
			cb.local_get(3)
				.i32_const(1)
				.op(OP_I32_SHR_U)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_tee(l_g);
			cb.i32_const(1).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(2)
				.local_get(l_g)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_set(l_cs);
			cb.local_get(2)
				.local_get(l_g)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(4)
				.local_set(l_ce);
			cb.local_get(l_cs)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_ce)
				.local_get(l_cs)
				.op(OP_I32_GE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_buf).local_get(l_cs).i32_store(12);
			cb.local_get(l_buf).local_get(l_ce).i32_store(16);
			cb.end();
			cb.end();

			check_fn!(fn_re_record_last_match, t, cb);
		}

		// 40b. __re_get_static(keyPtr: i32) -> i64
		// Resolves legacy static RegExp properties ($1..$9, input/$_, lastMatch/$&,
		// lastParen/$+, leftContext/$`, rightContext/$'). Returns VAL_UNDEF for other keys.
		{
			let s_input = self.intern_string("input") as i32;
			let s_last_match = self.intern_string("lastMatch") as i32;
			let s_last_paren = self.intern_string("lastParen") as i32;
			let s_left_ctx = self.intern_string("leftContext") as i32;
			let s_right_ctx = self.intern_string("rightContext") as i32;

			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_len = cb.add_local(T_I32);
			let l_b0 = cb.add_local(T_I32);
			let l_b1 = cb.add_local(T_I32);
			let l_kind = cb.add_local(T_I32);
			let l_buf = cb.add_local(T_I32);
			let l_sbase = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_cs = cb.add_local(T_I32);
			let l_ce = cb.add_local(T_I32);

			cb.i32_const(0).local_set(l_kind);
			cb.local_get(0).i32_load(4).local_set(l_len);

			cb.local_get(l_len).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_load8_u(8).local_set(l_b0);
			cb.local_get(l_b0).i32_const(b'$' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_load8_u(9).local_set(l_b1);
			cb.local_get(l_b1)
				.i32_const(b'1' as i32)
				.op(OP_I32_GE_U)
				.local_get(l_b1)
				.i32_const(b'9' as i32)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_b1)
				.i32_const(b'0' as i32)
				.op(OP_I32_SUB)
				.local_set(l_kind);
			cb.end();
			cb.local_get(l_b1).i32_const(b'_' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(10).local_set(l_kind);
			cb.end();
			cb.local_get(l_b1).i32_const(b'&' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(11).local_set(l_kind);
			cb.end();
			cb.local_get(l_b1).i32_const(b'+' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(12).local_set(l_kind);
			cb.end();
			cb.local_get(l_b1).i32_const(b'`' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(13).local_set(l_kind);
			cb.end();
			cb.local_get(l_b1).i32_const(b'\'' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(14).local_set(l_kind);
			cb.end();
			cb.end();
			cb.else_();
			for (s_ptr, kind) in [
				(s_input, 10i32),
				(s_last_match, 11),
				(s_last_paren, 12),
				(s_left_ctx, 13),
				(s_right_ctx, 14),
			] {
				cb.local_get(0)
					.i32_const(s_ptr)
					.call(self.fn_str_eq)
					.if_(T_VOID);
				cb.i32_const(kind).local_set(l_kind);
				cb.end();
			}
			cb.end();

			cb.local_get(l_kind).op(OP_I32_EQZ).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			cb.i32_const(HDR_REGEXP_LAST_MATCH)
				.i32_load(0)
				.local_tee(l_buf);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_buf).i32_load(0).local_tee(l_sbase);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_buf).i32_load(4).local_set(l_slen);

			cb.i32_const(-1).local_set(l_cs);
			cb.i32_const(-1).local_set(l_ce);

			cb.local_get(l_kind).i32_const(9).op(OP_I32_LE_U).if_(T_VOID);
			cb.local_get(l_buf)
				.i32_const(20)
				.op(OP_I32_ADD)
				.local_get(l_kind)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_set(l_cs);
			cb.local_get(l_buf)
				.i32_const(20)
				.op(OP_I32_ADD)
				.local_get(l_kind)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(4)
				.local_set(l_ce);
			cb.end();

			cb.local_get(l_kind).i32_const(10).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(0).local_set(l_cs);
			cb.local_get(l_slen).local_set(l_ce);
			cb.end();

			cb.local_get(l_kind).i32_const(11).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_buf).i32_load(20).local_set(l_cs);
			cb.local_get(l_buf).i32_load(24).local_set(l_ce);
			cb.end();

			cb.local_get(l_kind).i32_const(12).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_buf).i32_load(12).local_set(l_cs);
			cb.local_get(l_buf).i32_load(16).local_set(l_ce);
			cb.end();

			cb.local_get(l_kind).i32_const(13).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(0).local_set(l_cs);
			cb.local_get(l_buf).i32_load(20).local_set(l_ce);
			cb.end();

			cb.local_get(l_kind).i32_const(14).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_buf).i32_load(24).local_set(l_cs);
			cb.local_get(l_slen).local_set(l_ce);
			cb.end();

			cb.local_get(l_cs)
				.i32_const(0)
				.op(OP_I32_LT_S)
				.local_get(l_ce)
				.local_get(l_cs)
				.op(OP_I32_LT_S)
				.op(OP_I32_OR)
				.local_get(l_ce)
				.local_get(l_slen)
				.op(OP_I32_GT_S)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_sbase)
				.local_get(l_cs)
				.op(OP_I32_ADD)
				.local_get(l_ce)
				.local_get(l_cs)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR);
			check_fn!(fn_re_get_static, t, cb);
		}

		// 41. __re_vm_run(code: i32, patBase: i32, strBase: i32, strLen: i32,
		//                 startPos: i32, flags: i32, caps: i32, numSlots: i32, startPc: i32) -> i32
		{
			let t = self.add_type(
				&[T_I32, T_I32, T_I32, T_I32, T_I32, T_I32, T_I32, T_I32, T_I32],
				&[T_I32],
			);
			let mut cb = CodeBuilder::new(9);
			let l_bt = cb.add_local(T_I32);
			let l_undo = cb.add_local(T_I32);
			let l_bt_top = cb.add_local(T_I32);
			let l_undo_top = cb.add_local(T_I32);
			let l_pc = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_steps = cb.add_local(T_I32);
			let l_inst = cb.add_local(T_I32);
			let l_op = cb.add_local(T_I32);
			let l_a = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_ok = cb.add_local(T_I32);
			let l_tgt_undo = cb.add_local(T_I32);
			let l_prev_w = cb.add_local(T_I32);
			let l_curr_w = cb.add_local(T_I32);
			let l_icase = cb.add_local(T_I32);
			let l_ml = cb.add_local(T_I32);
			let l_dotall = cb.add_local(T_I32);
			let l_ch = cb.add_local(T_I32);
			let l_sub_caps = cb.add_local(T_I32);
			let l_la_res = cb.add_local(T_I32);
			let l_br_s = cb.add_local(T_I32);
			let l_br_e = cb.add_local(T_I32);
			let l_br_len = cb.add_local(T_I32);
			let l_br_j = cb.add_local(T_I32);
			let l_bt_cap = cb.add_local(T_I32);
			let l_undo_cap = cb.add_local(T_I32);

			cb.local_get(5).i32_const(RE_FLAG_I).op(OP_I32_AND).local_set(l_icase);
			cb.local_get(5).i32_const(RE_FLAG_M).op(OP_I32_AND).local_set(l_ml);
			cb.local_get(5).i32_const(RE_FLAG_S).op(OP_I32_AND).local_set(l_dotall);

			// Preserve pre-populated outer captures when invoked recursively for lookahead (start_pc > 0).
			cb.local_get(8).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(7).op(OP_I32_GE_U).br_if(1);
			cb.local_get(6)
				.local_get(l_i)
				.i32_const(4)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_const(-1)
				.i32_store(0);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();

			// Reuse a single GC-rooted scratch buffer (l_bt + l_undo = 425,984 B)
			// for non-recursive start_pc == 0 calls to avoid 426 KiB/position churn.
			// Use a compact sub-scratch (7,168 B) for recursive lookahead calls.
			cb.local_get(8).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(RE_BT_CAP).local_set(l_bt_cap);
			cb.i32_const(RE_UNDO_CAP).local_set(l_undo_cap);
			cb.i32_const(HDR_RE_VM_SCRATCH).i32_load(0).local_tee(l_bt);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(RE_VM_SCRATCH_BYTES).call(self.fn_alloc).local_tee(l_bt);
			cb.i32_const(HDR_RE_VM_SCRATCH).local_get(l_bt).i32_store(0);
			cb.end();
			cb.local_get(l_bt)
				.i32_const(RE_BT_CAP * 12)
				.op(OP_I32_ADD)
				.local_set(l_undo);
			cb.else_();
			cb.i32_const(512).local_set(l_bt_cap);
			cb.i32_const(128).local_set(l_undo_cap);
			cb.i32_const(512 * 12).call(self.fn_alloc).local_set(l_bt);
			cb.i32_const(128 * 8).call(self.fn_alloc).local_set(l_undo);
			cb.end();
			cb.i32_const(0).local_set(l_bt_top);
			cb.i32_const(0).local_set(l_undo_top);
			cb.local_get(8).local_set(l_pc);
			cb.local_get(4).local_set(l_pos);
			cb.i32_const(0).local_set(l_steps);

			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_steps).i32_const(RE_MAX_STEPS).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_steps).i32_const(1).op(OP_I32_ADD).local_set(l_steps);
			cb.local_get(0)
				.local_get(l_pc)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_inst);
			cb.i32_load(0).local_set(l_op);
			cb.local_get(l_inst).i32_load(4).local_set(l_a);
			cb.local_get(l_inst).i32_load(8).local_set(l_b);

			cb.local_get(l_op).i32_const(RE_OP_MATCH).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(8).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(2)
				.local_get(3)
				.local_get(6)
				.local_get(7)
				.call(self.stdlib.fn_re_record_last_match);
			cb.end();
			cb.local_get(8).if_(T_VOID);
			cb.local_get(l_bt).call(self.fn_free);
			cb.local_get(l_undo).call(self.fn_free);
			cb.end();
			cb.i32_const(1).op(OP_RETURN);
			cb.end();

			cb.local_get(l_op).i32_const(RE_OP_JMP).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_a).local_set(l_pc);
			cb.br(1);
			cb.end();

			cb.local_get(l_op).i32_const(RE_OP_SPLIT).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_bt_top).local_get(l_bt_cap).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_bt)
				.local_get(l_bt_top)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_inst);
			cb.local_get(l_b).i32_store(0);
			cb.local_get(l_inst).local_get(l_pos).i32_store(4);
			cb.local_get(l_inst).local_get(l_undo_top).i32_store(8);
			cb.local_get(l_bt_top).i32_const(1).op(OP_I32_ADD).local_set(l_bt_top);
			cb.end();
			cb.local_get(l_a).local_set(l_pc);
			cb.br(1);
			cb.end();

			// Zero-width lookahead: a = is_neg (0 for ?=, 1 for ?!), b = pc after subpattern
			cb.local_get(l_op).i32_const(RE_OP_LOOKAHEAD).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(7)
				.i32_const(4)
				.op(OP_I32_MUL)
				.i32_const(4)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_set(l_sub_caps);
			// Copy outer captures so backreferences (\1..\9) inside lookahead see enclosing groups.
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(7).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_sub_caps)
				.local_get(l_i)
				.i32_const(4)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(6)
				.local_get(l_i)
				.i32_const(4)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.i32_store(0);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(0)
				.local_get(1)
				.local_get(2)
				.local_get(3)
				.local_get(l_pos)
				.local_get(5)
				.local_get(l_sub_caps)
				.local_get(7)
				.local_get(l_pc)
				.i32_const(1)
				.op(OP_I32_ADD)
				.call(self.stdlib.fn_re_vm_run)
				.local_set(l_la_res);
			cb.local_get(l_sub_caps).call(self.fn_free);
			cb.local_get(l_a).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_la_res).i32_const(0).op(OP_I32_NE).local_set(l_ok);
			cb.else_();
			cb.local_get(l_la_res).op(OP_I32_EQZ).local_set(l_ok);
			cb.end();
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_b).local_set(l_pc);
			cb.br(2);
			cb.end();
			cb.end();

			cb.local_get(l_op).i32_const(RE_OP_SAVE).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_a).local_get(7).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_undo_top).local_get(l_undo_cap).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_undo)
				.local_get(l_undo_top)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_inst);
			cb.local_get(l_a).i32_store(0);
			cb.local_get(l_inst)
				.local_get(6)
				.local_get(l_a)
				.i32_const(4)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.i32_store(4);
			cb.local_get(l_undo_top).i32_const(1).op(OP_I32_ADD).local_set(l_undo_top);
			cb.end();
			cb.local_get(6)
				.local_get(l_a)
				.i32_const(4)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_pos)
				.i32_store(0);
			cb.end();
			cb.local_get(l_pc).i32_const(1).op(OP_I32_ADD).local_set(l_pc);
			cb.br(1);
			cb.end();

			// Backreference \1..\9: matches exact slice captured by group `a` (empty if unmatched).
			cb.local_get(l_op).i32_const(RE_OP_BACKREF).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_a).i32_const(1).op(OP_I32_SHL).local_set(l_br_j);
			cb.i32_const(1).local_set(l_ok);
			cb.i32_const(0).local_set(l_br_len);
			cb.local_get(l_br_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(7)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(6)
				.local_get(l_br_j)
				.i32_const(4)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_set(l_br_s);
			cb.local_get(6)
				.local_get(l_br_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_const(4)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_set(l_br_e);
			cb.local_get(l_br_s)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_br_e)
				.local_get(l_br_s)
				.op(OP_I32_GE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_br_e).local_get(l_br_s).op(OP_I32_SUB).local_set(l_br_len);
			cb.local_get(l_pos)
				.local_get(l_br_len)
				.op(OP_I32_ADD)
				.local_get(3)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_ok);
			cb.else_();
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_br_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(2)
				.local_get(l_br_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_get(2)
				.local_get(l_pos)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_get(l_icase)
				.call(self.stdlib.fn_re_char_eq)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_ok);
			cb.br(2);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_pos).local_get(l_br_len).op(OP_I32_ADD).local_set(l_pos);
			cb.local_get(l_pc).i32_const(1).op(OP_I32_ADD).local_set(l_pc);
			cb.br(2);
			cb.end();
			cb.end();

			cb.i32_const(0).local_set(l_ok);
			cb.local_get(l_op).i32_const(RE_OP_CHAR).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_pos).local_get(3).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(2)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_get(l_a)
				.local_get(l_icase)
				.call(self.stdlib.fn_re_char_eq)
				.local_set(l_ok);
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_op).i32_const(RE_OP_ANY).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_pos).local_get(3).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(2)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_set(l_ch);
			cb.local_get(l_dotall)
				.local_get(l_ch)
				.i32_const(10)
				.op(OP_I32_NE)
				.local_get(l_ch)
				.i32_const(13)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_ok);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_op).i32_const(RE_OP_CLASS).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_pos).local_get(3).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(1)
				.local_get(l_a)
				.local_get(l_b)
				.local_get(2)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.local_get(l_icase)
				.call(self.stdlib.fn_re_class_test)
				.local_set(l_ok);
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_op).i32_const(RE_OP_SHORTHAND).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_pos).local_get(3).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_a)
				.local_get(2)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.call(self.stdlib.fn_re_shorthand)
				.local_set(l_ok);
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_op).i32_const(RE_OP_ANCHOR).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_a).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pos).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(1).local_set(l_ok);
			cb.else_();
			cb.local_get(l_ml).if_(T_VOID);
			cb.local_get(2)
				.local_get(l_pos)
				.i32_const(1)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(10)
				.op(OP_I32_EQ)
				.local_set(l_ok);
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_a).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_pos).local_get(3).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(1).local_set(l_ok);
			cb.else_();
			cb.local_get(l_ml).if_(T_VOID);
			cb.local_get(2)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.i32_const(10)
				.op(OP_I32_EQ)
				.local_set(l_ok);
			cb.end();
			cb.end();
			cb.else_();
			cb.i32_const(0).local_set(l_prev_w);
			cb.local_get(l_pos).i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(2)
				.local_get(l_pos)
				.i32_const(1)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.call(self.stdlib.fn_re_is_word)
				.local_set(l_prev_w);
			cb.end();
			cb.i32_const(0).local_set(l_curr_w);
			cb.local_get(l_pos).local_get(3).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(2)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.i32_load8_u(0)
				.call(self.stdlib.fn_re_is_word)
				.local_set(l_curr_w);
			cb.end();
			cb.local_get(l_a).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_prev_w).local_get(l_curr_w).op(OP_I32_NE).local_set(l_ok);
			cb.else_();
			cb.local_get(l_prev_w).local_get(l_curr_w).op(OP_I32_EQ).local_set(l_ok);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();

			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(l_pc).i32_const(1).op(OP_I32_ADD).local_set(l_pc);
			cb.br(1);
			cb.end();

			// Backtrack
			cb.local_get(l_bt_top).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_bt_top).i32_const(1).op(OP_I32_SUB).local_set(l_bt_top);
			cb.local_get(l_bt)
				.local_get(l_bt_top)
				.i32_const(12)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_inst);
			cb.i32_load(0).local_set(l_pc);
			cb.local_get(l_inst).i32_load(4).local_set(l_pos);
			cb.local_get(l_inst).i32_load(8).local_set(l_tgt_undo);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_undo_top).local_get(l_tgt_undo).op(OP_I32_LE_U).br_if(1);
			cb.local_get(l_undo_top).i32_const(1).op(OP_I32_SUB).local_set(l_undo_top);
			cb.local_get(l_undo)
				.local_get(l_undo_top)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_inst);
			cb.local_get(6)
				.local_get(l_inst)
				.i32_load(0)
				.i32_const(4)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(l_inst)
				.i32_load(4)
				.i32_store(0);
			cb.br(0);
			cb.end().end();
			cb.br(0);
			cb.end().end();

			cb.local_get(8).if_(T_VOID);
			cb.local_get(l_bt).call(self.fn_free);
			cb.local_get(l_undo).call(self.fn_free);
			cb.end();
			cb.i32_const(0);
			check_fn!(fn_re_vm_run, t, cb);
		}

		// 42. __re_vm_search(code: i32, patBase: i32, strBase: i32, strLen: i32,
		//                    fromPos: i32, flags: i32, caps: i32, numSlots: i32) -> i32
		{
			let t = self.add_type(
				&[T_I32, T_I32, T_I32, T_I32, T_I32, T_I32, T_I32, T_I32],
				&[T_I32],
			);
			let mut cb = CodeBuilder::new(8);
			let l_pos = cb.add_local(T_I32);
			let l_anchored = cb.add_local(T_I32);
			cb.i32_const(0).local_set(l_anchored);
			// Fast-exit for ^-anchored single-line patterns
			cb.local_get(5).i32_const(RE_FLAG_M).op(OP_I32_AND).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(0)
				.i32_load(12)
				.i32_const(RE_OP_ANCHOR)
				.op(OP_I32_EQ)
				.local_get(0)
				.i32_load(16)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_anchored);
			cb.end();
			cb.end();

			cb.local_get(4).local_set(l_pos);
			cb.local_get(l_anchored)
				.local_get(l_pos)
				.i32_const(0)
				.op(OP_I32_GT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pos).local_get(3).op(OP_I32_GT_U).br_if(1);
			cb.local_get(0)
				.local_get(1)
				.local_get(2)
				.local_get(3)
				.local_get(l_pos)
				.local_get(5)
				.local_get(6)
				.local_get(7)
				.i32_const(0)
				.call(self.stdlib.fn_re_vm_run)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_anchored).br_if(1);
			cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.br(0);
			cb.end().end();
			cb.i32_const(0);
			check_fn!(fn_re_vm_search, t, cb);
		}

		// 43. __re_compile_buf(patBase: i32, patLen: i32, flags: i32) -> i32 (st ptr)
		{
			let t = self.add_type(&[T_I32, T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_st = cb.add_local(T_I32);
			let l_code = cb.add_local(T_I32);
			cb.i32_const(32).call(self.fn_alloc).local_set(l_st);
			cb.i32_const(32 * 12).call(self.fn_alloc).local_set(l_code);
			cb.local_get(l_st).local_get(0).i32_store(0);
			cb.local_get(l_st).local_get(1).i32_store(4);
			cb.local_get(l_st).local_get(l_code).i32_store(8);
			cb.local_get(l_st).i32_const(0).i32_store(12);
			cb.local_get(l_st).i32_const(32).i32_store(16);
			cb.local_get(l_st).i32_const(1).i32_store(20);
			cb.local_get(l_st).local_get(2).i32_store(24);
			cb.local_get(l_st).i32_const(0).i32_store(28);
			cb.local_get(l_st)
				.i32_const(RE_OP_SAVE)
				.i32_const(0)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.local_get(l_st)
				.i32_const(0)
				.local_get(1)
				.call(self.stdlib.fn_re_compile_alt);
			cb.local_get(l_st)
				.i32_const(RE_OP_SAVE)
				.i32_const(1)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.local_get(l_st)
				.i32_const(RE_OP_MATCH)
				.i32_const(0)
				.i32_const(0)
				.call(self.stdlib.fn_re_emit)
				.op(OP_DROP);
			cb.local_get(l_st);
			check_fn!(fn_re_compile_buf, t, cb);
		}

		// 44. __re_test(rePtr: i32, strVal: i64) -> i32
		// Stateful lastIndex at rePtr+28 when /g or /y flag is set (MDN: RegExp/test).
		{
			let t = self.add_type(&[T_I32, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_pat_str = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_str = cb.add_local(T_I32);
			let l_str_len = cb.add_local(T_I32);
			let l_start = cb.add_local(T_I32);
			let l_stateful = cb.add_local(T_I32);
			let l_st = cb.add_local(T_I32);
			let l_caps = cb.add_local(T_I32);
			let l_ok = cb.add_local(T_I32);
			cb.local_get(0).i32_load(16).local_set(l_pat_str);
			cb.local_get(0).i32_load(24).local_tee(l_flags);
			cb.i32_const(RE_FLAG_G | RE_FLAG_Y)
				.op(OP_I32_AND)
				.local_set(l_stateful);
			cb.local_get(1).call(self.fn_to_str).local_tee(l_str);
			cb.i32_load(4).local_set(l_str_len);
			cb.i32_const(0).local_set(l_start);
			cb.local_get(l_stateful).if_(T_VOID);
			cb.local_get(0).i32_load(28).local_set(l_start);
			cb.local_get(l_start).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_start);
			cb.end();
			cb.local_get(l_start)
				.local_get(l_str)
				.call(self.fn_str_u16_len)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(0).i32_const(0).i32_store(28);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_str)
				.local_get(l_start)
				.call(self.fn_str_u16_to_byte)
				.local_set(l_start);
			cb.end();
			// Cache compiled regex bytecode on HEAP_TAG_REGEXP offset +4.
			cb.local_get(0).i32_load(4).local_tee(l_st);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_pat_str)
				.i32_load(4)
				.local_get(l_flags)
				.call(self.stdlib.fn_re_compile_buf)
				.local_tee(l_st);
			cb.local_get(0).local_get(l_st).i32_store(4);
			cb.end();
			// Reuse a persistent scratch captures buffer so tight .test() loops
			// (e.g. cncf.io purecounter) do not bump-allocate on every call.
			// fn_re_record_last_match copies captures into its own buffer before returning.
			cb.i32_const(HDR_RE_TEST_CAPS).i32_load(0).local_tee(l_caps);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(RE_MAX_GROUPS * 8)
				.call(self.fn_alloc)
				.local_tee(l_caps);
			cb.i32_const(HDR_RE_TEST_CAPS).local_get(l_caps).i32_store(0);
			cb.end();
			cb.local_get(l_flags)
				.i32_const(RE_FLAG_Y)
				.op(OP_I32_AND)
				.if_(T_I32);
			cb.local_get(l_st)
				.i32_load(8)
				.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_str_len)
				.local_get(l_start)
				.local_get(l_flags)
				.local_get(l_caps)
				.i32_const(RE_MAX_GROUPS * 2)
				.i32_const(0)
				.call(self.stdlib.fn_re_vm_run);
			cb.else_();
			cb.local_get(l_st)
				.i32_load(8)
				.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_str_len)
				.local_get(l_start)
				.local_get(l_flags)
				.local_get(l_caps)
				.i32_const(RE_MAX_GROUPS * 2)
				.call(self.stdlib.fn_re_vm_search);
			cb.end();
			cb.local_set(l_ok);
			cb.local_get(l_stateful).if_(T_VOID);
			cb.local_get(l_ok).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_str)
				.local_get(l_caps)
				.i32_load(4)
				.call(self.fn_str_byte_to_u16)
				.i32_store(28);
			cb.else_();
			cb.local_get(0).i32_const(0).i32_store(28);
			cb.end().end();
			cb.local_get(l_ok);
			check_fn!(fn_re_test, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_re_str_ops(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 45. __str_match(strPtr: i32, argVal: i64) -> i64
		{
			let t = self.add_type(&[T_I32, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_pat_str = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_st = cb.add_local(T_I32);
			let l_caps = cb.add_local(T_I32);
			let l_groups = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I64);
			let l_arr_ptr = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_s_len = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_cs = cb.add_local(T_I32);
			let l_ce = cb.add_local(T_I32);
			let l_ok = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_re_ptr = cb.add_local(T_I32);

			cb.i32_const(self.str_empty as i32).local_set(l_pat_str);
			cb.i32_const(0).local_set(l_flags);
			cb.i32_const(0).local_set(l_re_ptr);
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_REGEXP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1).op(OP_I32_WRAP_I64).local_tee(l_re_ptr);
			cb.i32_load(16).local_set(l_pat_str);
			cb.local_get(l_re_ptr).i32_load(24).local_set(l_flags);
			cb.else_();
			cb.local_get(1).call(self.fn_to_str).local_set(l_pat_str);
			cb.end();
			cb.else_();
			cb.local_get(1)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(1).call(self.fn_to_str).local_set(l_pat_str);
			cb.end();
			cb.end();

			cb.local_get(0).i32_load(4).local_set(l_s_len);
			cb.local_get(l_re_ptr).if_(T_VOID);
			cb.local_get(l_re_ptr).i32_load(4).local_tee(l_st);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_pat_str)
				.i32_load(4)
				.local_get(l_flags)
				.call(self.stdlib.fn_re_compile_buf)
				.local_tee(l_st);
			cb.local_get(l_re_ptr).local_get(l_st).i32_store(4);
			cb.end();
			cb.else_();
			cb.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_pat_str)
				.i32_load(4)
				.local_get(l_flags)
				.call(self.stdlib.fn_re_compile_buf)
				.local_set(l_st);
			cb.end();
			cb.local_get(l_st).i32_load(20).local_set(l_groups);
			cb.local_get(l_groups).i32_const(RE_MAX_GROUPS).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(RE_MAX_GROUPS).local_set(l_groups);
			cb.end();
			cb.i32_const(RE_MAX_GROUPS * 8).call(self.fn_alloc).local_set(l_caps);

			// Global mode: return array of full-match strings, or null
			cb.local_get(l_flags).i32_const(RE_FLAG_G).op(OP_I32_AND).if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_arr);
			cb.i32_const(0).local_set(l_pos);
			cb.i32_const(0).local_set(l_cnt);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_pos).local_get(l_s_len).op(OP_I32_GT_U).br_if(1);
			cb.local_get(l_st)
				.i32_load(8)
				.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_s_len)
				.local_get(l_pos)
				.local_get(l_flags)
				.local_get(l_caps)
				.local_get(l_groups)
				.i32_const(1)
				.op(OP_I32_SHL)
				.call(self.stdlib.fn_re_vm_search)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_caps).i32_load(0).local_set(l_cs);
			cb.local_get(l_caps).i32_load(4).local_set(l_ce);
			cb.local_get(l_arr)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_cs)
				.op(OP_I32_ADD)
				.local_get(l_ce)
				.local_get(l_cs)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_cnt).i32_const(1).op(OP_I32_ADD).local_set(l_cnt);
			cb.local_get(l_ce).local_get(l_cs).op(OP_I32_LE_S).if_(T_VOID);
			cb.local_get(l_ce).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
			cb.else_();
			cb.local_get(l_ce).local_set(l_pos);
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.local_get(l_caps).call(self.fn_free);
			cb.local_get(l_re_ptr).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_st).i32_load(8).call(self.fn_free);
			cb.local_get(l_st).i32_load(28).if_(T_VOID);
			cb.local_get(l_st).i32_load(28).call(self.fn_free);
			cb.end();
			cb.local_get(l_st).call(self.fn_free);
			cb.end();
			cb.local_get(l_cnt).op(OP_I32_EQZ).if_(T_I64);
			cb.i64_const(VAL_NULL);
			cb.else_();
			cb.local_get(l_arr);
			cb.end();
			cb.op(OP_RETURN).end();

			// Non-global mode: return HEAP_TAG_MATCH_ARR (tagged TAG_HI_ARR) with index + input
			cb.local_get(l_st)
				.i32_load(8)
				.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_s_len)
				.i32_const(0)
				.local_get(l_flags)
				.local_get(l_caps)
				.local_get(l_groups)
				.i32_const(1)
				.op(OP_I32_SHL)
				.call(self.stdlib.fn_re_vm_search)
				.local_set(l_ok);
			cb.local_get(l_ok).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_caps).call(self.fn_free);
			cb.local_get(l_re_ptr).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_st).i32_load(8).call(self.fn_free);
			cb.local_get(l_st).i32_load(28).if_(T_VOID);
			cb.local_get(l_st).i32_load(28).call(self.fn_free);
			cb.end();
			cb.local_get(l_st).call(self.fn_free);
			cb.end();
			cb.i64_const(VAL_NULL).op(OP_RETURN);
			cb.end();

			cb.i32_const(32).call(self.fn_alloc).local_set(l_arr_ptr);
			cb.local_get(l_groups)
				.i32_const(8)
				.op(OP_I32_MUL)
				.call(self.fn_alloc)
				.local_set(l_items);
			cb.local_get(l_arr_ptr).i32_const(HEAP_TAG_MATCH_ARR).i32_store(0);
			cb.local_get(l_arr_ptr).local_get(l_groups).i32_store(4);
			cb.local_get(l_arr_ptr).local_get(l_groups).i32_store(8);
			cb.local_get(l_arr_ptr).local_get(l_items).i32_store(12);
			cb.local_get(l_arr_ptr)
				.local_get(l_caps)
				.i32_load(0)
				.i32_store(16);
			cb.local_get(l_arr_ptr).local_get(0).i32_store(20);
			cb.local_get(l_arr_ptr).i64_const(VAL_UNDEF).i64_store(24);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_groups).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_caps)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_set(l_cs);
			cb.local_get(l_caps)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(4)
				.local_set(l_ce);
			cb.local_get(l_cs)
				.i32_const(0)
				.op(OP_I32_LT_S)
				.local_get(l_ce)
				.local_get(l_cs)
				.op(OP_I32_LT_S)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_const(VAL_UNDEF)
				.i64_store(0);
			cb.else_();
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_cs)
				.op(OP_I32_ADD)
				.local_get(l_ce)
				.local_get(l_cs)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_store(0);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_caps).call(self.fn_free);
			cb.local_get(l_re_ptr).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_st).i32_load(8).call(self.fn_free);
			cb.local_get(l_st).i32_load(28).if_(T_VOID);
			cb.local_get(l_st).i32_load(28).call(self.fn_free);
			cb.end();
			cb.local_get(l_st).call(self.fn_free);
			cb.end();
			cb.local_get(l_arr_ptr).box_tag_from_payload(TAG_HI_ARR);
			check_fn!(fn_str_match, t, cb);
		}

		// 46. __str_replace(strPtr: i32, searchVal: i64, repVal: i64) -> i32
		{
			let t = self.add_type(&[T_I32, T_I64, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_rep = cb.add_local(T_I32);
			let l_rep_len = cb.add_local(T_I32);
			let l_s_len = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);
			let l_search_str = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_cs = cb.add_local(T_I32);
			let l_ce = cb.add_local(T_I32);
			let l_pat_str = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_is_global = cb.add_local(T_I32);
			let l_st = cb.add_local(T_I32);
			let l_caps = cb.add_local(T_I32);
			let l_groups = cb.add_local(T_I32);
			let l_cursor = cb.add_local(T_I32);
			let l_ri = cb.add_local(T_I32);
			let l_rc = cb.add_local(T_I32);
			let l_rn = cb.add_local(T_I32);
			let l_gc = cb.add_local(T_I32);
			let l_ge = cb.add_local(T_I32);
			let l_replaced = cb.add_local(T_I32);
			let l_search_from = cb.add_local(T_I32);
			let l_is_fn_rep = cb.add_local(T_I32);
			let l_saved_this = cb.add_local(T_I64);
			let l_m_str = cb.add_local(T_I64);
			let l_a1 = cb.add_local(T_I64);
			let l_a2 = cb.add_local(T_I64);
			let l_a3 = cb.add_local(T_I64);
			let l_a4 = cb.add_local(T_I64);
			let l_a5 = cb.add_local(T_I64);
			let l_argc = cb.add_local(T_I32);
			let l_chunks = cb.add_local(T_I64);
			let l_re_ptr = cb.add_local(T_I32);

			cb.local_get(0).i32_load(4).local_set(l_s_len);
			cb.local_get(2)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.local_tee(l_is_fn_rep);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(2).call(self.fn_to_str).local_tee(l_rep);
			cb.i32_load(4).local_set(l_rep_len);
			cb.end();

			// Regex branch (HEAP_TAG_REGEXP)
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_re_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_REGEXP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_re_ptr).i32_load(16).local_set(l_pat_str);
			cb.local_get(l_re_ptr).i32_load(24).local_set(l_flags);
			cb.local_get(l_flags)
				.i32_const(RE_FLAG_G)
				.op(OP_I32_AND)
				.local_set(l_is_global);
			// Cache compiled regex bytecode on HEAP_TAG_REGEXP offset +4.
			cb.local_get(l_re_ptr).i32_load(4).local_tee(l_st);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_pat_str)
				.i32_load(4)
				.local_get(l_flags)
				.call(self.stdlib.fn_re_compile_buf)
				.local_tee(l_st);
			cb.local_get(l_re_ptr).local_get(l_st).i32_store(4);
			cb.end();
			cb.local_get(l_st).i32_load(20).local_set(l_groups);
			cb.local_get(l_groups).i32_const(RE_MAX_GROUPS).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(RE_MAX_GROUPS).local_set(l_groups);
			cb.end();
			cb.i32_const(RE_MAX_GROUPS * 8).call(self.fn_alloc).local_set(l_caps);
			cb.i32_const(8).call(self.fn_new_arr).local_set(l_chunks);
			cb.i32_const(0).local_set(l_cursor);
			cb.i32_const(0).local_set(l_search_from);
			cb.i32_const(0).local_set(l_replaced);

			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_search_from)
				.local_get(l_s_len)
				.op(OP_I32_GT_U)
				.br_if(1);
			cb.local_get(l_st)
				.i32_load(8)
				.local_get(l_pat_str)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_s_len)
				.local_get(l_search_from)
				.local_get(l_flags)
				.local_get(l_caps)
				.local_get(l_groups)
				.i32_const(1)
				.op(OP_I32_SHL)
				.call(self.stdlib.fn_re_vm_search)
				.op(OP_I32_EQZ)
				.br_if(1);
			cb.local_get(l_caps).i32_load(0).local_set(l_cs);
			cb.local_get(l_caps).i32_load(4).local_set(l_ce);
			cb.i32_const(1).local_set(l_replaced);
			// Append prefix [cursor..cs)
			cb.local_get(l_cs).local_get(l_cursor).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_chunks)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_cursor)
				.op(OP_I32_ADD)
				.local_get(l_cs)
				.local_get(l_cursor)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			// Append replacement: invoke callback fn(match, ...groups, offset, str)
			// when repVal is a closure, else expand $$, $&, $1..$9.
			cb.local_get(l_is_fn_rep).if_(T_VOID);
			cb.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_cs)
				.op(OP_I32_ADD)
				.local_get(l_ce)
				.local_get(l_cs)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.local_set(l_m_str);
			cb.i64_const(VAL_UNDEF).local_set(l_a1);
			cb.i64_const(VAL_UNDEF).local_set(l_a2);
			cb.i64_const(VAL_UNDEF).local_set(l_a3);
			cb.i64_const(VAL_UNDEF).local_set(l_a4);
			cb.i64_const(VAL_UNDEF).local_set(l_a5);
			let emit_cap_val = |cb: &mut CodeBuilder, g_idx: i32, dst: u32| {
				cb.local_get(l_caps)
					.i32_load((g_idx * 8) as u32)
					.local_set(l_gc);
				cb.local_get(l_caps)
					.i32_load((g_idx * 8 + 4) as u32)
					.local_set(l_ge);
				cb.local_get(l_gc)
					.i32_const(0)
					.op(OP_I32_LT_S)
					.local_get(l_ge)
					.local_get(l_gc)
					.op(OP_I32_LT_S)
					.op(OP_I32_OR)
					.if_(T_VOID);
				cb.i64_const(VAL_UNDEF).local_set(dst);
				cb.else_();
				cb.local_get(0)
					.i32_const(8)
					.op(OP_I32_ADD)
					.local_get(l_gc)
					.op(OP_I32_ADD)
					.local_get(l_ge)
					.local_get(l_gc)
					.op(OP_I32_SUB)
					.call(self.stdlib.fn_str_substr_raw)
					.box_tag_from_payload(TAG_HI_STR)
					.local_set(dst);
				cb.end();
			};
			cb.local_get(l_groups).i32_const(1).op(OP_I32_LE_S).if_(T_VOID);
			cb.local_get(l_cs)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_a1);
			cb.local_get(0)
				.box_tag_from_payload(TAG_HI_STR)
				.local_set(l_a2);
			cb.i32_const(3).local_set(l_argc);
			cb.else_();
			cb.local_get(l_groups).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			emit_cap_val(&mut cb, 1, l_a1);
			cb.local_get(l_cs)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_a2);
			cb.local_get(0)
				.box_tag_from_payload(TAG_HI_STR)
				.local_set(l_a3);
			cb.i32_const(4).local_set(l_argc);
			cb.else_();
			cb.local_get(l_groups).i32_const(3).op(OP_I32_EQ).if_(T_VOID);
			emit_cap_val(&mut cb, 1, l_a1);
			emit_cap_val(&mut cb, 2, l_a2);
			cb.local_get(l_cs)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_a3);
			cb.local_get(0)
				.box_tag_from_payload(TAG_HI_STR)
				.local_set(l_a4);
			cb.i32_const(5).local_set(l_argc);
			cb.else_();
			emit_cap_val(&mut cb, 1, l_a1);
			emit_cap_val(&mut cb, 2, l_a2);
			emit_cap_val(&mut cb, 3, l_a3);
			cb.local_get(l_cs)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_a4);
			cb.local_get(0)
				.box_tag_from_payload(TAG_HI_STR)
				.local_set(l_a5);
			cb.i32_const(6).local_set(l_argc);
			cb.end().end().end();
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
			cb.local_get(l_chunks)
				.local_get(2)
				.local_get(l_argc)
				.local_get(l_m_str)
				.local_get(l_a1)
				.local_get(l_a2)
				.local_get(l_a3)
				.local_get(l_a4)
				.local_get(l_a5)
				.call(self.fn_call_closure)
				.call(self.fn_to_str)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
			cb.local_get(l_caps).call(self.fn_free);
			cb.i32_const(self.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.else_();
			// Append replacement expanding $$, $&, $1..$9
			cb.i32_const(0).local_set(l_ri);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ri).local_get(l_rep_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_rep)
				.local_get(l_ri)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_rc);
			cb.local_get(l_rc)
				.i32_const(b'$' as i32)
				.op(OP_I32_EQ)
				.local_get(l_ri)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_rep_len)
				.op(OP_I32_LT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_rep)
				.local_get(l_ri)
				.i32_const(1)
				.op(OP_I32_ADD)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_rn);
			cb.local_get(l_rn).i32_const(b'$' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_chunks)
				.local_get(l_rep)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_ri)
				.op(OP_I32_ADD)
				.i32_const(1)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_ri).i32_const(2).op(OP_I32_ADD).local_set(l_ri);
			cb.else_();
			cb.local_get(l_rn).i32_const(b'&' as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_chunks)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_cs)
				.op(OP_I32_ADD)
				.local_get(l_ce)
				.local_get(l_cs)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_ri).i32_const(2).op(OP_I32_ADD).local_set(l_ri);
			cb.else_();
			cb.local_get(l_rn)
				.i32_const(49)
				.op(OP_I32_GE_U)
				.local_get(l_rn)
				.i32_const(57)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.local_get(l_rn)
				.i32_const(48)
				.op(OP_I32_SUB)
				.local_get(l_groups)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_caps)
				.local_get(l_rn)
				.i32_const(48)
				.op(OP_I32_SUB)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_set(l_gc);
			cb.local_get(l_caps)
				.local_get(l_rn)
				.i32_const(48)
				.op(OP_I32_SUB)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(4)
				.local_set(l_ge);
			cb.local_get(l_gc)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_ge)
				.local_get(l_gc)
				.op(OP_I32_GT_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_chunks)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_gc)
				.op(OP_I32_ADD)
				.local_get(l_ge)
				.local_get(l_gc)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_ri).i32_const(2).op(OP_I32_ADD).local_set(l_ri);
			cb.else_();
			cb.local_get(l_chunks)
				.local_get(l_rep)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_ri)
				.op(OP_I32_ADD)
				.i32_const(1)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_ri).i32_const(1).op(OP_I32_ADD).local_set(l_ri);
			cb.end();
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_chunks)
				.local_get(l_rep)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_ri)
				.op(OP_I32_ADD)
				.i32_const(1)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_ri).i32_const(1).op(OP_I32_ADD).local_set(l_ri);
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_ce).local_set(l_cursor);
			cb.local_get(l_is_global).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_ce).local_get(l_cs).op(OP_I32_LE_S).if_(T_VOID);
			cb.local_get(l_ce).i32_const(1).op(OP_I32_ADD).local_set(l_search_from);
			cb.else_();
			cb.local_get(l_ce).local_set(l_search_from);
			cb.end();
			cb.br(0);
			cb.end().end();

			cb.local_get(l_caps).call(self.fn_free);
			cb.local_get(l_replaced).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_s_len).local_get(l_cursor).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_chunks)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_cursor)
				.op(OP_I32_ADD)
				.local_get(l_s_len)
				.local_get(l_cursor)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_chunks)
				.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.stdlib.fn_arr_join)
				.op(OP_RETURN);
			cb.end();
			cb.end();

			// Literal string replacement (first occurrence)
			cb.local_get(1).call(self.fn_to_str).local_set(l_search_str);
			cb.local_get(0)
				.local_get(l_search_str)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_str_index_of)
				.local_tee(l_pos);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_is_fn_rep).if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
			cb.local_get(2)
				.i32_const(3)
				.local_get(l_search_str)
				.box_tag_from_payload(TAG_HI_STR)
				.local_get(l_pos)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_get(0)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.call(self.fn_to_str)
				.local_set(l_rep);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
			cb.i32_const(self.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_pos)
				.call(self.stdlib.fn_str_substr_raw)
				.local_get(l_rep)
				.call(self.fn_str_concat)
				.local_set(l_out);
			cb.local_get(l_pos)
				.local_get(l_search_str)
				.i32_load(4)
				.op(OP_I32_ADD)
				.local_set(l_cursor);
			cb.local_get(l_s_len).local_get(l_cursor).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_out)
				.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_cursor)
				.op(OP_I32_ADD)
				.local_get(l_s_len)
				.local_get(l_cursor)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.call(self.fn_str_concat)
				.local_set(l_out);
			cb.end();
			cb.local_get(l_out);
			check_fn!(fn_str_replace, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_json_helpers(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 47. __json_quote_str(buf: i32, strPtr: i32) -> ()
		// Writes JSON-escaped quoted string directly into the growable byte buffer.
		{
			let t = self.add_type(&[T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(2);
			let l_len = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_c = cb.add_local(T_I32);
			cb.local_get(1).i32_load(4).local_set(l_len);
			cb.local_get(0).i32_const(34).call(self.stdlib.fn_jp_buf_push);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(1)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_c);
			cb.local_get(l_c).i32_const(34).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0).i32_const(34).call(self.stdlib.fn_jp_buf_push);
			cb.else_();
			cb.local_get(l_c).i32_const(92).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.else_();
			cb.local_get(l_c).i32_const(8).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.i32_const(b'b' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.else_();
			cb.local_get(l_c).i32_const(12).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.i32_const(b'f' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.else_();
			cb.local_get(l_c).i32_const(10).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.i32_const(b'n' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.else_();
			cb.local_get(l_c).i32_const(13).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.i32_const(b'r' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.else_();
			cb.local_get(l_c).i32_const(9).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.i32_const(b't' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.else_();
			cb.local_get(l_c).i32_const(0x20).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(0).i32_const(92).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.i32_const(b'u' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0).i32_const(48).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0).i32_const(48).call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.i32_const(self.stdlib.str_hex_digits as i32)
				.local_get(l_c)
				.i32_const(4)
				.op(OP_I32_SHR_U)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.i32_const(self.stdlib.str_hex_digits as i32)
				.local_get(l_c)
				.i32_const(0x0f)
				.op(OP_I32_AND)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.call(self.stdlib.fn_jp_buf_push);
			cb.else_();
			cb.local_get(0)
				.local_get(l_c)
				.call(self.stdlib.fn_jp_buf_push);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(0).i32_const(34).call(self.stdlib.fn_jp_buf_push);
			check_fn!(fn_json_quote_str, t, cb);
		}

		// 48. __json_stringify_rec(val: i64, depth: i32, buf: i32) -> ()
		// Writes serialized JSON directly into the shared growable byte buffer (O(N)).
		{
			let str_err_circ = self.intern_string("Converting circular structure to JSON");
			let seen_buf_addr = (self.intern_string(&"\0".repeat(136)) + 8) as i32;
			let t = self.add_type(&[T_I64, T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(3);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_first = cb.add_local(T_I32);
			let l_ev = cb.add_local(T_I64);
			let l_et = cb.add_local(T_I32);
			let l_f = cb.add_local(T_F64);
			cb.local_get(1).i32_const(JSON_MAX_DEPTH).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(2)
				.i32_const(self.str_null as i32)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			// Circular reference check for Array / Object
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(1).op(OP_I32_GE_U).br_if(1);
			cb.i32_const(seen_buf_addr)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_get(l_ptr)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(BUILTIN_SLOT_TYPE_ERROR)
				.i32_const(str_err_circ as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.local_set(l_ev);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL).local_get(l_ev).i64_store(0);
			cb.local_get(2)
				.i32_const(self.str_null as i32)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i32_const(seen_buf_addr)
				.local_get(1)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_ptr)
				.i32_store(0);
			cb.end();

			cb.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(2)
				.i32_const(self.str_null as i32)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag).i32_const(TAG_HI_BOOL).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(2)
				.i32_const(self.str_true as i32)
				.i32_const(self.str_false as i32)
				.local_get(l_ptr)
				.op(OP_SELECT)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag).i32_const(TAG_HI_STR).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(2)
				.local_get(l_ptr)
				.call(self.stdlib.fn_json_quote_str);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag).i32_const(TAG_HI_BIGINT).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(2)
				.local_get(0)
				.call(self.fn_to_str)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(2)
				.i32_const(self.stdlib.str_empty_obj as i32)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();

			// Array
			cb.local_get(l_tag).i32_const(TAG_HI_ARR).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_len);
			cb.local_get(l_ptr).i32_load(12).local_set(l_items);
			cb.local_get(2)
				.i32_const(b'[' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_i).if_(T_VOID);
			cb.local_get(2)
				.i32_const(b',' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.end();
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_get(1)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(2)
				.call(self.stdlib.fn_json_stringify_rec);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(2)
				.i32_const(b']' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.op(OP_RETURN);
			cb.end();

			// Object (Map/RegExp/Iter serialize as "{}")
			cb.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(2)
				.i32_const(self.stdlib.str_empty_obj as i32)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();
			let str_proto_k = self.intern_string("__proto__") as i32;
			let str_super_k = self.intern_string("__super__") as i32;
			let l_kptr = cb.add_local(T_I32);
			cb.local_get(l_ptr).i32_load(4).local_set(l_len);
			cb.local_get(2)
				.i32_const(b'{' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.i32_const(1).local_set(l_first);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_kptr);
			cb.i32_const(str_proto_k)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.local_get(l_kptr)
				.i32_const(str_super_k)
				.call(self.fn_str_eq)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND);
			Self::emit_is_hidden_or_sym_key(&mut cb, l_kptr);
			cb.op(OP_I32_EQZ).op(OP_I32_AND).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_kptr)
				.call(self.fn_obj_get)
				.local_tee(l_ev);
			cb.extract_tag_hi().local_set(l_et);
			cb.local_get(l_et)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_NE)
				.local_get(l_et)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_first).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(2)
				.i32_const(b',' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.end();
			cb.i32_const(0).local_set(l_first);
			cb.local_get(2)
				.local_get(l_kptr)
				.call(self.stdlib.fn_json_quote_str);
			cb.local_get(2)
				.i32_const(b':' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.local_get(l_ev)
				.local_get(1)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(2)
				.call(self.stdlib.fn_json_stringify_rec);
			cb.end();
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(2)
				.i32_const(b'}' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.op(OP_RETURN);
			cb.end();

			// TypedArray -> {"0":v0,"1":v1,...}
			cb.local_get(l_tag).i32_const(TAG_HI_TA).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(20).local_set(l_len);
			cb.local_get(l_len).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(2)
				.i32_const(self.stdlib.str_empty_obj as i32)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(2)
				.i32_const(b'{' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_i).if_(T_VOID);
			cb.local_get(2)
				.i32_const(b',' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.end();
			cb.local_get(2)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.call(self.fn_f64_to_str)
				.call(self.stdlib.fn_json_quote_str);
			cb.local_get(2)
				.i32_const(b':' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_get(1)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(2)
				.call(self.stdlib.fn_json_stringify_rec);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(2)
				.i32_const(b'}' as i32)
				.call(self.stdlib.fn_jp_buf_push);
			cb.op(OP_RETURN);
			cb.end();

			// Number
			cb.local_get(0).op(OP_F64_REINTERPRET_I64).local_set(l_f);
			cb.local_get(l_f)
				.local_get(l_f)
				.op(OP_F64_NE)
				.local_get(l_f)
				.local_get(l_f)
				.op(OP_F64_SUB)
				.f64_const(0.0)
				.op(OP_F64_NE)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(2)
				.i32_const(self.str_null as i32)
				.call(self.stdlib.fn_js_buf_push_str);
			cb.op(OP_RETURN);
			cb.end();
			cb.local_get(2)
				.local_get(l_f)
				.call(self.fn_f64_to_str)
				.call(self.stdlib.fn_js_buf_push_str);
			check_fn!(fn_json_stringify_rec, t, cb);
		}

		// 49. __json_stringify_val(val: i64) -> i64
		// Delegates to fn_json_stringify_full so toJSON(key) applies even on 1-arg fast path.
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			cb.local_get(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_json_stringify_full);
			check_fn!(fn_json_stringify_val, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_ctor_and_arr_helpers(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// 50-54. Lazy singleton builtin constructors / namespace objects
		let emit_ctor_getter = |this: &mut Self,
		                        hdr: i32,
		                        wrap_off: u32,
		                        methods: &[(u32, u32)],
		                        expected: u32,
		                        label: &str| {
			let t = this.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			cb.i32_const(hdr).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const((this.stdlib_table_base + wrap_off) as i32)
				.i32_const(0)
				.call(this.fn_new_closure)
				.local_tee(l_val);
			cb.op(OP_I32_WRAP_I64).local_set(l_ptr);
			for &(key_ptr, m_off) in methods {
				cb.local_get(l_val)
					.i32_const(key_ptr as i32)
					.i32_const((this.stdlib_table_base + m_off) as i32)
					.i32_const(0)
					.call(this.fn_new_closure)
					.call(this.fn_obj_set)
					.op(OP_DROP);
			}
			cb.i32_const(hdr).local_get(l_ptr).i32_store(0);
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
			let idx = this.add_func(t, cb.encode_body());
			debug_assert_eq!(idx, expected, "{label}");
		};

		let str_keys = self.stdlib.str_keys;
		let str_entries = self.stdlib.str_entries;
		let str_assign = self.stdlib.str_assign;
		let str_is_array = self.stdlib.str_is_array;
		let str_is_integer = self.stdlib.str_is_integer;
		let str_stringify = self.stdlib.str_stringify;
		let fn_obj_id = self.stdlib.fn_get_ctor_object;
		let fn_arr_id = self.stdlib.fn_get_ctor_array;
		let fn_num_id = self.stdlib.fn_get_ctor_number;
		let fn_map_id = self.stdlib.fn_get_ctor_map;

		// Object constructor with stdlib and compiler_w3 static methods attached so
		// indirect lookups (e.g. lowerer-rewritten env.Object.freeze) resolve.
		{
			use crate::compiler::compiler_w3::{
				CW_OBJ_CREATE, CW_OBJ_DEFINE_PROP, CW_OBJ_DEFINE_PROPS, CW_OBJ_FREEZE,
				CW_OBJ_FROM_ENTRIES, CW_OBJ_GET_OWN_DESC, CW_OBJ_GET_OWN_DESCS,
				CW_OBJ_GET_OWN_NAMES, CW_OBJ_GET_OWN_SYMBOLS, CW_OBJ_GET_PROTO,
				CW_OBJ_HAS_OWN, CW_OBJ_IS, CW_OBJ_IS_EXTENSIBLE,
				CW_OBJ_IS_FROZEN, CW_OBJ_IS_SEALED, CW_OBJ_PREVENT_EXT, CW_OBJ_SEAL,
				CW_OBJ_SET_PROTO, CW_OBJ_VALUES,
			};
			let cw_methods: Vec<(u32, u32)> = [
				("is", CW_OBJ_IS),
				("values", CW_OBJ_VALUES),
				("getOwnPropertyNames", CW_OBJ_GET_OWN_NAMES),
				("getOwnPropertySymbols", CW_OBJ_GET_OWN_SYMBOLS),
				("defineProperty", CW_OBJ_DEFINE_PROP),
				("defineProperties", CW_OBJ_DEFINE_PROPS),
				("getOwnPropertyDescriptor", CW_OBJ_GET_OWN_DESC),
				("getOwnPropertyDescriptors", CW_OBJ_GET_OWN_DESCS),
				("create", CW_OBJ_CREATE),
				("getPrototypeOf", CW_OBJ_GET_PROTO),
				("setPrototypeOf", CW_OBJ_SET_PROTO),
				("freeze", CW_OBJ_FREEZE),
				("seal", CW_OBJ_SEAL),
				("preventExtensions", CW_OBJ_PREVENT_EXT),
				("isFrozen", CW_OBJ_IS_FROZEN),
				("isSealed", CW_OBJ_IS_SEALED),
				("isExtensible", CW_OBJ_IS_EXTENSIBLE),
				("fromEntries", CW_OBJ_FROM_ENTRIES),
				("hasOwn", CW_OBJ_HAS_OWN),
			]
			.into_iter()
			.map(|(name, off)| (self.intern_string(name), off))
			.collect();
			let t = self.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			cb.i32_const(HDR_CTOR_OBJECT).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_OBJECT_CTOR) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.local_tee(l_val);
			cb.op(OP_I32_WRAP_I64).local_set(l_ptr);
			for (key_ptr, m_off) in [
				(str_keys, STDLIB_WRAP_OBJ_KEYS),
				(str_entries, STDLIB_WRAP_OBJ_ENTRIES),
				(str_assign, STDLIB_WRAP_OBJ_ASSIGN),
			] {
				cb.local_get(l_val)
					.i32_const(key_ptr as i32)
					.i32_const((self.stdlib_table_base + m_off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			for (key_ptr, m_off) in cw_methods {
				cb.local_get(l_val)
					.i32_const(key_ptr as i32)
					.i32_const((self.compiler_table_base + m_off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			let str_name_k = self.intern_string("name");
			let str_obj_name = self.intern_string("Object");
			cb.local_get(l_val)
				.i32_const(str_name_k as i32)
				.i32_const(str_obj_name as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.i32_const(HDR_CTOR_OBJECT).local_get(l_ptr).i32_store(0);
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
			let idx = self.add_func(t, cb.encode_body());
			debug_assert_eq!(idx, fn_obj_id, "fn_get_ctor_object");
		}
		// Array constructor with static methods: isArray, from, of
		{
			use crate::compiler::compiler_w3::{CW_ARR_FROM, CW_ARR_OF};
			let str_from = self.intern_string("from");
			let str_of = self.intern_string("of");
			let t = self.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			cb.i32_const(HDR_CTOR_ARRAY).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_ARRAY_CTOR) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.local_tee(l_val);
			cb.op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(l_val)
				.i32_const(str_is_array as i32)
				.i32_const((self.stdlib_table_base + STDLIB_WRAP_ARR_IS_ARRAY) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			for (key_ptr, m_off) in [(str_from, CW_ARR_FROM), (str_of, CW_ARR_OF)] {
				cb.local_get(l_val)
					.i32_const(key_ptr as i32)
					.i32_const((self.compiler_table_base + m_off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			let str_name_k = self.intern_string("name");
			let str_arr_name = self.intern_string("Array");
			cb.local_get(l_val)
				.i32_const(str_name_k as i32)
				.i32_const(str_arr_name as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.i32_const(HDR_CTOR_ARRAY).local_get(l_ptr).i32_store(0);
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
			let idx = self.add_func(t, cb.encode_body());
			debug_assert_eq!(idx, fn_arr_id, "fn_get_ctor_array");
		}
		// Number constructor with static methods & IEEE-754 constants
		{
			let t = self.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			cb.i32_const(HDR_CTOR_NUMBER).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_NUM_CTOR) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.local_tee(l_val);
			cb.op(OP_I32_WRAP_I64).local_set(l_ptr);
			for (k, w) in [
				(str_is_integer, STDLIB_WRAP_NUM_IS_INTEGER),
				(self.stdlib.str_is_finite, STDLIB_WRAP_NUM_IS_FINITE),
				(self.stdlib.str_is_nan, STDLIB_WRAP_NUM_IS_NAN),
				(self.stdlib.str_is_safe_int, STDLIB_WRAP_NUM_IS_SAFE_INT),
				(self.stdlib.str_parse_float, STDLIB_WRAP_PARSE_FLOAT),
				(self.stdlib.str_parse_int, STDLIB_WRAP_PARSE_INT),
			] {
				cb.local_get(l_val)
					.i32_const(k as i32)
					.i32_const((self.stdlib_table_base + w) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			for (k, v) in [
				(self.stdlib.str_epsilon, f64::EPSILON),
				(self.stdlib.str_max_safe_int, 9_007_199_254_740_991.0_f64),
				(self.stdlib.str_min_safe_int, -9_007_199_254_740_991.0_f64),
				(self.stdlib.str_max_value, f64::MAX),
				(self.stdlib.str_min_value, 5e-324_f64),
				(self.stdlib.str_nan, f64::NAN),
				(self.stdlib.str_pos_inf, f64::INFINITY),
				(self.stdlib.str_neg_inf_const, f64::NEG_INFINITY),
			] {
				cb.local_get(l_val)
					.i32_const(k as i32)
					.f64_const(v)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			let str_name_k = self.intern_string("name");
			let str_num_name = self.intern_string("Number");
			cb.local_get(l_val)
				.i32_const(str_name_k as i32)
				.i32_const(str_num_name as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.i32_const(HDR_CTOR_NUMBER).local_get(l_ptr).i32_store(0);
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
			let idx = self.add_func(t, cb.encode_body());
			debug_assert_eq!(idx, fn_num_id, "fn_get_ctor_number");
		}
		emit_ctor_getter(
			self,
			HDR_CTOR_MAP,
			STDLIB_WRAP_MAP_CTOR,
			&[],
			fn_map_id,
			"fn_get_ctor_map",
		);

		// 54. __get_obj_json() -> i64
		{
			let str_name_k = self.intern_string("name");
			let t = self.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			let l_fn = cb.add_local(T_I64);
			cb.i32_const(HDR_OBJ_JSON).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_obj).local_tee(l_val);
			cb.op(OP_I32_WRAP_I64).local_set(l_ptr);
			for (k, w) in [
				(str_stringify, STDLIB_WRAP_JSON_STRINGIFY),
				(self.stdlib.str_parse, STDLIB_WRAP_JSON_PARSE),
			] {
				cb.i32_const((self.stdlib_table_base + w) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.local_tee(l_fn)
					.i32_const(str_name_k as i32)
					.i32_const(k as i32)
					.box_tag_from_payload(TAG_HI_STR)
					.call(self.fn_obj_set)
					.op(OP_DROP);
				cb.local_get(l_val)
					.i32_const(k as i32)
					.local_get(l_fn)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.i32_const(HDR_OBJ_JSON).local_get(l_ptr).i32_store(0);
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_OBJ);
			check_fn!(fn_get_obj_json, t, cb);
		}

		// 55. __arr_join(arrVal: i64, sepVal: i64) -> i32
		// O(n) two-pass single-buffer join (avoids O(n^2) fn_str_concat churn).
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_sep = cb.add_local(T_I32);
			let l_sep_len = cb.add_local(T_I32);
			let l_strs = cb.add_local(T_I32);
			let l_total = cb.add_local(T_I32);
			let l_out = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_j = cb.add_local(T_I32);
			let l_el = cb.add_local(T_I64);
			let l_et = cb.add_local(T_I32);
			let l_sp = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
				cb.i32_const(self.str_empty as i32).op(OP_RETURN);
			});
			cb.local_get(l_ptr).i32_load(4).local_set(l_len);
			cb.local_get(l_len)
				.local_get(l_ptr)
				.i32_load(8)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(8).local_set(l_len);
			cb.end();
			cb.local_get(l_len).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(self.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr).i32_load(12).local_set(l_items);
			cb.local_get(l_len).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_items)
				.i64_load(0)
				.local_tee(l_el)
				.extract_tag_hi()
				.local_set(l_et);
			cb.local_get(l_et)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.local_get(l_et)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(self.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_el).call(self.fn_to_str).op(OP_RETURN);
			cb.end();
			cb.local_get(1).i64_const(VAL_UNDEF).op(OP_I64_EQ).if_(T_I32);
			cb.i32_const(self.stdlib.str_comma as i32);
			cb.else_();
			cb.local_get(1).call(self.fn_to_str);
			cb.end();
			cb.local_tee(l_sep).i32_load(4).local_set(l_sep_len);
			cb.local_get(l_len)
				.i32_const(2)
				.op(OP_I32_SHL)
				.call(self.fn_alloc)
				.local_set(l_strs);
			cb.local_get(l_len)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_get(l_sep_len)
				.op(OP_I32_MUL)
				.local_set(l_total);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_tee(l_el)
				.extract_tag_hi()
				.local_set(l_et);
			cb.local_get(l_et)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_NE)
				.local_get(l_et)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_NE)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_el).call(self.fn_to_str).local_set(l_sp);
			cb.local_get(l_strs)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_sp)
				.i32_store(0);
			cb.local_get(l_total)
				.local_get(l_sp)
				.i32_load(4)
				.op(OP_I32_ADD)
				.local_set(l_total);
			cb.else_();
			cb.local_get(l_strs)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_const(0)
				.i32_store(0);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_total).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_strs).call(self.fn_free);
			cb.i32_const(self.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_total)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.local_get(l_out).local_get(l_total).i32_store(4);
			cb.i32_const(0).local_set(l_pos);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_i)
				.i32_const(0)
				.op(OP_I32_GT_U)
				.local_get(l_sep_len)
				.i32_const(0)
				.op(OP_I32_GT_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j).local_get(l_sep_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_out)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.local_get(l_sep)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_store8(8);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_pos)
				.local_get(l_sep_len)
				.op(OP_I32_ADD)
				.local_set(l_pos);
			cb.end();
			cb.local_get(l_strs)
				.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_tee(l_sp);
			cb.if_(T_VOID);
			cb.local_get(l_sp).i32_load(4).local_set(l_slen);
			cb.i32_const(0).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_out)
				.local_get(l_pos)
				.op(OP_I32_ADD)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.local_get(l_sp)
				.local_get(l_j)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_store8(8);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_pos)
				.local_get(l_slen)
				.op(OP_I32_ADD)
				.local_set(l_pos);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_strs).call(self.fn_free);
			cb.local_get(l_out);
			check_fn!(fn_arr_join, t, cb);
		}

		// 55b. __arr_pop(arrVal: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
				cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			});
			cb.local_get(l_ptr).i32_load(4).local_tee(l_len);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN).end();
			cb.local_get(l_len).i32_const(1).op(OP_I32_SUB).local_set(l_len);
			cb.local_get(l_ptr).local_get(l_len).i32_store(4);
			let l_popped = cb.add_local(T_I64);
			cb.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_len)
				.i32_const(8)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.local_tee(l_popped);
			cb.i64_const(VAL_HOLE).op(OP_I64_EQ).if_(T_I64);
			cb.i64_const(VAL_UNDEF);
			cb.else_();
			cb.local_get(l_popped);
			cb.end();
			check_fn!(fn_arr_pop, t, cb);
		}

		// 56. __obj_set_getter(objVal: i64, keyPtr: i32, getter: i64) -> void
		// Stores getter via __obj_set and marks entry+4 = 1 so __obj_get invokes it.
		{
			let t = self.add_type(&[T_I64, T_I32, T_I64], &[]);
			let mut cb = CodeBuilder::new(3);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_ep = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.local_get(0)
				.local_get(1)
				.local_get(2)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.op(OP_RETURN).end();
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.op(OP_RETURN).end();
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_ep);
			cb.i32_load(0)
				.local_get(1)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_ep).i32_const(1).i32_store(4);
			cb.op(OP_RETURN).end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			check_fn!(fn_obj_set_getter, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_promise_core(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		// __promise_alloc() -> i32 (ptr to 40B pending HEAP_TAG_PROMISE; offset 32 = lazy expando HEAP_TAG_OBJ ptr)
		{
			let t = self.add_type(&[], &[T_I32]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			cb.i32_const(40).call(self.fn_alloc).local_tee(l_ptr);
			cb.i32_const(HEAP_TAG_PROMISE).i32_store(0);
			cb.local_get(l_ptr).i32_const(0).i32_store(4);
			cb.local_get(l_ptr).i32_const(0).i32_store(8);
			cb.local_get(l_ptr).i32_const(0).i32_store(12);
			cb.local_get(l_ptr).i64_const(VAL_UNDEF).i64_store(16);
			cb.local_get(l_ptr).i64_const(0).i64_store(24);
			cb.local_get(l_ptr).i64_const(0).i64_store(32);
			cb.local_get(l_ptr);
			check_fn!(fn_promise_alloc, t, cb);
		}

		// __promise_enqueue_job(kind: i32, value: i64, handler: i64, child_promise: i64)
		{
			let t = self.add_type(&[T_I32, T_I64, T_I64, T_I64], &[]);
			let mut cb = CodeBuilder::new(4);
			let l_node = cb.add_local(T_I32);
			let l_tail = cb.add_local(T_I32);
			cb.i32_const(32).call(self.fn_alloc).local_tee(l_node);
			cb.i32_const(0).i32_store(0);
			cb.local_get(l_node).local_get(0).i32_store(4);
			cb.local_get(l_node).local_get(1).i64_store(8);
			cb.local_get(l_node).local_get(2).i64_store(16);
			cb.local_get(l_node).local_get(3).i64_store(24);
			cb.i32_const(HDR_PROMISE_JOB_TAIL)
				.i32_load(0)
				.local_tee(l_tail);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(HDR_PROMISE_JOB_HEAD).local_get(l_node).i32_store(0);
			cb.else_();
			cb.local_get(l_tail).local_get(l_node).i32_store(0);
			cb.end();
			cb.i32_const(HDR_PROMISE_JOB_TAIL).local_get(l_node).i32_store(0);
			check_fn!(fn_promise_enqueue_job, t, cb);
		}

		// __promise_fire_reactions(p_ptr: i32, is_reject: i32, value: i64)
		{
			let t = self.add_type(&[T_I32, T_I32, T_I64], &[]);
			let mut cb = CodeBuilder::new(3);
			let l_cur = cb.add_local(T_I32);
			let l_next = cb.add_local(T_I32);
			let l_kind = cb.add_local(T_I32);
			let l_child_ptr = cb.add_local(T_I32);
			let l_child_val = cb.add_local(T_I64);
			let l_handler = cb.add_local(T_I64);
			cb.local_get(0).i32_load(12).local_set(l_cur);
			cb.local_get(0).i32_const(0).i32_store(12);
			cb.local_get(1).if_(T_VOID);
			cb.i32_const(PROMISE_JOB_REJECT).local_set(l_kind);
			cb.else_();
			cb.i32_const(PROMISE_JOB_FULFILL).local_set(l_kind);
			cb.end();
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_cur).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_cur).i32_load(0).local_set(l_next);
			cb.local_get(l_cur).i32_load(4).local_tee(l_child_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).local_set(l_child_val);
			cb.else_();
			cb.local_get(l_child_ptr)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_set(l_child_val);
			cb.end();
			cb.local_get(1).if_(T_VOID);
			cb.local_get(l_cur).i64_load(16).local_set(l_handler);
			cb.else_();
			cb.local_get(l_cur).i64_load(8).local_set(l_handler);
			cb.end();
			cb.local_get(l_kind)
				.local_get(2)
				.local_get(l_handler)
				.local_get(l_child_val)
				.call(self.stdlib.fn_promise_enqueue_job);
			cb.local_get(l_next).local_set(l_cur);
			cb.br(0);
			cb.end().end();
			check_fn!(fn_promise_fire_reactions, t, cb);
		}

		// __promise_new(executor: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			let l_state = cb.add_local(T_I32);
			let l_res_fn = cb.add_local(T_I64);
			let l_rej_fn = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			cb.call(self.stdlib.fn_promise_alloc).local_tee(l_ptr);
			cb.box_tag_from_payload(TAG_HI_OBJ).local_set(l_val);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_state);
			cb.local_get(l_ptr).i32_store(0);
			cb.local_get(l_state).i32_const(0).i32_store(4);
			cb.local_get(l_state).i64_const(0).i64_store(8);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_RESOLVE_FN) as i32)
				.local_get(l_state)
				.call(self.fn_new_closure)
				.local_set(l_res_fn);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_REJECT_FN) as i32)
				.local_get(l_state)
				.call(self.fn_new_closure)
				.local_set(l_rej_fn);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.local_get(0)
				.i32_const(2)
				.local_get(l_res_fn)
				.local_get(l_rej_fn)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(0);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
			cb.local_get(l_state).i32_load(4).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_state).i32_const(1).i32_store(4);
			cb.local_get(l_val)
				.i32_const(HDR_EXC_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_DROP);
			cb.end().end();
			cb.end();
			cb.local_get(l_val);
			check_fn!(fn_promise_new, t, cb);
		}

		// __promise_resolve(val: i64) -> i64
		// Returns val directly if already a HEAP_TAG_PROMISE; else resolves a new promise
		// through __promise_settle_resolve (so thenables and Proxy-wrapped Promises unwrap).
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end().end();
			cb.call(self.stdlib.fn_promise_alloc).local_tee(l_ptr);
			cb.box_tag_from_payload(TAG_HI_OBJ).local_tee(l_val);
			cb.local_get(0)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			cb.local_get(l_val);
			check_fn!(fn_promise_resolve, t, cb);
		}

		// __promise_reject(reason: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			cb.call(self.stdlib.fn_promise_alloc).local_tee(l_ptr);
			cb.box_tag_from_payload(TAG_HI_OBJ).local_tee(l_val);
			cb.local_get(0)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_DROP);
			cb.local_get(l_val);
			check_fn!(fn_promise_reject, t, cb);
		}

		// __promise_settle_resolve(p_val: i64, val: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_ptr = cb.add_local(T_I32);
			let l_vptr = cb.add_local(T_I32);
			let l_vstate = cb.add_local(T_I32);
			let l_rstate = cb.add_local(T_I32);
			let l_res_fn = cb.add_local(T_I64);
			let l_rej_fn = cb.add_local(T_I64);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr).i32_load(4).if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			// Self-resolution cycle check
			cb.local_get(0).local_get(1).op(OP_I64_EQ).if_(T_VOID);
			cb.local_get(0)
				.i32_const(self.stdlib.str_promise_cycle as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_RETURN);
			cb.end();
			// Unwrap Promise value
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1).op(OP_I32_WRAP_I64).local_tee(l_vptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_vptr).i32_load(4).local_set(l_vstate);
			cb.local_get(l_vstate).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			// Mark inner handled and fulfill outer with inner.value
			cb.local_get(l_vptr)
				.local_get(l_vptr)
				.i32_load(8)
				.i32_const(PROMISE_FLAG_HANDLED)
				.op(OP_I32_OR)
				.i32_store(8);
			cb.local_get(l_ptr).i32_const(1).i32_store(4);
			cb.local_get(l_ptr)
				.local_get(l_vptr)
				.i64_load(16)
				.i64_store(16);
			cb.local_get(l_ptr)
				.i32_const(0)
				.local_get(l_ptr)
				.i64_load(16)
				.call(self.stdlib.fn_promise_fire_reactions);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_vstate).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_vptr)
				.local_get(l_vptr)
				.i32_load(8)
				.i32_const(PROMISE_FLAG_HANDLED)
				.op(OP_I32_OR)
				.i32_store(8);
			cb.local_get(0)
				.local_get(l_vptr)
				.i64_load(16)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_RETURN);
			cb.end();
			// Inner is pending: attach resolve/reject forwarding closures
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_rstate);
			cb.local_get(l_ptr).i32_store(0);
			cb.local_get(l_rstate).i32_const(0).i32_store(4);
			cb.local_get(l_rstate).i64_const(0).i64_store(8);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_RESOLVE_FN) as i32)
				.local_get(l_rstate)
				.call(self.fn_new_closure)
				.local_set(l_res_fn);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_REJECT_FN) as i32)
				.local_get(l_rstate)
				.call(self.fn_new_closure)
				.local_set(l_rej_fn);
			cb.local_get(1)
				.local_get(l_res_fn)
				.local_get(l_rej_fn)
				.call(self.stdlib.fn_promise_then)
				.op(OP_DROP);
			cb.local_get(0).op(OP_RETURN);
			cb.end().end();
			// Unwrap thenables (plain objects, Proxy-wrapped Promises, callable thenables)
			let str_then = self.intern_string("then");
			let l_vtag = cb.add_local(T_I32);
			let l_then_fn = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			cb.local_get(1)
				.extract_tag_hi()
				.local_tee(l_vtag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(l_vtag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.local_get(1)
				.i32_const(str_then as i32)
				.call(self.fn_obj_get)
				.local_set(l_then_fn);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(0);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
			cb.local_get(0)
				.i32_const(HDR_EXC_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_then_fn)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_rstate);
			cb.local_get(l_ptr).i32_store(0);
			cb.local_get(l_rstate).i32_const(0).i32_store(4);
			cb.local_get(l_rstate).i64_const(0).i64_store(8);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_RESOLVE_FN) as i32)
				.local_get(l_rstate)
				.call(self.fn_new_closure)
				.local_set(l_res_fn);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_REJECT_FN) as i32)
				.local_get(l_rstate)
				.call(self.fn_new_closure)
				.local_set(l_rej_fn);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).local_get(1).i64_store(0);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.local_get(l_then_fn)
				.i32_const(2)
				.local_get(l_res_fn)
				.local_get(l_rej_fn)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(0);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
			cb.local_get(l_rstate).i32_load(4).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_rstate).i32_const(1).i32_store(4);
			cb.local_get(0)
				.i32_const(HDR_EXC_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_DROP);
			cb.end().end();
			cb.local_get(0).op(OP_RETURN);
			cb.end().end();
			// Fulfill with non-promise value
			cb.local_get(l_ptr).i32_const(1).i32_store(4);
			cb.local_get(l_ptr).local_get(1).i64_store(16);
			cb.local_get(l_ptr)
				.i32_const(0)
				.local_get(1)
				.call(self.stdlib.fn_promise_fire_reactions);
			cb.local_get(0);
			check_fn!(fn_promise_settle_resolve, t, cb);
		}

		// __promise_settle_reject(p_val: i64, reason: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_ptr = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr).i32_load(4).if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr).i32_const(2).i32_store(4);
			cb.local_get(l_ptr).local_get(1).i64_store(16);
			cb.local_get(l_ptr).i32_load(12).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(8).local_tee(l_flags);
			cb.i32_const(PROMISE_FLAG_HANDLED | PROMISE_FLAG_UNHANDLED_QUEUED)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_flags)
				.i32_const(PROMISE_FLAG_UNHANDLED_QUEUED)
				.op(OP_I32_OR)
				.i32_store(8);
			cb.i32_const(PROMISE_JOB_UNHANDLED)
				.local_get(1)
				.i64_const(VAL_UNDEF)
				.local_get(0)
				.call(self.stdlib.fn_promise_enqueue_job);
			cb.end();
			cb.else_();
			cb.local_get(l_ptr)
				.i32_const(1)
				.local_get(1)
				.call(self.stdlib.fn_promise_fire_reactions);
			cb.end();
			cb.local_get(0);
			check_fn!(fn_promise_settle_reject, t, cb);
		}

		// __promise_then(p_val: i64, on_fulfilled: i64, on_rejected: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_ptr = cb.add_local(T_I32);
			let l_child_ptr = cb.add_local(T_I32);
			let l_child_val = cb.add_local(T_I64);
			let l_of = cb.add_local(T_I64);
			let l_or = cb.add_local(T_I64);
			let l_state = cb.add_local(T_I32);
			let l_rec = cb.add_local(T_I32);
			let l_walk = cb.add_local(T_I32);
			cb.call(self.stdlib.fn_promise_alloc).local_tee(l_child_ptr);
			cb.box_tag_from_payload(TAG_HI_OBJ).local_set(l_child_val);
			// Unwrap Proxy(Promise) chain so `new Proxy(p, {}).then(...)` settles properly.
			let l_recv = cb.add_local(T_I64);
			let l_phops = cb.add_local(T_I32);
			cb.local_get(0).local_set(l_recv);
			cb.i32_const(0).local_set(l_phops);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_phops).i32_const(16).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_recv)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_recv)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_ptr).i64_load(4).local_set(l_recv);
			cb.local_get(l_phops).i32_const(1).op(OP_I32_ADD).local_set(l_phops);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_recv)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_child_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_recv).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_child_val).op(OP_RETURN);
			cb.end();
			// Mark handled
			cb.local_get(l_ptr)
				.local_get(l_ptr)
				.i32_load(8)
				.i32_const(PROMISE_FLAG_HANDLED)
				.op(OP_I32_OR)
				.i32_store(8);
			// Normalize non-callable handlers to VAL_UNDEF
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1).local_set(l_of);
			cb.else_();
			cb.i64_const(VAL_UNDEF).local_set(l_of);
			cb.end();
			cb.local_get(2)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(2).local_set(l_or);
			cb.else_();
			cb.i64_const(VAL_UNDEF).local_set(l_or);
			cb.end();
			cb.local_get(l_ptr).i32_load(4).local_tee(l_state);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			// Pending: append 32B reaction record in FIFO order
			cb.i32_const(32).call(self.fn_alloc).local_tee(l_rec);
			cb.i32_const(0).i32_store(0);
			cb.local_get(l_rec).local_get(l_child_ptr).i32_store(4);
			cb.local_get(l_rec).local_get(l_of).i64_store(8);
			cb.local_get(l_rec).local_get(l_or).i64_store(16);
			cb.local_get(l_rec).i64_const(0).i64_store(24);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_walk);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_ptr).local_get(l_rec).i32_store(12);
			cb.else_();
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_walk).i32_load(0).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_walk).i32_load(0).local_set(l_walk);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_walk).local_get(l_rec).i32_store(0);
			cb.end();
			cb.else_();
			cb.local_get(l_state).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(PROMISE_JOB_FULFILL)
				.local_get(l_ptr)
				.i64_load(16)
				.local_get(l_of)
				.local_get(l_child_val)
				.call(self.stdlib.fn_promise_enqueue_job);
			cb.else_();
			cb.i32_const(PROMISE_JOB_REJECT)
				.local_get(l_ptr)
				.i64_load(16)
				.local_get(l_or)
				.local_get(l_child_val)
				.call(self.stdlib.fn_promise_enqueue_job);
			cb.end().end();
			cb.local_get(l_child_val);
			check_fn!(fn_promise_then, t, cb);
		}

		// __promise_catch(p_val: i64, on_rejected: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			cb.local_get(0)
				.i64_const(VAL_UNDEF)
				.local_get(1)
				.call(self.stdlib.fn_promise_then);
			check_fn!(fn_promise_catch, t, cb);
		}

		// __promise_finally(p_val: i64, on_finally: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_ef = cb.add_local(T_I32);
			let l_er = cb.add_local(T_I32);
			let l_cf = cb.add_local(T_I64);
			let l_cr = cb.add_local(T_I64);
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_promise_then)
				.op(OP_RETURN);
			cb.end();
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_ef);
			cb.i32_const(0).i32_store(0);
			cb.local_get(l_ef).i32_const(0).i32_store(4);
			cb.local_get(l_ef).local_get(1).i64_store(8);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_er);
			cb.i32_const(1).i32_store(0);
			cb.local_get(l_er).i32_const(0).i32_store(4);
			cb.local_get(l_er).local_get(1).i64_store(8);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_FINALLY_CB) as i32)
				.local_get(l_ef)
				.call(self.fn_new_closure)
				.local_set(l_cf);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_FINALLY_CB) as i32)
				.local_get(l_er)
				.call(self.fn_new_closure)
				.local_set(l_cr);
			cb.local_get(0)
				.local_get(l_cf)
				.local_get(l_cr)
				.call(self.stdlib.fn_promise_then);
			check_fn!(fn_promise_finally, t, cb);
		}
	}

	#[inline(never)]
	fn emit_stdlib_promise_agg(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.stdlib.$field, stringify!($field));
			}};
		}

		let str_agg_error = self.stdlib.str_agg_error;
		let str_agg_msg = self.stdlib.str_agg_msg;
		let str_name = self.stdlib.str_name;
		let str_message = self.stdlib.str_message;
		let str_errors = self.stdlib.str_errors;
		let str_resolve = self.stdlib.str_resolve;
		let str_reject = self.stdlib.str_reject;
		let str_all = self.stdlib.str_all;
		let str_all_settled = self.stdlib.str_all_settled;
		let str_race = self.stdlib.str_race;
		let str_any = self.stdlib.str_any;

		// __promise_all(arr: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_src = cb.add_local(T_I64);
			let l_src_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_target_ptr = cb.add_local(T_I32);
			let l_target_val = cb.add_local(T_I64);
			let l_res_arr = cb.add_local(T_I64);
			let l_res_ptr = cb.add_local(T_I32);
			let l_agg = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_env = cb.add_local(T_I32);
			let l_el = cb.add_local(T_I64);
			let l_on_f = cb.add_local(T_I64);
			let l_on_r = cb.add_local(T_I64);
			cb.call(self.stdlib.fn_promise_alloc).local_tee(l_target_ptr);
			cb.box_tag_from_payload(TAG_HI_OBJ).local_set(l_target_val);
			cb.local_get(0)
				.call(self.async_gen.fn_to_iter_array_ext)
				.local_tee(l_src);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_target_val)
				.i32_const(0)
				.call(self.fn_new_arr)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_src).op(OP_I32_WRAP_I64).local_tee(l_src_ptr);
			cb.i32_load(4).local_tee(l_len);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_target_val)
				.i32_const(0)
				.call(self.fn_new_arr)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_src_ptr).i32_load(12).local_set(l_items);
			cb.local_get(l_len)
				.call(self.fn_new_arr)
				.local_tee(l_res_arr);
			cb.op(OP_I32_WRAP_I64).local_set(l_res_ptr);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_res_arr)
				.i64_const(VAL_UNDEF)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_agg);
			cb.local_get(l_len).i32_store(0);
			cb.local_get(l_agg).i32_const(0).i32_store(4);
			cb.local_get(l_agg).local_get(l_target_ptr).i32_store(8);
			cb.local_get(l_agg).local_get(l_res_ptr).i32_store(12);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_RACE_REJECT) as i32)
				.local_get(l_target_ptr)
				.call(self.fn_new_closure)
				.local_set(l_on_r);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.stdlib.fn_promise_resolve)
				.local_set(l_el);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_env);
			cb.local_get(l_agg).i32_store(0);
			cb.local_get(l_env).local_get(l_i).i32_store(4);
			cb.local_get(l_env).i64_const(0).i64_store(8);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_ALL_FULFILL) as i32)
				.local_get(l_env)
				.call(self.fn_new_closure)
				.local_set(l_on_f);
			cb.local_get(l_el)
				.local_get(l_on_f)
				.local_get(l_on_r)
				.call(self.stdlib.fn_promise_then)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_target_val);
			check_fn!(fn_promise_all, t, cb);
		}

		// __promise_all_settled(arr: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_src = cb.add_local(T_I64);
			let l_src_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_target_ptr = cb.add_local(T_I32);
			let l_target_val = cb.add_local(T_I64);
			let l_res_arr = cb.add_local(T_I64);
			let l_res_ptr = cb.add_local(T_I32);
			let l_agg = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_env = cb.add_local(T_I32);
			let l_el = cb.add_local(T_I64);
			let l_on_f = cb.add_local(T_I64);
			let l_on_r = cb.add_local(T_I64);
			cb.call(self.stdlib.fn_promise_alloc).local_tee(l_target_ptr);
			cb.box_tag_from_payload(TAG_HI_OBJ).local_set(l_target_val);
			cb.local_get(0)
				.call(self.async_gen.fn_to_iter_array_ext)
				.local_tee(l_src);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_target_val)
				.i32_const(0)
				.call(self.fn_new_arr)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_src).op(OP_I32_WRAP_I64).local_tee(l_src_ptr);
			cb.i32_load(4).local_tee(l_len);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_target_val)
				.i32_const(0)
				.call(self.fn_new_arr)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_src_ptr).i32_load(12).local_set(l_items);
			cb.local_get(l_len)
				.call(self.fn_new_arr)
				.local_tee(l_res_arr);
			cb.op(OP_I32_WRAP_I64).local_set(l_res_ptr);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_res_arr)
				.i64_const(VAL_UNDEF)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_agg);
			cb.local_get(l_len).i32_store(0);
			cb.local_get(l_agg).i32_const(0).i32_store(4);
			cb.local_get(l_agg).local_get(l_target_ptr).i32_store(8);
			cb.local_get(l_agg).local_get(l_res_ptr).i32_store(12);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.stdlib.fn_promise_resolve)
				.local_set(l_el);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_env);
			cb.local_get(l_agg).i32_store(0);
			cb.local_get(l_env).local_get(l_i).i32_store(4);
			cb.local_get(l_env).i64_const(0).i64_store(8);
			cb.i32_const(
				(self.stdlib_table_base + STDLIB_WRAP_PROMISE_ALL_SETTLED_FULFILL) as i32,
			)
			.local_get(l_env)
			.call(self.fn_new_closure)
			.local_set(l_on_f);
			cb.i32_const(
				(self.stdlib_table_base + STDLIB_WRAP_PROMISE_ALL_SETTLED_REJECT) as i32,
			)
			.local_get(l_env)
			.call(self.fn_new_closure)
			.local_set(l_on_r);
			cb.local_get(l_el)
				.local_get(l_on_f)
				.local_get(l_on_r)
				.call(self.stdlib.fn_promise_then)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_target_val);
			check_fn!(fn_promise_all_settled, t, cb);
		}

		// __promise_race(arr: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_src = cb.add_local(T_I64);
			let l_src_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_target_ptr = cb.add_local(T_I32);
			let l_target_val = cb.add_local(T_I64);
			let l_on_f = cb.add_local(T_I64);
			let l_on_r = cb.add_local(T_I64);
			let l_i = cb.add_local(T_I32);
			cb.call(self.stdlib.fn_promise_alloc).local_tee(l_target_ptr);
			cb.box_tag_from_payload(TAG_HI_OBJ).local_set(l_target_val);
			cb.local_get(0)
				.call(self.async_gen.fn_to_iter_array_ext)
				.local_tee(l_src);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_target_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_src).op(OP_I32_WRAP_I64).local_tee(l_src_ptr);
			cb.i32_load(4).local_tee(l_len);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_target_val).op(OP_RETURN);
			cb.end();
			cb.local_get(l_src_ptr).i32_load(12).local_set(l_items);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_RACE_FULFILL) as i32)
				.local_get(l_target_ptr)
				.call(self.fn_new_closure)
				.local_set(l_on_f);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_RACE_REJECT) as i32)
				.local_get(l_target_ptr)
				.call(self.fn_new_closure)
				.local_set(l_on_r);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.stdlib.fn_promise_resolve)
				.local_get(l_on_f)
				.local_get(l_on_r)
				.call(self.stdlib.fn_promise_then)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_target_val);
			check_fn!(fn_promise_race, t, cb);
		}

		// __promise_any(arr: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_src = cb.add_local(T_I64);
			let l_src_ptr = cb.add_local(T_I32);
			let l_len = cb.add_local(T_I32);
			let l_items = cb.add_local(T_I32);
			let l_target_ptr = cb.add_local(T_I32);
			let l_target_val = cb.add_local(T_I64);
			let l_errs = cb.add_local(T_I64);
			let l_errs_ptr = cb.add_local(T_I32);
			let l_agg = cb.add_local(T_I32);
			let l_err_obj = cb.add_local(T_I64);
			let l_on_f = cb.add_local(T_I64);
			let l_on_r = cb.add_local(T_I64);
			let l_env = cb.add_local(T_I32);
			let l_el = cb.add_local(T_I64);
			let l_i = cb.add_local(T_I32);
			cb.call(self.stdlib.fn_promise_alloc).local_tee(l_target_ptr);
			cb.box_tag_from_payload(TAG_HI_OBJ).local_set(l_target_val);
			cb.local_get(0)
				.call(self.async_gen.fn_to_iter_array_ext)
				.local_tee(l_src);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_src).op(OP_I32_WRAP_I64).local_tee(l_src_ptr);
			cb.i32_load(4).local_set(l_len);
			cb.else_();
			cb.i32_const(0).local_set(l_len);
			cb.end();
			cb.local_get(l_len).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_obj).local_tee(l_err_obj);
			cb.i32_const(str_name as i32)
				.i32_const(str_agg_error as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_err_obj)
				.i32_const(str_message as i32)
				.i32_const(str_agg_msg as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_err_obj)
				.i32_const(str_errors as i32)
				.i32_const(0)
				.call(self.fn_new_arr)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_target_val)
				.local_get(l_err_obj)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_src_ptr).i32_load(12).local_set(l_items);
			cb.local_get(l_len)
				.call(self.fn_new_arr)
				.local_tee(l_errs);
			cb.op(OP_I32_WRAP_I64).local_set(l_errs_ptr);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_errs)
				.i64_const(VAL_UNDEF)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_agg);
			cb.local_get(l_len).i32_store(0);
			cb.local_get(l_agg).i32_const(0).i32_store(4);
			cb.local_get(l_agg).local_get(l_target_ptr).i32_store(8);
			cb.local_get(l_agg).local_get(l_errs_ptr).i32_store(12);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_RACE_FULFILL) as i32)
				.local_get(l_target_ptr)
				.call(self.fn_new_closure)
				.local_set(l_on_f);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_items)
				.local_get(l_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.stdlib.fn_promise_resolve)
				.local_set(l_el);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_env);
			cb.local_get(l_agg).i32_store(0);
			cb.local_get(l_env).local_get(l_i).i32_store(4);
			cb.local_get(l_env).i64_const(0).i64_store(8);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_ANY_REJECT) as i32)
				.local_get(l_env)
				.call(self.fn_new_closure)
				.local_set(l_on_r);
			cb.local_get(l_el)
				.local_get(l_on_f)
				.local_get(l_on_r)
				.call(self.stdlib.fn_promise_then)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_target_val);
			check_fn!(fn_promise_any, t, cb);
		}

		// __promise_drain() -> i32 (number of microtask jobs executed)
		{
			let t = self.add_type(&[], &[T_I32]);
			let mut cb = CodeBuilder::new(0);
			let l_count = cb.add_local(T_I32);
			let l_job = cb.add_local(T_I32);
			let l_next = cb.add_local(T_I32);
			let l_kind = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			let l_handler = cb.add_local(T_I64);
			let l_child = cb.add_local(T_I64);
			let l_pptr = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_node = cb.add_local(T_I32);
			let l_walk = cb.add_local(T_I32);
			let l_saved_this = cb.add_local(T_I64);
			let l_res = cb.add_local(T_I64);
			cb.i32_const(0).local_set(l_count);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_count)
				.i32_const(PROMISE_MAX_JOBS)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.i32_const(HDR_PROMISE_JOB_HEAD)
				.i32_load(0)
				.local_tee(l_job);
			cb.op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_job).i32_load(0).local_set(l_next);
			cb.i32_const(HDR_PROMISE_JOB_HEAD).local_get(l_next).i32_store(0);
			cb.local_get(l_next).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(HDR_PROMISE_JOB_TAIL).i32_const(0).i32_store(0);
			cb.end();
			cb.local_get(l_count).i32_const(1).op(OP_I32_ADD).local_set(l_count);
			cb.local_get(l_job).i32_load(4).local_set(l_kind);
			cb.local_get(l_job).i64_load(8).local_set(l_val);
			cb.local_get(l_job).i64_load(16).local_set(l_handler);
			cb.local_get(l_job).i64_load(24).local_set(l_child);
			cb.local_get(l_kind)
				.i32_const(PROMISE_JOB_UNHANDLED)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Record unhandled rejection if still unhandled and not yet added
			cb.local_get(l_child)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_child).op(OP_I32_WRAP_I64).local_tee(l_pptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_pptr).i32_load(8).local_tee(l_flags);
			cb.i32_const(PROMISE_FLAG_HANDLED | PROMISE_FLAG_UNHANDLED_ADDED)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_pptr)
				.local_get(l_flags)
				.i32_const(PROMISE_FLAG_UNHANDLED_ADDED)
				.op(OP_I32_OR)
				.i32_store(8);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_node);
			cb.i32_const(0).i32_store(0);
			cb.local_get(l_node).local_get(l_pptr).i32_store(4);
			cb.local_get(l_node).i64_const(0).i64_store(8);
			cb.i32_const(HDR_PROMISE_UNHANDLED_HEAD)
				.i32_load(0)
				.local_tee(l_walk);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(HDR_PROMISE_UNHANDLED_HEAD)
				.local_get(l_node)
				.i32_store(0);
			cb.else_();
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_walk).i32_load(0).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_walk).i32_load(0).local_set(l_walk);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_walk).local_get(l_node).i32_store(0);
			cb.end();
			cb.end().end().end();
			cb.else_();
			// Reaction job (PROMISE_JOB_FULFILL or PROMISE_JOB_REJECT)
			cb.local_get(l_handler)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.local_get(l_handler)
				.i32_const(1)
				.local_get(l_val)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_res);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(0);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
			cb.local_get(l_child)
				.i32_const(HDR_EXC_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_DROP);
			cb.else_();
			cb.local_get(l_child)
				.local_get(l_res)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			cb.end();
			cb.else_();
			cb.local_get(l_kind)
				.i32_const(PROMISE_JOB_REJECT)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_child)
				.local_get(l_val)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_DROP);
			cb.else_();
			cb.local_get(l_child)
				.local_get(l_val)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			cb.end().end();
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.local_get(l_count);
			check_fn!(fn_promise_drain, t, cb);
		}

		// __promise_mark_handled(p_val: i64)
		{
			let t = self.add_type(&[T_I64], &[]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.op(OP_RETURN).end();
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.op(OP_RETURN).end();
			cb.local_get(l_ptr)
				.local_get(l_ptr)
				.i32_load(8)
				.i32_const(PROMISE_FLAG_HANDLED)
				.op(OP_I32_OR)
				.i32_store(8);
			check_fn!(fn_promise_mark_handled, t, cb);
		}

		// __promise_take_unhandled() -> i64
		{
			let t = self.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_node = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			cb.block(T_VOID).loop_(T_VOID);
			cb.i32_const(HDR_PROMISE_UNHANDLED_HEAD)
				.i32_load(0)
				.local_tee(l_node);
			cb.op(OP_I32_EQZ).br_if(1);
			cb.i32_const(HDR_PROMISE_UNHANDLED_HEAD)
				.local_get(l_node)
				.i32_load(0)
				.i32_store(0);
			cb.local_get(l_node).i32_load(4).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.br(1).end();
			cb.local_get(l_ptr).i32_load(8).local_tee(l_flags);
			cb.i32_const(PROMISE_FLAG_HANDLED | PROMISE_FLAG_UNHANDLED_CONSUMED)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(l_flags)
				.i32_const(PROMISE_FLAG_UNHANDLED_CONSUMED)
				.op(OP_I32_OR)
				.i32_store(8);
			cb.local_get(l_ptr).i64_load(16).op(OP_RETURN);
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.i64_const(VAL_UNDEF);
			check_fn!(fn_promise_take_unhandled, t, cb);
		}

		// __promise_ctor_get() -> i64
		{
			let str_name_k = self.intern_string("name");
			let str_promise_name = self.intern_string("Promise");
			let t = self.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			cb.i32_const(HDR_CTOR_PROMISE).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_CTOR) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.local_tee(l_val);
			cb.op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(l_val)
				.i32_const(str_name_k as i32)
				.i32_const(str_promise_name as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			for (key_ptr, m_off) in [
				(str_resolve, STDLIB_WRAP_PROMISE_RESOLVE_STATIC),
				(str_reject, STDLIB_WRAP_PROMISE_REJECT_STATIC),
				(str_all, STDLIB_WRAP_PROMISE_ALL),
				(str_all_settled, STDLIB_WRAP_PROMISE_ALL_SETTLED),
				(str_race, STDLIB_WRAP_PROMISE_RACE),
				(str_any, STDLIB_WRAP_PROMISE_ANY),
			] {
				cb.local_get(l_val)
					.i32_const(key_ptr as i32)
					.i32_const((self.stdlib_table_base + m_off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.i32_const(HDR_CTOR_PROMISE).local_get(l_ptr).i32_store(0);
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
			check_fn!(fn_promise_ctor_get, t, cb);
		}
	}

	/// Emit the closure-signature wrapper functions appended to the funcref
	/// table right after compiled JS functions.
	pub(crate) fn emit_stdlib_table_wrappers(&mut self) -> Vec<u32> {
		let sig = self.fn_closure_sig_type_idx;
		let mut out = Vec::with_capacity(STDLIB_WRAP_COUNT as usize);

		// 0: Object.keys(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_obj_keys);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 1: Object.entries(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_obj_entries);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 2: Object.assign(target, ...sources)
		{
			let mut cb = CodeBuilder::new(8);
			for i in 1..6u32 {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get(2)
					.local_get(2 + i)
					.call(self.stdlib.fn_obj_assign_one);
				cb.end();
			}
			cb.local_get(2);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 3: Array.isArray(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.call(self.stdlib.fn_is_array)
				.box_tag_from_payload(TAG_HI_BOOL);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 4: Number.isInteger(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.call(self.stdlib.fn_num_is_integer)
				.box_tag_from_payload(TAG_HI_BOOL);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 5: JSON.stringify(a0, a1, a2)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.local_get(3)
				.local_get(4)
				.call(self.stdlib.fn_json_stringify_full);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 6: Map constructor(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_map_new);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 7: No-op constructor placeholder (Object, Array, Number)
		{
			let mut cb = CodeBuilder::new(8);
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 8: MapIterator.prototype.next()
		{
			let mut cb = CodeBuilder::new(8);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_iter_next);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 9: Promise constructor(executor)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_promise_new);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 10: Promise.resolve(val)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_promise_resolve);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 11: Promise.reject(reason)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_promise_reject);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 12: Promise.all(arr)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_promise_all);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 13: Promise.allSettled(arr)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_promise_all_settled);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 14: Promise.race(arr)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_promise_race);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 15: Promise.any(arr)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_promise_any);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 16: executor resolve(val); env = resolve_state { promise_ptr, resolved }
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(0).i32_load(4).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN).end();
			cb.local_get(0).i32_const(1).i32_store(4);
			cb.local_get(0)
				.i32_load(0)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(2)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 17: executor reject(reason); env = resolve_state { promise_ptr, resolved }
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(0).i32_load(4).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN).end();
			cb.local_get(0).i32_const(1).i32_store(4);
			cb.local_get(0)
				.i32_load(0)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(2)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_DROP);
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 18: Promise.all item onFulfilled(val); env = { agg_ptr, index }
		{
			let mut cb = CodeBuilder::new(8);
			let l_agg = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I32);
			let l_rem = cb.add_local(T_I32);
			cb.local_get(0).i32_load(0).local_tee(l_agg);
			cb.i32_load(4).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN).end();
			cb.local_get(0).i32_load(4).local_set(l_idx);
			cb.local_get(l_agg).i32_load(12).local_tee(l_arr);
			cb.i32_load(12)
				.local_get(l_idx)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(2)
				.i64_store(0);
			cb.local_get(l_agg)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_rem);
			cb.local_get(l_agg).local_get(l_rem).i32_store(0);
			cb.local_get(l_rem).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_agg).i32_const(1).i32_store(4);
			cb.local_get(l_agg)
				.i32_load(8)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(l_arr)
				.box_tag_from_payload(TAG_HI_ARR)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			cb.end();
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 19: Promise.allSettled item onFulfilled(val); env = { agg_ptr, index }
		{
			let mut cb = CodeBuilder::new(8);
			let l_agg = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I32);
			let l_rem = cb.add_local(T_I32);
			let l_obj = cb.add_local(T_I64);
			cb.local_get(0).i32_load(0).local_set(l_agg);
			cb.local_get(0).i32_load(4).local_set(l_idx);
			cb.i32_const(2).call(self.fn_new_obj).local_tee(l_obj);
			cb.i32_const(self.stdlib.str_status as i32)
				.i32_const(self.stdlib.str_fulfilled as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.stdlib.str_value as i32)
				.local_get(2)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_agg).i32_load(12).local_tee(l_arr);
			cb.i32_load(12)
				.local_get(l_idx)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_obj)
				.i64_store(0);
			cb.local_get(l_agg)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_rem);
			cb.local_get(l_agg).local_get(l_rem).i32_store(0);
			cb.local_get(l_rem).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_agg).i32_const(1).i32_store(4);
			cb.local_get(l_agg)
				.i32_load(8)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(l_arr)
				.box_tag_from_payload(TAG_HI_ARR)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			cb.end();
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 20: Promise.allSettled item onRejected(reason); env = { agg_ptr, index }
		{
			let mut cb = CodeBuilder::new(8);
			let l_agg = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_arr = cb.add_local(T_I32);
			let l_rem = cb.add_local(T_I32);
			let l_obj = cb.add_local(T_I64);
			cb.local_get(0).i32_load(0).local_set(l_agg);
			cb.local_get(0).i32_load(4).local_set(l_idx);
			cb.i32_const(2).call(self.fn_new_obj).local_tee(l_obj);
			cb.i32_const(self.stdlib.str_status as i32)
				.i32_const(self.stdlib.str_rejected as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.stdlib.str_reason as i32)
				.local_get(2)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_agg).i32_load(12).local_tee(l_arr);
			cb.i32_load(12)
				.local_get(l_idx)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(l_obj)
				.i64_store(0);
			cb.local_get(l_agg)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_rem);
			cb.local_get(l_agg).local_get(l_rem).i32_store(0);
			cb.local_get(l_rem).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_agg).i32_const(1).i32_store(4);
			cb.local_get(l_agg)
				.i32_load(8)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(l_arr)
				.box_tag_from_payload(TAG_HI_ARR)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			cb.end();
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 21: Promise.any item onRejected(reason); env = { agg_ptr, index }
		{
			let mut cb = CodeBuilder::new(8);
			let l_agg = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_errs = cb.add_local(T_I32);
			let l_rem = cb.add_local(T_I32);
			let l_err_obj = cb.add_local(T_I64);
			cb.local_get(0).i32_load(0).local_tee(l_agg);
			cb.i32_load(4).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN).end();
			cb.local_get(0).i32_load(4).local_set(l_idx);
			cb.local_get(l_agg).i32_load(12).local_tee(l_errs);
			cb.i32_load(12)
				.local_get(l_idx)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_get(2)
				.i64_store(0);
			cb.local_get(l_agg)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_rem);
			cb.local_get(l_agg).local_get(l_rem).i32_store(0);
			cb.local_get(l_rem).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_agg).i32_const(1).i32_store(4);
			cb.i32_const(4).call(self.fn_new_obj).local_tee(l_err_obj);
			cb.i32_const(self.stdlib.str_name as i32)
				.i32_const(self.stdlib.str_agg_error as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_err_obj)
				.i32_const(self.stdlib.str_message as i32)
				.i32_const(self.stdlib.str_agg_msg as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_err_obj)
				.i32_const(self.stdlib.str_errors as i32)
				.local_get(l_errs)
				.box_tag_from_payload(TAG_HI_ARR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_agg)
				.i32_load(8)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(l_err_obj)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_DROP);
			cb.end();
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 22: Promise.race / Promise.any onFulfilled(val); env = target_p_ptr
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(0)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(2)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 23: Promise.race / Promise.all onRejected(reason); env = target_p_ptr
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(0)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(2)
				.call(self.stdlib.fn_promise_settle_reject)
				.op(OP_DROP);
			cb.i64_const(VAL_UNDEF);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 24: Promise.finally callback(orig_val); env = { is_reject:i32, reserved:i32, on_finally:i64 }
		{
			let mut cb = CodeBuilder::new(8);
			let l_res = cb.add_local(T_I64);
			let l_renv = cb.add_local(T_I32);
			let l_rfn = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(0);
			cb.local_get(0)
				.i64_load(8)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_res);
			cb.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(0);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
			cb.i32_const(HDR_EXC_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_promise_reject)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_res)
				.call(self.stdlib.fn_promise_resolve)
				.local_set(l_res);
			cb.i32_const(16).call(self.fn_alloc).local_tee(l_renv);
			cb.local_get(0).i32_load(0).i32_store(0);
			cb.local_get(l_renv).i32_const(0).i32_store(4);
			cb.local_get(l_renv).local_get(2).i64_store(8);
			cb.i32_const((self.stdlib_table_base + STDLIB_WRAP_PROMISE_FINALLY_RESTORE) as i32)
				.local_get(l_renv)
				.call(self.fn_new_closure)
				.local_set(l_rfn);
			cb.local_get(l_res)
				.local_get(l_rfn)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_promise_then);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 25: Promise.finally restore(_); env = { is_reject:i32, reserved:i32, orig_val:i64 }
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(0).i32_load(0).if_(T_VOID);
			cb.local_get(0)
				.i64_load(8)
				.call(self.stdlib.fn_promise_reject)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(0).i64_load(8);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 26: Set constructor(iterable)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_set_new);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 27: JSON.parse(text, reviver)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_json_parse);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 28: Error/TypeError/.../AggregateError constructor(a0, a1); env = error kind i32
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_new_error);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 29: RegExp constructor(pattern, flags)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_re_construct);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 30: Number.isFinite(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.call(self.stdlib.fn_num_is_finite)
				.box_tag_from_payload(TAG_HI_BOOL);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 31: Number.isNaN(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.call(self.stdlib.fn_num_is_nan)
				.box_tag_from_payload(TAG_HI_BOOL);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 32: Number.isSafeInteger(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.call(self.stdlib.fn_num_is_safe_integer)
				.box_tag_from_payload(TAG_HI_BOOL);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 33: parseFloat(a0)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.call(self.stdlib.fn_parse_float)
				.op(OP_I64_REINTERPRET_F64);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 34: parseInt(a0, radix)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_parse_int)
				.op(OP_I64_REINTERPRET_F64);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 35: Number(a0?)
		{
			let str_prim = self.intern_string("\x01prim");
			let mut cb = CodeBuilder::new(8);
			let l_nval = cb.add_local(T_I64);
			cb.local_get(1).op(OP_I32_EQZ).if_(T_I64);
			cb.f64_const(0.0).op(OP_I64_REINTERPRET_F64);
			cb.else_();
			cb.local_get(2)
				.call(self.fn_to_f64)
				.op(OP_I64_REINTERPRET_F64);
			cb.end();
			cb.local_set(l_nval);
			cb.i32_const(crate::compiler::HDR_NEW_TARGET)
				.i64_load(0)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			let l_inst = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_tee(l_inst);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_inst)
				.i32_const(str_prim as i32)
				.local_get(l_nval)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_inst).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(l_nval);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 36: Date constructor(a0..a5)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(1)
				.local_get(2)
				.local_get(3)
				.local_get(4)
				.local_get(5)
				.local_get(6)
				.local_get(7)
				.call(self.stdlib.fn_date_new);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 37: Date.now()
		{
			let mut cb = CodeBuilder::new(8);
			cb.call(self.stdlib.fn_date_now)
				.op(OP_I64_REINTERPRET_F64);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 38: Date.parse(s)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.call(self.stdlib.fn_date_parse_iso)
				.op(OP_I64_REINTERPRET_F64);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 39: Date.UTC(y, m, d, h, mi, s)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(1)
				.local_get(2)
				.local_get(3)
				.local_get(4)
				.local_get(5)
				.local_get(6)
				.local_get(7)
				.call(self.stdlib.fn_date_utc)
				.op(OP_I64_REINTERPRET_F64);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 40: Symbol(description?)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_sym_new);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 41: Symbol.for(key)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_sym_for);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 42: Symbol.keyFor(sym)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2).call(self.stdlib.fn_sym_key_for);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 43: encodeURI(s)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.i32_const(0)
				.call(self.stdlib.fn_uri_encode)
				.box_tag_from_payload(TAG_HI_STR);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 44: encodeURIComponent(s)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.i32_const(1)
				.call(self.stdlib.fn_uri_encode)
				.box_tag_from_payload(TAG_HI_STR);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 45: decodeURI(s)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.i32_const(0)
				.call(self.stdlib.fn_uri_decode)
				.box_tag_from_payload(TAG_HI_STR);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 46: decodeURIComponent(s)
		{
			let mut cb = CodeBuilder::new(8);
			cb.local_get(2)
				.i32_const(1)
				.call(self.stdlib.fn_uri_decode)
				.box_tag_from_payload(TAG_HI_STR);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 47: Object(a0) / new Object(a0)
		{
			let mut cb = CodeBuilder::new(8);
			let l_tag = cb.add_local(T_I32);
			cb.local_get(1).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_obj).op(OP_RETURN);
			cb.end();
			cb.local_get(2).extract_tag_hi().local_set(l_tag);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_obj).op(OP_RETURN);
			cb.end();
			let str_prim = self.intern_string("\x01prim");
			let l_box = cb.add_local(T_I64);
			cb.local_get(l_tag).i32_const(TAG_HI_UNDEF).op(OP_I32_LT_U)
			.local_get(l_tag).i32_const(TAG_HI_BOOL).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_tag).i32_const(TAG_HI_STR).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_tag).i32_const(TAG_HI_BIGINT).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_I32)
			.local_get(2).op(OP_I32_WRAP_I64).i32_load(0).i32_const(HEAP_TAG_SYMBOL).op(OP_I32_EQ)
			.else_().i32_const(0).end()
			.op(OP_I32_OR)
			.if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_obj).local_set(l_box);
			cb.local_get(l_box).i32_const(str_prim as i32).local_get(2).call(self.fn_obj_set).op(OP_DROP);
			cb.local_get(l_box).op(OP_RETURN);
			cb.end();
			cb.local_get(2);
			out.push(self.add_func(sig, cb.encode_body()));
		}
		// 48: Array(...args) / new Array(...args)
		{
			let mut cb = CodeBuilder::new(8);
			let l_arr = cb.add_local(T_I64);
			let l_tag = cb.add_local(T_I32);
			let l_n = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			// argc == 0 -> []
			cb.local_get(1).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_arr).op(OP_RETURN);
			cb.end();
			// argc == 1: if f64 number -> array of length n filled with undefined; else [a0]
			cb.local_get(1).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(2).extract_tag_hi().local_set(l_tag);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_LT_U)
				.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(2)
				.op(OP_F64_REINTERPRET_I64)
				.op(0xaa /* OP_I32_TRUNC_F64_S */)
				.local_set(l_n);
			cb.local_get(l_n).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_n);
			cb.end();
			cb.local_get(l_n).i32_const(1_000_000).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(1_000_000).local_set(l_n);
			cb.end();
			cb.local_get(l_n)
				.i32_const(4)
				.op(OP_I32_ADD)
				.call(self.fn_new_arr)
				.local_set(l_arr);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_n).op(OP_I32_GE_S).br_if(1);
			cb.local_get(l_arr)
				.i64_const(VAL_HOLE)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_arr).op(OP_RETURN);
			cb.else_();
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_arr);
			cb.local_get(l_arr)
				.local_get(2)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_arr).op(OP_RETURN);
			cb.end();
			cb.end();
			// argc >= 2 -> push up to 6 inline args
			cb.local_get(1)
				.i32_const(4)
				.op(OP_I32_ADD)
				.call(self.fn_new_arr)
				.local_set(l_arr);
			for i in 0..6u32 {
				cb.local_get(1)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				cb.local_get(l_arr)
					.local_get(2 + i)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			cb.local_get(l_arr);
			out.push(self.add_func(sig, cb.encode_body()));
		}

		// 49. Promise.prototype.then(onFulfilled, onRejected)
		{
			let mut cb = CodeBuilder::new(8);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_promise_then);
			out.push(self.add_func(sig, cb.encode_body()));
		}

		// 50. Promise.prototype.catch(onRejected)
		{
			let mut cb = CodeBuilder::new(8);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_promise_catch);
			out.push(self.add_func(sig, cb.encode_body()));
		}

		// 51. Promise.prototype.finally(onFinally)
		{
			let mut cb = CodeBuilder::new(8);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_promise_finally);
			out.push(self.add_func(sig, cb.encode_body()));
		}

		// 52. Iterator.prototype[Symbol.iterator]() -> this
		{
			let mut cb = CodeBuilder::new(8);
			cb.i32_const(HDR_THIS_VAL).i64_load(0);
			out.push(self.add_func(sig, cb.encode_body()));
		}

		debug_assert_eq!(out.len(), STDLIB_WRAP_COUNT as usize);
		out
	}
}

fn emit_is_digit(cb: &mut CodeBuilder, l_ch: u32) {
	cb.local_get(l_ch)
		.i32_const(48)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(57)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND);
}

fn emit_is_word(cb: &mut CodeBuilder, l_ch: u32) {
	cb.local_get(l_ch)
		.i32_const(48)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(57)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.local_get(l_ch)
		.i32_const(65)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(90)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(97)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(122)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(95)
		.op(OP_I32_EQ)
		.op(OP_I32_OR);
}

fn emit_is_space(cb: &mut CodeBuilder, l_ch: u32) {
	cb.local_get(l_ch)
		.i32_const(32)
		.op(OP_I32_EQ)
		.local_get(l_ch)
		.i32_const(9)
		.op(OP_I32_EQ)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(10)
		.op(OP_I32_EQ)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(11)
		.op(OP_I32_EQ)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(12)
		.op(OP_I32_EQ)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(13)
		.op(OP_I32_EQ)
		.op(OP_I32_OR);
}

fn emit_bytes_eq(cb: &mut CodeBuilder, l_base: u32, l_start: u32, l_len: u32, lit: &[u8]) {
	cb.local_get(l_len)
		.i32_const(lit.len() as i32)
		.op(OP_I32_EQ)
		.if_(T_I32);
	if lit.is_empty() {
		cb.i32_const(1);
	} else {
		for (i, &b) in lit.iter().enumerate() {
			cb.local_get(l_base)
				.local_get(l_start)
				.op(OP_I32_ADD)
				.i32_load8_u(i as u32)
				.i32_const(b as i32)
				.op(OP_I32_EQ);
			if i > 0 {
				cb.op(OP_I32_AND);
			}
		}
	}
	cb.else_().i32_const(0).end();
}

fn emit_bytes_eq_any(cb: &mut CodeBuilder, l_base: u32, l_start: u32, l_len: u32, lits: &[&[u8]]) {
	for (i, lit) in lits.iter().enumerate() {
		emit_bytes_eq(cb, l_base, l_start, l_len, lit);
		if i > 0 {
			cb.op(OP_I32_OR);
		}
	}
}

fn emit_strip_prefix(cb: &mut CodeBuilder, l_base: u32, l_start: u32, l_len: u32, prefix: &[u8]) {
	cb.local_get(l_len)
		.i32_const(prefix.len() as i32)
		.op(OP_I32_GE_U)
		.if_(T_VOID);
	for (i, &b) in prefix.iter().enumerate() {
		cb.local_get(l_base)
			.local_get(l_start)
			.op(OP_I32_ADD)
			.i32_load8_u(i as u32)
			.i32_const(b as i32)
			.op(OP_I32_EQ);
		if i > 0 {
			cb.op(OP_I32_AND);
		}
	}
	cb.if_(T_VOID);
	cb.local_get(l_start)
		.i32_const(prefix.len() as i32)
		.op(OP_I32_ADD)
		.local_set(l_start);
	cb.local_get(l_len)
		.i32_const(prefix.len() as i32)
		.op(OP_I32_SUB)
		.local_set(l_len);
	cb.end();
	cb.end();
}

fn emit_unicode_prop_match(
	cb: &mut CodeBuilder,
	l_base: u32,
	l_pstart: u32,
	l_plen: u32,
	l_ch: u32,
	l_pmatch: u32,
) {
	// Strip optional General_Category=/gc=/Script=/sc=/Script_Extensions=/scx= prefix.
	emit_strip_prefix(cb, l_base, l_pstart, l_plen, b"General_Category=");
	emit_strip_prefix(cb, l_base, l_pstart, l_plen, b"gc=");
	emit_strip_prefix(cb, l_base, l_pstart, l_plen, b"Script_Extensions=");
	emit_strip_prefix(cb, l_base, l_pstart, l_plen, b"scx=");
	emit_strip_prefix(cb, l_base, l_pstart, l_plen, b"Script=");
	emit_strip_prefix(cb, l_base, l_pstart, l_plen, b"sc=");

	// ID_Start / IDS / L / Letter / Latin / Alphabetic / Alpha: [A-Za-z] or >= 0x80
	emit_bytes_eq_any(
		cb,
		l_base,
		l_pstart,
		l_plen,
		&[
			b"ID_Start",
			b"IDS",
			b"L",
			b"Letter",
			b"Latin",
			b"Alphabetic",
			b"Alpha",
		],
	);
	cb.if_(T_VOID);
	cb.local_get(l_ch)
		.i32_const(65)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(90)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.local_get(l_ch)
		.i32_const(97)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(122)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(0x80)
		.op(OP_I32_GE_U)
		.op(OP_I32_OR)
		.local_set(l_pmatch);
	cb.else_();

	// ID_Continue / IDC: [A-Za-z0-9_] or >= 0x80
	emit_bytes_eq_any(cb, l_base, l_pstart, l_plen, &[b"ID_Continue", b"IDC"]);
	cb.if_(T_VOID);
	emit_is_word(cb, l_ch);
	cb.local_get(l_ch)
		.i32_const(0x80)
		.op(OP_I32_GE_U)
		.op(OP_I32_OR)
		.local_set(l_pmatch);
	cb.else_();

	// Lu / Uppercase_Letter: [A-Z]
	emit_bytes_eq_any(cb, l_base, l_pstart, l_plen, &[b"Lu", b"Uppercase_Letter"]);
	cb.if_(T_VOID);
	cb.local_get(l_ch)
		.i32_const(65)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(90)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.local_set(l_pmatch);
	cb.else_();

	// Ll / Lowercase_Letter: [a-z]
	emit_bytes_eq_any(cb, l_base, l_pstart, l_plen, &[b"Ll", b"Lowercase_Letter"]);
	cb.if_(T_VOID);
	cb.local_get(l_ch)
		.i32_const(97)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(122)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.local_set(l_pmatch);
	cb.else_();

	// N / Number / Nd / Decimal_Number: [0-9]
	emit_bytes_eq_any(
		cb,
		l_base,
		l_pstart,
		l_plen,
		&[b"N", b"Number", b"Nd", b"Decimal_Number"],
	);
	cb.if_(T_VOID);
	emit_is_digit(cb, l_ch);
	cb.local_set(l_pmatch);
	cb.else_();

	// P / Punctuation: ASCII punctuation !-/ :-@ [-` {-~
	emit_bytes_eq_any(cb, l_base, l_pstart, l_plen, &[b"P", b"Punctuation"]);
	cb.if_(T_VOID);
	cb.local_get(l_ch)
		.i32_const(33)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(47)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.local_get(l_ch)
		.i32_const(58)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(64)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(91)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(96)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(123)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(126)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.op(OP_I32_OR)
		.local_set(l_pmatch);
	cb.else_();

	// S / Symbol: $+<=>^`|~
	emit_bytes_eq_any(cb, l_base, l_pstart, l_plen, &[b"S", b"Symbol"]);
	cb.if_(T_VOID);
	for (i, &sym) in b"$+<=>^`|~".iter().enumerate() {
		cb.local_get(l_ch).i32_const(sym as i32).op(OP_I32_EQ);
		if i > 0 {
			cb.op(OP_I32_OR);
		}
	}
	cb.local_set(l_pmatch);
	cb.else_();

	// Z / Separator / White_Space / Space / WSpace: ASCII whitespace
	emit_bytes_eq_any(
		cb,
		l_base,
		l_pstart,
		l_plen,
		&[b"Z", b"Separator", b"White_Space", b"Space", b"WSpace"],
	);
	cb.if_(T_VOID);
	emit_is_space(cb, l_ch);
	cb.local_set(l_pmatch);
	cb.else_();

	// ASCII: ch <= 0x7f
	emit_bytes_eq(cb, l_base, l_pstart, l_plen, b"ASCII");
	cb.if_(T_VOID);
	cb.local_get(l_ch).i32_const(0x7f).op(OP_I32_LE_U).local_set(l_pmatch);
	cb.else_();

	// ASCII_Hex_Digit / AHex / Hex_Digit / Hex: [0-9A-Fa-f]
	emit_bytes_eq_any(
		cb,
		l_base,
		l_pstart,
		l_plen,
		&[b"ASCII_Hex_Digit", b"AHex", b"Hex_Digit", b"Hex"],
	);
	cb.if_(T_VOID);
	emit_is_digit(cb, l_ch);
	cb.local_get(l_ch)
		.i32_const(65)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(70)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.op(OP_I32_OR)
		.local_get(l_ch)
		.i32_const(97)
		.op(OP_I32_GE_U)
		.local_get(l_ch)
		.i32_const(102)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.op(OP_I32_OR)
		.local_set(l_pmatch);
	cb.else_();

	// Pattern_Syntax / Pat_Syn (used by next-intl / @formatjs/icu-messageformat-parser).
	emit_bytes_eq_any(
		cb,
		l_base,
		l_pstart,
		l_plen,
		&[b"Pattern_Syntax", b"Pat_Syn"],
	);
	cb.if_(T_VOID);
	let pat_syn_ranges: &[(i32, i32)] = &[
		(0x0021, 0x002F),
		(0x003A, 0x0040),
		(0x005B, 0x005E),
		(0x0060, 0x0060),
		(0x007B, 0x007E),
		(0x00A1, 0x00A7),
		(0x00A9, 0x00A9),
		(0x00AB, 0x00AC),
		(0x00AE, 0x00AE),
		(0x00B0, 0x00B1),
		(0x00B6, 0x00B6),
		(0x00BB, 0x00BB),
		(0x00BF, 0x00BF),
		(0x00D7, 0x00D7),
		(0x00F7, 0x00F7),
		(0x2010, 0x2027),
		(0x2030, 0x203E),
		(0x2041, 0x2053),
		(0x2055, 0x205E),
		(0x2190, 0x245F),
		(0x2500, 0x2775),
		(0x2794, 0x2BFF),
		(0x2E00, 0x2E7F),
		(0x3001, 0x3003),
		(0x3008, 0x3020),
		(0x3030, 0x3030),
		(0xFD3E, 0xFD3F),
		(0xFE45, 0xFE46),
	];
	for (i, &(lo, hi)) in pat_syn_ranges.iter().enumerate() {
		if lo == hi {
			cb.local_get(l_ch).i32_const(lo).op(OP_I32_EQ);
		} else {
			cb.local_get(l_ch)
				.i32_const(lo)
				.op(OP_I32_GE_U)
				.local_get(l_ch)
				.i32_const(hi)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND);
		}
		if i > 0 {
			cb.op(OP_I32_OR);
		}
	}
	cb.local_set(l_pmatch);
	cb.end();
	cb.end();
	cb.end();
	cb.end();
	cb.end();
	cb.end();
	cb.end();
	cb.end();
	cb.end();
	cb.end();
	cb.end();
}

fn emit_hex_nibble(cb: &mut CodeBuilder, p_base: u32, p_pos: u32, off: i32, dst: u32) {
	cb.local_get(p_base)
		.local_get(p_pos)
		.i32_const(off)
		.op(OP_I32_ADD)
		.op(OP_I32_ADD)
		.i32_load8_u(0)
		.local_tee(dst);
	cb.i32_const(48)
		.op(OP_I32_GE_U)
		.local_get(dst)
		.i32_const(57)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.if_(T_VOID);
	cb.local_get(dst).i32_const(48).op(OP_I32_SUB).local_set(dst);
	cb.else_();
	cb.local_get(dst)
		.i32_const(65)
		.op(OP_I32_GE_U)
		.local_get(dst)
		.i32_const(70)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.if_(T_VOID);
	cb.local_get(dst).i32_const(55).op(OP_I32_SUB).local_set(dst);
	cb.else_();
	cb.local_get(dst)
		.i32_const(97)
		.op(OP_I32_GE_U)
		.local_get(dst)
		.i32_const(102)
		.op(OP_I32_LE_U)
		.op(OP_I32_AND)
		.if_(T_VOID);
	cb.local_get(dst).i32_const(87).op(OP_I32_SUB).local_set(dst);
	cb.else_();
	cb.i32_const(-1).local_set(dst);
	cb.end();
	cb.end();
	cb.end();
}

/// Wave 2 item 1: Set runtime (MDN: Global_Objects/Set).
/// Shares HEAP_TAG_MAP's 32B header and 16B entry layout ({ key: i64, val: i64 })
/// with val == key so SameValueZero, insertion-order deletion, and iterators reuse Map.
#[inline(never)]
fn emit_w2_set_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_set_new(init: i64) -> i64
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_set = cb.add_local(T_I32);
		let l_entries = cb.add_local(T_I32);
		let l_set_val = cb.add_local(T_I64);
		let l_src_val = cb.add_local(T_I64);
		let l_src_ptr = cb.add_local(T_I32);
		let l_src_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_b0 = cb.add_local(T_I32);
		let l_clen = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I64);

		cb.i32_const(40).call(c.fn_alloc).local_set(l_set);
		cb.i32_const(64).call(c.fn_alloc).local_set(l_entries);
		cb.local_get(l_set).i32_const(HEAP_TAG_SET).i32_store(0);
		cb.local_get(l_set).i32_const(0).i32_store(4);
		cb.local_get(l_set).i32_const(0).i32_store(8);
		cb.local_get(l_set).i32_const(0).i32_store(12);
		cb.local_get(l_set).i32_const(0).i32_store(16);
		cb.local_get(l_set).i32_const(4).i32_store(20);
		cb.local_get(l_set).local_get(l_entries).i32_store(24);
		cb.local_get(l_set).i32_const(0).i32_store(28);
		cb.local_get(l_set).i32_const(0).i32_store(32);
		cb.local_get(l_set).i32_const(0).i32_store(36);
		cb.local_get(l_set)
			.box_tag_from_payload(TAG_HI_OBJ)
			.local_set(l_set_val);

		// String iterable: iterate UTF-8 code points
		cb.local_get(0)
			.extract_tag_hi()
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_src_ptr);
		cb.i32_load(4).local_set(l_src_len);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_src_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_src_ptr)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.local_set(l_b0);
		cb.i32_const(1).local_set(l_clen);
		cb.local_get(l_b0).i32_const(0xf0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(4).local_set(l_clen);
		cb.else_();
		cb.local_get(l_b0).i32_const(0xe0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(3).local_set(l_clen);
		cb.else_();
		cb.local_get(l_b0).i32_const(0xc0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(2).local_set(l_clen);
		cb.end().end().end();
		cb.local_get(l_i)
			.local_get(l_clen)
			.op(OP_I32_ADD)
			.local_get(l_src_len)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_src_len)
			.local_get(l_i)
			.op(OP_I32_SUB)
			.local_set(l_clen);
		cb.end();
		cb.local_get(l_src_ptr)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(l_clen)
			.call(c.stdlib.fn_str_substr_raw)
			.box_tag_from_payload(TAG_HI_STR)
			.local_set(l_ch);
		cb.local_get(l_set_val)
			.local_get(l_ch)
			.local_get(l_ch)
			.call(c.stdlib.fn_map_set)
			.op(OP_DROP);
		cb.local_get(l_i).local_get(l_clen).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_set_val).op(OP_RETURN);
		cb.end();

		// Array / Map / Set / Iterator
		cb.local_get(0)
			.call(c.async_gen.fn_to_iter_array_ext)
			.local_tee(l_src_val);
		cb.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_src_val).op(OP_I32_WRAP_I64).local_tee(l_src_ptr);
		cb.i32_load(4).local_set(l_src_len);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_src_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_src_ptr)
			.i32_load(12)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_set(l_ch);
		cb.local_get(l_set_val)
			.local_get(l_ch)
			.local_get(l_ch)
			.call(c.stdlib.fn_map_set)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.end();
		cb.local_get(l_set_val);
		check_fn!(fn_set_new, t, cb);
	}

	// fn_set_add(setVal: i64, val: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		cb.local_get(0)
			.local_get(1)
			.local_get(1)
			.call(c.stdlib.fn_map_set);
		check_fn!(fn_set_add, t, cb);
	}

	// fn_set_has(setVal: i64, val: i64) -> i32
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		cb.local_get(0).local_get(1).call(c.stdlib.fn_map_has);
		check_fn!(fn_set_has, t, cb);
	}

	// fn_set_delete(setVal: i64, val: i64) -> i32
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		cb.local_get(0).local_get(1).call(c.stdlib.fn_map_delete);
		check_fn!(fn_set_delete, t, cb);
	}

	// fn_set_clear(setVal: i64) -> void
	{
		let t = c.add_type(&[T_I64], &[]);
		let mut cb = CodeBuilder::new(1);
		cb.local_get(0).call(c.stdlib.fn_map_clear);
		check_fn!(fn_set_clear, t, cb);
	}

	// fn_set_keys_arr(setVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		cb.local_get(0).call(c.stdlib.fn_map_keys_arr);
		check_fn!(fn_set_keys_arr, t, cb);
	}

	// fn_set_values_arr(setVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		cb.local_get(0).call(c.stdlib.fn_map_keys_arr);
		check_fn!(fn_set_values_arr, t, cb);
	}

	// fn_set_entries_arr(setVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		cb.local_get(0).call(c.stdlib.fn_map_entries_arr);
		check_fn!(fn_set_entries_arr, t, cb);
	}

	// fn_set_foreach(setVal: i64, cb: i64, thisArg: i64) -> void
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[]);
		let mut cb = CodeBuilder::new(3);
		cb.local_get(0)
			.local_get(1)
			.local_get(2)
			.call(c.stdlib.fn_map_foreach);
		check_fn!(fn_set_foreach, t, cb);
	}

	// fn_get_ctor_set() -> i64
	{
		let t = c.add_type(&[], &[T_I64]);
		let mut cb = CodeBuilder::new(0);
		let l_ptr = cb.add_local(T_I32);
		let str_name_k = c.intern_string("name");
		let str_set_name = c.intern_string("Set");
		let l_val = cb.add_local(T_I64);
		cb.i32_const(HDR_CTOR_SET).i32_load(0).local_tee(l_ptr);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const((c.stdlib_table_base + STDLIB_WRAP_SET_CTOR) as i32)
			.i32_const(0)
			.call(c.fn_new_closure)
			.local_tee(l_val)
			.op(OP_I32_WRAP_I64)
			.local_set(l_ptr);
		cb.local_get(l_val)
			.i32_const(str_name_k as i32)
			.i32_const(str_set_name as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.i32_const(HDR_CTOR_SET).local_get(l_ptr).i32_store(0);
		cb.end();
		cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
		check_fn!(fn_get_ctor_set, t, cb);
	}
}

/// Wave 2 item 4: Error constructors and HDR_BUILTINS_TABLE singleton table
/// (MDN: Global_Objects/Error, TypeError, RangeError, SyntaxError,
/// ReferenceError, EvalError, URIError, AggregateError).
#[inline(never)]
fn emit_w2_error_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_get_builtins_table() -> i32 (256B = 64 x i32 zeroed slot table)
	{
		let t = c.add_type(&[], &[T_I32]);
		let mut cb = CodeBuilder::new(0);
		let l_tbl = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		cb.i32_const(HDR_BUILTINS_TABLE).i32_load(0).local_tee(l_tbl);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(256).call(c.fn_alloc).local_set(l_tbl);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).i32_const(256).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_tbl)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_const(0)
			.i32_store(0);
		cb.local_get(l_i).i32_const(4).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(HDR_BUILTINS_TABLE).local_get(l_tbl).i32_store(0);
		cb.end();
		cb.local_get(l_tbl);
		check_fn!(fn_get_builtins_table, t, cb);
	}

	// fn_new_error(kind: i32, a0: i64, a1: i64) -> i64
	// kind: 0=Error, 1=TypeError, 2=RangeError, 3=SyntaxError,
	//       4=ReferenceError, 5=EvalError, 6=URIError, 7=AggregateError
	// For AggregateError, a0 is errors iterable and a1 is message.
	{
		let t = c.add_type(&[T_I32, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_name = cb.add_local(T_I32);
		let l_msg_val = cb.add_local(T_I64);
		let l_msg = cb.add_local(T_I32);
		let l_stack = cb.add_local(T_I32);
		let l_obj = cb.add_local(T_I64);
		let l_errs = cb.add_local(T_I64);

		cb.i32_const(c.stdlib.str_err_error as i32).local_set(l_name);
		for (k, ptr) in [
			(BUILTIN_SLOT_TYPE_ERROR, c.stdlib.str_err_type),
			(BUILTIN_SLOT_RANGE_ERROR, c.stdlib.str_err_range),
			(BUILTIN_SLOT_SYNTAX_ERROR, c.stdlib.str_err_syntax),
			(BUILTIN_SLOT_REFERENCE_ERROR, c.stdlib.str_err_ref),
			(BUILTIN_SLOT_EVAL_ERROR, c.stdlib.str_err_eval),
			(BUILTIN_SLOT_URI_ERROR, c.stdlib.str_err_uri),
			(BUILTIN_SLOT_AGG_ERROR, c.stdlib.str_agg_error),
		] {
			cb.local_get(0).i32_const(k).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(ptr as i32).local_set(l_name);
			cb.end();
		}

		cb.local_get(0)
			.i32_const(BUILTIN_SLOT_AGG_ERROR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(2).local_set(l_msg_val);
		cb.else_();
		cb.local_get(1).local_set(l_msg_val);
		cb.end();

		cb.local_get(l_msg_val)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(c.str_empty as i32).local_set(l_msg);
		cb.else_();
		cb.local_get(l_msg_val).call(c.fn_to_str).local_set(l_msg);
		cb.end();

		cb.local_get(l_msg).i32_load(4).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_name).local_set(l_stack);
		cb.else_();
		cb.local_get(l_name)
			.i32_const(c.stdlib.str_err_colon_sp as i32)
			.call(c.fn_str_concat)
			.local_get(l_msg)
			.call(c.fn_str_concat)
			.local_set(l_stack);
		cb.end();

		// Format call-stack frames for both empty-message and non-empty-message errors
		// so bare `throw new TypeError()` still exposes the exact throw site.
		let fmt_stack_ptr = c.intern_string("__rw_format_stack");
		let l_frames = cb.add_local(T_I64);
		cb.i32_const((fmt_stack_ptr + 8) as i32)
			.i32_const("__rw_format_stack".len() as i32)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(IMP_GLOBAL_CALL_IDX)
			.local_tee(l_frames);
		cb.extract_tag_hi()
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_stack)
			.local_get(l_frames)
			.op(OP_I32_WRAP_I64)
			.call(c.fn_str_concat)
			.local_set(l_stack);
		cb.else_();
		cb.local_get(l_stack)
			.i32_const(c.stdlib.str_err_stack_tail as i32)
			.call(c.fn_str_concat)
			.local_set(l_stack);
		cb.end();

		cb.i32_const(4).call(c.fn_new_obj).local_tee(l_obj);
		cb.i32_const(c.stdlib.str_name as i32)
			.local_get(l_name)
			.box_tag_from_payload(TAG_HI_STR)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.local_get(l_obj)
			.i32_const(c.stdlib.str_message as i32)
			.local_get(l_msg)
			.box_tag_from_payload(TAG_HI_STR)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.local_get(l_obj)
			.i32_const(c.stdlib.str_stack as i32)
			.local_get(l_stack)
			.box_tag_from_payload(TAG_HI_STR)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		// Link __proto__ to Error subclass prototype (cached in HDR_BUILTINS_TABLE[10 + kind])
		// so both instanceof Error and instanceof <Subclass> match without calling fn_obj_get.
		cb.local_get(0)
			.call(c.stdlib.fn_get_ctor_error)
			.op(OP_DROP);
		cb.local_get(l_obj)
			.i32_const(c.intern_string("__proto__") as i32)
			.call(c.stdlib.fn_get_builtins_table)
			.local_get(0)
			.i32_const(BUILTIN_SLOT_ERROR_PROTO_BASE)
			.op(OP_I32_ADD)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(0)
			.box_tag_from_payload(TAG_HI_OBJ)
			.call(c.fn_obj_set)
			.op(OP_DROP);

		cb.local_get(0)
			.i32_const(BUILTIN_SLOT_AGG_ERROR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(1)
			.call(c.async_gen.fn_to_iter_array_ext)
			.local_tee(l_errs);
		cb.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.i32_const(0).call(c.fn_new_arr).local_set(l_errs);
		cb.end();
		cb.local_get(l_obj)
			.i32_const(c.stdlib.str_errors as i32)
			.local_get(l_errs)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.end();

		cb.local_get(l_obj);
		check_fn!(fn_new_error, t, cb);
	}

	// fn_get_ctor_error(kind: i32) -> i64
	{
		let t = c.add_type(&[T_I32], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_slot = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_proto = cb.add_local(T_I64);
		let str_proto_prop = c.intern_string("prototype") as i32;
		let str_dunder_proto = c.intern_string("__proto__") as i32;
		cb.call(c.stdlib.fn_get_builtins_table)
			.local_get(0)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_tee(l_slot);
		cb.i32_load(0).local_tee(l_ptr);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const((c.stdlib_table_base + STDLIB_WRAP_ERROR_CTOR) as i32)
			.local_get(0)
			.call(c.fn_new_closure)
			.op(OP_I32_WRAP_I64)
			.local_set(l_ptr);
		cb.local_get(l_slot).local_get(l_ptr).i32_store(0);
		cb.i32_const(2).call(c.fn_new_obj).local_set(l_proto);
		cb.call(c.stdlib.fn_get_builtins_table)
			.local_get(0)
			.i32_const(BUILTIN_SLOT_ERROR_PROTO_BASE)
			.op(OP_I32_ADD)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_proto)
			.op(OP_I32_WRAP_I64)
			.i32_store(0);
		cb.local_get(0).i32_const(0).op(OP_I32_NE).if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_ERROR)
			.call(c.stdlib.fn_get_ctor_error)
			.op(OP_DROP);
		cb.local_get(l_proto)
			.i32_const(str_dunder_proto)
			.call(c.stdlib.fn_get_builtins_table)
			.i32_const(BUILTIN_SLOT_ERROR_PROTO_BASE * 4)
			.op(OP_I32_ADD)
			.i32_load(0)
			.box_tag_from_payload(TAG_HI_OBJ)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.end();
		cb.local_get(l_ptr)
			.box_tag_from_payload(TAG_HI_CLOSURE)
			.i32_const(str_proto_prop)
			.local_get(l_proto)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.end();
		cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
		check_fn!(fn_get_ctor_error, t, cb);
	}
}

/// Wave 2 item 2: RFC 8259 JSON.parse with optional reviver(key, value)
/// (MDN: Global_Objects/JSON/parse).
#[inline(never)]
fn emit_w2_json_parse_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// Cursor state st: +0 base:i32, +4 len:i32, +8 pos:i32, +12 err:i32
	// fn_jp_skip_ws(st: i32)
	{
		let t = c.add_type(&[T_I32], &[]);
		let mut cb = CodeBuilder::new(1);
		let l_base = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_pos = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		cb.local_get(0).i32_load(0).local_set(l_base);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(0).i32_load(8).local_set(l_pos);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		// RFC 8259 whitespace: SP (0x20), HT (0x09), LF (0x0A), CR (0x0D)
		cb.local_get(l_ch)
			.i32_const(0x20)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(0x09)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.local_get(l_ch)
			.i32_const(0x0a)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.local_get(l_ch)
			.i32_const(0x0d)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.op(OP_I32_EQZ)
			.br_if(1);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.br(0);
		cb.end().end();
		cb.local_get(0).local_get(l_pos).i32_store(8);
		check_fn!(fn_jp_skip_ws, t, cb);
	}

	// Dynamic byte buffer: +0 ptr:i32, +4 len:i32, +8 cap:i32, +12 reserved:i32
	// fn_jp_buf_push(buf: i32, byte: i32)
	{
		let t = c.add_type(&[T_I32, T_I32], &[]);
		let mut cb = CodeBuilder::new(2);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_cap = cb.add_local(T_I32);
		let l_new_ptr = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		cb.local_get(0).i32_load(0).local_set(l_ptr);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(0).i32_load(8).local_set(l_cap);
		cb.local_get(l_len).local_get(l_cap).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(l_cap).i32_const(1).op(OP_I32_SHL).local_set(l_cap);
		cb.local_get(l_cap).i32_const(32).op(OP_I32_LT_U).if_(T_VOID);
		cb.i32_const(32).local_set(l_cap);
		cb.end();
		cb.local_get(l_cap).call(c.fn_alloc).local_set(l_new_ptr);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_new_ptr)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(l_ptr)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_store8(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_ptr).call(c.fn_free);
		cb.local_get(l_new_ptr).local_set(l_ptr);
		cb.local_get(0).local_get(l_ptr).i32_store(0);
		cb.local_get(0).local_get(l_cap).i32_store(8);
		cb.end();
		cb.local_get(l_ptr)
			.local_get(l_len)
			.op(OP_I32_ADD)
			.local_get(1)
			.i32_store8(0);
		cb.local_get(0)
			.local_get(l_len)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(4);
		check_fn!(fn_jp_buf_push, t, cb);
	}

	// fn_jp_buf_push_cp(buf: i32, cp: i32) (UTF-8 encode Unicode scalar value)
	{
		let t = c.add_type(&[T_I32, T_I32], &[]);
		let mut cb = CodeBuilder::new(2);
		cb.local_get(1).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(0).local_get(1).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(1).i32_const(0x800).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(0)
			.i32_const(0xc0)
			.local_get(1)
			.i32_const(6)
			.op(OP_I32_SHR_U)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.local_get(0)
			.i32_const(0x80)
			.local_get(1)
			.i32_const(0x3f)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(1).i32_const(0x10000).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(0)
			.i32_const(0xe0)
			.local_get(1)
			.i32_const(12)
			.op(OP_I32_SHR_U)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.local_get(0)
			.i32_const(0x80)
			.local_get(1)
			.i32_const(6)
			.op(OP_I32_SHR_U)
			.i32_const(0x3f)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.local_get(0)
			.i32_const(0x80)
			.local_get(1)
			.i32_const(0x3f)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(0)
			.i32_const(0xf0)
			.local_get(1)
			.i32_const(18)
			.op(OP_I32_SHR_U)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.local_get(0)
			.i32_const(0x80)
			.local_get(1)
			.i32_const(12)
			.op(OP_I32_SHR_U)
			.i32_const(0x3f)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.local_get(0)
			.i32_const(0x80)
			.local_get(1)
			.i32_const(6)
			.op(OP_I32_SHR_U)
			.i32_const(0x3f)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.local_get(0)
			.i32_const(0x80)
			.local_get(1)
			.i32_const(0x3f)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.call(c.stdlib.fn_jp_buf_push);
		cb.end().end().end();
		check_fn!(fn_jp_buf_push_cp, t, cb);
	}

	// fn_jp_parse_str(st: i32) -> i32 (returns HEAP_TAG_STR ptr; sets st.err=1 on failure)
	{
		let t = c.add_type(&[T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_base = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_pos = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		let l_buf = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_h0 = cb.add_local(T_I32);
		let l_h1 = cb.add_local(T_I32);
		let l_h2 = cb.add_local(T_I32);
		let l_h3 = cb.add_local(T_I32);
		let l_cp = cb.add_local(T_I32);
		let l_lo = cb.add_local(T_I32);
		let l_found_close = cb.add_local(T_I32);

		cb.local_get(0).i32_load(0).local_set(l_base);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(0).i32_load(8).local_set(l_pos);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_const(34)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);

		cb.i32_const(16).call(c.fn_alloc).local_tee(l_buf);
		cb.i32_const(32).call(c.fn_alloc).i32_store(0);
		cb.local_get(l_buf).i32_const(0).i32_store(4);
		cb.local_get(l_buf).i32_const(32).i32_store(8);
		cb.local_get(l_buf).i32_const(0).i32_store(12);
		cb.i32_const(0).local_set(l_found_close);

		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		cb.local_get(l_ch).i32_const(34).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.i32_const(1).local_set(l_found_close);
		cb.br(2);
		cb.end();
		// Reject unescaped control chars < 0x20 per RFC 8259
		cb.local_get(l_ch).i32_const(0x20).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.br(2);
		cb.end();
		cb.local_get(l_ch).i32_const(92).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_buf)
			.local_get(l_ch)
			.call(c.stdlib.fn_jp_buf_push);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.br(1);
		cb.end();
		// Backslash escape
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.br(2);
		cb.end();
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.local_get(l_ch).i32_const(34).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_const(34).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(l_ch).i32_const(92).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_const(92).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(l_ch).i32_const(47).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_const(47).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'b' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_const(8).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'f' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_const(12).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'n' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_const(10).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'r' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_const(13).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(l_ch).i32_const(b't' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_const(9).call(c.stdlib.fn_jp_buf_push);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'u' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_pos)
			.i32_const(4)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.br(11);
		cb.end();
		emit_hex_nibble(&mut cb, l_base, l_pos, 0, l_h0);
		emit_hex_nibble(&mut cb, l_base, l_pos, 1, l_h1);
		emit_hex_nibble(&mut cb, l_base, l_pos, 2, l_h2);
		emit_hex_nibble(&mut cb, l_base, l_pos, 3, l_h3);
		cb.local_get(l_h0)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.local_get(l_h1)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.op(OP_I32_OR)
			.local_get(l_h2)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.op(OP_I32_OR)
			.local_get(l_h3)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.br(11);
		cb.end();
		cb.local_get(l_h0)
			.i32_const(12)
			.op(OP_I32_SHL)
			.local_get(l_h1)
			.i32_const(8)
			.op(OP_I32_SHL)
			.op(OP_I32_OR)
			.local_get(l_h2)
			.i32_const(4)
			.op(OP_I32_SHL)
			.op(OP_I32_OR)
			.local_get(l_h3)
			.op(OP_I32_OR)
			.local_set(l_cp);
		cb.local_get(l_pos).i32_const(4).op(OP_I32_ADD).local_set(l_pos);
		// Combine UTF-16 surrogate pairs
		cb.local_get(l_cp)
			.i32_const(0xd800)
			.op(OP_I32_GE_U)
			.local_get(l_cp)
			.i32_const(0xdbff)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_pos)
			.i32_const(6)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LE_U)
			.if_(T_VOID);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_const(92)
			.op(OP_I32_EQ)
			.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(1)
			.i32_const(b'u' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.if_(T_VOID);
		emit_hex_nibble(&mut cb, l_base, l_pos, 2, l_h0);
		emit_hex_nibble(&mut cb, l_base, l_pos, 3, l_h1);
		emit_hex_nibble(&mut cb, l_base, l_pos, 4, l_h2);
		emit_hex_nibble(&mut cb, l_base, l_pos, 5, l_h3);
		cb.local_get(l_h0)
			.i32_const(0)
			.op(OP_I32_GE_S)
			.local_get(l_h1)
			.i32_const(0)
			.op(OP_I32_GE_S)
			.op(OP_I32_AND)
			.local_get(l_h2)
			.i32_const(0)
			.op(OP_I32_GE_S)
			.op(OP_I32_AND)
			.local_get(l_h3)
			.i32_const(0)
			.op(OP_I32_GE_S)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_h0)
			.i32_const(12)
			.op(OP_I32_SHL)
			.local_get(l_h1)
			.i32_const(8)
			.op(OP_I32_SHL)
			.op(OP_I32_OR)
			.local_get(l_h2)
			.i32_const(4)
			.op(OP_I32_SHL)
			.op(OP_I32_OR)
			.local_get(l_h3)
			.op(OP_I32_OR)
			.local_set(l_lo);
		cb.local_get(l_lo)
			.i32_const(0xdc00)
			.op(OP_I32_GE_U)
			.local_get(l_lo)
			.i32_const(0xdfff)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(0x10000)
			.local_get(l_cp)
			.i32_const(0xd800)
			.op(OP_I32_SUB)
			.i32_const(10)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_lo)
			.i32_const(0xdc00)
			.op(OP_I32_SUB)
			.op(OP_I32_ADD)
			.local_set(l_cp);
		cb.local_get(l_pos).i32_const(6).op(OP_I32_ADD).local_set(l_pos);
		cb.end().end().end().end().end();
		// Lone surrogate -> U+FFFD
		cb.local_get(l_cp)
			.i32_const(0xd800)
			.op(OP_I32_GE_U)
			.local_get(l_cp)
			.i32_const(0xdfff)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(0xfffd).local_set(l_cp);
		cb.end();
		cb.local_get(l_buf)
			.local_get(l_cp)
			.call(c.stdlib.fn_jp_buf_push_cp);
		cb.else_();
		// Invalid escape
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.br(10);
		cb.end().end().end().end().end().end().end().end().end();
		cb.br(0);
		cb.end().end();

		cb.local_get(0).local_get(l_pos).i32_store(8);
		cb.local_get(l_found_close).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.end();
		cb.local_get(l_buf)
			.i32_load(0)
			.local_get(l_buf)
			.i32_load(4)
			.call(c.stdlib.fn_str_substr_raw)
			.local_set(l_out);
		cb.local_get(l_buf).i32_load(0).call(c.fn_free);
		cb.local_get(l_buf).call(c.fn_free);
		cb.local_get(l_out);
		check_fn!(fn_jp_parse_str, t, cb);
	}

	// fn_jp_pow10(exp: i32) -> f64 (exp >= 0)
	{
		let t = c.add_type(&[T_I32], &[T_F64]);
		let mut cb = CodeBuilder::new(1);
		let l_res = cb.add_local(T_F64);
		let l_base = cb.add_local(T_F64);
		let l_e = cb.add_local(T_I32);
		cb.f64_const(1.0).local_set(l_res);
		cb.f64_const(10.0).local_set(l_base);
		cb.local_get(0).local_set(l_e);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_e).op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_e).i32_const(1).op(OP_I32_AND).if_(T_VOID);
		cb.local_get(l_res)
			.local_get(l_base)
			.op(OP_F64_MUL)
			.local_set(l_res);
		cb.end();
		cb.local_get(l_base)
			.local_get(l_base)
			.op(OP_F64_MUL)
			.local_set(l_base);
		cb.local_get(l_e).i32_const(1).op(OP_I32_SHR_U).local_set(l_e);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_res);
		check_fn!(fn_jp_pow10, t, cb);
	}

	// fn_jp_parse_num(st: i32) -> i64 (NaN-boxed f64)
	{
		let t = c.add_type(&[T_I32], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_base = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_pos = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		let l_neg = cb.add_local(T_I32);
		let l_val = cb.add_local(T_F64);
		let l_sig_digits = cb.add_local(T_I32);
		let l_exp = cb.add_local(T_I32);
		let l_eneg = cb.add_local(T_I32);
		let l_eval = cb.add_local(T_I32);
		let l_cnt = cb.add_local(T_I32);

		cb.local_get(0).i32_load(0).local_set(l_base);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(0).i32_load(8).local_set(l_pos);
		cb.i32_const(0).local_set(l_neg);
		cb.f64_const(0.0).local_set(l_val);
		cb.i32_const(0).local_set(l_sig_digits);
		cb.i32_const(0).local_set(l_exp);

		// Optional '-'
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_const(b'-' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_neg);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.end().end();

		// Integer part: '0' or [1-9][0-9]*
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		cb.local_get(l_ch).i32_const(48).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.else_();
		cb.local_get(l_ch)
			.i32_const(49)
			.op(OP_I32_GE_U)
			.local_get(l_ch)
			.i32_const(57)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		emit_is_digit(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_sig_digits).i32_const(18).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_val)
			.f64_const(10.0)
			.op(OP_F64_MUL)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_ADD)
			.local_set(l_val);
		cb.local_get(l_sig_digits)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_set(l_sig_digits);
		cb.else_();
		cb.local_get(l_exp).i32_const(1).op(OP_I32_ADD).local_set(l_exp);
		cb.end();
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.br(0);
		cb.end().end();
		cb.end();

		// Optional fraction: .[0-9]+
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_const(b'.' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.i32_const(0).local_set(l_cnt);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		emit_is_digit(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_cnt).i32_const(1).op(OP_I32_ADD).local_set(l_cnt);
		cb.local_get(l_sig_digits).i32_const(18).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_val)
			.f64_const(10.0)
			.op(OP_F64_MUL)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_ADD)
			.local_set(l_val);
		cb.local_get(l_exp).i32_const(1).op(OP_I32_SUB).local_set(l_exp);
		cb.local_get(l_sig_digits)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_set(l_sig_digits);
		cb.end();
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_cnt).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end().end().end();

		// Optional exponent: [eE][+-]?[0-9]+
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		cb.local_get(l_ch)
			.i32_const(b'e' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b'E' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.i32_const(0).local_set(l_eneg);
		cb.i32_const(0).local_set(l_eval);
		cb.i32_const(0).local_set(l_cnt);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		cb.local_get(l_ch).i32_const(b'-' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(1).local_set(l_eneg);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'+' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.end().end().end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		emit_is_digit(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_cnt).i32_const(1).op(OP_I32_ADD).local_set(l_cnt);
		cb.local_get(l_eval).i32_const(1000).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_eval)
			.i32_const(10)
			.op(OP_I32_MUL)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_SUB)
			.op(OP_I32_ADD)
			.local_set(l_eval);
		cb.end();
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_cnt).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_eneg).if_(T_VOID);
		cb.local_get(l_exp).local_get(l_eval).op(OP_I32_SUB).local_set(l_exp);
		cb.else_();
		cb.local_get(l_exp).local_get(l_eval).op(OP_I32_ADD).local_set(l_exp);
		cb.end().end().end();

		cb.local_get(0).local_get(l_pos).i32_store(8);

		// Scale val by 10^l_exp (only when val != 0.0)
		cb.local_get(l_val).f64_const(0.0).op(OP_F64_NE).if_(T_VOID);
		cb.local_get(l_exp).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_exp).i32_const(308).op(OP_I32_GT_S).if_(T_VOID);
		cb.f64_const(f64::INFINITY).local_set(l_val);
		cb.else_();
		cb.local_get(l_val)
			.local_get(l_exp)
			.call(c.stdlib.fn_jp_pow10)
			.op(OP_F64_MUL)
			.local_set(l_val);
		cb.end();
		cb.else_();
		cb.local_get(l_exp).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(0)
			.local_get(l_exp)
			.op(OP_I32_SUB)
			.local_set(l_eval);
		cb.local_get(l_eval).i32_const(350).op(OP_I32_GT_S).if_(T_VOID);
		cb.f64_const(0.0).local_set(l_val);
		cb.else_();
		cb.local_get(l_eval).i32_const(300).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_val)
			.i32_const(300)
			.call(c.stdlib.fn_jp_pow10)
			.op(OP_F64_DIV)
			.local_get(l_eval)
			.i32_const(300)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_jp_pow10)
			.op(OP_F64_DIV)
			.local_set(l_val);
		cb.else_();
		cb.local_get(l_val)
			.local_get(l_eval)
			.call(c.stdlib.fn_jp_pow10)
			.op(OP_F64_DIV)
			.local_set(l_val);
		cb.end().end().end().end().end();

		cb.local_get(l_neg).if_(T_VOID);
		cb.local_get(l_val).op(OP_F64_NEG).local_set(l_val);
		cb.end();
		cb.local_get(l_val).op(OP_I64_REINTERPRET_F64);
		check_fn!(fn_jp_parse_num, t, cb);
	}

	// fn_jp_parse_val(st: i32, depth: i32) -> i64
	{
		let t = c.add_type(&[T_I32, T_I32], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_base = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_pos = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		let l_arr = cb.add_local(T_I64);
		let l_obj = cb.add_local(T_I64);
		let l_key = cb.add_local(T_I32);
		let l_val = cb.add_local(T_I64);

		cb.local_get(1)
			.i32_const(JSON_PARSE_MAX_DEPTH)
			.op(OP_I32_GT_S)
			.if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();

		cb.local_get(0).call(c.stdlib.fn_jp_skip_ws);
		cb.local_get(0).i32_load(0).local_set(l_base);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(0).i32_load(8).local_set(l_pos);
		cb.local_get(l_pos).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);

		// String
		cb.local_get(l_ch).i32_const(34).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0)
			.call(c.stdlib.fn_jp_parse_str)
			.box_tag_from_payload(TAG_HI_STR)
			.op(OP_RETURN);
		cb.end();

		// Array
		cb.local_get(l_ch).i32_const(91).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.i32_const(4).call(c.fn_new_arr).local_set(l_arr);
		cb.local_get(0).call(c.stdlib.fn_jp_skip_ws);
		cb.local_get(0).i32_load(8).local_tee(l_pos);
		cb.local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_const(93)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.local_get(l_arr).op(OP_RETURN);
		cb.end().end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(0)
			.local_get(1)
			.i32_const(1)
			.op(OP_I32_ADD)
			.call(c.stdlib.fn_jp_parse_val)
			.local_set(l_val);
		cb.local_get(0).i32_load(12).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_arr)
			.local_get(l_val)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(0).call(c.stdlib.fn_jp_skip_ws);
		cb.local_get(0).i32_load(8).local_tee(l_pos);
		cb.local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		cb.local_get(l_ch).i32_const(93).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.local_get(l_arr).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ch).i32_const(44).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.br(0);
		cb.end().end();
		cb.end();

		// Object
		cb.local_get(l_ch).i32_const(123).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.i32_const(4).call(c.fn_new_obj).local_set(l_obj);
		cb.local_get(0).call(c.stdlib.fn_jp_skip_ws);
		cb.local_get(0).i32_load(8).local_tee(l_pos);
		cb.local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_const(125)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.local_get(l_obj).op(OP_RETURN);
		cb.end().end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(0).call(c.stdlib.fn_jp_skip_ws);
		cb.local_get(0)
			.call(c.stdlib.fn_jp_parse_str)
			.local_set(l_key);
		cb.local_get(0).i32_load(12).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(0).call(c.stdlib.fn_jp_skip_ws);
		cb.local_get(0).i32_load(8).local_tee(l_pos);
		cb.local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_const(58)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.local_get(0)
			.local_get(1)
			.i32_const(1)
			.op(OP_I32_ADD)
			.call(c.stdlib.fn_jp_parse_val)
			.local_set(l_val);
		cb.local_get(0).i32_load(12).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_obj)
			.local_get(l_key)
			.local_get(l_val)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.local_get(0).call(c.stdlib.fn_jp_skip_ws);
		cb.local_get(0).i32_load(8).local_tee(l_pos);
		cb.local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_base)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.local_set(l_ch);
		cb.local_get(l_ch).i32_const(125).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.local_get(l_obj).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ch).i32_const(44).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.local_get(l_pos)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(8);
		cb.br(0);
		cb.end().end();
		cb.end();

		// Literals: true, false, null
		let emit_kw = |cb: &mut CodeBuilder, kw_bytes: &[u8], ret_val: u64| {
			let kw_len = kw_bytes.len() as i32;
			cb.local_get(l_pos)
				.i32_const(kw_len)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LE_U)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_key);
			for (idx, &b) in kw_bytes.iter().enumerate() {
				cb.local_get(l_base)
					.local_get(l_pos)
					.op(OP_I32_ADD)
					.i32_load8_u(idx as u32)
					.i32_const(b as i32)
					.op(OP_I32_NE)
					.if_(T_VOID);
				cb.i32_const(0).local_set(l_key);
				cb.end();
			}
			cb.local_get(l_key).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_pos)
				.i32_const(kw_len)
				.op(OP_I32_ADD)
				.i32_store(8);
			cb.i64_const(ret_val).op(OP_RETURN);
			cb.end().end();
		};
		cb.local_get(l_ch).i32_const(b't' as i32).op(OP_I32_EQ).if_(T_VOID);
		emit_kw(&mut cb, b"true", 0xfff8_0003_0000_0001);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ch).i32_const(b'f' as i32).op(OP_I32_EQ).if_(T_VOID);
		emit_kw(&mut cb, b"false", 0xfff8_0003_0000_0000);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ch).i32_const(b'n' as i32).op(OP_I32_EQ).if_(T_VOID);
		emit_kw(&mut cb, b"null", VAL_NULL);
		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();

		// Number
		cb.local_get(l_ch)
			.i32_const(b'-' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_GE_U)
			.local_get(l_ch)
			.i32_const(57)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(0)
			.call(c.stdlib.fn_jp_parse_num)
			.op(OP_RETURN);
		cb.end();

		cb.local_get(0).i32_const(1).i32_store(12);
		cb.i64_const(VAL_UNDEF);
		check_fn!(fn_jp_parse_val, t, cb);
	}

	// fn_jp_revive(holder: i64, keyPtr: i32, val: i64, reviver: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I32, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(4);
		let l_tag = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_ep = cb.add_local(T_I32);
		let l_new_obj = cb.add_local(T_I64);
		let l_cur_val = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		let l_kstr = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);

		cb.local_get(2).local_set(l_cur_val);
		cb.local_get(2).extract_tag_hi().local_set(l_tag);
		cb.local_get(2).op(OP_I32_WRAP_I64).local_set(l_ptr);

		cb.local_get(l_tag).i32_const(TAG_HI_ARR).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.call(c.fn_f64_to_str)
			.local_set(l_kstr);
		cb.local_get(2)
			.local_get(l_kstr)
			.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_get(3)
			.call(c.stdlib.fn_jp_revive)
			.local_set(l_res);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_res)
			.i64_store(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.else_();
		cb.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_ptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.local_get(l_len).call(c.fn_new_obj).local_set(l_new_obj);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(16)
			.op(OP_I32_MUL)
			.op(OP_I32_ADD)
			.local_tee(l_ep);
		cb.i32_load(0).local_set(l_kstr);
		cb.local_get(2)
			.local_get(l_kstr)
			.local_get(l_ep)
			.i64_load(8)
			.local_get(3)
			.call(c.stdlib.fn_jp_revive)
			.local_set(l_res);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_res)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_new_obj)
			.local_get(l_kstr)
			.local_get(l_res)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_new_obj).local_set(l_cur_val);
		cb.end().end().end();

		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
		cb.local_get(3)
			.i32_const(2)
			.local_get(1)
			.box_tag_from_payload(TAG_HI_STR)
			.local_get(l_cur_val)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.local_get(l_res);
		check_fn!(fn_jp_revive, t, cb);
	}

	// fn_json_parse(text: i64, reviver: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_str = cb.add_local(T_I32);
		let l_st = cb.add_local(T_I32);
		let l_val = cb.add_local(T_I64);
		let l_root = cb.add_local(T_I64);
		let l_err = cb.add_local(T_I64);

		cb.local_get(0)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_SYNTAX_ERROR)
			.i32_const(c.stdlib.str_json_err as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();

		cb.local_get(0).call(c.fn_to_str).local_set(l_str);
		cb.i32_const(16).call(c.fn_alloc).local_tee(l_st);
		cb.local_get(l_str).i32_const(8).op(OP_I32_ADD).i32_store(0);
		cb.local_get(l_st)
			.local_get(l_str)
			.i32_load(4)
			.i32_store(4);
		cb.local_get(l_st).i32_const(0).i32_store(8);
		cb.local_get(l_st).i32_const(0).i32_store(12);

		cb.local_get(l_st)
			.i32_const(0)
			.call(c.stdlib.fn_jp_parse_val)
			.local_set(l_val);
		cb.local_get(l_st).call(c.stdlib.fn_jp_skip_ws);
		cb.local_get(l_st)
			.i32_load(12)
			.local_get(l_st)
			.i32_load(8)
			.local_get(l_st)
			.i32_load(4)
			.op(OP_I32_NE)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_st).call(c.fn_free);
		cb.i32_const(BUILTIN_SLOT_SYNTAX_ERROR)
			.i32_const(c.stdlib.str_json_err as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_st).call(c.fn_free);

		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(1).call(c.fn_new_obj).local_tee(l_root);
		cb.i32_const(c.str_empty as i32)
			.local_get(l_val)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.local_get(l_root)
			.i32_const(c.str_empty as i32)
			.local_get(l_val)
			.local_get(1)
			.call(c.stdlib.fn_jp_revive)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_val);
		check_fn!(fn_json_parse, t, cb);
	}
}

/// Wave 2 item 10: JSON.stringify(value, replacer, space) with toJSON(key)
/// (MDN: Global_Objects/JSON/stringify).
#[inline(never)]
fn emit_w2_stringify_ex_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_js_buf_push_str(buf: i32, strPtr: i32) -> ()
	// Appends raw UTF-8 bytes of heap string strPtr into dynamic byte buffer buf (+0 ptr, +4 len, +8 cap).
	{
		let t = c.add_type(&[T_I32, T_I32], &[]);
		let mut cb = CodeBuilder::new(2);
		let l_slen = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_cap = cb.add_local(T_I32);
		let l_need = cb.add_local(T_I32);
		let l_new_ptr = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_dst = cb.add_local(T_I32);

		cb.local_get(1).i32_load(4).local_tee(l_slen);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.op(OP_RETURN);
		cb.end();

		cb.local_get(0).i32_load(0).local_set(l_ptr);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(0).i32_load(8).local_set(l_cap);
		cb.local_get(l_len)
			.local_get(l_slen)
			.op(OP_I32_ADD)
			.local_tee(l_need);
		cb.local_get(l_cap).op(OP_I32_GT_U).if_(T_VOID);
		cb.local_get(l_cap).i32_const(32).op(OP_I32_LT_U).if_(T_VOID);
		cb.i32_const(32).local_set(l_cap);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_cap).local_get(l_need).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_cap).i32_const(1).op(OP_I32_SHL).local_set(l_cap);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_cap).call(c.fn_alloc).local_set(l_new_ptr);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_new_ptr)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(l_ptr)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_store8(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_ptr).if_(T_VOID);
		cb.local_get(l_ptr).call(c.fn_free);
		cb.end();
		cb.local_get(l_new_ptr).local_set(l_ptr);
		cb.local_get(0).local_get(l_ptr).i32_store(0);
		cb.local_get(0).local_get(l_cap).i32_store(8);
		cb.end();

		cb.local_get(l_ptr)
			.local_get(l_len)
			.op(OP_I32_ADD)
			.local_set(l_dst);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_dst)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(1)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_store8(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(0).local_get(l_need).i32_store(4);
		check_fn!(fn_js_buf_push_str, t, cb);
	}

	// fn_json_stringify_ex(holder: i64, keyPtr: i32, val: i64, depth: i32,
	//                      repKind: i32, repVal: i64, spacePtr: i32, buf: i32) -> i32 (1 = wrote, 0 = omitted/exc)
	{
		let t = c.add_type(
			&[T_I64, T_I32, T_I64, T_I32, T_I32, T_I64, T_I32, T_I32],
			&[T_I32],
		);
		let mut cb = CodeBuilder::new(8);
		let l_val = cb.add_local(T_I64);
		let l_tag = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_ep = cb.add_local(T_I32);
		let l_to_json = cb.add_local(T_I64);
		let l_saved_this = cb.add_local(T_I64);
		let l_first = cb.add_local(T_I32);
		let l_has_sp = cb.add_local(T_I32);
		let l_ev = cb.add_local(T_I64);
		let l_kptr = cb.add_local(T_I32);
		let l_wrote = cb.add_local(T_I32);
		let l_f = cb.add_local(T_F64);
		let l_j = cb.add_local(T_I32);
		let l_found = cb.add_local(T_I32);
		let l_mark = cb.add_local(T_I32);
		let l_sp_i = cb.add_local(T_I32);

		let emit_indent = |cb: &mut CodeBuilder, extra: i32, fn_push: u32, fn_push_str: u32| {
			cb.local_get(7).i32_const(10).call(fn_push);
			cb.i32_const(0).local_set(l_sp_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_sp_i)
				.local_get(3)
				.i32_const(extra)
				.op(OP_I32_ADD)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(7).local_get(6).call(fn_push_str);
			cb.local_get(l_sp_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_sp_i);
			cb.br(0);
			cb.end().end();
		};
		let fn_push = c.stdlib.fn_jp_buf_push;
		let fn_push_str = c.stdlib.fn_js_buf_push_str;

		cb.local_get(3).i32_const(JSON_MAX_DEPTH).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(7)
			.i32_const(c.str_null as i32)
			.call(fn_push_str);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();

		cb.local_get(2).local_set(l_val);
		// Step 1: check for .toJSON() on own + prototype chain (and Proxy)
		cb.local_get(l_val)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_val)
			.i32_const(c.stdlib.str_to_json as i32)
			.call(c.fn_obj_get)
			.local_tee(l_to_json)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(HDR_THIS_VAL).local_get(l_val).i64_store(0);
		cb.local_get(l_to_json)
			.i32_const(1)
			.local_get(1)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_val);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end().end().end();

		// Step 2: invoke replacer function(key, val) with this = holder
		cb.local_get(4).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
		cb.local_get(5)
			.i32_const(2)
			.local_get(1)
			.box_tag_from_payload(TAG_HI_STR)
			.local_get(l_val)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_val);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end().end();

		cb.local_get(l_val).extract_tag_hi().local_set(l_tag);
		cb.local_get(l_val).op(OP_I32_WRAP_I64).local_set(l_ptr);

		cb.local_get(l_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_EQ)
			.local_get(l_tag)
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag).i32_const(TAG_HI_NULL).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(7)
			.i32_const(c.str_null as i32)
			.call(fn_push_str);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag).i32_const(TAG_HI_BOOL).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(7)
			.i32_const(c.str_true as i32)
			.i32_const(c.str_false as i32)
			.local_get(l_ptr)
			.op(OP_SELECT)
			.call(fn_push_str);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag).i32_const(TAG_HI_STR).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(7)
			.local_get(l_ptr)
			.call(c.stdlib.fn_json_quote_str);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag).i32_const(TAG_HI_BIGINT).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(7)
			.local_get(l_val)
			.call(c.fn_to_str)
			.call(fn_push_str);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag)
			.i32_const(TAG_HI_ARRAYBUF)
			.op(OP_I32_EQ)
			.local_get(l_tag)
			.i32_const(TAG_HI_DOM)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(7)
			.i32_const(c.stdlib.str_empty_obj as i32)
			.call(fn_push_str);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();

		cb.local_get(6).i32_load(4).i32_const(0).op(OP_I32_GT_U).local_set(l_has_sp);

		// Circular reference check for Array / Object (prevents O(b^depth) OOM)
		let str_err_circ = c.intern_string("Converting circular structure to JSON");
		let seen_buf_addr = (c.intern_string(&"\0".repeat(136)) + 8) as i32;
		cb.local_get(l_tag)
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.local_get(l_tag)
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(0).local_set(l_j);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_j).local_get(3).op(OP_I32_GE_U).br_if(1);
		cb.i32_const(seen_buf_addr)
			.local_get(l_j)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(0)
			.local_get(l_ptr)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(str_err_circ as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_ev);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_ev).i64_store(0);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.br(0);
		cb.end().end();
		cb.i32_const(seen_buf_addr)
			.local_get(3)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_ptr)
			.i32_store(0);
		cb.end();

		// Array
		cb.local_get(l_tag).i32_const(TAG_HI_ARR).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.local_get(l_len).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(7).i32_const(b'[' as i32).call(fn_push);
		cb.local_get(7).i32_const(b']' as i32).call(fn_push);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(7).i32_const(b'[' as i32).call(fn_push);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_i).if_(T_VOID);
		cb.local_get(7).i32_const(b',' as i32).call(fn_push);
		cb.end();
		cb.local_get(l_has_sp).if_(T_VOID);
		emit_indent(&mut cb, 1, fn_push, fn_push_str);
		cb.end();
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_set(l_ev);
		// Avoid allocating index string when neither replacer nor toJSON can observe it
		cb.local_get(4)
			.i32_const(1)
			.op(OP_I32_EQ)
			.local_get(l_ev)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.call(c.fn_f64_to_str)
			.local_set(l_kptr);
		cb.else_();
		cb.i32_const(c.str_empty as i32).local_set(l_kptr);
		cb.end();
		cb.local_get(l_val)
			.local_get(l_kptr)
			.local_get(l_ev)
			.local_get(3)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(4)
			.local_get(5)
			.local_get(6)
			.local_get(7)
			.call(c.stdlib.fn_json_stringify_ex)
			.local_set(l_wrote);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_wrote).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(7)
			.i32_const(c.str_null as i32)
			.call(fn_push_str);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_has_sp).if_(T_VOID);
		emit_indent(&mut cb, 0, fn_push, fn_push_str);
		cb.end();
		cb.local_get(7).i32_const(b']' as i32).call(fn_push);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();

		// Object (HEAP_TAG_OBJ and HEAP_TAG_PROXY; other sub-tags serialize as "{}")
		cb.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_VOID);
		let l_ht = cb.add_local(T_I32);
		cb.local_get(l_ptr).i32_load(0).local_set(l_ht);
		cb.local_get(l_ht)
			.i32_const(HEAP_TAG_OBJ)
			.op(OP_I32_NE)
			.local_get(l_ht)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_NE)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(7)
			.i32_const(c.stdlib.str_empty_obj as i32)
			.call(fn_push_str);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ht)
			.i32_const(HEAP_TAG_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.else_();
		cb.i32_const(0).local_set(l_len);
		cb.i32_const(0).local_set(l_items);
		cb.end();
		cb.local_get(7).i32_const(b'{' as i32).call(fn_push);
		cb.i32_const(1).local_set(l_first);

		// Whitelist array mode (repKind == 2)
		cb.local_get(4).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(0).local_set(l_j);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_j)
			.local_get(5)
			.op(OP_I32_WRAP_I64)
			.i32_load(4)
			.op(OP_I32_GE_U)
			.br_if(1);
		cb.local_get(5)
			.op(OP_I32_WRAP_I64)
			.i32_load(12)
			.local_get(l_j)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.op(OP_I32_WRAP_I64)
			.local_set(l_kptr);
		cb.i32_const(0).local_set(l_found);
		cb.i64_const(VAL_UNDEF).local_set(l_ev);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(16)
			.op(OP_I32_MUL)
			.op(OP_I32_ADD)
			.local_tee(l_ep);
		cb.i32_load(0)
			.local_get(l_kptr)
			.call(c.fn_str_eq)
			.if_(T_VOID);
		cb.local_get(l_val)
			.local_get(l_kptr)
			.call(c.fn_obj_get)
			.local_set(l_ev);
		cb.i32_const(1).local_set(l_found);
		cb.br(2);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_found).if_(T_VOID);
		cb.local_get(7).i32_load(4).local_set(l_mark);
		cb.local_get(l_first).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(7).i32_const(b',' as i32).call(fn_push);
		cb.end();
		cb.local_get(l_has_sp).if_(T_VOID);
		emit_indent(&mut cb, 1, fn_push, fn_push_str);
		cb.end();
		cb.local_get(7)
			.local_get(l_kptr)
			.call(c.stdlib.fn_json_quote_str);
		cb.local_get(7).i32_const(b':' as i32).call(fn_push);
		cb.local_get(l_has_sp).if_(T_VOID);
		cb.local_get(7).i32_const(b' ' as i32).call(fn_push);
		cb.end();
		cb.local_get(l_val)
			.local_get(l_kptr)
			.local_get(l_ev)
			.local_get(3)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(4)
			.local_get(5)
			.local_get(6)
			.local_get(7)
			.call(c.stdlib.fn_json_stringify_ex)
			.local_set(l_wrote);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_wrote).if_(T_VOID);
		cb.i32_const(0).local_set(l_first);
		cb.else_();
		// Property omitted: roll back cursor to before key prefix
		cb.local_get(7).local_get(l_mark).i32_store(4);
		cb.end();
		cb.end();
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.br(0);
		cb.end().end();
		cb.else_();
		// Normal object iteration: use fn_obj_keys (skips __proto__/__super__, supports Proxy)
		// and fn_obj_get (invokes getters instead of leaking raw HEAP_TAG_ACCESSOR pointers).
		let l_karr = cb.add_local(T_I64);
		let l_klen = cb.add_local(T_I32);
		let l_kitems = cb.add_local(T_I32);
		cb.local_get(l_val)
			.call(c.stdlib.fn_obj_keys)
			.local_tee(l_karr)
			.op(OP_I32_WRAP_I64)
			.i32_load(4)
			.local_set(l_klen);
		cb.local_get(l_karr)
			.op(OP_I32_WRAP_I64)
			.i32_load(12)
			.local_set(l_kitems);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_klen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_kitems)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_to_str)
			.local_set(l_kptr);
		cb.local_get(l_val)
			.local_get(l_kptr)
			.call(c.fn_obj_get)
			.local_set(l_ev);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(7).i32_load(4).local_set(l_mark);
		cb.local_get(l_first).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(7).i32_const(b',' as i32).call(fn_push);
		cb.end();
		cb.local_get(l_has_sp).if_(T_VOID);
		emit_indent(&mut cb, 1, fn_push, fn_push_str);
		cb.end();
		cb.local_get(7)
			.local_get(l_kptr)
			.call(c.stdlib.fn_json_quote_str);
		cb.local_get(7).i32_const(b':' as i32).call(fn_push);
		cb.local_get(l_has_sp).if_(T_VOID);
		cb.local_get(7).i32_const(b' ' as i32).call(fn_push);
		cb.end();
		cb.local_get(l_val)
			.local_get(l_kptr)
			.local_get(l_ev)
			.local_get(3)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(4)
			.local_get(5)
			.local_get(6)
			.local_get(7)
			.call(c.stdlib.fn_json_stringify_ex)
			.local_set(l_wrote);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_wrote).if_(T_VOID);
		cb.i32_const(0).local_set(l_first);
		cb.else_();
		// Property omitted: roll back cursor to before key prefix
		cb.local_get(7).local_get(l_mark).i32_store(4);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.end();

		cb.local_get(l_first)
			.op(OP_I32_EQZ)
			.local_get(l_has_sp)
			.op(OP_I32_AND)
			.if_(T_VOID);
		emit_indent(&mut cb, 0, fn_push, fn_push_str);
		cb.end();
		cb.local_get(7).i32_const(b'}' as i32).call(fn_push);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();

		// TypedArray -> {"0":v0,...}
		cb.local_get(l_tag).i32_const(TAG_HI_TA).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_val)
			.local_get(3)
			.local_get(7)
			.call(c.stdlib.fn_json_stringify_rec);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();

		// Number
		cb.local_get(l_val).op(OP_F64_REINTERPRET_I64).local_set(l_f);
		cb.local_get(l_f)
			.local_get(l_f)
			.op(OP_F64_NE)
			.local_get(l_f)
			.local_get(l_f)
			.op(OP_F64_SUB)
			.f64_const(0.0)
			.op(OP_F64_NE)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(7)
			.i32_const(c.str_null as i32)
			.call(fn_push_str);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(7)
			.local_get(l_f)
			.call(c.fn_f64_to_str)
			.call(fn_push_str);
		cb.i32_const(1);
		check_fn!(fn_json_stringify_ex, t, cb);
	}

	// fn_json_stringify_full(val: i64, replacer: i64, space: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_rep_kind = cb.add_local(T_I32);
		let l_rep_val = cb.add_local(T_I64);
		let l_sp = cb.add_local(T_I32);
		let l_sp_tag = cb.add_local(T_I32);
		let l_n = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_j = cb.add_local(T_I32);
		let l_wl = cb.add_local(T_I64);
		let l_src_ptr = cb.add_local(T_I32);
		let l_src_len = cb.add_local(T_I32);
		let l_el = cb.add_local(T_I64);
		let l_el_tag = cb.add_local(T_I32);
		let l_kptr = cb.add_local(T_I32);
		let l_dup = cb.add_local(T_I32);
		let l_holder = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I32);

		// Build space string (number clamped 0..=10, string truncated to 10 bytes)
		cb.i32_const(c.str_empty as i32).local_set(l_sp);
		cb.local_get(2).extract_tag_hi().local_set(l_sp_tag);
		cb.local_get(l_sp_tag).i32_const(TAG_HI_STR).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(2).op(OP_I32_WRAP_I64).i32_load(4).local_tee(l_n);
		cb.i32_const(10).op(OP_I32_GT_U).if_(T_VOID);
		cb.i32_const(10).local_set(l_n);
		cb.end();
		cb.local_get(2)
			.op(OP_I32_WRAP_I64)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_n)
			.call(c.stdlib.fn_str_substr_raw)
			.local_set(l_sp);
		cb.else_();
		cb.local_get(l_sp_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_sp_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(2)
			.call(c.fn_to_f64)
			.call(c.fn_f64_to_i32)
			.local_set(l_n);
		cb.local_get(l_n).i32_const(10).op(OP_I32_GT_S).if_(T_VOID);
		cb.i32_const(10).local_set(l_n);
		cb.end();
		cb.local_get(l_n).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_n).op(OP_I32_GE_S).br_if(1);
		cb.local_get(l_sp)
			.i32_const(c.stdlib.str_space1 as i32)
			.call(c.fn_str_concat)
			.local_set(l_sp);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.end().end().end();

		// Normalize replacer (0=none, 1=function, 2=deduped string whitelist array)
		cb.i32_const(0).local_set(l_rep_kind);
		cb.i64_const(VAL_UNDEF).local_set(l_rep_val);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_rep_kind);
		cb.local_get(1).local_set(l_rep_val);
		cb.else_();
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(2).local_set(l_rep_kind);
		cb.local_get(1).op(OP_I32_WRAP_I64).local_tee(l_src_ptr);
		cb.i32_load(4).local_set(l_src_len);
		cb.local_get(l_src_len).call(c.fn_new_arr).local_set(l_wl);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_src_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_src_ptr)
			.i32_load(12)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.extract_tag_hi().local_set(l_el_tag);
		cb.local_get(l_el_tag)
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.local_get(l_el_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_el_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_el).call(c.fn_to_str).local_set(l_kptr);
		cb.i32_const(0).local_set(l_dup);
		cb.i32_const(0).local_set(l_j);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_j)
			.local_get(l_wl)
			.op(OP_I32_WRAP_I64)
			.i32_load(4)
			.op(OP_I32_GE_U)
			.br_if(1);
		cb.local_get(l_wl)
			.op(OP_I32_WRAP_I64)
			.i32_load(12)
			.local_get(l_j)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.op(OP_I32_WRAP_I64)
			.local_get(l_kptr)
			.call(c.fn_str_eq)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_dup);
		cb.br(2);
		cb.end();
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_dup).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_wl)
			.local_get(l_kptr)
			.box_tag_from_payload(TAG_HI_STR)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.end().end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_wl).local_set(l_rep_val);
		cb.end().end();

		let l_buf = cb.add_local(T_I32);
		let l_out_ptr = cb.add_local(T_I32);
		let l_out_len = cb.add_local(T_I32);
		cb.i32_const(16).call(c.fn_alloc).local_tee(l_buf);
		cb.i32_const(256).call(c.fn_alloc).i32_store(0);
		cb.local_get(l_buf).i32_const(0).i32_store(4);
		cb.local_get(l_buf).i32_const(256).i32_store(8);
		cb.local_get(l_buf).i32_const(0).i32_store(12);

		cb.i32_const(1).call(c.fn_new_obj).local_tee(l_holder);
		cb.i32_const(c.str_empty as i32)
			.local_get(0)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.local_get(l_holder)
			.i32_const(c.str_empty as i32)
			.local_get(0)
			.i32_const(0)
			.local_get(l_rep_kind)
			.local_get(l_rep_val)
			.local_get(l_sp)
			.local_get(l_buf)
			.call(c.stdlib.fn_json_stringify_ex)
			.local_set(l_res);
		cb.local_get(l_buf).i32_load(0).local_set(l_out_ptr);
		cb.local_get(l_buf).i32_load(4).local_set(l_out_len);
		cb.local_get(l_res).op(OP_I32_EQZ).if_(T_I64);
		cb.local_get(l_out_ptr).call(c.fn_free);
		cb.local_get(l_buf).call(c.fn_free);
		cb.i64_const(VAL_UNDEF);
		cb.else_();
		cb.local_get(l_out_len)
			.i32_const(8)
			.op(OP_I32_ADD)
			.call(c.fn_alloc)
			.local_tee(l_res);
		cb.i32_const(HEAP_TAG_STR).i32_store(0);
		cb.local_get(l_res).local_get(l_out_len).i32_store(4);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_out_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_res)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(l_out_ptr)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(0)
			.i32_store8(8);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out_ptr).call(c.fn_free);
		cb.local_get(l_buf).call(c.fn_free);
		cb.local_get(l_res).box_tag_from_payload(TAG_HI_STR);
		cb.end();
		check_fn!(fn_json_stringify_full, t, cb);
	}
}

/// Wave 2 item 9: new RegExp(pattern, flags), RegExp.prototype.exec with
/// stateful lastIndex for /g and /y (MDN: Global_Objects/RegExp/exec).
#[inline(never)]
fn emit_w2_regexp_ext_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_re_exec(rePtr: i32, strVal: i64) -> i64
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_pat = cb.add_local(T_I32);
		let l_flags = cb.add_local(T_I32);
		let l_str = cb.add_local(T_I32);
		let l_str_len = cb.add_local(T_I32);
		let l_start = cb.add_local(T_I32);
		let l_stateful = cb.add_local(T_I32);
		let l_st = cb.add_local(T_I32);
		let l_caps = cb.add_local(T_I32);
		let l_groups = cb.add_local(T_I32);
		let l_ok = cb.add_local(T_I32);
		let l_arr = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_cs = cb.add_local(T_I32);
		let l_ce = cb.add_local(T_I32);

		cb.local_get(0).i32_load(16).local_set(l_pat);
		cb.local_get(0).i32_load(24).local_tee(l_flags);
		cb.i32_const(RE_FLAG_G | RE_FLAG_Y)
			.op(OP_I32_AND)
			.local_set(l_stateful);
		cb.local_get(1).call(c.fn_to_str).local_tee(l_str);
		cb.i32_load(4).local_set(l_str_len);
		cb.i32_const(0).local_set(l_start);
		cb.local_get(l_stateful).if_(T_VOID);
		cb.local_get(0).i32_load(28).local_set(l_start);
		cb.local_get(l_start).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(0).local_set(l_start);
		cb.end();
		cb.local_get(l_start)
			.local_get(l_str)
			.call(c.fn_str_u16_len)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(0).i32_const(0).i32_store(28);
		cb.i64_const(VAL_NULL).op(OP_RETURN);
		cb.end();
		cb.local_get(l_str)
			.local_get(l_start)
			.call(c.fn_str_u16_to_byte)
			.local_set(l_start);
		cb.end();

		// Cache compiled regex bytecode on HEAP_TAG_REGEXP offset +4.
		cb.local_get(0).i32_load(4).local_tee(l_st);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_pat)
			.i32_load(4)
			.local_get(l_flags)
			.call(c.stdlib.fn_re_compile_buf)
			.local_tee(l_st);
		cb.local_get(0).local_get(l_st).i32_store(4);
		cb.end();
		cb.local_get(l_st).i32_load(20).local_set(l_groups);
		cb.local_get(l_groups)
			.i32_const(RE_MAX_GROUPS)
			.op(OP_I32_GT_S)
			.if_(T_VOID);
		cb.i32_const(RE_MAX_GROUPS).local_set(l_groups);
		cb.end();
		cb.i32_const(RE_MAX_GROUPS * 8)
			.call(c.fn_alloc)
			.local_set(l_caps);
		cb.local_get(l_flags)
			.i32_const(RE_FLAG_Y)
			.op(OP_I32_AND)
			.if_(T_I32);
		cb.local_get(l_st)
			.i32_load(8)
			.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_str)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_str_len)
			.local_get(l_start)
			.local_get(l_flags)
			.local_get(l_caps)
			.local_get(l_groups)
			.i32_const(1)
			.op(OP_I32_SHL)
			.i32_const(0)
			.call(c.stdlib.fn_re_vm_run);
		cb.else_();
		cb.local_get(l_st)
			.i32_load(8)
			.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_str)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_str_len)
			.local_get(l_start)
			.local_get(l_flags)
			.local_get(l_caps)
			.local_get(l_groups)
			.i32_const(1)
			.op(OP_I32_SHL)
			.call(c.stdlib.fn_re_vm_search);
		cb.end();
		cb.local_set(l_ok);
		cb.local_get(l_ok).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_stateful).if_(T_VOID);
		cb.local_get(0).i32_const(0).i32_store(28);
		cb.end();
		cb.local_get(l_caps).call(c.fn_free);
		cb.i64_const(VAL_NULL).op(OP_RETURN);
		cb.end();

		cb.local_get(l_stateful).if_(T_VOID);
		cb.local_get(0)
			.local_get(l_str)
			.local_get(l_caps)
			.i32_load(4)
			.call(c.fn_str_byte_to_u16)
			.i32_store(28);
		cb.end();

		// HEAP_TAG_MATCH_ARR (32B): +0 tag, +4 len, +8 cap, +12 items, +16 index, +20 input, +24 groups(i64)
		let l_gnames = cb.add_local(T_I32);
		let l_gobj = cb.add_local(T_I64);
		let l_nstart = cb.add_local(T_I32);
		let l_nlen = cb.add_local(T_I32);
		cb.i32_const(32).call(c.fn_alloc).local_set(l_arr);
		cb.local_get(l_groups)
			.i32_const(3)
			.op(OP_I32_SHL)
			.call(c.fn_alloc)
			.local_set(l_items);
		cb.local_get(l_arr).i32_const(HEAP_TAG_MATCH_ARR).i32_store(0);
		cb.local_get(l_arr).local_get(l_groups).i32_store(4);
		cb.local_get(l_arr).local_get(l_groups).i32_store(8);
		cb.local_get(l_arr).local_get(l_items).i32_store(12);
		cb.local_get(l_arr)
			.local_get(l_str)
			.local_get(l_caps)
			.i32_load(0)
			.call(c.fn_str_byte_to_u16)
			.i32_store(16);
		cb.local_get(l_arr).local_get(l_str).i32_store(20);
		cb.local_get(l_arr).i64_const(VAL_UNDEF).i64_store(24);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_groups).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_caps)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(0)
			.local_set(l_cs);
		cb.local_get(l_caps)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(4)
			.local_set(l_ce);
		cb.local_get(l_cs)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.local_get(l_ce)
			.local_get(l_cs)
			.op(OP_I32_LT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_const(VAL_UNDEF)
			.i64_store(0);
		cb.else_();
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_str)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_cs)
			.op(OP_I32_ADD)
			.local_get(l_ce)
			.local_get(l_cs)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_str_substr_raw)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_store(0);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		// Populate match.groups if regex had named capturing groups (?<name>...)
		cb.local_get(l_st).i32_load(28).local_tee(l_gnames);
		cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
		cb.i32_const(4).call(c.fn_new_obj).local_set(l_gobj);
		cb.i32_const(1).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_groups).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_gnames)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(4)
			.local_tee(l_nlen);
		cb.i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
		cb.local_get(l_gnames)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(0)
			.local_set(l_nstart);
		cb.local_get(l_gobj)
			.local_get(l_st)
			.i32_load(0)
			.local_get(l_nstart)
			.op(OP_I32_ADD)
			.local_get(l_nlen)
			.call(c.stdlib.fn_str_substr_raw)
			.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_arr).local_get(l_gobj).i64_store(24);
		cb.end();
		cb.local_get(l_caps).call(c.fn_free);
		cb.local_get(l_arr).box_tag_from_payload(TAG_HI_ARR);
		check_fn!(fn_re_exec, t, cb);
	}

	// fn_re_construct(pattern: i64, flags: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_pat = cb.add_local(T_I32);
		let l_flags_str = cb.add_local(T_I32);
		let l_mask = cb.add_local(T_I32);
		let l_flen = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);

		cb.i32_const(c.str_empty as i32).local_set(l_pat);
		cb.i32_const(c.str_empty as i32).local_set(l_flags_str);
		cb.local_get(0)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_REGEXP)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(16).local_set(l_pat);
		cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(20).local_set(l_flags_str);
		cb.else_();
		cb.local_get(0).call(c.fn_to_str).local_set(l_pat);
		cb.end();
		cb.else_();
		cb.local_get(0)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(0).call(c.fn_to_str).local_set(l_pat);
		cb.end().end();

		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(1).call(c.fn_to_str).local_set(l_flags_str);
		cb.end();

		cb.i32_const(0).local_set(l_mask);
		cb.local_get(l_flags_str).i32_load(4).local_set(l_flen);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_flen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_flags_str)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.local_set(l_ch);
		cb.local_get(l_ch).i32_const(b'g' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_mask).i32_const(RE_FLAG_G).op(OP_I32_OR).local_set(l_mask);
		cb.end();
		cb.local_get(l_ch).i32_const(b'i' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_mask).i32_const(RE_FLAG_I).op(OP_I32_OR).local_set(l_mask);
		cb.end();
		cb.local_get(l_ch).i32_const(b'm' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_mask).i32_const(RE_FLAG_M).op(OP_I32_OR).local_set(l_mask);
		cb.end();
		cb.local_get(l_ch).i32_const(b's' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_mask).i32_const(RE_FLAG_S).op(OP_I32_OR).local_set(l_mask);
		cb.end();
		cb.local_get(l_ch).i32_const(b'y' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_mask).i32_const(RE_FLAG_Y).op(OP_I32_OR).local_set(l_mask);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		// Validate syntax and flags before allocating RegExp object; throw SyntaxError on invalid input.
		let str_re_err_pfx = c.intern_string("Invalid regular expression: /");
		let str_re_err_sep = c.intern_string("/");
		cb.local_get(l_pat)
			.local_get(l_flags_str)
			.call(c.stdlib.fn_re_validate_syntax)
			.if_(T_VOID);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL)
			.i32_const(BUILTIN_SLOT_SYNTAX_ERROR)
			.i32_const(str_re_err_pfx as i32)
			.local_get(l_pat)
			.call(c.fn_str_concat)
			.i32_const(str_re_err_sep as i32)
			.call(c.fn_str_concat)
			.local_get(l_flags_str)
			.call(c.fn_str_concat)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();

		cb.local_get(l_pat)
			.local_get(l_flags_str)
			.local_get(l_mask)
			.call(c.stdlib.fn_new_regexp);
		check_fn!(fn_re_construct, t, cb);
	}

	// fn_get_ctor_regexp() -> i64
	{
		let t = c.add_type(&[], &[T_I64]);
		let mut cb = CodeBuilder::new(0);
		let l_slot = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		cb.call(c.stdlib.fn_get_builtins_table)
			.i32_const(BUILTIN_SLOT_REGEXP * 4)
			.op(OP_I32_ADD)
			.local_tee(l_slot);
		cb.i32_load(0).local_tee(l_ptr);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const((c.stdlib_table_base + STDLIB_WRAP_REGEXP_CTOR) as i32)
			.i32_const(0)
			.call(c.fn_new_closure)
			.op(OP_I32_WRAP_I64)
			.local_set(l_ptr);
		cb.local_get(l_slot).local_get(l_ptr).i32_store(0);
		cb.end();
		cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
		check_fn!(fn_get_ctor_regexp, t, cb);
	}
}

/// Unwrap a `HEAP_TAG_PROXY` chain (up to 16 hops) on `arr_param` (i64).
/// If the target has `TAG_HI_ARR`, stores its heap pointer in `l_ptr` (i32).
/// Otherwise executes `on_not_arr` (which must return from the function) so
/// non-array or Proxy receivers never read arbitrary memory as `HEAP_TAG_ARR`.
fn emit_unwrap_arr_or_return(
	cb: &mut CodeBuilder,
	arr_param: u32,
	l_ptr: u32,
	on_not_arr: impl FnOnce(&mut CodeBuilder),
) {
	let l_cur = cb.add_local(T_I64);
	let l_hops = cb.add_local(T_I32);
	cb.local_get(arr_param).local_set(l_cur);
	cb.local_get(l_cur)
		.extract_tag_hi()
		.i32_const(TAG_HI_ARR)
		.op(OP_I32_NE)
		.if_(T_VOID);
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
	cb.local_get(l_hops)
		.i32_const(1)
		.op(OP_I32_ADD)
		.local_set(l_hops);
	cb.br(0);
	cb.end().end();
	cb.local_get(l_cur)
		.extract_tag_hi()
		.i32_const(TAG_HI_ARR)
		.op(OP_I32_NE)
		.if_(T_VOID);
	on_not_arr(cb);
	cb.end();
	cb.end();
	cb.local_get(l_cur).op(OP_I32_WRAP_I64).local_set(l_ptr);
}

/// Wave 2 item 6 (part A): JS truthiness, strict equality, and Array HOFs
/// (MDN: Global_Objects/Array).
#[inline(never)]
fn emit_w2_array_hof_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_is_truthy(v: i64) -> i32
	{
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_tag = cb.add_local(T_I32);
		let l_f = cb.add_local(T_F64);
		cb.local_get(0).extract_tag_hi().local_set(l_tag);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_EQ)
			.local_get(l_tag)
			.i32_const(TAG_HI_NULL)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag).i32_const(TAG_HI_BOOL).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0).op(OP_I32_WRAP_I64).op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag).i32_const(TAG_HI_STR).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0)
			.op(OP_I32_WRAP_I64)
			.i32_load(4)
			.i32_const(0)
			.op(OP_I32_GT_U)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag)
			.i32_const(TAG_HI_BIGINT)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0)
			.op(OP_I32_WRAP_I64)
			.i64_load(8)
			.op(OP_I64_EQZ)
			.op(OP_I32_EQZ)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(0).op(OP_F64_REINTERPRET_I64).local_set(l_f);
		cb.local_get(l_f)
			.f64_const(0.0)
			.op(OP_F64_NE)
			.local_get(l_f)
			.local_get(l_f)
			.op(OP_F64_EQ)
			.op(OP_I32_AND)
			.op(OP_RETURN);
		cb.end();
		cb.i32_const(1);
		check_fn!(fn_is_truthy, t, cb);
	}

	// fn_strict_eq(a: i64, b: i64) -> i32 (NaN !== NaN, -0 === +0)
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_ta = cb.add_local(T_I32);
		let l_tb = cb.add_local(T_I32);
		cb.local_get(0).extract_tag_hi().local_set(l_ta);
		cb.local_get(1).extract_tag_hi().local_set(l_tb);
		cb.local_get(l_ta)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_ta)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.local_get(l_tb)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_tb)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(0)
			.op(OP_F64_REINTERPRET_I64)
			.local_get(1)
			.op(OP_F64_REINTERPRET_I64)
			.op(OP_F64_EQ)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(0).local_get(1).op(OP_I64_EQ).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ta)
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.local_get(l_tb)
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(0)
			.op(OP_I32_WRAP_I64)
			.local_get(1)
			.op(OP_I32_WRAP_I64)
			.call(c.fn_str_eq)
			.op(OP_RETURN);
		cb.end();
		cb.i32_const(0);
		check_fn!(fn_strict_eq, t, cb);
	}

	// fn_arr_norm_idx(len: i32, idxVal: i64) -> i32 (relative index clamped to [0, len])
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_idx = cb.add_local(T_I32);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_idx);
		cb.local_get(l_idx).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(0).local_get(l_idx).op(OP_I32_ADD).local_set(l_idx);
		cb.local_get(l_idx).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(0).local_set(l_idx);
		cb.end();
		cb.else_();
		cb.local_get(l_idx).local_get(0).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(0).local_set(l_idx);
		cb.end().end();
		cb.local_get(l_idx);
		check_fn!(fn_arr_norm_idx, t, cb);
	}

	// fn_arr_map(arr: i64, cb: i64, thisArg: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I64);
		let l_i = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		// Allow TAG_HI_CLOSURE and callable Proxy (TAG_HI_OBJ + HEAP_TAG_PROXY)
		let l_cb_tag = cb.add_local(T_I32);
		cb.local_get(1).extract_tag_hi().local_tee(l_cb_tag);
		cb.i32_const(TAG_HI_CLOSURE).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_cb_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_I32);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_EQ);
		cb.else_().i32_const(0).end();
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL)
			.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(c.stdlib.str_err_not_fn as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.end();
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(0).call(c.fn_new_arr).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.local_get(l_len).call(c.fn_new_arr).local_set(l_out);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		let l_el = cb.add_local(T_I64);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE).op(OP_I64_EQ).if_(T_VOID);
		cb.local_get(l_out)
			.i64_const(VAL_HOLE)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.else_();
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(l_el)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.local_get(l_out).op(OP_RETURN);
		cb.end();
		cb.local_get(l_out)
			.local_get(l_res)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out);
		check_fn!(fn_arr_map, t, cb);
	}

	// fn_arr_filter(arr: i64, cb: i64, thisArg: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I64);
		let l_i = cb.add_local(T_I32);
		let l_el = cb.add_local(T_I64);
		let l_saved_this = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		// Allow TAG_HI_CLOSURE and callable Proxy (TAG_HI_OBJ + HEAP_TAG_PROXY)
		let l_cb_tag = cb.add_local(T_I32);
		cb.local_get(1).extract_tag_hi().local_tee(l_cb_tag);
		cb.i32_const(TAG_HI_CLOSURE).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_cb_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_I32);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_EQ);
		cb.else_().i32_const(0).end();
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL)
			.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(c.stdlib.str_err_not_fn as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.end();
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(0).call(c.fn_new_arr).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(4).call(c.fn_new_arr).local_set(l_out);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(l_el)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.local_get(l_out).op(OP_RETURN);
		cb.end();
		cb.local_get(l_res)
			.call(c.stdlib.fn_is_truthy)
			.if_(T_VOID);
		cb.local_get(l_out)
			.local_get(l_el)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.end();
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out);
		check_fn!(fn_arr_filter, t, cb);
	}

	// fn_arr_foreach(arr: i64, cb: i64, thisArg: i64) -> void
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		// Allow TAG_HI_CLOSURE and callable Proxy (TAG_HI_OBJ + HEAP_TAG_PROXY)
		let l_cb_tag = cb.add_local(T_I32);
		cb.local_get(1).extract_tag_hi().local_tee(l_cb_tag);
		cb.i32_const(TAG_HI_CLOSURE).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_cb_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_I32);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_EQ);
		cb.else_().i32_const(0).end();
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL)
			.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(c.stdlib.str_err_not_fn as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.i64_store(0);
		cb.op(OP_RETURN);
		cb.end();
		cb.end();
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		let l_el = cb.add_local(T_I64);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(l_el)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.op(OP_DROP);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.op(OP_RETURN);
		cb.end();
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		check_fn!(fn_arr_foreach, t, cb);
	}

	// fn_arr_every(arr: i64, cb: i64, thisArg: i64) -> i32
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(1).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		let l_el = cb.add_local(T_I64);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(l_el)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_res)
			.call(c.stdlib.fn_is_truthy)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(1);
		check_fn!(fn_arr_every, t, cb);
	}

	// fn_arr_some(arr: i64, cb: i64, thisArg: i64) -> i32
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(0).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		let l_el = cb.add_local(T_I64);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(l_el)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_res)
			.call(c.stdlib.fn_is_truthy)
			.if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(0);
		check_fn!(fn_arr_some, t, cb);
	}

	// fn_arr_find(arr: i64, cb: i64, thisArg: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_idx = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		});
		cb.local_get(0)
			.local_get(1)
			.local_get(2)
			.call(c.stdlib.fn_arr_find_index)
			.local_tee(l_idx);
		cb.i32_const(0).op(OP_I32_LT_S).if_(T_I64);
		cb.i64_const(VAL_UNDEF);
		cb.else_();
		cb.local_get(l_ptr)
			.i32_load(12)
			.local_get(l_idx)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0);
		cb.end();
		check_fn!(fn_arr_find, t, cb);
	}

	// fn_arr_find_index(arr: i64, cb: i64, thisArg: i64) -> i32
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(-1).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(-1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_res)
			.call(c.stdlib.fn_is_truthy)
			.if_(T_VOID);
		cb.local_get(l_i).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(-1);
		check_fn!(fn_arr_find_index, t, cb);
	}

	// fn_arr_find_last(arr: i64, cb: i64, thisArg: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_idx = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		});
		cb.local_get(0)
			.local_get(1)
			.local_get(2)
			.call(c.stdlib.fn_arr_find_last_index)
			.local_tee(l_idx);
		cb.i32_const(0).op(OP_I32_LT_S).if_(T_I64);
		cb.i64_const(VAL_UNDEF);
		cb.else_();
		cb.local_get(l_ptr)
			.i32_load(12)
			.local_get(l_idx)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0);
		cb.end();
		check_fn!(fn_arr_find_last, t, cb);
	}

	// fn_arr_find_last_index(arr: i64, cb: i64, thisArg: i64) -> i32
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(-1).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).i32_const(0).op(OP_I32_LT_S).br_if(1);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(-1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_res)
			.call(c.stdlib.fn_is_truthy)
			.if_(T_VOID);
		cb.local_get(l_i).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(-1);
		check_fn!(fn_arr_find_last_index, t, cb);
	}

	// fn_arr_reduce(arr: i64, cb: i64, hasInit: i32, init: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(4);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_acc = cb.add_local(T_I64);
		let l_saved_this = cb.add_local(T_I64);
		let l_err = cb.add_local(T_I64);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.local_get(2).if_(T_VOID);
			cb.local_get(3).op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		let l_el = cb.add_local(T_I64);
		cb.local_get(2).if_(T_VOID);
		cb.local_get(3).local_set(l_acc);
		cb.i32_const(0).local_set(l_i);
		cb.else_();
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE).op(OP_I64_EQ).op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(c.stdlib.str_reduce_empty as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_el).local_set(l_acc);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.end();
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
		cb.local_get(1)
			.i32_const(4)
			.local_get(l_acc)
			.local_get(l_el)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_acc);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_acc);
		check_fn!(fn_arr_reduce, t, cb);
	}

	// fn_arr_reduce_right(arr: i64, cb: i64, hasInit: i32, init: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(4);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_acc = cb.add_local(T_I64);
		let l_saved_this = cb.add_local(T_I64);
		let l_err = cb.add_local(T_I64);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.local_get(2).if_(T_VOID);
			cb.local_get(3).op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		let l_el = cb.add_local(T_I64);
		cb.local_get(2).if_(T_VOID);
		cb.local_get(3).local_set(l_acc);
		cb.local_get(l_len).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.else_();
		cb.local_get(l_len).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).i32_const(0).op(OP_I32_LT_S).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE).op(OP_I64_EQ).op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_i).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_i).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(c.stdlib.str_reduce_empty as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_el).local_set(l_acc);
		cb.local_get(l_i).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.end();
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).i32_const(0).op(OP_I32_LT_S).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.i64_const(VAL_HOLE)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
		cb.local_get(1)
			.i32_const(4)
			.local_get(l_acc)
			.local_get(l_el)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_acc);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_acc);
		check_fn!(fn_arr_reduce_right, t, cb);
	}
}

/// Wave 2 item 6 (part B): Array mutators, search, flat, stable sort, Array.from.
#[inline(never)]
fn emit_w2_array_mut_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_arr_includes(arr: i64, search: i64, fromVal: i64) -> i32 (SameValueZero)
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(0).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(0).local_set(l_i);
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_len)
			.local_get(2)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_i);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_get(1)
			.call(c.stdlib.fn_map_key_eq)
			.if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(0);
		check_fn!(fn_arr_includes, t, cb);
	}

	// fn_arr_index_of(arr: i64, search: i64, fromVal: i64) -> i32 (strict ===)
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(-1).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(0).local_set(l_i);
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_len)
			.local_get(2)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_i);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_get(1)
			.call(c.stdlib.fn_strict_eq)
			.if_(T_VOID);
		cb.local_get(l_i).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(-1);
		check_fn!(fn_arr_index_of, t, cb);
	}

	// fn_arr_last_index_of(arr: i64, search: i64, fromVal: i64, hasFrom: i32) -> i32
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64, T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(4);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(-1).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len).op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(-1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.local_get(3).if_(T_VOID);
		cb.local_get(2).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_i);
		cb.local_get(l_i).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(l_len).local_get(l_i).op(OP_I32_ADD).local_set(l_i);
		cb.else_();
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_S).if_(T_VOID);
		cb.local_get(l_len).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.end().end();
		cb.else_();
		cb.local_get(l_len).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).i32_const(0).op(OP_I32_LT_S).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_get(1)
			.call(c.stdlib.fn_strict_eq)
			.if_(T_VOID);
		cb.local_get(l_i).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(-1);
		check_fn!(fn_arr_last_index_of, t, cb);
	}

	// fn_arr_at(arr: i64, idxVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_idx = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_idx);
		cb.local_get(l_idx).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(l_len).local_get(l_idx).op(OP_I32_ADD).local_set(l_idx);
		cb.end();
		cb.local_get(l_idx)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.local_get(l_idx)
			.local_get(l_len)
			.op(OP_I32_GE_S)
			.op(OP_I32_OR)
			.if_(T_I64);
		cb.i64_const(VAL_UNDEF);
		cb.else_();
		let l_av = cb.add_local(T_I64);
		cb.local_get(l_ptr)
			.i32_load(12)
			.local_get(l_idx)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_av);
		cb.i64_const(VAL_HOLE).op(OP_I64_EQ).if_(T_I64);
		cb.i64_const(VAL_UNDEF);
		cb.else_();
		cb.local_get(l_av);
		cb.end();
		cb.end();
		check_fn!(fn_arr_at, t, cb);
	}

	// fn_arr_shift(arr: i64) -> i64
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_first = cb.add_local(T_I64);
		let l_i = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_tee(l_len);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_tee(l_items);
		cb.i64_load(0).local_set(l_first);
		cb.i32_const(1).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(1)
			.op(OP_I32_SUB)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_ptr)
			.local_get(l_len)
			.i32_const(1)
			.op(OP_I32_SUB)
			.i32_store(4);
		cb.local_get(l_first)
			.i64_const(VAL_HOLE)
			.op(OP_I64_EQ)
			.if_(T_I64);
		cb.i64_const(VAL_UNDEF);
		cb.else_();
		cb.local_get(l_first);
		cb.end();
		check_fn!(fn_arr_shift, t, cb);
	}

	// fn_arr_unshift_one(arr: i64, val: i64) -> i32 (new length)
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_ptr = cb.add_local(T_I32);
		let l_old_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(0).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_old_len);
		cb.local_get(l_ptr)
			.box_tag_from_payload(TAG_HI_ARR)
			.i64_const(VAL_UNDEF)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.local_get(l_old_len).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_items)
			.local_get(l_i)
			.i32_const(1)
			.op(OP_I32_SUB)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_SUB).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_items).local_get(1).i64_store(0);
		cb.local_get(l_old_len).i32_const(1).op(OP_I32_ADD);
		check_fn!(fn_arr_unshift_one, t, cb);
	}

	// fn_arr_reverse(arr: i64) -> i64
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_ptr = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_lo = cb.add_local(T_I32);
		let l_hi = cb.add_local(T_I32);
		let l_tmp = cb.add_local(T_I64);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.local_get(0).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(0).local_set(l_lo);
		cb.local_get(l_ptr).i32_load(4).i32_const(1).op(OP_I32_SUB).local_set(l_hi);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_lo).local_get(l_hi).op(OP_I32_GE_S).br_if(1);
		cb.local_get(l_items)
			.local_get(l_lo)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_set(l_tmp);
		cb.local_get(l_items)
			.local_get(l_lo)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_items)
			.local_get(l_hi)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_items)
			.local_get(l_hi)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_tmp)
			.i64_store(0);
		cb.local_get(l_lo).i32_const(1).op(OP_I32_ADD).local_set(l_lo);
		cb.local_get(l_hi).i32_const(1).op(OP_I32_SUB).local_set(l_hi);
		cb.br(0);
		cb.end().end();
		cb.local_get(0);
		check_fn!(fn_arr_reverse, t, cb);
	}

	// fn_arr_fill(arr: i64, val: i64, startVal: i64, endVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(4);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_s = cb.add_local(T_I32);
		let l_e = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.local_get(0).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(0).local_set(l_s);
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_len)
			.local_get(2)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_s);
		cb.end();
		cb.local_get(l_len).local_set(l_e);
		cb.local_get(3)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_len)
			.local_get(3)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_e);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_s).local_get(l_e).op(OP_I32_GE_S).br_if(1);
		cb.local_get(l_items)
			.local_get(l_s)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(1)
			.i64_store(0);
		cb.local_get(l_s).i32_const(1).op(OP_I32_ADD).local_set(l_s);
		cb.br(0);
		cb.end().end();
		cb.local_get(0);
		check_fn!(fn_arr_fill, t, cb);
	}

	// fn_arr_copy_within(arr: i64, targetVal: i64, startVal: i64, endVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(4);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_to = cb.add_local(T_I32);
		let l_from = cb.add_local(T_I32);
		let l_fin = cb.add_local(T_I32);
		let l_cnt = cb.add_local(T_I32);
		let l_dir = cb.add_local(T_I32);
		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.local_get(0).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.local_get(l_len)
			.local_get(1)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_to);
		cb.i32_const(0).local_set(l_from);
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_len)
			.local_get(2)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_from);
		cb.end();
		cb.local_get(l_len).local_set(l_fin);
		cb.local_get(3)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_len)
			.local_get(3)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_fin);
		cb.end();
		cb.local_get(l_fin).local_get(l_from).op(OP_I32_SUB).local_set(l_cnt);
		cb.local_get(l_len).local_get(l_to).op(OP_I32_SUB).local_get(l_cnt).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(l_len).local_get(l_to).op(OP_I32_SUB).local_set(l_cnt);
		cb.end();
		cb.local_get(l_cnt).i32_const(0).op(OP_I32_LE_S).if_(T_VOID);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.i32_const(1).local_set(l_dir);
		// Overlap: copy backwards when from < to && to < from + count
		cb.local_get(l_from)
			.local_get(l_to)
			.op(OP_I32_LT_S)
			.local_get(l_to)
			.local_get(l_from)
			.local_get(l_cnt)
			.op(OP_I32_ADD)
			.op(OP_I32_LT_S)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(-1).local_set(l_dir);
		cb.local_get(l_from)
			.local_get(l_cnt)
			.op(OP_I32_ADD)
			.i32_const(1)
			.op(OP_I32_SUB)
			.local_set(l_from);
		cb.local_get(l_to)
			.local_get(l_cnt)
			.op(OP_I32_ADD)
			.i32_const(1)
			.op(OP_I32_SUB)
			.local_set(l_to);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_cnt).i32_const(0).op(OP_I32_LE_S).br_if(1);
		cb.local_get(l_items)
			.local_get(l_to)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_items)
			.local_get(l_from)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_from).local_get(l_dir).op(OP_I32_ADD).local_set(l_from);
		cb.local_get(l_to).local_get(l_dir).op(OP_I32_ADD).local_set(l_to);
		cb.local_get(l_cnt).i32_const(1).op(OP_I32_SUB).local_set(l_cnt);
		cb.br(0);
		cb.end().end();
		cb.local_get(0);
		check_fn!(fn_arr_copy_within, t, cb);
	}

	// fn_arr_concat_one(outArr: i64, item: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_src = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(1).op(OP_I32_WRAP_I64).local_tee(l_src);
		cb.i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_src)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_src).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_src).i32_load(12).local_set(l_items);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0)
			.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.else_();
		cb.local_get(0)
			.local_get(1)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.end();
		cb.local_get(0);
		check_fn!(fn_arr_concat_one, t, cb);
	}

	// fn_arr_splice(arr: i64, startVal: i64, delCountVal: i64, hasDel: i32, insertArr: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64, T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(5);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_start = cb.add_local(T_I32);
		let l_del = cb.add_local(T_I32);
		let l_ins_len = cb.add_local(T_I32);
		let l_ins_items = cb.add_local(T_I32);
		let l_removed = cb.add_local(T_I64);
		let l_tail_len = cb.add_local(T_I32);
		let l_tail = cb.add_local(T_I64);
		let l_i = cb.add_local(T_I32);

		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(0).call(c.fn_new_arr).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.local_get(l_len)
			.local_get(1)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_start);
		cb.local_get(3).if_(T_VOID);
		cb.local_get(2).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_del);
		cb.local_get(l_del).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(0).local_set(l_del);
		cb.end();
		cb.local_get(l_del)
			.local_get(l_len)
			.local_get(l_start)
			.op(OP_I32_SUB)
			.op(OP_I32_GT_S)
			.if_(T_VOID);
		cb.local_get(l_len).local_get(l_start).op(OP_I32_SUB).local_set(l_del);
		cb.end();
		cb.else_();
		cb.local_get(l_len).local_get(l_start).op(OP_I32_SUB).local_set(l_del);
		cb.end();

		cb.local_get(l_del).call(c.fn_new_arr).local_set(l_removed);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_del).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_removed)
			.local_get(l_items)
			.local_get(l_start)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		cb.local_get(l_len)
			.local_get(l_start)
			.op(OP_I32_SUB)
			.local_get(l_del)
			.op(OP_I32_SUB)
			.local_set(l_tail_len);
		cb.local_get(l_tail_len).call(c.fn_new_arr).local_set(l_tail);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_tail_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_tail)
			.local_get(l_items)
			.local_get(l_start)
			.local_get(l_del)
			.op(OP_I32_ADD)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		// Truncate arr to start, append insertArr, append tail
		cb.local_get(l_ptr).local_get(l_start).i32_store(4);
		cb.local_get(4)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(4).op(OP_I32_WRAP_I64).i32_load(4).local_set(l_ins_len);
		cb.local_get(4).op(OP_I32_WRAP_I64).i32_load(12).local_set(l_ins_items);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_ins_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_ptr)
			.box_tag_from_payload(TAG_HI_ARR)
			.local_get(l_ins_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.end();

		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_tail_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_ptr)
			.box_tag_from_payload(TAG_HI_ARR)
			.local_get(l_tail)
			.op(OP_I32_WRAP_I64)
			.i32_load(12)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_removed);
		check_fn!(fn_arr_splice, t, cb);
	}

	// fn_arr_flat(arr: i64, depthVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_depth = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I64);
		let l_i = cb.add_local(T_I32);
		let l_el = cb.add_local(T_I64);
		let l_sub = cb.add_local(T_I64);
		let l_slen = cb.add_local(T_I32);
		let l_sitems = cb.add_local(T_I32);
		let l_j = cb.add_local(T_I32);

		cb.i32_const(1).local_set(l_depth);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(1)
			.call(c.fn_to_f64)
			.call(c.fn_f64_to_i32)
			.local_set(l_depth);
		cb.local_get(l_depth).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(0).local_set(l_depth);
		cb.end();
		cb.local_get(1)
			.call(c.fn_to_f64)
			.f64_const(1000.0)
			.op(OP_F64_GT)
			.if_(T_VOID);
		cb.i32_const(64).local_set(l_depth);
		cb.end().end();

		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.i32_const(0).call(c.fn_new_arr).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.local_get(l_len).call(c.fn_new_arr).local_set(l_out);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_set(l_el);
		cb.local_get(l_depth)
			.i32_const(0)
			.op(OP_I32_GT_S)
			.local_get(l_el)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_el)
			.local_get(l_depth)
			.i32_const(1)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.stdlib.fn_arr_flat)
			.local_set(l_sub);
		cb.local_get(l_sub).op(OP_I32_WRAP_I64).i32_load(4).local_set(l_slen);
		cb.local_get(l_sub).op(OP_I32_WRAP_I64).i32_load(12).local_set(l_sitems);
		cb.i32_const(0).local_set(l_j);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_j).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_sitems)
			.local_get(l_j)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.br(0);
		cb.end().end();
		cb.else_();
		cb.local_get(l_out)
			.local_get(l_el)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out);
		check_fn!(fn_arr_flat, t, cb);
	}

	// fn_arr_flat_map(arr: i64, cb: i64, thisArg: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		cb.local_get(0)
			.local_get(1)
			.local_get(2)
			.call(c.stdlib.fn_arr_map)
			.f64_const(1.0)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.stdlib.fn_arr_flat);
		check_fn!(fn_arr_flat_map, t, cb);
	}

	// fn_arr_sort_cmp(a: i64, b: i64, cmp: i64) -> f64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_F64]);
		let mut cb = CodeBuilder::new(3);
		let l_sa = cb.add_local(T_I32);
		let l_sb = cb.add_local(T_I32);
		let l_la = cb.add_local(T_I32);
		let l_lb = cb.add_local(T_I32);
		let l_min = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_ca = cb.add_local(T_I32);
		let l_cb = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
		cb.local_get(2)
			.i32_const(2)
			.local_get(0)
			.local_get(1)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.local_get(l_res).call(c.fn_to_f64).op(OP_RETURN);
		cb.end();

		// Default lexicographical UTF-8 / UTF-16 code unit order
		cb.local_get(0).call(c.fn_to_str).local_tee(l_sa).i32_load(4).local_set(l_la);
		cb.local_get(1).call(c.fn_to_str).local_tee(l_sb).i32_load(4).local_set(l_lb);
		cb.local_get(l_la)
			.local_get(l_lb)
			.local_get(l_la)
			.local_get(l_lb)
			.op(OP_I32_LT_U)
			.op(OP_SELECT)
			.local_set(l_min);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_min).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_sa).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ca);
		cb.local_get(l_sb).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_cb);
		cb.local_get(l_ca).local_get(l_cb).op(OP_I32_LT_U).if_(T_VOID);
		cb.f64_const(-1.0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ca).local_get(l_cb).op(OP_I32_GT_U).if_(T_VOID);
		cb.f64_const(1.0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_la).local_get(l_lb).op(OP_I32_LT_U).if_(T_F64);
		cb.f64_const(-1.0);
		cb.else_();
		cb.local_get(l_la).local_get(l_lb).op(OP_I32_GT_U).if_(T_F64);
		cb.f64_const(1.0);
		cb.else_();
		cb.f64_const(0.0);
		cb.end().end();
		check_fn!(fn_arr_sort_cmp, t, cb);
	}

	// fn_arr_sort(arr: i64, cmp: i64) -> i64
	// ES2019 stable bottom-up merge sort; undefined elements move to the end
	// without invoking cmp.
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_n = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_el = cb.add_local(T_I64);
		let l_tmp = cb.add_local(T_I32);
		let l_width = cb.add_local(T_I32);
		let l_left = cb.add_local(T_I32);
		let l_mid = cb.add_local(T_I32);
		let l_right = cb.add_local(T_I32);
		let l_a = cb.add_local(T_I32);
		let l_b = cb.add_local(T_I32);
		let l_k = cb.add_local(T_I32);
		let l_c = cb.add_local(T_F64);

		emit_unwrap_arr_or_return(&mut cb, 0, l_ptr, |cb| {
			cb.local_get(0).op(OP_RETURN);
		});
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(l_ptr)
			.i32_load(8)
			.op(OP_I32_GT_U)
			.if_(T_VOID);
		cb.local_get(l_ptr).i32_load(8).local_set(l_len);
		cb.end();
		cb.local_get(l_len).i32_const(1).op(OP_I32_LE_U).if_(T_VOID);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);

		// Partition undefined values to the end stably
		cb.local_get(l_len).i32_const(3).op(OP_I32_SHL).call(c.fn_alloc).local_set(l_tmp);
		cb.i32_const(0).local_set(l_n);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_tee(l_el);
		cb.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_tmp)
			.local_get(l_n)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_el)
			.i64_store(0);
		cb.local_get(l_n).i32_const(1).op(OP_I32_ADD).local_set(l_n);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_n).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_const(VAL_UNDEF)
			.i64_store(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_n).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_tmp)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		// Stable bottom-up merge sort on items[0..l_n]
		cb.i32_const(1).local_set(l_width);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_width).local_get(l_n).op(OP_I32_GE_U).br_if(1);
		cb.i32_const(0).local_set(l_left);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_left).local_get(l_n).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_left).local_get(l_width).op(OP_I32_ADD).local_set(l_mid);
		cb.local_get(l_mid).local_get(l_n).op(OP_I32_GT_U).if_(T_VOID);
		cb.local_get(l_n).local_set(l_mid);
		cb.end();
		cb.local_get(l_mid).local_get(l_width).op(OP_I32_ADD).local_set(l_right);
		cb.local_get(l_right).local_get(l_n).op(OP_I32_GT_U).if_(T_VOID);
		cb.local_get(l_n).local_set(l_right);
		cb.end();
		cb.local_get(l_left).local_set(l_a);
		cb.local_get(l_mid).local_set(l_b);
		cb.local_get(l_left).local_set(l_k);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_k).local_get(l_right).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_a).local_get(l_mid).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_b).local_get(l_right).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_items)
			.local_get(l_a)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_get(l_items)
			.local_get(l_b)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.local_get(1)
			.call(c.stdlib.fn_arr_sort_cmp)
			.local_set(l_c);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.local_get(l_tmp).call(c.fn_free);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		// Stability: take left when cmp <= 0 (or NaN)
		cb.local_get(l_c).f64_const(0.0).op(OP_F64_GT).if_(T_VOID);
		cb.local_get(l_tmp)
			.local_get(l_k)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_items)
			.local_get(l_b)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_b).i32_const(1).op(OP_I32_ADD).local_set(l_b);
		cb.else_();
		cb.local_get(l_tmp)
			.local_get(l_k)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_items)
			.local_get(l_a)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_a).i32_const(1).op(OP_I32_ADD).local_set(l_a);
		cb.end();
		cb.else_();
		cb.local_get(l_tmp)
			.local_get(l_k)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_items)
			.local_get(l_a)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_a).i32_const(1).op(OP_I32_ADD).local_set(l_a);
		cb.end();
		cb.else_();
		cb.local_get(l_tmp)
			.local_get(l_k)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_items)
			.local_get(l_b)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_b).i32_const(1).op(OP_I32_ADD).local_set(l_b);
		cb.end();
		cb.local_get(l_k).i32_const(1).op(OP_I32_ADD).local_set(l_k);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_left)
			.local_get(l_width)
			.i32_const(1)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_set(l_left);
		cb.br(0);
		cb.end().end();
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_n).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_tmp)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.i64_store(0);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_width).i32_const(1).op(OP_I32_SHL).local_set(l_width);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_tmp).call(c.fn_free);
		cb.local_get(0);
		check_fn!(fn_arr_sort, t, cb);
	}

	// fn_arr_from(src: i64, mapFn: i64, thisArg: i64) -> i64
	// Supports strings, Arrays, TypedArrays, Map, Set, HEAP_TAG_ITER, generators /
	// custom [Symbol.iterator] objects (via async_gen.fn_to_iter_array_ext), and
	// array-like `{ length: N }` objects.
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_src = cb.add_local(T_I64);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I64);
		let l_i = cb.add_local(T_I32);
		let l_b0 = cb.add_local(T_I32);
		let l_clen = cb.add_local(T_I32);
		let l_el = cb.add_local(T_I64);
		let l_has_map = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		let l_tag = cb.add_local(T_I32);
		let l_len_val = cb.add_local(T_I64);
		let l_found_len = cb.add_local(T_I32);

		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.local_set(l_has_map);
		cb.i32_const(4).call(c.fn_new_arr).local_set(l_out);
		cb.local_get(0).extract_tag_hi().local_set(l_tag);

		// String: iterate UTF-8 code points
		cb.local_get(l_tag)
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr).i32_load(4).local_set(l_len);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_ptr).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_b0);
		cb.i32_const(1).local_set(l_clen);
		cb.local_get(l_b0).i32_const(0xf0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(4).local_set(l_clen);
		cb.else_();
		cb.local_get(l_b0).i32_const(0xe0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(3).local_set(l_clen);
		cb.else_();
		cb.local_get(l_b0).i32_const(0xc0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(2).local_set(l_clen);
		cb.end().end().end();
		cb.local_get(l_i).local_get(l_clen).op(OP_I32_ADD).local_get(l_len).op(OP_I32_GT_U).if_(T_VOID);
		cb.local_get(l_len).local_get(l_i).op(OP_I32_SUB).local_set(l_clen);
		cb.end();
		cb.local_get(l_ptr)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(l_clen)
			.call(c.stdlib.fn_str_substr_raw)
			.box_tag_from_payload(TAG_HI_STR)
			.local_set(l_el);
		cb.local_get(l_out).local_get(l_el).call(c.fn_arr_push).op(OP_DROP);
		cb.local_get(l_i).local_get(l_clen).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.else_();
		// TypedArray: copy elements via fn_arr_get
		cb.local_get(l_tag).i32_const(TAG_HI_TA).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(20).local_set(l_len);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.else_();
		// Array / Map / Set / HEAP_TAG_ITER / generator / custom [Symbol.iterator] / .next()
		cb.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0)
			.op(OP_I32_WRAP_I64)
			.local_tee(l_ptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		{
			let l_it_fn = cb.add_local(T_I64);
			let l_iter_obj = cb.add_local(T_I64);
			let l_next_fn = cb.add_local(T_I64);
			let l_res_obj = cb.add_local(T_I64);
			let l_done_val = cb.add_local(T_I64);
			let l_val_val = cb.add_local(T_I64);
			let l_guard = cb.add_local(T_I32);
			let l_rptr = cb.add_local(T_I32);
			let l_rcnt = cb.add_local(T_I32);
			let l_rent = cb.add_local(T_I32);
			let l_rk = cb.add_local(T_I32);
			let l_rep = cb.add_local(T_I32);
			let str_sym_iter = c.intern_string("@@iterator") as i32;
			let str_next = c.stdlib.str_next as i32;
			let str_done = c.stdlib.str_done as i32;
			let str_value = c.stdlib.str_value as i32;

			// Helper: scan HEAP_TAG_OBJ own entries for key_str_ptr into dst_val.
			let find_own = |cb: &mut CodeBuilder, obj_ptr: u32, key_ptr: i32, dst_val: u32, found_l: u32| {
				cb.i64_const(VAL_UNDEF).local_set(dst_val);
				cb.i32_const(0).local_set(found_l);
				cb.local_get(obj_ptr).i32_load(4).local_set(l_rcnt);
				cb.local_get(obj_ptr).i32_load(12).local_set(l_rent);
				cb.i32_const(0).local_set(l_rk);
				cb.block(T_VOID).loop_(T_VOID);
				cb.local_get(l_rk).local_get(l_rcnt).op(OP_I32_GE_U).br_if(1);
				cb.local_get(l_rent)
					.local_get(l_rk)
					.i32_const(16)
					.op(OP_I32_MUL)
					.op(OP_I32_ADD)
					.local_tee(l_rep)
					.i32_load(0)
					.i32_const(key_ptr)
					.call(c.fn_str_eq)
					.if_(T_VOID);
				cb.local_get(obj_ptr)
					.box_tag_from_payload(TAG_HI_OBJ)
					.i32_const(key_ptr)
					.call(c.fn_obj_get)
					.local_set(dst_val);
				cb.i32_const(1).local_set(found_l);
				cb.br(2);
				cb.end();
				cb.local_get(l_rk).i32_const(1).op(OP_I32_ADD).local_set(l_rk);
				cb.br(0);
				cb.end().end();
			};

			// 1. Check own @@iterator (covers generators and custom iterables).
			find_own(&mut cb, l_ptr, str_sym_iter, l_it_fn, l_found_len);
			cb.i64_const(VAL_UNDEF).local_set(l_iter_obj);
			cb.local_get(l_it_fn)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
			cb.local_get(l_it_fn)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(c.fn_call_closure)
				.local_set(l_iter_obj);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.else_();
			// 2. Direct .next() iterator object fallback.
			find_own(&mut cb, l_ptr, str_next, l_next_fn, l_found_len);
			cb.local_get(l_next_fn)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).local_set(l_iter_obj);
			cb.end();
			cb.end();

			// Drain l_iter_obj if obtained and no exception fired.
			cb.local_get(l_iter_obj)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.i32_const(HDR_EXC_ACTIVE)
				.i32_load(0)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_guard);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_guard).i32_const(1_000_000).op(OP_I32_GE_S).br_if(1);
			cb.local_get(l_guard).i32_const(1).op(OP_I32_ADD).local_set(l_guard);
			cb.local_get(l_iter_obj).op(OP_I32_WRAP_I64).local_tee(l_rptr);
			cb.i32_load(0).i32_const(HEAP_TAG_ITER).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_iter_obj).call(c.stdlib.fn_iter_next).local_set(l_res_obj);
			cb.else_();
			cb.local_get(l_rptr).i32_load(0).i32_const(HEAP_TAG_OBJ).op(OP_I32_NE).br_if(2);
			find_own(&mut cb, l_rptr, str_next, l_next_fn, l_found_len);
			cb.local_get(l_next_fn).extract_tag_hi().i32_const(TAG_HI_CLOSURE).op(OP_I32_NE).br_if(2);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_iter_obj).i64_store(0);
			cb.local_get(l_next_fn)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(c.fn_call_closure)
				.local_set(l_res_obj);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.end();
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).br_if(1);
			cb.local_get(l_res_obj).extract_tag_hi().i32_const(TAG_HI_OBJ).op(OP_I32_NE).br_if(1);
			cb.local_get(l_res_obj).op(OP_I32_WRAP_I64).local_tee(l_rptr);
			cb.i32_load(0).i32_const(HEAP_TAG_OBJ).op(OP_I32_NE).br_if(1);
			find_own(&mut cb, l_rptr, str_done, l_done_val, l_found_len);
			cb.local_get(l_done_val).call(c.stdlib.fn_is_truthy).br_if(1);
			find_own(&mut cb, l_rptr, str_value, l_val_val, l_found_len);
			cb.local_get(l_out).local_get(l_val_val).call(c.fn_arr_push).op(OP_DROP);
			cb.br(0);
			cb.end().end();
			cb.else_();
			// 3. Array-like `{ length: N }` object fallback.
			find_own(&mut cb, l_ptr, c.stdlib.str_length as i32, l_len_val, l_found_len);
			cb.local_get(l_found_len)
				.i32_const(HDR_EXC_ACTIVE)
				.i32_load(0)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_len_val)
				.call(c.fn_to_f64)
				.call(c.fn_f64_to_i32)
				.local_tee(l_len);
			cb.i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_S).br_if(1);
			cb.local_get(l_out)
				.local_get(0)
				.local_get(l_i)
				.op_f64_convert_i32_s()
				.op(OP_I64_REINTERPRET_F64)
				.call(c.fn_arr_get)
				.call(c.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end().end();
			cb.end();
			// Skip the built-in iterable path below when src was HEAP_TAG_OBJ.
			cb.local_get(l_has_map)
				.i32_const(HDR_EXC_ACTIVE)
				.i32_load(0)
				.op(OP_I32_EQZ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.local_get(l_out)
				.local_get(1)
				.local_get(2)
				.call(c.stdlib.fn_arr_map)
				.local_set(l_out);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.end();
			cb.local_get(l_out).op(OP_RETURN);
		}
		cb.end().end();

		// Built-in Array / Map / Set / HEAP_TAG_ITER
		cb.local_get(0)
			.call(c.async_gen.fn_to_iter_array_ext)
			.local_tee(l_src);
		cb.extract_tag_hi().i32_const(TAG_HI_ARR).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_src).op(OP_I32_WRAP_I64).local_tee(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.end().end().end();

		cb.local_get(l_has_map)
			.i32_const(HDR_EXC_ACTIVE)
			.i32_load(0)
			.op(OP_I32_EQZ)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.local_get(l_out)
			.local_get(1)
			.local_get(2)
			.call(c.stdlib.fn_arr_map)
			.local_set(l_out);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.end();
		cb.local_get(l_out);
		check_fn!(fn_arr_from, t, cb);
	}
}

/// Wave 2 item 5: String prototype and static methods (MDN: Global_Objects/String).
#[inline(never)]
fn emit_w2_string_ext_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_str_trim(strPtr: i32, mode: i32) -> i32 (mode: 0=both, 1=start, 2=end)
	{
		let t = c.add_type(&[T_I32, T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_len = cb.add_local(T_I32);
		let l_s = cb.add_local(T_I32);
		let l_e = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		cb.local_get(0).i32_load(4).local_tee(l_len).local_set(l_e);
		cb.i32_const(0).local_set(l_s);
		cb.local_get(1).i32_const(2).op(OP_I32_NE).if_(T_VOID);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_s).local_get(l_e).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0).local_get(l_s).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		emit_is_space(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		// UTF-8 NBSP (0xC2 0xA0)
		cb.local_get(l_ch)
			.i32_const(0xc2)
			.op(OP_I32_EQ)
			.local_get(l_s)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(l_e)
			.op(OP_I32_LT_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(0)
			.local_get(l_s)
			.op(OP_I32_ADD)
			.i32_load8_u(9)
			.i32_const(0xa0)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_s).i32_const(2).op(OP_I32_ADD).local_set(l_s);
		cb.br(2);
		cb.end().end();
		// UTF-8 BOM (0xEF 0xBB 0xBF)
		cb.local_get(l_ch)
			.i32_const(0xef)
			.op(OP_I32_EQ)
			.local_get(l_s)
			.i32_const(2)
			.op(OP_I32_ADD)
			.local_get(l_e)
			.op(OP_I32_LT_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(0)
			.local_get(l_s)
			.op(OP_I32_ADD)
			.i32_load8_u(9)
			.i32_const(0xbb)
			.op(OP_I32_EQ)
			.local_get(0)
			.local_get(l_s)
			.op(OP_I32_ADD)
			.i32_load8_u(10)
			.i32_const(0xbf)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_s).i32_const(3).op(OP_I32_ADD).local_set(l_s);
		cb.br(2);
		cb.end().end();
		cb.br(2);
		cb.end();
		cb.local_get(l_s).i32_const(1).op(OP_I32_ADD).local_set(l_s);
		cb.br(0);
		cb.end().end().end();

		cb.local_get(1).i32_const(1).op(OP_I32_NE).if_(T_VOID);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_e).local_get(l_s).op(OP_I32_LE_U).br_if(1);
		cb.local_get(0)
			.local_get(l_e)
			.i32_const(1)
			.op(OP_I32_SUB)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.local_set(l_ch);
		emit_is_space(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_ch)
			.i32_const(0xa0)
			.op(OP_I32_EQ)
			.local_get(l_e)
			.local_get(l_s)
			.op(OP_I32_SUB)
			.i32_const(2)
			.op(OP_I32_GE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(0)
			.local_get(l_e)
			.i32_const(2)
			.op(OP_I32_SUB)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(0xc2)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_e).i32_const(2).op(OP_I32_SUB).local_set(l_e);
		cb.br(2);
		cb.end().end();
		cb.local_get(l_ch)
			.i32_const(0xbf)
			.op(OP_I32_EQ)
			.local_get(l_e)
			.local_get(l_s)
			.op(OP_I32_SUB)
			.i32_const(3)
			.op(OP_I32_GE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(0)
			.local_get(l_e)
			.i32_const(3)
			.op(OP_I32_SUB)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(0xef)
			.op(OP_I32_EQ)
			.local_get(0)
			.local_get(l_e)
			.i32_const(2)
			.op(OP_I32_SUB)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(0xbb)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_e).i32_const(3).op(OP_I32_SUB).local_set(l_e);
		cb.br(2);
		cb.end().end();
		cb.br(2);
		cb.end();
		cb.local_get(l_e).i32_const(1).op(OP_I32_SUB).local_set(l_e);
		cb.br(0);
		cb.end().end().end();

		cb.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_s)
			.op(OP_I32_ADD)
			.local_get(l_e)
			.local_get(l_s)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_str_substr_raw);
		check_fn!(fn_str_trim, t, cb);
	}

	// fn_str_includes(strPtr: i32, searchVal: i64, posVal: i64) -> i32
	{
		let t = c.add_type(&[T_I32, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		cb.local_get(0)
			.local_get(1)
			.call(c.fn_to_str)
			.local_get(2)
			.call(c.fn_str_index_of_u16)
			.i32_const(0)
			.op(OP_I32_GE_S);
		check_fn!(fn_str_includes, t, cb);
	}

	// fn_str_char_at(strPtr: i32, idxVal: i64) -> i32
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_len = cb.add_local(T_I32);
		let l_target = cb.add_local(T_I32);
		let l_bi = cb.add_local(T_I32);
		let l_ui = cb.add_local(T_I32);
		let l_b0 = cb.add_local(T_I32);
		let l_clen = cb.add_local(T_I32);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_target);
		cb.local_get(l_target).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.i32_const(0).local_set(l_bi);
		cb.i32_const(0).local_set(l_ui);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_bi).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0).local_get(l_bi).op(OP_I32_ADD).i32_load8_u(8).local_set(l_b0);
		cb.i32_const(1).local_set(l_clen);
		cb.local_get(l_b0).i32_const(0xf0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(4).local_set(l_clen);
		cb.else_();
		cb.local_get(l_b0).i32_const(0xe0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(3).local_set(l_clen);
		cb.else_();
		cb.local_get(l_b0).i32_const(0xc0).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(2).local_set(l_clen);
		cb.end().end().end();
		cb.local_get(l_bi).local_get(l_clen).op(OP_I32_ADD).local_get(l_len).op(OP_I32_GT_U).if_(T_VOID);
		cb.local_get(l_len).local_get(l_bi).op(OP_I32_SUB).local_set(l_clen);
		cb.end();
		cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_bi)
			.op(OP_I32_ADD)
			.local_get(l_clen)
			.call(c.stdlib.fn_str_substr_raw)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_bi).local_get(l_clen).op(OP_I32_ADD).local_set(l_bi);
		cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
		cb.br(0);
		cb.end().end();
		cb.i32_const(c.str_empty as i32);
		check_fn!(fn_str_char_at, t, cb);
	}

	// fn_str_code_point_at(strPtr: i32, idxVal: i64) -> i64 (boxed f64 or VAL_UNDEF)
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_len = cb.add_local(T_I32);
		let l_target = cb.add_local(T_I32);
		let l_bi = cb.add_local(T_I32);
		let l_ui = cb.add_local(T_I32);
		let l_b0 = cb.add_local(T_I32);
		let l_cp = cb.add_local(T_I32);
		let l_clen = cb.add_local(T_I32);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_target);
		cb.local_get(l_target).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.i32_const(0).local_set(l_bi);
		cb.i32_const(0).local_set(l_ui);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_bi).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0).local_get(l_bi).op(OP_I32_ADD).i32_load8_u(8).local_set(l_b0);
		cb.i32_const(1).local_set(l_clen);
		cb.local_get(l_b0).local_set(l_cp);
		cb.local_get(l_b0)
			.i32_const(0xf8)
			.op(OP_I32_AND)
			.i32_const(0xf0)
			.op(OP_I32_EQ)
			.local_get(l_bi)
			.i32_const(3)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LT_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(4).local_set(l_clen);
		cb.local_get(l_b0).i32_const(0x07).op(OP_I32_AND).i32_const(18).op(OP_I32_SHL)
			.local_get(0).local_get(l_bi).op(OP_I32_ADD).i32_load8_u(9).i32_const(0x3f).op(OP_I32_AND).i32_const(12).op(OP_I32_SHL).op(OP_I32_OR)
			.local_get(0).local_get(l_bi).op(OP_I32_ADD).i32_load8_u(10).i32_const(0x3f).op(OP_I32_AND).i32_const(6).op(OP_I32_SHL).op(OP_I32_OR)
			.local_get(0).local_get(l_bi).op(OP_I32_ADD).i32_load8_u(11).i32_const(0x3f).op(OP_I32_AND).op(OP_I32_OR)
			.local_set(l_cp);
		cb.else_();
		cb.local_get(l_b0)
			.i32_const(0xf0)
			.op(OP_I32_AND)
			.i32_const(0xe0)
			.op(OP_I32_EQ)
			.local_get(l_bi)
			.i32_const(2)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LT_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(3).local_set(l_clen);
		cb.local_get(l_b0).i32_const(0x0f).op(OP_I32_AND).i32_const(12).op(OP_I32_SHL)
			.local_get(0).local_get(l_bi).op(OP_I32_ADD).i32_load8_u(9).i32_const(0x3f).op(OP_I32_AND).i32_const(6).op(OP_I32_SHL).op(OP_I32_OR)
			.local_get(0).local_get(l_bi).op(OP_I32_ADD).i32_load8_u(10).i32_const(0x3f).op(OP_I32_AND).op(OP_I32_OR)
			.local_set(l_cp);
		cb.else_();
		cb.local_get(l_b0)
			.i32_const(0xe0)
			.op(OP_I32_AND)
			.i32_const(0xc0)
			.op(OP_I32_EQ)
			.local_get(l_bi)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LT_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(2).local_set(l_clen);
		cb.local_get(l_b0).i32_const(0x1f).op(OP_I32_AND).i32_const(6).op(OP_I32_SHL)
			.local_get(0).local_get(l_bi).op(OP_I32_ADD).i32_load8_u(9).i32_const(0x3f).op(OP_I32_AND).op(OP_I32_OR)
			.local_set(l_cp);
		cb.end().end().end();
		cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_cp)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_bi).local_get(l_clen).op(OP_I32_ADD).local_set(l_bi);
		cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
		cb.br(0);
		cb.end().end();
		cb.i64_const(VAL_UNDEF);
		check_fn!(fn_str_code_point_at, t, cb);
	}

	// fn_str_pad(strPtr: i32, targetVal: i64, fillVal: i64, isEnd: i32) -> i32
	{
		let t = c.add_type(&[T_I32, T_I64, T_I64, T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(4);
		let l_len = cb.add_local(T_I32);
		let l_target = cb.add_local(T_I32);
		let l_need = cb.add_local(T_I32);
		let l_fill = cb.add_local(T_I32);
		let l_flen = cb.add_local(T_I32);
		let l_pad = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_pos = cb.add_local(T_I32);
		let l_pad_f = cb.add_local(T_F64);
		let l_pad_err = cb.add_local(T_I64);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(1).call(c.fn_to_f64).local_set(l_pad_f);
		cb.local_get(l_pad_f)
			.f64_const(268_435_456.0)
			.op(OP_F64_GE)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_repeat_range as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_pad_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_pad_err).i64_store(0);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_pad_f).call(c.fn_f64_to_i32).local_set(l_target);
		cb.local_get(l_target).local_get(l_len).op(OP_I32_LE_S).if_(T_VOID);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(c.stdlib.str_space1 as i32).local_set(l_fill);
		cb.else_();
		cb.local_get(2).call(c.fn_to_str).local_set(l_fill);
		cb.end();
		cb.local_get(l_fill).i32_load(4).local_tee(l_flen);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_target).local_get(l_len).op(OP_I32_SUB).local_set(l_need);
		cb.local_get(l_need)
			.i32_const(8)
			.op(OP_I32_ADD)
			.call(c.fn_alloc)
			.local_tee(l_pad);
		cb.i32_const(HEAP_TAG_STR).i32_store(0);
		cb.local_get(l_pad).local_get(l_need).i32_store(4);
		cb.i32_const(0).local_set(l_i);
		cb.i32_const(0).local_set(l_pos);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_need).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_pad)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(l_fill)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_store8(8);
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_tee(l_pos);
		cb.local_get(l_flen).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(0).local_set(l_pos);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(3).if_(T_I32);
		cb.local_get(0).local_get(l_pad).call(c.fn_str_concat);
		cb.else_();
		cb.local_get(l_pad).local_get(0).call(c.fn_str_concat);
		cb.end();
		check_fn!(fn_str_pad, t, cb);
	}

	// fn_str_repeat(strPtr: i32, countVal: i64) -> i32 (throws RangeError on < 0, Infinity, or overflow)
	// Allocates once and fills via doubling copy so repeat(n) is O(len * n) time and memory.
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_f = cb.add_local(T_F64);
		let l_n = cb.add_local(T_I32);
		let l_slen = cb.add_local(T_I32);
		let l_total = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_filled = cb.add_local(T_I32);
		let l_chunk = cb.add_local(T_I32);
		let l_err = cb.add_local(T_I64);
		cb.local_get(1).call(c.fn_to_f64).local_tee(l_f);
		cb.f64_const(0.0)
			.op(OP_F64_LT)
			.local_get(l_f)
			.local_get(l_f)
			.op(OP_F64_SUB)
			.f64_const(0.0)
			.op(OP_F64_NE)
			.local_get(l_f)
			.local_get(l_f)
			.op(OP_F64_EQ)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_repeat_range as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0).i32_load(4).local_tee(l_slen);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		// Guard absurd counts before truncating to i32 or multiplying.
		cb.local_get(l_f)
			.f64_const(268_435_456.0)
			.op(OP_F64_GE)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_repeat_range as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_f).call(c.fn_f64_to_i32).local_tee(l_n);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_n).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_slen)
			.local_get(l_n)
			.op(OP_I32_MUL)
			.local_tee(l_total);
		cb.i32_const(0).op(OP_I32_LE_S)
			.local_get(l_total)
			.local_get(l_n)
			.op(OP_I32_DIV_U)
			.local_get(l_slen)
			.op(OP_I32_NE)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_repeat_range as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_total)
			.i32_const(8)
			.op(OP_I32_ADD)
			.call(c.fn_alloc)
			.local_tee(l_out);
		cb.i32_const(HEAP_TAG_STR).i32_store(0);
		cb.local_get(l_out).local_get(l_total).i32_store(4);
		// Seed first copy from src.
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(0)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_store8(8);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		// Double-copy until filled == total.
		cb.local_get(l_slen).local_set(l_filled);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_filled).local_get(l_total).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_total).local_get(l_filled).op(OP_I32_SUB).local_set(l_chunk);
		cb.local_get(l_filled).local_get(l_chunk).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_filled).local_set(l_chunk);
		cb.end();
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_chunk).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_filled)
			.op(OP_I32_ADD)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.local_get(l_out)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_store8(8);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_filled).local_get(l_chunk).op(OP_I32_ADD).local_set(l_filled);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out);
		check_fn!(fn_str_repeat, t, cb);
	}

	// fn_str_replace_all(strPtr: i32, searchVal: i64, repVal: i64) -> i32
	{
		let t = c.add_type(&[T_I32, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_s_len = cb.add_local(T_I32);
		let l_search = cb.add_local(T_I32);
		let l_slen = cb.add_local(T_I32);
		let l_is_fn = cb.add_local(T_I32);
		let l_rep = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_cursor = cb.add_local(T_I32);
		let l_pos = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		let l_err = cb.add_local(T_I64);
		// RegExp branch: require /g flag per MDN, else throw TypeError
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_REGEXP)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i32_load(24)
			.i32_const(RE_FLAG_G)
			.op(OP_I32_AND)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(c.stdlib.str_replace_all_global as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.local_get(1)
			.local_get(2)
			.call(c.stdlib.fn_str_replace)
			.op(OP_RETURN);
		cb.end().end();

		cb.local_get(0).i32_load(4).local_set(l_s_len);
		cb.local_get(1).call(c.fn_to_str).local_tee(l_search).i32_load(4).local_set(l_slen);
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.local_tee(l_is_fn);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(2).call(c.fn_to_str).local_set(l_rep);
		cb.end();
		cb.i32_const(c.str_empty as i32).local_set(l_out);
		cb.i32_const(0).local_set(l_cursor);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_cursor).local_get(l_s_len).op(OP_I32_GT_U).br_if(1);
		cb.local_get(l_slen).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_cursor).local_set(l_pos);
		cb.else_();
		cb.local_get(0)
			.local_get(l_search)
			.local_get(l_cursor)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.stdlib.fn_str_index_of)
			.local_set(l_pos);
		cb.local_get(l_pos).i32_const(0).op(OP_I32_LT_S).br_if(2);
		cb.end();
		cb.local_get(l_pos).local_get(l_cursor).op(OP_I32_GT_U).if_(T_VOID);
		cb.local_get(l_out)
			.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_cursor)
			.op(OP_I32_ADD)
			.local_get(l_pos)
			.local_get(l_cursor)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_is_fn).if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
		cb.local_get(2)
			.i32_const(3)
			.local_get(l_search)
			.box_tag_from_payload(TAG_HI_STR)
			.local_get(l_pos)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.call(c.fn_to_str)
			.local_set(l_rep);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end().end();
		cb.local_get(l_out)
			.local_get(l_rep)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_slen).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_pos).local_get(l_s_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_out)
			.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_cursor);
		cb.else_();
		cb.local_get(l_pos).local_get(l_slen).op(OP_I32_ADD).local_set(l_cursor);
		cb.end();
		cb.br(0);
		cb.end().end();
		cb.local_get(l_s_len).local_get(l_cursor).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_out)
			.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_cursor)
			.op(OP_I32_ADD)
			.local_get(l_s_len)
			.local_get(l_cursor)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_out);
		check_fn!(fn_str_replace_all, t, cb);
	}

	// fn_str_search(strPtr: i32, argVal: i64) -> i32 (does not mutate lastIndex)
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_re = cb.add_local(T_I32);
		let l_pat = cb.add_local(T_I32);
		let l_flags = cb.add_local(T_I32);
		let l_st = cb.add_local(T_I32);
		let l_caps = cb.add_local(T_I32);
		let l_ok = cb.add_local(T_I32);
		let l_idx = cb.add_local(T_I32);
		let l_is_re = cb.add_local(T_I32);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_I32);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_REGEXP)
			.op(OP_I32_EQ);
		cb.else_().i32_const(0).end();
		cb.local_tee(l_is_re).if_(T_I32);
		cb.local_get(1).op(OP_I32_WRAP_I64);
		cb.else_();
		cb.local_get(1)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_re_construct)
			.op(OP_I32_WRAP_I64);
		cb.end();
		cb.local_tee(l_re).i32_load(16).local_set(l_pat);
		cb.local_get(l_re).i32_load(24).local_set(l_flags);
		// Cache compiled regex bytecode on HEAP_TAG_REGEXP offset +4 when reusing an existing RegExp.
		cb.local_get(l_is_re).if_(T_VOID);
		cb.local_get(l_re).i32_load(4).local_tee(l_st);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_pat)
			.i32_load(4)
			.local_get(l_flags)
			.call(c.stdlib.fn_re_compile_buf)
			.local_tee(l_st);
		cb.local_get(l_re).local_get(l_st).i32_store(4);
		cb.end();
		cb.else_();
		cb.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_pat)
			.i32_load(4)
			.local_get(l_flags)
			.call(c.stdlib.fn_re_compile_buf)
			.local_set(l_st);
		cb.end();
		cb.i32_const(RE_MAX_GROUPS * 8).call(c.fn_alloc).local_set(l_caps);
		cb.local_get(l_st)
			.i32_load(8)
			.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(0)
			.i32_load(4)
			.i32_const(0)
			.local_get(l_flags)
			.local_get(l_caps)
			.i32_const(RE_MAX_GROUPS * 2)
			.call(c.stdlib.fn_re_vm_search)
			.local_set(l_ok);
		cb.i32_const(-1).local_set(l_idx);
		cb.local_get(l_ok).if_(T_VOID);
		cb.local_get(0)
			.local_get(l_caps)
			.i32_load(0)
			.call(c.fn_str_byte_to_u16)
			.local_set(l_idx);
		cb.end();
		cb.local_get(l_caps).call(c.fn_free);
		cb.local_get(l_is_re).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_st).i32_load(8).call(c.fn_free);
		cb.local_get(l_st).i32_load(28).if_(T_VOID);
		cb.local_get(l_st).i32_load(28).call(c.fn_free);
		cb.end();
		cb.local_get(l_st).call(c.fn_free);
		cb.end();
		cb.local_get(l_idx);
		check_fn!(fn_str_search, t, cb);
	}

	// fn_str_substring(strPtr: i32, startVal: i64, endVal: i64) -> i32
	{
		let t = c.add_type(&[T_I32, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_len = cb.add_local(T_I32);
		let l_s = cb.add_local(T_I32);
		let l_e = cb.add_local(T_I32);
		let l_tmp = cb.add_local(T_I32);
		cb.local_get(0).call(c.fn_str_u16_len).local_set(l_len);
		cb.i32_const(0).local_set(l_s);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_s);
		cb.end();
		cb.local_get(l_len).local_set(l_e);
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(2).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_e);
		cb.end();
		cb.local_get(l_s).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(0).local_set(l_s);
		cb.end();
		cb.local_get(l_s).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_len).local_set(l_s);
		cb.end();
		cb.local_get(l_e).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(0).local_set(l_e);
		cb.end();
		cb.local_get(l_e).local_get(l_len).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_len).local_set(l_e);
		cb.end();
		cb.local_get(l_s).local_get(l_e).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_s).local_set(l_tmp);
		cb.local_get(l_e).local_set(l_s);
		cb.local_get(l_tmp).local_set(l_e);
		cb.end();
		cb.local_get(0)
			.local_get(l_s)
			.call(c.fn_str_u16_to_byte)
			.local_set(l_s);
		cb.local_get(0)
			.local_get(l_e)
			.call(c.fn_str_u16_to_byte)
			.local_set(l_e);
		cb.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_s)
			.op(OP_I32_ADD)
			.local_get(l_e)
			.local_get(l_s)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_str_substr_raw);
		check_fn!(fn_str_substring, t, cb);
	}

	// fn_str_substr(strPtr: i32, startVal: i64, lenVal: i64) -> i32
	{
		let t = c.add_type(&[T_I32, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_len = cb.add_local(T_I32);
		let l_s = cb.add_local(T_I32);
		let l_n = cb.add_local(T_I32);
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.local_get(1)
			.call(c.stdlib.fn_arr_norm_idx)
			.local_set(l_s);
		cb.local_get(l_len).local_get(l_s).op(OP_I32_SUB).local_set(l_n);
		cb.local_get(2)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(2).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_n);
		cb.local_get(l_n).i32_const(0).op(OP_I32_LE_S).if_(T_VOID);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_n)
			.local_get(l_len)
			.local_get(l_s)
			.op(OP_I32_SUB)
			.op(OP_I32_GT_S)
			.if_(T_VOID);
		cb.local_get(l_len).local_get(l_s).op(OP_I32_SUB).local_set(l_n);
		cb.end().end();
		cb.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_s)
			.op(OP_I32_ADD)
			.local_get(l_n)
			.call(c.stdlib.fn_str_substr_raw);
		check_fn!(fn_str_substr, t, cb);
	}

	// fn_str_at(strPtr: i32, idxVal: i64) -> i64 (string or VAL_UNDEF)
	// Counts UTF-8 code points so negative indices work on multi-byte strings.
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_blen = cb.add_local(T_I32);
		let l_bi = cb.add_local(T_I32);
		let l_cp_len = cb.add_local(T_I32);
		let l_idx = cb.add_local(T_I32);
		cb.local_get(0).i32_load(4).local_set(l_blen);
		cb.i32_const(0).local_set(l_bi);
		cb.i32_const(0).local_set(l_cp_len);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_bi).local_get(l_blen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0)
			.local_get(l_bi)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(0xc0)
			.op(OP_I32_AND)
			.i32_const(0x80)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_cp_len).i32_const(1).op(OP_I32_ADD).local_set(l_cp_len);
		cb.end();
		cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
		cb.br(0);
		cb.end().end();
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_idx);
		cb.local_get(l_idx).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(l_cp_len).local_get(l_idx).op(OP_I32_ADD).local_set(l_idx);
		cb.end();
		cb.local_get(l_idx)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.local_get(l_idx)
			.local_get(l_cp_len)
			.op(OP_I32_GE_S)
			.op(OP_I32_OR)
			.if_(T_I64);
		cb.i64_const(VAL_UNDEF);
		cb.else_();
		cb.local_get(0)
			.local_get(l_idx)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.stdlib.fn_str_char_at)
			.box_tag_from_payload(TAG_HI_STR);
		cb.end();
		check_fn!(fn_str_at, t, cb);
	}

	// fn_str_match_all(strPtr: i32, reVal: i64) -> i64 (HEAP_TAG_ITER of match arrays)
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_re = cb.add_local(T_I32);
		let l_pat = cb.add_local(T_I32);
		let l_flags = cb.add_local(T_I32);
		let l_s_len = cb.add_local(T_I32);
		let l_st = cb.add_local(T_I32);
		let l_caps = cb.add_local(T_I32);
		let l_groups = cb.add_local(T_I32);
		let l_pos = cb.add_local(T_I32);
		let l_arr = cb.add_local(T_I64);
		let l_m = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_cs = cb.add_local(T_I32);
		let l_ce = cb.add_local(T_I32);
		let l_err = cb.add_local(T_I64);
		let l_is_re = cb.add_local(T_I32);

		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_I32);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_REGEXP)
			.op(OP_I32_EQ);
		cb.else_().i32_const(0).end();
		cb.local_tee(l_is_re).if_(T_VOID);
		cb.local_get(1).op(OP_I32_WRAP_I64).local_tee(l_re);
		cb.i32_load(24).local_tee(l_flags);
		cb.i32_const(RE_FLAG_G).op(OP_I32_AND).op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(c.stdlib.str_match_all_global as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.else_();
		cb.local_get(1)
			.i32_const(c.intern_string("g") as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.call(c.stdlib.fn_re_construct)
			.op(OP_I32_WRAP_I64)
			.local_tee(l_re)
			.i32_load(24)
			.local_set(l_flags);
		cb.end();

		cb.local_get(l_re).i32_load(16).local_set(l_pat);
		cb.local_get(0).i32_load(4).local_set(l_s_len);
		// Cache compiled regex bytecode on HEAP_TAG_REGEXP offset +4 when reusing an existing RegExp.
		cb.local_get(l_is_re).if_(T_VOID);
		cb.local_get(l_re).i32_load(4).local_tee(l_st);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_pat)
			.i32_load(4)
			.local_get(l_flags)
			.call(c.stdlib.fn_re_compile_buf)
			.local_tee(l_st);
		cb.local_get(l_re).local_get(l_st).i32_store(4);
		cb.end();
		cb.else_();
		cb.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_pat)
			.i32_load(4)
			.local_get(l_flags)
			.call(c.stdlib.fn_re_compile_buf)
			.local_set(l_st);
		cb.end();
		cb.local_get(l_st).i32_load(20).local_set(l_groups);
		cb.local_get(l_groups).i32_const(RE_MAX_GROUPS).op(OP_I32_GT_S).if_(T_VOID);
		cb.i32_const(RE_MAX_GROUPS).local_set(l_groups);
		cb.end();
		cb.i32_const(RE_MAX_GROUPS * 8).call(c.fn_alloc).local_set(l_caps);
		cb.i32_const(4).call(c.fn_new_arr).local_set(l_arr);
		cb.i32_const(0).local_set(l_pos);

		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_pos).local_get(l_s_len).op(OP_I32_GT_U).br_if(1);
		cb.local_get(l_st)
			.i32_load(8)
			.local_get(l_pat)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_s_len)
			.local_get(l_pos)
			.local_get(l_flags)
			.local_get(l_caps)
			.local_get(l_groups)
			.i32_const(1)
			.op(OP_I32_SHL)
			.call(c.stdlib.fn_re_vm_search)
			.op(OP_I32_EQZ)
			.br_if(1);
		cb.i32_const(32).call(c.fn_alloc).local_set(l_m);
		cb.local_get(l_groups)
			.i32_const(3)
			.op(OP_I32_SHL)
			.call(c.fn_alloc)
			.local_set(l_items);
		cb.local_get(l_m).i32_const(HEAP_TAG_MATCH_ARR).i32_store(0);
		cb.local_get(l_m).local_get(l_groups).i32_store(4);
		cb.local_get(l_m).local_get(l_groups).i32_store(8);
		cb.local_get(l_m).local_get(l_items).i32_store(12);
		cb.local_get(l_m).local_get(l_caps).i32_load(0).i32_store(16);
		cb.local_get(l_m).local_get(0).i32_store(20);
		cb.local_get(l_m).i64_const(VAL_UNDEF).i64_store(24);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_groups).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_caps)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(0)
			.local_set(l_cs);
		cb.local_get(l_caps)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(4)
			.local_set(l_ce);
		cb.local_get(l_cs)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.local_get(l_ce)
			.local_get(l_cs)
			.op(OP_I32_LT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_const(VAL_UNDEF)
			.i64_store(0);
		cb.else_();
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(0)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_cs)
			.op(OP_I32_ADD)
			.local_get(l_ce)
			.local_get(l_cs)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_str_substr_raw)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_store(0);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_arr)
			.local_get(l_m)
			.box_tag_from_payload(TAG_HI_ARR)
			.call(c.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_caps).i32_load(0).local_set(l_cs);
		cb.local_get(l_caps).i32_load(4).local_set(l_ce);
		cb.local_get(l_ce).local_get(l_cs).op(OP_I32_LE_S).if_(T_VOID);
		cb.local_get(l_ce).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
		cb.else_();
		cb.local_get(l_ce).local_set(l_pos);
		cb.end();
		cb.br(0);
		cb.end().end();
		cb.local_get(l_caps).call(c.fn_free);
		cb.local_get(l_is_re).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_st).i32_load(8).call(c.fn_free);
		cb.local_get(l_st).i32_load(28).if_(T_VOID);
		cb.local_get(l_st).i32_load(28).call(c.fn_free);
		cb.end();
		cb.local_get(l_st).call(c.fn_free);
		cb.end();
		cb.local_get(l_arr).call(c.stdlib.fn_new_iter);
		check_fn!(fn_str_match_all, t, cb);
	}

	// fn_str_locale_compare(a: i32, bVal: i64) -> i32 (-1, 0, 1)
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_b = cb.add_local(T_I32);
		let l_la = cb.add_local(T_I32);
		let l_lb = cb.add_local(T_I32);
		let l_min = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_ca = cb.add_local(T_I32);
		let l_cb = cb.add_local(T_I32);
		cb.local_get(0).i32_load(4).local_set(l_la);
		cb.local_get(1).call(c.fn_to_str).local_tee(l_b).i32_load(4).local_set(l_lb);
		cb.local_get(l_la)
			.local_get(l_lb)
			.local_get(l_la)
			.local_get(l_lb)
			.op(OP_I32_LT_U)
			.op(OP_SELECT)
			.local_set(l_min);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_min).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ca);
		cb.local_get(l_b).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_cb);
		cb.local_get(l_ca).local_get(l_cb).op(OP_I32_LT_U).if_(T_VOID);
		cb.i32_const(-1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ca).local_get(l_cb).op(OP_I32_GT_U).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_la).local_get(l_lb).op(OP_I32_LT_U).if_(T_I32);
		cb.i32_const(-1);
		cb.else_();
		cb.local_get(l_la).local_get(l_lb).op(OP_I32_GT_U).if_(T_I32);
		cb.i32_const(1);
		cb.else_();
		cb.i32_const(0);
		cb.end().end();
		check_fn!(fn_str_locale_compare, t, cb);
	}

	// fn_str_from_code_point(cpsArr: i64) -> i32 (throws RangeError on invalid cp)
	{
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_buf = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_f = cb.add_local(T_F64);
		let l_cp = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_err = cb.add_local(T_I64);
		cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_ptr).i32_load(12).local_set(l_items);
		cb.i32_const(16).call(c.fn_alloc).local_tee(l_buf);
		cb.i32_const(32).call(c.fn_alloc).i32_store(0);
		cb.local_get(l_buf).i32_const(0).i32_store(4);
		cb.local_get(l_buf).i32_const(32).i32_store(8);
		cb.local_get(l_buf).i32_const(0).i32_store(12);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_to_f64)
			.local_tee(l_f);
		cb.local_get(l_f)
			.op(OP_F64_TRUNC)
			.op(OP_F64_NE)
			.local_get(l_f)
			.f64_const(0.0)
			.op(OP_F64_LT)
			.op(OP_I32_OR)
			.local_get(l_f)
			.f64_const(1114111.0)
			.op(OP_F64_GT)
			.op(OP_I32_OR)
			.local_get(l_f)
			.local_get(l_f)
			.op(OP_F64_NE)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_buf).i32_load(0).call(c.fn_free);
		cb.local_get(l_buf).call(c.fn_free);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_cp_range as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_f).call(c.fn_f64_to_i32).local_set(l_cp);
		cb.local_get(l_buf)
			.local_get(l_cp)
			.call(c.stdlib.fn_jp_buf_push_cp);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_buf)
			.i32_load(0)
			.local_get(l_buf)
			.i32_load(4)
			.call(c.stdlib.fn_str_substr_raw)
			.local_set(l_out);
		cb.local_get(l_buf).i32_load(0).call(c.fn_free);
		cb.local_get(l_buf).call(c.fn_free);
		cb.local_get(l_out);
		check_fn!(fn_str_from_code_point, t, cb);
	}

	// fn_str_raw(rawArr: i64, subsArr: i64) -> i32
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_rptr = cb.add_local(T_I32);
		let l_rlen = cb.add_local(T_I32);
		let l_ritems = cb.add_local(T_I32);
		let l_slen = cb.add_local(T_I32);
		let l_sitems = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		cb.local_get(0).extract_tag_hi().i32_const(TAG_HI_ARR).op(OP_I32_NE).if_(T_VOID);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_rptr).i32_load(4).local_set(l_rlen);
		cb.local_get(l_rptr).i32_load(12).local_set(l_ritems);
		cb.i32_const(0).local_set(l_slen);
		cb.i32_const(0).local_set(l_sitems);
		cb.local_get(1).extract_tag_hi().i32_const(TAG_HI_ARR).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(1).op(OP_I32_WRAP_I64).i32_load(4).local_set(l_slen);
		cb.local_get(1).op(OP_I32_WRAP_I64).i32_load(12).local_set(l_sitems);
		cb.end();
		cb.i32_const(c.str_empty as i32).local_set(l_out);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_rlen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_ritems)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_to_str)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_i)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(l_rlen)
			.op(OP_I32_LT_U)
			.local_get(l_i)
			.local_get(l_slen)
			.op(OP_I32_LT_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_out)
			.local_get(l_sitems)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_to_str)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out);
		check_fn!(fn_str_raw, t, cb);
	}
}

/// Wave 2 item 8: Number static/prototype methods and parseInt/parseFloat/isNaN/isFinite
/// (MDN: Global_Objects/Number).
#[inline(never)]
fn emit_w2_number_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_num_is_finite(v: i64) -> i32 (strict: non-numbers -> false)
	{
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_tag = cb.add_local(T_I32);
		let l_f = cb.add_local(T_F64);
		cb.local_get(0).extract_tag_hi().local_set(l_tag);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_GE_U)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(0).op(OP_F64_REINTERPRET_I64).local_tee(l_f);
		cb.local_get(l_f)
			.op(OP_F64_SUB)
			.f64_const(0.0)
			.op(OP_F64_EQ);
		check_fn!(fn_num_is_finite, t, cb);
	}

	// fn_num_is_nan(v: i64) -> i32 (strict: non-numbers -> false)
	{
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_tag = cb.add_local(T_I32);
		let l_f = cb.add_local(T_F64);
		cb.local_get(0).extract_tag_hi().local_set(l_tag);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_GE_U)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(0).op(OP_F64_REINTERPRET_I64).local_tee(l_f);
		cb.local_get(l_f).op(OP_F64_NE);
		check_fn!(fn_num_is_nan, t, cb);
	}

	// fn_num_is_safe_integer(v: i64) -> i32
	{
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		cb.local_get(0)
			.call(c.stdlib.fn_num_is_integer)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.op(OP_F64_REINTERPRET_I64)
			.op(OP_F64_ABS)
			.f64_const(9_007_199_254_740_991.0)
			.op(OP_F64_LE);
		check_fn!(fn_num_is_safe_integer, t, cb);
	}

	// fn_global_is_nan(v: i64) -> i32 (coerces with ToNumber)
	{
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_f = cb.add_local(T_F64);
		cb.local_get(0).call(c.fn_to_f64).local_tee(l_f);
		cb.local_get(l_f).op(OP_F64_NE);
		check_fn!(fn_global_is_nan, t, cb);
	}

	// fn_global_is_finite(v: i64) -> i32 (coerces with ToNumber)
	{
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_f = cb.add_local(T_F64);
		cb.local_get(0).call(c.fn_to_f64).local_tee(l_f);
		cb.local_get(l_f)
			.op(OP_F64_SUB)
			.f64_const(0.0)
			.op(OP_F64_EQ);
		check_fn!(fn_global_is_finite, t, cb);
	}

	// fn_parse_float(v: i64) -> f64
	{
		let t = c.add_type(&[T_I64], &[T_F64]);
		let mut cb = CodeBuilder::new(1);
		let l_s = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		let l_neg = cb.add_local(T_I32);
		let l_val = cb.add_local(T_F64);
		let l_digits = cb.add_local(T_I32);
		let l_sig = cb.add_local(T_I32);
		let l_exp = cb.add_local(T_I32);
		let l_eneg = cb.add_local(T_I32);
		let l_eval = cb.add_local(T_I32);
		let l_ecnt = cb.add_local(T_I32);
		let l_saved_i = cb.add_local(T_I32);

		cb.local_get(0)
			.call(c.fn_to_str)
			.i32_const(0)
			.call(c.stdlib.fn_str_trim)
			.local_tee(l_s)
			.i32_load(4)
			.local_set(l_len);
		cb.i32_const(0).local_set(l_i);
		cb.i32_const(0).local_set(l_neg);
		cb.local_get(l_len).op(OP_I32_EQZ).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_s).i32_load8_u(8).local_tee(l_ch);
		cb.i32_const(b'-' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(1).local_set(l_neg);
		cb.i32_const(1).local_set(l_i);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'+' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(1).local_set(l_i);
		cb.end().end();

		// Check "Infinity" prefix
		cb.local_get(l_i)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LE_U)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_digits);
		for (off, &b) in b"Infinity".iter().enumerate() {
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u((8 + off) as u32)
				.i32_const(b as i32)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_digits);
			cb.end();
		}
		cb.local_get(l_digits).if_(T_VOID);
		cb.f64_const(f64::NEG_INFINITY)
			.f64_const(f64::INFINITY)
			.local_get(l_neg)
			.op(OP_SELECT)
			.op(OP_RETURN);
		cb.end().end();

		cb.f64_const(0.0).local_set(l_val);
		cb.i32_const(0).local_set(l_digits);
		cb.i32_const(0).local_set(l_sig);
		cb.i32_const(0).local_set(l_exp);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		emit_is_digit(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_digits).i32_const(1).op(OP_I32_ADD).local_set(l_digits);
		cb.local_get(l_sig).i32_const(18).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_val)
			.f64_const(10.0)
			.op(OP_F64_MUL)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_ADD)
			.local_set(l_val);
		cb.local_get(l_sig).i32_const(1).op(OP_I32_ADD).local_set(l_sig);
		cb.else_();
		cb.local_get(l_exp).i32_const(1).op(OP_I32_ADD).local_set(l_exp);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(b'.' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		emit_is_digit(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_digits).i32_const(1).op(OP_I32_ADD).local_set(l_digits);
		cb.local_get(l_sig).i32_const(18).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_val)
			.f64_const(10.0)
			.op(OP_F64_MUL)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_ADD)
			.local_set(l_val);
		cb.local_get(l_exp).i32_const(1).op(OP_I32_SUB).local_set(l_exp);
		cb.local_get(l_sig).i32_const(1).op(OP_I32_ADD).local_set(l_sig);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end().end().end();

		cb.local_get(l_digits).op(OP_I32_EQZ).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();

		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		cb.local_get(l_ch)
			.i32_const(b'e' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b'E' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_i).local_set(l_saved_i);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.i32_const(0).local_set(l_eneg);
		cb.i32_const(0).local_set(l_eval);
		cb.i32_const(0).local_set(l_ecnt);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		cb.local_get(l_ch).i32_const(b'-' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(1).local_set(l_eneg);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'+' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.end().end().end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		emit_is_digit(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_ecnt).i32_const(1).op(OP_I32_ADD).local_set(l_ecnt);
		cb.local_get(l_eval).i32_const(1000).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_eval)
			.i32_const(10)
			.op(OP_I32_MUL)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_SUB)
			.op(OP_I32_ADD)
			.local_set(l_eval);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_ecnt).if_(T_VOID);
		cb.local_get(l_eneg).if_(T_VOID);
		cb.local_get(l_exp).local_get(l_eval).op(OP_I32_SUB).local_set(l_exp);
		cb.else_();
		cb.local_get(l_exp).local_get(l_eval).op(OP_I32_ADD).local_set(l_exp);
		cb.end();
		cb.else_();
		cb.local_get(l_saved_i).local_set(l_i);
		cb.end().end().end();

		cb.local_get(l_val).f64_const(0.0).op(OP_F64_NE).if_(T_VOID);
		cb.local_get(l_exp).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_exp).i32_const(308).op(OP_I32_GT_S).if_(T_VOID);
		cb.f64_const(f64::INFINITY).local_set(l_val);
		cb.else_();
		cb.local_get(l_val)
			.local_get(l_exp)
			.call(c.stdlib.fn_jp_pow10)
			.op(OP_F64_MUL)
			.local_set(l_val);
		cb.end();
		cb.else_();
		cb.local_get(l_exp).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.i32_const(0).local_get(l_exp).op(OP_I32_SUB).local_set(l_eval);
		cb.local_get(l_eval).i32_const(350).op(OP_I32_GT_S).if_(T_VOID);
		cb.f64_const(0.0).local_set(l_val);
		cb.else_();
		cb.local_get(l_eval).i32_const(300).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_val)
			.i32_const(300)
			.call(c.stdlib.fn_jp_pow10)
			.op(OP_F64_DIV)
			.local_get(l_eval)
			.i32_const(300)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_jp_pow10)
			.op(OP_F64_DIV)
			.local_set(l_val);
		cb.else_();
		cb.local_get(l_val)
			.local_get(l_eval)
			.call(c.stdlib.fn_jp_pow10)
			.op(OP_F64_DIV)
			.local_set(l_val);
		cb.end().end().end().end().end();

		cb.local_get(l_neg).if_(T_VOID);
		cb.local_get(l_val).op(OP_F64_NEG).local_set(l_val);
		cb.end();
		cb.local_get(l_val);
		check_fn!(fn_parse_float, t, cb);
	}

	// fn_parse_int(v: i64, radixVal: i64) -> f64
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_F64]);
		let mut cb = CodeBuilder::new(2);
		let l_s = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_neg = cb.add_local(T_I32);
		let l_radix = cb.add_local(T_I32);
		let l_strip = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		let l_dig = cb.add_local(T_I32);
		let l_cnt = cb.add_local(T_I32);
		let l_val = cb.add_local(T_F64);

		cb.local_get(0)
			.call(c.fn_to_str)
			.i32_const(1)
			.call(c.stdlib.fn_str_trim)
			.local_tee(l_s)
			.i32_load(4)
			.local_set(l_len);
		cb.i32_const(0).local_set(l_i);
		cb.i32_const(0).local_set(l_neg);
		cb.local_get(l_len).op(OP_I32_EQZ).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_s).i32_load8_u(8).local_tee(l_ch);
		cb.i32_const(b'-' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(1).local_set(l_neg);
		cb.i32_const(1).local_set(l_i);
		cb.else_();
		cb.local_get(l_ch).i32_const(b'+' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(1).local_set(l_i);
		cb.end().end();

		cb.i32_const(0).local_set(l_radix);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_radix);
		cb.end();
		cb.i32_const(1).local_set(l_strip);
		cb.local_get(l_radix).if_(T_VOID);
		cb.local_get(l_radix)
			.i32_const(2)
			.op(OP_I32_LT_S)
			.local_get(l_radix)
			.i32_const(36)
			.op(OP_I32_GT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_radix).i32_const(16).op(OP_I32_NE).if_(T_VOID);
		cb.i32_const(0).local_set(l_strip);
		cb.end();
		cb.else_();
		cb.i32_const(10).local_set(l_radix);
		cb.end();

		cb.local_get(l_strip)
			.local_get(l_i)
			.i32_const(2)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(b'0' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(9)
			.local_tee(l_ch);
		cb.i32_const(b'x' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b'X' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_set(l_i);
		cb.i32_const(16).local_set(l_radix);
		cb.end().end().end();

		cb.f64_const(0.0).local_set(l_val);
		cb.i32_const(0).local_set(l_cnt);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		cb.i32_const(-1).local_set(l_dig);
		cb.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_GE_U)
			.local_get(l_ch)
			.i32_const(57)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_ch).i32_const(48).op(OP_I32_SUB).local_set(l_dig);
		cb.else_();
		cb.local_get(l_ch)
			.i32_const(65)
			.op(OP_I32_GE_U)
			.local_get(l_ch)
			.i32_const(90)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_ch).i32_const(55).op(OP_I32_SUB).local_set(l_dig);
		cb.else_();
		cb.local_get(l_ch)
			.i32_const(97)
			.op(OP_I32_GE_U)
			.local_get(l_ch)
			.i32_const(122)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_ch).i32_const(87).op(OP_I32_SUB).local_set(l_dig);
		cb.end().end().end();
		cb.local_get(l_dig)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.local_get(l_dig)
			.local_get(l_radix)
			.op(OP_I32_GE_S)
			.op(OP_I32_OR)
			.br_if(1);
		cb.local_get(l_val)
			.local_get(l_radix)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_MUL)
			.local_get(l_dig)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_ADD)
			.local_set(l_val);
		cb.local_get(l_cnt).i32_const(1).op(OP_I32_ADD).local_set(l_cnt);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		cb.local_get(l_cnt).op(OP_I32_EQZ).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_neg).if_(T_VOID);
		cb.local_get(l_val).op(OP_F64_NEG).local_set(l_val);
		cb.end();
		cb.local_get(l_val);
		check_fn!(fn_parse_int, t, cb);
	}

	// fn_num_to_fixed(f: f64, digitsVal: i64) -> i32
	{
		let t = c.add_type(&[T_F64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_d = cb.add_local(T_I32);
		let l_neg = cb.add_local(T_I32);
		let l_abs = cb.add_local(T_F64);
		let l_scale = cb.add_local(T_F64);
		let l_scaled = cb.add_local(T_F64);
		let l_int_part = cb.add_local(T_F64);
		let l_frac_part = cb.add_local(T_F64);
		let l_out = cb.add_local(T_I32);
		let l_dig_str = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_err = cb.add_local(T_I64);
		cb.i32_const(0).local_set(l_d);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_d);
		cb.end();
		cb.local_get(l_d)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.local_get(l_d)
			.i32_const(100)
			.op(OP_I32_GT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_range_digits as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0).local_get(0).op(OP_F64_NE).if_(T_VOID);
		cb.i32_const(c.stdlib.str_nan as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.local_get(0)
			.op(OP_F64_SUB)
			.f64_const(0.0)
			.op(OP_F64_NE)
			.if_(T_VOID);
		cb.i32_const(c.stdlib.str_neg_inf as i32)
			.i32_const(c.stdlib.str_inf as i32)
			.local_get(0)
			.f64_const(0.0)
			.op(OP_F64_LT)
			.op(OP_SELECT)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(0).f64_const(0.0).op(OP_F64_LT).local_set(l_neg);
		cb.local_get(0).op(OP_F64_ABS).local_tee(l_abs);
		cb.f64_const(1e21).op(OP_F64_GE).if_(T_VOID);
		cb.local_get(0).call(c.fn_f64_to_str).op(OP_RETURN);
		cb.end();
		cb.local_get(l_d).call(c.stdlib.fn_jp_pow10).local_set(l_scale);
		cb.local_get(l_abs)
			.local_get(l_scale)
			.op(OP_F64_MUL)
			.f64_const(0.5)
			.op(OP_F64_ADD)
			.op(OP_F64_FLOOR)
			.local_set(l_scaled);
		cb.local_get(l_scaled)
			.local_get(l_scale)
			.op(OP_F64_DIV)
			.op(OP_F64_FLOOR)
			.local_set(l_int_part);
		cb.local_get(l_scaled)
			.local_get(l_int_part)
			.local_get(l_scale)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.local_set(l_frac_part);
		cb.i32_const(c.str_empty as i32).local_set(l_out);
		cb.local_get(l_neg).if_(T_VOID);
		cb.i32_const(c.stdlib.str_minus as i32).local_set(l_out);
		cb.end();
		cb.local_get(l_out)
			.local_get(l_int_part)
			.call(c.fn_f64_to_str)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_d).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_dot as i32)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_frac_part)
			.call(c.fn_f64_to_str)
			.local_set(l_dig_str);
		cb.local_get(l_dig_str).i32_load(4).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_d).op(OP_I32_GE_S).br_if(1);
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out)
			.local_get(l_dig_str)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_out);
		check_fn!(fn_num_to_fixed, t, cb);
	}

	// fn_num_to_radix_str(f: f64, radixVal: i64) -> i32
	{
		let t = c.add_type(&[T_F64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_r = cb.add_local(T_I32);
		let l_neg = cb.add_local(T_I32);
		let l_abs = cb.add_local(T_F64);
		let l_iv = cb.add_local(T_I64);
		let l_rem = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_frac = cb.add_local(T_F64);
		let l_steps = cb.add_local(T_I32);
		let l_dig = cb.add_local(T_I32);
		let l_err = cb.add_local(T_I64);
		cb.i32_const(10).local_set(l_r);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_r);
		cb.end();
		cb.local_get(l_r)
			.i32_const(2)
			.op(OP_I32_LT_S)
			.local_get(l_r)
			.i32_const(36)
			.op(OP_I32_GT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_range_radix as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_r).i32_const(10).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(0).call(c.fn_f64_to_str).op(OP_RETURN);
		cb.end();
		cb.local_get(0).local_get(0).op(OP_F64_NE).if_(T_VOID);
		cb.i32_const(c.stdlib.str_nan as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.local_get(0)
			.op(OP_F64_SUB)
			.f64_const(0.0)
			.op(OP_F64_NE)
			.if_(T_VOID);
		cb.i32_const(c.stdlib.str_neg_inf as i32)
			.i32_const(c.stdlib.str_inf as i32)
			.local_get(0)
			.f64_const(0.0)
			.op(OP_F64_LT)
			.op(OP_SELECT)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(0).f64_const(0.0).op(OP_F64_EQ).if_(T_VOID);
		cb.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(0).f64_const(0.0).op(OP_F64_LT).local_set(l_neg);
		cb.local_get(0).op(OP_F64_ABS).local_tee(l_abs);
		cb.f64_const(18446744073709551616.0).op(OP_F64_GE).if_(T_VOID);
		cb.local_get(0).call(c.fn_f64_to_str).op(OP_RETURN);
		cb.end();
		cb.local_get(l_abs);
		op_trunc_u64(&mut cb, l_iv);
		cb.local_get(l_abs)
			.local_get(l_iv)
			.op(OP_F64_CONVERT_I64_U)
			.op(OP_F64_SUB)
			.local_set(l_frac);
		cb.i32_const(c.str_empty as i32).local_set(l_out);
		cb.local_get(l_iv).op(OP_I64_EQZ).if_(T_VOID);
		cb.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.local_set(l_out);
		cb.else_();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_iv).op(OP_I64_EQZ).br_if(1);
		cb.local_get(l_iv)
			.local_get(l_r)
			.op(OP_I64_EXTEND_I32_U)
			.op(OP_I64_REM_U)
			.op(OP_I32_WRAP_I64)
			.local_set(l_rem);
		cb.local_get(l_iv)
			.local_get(l_r)
			.op(OP_I64_EXTEND_I32_U)
			.op(OP_I64_DIV_U)
			.local_set(l_iv);
		cb.i32_const(c.stdlib.str_radix_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_rem)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.local_get(l_out)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.br(0);
		cb.end().end();
		cb.end();
		cb.local_get(l_frac).f64_const(0.0).op(OP_F64_GT).if_(T_VOID);
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_dot as i32)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.i32_const(0).local_set(l_steps);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_frac)
			.f64_const(0.0)
			.op(OP_F64_LE)
			.local_get(l_steps)
			.i32_const(16)
			.op(OP_I32_GE_U)
			.op(OP_I32_OR)
			.br_if(1);
		cb.local_get(l_frac)
			.local_get(l_r)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_MUL)
			.local_tee(l_frac);
		cb.op(OP_F64_FLOOR).op(OP_I64_TRUNC_F64_U).op(OP_I32_WRAP_I64).local_tee(l_dig);
		cb.i32_const(c.stdlib.str_radix_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_dig)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.local_set(l_rem);
		cb.local_get(l_out)
			.local_get(l_rem)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_frac)
			.local_get(l_dig)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_SUB)
			.local_set(l_frac);
		cb.local_get(l_steps).i32_const(1).op(OP_I32_ADD).local_set(l_steps);
		cb.br(0);
		cb.end().end();
		cb.end();
		cb.local_get(l_neg).if_(T_VOID);
		cb.i32_const(c.stdlib.str_minus as i32)
			.local_get(l_out)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_out);
		check_fn!(fn_num_to_radix_str, t, cb);
	}

	// fn_num_to_precision(f: f64, precVal: i64) -> i32
	// Undefined precVal returns ToString(f); outside 1..=100 throws RangeError.
	{
		let t = c.add_type(&[T_F64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_p = cb.add_local(T_I32);
		let l_neg = cb.add_local(T_I32);
		let l_abs = cb.add_local(T_F64);
		let l_exp = cb.add_local(T_I32);
		let l_tmp = cb.add_local(T_F64);
		let l_scale = cb.add_local(T_F64);
		let l_rounded = cb.add_local(T_F64);
		let l_out = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_err = cb.add_local(T_I64);
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0).call(c.fn_f64_to_str).op(OP_RETURN);
		cb.end();
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_p);
		cb.local_get(l_p)
			.i32_const(1)
			.op(OP_I32_LT_S)
			.local_get(l_p)
			.i32_const(100)
			.op(OP_I32_GT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_range_digits as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0).local_get(0).op(OP_F64_NE).if_(T_VOID);
		cb.i32_const(c.stdlib.str_nan as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.local_get(0)
			.op(OP_F64_SUB)
			.f64_const(0.0)
			.op(OP_F64_NE)
			.if_(T_VOID);
		cb.i32_const(c.stdlib.str_neg_inf as i32)
			.i32_const(c.stdlib.str_inf as i32)
			.local_get(0)
			.f64_const(0.0)
			.op(OP_F64_LT)
			.op(OP_SELECT)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(0).f64_const(0.0).op(OP_F64_EQ).if_(T_VOID);
		cb.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.local_set(l_out);
		cb.local_get(l_p).i32_const(1).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_dot as i32)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.i32_const(1).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_p).op(OP_I32_GE_S).br_if(1);
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.end();
		cb.local_get(l_out).op(OP_RETURN);
		cb.end();
		cb.local_get(0).f64_const(0.0).op(OP_F64_LT).local_set(l_neg);
		cb.local_get(0).op(OP_F64_ABS).local_tee(l_abs).local_set(l_tmp);
		cb.i32_const(0).local_set(l_exp);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_tmp).f64_const(10.0).op(OP_F64_LT).br_if(1);
		cb.local_get(l_tmp).f64_const(10.0).op(OP_F64_DIV).local_set(l_tmp);
		cb.local_get(l_exp).i32_const(1).op(OP_I32_ADD).local_set(l_exp);
		cb.br(0);
		cb.end().end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_tmp).f64_const(1.0).op(OP_F64_GE).br_if(1);
		cb.local_get(l_tmp).f64_const(10.0).op(OP_F64_MUL).local_set(l_tmp);
		cb.local_get(l_exp).i32_const(1).op(OP_I32_SUB).local_set(l_exp);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_p)
			.i32_const(1)
			.op(OP_I32_SUB)
			.call(c.stdlib.fn_jp_pow10)
			.local_set(l_scale);
		cb.local_get(l_tmp)
			.local_get(l_scale)
			.op(OP_F64_MUL)
			.f64_const(0.5)
			.op(OP_F64_ADD)
			.op(OP_F64_FLOOR)
			.local_tee(l_rounded);
		cb.local_get(l_scale).f64_const(10.0).op(OP_F64_MUL).op(OP_F64_GE).if_(T_VOID);
		cb.local_get(l_rounded).f64_const(10.0).op(OP_F64_DIV).local_set(l_rounded);
		cb.local_get(l_exp).i32_const(1).op(OP_I32_ADD).local_set(l_exp);
		cb.end();
		cb.local_get(l_exp)
			.i32_const(-6)
			.op(OP_I32_LT_S)
			.local_get(l_exp)
			.local_get(l_p)
			.op(OP_I32_GE_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_rounded)
			.local_get(l_scale)
			.op(OP_F64_DIV)
			.local_get(l_p)
			.i32_const(1)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.stdlib.fn_num_to_fixed)
			.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8 + 14)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_exp).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_minus as i32)
			.call(c.fn_str_concat)
			.i32_const(0)
			.local_get(l_exp)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.call(c.fn_f64_to_str)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.else_();
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_plus as i32)
			.call(c.fn_str_concat)
			.local_get(l_exp)
			.op(OP_F64_CONVERT_I32_U)
			.call(c.fn_f64_to_str)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.else_();
		cb.local_get(l_abs)
			.local_get(l_p)
			.i32_const(1)
			.op(OP_I32_SUB)
			.local_get(l_exp)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.stdlib.fn_num_to_fixed)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_neg).if_(T_VOID);
		cb.i32_const(c.stdlib.str_minus as i32)
			.local_get(l_out)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_out);
		check_fn!(fn_num_to_precision, t, cb);
	}
}

fn op_trunc_u64(cb: &mut CodeBuilder, dst: u32) {
	cb.op(OP_I64_TRUNC_F64_U).local_set(dst);
}

/// Wave 2 item 3: Date runtime with Howard Hinnant Gregorian calendar math,
/// ISO 8601 parsing (date-only=UTC, date-time without offset=local),
/// 6-digit signed years, Date.UTC 0..99 -> 1900..1999, and host clock/tz hooks
/// via IMP_GLOBAL_CALL ("__rw_date_now_ms", "__rw_tz_offset_min").
/// (MDN: Global_Objects/Date).
#[inline(never)]
fn emit_w2_date_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_date_now() -> f64
	{
		let t = c.add_type(&[], &[T_F64]);
		let mut cb = CodeBuilder::new(0);
		let l_res = cb.add_local(T_I64);
		let l_tag = cb.add_local(T_I32);
		cb.i32_const((c.stdlib.str_now_host + 8) as i32)
			.i32_const("__rw_date_now_ms".len() as i32)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(IMP_GLOBAL_CALL_IDX)
			.local_tee(l_res)
			.extract_tag_hi()
			.local_set(l_tag);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.if_(T_F64);
		cb.local_get(l_res).op(OP_F64_REINTERPRET_I64).op(OP_F64_FLOOR);
		cb.else_();
		cb.f64_const(0.0);
		cb.end();
		check_fn!(fn_date_now, t, cb);
	}

	// fn_date_tz_offset(ms: f64) -> i32 (minutes UTC - local, matching Date.getTimezoneOffset)
	{
		let t = c.add_type(&[T_F64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_res = cb.add_local(T_I64);
		let l_tag = cb.add_local(T_I32);
		cb.i32_const((c.stdlib.str_tz_host + 8) as i32)
			.i32_const("__rw_tz_offset_min".len() as i32)
			.local_get(0)
			.op(OP_I64_REINTERPRET_F64)
			.i64_const(VAL_UNDEF)
			.call(IMP_GLOBAL_CALL_IDX)
			.local_tee(l_res)
			.extract_tag_hi()
			.local_set(l_tag);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.if_(T_I32);
		cb.local_get(l_res)
			.op(OP_F64_REINTERPRET_I64)
			.call(c.fn_f64_to_i32);
		cb.else_();
		cb.i32_const(0);
		cb.end();
		check_fn!(fn_date_tz_offset, t, cb);
	}

	// fn_date_days_from_civil(y: i32, m: i32, d: i32) -> i32 (days since 1970-01-01)
	{
		let t = c.add_type(&[T_I32, T_I32, T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_y = cb.add_local(T_I32);
		let l_era = cb.add_local(T_I32);
		let l_yoe = cb.add_local(T_I32);
		let l_mp = cb.add_local(T_I32);
		let l_doy = cb.add_local(T_I32);
		let l_doe = cb.add_local(T_I32);
		cb.local_get(0)
			.local_get(1)
			.i32_const(2)
			.op(OP_I32_LE_S)
			.op(OP_I32_SUB)
			.local_set(l_y);
		cb.local_get(l_y).i32_const(0).op(OP_I32_GE_S).if_(T_I32);
		cb.local_get(l_y);
		cb.else_();
		cb.local_get(l_y).i32_const(399).op(OP_I32_SUB);
		cb.end();
		cb.i32_const(400).op(OP_I32_DIV_S).local_set(l_era);
		cb.local_get(l_y)
			.local_get(l_era)
			.i32_const(400)
			.op(OP_I32_MUL)
			.op(OP_I32_SUB)
			.local_set(l_yoe);
		cb.local_get(1)
			.i32_const(-3)
			.i32_const(9)
			.local_get(1)
			.i32_const(2)
			.op(OP_I32_GT_S)
			.op(OP_SELECT)
			.op(OP_I32_ADD)
			.local_set(l_mp);
		cb.i32_const(153)
			.local_get(l_mp)
			.op(OP_I32_MUL)
			.i32_const(2)
			.op(OP_I32_ADD)
			.i32_const(5)
			.op(OP_I32_DIV_S)
			.local_get(2)
			.op(OP_I32_ADD)
			.i32_const(1)
			.op(OP_I32_SUB)
			.local_set(l_doy);
		cb.local_get(l_yoe)
			.i32_const(365)
			.op(OP_I32_MUL)
			.local_get(l_yoe)
			.i32_const(4)
			.op(OP_I32_DIV_S)
			.op(OP_I32_ADD)
			.local_get(l_yoe)
			.i32_const(100)
			.op(OP_I32_DIV_S)
			.op(OP_I32_SUB)
			.local_get(l_doy)
			.op(OP_I32_ADD)
			.local_set(l_doe);
		cb.local_get(l_era)
			.i32_const(146097)
			.op(OP_I32_MUL)
			.local_get(l_doe)
			.op(OP_I32_ADD)
			.i32_const(719468)
			.op(OP_I32_SUB);
		check_fn!(fn_date_days_from_civil, t, cb);
	}

	// fn_date_civil_from_days(days: i32, outPtr: i32)
	// Writes +0 y:i32, +4 m:i32 (1..12), +8 d:i32 (1..31), +12 dow:i32 (0=Sun..6=Sat)
	{
		let t = c.add_type(&[T_I32, T_I32], &[]);
		let mut cb = CodeBuilder::new(2);
		let l_z = cb.add_local(T_I32);
		let l_era = cb.add_local(T_I32);
		let l_doe = cb.add_local(T_I32);
		let l_yoe = cb.add_local(T_I32);
		let l_y = cb.add_local(T_I32);
		let l_doy = cb.add_local(T_I32);
		let l_mp = cb.add_local(T_I32);
		let l_d = cb.add_local(T_I32);
		let l_m = cb.add_local(T_I32);
		let l_dow = cb.add_local(T_I32);
		cb.local_get(0)
			.i32_const(4)
			.op(OP_I32_ADD)
			.i32_const(7)
			.op(OP_I32_REM_S)
			.i32_const(7)
			.op(OP_I32_ADD)
			.i32_const(7)
			.op(OP_I32_REM_S)
			.local_set(l_dow);
		cb.local_get(0).i32_const(719468).op(OP_I32_ADD).local_set(l_z);
		cb.local_get(l_z).i32_const(0).op(OP_I32_GE_S).if_(T_I32);
		cb.local_get(l_z);
		cb.else_();
		cb.local_get(l_z).i32_const(146096).op(OP_I32_SUB);
		cb.end();
		cb.i32_const(146097).op(OP_I32_DIV_S).local_set(l_era);
		cb.local_get(l_z)
			.local_get(l_era)
			.i32_const(146097)
			.op(OP_I32_MUL)
			.op(OP_I32_SUB)
			.local_set(l_doe);
		cb.local_get(l_doe)
			.local_get(l_doe)
			.i32_const(1460)
			.op(OP_I32_DIV_S)
			.op(OP_I32_SUB)
			.local_get(l_doe)
			.i32_const(36524)
			.op(OP_I32_DIV_S)
			.op(OP_I32_ADD)
			.local_get(l_doe)
			.i32_const(146096)
			.op(OP_I32_DIV_S)
			.op(OP_I32_SUB)
			.i32_const(365)
			.op(OP_I32_DIV_S)
			.local_set(l_yoe);
		cb.local_get(l_yoe)
			.local_get(l_era)
			.i32_const(400)
			.op(OP_I32_MUL)
			.op(OP_I32_ADD)
			.local_set(l_y);
		cb.local_get(l_doe)
			.local_get(l_yoe)
			.i32_const(365)
			.op(OP_I32_MUL)
			.local_get(l_yoe)
			.i32_const(4)
			.op(OP_I32_DIV_S)
			.op(OP_I32_ADD)
			.local_get(l_yoe)
			.i32_const(100)
			.op(OP_I32_DIV_S)
			.op(OP_I32_SUB)
			.op(OP_I32_SUB)
			.local_set(l_doy);
		cb.i32_const(5)
			.local_get(l_doy)
			.op(OP_I32_MUL)
			.i32_const(2)
			.op(OP_I32_ADD)
			.i32_const(153)
			.op(OP_I32_DIV_S)
			.local_set(l_mp);
		cb.local_get(l_doy)
			.i32_const(153)
			.local_get(l_mp)
			.op(OP_I32_MUL)
			.i32_const(2)
			.op(OP_I32_ADD)
			.i32_const(5)
			.op(OP_I32_DIV_S)
			.op(OP_I32_SUB)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_set(l_d);
		cb.local_get(l_mp)
			.i32_const(3)
			.i32_const(-9)
			.local_get(l_mp)
			.i32_const(10)
			.op(OP_I32_LT_S)
			.op(OP_SELECT)
			.op(OP_I32_ADD)
			.local_set(l_m);
		cb.local_get(l_y)
			.local_get(l_m)
			.i32_const(2)
			.op(OP_I32_LE_S)
			.op(OP_I32_ADD)
			.local_set(l_y);
		cb.local_get(1).local_get(l_y).i32_store(0);
		cb.local_get(1).local_get(l_m).i32_store(4);
		cb.local_get(1).local_get(l_d).i32_store(8);
		cb.local_get(1).local_get(l_dow).i32_store(12);
		check_fn!(fn_date_civil_from_days, t, cb);
	}

	// fn_date_time_clip(ms: f64) -> f64 (NaN if non-finite or |ms| > 8.64e15)
	{
		let t = c.add_type(&[T_F64], &[T_F64]);
		let mut cb = CodeBuilder::new(1);
		cb.local_get(0)
			.local_get(0)
			.op(OP_F64_NE)
			.local_get(0)
			.op(OP_F64_ABS)
			.f64_const(8.64e15)
			.op(OP_F64_GT)
			.op(OP_I32_OR)
			.if_(T_F64);
		cb.f64_const(f64::NAN);
		cb.else_();
		cb.local_get(0).op(OP_F64_TRUNC);
		cb.end();
		check_fn!(fn_date_time_clip, t, cb);
	}

	// fn_date_utc(argc: i32, a0..a5: i64) -> f64
	// Any NaN/non-finite arg -> NaN; integer year in 0..=99 maps to 1900..=1999.
	{
		let t = c.add_type(&[T_I32, T_I64, T_I64, T_I64, T_I64, T_I64, T_I64], &[T_F64]);
		let mut cb = CodeBuilder::new(7);
		let l_y = cb.add_local(T_F64);
		let l_m = cb.add_local(T_F64);
		let l_d = cb.add_local(T_F64);
		let l_h = cb.add_local(T_F64);
		let l_mi = cb.add_local(T_F64);
		let l_s = cb.add_local(T_F64);
		let l_yadj = cb.add_local(T_F64);
		let l_madj = cb.add_local(T_F64);
		let l_days = cb.add_local(T_I32);
		let l_ms = cb.add_local(T_F64);

		cb.local_get(0).op(OP_I32_EQZ).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		let load_check = |cb: &mut CodeBuilder, arg_idx: u32, argc_min: i32, default: f64, dst: u32| {
			cb.f64_const(default).local_set(dst);
			cb.local_get(0).i32_const(argc_min).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(arg_idx).call(c.fn_to_f64).local_tee(dst);
			cb.local_get(dst)
				.op(OP_F64_SUB)
				.f64_const(0.0)
				.op(OP_F64_NE)
				.if_(T_VOID);
			cb.f64_const(f64::NAN).op(OP_RETURN);
			cb.end();
			cb.local_get(dst).op(OP_F64_TRUNC).local_set(dst);
			cb.end();
		};
		load_check(&mut cb, 1, 1, 0.0, l_y);
		load_check(&mut cb, 2, 2, 0.0, l_m);
		load_check(&mut cb, 3, 3, 1.0, l_d);
		load_check(&mut cb, 4, 4, 0.0, l_h);
		load_check(&mut cb, 5, 5, 0.0, l_mi);
		load_check(&mut cb, 6, 6, 0.0, l_s);

		cb.local_get(l_y)
			.f64_const(0.0)
			.op(OP_F64_GE)
			.local_get(l_y)
			.f64_const(99.0)
			.op(OP_F64_LE)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(l_y).f64_const(1900.0).op(OP_F64_ADD).local_set(l_y);
		cb.end();

		// Normalize month into 0..11 carrying overflow into year
		cb.local_get(l_m)
			.f64_const(12.0)
			.op(OP_F64_DIV)
			.op(OP_F64_FLOOR)
			.local_tee(l_yadj);
		cb.local_get(l_y).op(OP_F64_ADD).local_set(l_y);
		cb.local_get(l_m)
			.local_get(l_yadj)
			.f64_const(12.0)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.local_set(l_madj);
		// Guard absurd years before i32 civil conversion
		cb.local_get(l_y).op(OP_F64_ABS).f64_const(300000.0).op(OP_F64_GT).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_y)
			.call(c.fn_f64_to_i32)
			.local_get(l_madj)
			.call(c.fn_f64_to_i32)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_date_days_from_civil)
			.local_set(l_days);
		cb.local_get(l_days)
			.op_f64_convert_i32_s()
			.local_get(l_d)
			.f64_const(1.0)
			.op(OP_F64_SUB)
			.op(OP_F64_ADD)
			.f64_const(86_400_000.0)
			.op(OP_F64_MUL)
			.local_get(l_h)
			.f64_const(3_600_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_get(l_mi)
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_get(l_s)
			.f64_const(1_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_set(l_ms);
		cb.local_get(l_ms).call(c.stdlib.fn_date_time_clip);
		check_fn!(fn_date_utc, t, cb);
	}

	// fn_date_parse_iso(sVal: i64) -> f64
	// Date-only ISO strings parse as UTC; date-time without offset parses as local.
	{
		let t = c.add_type(&[T_I64], &[T_F64]);
		let mut cb = CodeBuilder::new(1);
		let l_s = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		let l_yneg = cb.add_local(T_I32);
		let l_y = cb.add_local(T_I32);
		let l_m = cb.add_local(T_I32);
		let l_d = cb.add_local(T_I32);
		let l_h = cb.add_local(T_I32);
		let l_mi = cb.add_local(T_I32);
		let l_sec = cb.add_local(T_I32);
		let l_msec = cb.add_local(T_I32);
		let l_has_time = cb.add_local(T_I32);
		let l_has_tz = cb.add_local(T_I32);
		let l_tz_min = cb.add_local(T_I32);
		let l_tz_neg = cb.add_local(T_I32);
		let l_tzh = cb.add_local(T_I32);
		let l_tzm = cb.add_local(T_I32);
		let l_fscale = cb.add_local(T_I32);
		let l_days = cb.add_local(T_I32);
		let l_ms = cb.add_local(T_F64);
		let l_ydigs = cb.add_local(T_I32);
		let l_k = cb.add_local(T_I32);

		cb.local_get(0)
			.call(c.fn_to_str)
			.i32_const(0)
			.call(c.stdlib.fn_str_trim)
			.local_tee(l_s)
			.i32_load(4)
			.local_set(l_len);
		cb.i32_const(0).local_set(l_i);
		cb.i32_const(0).local_set(l_yneg);
		cb.i32_const(4).local_set(l_ydigs);
		cb.local_get(l_len).i32_const(4).op(OP_I32_LT_U).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();

		// RFC 2822 / HTTP-date / Date.toString() fallback:
		// triggers when the trimmed string starts with an ASCII letter
		// (e.g. "Wed, 30 Dec 2026 18:00:00 GMT", "Dec 30, 2026 18:00:00 GMT")
		// or 1-2 digits followed by a space (e.g. "30 Dec 2026 18:00:00 GMT").
		{
			let l_rfc = cb.add_local(T_I32);
			let l_c0 = cb.add_local(T_I32);
			let l_m_acc = cb.add_local(T_I32);
			let l_c1 = cb.add_local(T_I32);
			let l_c2 = cb.add_local(T_I32);

			cb.local_get(l_s).i32_load8_u(8).local_set(l_c0);
			// is_alpha(c0)
			cb.local_get(l_c0)
				.i32_const(0x20)
				.op(OP_I32_OR)
				.i32_const(b'a' as i32)
				.op(OP_I32_SUB)
				.i32_const(26)
				.op(OP_I32_LT_U)
				.local_set(l_rfc);
			// || (is_digit(c0) && (s[1] == ' ' || s[2] == ' '))
			emit_is_digit(&mut cb, l_c0);
			cb.if_(T_VOID);
			cb.local_get(l_s)
				.i32_load8_u(9)
				.i32_const(b' ' as i32)
				.op(OP_I32_EQ)
				.local_get(l_s)
				.i32_load8_u(10)
				.i32_const(b' ' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_rfc);
			cb.end().end();

			cb.local_get(l_rfc).if_(T_VOID);
			// Wrap in a block so invalid syntax falls through to return NaN.
			cb.block(T_VOID);

			let skip_ws_comma = |cb: &mut CodeBuilder| {
				cb.block(T_VOID).loop_(T_VOID);
				cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
				cb.local_get(l_s)
					.local_get(l_i)
					.op(OP_I32_ADD)
					.i32_load8_u(8)
					.local_tee(l_ch);
				cb.i32_const(b' ' as i32)
					.op(OP_I32_EQ)
					.local_get(l_ch)
					.i32_const(b',' as i32)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.local_get(l_ch)
					.i32_const(b'\t' as i32)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.op(OP_I32_EQZ)
					.br_if(1);
				cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
				cb.br(0);
				cb.end().end();
			};

			let read_uint = |cb: &mut CodeBuilder, dst: u32| {
				cb.i32_const(0).local_set(dst);
				cb.i32_const(0).local_set(l_k);
				cb.block(T_VOID).loop_(T_VOID);
				cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
				cb.local_get(l_s)
					.local_get(l_i)
					.op(OP_I32_ADD)
					.i32_load8_u(8)
					.local_set(l_ch);
				emit_is_digit(cb, l_ch);
				cb.op(OP_I32_EQZ).br_if(1);
				cb.local_get(dst)
					.i32_const(10)
					.op(OP_I32_MUL)
					.local_get(l_ch)
					.i32_const(48)
					.op(OP_I32_SUB)
					.op(OP_I32_ADD)
					.local_set(dst);
				cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
				cb.local_get(l_k).i32_const(1).op(OP_I32_ADD).local_set(l_k);
				cb.br(0);
				cb.end().end();
			};

			let skip_alpha = |cb: &mut CodeBuilder| {
				cb.block(T_VOID).loop_(T_VOID);
				cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
				cb.local_get(l_s)
					.local_get(l_i)
					.op(OP_I32_ADD)
					.i32_load8_u(8)
					.i32_const(0x20)
					.op(OP_I32_OR)
					.i32_const(b'a' as i32)
					.op(OP_I32_SUB)
					.i32_const(26)
					.op(OP_I32_GE_U)
					.br_if(1);
				cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
				cb.br(0);
				cb.end().end();
			};

			// Reads 3-letter month prefix (case-insensitive) into dst (1..12 or 0) and skips rest of word.
			let read_month = |cb: &mut CodeBuilder, dst: u32| {
				cb.i32_const(0).local_set(dst);
				cb.local_get(l_i)
					.i32_const(3)
					.op(OP_I32_ADD)
					.local_get(l_len)
					.op(OP_I32_LE_U)
					.if_(T_VOID);
				cb.local_get(l_s)
					.local_get(l_i)
					.op(OP_I32_ADD)
					.i32_load8_u(8)
					.i32_const(0x20)
					.op(OP_I32_OR)
					.local_set(l_c0);
				cb.local_get(l_s)
					.local_get(l_i)
					.op(OP_I32_ADD)
					.i32_load8_u(9)
					.i32_const(0x20)
					.op(OP_I32_OR)
					.local_set(l_c1);
				cb.local_get(l_s)
					.local_get(l_i)
					.op(OP_I32_ADD)
					.i32_load8_u(10)
					.i32_const(0x20)
					.op(OP_I32_OR)
					.local_set(l_c2);
				cb.local_get(l_c0)
					.i32_const(16)
					.op(OP_I32_SHL)
					.local_get(l_c1)
					.i32_const(8)
					.op(OP_I32_SHL)
					.op(OP_I32_OR)
					.local_get(l_c2)
					.op(OP_I32_OR)
					.local_set(l_m_acc);
				let months: [(&[u8; 3], i32); 12] = [
					(b"jan", 1),
					(b"feb", 2),
					(b"mar", 3),
					(b"apr", 4),
					(b"may", 5),
					(b"jun", 6),
					(b"jul", 7),
					(b"aug", 8),
					(b"sep", 9),
					(b"oct", 10),
					(b"nov", 11),
					(b"dec", 12),
				];
				for (pat, num) in months {
					let code = ((pat[0] as i32) << 16) | ((pat[1] as i32) << 8) | (pat[2] as i32);
					cb.local_get(l_m_acc)
						.i32_const(code)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					cb.i32_const(num).local_set(dst);
					cb.end();
				}
				cb.end();
				skip_alpha(cb);
			};

			cb.i32_const(0).local_set(l_i);
			cb.i32_const(0).local_set(l_y);
			cb.i32_const(0).local_set(l_m);
			cb.i32_const(0).local_set(l_d);
			cb.i32_const(0).local_set(l_h);
			cb.i32_const(0).local_set(l_mi);
			cb.i32_const(0).local_set(l_sec);
			cb.i32_const(0).local_set(l_tz_min);
			cb.i32_const(0).local_set(l_has_tz);

			cb.local_get(l_s)
				.i32_load8_u(8)
				.i32_const(0x20)
				.op(OP_I32_OR)
				.i32_const(b'a' as i32)
				.op(OP_I32_SUB)
				.i32_const(26)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			// Starts with alpha: either Month name or Weekday name
			read_month(&mut cb, l_m);
			cb.local_get(l_m).i32_const(0).op(OP_I32_EQ).if_(T_VOID);
			// Weekday skipped; now parse either "DD Mon YYYY" or "Mon DD YYYY"
			skip_ws_comma(&mut cb);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_ch);
			emit_is_digit(&mut cb, l_ch);
			cb.if_(T_VOID);
			read_uint(&mut cb, l_d);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(2);
			skip_ws_comma(&mut cb);
			read_month(&mut cb, l_m);
			cb.local_get(l_m).op(OP_I32_EQZ).br_if(2);
			skip_ws_comma(&mut cb);
			read_uint(&mut cb, l_y);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(2);
			cb.else_();
			read_month(&mut cb, l_m);
			cb.local_get(l_m).op(OP_I32_EQZ).br_if(2);
			skip_ws_comma(&mut cb);
			read_uint(&mut cb, l_d);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(2);
			skip_ws_comma(&mut cb);
			read_uint(&mut cb, l_y);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(2);
			cb.end();
			cb.else_();
			// "Mon DD[,] YYYY"
			skip_ws_comma(&mut cb);
			read_uint(&mut cb, l_d);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(1);
			skip_ws_comma(&mut cb);
			read_uint(&mut cb, l_y);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(1);
			cb.end();
			cb.else_();
			// Starts with digit: "DD Mon YYYY"
			read_uint(&mut cb, l_d);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(1);
			skip_ws_comma(&mut cb);
			read_month(&mut cb, l_m);
			cb.local_get(l_m).op(OP_I32_EQZ).br_if(1);
			skip_ws_comma(&mut cb);
			read_uint(&mut cb, l_y);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(1);
			cb.end();

			// 2-digit year expansion & basic range checks
			cb.local_get(l_y).i32_const(100).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(l_y).i32_const(50).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_y).i32_const(1900).op(OP_I32_ADD).local_set(l_y);
			cb.else_();
			cb.local_get(l_y).i32_const(2000).op(OP_I32_ADD).local_set(l_y);
			cb.end().end();
			cb.local_get(l_m)
				.i32_const(1)
				.op(OP_I32_LT_S)
				.local_get(l_m)
				.i32_const(12)
				.op(OP_I32_GT_S)
				.op(OP_I32_OR)
				.local_get(l_d)
				.i32_const(1)
				.op(OP_I32_LT_S)
				.op(OP_I32_OR)
				.local_get(l_d)
				.i32_const(31)
				.op(OP_I32_GT_S)
				.op(OP_I32_OR)
				.br_if(0);

			// Optional time HH:mm(:ss)?
			skip_ws_comma(&mut cb);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_ch);
			emit_is_digit(&mut cb, l_ch);
			cb.if_(T_VOID);
			read_uint(&mut cb, l_h);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(2);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_const(b':' as i32)
				.op(OP_I32_NE)
				.br_if(2);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			read_uint(&mut cb, l_mi);
			cb.local_get(l_k).op(OP_I32_EQZ).br_if(2);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_const(b':' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			read_uint(&mut cb, l_sec);
			cb.end().end();
			cb.end().end();

			// Optional timezone: GMT / UTC / Z / [+-]HH:?MM
			skip_ws_comma(&mut cb);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_const(0x20)
				.op(OP_I32_OR)
				.local_set(l_c0);
			cb.local_get(l_c0)
				.i32_const(b'z' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_has_tz);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.else_();
			cb.local_get(l_c0)
				.i32_const(b'g' as i32)
				.op(OP_I32_EQ)
				.local_get(l_c0)
				.i32_const(b'u' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_has_tz);
			skip_alpha(&mut cb);
			cb.end().end();

			// Optional [+-]HH:?MM after GMT/UTC or standalone
			cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_ch);
			cb.local_get(l_ch)
				.i32_const(b'+' as i32)
				.op(OP_I32_EQ)
				.local_get(l_ch)
				.i32_const(b'-' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_has_tz);
			cb.local_get(l_ch).i32_const(b'-' as i32).op(OP_I32_EQ).local_set(l_tz_neg);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LE_U)
				.if_(T_VOID);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_const(48)
				.op(OP_I32_SUB)
				.i32_const(10)
				.op(OP_I32_MUL)
				.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(9)
				.i32_const(48)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.local_set(l_tzh);
			cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_set(l_i);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_const(b':' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.end().end();
			cb.i32_const(0).local_set(l_tzm);
			cb.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LE_U)
				.if_(T_VOID);
			cb.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_const(48)
				.op(OP_I32_SUB)
				.i32_const(10)
				.op(OP_I32_MUL)
				.local_get(l_s)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(9)
				.i32_const(48)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD)
				.local_set(l_tzm);
			cb.end();
			cb.local_get(l_tzh)
				.i32_const(60)
				.op(OP_I32_MUL)
				.local_get(l_tzm)
				.op(OP_I32_ADD)
				.local_set(l_tz_min);
			cb.local_get(l_tz_neg).if_(T_VOID);
			cb.i32_const(0).local_get(l_tz_min).op(OP_I32_SUB).local_set(l_tz_min);
			cb.end().end().end().end().end();

			cb.local_get(l_y)
				.local_get(l_m)
				.local_get(l_d)
				.call(c.stdlib.fn_date_days_from_civil)
				.local_set(l_days);
			cb.local_get(l_days)
				.op_f64_convert_i32_s()
				.f64_const(86_400_000.0)
				.op(OP_F64_MUL)
				.local_get(l_h)
				.op(OP_F64_CONVERT_I32_U)
				.f64_const(3_600_000.0)
				.op(OP_F64_MUL)
				.op(OP_F64_ADD)
				.local_get(l_mi)
				.op(OP_F64_CONVERT_I32_U)
				.f64_const(60_000.0)
				.op(OP_F64_MUL)
				.op(OP_F64_ADD)
				.local_get(l_sec)
				.op(OP_F64_CONVERT_I32_U)
				.f64_const(1_000.0)
				.op(OP_F64_MUL)
				.op(OP_F64_ADD)
				.local_set(l_ms);
			cb.local_get(l_has_tz).if_(T_VOID);
			cb.local_get(l_ms)
				.local_get(l_tz_min)
				.op_f64_convert_i32_s()
				.f64_const(60_000.0)
				.op(OP_F64_MUL)
				.op(OP_F64_SUB)
				.local_set(l_ms);
			cb.else_();
			cb.local_get(l_ms)
				.local_get(l_ms)
				.call(c.stdlib.fn_date_tz_offset)
				.op_f64_convert_i32_s()
				.f64_const(60_000.0)
				.op(OP_F64_MUL)
				.op(OP_F64_ADD)
				.local_set(l_ms);
			cb.end();
			cb.local_get(l_ms)
				.call(c.stdlib.fn_date_time_clip)
				.op(OP_RETURN);
			cb.end(); // block(T_VOID)
			cb.f64_const(f64::NAN).op(OP_RETURN);
			cb.end(); // if l_rfc
		}
		cb.local_get(l_s).i32_load8_u(8).local_tee(l_ch);
		cb.i32_const(b'+' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b'-' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_ch).i32_const(b'-' as i32).op(OP_I32_EQ).local_set(l_yneg);
		cb.i32_const(1).local_set(l_i);
		cb.i32_const(6).local_set(l_ydigs);
		cb.local_get(l_len).i32_const(7).op(OP_I32_LT_U).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end().end();

		// Parse year digits (4 or 6)
		cb.i32_const(0).local_set(l_y);
		cb.i32_const(0).local_set(l_k);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_k).local_get(l_ydigs).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.local_set(l_ch);
		emit_is_digit(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_y)
			.i32_const(10)
			.op(OP_I32_MUL)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_SUB)
			.op(OP_I32_ADD)
			.local_set(l_y);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.local_get(l_k).i32_const(1).op(OP_I32_ADD).local_set(l_k);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_yneg).if_(T_VOID);
		cb.local_get(l_y).op(OP_I32_EQZ).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN); // -000000 is invalid per ES spec
		cb.end();
		cb.i32_const(0).local_get(l_y).op(OP_I32_SUB).local_set(l_y);
		cb.end();

		cb.i32_const(1).local_set(l_m);
		cb.i32_const(1).local_set(l_d);
		cb.i32_const(0).local_set(l_h);
		cb.i32_const(0).local_set(l_mi);
		cb.i32_const(0).local_set(l_sec);
		cb.i32_const(0).local_set(l_msec);
		cb.i32_const(0).local_set(l_has_time);
		cb.i32_const(0).local_set(l_has_tz);
		cb.i32_const(0).local_set(l_tz_min);

		let parse_2d = |cb: &mut CodeBuilder, dst: u32| {
			cb.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.f64_const(f64::NAN).op(OP_RETURN);
			cb.end();
			cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
			emit_is_digit(cb, l_ch);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.f64_const(f64::NAN).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ch).i32_const(48).op(OP_I32_SUB).i32_const(10).op(OP_I32_MUL).local_set(dst);
			cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(9).local_set(l_ch);
			emit_is_digit(cb, l_ch);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.f64_const(f64::NAN).op(OP_RETURN);
			cb.end();
			cb.local_get(dst).local_get(l_ch).i32_const(48).op(OP_I32_SUB).op(OP_I32_ADD).local_set(dst);
			cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_set(l_i);
		};

		// Optional [-/]MM([-/]DD)? (1- or 2-digit M/D when separated by '/')
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.local_tee(l_ch);
		cb.i32_const(b'-' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b'/' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		parse_2d(&mut cb, l_m);
		cb.local_get(l_m)
			.i32_const(1)
			.op(OP_I32_LT_S)
			.local_get(l_m)
			.i32_const(12)
			.op(OP_I32_GT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.local_tee(l_ch);
		cb.i32_const(b'-' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b'/' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		parse_2d(&mut cb, l_d);
		cb.local_get(l_d)
			.i32_const(1)
			.op(OP_I32_LT_S)
			.local_get(l_d)
			.i32_const(31)
			.op(OP_I32_GT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end().end().end().end().end();

		// Optional [Tt ]HH:mm(:ss(.sss)?)?(Z|z| UTC| GMT|[+-]HH:?MM)?
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		cb.local_get(l_ch)
			.i32_const(b'T' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b't' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.local_get(l_ch)
			.i32_const(b' ' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_has_time);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		parse_2d(&mut cb, l_h);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(b':' as i32)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		parse_2d(&mut cb, l_mi);
		cb.local_get(l_h).i32_const(24).op(OP_I32_GT_S)
			.local_get(l_mi).i32_const(59).op(OP_I32_GT_S).op(OP_I32_OR).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(b':' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		parse_2d(&mut cb, l_sec);
		cb.local_get(l_sec).i32_const(59).op(OP_I32_GT_S).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(b'.' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.i32_const(100).local_set(l_fscale);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		emit_is_digit(&mut cb, l_ch);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.local_get(l_fscale).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
		cb.local_get(l_msec)
			.local_get(l_ch)
			.i32_const(48)
			.op(OP_I32_SUB)
			.local_get(l_fscale)
			.op(OP_I32_MUL)
			.op(OP_I32_ADD)
			.local_set(l_msec);
		cb.local_get(l_fscale).i32_const(10).op(OP_I32_DIV_S).local_set(l_fscale);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end().end().end().end().end();

		// Timezone offset: Z / z / " UTC" / " GMT" / [+-]HH:?MM
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		// Skip optional single space before timezone suffix (e.g. "2026-12-25 12:00:00 UTC")
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(b' ' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.end();
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		cb.local_get(l_ch)
			.i32_const(b'Z' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b'z' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_has_tz);
		cb.i32_const(0).local_set(l_tz_min);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		// Allow optional trailing " UTC" / " GMT" after Z (e.g. Date.prototype.toString() round-trip)
		cb.local_get(l_i)
			.i32_const(4)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(b' ' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		// Full case-insensitive check for "UTC" or "GMT" at l_i + 1..l_i + 4
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(9)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b'u' as i32)
			.op(OP_I32_EQ)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(10)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b't' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(11)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b'c' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(9)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b'g' as i32)
			.op(OP_I32_EQ)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(10)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b'm' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(11)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b't' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(4).op(OP_I32_ADD).local_set(l_i);
		cb.end().end().end();
		cb.else_();
		// Accept trailing "UTC" or "GMT" (full 3-char case-insensitive check)
		cb.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_ch)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b'u' as i32)
			.op(OP_I32_EQ)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(9)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b't' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(10)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b'c' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_ch)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b'g' as i32)
			.op(OP_I32_EQ)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(9)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b'm' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(10)
			.i32_const(0x20)
			.op(OP_I32_OR)
			.i32_const(b't' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_has_tz);
		cb.i32_const(0).local_set(l_tz_min);
		cb.local_get(l_i).i32_const(3).op(OP_I32_ADD).local_set(l_i);
		cb.end();
		cb.else_();
		cb.local_get(l_ch)
			.i32_const(b'+' as i32)
			.op(OP_I32_EQ)
			.local_get(l_ch)
			.i32_const(b'-' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_has_tz);
		cb.local_get(l_ch).i32_const(b'-' as i32).op(OP_I32_EQ).local_set(l_tz_neg);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		parse_2d(&mut cb, l_tzh);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_s)
			.local_get(l_i)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_const(b':' as i32)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.end().end();
		parse_2d(&mut cb, l_tzm);
		cb.local_get(l_tzh)
			.i32_const(60)
			.op(OP_I32_MUL)
			.local_get(l_tzm)
			.op(OP_I32_ADD)
			.local_set(l_tz_min);
		cb.local_get(l_tz_neg).if_(T_VOID);
		cb.i32_const(0).local_get(l_tz_min).op(OP_I32_SUB).local_set(l_tz_min);
		cb.end().end().end().end().end().end().end().end();

		// Reject trailing characters
		cb.local_get(l_i).local_get(l_len).op(OP_I32_NE).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();

		cb.local_get(l_y)
			.local_get(l_m)
			.local_get(l_d)
			.call(c.stdlib.fn_date_days_from_civil)
			.local_set(l_days);
		cb.local_get(l_days)
			.op_f64_convert_i32_s()
			.f64_const(86_400_000.0)
			.op(OP_F64_MUL)
			.local_get(l_h)
			.op(OP_F64_CONVERT_I32_U)
			.f64_const(3_600_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_get(l_mi)
			.op(OP_F64_CONVERT_I32_U)
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_get(l_sec)
			.op(OP_F64_CONVERT_I32_U)
			.f64_const(1_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_get(l_msec)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_F64_ADD)
			.local_set(l_ms);

		cb.local_get(l_has_time).if_(T_VOID);
		cb.local_get(l_has_tz).if_(T_VOID);
		cb.local_get(l_ms)
			.local_get(l_tz_min)
			.op_f64_convert_i32_s()
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.local_set(l_ms);
		cb.else_();
		// Date-time without offset parses as local
		cb.local_get(l_ms)
			.local_get(l_ms)
			.call(c.stdlib.fn_date_tz_offset)
			.op_f64_convert_i32_s()
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_set(l_ms);
		cb.end().end();
		cb.local_get(l_ms).call(c.stdlib.fn_date_time_clip);
		check_fn!(fn_date_parse_iso, t, cb);
	}

	// fn_date_new(argc: i32, a0..a5: i64) -> i64
	{
		let t = c.add_type(&[T_I32, T_I64, T_I64, T_I64, T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(7);
		let l_ms = cb.add_local(T_F64);
		let l_ptr = cb.add_local(T_I32);
		cb.local_get(0).op(OP_I32_EQZ).if_(T_VOID);
		cb.call(c.stdlib.fn_date_now).local_set(l_ms);
		cb.else_();
		cb.local_get(0).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(1).extract_tag_hi().i32_const(TAG_HI_STR).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(1)
			.call(c.stdlib.fn_date_parse_iso)
			.local_set(l_ms);
		cb.else_();
		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_I32);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_DATE)
			.op(OP_I32_EQ);
		cb.else_().i32_const(0).end();
		cb.if_(T_VOID);
		cb.local_get(1)
			.op(OP_I32_WRAP_I64)
			.i64_load(16)
			.op(OP_F64_REINTERPRET_I64)
			.local_set(l_ms);
		cb.else_();
		cb.local_get(1)
			.call(c.fn_to_f64)
			.call(c.stdlib.fn_date_time_clip)
			.local_set(l_ms);
		cb.end().end();
		cb.else_();
		// Multi-arg Date(y, m, d, h, mi, s) interprets components in local time
		cb.local_get(0)
			.local_get(1)
			.local_get(2)
			.local_get(3)
			.local_get(4)
			.local_get(5)
			.local_get(6)
			.call(c.stdlib.fn_date_utc)
			.local_tee(l_ms);
		cb.local_get(l_ms)
			.call(c.stdlib.fn_date_tz_offset)
			.op_f64_convert_i32_s()
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.call(c.stdlib.fn_date_time_clip)
			.local_set(l_ms);
		cb.end().end();
		cb.i32_const(32).call(c.fn_alloc).local_tee(l_ptr);
		cb.i32_const(HEAP_TAG_DATE).i32_store(0);
		cb.local_get(l_ptr).i32_const(0).i32_store(4);
		cb.local_get(l_ptr).i32_const(0).i32_store(8);
		cb.local_get(l_ptr).i32_const(0).i32_store(12);
		cb.local_get(l_ptr)
			.local_get(l_ms)
			.op(OP_I64_REINTERPRET_F64)
			.i64_store(16);
		cb.local_get(l_ptr).i64_const(0).i64_store(24);
		cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_OBJ);
		check_fn!(fn_date_new, t, cb);
	}

	// fn_date_get_part(datePtr: i32, part: i32, utc: i32) -> f64
	// part: 0=year, 1=month(0..11), 2=date(1..31), 3=day(0..6), 4=hours, 5=minutes, 6=seconds, 7=ms
	{
		let t = c.add_type(&[T_I32, T_I32, T_I32], &[T_F64]);
		let mut cb = CodeBuilder::new(3);
		let l_ms = cb.add_local(T_F64);
		let l_days_f = cb.add_local(T_F64);
		let l_days = cb.add_local(T_I32);
		let l_tod = cb.add_local(T_I32);
		let l_buf = cb.add_local(T_I32);
		let l_val = cb.add_local(T_I32);
		cb.local_get(0)
			.i64_load(16)
			.op(OP_F64_REINTERPRET_I64)
			.local_tee(l_ms);
		cb.local_get(l_ms).op(OP_F64_NE).if_(T_VOID);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();
		cb.local_get(2).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_ms)
			.local_get(l_ms)
			.call(c.stdlib.fn_date_tz_offset)
			.op_f64_convert_i32_s()
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.local_set(l_ms);
		cb.end();
		cb.local_get(l_ms)
			.f64_const(86_400_000.0)
			.op(OP_F64_DIV)
			.op(OP_F64_FLOOR)
			.local_tee(l_days_f);
		cb.call(c.fn_f64_to_i32).local_set(l_days);
		cb.local_get(l_ms)
			.local_get(l_days_f)
			.f64_const(86_400_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.call(c.fn_f64_to_i32)
			.local_set(l_tod);
		cb.local_get(1).i32_const(4).op(OP_I32_LT_U).if_(T_VOID);
		cb.i32_const(16).call(c.fn_alloc).local_set(l_buf);
		cb.local_get(l_days)
			.local_get(l_buf)
			.call(c.stdlib.fn_date_civil_from_days);
		cb.local_get(1).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_buf).i32_load(0).local_set(l_val);
		cb.else_();
		cb.local_get(1).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_load(4).i32_const(1).op(OP_I32_SUB).local_set(l_val);
		cb.else_();
		cb.local_get(1).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_buf).i32_load(8).local_set(l_val);
		cb.else_();
		cb.local_get(l_buf).i32_load(12).local_set(l_val);
		cb.end().end().end();
		cb.local_get(l_buf).call(c.fn_free);
		cb.local_get(l_val).op_f64_convert_i32_s().op(OP_RETURN);
		cb.end();
		cb.local_get(1).i32_const(4).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_tod)
			.i32_const(3_600_000)
			.op(OP_I32_DIV_S)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(1).i32_const(5).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_tod)
			.i32_const(3_600_000)
			.op(OP_I32_REM_S)
			.i32_const(60_000)
			.op(OP_I32_DIV_S)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(1).i32_const(6).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_tod)
			.i32_const(60_000)
			.op(OP_I32_REM_S)
			.i32_const(1_000)
			.op(OP_I32_DIV_S)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_tod)
			.i32_const(1_000)
			.op(OP_I32_REM_S)
			.op(OP_F64_CONVERT_I32_U);
		check_fn!(fn_date_get_part, t, cb);
	}

	// fn_date_pad_int(val: i32, width: i32) -> i32 (zero-padded ASCII digits)
	{
		let t = c.add_type(&[T_I32, T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_s = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		cb.local_get(0)
			.op(OP_F64_CONVERT_I32_U)
			.call(c.fn_f64_to_str)
			.local_tee(l_s)
			.i32_load(4)
			.local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(1).op(OP_I32_GE_U).br_if(1);
		cb.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.local_get(l_s)
			.call(c.fn_str_concat)
			.local_set(l_s);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_s);
		check_fn!(fn_date_pad_int, t, cb);
	}

	// fn_date_to_iso_string(datePtr: i32) -> i32
	// Throws RangeError on Invalid Date; uses 6-digit signed years outside 0000..9999.
	{
		let t = c.add_type(&[T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_ms = cb.add_local(T_F64);
		let l_days_f = cb.add_local(T_F64);
		let l_days = cb.add_local(T_I32);
		let l_tod = cb.add_local(T_I32);
		let l_buf = cb.add_local(T_I32);
		let l_y = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_err = cb.add_local(T_I64);
		cb.local_get(0)
			.i64_load(16)
			.op(OP_F64_REINTERPRET_I64)
			.local_tee(l_ms);
		cb.local_get(l_ms).op(OP_F64_NE).if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_RANGE_ERROR)
			.i32_const(c.stdlib.str_invalid_time as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_ms)
			.f64_const(86_400_000.0)
			.op(OP_F64_DIV)
			.op(OP_F64_FLOOR)
			.local_tee(l_days_f)
			.call(c.fn_f64_to_i32)
			.local_set(l_days);
		cb.local_get(l_ms)
			.local_get(l_days_f)
			.f64_const(86_400_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.call(c.fn_f64_to_i32)
			.local_set(l_tod);
		cb.i32_const(16).call(c.fn_alloc).local_set(l_buf);
		cb.local_get(l_days)
			.local_get(l_buf)
			.call(c.stdlib.fn_date_civil_from_days);
		cb.local_get(l_buf).i32_load(0).local_set(l_y);
		cb.local_get(l_y)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.if_(T_VOID);
		cb.i32_const(c.stdlib.str_minus as i32)
			.i32_const(0)
			.local_get(l_y)
			.op(OP_I32_SUB)
			.i32_const(6)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.else_();
		cb.local_get(l_y).i32_const(9999).op(OP_I32_GT_S).if_(T_VOID);
		cb.i32_const(c.stdlib.str_plus as i32)
			.local_get(l_y)
			.i32_const(6)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.else_();
		cb.local_get(l_y)
			.i32_const(4)
			.call(c.stdlib.fn_date_pad_int)
			.local_set(l_out);
		cb.end().end();
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_minus as i32)
			.call(c.fn_str_concat)
			.local_get(l_buf)
			.i32_load(4)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_minus as i32)
			.call(c.fn_str_concat)
			.local_get(l_buf)
			.i32_load(8)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_t_sep as i32)
			.call(c.fn_str_concat)
			.local_get(l_tod)
			.i32_const(3_600_000)
			.op(OP_I32_DIV_S)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_colon as i32)
			.call(c.fn_str_concat)
			.local_get(l_tod)
			.i32_const(3_600_000)
			.op(OP_I32_REM_S)
			.i32_const(60_000)
			.op(OP_I32_DIV_S)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_colon as i32)
			.call(c.fn_str_concat)
			.local_get(l_tod)
			.i32_const(60_000)
			.op(OP_I32_REM_S)
			.i32_const(1_000)
			.op(OP_I32_DIV_S)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_dot as i32)
			.call(c.fn_str_concat)
			.local_get(l_tod)
			.i32_const(1_000)
			.op(OP_I32_REM_S)
			.i32_const(3)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_z_suf as i32)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_buf).call(c.fn_free);
		cb.local_get(l_out);
		check_fn!(fn_date_to_iso_string, t, cb);
	}

	// fn_date_to_json(datePtr: i32) -> i64 (null on Invalid Date, else ISO string)
	{
		let t = c.add_type(&[T_I32], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_ms = cb.add_local(T_F64);
		cb.local_get(0)
			.i64_load(16)
			.op(OP_F64_REINTERPRET_I64)
			.local_tee(l_ms);
		cb.local_get(l_ms).op(OP_F64_NE).if_(T_I64);
		cb.i64_const(VAL_NULL);
		cb.else_();
		cb.local_get(0)
			.call(c.stdlib.fn_date_to_iso_string)
			.box_tag_from_payload(TAG_HI_STR);
		cb.end();
		check_fn!(fn_date_to_json, t, cb);
	}

	// fn_date_to_string(datePtr: i32) -> i32
	{
		let t = c.add_type(&[T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_ms = cb.add_local(T_F64);
		cb.local_get(0)
			.i64_load(16)
			.op(OP_F64_REINTERPRET_I64)
			.local_tee(l_ms);
		cb.local_get(l_ms).op(OP_F64_NE).if_(T_I32);
		cb.i32_const(c.stdlib.str_invalid_date as i32);
		cb.else_();
		cb.local_get(0)
			.call(c.stdlib.fn_date_to_iso_string)
			.i32_const(c.stdlib.str_gmt_suf as i32)
			.call(c.fn_str_concat);
		cb.end();
		check_fn!(fn_date_to_string, t, cb);
	}

	// fn_get_ctor_date() -> i64
	{
		let t = c.add_type(&[], &[T_I64]);
		let mut cb = CodeBuilder::new(0);
		let l_slot = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_val = cb.add_local(T_I64);
		cb.call(c.stdlib.fn_get_builtins_table)
			.i32_const(BUILTIN_SLOT_DATE * 4)
			.op(OP_I32_ADD)
			.local_tee(l_slot);
		cb.i32_load(0).local_tee(l_ptr);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const((c.stdlib_table_base + STDLIB_WRAP_DATE_CTOR) as i32)
			.i32_const(0)
			.call(c.fn_new_closure)
			.local_tee(l_val)
			.op(OP_I32_WRAP_I64)
			.local_set(l_ptr);
		for (k, w) in [
			(c.stdlib.str_now, STDLIB_WRAP_DATE_NOW),
			(c.stdlib.str_parse, STDLIB_WRAP_DATE_PARSE),
			(c.stdlib.str_utc, STDLIB_WRAP_DATE_UTC),
		] {
			cb.local_get(l_val)
				.i32_const(k as i32)
				.i32_const((c.stdlib_table_base + w) as i32)
				.i32_const(0)
				.call(c.fn_new_closure)
				.call(c.fn_obj_set)
				.op(OP_DROP);
		}
		cb.local_get(l_slot).local_get(l_ptr).i32_store(0);
		cb.end();
		cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
		check_fn!(fn_get_ctor_date, t, cb);
	}
}

/// Wave 2 items 7 & 11: TypedArray prototype methods and Uint8ClampedArray
/// IEEE-754 round-half-to-even clamping (MDN: Global_Objects/TypedArray,
/// Global_Objects/Uint8ClampedArray).
#[inline(never)]
fn emit_w2_ta_ext_helpers(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	// fn_clamp_u8_even(f: f64) -> i32 (0.5->0, 1.5->2, 2.5->2, 3.5->4, 2.6->3, NaN->0)
	{
		let t = c.add_type(&[T_F64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_floor = cb.add_local(T_F64);
		let l_diff = cb.add_local(T_F64);
		let l_ti = cb.add_local(T_I32);
		cb.local_get(0)
			.local_get(0)
			.op(OP_F64_NE)
			.local_get(0)
			.f64_const(0.0)
			.op(OP_F64_LE)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(0).op(OP_RETURN);
		cb.end();
		cb.local_get(0).f64_const(255.0).op(OP_F64_GE).if_(T_VOID);
		cb.i32_const(255).op(OP_RETURN);
		cb.end();
		cb.local_get(0).op(OP_F64_FLOOR).local_tee(l_floor);
		cb.local_get(0).op(OP_F64_SUB).op(OP_F64_NEG).local_set(l_diff);
		cb.local_get(l_diff).f64_const(0.5).op(OP_F64_GT).if_(T_VOID);
		cb.local_get(l_floor)
			.call(c.fn_f64_to_i32)
			.i32_const(1)
			.op(OP_I32_ADD)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_diff).f64_const(0.5).op(OP_F64_LT).if_(T_VOID);
		cb.local_get(l_floor).call(c.fn_f64_to_i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_floor).call(c.fn_f64_to_i32).local_tee(l_ti);
		cb.local_get(l_ti).i32_const(1).op(OP_I32_AND).op(OP_I32_ADD);
		check_fn!(fn_clamp_u8_even, t, cb);
	}

	// fn_ta_elem_write(taPtr: i32, idx: i32, val: i64)
	// Writes element idx for TA kinds 0..=8 (uses fn_clamp_u8_even for kind 8 = U8C).
	{
		let t = c.add_type(&[T_I32, T_I32, T_I64], &[]);
		let mut cb = CodeBuilder::new(3);
		let l_kind = cb.add_local(T_I32);
		let l_data = cb.add_local(T_I32);
		let l_f = cb.add_local(T_F64);
		let l_ab = cb.add_local(T_I32);
		let l_ext_id = cb.add_local(T_I32);
		let l_shift = cb.add_local(T_I32);
		cb.local_get(0).i32_load(4).local_set(l_kind);
		cb.local_get(2).call(c.fn_to_f64).local_set(l_f);
		cb.local_get(0).i32_load(8).local_tee(l_ab);
		cb.i32_load(12).local_tee(l_ext_id);
		cb.if_(T_VOID);
		cb.i32_const(0).local_set(l_shift);
		cb.local_get(l_kind)
			.i32_const(2)
			.op(OP_I32_GE_S)
			.local_get(l_kind)
			.i32_const(3)
			.op(OP_I32_LE_S)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(1).local_set(l_shift);
		cb.end();
		cb.local_get(l_kind)
			.i32_const(4)
			.op(OP_I32_GE_S)
			.local_get(l_kind)
			.i32_const(6)
			.op(OP_I32_LE_S)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.i32_const(2).local_set(l_shift);
		cb.end();
		cb.local_get(l_kind).i32_const(7).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(3).local_set(l_shift);
		cb.end();
		cb.local_get(l_ext_id)
			.local_get(0)
			.i32_load(12)
			.local_get(1)
			.local_get(l_shift)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_kind)
			.i32_const(1)
			.local_get(l_f)
			.op(OP_I64_REINTERPRET_F64)
			.call(IMP_EXT_AB_WRITE);
		cb.op(OP_RETURN);
		cb.end();
		cb.local_get(l_ab).i32_load(8).op(OP_I32_EQZ).if_(T_VOID);
		cb.op(OP_RETURN);
		cb.end();
		cb.local_get(l_ab)
			.i32_load(8)
			.local_get(0)
			.i32_load(12)
			.op(OP_I32_ADD)
			.local_set(l_data);
		cb.local_get(l_kind).i32_const(0).op(OP_I32_EQ)
			.local_get(l_kind).i32_const(1).op(OP_I32_EQ).op(OP_I32_OR).if_(T_VOID);
		cb.local_get(l_data)
			.local_get(1)
			.op(OP_I32_ADD)
			.local_get(l_f)
			.call(c.fn_f64_to_i32)
			.i32_store8(0);
		cb.else_();
		cb.local_get(l_kind).i32_const(8).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_data)
			.local_get(1)
			.op(OP_I32_ADD)
			.local_get(l_f)
			.call(c.stdlib.fn_clamp_u8_even)
			.i32_store8(0);
		cb.else_();
		cb.local_get(l_kind).i32_const(2).op(OP_I32_EQ)
			.local_get(l_kind).i32_const(3).op(OP_I32_EQ).op(OP_I32_OR).if_(T_VOID);
		cb.local_get(l_data)
			.local_get(1)
			.i32_const(1)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_f)
			.call(c.fn_f64_to_i32)
			.op_i32_store16();
		cb.else_();
		cb.local_get(l_kind).i32_const(4).op(OP_I32_EQ)
			.local_get(l_kind).i32_const(5).op(OP_I32_EQ).op(OP_I32_OR).if_(T_VOID);
		cb.local_get(l_data)
			.local_get(1)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_f)
			.call(c.fn_f64_to_i32)
			.i32_store(0);
		cb.else_();
		cb.local_get(l_kind).i32_const(6).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_data)
			.local_get(1)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_f)
			.op_f32_demote_store();
		cb.else_();
		cb.local_get(l_kind).i32_const(7).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_data)
			.local_get(1)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_f)
			.op_f64_store();
		cb.end().end().end().end().end().end();
		check_fn!(fn_ta_elem_write, t, cb);
	}

	// fn_ta_fill(ta: i64, val: i64, startVal: i64, endVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(4);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_s = cb.add_local(T_I32);
		let l_e = cb.add_local(T_I32);
		cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr).i32_load(20).local_set(l_len);
		cb.i32_const(0).local_set(l_s);
		cb.local_get(2).extract_tag_hi().i32_const(TAG_HI_UNDEF).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_len).local_get(2).call(c.stdlib.fn_arr_norm_idx).local_set(l_s);
		cb.end();
		cb.local_get(l_len).local_set(l_e);
		cb.local_get(3).extract_tag_hi().i32_const(TAG_HI_UNDEF).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_len).local_get(3).call(c.stdlib.fn_arr_norm_idx).local_set(l_e);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_s).local_get(l_e).op(OP_I32_GE_S).br_if(1);
		cb.local_get(l_ptr)
			.local_get(l_s)
			.local_get(1)
			.call(c.stdlib.fn_ta_elem_write);
		cb.local_get(l_s).i32_const(1).op(OP_I32_ADD).local_set(l_s);
		cb.br(0);
		cb.end().end();
		cb.local_get(0);
		check_fn!(fn_ta_fill, t, cb);
	}

	// fn_ta_copy_within(ta: i64, targetVal: i64, startVal: i64, endVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(4);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_to = cb.add_local(T_I32);
		let l_from = cb.add_local(T_I32);
		let l_fin = cb.add_local(T_I32);
		let l_cnt = cb.add_local(T_I32);
		let l_dir = cb.add_local(T_I32);
		cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr).i32_load(20).local_set(l_len);
		cb.local_get(l_len).local_get(1).call(c.stdlib.fn_arr_norm_idx).local_set(l_to);
		cb.i32_const(0).local_set(l_from);
		cb.local_get(2).extract_tag_hi().i32_const(TAG_HI_UNDEF).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_len).local_get(2).call(c.stdlib.fn_arr_norm_idx).local_set(l_from);
		cb.end();
		cb.local_get(l_len).local_set(l_fin);
		cb.local_get(3).extract_tag_hi().i32_const(TAG_HI_UNDEF).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_len).local_get(3).call(c.stdlib.fn_arr_norm_idx).local_set(l_fin);
		cb.end();
		cb.local_get(l_fin).local_get(l_from).op(OP_I32_SUB).local_set(l_cnt);
		cb.local_get(l_len).local_get(l_to).op(OP_I32_SUB).local_get(l_cnt).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(l_len).local_get(l_to).op(OP_I32_SUB).local_set(l_cnt);
		cb.end();
		cb.local_get(l_cnt).i32_const(0).op(OP_I32_LE_S).if_(T_VOID);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.i32_const(1).local_set(l_dir);
		cb.local_get(l_from).local_get(l_to).op(OP_I32_LT_S)
			.local_get(l_to).local_get(l_from).local_get(l_cnt).op(OP_I32_ADD).op(OP_I32_LT_S).op(OP_I32_AND).if_(T_VOID);
		cb.i32_const(-1).local_set(l_dir);
		cb.local_get(l_from).local_get(l_cnt).op(OP_I32_ADD).i32_const(1).op(OP_I32_SUB).local_set(l_from);
		cb.local_get(l_to).local_get(l_cnt).op(OP_I32_ADD).i32_const(1).op(OP_I32_SUB).local_set(l_to);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_cnt).i32_const(0).op(OP_I32_LE_S).br_if(1);
		cb.local_get(l_ptr)
			.local_get(l_to)
			.local_get(0)
			.local_get(l_from)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.call(c.stdlib.fn_ta_elem_write);
		cb.local_get(l_from).local_get(l_dir).op(OP_I32_ADD).local_set(l_from);
		cb.local_get(l_to).local_get(l_dir).op(OP_I32_ADD).local_set(l_to);
		cb.local_get(l_cnt).i32_const(1).op(OP_I32_SUB).local_set(l_cnt);
		cb.br(0);
		cb.end().end();
		cb.local_get(0);
		check_fn!(fn_ta_copy_within, t, cb);
	}

	// fn_ta_index_of(ta: i64, search: i64, fromVal: i64) -> i32 (strict ===)
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(20).local_set(l_len);
		cb.i32_const(0).local_set(l_i);
		cb.local_get(2).extract_tag_hi().i32_const(TAG_HI_UNDEF).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_len).local_get(2).call(c.stdlib.fn_arr_norm_idx).local_set(l_i);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.local_get(1)
			.call(c.stdlib.fn_strict_eq)
			.if_(T_VOID);
		cb.local_get(l_i).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(-1);
		check_fn!(fn_ta_index_of, t, cb);
	}

	// fn_ta_includes(ta: i64, search: i64, fromVal: i64) -> i32 (SameValueZero)
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(3);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(20).local_set(l_len);
		cb.i32_const(0).local_set(l_i);
		cb.local_get(2).extract_tag_hi().i32_const(TAG_HI_UNDEF).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_len).local_get(2).call(c.stdlib.fn_arr_norm_idx).local_set(l_i);
		cb.end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.local_get(1)
			.call(c.stdlib.fn_map_key_eq)
			.if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.i32_const(0);
		check_fn!(fn_ta_includes, t, cb);
	}

	// fn_ta_at(ta: i64, idxVal: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(2);
		let l_len = cb.add_local(T_I32);
		let l_idx = cb.add_local(T_I32);
		cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(20).local_set(l_len);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_idx);
		cb.local_get(l_idx).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(l_len).local_get(l_idx).op(OP_I32_ADD).local_set(l_idx);
		cb.end();
		cb.local_get(l_idx).i32_const(0).op(OP_I32_LT_S)
			.local_get(l_idx).local_get(l_len).op(OP_I32_GE_S).op(OP_I32_OR).if_(T_I64);
		cb.i64_const(VAL_UNDEF);
		cb.else_();
		cb.local_get(0)
			.local_get(l_idx)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get);
		cb.end();
		check_fn!(fn_ta_at, t, cb);
	}

	// fn_ta_foreach(ta: i64, cb: i64, thisArg: i64)
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[]);
		let mut cb = CodeBuilder::new(3);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_saved_this = cb.add_local(T_I64);
		cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(20).local_set(l_len);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.op(OP_DROP);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).br_if(1);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		check_fn!(fn_ta_foreach, t, cb);
	}

	// fn_ta_map(ta: i64, cb: i64, thisArg: i64) -> i64 (returns same-kind TypedArray)
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_bl = cb.add_local(T_I32);
		let l_data = cb.add_local(T_I32);
		let l_ab = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_res = cb.add_local(T_I64);
		let l_saved_this = cb.add_local(T_I64);
		cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr).i32_load(20).local_set(l_len);
		cb.local_get(l_ptr).i32_load(16).local_set(l_bl);
		cb.local_get(l_bl).call(c.fn_alloc).local_set(l_data);
		cb.i32_const(16).call(c.fn_alloc).local_tee(l_ab);
		cb.i32_const(7).i32_store(0);
		cb.local_get(l_ab).local_get(l_bl).i32_store(4);
		cb.local_get(l_ab).local_get(l_data).i32_store(8);
		cb.local_get(l_ab).i32_const(0).i32_store(12);
		cb.i32_const(24).call(c.fn_alloc).local_tee(l_out);
		cb.i32_const(8).i32_store(0);
		cb.local_get(l_out).local_get(l_ptr).i32_load(4).i32_store(4);
		cb.local_get(l_out).local_get(l_ab).i32_store(8);
		cb.local_get(l_out).i32_const(0).i32_store(12);
		cb.local_get(l_out).local_get(l_bl).i32_store(16);
		cb.local_get(l_out).local_get(l_len).i32_store(20);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.local_get(l_out).box_tag_from_payload(TAG_HI_TA).op(OP_RETURN);
		cb.end();
		cb.local_get(l_out)
			.local_get(l_i)
			.local_get(l_res)
			.call(c.stdlib.fn_ta_elem_write);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out).box_tag_from_payload(TAG_HI_TA);
		check_fn!(fn_ta_map, t, cb);
	}

	// fn_ta_filter(ta: i64, cb: i64, thisArg: i64) -> i64 (returns same-kind TypedArray)
	{
		let t = c.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(3);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_kept = cb.add_local(T_I64);
		let l_klen = cb.add_local(T_I32);
		let l_kitems = cb.add_local(T_I32);
		let l_bpe = cb.add_local(T_I32);
		let l_bl = cb.add_local(T_I32);
		let l_data = cb.add_local(T_I32);
		let l_ab = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_el = cb.add_local(T_I64);
		let l_res = cb.add_local(T_I64);
		let l_saved_this = cb.add_local(T_I64);
		cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr).i32_load(20).local_set(l_len);
		cb.i32_const(4).call(c.fn_new_arr).local_set(l_kept);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.local_set(l_el);
		cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
		cb.local_get(1)
			.i32_const(3)
			.local_get(l_el)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_res);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).br_if(1);
		cb.local_get(l_res).call(c.stdlib.fn_is_truthy).if_(T_VOID);
		cb.local_get(l_kept).local_get(l_el).call(c.fn_arr_push).op(OP_DROP);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		cb.local_get(l_kept).op(OP_I32_WRAP_I64).i32_load(4).local_set(l_klen);
		cb.local_get(l_kept).op(OP_I32_WRAP_I64).i32_load(12).local_set(l_kitems);
		cb.i32_const(1).local_set(l_bpe);
		cb.local_get(l_ptr).i32_load(4).local_tee(l_i);
		cb.i32_const(2).op(OP_I32_EQ).local_get(l_i).i32_const(3).op(OP_I32_EQ).op(OP_I32_OR).if_(T_VOID);
		cb.i32_const(2).local_set(l_bpe);
		cb.else_();
		cb.local_get(l_i).i32_const(4).op(OP_I32_GE_U).local_get(l_i).i32_const(6).op(OP_I32_LE_U).op(OP_I32_AND).if_(T_VOID);
		cb.i32_const(4).local_set(l_bpe);
		cb.else_();
		cb.local_get(l_i).i32_const(7).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(8).local_set(l_bpe);
		cb.end().end().end();
		cb.local_get(l_klen).local_get(l_bpe).op(OP_I32_MUL).local_tee(l_bl).call(c.fn_alloc).local_set(l_data);
		cb.i32_const(16).call(c.fn_alloc).local_tee(l_ab);
		cb.i32_const(7).i32_store(0);
		cb.local_get(l_ab).local_get(l_bl).i32_store(4);
		cb.local_get(l_ab).local_get(l_data).i32_store(8);
		cb.local_get(l_ab).i32_const(0).i32_store(12);
		cb.i32_const(24).call(c.fn_alloc).local_tee(l_out);
		cb.i32_const(8).i32_store(0);
		cb.local_get(l_out).local_get(l_ptr).i32_load(4).i32_store(4);
		cb.local_get(l_out).local_get(l_ab).i32_store(8);
		cb.local_get(l_out).i32_const(0).i32_store(12);
		cb.local_get(l_out).local_get(l_bl).i32_store(16);
		cb.local_get(l_out).local_get(l_klen).i32_store(20);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_klen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_i)
			.local_get(l_kitems)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.stdlib.fn_ta_elem_write);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out).box_tag_from_payload(TAG_HI_TA);
		check_fn!(fn_ta_filter, t, cb);
	}

	// fn_ta_reduce(ta: i64, cb: i64, hasInit: i32, init: i64) -> i64
	{
		let t = c.add_type(&[T_I64, T_I64, T_I32, T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(4);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_acc = cb.add_local(T_I64);
		let l_saved_this = cb.add_local(T_I64);
		let l_err = cb.add_local(T_I64);
		cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(20).local_set(l_len);
		cb.local_get(2).if_(T_VOID);
		cb.local_get(3).local_set(l_acc);
		cb.i32_const(0).local_set(l_i);
		cb.else_();
		cb.local_get(l_len).op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(BUILTIN_SLOT_TYPE_ERROR)
			.i32_const(c.stdlib.str_reduce_empty as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_new_error)
			.local_set(l_err);
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL).local_get(l_err).i64_store(0);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.f64_const(0.0)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.local_set(l_acc);
		cb.i32_const(1).local_set(l_i);
		cb.end();
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
		cb.local_get(1)
			.i32_const(4)
			.local_get(l_acc)
			.local_get(0)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.fn_arr_get)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.local_get(0)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(c.fn_call_closure)
			.local_set(l_acc);
		cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
		cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_acc);
		check_fn!(fn_ta_reduce, t, cb);
	}
}

/// Wave 3 stdlib additions: RegExp syntax validator, Date mutators/formatters,
/// Symbol + global registry, encodeURI/decodeURI/Component, Number.prototype.toExponential,
/// and multi-arg String.prototype.concat (MDN: Global_Objects/RegExp, Date, Symbol,
/// encodeURI, encodeURIComponent, decodeURI, decodeURIComponent, Number/toExponential,
/// String/concat).
#[inline(never)]
fn emit_w3_stdlib_additions(c: &mut Compiler<'_, '_>) {
	macro_rules! check_fn {
		($field:ident, $t:expr, $cb:expr) => {{
			let idx = c.add_func($t, $cb.encode_body());
			debug_assert_eq!(idx, c.stdlib.$field, stringify!($field));
		}};
	}

	let fn_new_error_id = c.stdlib.fn_new_error;
	let emit_throw = |cb: &mut CodeBuilder, slot: i32, msg_str: u32| {
		cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
		cb.i32_const(HDR_EXC_VAL)
			.i32_const(slot)
			.i32_const(msg_str as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.i64_const(VAL_UNDEF)
			.call(fn_new_error_id)
			.i64_store(0);
	};

	// fn_re_validate_syntax(patPtr: i32, flagsPtr: i32) -> i32 (0=ok, 1=bad pattern, 2=bad flags)
	{
		let t = c.add_type(&[T_I32, T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		let l_seen = cb.add_local(T_I32);
		let l_bit = cb.add_local(T_I32);
		let l_in_cls = cb.add_local(T_I32);
		let l_depth = cb.add_local(T_I32);
		let l_can_q = cb.add_local(T_I32);
		let l_has_prev = cb.add_local(T_I32);
		let l_prev = cb.add_local(T_I32);
		let l_next = cb.add_local(T_I32);
		let l_j = cb.add_local(T_I32);
		let l_qmin = cb.add_local(T_I32);
		let l_qmax = cb.add_local(T_I32);
		let l_has_comma = cb.add_local(T_I32);
		let l_has_max = cb.add_local(T_I32);
		let l_ok_q = cb.add_local(T_I32);

		// Validate flags (unique subset of g,i,m,s,y,u,d,v).
		cb.local_get(1).i32_load(4).local_set(l_len);
		cb.i32_const(0).local_set(l_seen);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(1).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		cb.i32_const(0).local_set(l_bit);
		for (b, mask) in [
			(b'g', 1),
			(b'i', 2),
			(b'm', 4),
			(b's', 8),
			(b'y', 16),
			(b'u', 32),
			(b'd', 64),
			(b'v', 128),
		] {
			cb.local_get(l_ch).i32_const(b as i32).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(mask).local_set(l_bit);
			cb.end();
		}
		cb.local_get(l_bit)
			.op(OP_I32_EQZ)
			.local_get(l_seen)
			.local_get(l_bit)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(2).op(OP_RETURN);
		cb.end();
		cb.local_get(l_seen).local_get(l_bit).op(OP_I32_OR).local_set(l_seen);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		// Validate pattern syntax.
		cb.local_get(0).i32_load(4).local_set(l_len);
		cb.i32_const(0).local_set(l_i);
		cb.i32_const(0).local_set(l_in_cls);
		cb.i32_const(0).local_set(l_depth);
		cb.i32_const(0).local_set(l_can_q);
		cb.i32_const(0).local_set(l_has_prev);
		cb.i32_const(0).local_set(l_prev);

		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);

		// Escape sequence
		cb.local_get(l_ch).i32_const(b'\\' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_tee(l_i);
		cb.local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		// Helper: when `l_i` points at escape specifier `l_next` inside `[...]`, advance `l_i`
		// over multi-byte escape payloads (`\xXX`, `\uXXXX`, `\u{...}`, `\p{...}`, `\P{...}`, `\cX`)
		// so trailing payload bytes (like `'0'` in `[\u0000- ]`) are not misread as literal range starts.
		let emit_is_hex = |cb: &mut CodeBuilder, l_b: u32| {
			cb.local_get(l_b)
				.i32_const(b'0' as i32)
				.op(OP_I32_GE_U)
				.local_get(l_b)
				.i32_const(b'9' as i32)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.local_get(l_b)
				.i32_const(b'a' as i32)
				.op(OP_I32_GE_U)
				.local_get(l_b)
				.i32_const(b'f' as i32)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.local_get(l_b)
				.i32_const(b'A' as i32)
				.op(OP_I32_GE_U)
				.local_get(l_b)
				.i32_const(b'F' as i32)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.op(OP_I32_OR);
		};
		let l_esc_k = cb.add_local(T_I32);
		let l_esc_b = cb.add_local(T_I32);
		let emit_skip_cls_escape_payload = |cb: &mut CodeBuilder| {
			// \xXX
			cb.local_get(l_next)
				.i32_const(b'x' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(9)
				.local_set(l_esc_b);
			emit_is_hex(cb, l_esc_b);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(10)
				.local_set(l_esc_b);
			emit_is_hex(cb, l_esc_b);
			cb.op(OP_I32_AND).if_(T_VOID);
			cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_set(l_i);
			cb.end();
			cb.end();
			cb.end();
			// \u{...} or \uXXXX
			cb.local_get(l_next)
				.i32_const(b'u' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(9)
				.i32_const(b'{' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_set(l_esc_k);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_esc_k)
				.local_get(l_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(0)
				.local_get(l_esc_k)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_const(b'}' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_esc_k).local_set(l_i);
			cb.br(2);
			cb.end();
			cb.local_get(l_esc_k)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_esc_k);
			cb.br(0);
			cb.end().end();
			cb.else_();
			cb.local_get(l_i)
				.i32_const(4)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			for off in 9u32..=12u32 {
				cb.local_get(0)
					.local_get(l_i)
					.op(OP_I32_ADD)
					.i32_load8_u(off)
					.local_set(l_esc_b);
				emit_is_hex(cb, l_esc_b);
				if off > 9 {
					cb.op(OP_I32_AND);
				}
			}
			cb.if_(T_VOID);
			cb.local_get(l_i).i32_const(4).op(OP_I32_ADD).local_set(l_i);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			// \p{...} / \P{...}
			cb.local_get(l_next)
				.i32_const(b'p' as i32)
				.op(OP_I32_EQ)
				.local_get(l_next)
				.i32_const(b'P' as i32)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_I32_ADD)
				.i32_load8_u(9)
				.i32_const(b'{' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_set(l_esc_k);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_esc_k)
				.local_get(l_len)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(0)
				.local_get(l_esc_k)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.i32_const(b'}' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_esc_k).local_set(l_i);
			cb.br(2);
			cb.end();
			cb.local_get(l_esc_k)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_esc_k);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.end();
			// \cX
			cb.local_get(l_next)
				.i32_const(b'c' as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_i)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_len)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.end();
			cb.end();
		};

		cb.local_get(l_in_cls).if_(T_VOID);
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_next);
		cb.local_get(l_next)
			.i32_const(b'd' as i32).op(OP_I32_EQ)
			.local_get(l_next).i32_const(b'D' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'w' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'W' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b's' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'S' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'p' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'P' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'u' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'x' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'c' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b't' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'n' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'r' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'f' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'v' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'b' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'0' as i32).op(OP_I32_GE_U)
			.local_get(l_next).i32_const(b'7' as i32).op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(0).local_set(l_has_prev);
		emit_skip_cls_escape_payload(&mut cb);
		cb.else_();
		cb.i32_const(1).local_set(l_has_prev);
		cb.local_get(l_next).local_set(l_prev);
		cb.end();
		cb.else_();
		cb.i32_const(1).local_set(l_can_q);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(1);
		cb.end();

		// Inside character class [...]
		cb.local_get(l_in_cls).if_(T_VOID);
		cb.local_get(l_ch).i32_const(b']' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(0).local_set(l_in_cls);
		cb.i32_const(1).local_set(l_can_q);
		cb.i32_const(0).local_set(l_has_prev);
		cb.else_();
		cb.local_get(l_ch)
			.i32_const(b'-' as i32)
			.op(OP_I32_EQ)
			.local_get(l_has_prev)
			.op(OP_I32_AND)
			.local_get(l_i)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LT_U)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(9).local_set(l_next);
		cb.local_get(l_next).i32_const(b']' as i32).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_next).i32_const(b'\\' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(10).local_set(l_next);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		// Skip range comparison for multi-char/control/class escapes like \u, \x, \t, \r, \d.
		cb.local_get(l_next)
			.i32_const(b'd' as i32).op(OP_I32_EQ)
			.local_get(l_next).i32_const(b'D' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'w' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'W' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b's' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'S' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'p' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'P' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'u' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'x' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'c' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b't' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'n' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'r' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'f' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'v' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'b' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_next).i32_const(b'0' as i32).op(OP_I32_GE_U)
			.local_get(l_next).i32_const(b'7' as i32).op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(0).local_set(l_has_prev);
		// Advance l_i to point at l_next, skip its payload, then advance past l_next.
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		emit_skip_cls_escape_payload(&mut cb);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(6);
		cb.end();
		cb.end();
		cb.local_get(l_next).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(l_prev).local_get(l_next).op(OP_I32_GT_U).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.end();
		cb.i32_const(0).local_set(l_has_prev);
		cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_set(l_i);
		cb.br(4);
		cb.end();
		cb.end();
		cb.local_get(l_ch).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
		cb.i32_const(1).local_set(l_has_prev);
		cb.local_get(l_ch).local_set(l_prev);
		cb.else_();
		cb.i32_const(0).local_set(l_has_prev);
		cb.end();
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(1);
		cb.end();

		// Outside character class
		cb.local_get(l_ch).i32_const(b'[' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(1).local_set(l_in_cls);
		cb.i32_const(0).local_set(l_has_prev);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		// Skip leading `^` in negated character class so `[^-0-9]` never treats `^` as a range start.
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).i32_const(b'^' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.end().end();
		cb.br(1);
		cb.end();

		cb.local_get(l_ch).i32_const(b'(' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_depth).i32_const(1).op(OP_I32_ADD).local_set(l_depth);
		cb.i32_const(0).local_set(l_can_q);
		// Skip (? modifier prefix if present so `?:`, `?=`, `?!`, `?<` do not trip quantifier check.
		cb.local_get(l_i)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LT_U)
			.if_(T_VOID);
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(9).i32_const(b'?' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_i).i32_const(2).op(OP_I32_ADD).local_tee(l_i);
		cb.local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.br(3);
		cb.end().end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(1);
		cb.end();

		cb.local_get(l_ch).i32_const(b')' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_depth).op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_depth).i32_const(1).op(OP_I32_SUB).local_set(l_depth);
		cb.i32_const(1).local_set(l_can_q);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(1);
		cb.end();

		cb.local_get(l_ch).i32_const(b'|' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(0).local_set(l_can_q);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(1);
		cb.end();

		cb.local_get(l_ch)
			.i32_const(b'*' as i32).op(OP_I32_EQ)
			.local_get(l_ch).i32_const(b'+' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.local_get(l_ch).i32_const(b'?' as i32).op(OP_I32_EQ).op(OP_I32_OR)
			.if_(T_VOID);
		cb.local_get(l_can_q).op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.i32_const(0).local_set(l_can_q);
		// Consume optional lazy `?`
		cb.local_get(l_i)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_get(l_len)
			.op(OP_I32_LT_U)
			.if_(T_VOID);
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(9).i32_const(b'?' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.end().end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(1);
		cb.end();

		// `{m}` / `{m,n}` quantifier check
		cb.local_get(l_ch).i32_const(b'{' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.i32_const(0).local_set(l_qmin);
		cb.i32_const(0).local_set(l_qmax);
		cb.i32_const(0).local_set(l_has_comma);
		cb.i32_const(0).local_set(l_has_max);
		cb.i32_const(0).local_set(l_ok_q);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_j).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0).local_get(l_j).op(OP_I32_ADD).i32_load8_u(8).local_set(l_next);
		emit_is_digit(&mut cb, l_next);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.i32_const(1).local_set(l_ok_q);
		cb.local_get(l_qmin).i32_const(10).op(OP_I32_MUL).local_get(l_next).i32_const(48).op(OP_I32_SUB).op(OP_I32_ADD).local_set(l_qmin);
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_ok_q).local_get(l_j).local_get(l_len).op(OP_I32_LT_U).op(OP_I32_AND).if_(T_VOID);
		cb.local_get(0).local_get(l_j).op(OP_I32_ADD).i32_load8_u(8).i32_const(b',' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.i32_const(1).local_set(l_has_comma);
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_j).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(0).local_get(l_j).op(OP_I32_ADD).i32_load8_u(8).local_set(l_next);
		emit_is_digit(&mut cb, l_next);
		cb.op(OP_I32_EQZ).br_if(1);
		cb.i32_const(1).local_set(l_has_max);
		cb.local_get(l_qmax).i32_const(10).op(OP_I32_MUL).local_get(l_next).i32_const(48).op(OP_I32_SUB).op(OP_I32_ADD).local_set(l_qmax);
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.br(0);
		cb.end().end();
		cb.end();
		cb.local_get(l_j).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(0).local_get(l_j).op(OP_I32_ADD).i32_load8_u(8).i32_const(b'}' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_can_q).op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end();
		cb.local_get(l_has_comma).local_get(l_has_max).op(OP_I32_AND).if_(T_VOID);
		cb.local_get(l_qmin).local_get(l_qmax).op(OP_I32_GT_U).if_(T_VOID);
		cb.i32_const(1).op(OP_RETURN);
		cb.end().end();
		cb.i32_const(0).local_set(l_can_q);
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		// Consume optional lazy `?` after `{m}` / `{m,n}` quantifier.
		cb.local_get(l_i).local_get(l_len).op(OP_I32_LT_U).if_(T_VOID);
		cb.local_get(0).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).i32_const(b'?' as i32).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.end().end();
		cb.br(4);
		cb.end().end().end();
		cb.i32_const(1).local_set(l_can_q);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(1);
		cb.end();

		cb.i32_const(1).local_set(l_can_q);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		cb.local_get(l_in_cls)
			.local_get(l_depth)
			.op(OP_I32_OR)
			.if_(T_I32);
		cb.i32_const(1);
		cb.else_();
		cb.i32_const(0);
		cb.end();
		check_fn!(fn_re_validate_syntax, t, cb);
	}

	// fn_date_set_time(datePtr: i32, msVal: i64) -> f64
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_F64]);
		let mut cb = CodeBuilder::new(2);
		let l_ms = cb.add_local(T_F64);
		cb.local_get(1)
			.call(c.fn_to_f64)
			.call(c.stdlib.fn_date_time_clip)
			.local_set(l_ms);
		cb.local_get(0)
			.local_get(l_ms)
			.op(OP_I64_REINTERPRET_F64)
			.i64_store(16);
		cb.local_get(l_ms);
		check_fn!(fn_date_set_time, t, cb);
	}

	// fn_date_set_part(datePtr: i32, argc: i32, startPart: i32, a0..a3: i64, utc: i32) -> f64
	// startPart: 0=FullYear(y,m,d), 1=Month(m,d), 2=Date(d), 4=Hours(h,mi,s,ms),
	//            5=Minutes(mi,s,ms), 6=Seconds(s,ms), 7=Milliseconds(ms)
	{
		let t = c.add_type(
			&[T_I32, T_I32, T_I32, T_I64, T_I64, T_I64, T_I64, T_I32],
			&[T_F64],
		);
		let mut cb = CodeBuilder::new(8);
		let l_ms = cb.add_local(T_F64);
		let l_days_f = cb.add_local(T_F64);
		let l_days = cb.add_local(T_I32);
		let l_tod = cb.add_local(T_I32);
		let l_buf = cb.add_local(T_I32);
		let l_y = cb.add_local(T_F64);
		let l_m = cb.add_local(T_F64);
		let l_d = cb.add_local(T_F64);
		let l_h = cb.add_local(T_F64);
		let l_mi = cb.add_local(T_F64);
		let l_s = cb.add_local(T_F64);
		let l_msec = cb.add_local(T_F64);
		let l_v = cb.add_local(T_F64);
		let l_yadj = cb.add_local(T_F64);
		let l_m0 = cb.add_local(T_F64);

		cb.local_get(1).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(0).f64_const(f64::NAN).op(OP_I64_REINTERPRET_F64).i64_store(16);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();

		cb.local_get(0)
			.i64_load(16)
			.op(OP_F64_REINTERPRET_I64)
			.local_tee(l_ms);
		cb.local_get(l_ms).op(OP_F64_NE).if_(T_VOID);
		// ECMA-262: setFullYear/setUTCFullYear on Invalid Date starts from +0.
		cb.local_get(2).op(OP_I32_EQZ).if_(T_VOID);
		cb.f64_const(0.0).local_set(l_ms);
		cb.else_();
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end().end();

		cb.local_get(7).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_ms)
			.local_get(l_ms)
			.call(c.stdlib.fn_date_tz_offset)
			.op_f64_convert_i32_s()
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.local_set(l_ms);
		cb.end();

		cb.local_get(l_ms)
			.f64_const(86_400_000.0)
			.op(OP_F64_DIV)
			.op(OP_F64_FLOOR)
			.local_tee(l_days_f)
			.call(c.fn_f64_to_i32)
			.local_set(l_days);
		cb.local_get(l_ms)
			.local_get(l_days_f)
			.f64_const(86_400_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.call(c.fn_f64_to_i32)
			.local_set(l_tod);
		cb.i32_const(16).call(c.fn_alloc).local_set(l_buf);
		cb.local_get(l_days)
			.local_get(l_buf)
			.call(c.stdlib.fn_date_civil_from_days);
		cb.local_get(l_buf).i32_load(0).op_f64_convert_i32_s().local_set(l_y);
		cb.local_get(l_buf).i32_load(4).op_f64_convert_i32_s().local_set(l_m);
		cb.local_get(l_buf).i32_load(8).op_f64_convert_i32_s().local_set(l_d);
		cb.local_get(l_buf).call(c.fn_free);
		cb.local_get(l_tod).i32_const(3_600_000).op(OP_I32_DIV_S).op(OP_F64_CONVERT_I32_U).local_set(l_h);
		cb.local_get(l_tod).i32_const(3_600_000).op(OP_I32_REM_S).i32_const(60_000).op(OP_I32_DIV_S).op(OP_F64_CONVERT_I32_U).local_set(l_mi);
		cb.local_get(l_tod).i32_const(60_000).op(OP_I32_REM_S).i32_const(1_000).op(OP_I32_DIV_S).op(OP_F64_CONVERT_I32_U).local_set(l_s);
		cb.local_get(l_tod).i32_const(1_000).op(OP_I32_REM_S).op(OP_F64_CONVERT_I32_U).local_set(l_msec);

		let assign_arg = |cb: &mut CodeBuilder, arg_local: u32, dst: u32, add_one: bool| {
			cb.local_get(arg_local).call(c.fn_to_f64).local_tee(l_v);
			cb.local_get(l_v)
				.op(OP_F64_SUB)
				.f64_const(0.0)
				.op(OP_F64_NE)
				.if_(T_VOID);
			cb.local_get(0).f64_const(f64::NAN).op(OP_I64_REINTERPRET_F64).i64_store(16);
			cb.f64_const(f64::NAN).op(OP_RETURN);
			cb.end();
			cb.local_get(l_v).op(OP_F64_TRUNC);
			if add_one {
				cb.f64_const(1.0).op(OP_F64_ADD);
			}
			cb.local_set(dst);
		};

		// Date parts (startPart 0, 1, 2)
		cb.local_get(2).i32_const(0).op(OP_I32_EQ).if_(T_VOID);
		assign_arg(&mut cb, 3, l_y, false);
		cb.local_get(1).i32_const(2).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 4, l_m, true);
		cb.end();
		cb.local_get(1).i32_const(3).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 5, l_d, false);
		cb.end();
		cb.end();

		cb.local_get(2).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
		assign_arg(&mut cb, 3, l_m, true);
		cb.local_get(1).i32_const(2).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 4, l_d, false);
		cb.end();
		cb.end();

		cb.local_get(2).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
		assign_arg(&mut cb, 3, l_d, false);
		cb.end();

		// Time parts (startPart 4, 5, 6, 7)
		cb.local_get(2).i32_const(4).op(OP_I32_EQ).if_(T_VOID);
		assign_arg(&mut cb, 3, l_h, false);
		cb.local_get(1).i32_const(2).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 4, l_mi, false);
		cb.end();
		cb.local_get(1).i32_const(3).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 5, l_s, false);
		cb.end();
		cb.local_get(1).i32_const(4).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 6, l_msec, false);
		cb.end();
		cb.end();

		cb.local_get(2).i32_const(5).op(OP_I32_EQ).if_(T_VOID);
		assign_arg(&mut cb, 3, l_mi, false);
		cb.local_get(1).i32_const(2).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 4, l_s, false);
		cb.end();
		cb.local_get(1).i32_const(3).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 5, l_msec, false);
		cb.end();
		cb.end();

		cb.local_get(2).i32_const(6).op(OP_I32_EQ).if_(T_VOID);
		assign_arg(&mut cb, 3, l_s, false);
		cb.local_get(1).i32_const(2).op(OP_I32_GE_U).if_(T_VOID);
		assign_arg(&mut cb, 4, l_msec, false);
		cb.end();
		cb.end();

		cb.local_get(2).i32_const(7).op(OP_I32_EQ).if_(T_VOID);
		assign_arg(&mut cb, 3, l_msec, false);
		cb.end();

		// Normalize month into 0..11 carrying overflow into year
		cb.local_get(l_m)
			.f64_const(1.0)
			.op(OP_F64_SUB)
			.local_tee(l_m0);
		cb.f64_const(12.0)
			.op(OP_F64_DIV)
			.op(OP_F64_FLOOR)
			.local_tee(l_yadj);
		cb.local_get(l_y).op(OP_F64_ADD).local_set(l_y);
		cb.local_get(l_m0)
			.local_get(l_yadj)
			.f64_const(12.0)
			.op(OP_F64_MUL)
			.op(OP_F64_SUB)
			.local_set(l_m0);
		cb.local_get(l_y).op(OP_F64_ABS).f64_const(300_000.0).op(OP_F64_GT).if_(T_VOID);
		cb.local_get(0).f64_const(f64::NAN).op(OP_I64_REINTERPRET_F64).i64_store(16);
		cb.f64_const(f64::NAN).op(OP_RETURN);
		cb.end();

		cb.local_get(l_y)
			.call(c.fn_f64_to_i32)
			.local_get(l_m0)
			.call(c.fn_f64_to_i32)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_date_days_from_civil)
			.op_f64_convert_i32_s()
			.local_get(l_d)
			.f64_const(1.0)
			.op(OP_F64_SUB)
			.op(OP_F64_ADD)
			.f64_const(86_400_000.0)
			.op(OP_F64_MUL)
			.local_get(l_h)
			.f64_const(3_600_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_get(l_mi)
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_get(l_s)
			.f64_const(1_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_get(l_msec)
			.op(OP_F64_ADD)
			.local_set(l_ms);

		cb.local_get(7).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_ms)
			.local_get(l_ms)
			.call(c.stdlib.fn_date_tz_offset)
			.op_f64_convert_i32_s()
			.f64_const(60_000.0)
			.op(OP_F64_MUL)
			.op(OP_F64_ADD)
			.local_set(l_ms);
		cb.end();

		cb.local_get(l_ms).call(c.stdlib.fn_date_time_clip).local_set(l_ms);
		cb.local_get(0)
			.local_get(l_ms)
			.op(OP_I64_REINTERPRET_F64)
			.i64_store(16);
		cb.local_get(l_ms);
		check_fn!(fn_date_set_part, t, cb);
	}

	// fn_date_to_date_string(datePtr: i32) -> i32 (e.g. "Thu Jan 01 1970" in local time)
	{
		let t = c.add_type(&[T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_ms = cb.add_local(T_F64);
		let l_dow = cb.add_local(T_I32);
		let l_mon = cb.add_local(T_I32);
		let l_day = cb.add_local(T_I32);
		let l_yr = cb.add_local(T_I32);
		cb.local_get(0)
			.i64_load(16)
			.op(OP_F64_REINTERPRET_I64)
			.local_tee(l_ms);
		cb.local_get(l_ms).op(OP_F64_NE).if_(T_VOID);
		cb.i32_const(c.stdlib.str_invalid_date as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0).i32_const(0).i32_const(0).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_yr);
		cb.local_get(0).i32_const(1).i32_const(0).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_mon);
		cb.local_get(0).i32_const(2).i32_const(0).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_day);
		cb.local_get(0).i32_const(3).i32_const(0).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_dow);
		cb.i32_const(c.stdlib.str_wd_names as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_dow)
			.i32_const(3)
			.op(OP_I32_MUL)
			.op(OP_I32_ADD)
			.i32_const(3)
			.call(c.stdlib.fn_str_substr_raw)
			.i32_const(c.stdlib.str_space1 as i32)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_mon_names as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_mon)
			.i32_const(3)
			.op(OP_I32_MUL)
			.op(OP_I32_ADD)
			.i32_const(3)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_space1 as i32)
			.call(c.fn_str_concat)
			.local_get(l_day)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_space1 as i32)
			.call(c.fn_str_concat)
			.local_get(l_yr)
			.i32_const(4)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat);
		check_fn!(fn_date_to_date_string, t, cb);
	}

	// fn_date_to_utc_string(datePtr: i32) -> i32 (e.g. "Thu, 01 Jan 1970 00:00:00 GMT")
	{
		let t = c.add_type(&[T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_ms = cb.add_local(T_F64);
		let l_yr = cb.add_local(T_I32);
		let l_mon = cb.add_local(T_I32);
		let l_day = cb.add_local(T_I32);
		let l_dow = cb.add_local(T_I32);
		let l_h = cb.add_local(T_I32);
		let l_mi = cb.add_local(T_I32);
		let l_s = cb.add_local(T_I32);
		cb.local_get(0)
			.i64_load(16)
			.op(OP_F64_REINTERPRET_I64)
			.local_tee(l_ms);
		cb.local_get(l_ms).op(OP_F64_NE).if_(T_VOID);
		cb.i32_const(c.stdlib.str_invalid_date as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0).i32_const(0).i32_const(1).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_yr);
		cb.local_get(0).i32_const(1).i32_const(1).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_mon);
		cb.local_get(0).i32_const(2).i32_const(1).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_day);
		cb.local_get(0).i32_const(3).i32_const(1).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_dow);
		cb.local_get(0).i32_const(4).i32_const(1).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_h);
		cb.local_get(0).i32_const(5).i32_const(1).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_mi);
		cb.local_get(0).i32_const(6).i32_const(1).call(c.stdlib.fn_date_get_part).call(c.fn_f64_to_i32).local_set(l_s);
		cb.i32_const(c.stdlib.str_wd_names as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_dow)
			.i32_const(3)
			.op(OP_I32_MUL)
			.op(OP_I32_ADD)
			.i32_const(3)
			.call(c.stdlib.fn_str_substr_raw)
			.i32_const(c.stdlib.str_comma_sp as i32)
			.call(c.fn_str_concat)
			.local_get(l_day)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_space1 as i32)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_mon_names as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.local_get(l_mon)
			.i32_const(3)
			.op(OP_I32_MUL)
			.op(OP_I32_ADD)
			.i32_const(3)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_space1 as i32)
			.call(c.fn_str_concat)
			.local_get(l_yr)
			.i32_const(4)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_space1 as i32)
			.call(c.fn_str_concat)
			.local_get(l_h)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_colon as i32)
			.call(c.fn_str_concat)
			.local_get(l_mi)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_colon as i32)
			.call(c.fn_str_concat)
			.local_get(l_s)
			.i32_const(2)
			.call(c.stdlib.fn_date_pad_int)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_gmt_sp as i32)
			.call(c.fn_str_concat);
		check_fn!(fn_date_to_utc_string, t, cb);
	}

	// fn_sym_new(desc: i64) -> i64 (HEAP_TAG_SYMBOL = 18, boxed as TAG_HI_OBJ)
	// Layout (16B): +0 tag=18, +4 id:i32, +8 desc_str_ptr:i32 (0 if undefined), +12 is_global:i32
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_tbl = cb.add_local(T_I32);
		let l_id = cb.add_local(T_I32);
		let l_desc = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		cb.call(c.stdlib.fn_get_builtins_table).local_tee(l_tbl);
		cb.i32_load((BUILTIN_SLOT_SYMBOL_COUNTER * 4) as u32)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_set(l_id);
		cb.local_get(l_tbl)
			.local_get(l_id)
			.i32_store((BUILTIN_SLOT_SYMBOL_COUNTER * 4) as u32);
		cb.i32_const(0).local_set(l_desc);
		cb.local_get(0)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(0).call(c.fn_to_str).local_set(l_desc);
		cb.end();
		cb.i32_const(16).call(c.fn_alloc).local_tee(l_ptr);
		cb.i32_const(HEAP_TAG_SYMBOL).i32_store(0);
		cb.local_get(l_ptr).local_get(l_id).i32_store(4);
		cb.local_get(l_ptr).local_get(l_desc).i32_store(8);
		cb.local_get(l_ptr).i32_const(0).i32_store(12);
		cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_OBJ);
		check_fn!(fn_sym_new, t, cb);
	}

	// fn_sym_for(key: i64) -> i64
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_tbl = cb.add_local(T_I32);
		let l_reg = cb.add_local(T_I64);
		let l_rev = cb.add_local(T_I64);
		let l_kval = cb.add_local(T_I64);
		let l_sym = cb.add_local(T_I64);
		cb.call(c.stdlib.fn_get_builtins_table).local_tee(l_tbl);
		cb.i32_load((BUILTIN_SLOT_SYMBOL_REG_MAP * 4) as u32).op(OP_I32_EQZ).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).call(c.stdlib.fn_map_new).local_set(l_reg);
		cb.i64_const(VAL_UNDEF).call(c.stdlib.fn_map_new).local_set(l_rev);
		cb.local_get(l_tbl)
			.local_get(l_reg)
			.op(OP_I32_WRAP_I64)
			.i32_store((BUILTIN_SLOT_SYMBOL_REG_MAP * 4) as u32);
		cb.local_get(l_tbl)
			.local_get(l_rev)
			.op(OP_I32_WRAP_I64)
			.i32_store((BUILTIN_SLOT_SYMBOL_REV_MAP * 4) as u32);
		cb.end();
		cb.local_get(l_tbl)
			.i32_load((BUILTIN_SLOT_SYMBOL_REG_MAP * 4) as u32)
			.box_tag_from_payload(TAG_HI_OBJ)
			.local_set(l_reg);
		cb.local_get(l_tbl)
			.i32_load((BUILTIN_SLOT_SYMBOL_REV_MAP * 4) as u32)
			.box_tag_from_payload(TAG_HI_OBJ)
			.local_set(l_rev);
		cb.local_get(0)
			.call(c.fn_to_str)
			.box_tag_from_payload(TAG_HI_STR)
			.local_set(l_kval);
		cb.local_get(l_reg)
			.local_get(l_kval)
			.call(c.stdlib.fn_map_get)
			.local_tee(l_sym);
		cb.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_sym).op(OP_RETURN);
		cb.end();
		cb.local_get(l_kval)
			.call(c.stdlib.fn_sym_new)
			.local_tee(l_sym);
		cb.op(OP_I32_WRAP_I64).i32_const(1).i32_store(12);
		cb.local_get(l_reg)
			.local_get(l_kval)
			.local_get(l_sym)
			.call(c.stdlib.fn_map_set)
			.op(OP_DROP);
		cb.local_get(l_rev)
			.local_get(l_sym)
			.local_get(l_kval)
			.call(c.stdlib.fn_map_set)
			.op(OP_DROP);
		cb.local_get(l_sym);
		check_fn!(fn_sym_for, t, cb);
	}

	// fn_sym_key_for(sym: i64) -> i64
	{
		let t = c.add_type(&[T_I64], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_tbl = cb.add_local(T_I32);
		cb.call(c.stdlib.fn_get_builtins_table).local_tee(l_tbl);
		cb.i32_load((BUILTIN_SLOT_SYMBOL_REV_MAP * 4) as u32).op(OP_I32_EQZ).if_(T_VOID);
		cb.i64_const(VAL_UNDEF).op(OP_RETURN);
		cb.end();
		cb.local_get(l_tbl)
			.i32_load((BUILTIN_SLOT_SYMBOL_REV_MAP * 4) as u32)
			.box_tag_from_payload(TAG_HI_OBJ)
			.local_get(0)
			.call(c.stdlib.fn_map_get);
		check_fn!(fn_sym_key_for, t, cb);
	}

	// fn_sym_to_str(symPtr: i32) -> i32 ("Symbol(desc)" or "Symbol()")
	{
		let t = c.add_type(&[T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_desc = cb.add_local(T_I32);
		cb.local_get(0).i32_load(8).local_tee(l_desc);
		cb.op(OP_I32_EQZ).if_(T_I32);
		cb.i32_const(c.stdlib.str_sym_prefix as i32)
			.i32_const(c.stdlib.str_rparen as i32)
			.call(c.fn_str_concat);
		cb.else_();
		cb.i32_const(c.stdlib.str_sym_prefix as i32)
			.local_get(l_desc)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_rparen as i32)
			.call(c.fn_str_concat);
		cb.end();
		check_fn!(fn_sym_to_str, t, cb);
	}

	// fn_get_ctor_symbol() -> i64
	{
		let str_ctor = c.intern_string("constructor");
		let str_to_str_tag = c.intern_string("toStringTag");
		let str_sym_to_str_tag_desc = c.intern_string("Symbol.toStringTag");
		let t = c.add_type(&[], &[T_I64]);
		let mut cb = CodeBuilder::new(0);
		let l_slot = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_val = cb.add_local(T_I64);
		let l_proto = cb.add_local(T_I64);
		cb.call(c.stdlib.fn_get_builtins_table)
			.i32_const(BUILTIN_SLOT_SYMBOL_CTOR * 4)
			.op(OP_I32_ADD)
			.local_tee(l_slot);
		cb.i32_load(0).local_tee(l_ptr);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.i32_const((c.stdlib_table_base + STDLIB_WRAP_SYMBOL_CTOR) as i32)
			.i32_const(0)
			.call(c.fn_new_closure)
			.local_tee(l_val)
			.op(OP_I32_WRAP_I64)
			.local_set(l_ptr);
		cb.i32_const(crate::compiler::PROTO_SLOT_SYMBOL)
			.call(c.fn_ensure_builtin_proto)
			.local_set(l_proto);
		cb.local_get(l_val)
			.i32_const(c.str_prototype as i32)
			.local_get(l_proto)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.local_get(l_proto)
			.i32_const(str_ctor as i32)
			.local_get(l_val)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		for (k, w) in [
			(c.stdlib.str_sym_for, STDLIB_WRAP_SYMBOL_FOR),
			(c.stdlib.str_sym_key_for, STDLIB_WRAP_SYMBOL_KEY_FOR),
		] {
			cb.local_get(l_val)
				.i32_const(k as i32)
				.i32_const((c.stdlib_table_base + w) as i32)
				.i32_const(0)
				.call(c.fn_new_closure)
				.call(c.fn_obj_set)
				.op(OP_DROP);
		}
		cb.local_get(l_val)
			.i32_const(str_to_str_tag as i32)
			.i32_const(str_sym_to_str_tag_desc as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.call(c.stdlib.fn_sym_new)
			.call(c.fn_obj_set)
			.op(OP_DROP);
		cb.local_get(l_slot).local_get(l_ptr).i32_store(0);
		cb.end();
		cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
		check_fn!(fn_get_ctor_symbol, t, cb);
	}

	// fn_uri_encode(val: i64, isComponent: i32) -> i32
	{
		let t = c.add_type(&[T_I64, T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_s = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_o = cb.add_local(T_I32);
		let l_b = cb.add_local(T_I32);
		let l_keep = cb.add_local(T_I32);

		cb.local_get(0).call(c.fn_to_str).local_tee(l_s).i32_load(4).local_set(l_len);
		cb.local_get(l_len)
			.i32_const(3)
			.op(OP_I32_MUL)
			.i32_const(8)
			.op(OP_I32_ADD)
			.call(c.fn_alloc)
			.local_tee(l_out);
		cb.i32_const(HEAP_TAG_STR).i32_store(0);
		cb.i32_const(0).local_set(l_i);
		cb.i32_const(0).local_set(l_o);

		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_b);
		cb.local_get(l_b).i32_const(65).op(OP_I32_GE_U)
			.local_get(l_b).i32_const(90).op(OP_I32_LE_U).op(OP_I32_AND)
			.local_get(l_b).i32_const(97).op(OP_I32_GE_U)
			.local_get(l_b).i32_const(122).op(OP_I32_LE_U).op(OP_I32_AND).op(OP_I32_OR)
			.local_get(l_b).i32_const(48).op(OP_I32_GE_U)
			.local_get(l_b).i32_const(57).op(OP_I32_LE_U).op(OP_I32_AND).op(OP_I32_OR)
			.local_set(l_keep);
		for ch in [b'-', b'_', b'.', b'!', b'~', b'*', b'\'', b'(', b')'] {
			cb.local_get(l_b)
				.i32_const(ch as i32)
				.op(OP_I32_EQ)
				.local_get(l_keep)
				.op(OP_I32_OR)
				.local_set(l_keep);
		}
		cb.local_get(1).op(OP_I32_EQZ).if_(T_VOID);
		for ch in [b';', b'/', b'?', b':', b'@', b'&', b'=', b'+', b'$', b',', b'#'] {
			cb.local_get(l_b)
				.i32_const(ch as i32)
				.op(OP_I32_EQ)
				.local_get(l_keep)
				.op(OP_I32_OR)
				.local_set(l_keep);
		}
		cb.end();

		cb.local_get(l_keep).if_(T_VOID);
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD).local_get(l_b).i32_store8(8);
		cb.local_get(l_o).i32_const(1).op(OP_I32_ADD).local_set(l_o);
		cb.else_();
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD).i32_const(b'%' as i32).i32_store8(8);
		cb.local_get(l_out)
			.local_get(l_o)
			.op(OP_I32_ADD)
			.i32_const(c.stdlib.str_hex_upper as i32)
			.local_get(l_b)
			.i32_const(4)
			.op(OP_I32_SHR_U)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_store8(9);
		cb.local_get(l_out)
			.local_get(l_o)
			.op(OP_I32_ADD)
			.i32_const(c.stdlib.str_hex_upper as i32)
			.local_get(l_b)
			.i32_const(0x0f)
			.op(OP_I32_AND)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_store8(10);
		cb.local_get(l_o).i32_const(3).op(OP_I32_ADD).local_set(l_o);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out).local_get(l_o).i32_store(4);
		cb.local_get(l_out);
		check_fn!(fn_uri_encode, t, cb);
	}

	// fn_uri_decode(val: i64, isComponent: i32) -> i32 (throws URIError on malformed % or UTF-8)
	{
		let t = c.add_type(&[T_I64, T_I32], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_s = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_o = cb.add_local(T_I32);
		let l_ch = cb.add_local(T_I32);
		let l_b0 = cb.add_local(T_I32);
		let l_b1 = cb.add_local(T_I32);
		let l_b2 = cb.add_local(T_I32);
		let l_b3 = cb.add_local(T_I32);
		let l_h1 = cb.add_local(T_I32);
		let l_h2 = cb.add_local(T_I32);
		let l_res = cb.add_local(T_I32);
		let l_need = cb.add_local(T_I32);
		let l_k = cb.add_local(T_I32);
		let l_saved_i = cb.add_local(T_I32);

		let parse_hex_byte = |cb: &mut CodeBuilder, pos_local: u32, dst: u32| {
			let hex_nib = |cb: &mut CodeBuilder, ch_l: u32, out_l: u32| {
				cb.i32_const(-1).local_set(out_l);
				cb.local_get(ch_l).i32_const(48).op(OP_I32_GE_U)
					.local_get(ch_l).i32_const(57).op(OP_I32_LE_U).op(OP_I32_AND).if_(T_VOID);
				cb.local_get(ch_l).i32_const(48).op(OP_I32_SUB).local_set(out_l);
				cb.else_();
				cb.local_get(ch_l).i32_const(65).op(OP_I32_GE_U)
					.local_get(ch_l).i32_const(70).op(OP_I32_LE_U).op(OP_I32_AND).if_(T_VOID);
				cb.local_get(ch_l).i32_const(55).op(OP_I32_SUB).local_set(out_l);
				cb.else_();
				cb.local_get(ch_l).i32_const(97).op(OP_I32_GE_U)
					.local_get(ch_l).i32_const(102).op(OP_I32_LE_U).op(OP_I32_AND).if_(T_VOID);
				cb.local_get(ch_l).i32_const(87).op(OP_I32_SUB).local_set(out_l);
				cb.end().end().end();
			};
			cb.local_get(pos_local).i32_const(2).op(OP_I32_ADD).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
			emit_throw(cb, BUILTIN_SLOT_URI_ERROR, c.stdlib.str_err_uri_malformed);
			cb.i32_const(c.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_s).local_get(pos_local).op(OP_I32_ADD).i32_load8_u(8).i32_const(b'%' as i32).op(OP_I32_NE).if_(T_VOID);
			emit_throw(cb, BUILTIN_SLOT_URI_ERROR, c.stdlib.str_err_uri_malformed);
			cb.i32_const(c.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_s).local_get(pos_local).op(OP_I32_ADD).i32_load8_u(9).local_set(l_ch);
			hex_nib(cb, l_ch, l_h1);
			cb.local_get(l_s).local_get(pos_local).op(OP_I32_ADD).i32_load8_u(10).local_set(l_ch);
			hex_nib(cb, l_ch, l_h2);
			cb.local_get(l_h1).i32_const(0).op(OP_I32_LT_S)
				.local_get(l_h2).i32_const(0).op(OP_I32_LT_S).op(OP_I32_OR).if_(T_VOID);
			emit_throw(cb, BUILTIN_SLOT_URI_ERROR, c.stdlib.str_err_uri_malformed);
			cb.i32_const(c.str_empty as i32).op(OP_RETURN);
			cb.end();
			cb.local_get(l_h1).i32_const(4).op(OP_I32_SHL).local_get(l_h2).op(OP_I32_OR).local_set(dst);
		};

		cb.local_get(0).call(c.fn_to_str).local_tee(l_s).i32_load(4).local_set(l_len);
		cb.local_get(l_len).i32_const(8).op(OP_I32_ADD).call(c.fn_alloc).local_tee(l_out);
		cb.i32_const(HEAP_TAG_STR).i32_store(0);
		cb.i32_const(0).local_set(l_i);
		cb.i32_const(0).local_set(l_o);

		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_s).local_get(l_i).op(OP_I32_ADD).i32_load8_u(8).local_set(l_ch);
		cb.local_get(l_ch).i32_const(b'%' as i32).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD).local_get(l_ch).i32_store8(8);
		cb.local_get(l_o).i32_const(1).op(OP_I32_ADD).local_set(l_o);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(1);
		cb.end();

		cb.local_get(l_i).local_set(l_saved_i);
		parse_hex_byte(&mut cb, l_i, l_b0);
		cb.local_get(l_i).i32_const(3).op(OP_I32_ADD).local_set(l_i);
		cb.local_get(l_b0).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
		cb.i32_const(0).local_set(l_res);
		cb.local_get(1).op(OP_I32_EQZ).if_(T_VOID);
		for ch in [b';', b'/', b'?', b':', b'@', b'&', b'=', b'+', b'$', b',', b'#'] {
			cb.local_get(l_b0).i32_const(ch as i32).op(OP_I32_EQ).local_get(l_res).op(OP_I32_OR).local_set(l_res);
		}
		cb.end();
		cb.local_get(l_res).if_(T_VOID);
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD)
			.local_get(l_s).local_get(l_saved_i).op(OP_I32_ADD).i32_load8_u(8).i32_store8(8);
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD)
			.local_get(l_s).local_get(l_saved_i).op(OP_I32_ADD).i32_load8_u(9).i32_store8(9);
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD)
			.local_get(l_s).local_get(l_saved_i).op(OP_I32_ADD).i32_load8_u(10).i32_store8(10);
		cb.local_get(l_o).i32_const(3).op(OP_I32_ADD).local_set(l_o);
		cb.else_();
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD).local_get(l_b0).i32_store8(8);
		cb.local_get(l_o).i32_const(1).op(OP_I32_ADD).local_set(l_o);
		cb.end();
		cb.br(1);
		cb.end();

		// Multi-byte UTF-8 percent-encoded sequence
		cb.i32_const(0).local_set(l_need);
		cb.local_get(l_b0).i32_const(0xc2).op(OP_I32_GE_U)
			.local_get(l_b0).i32_const(0xdf).op(OP_I32_LE_U).op(OP_I32_AND).if_(T_VOID);
		cb.i32_const(1).local_set(l_need);
		cb.else_();
		cb.local_get(l_b0).i32_const(0xe0).op(OP_I32_GE_U)
			.local_get(l_b0).i32_const(0xef).op(OP_I32_LE_U).op(OP_I32_AND).if_(T_VOID);
		cb.i32_const(2).local_set(l_need);
		cb.else_();
		cb.local_get(l_b0).i32_const(0xf0).op(OP_I32_GE_U)
			.local_get(l_b0).i32_const(0xf4).op(OP_I32_LE_U).op(OP_I32_AND).if_(T_VOID);
		cb.i32_const(3).local_set(l_need);
		cb.else_();
		emit_throw(&mut cb, BUILTIN_SLOT_URI_ERROR, c.stdlib.str_err_uri_malformed);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end().end().end();

		cb.i32_const(0).local_set(l_b1);
		cb.i32_const(0).local_set(l_b2);
		cb.i32_const(0).local_set(l_b3);
		cb.i32_const(0).local_set(l_k);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_k).local_get(l_need).op(OP_I32_GE_U).br_if(1);
		parse_hex_byte(&mut cb, l_i, l_ch);
		cb.local_get(l_ch).i32_const(0xc0).op(OP_I32_AND).i32_const(0x80).op(OP_I32_NE).if_(T_VOID);
		emit_throw(&mut cb, BUILTIN_SLOT_URI_ERROR, c.stdlib.str_err_uri_malformed);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(l_k).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_ch).local_set(l_b1);
		cb.else_();
		cb.local_get(l_k).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_ch).local_set(l_b2);
		cb.else_();
		cb.local_get(l_ch).local_set(l_b3);
		cb.end().end();
		cb.local_get(l_i).i32_const(3).op(OP_I32_ADD).local_set(l_i);
		cb.local_get(l_k).i32_const(1).op(OP_I32_ADD).local_set(l_k);
		cb.br(0);
		cb.end().end();

		// Reject overlong encodings, UTF-16 surrogates, and > U+10FFFF
		cb.local_get(l_b0).i32_const(0xe0).op(OP_I32_EQ)
			.local_get(l_b1).i32_const(0xa0).op(OP_I32_LT_U).op(OP_I32_AND)
			.local_get(l_b0).i32_const(0xed).op(OP_I32_EQ)
			.local_get(l_b1).i32_const(0xa0).op(OP_I32_GE_U).op(OP_I32_AND).op(OP_I32_OR)
			.local_get(l_b0).i32_const(0xf0).op(OP_I32_EQ)
			.local_get(l_b1).i32_const(0x90).op(OP_I32_LT_U).op(OP_I32_AND).op(OP_I32_OR)
			.local_get(l_b0).i32_const(0xf4).op(OP_I32_EQ)
			.local_get(l_b1).i32_const(0x90).op(OP_I32_GE_U).op(OP_I32_AND).op(OP_I32_OR)
			.if_(T_VOID);
		emit_throw(&mut cb, BUILTIN_SLOT_URI_ERROR, c.stdlib.str_err_uri_malformed);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end();

		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD).local_get(l_b0).i32_store8(8);
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD).local_get(l_b1).i32_store8(9);
		cb.local_get(l_o).i32_const(2).op(OP_I32_ADD).local_set(l_o);
		cb.local_get(l_need).i32_const(2).op(OP_I32_GE_U).if_(T_VOID);
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD).local_get(l_b2).i32_store8(8);
		cb.local_get(l_o).i32_const(1).op(OP_I32_ADD).local_set(l_o);
		cb.end();
		cb.local_get(l_need).i32_const(3).op(OP_I32_EQ).if_(T_VOID);
		cb.local_get(l_out).local_get(l_o).op(OP_I32_ADD).local_get(l_b3).i32_store8(8);
		cb.local_get(l_o).i32_const(1).op(OP_I32_ADD).local_set(l_o);
		cb.end();
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out).local_get(l_o).i32_store(4);
		cb.local_get(l_out);
		check_fn!(fn_uri_decode, t, cb);
	}

	// fn_num_to_exponential(f: f64, fracVal: i64) -> i32
	{
		let t = c.add_type(&[T_F64, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_has_d = cb.add_local(T_I32);
		let l_d = cb.add_local(T_I32);
		let l_neg = cb.add_local(T_I32);
		let l_tmp = cb.add_local(T_F64);
		let l_exp = cb.add_local(T_I32);
		let l_scale = cb.add_local(T_F64);
		let l_rounded = cb.add_local(T_F64);
		let l_out = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);

		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.local_set(l_has_d);
		cb.i32_const(0).local_set(l_d);
		cb.local_get(l_has_d).if_(T_VOID);
		cb.local_get(1).call(c.fn_to_f64).call(c.fn_f64_to_i32).local_set(l_d);
		cb.local_get(l_d)
			.i32_const(0)
			.op(OP_I32_LT_S)
			.local_get(l_d)
			.i32_const(100)
			.op(OP_I32_GT_S)
			.op(OP_I32_OR)
			.if_(T_VOID);
		emit_throw(&mut cb, BUILTIN_SLOT_RANGE_ERROR, c.stdlib.str_range_exp);
		cb.i32_const(c.str_empty as i32).op(OP_RETURN);
		cb.end().end();

		cb.local_get(0).local_get(0).op(OP_F64_NE).if_(T_VOID);
		cb.i32_const(c.stdlib.str_nan as i32).op(OP_RETURN);
		cb.end();
		cb.local_get(0)
			.local_get(0)
			.op(OP_F64_SUB)
			.f64_const(0.0)
			.op(OP_F64_NE)
			.if_(T_VOID);
		cb.i32_const(c.stdlib.str_neg_inf as i32)
			.i32_const(c.stdlib.str_inf as i32)
			.local_get(0)
			.f64_const(0.0)
			.op(OP_F64_LT)
			.op(OP_SELECT)
			.op(OP_RETURN);
		cb.end();

		cb.local_get(0).f64_const(0.0).op(OP_F64_EQ).if_(T_VOID);
		cb.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.local_set(l_out);
		cb.local_get(l_has_d).local_get(l_d).i32_const(0).op(OP_I32_GT_S).op(OP_I32_AND).if_(T_VOID);
		cb.local_get(l_out).i32_const(c.stdlib.str_dot as i32).call(c.fn_str_concat).local_set(l_out);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_d).op(OP_I32_GE_S).br_if(1);
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.end();
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8 + 14)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_plus as i32)
			.call(c.fn_str_concat)
			.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.op(OP_RETURN);
		cb.end();

		cb.local_get(0).f64_const(0.0).op(OP_F64_LT).local_set(l_neg);
		cb.local_get(0).op(OP_F64_ABS).local_set(l_tmp);
		cb.i32_const(0).local_set(l_exp);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_tmp).f64_const(10.0).op(OP_F64_LT).br_if(1);
		cb.local_get(l_tmp).f64_const(10.0).op(OP_F64_DIV).local_set(l_tmp);
		cb.local_get(l_exp).i32_const(1).op(OP_I32_ADD).local_set(l_exp);
		cb.br(0);
		cb.end().end();
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_tmp).f64_const(1.0).op(OP_F64_GE).br_if(1);
		cb.local_get(l_tmp).f64_const(10.0).op(OP_F64_MUL).local_set(l_tmp);
		cb.local_get(l_exp).i32_const(1).op(OP_I32_SUB).local_set(l_exp);
		cb.br(0);
		cb.end().end();

		cb.local_get(l_has_d).if_(T_VOID);
		cb.local_get(l_d).call(c.stdlib.fn_jp_pow10).local_set(l_scale);
		cb.local_get(l_tmp)
			.local_get(l_scale)
			.op(OP_F64_MUL)
			.f64_const(0.5)
			.op(OP_F64_ADD)
			.op(OP_F64_FLOOR)
			.local_tee(l_rounded);
		cb.local_get(l_scale).f64_const(10.0).op(OP_F64_MUL).op(OP_F64_GE).if_(T_VOID);
		cb.local_get(l_rounded).f64_const(10.0).op(OP_F64_DIV).local_set(l_rounded);
		cb.local_get(l_exp).i32_const(1).op(OP_I32_ADD).local_set(l_exp);
		cb.end();
		cb.local_get(l_rounded)
			.local_get(l_scale)
			.op(OP_F64_DIV)
			.local_get(l_d)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(c.stdlib.fn_num_to_fixed)
			.local_set(l_out);
		cb.else_();
		cb.local_get(l_tmp).call(c.fn_f64_to_str).local_set(l_out);
		cb.end();

		cb.local_get(l_out)
			.i32_const(c.stdlib.str_hex_digits as i32)
			.i32_const(8 + 14)
			.op(OP_I32_ADD)
			.i32_const(1)
			.call(c.stdlib.fn_str_substr_raw)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.local_get(l_exp).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_minus as i32)
			.call(c.fn_str_concat)
			.i32_const(0)
			.local_get(l_exp)
			.op(OP_I32_SUB)
			.op(OP_F64_CONVERT_I32_U)
			.call(c.fn_f64_to_str)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.else_();
		cb.local_get(l_out)
			.i32_const(c.stdlib.str_plus as i32)
			.call(c.fn_str_concat)
			.local_get(l_exp)
			.op(OP_F64_CONVERT_I32_U)
			.call(c.fn_f64_to_str)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_neg).if_(T_VOID);
		cb.i32_const(c.stdlib.str_minus as i32)
			.local_get(l_out)
			.call(c.fn_str_concat)
			.local_set(l_out);
		cb.end();
		cb.local_get(l_out);
		check_fn!(fn_num_to_exponential, t, cb);
	}

	// fn_str_concat_arr(selfPtr: i32, argsArr: i64) -> i32
	// Single-pass total-length sum + one allocation so 3+ arg String.prototype.concat is O(total).
	{
		let t = c.add_type(&[T_I32, T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(2);
		let l_aptr = cb.add_local(T_I32);
		let l_alen = cb.add_local(T_I32);
		let l_items = cb.add_local(T_I32);
		let l_strs = cb.add_local(T_I32);
		let l_total = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_sp = cb.add_local(T_I32);
		let l_slen = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I32);
		let l_pos = cb.add_local(T_I32);
		let l_j = cb.add_local(T_I32);

		cb.local_get(1)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.local_get(1).op(OP_I32_WRAP_I64).local_tee(l_aptr).i32_load(4).local_tee(l_alen);
		cb.op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(0).op(OP_RETURN);
		cb.end();
		cb.local_get(l_aptr).i32_load(12).local_set(l_items);
		cb.local_get(l_alen).i32_const(2).op(OP_I32_SHL).call(c.fn_alloc).local_set(l_strs);
		cb.local_get(0).i32_load(4).local_set(l_total);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_alen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_items)
			.local_get(l_i)
			.i32_const(3)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i64_load(0)
			.call(c.fn_to_str)
			.local_set(l_sp);
		cb.local_get(l_strs)
			.local_get(l_i)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.local_get(l_sp)
			.i32_store(0);
		cb.local_get(l_total)
			.local_get(l_sp)
			.i32_load(4)
			.op(OP_I32_ADD)
			.local_set(l_total);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();

		cb.local_get(l_total)
			.i32_const(8)
			.op(OP_I32_ADD)
			.call(c.fn_alloc)
			.local_tee(l_out);
		cb.i32_const(HEAP_TAG_STR).i32_store(0);
		cb.local_get(l_out).local_get(l_total).i32_store(4);
		cb.local_get(0).i32_load(4).local_set(l_slen);
		cb.i32_const(0).local_set(l_j);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_j).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_j)
			.op(OP_I32_ADD)
			.local_get(0)
			.local_get(l_j)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_store8(8);
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_slen).local_set(l_pos);

		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_alen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_strs)
			.local_get(l_i)
			.i32_const(2)
			.op(OP_I32_SHL)
			.op(OP_I32_ADD)
			.i32_load(0)
			.local_tee(l_sp)
			.i32_load(4)
			.local_set(l_slen);
		cb.i32_const(0).local_set(l_j);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_j).local_get(l_slen).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_pos)
			.op(OP_I32_ADD)
			.local_get(l_j)
			.op(OP_I32_ADD)
			.local_get(l_sp)
			.local_get(l_j)
			.op(OP_I32_ADD)
			.i32_load8_u(8)
			.i32_store8(8);
		cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_pos).local_get(l_slen).op(OP_I32_ADD).local_set(l_pos);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_strs).call(c.fn_free);
		cb.local_get(l_out);
		check_fn!(fn_str_concat_arr, t, cb);
	}

	// fn_to_prop_key(val: i64) -> i32
	// For HEAP_TAG_SYMBOL, format unique hidden key "\x01S" + id (symPtr + 4) so distinct
	// Symbol() instances never collide as property keys, and record key->symbol in
	// BUILTIN_SLOT_SYMBOL_KEY_MAP so Proxy traps and Reflect.ownKeys recover the exact Symbol.
	{
		let str_sym_key_prefix = c.intern_string("\x01S");
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_ptr = cb.add_local(T_I32);
		let l_kptr = cb.add_local(T_I32);
		let l_tbl = cb.add_local(T_I32);
		let l_kmap = cb.add_local(T_I64);
		cb.local_get(0)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(0)
			.op(OP_I32_WRAP_I64)
			.local_tee(l_ptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_SYMBOL)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(str_sym_key_prefix as i32)
			.local_get(l_ptr)
			.i32_load(4)
			.op_f64_convert_i32_s()
			.call(c.fn_f64_to_str)
			.call(c.fn_str_concat)
			.local_set(l_kptr);
		cb.call(c.stdlib.fn_get_builtins_table).local_tee(l_tbl);
		cb.i32_load((BUILTIN_SLOT_SYMBOL_KEY_MAP * 4) as u32)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.i64_const(VAL_UNDEF)
			.call(c.stdlib.fn_map_new)
			.local_set(l_kmap);
		cb.local_get(l_tbl)
			.local_get(l_kmap)
			.op(OP_I32_WRAP_I64)
			.i32_store((BUILTIN_SLOT_SYMBOL_KEY_MAP * 4) as u32);
		cb.end();
		cb.local_get(l_tbl)
			.i32_load((BUILTIN_SLOT_SYMBOL_KEY_MAP * 4) as u32)
			.box_tag_from_payload(TAG_HI_OBJ)
			.local_get(l_kptr)
			.box_tag_from_payload(TAG_HI_STR)
			.local_get(0)
			.call(c.stdlib.fn_map_set)
			.op(OP_DROP);
		cb.local_get(l_kptr).op(OP_RETURN);
		cb.end();
		cb.end();
		cb.local_get(0).call(c.fn_to_str);
		check_fn!(fn_to_prop_key, t, cb);
	}

	// fn_prop_key_to_val(kptr: i32) -> i64
	// Reverse of fn_to_prop_key: if kptr starts with "\x01S" and exists in
	// BUILTIN_SLOT_SYMBOL_KEY_MAP, return the original HEAP_TAG_SYMBOL value;
	// otherwise return kptr boxed as TAG_HI_STR.
	{
		let t = c.add_type(&[T_I32], &[T_I64]);
		let mut cb = CodeBuilder::new(1);
		let l_mptr = cb.add_local(T_I32);
		let l_sym = cb.add_local(T_I64);
		cb.local_get(0).i32_const(0).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(0)
			.i32_load(4)
			.i32_const(2)
			.op(OP_I32_GE_U)
			.if_(T_VOID);
		cb.local_get(0)
			.i32_load8_u(8)
			.i32_const(1)
			.op(OP_I32_EQ)
			.local_get(0)
			.i32_load8_u(9)
			.i32_const(b'S' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.if_(T_VOID);
		cb.call(c.stdlib.fn_get_builtins_table)
			.i32_load((BUILTIN_SLOT_SYMBOL_KEY_MAP * 4) as u32)
			.local_tee(l_mptr);
		cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
		cb.local_get(l_mptr)
			.box_tag_from_payload(TAG_HI_OBJ)
			.local_get(0)
			.box_tag_from_payload(TAG_HI_STR)
			.call(c.stdlib.fn_map_get)
			.local_tee(l_sym)
			.extract_tag_hi()
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_NE)
			.if_(T_VOID);
		cb.local_get(l_sym).op(OP_RETURN);
		cb.end();
		cb.end();
		cb.end();
		cb.end();
		cb.end();
		cb.local_get(0).box_tag_from_payload(TAG_HI_STR);
		check_fn!(fn_prop_key_to_val, t, cb);
	}

	// fn_is_array(val: i64) -> i32 (unwraps HEAP_TAG_PROXY chain up to 16 hops)
	{
		let t = c.add_type(&[T_I64], &[T_I32]);
		let mut cb = CodeBuilder::new(1);
		let l_cur = cb.add_local(T_I64);
		let l_hops = cb.add_local(T_I32);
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
		cb.local_get(l_hops)
			.i32_const(1)
			.op(OP_I32_ADD)
			.local_set(l_hops);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_cur)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ);
		check_fn!(fn_is_array, t, cb);
	}
}

trait CbExtraOps {
	fn op_f64_convert_i32_s(&mut self) -> &mut Self;
	fn op_i32_store16(&mut self) -> &mut Self;
	fn op_f32_demote_store(&mut self) -> &mut Self;
	fn op_f64_store(&mut self) -> &mut Self;
}

impl CbExtraOps for CodeBuilder {
	fn op_f64_convert_i32_s(&mut self) -> &mut Self {
		self.op(0xb7)
	}
	fn op_i32_store16(&mut self) -> &mut Self {
		self.op(OP_I32_STORE16);
		self.op(1).op(0)
	}
	fn op_f32_demote_store(&mut self) -> &mut Self {
		self.op(OP_F32_DEMOTE_F64).op(OP_F32_STORE);
		self.op(2).op(0)
	}
	fn op_f64_store(&mut self) -> &mut Self {
		self.op(OP_F64_STORE);
		self.op(3).op(0)
	}
}
