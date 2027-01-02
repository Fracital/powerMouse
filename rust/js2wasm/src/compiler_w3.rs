// Wave 3 compiler helpers: built-in prototype tables, Object/Math/Function
// helpers, loose equality, delete, try/finally jumps, optional chaining,
// __promise_get_state/__promise_get_value exports, and Wave 2 stdlib dispatch.

use super::*;

#[allow(dead_code)]
const CW_OBJ_PROTO_HAS_OWN: u32 = 0;
#[allow(dead_code)]
const CW_OBJ_PROTO_TO_STR: u32 = 1;
#[allow(dead_code)]
const CW_OBJ_PROTO_VALUE_OF: u32 = 2;
pub(crate) const CW_OBJ_IS: u32 = 3;
pub(crate) const CW_OBJ_VALUES: u32 = 4;
pub(crate) const CW_OBJ_GET_OWN_NAMES: u32 = 5;
pub(crate) const CW_OBJ_DEFINE_PROP: u32 = 6;
pub(crate) const CW_OBJ_GET_OWN_DESC: u32 = 7;
pub(crate) const CW_OBJ_CREATE: u32 = 8;
pub(crate) const CW_OBJ_GET_PROTO: u32 = 9;
pub(crate) const CW_OBJ_SET_PROTO: u32 = 10;
pub(crate) const CW_OBJ_FREEZE: u32 = 11;
pub(crate) const CW_OBJ_IS_FROZEN: u32 = 12;
pub(crate) const CW_OBJ_FROM_ENTRIES: u32 = 13;
pub(crate) const CW_OBJ_HAS_OWN: u32 = 14;
pub(crate) const CW_ARR_SLICE: u32 = 15;
const CW_ARR_MAP: u32 = 16;
const CW_ARR_FILTER: u32 = 17;
const CW_ARR_FOREACH: u32 = 18;
const CW_ARR_REDUCE: u32 = 19;
const CW_ARR_INDEX_OF: u32 = 20;
const CW_ARR_INCLUDES: u32 = 21;
const CW_ARR_AT: u32 = 22;
const CW_ARR_JOIN: u32 = 23;
const CW_ARR_POP: u32 = 24;
const CW_ARR_SHIFT: u32 = 25;
const CW_ARR_REVERSE: u32 = 26;
pub(crate) const CW_ARR_FROM: u32 = 27;
pub(crate) const CW_ARR_OF: u32 = 28;
const CW_CTOR_STRING: u32 = 29;
#[allow(dead_code)]
const CW_CTOR_BOOLEAN: u32 = 30;
#[allow(dead_code)]
const CW_CTOR_FUNCTION: u32 = 31;
#[allow(dead_code)]
const CW_CTOR_ARRAYBUF: u32 = 32;
#[allow(dead_code)]
const CW_CTOR_TA_BASE: u32 = 33; // 33..=42
const CW_MATH_BASE: u32 = 43;
pub(crate) const CW_OBJ_IS_EXTENSIBLE: u32 = CW_MATH_BASE + MATH_METHODS.len() as u32 + 1;
const CW_FN_PROTO_CALL: u32 = CW_OBJ_IS_EXTENSIBLE + 1;
const CW_FN_PROTO_APPLY: u32 = CW_OBJ_IS_EXTENSIBLE + 2;
const CW_FN_PROTO_BIND: u32 = CW_OBJ_IS_EXTENSIBLE + 3;
pub(crate) const CW_OBJ_GET_OWN_SYMBOLS: u32 = CW_FN_PROTO_BIND + 1;
const CW_ARR_CONCAT: u32 = CW_OBJ_GET_OWN_SYMBOLS + 1;
const CW_STR_CHAR_AT: u32 = CW_ARR_CONCAT + 1;
const CW_STR_CHAR_CODE_AT: u32 = CW_ARR_CONCAT + 2;
const CW_STR_INDEX_OF: u32 = CW_ARR_CONCAT + 3;
const CW_STR_LAST_INDEX_OF: u32 = CW_ARR_CONCAT + 4;
const CW_STR_SLICE: u32 = CW_ARR_CONCAT + 5;
const CW_STR_SUBSTRING: u32 = CW_ARR_CONCAT + 6;
const CW_STR_SPLIT: u32 = CW_ARR_CONCAT + 7;
const CW_STR_REPLACE: u32 = CW_ARR_CONCAT + 8;
const CW_STR_TRIM: u32 = CW_ARR_CONCAT + 9;
const CW_STR_TO_LOWER: u32 = CW_ARR_CONCAT + 10;
const CW_STR_TO_UPPER: u32 = CW_ARR_CONCAT + 11;
const CW_NUM_TO_STRING: u32 = CW_ARR_CONCAT + 12;
const CW_FN_PROTO_TO_STR: u32 = CW_ARR_CONCAT + 13;
const CW_STR_FROM_CHAR_CODE: u32 = CW_ARR_CONCAT + 14;
const CW_STR_FROM_CODE_POINT: u32 = CW_ARR_CONCAT + 15;
const CW_SYM_PROTO_DESC: u32 = CW_ARR_CONCAT + 16;
const CW_ARR_PUSH: u32 = CW_ARR_CONCAT + 17;
const CW_STR_RAW: u32 = CW_ARR_CONCAT + 18;
const CW_ARR_EVERY: u32 = CW_ARR_CONCAT + 19;
const CW_ARR_SOME: u32 = CW_ARR_CONCAT + 20;
const CW_ARR_FIND: u32 = CW_ARR_CONCAT + 21;
const CW_ARR_FIND_INDEX: u32 = CW_ARR_CONCAT + 22;
const CW_ARR_FIND_LAST: u32 = CW_ARR_CONCAT + 23;
const CW_ARR_FIND_LAST_INDEX: u32 = CW_ARR_CONCAT + 24;
const CW_ARR_REDUCE_RIGHT: u32 = CW_ARR_CONCAT + 25;
const CW_ARR_LAST_INDEX_OF: u32 = CW_ARR_CONCAT + 26;
const CW_ARR_FILL: u32 = CW_ARR_CONCAT + 27;
const CW_ARR_FLAT: u32 = CW_ARR_CONCAT + 28;
const CW_ARR_FLAT_MAP: u32 = CW_ARR_CONCAT + 29;
const CW_ARR_SORT: u32 = CW_ARR_CONCAT + 30;
const CW_ARR_SPLICE: u32 = CW_ARR_CONCAT + 31;
const CW_ARR_UNSHIFT: u32 = CW_ARR_CONCAT + 32;
const CW_MAP_GET: u32 = CW_ARR_CONCAT + 33;
const CW_MAP_SET: u32 = CW_ARR_CONCAT + 34;
const CW_MAP_HAS: u32 = CW_ARR_CONCAT + 35;
const CW_MAP_DELETE: u32 = CW_ARR_CONCAT + 36;
const CW_MAP_CLEAR: u32 = CW_ARR_CONCAT + 37;
const CW_MAP_ENTRIES: u32 = CW_ARR_CONCAT + 38;
const CW_MAP_KEYS: u32 = CW_ARR_CONCAT + 39;
const CW_MAP_VALUES: u32 = CW_ARR_CONCAT + 40;
const CW_MAP_FOREACH: u32 = CW_ARR_CONCAT + 41;
const CW_MAP_SIZE: u32 = CW_ARR_CONCAT + 42;
const CW_SET_ADD: u32 = CW_ARR_CONCAT + 43;
const CW_SET_HAS: u32 = CW_ARR_CONCAT + 44;
const CW_SET_DELETE: u32 = CW_ARR_CONCAT + 45;
const CW_SET_CLEAR: u32 = CW_ARR_CONCAT + 46;
const CW_SET_ENTRIES: u32 = CW_ARR_CONCAT + 47;
const CW_SET_KEYS: u32 = CW_ARR_CONCAT + 48;
const CW_SET_VALUES: u32 = CW_ARR_CONCAT + 49;
const CW_SET_FOREACH: u32 = CW_ARR_CONCAT + 50;
const CW_SET_SIZE: u32 = CW_ARR_CONCAT + 51;
const CW_STR_VALUE_OF: u32 = CW_ARR_CONCAT + 52;
const CW_BOOL_VALUE_OF: u32 = CW_ARR_CONCAT + 53;
const CW_BOOL_TO_STR: u32 = CW_ARR_CONCAT + 54;
const CW_NUM_VALUE_OF: u32 = CW_ARR_CONCAT + 55;
pub(crate) const CW_OBJ_SEAL: u32 = CW_NUM_VALUE_OF + 1;
pub(crate) const CW_OBJ_PREVENT_EXT: u32 = CW_NUM_VALUE_OF + 2;
pub(crate) const CW_OBJ_IS_SEALED: u32 = CW_NUM_VALUE_OF + 3;
const CW_FN_PROTO_HAS_INSTANCE: u32 = CW_NUM_VALUE_OF + 4;
pub(crate) const CW_TA_SET: u32 = CW_FN_PROTO_HAS_INSTANCE + 1;
pub(crate) const CW_TA_SUBARRAY: u32 = CW_FN_PROTO_HAS_INSTANCE + 2;
const CW_AB_IS_VIEW: u32 = CW_FN_PROTO_HAS_INSTANCE + 3;
pub(crate) const CW_OBJ_DEFINE_PROPS: u32 = CW_FN_PROTO_HAS_INSTANCE + 4;
pub(crate) const CW_OBJ_GET_OWN_DESCS: u32 = CW_FN_PROTO_HAS_INSTANCE + 5;
const CW_CTOR_ASYNC_FUNCTION: u32 = CW_OBJ_GET_OWN_DESCS + 1;

#[derive(Copy, Clone, PartialEq, Eq)]
enum IntegrityMode {
	IsExtensible,
	IsSealed,
	IsFrozen,
}

const MATH_METHODS: &[&str] = &[
	"abs", "floor", "ceil", "trunc", "sqrt", "sign", "clz32", "imul", "fround", "min", "max",
	"round", "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "sinh", "cosh", "tanh",
	"asinh", "acosh", "atanh", "exp", "expm1", "log", "log1p", "log2", "log10", "cbrt", "pow",
	"hypot", "random",
];

#[inline]
fn is_math_method(name: &str) -> bool {
	matches!(
		name,
		"abs"
			| "floor"
			| "ceil"
			| "trunc"
			| "sqrt"
			| "sign"
			| "clz32"
			| "imul"
			| "fround"
			| "min"
			| "max"
			| "round"
			| "sin"
			| "cos"
			| "tan"
			| "asin"
			| "acos"
			| "atan"
			| "atan2"
			| "sinh"
			| "cosh"
			| "tanh"
			| "asinh"
			| "acosh"
			| "atanh"
			| "exp"
			| "expm1"
			| "log"
			| "log1p"
			| "log2"
			| "log10"
			| "cbrt"
			| "pow"
			| "hypot"
			| "random"
	)
}

const MATH_CONSTANTS: &[(&str, f64)] = &[
	("E", std::f64::consts::E),
	("LN10", std::f64::consts::LN_10),
	("LN2", std::f64::consts::LN_2),
	("LOG10E", std::f64::consts::LOG10_E),
	("LOG2E", std::f64::consts::LOG2_E),
	("PI", std::f64::consts::PI),
	("SQRT1_2", std::f64::consts::FRAC_1_SQRT_2),
	("SQRT2", std::f64::consts::SQRT_2),
];

fn math_host_name(method: &str) -> Option<&'static str> {
	match method {
		"round" => Some("__js_math_round"),
		"sin" => Some("__js_math_sin"),
		"cos" => Some("__js_math_cos"),
		"tan" => Some("__js_math_tan"),
		"asin" => Some("__js_math_asin"),
		"acos" => Some("__js_math_acos"),
		"atan" => Some("__js_math_atan"),
		"atan2" => Some("__js_math_atan2"),
		"sinh" => Some("__js_math_sinh"),
		"cosh" => Some("__js_math_cosh"),
		"tanh" => Some("__js_math_tanh"),
		"asinh" => Some("__js_math_asinh"),
		"acosh" => Some("__js_math_acosh"),
		"atanh" => Some("__js_math_atanh"),
		"exp" => Some("__js_math_exp"),
		"expm1" => Some("__js_math_expm1"),
		"log" => Some("__js_math_log"),
		"log1p" => Some("__js_math_log1p"),
		"log2" => Some("__js_math_log2"),
		"log10" => Some("__js_math_log10"),
		"cbrt" => Some("__js_math_cbrt"),
		"pow" => Some("__js_math_pow"),
		"hypot" => Some("__js_math_hypot2"),
		"random" => Some("__js_math_random"),
		_ => None,
	}
}

impl<'s, 'a> Compiler<'s, 'a> {
	/// Emit a return of `l_ret`, routing through any enclosing `try/finally` first.
	pub(super) fn emit_return_from_local(&mut self, l_ret: u32, ctx: &mut EmitCtx) {
		if let Some(frame) = ctx
			.try_stack
			.iter()
			.rev()
			.find(|f| f.finally_dispatch_depth.is_some())
		{
			let fd = frame.finally_dispatch_depth.unwrap();
			let l_act = frame.l_pending_action.unwrap();
			let l_val = frame.l_pending_ret.unwrap();
			ctx.cb.i32_const(1).local_set(l_act);
			ctx.cb.local_get(l_ret).local_set(l_val);
			ctx.cb.br(ctx.block_depth - fd - 1);
			return;
		}
		if !ctx.try_stack.is_empty() {
			ctx.cb
				.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(ctx.try_stack.len() as i32)
				.op(OP_I32_SUB)
				.i32_store(0);
		}
		if let Some(ce) = ctx.coro_exit {
			self.emit_coro_sync_return(ce, l_ret, ctx);
			return;
		}
		if let Some(mark) = ctx.l_arena_mark {
			ctx.cb.local_get(mark).call(self.fn_stack_reset);
		}
		ctx.cb.call(self.fn_pop_frame);
		ctx.cb.local_get(l_ret);
		ctx.cb.op(OP_RETURN);
	}

	/// Emit `break` or `continue`, running enclosing in-loop `try/finally` blocks first.
	pub(super) fn emit_loop_jump(
		&mut self,
		is_continue: bool,
		label: Option<&str>,
		ctx: &mut EmitCtx,
	) {
		let Some((idx, loop_ctx)) = (if let Some(name) = label {
			ctx.loops
				.iter()
				.enumerate()
				.rev()
				.find(|(_, l)| l.labels.iter().any(|x| x == name))
		} else if is_continue {
			ctx.loops
				.iter()
				.enumerate()
				.rev()
				.find(|(_, l)| l.continue_depth.is_some())
		} else {
			ctx.loops
				.len()
				.checked_sub(1)
				.map(|i| (i, &ctx.loops[i]))
		}) else {
			return;
		};
		let target_loop_len = idx + 1;
		if let Some(frame) = ctx
			.try_stack
			.iter()
			.rev()
			.find(|f| f.finally_dispatch_depth.is_some() && f.loop_len_at_entry >= target_loop_len)
		{
			let fd = frame.finally_dispatch_depth.unwrap();
			let l_act = frame.l_pending_action.unwrap();
			ctx.cb.i32_const(if is_continue { 3 } else { 2 }).local_set(l_act);
			ctx.cb.br(ctx.block_depth - fd - 1);
			return;
		}
		let exit_tries = ctx
			.try_stack
			.iter()
			.filter(|f| f.loop_len_at_entry >= target_loop_len)
			.count();
		if exit_tries > 0 {
			ctx.cb
				.i32_const(HDR_EXC_DEPTH)
				.i32_const(HDR_EXC_DEPTH)
				.i32_load(0)
				.i32_const(exit_tries as i32)
				.op(OP_I32_SUB)
				.i32_store(0);
		}
		let target = if is_continue {
			let Some(cd) = loop_ctx.continue_depth else {
				return;
			};
			cd
		} else {
			loop_ctx.break_depth
		};
		ctx.cb.br(ctx.block_depth - target - 1);
	}

	fn emit_opt_nullish_branch(&mut self, l_val: u32, ctx: &mut EmitCtx) {
		if let Some(short_depth) = ctx.opt_short_target {
			ctx.cb
				.local_get(l_val)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.local_get(l_val)
				.i64_const(VAL_NULL)
				.op(OP_I64_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			ctx.block_depth += 1;
			ctx.cb
				.i64_const(VAL_UNDEF)
				.br(ctx.block_depth - short_depth - 1);
			ctx.block_depth -= 1;
			ctx.cb.end();
		}
	}

	fn emit_chain_subexpr(&mut self, expr: &'a Expression<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		match expr {
			Expression::StaticMemberExpression(me) => {
				let prop_name = me.property.name.as_str();
				if self.is_global_container(&me.object, ctx) {
					self.emit_global_get_by_name(prop_name, ctx);
					return Ok(());
				}
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_chain_subexpr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				if me.optional {
					self.emit_opt_nullish_branch(l_obj, ctx);
				}
				let key_ptr = self.intern_string(prop_name);
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get);
				Ok(())
			}
			Expression::ComputedMemberExpression(me) => {
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_chain_subexpr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				if me.optional {
					self.emit_opt_nullish_branch(l_obj, ctx);
				}
				ctx.cb.local_get(l_obj);
				self.emit_expr(&me.expression, ctx)?;
				ctx.cb.call(self.fn_arr_get);
				Ok(())
			}
			Expression::PrivateFieldExpression(pf) => {
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_chain_subexpr(&pf.object, ctx)?;
				ctx.cb.local_set(l_obj);
				if pf.optional {
					self.emit_opt_nullish_branch(l_obj, ctx);
				}
				let key_name = self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
				let key_ptr = self.intern_string(&key_name);
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get);
				Ok(())
			}
			Expression::CallExpression(c) => {
				self.emit_chain_call(c, ctx)?;
				Ok(())
			}
			Expression::ParenthesizedExpression(p) => self.emit_chain_subexpr(&p.expression, ctx),
			other => self.emit_expr(other, ctx),
		}
	}

	fn emit_chain_call(&mut self, c: &'a CallExpression<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		if !c.optional
			&& !matches!(
				&c.callee,
				Expression::StaticMemberExpression(me) if me.optional || Self::expr_has_optional_base(&me.object)
			) && !matches!(
				&c.callee,
				Expression::ComputedMemberExpression(me) if me.optional || Self::expr_has_optional_base(&me.object)
			) && !matches!(
				&c.callee,
				Expression::PrivateFieldExpression(pf) if pf.optional || Self::expr_has_optional_base(&pf.object)
			) && !matches!(&c.callee, Expression::CallExpression(inner) if inner.optional || Self::expr_has_optional_base(&inner.callee))
		{
			self.emit_call_repr(c, ctx)?;
			return Ok(());
		}

		let l_callee = ctx.cb.add_local(T_I64);
		let mut recv_local: Option<u32> = None;
		let mut opt_builtin_prop: Option<&str> = None;
		let has_spread = c
			.arguments
			.iter()
			.any(|a| matches!(a, Argument::SpreadElement(_)));
		match &c.callee {
			Expression::StaticMemberExpression(me) => {
				let prop_name = me.property.name.as_str();
				if self.is_global_container(&me.object, ctx) {
					self.emit_global_get_by_name(prop_name, ctx);
					ctx.cb.local_set(l_callee);
				} else {
					let l_recv = ctx.cb.add_local(T_I64);
					self.emit_chain_subexpr(&me.object, ctx)?;
					ctx.cb.local_set(l_recv);
					if me.optional {
						self.emit_opt_nullish_branch(l_recv, ctx);
					}
					recv_local = Some(l_recv);
					if !c.optional
						&& !has_spread
						&& c.arguments.len() <= MAX_CLOSURE_ARGS
						&& matches!(
							prop_name,
							"set" | "get" | "has" | "delete" | "clear" | "entries" | "keys" | "values" | "forEach" | "add"
						)
					{
						opt_builtin_prop = Some(prop_name);
					} else {
						let key_ptr = self.intern_string(prop_name);
						ctx.cb
							.local_get(l_recv)
							.i32_const(key_ptr as i32)
							.call(self.fn_obj_get)
							.local_set(l_callee);
					}
				}
			}
			Expression::ComputedMemberExpression(me) => {
				let l_recv = ctx.cb.add_local(T_I64);
				self.emit_chain_subexpr(&me.object, ctx)?;
				ctx.cb.local_set(l_recv);
				if me.optional {
					self.emit_opt_nullish_branch(l_recv, ctx);
				}
				ctx.cb.local_get(l_recv);
				self.emit_expr(&me.expression, ctx)?;
				ctx.cb.call(self.fn_arr_get).local_set(l_callee);
				recv_local = Some(l_recv);
			}
			Expression::PrivateFieldExpression(pf) => {
				let l_recv = ctx.cb.add_local(T_I64);
				self.emit_chain_subexpr(&pf.object, ctx)?;
				ctx.cb.local_set(l_recv);
				if pf.optional {
					self.emit_opt_nullish_branch(l_recv, ctx);
				}
				let key_name = self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
				let key_ptr = self.intern_string(&key_name);
				ctx.cb
					.local_get(l_recv)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(l_callee);
				recv_local = Some(l_recv);
			}
			other => {
				self.emit_chain_subexpr(other, ctx)?;
				ctx.cb.local_set(l_callee);
			}
		}
		if let (Some(prop_name), Some(l_recv)) = (opt_builtin_prop, recv_local) {
			let argc = c.arguments.len().min(MAX_CLOSURE_ARGS);
			let mut arg_locals = Vec::with_capacity(argc);
			for arg in c.arguments.iter().take(argc) {
				let l_arg = ctx.cb.add_local(T_I64);
				if let Some(e) = arg.as_expression() {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_arg);
				arg_locals.push(l_arg);
			}
			for arg in c.arguments.iter().skip(argc) {
				if let Some(e) = arg.as_expression() {
					self.emit_expr(e, ctx)?;
					ctx.cb.op(OP_DROP);
				}
			}
			let get_arg = |cb: &mut CodeBuilder, i: usize| {
				if i < arg_locals.len() {
					cb.local_get(arg_locals[i]);
				} else {
					cb.i64_const(VAL_UNDEF);
				}
			};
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
				.local_tee(l_htag);
			match prop_name {
				"get" | "set" => {
					ctx.cb.i32_const(HEAP_TAG_MAP).op(OP_I32_EQ);
				}
				"add" => {
					ctx.cb.i32_const(HEAP_TAG_SET).op(OP_I32_EQ);
				}
				_ => {
					ctx.cb
						.i32_const(HEAP_TAG_MAP)
						.op(OP_I32_EQ)
						.local_get(l_htag)
						.i32_const(HEAP_TAG_SET)
						.op(OP_I32_EQ)
						.op(OP_I32_OR);
				}
			}
			ctx.cb.else_().i32_const(0).end();
			ctx.cb.if_(T_I64);
			match prop_name {
				"get" => {
					ctx.cb.local_get(l_recv);
					get_arg(&mut ctx.cb, 0);
					ctx.cb.call(self.stdlib.fn_map_get);
				}
				"set" => {
					ctx.cb.local_get(l_recv);
					get_arg(&mut ctx.cb, 0);
					get_arg(&mut ctx.cb, 1);
					ctx.cb.call(self.stdlib.fn_map_set).op(OP_DROP);
					ctx.cb.local_get(l_recv);
				}
				"add" => {
					ctx.cb.local_get(l_recv);
					get_arg(&mut ctx.cb, 0);
					ctx.cb.call(self.stdlib.fn_set_add);
				}
				_ => {
					ctx.cb
						.local_get(l_htag)
						.i32_const(HEAP_TAG_MAP)
						.op(OP_I32_EQ)
						.if_(T_I64);
					match prop_name {
						"has" => {
							ctx.cb.local_get(l_recv);
							get_arg(&mut ctx.cb, 0);
							ctx.cb
								.call(self.stdlib.fn_map_has)
								.box_tag_from_payload(TAG_HI_BOOL);
						}
						"delete" => {
							ctx.cb.local_get(l_recv);
							get_arg(&mut ctx.cb, 0);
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
							get_arg(&mut ctx.cb, 0);
							get_arg(&mut ctx.cb, 1);
							ctx.cb
								.call(self.stdlib.fn_map_foreach)
								.i64_const(VAL_UNDEF);
						}
					}
					ctx.cb.else_();
					match prop_name {
						"has" => {
							ctx.cb.local_get(l_recv);
							get_arg(&mut ctx.cb, 0);
							ctx.cb
								.call(self.stdlib.fn_set_has)
								.box_tag_from_payload(TAG_HI_BOOL);
						}
						"delete" => {
							ctx.cb.local_get(l_recv);
							get_arg(&mut ctx.cb, 0);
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
							get_arg(&mut ctx.cb, 0);
							get_arg(&mut ctx.cb, 1);
							ctx.cb
								.call(self.stdlib.fn_set_foreach)
								.i64_const(VAL_UNDEF);
						}
					}
					ctx.cb.end();
				}
			}
			ctx.cb.else_();
			let key_ptr = self.intern_string(prop_name);
			ctx.cb
				.local_get(l_recv)
				.i32_const(key_ptr as i32)
				.call(self.fn_obj_get)
				.local_set(l_callee);
			ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
			ctx.cb.local_get(l_callee).i32_const(argc as i32);
			for i in 0..MAX_CLOSURE_ARGS {
				get_arg(&mut ctx.cb, i);
			}
			ctx.cb.call(self.fn_call_closure);
			ctx.block_depth += 1;
			self.emit_check_exc_i64(ctx);
			ctx.block_depth -= 1;
			ctx.cb.end();
			return Ok(());
		}
		if c.optional {
			self.emit_opt_nullish_branch(l_callee, ctx);
		}
		if has_spread {
			let l_sarr = ctx.cb.add_local(T_I64);
			let l_sp = ctx.cb.add_local(T_I64);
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
				.i32_const(c.arguments.len().max(4) as i32)
				.call(self.fn_new_arr)
				.local_set(l_sarr);
			for arg in &c.arguments {
				if let Argument::SpreadElement(sp) = arg {
					self.emit_expr(&sp.argument, ctx)?;
					ctx.cb.local_set(l_sp);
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
					ctx.block_depth += 1;
					self.emit_check_exc_void(ctx);
					ctx.block_depth -= 1;
					ctx.cb.end();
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
					self.emit_expr(e, ctx)?;
					ctx.cb.local_set(l_sp);
					ctx.cb
						.local_get(l_sarr)
						.local_get(l_sp)
						.call(self.fn_arr_push)
						.op(OP_DROP);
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
			ctx.cb.else_();
			ctx.cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			ctx.cb.end();
			if let Some(l_recv) = recv_local {
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_recv).i64_store(0);
			} else {
				ctx.cb.i32_const(HDR_THIS_VAL).i64_const(VAL_UNDEF).i64_store(0);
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
			return Ok(());
		}
		let total_argc = c.arguments.len();
		let argc = total_argc.min(MAX_CLOSURE_ARGS);
		let mut arg_locals = Vec::with_capacity(argc);
		for arg in c.arguments.iter().take(argc) {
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
			for arg in c.arguments.iter().skip(MAX_CLOSURE_ARGS) {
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
		Ok(())
	}

	fn expr_has_optional_base(expr: &Expression<'_>) -> bool {
		match expr {
			Expression::StaticMemberExpression(me) => me.optional || Self::expr_has_optional_base(&me.object),
			Expression::ComputedMemberExpression(me) => me.optional || Self::expr_has_optional_base(&me.object),
			Expression::PrivateFieldExpression(pf) => pf.optional || Self::expr_has_optional_base(&pf.object),
			Expression::CallExpression(c) => c.optional || Self::expr_has_optional_base(&c.callee),
			Expression::ParenthesizedExpression(p) => Self::expr_has_optional_base(&p.expression),
			_ => false,
		}
	}

	pub(super) fn emit_chain_elem(&mut self, elem: &'a ChainElement<'a>, ctx: &mut EmitCtx) -> Result<(), String> {
		match elem {
			ChainElement::CallExpression(c) => self.emit_chain_call(c, ctx),
			ChainElement::StaticMemberExpression(me) => {
				let prop_name = me.property.name.as_str();
				if self.is_global_container(&me.object, ctx) {
					self.emit_global_get_by_name(prop_name, ctx);
					return Ok(());
				}
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_chain_subexpr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				if me.optional {
					self.emit_opt_nullish_branch(l_obj, ctx);
				}
				let key_ptr = self.intern_string(prop_name);
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get);
				Ok(())
			}
			ChainElement::ComputedMemberExpression(me) => {
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_chain_subexpr(&me.object, ctx)?;
				ctx.cb.local_set(l_obj);
				if me.optional {
					self.emit_opt_nullish_branch(l_obj, ctx);
				}
				ctx.cb.local_get(l_obj);
				self.emit_expr(&me.expression, ctx)?;
				ctx.cb.call(self.fn_arr_get);
				Ok(())
			}
			ChainElement::PrivateFieldExpression(pf) => {
				let l_obj = ctx.cb.add_local(T_I64);
				self.emit_chain_subexpr(&pf.object, ctx)?;
				ctx.cb.local_set(l_obj);
				if pf.optional {
					self.emit_opt_nullish_branch(l_obj, ctx);
				}
				let key_name = self.resolve_private_key(pf.field.name.as_str(), ctx.cur_priv_scope);
				let key_ptr = self.intern_string(&key_name);
				ctx.cb
					.local_get(l_obj)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get);
				Ok(())
			}
			_ => {
				ctx.cb.i64_const(VAL_UNDEF);
				Ok(())
			}
		}
	}

	pub(super) fn reserve_extra_runtime_funcs(&mut self, next_idx: &mut u32) {
		macro_rules! res {
			($f:ident) => {{
				self.$f = *next_idx;
				*next_idx += 1;
			}};
		}
		res!(fn_loose_eq);
		res!(fn_obj_delete);
		res!(fn_obj_has_own);
		res!(fn_obj_in);
		res!(fn_ensure_builtins_table);
		res!(fn_ensure_builtin_proto);
		res!(fn_proto_slot_for_val);
		res!(fn_get_extra_ctor);
		res!(fn_get_obj_math);
		res!(fn_obj_values);
		res!(fn_obj_define_prop);
		res!(fn_obj_get_own_prop_desc);
		res!(fn_obj_create);
		res!(fn_obj_define_props);
		res!(fn_obj_get_own_prop_descs);
		res!(fn_obj_get_proto);
		res!(fn_obj_set_proto);
		res!(fn_obj_from_entries);
		res!(fn_promise_get_state);
		res!(fn_promise_get_value);
		res!(fn_obj_set_accessor);
		res!(fn_arr_from_compat);
		res!(fn_obj_define_data);
		res!(fn_super_get);
		res!(fn_super_set);
		res!(fn_str_char_code_at_fast);
		res!(fn_str_at_fast);
		res!(fn_str_u16_len);
		res!(fn_str_u16_to_byte);
		res!(fn_str_byte_to_u16);
		res!(fn_str_slice_u16);
		res!(fn_str_index_of_u16);
		res!(fn_str_last_index_of_u16);
		res!(fn_str_hash);
		res!(fn_obj_rehash);
		res!(fn_obj_find_slot);
	}

	fn emit_math_f64_inline(&mut self, cb: &mut CodeBuilder, method: &str, l_a: u32, l_b: u32) {
		match method {
			"abs" => {
				cb.local_get(l_a).op(OP_F64_ABS);
			}
			"floor" => {
				cb.local_get(l_a).op(OP_F64_FLOOR);
			}
			"ceil" => {
				cb.local_get(l_a).op(OP_F64_CEIL);
			}
			"trunc" => {
				cb.local_get(l_a).op(OP_F64_TRUNC);
			}
			"sqrt" => {
				cb.local_get(l_a).op(OP_F64_SQRT);
			}
			"fround" => {
				cb.local_get(l_a).op(OP_F32_DEMOTE_F64).op(OP_F64_PROMOTE_F32);
			}
			"sign" => {
				// ECMA-262 Math.sign: preserve NaN, +0, and -0.
				cb.local_get(l_a).local_get(l_a).op(OP_F64_NE).if_(T_F64);
				cb.f64_const(f64::NAN);
				cb.else_();
				cb.local_get(l_a).f64_const(0.0).op(OP_F64_EQ).if_(T_F64);
				cb.local_get(l_a);
				cb.else_();
				cb.local_get(l_a).f64_const(0.0).op(OP_F64_GT).if_(T_F64);
				cb.f64_const(1.0);
				cb.else_();
				cb.f64_const(-1.0);
				cb.end();
				cb.end();
				cb.end();
			}
			"clz32" => {
				cb.local_get(l_a)
					.call(self.fn_f64_to_i32)
					.op(OP_I32_CLZ)
					.op(OP_F64_CONVERT_I32_U);
			}
			"imul" => {
				cb.local_get(l_a)
					.call(self.fn_f64_to_i32)
					.local_get(l_b)
					.call(self.fn_f64_to_i32)
					.op(OP_I32_MUL)
					.op(OP_F64_CONVERT_I32_S);
			}
			other => {
				if let Some(host_name) = math_host_name(other) {
					let hptr = self.intern_string(host_name);
					cb.i32_const((hptr + 8) as i32)
						.i32_const(host_name.len() as i32)
						.local_get(l_a)
						.op(OP_I64_REINTERPRET_F64)
						.local_get(l_b)
						.op(OP_I64_REINTERPRET_F64)
						.call(IMP_GLOBAL_CALL)
						.op(OP_F64_REINTERPRET_I64);
				} else {
					cb.f64_const(f64::NAN);
				}
			}
		}
	}

	#[inline(never)]
	pub(super) fn emit_extra_runtime_helpers(&mut self) {
		macro_rules! check_fn {
			($f:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.$f, stringify!($f));
			}};
		}

		// __loose_eq(a: i64, b: i64) -> i32 (ECMA-262 Abstract Equality)
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_a = cb.add_local(T_I64);
			let l_b = cb.add_local(T_I64);
			let l_ta = cb.add_local(T_I32);
			let l_tb = cb.add_local(T_I32);
			let l_na = cb.add_local(T_I32);
			let l_nb = cb.add_local(T_I32);
			cb.local_get(0).local_set(l_a);
			cb.local_get(1).local_set(l_b);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_a).extract_tag_hi().local_set(l_ta);
			cb.local_get(l_b).extract_tag_hi().local_set(l_tb);
			// Same tag: delegate to strict_eq (covers numbers if both are unboxed).
			cb.local_get(l_ta)
				.local_get(l_tb)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_a)
				.local_get(l_b)
				.call(self.fn_strict_eq)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ta)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_LT_U)
				.local_get(l_ta)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.local_set(l_na);
			cb.local_get(l_tb)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_LT_U)
				.local_get(l_tb)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.local_set(l_nb);
			// Both unboxed f64
			cb.local_get(l_na)
				.local_get(l_nb)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_a)
				.op(OP_F64_REINTERPRET_I64)
				.local_get(l_b)
				.op(OP_F64_REINTERPRET_I64)
				.op(OP_F64_EQ)
				.op(OP_RETURN);
			cb.end();
			// null == undefined -> true
			cb.local_get(l_ta)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.local_get(l_tb)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.local_get(l_ta)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.local_get(l_tb)
				.i32_const(TAG_HI_NULL)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			// bool -> ToNumber and loop
			cb.local_get(l_ta)
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_a)
				.op(OP_I32_WRAP_I64)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_a);
			cb.br(1);
			cb.end();
			cb.local_get(l_tb)
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_b)
				.op(OP_I32_WRAP_I64)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_b);
			cb.br(1);
			cb.end();
			// number == string -> compare as f64
			cb.local_get(l_na)
				.local_get(l_tb)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_a)
				.op(OP_F64_REINTERPRET_I64)
				.local_get(l_b)
				.call(self.fn_to_f64)
				.op(OP_F64_EQ)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ta)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.local_get(l_nb)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_a)
				.call(self.fn_to_f64)
				.local_get(l_b)
				.op(OP_F64_REINTERPRET_I64)
				.op(OP_F64_EQ)
				.op(OP_RETURN);
			cb.end();
			cb.br(1);
			cb.end().end();
			cb.i32_const(0);
			check_fn!(fn_loose_eq, t, cb);
		}

		// __obj_delete(obj: i64, keyStrPtr: i32) -> i32 (always 1 for non-strict)
		{
			let t = self.add_type(&[T_I64, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_j = cb.add_local(T_I32);
			let l_dst = cb.add_local(T_I32);
			let l_src = cb.add_local(T_I32);
			let l_idx_f = cb.add_local(T_F64);
			let l_idx_i = cb.add_local(T_I32);
			let l_slen = cb.add_local(T_I32);
			let l_ch0 = cb.add_local(T_I32);
			// Handle delete arr[idx] (and expando property delete on HEAP_TAG_ARR)
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(1).i32_load(4).local_tee(l_slen);
			cb.i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(1).i32_load8_u(8).local_tee(l_ch0);
			cb.i32_const(b'0' as i32)
				.op(OP_I32_GE_U)
				.local_get(l_ch0)
				.i32_const(b'9' as i32)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.local_get(l_slen)
				.i32_const(1)
				.op(OP_I32_EQ)
				.local_get(l_ch0)
				.i32_const(b'0' as i32)
				.op(OP_I32_NE)
				.op(OP_I32_OR)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(1)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_to_f64)
				.local_tee(l_idx_f);
			cb.local_get(l_idx_f).op(OP_F64_EQ).if_(T_VOID);
			cb.local_get(l_idx_f)
				.call(self.fn_f64_to_i32)
				.local_tee(l_idx_i);
			cb.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_idx_i)
				.local_get(l_ptr)
				.i32_load(4)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.local_get(l_idx_i)
				.op(OP_F64_CONVERT_I32_S)
				.local_get(l_idx_f)
				.op(OP_F64_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_idx_i)
				.local_get(l_ptr)
				.i32_load(8)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_idx_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_const(VAL_HOLE)
				.i64_store(0);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			// Delete from optional array expando bag at offset 16 if present
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(16).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(1)
				.call(self.fn_obj_delete)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			// Proxy: dispatch `delete proxy[k]` / `Reflect.deleteProperty(proxy, k)` through handler.deleteProperty
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let k_del = self.intern_string("deleteProperty");
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let l_prev_this = cb.add_local(T_I64);
			let l_dres = cb.add_local(T_I32);
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_del as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(2)
				.local_get(l_ptarget)
				.local_get(1)
				.call(self.stdlib.fn_prop_key_to_val)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.call(self.fn_is_truthy)
				.local_set(l_dres);
			cb.i32_const(HDR_THIS_VAL).local_get(l_prev_this).i64_store(0);
			cb.local_get(l_dres).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(1)
				.call(self.fn_obj_delete)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(32).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(1)
				.call(self.fn_obj_delete)
				.op(OP_RETURN);
			cb.end();
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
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
				.i32_load(0)
				.local_get(1)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_i).local_set(l_j);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_j)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_cnt)
				.op(OP_I32_GE_U)
				.br_if(1);
			cb.local_get(l_entries)
				.local_get(l_j)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_dst);
			cb.local_get(l_dst)
				.i32_const(16)
				.op(OP_I32_ADD)
				.local_tee(l_src);
			cb.i32_load(0).i32_store(0);
			cb.local_get(l_dst).local_get(l_src).i32_load(4).i32_store(4);
			cb.local_get(l_dst).local_get(l_src).i64_load(8).i64_store(8);
			cb.local_get(l_j).i32_const(1).op(OP_I32_ADD).local_set(l_j);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_ptr)
				.local_get(l_cnt)
				.i32_const(1)
				.op(OP_I32_SUB)
				.i32_store(4);
			cb.local_get(l_ptr).i32_const(0).i32_store(16);
			cb.local_get(l_ptr).i32_const(0).i32_store(20);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.i32_const(1);
			check_fn!(fn_obj_delete, t, cb);
		}

		// __obj_has_own(obj: i64, keyStrPtr: i32) -> i32
		{
			let t = self.add_type(&[T_I64, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_idx_f = cb.add_local(T_F64);
			let l_idx_i = cb.add_local(T_I32);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let str_name = self.intern_string("name");
			cb.local_get(1)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.local_get(1)
				.i32_const(str_name as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_OR)
				.local_get(1)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_str_eq)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.else_();
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Proxy: honor handler.getOwnPropertyDescriptor(target, key) !== undefined per ES spec
			// (Immer drafts); otherwise forward to [[ProxyTarget]] (MobX `C(proxy, z)` check).
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let k_gopd_own = self.intern_string("getOwnPropertyDescriptor");
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let l_prev_this = cb.add_local(T_I64);
			let l_ores = cb.add_local(T_I32);
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_gopd_own as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(2)
				.local_get(l_ptarget)
				.local_get(1)
				.call(self.stdlib.fn_prop_key_to_val)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.extract_tag_hi()
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_NE)
				.local_set(l_ores);
			cb.i32_const(HDR_THIS_VAL)
				.local_get(l_prev_this)
				.i64_store(0);
			cb.local_get(l_ores).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(1)
				.call(self.fn_obj_has_own)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(32).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(1)
				.call(self.fn_obj_find_slot)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_RETURN);
			cb.end();
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_REGEXP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(1)
				.call(self.fn_obj_find_slot)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_RETURN);
			cb.end();
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(1)
				.call(self.fn_obj_find_slot)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_RETURN);
			cb.end();
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(1)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_to_f64)
				.local_tee(l_idx_f);
			cb.local_get(l_idx_f).op(OP_F64_EQ).if_(T_VOID);
			cb.local_get(l_idx_f)
				.call(self.fn_f64_to_i32)
				.local_tee(l_idx_i);
			cb.i32_const(0)
				.op(OP_I32_GE_S)
				.local_get(l_idx_i)
				.local_get(l_ptr)
				.i32_load(4)
				.op(OP_I32_LT_S)
				.op(OP_I32_AND)
				.local_get(l_idx_i)
				.op(OP_F64_CONVERT_I32_S)
				.local_get(l_idx_f)
				.op(OP_F64_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_idx_i)
				.local_get(l_ptr)
				.i32_load(8)
				.op(OP_I32_LT_U)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(12)
				.local_get(l_idx_i)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.i64_const(VAL_HOLE)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			// Regular Array optional expando bag at offset 16 (e.g. Lit tagged template `strings.raw`)
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(16).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(1)
				.call(self.fn_obj_find_slot)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			// TypedArray / DataView optional expando bag at offset 24
			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(24).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.local_get(1)
				.call(self.fn_obj_find_slot)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.op(OP_RETURN);
			cb.end();
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.i32_const(0);
			check_fn!(fn_obj_has_own, t, cb);
		}

		// __obj_in(obj: i64, keyStrPtr: i32) -> i32 (own + prototype chain without invoking getters)
		{
			let t = self.add_type(&[T_I64, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_tag = cb.add_local(T_I32);
			let l_cur = cb.add_local(T_I64);
			let l_next = cb.add_local(T_I64);
			let l_depth = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			// Proxy: dispatch `key in proxy` through handler.has(target, key), else recurse on target.
			cb.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_VOID);
			let l_ptr = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let l_prev_this = cb.add_local(T_I64);
			let l_hres = cb.add_local(T_I32);
			let k_has = self.intern_string("has");
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_has as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(2)
				.local_get(l_ptarget)
				.local_get(1)
				.call(self.stdlib.fn_prop_key_to_val)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.call(self.fn_is_truthy)
				.local_set(l_hres);
			cb.i32_const(HDR_THIS_VAL).local_get(l_prev_this).i64_store(0);
			cb.local_get(l_hres).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(1)
				.call(self.fn_obj_in)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			// DOM/TypedArray/ArrayBuffer hosts expose virtual properties via fn_obj_get.
			cb.local_get(l_tag)
				.i32_const(TAG_HI_DOM)
				.op(OP_I32_EQ)
				.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.local_get(l_tag)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(1)
				.call(self.fn_obj_get)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.op(OP_RETURN);
			cb.end();
			// Walk own + __proto__ chain up to 32 hops without invoking getters.
			cb.local_get(0).local_set(l_cur);
			cb.i32_const(0).local_set(l_depth);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_depth).i32_const(32).op(OP_I32_GE_S).br_if(1);
			cb.local_get(l_cur)
				.local_get(1)
				.call(self.fn_obj_has_own)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_cur)
				.call(self.fn_obj_get_proto)
				.local_tee(l_next);
			cb.i64_const(VAL_NULL)
				.op(OP_I64_EQ)
				.local_get(l_next)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_OR)
				.local_get(l_next)
				.local_get(l_cur)
				.op(OP_I64_EQ)
				.op(OP_I32_OR)
				.br_if(1);
			cb.local_get(l_next).local_set(l_cur);
			cb.local_get(l_depth).i32_const(1).op(OP_I32_ADD).local_set(l_depth);
			cb.br(0);
			cb.end().end();
			// Fallback: check builtin prototype for this value's kind and Object.prototype.
			cb.local_get(0).call(self.fn_proto_slot_for_val).local_set(l_slot);
			cb.local_get(l_slot).i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_slot)
				.call(self.fn_ensure_builtin_proto)
				.local_get(1)
				.call(self.fn_obj_has_own)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(l_slot)
				.i32_const(PROTO_SLOT_OBJECT)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(PROTO_SLOT_OBJECT)
				.call(self.fn_ensure_builtin_proto)
				.local_get(1)
				.call(self.fn_obj_has_own)
				.if_(T_VOID);
			cb.i32_const(1).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.i32_const(0);
			check_fn!(fn_obj_in, t, cb);
		}

		// __ensure_builtins_table() -> i32 (256B = 64 x i32 zeroed)
		{
			let t = self.add_type(&[], &[T_I32]);
			let mut cb = CodeBuilder::new(0);
			let l_tbl = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.i32_const(HDR_BUILTINS_TABLE)
				.i32_load(0)
				.local_tee(l_tbl);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(256).call(self.fn_alloc).local_set(l_tbl);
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
			cb.i32_const(HDR_BUILTINS_TABLE)
				.local_get(l_tbl)
				.i32_store(0);
			cb.end();
			cb.local_get(l_tbl);
			check_fn!(fn_ensure_builtins_table, t, cb);
		}

		// __ensure_builtin_proto(slot: i32) -> i64
		{
			let str_has_own = self.intern_string("hasOwnProperty");
			let str_to_str = self.intern_string("toString");
			let str_value_of = self.intern_string("valueOf");
			let str_prop_enum = self.intern_string("propertyIsEnumerable");
			let str_fn_call = self.intern_string("call");
			let str_fn_apply = self.intern_string("apply");
			let str_fn_bind = self.intern_string("bind");
			let str_sym_desc = self.intern_string("description");
			let arr_methods: Vec<(u32, u32)> = vec![
				(self.str_slice, CW_ARR_SLICE),
				(self.intern_string("map"), CW_ARR_MAP),
				(self.intern_string("filter"), CW_ARR_FILTER),
				(self.intern_string("forEach"), CW_ARR_FOREACH),
				(self.intern_string("reduce"), CW_ARR_REDUCE),
				(self.intern_string("indexOf"), CW_ARR_INDEX_OF),
				(self.intern_string("includes"), CW_ARR_INCLUDES),
				(self.intern_string("at"), CW_ARR_AT),
				(self.intern_string("join"), CW_ARR_JOIN),
				(self.intern_string("pop"), CW_ARR_POP),
				(self.intern_string("push"), CW_ARR_PUSH),
				(self.intern_string("shift"), CW_ARR_SHIFT),
				(self.intern_string("unshift"), CW_ARR_UNSHIFT),
				(self.intern_string("reverse"), CW_ARR_REVERSE),
				(self.intern_string("concat"), CW_ARR_CONCAT),
				(self.intern_string("every"), CW_ARR_EVERY),
				(self.intern_string("some"), CW_ARR_SOME),
				(self.intern_string("find"), CW_ARR_FIND),
				(self.intern_string("findIndex"), CW_ARR_FIND_INDEX),
				(self.intern_string("findLast"), CW_ARR_FIND_LAST),
				(self.intern_string("findLastIndex"), CW_ARR_FIND_LAST_INDEX),
				(self.intern_string("reduceRight"), CW_ARR_REDUCE_RIGHT),
				(self.intern_string("lastIndexOf"), CW_ARR_LAST_INDEX_OF),
				(self.intern_string("fill"), CW_ARR_FILL),
				(self.intern_string("flat"), CW_ARR_FLAT),
				(self.intern_string("flatMap"), CW_ARR_FLAT_MAP),
				(self.intern_string("sort"), CW_ARR_SORT),
				(self.intern_string("splice"), CW_ARR_SPLICE),
			];
			let str_methods: Vec<(u32, u32)> = vec![
				(self.intern_string("charAt"), CW_STR_CHAR_AT),
				(self.intern_string("charCodeAt"), CW_STR_CHAR_CODE_AT),
				(self.intern_string("indexOf"), CW_STR_INDEX_OF),
				(self.intern_string("lastIndexOf"), CW_STR_LAST_INDEX_OF),
				(self.str_slice, CW_STR_SLICE),
				(self.intern_string("substring"), CW_STR_SUBSTRING),
				(self.intern_string("split"), CW_STR_SPLIT),
				(self.intern_string("replace"), CW_STR_REPLACE),
				(self.intern_string("trim"), CW_STR_TRIM),
				(self.intern_string("toLowerCase"), CW_STR_TO_LOWER),
				(self.intern_string("toUpperCase"), CW_STR_TO_UPPER),
				(str_value_of, CW_STR_VALUE_OF),
				(str_to_str, CW_STR_VALUE_OF),
			];
			let num_methods: Vec<(u32, u32)> = vec![
				(str_to_str, CW_NUM_TO_STRING),
				(str_value_of, CW_NUM_VALUE_OF),
			];
			let bool_methods: Vec<(u32, u32)> = vec![
				(str_value_of, CW_BOOL_VALUE_OF),
				(str_to_str, CW_BOOL_TO_STR),
			];

			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_tbl = cb.add_local(T_I32);
			let l_addr = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_obj = cb.add_local(T_I64);
			cb.call(self.fn_ensure_builtins_table).local_set(l_tbl);
			cb.local_get(l_tbl)
				.local_get(0)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_addr)
				.i32_load(0)
				.local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(16)
				.call(self.fn_new_obj)
				.local_tee(l_obj)
				.op(OP_I32_WRAP_I64)
				.local_set(l_ptr);
			cb.local_get(l_addr).local_get(l_ptr).i32_store(0);
			// Link non-Object builtin prototypes to Object.prototype.
			let str_ctor_k = self.intern_string("constructor");
			cb.local_get(0)
				.i32_const(PROTO_SLOT_OBJECT)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_obj)
				.i32_const(self.str_proto as i32)
				.i32_const(PROTO_SLOT_OBJECT)
				.call(self.fn_ensure_builtin_proto)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.else_();
			cb.local_get(l_obj)
				.i32_const(str_ctor_k as i32)
				.call(self.stdlib.fn_get_ctor_object)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			for (k, off) in [
				(str_has_own, CW_OBJ_PROTO_HAS_OWN),
				(str_to_str, CW_OBJ_PROTO_TO_STR),
				(str_value_of, CW_OBJ_PROTO_VALUE_OF),
				(str_prop_enum, CW_OBJ_PROTO_HAS_OWN),
			] {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			// Populate Array.prototype with core first-class method closures.
			cb.local_get(0)
				.i32_const(PROTO_SLOT_ARRAY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_obj)
				.i32_const(str_ctor_k as i32)
				.call(self.stdlib.fn_get_ctor_array)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			for (k, off) in arr_methods {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			// Populate String.prototype with core first-class method closures.
			cb.local_get(0)
				.i32_const(PROTO_SLOT_STRING)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			for (k, off) in str_methods {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			// Populate Number.prototype with toString(radix) closure.
			cb.local_get(0)
				.i32_const(PROTO_SLOT_NUMBER)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_obj)
				.i32_const(str_ctor_k as i32)
				.call(self.stdlib.fn_get_ctor_number)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			for (k, off) in num_methods {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			// Populate Boolean.prototype with valueOf/toString closures.
			cb.local_get(0)
				.i32_const(PROTO_SLOT_BOOLEAN)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			for (k, off) in bool_methods {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			// Populate Function.prototype with call/apply/bind first-class closures.
			cb.local_get(0)
				.i32_const(PROTO_SLOT_FUNCTION)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let str_name_k = self.intern_string("name");
			let str_to_str_name = self.intern_string("toString");
			for (k, off) in [
				(str_fn_call, CW_FN_PROTO_CALL),
				(str_fn_apply, CW_FN_PROTO_APPLY),
				(str_fn_bind, CW_FN_PROTO_BIND),
				(str_to_str, CW_FN_PROTO_TO_STR),
				(self.str_has_instance, CW_FN_PROTO_HAS_INSTANCE),
			] {
				let l_m = cb.add_local(T_I64);
				cb.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.local_tee(l_m);
				if off == CW_FN_PROTO_TO_STR {
					cb.i32_const(str_name_k as i32)
						.i32_const(str_to_str_name as i32)
						.box_tag_from_payload(TAG_HI_STR)
						.call(self.fn_obj_set)
						.op(OP_DROP);
				} else {
					cb.op(OP_DROP);
				}
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.local_get(l_m)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			// Populate Symbol.prototype with `description` accessor (required by core-js es.symbol.description).
			cb.local_get(0)
				.i32_const(PROTO_SLOT_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_obj)
				.i32_const(str_sym_desc as i32)
				.i32_const((self.compiler_table_base + CW_SYM_PROTO_DESC) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.i32_const(0)
				.call(self.fn_obj_set_accessor);
			cb.end();
			// Populate Map.prototype and Set.prototype with first-class methods + size getter.
			let map_methods: Vec<(u32, u32)> = vec![
				(self.intern_string("get"), CW_MAP_GET),
				(self.intern_string("set"), CW_MAP_SET),
				(self.intern_string("has"), CW_MAP_HAS),
				(self.intern_string("delete"), CW_MAP_DELETE),
				(self.intern_string("clear"), CW_MAP_CLEAR),
				(self.intern_string("entries"), CW_MAP_ENTRIES),
				(self.intern_string("keys"), CW_MAP_KEYS),
				(self.intern_string("values"), CW_MAP_VALUES),
				(self.intern_string("forEach"), CW_MAP_FOREACH),
			];
			let set_methods: Vec<(u32, u32)> = vec![
				(self.intern_string("add"), CW_SET_ADD),
				(self.intern_string("has"), CW_SET_HAS),
				(self.intern_string("delete"), CW_SET_DELETE),
				(self.intern_string("clear"), CW_SET_CLEAR),
				(self.intern_string("entries"), CW_SET_ENTRIES),
				(self.intern_string("keys"), CW_SET_KEYS),
				(self.intern_string("values"), CW_SET_VALUES),
				(self.intern_string("forEach"), CW_SET_FOREACH),
			];
			let str_size_k = self.intern_string("size");
			cb.local_get(0)
				.i32_const(PROTO_SLOT_MAP)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_obj)
				.i32_const(str_ctor_k as i32)
				.call(self.stdlib.fn_get_ctor_map)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			for (k, off) in map_methods {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.local_get(l_obj)
				.i32_const(str_size_k as i32)
				.i32_const((self.compiler_table_base + CW_MAP_SIZE) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.i32_const(0)
				.call(self.fn_obj_set_accessor);
			cb.end();
			cb.local_get(0)
				.i32_const(PROTO_SLOT_SET)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_obj)
				.i32_const(str_ctor_k as i32)
				.call(self.stdlib.fn_get_ctor_set)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			for (k, off) in set_methods {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.local_get(l_obj)
				.i32_const(str_size_k as i32)
				.i32_const((self.compiler_table_base + CW_SET_SIZE) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.i32_const(0)
				.call(self.fn_obj_set_accessor);
			cb.end();
			// Link AsyncFunction.prototype -> Function.prototype and expose .constructor = AsyncFunction.
			cb.local_get(0)
				.i32_const(PROTO_SLOT_ASYNC_FUNCTION)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_obj)
				.i32_const(self.str_proto as i32)
				.i32_const(PROTO_SLOT_FUNCTION)
				.call(self.fn_ensure_builtin_proto)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(str_ctor_k as i32)
				.i32_const(CTOR_SLOT_ASYNC_FUNCTION)
				.call(self.fn_get_extra_ctor)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			// Populate TypedArray prototypes (PROTO_SLOT_TA_BASE..=+8; excludes DataView at +9).
			let ta_methods: Vec<(u32, u32)> = vec![
				(self.intern_string("set"), CW_TA_SET),
				(self.str_slice, CW_ARR_SLICE),
				(self.str_subarray, CW_TA_SUBARRAY),
			];
			cb.local_get(0)
				.i32_const(PROTO_SLOT_TA_BASE)
				.op(OP_I32_GE_S)
				.local_get(0)
				.i32_const(PROTO_SLOT_TA_BASE + TA_KIND_U8C)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			for (k, off) in ta_methods {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_OBJ);
			check_fn!(fn_ensure_builtin_proto, t, cb);
		}

		// __proto_slot_for_val(v: i64) -> i32 (-1 for null/undef/dom)
		{
			let t = self.add_type(&[T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_htag = cb.add_local(T_I32);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_LT_U)
				.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(PROTO_SLOT_NUMBER).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(PROTO_SLOT_BOOLEAN).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(PROTO_SLOT_STRING).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(PROTO_SLOT_ARRAY).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(PROTO_SLOT_FUNCTION).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARRAYBUF)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(PROTO_SLOT_ARRAYBUF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(4)
				.i32_const(PROTO_SLOT_TA_BASE)
				.op(OP_I32_ADD)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(0).local_set(l_htag);
			for (ht, slot) in [
				(HEAP_TAG_MAP, PROTO_SLOT_MAP),
				(HEAP_TAG_SET, PROTO_SLOT_SET),
				(HEAP_TAG_REGEXP, PROTO_SLOT_REGEXP),
				(HEAP_TAG_DATE, PROTO_SLOT_DATE),
				(HEAP_TAG_PROMISE, PROTO_SLOT_PROMISE),
				(HEAP_TAG_SYMBOL, PROTO_SLOT_SYMBOL),
			] {
				cb.local_get(l_htag).i32_const(ht).op(OP_I32_EQ).if_(T_VOID);
				cb.i32_const(slot).op(OP_RETURN);
				cb.end();
			}
			cb.i32_const(PROTO_SLOT_OBJECT).op(OP_RETURN);
			cb.end();
			cb.i32_const(-1);
			check_fn!(fn_proto_slot_for_val, t, cb);
		}

		// __get_extra_ctor(ctor_slot: i32) -> i64
		{
			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_tbl = cb.add_local(T_I32);
			let l_addr = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_val = cb.add_local(T_I64);
			let l_wrap = cb.add_local(T_I32);
			let l_pslot = cb.add_local(T_I32);
			cb.call(self.fn_ensure_builtins_table).local_set(l_tbl);
			cb.local_get(l_tbl)
				.local_get(0)
				.i32_const(2)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_addr)
				.i32_load(0)
				.local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			// Map CTOR_SLOT_* (40..=53, 60) to compiler wrapper table index and proto slot.
			cb.local_get(0)
				.i32_const(CTOR_SLOT_ASYNC_FUNCTION)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.i32_const((self.compiler_table_base + CW_CTOR_ASYNC_FUNCTION) as i32);
			cb.else_();
			cb.i32_const((self.compiler_table_base + CW_CTOR_STRING) as i32)
				.local_get(0)
				.i32_const(CTOR_SLOT_STRING)
				.op(OP_I32_SUB)
				.op(OP_I32_ADD);
			cb.end();
			cb.local_set(l_wrap);
			cb.local_get(0)
				.i32_const(CTOR_SLOT_ASYNC_FUNCTION)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.i32_const(PROTO_SLOT_ASYNC_FUNCTION);
			cb.else_();
			cb.local_get(0)
				.i32_const(CTOR_SLOT_ARRAYBUF)
				.op(OP_I32_GE_S)
				.if_(T_I32);
			cb.local_get(0)
				.i32_const(CTOR_SLOT_ARRAYBUF)
				.op(OP_I32_SUB)
				.i32_const(PROTO_SLOT_ARRAYBUF)
				.op(OP_I32_ADD);
			cb.else_();
			cb.local_get(0)
				.i32_const(CTOR_SLOT_STRING)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.i32_const(PROTO_SLOT_STRING);
			cb.else_();
			cb.local_get(0)
				.i32_const(CTOR_SLOT_BOOLEAN)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.i32_const(PROTO_SLOT_BOOLEAN);
			cb.else_();
			cb.i32_const(PROTO_SLOT_FUNCTION);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_set(l_pslot);
			cb.local_get(l_wrap)
				.i32_const(0)
				.call(self.fn_new_closure)
				.local_tee(l_val)
				.op(OP_I32_WRAP_I64)
				.local_set(l_ptr);
			cb.local_get(l_addr).local_get(l_ptr).i32_store(0);
			cb.local_get(l_val)
				.i32_const(self.str_prototype as i32)
				.local_get(l_pslot)
				.call(self.fn_ensure_builtin_proto)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			// Attach static methods on String constructor (e.g. `const v = String.fromCharCode` in stylis).
			cb.local_get(0)
				.i32_const(CTOR_SLOT_STRING)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			for (k, off) in [
				(self.intern_string("fromCharCode"), CW_STR_FROM_CHAR_CODE),
				(self.intern_string("fromCodePoint"), CW_STR_FROM_CODE_POINT),
				(self.intern_string("raw"), CW_STR_RAW),
			] {
				cb.local_get(l_val)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			// Attach static isView method on ArrayBuffer constructor.
			cb.local_get(0)
				.i32_const(CTOR_SLOT_ARRAYBUF)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_val)
				.i32_const(self.intern_string("isView") as i32)
				.i32_const((self.compiler_table_base + CW_AB_IS_VIEW) as i32)
				.i32_const(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			// Attach BYTES_PER_ELEMENT static property on TypedArray constructors.
			cb.local_get(0)
				.i32_const(CTOR_SLOT_TA_BASE)
				.op(OP_I32_GE_S)
				.local_get(0)
				.i32_const(CTOR_SLOT_TA_BASE + TA_KIND_U8C)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			let l_k = cb.add_local(T_I32);
			let l_bpe = cb.add_local(T_F64);
			cb.local_get(0)
				.i32_const(CTOR_SLOT_TA_BASE)
				.op(OP_I32_SUB)
				.local_set(l_k);
			cb.f64_const(1.0).local_set(l_bpe);
			cb.local_get(l_k)
				.i32_const(TA_KIND_U16)
				.op(OP_I32_GE_S)
				.local_get(l_k)
				.i32_const(TA_KIND_I16)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.f64_const(2.0).local_set(l_bpe);
			cb.end();
			cb.local_get(l_k)
				.i32_const(TA_KIND_U32)
				.op(OP_I32_GE_S)
				.local_get(l_k)
				.i32_const(TA_KIND_F32)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.f64_const(4.0).local_set(l_bpe);
			cb.end();
			cb.local_get(l_k).i32_const(TA_KIND_F64).op(OP_I32_EQ).if_(T_VOID);
			cb.f64_const(8.0).local_set(l_bpe);
			cb.end();
			cb.local_get(l_val)
				.i32_const(self.str_bytes_per_element as i32)
				.local_get(l_bpe)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_CLOSURE);
			check_fn!(fn_get_extra_ctor, t, cb);
		}

		// __get_obj_math() -> i64
		{
			let const_ptrs: Vec<(u32, f64)> = MATH_CONSTANTS
				.iter()
				.map(|&(name, val)| (self.intern_string(name), val))
				.collect();
			let method_ptrs: Vec<(u32, u32)> = MATH_METHODS
				.iter()
				.enumerate()
				.map(|(i, &name)| (self.intern_string(name), CW_MATH_BASE + i as u32))
				.collect();
			let t = self.add_type(&[], &[T_I64]);
			let mut cb = CodeBuilder::new(0);
			let l_ptr = cb.add_local(T_I32);
			let l_obj = cb.add_local(T_I64);
			cb.i32_const(HDR_OBJ_MATH).i32_load(0).local_tee(l_ptr);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(48)
				.call(self.fn_new_obj)
				.local_tee(l_obj)
				.op(OP_I32_WRAP_I64)
				.local_set(l_ptr);
			cb.i32_const(HDR_OBJ_MATH).local_get(l_ptr).i32_store(0);
			for (k, v) in const_ptrs {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.f64_const(v)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			for (k, off) in method_ptrs {
				cb.local_get(l_obj)
					.i32_const(k as i32)
					.i32_const((self.compiler_table_base + off) as i32)
					.i32_const(0)
					.call(self.fn_new_closure)
					.call(self.fn_obj_set)
					.op(OP_DROP);
			}
			cb.end();
			cb.local_get(l_ptr).box_tag_from_payload(TAG_HI_OBJ);
			check_fn!(fn_get_obj_math, t, cb);
		}

		// __obj_values(obj: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_out = cb.add_local(T_I64);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_out);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_out)
				.local_get(0)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_out).op(OP_RETURN);
			cb.end();
			let str_proto_k = self.intern_string("__proto__") as i32;
			let str_super_k = self.intern_string("__super__") as i32;
			let l_kptr = cb.add_local(T_I32);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Proxy: enumerate keys via fn_obj_keys (honoring ownKeys trap) and read values via fn_obj_get
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let l_pkeys = cb.add_local(T_I64);
			let l_pkptr = cb.add_local(T_I32);
			let l_pklen = cb.add_local(T_I32);
			cb.local_get(0)
				.call(self.stdlib.fn_obj_keys)
				.local_tee(l_pkeys)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_pkptr)
				.i32_load(4)
				.local_set(l_pklen);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_pklen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_out)
				.local_get(0)
				.local_get(l_pkeys)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_out).op(OP_RETURN);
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
			cb.local_get(l_out)
				.local_get(0)
				.local_get(l_kptr)
				.call(self.fn_obj_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.local_get(l_out);
			check_fn!(fn_obj_values, t, cb);
		}

		// __obj_define_prop(obj: i64, key: i64, desc: i64) -> i64
		{
			let str_get = self.intern_string("get");
			let str_set = self.intern_string("set");
			let str_value = self.intern_string("value");
			let str_enumerable = self.intern_string("enumerable");
			let str_writable = self.intern_string("writable");
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_kptr = cb.add_local(T_I32);
			let l_getter = cb.add_local(T_I64);
			let l_setter = cb.add_local(T_I64);
			let l_has_acc = cb.add_local(T_I32);
			let l_existed = cb.add_local(T_I32);
			let l_has_enum = cb.add_local(T_I32);
			let l_set_non_enum = cb.add_local(T_I32);
			let l_clear_non_enum = cb.add_local(T_I32);
			let l_set_non_writ = cb.add_local(T_I32);
			let l_clear_non_writ = cb.add_local(T_I32);
			let l_optr = cb.add_local(T_I32);
			let l_eidx = cb.add_local(T_I32);
			let l_eptr = cb.add_local(T_I32);
			cb.local_get(1)
				.call(self.stdlib.fn_to_prop_key)
				.local_set(l_kptr);
			// Proxy: dispatch Object.defineProperty / Reflect.defineProperty through handler.defineProperty
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_optr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let k_def_prop = self.intern_string("defineProperty");
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let l_prev_this = cb.add_local(T_I64);
			cb.local_get(l_optr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_optr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_def_prop as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(3)
				.local_get(l_ptarget)
				.local_get(l_kptr)
				.call(self.stdlib.fn_prop_key_to_val)
				.local_get(2)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.i32_const(HDR_THIS_VAL).local_get(l_prev_this).i64_store(0);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(1)
				.local_get(2)
				.call(self.fn_obj_define_prop)
				.op(OP_DROP);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.i32_const(0).local_set(l_has_acc);
			// Materialize lazy fn.prototype before checking existence so
			// Object.defineProperty(fn, "prototype", { writable: false }) preserves it.
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_kptr)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_obj_get)
				.op(OP_DROP);
			cb.end();
			cb.end();
			cb.local_get(0)
				.local_get(l_kptr)
				.call(self.fn_obj_has_own)
				.local_set(l_existed);
			cb.local_get(2)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(2)
				.i32_const(str_get as i32)
				.call(self.fn_obj_get)
				.local_tee(l_getter)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_kptr)
				.local_get(l_getter)
				.i32_const(0)
				.call(self.fn_obj_set_accessor)
				.op(OP_DROP);
			cb.i32_const(1).local_set(l_has_acc);
			cb.end();
			cb.local_get(2)
				.i32_const(str_set as i32)
				.call(self.fn_obj_get)
				.local_tee(l_setter)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_kptr)
				.local_get(l_setter)
				.i32_const(1)
				.call(self.fn_obj_set_accessor)
				.op(OP_DROP);
			cb.i32_const(1).local_set(l_has_acc);
			cb.end();
			cb.local_get(l_has_acc).op(OP_I32_EQZ).if_(T_VOID);
			// Per ES spec: only overwrite an existing property's data value when descriptor has own "value".
			// Otherwise (e.g. Babel's Object.defineProperty(Ctor, "prototype", { writable: false })) keep existing value.
			cb.local_get(2)
				.i32_const(str_value as i32)
				.call(self.fn_obj_has_own)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_kptr)
				.local_get(2)
				.i32_const(str_value as i32)
				.call(self.fn_obj_get)
				.call(self.fn_obj_define_data)
				.op(OP_DROP);
			cb.else_();
			cb.local_get(l_existed).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_kptr)
				.i64_const(VAL_UNDEF)
				.call(self.fn_obj_define_data)
				.op(OP_DROP);
			cb.end();
			cb.end();
			cb.end();
			// Update ENTRY_FLAG_NON_ENUM (bit 2 = 4) and ENTRY_FLAG_NON_WRITABLE (bit 3 = 8) on HEAP_TAG_OBJ entry flags (+4).
			cb.i32_const(0).local_set(l_set_non_enum);
			cb.i32_const(0).local_set(l_clear_non_enum);
			cb.i32_const(0).local_set(l_set_non_writ);
			cb.i32_const(0).local_set(l_clear_non_writ);
			cb.local_get(2)
				.i32_const(str_enumerable as i32)
				.call(self.fn_obj_has_own)
				.local_tee(l_has_enum)
				.if_(T_VOID);
			cb.local_get(2)
				.i32_const(str_enumerable as i32)
				.call(self.fn_obj_get)
				.call(self.stdlib.fn_is_truthy)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_clear_non_enum);
			cb.else_();
			cb.i32_const(1).local_set(l_set_non_enum);
			cb.end();
			cb.else_();
			cb.local_get(l_existed).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(1).local_set(l_set_non_enum);
			cb.end();
			cb.end();
			cb.local_get(l_has_acc).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(2)
				.i32_const(str_writable as i32)
				.call(self.fn_obj_has_own)
				.if_(T_VOID);
			cb.local_get(2)
				.i32_const(str_writable as i32)
				.call(self.fn_obj_get)
				.call(self.stdlib.fn_is_truthy)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_clear_non_writ);
			cb.else_();
			cb.i32_const(1).local_set(l_set_non_writ);
			cb.end();
			cb.else_();
			cb.local_get(l_existed).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(1).local_set(l_set_non_writ);
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_set_non_enum)
				.local_get(l_clear_non_enum)
				.op(OP_I32_OR)
				.local_get(l_set_non_writ)
				.op(OP_I32_OR)
				.local_get(l_clear_non_writ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(0).local_set(l_optr);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_optr);
			cb.else_();
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).i32_load(12).local_set(l_optr);
			cb.end();
			cb.end();
			cb.local_get(l_optr).if_(T_VOID);
			cb.local_get(l_optr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_optr)
				.local_get(l_kptr)
				.call(self.fn_obj_find_slot)
				.local_tee(l_eidx);
			cb.i32_const(0).op(OP_I32_GE_S).if_(T_VOID);
			cb.local_get(l_optr)
				.i32_load(12)
				.local_get(l_eidx)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_set(l_eptr);
			cb.local_get(l_set_non_enum).if_(T_VOID);
			cb.local_get(l_eptr)
				.local_get(l_eptr)
				.i32_load(4)
				.i32_const(4)
				.op(OP_I32_OR)
				.i32_store(4);
			cb.end();
			cb.local_get(l_clear_non_enum).if_(T_VOID);
			cb.local_get(l_eptr)
				.local_get(l_eptr)
				.i32_load(4)
				.i32_const(!4i32)
				.op(OP_I32_AND)
				.i32_store(4);
			cb.end();
			cb.local_get(l_set_non_writ).if_(T_VOID);
			cb.local_get(l_eptr)
				.local_get(l_eptr)
				.i32_load(4)
				.i32_const(8)
				.op(OP_I32_OR)
				.i32_store(4);
			cb.end();
			cb.local_get(l_clear_non_writ).if_(T_VOID);
			cb.local_get(l_eptr)
				.local_get(l_eptr)
				.i32_load(4)
				.i32_const(!8i32)
				.op(OP_I32_AND)
				.i32_store(4);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(0);
			check_fn!(fn_obj_define_prop, t, cb);
		}

		// __obj_get_own_prop_desc(obj: i64, key: i64) -> i64
		{
			let str_value = self.intern_string("value");
			let str_get = self.intern_string("get");
			let str_set = self.intern_string("set");
			let str_writable = self.intern_string("writable");
			let str_enumerable = self.intern_string("enumerable");
			let str_configurable = self.intern_string("configurable");
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_kptr = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_e = cb.add_local(T_I32);
			let l_desc = cb.add_local(T_I64);
			cb.local_get(1)
				.call(self.stdlib.fn_to_prop_key)
				.local_set(l_kptr);
			// Array.prototype / Array instances: own "length" descriptor.
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_kptr)
				.i32_const(self.str_length as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_obj).local_set(l_desc);
			cb.local_get(l_desc)
				.i32_const(str_value as i32)
				.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc)
				.i32_const(str_writable as i32)
				.i64_const(VAL_TRUE)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc)
				.i32_const(str_enumerable as i32)
				.i64_const(VAL_FALSE)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc)
				.i32_const(str_configurable as i32)
				.i64_const(VAL_FALSE)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc).op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			// Closures store own properties on their backing props object (offset 12).
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_kptr)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_obj_get)
				.op(OP_DROP);
			cb.end();
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(12)
				.local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_get(1)
				.call(self.fn_obj_get_own_prop_desc)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			let k_gopd = self.intern_string("getOwnPropertyDescriptor");
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let l_prev_this = cb.add_local(T_I64);
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_gopd as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(2)
				.local_get(l_ptarget)
				.local_get(l_kptr)
				.call(self.stdlib.fn_prop_key_to_val)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_desc);
			cb.i32_const(HDR_THIS_VAL)
				.local_get(l_prev_this)
				.i64_store(0);
			cb.local_get(l_desc).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(1)
				.call(self.fn_obj_get_own_prop_desc)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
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
				.local_tee(l_e);
			cb.i32_load(0)
				.local_get(l_kptr)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.i32_const(4).call(self.fn_new_obj).local_set(l_desc);
			cb.local_get(l_e)
				.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.i32_const(2)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_desc)
				.i32_const(str_get as i32)
				.local_get(l_e)
				.i32_load(8)
				.i64_load(4)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc)
				.i32_const(str_set as i32)
				.local_get(l_e)
				.i32_load(8)
				.i64_load(12)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.else_();
			cb.local_get(l_e)
				.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.i32_const(1)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_desc)
				.i32_const(str_get as i32)
				.local_get(l_e)
				.i64_load(8)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc)
				.i32_const(str_set as i32)
				.i64_const(VAL_UNDEF)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.else_();
			cb.local_get(l_desc)
				.i32_const(str_value as i32)
				.local_get(l_e)
				.i64_load(8)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc)
				.i32_const(str_writable as i32)
				.local_get(l_e)
				.i32_load(4)
				.i32_const(8)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.box_tag_from_payload(TAG_HI_BOOL)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			cb.end();
			cb.local_get(l_desc)
				.i32_const(str_enumerable as i32)
				.local_get(l_e)
				.i32_load(4)
				.i32_const(4)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.box_tag_from_payload(TAG_HI_BOOL)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc)
				.i32_const(str_configurable as i32)
				.i64_const(VAL_TRUE)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_desc).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.i64_const(VAL_UNDEF);
			check_fn!(fn_obj_get_own_prop_desc, t, cb);
		}

		// __obj_create(proto: i64, props: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_out = cb.add_local(T_I64);
			let l_keys = cb.add_local(T_I64);
			let l_len = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_k = cb.add_local(T_I64);
			cb.i32_const(4).call(self.fn_new_obj).local_set(l_out);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(0)
				.i64_const(VAL_NULL)
				.op(OP_I64_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(l_out)
				.i32_const(self.str_proto as i32)
				.local_get(0)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1)
				.call(self.stdlib.fn_obj_keys)
				.local_tee(l_keys)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_len);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_keys)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_set(l_k);
			cb.local_get(l_out)
				.local_get(l_k)
				.local_get(1)
				.local_get(l_k)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.call(self.fn_obj_define_prop)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_out);
			check_fn!(fn_obj_create, t, cb);
		}

		// __obj_define_props(obj: i64, props: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_keys = cb.add_local(T_I64);
			let l_len = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_k = cb.add_local(T_I64);
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1)
				.call(self.stdlib.fn_obj_keys)
				.local_tee(l_keys)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_len);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_keys)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_set(l_k);
			cb.local_get(0)
				.local_get(l_k)
				.local_get(1)
				.local_get(l_k)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_get)
				.call(self.fn_obj_define_prop)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(0);
			check_fn!(fn_obj_define_props, t, cb);
		}

		// __obj_get_own_prop_descs(obj: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_out = cb.add_local(T_I64);
			let l_keys = cb.add_local(T_I64);
			let l_len = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_k = cb.add_local(T_I64);
			let l_desc = cb.add_local(T_I64);
			cb.i32_const(8).call(self.fn_new_obj).local_set(l_out);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			self.emit_get_own_prop_names_body(&mut cb, 0);
			cb.local_tee(l_keys)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_len);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_keys)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_set(l_k);
			cb.local_get(0)
				.local_get(l_k)
				.call(self.fn_obj_get_own_prop_desc)
				.local_tee(l_desc)
				.extract_tag_hi()
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(l_out)
				.local_get(l_k)
				.call(self.stdlib.fn_to_prop_key)
				.local_get(l_desc)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_out);
			check_fn!(fn_obj_get_own_prop_descs, t, cb);
		}

		// __obj_get_proto(obj: i64) -> i64
		// Internal [[GetPrototypeOf]]: reads the own data "__proto__" slot or
		// builtin prototype directly so user-defined Object.prototype.__proto__
		// accessors (e.g. core-js es.object.proto on kickstarter.com) never recurse.
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_entry_ptr = cb.add_local(T_I32);
			let l_bslot = cb.add_local(T_I32);
			let l_btbl = cb.add_local(T_I32);
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let l_prev_this = cb.add_local(T_I64);
			let k_get_proto = self.intern_string("getPrototypeOf");

			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			// Handle HEAP_TAG_OBJ and HEAP_TAG_PROXY
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_get_proto as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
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
				.local_set(l_ptrap);
			cb.i32_const(HDR_THIS_VAL).local_get(l_prev_this).i64_store(0);
			cb.local_get(l_ptrap).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.call(self.fn_obj_get_proto)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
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
				.local_tee(l_entry_ptr);
			cb.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_entry_ptr).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();

			// Handle HEAP_TAG_CLOSURE expando bag
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(12)
				.local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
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
				.local_tee(l_entry_ptr);
			cb.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_entry_ptr).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();

			// Handle TAG_HI_TA expando bag (offset 24)
			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(24)
				.local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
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
				.local_tee(l_entry_ptr);
			cb.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_entry_ptr).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();

			// Handle TAG_HI_ARR (HEAP_TAG_ARR) expando bag (offset 16)
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(16).local_tee(l_ptr);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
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
				.local_tee(l_entry_ptr);
			cb.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_entry_ptr).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.end();

			// Builtin prototype fallback; Object.prototype itself has prototype null.
			cb.local_get(0)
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
				.local_get(0)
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
			cb.i64_const(VAL_NULL);
			check_fn!(fn_obj_get_proto, t, cb);
		}

		// __obj_set_proto(obj: i64, proto: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_ptr = cb.add_local(T_I32);
			let l_ptarget = cb.add_local(T_I64);
			let l_phandler = cb.add_local(T_I64);
			let l_ptrap = cb.add_local(T_I64);
			let l_prev_this = cb.add_local(T_I64);
			let k_set_proto = self.intern_string("setPrototypeOf");
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i64_load(4).local_set(l_ptarget);
			cb.local_get(l_ptr).i64_load(12).local_set(l_phandler);
			cb.local_get(l_phandler)
				.i32_const(k_set_proto as i32)
				.call(self.fn_obj_get)
				.local_tee(l_ptrap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_phandler).i64_store(0);
			cb.local_get(l_ptrap)
				.i32_const(2)
				.local_get(l_ptarget)
				.local_get(1)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.i32_const(HDR_THIS_VAL).local_get(l_prev_this).i64_store(0);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptarget)
				.local_get(1)
				.call(self.fn_obj_set_proto)
				.op(OP_DROP);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(0)
				.i32_const(self.str_proto as i32)
				.local_get(1)
				.call(self.fn_obj_define_data)
				.op(OP_DROP);
			cb.local_get(0);
			check_fn!(fn_obj_set_proto, t, cb);
		}

		// __obj_from_entries(iter: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_out = cb.add_local(T_I64);
			let l_arr = cb.add_local(T_I64);
			let l_len = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_pair = cb.add_local(T_I64);
			cb.i32_const(4).call(self.fn_new_obj).local_set(l_out);
			cb.local_get(0)
				.call(self.stdlib.fn_to_iter_array)
				.local_tee(l_arr)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_arr)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_len);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_arr)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_set(l_pair);
			cb.local_get(l_out)
				.local_get(l_pair)
				.f64_const(0.0)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.stdlib.fn_to_prop_key)
				.local_get(l_pair)
				.f64_const(1.0)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_out);
			check_fn!(fn_obj_from_entries, t, cb);
		}

		// __promise_get_state(p: i64) -> i32 (-1 not a promise, 0 pending, 1 fulfilled, 2 rejected)
		{
			let t = self.add_type(&[T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.local_get(l_ptr).i32_load(4);
			cb.else_();
			cb.i32_const(-1);
			cb.end();
			cb.else_();
			cb.i32_const(-1);
			cb.end();
			check_fn!(fn_promise_get_state, t, cb);
		}

		// __promise_get_value(p: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_I64);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROMISE)
				.op(OP_I32_EQ)
				.if_(T_I64);
			cb.local_get(l_ptr).i32_load(4).if_(T_I64);
			cb.local_get(l_ptr).i64_load(16);
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			check_fn!(fn_promise_get_value, t, cb);
		}

		// __obj_set_accessor(obj: i64, key_ptr: i32, accessor_fn: i64, is_setter: i32) -> i64
		// Stores paired get/set closures in a 24-byte HEAP_TAG_ACCESSOR (flags=2) without
		// widening the 16-byte object entry layout or clobbering the sibling accessor.
		{
			let t = self.add_type(&[T_I64, T_I32, T_I64, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(4);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_cprops = cb.add_local(T_I32);
			let l_count = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_new_entries = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_entry = cb.add_local(T_I32);
			let l_pair = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_old = cb.add_local(T_I64);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			// Mirror fn_obj_define_data so `static get/set` and defineProperty work on functions/classes.
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_cprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_cprops);
			cb.local_get(l_ptr).local_get(l_cprops).i32_store(12);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_cprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(24).local_tee(l_cprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_cprops);
			cb.local_get(l_ptr).local_get(l_cprops).i32_store(24);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_cprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(16).local_tee(l_cprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_cprops);
			cb.local_get(l_ptr).local_get(l_cprops).i32_store(16);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_cprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(2).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i64_load(4)
				.local_get(1)
				.local_get(2)
				.local_get(3)
				.call(self.fn_obj_set_accessor)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(2).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr).i32_load(4).local_set(l_count);
			cb.local_get(l_ptr).i32_load(8).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx).local_get(l_count).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry);
			cb.i32_load(0)
				.local_get(1)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_entry).i32_load(4).local_tee(l_flags);
			cb.i32_const(3).op(OP_I32_AND).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_entry).i32_load(8).local_set(l_pair);
			cb.else_();
			cb.local_get(l_entry).i64_load(8).local_set(l_old);
			cb.i32_const(24).call(self.fn_alloc).local_tee(l_pair);
			cb.i32_const(HEAP_TAG_ACCESSOR).i32_store(0);
			cb.local_get(l_flags)
				.i32_const(3)
				.op(OP_I32_AND)
				.i32_const(1)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_pair).local_get(l_old).i64_store(4);
			cb.else_();
			cb.local_get(l_pair).i64_const(VAL_UNDEF).i64_store(4);
			cb.end();
			cb.local_get(l_pair).i64_const(VAL_UNDEF).i64_store(12);
			cb.local_get(l_entry)
				.local_get(l_flags)
				.i32_const(4)
				.op(OP_I32_AND)
				.i32_const(2)
				.op(OP_I32_OR)
				.i32_store(4);
			cb.local_get(l_entry)
				.local_get(l_pair)
				.op(OP_I64_EXTEND_I32_U)
				.i64_store(8);
			cb.end();
			cb.local_get(3).if_(T_VOID);
			cb.local_get(l_pair).local_get(2).i64_store(12);
			cb.else_();
			cb.local_get(l_pair).local_get(2).i64_store(4);
			cb.end();
			cb.local_get(2).op(OP_RETURN);
			cb.end();
			cb.local_get(l_idx).i32_const(1).op(OP_I32_ADD).local_set(l_idx);
			cb.br(0);
			cb.end().end();

			cb.local_get(l_count).local_get(l_cap).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(l_cap).i32_const(2).op(OP_I32_MUL).local_set(l_cap);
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
			cb.local_get(l_idx).local_get(l_count).op(OP_I32_GE_U).br_if(1);
			let src_e = cb.add_local(T_I32);
			let dst_e = cb.add_local(T_I32);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(src_e);
			cb.local_get(l_new_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(dst_e);
			cb.local_get(dst_e).local_get(src_e).i32_load(0).i32_store(0);
			cb.local_get(dst_e).local_get(src_e).i32_load(4).i32_store(4);
			cb.local_get(dst_e).local_get(src_e).i64_load(8).i64_store(8);
			cb.local_get(l_idx).i32_const(1).op(OP_I32_ADD).local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_new_entries).local_set(l_entries);
			cb.local_get(l_ptr).local_get(l_cap).i32_store(8);
			cb.local_get(l_ptr).local_get(l_entries).i32_store(12);
			cb.end();

			cb.i32_const(24).call(self.fn_alloc).local_tee(l_pair);
			cb.i32_const(HEAP_TAG_ACCESSOR).i32_store(0);
			cb.local_get(l_pair).i64_const(VAL_UNDEF).i64_store(4);
			cb.local_get(l_pair).i64_const(VAL_UNDEF).i64_store(12);
			cb.local_get(3).if_(T_VOID);
			cb.local_get(l_pair).local_get(2).i64_store(12);
			cb.else_();
			cb.local_get(l_pair).local_get(2).i64_store(4);
			cb.end();
			cb.local_get(l_entries)
				.local_get(l_count)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry);
			cb.local_get(1).i32_store(0);
			cb.local_get(l_entry).i32_const(2).i32_store(4);
			cb.local_get(l_entry)
				.local_get(l_pair)
				.op(OP_I64_EXTEND_I32_U)
				.i64_store(8);
			cb.local_get(l_ptr)
				.local_get(l_count)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(4);
			cb.local_get(l_ptr).i32_const(0).i32_store(16);
			cb.local_get(l_ptr).i32_const(0).i32_store(20);
			cb.local_get(2);
			check_fn!(fn_obj_set_accessor, t, cb);
		}

		// __arr_from_compat(src: i64, mapFn: i64, thisArg: i64) -> i64
		// Extends stdlib Array.from with array-like `{ length: N }` objects and TypedArrays.
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_out = cb.add_local(T_I64);
			let l_len = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_el = cb.add_local(T_I64);
			let l_has_map = cb.add_local(T_I32);
			let l_saved_this = cb.add_local(T_I64);
			let l_src_tag = cb.add_local(T_I32);
			cb.local_get(0)
				.local_get(1)
				.local_get(2)
				.call(self.stdlib.fn_arr_from)
				.local_set(l_out);
			cb.local_get(0).extract_tag_hi().local_set(l_src_tag);
			cb.local_get(l_out)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.op(OP_I32_EQZ)
				.local_get(l_src_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(l_src_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(self.str_length as i32)
				.call(self.fn_obj_get)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_len);
			cb.i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(1)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.local_set(l_has_map);
			cb.local_get(l_len).call(self.fn_new_arr).local_set(l_out);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_S).br_if(1);
			cb.local_get(0)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_set(l_el);
			cb.local_get(l_has_map).if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).local_get(2).i64_store(0);
			cb.local_get(1)
				.i32_const(2)
				.local_get(l_el)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_el);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.end();
			cb.local_get(l_out).local_get(l_el).call(self.fn_arr_push).op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.local_get(l_out);
			check_fn!(fn_arr_from_compat, t, cb);
		}

		// __obj_define_data(obj: i64, key_ptr: i32, val: i64) -> i64
		// Own-property data write used by Object.defineProperty({ value }): overwrites
		// any existing accessor entry (flags=1/2) directly without invoking setters.
		{
			let t = self.add_type(&[T_I64, T_I32, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_tag = cb.add_local(T_I32);
			let l_ptr = cb.add_local(T_I32);
			let l_cprops = cb.add_local(T_I32);
			let l_count = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_new_entries = cb.add_local(T_I32);
			let l_idx = cb.add_local(T_I32);
			let l_entry = cb.add_local(T_I32);
			cb.local_get(0).extract_tag_hi().local_set(l_tag);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_set(l_ptr);
			cb.local_get(l_tag)
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(12).local_tee(l_cprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_cprops);
			cb.local_get(l_ptr).local_get(l_cprops).i32_store(12);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_cprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(24).local_tee(l_cprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_cprops);
			cb.local_get(l_ptr).local_get(l_cprops).i32_store(24);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_cprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr).i32_load(16).local_tee(l_cprops);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(4)
				.call(self.fn_new_obj)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_cprops);
			cb.local_get(l_ptr).local_get(l_cprops).i32_store(16);
			cb.op(OP_DROP);
			cb.end();
			cb.local_get(l_cprops).local_set(l_ptr);
			cb.i32_const(TAG_HI_OBJ).local_set(l_tag);
			cb.end();
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(2).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_PROXY)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ptr)
				.i64_load(4)
				.local_get(1)
				.local_get(2)
				.call(self.fn_obj_define_data)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.local_get(2).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ptr).i32_load(4).local_set(l_count);
			cb.local_get(l_ptr).i32_load(8).local_set(l_cap);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i32_const(0).local_set(l_idx);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_idx).local_get(l_count).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry);
			cb.i32_load(0)
				.local_get(1)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_entry)
				.local_get(l_entry)
				.i32_load(4)
				.i32_const(!3i32)
				.op(OP_I32_AND)
				.i32_store(4);
			cb.local_get(l_entry).local_get(2).i64_store(8);
			cb.local_get(2).op(OP_RETURN);
			cb.end();
			cb.local_get(l_idx).i32_const(1).op(OP_I32_ADD).local_set(l_idx);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_count).local_get(l_cap).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(l_cap).i32_const(2).op(OP_I32_MUL).local_set(l_cap);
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
			cb.local_get(l_idx).local_get(l_count).op(OP_I32_GE_U).br_if(1);
			let src_e = cb.add_local(T_I32);
			let dst_e = cb.add_local(T_I32);
			cb.local_get(l_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(src_e);
			cb.local_get(l_new_entries)
				.local_get(l_idx)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_set(dst_e);
			cb.local_get(dst_e).local_get(src_e).i32_load(0).i32_store(0);
			cb.local_get(dst_e).local_get(src_e).i32_load(4).i32_store(4);
			cb.local_get(dst_e).local_get(src_e).i64_load(8).i64_store(8);
			cb.local_get(l_idx).i32_const(1).op(OP_I32_ADD).local_set(l_idx);
			cb.br(0);
			cb.end().end();
			// Intentionally skip fn_free(l_entries) to avoid corrupting live buffers.
			cb.local_get(l_new_entries).local_set(l_entries);
			cb.local_get(l_ptr).local_get(l_cap).i32_store(8);
			cb.local_get(l_ptr).local_get(l_entries).i32_store(12);
			cb.end();
			cb.local_get(l_entries)
				.local_get(l_count)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry);
			cb.local_get(1).i32_store(0);
			cb.local_get(l_entry).i32_const(0).i32_store(4);
			cb.local_get(l_entry).local_get(2).i64_store(8);
			cb.local_get(l_ptr)
				.local_get(l_count)
				.i32_const(1)
				.op(OP_I32_ADD)
				.i32_store(4);
			cb.local_get(l_ptr).i32_const(0).i32_store(16);
			cb.local_get(l_ptr).i32_const(0).i32_store(20);
			cb.local_get(2);
			check_fn!(fn_obj_define_data, t, cb);
		}

		// __super_get(this_val: i64, super_proto: i64, key_ptr: i32) -> i64
		// Walks super_proto for key_ptr and invokes accessor getters with this = this_val.
		{
			let t = self.add_type(&[T_I64, T_I64, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_proto_val = cb.add_local(T_I64);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_entry = cb.add_local(T_I32);
			let l_hops = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_getter = cb.add_local(T_I64);
			cb.local_get(1).local_set(l_proto_val);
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
				.local_tee(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i64_const(VAL_UNDEF).local_set(l_proto_val);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry);
			cb.i32_load(0)
				.local_get(2)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_entry)
				.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.local_tee(l_flags);
			cb.i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
			cb.local_get(l_entry)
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
			cb.local_get(l_flags).i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_entry)
				.i32_load(8)
				.i64_load(4)
				.local_tee(l_getter)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
			cb.local_get(l_getter)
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
			cb.local_get(l_entry).i64_load(8).op(OP_RETURN);
			cb.end();
			cb.local_get(l_entry)
				.i32_load(0)
				.i32_const(self.str_proto as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_entry).i64_load(8).local_set(l_proto_val);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
			cb.br(0);
			cb.end().end();
			cb.i64_const(VAL_UNDEF);
			check_fn!(fn_super_get, t, cb);
		}

		// __super_set(this_val: i64, super_proto: i64, key_ptr: i32, val: i64) -> i64
		// Walks super_proto for an accessor setter and calls it with this = this_val;
		// falls back to defining/setting the own property on this_val.
		{
			let t = self.add_type(&[T_I64, T_I64, T_I32, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(4);
			let l_proto_val = cb.add_local(T_I64);
			let l_ptr = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_entry = cb.add_local(T_I32);
			let l_hops = cb.add_local(T_I32);
			let l_flags = cb.add_local(T_I32);
			let l_setter = cb.add_local(T_I64);
			cb.local_get(1).local_set(l_proto_val);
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
				.local_tee(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_ptr).i32_load(4).local_set(l_cnt);
			cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
			cb.i64_const(VAL_UNDEF).local_set(l_proto_val);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(16)
				.op(OP_I32_MUL)
				.op(OP_I32_ADD)
				.local_tee(l_entry);
			cb.i32_load(0)
				.local_get(2)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_entry)
				.i32_load(4)
				.i32_const(3)
				.op(OP_I32_AND)
				.local_tee(l_flags);
			cb.i32_const(2).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_entry)
				.i32_load(8)
				.i64_load(12)
				.local_tee(l_setter)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
			cb.local_get(l_setter)
				.i32_const(1)
				.local_get(3)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.op(OP_DROP);
			cb.end();
			cb.local_get(3).op(OP_RETURN);
			cb.end();
			cb.local_get(l_flags).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(3).op(OP_RETURN);
			cb.end();
			cb.br(4);
			cb.end();
			cb.local_get(l_entry)
				.i32_load(0)
				.i32_const(self.str_proto as i32)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_entry).i64_load(8).local_set(l_proto_val);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
			cb.br(0);
			cb.end().end();
			cb.local_get(0)
				.local_get(2)
				.local_get(3)
				.call(self.fn_obj_define_data);
			check_fn!(fn_super_set, t, cb);
		}

		// __str_char_code_at_fast(strPtr: i32, idxVal: i64) -> f64
		// 2-slot UTF-8 cursor cache (904..920 slot 0, 964..980 slot 1) plus fallback
		// read of HDR_CUR (948..964) so alternating scans (`rC`) and `indexOf`+`charCodeAt`
		// loops (`oC`) run in O(N).
		{
			const HDR_CCA0_PTR: i32 = 904;
			const HDR_CCA0_LEN: i32 = 908;
			const HDR_CCA0_BI: i32 = 912;
			const HDR_CCA0_UI: i32 = 916;
			const HDR_CUR_PTR: i32 = 948;
			const HDR_CUR_LEN: i32 = 952;
			const HDR_CUR_BI: i32 = 956;
			const HDR_CUR_UI: i32 = 960;
			const HDR_CCA1_PTR: i32 = 964;
			const HDR_CCA1_LEN: i32 = 968;
			const HDR_CCA1_BI: i32 = 972;
			const HDR_CCA1_UI: i32 = 976;
			let emit_store_cca = |cb: &mut CodeBuilder, l_len: u32, l_bi: u32, l_ui: u32| {
				cb.i32_const(HDR_CCA0_PTR)
					.i32_load(0)
					.op(OP_I32_EQZ)
					.i32_const(HDR_CCA0_PTR)
					.i32_load(0)
					.local_get(0)
					.op(OP_I32_EQ)
					.op(OP_I32_OR)
					.if_(T_VOID);
				cb.i32_const(HDR_CCA0_PTR).local_get(0).i32_store(0);
				cb.i32_const(HDR_CCA0_LEN).local_get(l_len).i32_store(0);
				cb.i32_const(HDR_CCA0_BI).local_get(l_bi).i32_store(0);
				cb.i32_const(HDR_CCA0_UI).local_get(l_ui).i32_store(0);
				cb.else_();
				cb.i32_const(HDR_CCA1_PTR).local_get(0).i32_store(0);
				cb.i32_const(HDR_CCA1_LEN).local_get(l_len).i32_store(0);
				cb.i32_const(HDR_CCA1_BI).local_get(l_bi).i32_store(0);
				cb.i32_const(HDR_CCA1_UI).local_get(l_ui).i32_store(0);
				cb.end();
			};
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

			// O(1) pure-ASCII fast path when HDR_SLEN confirmed byte_len == u16_len.
			const HDR_SLEN_PTR: i32 = 936;
			const HDR_SLEN_BLEN: i32 = 940;
			const HDR_SLEN_ULEN: i32 = 944;
			cb.local_get(0)
				.i32_const(0)
				.op(OP_I32_NE)
				.i32_const(HDR_SLEN_PTR)
				.i32_load(0)
				.local_get(0)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SLEN_BLEN)
				.i32_load(0)
				.local_get(l_len)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SLEN_ULEN)
				.i32_load(0)
				.local_get(l_len)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_target).local_get(l_len).op(OP_I32_GE_U).if_(T_VOID);
			cb.f64_const(f64::NAN).op(OP_RETURN);
			cb.end();
			cb.local_get(0)
				.local_get(l_target)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_bi);
			cb.i32_const(0).local_set(l_ui);
			for (cp, cl, cbi, cui) in [
				(HDR_CCA0_PTR, HDR_CCA0_LEN, HDR_CCA0_BI, HDR_CCA0_UI),
				(HDR_CCA1_PTR, HDR_CCA1_LEN, HDR_CCA1_BI, HDR_CCA1_UI),
				(HDR_CUR_PTR, HDR_CUR_LEN, HDR_CUR_BI, HDR_CUR_UI),
			] {
				cb.local_get(0)
					.i32_const(0)
					.op(OP_I32_NE)
					.i32_const(cp)
					.i32_load(0)
					.local_get(0)
					.op(OP_I32_EQ)
					.op(OP_I32_AND)
					.i32_const(cl)
					.i32_load(0)
					.local_get(l_len)
					.op(OP_I32_EQ)
					.op(OP_I32_AND)
					.i32_const(cui)
					.i32_load(0)
					.local_get(l_target)
					.op(OP_I32_LE_S)
					.op(OP_I32_AND)
					.i32_const(cui)
					.i32_load(0)
					.local_get(l_ui)
					.op(OP_I32_GT_S)
					.op(OP_I32_AND)
					.i32_const(cbi)
					.i32_load(0)
					.local_get(l_len)
					.op(OP_I32_LE_U)
					.op(OP_I32_AND)
					.if_(T_VOID);
				cb.i32_const(cbi).i32_load(0).local_set(l_bi);
				cb.i32_const(cui).i32_load(0).local_set(l_ui);
				cb.end();
			}

			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_bi).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_b0);
			cb.local_get(l_b0).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			emit_store_cca(&mut cb, l_len, l_bi, l_ui);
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
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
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
			emit_store_cca(&mut cb, l_len, l_bi, l_ui);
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
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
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
			emit_store_cca(&mut cb, l_len, l_bi, l_ui);
			cb.local_get(l_cp).op(OP_F64_CONVERT_I32_U).op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(3).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			// Handle 4-byte UTF-8 surrogate pairs inline so the cursor cache stays warm
			// and scanning past an emoji never degrades to O(n^2) via stdlib fallback!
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
			cb.local_get(l_ui)
				.local_get(l_target)
				.op(OP_I32_EQ)
				.local_get(l_ui)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_target)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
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
			let l_b3 = cb.add_local(T_I32);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(11)
				.local_set(l_b3);
			cb.local_get(l_b0)
				.i32_const(0x07)
				.op(OP_I32_AND)
				.i32_const(18)
				.op(OP_I32_SHL)
				.local_get(l_b1)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.i32_const(12)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_b2)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.i32_const(6)
				.op(OP_I32_SHL)
				.op(OP_I32_OR)
				.local_get(l_b3)
				.i32_const(0x3f)
				.op(OP_I32_AND)
				.op(OP_I32_OR)
				.i32_const(0x10000)
				.op(OP_I32_SUB)
				.local_set(l_cp);
			emit_store_cca(&mut cb, l_len, l_bi, l_ui);
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(0xd800)
				.local_get(l_cp)
				.i32_const(10)
				.op(OP_I32_SHR_U)
				.op(OP_I32_ADD)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_RETURN);
			cb.else_();
			cb.i32_const(0xdc00)
				.local_get(l_cp)
				.i32_const(0x3ff)
				.op(OP_I32_AND)
				.op(OP_I32_ADD)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(l_bi).i32_const(4).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(2).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			// Single malformed/lone byte fallback without losing cursor progress.
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			emit_store_cca(&mut cb, l_len, l_bi, l_ui);
			cb.local_get(l_b0).op(OP_F64_CONVERT_I32_U).op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.f64_const(f64::NAN);
			check_fn!(fn_str_char_code_at_fast, t, cb);
		}

		// __str_at_fast(strPtr: i32, idxVal: i64) -> i64
		// 1-slot UTF-8 cursor cache at header bytes 920..936 for non-negative `s[i]`.
		{
			const HDR_SA_PTR: i32 = 920;
			const HDR_SA_LEN: i32 = 924;
			const HDR_SA_BI: i32 = 928;
			const HDR_SA_UI: i32 = 932;
			let t = self.add_type(&[T_I32, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_len = cb.add_local(T_I32);
			let l_target = cb.add_local(T_I32);
			let l_bi = cb.add_local(T_I32);
			let l_ui = cb.add_local(T_I32);
			let l_b0 = cb.add_local(T_I32);

			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.local_get(1)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_set(l_target);
			cb.local_get(l_target).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_bi);
			cb.i32_const(0).local_set(l_ui);
			cb.local_get(0)
				.i32_const(0)
				.op(OP_I32_NE)
				.i32_const(HDR_SA_PTR)
				.i32_load(0)
				.local_get(0)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SA_LEN)
				.i32_load(0)
				.local_get(l_len)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SA_UI)
				.i32_load(0)
				.local_get(l_target)
				.op(OP_I32_LE_S)
				.op(OP_I32_AND)
				.i32_const(HDR_SA_BI)
				.i32_load(0)
				.local_get(l_len)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(HDR_SA_BI).i32_load(0).local_set(l_bi);
			cb.i32_const(HDR_SA_UI).i32_load(0).local_set(l_ui);
			cb.end();

			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_bi).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_b0);
			cb.local_get(l_b0).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(HDR_SA_PTR).local_get(0).i32_store(0);
			cb.i32_const(HDR_SA_LEN).local_get(l_len).i32_store(0);
			cb.i32_const(HDR_SA_BI).local_get(l_bi).i32_store(0);
			cb.i32_const(HDR_SA_UI).local_get(l_ui).i32_store(0);
			cb.local_get(l_b0)
				.call(self.fn_str_from_char_code)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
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
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(HDR_SA_PTR).local_get(0).i32_store(0);
			cb.i32_const(HDR_SA_LEN).local_get(l_len).i32_store(0);
			cb.i32_const(HDR_SA_BI).local_get(l_bi).i32_store(0);
			cb.i32_const(HDR_SA_UI).local_get(l_ui).i32_store(0);
			cb.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_const(2)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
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
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(HDR_SA_PTR).local_get(0).i32_store(0);
			cb.i32_const(HDR_SA_LEN).local_get(l_len).i32_store(0);
			cb.i32_const(HDR_SA_BI).local_get(l_bi).i32_store(0);
			cb.i32_const(HDR_SA_UI).local_get(l_ui).i32_store(0);
			cb.local_get(0)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_const(3)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(3).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			// Skip past 4-byte UTF-8 surrogate pairs (2 UTF-16 code units) without
			// falling back to stdlib O(n^2) unless the target is actually inside it.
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
			cb.local_get(l_ui)
				.local_get(l_target)
				.op(OP_I32_EQ)
				.local_get(l_ui)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_get(l_target)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(HDR_SA_PTR).local_get(0).i32_store(0);
			cb.i32_const(HDR_SA_LEN).local_get(l_len).i32_store(0);
			cb.i32_const(HDR_SA_BI).local_get(l_bi).i32_store(0);
			cb.i32_const(HDR_SA_UI).local_get(l_ui).i32_store(0);
			cb.local_get(0)
				.local_get(1)
				.call(self.stdlib.fn_str_at)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(4).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(2).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_ui).local_get(l_target).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(HDR_SA_PTR).local_get(0).i32_store(0);
			cb.i32_const(HDR_SA_LEN).local_get(l_len).i32_store(0);
			cb.i32_const(HDR_SA_BI).local_get(l_bi).i32_store(0);
			cb.i32_const(HDR_SA_UI).local_get(l_ui).i32_store(0);
			cb.local_get(l_b0)
				.call(self.fn_str_from_char_code)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.i64_const(VAL_UNDEF);
			check_fn!(fn_str_at_fast, t, cb);
		}

		// __str_u16_len(strPtr: i32) -> i32
		// Cached UTF-16 code-unit length at header bytes 936..948 (invalidated on __free).
		{
			const HDR_SLEN_PTR: i32 = 936;
			const HDR_SLEN_BLEN: i32 = 940;
			const HDR_SLEN_ULEN: i32 = 944;
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let l_blen = cb.add_local(T_I32);
			let l_bi = cb.add_local(T_I32);
			let l_ulen = cb.add_local(T_I32);
			let l_b0 = cb.add_local(T_I32);

			cb.local_get(0).i32_load(4).local_tee(l_blen);
			cb.op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(0)
				.i32_const(0)
				.op(OP_I32_NE)
				.i32_const(HDR_SLEN_PTR)
				.i32_load(0)
				.local_get(0)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SLEN_BLEN)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(HDR_SLEN_ULEN).i32_load(0).op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_bi);
			cb.i32_const(0).local_set(l_ulen);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_bi).local_get(l_blen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_b0);
			cb.local_get(l_b0).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ulen).i32_const(1).op(OP_I32_ADD).local_set(l_ulen);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xe0)
				.op(OP_I32_AND)
				.i32_const(0xc0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_bi).i32_const(2).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ulen).i32_const(1).op(OP_I32_ADD).local_set(l_ulen);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xf0)
				.op(OP_I32_AND)
				.i32_const(0xe0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_bi).i32_const(3).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ulen).i32_const(1).op(OP_I32_ADD).local_set(l_ulen);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xf8)
				.op(OP_I32_AND)
				.i32_const(0xf0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_bi).i32_const(4).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ulen).i32_const(2).op(OP_I32_ADD).local_set(l_ulen);
			cb.else_();
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ulen).i32_const(1).op(OP_I32_ADD).local_set(l_ulen);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.br(0);
			cb.end().end();

			cb.i32_const(HDR_SLEN_PTR).local_get(0).i32_store(0);
			cb.i32_const(HDR_SLEN_BLEN).local_get(l_blen).i32_store(0);
			cb.i32_const(HDR_SLEN_ULEN).local_get(l_ulen).i32_store(0);
			cb.local_get(l_ulen);
			check_fn!(fn_str_u16_len, t, cb);
		}

		// __str_u16_to_byte(strPtr: i32, targetU16: i32) -> i32
		// Uses HDR_SLEN ASCII fast path and HDR_CUR (948..964) cursor cache.
		{
			const HDR_SLEN_PTR: i32 = 936;
			const HDR_SLEN_BLEN: i32 = 940;
			const HDR_SLEN_ULEN: i32 = 944;
			const HDR_CUR_PTR: i32 = 948;
			const HDR_CUR_LEN: i32 = 952;
			const HDR_CUR_BI: i32 = 956;
			const HDR_CUR_UI: i32 = 960;
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_blen = cb.add_local(T_I32);
			let l_bi = cb.add_local(T_I32);
			let l_ui = cb.add_local(T_I32);
			let l_b0 = cb.add_local(T_I32);

			cb.local_get(1).i32_const(0).op(OP_I32_LE_S).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(0).i32_load(4).local_set(l_blen);
			cb.local_get(0)
				.i32_const(0)
				.op(OP_I32_NE)
				.i32_const(HDR_SLEN_PTR)
				.i32_load(0)
				.local_get(0)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SLEN_BLEN)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SLEN_ULEN)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(1).local_get(l_blen).op(OP_I32_LT_S).if_(T_VOID);
			cb.local_get(1).op(OP_RETURN);
			cb.end();
			cb.local_get(l_blen).op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_bi);
			cb.i32_const(0).local_set(l_ui);
			cb.local_get(0)
				.i32_const(0)
				.op(OP_I32_NE)
				.i32_const(HDR_CUR_PTR)
				.i32_load(0)
				.local_get(0)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_CUR_LEN)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_CUR_BI)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(HDR_CUR_UI)
				.i32_load(0)
				.local_get(1)
				.op(OP_I32_LE_S)
				.if_(T_VOID);
			cb.i32_const(HDR_CUR_BI).i32_load(0).local_set(l_bi);
			cb.i32_const(HDR_CUR_UI).i32_load(0).local_set(l_ui);
			cb.else_();
			// Walk backward from cursor when closer to cursor than to byte 0.
			cb.i32_const(HDR_CUR_UI)
				.i32_load(0)
				.local_get(1)
				.op(OP_I32_SUB)
				.local_get(1)
				.op(OP_I32_LT_S)
				.if_(T_VOID);
			cb.i32_const(HDR_CUR_BI).i32_load(0).local_set(l_bi);
			cb.i32_const(HDR_CUR_UI).i32_load(0).local_set(l_ui);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_ui).local_get(1).op(OP_I32_LE_S).br_if(1);
			cb.local_get(l_bi).op(OP_I32_EQZ).br_if(1);
			// Step back over any UTF-8 continuation bytes (10xxxxxx) to the leading byte.
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_bi).i32_const(1).op(OP_I32_SUB).local_set(l_bi);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_tee(l_b0);
			cb.i32_const(0xc0)
				.op(OP_I32_AND)
				.i32_const(0x80)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_bi).op(OP_I32_EQZ).br_if(1);
			cb.br(0);
			cb.end().end();
			// 4-byte UTF-8 sequences (11110xxx) occupy 2 UTF-16 code units.
			cb.local_get(l_b0)
				.i32_const(0xf8)
				.op(OP_I32_AND)
				.i32_const(0xf0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ui).i32_const(2).op(OP_I32_SUB).local_set(l_ui);
			cb.else_();
			cb.local_get(l_ui).i32_const(1).op(OP_I32_SUB).local_set(l_ui);
			cb.end();
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.end();

			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_bi).local_get(l_blen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ui).local_get(1).op(OP_I32_GE_S).br_if(1);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_b0);
			cb.local_get(l_b0).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xe0)
				.op(OP_I32_AND)
				.i32_const(0xc0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_bi).i32_const(2).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xf0)
				.op(OP_I32_AND)
				.i32_const(0xe0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_bi).i32_const(3).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xf8)
				.op(OP_I32_AND)
				.i32_const(0xf0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_ui)
				.i32_const(2)
				.op(OP_I32_ADD)
				.local_get(1)
				.op(OP_I32_GT_S)
				.br_if(5);
			cb.local_get(l_bi).i32_const(4).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(2).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.br(0);
			cb.end().end();

			cb.local_get(l_bi).local_get(l_blen).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(l_blen).local_set(l_bi);
			cb.end();
			cb.i32_const(HDR_CUR_PTR).local_get(0).i32_store(0);
			cb.i32_const(HDR_CUR_LEN).local_get(l_blen).i32_store(0);
			cb.i32_const(HDR_CUR_BI).local_get(l_bi).i32_store(0);
			cb.i32_const(HDR_CUR_UI).local_get(l_ui).i32_store(0);
			cb.local_get(l_bi);
			check_fn!(fn_str_u16_to_byte, t, cb);
		}

		// __str_byte_to_u16(strPtr: i32, targetByte: i32) -> i32
		// Uses HDR_SLEN ASCII fast path and HDR_CUR (948..964) cursor cache.
		{
			const HDR_SLEN_PTR: i32 = 936;
			const HDR_SLEN_BLEN: i32 = 940;
			const HDR_SLEN_ULEN: i32 = 944;
			const HDR_CUR_PTR: i32 = 948;
			const HDR_CUR_LEN: i32 = 952;
			const HDR_CUR_BI: i32 = 956;
			const HDR_CUR_UI: i32 = 960;
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_blen = cb.add_local(T_I32);
			let l_target = cb.add_local(T_I32);
			let l_bi = cb.add_local(T_I32);
			let l_ui = cb.add_local(T_I32);
			let l_b0 = cb.add_local(T_I32);

			cb.local_get(1).i32_const(0).op(OP_I32_LE_S).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(0).i32_load(4).local_set(l_blen);
			cb.local_get(1).local_set(l_target);
			cb.local_get(l_target).local_get(l_blen).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(l_blen).local_set(l_target);
			cb.end();
			cb.local_get(0)
				.i32_const(0)
				.op(OP_I32_NE)
				.i32_const(HDR_SLEN_PTR)
				.i32_load(0)
				.local_get(0)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SLEN_BLEN)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_SLEN_ULEN)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_target).op(OP_RETURN);
			cb.end();

			cb.i32_const(0).local_set(l_bi);
			cb.i32_const(0).local_set(l_ui);
			cb.local_get(0)
				.i32_const(0)
				.op(OP_I32_NE)
				.i32_const(HDR_CUR_PTR)
				.i32_load(0)
				.local_get(0)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_CUR_LEN)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_EQ)
				.op(OP_I32_AND)
				.i32_const(HDR_CUR_BI)
				.i32_load(0)
				.local_get(l_target)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.i32_const(HDR_CUR_BI)
				.i32_load(0)
				.local_get(l_blen)
				.op(OP_I32_LE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.i32_const(HDR_CUR_BI).i32_load(0).local_set(l_bi);
			cb.i32_const(HDR_CUR_UI).i32_load(0).local_set(l_ui);
			cb.end();

			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_bi).local_get(l_target).op(OP_I32_GE_U).br_if(1);
			cb.local_get(0)
				.local_get(l_bi)
				.op(OP_I32_ADD)
				.i32_load8_u(8)
				.local_set(l_b0);
			cb.local_get(l_b0).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xe0)
				.op(OP_I32_AND)
				.i32_const(0xc0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_bi).i32_const(2).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xf0)
				.op(OP_I32_AND)
				.i32_const(0xe0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_bi).i32_const(3).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_b0)
				.i32_const(0xf8)
				.op(OP_I32_AND)
				.i32_const(0xf0)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_bi).i32_const(4).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(2).op(OP_I32_ADD).local_set(l_ui);
			cb.else_();
			cb.local_get(l_bi).i32_const(1).op(OP_I32_ADD).local_set(l_bi);
			cb.local_get(l_ui).i32_const(1).op(OP_I32_ADD).local_set(l_ui);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.br(0);
			cb.end().end();

			cb.i32_const(HDR_CUR_PTR).local_get(0).i32_store(0);
			cb.i32_const(HDR_CUR_LEN).local_get(l_blen).i32_store(0);
			cb.i32_const(HDR_CUR_BI).local_get(l_bi).i32_store(0);
			cb.i32_const(HDR_CUR_UI).local_get(l_ui).i32_store(0);
			cb.local_get(l_ui);
			check_fn!(fn_str_byte_to_u16, t, cb);
		}

		// __str_slice_u16(strVal: i64, startVal: i64, endVal: i64) -> i64
		{
			let t = self.add_type(&[T_I64, T_I64, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_ptr = cb.add_local(T_I32);
			let l_blen = cb.add_local(T_I32);
			let l_ulen = cb.add_local(T_I32);
			let l_b = cb.add_local(T_I32);
			let l_e = cb.add_local(T_I32);
			let l_bs = cb.add_local(T_I32);
			let l_be = cb.add_local(T_I32);

			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(4).local_set(l_blen);
			cb.local_get(l_ptr)
				.call(self.fn_str_u16_len)
				.local_set(l_ulen);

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
			cb.local_get(l_ulen).local_get(l_b).op(OP_I32_ADD).local_set(l_b);
			cb.local_get(l_b).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_b);
			cb.end();
			cb.else_();
			cb.local_get(l_b).local_get(l_ulen).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_ulen).local_set(l_b);
			cb.end();
			cb.end();

			cb.local_get(l_ulen).local_set(l_e);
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
			cb.local_get(l_ulen).local_get(l_e).op(OP_I32_ADD).local_set(l_e);
			cb.local_get(l_e).i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(0).local_set(l_e);
			cb.end();
			cb.else_();
			cb.local_get(l_e).local_get(l_ulen).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(l_ulen).local_set(l_e);
			cb.end();
			cb.end();

			cb.local_get(l_e).local_get(l_b).op(OP_I32_LE_S).if_(T_VOID);
			cb.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_ulen).local_get(l_blen).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_b).local_set(l_bs);
			cb.local_get(l_e).local_set(l_be);
			cb.else_();
			cb.local_get(l_ptr)
				.local_get(l_b)
				.call(self.fn_str_u16_to_byte)
				.local_set(l_bs);
			cb.local_get(l_ptr)
				.local_get(l_e)
				.call(self.fn_str_u16_to_byte)
				.local_set(l_be);
			cb.end();

			cb.local_get(l_be).local_get(l_bs).op(OP_I32_LE_S).if_(T_VOID);
			cb.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			cb.local_get(l_ptr)
				.i32_const(8)
				.op(OP_I32_ADD)
				.local_get(l_bs)
				.op(OP_I32_ADD)
				.local_get(l_be)
				.local_get(l_bs)
				.op(OP_I32_SUB)
				.call(self.stdlib.fn_str_substr_raw)
				.box_tag_from_payload(TAG_HI_STR);
			check_fn!(fn_str_slice_u16, t, cb);
		}

		// __str_index_of_u16(strPtr: i32, searchPtr: i32, fromVal: i64) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_ufrom = cb.add_local(T_I32);
			let l_bfrom = cb.add_local(T_I32);
			let l_bpos = cb.add_local(T_I32);
			cb.i32_const(0).local_set(l_bfrom);
			cb.local_get(2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.local_tee(l_ufrom);
			cb.i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
			cb.local_get(0)
				.local_get(l_ufrom)
				.call(self.fn_str_u16_to_byte)
				.local_set(l_bfrom);
			cb.end();
			cb.end();
			cb.local_get(0)
				.local_get(1)
				.local_get(l_bfrom)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.stdlib.fn_str_index_of)
				.local_tee(l_bpos);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(-1).op(OP_RETURN);
			cb.end();
			// Save HDR_CUR before far-ahead byte_to_u16 so lookahead indexOf("import", i)
			// does not clobber the active scan cursor i and cause O(N^2) rescanning.
			const HDR_CUR_PTR: i32 = 948;
			const HDR_CUR_LEN: i32 = 952;
			const HDR_CUR_BI: i32 = 956;
			const HDR_CUR_UI: i32 = 960;
			let l_s_ptr = cb.add_local(T_I32);
			let l_s_len = cb.add_local(T_I32);
			let l_s_bi = cb.add_local(T_I32);
			let l_s_ui = cb.add_local(T_I32);
			let l_ures = cb.add_local(T_I32);
			cb.i32_const(HDR_CUR_PTR).i32_load(0).local_set(l_s_ptr);
			cb.i32_const(HDR_CUR_LEN).i32_load(0).local_set(l_s_len);
			cb.i32_const(HDR_CUR_BI).i32_load(0).local_set(l_s_bi);
			cb.i32_const(HDR_CUR_UI).i32_load(0).local_set(l_s_ui);
			cb.local_get(0)
				.local_get(l_bpos)
				.call(self.fn_str_byte_to_u16)
				.local_set(l_ures);
			cb.local_get(l_bpos)
				.local_get(l_bfrom)
				.op(OP_I32_SUB)
				.i32_const(4096)
				.op(OP_I32_GT_S)
				.if_(T_VOID);
			cb.i32_const(HDR_CUR_PTR).local_get(l_s_ptr).i32_store(0);
			cb.i32_const(HDR_CUR_LEN).local_get(l_s_len).i32_store(0);
			cb.i32_const(HDR_CUR_BI).local_get(l_s_bi).i32_store(0);
			cb.i32_const(HDR_CUR_UI).local_get(l_s_ui).i32_store(0);
			cb.end();
			cb.local_get(l_ures);
			check_fn!(fn_str_index_of_u16, t, cb);
		}

		// __str_last_index_of_u16(strPtr: i32, searchPtr: i32, fromVal: i64) -> i32
		{
			let t = self.add_type(&[T_I32, T_I32, T_I64], &[T_I32]);
			let mut cb = CodeBuilder::new(3);
			let l_f = cb.add_local(T_F64);
			let l_ufrom = cb.add_local(T_I32);
			let l_bfrom_val = cb.add_local(T_I64);
			let l_bpos = cb.add_local(T_I32);
			cb.i64_const(VAL_UNDEF).local_set(l_bfrom_val);
			cb.local_get(2)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(2).call(self.fn_to_f64).local_tee(l_f);
			cb.local_get(l_f).op(OP_F64_EQ).if_(T_VOID);
			cb.local_get(l_f).call(self.fn_f64_to_i32).local_tee(l_ufrom);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i64_const(0).local_set(l_bfrom_val);
			cb.else_();
			cb.local_get(0)
				.local_get(l_ufrom)
				.call(self.fn_str_u16_to_byte)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_bfrom_val);
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(0)
				.local_get(1)
				.local_get(l_bfrom_val)
				.call(self.stdlib.fn_str_last_index_of)
				.local_tee(l_bpos);
			cb.i32_const(0).op(OP_I32_LT_S).if_(T_VOID);
			cb.i32_const(-1).op(OP_RETURN);
			cb.end();
			cb.local_get(0)
				.local_get(l_bpos)
				.call(self.fn_str_byte_to_u16);
			check_fn!(fn_str_last_index_of_u16, t, cb);
		}

		// __str_hash(str_ptr: i32) -> i32 (FNV-1a 32-bit)
		{
			let t = self.add_type(&[T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(1);
			let l_len = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_h = cb.add_local(T_I32);
			cb.local_get(0).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(0).op(OP_RETURN);
			cb.end();
			cb.local_get(0).i32_load(4).local_set(l_len);
			cb.i32_const(0x811c9dc5u32 as i32).local_set(l_h);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_h)
				.local_get(0)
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
			cb.local_get(l_h);
			check_fn!(fn_str_hash, t, cb);
		}

		// __obj_rehash(obj_ptr: i32, min_cap: i32) -> void
		{
			let t = self.add_type(&[T_I32, T_I32], &[]);
			let mut cb = CodeBuilder::new(2);
			let l_cap = cb.add_local(T_I32);
			let l_ht = cb.add_local(T_I32);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_mask = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			cb.i32_const(32).local_set(l_cap);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_cap).local_get(1).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_cap).i32_const(1).op(OP_I32_SHL).local_set(l_cap);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_cap)
				.i32_const(2)
				.op(OP_I32_SHL)
				.call(self.fn_alloc)
				.local_set(l_ht);
			// Zero-fill because fn_alloc does not return zeroed memory.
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
			cb.local_get(0).i32_load(4).local_set(l_cnt);
			cb.local_get(0).i32_load(12).local_set(l_entries);
			cb.local_get(l_cap).i32_const(1).op(OP_I32_SUB).local_set(l_mask);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.call(self.fn_str_hash)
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
			cb.local_get(0).local_get(l_cap).i32_store(16);
			cb.local_get(0).local_get(l_ht).i32_store(20);
			check_fn!(fn_obj_rehash, t, cb);
		}

		// __obj_find_slot(obj_ptr: i32, key_str_ptr: i32) -> i32 (-1 if absent)
		{
			let t = self.add_type(&[T_I32, T_I32], &[T_I32]);
			let mut cb = CodeBuilder::new(2);
			let l_cnt = cb.add_local(T_I32);
			let l_entries = cb.add_local(T_I32);
			let l_ht_cap = cb.add_local(T_I32);
			let l_ht_ptr = cb.add_local(T_I32);
			let l_mask = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			let l_idx1 = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			cb.local_get(0).i32_load(4).local_set(l_cnt);
			cb.local_get(0).i32_load(12).local_set(l_entries);
			cb.local_get(0).i32_load(16).local_set(l_ht_cap);
			cb.local_get(0).i32_load(20).local_set(l_ht_ptr);
			cb.local_get(l_ht_cap)
				.op(OP_I32_EQZ)
				.local_get(l_cnt)
				.i32_const(16)
				.op(OP_I32_GE_U)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(0)
				.local_get(l_cnt)
				.i32_const(2)
				.op(OP_I32_SHL)
				.call(self.fn_obj_rehash);
			cb.local_get(0).i32_load(16).local_set(l_ht_cap);
			cb.local_get(0).i32_load(20).local_set(l_ht_ptr);
			cb.end();
			cb.local_get(l_ht_cap).if_(T_VOID);
			cb.local_get(l_ht_cap)
				.i32_const(1)
				.op(OP_I32_SUB)
				.local_set(l_mask);
			cb.local_get(1)
				.call(self.fn_str_hash)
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
				.i32_load(0)
				.local_get(1)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_idx1)
				.i32_const(1)
				.op(OP_I32_SUB)
				.op(OP_RETURN);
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
			cb.local_get(l_i).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_entries)
				.local_get(l_i)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i32_load(0)
				.local_get(1)
				.call(self.fn_str_eq)
				.if_(T_VOID);
			cb.local_get(l_i).op(OP_RETURN);
			cb.end();
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.i32_const(-1);
			check_fn!(fn_obj_find_slot, t, cb);
		}
	}

	/// Helper for `Object.getOwnPropertyNames(x)`: returns numeric indices + `"length"` for Arrays/TAs.
	/// Emits an i32 (1 if `l_kptr` is a hidden internal key starting with `\x01`
	/// or a stringified `Symbol(...)` key, 0 otherwise).
	pub(crate) fn emit_is_hidden_or_sym_key(cb: &mut CodeBuilder, l_kptr: u32) {
		let l_len = cb.add_local(T_I32);
		cb.local_get(l_kptr).i32_load(4).local_tee(l_len);
		cb.i32_const(1).op(OP_I32_GE_U).if_(T_I32);
		cb.local_get(l_kptr)
			.i32_load8_u(8)
			.i32_const(1)
			.op(OP_I32_EQ)
			.if_(T_I32);
		cb.i32_const(1);
		cb.else_();
		cb.local_get(l_len)
			.i32_const(8)
			.op(OP_I32_GE_U)
			.if_(T_I32);
		// "Symb" = 0x626d7953 LE, followed by 'o', 'l', '(', and ending with ')'
		cb.local_get(l_kptr)
			.i32_load(8)
			.i32_const(0x626d7953_u32 as i32)
			.op(OP_I32_EQ)
			.local_get(l_kptr)
			.i32_load8_u(12)
			.i32_const(b'o' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_kptr)
			.i32_load8_u(13)
			.i32_const(b'l' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_kptr)
			.i32_load8_u(14)
			.i32_const(b'(' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND)
			.local_get(l_kptr)
			.local_get(l_len)
			.op(OP_I32_ADD)
			.i32_load8_u(7)
			.i32_const(b')' as i32)
			.op(OP_I32_EQ)
			.op(OP_I32_AND);
		cb.else_();
		cb.i32_const(0);
		cb.end();
		cb.end();
		cb.else_();
		cb.i32_const(0);
		cb.end();
	}

	fn emit_get_own_prop_names_body(&mut self, cb: &mut CodeBuilder, l_obj: u32) {
		let l_tag = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_len = cb.add_local(T_I32);
		let l_i = cb.add_local(T_I32);
		let l_out = cb.add_local(T_I64);
		cb.local_get(l_obj).extract_tag_hi().local_set(l_tag);
		cb.local_get(l_obj).op(OP_I32_WRAP_I64).local_set(l_ptr);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_EQ)
			.op(OP_I32_OR)
			.if_(T_I64);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.if_(T_I32);
		cb.local_get(l_ptr).i32_load(4);
		cb.else_();
		cb.local_get(l_ptr).i32_load(20);
		cb.end();
		cb.local_tee(l_len)
			.i32_const(1)
			.op(OP_I32_ADD)
			.call(self.fn_new_arr)
			.local_set(l_out);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_out)
			.local_get(l_i)
			.op(OP_F64_CONVERT_I32_U)
			.call(self.fn_f64_to_str)
			.box_tag_from_payload(TAG_HI_STR)
			.call(self.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out)
			.i32_const(self.str_length as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.call(self.fn_arr_push)
			.op(OP_DROP);
		cb.local_get(l_out);
		cb.else_();
		// Proxy: honor handler.ownKeys(target) if defined; else unwrap proxy chain to target.
		let l_cur = cb.add_local(T_I64);
		let l_phops = cb.add_local(T_I32);
		let l_pptr = cb.add_local(T_I32);
		let l_ptarget = cb.add_local(T_I64);
		let l_phandler = cb.add_local(T_I64);
		let l_ptrap = cb.add_local(T_I64);
		let l_prev_this = cb.add_local(T_I64);
		let l_pres = cb.add_local(T_I64);
		let l_pdone = cb.add_local(T_I32);
		let k_own_keys = self.intern_string("ownKeys");
		cb.local_get(l_obj).local_set(l_cur);
		cb.i32_const(0).local_set(l_phops);
		cb.i32_const(0).local_set(l_pdone);
		cb.i64_const(VAL_UNDEF).local_set(l_pres);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_phops).i32_const(16).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_cur)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_NE)
			.br_if(1);
		cb.local_get(l_cur)
			.op(OP_I32_WRAP_I64)
			.local_tee(l_pptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_NE)
			.br_if(1);
		cb.local_get(l_pptr).i64_load(4).local_set(l_ptarget);
		cb.local_get(l_pptr).i64_load(12).local_set(l_phandler);
		cb.local_get(l_phandler)
			.i32_const(k_own_keys as i32)
			.call(self.fn_obj_get)
			.local_tee(l_ptrap)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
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
			.local_set(l_pres);
		cb.i32_const(HDR_THIS_VAL).local_get(l_prev_this).i64_store(0);
		cb.i32_const(1).local_set(l_pdone);
		cb.br(2);
		cb.end();
		cb.local_get(l_ptarget).local_set(l_cur);
		cb.local_get(l_phops).i32_const(1).op(OP_I32_ADD).local_set(l_phops);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_pdone).if_(T_I64);
		cb.local_get(l_pres)
			.extract_tag_hi()
			.i32_const(TAG_HI_ARR)
			.op(OP_I32_EQ)
			.if_(T_I64);
		cb.local_get(l_pres);
		cb.else_();
		cb.i32_const(0).call(self.fn_new_arr);
		cb.end();
		cb.else_();
		cb.local_get(l_cur).extract_tag_hi().local_set(l_tag);
		cb.local_get(l_cur).op(OP_I32_WRAP_I64).local_set(l_ptr);
		// For plain HEAP_TAG_OBJ, return ALL own keys (including non-enumerable bit-2 entries).
		cb.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_I32);
		cb.local_get(l_ptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_OBJ)
			.op(OP_I32_EQ);
		cb.else_().i32_const(0).end();
		cb.if_(T_I64);
		let str_proto_k = self.intern_string("__proto__") as i32;
		let str_super_k = self.intern_string("__super__") as i32;
		let l_entries = cb.add_local(T_I32);
		let l_kptr = cb.add_local(T_I32);
		cb.local_get(l_ptr).i32_load(4).local_set(l_len);
		cb.local_get(l_ptr).i32_load(12).local_set(l_entries);
		cb.local_get(l_len).call(self.fn_new_arr).local_set(l_out);
		cb.i32_const(0).local_set(l_i);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_i).local_get(l_len).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_entries)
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
		Self::emit_is_hidden_or_sym_key(cb, l_kptr);
		cb.op(OP_I32_EQZ).op(OP_I32_AND).if_(T_VOID);
		cb.local_get(l_out)
			.local_get(l_kptr)
			.box_tag_from_payload(TAG_HI_STR)
			.call(self.fn_arr_push)
			.op(OP_DROP);
		cb.end();
		cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_out);
		cb.else_();
		cb.local_get(l_cur).call(self.stdlib.fn_obj_keys);
		cb.end();
		cb.end();
		cb.end();
	}

	/// Set per-object integrity bitmask on `l_obj` (`1 = non-extensible`, `2 = sealed`, `4 = frozen`).
	/// Pushes `i32` (1 on success, 0 if a Proxy `preventExtensions` trap returned falsy).
	fn emit_obj_set_integrity(&mut self, cb: &mut CodeBuilder, l_obj: u32, mask: i32) {
		let str_ext = self.intern_string("\x01ext");
		let k_prev_ext = self.intern_string("preventExtensions");
		let l_cur = cb.add_local(T_I64);
		let l_hops = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_tag = cb.add_local(T_I32);
		let l_target = cb.add_local(T_I64);
		let l_handler = cb.add_local(T_I64);
		let l_trap = cb.add_local(T_I64);
		let l_prev_this = cb.add_local(T_I64);
		let l_handled = cb.add_local(T_I32);
		let l_ok = cb.add_local(T_I32);
		let l_old = cb.add_local(T_I32);
		cb.local_get(l_obj).local_set(l_cur);
		cb.i32_const(0).local_set(l_hops);
		cb.i32_const(0).local_set(l_handled);
		cb.i32_const(1).local_set(l_ok);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_hops).i32_const(16).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_cur)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_NE)
			.br_if(1);
		cb.local_get(l_cur)
			.op(OP_I32_WRAP_I64)
			.local_tee(l_ptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_NE)
			.br_if(1);
		cb.local_get(l_ptr).i64_load(4).local_set(l_target);
		cb.local_get(l_ptr).i64_load(12).local_set(l_handler);
		cb.local_get(l_handler)
			.i32_const(k_prev_ext as i32)
			.call(self.fn_obj_get)
			.local_tee(l_trap)
			.extract_tag_hi()
			.i32_const(TAG_HI_CLOSURE)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
		cb.i32_const(HDR_THIS_VAL).local_get(l_handler).i64_store(0);
		cb.local_get(l_trap)
			.i32_const(1)
			.local_get(l_target)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.i64_const(VAL_UNDEF)
			.call(self.fn_call_closure)
			.call(self.fn_is_truthy)
			.local_set(l_ok);
		cb.i32_const(HDR_THIS_VAL).local_get(l_prev_this).i64_store(0);
		cb.i32_const(1).local_set(l_handled);
		cb.br(2);
		cb.end();
		cb.local_get(l_target).local_set(l_cur);
		cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_handled).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_cur).extract_tag_hi().local_tee(l_tag);
		cb.i32_const(TAG_HI_OBJ)
			.op(OP_I32_GE_U)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.local_get(l_tag)
			.i32_const(TAG_HI_BIGINT)
			.op(OP_I32_NE)
			.op(OP_I32_AND)
			.if_(T_I32);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_I32);
		cb.local_get(l_cur)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_SYMBOL)
			.op(OP_I32_NE);
		cb.else_().i32_const(1).end();
		cb.else_().i32_const(0).end();
		cb.if_(T_VOID);
		cb.i32_const(0).local_set(l_old);
		cb.local_get(l_cur)
			.i32_const(str_ext as i32)
			.call(self.fn_obj_has_own)
			.if_(T_VOID);
		cb.local_get(l_cur)
			.i32_const(str_ext as i32)
			.call(self.fn_obj_get)
			.call(self.fn_to_f64)
			.call(self.fn_f64_to_i32)
			.local_set(l_old);
		cb.end();
		cb.local_get(l_cur)
			.i32_const(str_ext as i32)
			.local_get(l_old)
			.i32_const(mask)
			.op(OP_I32_OR)
			.op(OP_F64_CONVERT_I32_U)
			.op(OP_I64_REINTERPRET_F64)
			.call(self.fn_obj_set)
			.op(OP_DROP);
		cb.end();
		cb.end();
		cb.local_get(l_ok);
	}

	/// Check `Object.isExtensible` / `Object.isSealed` / `Object.isFrozen` on `l_obj`.
	/// Pushes `i32` (0 or 1).
	fn emit_obj_check_integrity(&mut self, cb: &mut CodeBuilder, l_obj: u32, mode: IntegrityMode) {
		let str_ext = self.intern_string("\x01ext");
		let k_is_ext = self.intern_string("isExtensible");
		let l_cur = cb.add_local(T_I64);
		let l_hops = cb.add_local(T_I32);
		let l_ptr = cb.add_local(T_I32);
		let l_tag = cb.add_local(T_I32);
		let l_target = cb.add_local(T_I64);
		let l_handler = cb.add_local(T_I64);
		let l_trap = cb.add_local(T_I64);
		let l_prev_this = cb.add_local(T_I64);
		let l_handled = cb.add_local(T_I32);
		let l_ans = cb.add_local(T_I32);
		let l_flags = cb.add_local(T_I32);
		cb.local_get(l_obj).local_set(l_cur);
		cb.i32_const(0).local_set(l_hops);
		cb.i32_const(0).local_set(l_handled);
		cb.i32_const(0).local_set(l_ans);
		cb.block(T_VOID).loop_(T_VOID);
		cb.local_get(l_hops).i32_const(16).op(OP_I32_GE_U).br_if(1);
		cb.local_get(l_cur)
			.extract_tag_hi()
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_NE)
			.br_if(1);
		cb.local_get(l_cur)
			.op(OP_I32_WRAP_I64)
			.local_tee(l_ptr)
			.i32_load(0)
			.i32_const(HEAP_TAG_PROXY)
			.op(OP_I32_NE)
			.br_if(1);
		cb.local_get(l_ptr).i64_load(4).local_set(l_target);
		cb.local_get(l_ptr).i64_load(12).local_set(l_handler);
		if mode == IntegrityMode::IsExtensible {
			cb.local_get(l_handler)
				.i32_const(k_is_ext as i32)
				.call(self.fn_obj_get)
				.local_tee(l_trap)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_prev_this);
			cb.i32_const(HDR_THIS_VAL).local_get(l_handler).i64_store(0);
			cb.local_get(l_trap)
				.i32_const(1)
				.local_get(l_target)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.call(self.fn_is_truthy)
				.local_set(l_ans);
			cb.i32_const(HDR_THIS_VAL).local_get(l_prev_this).i64_store(0);
			cb.i32_const(1).local_set(l_handled);
			cb.br(2);
			cb.end();
		}
		cb.local_get(l_target).local_set(l_cur);
		cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
		cb.br(0);
		cb.end().end();
		cb.local_get(l_handled).op(OP_I32_EQZ).if_(T_VOID);
		cb.local_get(l_cur).extract_tag_hi().local_tee(l_tag);
		cb.i32_const(TAG_HI_OBJ)
			.op(OP_I32_GE_U)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_LE_U)
			.op(OP_I32_AND)
			.local_get(l_tag)
			.i32_const(TAG_HI_BIGINT)
			.op(OP_I32_NE)
			.op(OP_I32_AND)
			.if_(T_I32);
		cb.local_get(l_tag)
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_I32);
		cb.local_get(l_cur)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_SYMBOL)
			.op(OP_I32_NE);
		cb.else_().i32_const(1).end();
		cb.else_().i32_const(0).end();
		cb.if_(T_I32);
		cb.i32_const(0).local_set(l_flags);
		cb.local_get(l_cur)
			.i32_const(str_ext as i32)
			.call(self.fn_obj_has_own)
			.if_(T_VOID);
		cb.local_get(l_cur)
			.i32_const(str_ext as i32)
			.call(self.fn_obj_get)
			.call(self.fn_to_f64)
			.call(self.fn_f64_to_i32)
			.local_set(l_flags);
		cb.end();
		match mode {
			IntegrityMode::IsExtensible => {
				cb.local_get(l_flags).i32_const(1).op(OP_I32_AND).op(OP_I32_EQZ);
			}
			IntegrityMode::IsSealed | IntegrityMode::IsFrozen => {
				let bit = if mode == IntegrityMode::IsFrozen { 4 } else { 2 };
				cb.local_get(l_flags).i32_const(bit).op(OP_I32_AND).if_(T_I32);
				cb.i32_const(1);
				cb.else_();
				cb.local_get(l_flags)
					.i32_const(1)
					.op(OP_I32_AND)
					.local_get(l_tag)
					.i32_const(TAG_HI_CLOSURE)
					.op(OP_I32_NE)
					.op(OP_I32_AND)
					.if_(T_I32);
				cb.local_get(l_cur)
					.call(self.stdlib.fn_obj_keys)
					.op(OP_I32_WRAP_I64)
					.i32_load(4)
					.op(OP_I32_EQZ);
				cb.else_();
				cb.i32_const(0);
				cb.end();
				cb.end();
			}
		}
		cb.else_();
		cb.i32_const(if mode == IntegrityMode::IsExtensible { 0 } else { 1 });
		cb.end();
		cb.local_set(l_ans);
		cb.end();
		cb.local_get(l_ans);
	}

	/// Helper for `Object.is(a, b)` (SameValue: NaN == NaN, +0 != -0).
	fn emit_object_is_body(cb: &mut CodeBuilder, l_a: u32, l_b: u32, fn_strict_eq: u32) {
		let l_ta = cb.add_local(T_I32);
		let l_tb = cb.add_local(T_I32);
		let l_fa = cb.add_local(T_F64);
		let l_fb = cb.add_local(T_F64);
		cb.local_get(l_a).extract_tag_hi().local_set(l_ta);
		cb.local_get(l_b).extract_tag_hi().local_set(l_tb);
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
			.if_(T_I32);
		cb.local_get(l_a).op(OP_F64_REINTERPRET_I64).local_set(l_fa);
		cb.local_get(l_b).op(OP_F64_REINTERPRET_I64).local_set(l_fb);
		cb.local_get(l_fa)
			.local_get(l_fa)
			.op(OP_F64_NE)
			.local_get(l_fb)
			.local_get(l_fb)
			.op(OP_F64_NE)
			.op(OP_I32_AND)
			.if_(T_I32);
		cb.i32_const(1);
		cb.else_();
		cb.local_get(l_a).local_get(l_b).op(OP_I64_EQ);
		cb.end();
		cb.else_();
		cb.local_get(l_a).local_get(l_b).call(fn_strict_eq);
		cb.end();
	}

	fn emit_obj_proto_to_str_body(&mut self, cb: &mut CodeBuilder, l_v: u32) {
		let s_null = self.intern_string("[object Null]");
		let s_undef = self.intern_string("[object Undefined]");
		let s_str = self.intern_string("[object String]");
		let s_num = self.intern_string("[object Number]");
		let s_bool = self.intern_string("[object Boolean]");
		let s_fn = self.intern_string("[object Function]");
		let s_map = self.intern_string("[object Map]");
		let s_set = self.intern_string("[object Set]");
		let s_re = self.intern_string("[object RegExp]");
		let s_date = self.intern_string("[object Date]");
		let s_prom = self.intern_string("[object Promise]");
		let s_ab = self.intern_string("[object ArrayBuffer]");
		let s_sym = self.intern_string("[object Symbol]");
		let s_u8 = self.intern_string("[object Uint8Array]");
		let s_i8 = self.intern_string("[object Int8Array]");
		let s_u16 = self.intern_string("[object Uint16Array]");
		let s_i16 = self.intern_string("[object Int16Array]");
		let s_u32 = self.intern_string("[object Uint32Array]");
		let s_i32 = self.intern_string("[object Int32Array]");
		let s_f32 = self.intern_string("[object Float32Array]");
		let s_f64 = self.intern_string("[object Float64Array]");
		let s_u8c = self.intern_string("[object Uint8ClampedArray]");
		let s_dv = self.intern_string("[object DataView]");
		let s_prim_k = self.intern_string("\x01prim");
		let s_to_str_tag = self.intern_string("toStringTag");
		let s_obj_pfx = self.intern_string("[object ");
		let s_rbrack = self.intern_string("]");
		let l_tag = cb.add_local(T_I32);
		let l_htag = cb.add_local(T_I32);
		let l_prim = cb.add_local(T_I64);
		let l_ptag = cb.add_local(T_I32);
		let l_sym_tag = cb.add_local(T_I64);
		let l_tag_val = cb.add_local(T_I64);
		cb.local_get(l_v).extract_tag_hi().local_set(l_tag);
		for (tag, sptr) in [(TAG_HI_UNDEF, s_undef), (TAG_HI_NULL, s_null)] {
			cb.local_get(l_tag)
				.i32_const(tag)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(sptr as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
		}
		// ES2023 20.1.3.6: honor [Symbol.toStringTag] when it evaluates to a String.
		cb.call(self.stdlib.fn_get_ctor_symbol)
			.i32_const(s_to_str_tag as i32)
			.call(self.fn_obj_get)
			.local_tee(l_sym_tag)
			.i64_const(VAL_UNDEF)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.local_get(l_v)
			.local_get(l_sym_tag)
			.call(self.stdlib.fn_to_prop_key)
			.call(self.fn_obj_get)
			.local_tee(l_tag_val)
			.extract_tag_hi()
			.i32_const(TAG_HI_STR)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(s_obj_pfx as i32)
			.local_get(l_tag_val)
			.op(OP_I32_WRAP_I64)
			.call(self.fn_str_concat)
			.i32_const(s_rbrack as i32)
			.call(self.fn_str_concat)
			.box_tag_from_payload(TAG_HI_STR)
			.op(OP_RETURN);
		cb.end();
		cb.end();
		for (tag, sptr) in [
			(TAG_HI_BOOL, s_bool),
			(TAG_HI_STR, s_str),
			(TAG_HI_ARR, self.str_array),
			(TAG_HI_CLOSURE, s_fn),
			(TAG_HI_ARRAYBUF, s_ab),
		] {
			cb.local_get(l_tag)
				.i32_const(tag)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(sptr as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
		}
		cb.local_get(l_tag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(s_num as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_tag)
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_v)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.local_set(l_htag);
		for (ht, sptr) in [
			(HEAP_TAG_MAP, s_map),
			(HEAP_TAG_SET, s_set),
			(HEAP_TAG_REGEXP, s_re),
			(HEAP_TAG_DATE, s_date),
			(HEAP_TAG_PROMISE, s_prom),
			(HEAP_TAG_SYMBOL, s_sym),
		] {
			cb.local_get(l_htag).i32_const(ht).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(sptr as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
		}
		// Unwrap boxed primitives ("\x01prim") on HEAP_TAG_OBJ (e.g. Object("http:"), new String, Object(42)).
		cb.local_get(l_htag)
			.i32_const(HEAP_TAG_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_v)
			.i32_const(s_prim_k as i32)
			.call(self.fn_obj_get)
			.local_tee(l_prim)
			.i64_const(VAL_UNDEF)
			.op(OP_I64_EQ)
			.op(OP_I32_EQZ)
			.if_(T_VOID);
		cb.local_get(l_prim).extract_tag_hi().local_set(l_ptag);
		for (tag, sptr) in [(TAG_HI_STR, s_str), (TAG_HI_BOOL, s_bool)] {
			cb.local_get(l_ptag)
				.i32_const(tag)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(sptr as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
		}
		cb.local_get(l_ptag)
			.i32_const(TAG_HI_UNDEF)
			.op(OP_I32_LT_U)
			.local_get(l_ptag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_GT_U)
			.op(OP_I32_OR)
			.if_(T_VOID);
		cb.i32_const(s_num as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.op(OP_RETURN);
		cb.end();
		cb.local_get(l_ptag)
			.i32_const(TAG_HI_OBJ)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_prim)
			.op(OP_I32_WRAP_I64)
			.i32_load(0)
			.i32_const(HEAP_TAG_SYMBOL)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.i32_const(s_sym as i32)
			.box_tag_from_payload(TAG_HI_STR)
			.op(OP_RETURN);
		cb.end();
		cb.end();
		cb.end();
		cb.end();
		cb.end();
		cb.local_get(l_tag)
			.i32_const(TAG_HI_TA)
			.op(OP_I32_EQ)
			.if_(T_VOID);
		cb.local_get(l_v)
			.op(OP_I32_WRAP_I64)
			.i32_load(4)
			.local_set(l_htag);
		for (kind, sptr) in [
			(TA_KIND_U8, s_u8),
			(TA_KIND_I8, s_i8),
			(TA_KIND_U16, s_u16),
			(TA_KIND_I16, s_i16),
			(TA_KIND_U32, s_u32),
			(TA_KIND_I32, s_i32),
			(TA_KIND_F32, s_f32),
			(TA_KIND_F64, s_f64),
			(TA_KIND_U8C, s_u8c),
			(TA_KIND_DATAVIEW, s_dv),
		] {
			cb.local_get(l_htag).i32_const(kind).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(sptr as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();
		}
		cb.end();
		cb.i32_const(self.str_object as i32).box_tag_from_payload(TAG_HI_STR);
	}

	pub(crate) fn emit_compiler_table_wrappers(&mut self) -> Vec<u32> {
		let sig = self.fn_closure_sig_type_idx;
		let mut out = Vec::with_capacity((CW_MATH_BASE as usize) + MATH_METHODS.len());
		let mut push_w = |this: &mut Self, cb: CodeBuilder| {
			out.push(this.add_func(sig, cb.encode_body()));
		};

		// CW_OBJ_PROTO_HAS_OWN (0)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_has_own)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_OBJ_PROTO_TO_STR (1)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_this);
			self.emit_obj_proto_to_str_body(&mut cb, l_this);
			push_w(self, cb);
		}
		// CW_OBJ_PROTO_VALUE_OF (2)
		{
			let str_prim_k = self.intern_string("\x01prim");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			let l_prim = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_tee(l_this);
			cb.extract_tag_hi().i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_this).op(OP_I32_WRAP_I64).i32_load(0).i32_const(HEAP_TAG_OBJ).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(l_this).i32_const(str_prim_k as i32).call(self.fn_obj_get).local_tee(l_prim);
			cb.i64_const(VAL_UNDEF).op(OP_I64_EQ).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(l_prim).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_this);
			push_w(self, cb);
		}
		// CW_OBJ_IS (3)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			Self::emit_object_is_body(&mut cb, 2, 3, self.fn_strict_eq);
			cb.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_OBJ_VALUES (4)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2).call(self.fn_obj_values);
			push_w(self, cb);
		}
		// CW_OBJ_GET_OWN_NAMES (5)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			self.emit_get_own_prop_names_body(&mut cb, 2);
			push_w(self, cb);
		}
		// CW_OBJ_DEFINE_PROP (6)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2)
				.local_get(3)
				.local_get(4)
				.call(self.fn_obj_define_prop);
			push_w(self, cb);
		}
		// CW_OBJ_GET_OWN_DESC (7)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2)
				.local_get(3)
				.call(self.fn_obj_get_own_prop_desc);
			push_w(self, cb);
		}
		// CW_OBJ_CREATE (8)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2).local_get(3).call(self.fn_obj_create);
			push_w(self, cb);
		}
		// CW_OBJ_GET_PROTO (9)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2).call(self.fn_obj_get_proto);
			push_w(self, cb);
		}
		// CW_OBJ_SET_PROTO (10)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2).local_get(3).call(self.fn_obj_set_proto);
			push_w(self, cb);
		}
		// CW_OBJ_FREEZE (11)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			self.emit_obj_set_integrity(&mut cb, 2, 7);
			cb.op(OP_DROP);
			cb.local_get(2);
			push_w(self, cb);
		}
		// CW_OBJ_IS_FROZEN (12)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			self.emit_obj_check_integrity(&mut cb, 2, IntegrityMode::IsFrozen);
			cb.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_OBJ_FROM_ENTRIES (13)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2).call(self.fn_obj_from_entries);
			push_w(self, cb);
		}
		// CW_OBJ_HAS_OWN (14)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_has_own)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_ARR_SLICE (15)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.fn_ta_slice);
			push_w(self, cb);
		}
		// CW_ARR_MAP (16)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_map);
			push_w(self, cb);
		}
		// CW_ARR_FILTER (17)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_filter);
			push_w(self, cb);
		}
		// CW_ARR_FOREACH (18)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_foreach);
			cb.i64_const(VAL_UNDEF);
			push_w(self, cb);
		}
		// CW_ARR_REDUCE (19)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(1)
				.i32_const(2)
				.op(OP_I32_GE_U)
				.local_get(3)
				.call(self.stdlib.fn_arr_reduce);
			push_w(self, cb);
		}
		// CW_ARR_INDEX_OF (20)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_index_of)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64);
			push_w(self, cb);
		}
		// CW_ARR_INCLUDES (21)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_includes)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_ARR_AT (22)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_arr_at);
			push_w(self, cb);
		}
		// CW_ARR_JOIN (23)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_arr_join)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_ARR_POP (24)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_arr_pop);
			push_w(self, cb);
		}
		// CW_ARR_SHIFT (25)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_arr_shift);
			push_w(self, cb);
		}
		// CW_ARR_REVERSE (26)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_arr_reverse);
			push_w(self, cb);
		}
		// CW_ARR_FROM (27)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2)
				.local_get(3)
				.local_get(4)
				.call(self.fn_arr_from_compat);
			push_w(self, cb);
		}
		// CW_ARR_OF (28)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_out = cb.add_local(T_I64);
			cb.local_get(1).call(self.fn_new_arr).local_set(l_out);
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				cb.local_get(l_out)
					.local_get((2 + i) as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			cb.local_get(l_out);
			push_w(self, cb);
		}
		// CW_CTOR_STRING (29)
		{
			let str_prim = self.intern_string("\x01prim");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_sptr = cb.add_local(T_I32);
			let l_sval = cb.add_local(T_I64);
			cb.local_get(1).if_(T_I32);
			cb.local_get(2).call(self.fn_to_str);
			cb.else_();
			cb.i32_const(self.str_empty as i32);
			cb.end();
			cb.local_tee(l_sptr)
				.box_tag_from_payload(TAG_HI_STR)
				.local_set(l_sval);
			cb.i32_const(HDR_NEW_TARGET)
				.i64_load(0)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			let l_inst = cb.add_local(T_I64);
			let l_len = cb.add_local(T_I32);
			let l_cap = cb.add_local(T_I32);
			let l_i = cb.add_local(T_I32);
			let l_ch = cb.add_local(T_I32);
			let l_kptr = cb.add_local(T_I32);
			let l_slot = cb.add_local(T_I32);
			let l_ep = cb.add_local(T_I32);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_tee(l_inst);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_inst)
				.i32_const(str_prim as i32)
				.local_get(l_sval)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_sptr)
				.call(self.fn_str_u16_len)
				.local_set(l_len);
			cb.local_get(l_inst)
				.i32_const(self.str_length as i32)
				.local_get(l_len)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_inst)
				.op(OP_I32_WRAP_I64)
				.i32_const(self.str_length as i32)
				.call(self.fn_obj_find_slot)
				.local_tee(l_slot)
				.i32_const(0)
				.op(OP_I32_GE_S)
				.if_(T_VOID);
			cb.local_get(l_inst)
				.op(OP_I32_WRAP_I64)
				.i32_load(12)
				.local_get(l_slot)
				.i32_const(4)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.local_tee(l_ep);
			cb.local_get(l_ep)
				.i32_load(4)
				.i32_const(4)
				.op(OP_I32_OR)
				.i32_store(4);
			cb.end();
			cb.local_get(l_len)
				.i32_const(4096)
				.op(OP_I32_GT_U)
				.if_(T_I32);
			cb.i32_const(4096);
			cb.else_();
			cb.local_get(l_len);
			cb.end();
			cb.local_set(l_cap);
			cb.i32_const(0).local_set(l_i);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_i).local_get(l_cap).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_sptr)
				.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.stdlib.fn_str_char_at)
				.local_set(l_ch);
			cb.local_get(l_i)
				.op(OP_F64_CONVERT_I32_U)
				.call(self.fn_f64_to_str)
				.local_set(l_kptr);
			cb.local_get(l_inst)
				.local_get(l_kptr)
				.local_get(l_ch)
				.box_tag_from_payload(TAG_HI_STR)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_i).i32_const(1).op(OP_I32_ADD).local_set(l_i);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_inst).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(l_sval);
			push_w(self, cb);
		}
		// CW_CTOR_BOOLEAN (30)
		{
			let str_prim = self.intern_string("\x01prim");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_bval = cb.add_local(T_I64);
			cb.local_get(2)
				.call(self.fn_is_truthy)
				.box_tag_from_payload(TAG_HI_BOOL)
				.local_set(l_bval);
			cb.i32_const(HDR_NEW_TARGET)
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
				.local_get(l_bval)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_inst).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(l_bval);
			push_w(self, cb);
		}
		// CW_CTOR_FUNCTION (31)
		{
			let fn_name_ptr = self.intern_string("__rw_new_function");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_arr = cb.add_local(T_I64);
			cb.i32_const(MAX_CLOSURE_ARGS as i32)
				.call(self.fn_new_arr)
				.local_set(l_arr);
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				cb.local_get(l_arr)
					.local_get(2 + i as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			let l_ret = cb.add_local(T_I64);
			cb.i32_const((fn_name_ptr + 8) as i32)
				.i32_const("__rw_new_function".len() as i32)
				.local_get(l_arr)
				.i64_const(VAL_UNDEF)
				.call(IMP_GLOBAL_CALL)
				.local_set(l_ret);
			cb.local_get(l_ret)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR as i32)
				.op(OP_I32_EQ)
				.local_get(l_ret)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL)
				.i32_const(BUILTIN_SLOT_SYNTAX_ERROR)
				.local_get(l_ret)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.i64_store(0);
			cb.i32_const(HDR_EXC_LOC).i32_const(0).i32_store(0);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ret);
			push_w(self, cb);
		}
		// CW_CTOR_ARRAYBUF (32)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.call(self.fn_new_ab);
			push_w(self, cb);
		}
		// CW_CTOR_TA_BASE (33..=42)
		for kind in 0..=TA_KIND_DATAVIEW {
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(kind)
				.local_get(2)
				.local_get(3)
				.local_get(4)
				.call(self.fn_new_ta);
			push_w(self, cb);
		}
		// CW_MATH_BASE (43..)
		for &method in MATH_METHODS {
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			if method == "min" || method == "max" {
				let is_min = method == "min";
				let l_acc = cb.add_local(T_F64);
				let l_v = cb.add_local(T_F64);
				cb.f64_const(if is_min {
					f64::INFINITY
				} else {
					f64::NEG_INFINITY
				})
				.local_set(l_acc);
				for i in 0..MAX_CLOSURE_ARGS {
					cb.local_get(1)
						.i32_const(i as i32)
						.op(OP_I32_GT_U)
						.if_(T_VOID);
					cb.local_get((2 + i) as u32)
						.call(self.fn_to_f64)
						.local_set(l_v);
					cb.local_get(l_acc)
						.local_get(l_v)
						.op(if is_min { OP_F64_MIN } else { OP_F64_MAX })
						.local_set(l_acc);
					cb.end();
				}
				cb.local_get(l_acc).op(OP_I64_REINTERPRET_F64);
			} else {
				let l_a = cb.add_local(T_F64);
				let l_b = cb.add_local(T_F64);
				cb.local_get(2).call(self.fn_to_f64).local_set(l_a);
				cb.local_get(3).call(self.fn_to_f64).local_set(l_b);
				self.emit_math_f64_inline(&mut cb, method, l_a, l_b);
				cb.op(OP_I64_REINTERPRET_F64);
			}
			push_w(self, cb);
		}
		// CW_FN_BOUND_CALL (CW_MATH_BASE + MATH_METHODS.len())
		// Env layout (72 bytes): [0]=orig_fn(i64), [8]=this_arg(i64), [16]=bound_argc(i32),
		// [24 + i*8]=bound_arg[i](i64) for i in 0..MAX_CLOSURE_ARGS.
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_bargc = cb.add_local(T_I32);
			let l_total = cb.add_local(T_I32);
			let l_in = cb.add_local(T_I32);
			let mut out_slots = [0u32; MAX_CLOSURE_ARGS];
			for slot in &mut out_slots {
				*slot = cb.add_local(T_I64);
				cb.i64_const(VAL_UNDEF).local_set(*slot);
			}
			cb.local_get(0).i32_load(16).local_set(l_bargc);
			cb.local_get(l_bargc)
				.local_get(1)
				.op(OP_I32_ADD)
				.local_set(l_total);
			cb.local_get(l_total)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(MAX_CLOSURE_ARGS as i32).local_set(l_total);
			cb.end();
			for (i, &oslot) in out_slots.iter().enumerate() {
				cb.i32_const(i as i32)
					.local_get(l_bargc)
					.op(OP_I32_LT_U)
					.if_(T_VOID);
				cb.local_get(0)
					.i64_load((24 + i * 8) as u32)
					.local_set(oslot);
				cb.else_();
				cb.i32_const(i as i32)
					.local_get(l_bargc)
					.op(OP_I32_SUB)
					.local_tee(l_in);
				cb.local_get(1).op(OP_I32_LT_U).if_(T_VOID);
				for j in 0..MAX_CLOSURE_ARGS {
					cb.local_get(l_in)
						.i32_const(j as i32)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					cb.local_get((2 + j) as u32).local_set(oslot);
					cb.end();
				}
				cb.end();
				cb.end();
			}
			let l_orig = cb.add_local(T_I64);
			cb.local_get(0).i64_load(0).local_set(l_orig);
			cb.i32_const(HDR_NEW_FLAG).i32_load(0).if_(T_VOID);
			// Constructed via `new BoundFn(...)`: preserve HDR_THIS_VAL (= l_inst)
			// and clear HDR_NEW_FLAG unless `orig_fn` is itself another bound closure.
			cb.local_get(l_orig)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_orig)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_BOUND_CLOSURE)
				.op(OP_I32_NE)
				.if_(T_VOID);
			cb.i32_const(HDR_NEW_FLAG).i32_const(0).i32_store(0);
			cb.end();
			cb.else_();
			cb.i32_const(HDR_NEW_FLAG).i32_const(0).i32_store(0);
			cb.end();
			cb.else_();
			cb.i32_const(HDR_THIS_VAL)
				.local_get(0)
				.i64_load(8)
				.i64_store(0);
			cb.end();
			cb.local_get(l_orig).local_get(l_total);
			for oslot in out_slots {
				cb.local_get(oslot);
			}
			cb.call(self.fn_call_closure);
			push_w(self, cb);
		}
		// CW_OBJ_IS_EXTENSIBLE (CW_MATH_BASE + MATH_METHODS.len() + 1)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			self.emit_obj_check_integrity(&mut cb, 2, IntegrityMode::IsExtensible);
			cb.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_FN_PROTO_CALL (Function.prototype.call)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_fn = cb.add_local(T_I64);
			let l_this_arg = cb.add_local(T_I64);
			let l_out_argc = cb.add_local(T_I32);
			let l_ovf_in = cb.add_local(T_I32);
			let l_prev_ovf = cb.add_local(T_I32);
			let l_ovf_out = cb.add_local(T_I64);
			let l_a5 = cb.add_local(T_I64);
			let l_olen = cb.add_local(T_I32);
			let l_oi = cb.add_local(T_I32);
			let l_res = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_fn);
			cb.i32_const(0).local_set(l_ovf_in);
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_ovf_in);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.end();
			cb.local_get(1).if_(T_I64);
			cb.local_get(2);
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			cb.local_set(l_this_arg);
			cb.local_get(1).if_(T_I32);
			cb.local_get(1).i32_const(1).op(OP_I32_SUB);
			cb.else_();
			cb.i32_const(0);
			cb.end();
			cb.local_set(l_out_argc);
			cb.i64_const(VAL_UNDEF).local_set(l_a5);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_prev_ovf);
			cb.local_get(l_ovf_in).i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.local_get(l_ovf_in).i32_load(4).local_tee(l_olen);
			cb.i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(l_ovf_in)
				.box_tag_from_payload(TAG_HI_ARR)
				.i32_const(0)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.local_set(l_a5);
			cb.local_get(l_olen).i32_const(1).op(OP_I32_GT_U).if_(T_VOID);
			cb.local_get(l_olen)
				.i32_const(1)
				.op(OP_I32_SUB)
				.call(self.fn_new_arr)
				.local_set(l_ovf_out);
			cb.i32_const(1).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ovf_out)
				.local_get(l_ovf_in)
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
			cb.i32_const(HDR_OVERFLOW_ARGS)
				.local_get(l_ovf_out)
				.op(OP_I32_WRAP_I64)
				.i32_store(0);
			cb.end();
			cb.end();
			cb.end();
			cb.i32_const(HDR_THIS_VAL).local_get(l_this_arg).i64_store(0);
			cb.local_get(l_fn)
				.local_get(l_out_argc)
				.local_get(3)
				.local_get(4)
				.local_get(5)
				.local_get(6)
				.local_get(7)
				.local_get(l_a5)
				.call(self.fn_call_closure)
				.local_set(l_res);
			cb.i32_const(HDR_OVERFLOW_ARGS).local_get(l_prev_ovf).i32_store(0);
			cb.local_get(l_res);
			push_w(self, cb);
		}
		// CW_FN_PROTO_APPLY (Function.prototype.apply)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_fn = cb.add_local(T_I64);
			let l_this_arg = cb.add_local(T_I64);
			let l_len = cb.add_local(T_I32);
			let l_prev_ovf = cb.add_local(T_I32);
			let l_ovf_out = cb.add_local(T_I64);
			let l_oi = cb.add_local(T_I32);
			let l_res = cb.add_local(T_I64);
			let mut slots = [0u32; MAX_CLOSURE_ARGS];
			for slot in &mut slots {
				*slot = cb.add_local(T_I64);
				cb.i64_const(VAL_UNDEF).local_set(*slot);
			}
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_fn);
			cb.local_get(1).if_(T_I64);
			cb.local_get(2);
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			cb.local_set(l_this_arg);
			cb.i32_const(0).local_set(l_len);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_prev_ovf);
			let l_atag = cb.add_local(T_I32);
			let l_f = cb.add_local(T_F64);
			cb.local_get(1).i32_const(2).op(OP_I32_GE_U).if_(T_VOID);
			cb.local_get(3).extract_tag_hi().local_tee(l_atag);
			cb.i32_const(TAG_HI_ARR).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(3)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.local_set(l_len);
			cb.else_();
			cb.local_get(l_atag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.local_get(l_atag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.local_get(3)
				.i32_const(self.str_length as i32)
				.call(self.fn_obj_get)
				.call(self.fn_to_f64)
				.local_tee(l_f);
			cb.local_get(l_f)
				.op(OP_F64_EQ)
				.local_get(l_f)
				.f64_const(0.0)
				.op(OP_F64_GT)
				.op(OP_I32_AND)
				.if_(T_VOID);
			cb.local_get(l_f).f64_const(65536.0).op(OP_F64_GT).if_(T_VOID);
			cb.i32_const(65536).local_set(l_len);
			cb.else_();
			cb.local_get(l_f).op(OP_I32_TRUNC_F64_S).local_set(l_len);
			cb.end();
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_len).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
			for (i, &sl) in slots.iter().enumerate() {
				cb.local_get(l_len)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				cb.local_get(3)
					.i32_const(i as i32)
					.op(OP_F64_CONVERT_I32_U)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.local_set(sl);
				cb.end();
			}
			cb.local_get(l_len)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.local_get(l_len)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_SUB)
				.call(self.fn_new_arr)
				.local_set(l_ovf_out);
			cb.i32_const(MAX_CLOSURE_ARGS as i32).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).local_get(l_len).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ovf_out)
				.local_get(3)
				.local_get(l_oi)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.call(self.fn_arr_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
			cb.br(0);
			cb.end().end();
			cb.i32_const(HDR_OVERFLOW_ARGS)
				.local_get(l_ovf_out)
				.op(OP_I32_WRAP_I64)
				.i32_store(0);
			cb.end();
			cb.end();
			cb.end();
			cb.i32_const(HDR_THIS_VAL).local_get(l_this_arg).i64_store(0);
			cb.local_get(l_fn).local_get(l_len);
			for sl in slots {
				cb.local_get(sl);
			}
			cb.call(self.fn_call_closure).local_set(l_res);
			cb.i32_const(HDR_OVERFLOW_ARGS).local_get(l_prev_ovf).i32_store(0);
			cb.local_get(l_res);
			push_w(self, cb);
		}
		// CW_FN_PROTO_BIND (Function.prototype.bind)
		{
			let bound_table_idx = self.compiler_table_base + CW_MATH_BASE + MATH_METHODS.len() as u32;
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_fn = cb.add_local(T_I64);
			let l_this_arg = cb.add_local(T_I64);
			let l_bargc = cb.add_local(T_I32);
			let l_benv = cb.add_local(T_I32);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_fn);
			cb.local_get(1).if_(T_I64);
			cb.local_get(2);
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			cb.local_set(l_this_arg);
			cb.local_get(1).if_(T_I32);
			cb.local_get(1).i32_const(1).op(OP_I32_SUB);
			cb.else_();
			cb.i32_const(0);
			cb.end();
			cb.local_set(l_bargc);
			cb.local_get(l_bargc)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(MAX_CLOSURE_ARGS as i32).local_set(l_bargc);
			cb.end();
			cb.i32_const((24 + MAX_CLOSURE_ARGS * 8) as i32)
				.call(self.fn_alloc)
				.local_set(l_benv);
			cb.local_get(l_benv).local_get(l_fn).i64_store(0);
			cb.local_get(l_benv).local_get(l_this_arg).i64_store(8);
			cb.local_get(l_benv).local_get(l_bargc).i32_store(16);
			for i in 0..MAX_CLOSURE_ARGS {
				if i < MAX_CLOSURE_ARGS - 1 {
					cb.local_get(l_benv)
						.local_get((3 + i) as u32)
						.i64_store((24 + i * 8) as u32);
				} else {
					cb.local_get(l_benv)
						.i64_const(VAL_UNDEF)
						.i64_store((24 + i * 8) as u32);
				}
			}
			let l_bclos = cb.add_local(T_I64);
			cb.i32_const(bound_table_idx as i32)
				.local_get(l_benv)
				.call(self.fn_new_closure)
				.local_tee(l_bclos)
				.op(OP_I32_WRAP_I64)
				.i32_const(HEAP_TAG_BOUND_CLOSURE)
				.i32_store(0);
			cb.local_get(l_bclos);
			push_w(self, cb);
		}
		// CW_OBJ_GET_OWN_SYMBOLS
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(0).call(self.fn_new_arr);
			push_w(self, cb);
		}
		// CW_ARR_CONCAT
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_out = cb.add_local(T_I64);
			cb.i32_const(8)
				.call(self.fn_new_arr)
				.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_arr_concat_one)
				.local_set(l_out);
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get(l_out)
					.local_get((2 + i) as u32)
					.call(self.stdlib.fn_arr_concat_one)
					.local_set(l_out);
				cb.end();
			}
			cb.local_get(l_out);
			push_w(self, cb);
		}
		// CW_STR_CHAR_AT
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_ch = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.local_get(2)
				.call(self.fn_str_at_fast)
				.local_tee(l_ch)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.if_(T_I64);
			cb.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR);
			cb.else_();
			cb.local_get(l_ch);
			cb.end();
			push_w(self, cb);
		}
		// CW_STR_CHAR_CODE_AT
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.local_get(2)
				.call(self.fn_str_char_code_at_fast)
				.op(OP_I64_REINTERPRET_F64);
			push_w(self, cb);
		}
		// CW_STR_INDEX_OF
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.local_get(2)
				.call(self.fn_to_str)
				.local_get(3)
				.call(self.fn_str_index_of_u16)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64);
			push_w(self, cb);
		}
		// CW_STR_LAST_INDEX_OF
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.local_get(2)
				.call(self.fn_to_str)
				.local_get(3)
				.call(self.fn_str_last_index_of_u16)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64);
			push_w(self, cb);
		}
		// CW_STR_SLICE
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.box_tag_from_payload(TAG_HI_STR)
				.local_get(2)
				.local_get(3)
				.call(self.fn_str_slice_u16);
			push_w(self, cb);
		}
		// CW_STR_SUBSTRING
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_str_substring)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_STR_SPLIT
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_str_split);
			push_w(self, cb);
		}
		// CW_STR_REPLACE
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_str_replace)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_STR_TRIM
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.i32_const(0)
				.call(self.stdlib.fn_str_trim)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_STR_TO_LOWER
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.i32_const(0)
				.call(self.stdlib.fn_str_case)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_STR_TO_UPPER
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_str)
				.i32_const(1)
				.call(self.stdlib.fn_str_case)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_NUM_TO_STRING
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.fn_to_f64)
				.local_get(2)
				.call(self.stdlib.fn_num_to_radix_str)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_FN_PROTO_TO_STR (Function.prototype.toString)
		{
			let str_fn_pfx = self.intern_string("function ");
			let str_fn_sfx = self.intern_string("() { [native code] }");
			let str_name_k = self.intern_string("name");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_nv = cb.add_local(T_I64);
			let l_name = cb.add_local(T_I32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.i32_const(str_name_k as i32)
				.call(self.fn_obj_get)
				.local_tee(l_nv)
				.extract_tag_hi()
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_EQ)
				.if_(T_I32);
			cb.i32_const(self.str_empty as i32);
			cb.else_();
			cb.local_get(l_nv).call(self.fn_to_str);
			cb.end();
			cb.local_set(l_name);
			cb.i32_const(str_fn_pfx as i32)
				.local_get(l_name)
				.call(self.fn_str_concat)
				.i32_const(str_fn_sfx as i32)
				.call(self.fn_str_concat)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_STR_FROM_CHAR_CODE (first-class String.fromCharCode)
		// Allocates one HEAP_TAG_STR buffer up front (max 3 UTF-8 bytes per code unit)
		// and encodes all inline + overflow args in a single pass, avoiding O(N^2) concat.
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_out = cb.add_local(T_I32);
			let l_pos = cb.add_local(T_I32);
			let l_code = cb.add_local(T_I32);
			let l_ovf = cb.add_local(T_I32);
			let l_olen = cb.add_local(T_I32);
			let l_oitems = cb.add_local(T_I32);
			let l_oi = cb.add_local(T_I32);
			let l_total = cb.add_local(T_I32);

			// Fast path: 0 args -> ""
			cb.local_get(1).i32_const(0).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(self.str_empty as i32)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			// Fast path: 1 arg -> static 0..=255 table / single-char helper
			cb.local_get(1).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(2)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.call(self.fn_str_from_char_code)
				.box_tag_from_payload(TAG_HI_STR)
				.op(OP_RETURN);
			cb.end();

			// Capture and clear HDR_OVERFLOW_ARGS before any fn_to_f64 call can re-enter.
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_tee(l_ovf);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
			cb.local_get(l_ovf).i32_load(12).local_set(l_oitems);
			cb.end();
			cb.i32_const(MAX_CLOSURE_ARGS as i32)
				.local_get(l_olen)
				.op(OP_I32_ADD)
				.local_set(l_total);
			cb.else_();
			cb.local_get(1).local_set(l_total);
			cb.end();

			// Single allocation: 8-byte header + at most 3 UTF-8 bytes per UTF-16 code unit.
			cb.local_get(l_total)
				.i32_const(1)
				.op(OP_I32_SHL)
				.local_get(l_total)
				.op(OP_I32_ADD)
				.i32_const(8)
				.op(OP_I32_ADD)
				.call(self.fn_alloc)
				.local_tee(l_out);
			cb.i32_const(HEAP_TAG_STR).i32_store(0);
			cb.i32_const(0).local_set(l_pos);

			let emit_encode_code = |cb: &mut CodeBuilder| {
				cb.local_get(l_code).i32_const(0x80).op(OP_I32_LT_U).if_(T_VOID);
				cb.local_get(l_out)
					.local_get(l_pos)
					.op(OP_I32_ADD)
					.local_get(l_code)
					.i32_store8(8);
				cb.local_get(l_pos).i32_const(1).op(OP_I32_ADD).local_set(l_pos);
				cb.else_();
				cb.local_get(l_code).i32_const(0x800).op(OP_I32_LT_U).if_(T_VOID);
				cb.local_get(l_out)
					.local_get(l_pos)
					.op(OP_I32_ADD)
					.i32_const(0xc0)
					.local_get(l_code)
					.i32_const(6)
					.op(OP_I32_SHR_U)
					.op(OP_I32_OR)
					.i32_store8(8);
				cb.local_get(l_out)
					.local_get(l_pos)
					.op(OP_I32_ADD)
					.i32_const(0x80)
					.local_get(l_code)
					.i32_const(0x3f)
					.op(OP_I32_AND)
					.op(OP_I32_OR)
					.i32_store8(9);
				cb.local_get(l_pos).i32_const(2).op(OP_I32_ADD).local_set(l_pos);
				cb.else_();
				cb.local_get(l_out)
					.local_get(l_pos)
					.op(OP_I32_ADD)
					.i32_const(0xe0)
					.local_get(l_code)
					.i32_const(12)
					.op(OP_I32_SHR_U)
					.op(OP_I32_OR)
					.i32_store8(8);
				cb.local_get(l_out)
					.local_get(l_pos)
					.op(OP_I32_ADD)
					.i32_const(0x80)
					.local_get(l_code)
					.i32_const(6)
					.op(OP_I32_SHR_U)
					.i32_const(0x3f)
					.op(OP_I32_AND)
					.op(OP_I32_OR)
					.i32_store8(9);
				cb.local_get(l_out)
					.local_get(l_pos)
					.op(OP_I32_ADD)
					.i32_const(0x80)
					.local_get(l_code)
					.i32_const(0x3f)
					.op(OP_I32_AND)
					.op(OP_I32_OR)
					.i32_store8(10);
				cb.local_get(l_pos).i32_const(3).op(OP_I32_ADD).local_set(l_pos);
				cb.end();
				cb.end();
			};

			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get((2 + i) as u32)
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.i32_const(0xffff)
					.op(OP_I32_AND)
					.local_set(l_code);
				emit_encode_code(&mut cb);
				cb.end();
			}

			cb.local_get(l_olen).i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
			cb.i32_const(0).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_oitems)
				.local_get(l_oi)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_to_f64)
				.call(self.fn_f64_to_i32)
				.i32_const(0xffff)
				.op(OP_I32_AND)
				.local_set(l_code);
			emit_encode_code(&mut cb);
			cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
			cb.br(0);
			cb.end().end();
			cb.end();

			cb.local_get(l_out).local_get(l_pos).i32_store(4);
			cb.local_get(l_out).box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_STR_FROM_CODE_POINT (first-class String.fromCodePoint with astral > 0xFFFF support)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_arr = cb.add_local(T_I64);
			let l_ovf = cb.add_local(T_I32);
			let l_olen = cb.add_local(T_I32);
			let l_oitems = cb.add_local(T_I32);
			let l_oi = cb.add_local(T_I32);
			cb.i32_const(8).call(self.fn_new_arr).local_set(l_arr);
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get(l_arr)
					.local_get((2 + i) as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_tee(l_ovf);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
			cb.local_get(l_ovf).i32_load(12).local_set(l_oitems);
			cb.i32_const(0).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_arr)
				.local_get(l_oitems)
				.local_get(l_oi)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.local_get(l_arr)
				.call(self.stdlib.fn_str_from_code_point)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_SYM_PROTO_DESC (Symbol.prototype.description getter)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			let l_ptr = cb.add_local(T_I32);
			let l_desc = cb.add_local(T_I32);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_this);
			cb.local_get(l_this)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_I64);
			cb.local_get(l_this)
				.op(OP_I32_WRAP_I64)
				.local_tee(l_ptr)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_I64);
			cb.local_get(l_ptr).i32_load(8).local_tee(l_desc);
			cb.i32_const(0).op(OP_I32_NE).if_(T_I64);
			cb.local_get(l_desc).box_tag_from_payload(TAG_HI_STR);
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			push_w(self, cb);
		}
		// CW_ARR_PUSH (first-class Array.prototype.push with HDR_OVERFLOW_ARGS support)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			let l_res = cb.add_local(T_I64);
			let l_ovf = cb.add_local(T_I32);
			let l_olen = cb.add_local(T_I32);
			let l_oitems = cb.add_local(T_I32);
			let l_oi = cb.add_local(T_I32);
			let l_len_f = cb.add_local(T_F64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_this);
			cb.f64_const(0.0)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_res);
			cb.local_get(l_this)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_this)
				.op(OP_I32_WRAP_I64)
				.i32_load(4)
				.op(OP_F64_CONVERT_I32_U)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_res);
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get(l_this)
					.local_get((2 + i) as u32)
					.call(self.fn_arr_push)
					.local_set(l_res);
				cb.end();
			}
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_tee(l_ovf);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
			cb.local_get(l_ovf).i32_load(12).local_set(l_oitems);
			cb.i32_const(0).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_this)
				.local_get(l_oitems)
				.local_get(l_oi)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.local_set(l_res);
			cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.else_();
			cb.local_get(l_this)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Generic array-like per ES §23.1.3.20: len = ToLength(Get(O, "length")).
			cb.local_get(l_this)
				.i32_const(self.str_length as i32)
				.call(self.fn_obj_get)
				.call(self.fn_to_f64)
				.local_tee(l_len_f);
			cb.f64_const(0.0).op(OP_F64_GT).if_(T_VOID);
			cb.local_get(l_len_f)
				.f64_const(9007199254740991.0)
				.op(OP_F64_GT)
				.if_(T_VOID);
			cb.f64_const(9007199254740991.0).local_set(l_len_f);
			cb.else_();
			cb.local_get(l_len_f).op(OP_F64_TRUNC).local_set(l_len_f);
			cb.end();
			cb.else_();
			cb.f64_const(0.0).local_set(l_len_f);
			cb.end();
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get(l_this)
					.local_get(l_len_f)
					.op(OP_I64_REINTERPRET_F64)
					.local_get((2 + i) as u32)
					.call(self.fn_arr_set)
					.op(OP_DROP);
				cb.local_get(l_len_f)
					.f64_const(1.0)
					.op(OP_F64_ADD)
					.local_set(l_len_f);
				cb.end();
			}
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_tee(l_ovf);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
			cb.local_get(l_ovf).i32_load(12).local_set(l_oitems);
			cb.i32_const(0).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_this)
				.local_get(l_len_f)
				.op(OP_I64_REINTERPRET_F64)
				.local_get(l_oitems)
				.local_get(l_oi)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_set)
				.op(OP_DROP);
			cb.local_get(l_len_f)
				.f64_const(1.0)
				.op(OP_F64_ADD)
				.local_set(l_len_f);
			cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.local_get(l_len_f)
				.op(OP_I64_REINTERPRET_F64)
				.local_set(l_res);
			cb.local_get(l_this)
				.i32_const(self.str_length as i32)
				.local_get(l_res)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.end();
			cb.end();
			cb.local_get(l_res);
			push_w(self, cb);
		}
		// CW_STR_RAW (first-class String.raw with HDR_OVERFLOW_ARGS support)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_subs = cb.add_local(T_I64);
			let l_ovf = cb.add_local(T_I32);
			let l_olen = cb.add_local(T_I32);
			let l_oitems = cb.add_local(T_I32);
			let l_oi = cb.add_local(T_I32);
			cb.i32_const(8).call(self.fn_new_arr).local_set(l_subs);
			for i in 1..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get(l_subs)
					.local_get((2 + i) as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_tee(l_ovf);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
			cb.local_get(l_ovf).i32_load(12).local_set(l_oitems);
			cb.i32_const(0).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_subs)
				.local_get(l_oitems)
				.local_get(l_oi)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			let str_raw = self.intern_string("raw");
			cb.local_get(1).if_(T_I64);
			cb.local_get(2)
				.i32_const(str_raw as i32)
				.call(self.fn_obj_get);
			cb.else_();
			cb.i64_const(VAL_UNDEF);
			cb.end();
			cb.local_get(l_subs)
				.call(self.stdlib.fn_str_raw)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_ARR_EVERY
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_every)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_ARR_SOME
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_some)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_ARR_FIND
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_find);
			push_w(self, cb);
		}
		// CW_ARR_FIND_INDEX
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_find_index)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64);
			push_w(self, cb);
		}
		// CW_ARR_FIND_LAST
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_find_last);
			push_w(self, cb);
		}
		// CW_ARR_FIND_LAST_INDEX
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_find_last_index)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64);
			push_w(self, cb);
		}
		// CW_ARR_REDUCE_RIGHT
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(1)
				.i32_const(2)
				.op(OP_I32_GE_U)
				.local_get(3)
				.call(self.stdlib.fn_arr_reduce_right);
			push_w(self, cb);
		}
		// CW_ARR_LAST_INDEX_OF
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.local_get(1)
				.i32_const(2)
				.op(OP_I32_GE_U)
				.call(self.stdlib.fn_arr_last_index_of)
				.op(OP_F64_CONVERT_I32_S)
				.op(OP_I64_REINTERPRET_F64);
			push_w(self, cb);
		}
		// CW_ARR_FILL
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.local_get(4)
				.call(self.stdlib.fn_arr_fill);
			push_w(self, cb);
		}
		// CW_ARR_FLAT
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_arr_flat);
			push_w(self, cb);
		}
		// CW_ARR_FLAT_MAP
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_arr_flat_map);
			push_w(self, cb);
		}
		// CW_ARR_SORT
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_arr_sort);
			push_w(self, cb);
		}
		// CW_ARR_SPLICE
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_ins = cb.add_local(T_I64);
			let l_ovf = cb.add_local(T_I32);
			let l_olen = cb.add_local(T_I32);
			let l_oitems = cb.add_local(T_I32);
			let l_oi = cb.add_local(T_I32);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_ins);
			for i in 2..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get(l_ins)
					.local_get((2 + i) as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_tee(l_ovf);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
			cb.local_get(l_ovf).i32_load(12).local_set(l_oitems);
			cb.i32_const(0).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).local_get(l_olen).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_ins)
				.local_get(l_oitems)
				.local_get(l_oi)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.local_get(l_oi).i32_const(1).op(OP_I32_ADD).local_set(l_oi);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.local_get(1)
				.i32_const(2)
				.op(OP_I32_GE_U)
				.local_get(l_ins)
				.call(self.stdlib.fn_arr_splice);
			push_w(self, cb);
		}
		// CW_ARR_UNSHIFT
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			let l_ovf = cb.add_local(T_I32);
			let l_olen = cb.add_local(T_I32);
			let l_oitems = cb.add_local(T_I32);
			let l_oi = cb.add_local(T_I32);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_this);
			cb.local_get(1)
				.i32_const(MAX_CLOSURE_ARGS as i32)
				.op(OP_I32_GT_U)
				.if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_tee(l_ovf);
			cb.i32_const(0).op(OP_I32_NE).if_(T_VOID);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
			cb.local_get(l_ovf).i32_load(12).local_set(l_oitems);
			cb.local_get(l_olen).local_set(l_oi);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_oi).op(OP_I32_EQZ).br_if(1);
			cb.local_get(l_oi).i32_const(1).op(OP_I32_SUB).local_set(l_oi);
			cb.local_get(l_this)
				.local_get(l_oitems)
				.local_get(l_oi)
				.i32_const(3)
				.op(OP_I32_SHL)
				.op(OP_I32_ADD)
				.i64_load(0)
				.call(self.stdlib.fn_arr_unshift_one)
				.op(OP_DROP);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.end();
			for i in (0..MAX_CLOSURE_ARGS).rev() {
				cb.local_get(1)
					.i32_const((i + 1) as i32)
					.op(OP_I32_GE_U)
					.if_(T_VOID);
				cb.local_get(l_this)
					.local_get((2 + i) as u32)
					.call(self.stdlib.fn_arr_unshift_one)
					.op(OP_DROP);
				cb.end();
			}
			cb.local_get(l_this)
				.i32_const(self.str_length as i32)
				.call(self.fn_obj_get);
			push_w(self, cb);
		}
		// CW_MAP_GET
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_map_get);
			push_w(self, cb);
		}
		// CW_MAP_SET
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_tee(l_this)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_map_set)
				.op(OP_DROP);
			cb.local_get(l_this);
			push_w(self, cb);
		}
		// CW_MAP_HAS
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_map_has)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_MAP_DELETE
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_map_delete)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_MAP_CLEAR
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_map_clear);
			cb.i64_const(VAL_UNDEF);
			push_w(self, cb);
		}
		// CW_MAP_ENTRIES
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_map_entries_arr)
				.call(self.stdlib.fn_new_iter);
			push_w(self, cb);
		}
		// CW_MAP_KEYS
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_map_keys_arr)
				.call(self.stdlib.fn_new_iter);
			push_w(self, cb);
		}
		// CW_MAP_VALUES
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_map_values_arr)
				.call(self.stdlib.fn_new_iter);
			push_w(self, cb);
		}
		// CW_MAP_FOREACH
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_map_foreach);
			cb.i64_const(VAL_UNDEF);
			push_w(self, cb);
		}
		// CW_MAP_SIZE
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let str_size = self.intern_string("size");
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.i32_const(str_size as i32)
				.call(self.fn_obj_get);
			push_w(self, cb);
		}
		// CW_SET_ADD
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_set_add);
			push_w(self, cb);
		}
		// CW_SET_HAS
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_set_has)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_SET_DELETE
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.call(self.stdlib.fn_set_delete)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_SET_CLEAR
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_set_clear);
			cb.i64_const(VAL_UNDEF);
			push_w(self, cb);
		}
		// CW_SET_ENTRIES
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_set_entries_arr)
				.call(self.stdlib.fn_new_iter);
			push_w(self, cb);
		}
		// CW_SET_KEYS
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_set_keys_arr)
				.call(self.stdlib.fn_new_iter);
			push_w(self, cb);
		}
		// CW_SET_VALUES
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.call(self.stdlib.fn_set_values_arr)
				.call(self.stdlib.fn_new_iter);
			push_w(self, cb);
		}
		// CW_SET_FOREACH
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.stdlib.fn_set_foreach);
			cb.i64_const(VAL_UNDEF);
			push_w(self, cb);
		}
		// CW_SET_SIZE
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let str_size = self.intern_string("size");
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.i32_const(str_size as i32)
				.call(self.fn_obj_get);
			push_w(self, cb);
		}
		// CW_STR_VALUE_OF (String.prototype.valueOf / String.prototype.toString)
		{
			let str_prim = self.intern_string("\x01prim");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			let l_prim = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_tee(l_this);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_this).op(OP_RETURN);
			cb.end();
			cb.local_get(l_this)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_this)
				.i32_const(str_prim as i32)
				.call(self.fn_obj_get)
				.local_tee(l_prim)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_prim).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(l_this)
				.call(self.fn_to_str)
				.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_BOOL_VALUE_OF (Boolean.prototype.valueOf)
		{
			let str_prim = self.intern_string("\x01prim");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			let l_prim = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_tee(l_this);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_this).op(OP_RETURN);
			cb.end();
			cb.local_get(l_this)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_this)
				.i32_const(str_prim as i32)
				.call(self.fn_obj_get)
				.local_tee(l_prim)
				.extract_tag_hi()
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_prim).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.i64_const(VAL_FALSE);
			push_w(self, cb);
		}
		// CW_BOOL_TO_STR (Boolean.prototype.toString)
		{
			let str_prim = self.intern_string("\x01prim");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			let l_prim = cb.add_local(T_I64);
			let l_b = cb.add_local(T_I32);
			cb.i32_const(0).local_set(l_b);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_tee(l_this);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_this).op(OP_I32_WRAP_I64).local_set(l_b);
			cb.else_();
			cb.local_get(l_this)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_this)
				.i32_const(str_prim as i32)
				.call(self.fn_obj_get)
				.local_tee(l_prim)
				.extract_tag_hi()
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_prim).op(OP_I32_WRAP_I64).local_set(l_b);
			cb.end();
			cb.end();
			cb.end();
			cb.local_get(l_b).if_(T_I32);
			cb.i32_const(self.str_true as i32);
			cb.else_();
			cb.i32_const(self.str_false as i32);
			cb.end();
			cb.box_tag_from_payload(TAG_HI_STR);
			push_w(self, cb);
		}
		// CW_NUM_VALUE_OF (Number.prototype.valueOf)
		{
			let str_prim = self.intern_string("\x01prim");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_this = cb.add_local(T_I64);
			let l_prim = cb.add_local(T_I64);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_tee(l_this);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(l_this)
				.i32_const(str_prim as i32)
				.call(self.fn_obj_get)
				.local_tee(l_prim)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_EQZ)
				.if_(T_VOID);
			cb.local_get(l_prim).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.local_get(l_this);
			push_w(self, cb);
		}
		// CW_OBJ_SEAL (Object.seal)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			self.emit_obj_set_integrity(&mut cb, 2, 3);
			cb.op(OP_DROP);
			cb.local_get(2);
			push_w(self, cb);
		}
		// CW_OBJ_PREVENT_EXT (Object.preventExtensions)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			self.emit_obj_set_integrity(&mut cb, 2, 1);
			cb.op(OP_DROP);
			cb.local_get(2);
			push_w(self, cb);
		}
		// CW_OBJ_IS_SEALED (Object.isSealed)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			self.emit_obj_check_integrity(&mut cb, 2, IntegrityMode::IsSealed);
			cb.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_FN_PROTO_HAS_INSTANCE (Function.prototype[@@hasInstance], OrdinaryHasInstance)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_target = cb.add_local(T_I64);
			let l_cur = cb.add_local(T_I64);
			let l_hops = cb.add_local(T_I32);
			let l_res = cb.add_local(T_I32);
			let l_tag = cb.add_local(T_I32);
			// OrdinaryHasInstance step 3: If Type(O) is not Object, return false.
			cb.local_get(2).extract_tag_hi().local_tee(l_tag);
			cb.i32_const(TAG_HI_OBJ)
				.op(OP_I32_LT_U)
				.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.local_get(l_tag)
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i64_const(VAL_FALSE).op(OP_RETURN);
			cb.end();
			cb.local_get(l_tag)
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(2)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i64_const(VAL_FALSE).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.i32_const(self.str_prototype as i32)
				.call(self.fn_obj_get)
				.local_set(l_target);
			cb.local_get(l_target)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(2).local_set(l_cur);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_hops).i32_const(32).op(OP_I32_GE_U).br_if(1);
			cb.local_get(l_cur)
				.i32_const(self.str_proto as i32)
				.call(self.fn_obj_get)
				.local_tee(l_cur)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_cur)
				.local_get(l_target)
				.op(OP_I64_EQ)
				.if_(T_VOID);
			cb.i32_const(1).local_set(l_res);
			cb.br(2);
			cb.end();
			cb.local_get(l_hops).i32_const(1).op(OP_I32_ADD).local_set(l_hops);
			cb.br(0);
			cb.end().end();
			cb.end();
			cb.local_get(l_res).box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_TA_SET (TypedArray.prototype.set)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.fn_ta_set);
			cb.i64_const(VAL_UNDEF);
			push_w(self, cb);
		}
		// CW_TA_SUBARRAY (TypedArray.prototype.subarray)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.i32_const(HDR_THIS_VAL)
				.i64_load(0)
				.local_get(2)
				.local_get(3)
				.call(self.fn_ta_subarray);
			push_w(self, cb);
		}
		// CW_AB_IS_VIEW (ArrayBuffer.isView(x))
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2)
				.extract_tag_hi()
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.box_tag_from_payload(TAG_HI_BOOL);
			push_w(self, cb);
		}
		// CW_OBJ_DEFINE_PROPS (Object.defineProperties(obj, props))
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2)
				.local_get(3)
				.call(self.fn_obj_define_props);
			push_w(self, cb);
		}
		// CW_OBJ_GET_OWN_DESCS (Object.getOwnPropertyDescriptors(obj))
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(2).call(self.fn_obj_get_own_prop_descs);
			push_w(self, cb);
		}
		// CW_CTOR_ASYNC_FUNCTION
		{
			let fn_name_ptr = self.intern_string("__rw_new_async_function");
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_arr = cb.add_local(T_I64);
			cb.i32_const(MAX_CLOSURE_ARGS as i32)
				.call(self.fn_new_arr)
				.local_set(l_arr);
			for i in 0..MAX_CLOSURE_ARGS {
				cb.local_get(1)
					.i32_const(i as i32)
					.op(OP_I32_GT_U)
					.if_(T_VOID);
				cb.local_get(l_arr)
					.local_get(2 + i as u32)
					.call(self.fn_arr_push)
					.op(OP_DROP);
				cb.end();
			}
			let l_ret = cb.add_local(T_I64);
			cb.i32_const((fn_name_ptr + 8) as i32)
				.i32_const("__rw_new_async_function".len() as i32)
				.local_get(l_arr)
				.i64_const(VAL_UNDEF)
				.call(IMP_GLOBAL_CALL)
				.local_set(l_ret);
			cb.local_get(l_ret)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR as i32)
				.op(OP_I32_EQ)
				.local_get(l_ret)
				.i64_const(VAL_UNDEF)
				.op(OP_I64_EQ)
				.op(OP_I32_OR)
				.if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL)
				.i32_const(BUILTIN_SLOT_SYNTAX_ERROR)
				.local_get(l_ret)
				.i64_const(VAL_UNDEF)
				.call(self.stdlib.fn_new_error)
				.i64_store(0);
			cb.i32_const(HDR_EXC_LOC).i32_const(0).i32_store(0);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_ret);
			push_w(self, cb);
		}
		out
	}

	pub(super) fn bound_call_table_idx(&self) -> u32 {
		self.compiler_table_base + CW_MATH_BASE + MATH_METHODS.len() as u32
	}

	pub(super) fn emit_w3_global_call_dispatch(
		&mut self,
		name: &str,
		args: &'a [Argument<'a>],
		ctx: &mut EmitCtx,
	) -> Result<Option<ExprRepr>, String> {
		if self.resolve_var(ctx.plan_idx, name).is_some() {
			return Ok(None);
		}
		self.emit_w3_global_call_dispatch_inner(name, args, ctx)
	}

	pub(super) fn emit_w3_global_call_dispatch_inner(
		&mut self,
		name: &str,
		args: &'a [Argument<'a>],
		ctx: &mut EmitCtx,
	) -> Result<Option<ExprRepr>, String> {
		match name {
			"Function" => {
				let l_arr = ctx.cb.add_local(T_I64);
				let cap = args.len().max(1) as i32;
				ctx.cb.i32_const(cap).call(self.fn_new_arr).local_set(l_arr);
				for arg in args {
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
				Ok(Some(ExprRepr::BoxedI64))
			}
			"Number" => {
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr_f64(a0, ctx)?;
				} else {
					ctx.cb.f64_const(0.0);
				}
				Ok(Some(ExprRepr::UnboxedF64))
			}
			"Object" => {
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					let l_v = ctx.cb.add_local(T_I64);
					let l_tag = ctx.cb.add_local(T_I32);
					self.emit_expr(a0, ctx)?;
					ctx.cb.local_tee(l_v).extract_tag_hi().local_set(l_tag);
					ctx.cb
						.local_get(l_tag)
						.i32_const(TAG_HI_UNDEF)
						.op(OP_I32_EQ)
						.local_get(l_tag)
						.i32_const(TAG_HI_NULL)
						.op(OP_I32_EQ)
						.op(OP_I32_OR)
						.if_(T_I64);
					ctx.cb.i32_const(4).call(self.fn_new_obj);
					ctx.cb.else_();
					let str_prim = self.intern_string("\x01prim");
					let l_box = ctx.cb.add_local(T_I64);
					ctx.cb.local_get(l_tag).i32_const(TAG_HI_UNDEF).op(OP_I32_LT_U)
					.local_get(l_tag).i32_const(TAG_HI_BOOL).op(OP_I32_EQ).op(OP_I32_OR)
					.local_get(l_tag).i32_const(TAG_HI_STR).op(OP_I32_EQ).op(OP_I32_OR)
					.local_get(l_tag).i32_const(TAG_HI_BIGINT).op(OP_I32_EQ).op(OP_I32_OR)
					.local_get(l_tag).i32_const(TAG_HI_OBJ).op(OP_I32_EQ).if_(T_I32)
					.local_get(l_v).op(OP_I32_WRAP_I64).i32_load(0).i32_const(HEAP_TAG_SYMBOL).op(OP_I32_EQ)
					.else_().i32_const(0).end()
					.op(OP_I32_OR)
					.if_(T_I64);
					ctx.cb.i32_const(4).call(self.fn_new_obj).local_set(l_box);
					ctx.cb.local_get(l_box).i32_const(str_prim as i32).local_get(l_v).call(self.fn_obj_set).op(OP_DROP);
					ctx.cb.local_get(l_box);
					ctx.cb.else_();
					ctx.cb.local_get(l_v);
					ctx.cb.end();
					ctx.cb.end();
				} else {
					ctx.cb.i32_const(4).call(self.fn_new_obj);
				}
				Ok(Some(ExprRepr::BoxedI64))
			}
			"Array" => {
				if args.len() == 1
					&& let Some(a0) = args[0].as_expression()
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
					ctx.cb
						.local_get(l_tag)
						.i32_const(TAG_HI_UNDEF)
						.op(OP_I32_GE_U)
						.local_get(l_tag)
						.i32_const(TAG_HI_TA)
						.op(OP_I32_LE_U)
						.op(OP_I32_AND)
						.if_(T_VOID);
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
					let cap = args.len().max(4) as i32;
					let l_arr = ctx.cb.add_local(T_I64);
					ctx.cb.i32_const(cap).call(self.fn_new_arr).local_set(l_arr);
					for arg in args {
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
				Ok(Some(ExprRepr::BoxedI64))
			}
			"Error" | "TypeError" | "RangeError" | "SyntaxError" | "ReferenceError"
			| "EvalError" | "URIError" | "AggregateError" => {
				let slot = match name {
					"Error" => BUILTIN_SLOT_ERROR,
					"TypeError" => BUILTIN_SLOT_TYPE_ERROR,
					"RangeError" => BUILTIN_SLOT_RANGE_ERROR,
					"SyntaxError" => BUILTIN_SLOT_SYNTAX_ERROR,
					"ReferenceError" => BUILTIN_SLOT_REFERENCE_ERROR,
					"EvalError" => BUILTIN_SLOT_EVAL_ERROR,
					"URIError" => BUILTIN_SLOT_URI_ERROR,
					_ => BUILTIN_SLOT_AGG_ERROR,
				};
				let l_msg = ctx.cb.add_local(T_I64);
				let l_opt = ctx.cb.add_local(T_I64);
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_msg);
				if let Some(a1) = args.get(1).and_then(|a| a.as_expression()) {
					self.emit_expr(a1, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_opt);
				ctx.cb
					.i32_const(slot)
					.local_get(l_msg)
					.local_get(l_opt)
					.call(self.stdlib.fn_new_error);
				Ok(Some(ExprRepr::BoxedI64))
			}
			"Boolean" => {
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr_bool(a0, ctx)?;
				} else {
					ctx.cb.i32_const(0);
				}
				Ok(Some(ExprRepr::BoolI32))
			}
			"isNaN" => {
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.stdlib.fn_global_is_nan);
				Ok(Some(ExprRepr::BoolI32))
			}
			"isFinite" => {
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.stdlib.fn_global_is_finite);
				Ok(Some(ExprRepr::BoolI32))
			}
			"parseFloat" => {
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.stdlib.fn_parse_float);
				Ok(Some(ExprRepr::UnboxedF64))
			}
			"parseInt" => {
				let l_a0 = ctx.cb.add_local(T_I64);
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
				let l_a1 = ctx.cb.add_local(T_I64);
				ctx.cb.local_set(l_a1);
				ctx.cb
					.local_get(l_a0)
					.local_get(l_a1)
					.call(self.stdlib.fn_parse_int);
				Ok(Some(ExprRepr::UnboxedF64))
			}
			"Symbol" => {
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.stdlib.fn_sym_new);
				Ok(Some(ExprRepr::BoxedI64))
			}
			"encodeURI" | "encodeURIComponent" | "decodeURI" | "decodeURIComponent" => {
				if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(a0, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				let (fidx, is_comp) = match name {
					"encodeURI" => (self.stdlib.fn_uri_encode, 0),
					"encodeURIComponent" => (self.stdlib.fn_uri_encode, 1),
					"decodeURI" => (self.stdlib.fn_uri_decode, 0),
					_ => (self.stdlib.fn_uri_decode, 1),
				};
				ctx.cb
					.i32_const(is_comp)
					.call(fidx)
					.box_tag_from_payload(TAG_HI_STR);
				if matches!(name, "decodeURI" | "decodeURIComponent") {
					self.emit_check_exc_i64(ctx);
				}
				Ok(Some(ExprRepr::BoxedI64))
			}
			_ => Ok(None),
		}
	}

	pub(super) fn emit_w3_call_dispatch(
		&mut self,
		obj_node: &'a Expression<'a>,
		prop_name: &str,
		args: &'a [Argument<'a>],
		ctx: &mut EmitCtx,
	) -> Result<Option<ExprRepr>, String> {
		// super.method(...args) — use lexical [[HomeObject]] super slot when available
		// so Object.setPrototypeOf() and deep hierarchies resolve the exact parent method.
		if matches!(obj_node, Expression::Super(_)) {
			let key_ptr = self.intern_string(prop_name);
			let l_super = ctx.cb.add_local(T_I64);
			let l_callee = ctx.cb.add_local(T_I64);
			let l_ret = ctx.cb.add_local(T_I64);
			if let Some((depth, slot, is_static)) = self.resolve_super_slot(ctx.plan_idx) {
				Self::emit_env_ptr(depth, ctx);
				ctx.cb.i64_load(16 + slot * 8).local_tee(l_super);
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
					.local_tee(l_super)
					.i32_const(self.str_prototype as i32)
					.call(self.fn_obj_get);
			}
			ctx.cb
				.i32_const(key_ptr as i32)
				.call(self.fn_obj_get)
				.local_set(l_callee);
			if args.iter().any(|a| matches!(a, Argument::SpreadElement(_))) {
				let l_sarr = ctx.cb.add_local(T_I64);
				let l_sp = ctx.cb.add_local(T_I64);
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
				ctx.cb.else_();
				ctx.cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
				ctx.cb.end();
				ctx.cb
					.i32_const(HDR_THIS_VAL)
					.local_get(ctx.l_this)
					.i64_store(0);
				ctx.cb.local_get(l_callee).local_get(l_argc);
				for sl in slots {
					ctx.cb.local_get(sl);
				}
				ctx.cb.call(self.fn_call_closure).local_set(l_ret);
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_prev_ovf)
					.i32_store(0);
				self.emit_check_exc_void(ctx);
				ctx.cb.local_get(l_ret);
				return Ok(Some(ExprRepr::BoxedI64));
			}

			let total_argc = args.len();
			let argc = total_argc.min(MAX_CLOSURE_ARGS);
			let mut arg_locals = Vec::with_capacity(argc);
			for arg in args.iter().take(argc) {
				let l = ctx.cb.add_local(T_I64);
				if let Some(e) = arg.as_expression() {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l);
				arg_locals.push(l);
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
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.i32_load(0)
					.local_set(l_prev);
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_ovf)
					.op(OP_I32_WRAP_I64)
					.i32_store(0);
				Some(l_prev)
			} else {
				None
			};
			ctx.cb
				.i32_const(HDR_THIS_VAL)
				.local_get(ctx.l_this)
				.i64_store(0);
			ctx.cb.local_get(l_callee).i32_const(total_argc as i32);
			for i in 0..MAX_CLOSURE_ARGS {
				if i < argc {
					ctx.cb.local_get(arg_locals[i]);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
			}
			ctx.cb.call(self.fn_call_closure).local_set(l_ret);
			if let Some(l_prev) = l_saved_ovf {
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_prev)
					.i32_store(0);
			}
			self.emit_check_exc_void(ctx);
			ctx.cb.local_get(l_ret);
			return Ok(Some(ExprRepr::BoxedI64));
		}

		// JSON.stringify(val, replacer, space) & JSON.parse(text, reviver)
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "JSON"
			&& self.resolve_var(ctx.plan_idx, "JSON").is_none()
		{
			if prop_name == "stringify" {
				let mut al = [0u32; 3];
				for (i, slot) in al.iter_mut().enumerate() {
					let l = ctx.cb.add_local(T_I64);
					if let Some(e) = args.get(i).and_then(|a| a.as_expression()) {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.local_set(l);
					*slot = l;
				}
				ctx.cb
					.local_get(al[0])
					.local_get(al[1])
					.local_get(al[2])
					.call(self.stdlib.fn_json_stringify_full);
				self.emit_check_exc_i64(ctx);
				return Ok(Some(ExprRepr::BoxedI64));
			}
			if prop_name == "parse" {
				let l_a0 = ctx.cb.add_local(T_I64);
				let l_a1 = ctx.cb.add_local(T_I64);
				if let Some(e) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a0);
				if let Some(e) = args.get(1).and_then(|a| a.as_expression()) {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_a1);
				ctx.cb
					.local_get(l_a0)
					.local_get(l_a1)
					.call(self.stdlib.fn_json_parse);
				self.emit_check_exc_i64(ctx);
				return Ok(Some(ExprRepr::BoxedI64));
			}
		}

		// Object.* extended statics
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "Object"
			&& self.resolve_var(ctx.plan_idx, "Object").is_none()
		{
			let emit_arg = |this: &mut Self, idx: usize, ctx: &mut EmitCtx| -> Result<u32, String> {
				let l = ctx.cb.add_local(T_I64);
				if let Some(e) = args.get(idx).and_then(|a| a.as_expression()) {
					this.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l);
				Ok(l)
			};
			match prop_name {
				"is" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let l_b = emit_arg(self, 1, ctx)?;
					Self::emit_object_is_body(&mut ctx.cb, l_a, l_b, self.fn_strict_eq);
					return Ok(Some(ExprRepr::BoolI32));
				}
				"values" => {
					let l_a = emit_arg(self, 0, ctx)?;
					ctx.cb.local_get(l_a).call(self.fn_obj_values);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"getOwnPropertyNames" => {
					let l_a = emit_arg(self, 0, ctx)?;
					self.emit_get_own_prop_names_body(&mut ctx.cb, l_a);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"getOwnPropertySymbols" => {
					let _l_a = emit_arg(self, 0, ctx)?;
					ctx.cb.i32_const(0).call(self.fn_new_arr);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"defineProperty" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let l_b = emit_arg(self, 1, ctx)?;
					let l_c = emit_arg(self, 2, ctx)?;
					ctx.cb
						.local_get(l_a)
						.local_get(l_b)
						.local_get(l_c)
						.call(self.fn_obj_define_prop);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"defineProperties" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let l_b = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_a)
						.local_get(l_b)
						.call(self.fn_obj_define_props);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"getOwnPropertyDescriptor" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let l_b = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_a)
						.local_get(l_b)
						.call(self.fn_obj_get_own_prop_desc);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"getOwnPropertyDescriptors" => {
					let l_a = emit_arg(self, 0, ctx)?;
					ctx.cb.local_get(l_a).call(self.fn_obj_get_own_prop_descs);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"create" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let l_b = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_a)
						.local_get(l_b)
						.call(self.fn_obj_create);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"getPrototypeOf" => {
					let l_a = emit_arg(self, 0, ctx)?;
					ctx.cb.local_get(l_a).call(self.fn_obj_get_proto);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"setPrototypeOf" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let l_b = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_a)
						.local_get(l_b)
						.call(self.fn_obj_set_proto);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"freeze" | "seal" | "preventExtensions" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let mask = match prop_name {
						"freeze" => 7,
						"seal" => 3,
						_ => 1,
					};
					let mut cb = std::mem::replace(&mut ctx.cb, CodeBuilder::new(0));
					self.emit_obj_set_integrity(&mut cb, l_a, mask);
					cb.op(OP_DROP);
					ctx.cb = cb;
					ctx.cb.local_get(l_a);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"isFrozen" | "isSealed" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let mode = if prop_name == "isFrozen" {
						IntegrityMode::IsFrozen
					} else {
						IntegrityMode::IsSealed
					};
					let mut cb = std::mem::replace(&mut ctx.cb, CodeBuilder::new(0));
					self.emit_obj_check_integrity(&mut cb, l_a, mode);
					ctx.cb = cb;
					return Ok(Some(ExprRepr::BoolI32));
				}
				"isExtensible" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let mut cb = std::mem::replace(&mut ctx.cb, CodeBuilder::new(0));
					self.emit_obj_check_integrity(&mut cb, l_a, IntegrityMode::IsExtensible);
					ctx.cb = cb;
					return Ok(Some(ExprRepr::BoolI32));
				}
				"fromEntries" => {
					let l_a = emit_arg(self, 0, ctx)?;
					ctx.cb.local_get(l_a).call(self.fn_obj_from_entries);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"hasOwn" => {
					let l_a = emit_arg(self, 0, ctx)?;
					let l_b = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_a)
						.local_get(l_b)
						.call(self.stdlib.fn_to_prop_key)
						.call(self.fn_obj_has_own);
					return Ok(Some(ExprRepr::BoolI32));
				}
				_ => {}
			}
		}

		// Reflect.* static methods (required by Proxy handlers such as WorkerDomBridge's documentProxy/windowProxy)
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "Reflect"
			&& self.resolve_var(ctx.plan_idx, "Reflect").is_none()
		{
			let emit_arg = |s: &mut Self, idx: usize, ctx: &mut EmitCtx| -> Result<u32, String> {
				let l = ctx.cb.add_local(T_I64);
				if let Some(a) = args.get(idx).and_then(|a| a.as_expression()) {
					s.emit_expr(a, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l);
				Ok(l)
			};
			match prop_name {
				"get" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_k = emit_arg(self, 1, ctx)?;
					let l_r = emit_arg(self, 2, ctx)?;
					ctx.cb
						.local_get(l_r)
						.i64_const(VAL_UNDEF)
						.op(OP_I64_EQ)
						.if_(T_VOID);
					ctx.cb.local_get(l_t).local_set(l_r);
					ctx.cb.end();
					ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_r).i64_store(0);
					ctx.cb
						.local_get(l_t)
						.local_get(l_k)
						.call(self.stdlib.fn_to_prop_key)
						.call(self.fn_obj_get);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"set" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_k = emit_arg(self, 1, ctx)?;
					let l_v = emit_arg(self, 2, ctx)?;
					ctx.cb
						.local_get(l_t)
						.local_get(l_k)
						.call(self.stdlib.fn_to_prop_key)
						.local_get(l_v)
						.call(self.fn_obj_set)
						.op(OP_DROP);
					ctx.cb.i32_const(1);
					return Ok(Some(ExprRepr::BoolI32));
				}
				"has" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_k = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_t)
						.local_get(l_k)
						.call(self.stdlib.fn_to_prop_key)
						.call(self.fn_obj_in);
					return Ok(Some(ExprRepr::BoolI32));
				}
				"deleteProperty" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_k = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_t)
						.local_get(l_k)
						.call(self.stdlib.fn_to_prop_key)
						.call(self.fn_obj_delete);
					return Ok(Some(ExprRepr::BoolI32));
				}
				"ownKeys" => {
					let l_t = emit_arg(self, 0, ctx)?;
					self.emit_get_own_prop_names_body(&mut ctx.cb, l_t);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"getOwnPropertyDescriptor" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_k = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_t)
						.local_get(l_k)
						.call(self.fn_obj_get_own_prop_desc);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"getPrototypeOf" => {
					let l_t = emit_arg(self, 0, ctx)?;
					ctx.cb.local_get(l_t).call(self.fn_obj_get_proto);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"setPrototypeOf" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_p = emit_arg(self, 1, ctx)?;
					ctx.cb
						.local_get(l_t)
						.local_get(l_p)
						.call(self.fn_obj_set_proto)
						.op(OP_DROP);
					ctx.cb.i32_const(1);
					return Ok(Some(ExprRepr::BoolI32));
				}
				"defineProperty" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_k = emit_arg(self, 1, ctx)?;
					let l_d = emit_arg(self, 2, ctx)?;
					ctx.cb
						.local_get(l_t)
						.local_get(l_k)
						.local_get(l_d)
						.call(self.fn_obj_define_prop)
						.op(OP_DROP);
					ctx.cb.i32_const(1);
					return Ok(Some(ExprRepr::BoolI32));
				}
				"apply" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_this = emit_arg(self, 1, ctx)?;
					let l_args = emit_arg(self, 2, ctx)?;
					let l_len = ctx.cb.add_local(T_I32);
					let l_prev_this = ctx.cb.add_local(T_I64);
					let l_prev_ovf = ctx.cb.add_local(T_I32);
					let l_ovf = ctx.cb.add_local(T_I64);
					let l_oi = ctx.cb.add_local(T_I32);
					let l_res = ctx.cb.add_local(T_I64);
					let mut slots = [0u32; MAX_CLOSURE_ARGS];
					for slot in &mut slots {
						let l = ctx.cb.add_local(T_I64);
						ctx.cb.i64_const(VAL_UNDEF).local_set(l);
						*slot = l;
					}
					ctx.cb.i32_const(0).local_set(l_len);
					ctx.cb
						.i32_const(HDR_OVERFLOW_ARGS)
						.i32_load(0)
						.local_set(l_prev_ovf);
					ctx.cb
						.i32_const(HDR_OVERFLOW_ARGS)
						.i32_const(0)
						.i32_store(0);
					ctx.cb
						.local_get(l_args)
						.extract_tag_hi()
						.i32_const(TAG_HI_ARR)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_args)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.local_set(l_len);
					for (i, &sl) in slots.iter().enumerate() {
						ctx.cb
							.local_get(l_len)
							.i32_const(i as i32)
							.op(OP_I32_GT_U)
							.if_(T_VOID);
						ctx.cb
							.local_get(l_args)
							.i32_const(i as i32)
							.op(OP_F64_CONVERT_I32_U)
							.op(OP_I64_REINTERPRET_F64)
							.call(self.fn_arr_get)
							.local_set(sl);
						ctx.cb.end();
					}
					ctx.cb
						.local_get(l_len)
						.i32_const(MAX_CLOSURE_ARGS as i32)
						.op(OP_I32_GT_U)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_len)
						.i32_const(MAX_CLOSURE_ARGS as i32)
						.op(OP_I32_SUB)
						.call(self.fn_new_arr)
						.local_set(l_ovf);
					ctx.cb
						.i32_const(MAX_CLOSURE_ARGS as i32)
						.local_set(l_oi);
					ctx.cb.block(T_VOID).loop_(T_VOID);
					ctx.cb
						.local_get(l_oi)
						.local_get(l_len)
						.op(OP_I32_GE_U)
						.br_if(1);
					ctx.cb
						.local_get(l_ovf)
						.local_get(l_args)
						.local_get(l_oi)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.call(self.fn_arr_push)
						.op(OP_DROP);
					ctx.cb
						.local_get(l_oi)
						.i32_const(1)
						.op(OP_I32_ADD)
						.local_set(l_oi);
					ctx.cb.br(0);
					ctx.cb.end().end();
					ctx.cb
						.i32_const(HDR_OVERFLOW_ARGS)
						.local_get(l_ovf)
						.op(OP_I32_WRAP_I64)
						.i32_store(0);
					ctx.cb.end();
					ctx.cb.end();
					ctx.cb
						.i32_const(HDR_THIS_VAL)
						.i64_load(0)
						.local_set(l_prev_this);
					ctx.cb
						.i32_const(HDR_THIS_VAL)
						.local_get(l_this)
						.i64_store(0);
					ctx.cb.local_get(l_t).local_get(l_len);
					for sl in slots {
						ctx.cb.local_get(sl);
					}
					ctx.cb.call(self.fn_call_closure).local_set(l_res);
					ctx.cb
						.i32_const(HDR_THIS_VAL)
						.local_get(l_prev_this)
						.i64_store(0);
					ctx.cb
						.i32_const(HDR_OVERFLOW_ARGS)
						.local_get(l_prev_ovf)
						.i32_store(0);
					ctx.cb.local_get(l_res);
					self.emit_check_exc_i64(ctx);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"isExtensible" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let mut cb = std::mem::replace(&mut ctx.cb, CodeBuilder::new(0));
					self.emit_obj_check_integrity(&mut cb, l_t, IntegrityMode::IsExtensible);
					ctx.cb = cb;
					return Ok(Some(ExprRepr::BoolI32));
				}
				"preventExtensions" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let mut cb = std::mem::replace(&mut ctx.cb, CodeBuilder::new(0));
					self.emit_obj_set_integrity(&mut cb, l_t, 1);
					ctx.cb = cb;
					return Ok(Some(ExprRepr::BoolI32));
				}
				"construct" => {
					let l_t = emit_arg(self, 0, ctx)?;
					let l_args = emit_arg(self, 1, ctx)?;
					let l_nt = emit_arg(self, 2, ctx)?;
					let l_inst = ctx.cb.add_local(T_I64);
					let l_proto = ctx.cb.add_local(T_I64);
					let l_super = ctx.cb.add_local(T_I64);
					let l_ret = ctx.cb.add_local(T_I64);
					let l_arr = ctx.cb.add_local(T_I64);
					let l_len = ctx.cb.add_local(T_I32);
					let l_proto_ctor = ctx.cb.add_local(T_I64);
					let l_t_unwrapped = ctx.cb.add_local(T_I64);
					let l_bhops = ctx.cb.add_local(T_I32);
					let l_bcptr = ctx.cb.add_local(T_I32);
					let l_prev_new_flag = ctx.cb.add_local(T_I32);
					let l_prev_new_target = ctx.cb.add_local(T_I64);
					let l_prev_this = ctx.cb.add_local(T_I64);
					let l_proxy_done = ctx.cb.add_local(T_I32);
					let l_proxy_ret = ctx.cb.add_local(T_I64);
					let mut slots = [0u32; MAX_CLOSURE_ARGS];
					for slot in &mut slots {
						let l = ctx.cb.add_local(T_I64);
						ctx.cb.i64_const(VAL_UNDEF).local_set(l);
						*slot = l;
					}
					ctx.cb
						.local_get(l_nt)
						.i64_const(VAL_UNDEF)
						.op(OP_I64_EQ)
						.if_(T_VOID);
					ctx.cb.local_get(l_t).local_set(l_nt);
					ctx.cb.end();

					// Handle constructable Proxy on l_t: invoke handler.construct(target, args, newTarget),
					// else unwrap proxy chain to target.
					{
						let l_phops = ctx.cb.add_local(T_I32);
						let l_pptr = ctx.cb.add_local(T_I32);
						let l_ptarget = ctx.cb.add_local(T_I64);
						let l_phandler = ctx.cb.add_local(T_I64);
						let l_ptrap = ctx.cb.add_local(T_I64);
						let k_construct = self.intern_string("construct");
						ctx.cb.i32_const(0).local_set(l_proxy_done);
						ctx.cb.i64_const(VAL_UNDEF).local_set(l_proxy_ret);
						ctx.cb.i32_const(0).local_set(l_phops);
						ctx.cb.block(T_VOID).loop_(T_VOID);
						ctx.cb.local_get(l_phops).i32_const(16).op(OP_I32_GE_U).br_if(1);
						ctx.cb
							.local_get(l_t)
							.extract_tag_hi()
							.i32_const(TAG_HI_OBJ)
							.op(OP_I32_NE)
							.br_if(1);
						ctx.cb
							.local_get(l_t)
							.op(OP_I32_WRAP_I64)
							.local_tee(l_pptr)
							.i32_load(0)
							.i32_const(HEAP_TAG_PROXY)
							.op(OP_I32_NE)
							.br_if(1);
						ctx.cb.local_get(l_pptr).i64_load(4).local_set(l_ptarget);
						ctx.cb.local_get(l_pptr).i64_load(12).local_set(l_phandler);
						ctx.cb
							.local_get(l_phandler)
							.i32_const(k_construct as i32)
							.call(self.fn_obj_get)
							.local_set(l_ptrap);
						ctx.cb
							.local_get(l_ptrap)
							.i64_const(VAL_UNDEF)
							.op(OP_I64_EQ)
							.op(OP_I32_EQZ)
							.local_get(l_ptrap)
							.i64_const(VAL_NULL)
							.op(OP_I64_EQ)
							.op(OP_I32_EQZ)
							.op(OP_I32_AND)
							.if_(T_VOID);
						ctx.cb
							.i32_const(HDR_THIS_VAL)
							.i64_load(0)
							.local_set(l_prev_this);
						ctx.cb
							.i32_const(HDR_THIS_VAL)
							.local_get(l_phandler)
							.i64_store(0);
						ctx.cb
							.local_get(l_ptrap)
							.i32_const(3)
							.local_get(l_ptarget)
							.local_get(l_args)
							.local_get(l_nt)
							.i64_const(VAL_UNDEF)
							.i64_const(VAL_UNDEF)
							.i64_const(VAL_UNDEF)
							.call(self.fn_call_closure)
							.local_set(l_proxy_ret);
						ctx.cb
							.i32_const(HDR_THIS_VAL)
							.local_get(l_prev_this)
							.i64_store(0);
						ctx.cb.i32_const(1).local_set(l_proxy_done);
						ctx.cb.br(2);
						ctx.cb.end();
						ctx.cb.local_get(l_ptarget).local_set(l_t);
						ctx.cb
							.local_get(l_phops)
							.i32_const(1)
							.op(OP_I32_ADD)
							.local_set(l_phops);
						ctx.cb.br(0);
						ctx.cb.end().end();
					}
					self.emit_check_exc_void(ctx);
					ctx.cb.local_get(l_proxy_done).if_(T_I64);
					ctx.cb.local_get(l_proxy_ret);
					ctx.cb.else_();
					ctx.block_depth += 1;

					// Unwrap HEAP_TAG_BOUND_CLOSURE on l_t so bound constructors keep `this = l_inst`
					// (via HDR_NEW_FLAG = 1) and wire `__super__` from the target constructor.
					ctx.cb.local_get(l_t).local_set(l_t_unwrapped);
					ctx.cb.i32_const(0).local_set(l_bhops);
					ctx.cb.block(T_VOID).loop_(T_VOID);
					ctx.cb.local_get(l_bhops).i32_const(16).op(OP_I32_GE_U).br_if(1);
					ctx.cb
						.local_get(l_t_unwrapped)
						.extract_tag_hi()
						.i32_const(TAG_HI_CLOSURE)
						.op(OP_I32_NE)
						.br_if(1);
					ctx.cb
						.local_get(l_t_unwrapped)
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
						.local_set(l_t_unwrapped);
					ctx.cb
						.local_get(l_bhops)
						.i32_const(1)
						.op(OP_I32_ADD)
						.local_set(l_bhops);
					ctx.cb.br(0);
					ctx.cb.end().end();

					// Unwrap HEAP_TAG_BOUND_CLOSURE on l_nt for prototype lookup.
					ctx.cb.local_get(l_nt).local_set(l_proto_ctor);
					let l_nhops = ctx.cb.add_local(T_I32);
					ctx.cb.i32_const(0).local_set(l_nhops);
					ctx.cb.block(T_VOID).loop_(T_VOID);
					ctx.cb.local_get(l_nhops).i32_const(16).op(OP_I32_GE_U).br_if(1);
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
					ctx.cb
						.local_get(l_nhops)
						.i32_const(1)
						.op(OP_I32_ADD)
						.local_set(l_nhops);
					ctx.cb.br(0);
					ctx.cb.end().end();

					ctx.cb.i32_const(4).call(self.fn_new_obj).local_set(l_inst);
					let key_proto = self.intern_string("prototype");
					let key_dunder_proto = self.intern_string("__proto__");
					ctx.cb
						.local_get(l_proto_ctor)
						.i32_const(key_proto as i32)
						.call(self.fn_obj_get)
						.local_tee(l_proto)
						.extract_tag_hi()
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_inst)
						.i32_const(key_dunder_proto as i32)
						.local_get(l_proto)
						.call(self.fn_obj_set)
						.op(OP_DROP);
					ctx.cb.end();

					ctx.cb
						.local_get(l_t_unwrapped)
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

					ctx.cb.i32_const(0).local_set(l_len);
					ctx.cb
						.local_get(l_args)
						.extract_tag_hi()
						.i32_const(TAG_HI_ARR)
						.op(OP_I32_EQ)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_args)
						.local_tee(l_arr)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.local_set(l_len);
					ctx.cb
						.local_get(l_len)
						.i32_const(MAX_CLOSURE_ARGS as i32)
						.op(OP_I32_GT_U)
						.if_(T_VOID);
					ctx.cb.i32_const(MAX_CLOSURE_ARGS as i32).local_set(l_len);
					ctx.cb.end();
					for (i, &sl) in slots.iter().enumerate() {
						ctx.cb
							.local_get(l_len)
							.i32_const(i as i32)
							.op(OP_I32_GT_U)
							.if_(T_VOID);
						ctx.cb
							.local_get(l_arr)
							.i32_const(i as i32)
							.op(OP_F64_CONVERT_I32_U)
							.op(OP_I64_REINTERPRET_F64)
							.call(self.fn_arr_get)
							.local_set(sl);
						ctx.cb.end();
					}
					ctx.cb.end();

					// Save/set/restore HDR_NEW_FLAG, HDR_NEW_TARGET, and HDR_THIS_VAL around
					// constructor call so `new.target`, `super()`, and bound ctors work properly.
					ctx.cb
						.i32_const(HDR_NEW_FLAG)
						.i32_load(0)
						.local_set(l_prev_new_flag);
					ctx.cb
						.i32_const(HDR_NEW_TARGET)
						.i64_load(0)
						.local_set(l_prev_new_target);
					ctx.cb
						.i32_const(HDR_THIS_VAL)
						.i64_load(0)
						.local_set(l_prev_this);
					ctx.cb
						.i32_const(HDR_NEW_FLAG)
						.local_get(l_bhops)
						.i32_const(0)
						.op(OP_I32_NE)
						.i32_store(0);
					ctx.cb
						.i32_const(HDR_NEW_TARGET)
						.local_get(l_nt)
						.i64_store(0);
					ctx.cb
						.i32_const(HDR_THIS_VAL)
						.local_get(l_inst)
						.i64_store(0);
					ctx.cb.local_get(l_t).local_get(l_len);
					for sl in slots {
						ctx.cb.local_get(sl);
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
					ctx.cb
						.i32_const(HDR_THIS_VAL)
						.local_get(l_prev_this)
						.i64_store(0);
					self.emit_check_exc_void(ctx);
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
					ctx.block_depth -= 1;
					ctx.cb.end();
					return Ok(Some(ExprRepr::BoxedI64));
				}
				_ => {}
			}
		}

		// Array.from / Array.of
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "Array"
			&& self.resolve_var(ctx.plan_idx, "Array").is_none()
		{
			if prop_name == "from" {
				let mut al = [0u32; 3];
				for (i, slot) in al.iter_mut().enumerate() {
					let l = ctx.cb.add_local(T_I64);
					if let Some(e) = args.get(i).and_then(|a| a.as_expression()) {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.local_set(l);
					*slot = l;
				}
				ctx.cb
					.local_get(al[0])
					.local_get(al[1])
					.local_get(al[2])
					.call(self.fn_arr_from_compat);
				return Ok(Some(ExprRepr::BoxedI64));
			}
			if prop_name == "of" {
				let l_out = ctx.cb.add_local(T_I64);
				ctx.cb
					.i32_const(args.len().max(4) as i32)
					.call(self.fn_new_arr)
					.local_set(l_out);
				for arg in args {
					ctx.cb.local_get(l_out);
					if let Some(e) = arg.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
				ctx.cb.local_get(l_out);
				return Ok(Some(ExprRepr::BoxedI64));
			}
		}

		// String.fromCodePoint / String.raw
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "String"
			&& self.resolve_var(ctx.plan_idx, "String").is_none()
		{
			if prop_name == "fromCodePoint" {
				let l_arr = ctx.cb.add_local(T_I64);
				ctx.cb
					.i32_const(args.len().max(4) as i32)
					.call(self.fn_new_arr)
					.local_set(l_arr);
				for arg in args {
					ctx.cb.local_get(l_arr);
					if let Some(e) = arg.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
				ctx.cb
					.local_get(l_arr)
					.call(self.stdlib.fn_str_from_code_point)
					.box_tag_from_payload(TAG_HI_STR);
				return Ok(Some(ExprRepr::BoxedI64));
			}
			if prop_name == "raw" {
				let l_tmpl = ctx.cb.add_local(T_I64);
				let l_subs = ctx.cb.add_local(T_I64);
				if let Some(e) = args.first().and_then(|a| a.as_expression()) {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l_tmpl);
				ctx.cb
					.i32_const(args.len().max(4) as i32)
					.call(self.fn_new_arr)
					.local_set(l_subs);
				for arg in args.iter().skip(1) {
					ctx.cb.local_get(l_subs);
					if let Some(e) = arg.as_expression() {
						self.emit_expr(e, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.fn_arr_push).op(OP_DROP);
				}
				let str_raw = self.intern_string("raw");
				ctx.cb
					.local_get(l_tmpl)
					.i32_const(str_raw as i32)
					.call(self.fn_obj_get)
					.local_get(l_subs)
					.call(self.stdlib.fn_str_raw)
					.box_tag_from_payload(TAG_HI_STR);
				return Ok(Some(ExprRepr::BoxedI64));
			}
		}

		// Number.* statics
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "Number"
			&& self.resolve_var(ctx.plan_idx, "Number").is_none()
		{
			match prop_name {
				"isFinite" | "isNaN" | "isSafeInteger" => {
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					let fidx = match prop_name {
						"isFinite" => self.stdlib.fn_num_is_finite,
						"isNaN" => self.stdlib.fn_num_is_nan,
						_ => self.stdlib.fn_num_is_safe_integer,
					};
					ctx.cb.call(fidx);
					return Ok(Some(ExprRepr::BoolI32));
				}
				"parseFloat" => {
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.stdlib.fn_parse_float);
					return Ok(Some(ExprRepr::UnboxedF64));
				}
				"parseInt" => {
					let l_a0 = ctx.cb.add_local(T_I64);
					let l_a1 = ctx.cb.add_local(T_I64);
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
						.local_get(l_a0)
						.local_get(l_a1)
						.call(self.stdlib.fn_parse_int);
					return Ok(Some(ExprRepr::UnboxedF64));
				}
				_ => {}
			}
		}

		// Symbol.* statics
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "Symbol"
			&& self.resolve_var(ctx.plan_idx, "Symbol").is_none()
		{
			match prop_name {
				"for" => {
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.stdlib.fn_sym_for);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				"keyFor" => {
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.stdlib.fn_sym_key_for);
					return Ok(Some(ExprRepr::BoxedI64));
				}
				_ => {}
			}
		}

		// Date.* statics
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "Date"
			&& self.resolve_var(ctx.plan_idx, "Date").is_none()
		{
			match prop_name {
				"now" => {
					ctx.cb.call(self.stdlib.fn_date_now);
					return Ok(Some(ExprRepr::UnboxedF64));
				}
				"parse" => {
					if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
						self.emit_expr(a0, ctx)?;
					} else {
						ctx.cb.i64_const(VAL_UNDEF);
					}
					ctx.cb.call(self.stdlib.fn_date_parse_iso);
					return Ok(Some(ExprRepr::UnboxedF64));
				}
				"UTC" => {
					let argc = args.len().min(6);
					let mut als = [0u32; 6];
					for (i, slot) in als.iter_mut().enumerate() {
						let l = ctx.cb.add_local(T_I64);
						if let Some(e) = args.get(i).and_then(|a| a.as_expression()) {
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
					ctx.cb.call(self.stdlib.fn_date_utc);
					return Ok(Some(ExprRepr::UnboxedF64));
				}
				_ => {}
			}
		}

		// Math.* methods
		if let Expression::Identifier(id) = obj_node
			&& id.name.as_str() == "Math"
			&& self.resolve_var(ctx.plan_idx, "Math").is_none()
			&& is_math_method(prop_name)
			&& !args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
		{
			if prop_name == "min" || prop_name == "max" {
				let is_min = prop_name == "min";
				let l_acc = ctx.cb.add_local(T_F64);
				let l_v = ctx.cb.add_local(T_F64);
				ctx.cb
					.f64_const(if is_min {
						f64::INFINITY
					} else {
						f64::NEG_INFINITY
					})
					.local_set(l_acc);
				for arg in args {
					if let Some(e) = arg.as_expression() {
						self.emit_expr_f64(e, ctx)?;
						ctx.cb.local_set(l_v);
						ctx.cb
							.local_get(l_acc)
							.local_get(l_v)
							.op(if is_min { OP_F64_MIN } else { OP_F64_MAX })
							.local_set(l_acc);
					}
				}
				ctx.cb.local_get(l_acc);
				return Ok(Some(ExprRepr::UnboxedF64));
			}
			if prop_name == "hypot" {
				let hptr = self.intern_string("__js_math_hypot2");
				if args.is_empty() {
					ctx.cb.f64_const(0.0);
				} else if args.len() == 1 {
					if let Some(e) = args[0].as_expression() {
						self.emit_expr_f64(e, ctx)?;
					} else {
						ctx.cb.f64_const(f64::NAN);
					}
					ctx.cb.op(OP_F64_ABS);
				} else {
					let l_acc = ctx.cb.add_local(T_F64);
					let l_v = ctx.cb.add_local(T_F64);
					if let Some(e) = args[0].as_expression() {
						self.emit_expr_f64(e, ctx)?;
					} else {
						ctx.cb.f64_const(f64::NAN);
					}
					ctx.cb.local_set(l_acc);
					for arg in args.iter().skip(1) {
						if let Some(e) = arg.as_expression() {
							self.emit_expr_f64(e, ctx)?;
						} else {
							ctx.cb.f64_const(f64::NAN);
						}
						ctx.cb.local_set(l_v);
						ctx.cb
							.i32_const((hptr + 8) as i32)
							.i32_const("__js_math_hypot2".len() as i32)
							.local_get(l_acc)
							.op(OP_I64_REINTERPRET_F64)
							.local_get(l_v)
							.op(OP_I64_REINTERPRET_F64)
							.call(IMP_GLOBAL_CALL)
							.op(OP_F64_REINTERPRET_I64)
							.local_set(l_acc);
					}
					ctx.cb.local_get(l_acc);
				}
				return Ok(Some(ExprRepr::UnboxedF64));
			}
			let l_a = ctx.cb.add_local(T_F64);
			let l_b = ctx.cb.add_local(T_F64);
			if let Some(e) = args.first().and_then(|a| a.as_expression()) {
				self.emit_expr_f64(e, ctx)?;
			} else {
				ctx.cb.f64_const(f64::NAN);
			}
			ctx.cb.local_set(l_a);
			if let Some(e) = args.get(1).and_then(|a| a.as_expression()) {
				self.emit_expr_f64(e, ctx)?;
			} else {
				ctx.cb.f64_const(f64::NAN);
			}
			ctx.cb.local_set(l_b);
			let mut cb = std::mem::replace(&mut ctx.cb, CodeBuilder::new(0));
			self.emit_math_f64_inline(&mut cb, prop_name, l_a, l_b);
			ctx.cb = cb;
			return Ok(Some(ExprRepr::UnboxedF64));
		}

		// Function.prototype.call(thisArg, ...args) / apply(thisArg, argsArr) / bind(thisArg, ...args)
		if prop_name == "call" || prop_name == "apply" || prop_name == "bind" {
			let l_fn = ctx.cb.add_local(T_I64);
			self.emit_expr(obj_node, ctx)?;
			ctx.cb.local_set(l_fn);
			let has_spread = args.iter().any(|a| matches!(a, Argument::SpreadElement(_)));
			if prop_name == "call" && has_spread {
				let l_sarr = ctx.cb.add_local(T_I64);
				let l_slen = ctx.cb.add_local(T_I32);
				let l_si = ctx.cb.add_local(T_I32);
				let l_total = ctx.cb.add_local(T_I32);
				let l_this_arg = ctx.cb.add_local(T_I64);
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
						ctx.cb
							.local_get(l_si)
							.local_get(l_slen)
							.op(OP_I32_GE_U)
							.br_if(1);
						ctx.cb
							.local_get(l_sarr)
							.local_get(l_sp)
							.local_get(l_si)
							.op(OP_F64_CONVERT_I32_U)
							.op(OP_I64_REINTERPRET_F64)
							.call(self.fn_arr_get)
							.call(self.fn_arr_push)
							.op(OP_DROP);
						ctx.cb
							.local_get(l_si)
							.i32_const(1)
							.op(OP_I32_ADD)
							.local_set(l_si);
						ctx.cb.br(0);
						ctx.cb.end().end();
						ctx.cb.end();
					} else if let Some(e) = arg.as_expression() {
						let l_v = ctx.cb.add_local(T_I64);
						self.emit_expr(e, ctx)?;
						ctx.cb.local_set(l_v);
						ctx.cb
							.local_get(l_sarr)
							.local_get(l_v)
							.call(self.fn_arr_push)
							.op(OP_DROP);
					}
				}
				ctx.cb
					.local_get(l_sarr)
					.op(OP_I32_WRAP_I64)
					.i32_load(4)
					.local_set(l_total);
				ctx.cb.i64_const(VAL_UNDEF).local_set(l_this_arg);
				let l_prev_ovf = ctx.cb.add_local(T_I32);
				let l_ovf = ctx.cb.add_local(T_I64);
				let l_oi = ctx.cb.add_local(T_I32);
				let l_cres = ctx.cb.add_local(T_I64);
				ctx.cb.i32_const(0).local_set(l_argc);
				ctx.cb.local_get(l_total).i32_const(0).op(OP_I32_GT_U).if_(T_VOID);
				ctx.cb
					.local_get(l_sarr)
					.f64_const(0.0)
					.op(OP_I64_REINTERPRET_F64)
					.call(self.fn_arr_get)
					.local_set(l_this_arg);
				ctx.cb
					.local_get(l_total)
					.i32_const(1)
					.op(OP_I32_SUB)
					.local_set(l_argc);
				for (i, &sl) in slots.iter().enumerate() {
					ctx.cb
						.local_get(l_argc)
						.i32_const(i as i32)
						.op(OP_I32_GT_U)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_sarr)
						.i32_const((i + 1) as i32)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64)
						.call(self.fn_arr_get)
						.local_set(sl);
					ctx.cb.end();
				}
				ctx.cb.end();
				ctx.cb
					.local_get(l_fn)
					.extract_tag_hi()
					.i32_const(TAG_HI_CLOSURE)
					.op(OP_I32_EQ)
					.if_(T_I64);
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
					.i32_const(1)
					.op(OP_I32_ADD)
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
				ctx.cb
					.i32_const(HDR_THIS_VAL)
					.local_get(l_this_arg)
					.i64_store(0);
				ctx.cb.local_get(l_fn).local_get(l_argc);
				for sl in slots {
					ctx.cb.local_get(sl);
				}
				ctx.cb.call(self.fn_call_closure).local_set(l_cres);
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_prev_ovf)
					.i32_store(0);
				ctx.cb.local_get(l_cres);
				ctx.block_depth += 1;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
				ctx.cb.else_();
				let key_ptr = self.intern_string("call");
				ctx.cb
					.local_get(l_fn)
					.i32_const(key_ptr as i32)
					.call(self.fn_obj_get)
					.local_set(ctx.l_tmp_i64_a);
				ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_fn).i64_store(0);
				ctx.cb.local_get(ctx.l_tmp_i64_a).local_get(l_total);
				ctx.cb.local_get(l_this_arg);
				for sl in slots.iter().take(MAX_CLOSURE_ARGS - 1) {
					ctx.cb.local_get(*sl);
				}
				ctx.cb.call(self.fn_call_closure);
				ctx.block_depth += 1;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
				ctx.cb.end();
				return Ok(Some(ExprRepr::BoxedI64));
			}
			let l_this_arg = ctx.cb.add_local(T_I64);
			if let Some(a0) = args.first().and_then(|a| a.as_expression()) {
				self.emit_expr(a0, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l_this_arg);
			let mut extra_locals = Vec::new();
			let max_extra = if prop_name == "call" {
				usize::MAX
			} else {
				MAX_CLOSURE_ARGS
			};
			for arg in args.iter().skip(1).take(max_extra) {
				let l = ctx.cb.add_local(T_I64);
				if let Some(e) = arg.as_expression() {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.local_set(l);
				extra_locals.push(l);
			}
			ctx.cb
				.local_get(l_fn)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_I64);
			if prop_name == "bind" {
				let bound_table_idx = self.compiler_table_base + CW_MATH_BASE + MATH_METHODS.len() as u32;
				let l_benv = ctx.cb.add_local(T_I32);
				ctx.cb
					.i32_const((24 + MAX_CLOSURE_ARGS * 8) as i32)
					.call(self.fn_alloc)
					.local_set(l_benv);
				ctx.cb.local_get(l_benv).local_get(l_fn).i64_store(0);
				ctx.cb.local_get(l_benv).local_get(l_this_arg).i64_store(8);
				ctx.cb
					.local_get(l_benv)
					.i32_const(extra_locals.len() as i32)
					.i32_store(16);
				for (i, &el) in extra_locals.iter().enumerate() {
					ctx.cb
						.local_get(l_benv)
						.local_get(el)
						.i64_store((24 + i * 8) as u32);
				}
				let l_bclos = ctx.cb.add_local(T_I64);
				ctx.cb
					.i32_const(bound_table_idx as i32)
					.local_get(l_benv)
					.call(self.fn_new_closure)
					.local_tee(l_bclos)
					.op(OP_I32_WRAP_I64)
					.i32_const(HEAP_TAG_BOUND_CLOSURE)
					.i32_store(0);
				ctx.cb.local_get(l_bclos);
			} else {
				ctx.cb
					.i32_const(HDR_THIS_VAL)
					.local_get(l_this_arg)
					.i64_store(0);
				if prop_name == "call" {
					if extra_locals.len() > MAX_CLOSURE_ARGS {
						let l_prev_ovf = ctx.cb.add_local(T_I32);
						let l_ovf = ctx.cb.add_local(T_I64);
						let l_cres = ctx.cb.add_local(T_I64);
						ctx.cb
							.i32_const(HDR_OVERFLOW_ARGS)
							.i32_load(0)
							.local_set(l_prev_ovf);
						ctx.cb
							.i32_const((extra_locals.len() - MAX_CLOSURE_ARGS) as i32)
							.call(self.fn_new_arr)
							.local_set(l_ovf);
						for &el in &extra_locals[MAX_CLOSURE_ARGS..] {
							ctx.cb
								.local_get(l_ovf)
								.local_get(el)
								.call(self.fn_arr_push)
								.op(OP_DROP);
						}
						ctx.cb
							.i32_const(HDR_OVERFLOW_ARGS)
							.local_get(l_ovf)
							.op(OP_I32_WRAP_I64)
							.i32_store(0);
						ctx.cb
							.local_get(l_fn)
							.i32_const(extra_locals.len() as i32);
						for &el in &extra_locals[..MAX_CLOSURE_ARGS] {
							ctx.cb.local_get(el);
						}
						ctx.cb.call(self.fn_call_closure).local_set(l_cres);
						ctx.cb
							.i32_const(HDR_OVERFLOW_ARGS)
							.local_get(l_prev_ovf)
							.i32_store(0);
						ctx.cb.local_get(l_cres);
						ctx.block_depth += 1;
						self.emit_check_exc_i64(ctx);
						ctx.block_depth -= 1;
					} else {
						ctx.cb
							.local_get(l_fn)
							.i32_const(extra_locals.len() as i32);
						for i in 0..MAX_CLOSURE_ARGS {
							if i < extra_locals.len() {
								ctx.cb.local_get(extra_locals[i]);
							} else {
								ctx.cb.i64_const(VAL_UNDEF);
							}
						}
						ctx.cb.call(self.fn_call_closure);
						ctx.block_depth += 1;
						self.emit_check_exc_i64(ctx);
						ctx.block_depth -= 1;
					}
				} else {
				let l_arr = ctx.cb.add_local(T_I64);
				let l_len = ctx.cb.add_local(T_I32);
				let l_prev_ovf = ctx.cb.add_local(T_I32);
				let l_ovf = ctx.cb.add_local(T_I64);
				let l_oi = ctx.cb.add_local(T_I32);
				let l_res = ctx.cb.add_local(T_I64);
				let mut slots = [0u32; MAX_CLOSURE_ARGS];
				for slot in &mut slots {
					let l = ctx.cb.add_local(T_I64);
					ctx.cb.i64_const(VAL_UNDEF).local_set(l);
					*slot = l;
				}
				ctx.cb.i32_const(0).local_set(l_len);
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.i32_load(0)
					.local_set(l_prev_ovf);
				if let Some(&l_arg1) = extra_locals.first() {
					let l_atag = ctx.cb.add_local(T_I32);
					let l_f = ctx.cb.add_local(T_F64);
					ctx.cb.local_get(l_arg1).local_set(l_arr);
					ctx.cb.local_get(l_arg1).extract_tag_hi().local_tee(l_atag);
					ctx.cb.i32_const(TAG_HI_ARR).op(OP_I32_EQ).if_(T_VOID);
					ctx.cb
						.local_get(l_arg1)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.local_set(l_len);
					ctx.cb.else_();
					ctx.cb
						.local_get(l_atag)
						.i32_const(TAG_HI_OBJ)
						.op(OP_I32_EQ)
						.local_get(l_atag)
						.i32_const(TAG_HI_TA)
						.op(OP_I32_EQ)
						.op(OP_I32_OR)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_arg1)
						.i32_const(self.str_length as i32)
						.call(self.fn_obj_get)
						.call(self.fn_to_f64)
						.local_tee(l_f);
					ctx.cb
						.local_get(l_f)
						.op(OP_F64_EQ)
						.local_get(l_f)
						.f64_const(0.0)
						.op(OP_F64_GT)
						.op(OP_I32_AND)
						.if_(T_VOID);
					ctx.cb.local_get(l_f).f64_const(65536.0).op(OP_F64_GT).if_(T_VOID);
					ctx.cb.i32_const(65536).local_set(l_len);
					ctx.cb.else_();
					ctx.cb.local_get(l_f).op(OP_I32_TRUNC_F64_S).local_set(l_len);
					ctx.cb.end();
					ctx.cb.end();
					ctx.cb.end();
					ctx.cb.end();
					ctx.cb.local_get(l_len).i32_const(0).op(OP_I32_GT_S).if_(T_VOID);
					for (i, &sl) in slots.iter().enumerate() {
						ctx.cb
							.local_get(l_len)
							.i32_const(i as i32)
							.op(OP_I32_GT_U)
							.if_(T_VOID);
						ctx.cb
							.local_get(l_arr)
							.i32_const(i as i32)
							.op(OP_F64_CONVERT_I32_U)
							.op(OP_I64_REINTERPRET_F64)
							.call(self.fn_arr_get)
							.local_set(sl);
						ctx.cb.end();
					}
					ctx.cb
						.local_get(l_len)
						.i32_const(MAX_CLOSURE_ARGS as i32)
						.op(OP_I32_GT_U)
						.if_(T_VOID);
					ctx.cb
						.local_get(l_len)
						.i32_const(MAX_CLOSURE_ARGS as i32)
						.op(OP_I32_SUB)
						.call(self.fn_new_arr)
						.local_set(l_ovf);
					ctx.cb.i32_const(MAX_CLOSURE_ARGS as i32).local_set(l_oi);
					ctx.cb.block(T_VOID).loop_(T_VOID);
					ctx.cb.local_get(l_oi).local_get(l_len).op(OP_I32_GE_U).br_if(1);
					ctx.cb
						.local_get(l_ovf)
						.local_get(l_arr)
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
					ctx.cb.end();
				}
				ctx.cb.local_get(l_fn).local_get(l_len);
				for sl in slots {
					ctx.cb.local_get(sl);
				}
				ctx.cb.call(self.fn_call_closure).local_set(l_res);
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_prev_ovf)
					.i32_store(0);
				ctx.cb.local_get(l_res);
				ctx.block_depth += 1;
				self.emit_check_exc_i64(ctx);
				ctx.block_depth -= 1;
			}
			}
			ctx.cb.else_();
			let key_ptr = self.intern_string(prop_name);
			let l_callee = ctx.cb.add_local(T_I64);
			ctx.cb
				.local_get(l_fn)
				.i32_const(key_ptr as i32)
				.call(self.fn_obj_get)
				.local_set(l_callee);
			ctx.cb.i32_const(HDR_THIS_VAL).local_get(l_fn).i64_store(0);
			ctx.cb
				.local_get(l_callee)
				.i32_const(args.len().min(MAX_CLOSURE_ARGS) as i32);
			if !args.is_empty() {
				ctx.cb.local_get(l_this_arg);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			for i in 0..(MAX_CLOSURE_ARGS - 1) {
				if i < extra_locals.len() {
					ctx.cb.local_get(extra_locals[i]);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
			}
			ctx.cb.call(self.fn_call_closure);
			ctx.block_depth += 1;
			self.emit_check_exc_i64(ctx);
			ctx.block_depth -= 1;
			ctx.cb.end();
			return Ok(Some(ExprRepr::BoxedI64));
		}

		// Wave 2 prototype method dispatch (Array, String, Number, TypedArray, Object.prototype)
		let is_w2_method = matches!(
			prop_name,
			"map" | "filter"
				| "every" | "some"
				| "find" | "findIndex"
				| "findLast" | "findLastIndex"
				| "reduce" | "reduceRight"
				| "includes" | "at"
				| "shift" | "unshift"
				| "reverse" | "fill"
				| "copyWithin" | "concat"
				| "splice" | "flat"
				| "flatMap" | "sort"
				| "trim" | "trimStart"
				| "trimEnd" | "charAt"
				| "codePointAt" | "padStart"
				| "padEnd" | "repeat"
				| "replaceAll" | "search"
				| "substring" | "substr"
				| "matchAll" | "localeCompare"
				| "toFixed" | "toPrecision"
				| "toExponential" | "toString" | "hasOwnProperty"
				| "propertyIsEnumerable" | "valueOf"
				| "forEach" | "indexOf"
				| "lastIndexOf"
		);
		if !is_w2_method
			|| args.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
			|| (prop_name != "concat" && args.len() > MAX_CLOSURE_ARGS)
		{
			return Ok(None);
		}
		// Leave Map/Set forEach untouched by handing off when receiver could be Map/Set.
		let l_recv = ctx.cb.add_local(T_I64);
		self.emit_expr(obj_node, ctx)?;
		ctx.cb.local_set(l_recv);
		let argc = args.len().min(MAX_CLOSURE_ARGS);
		let mut arg_locals = Vec::with_capacity(argc);
		for arg in args.iter().take(argc) {
			let l = ctx.cb.add_local(T_I64);
			if let Some(e) = arg.as_expression() {
				self.emit_expr(e, ctx)?;
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb.local_set(l);
			arg_locals.push(l);
		}
		let l_concat_extra = if prop_name == "concat" && args.len() > argc {
			let l_ex = ctx.cb.add_local(T_I64);
			ctx.cb
				.i32_const((args.len() - argc) as i32)
				.call(self.fn_new_arr)
				.local_set(l_ex);
			for arg in args.iter().skip(argc) {
				ctx.cb.local_get(l_ex);
				if let Some(e) = arg.as_expression() {
					self.emit_expr(e, ctx)?;
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.call(self.fn_arr_push).op(OP_DROP);
			}
			Some(l_ex)
		} else {
			for arg in args.iter().skip(argc) {
				if let Some(e) = arg.as_expression() {
					self.emit_expr(e, ctx)?;
					ctx.cb.op(OP_DROP);
				}
			}
			None
		};
		let l_a0 = arg_locals.first().copied();
		let l_a1 = arg_locals.get(1).copied();
		let l_a2 = arg_locals.get(2).copied();
		let ea = |cb: &mut CodeBuilder, l: Option<u32>| {
			if let Some(idx) = l {
				cb.local_get(idx);
			} else {
				cb.i64_const(VAL_UNDEF);
			}
		};

		let mut branch_depth = 0u32;

		// Array branch
		if matches!(
			prop_name,
			"map" | "filter"
				| "forEach" | "every"
				| "some" | "find"
				| "findIndex" | "findLast"
				| "findLastIndex" | "reduce"
				| "reduceRight" | "includes"
				| "indexOf" | "lastIndexOf"
				| "at" | "shift"
				| "unshift" | "reverse"
				| "fill" | "copyWithin"
				| "concat" | "splice"
				| "flat" | "flatMap"
				| "sort" | "toString"
		) {
			ctx.cb
				.local_get(l_recv)
				.extract_tag_hi()
				.i32_const(TAG_HI_ARR)
				.op(OP_I32_EQ)
				.if_(T_I64);
			branch_depth += 1;
			match prop_name {
				"map" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_arr_map);
				}
				"filter" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_arr_filter);
				}
				"forEach" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_arr_foreach);
					ctx.cb.i64_const(VAL_UNDEF);
				}
				"every" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_arr_every)
						.box_tag_from_payload(TAG_HI_BOOL);
				}
				"some" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_arr_some)
						.box_tag_from_payload(TAG_HI_BOOL);
				}
				"find" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_arr_find);
				}
				"findIndex" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_arr_find_index)
						.op(OP_F64_CONVERT_I32_S)
						.op(OP_I64_REINTERPRET_F64);
				}
				"findLast" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_arr_find_last);
				}
				"findLastIndex" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_arr_find_last_index)
						.op(OP_F64_CONVERT_I32_S)
						.op(OP_I64_REINTERPRET_F64);
				}
				"reduce" | "reduceRight" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.i32_const(if args.len() >= 2 { 1 } else { 0 });
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(if prop_name == "reduce" {
						self.stdlib.fn_arr_reduce
					} else {
						self.stdlib.fn_arr_reduce_right
					});
				}
				"includes" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_arr_includes)
						.box_tag_from_payload(TAG_HI_BOOL);
				}
				"indexOf" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_arr_index_of)
						.op(OP_F64_CONVERT_I32_S)
						.op(OP_I64_REINTERPRET_F64);
				}
				"lastIndexOf" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.i32_const(if args.len() >= 2 { 1 } else { 0 });
					ctx.cb
						.call(self.stdlib.fn_arr_last_index_of)
						.op(OP_F64_CONVERT_I32_S)
						.op(OP_I64_REINTERPRET_F64);
				}
				"at" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.call(self.stdlib.fn_arr_at);
				}
				"shift" => {
					ctx.cb.local_get(l_recv).call(self.stdlib.fn_arr_shift);
				}
				"unshift" => {
					let l_len = ctx.cb.add_local(T_I32);
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.i32_load(4)
						.local_set(l_len);
					for &al in arg_locals.iter().rev() {
						ctx.cb
							.local_get(l_recv)
							.local_get(al)
							.call(self.stdlib.fn_arr_unshift_one)
							.local_set(l_len);
					}
					ctx.cb
						.local_get(l_len)
						.op(OP_F64_CONVERT_I32_U)
						.op(OP_I64_REINTERPRET_F64);
				}
				"reverse" => {
					ctx.cb.local_get(l_recv).call(self.stdlib.fn_arr_reverse);
				}
				"fill" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ea(&mut ctx.cb, l_a2);
					ctx.cb.call(self.stdlib.fn_arr_fill);
				}
				"copyWithin" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ea(&mut ctx.cb, l_a2);
					ctx.cb.call(self.stdlib.fn_arr_copy_within);
				}
				"concat" => {
					let l_out = ctx.cb.add_local(T_I64);
					ctx.cb
						.i32_const(8)
						.call(self.fn_new_arr)
						.local_get(l_recv)
						.call(self.stdlib.fn_arr_concat_one)
						.local_set(l_out);
					for &al in &arg_locals {
						ctx.cb
							.local_get(l_out)
							.local_get(al)
							.call(self.stdlib.fn_arr_concat_one)
							.local_set(l_out);
					}
					if let Some(l_extra) = l_concat_extra {
						let l_items = ctx.cb.add_local(T_I32);
						let l_elen = ctx.cb.add_local(T_I32);
						let l_ei = ctx.cb.add_local(T_I32);
						ctx.cb
							.local_get(l_extra)
							.op(OP_I32_WRAP_I64)
							.i32_load(4)
							.local_set(l_elen);
						ctx.cb
							.local_get(l_extra)
							.op(OP_I32_WRAP_I64)
							.i32_load(12)
							.local_set(l_items);
						ctx.cb.i32_const(0).local_set(l_ei);
						ctx.cb.block(T_VOID).loop_(T_VOID);
						ctx.cb
							.local_get(l_ei)
							.local_get(l_elen)
							.op(OP_I32_GE_U)
							.br_if(1);
						ctx.cb
							.local_get(l_out)
							.local_get(l_items)
							.local_get(l_ei)
							.i32_const(3)
							.op(OP_I32_SHL)
							.op(OP_I32_ADD)
							.i64_load(0)
							.call(self.stdlib.fn_arr_concat_one)
							.local_set(l_out);
						ctx.cb
							.local_get(l_ei)
							.i32_const(1)
							.op(OP_I32_ADD)
							.local_set(l_ei);
						ctx.cb.br(0);
						ctx.cb.end().end();
					}
					ctx.cb.local_get(l_out);
				}
				"splice" => {
					let l_ins = ctx.cb.add_local(T_I64);
					ctx.cb.i32_const(4).call(self.fn_new_arr).local_set(l_ins);
					for &al in arg_locals.iter().skip(2) {
						ctx.cb
							.local_get(l_ins)
							.local_get(al)
							.call(self.fn_arr_push)
							.op(OP_DROP);
					}
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.i32_const(if args.len() >= 2 { 1 } else { 0 })
						.local_get(l_ins)
						.call(self.stdlib.fn_arr_splice);
				}
				"flat" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.call(self.stdlib.fn_arr_flat);
				}
				"flatMap" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_arr_flat_map);
				}
				"sort" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.call(self.stdlib.fn_arr_sort);
				}
				_ => {
					ctx.cb
						.local_get(l_recv)
						.i64_const(VAL_UNDEF)
						.call(self.stdlib.fn_arr_join)
						.box_tag_from_payload(TAG_HI_STR);
				}
			}
			ctx.cb.else_();
		}

		// String branch
		if matches!(
			prop_name,
			"trim" | "trimStart"
				| "trimEnd" | "includes"
				| "charAt" | "codePointAt"
				| "padStart" | "padEnd"
				| "repeat" | "replaceAll"
				| "search" | "substring"
				| "substr" | "at"
				| "matchAll" | "localeCompare"
				| "indexOf" | "lastIndexOf"
				| "concat" | "toString"
		) {
			ctx.cb
				.local_get(l_recv)
				.extract_tag_hi()
				.i32_const(TAG_HI_STR)
				.op(OP_I32_EQ)
				.if_(T_I64);
			branch_depth += 1;
			match prop_name {
				"trim" | "trimStart" | "trimEnd" => {
					let mode = match prop_name {
						"trimStart" => 1,
						"trimEnd" => 2,
						_ => 0,
					};
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.i32_const(mode)
						.call(self.stdlib.fn_str_trim)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"includes" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_str_includes)
						.box_tag_from_payload(TAG_HI_BOOL);
				}
				"charAt" => {
					let l_ch = ctx.cb.add_local(T_I64);
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb
						.call(self.fn_str_at_fast)
						.local_tee(l_ch)
						.i64_const(VAL_UNDEF)
						.op(OP_I64_EQ)
						.if_(T_I64);
					ctx.cb
						.i32_const(self.str_empty as i32)
						.box_tag_from_payload(TAG_HI_STR);
					ctx.cb.else_();
					ctx.cb.local_get(l_ch);
					ctx.cb.end();
				}
				"codePointAt" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.call(self.stdlib.fn_str_code_point_at);
				}
				"padStart" | "padEnd" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.i32_const(if prop_name == "padEnd" { 1 } else { 0 })
						.call(self.stdlib.fn_str_pad)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"repeat" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb
						.call(self.stdlib.fn_str_repeat)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"replaceAll" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_str_replace_all)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"search" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb
						.call(self.stdlib.fn_str_search)
						.op(OP_F64_CONVERT_I32_S)
						.op(OP_I64_REINTERPRET_F64);
				}
				"substring" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_str_substring)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"substr" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_str_substr)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"at" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.call(self.stdlib.fn_str_at);
				}
				"matchAll" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.call(self.stdlib.fn_str_match_all);
				}
				"localeCompare" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb
						.call(self.stdlib.fn_str_locale_compare)
						.op(OP_F64_CONVERT_I32_S)
						.op(OP_I64_REINTERPRET_F64);
				}
				"concat" => {
					let l_carr = ctx.cb.add_local(T_I64);
					ctx.cb
						.i32_const(args.len().max(1) as i32)
						.call(self.fn_new_arr)
						.local_set(l_carr);
					for &al in &arg_locals {
						ctx.cb
							.local_get(l_carr)
							.local_get(al)
							.call(self.fn_arr_push)
							.op(OP_DROP);
					}
					if let Some(l_extra) = l_concat_extra {
						let l_items = ctx.cb.add_local(T_I32);
						let l_elen = ctx.cb.add_local(T_I32);
						let l_ei = ctx.cb.add_local(T_I32);
						ctx.cb
							.local_get(l_extra)
							.op(OP_I32_WRAP_I64)
							.i32_load(4)
							.local_set(l_elen);
						ctx.cb
							.local_get(l_extra)
							.op(OP_I32_WRAP_I64)
							.i32_load(12)
							.local_set(l_items);
						ctx.cb.i32_const(0).local_set(l_ei);
						ctx.cb.block(T_VOID).loop_(T_VOID);
						ctx.cb
							.local_get(l_ei)
							.local_get(l_elen)
							.op(OP_I32_GE_U)
							.br_if(1);
						ctx.cb
							.local_get(l_carr)
							.local_get(l_items)
							.local_get(l_ei)
							.i32_const(3)
							.op(OP_I32_SHL)
							.op(OP_I32_ADD)
							.i64_load(0)
							.call(self.fn_arr_push)
							.op(OP_DROP);
						ctx.cb
							.local_get(l_ei)
							.i32_const(1)
							.op(OP_I32_ADD)
							.local_set(l_ei);
						ctx.cb.br(0);
						ctx.cb.end().end();
					}
					ctx.cb
						.local_get(l_recv)
						.op(OP_I32_WRAP_I64)
						.local_get(l_carr)
						.call(self.stdlib.fn_str_concat_arr)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"indexOf" | "lastIndexOf" => {
					ctx.cb.local_get(l_recv).op(OP_I32_WRAP_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.call(self.fn_to_str);
					ea(&mut ctx.cb, l_a1);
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
					ctx.cb.local_get(l_recv);
				}
			}
			ctx.cb.else_();
		}

		// TypedArray branch
		if matches!(
			prop_name,
			"fill" | "copyWithin" | "indexOf" | "includes" | "at" | "forEach" | "map" | "filter" | "reduce"
		) {
			ctx.cb
				.local_get(l_recv)
				.extract_tag_hi()
				.i32_const(TAG_HI_TA)
				.op(OP_I32_EQ)
				.if_(T_I64);
			branch_depth += 1;
			match prop_name {
				"fill" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ea(&mut ctx.cb, l_a2);
					ctx.cb.call(self.stdlib.fn_ta_fill);
				}
				"copyWithin" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ea(&mut ctx.cb, l_a2);
					ctx.cb.call(self.stdlib.fn_ta_copy_within);
				}
				"indexOf" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_ta_index_of)
						.op(OP_F64_CONVERT_I32_S)
						.op(OP_I64_REINTERPRET_F64);
				}
				"includes" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb
						.call(self.stdlib.fn_ta_includes)
						.box_tag_from_payload(TAG_HI_BOOL);
				}
				"at" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.call(self.stdlib.fn_ta_at);
				}
				"forEach" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_ta_foreach);
					ctx.cb.i64_const(VAL_UNDEF);
				}
				"map" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_ta_map);
				}
				"filter" => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_ta_filter);
				}
				_ => {
					ctx.cb.local_get(l_recv);
					ea(&mut ctx.cb, l_a0);
					ctx.cb.i32_const(if args.len() >= 2 { 1 } else { 0 });
					ea(&mut ctx.cb, l_a1);
					ctx.cb.call(self.stdlib.fn_ta_reduce);
				}
			}
			ctx.cb.else_();
		}

		// Number branch: toFixed, toPrecision, toExponential, valueOf, toString(radix?)
		if matches!(
			prop_name,
			"toFixed" | "toPrecision" | "toExponential" | "valueOf" | "toString"
		) {
			let l_tag = ctx.cb.add_local(T_I32);
			ctx.cb.local_get(l_recv).extract_tag_hi().local_set(l_tag);
			ctx.cb
				.local_get(l_tag)
				.i32_const(TAG_HI_UNDEF)
				.op(OP_I32_LT_U)
				.local_get(l_tag)
				.i32_const(TAG_HI_TA)
				.op(OP_I32_GT_U)
				.op(OP_I32_OR)
				.if_(T_I64);
			branch_depth += 1;
			match prop_name {
				"toFixed" => {
					ctx.cb.local_get(l_recv).op(OP_F64_REINTERPRET_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb
						.call(self.stdlib.fn_num_to_fixed)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"toPrecision" => {
					ctx.cb.local_get(l_recv).op(OP_F64_REINTERPRET_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb
						.call(self.stdlib.fn_num_to_precision)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"toExponential" => {
					ctx.cb.local_get(l_recv).op(OP_F64_REINTERPRET_I64);
					ea(&mut ctx.cb, l_a0);
					ctx.cb
						.call(self.stdlib.fn_num_to_exponential)
						.box_tag_from_payload(TAG_HI_STR);
				}
				"valueOf" => {
					ctx.cb.local_get(l_recv);
				}
				_ => {
					if args.is_empty() {
						ctx.cb
							.local_get(l_recv)
							.op(OP_F64_REINTERPRET_I64)
							.call(self.fn_f64_to_str)
							.box_tag_from_payload(TAG_HI_STR);
					} else {
						ea(&mut ctx.cb, l_a0);
						ctx.cb
							.i64_const(VAL_UNDEF)
							.op(OP_I64_EQ)
							.if_(T_I64);
						ctx.cb
							.local_get(l_recv)
							.op(OP_F64_REINTERPRET_I64)
							.call(self.fn_f64_to_str)
							.box_tag_from_payload(TAG_HI_STR);
						ctx.cb.else_();
						ctx.cb.local_get(l_recv).op(OP_F64_REINTERPRET_I64);
						ea(&mut ctx.cb, l_a0);
						ctx.cb
							.call(self.stdlib.fn_num_to_radix_str)
							.box_tag_from_payload(TAG_HI_STR);
						ctx.cb.end();
					}
				}
			}
			ctx.cb.else_();
		}

		// Date.prototype.toString and Symbol.prototype.toString
		if prop_name == "toString" {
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
				.i32_const(HEAP_TAG_DATE)
				.op(OP_I32_EQ)
				.local_get(l_htag)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.op(OP_I32_OR);
			ctx.cb.else_().i32_const(0).end();
			ctx.cb.if_(T_I64);
			branch_depth += 1;
			ctx.cb
				.local_get(l_htag)
				.i32_const(HEAP_TAG_SYMBOL)
				.op(OP_I32_EQ)
				.if_(T_I64);
			ctx.cb
				.local_get(l_recv)
				.op(OP_I32_WRAP_I64)
				.call(self.stdlib.fn_sym_to_str)
				.box_tag_from_payload(TAG_HI_STR);
			ctx.cb.else_();
			ctx.cb
				.local_get(l_recv)
				.op(OP_I32_WRAP_I64)
				.call(self.stdlib.fn_date_to_string)
				.box_tag_from_payload(TAG_HI_STR);
			ctx.cb.end();
			ctx.cb.else_();
			// BigInt.prototype.toString(radix?) / Boolean.prototype.toString()
			ctx.cb
				.local_get(l_recv)
				.extract_tag_hi()
				.i32_const(TAG_HI_BIGINT)
				.op(OP_I32_EQ)
				.if_(T_I64);
			branch_depth += 1;
			if arg_locals.is_empty() {
				ctx.cb
					.local_get(l_recv)
					.call(self.fn_to_str)
					.box_tag_from_payload(TAG_HI_STR);
			} else {
				let l_r = ctx.cb.add_local(T_I32);
				let l_bi = ctx.cb.add_local(T_I64);
				let l_cnt = ctx.cb.add_local(T_I32);
				let l_out = ctx.cb.add_local(T_I32);
				let l_idx = ctx.cb.add_local(T_I32);
				let l_dig = ctx.cb.add_local(T_I32);
				ctx.cb.i32_const(10).local_set(l_r);
				ctx.cb
					.local_get(arg_locals[0])
					.extract_tag_hi()
					.i32_const(TAG_HI_UNDEF)
					.op(OP_I32_NE)
					.if_(T_VOID);
				ctx.cb
					.local_get(arg_locals[0])
					.call(self.fn_to_f64)
					.call(self.fn_f64_to_i32)
					.local_set(l_r);
				ctx.cb.end();
				ctx.cb
					.local_get(l_r)
					.i32_const(2)
					.op(OP_I32_LT_S)
					.local_get(l_r)
					.i32_const(36)
					.op(OP_I32_GT_S)
					.op(OP_I32_OR)
					.if_(T_VOID);
				ctx.cb.i32_const(10).local_set(l_r);
				ctx.cb.end();
				ctx.cb
					.local_get(l_recv)
					.op(OP_I32_WRAP_I64)
					.i64_load(8)
					.local_set(l_bi);
				ctx.cb.i32_const(0).local_set(l_cnt);
				ctx.cb.local_get(l_bi).op(OP_I64_EQZ).if_(T_VOID);
				ctx.cb
					.i32_const(SCRATCH_BUF_OFFSET)
					.i32_const(48)
					.i32_store8(0);
				ctx.cb.i32_const(1).local_set(l_cnt);
				ctx.cb.else_();
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.cb.local_get(l_bi).op(OP_I64_EQZ).br_if(1);
				ctx.cb
					.local_get(l_bi)
					.local_get(l_r)
					.op(OP_I64_EXTEND_I32_U)
					.op(OP_I64_REM_U)
					.op(OP_I32_WRAP_I64)
					.local_tee(l_dig);
				ctx.cb.i32_const(10).op(OP_I32_LT_U).if_(T_I32);
				ctx.cb.local_get(l_dig).i32_const(48).op(OP_I32_ADD);
				ctx.cb.else_();
				ctx.cb.local_get(l_dig).i32_const(87).op(OP_I32_ADD);
				ctx.cb.end();
				ctx.cb.local_set(l_dig);
				ctx.cb
					.i32_const(SCRATCH_BUF_OFFSET)
					.local_get(l_cnt)
					.op(OP_I32_ADD)
					.local_get(l_dig)
					.i32_store8(0);
				ctx.cb
					.local_get(l_bi)
					.local_get(l_r)
					.op(OP_I64_EXTEND_I32_U)
					.op(OP_I64_DIV_U)
					.local_set(l_bi);
				ctx.cb.local_get(l_cnt).i32_const(1).op(OP_I32_ADD).local_set(l_cnt);
				ctx.cb.br(0);
				ctx.cb.end().end();
				ctx.cb.end();
				ctx.cb
					.local_get(l_cnt)
					.i32_const(8)
					.op(OP_I32_ADD)
					.call(self.fn_alloc)
					.local_tee(l_out);
				ctx.cb.i32_const(HEAP_TAG_STR).i32_store(0);
				ctx.cb.local_get(l_out).local_get(l_cnt).i32_store(4);
				ctx.cb.i32_const(0).local_set(l_idx);
				ctx.cb.block(T_VOID).loop_(T_VOID);
				ctx.cb.local_get(l_idx).local_get(l_cnt).op(OP_I32_GE_U).br_if(1);
				ctx.cb
					.local_get(l_out)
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
				ctx.cb.local_get(l_idx).i32_const(1).op(OP_I32_ADD).local_set(l_idx);
				ctx.cb.br(0);
				ctx.cb.end().end();
				ctx.cb.local_get(l_out).box_tag_from_payload(TAG_HI_STR);
			}
			ctx.cb.else_();
			ctx.cb
				.local_get(l_recv)
				.extract_tag_hi()
				.i32_const(TAG_HI_BOOL)
				.op(OP_I32_EQ)
				.if_(T_I64);
			branch_depth += 1;
			ctx.cb
				.local_get(l_recv)
				.call(self.fn_to_str)
				.box_tag_from_payload(TAG_HI_STR);
			ctx.cb.else_();
		}

		// Map / Set forEach fallback so we never regress Map/Set.forEach
		if prop_name == "forEach" {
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
				.op(OP_I32_EQ)
				.local_get(l_htag)
				.i32_const(HEAP_TAG_SET)
				.op(OP_I32_EQ)
				.op(OP_I32_OR);
			ctx.cb.else_().i32_const(0).end();
			ctx.cb.if_(T_I64);
			branch_depth += 1;
			ctx.cb
				.local_get(l_htag)
				.i32_const(HEAP_TAG_MAP)
				.op(OP_I32_EQ)
				.if_(T_I64);
			ctx.cb.local_get(l_recv);
			ea(&mut ctx.cb, l_a0);
			ea(&mut ctx.cb, l_a1);
			ctx.cb
				.call(self.stdlib.fn_map_foreach)
				.i64_const(VAL_UNDEF);
			ctx.cb.else_();
			ctx.cb.local_get(l_recv);
			ea(&mut ctx.cb, l_a0);
			ea(&mut ctx.cb, l_a1);
			ctx.cb
				.call(self.stdlib.fn_set_foreach)
				.i64_const(VAL_UNDEF);
			ctx.cb.end();
			ctx.cb.else_();
		}

		// Final fallback: lookup property on receiver / prototype chain and call closure.
		let key_ptr = self.intern_string(prop_name);
		let l_fn = ctx.cb.add_local(T_I64);
		ctx.cb
			.local_get(l_recv)
			.i32_const(key_ptr as i32)
			.call(self.fn_obj_get)
			.local_set(l_fn);
		if prop_name == "hasOwnProperty" || prop_name == "propertyIsEnumerable" {
			ctx.cb
				.local_get(l_fn)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_I64);
			ctx.cb
				.i32_const(HDR_THIS_VAL)
				.local_get(l_recv)
				.i64_store(0);
			ctx.cb.local_get(l_fn).i32_const(argc as i32);
			for i in 0..MAX_CLOSURE_ARGS {
				if i < argc {
					ctx.cb.local_get(arg_locals[i]);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
			}
			ctx.cb.call(self.fn_call_closure);
			ctx.block_depth += (branch_depth + 1) as u32;
			self.emit_check_exc_i64(ctx);
			ctx.block_depth -= (branch_depth + 1) as u32;
			ctx.cb.else_();
			ctx.cb.local_get(l_recv);
			ea(&mut ctx.cb, l_a0);
			ctx.cb
				.call(self.stdlib.fn_to_prop_key)
				.call(self.fn_obj_has_own)
				.box_tag_from_payload(TAG_HI_BOOL);
			ctx.cb.end();
		} else {
			ctx.cb
				.i32_const(HDR_THIS_VAL)
				.local_get(l_recv)
				.i64_store(0);
			let l_saved_ovf: Option<u32> = if let Some(l_ex) = l_concat_extra {
				let l_prev = ctx.cb.add_local(T_I32);
				ctx.cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_prev);
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_ex)
					.op(OP_I32_WRAP_I64)
					.i32_store(0);
				Some(l_prev)
			} else {
				None
			};
			ctx.cb.local_get(l_fn).i32_const(args.len() as i32);
			for i in 0..MAX_CLOSURE_ARGS {
				if i < argc {
					ctx.cb.local_get(arg_locals[i]);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
			}
			ctx.cb.call(self.fn_call_closure);
			if let Some(l_prev) = l_saved_ovf {
				let l_fb_res = ctx.cb.add_local(T_I64);
				ctx.cb.local_set(l_fb_res);
				ctx.cb
					.i32_const(HDR_OVERFLOW_ARGS)
					.local_get(l_prev)
					.i32_store(0);
				ctx.cb.local_get(l_fb_res);
			}
			ctx.block_depth += branch_depth as u32;
			self.emit_check_exc_i64(ctx);
			ctx.block_depth -= branch_depth as u32;
		}
		for _ in 0..branch_depth {
			ctx.cb.end();
		}
		Ok(Some(ExprRepr::BoxedI64))
	}
}
