//! Async function (`async function`, `async () =>`, `async` methods) and
//! generator (`function*`, `*method()`, `async function*`, `yield`, `yield*`,
//! `for await`) state-machine lowering and runtime helpers for `js2wasm`.
//!
//! Each async or generator `FunctionPlan` is compiled into two WASM functions
//! sharing the uniform closure signature `(env: i32, argc: i32, a0..a5: i64) -> i64`:
//! 1. **Entry function** (at `plan.table_idx`): allocates a heap `HEAP_TAG_ENV`
//!    (never arena-allocated, no unboxed slot promotion), binds parameters and
//!    hoisted functions, allocates a heap `CoroFrame`, and:
//!    - For `async`: allocates the returned `HEAP_TAG_PROMISE`, runs the step
//!      function synchronously up to the first `await` or completion, and returns
//!      the promise.
//!    - For `function*`: constructs the generator object (`{ next, return, throw,
//!      @@iterator }`) in `SUSPENDED_START` state without running the body yet.
//!    - For `async function*`: constructs the async generator object (`{ next,
//!      return, throw, @@asyncIterator }`) in `SUSPENDED_START` state.
//! 2. **Step function** (at `step_table_idx`): takes `frame_ptr: i32` in param 0,
//!    dispatches on `frame.state_id` inside a structured `loop`, suspends onto
//!    the Promise microtask queue (`fn_promise_then`) for `await` or returns
//!    `{ value, done }` for `yield`, and settles the promise or generator on
//!    return or uncaught exception.

use std::collections::HashMap;

use oxc::span::GetSpan;

use super::*;

// ---------------------------------------------------------------------------
// CoroFrame Heap Layout & Constants
// ---------------------------------------------------------------------------

pub(crate) const HEAP_TAG_CORO: i32 = 16;

const CORO_FLAG_ASYNC: i32 = 1;
const CORO_FLAG_GEN: i32 = 2;

const CORO_STATUS_SUSPENDED_START: i32 = 0;
const CORO_STATUS_EXECUTING: i32 = 1;
const CORO_STATUS_SUSPENDED_YIELD: i32 = 2;
const CORO_STATUS_COMPLETED: i32 = 3;

const RESUME_MODE_NORMAL: i32 = 0;
const RESUME_MODE_RETURN: i32 = 1;
const RESUME_MODE_THROW: i32 = 2;

const PENDING_NONE: i32 = 0;
const PENDING_RETURN: i32 = 1;
const PENDING_THROW: i32 = 2;

// Byte offsets inside a CoroFrame heap object (header = 96 bytes, temps start at 96)
const OFF_TAG: u32 = 0;
const OFF_FLAGS: u32 = 4;
const OFF_STATE_ID: u32 = 8;
const OFF_STATUS: u32 = 12;
const OFF_STEP_TABLE_IDX: u32 = 16;
const OFF_ENV_PTR: u32 = 20;
const OFF_THIS_VAL: u32 = 24;
const OFF_RESULT_PROMISE: u32 = 32;
const OFF_SENT_VAL: u32 = 40;
const OFF_RESUME_MODE: u32 = 48;
const OFF_PENDING_MODE: u32 = 52;
const OFF_PENDING_VAL: u32 = 56;
const OFF_EXC_VAL: u32 = 64;
const OFF_GEN_OBJ: u32 = 72;
const OFF_TEMP_COUNT: u32 = 80;
const OFF_STEP_PROMISE: u32 = 88;
pub(crate) const CORO_FRAME_HEADER_BYTES: u32 = 96;

// Table wrapper offsets relative to `Compiler::async_gen_table_base`
pub(crate) const ASYNC_GEN_WRAP_ASYNC_FULFILL: u32 = 0;
pub(crate) const ASYNC_GEN_WRAP_ASYNC_REJECT: u32 = 1;
pub(crate) const ASYNC_GEN_WRAP_GEN_NEXT: u32 = 2;
pub(crate) const ASYNC_GEN_WRAP_GEN_RETURN: u32 = 3;
pub(crate) const ASYNC_GEN_WRAP_GEN_THROW: u32 = 4;
pub(crate) const ASYNC_GEN_WRAP_GEN_ITER: u32 = 5;
pub(crate) const ASYNC_GEN_WRAP_AGEN_NEXT: u32 = 6;
pub(crate) const ASYNC_GEN_WRAP_AGEN_RETURN: u32 = 7;
pub(crate) const ASYNC_GEN_WRAP_AGEN_THROW: u32 = 8;
pub(crate) const ASYNC_GEN_WRAP_COUNT: u32 = 9;

#[derive(Default)]
pub(crate) struct AsyncGenIds {
	pub(crate) fn_make_iter_result: u32,
	pub(crate) fn_gen_make_obj: u32,
	pub(crate) fn_async_gen_make_obj: u32,
	pub(crate) fn_async_await_suspend: u32,
	pub(crate) fn_get_iterator: u32,
	pub(crate) fn_get_async_iterator: u32,
	pub(crate) fn_iter_step: u32,
	pub(crate) fn_to_iter_array_ext: u32,
	pub(crate) str_return: u32,
	pub(crate) str_throw: u32,
	pub(crate) str_sym_iterator: u32,
	pub(crate) str_sym_async_iterator: u32,
}

// ---------------------------------------------------------------------------
// Suspension Point Detection (pure AST walk, does not enter nested functions)
// ---------------------------------------------------------------------------

pub(crate) fn expr_has_suspend(expr: &Expression<'_>) -> bool {
	match expr {
		Expression::AwaitExpression(_) | Expression::YieldExpression(_) => true,
		Expression::FunctionExpression(_)
		| Expression::ArrowFunctionExpression(_)
		| Expression::ClassExpression(_) => false,
		Expression::ParenthesizedExpression(p) => expr_has_suspend(&p.expression),
		Expression::UnaryExpression(u) => expr_has_suspend(&u.argument),
		Expression::BinaryExpression(b) => {
			expr_has_suspend(&b.left) || expr_has_suspend(&b.right)
		}
		Expression::LogicalExpression(l) => {
			expr_has_suspend(&l.left) || expr_has_suspend(&l.right)
		}
		Expression::ConditionalExpression(c) => {
			expr_has_suspend(&c.test)
				|| expr_has_suspend(&c.consequent)
				|| expr_has_suspend(&c.alternate)
		}
		Expression::AssignmentExpression(a) => {
			let left_has = match &a.left {
				AssignmentTarget::StaticMemberExpression(m) => expr_has_suspend(&m.object),
				AssignmentTarget::ComputedMemberExpression(m) => {
					expr_has_suspend(&m.object) || expr_has_suspend(&m.expression)
				}
				_ => false,
			};
			left_has || expr_has_suspend(&a.right)
		}
		Expression::SequenceExpression(s) => s.expressions.iter().any(expr_has_suspend),
		Expression::CallExpression(c) => {
			expr_has_suspend(&c.callee)
				|| c.arguments
					.iter()
					.any(|a| a.as_expression().is_some_and(expr_has_suspend))
		}
		Expression::NewExpression(n) => {
			expr_has_suspend(&n.callee)
				|| n.arguments
					.iter()
					.any(|a| a.as_expression().is_some_and(expr_has_suspend))
		}
		Expression::StaticMemberExpression(m) => expr_has_suspend(&m.object),
		Expression::ComputedMemberExpression(m) => {
			expr_has_suspend(&m.object) || expr_has_suspend(&m.expression)
		}
		Expression::ArrayExpression(a) => a.elements.iter().any(|el| match el {
			ArrayExpressionElement::SpreadElement(sp) => expr_has_suspend(&sp.argument),
			other => other.as_expression().is_some_and(expr_has_suspend),
		}),
		Expression::ObjectExpression(o) => o.properties.iter().any(|p| match p {
			ObjectPropertyKind::SpreadProperty(sp) => expr_has_suspend(&sp.argument),
			ObjectPropertyKind::ObjectProperty(prop) => {
				(prop.computed && prop.key.as_expression().is_some_and(expr_has_suspend))
					|| expr_has_suspend(&prop.value)
			}
		}),
		Expression::TemplateLiteral(t) => t.expressions.iter().any(expr_has_suspend),
		Expression::TaggedTemplateExpression(t) => {
			expr_has_suspend(&t.tag) || t.quasi.expressions.iter().any(expr_has_suspend)
		}
		Expression::ChainExpression(ch) => match &ch.expression {
			ChainElement::CallExpression(c) => {
				expr_has_suspend(&c.callee)
					|| c.arguments
						.iter()
						.any(|a| a.as_expression().is_some_and(expr_has_suspend))
			}
			ChainElement::StaticMemberExpression(m) => expr_has_suspend(&m.object),
			ChainElement::ComputedMemberExpression(m) => {
				expr_has_suspend(&m.object) || expr_has_suspend(&m.expression)
			}
			_ => false,
		},
		Expression::UpdateExpression(u) => match &u.argument {
			SimpleAssignmentTarget::StaticMemberExpression(m) => expr_has_suspend(&m.object),
			SimpleAssignmentTarget::ComputedMemberExpression(m) => {
				expr_has_suspend(&m.object) || expr_has_suspend(&m.expression)
			}
			_ => false,
		},
		_ => false,
	}
}

pub(super) fn stmts_have_suspend(stmts: &[Statement<'_>]) -> bool {
	stmts.iter().any(stmt_has_suspend)
}

pub(crate) fn stmt_has_suspend(stmt: &Statement<'_>) -> bool {
	match stmt {
		Statement::FunctionDeclaration(_) | Statement::ClassDeclaration(_) => false,
		Statement::BlockStatement(b) => b.body.iter().any(stmt_has_suspend),
		Statement::ExpressionStatement(e) => expr_has_suspend(&e.expression),
		Statement::VariableDeclaration(v) => v
			.declarations
			.iter()
			.any(|d| d.init.as_ref().is_some_and(expr_has_suspend)),
		Statement::ReturnStatement(r) => r.argument.as_ref().is_some_and(expr_has_suspend),
		Statement::ThrowStatement(t) => expr_has_suspend(&t.argument),
		Statement::IfStatement(i) => {
			expr_has_suspend(&i.test)
				|| stmt_has_suspend(&i.consequent)
				|| i.alternate.as_ref().is_some_and(|a| stmt_has_suspend(a))
		}
		Statement::WhileStatement(w) => expr_has_suspend(&w.test) || stmt_has_suspend(&w.body),
		Statement::DoWhileStatement(d) => {
			stmt_has_suspend(&d.body) || expr_has_suspend(&d.test)
		}
		Statement::ForStatement(f) => {
			let init_has = match &f.init {
				Some(ForStatementInit::VariableDeclaration(v)) => v
					.declarations
					.iter()
					.any(|d| d.init.as_ref().is_some_and(expr_has_suspend)),
				Some(other) => other.as_expression().is_some_and(expr_has_suspend),
				None => false,
			};
			init_has
				|| f.test.as_ref().is_some_and(expr_has_suspend)
				|| f.update.as_ref().is_some_and(expr_has_suspend)
				|| stmt_has_suspend(&f.body)
		}
		Statement::ForOfStatement(fo) => {
			fo.r#await || expr_has_suspend(&fo.right) || stmt_has_suspend(&fo.body)
		}
		Statement::ForInStatement(fi) => {
			expr_has_suspend(&fi.right) || stmt_has_suspend(&fi.body)
		}
		Statement::TryStatement(tr) => {
			tr.block.body.iter().any(stmt_has_suspend)
				|| tr
					.handler
					.as_ref()
					.is_some_and(|h| h.body.body.iter().any(stmt_has_suspend))
				|| tr
					.finalizer
					.as_ref()
					.is_some_and(|f| f.body.iter().any(stmt_has_suspend))
		}
		Statement::SwitchStatement(sw) => {
			expr_has_suspend(&sw.discriminant)
				|| sw.cases.iter().any(|c| {
					c.test.as_ref().is_some_and(expr_has_suspend)
						|| c.consequent.iter().any(stmt_has_suspend)
				})
		}
		Statement::LabeledStatement(ls) => stmt_has_suspend(&ls.body),
		Statement::WithStatement(w) => {
			expr_has_suspend(&w.object) || stmt_has_suspend(&w.body)
		}
		_ => false,
	}
}

// ---------------------------------------------------------------------------
// Flat State-Machine CFG IR
// ---------------------------------------------------------------------------

type StateId = u32;

struct BasicBlock<'a> {
	ops: Vec<StateOp<'a>>,
	term: Terminator<'a>,
	catch_target: Option<StateId>,
	finally_target: Option<StateId>,
	coro_renames: Vec<(String, String)>,
}

enum StateOp<'a> {
	/// Run a suspension-free statement via `Compiler::emit_stmt`.
	SyncStmt(&'a Statement<'a>),
	/// Evaluate an expression (with optional ANF temp overrides) and store in `temp[dst]`.
	EvalExpr {
		expr: &'a Expression<'a>,
		overrides: Vec<((u32, u32), u32)>,
		dst_temp: Option<u32>,
	},
	/// Bind `temp[src_temp]` into a JS `BindingPattern`.
	BindTempToPattern {
		pat: &'a BindingPattern<'a>,
		src_temp: u32,
	},
	/// Assign `temp[val_temp]` to an `AssignmentTarget` (with optional overrides for member exprs).
	AssignTempToTarget {
		target: &'a AssignmentTarget<'a>,
		val_temp: u32,
	},
	/// Copy `temp[src]` into `temp[dst]`.
	CopyTemp { src: u32, dst: u32 },
	/// Store `VAL_UNDEF` into `temp[dst]`.
	SetTempUndef(u32),
	/// Check `frame.resume_mode` on entry after suspension (handles THROW and RETURN).
	CheckResumeMode,
	/// Store `frame.sent_val` into `temp[dst]`.
	TakeSentToTemp(u32),
	/// Bind caught exception `frame.exc_val` into catch parameter (if any).
	BindCatchParam(Option<&'a BindingPattern<'a>>),
	/// Execute a synchronous catch clause (no await/yield inside) with its LexScope active.
	ExecSyncCatch(&'a CatchClause<'a>),
	/// Set `frame.pending_mode` and `frame.pending_val`.
	SetPending { mode: i32, val_temp: Option<u32> },
	/// Get sync iterator from `temp[src_temp]` into `temp[dst_temp]`.
	GetIterator { src_temp: u32, dst_temp: u32 },
	/// Get async iterator from `temp[src_temp]` into `temp[dst_temp]`.
	GetAsyncIterator { src_temp: u32, dst_temp: u32 },
	/// Call `iter.next()` on `temp[iter_temp]`, store result in `temp[res_temp]`.
	IterNext { iter_temp: u32, res_temp: u32 },
	/// Extract `.value` property from `temp[obj_temp]` into `temp[dst_temp]`.
	GetPropValue { obj_temp: u32, dst_temp: u32 },
	/// Bind `for..of` / `for await..of` loop left target from `temp[elem_temp]`.
	BindForOfLeft {
		left: &'a ForStatementLeft<'a>,
		elem_temp: u32,
	},
	/// Compare `temp[disc_temp] === expr` (strict eq) and store truthy bool in `temp[dst_temp]`.
	StrictEqTempExpr {
		disc_temp: u32,
		expr: &'a Expression<'a>,
		overrides: Vec<((u32, u32), u32)>,
		dst_temp: u32,
	},
}

enum Terminator<'a> {
	/// Unconditional transition to `target`.
	Jump(StateId),
	/// Evaluate `cond` (with overrides) and branch on truthiness.
	BranchExpr {
		cond: &'a Expression<'a>,
		overrides: Vec<((u32, u32), u32)>,
		then_bb: StateId,
		else_bb: StateId,
	},
	/// Branch on truthiness of `temp[temp_slot]`.
	BranchTemp {
		temp_slot: u32,
		then_bb: StateId,
		else_bb: StateId,
	},
	/// Branch on truthiness of `temp[res_temp].done`.
	BranchIterDone {
		res_temp: u32,
		done_bb: StateId,
		more_bb: StateId,
	},
	/// Async `await`: suspend on `temp[val_temp]`, resume at `resume_bb`.
	Await {
		val_temp: u32,
		resume_bb: StateId,
	},
	/// Generator `yield`: yield `temp[val_temp]`, resume at `resume_bb`.
	Yield {
		val_temp: u32,
		resume_bb: StateId,
	},
	/// Generator `yield*`: delegate to `temp[iter_temp]`, store final value in
	/// `dst_temp` (if `Some`), and jump to `done_bb` when inner iterator completes.
	YieldDelegate {
		iter_temp: u32,
		dst_temp: Option<u32>,
		self_bb: StateId,
		done_bb: StateId,
	},
	/// Complete function with `temp[val_temp]` (or `VAL_UNDEF` if `None`).
	Return(Option<u32>),
	/// Throw `temp[val_temp]`.
	Throw(u32),
	/// End of a `finally` block: dispatch pending return/throw or continue to `normal_bb`.
	FinallyExit {
		normal_bb: StateId,
		outer_catch: Option<StateId>,
		outer_finally: Option<StateId>,
	},
}

#[derive(Clone, Copy)]
struct CfgLoopTargets {
	break_bb: StateId,
	continue_bb: StateId,
}

#[derive(Clone, Copy)]
struct CfgTryTargets {
	catch_bb: Option<StateId>,
	finally_bb: Option<StateId>,
}

struct CfgBuilder<'a, 'b> {
	blocks: Vec<BasicBlock<'a>>,
	cur_bb: StateId,
	temp_count: u32,
	is_async: bool,
	is_generator: bool,
	loops: Vec<CfgLoopTargets>,
	trys: Vec<CfgTryTargets>,
	coro_loop_renames: &'b HashMap<(u32, u32), Vec<(String, String)>>,
	active_renames: Vec<(String, String)>,
}

impl<'a, 'b> CfgBuilder<'a, 'b> {
	fn new(
		is_async: bool,
		is_generator: bool,
		coro_loop_renames: &'b HashMap<(u32, u32), Vec<(String, String)>>,
	) -> Self {
		let mut b = Self {
			blocks: Vec::new(),
			cur_bb: 0,
			temp_count: 0,
			is_async,
			is_generator,
			loops: Vec::new(),
			trys: Vec::new(),
			coro_loop_renames,
			active_renames: Vec::new(),
		};
		b.cur_bb = b.new_block();
		b
	}

	fn push_loop_renames(&mut self, span: (u32, u32)) -> usize {
		let prev_len = self.active_renames.len();
		if let Some(renames) = self.coro_loop_renames.get(&span) {
			self.active_renames.extend(renames.iter().cloned());
		}
		prev_len
	}

	fn pop_loop_renames(&mut self, prev_len: usize) {
		self.active_renames.truncate(prev_len);
	}

	/// Starts a block whose statements see the renames of `span`'s scope.
	fn enter_scope(&mut self, span: oxc::span::Span) -> Option<usize> {
		let key = (span.start, span.end);
		if !self.coro_loop_renames.contains_key(&key) {
			return None;
		}
		let prev = self.push_loop_renames(key);
		if self.blocks[self.cur_bb as usize].ops.is_empty() {
			self.blocks[self.cur_bb as usize].coro_renames = self.active_renames.clone();
		} else {
			let bb = self.new_block();
			self.set_term(Terminator::Jump(bb));
			self.switch_to(bb);
		}
		Some(prev)
	}

	fn exit_scope(&mut self, prev: Option<usize>) {
		if let Some(prev) = prev {
			self.pop_loop_renames(prev);
			if self.blocks[self.cur_bb as usize].ops.is_empty() {
				self.blocks[self.cur_bb as usize].coro_renames = self.active_renames.clone();
			} else {
				let bb = self.new_block();
				self.set_term(Terminator::Jump(bb));
				self.switch_to(bb);
			}
		}
	}

	fn active_catch(&self) -> Option<StateId> {
		self.trys.iter().rev().find_map(|t| t.catch_bb)
	}

	fn active_finally(&self) -> Option<StateId> {
		self.trys.iter().rev().find_map(|t| t.finally_bb)
	}

	fn new_block(&mut self) -> StateId {
		let id = self.blocks.len() as StateId;
		self.blocks.push(BasicBlock {
			ops: Vec::new(),
			term: Terminator::Return(None),
			catch_target: self.active_catch(),
			finally_target: self.active_finally(),
			coro_renames: self.active_renames.clone(),
		});
		id
	}

	fn alloc_temp(&mut self) -> u32 {
		let idx = self.temp_count;
		self.temp_count += 1;
		idx
	}

	fn push_op(&mut self, op: StateOp<'a>) {
		self.blocks[self.cur_bb as usize].ops.push(op);
	}

	fn set_term(&mut self, term: Terminator<'a>) {
		self.blocks[self.cur_bb as usize].term = term;
	}

	fn switch_to(&mut self, bb: StateId) {
		self.cur_bb = bb;
		self.blocks[bb as usize].catch_target = self.active_catch();
		self.blocks[bb as usize].finally_target = self.active_finally();
		self.blocks[bb as usize].coro_renames = self.active_renames.clone();
	}

	fn lower_stmts(&mut self, stmts: &'a [Statement<'a>]) {
		if !self.active_renames.is_empty() {
			for stmt in stmts {
				if matches!(stmt, Statement::FunctionDeclaration(_)) {
					self.push_op(StateOp::SyncStmt(stmt));
				}
			}
		}
		for stmt in stmts {
			if !matches!(stmt, Statement::FunctionDeclaration(_)) {
				self.lower_stmt(stmt);
			}
		}
	}

	fn lower_stmt(&mut self, stmt: &'a Statement<'a>) {
		// Fast path: if the statement has no suspension points AND is not a
		// return/break/continue inside a flattened try/finally or loop, emit directly.
		if !stmt_has_suspend(stmt) && !matches!(stmt, Statement::TryStatement(_)) {
			match stmt {
				Statement::ReturnStatement(r) => {
					self.lower_return(r);
					return;
				}
				Statement::BreakStatement(_) if !self.loops.is_empty() => {
					let target = self.loops.last().unwrap().break_bb;
					self.set_term(Terminator::Jump(target));
					let dead = self.new_block();
					self.switch_to(dead);
					return;
				}
				Statement::ContinueStatement(_) if !self.loops.is_empty() => {
					let target = self.loops.last().unwrap().continue_bb;
					self.set_term(Terminator::Jump(target));
					let dead = self.new_block();
					self.switch_to(dead);
					return;
				}
				Statement::ThrowStatement(t) => {
					let v = self.alloc_temp();
					self.push_op(StateOp::EvalExpr {
						expr: &t.argument,
						overrides: Vec::new(),
						dst_temp: Some(v),
					});
					self.set_term(Terminator::Throw(v));
					let dead = self.new_block();
					self.switch_to(dead);
					return;
				}
				Statement::BlockStatement(b) if !self.loops.is_empty() || !self.trys.is_empty() => {
					let prev = self.enter_scope(b.span);
					self.lower_stmts(&b.body);
					self.exit_scope(prev);
					return;
				}
				Statement::IfStatement(i) if !self.loops.is_empty() || !self.trys.is_empty() => {
					// Flatten if-statement when inside a flattened loop/try so return/break/continue inside works.
					self.lower_if(i);
					return;
				}
				_ => {
					self.push_op(StateOp::SyncStmt(stmt));
					return;
				}
			}
		}

		match stmt {
			Statement::BlockStatement(b) => {
				let prev = self.enter_scope(b.span);
				self.lower_stmts(&b.body);
				self.exit_scope(prev);
			}
			Statement::ExpressionStatement(e) => {
				self.lower_expr_discard(&e.expression);
			}
			Statement::VariableDeclaration(decl) => {
				for d in &decl.declarations {
					let Some(init) = &d.init else {
						continue;
					};
					let val_t = self.lower_expr_to_temp(init);
					self.push_op(StateOp::BindTempToPattern {
						pat: &d.id,
						src_temp: val_t,
					});
				}
			}
			Statement::ReturnStatement(r) => self.lower_return(r),
			Statement::ThrowStatement(t) => {
				let v = self.lower_expr_to_temp(&t.argument);
				self.set_term(Terminator::Throw(v));
				let dead = self.new_block();
				self.switch_to(dead);
			}
			Statement::IfStatement(i) => self.lower_if(i),
			Statement::WhileStatement(w) => {
				let head_bb = self.new_block();
				let body_bb = self.new_block();
				let after_bb = self.new_block();
				self.set_term(Terminator::Jump(head_bb));

				self.switch_to(head_bb);
				let (cond_expr, overrides) = self.lower_subexprs_anf(&w.test);
				self.set_term(Terminator::BranchExpr {
					cond: cond_expr,
					overrides,
					then_bb: body_bb,
					else_bb: after_bb,
				});

				self.switch_to(body_bb);
				self.loops.push(CfgLoopTargets {
					break_bb: after_bb,
					continue_bb: head_bb,
				});
				self.lower_stmt(&w.body);
				self.loops.pop();
				self.set_term(Terminator::Jump(head_bb));

				self.switch_to(after_bb);
			}
			Statement::DoWhileStatement(d) => {
				let body_bb = self.new_block();
				let test_bb = self.new_block();
				let after_bb = self.new_block();
				self.set_term(Terminator::Jump(body_bb));

				self.switch_to(body_bb);
				self.loops.push(CfgLoopTargets {
					break_bb: after_bb,
					continue_bb: test_bb,
				});
				self.lower_stmt(&d.body);
				self.loops.pop();
				self.set_term(Terminator::Jump(test_bb));

				self.switch_to(test_bb);
				let (cond_expr, overrides) = self.lower_subexprs_anf(&d.test);
				self.set_term(Terminator::BranchExpr {
					cond: cond_expr,
					overrides,
					then_bb: body_bb,
					else_bb: after_bb,
				});

				self.switch_to(after_bb);
			}
			Statement::ForStatement(f) => {
				let prev_renames_len = if self
					.coro_loop_renames
					.contains_key(&(f.span.start, f.span.end))
				{
					let init_bb = self.new_block();
					self.set_term(Terminator::Jump(init_bb));
					let prev = self.push_loop_renames((f.span.start, f.span.end));
					self.switch_to(init_bb);
					Some(prev)
				} else {
					None
				};
				if let Some(init) = &f.init {
					match init {
						ForStatementInit::VariableDeclaration(v) => {
							for d in &v.declarations {
								if let Some(init_e) = &d.init {
									let t = self.lower_expr_to_temp(init_e);
									self.push_op(StateOp::BindTempToPattern {
										pat: &d.id,
										src_temp: t,
									});
								}
							}
						}
						other => {
							if let Some(e) = other.as_expression() {
								self.lower_expr_discard(e);
							}
						}
					}
				}
				let test_bb = self.new_block();
				let body_bb = self.new_block();
				let update_bb = self.new_block();
				let after_bb = self.new_block();
				self.set_term(Terminator::Jump(test_bb));

				self.switch_to(test_bb);
				if let Some(test) = &f.test {
					let (cond_expr, overrides) = self.lower_subexprs_anf(test);
					self.set_term(Terminator::BranchExpr {
						cond: cond_expr,
						overrides,
						then_bb: body_bb,
						else_bb: after_bb,
					});
				} else {
					self.set_term(Terminator::Jump(body_bb));
				}

				self.switch_to(body_bb);
				self.loops.push(CfgLoopTargets {
					break_bb: after_bb,
					continue_bb: update_bb,
				});
				self.lower_stmt(&f.body);
				self.loops.pop();
				self.set_term(Terminator::Jump(update_bb));

				self.switch_to(update_bb);
				if let Some(update) = &f.update {
					self.lower_expr_discard(update);
				}
				self.set_term(Terminator::Jump(test_bb));

				if let Some(prev) = prev_renames_len {
					self.pop_loop_renames(prev);
				}
				self.switch_to(after_bb);
			}
			Statement::ForOfStatement(fo) => {
				let right_t = self.lower_expr_to_temp(&fo.right);
				let iter_t = self.alloc_temp();
				let res_t = self.alloc_temp();
				let elem_t = self.alloc_temp();

				if fo.r#await {
					self.push_op(StateOp::GetAsyncIterator {
						src_temp: right_t,
						dst_temp: iter_t,
					});
				} else {
					self.push_op(StateOp::GetIterator {
						src_temp: right_t,
						dst_temp: iter_t,
					});
				}

				let head_bb = self.new_block();
				let body_bb = self.new_block();
				let after_bb = self.new_block();
				self.set_term(Terminator::Jump(head_bb));

				self.switch_to(head_bb);
				self.push_op(StateOp::IterNext {
					iter_temp: iter_t,
					res_temp: res_t,
				});
				if fo.r#await {
					let after_await_bb = self.new_block();
					self.set_term(Terminator::Await {
						val_temp: res_t,
						resume_bb: after_await_bb,
					});
					self.switch_to(after_await_bb);
					self.push_op(StateOp::CheckResumeMode);
					self.push_op(StateOp::TakeSentToTemp(res_t));
				}
				self.set_term(Terminator::BranchIterDone {
					res_temp: res_t,
					done_bb: after_bb,
					more_bb: body_bb,
				});

				let prev_renames_len = self.push_loop_renames((fo.span.start, fo.span.end));
				self.switch_to(body_bb);
				self.push_op(StateOp::GetPropValue {
					obj_temp: res_t,
					dst_temp: elem_t,
				});
				self.push_op(StateOp::BindForOfLeft {
					left: &fo.left,
					elem_temp: elem_t,
				});
				self.loops.push(CfgLoopTargets {
					break_bb: after_bb,
					continue_bb: head_bb,
				});
				self.lower_stmt(&fo.body);
				self.loops.pop();
				self.set_term(Terminator::Jump(head_bb));
				self.pop_loop_renames(prev_renames_len);

				self.switch_to(after_bb);
			}
			Statement::TryStatement(tr) => {
				let outer_catch = self.active_catch();
				let outer_finally = self.active_finally();

				let try_bb = self.new_block();
				let catch_bb = tr.handler.as_ref().map(|_| self.new_block());
				let finally_bb = tr.finalizer.as_ref().map(|_| self.new_block());
				let after_bb = self.new_block();

				self.set_term(Terminator::Jump(try_bb));

				// Lower try body
				self.trys.push(CfgTryTargets {
					catch_bb,
					finally_bb,
				});
				self.switch_to(try_bb);
				let prev_sc = self.enter_scope(tr.block.span);
				self.lower_stmts(&tr.block.body);
				self.exit_scope(prev_sc);
				let try_normal_target = finally_bb.unwrap_or(after_bb);
				self.set_term(Terminator::Jump(try_normal_target));
				self.trys.pop();

				// Lower catch handler (if any); exceptions inside catch go to finally (if any) or outer
				if let (Some(handler), Some(c_bb)) = (&tr.handler, catch_bb) {
					if finally_bb.is_some() {
						self.trys.push(CfgTryTargets {
							catch_bb: None,
							finally_bb,
						});
					}
					self.switch_to(c_bb);
					if !stmts_have_suspend(&handler.body.body) {
						self.push_op(StateOp::ExecSyncCatch(handler));
					} else {
						let prev_sc = self.enter_scope(handler.body.span);
						self.push_op(StateOp::BindCatchParam(
							handler.param.as_ref().map(|p| &p.pattern),
						));
						self.lower_stmts(&handler.body.body);
						self.exit_scope(prev_sc);
					}
					self.set_term(Terminator::Jump(finally_bb.unwrap_or(after_bb)));
					if finally_bb.is_some() {
						self.trys.pop();
					}
				}

				// Lower finally block (if any)
				if let (Some(fin), Some(f_bb)) = (&tr.finalizer, finally_bb) {
					self.switch_to(f_bb);
					let prev_sc = self.enter_scope(fin.span);
					self.lower_stmts(&fin.body);
					self.exit_scope(prev_sc);
					self.set_term(Terminator::FinallyExit {
						normal_bb: after_bb,
						outer_catch,
						outer_finally,
					});
				}

				self.switch_to(after_bb);
			}
			Statement::SwitchStatement(sw) => {
				let disc_t = self.lower_expr_to_temp(&sw.discriminant);
				let after_bb = self.new_block();
				let case_bbs: Vec<StateId> = (0..sw.cases.len()).map(|_| self.new_block()).collect();
				let mut default_bb = after_bb;
				let mut test_bbs: Vec<StateId> = Vec::new();

				for (i, c) in sw.cases.iter().enumerate() {
					if c.test.is_none() {
						default_bb = case_bbs[i];
					} else {
						test_bbs.push(self.new_block());
					}
				}

				if let Some(&first_test) = test_bbs.first() {
					self.set_term(Terminator::Jump(first_test));
				} else {
					self.set_term(Terminator::Jump(default_bb));
				}

				let mut ti = 0usize;
				for (i, c) in sw.cases.iter().enumerate() {
					if let Some(test_expr) = &c.test {
						let cur_tbb = test_bbs[ti];
						let next_tbb = test_bbs.get(ti + 1).copied().unwrap_or(default_bb);
						ti += 1;
						self.switch_to(cur_tbb);
						let (e, overrides) = self.lower_subexprs_anf(test_expr);
						let eq_t = self.alloc_temp();
						self.push_op(StateOp::StrictEqTempExpr {
							disc_temp: disc_t,
							expr: e,
							overrides,
							dst_temp: eq_t,
						});
						self.set_term(Terminator::BranchTemp {
							temp_slot: eq_t,
							then_bb: case_bbs[i],
							else_bb: next_tbb,
						});
					}
				}

				self.loops.push(CfgLoopTargets {
					break_bb: after_bb,
					continue_bb: self
						.loops
						.last()
						.map(|l| l.continue_bb)
						.unwrap_or(after_bb),
				});
				let sw_renames = self.coro_loop_renames.get(&(sw.span.start, sw.span.end)).cloned();
				let sw_prev = self.active_renames.len();
				if let Some(r) = sw_renames {
					self.active_renames.extend(r);
				}
				for (i, c) in sw.cases.iter().enumerate() {
					self.switch_to(case_bbs[i]);
					self.lower_stmts(&c.consequent);
					let fallthrough = case_bbs.get(i + 1).copied().unwrap_or(after_bb);
					self.set_term(Terminator::Jump(fallthrough));
				}
				self.pop_loop_renames(sw_prev);
				self.loops.pop();
				self.switch_to(after_bb);
			}
			Statement::LabeledStatement(ls) => self.lower_stmt(&ls.body),
			_ => self.push_op(StateOp::SyncStmt(stmt)),
		}
	}

	fn lower_if(&mut self, i: &'a IfStatement<'a>) {
		let (cond_expr, overrides) = self.lower_subexprs_anf(&i.test);
		let then_bb = self.new_block();
		let else_bb = self.new_block();
		let after_bb = self.new_block();
		self.set_term(Terminator::BranchExpr {
			cond: cond_expr,
			overrides,
			then_bb,
			else_bb: if i.alternate.is_some() {
				else_bb
			} else {
				after_bb
			},
		});

		self.switch_to(then_bb);
		self.lower_stmt(&i.consequent);
		self.set_term(Terminator::Jump(after_bb));

		if let Some(alt) = &i.alternate {
			self.switch_to(else_bb);
			self.lower_stmt(alt);
			self.set_term(Terminator::Jump(after_bb));
		}
		self.switch_to(after_bb);
	}

	fn lower_return(&mut self, r: &'a ReturnStatement<'a>) {
		let val_t = r.argument.as_ref().map(|arg| self.lower_expr_to_temp(arg));
		if let Some(fin_bb) = self.active_finally() {
			self.push_op(StateOp::SetPending {
				mode: PENDING_RETURN,
				val_temp: val_t,
			});
			self.set_term(Terminator::Jump(fin_bb));
		} else {
			self.set_term(Terminator::Return(val_t));
		}
		let dead = self.new_block();
		self.switch_to(dead);
	}

	fn lower_expr_discard(&mut self, expr: &'a Expression<'a>) {
		if !expr_has_suspend(expr) {
			self.push_op(StateOp::EvalExpr {
				expr,
				overrides: Vec::new(),
				dst_temp: None,
			});
			return;
		}
		let _ = self.lower_expr_to_temp(expr);
	}

	/// Lower an expression (which may contain arbitrary `await`/`yield` sub-expressions)
	/// and return the temp slot holding its resulting JS value.
	fn lower_expr_to_temp(&mut self, expr: &'a Expression<'a>) -> u32 {
		if !expr_has_suspend(expr) {
			let dst = self.alloc_temp();
			self.push_op(StateOp::EvalExpr {
				expr,
				overrides: Vec::new(),
				dst_temp: Some(dst),
			});
			return dst;
		}
		match expr {
			Expression::ParenthesizedExpression(p) => self.lower_expr_to_temp(&p.expression),
			Expression::AwaitExpression(aw) => {
				let arg_t = self.lower_expr_to_temp(&aw.argument);
				let resume_bb = self.new_block();
				self.set_term(Terminator::Await {
					val_temp: arg_t,
					resume_bb,
				});
				self.switch_to(resume_bb);
				self.push_op(StateOp::CheckResumeMode);
				let dst = self.alloc_temp();
				self.push_op(StateOp::TakeSentToTemp(dst));
				dst
			}
			Expression::YieldExpression(y) => {
				if y.delegate {
					let iterable_t = if let Some(arg) = &y.argument {
						self.lower_expr_to_temp(arg)
					} else {
						let t = self.alloc_temp();
						self.push_op(StateOp::SetTempUndef(t));
						t
					};
					let iter_t = self.alloc_temp();
					self.push_op(StateOp::GetIterator {
						src_temp: iterable_t,
						dst_temp: iter_t,
					});
					let dst = self.alloc_temp();
					let delegate_bb = self.new_block();
					let done_bb = self.new_block();
					self.set_term(Terminator::Jump(delegate_bb));

					self.switch_to(delegate_bb);
					self.set_term(Terminator::YieldDelegate {
						iter_temp: iter_t,
						dst_temp: Some(dst),
						self_bb: delegate_bb,
						done_bb,
					});

					self.switch_to(done_bb);
					dst
				} else {
					let val_t = if let Some(arg) = &y.argument {
						self.lower_expr_to_temp(arg)
					} else {
						let t = self.alloc_temp();
						self.push_op(StateOp::SetTempUndef(t));
						t
					};
					let resume_bb = self.new_block();
					self.set_term(Terminator::Yield {
						val_temp: val_t,
						resume_bb,
					});
					self.switch_to(resume_bb);
					self.push_op(StateOp::CheckResumeMode);
					let dst = self.alloc_temp();
					self.push_op(StateOp::TakeSentToTemp(dst));
					dst
				}
			}
			Expression::AssignmentExpression(a) if a.operator == AssignmentOperator::Assign => {
				let rhs_t = self.lower_expr_to_temp(&a.right);
				self.push_op(StateOp::AssignTempToTarget {
					target: &a.left,
					val_temp: rhs_t,
				});
				rhs_t
			}
			Expression::SequenceExpression(seq) => {
				let mut last = self.alloc_temp();
				self.push_op(StateOp::SetTempUndef(last));
				for e in &seq.expressions {
					last = self.lower_expr_to_temp(e);
				}
				last
			}
			Expression::ConditionalExpression(c) => {
				let (test_e, overrides) = self.lower_subexprs_anf(&c.test);
				let dst = self.alloc_temp();
				let then_bb = self.new_block();
				let else_bb = self.new_block();
				let join_bb = self.new_block();
				self.set_term(Terminator::BranchExpr {
					cond: test_e,
					overrides,
					then_bb,
					else_bb,
				});
				self.switch_to(then_bb);
				let t1 = self.lower_expr_to_temp(&c.consequent);
				self.push_op(StateOp::CopyTemp { src: t1, dst });
				self.set_term(Terminator::Jump(join_bb));

				self.switch_to(else_bb);
				let t2 = self.lower_expr_to_temp(&c.alternate);
				self.push_op(StateOp::CopyTemp { src: t2, dst });
				self.set_term(Terminator::Jump(join_bb));

				self.switch_to(join_bb);
				dst
			}
			Expression::LogicalExpression(l) => {
				let left_t = self.lower_expr_to_temp(&l.left);
				let dst = self.alloc_temp();
				self.push_op(StateOp::CopyTemp { src: left_t, dst });
				let rhs_bb = self.new_block();
				let join_bb = self.new_block();
				match l.operator {
					LogicalOperator::And => {
						self.set_term(Terminator::BranchTemp {
							temp_slot: left_t,
							then_bb: rhs_bb,
							else_bb: join_bb,
						});
					}
					LogicalOperator::Or => {
						self.set_term(Terminator::BranchTemp {
							temp_slot: left_t,
							then_bb: join_bb,
							else_bb: rhs_bb,
						});
					}
					LogicalOperator::Coalesce => {
						// For ??, fall back to ANF evaluation if right is simple, or branch on non-nullish
						self.set_term(Terminator::BranchTemp {
							temp_slot: left_t,
							then_bb: join_bb,
							else_bb: rhs_bb,
						});
					}
				}
				self.switch_to(rhs_bb);
				let right_t = self.lower_expr_to_temp(&l.right);
				self.push_op(StateOp::CopyTemp { src: right_t, dst });
				self.set_term(Terminator::Jump(join_bb));

				self.switch_to(join_bb);
				dst
			}
			_ => {
				// General ANF lowering: hoist all suspending sub-expressions in
				// left-to-right order into temp slots, then evaluate `expr` with
				// `temp_overrides`.
				let (e, overrides) = self.lower_subexprs_anf(expr);
				let dst = self.alloc_temp();
				self.push_op(StateOp::EvalExpr {
					expr: e,
					overrides,
					dst_temp: Some(dst),
				});
				dst
			}
		}
	}

	/// Walk `expr` in evaluation order; whenever a direct child contains a
	/// suspension point, lower it into a temp slot and record `(span -> slot)`.
	fn lower_subexprs_anf(
		&mut self,
		expr: &'a Expression<'a>,
	) -> (&'a Expression<'a>, Vec<((u32, u32), u32)>) {
		if !expr_has_suspend(expr) {
			return (expr, Vec::new());
		}
		if matches!(
			expr,
			Expression::AwaitExpression(_) | Expression::YieldExpression(_)
		) {
			let slot = self.lower_expr_to_temp(expr);
			let sp = expr.span();
			return (expr, vec![((sp.start, sp.end), slot)]);
		}
		let mut overrides = Vec::new();
		self.collect_anf_overrides(expr, &mut overrides);
		(expr, overrides)
	}

	fn collect_anf_overrides(
		&mut self,
		expr: &'a Expression<'a>,
		out: &mut Vec<((u32, u32), u32)>,
	) {
		if !expr_has_suspend(expr) {
			return;
		}
		match expr {
			Expression::AwaitExpression(_)
			| Expression::YieldExpression(_)
			| Expression::ConditionalExpression(_)
			| Expression::LogicalExpression(_) => {
				let slot = self.lower_expr_to_temp(expr);
				let sp = expr.span();
				out.push(((sp.start, sp.end), slot));
			}
			Expression::ParenthesizedExpression(p) => {
				self.collect_anf_overrides(&p.expression, out);
			}
			Expression::UnaryExpression(u) => {
				self.collect_anf_overrides(&u.argument, out);
			}
			Expression::BinaryExpression(b) => {
				self.collect_anf_overrides(&b.left, out);
				self.collect_anf_overrides(&b.right, out);
			}
			Expression::CallExpression(c) => {
				self.collect_anf_overrides(&c.callee, out);
				for arg in &c.arguments {
					if let Some(e) = arg.as_expression() {
						self.collect_anf_overrides(e, out);
					}
				}
			}
			Expression::NewExpression(n) => {
				self.collect_anf_overrides(&n.callee, out);
				for arg in &n.arguments {
					if let Some(e) = arg.as_expression() {
						self.collect_anf_overrides(e, out);
					}
				}
			}
			Expression::StaticMemberExpression(m) => {
				self.collect_anf_overrides(&m.object, out);
			}
			Expression::ComputedMemberExpression(m) => {
				self.collect_anf_overrides(&m.object, out);
				self.collect_anf_overrides(&m.expression, out);
			}
			Expression::ArrayExpression(a) => {
				for el in &a.elements {
					match el {
						ArrayExpressionElement::SpreadElement(sp) => {
							self.collect_anf_overrides(&sp.argument, out);
						}
						other => {
							if let Some(e) = other.as_expression() {
								self.collect_anf_overrides(e, out);
							}
						}
					}
				}
			}
			Expression::ObjectExpression(o) => {
				for p in &o.properties {
					match p {
						ObjectPropertyKind::SpreadProperty(sp) => {
							self.collect_anf_overrides(&sp.argument, out);
						}
						ObjectPropertyKind::ObjectProperty(prop) => {
							if prop.computed
								&& let Some(k) = prop.key.as_expression()
							{
								self.collect_anf_overrides(k, out);
							}
							self.collect_anf_overrides(&prop.value, out);
						}
					}
				}
			}
			Expression::TemplateLiteral(t) => {
				for e in &t.expressions {
					self.collect_anf_overrides(e, out);
				}
			}
			Expression::AssignmentExpression(a) => {
				match &a.left {
					AssignmentTarget::StaticMemberExpression(m) => {
						self.collect_anf_overrides(&m.object, out);
					}
					AssignmentTarget::ComputedMemberExpression(m) => {
						self.collect_anf_overrides(&m.object, out);
						self.collect_anf_overrides(&m.expression, out);
					}
					_ => {}
				}
				self.collect_anf_overrides(&a.right, out);
			}
			Expression::SequenceExpression(s) => {
				for e in &s.expressions {
					self.collect_anf_overrides(e, out);
				}
			}
			_ => {}
		}
	}
}

// ---------------------------------------------------------------------------
// Runtime Helpers & Table Wrappers emitted into the WASM module
// ---------------------------------------------------------------------------

impl<'s, 'a> Compiler<'s, 'a> {
	pub(crate) fn reserve_async_gen_funcs(&mut self, next_idx: &mut u32) {
		self.async_gen.str_return = self.intern_string("return");
		self.async_gen.str_throw = self.intern_string("throw");
		self.async_gen.str_sym_iterator = self.intern_string("@@iterator");
		self.async_gen.str_sym_async_iterator = self.intern_string("@@asyncIterator");

		macro_rules! alloc_fn {
			($field:ident) => {{
				self.async_gen.$field = *next_idx;
				*next_idx += 1;
			}};
		}
		alloc_fn!(fn_make_iter_result);
		alloc_fn!(fn_gen_make_obj);
		alloc_fn!(fn_async_gen_make_obj);
		alloc_fn!(fn_async_await_suspend);
		alloc_fn!(fn_get_iterator);
		alloc_fn!(fn_get_async_iterator);
		alloc_fn!(fn_iter_step);
		alloc_fn!(fn_to_iter_array_ext);
	}

	pub(crate) fn emit_async_gen_helpers(&mut self) {
		macro_rules! check_fn {
			($field:ident, $t:expr, $cb:expr) => {{
				let idx = self.add_func($t, $cb.encode_body());
				debug_assert_eq!(idx, self.async_gen.$field, stringify!($field));
			}};
		}

		// 1. __make_iter_result(value: i64, done: i32) -> i64 ({ value, done })
		{
			let t = self.add_type(&[T_I64, T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(2);
			let l_obj = cb.add_local(T_I64);
			cb.i32_const(2).call(self.fn_new_obj).local_tee(l_obj);
			cb.i32_const(self.stdlib.str_value as i32)
				.local_get(0)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.stdlib.str_done as i32)
				.local_get(1)
				.op(OP_I32_EQZ)
				.op(OP_I32_EQZ)
				.box_tag_from_payload(TAG_HI_BOOL)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj);
			check_fn!(fn_make_iter_result, t, cb);
		}

		// 2. __gen_make_obj(frame_ptr: i32) -> i64
		{
			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_obj = cb.add_local(T_I64);
			cb.i32_const(4).call(self.fn_new_obj).local_tee(l_obj);
			cb.i32_const(self.stdlib.str_next as i32)
				.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_GEN_NEXT) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.async_gen.str_return as i32)
				.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_GEN_RETURN) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.async_gen.str_throw as i32)
				.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_GEN_THROW) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.async_gen.str_sym_iterator as i32)
				.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_GEN_ITER) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(0).local_get(l_obj).i64_store(OFF_GEN_OBJ);
			cb.local_get(l_obj);
			check_fn!(fn_gen_make_obj, t, cb);
		}

		// 3. __async_gen_make_obj(frame_ptr: i32) -> i64
		{
			let t = self.add_type(&[T_I32], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_obj = cb.add_local(T_I64);
			cb.i32_const(4).call(self.fn_new_obj).local_tee(l_obj);
			cb.i32_const(self.stdlib.str_next as i32)
				.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_AGEN_NEXT) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.async_gen.str_return as i32)
				.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_AGEN_RETURN) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.async_gen.str_throw as i32)
				.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_AGEN_THROW) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(l_obj)
				.i32_const(self.async_gen.str_sym_async_iterator as i32)
				.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_GEN_ITER) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.call(self.fn_obj_set)
				.op(OP_DROP);
			cb.local_get(0).local_get(l_obj).i64_store(OFF_GEN_OBJ);
			cb.local_get(l_obj);
			check_fn!(fn_async_gen_make_obj, t, cb);
		}

		// 4. __async_await_suspend(frame_ptr: i32, awaited_val: i64)
		// Wraps awaited_val via Promise.resolve and attaches resume_fulfill / resume_reject.
		{
			let t = self.add_type(&[T_I32, T_I64], &[]);
			let mut cb = CodeBuilder::new(2);
			let l_prom = cb.add_local(T_I64);
			let l_on_f = cb.add_local(T_I64);
			let l_on_r = cb.add_local(T_I64);
			cb.local_get(1)
				.call(self.stdlib.fn_promise_resolve)
				.local_set(l_prom);
			cb.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_ASYNC_FULFILL) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.local_set(l_on_f);
			cb.i32_const((self.async_gen_table_base + ASYNC_GEN_WRAP_ASYNC_REJECT) as i32)
				.local_get(0)
				.call(self.fn_new_closure)
				.local_set(l_on_r);
			cb.local_get(l_prom)
				.local_get(l_on_f)
				.local_get(l_on_r)
				.call(self.stdlib.fn_promise_then)
				.op(OP_DROP);
			check_fn!(fn_async_await_suspend, t, cb);
		}

		// 5. __get_iterator(iterable: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_ptr = cb.add_local(T_I32);
			let l_htag = cb.add_local(T_I32);
			let l_fn = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			let l_res = cb.add_local(T_I64);

			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_I32_WRAP_I64).local_tee(l_ptr);
			cb.i32_load(0).local_set(l_htag);
			// Already a HEAP_TAG_ITER
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_ITER)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			// Plain object: check @@iterator method, else direct .next method
			cb.local_get(l_htag)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(self.async_gen.str_sym_iterator as i32)
				.call(self.fn_obj_get)
				.local_tee(l_fn);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
			cb.local_get(l_fn)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_res);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.local_get(l_res).op(OP_RETURN);
			cb.end();
			// Direct .next closure (iterator without @@iterator)
			cb.local_get(0)
				.i32_const(self.stdlib.str_next as i32)
				.call(self.fn_obj_get)
				.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).op(OP_RETURN);
			cb.end();
			cb.end();
			cb.end();

			// Fallback: convert Array / String / Map / Set via fn_to_iter_array and wrap in fn_new_iter
			cb.local_get(0)
				.call(self.stdlib.fn_to_iter_array)
				.call(self.stdlib.fn_new_iter);
			check_fn!(fn_get_iterator, t, cb);
		}

		// 6. __get_async_iterator(iterable: i64) -> i64
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_fn = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			let l_res = cb.add_local(T_I64);
			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(self.async_gen.str_sym_async_iterator as i32)
				.call(self.fn_obj_get)
				.local_tee(l_fn);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
			cb.local_get(l_fn)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_res);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.local_get(l_res).op(OP_RETURN);
			cb.end().end().end();
			cb.local_get(0).call(self.async_gen.fn_get_iterator);
			check_fn!(fn_get_async_iterator, t, cb);
		}

		// 7. __iter_step(iter: i64, mode: i32, arg: i64) -> i64
		// mode 0 = next(arg), mode 1 = return(arg), mode 2 = throw(arg).
		// Returns VAL_UNDEF if the requested method is missing/non-callable (for return/throw).
		{
			let t = self.add_type(&[T_I64, T_I32, T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(3);
			let l_key = cb.add_local(T_I32);
			let l_fn = cb.add_local(T_I64);
			let l_saved_this = cb.add_local(T_I64);
			let l_res = cb.add_local(T_I64);

			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			// Builtin HEAP_TAG_ITER fast path
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.i32_const(HEAP_TAG_ITER)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(1).op(OP_I32_EQZ).if_(T_VOID);
			cb.local_get(0)
				.call(self.stdlib.fn_iter_next)
				.op(OP_RETURN);
			cb.end();
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();

			// Pick method key
			cb.local_get(1).op(OP_I32_EQZ).if_(T_VOID);
			cb.i32_const(self.stdlib.str_next as i32).local_set(l_key);
			cb.else_();
			cb.local_get(1).i32_const(1).op(OP_I32_EQ).if_(T_VOID);
			cb.i32_const(self.async_gen.str_return as i32)
				.local_set(l_key);
			cb.else_();
			cb.i32_const(self.async_gen.str_throw as i32)
				.local_set(l_key);
			cb.end().end();

			cb.local_get(0)
				.local_get(l_key)
				.call(self.fn_obj_get)
				.local_tee(l_fn);
			cb.extract_tag_hi()
				.i32_const(TAG_HI_CLOSURE)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_saved_this);
			cb.i32_const(HDR_THIS_VAL).local_get(0).i64_store(0);
			cb.local_get(l_fn)
				.i32_const(1)
				.local_get(2)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.call(self.fn_call_closure)
				.local_set(l_res);
			cb.i32_const(HDR_THIS_VAL).local_get(l_saved_this).i64_store(0);
			cb.local_get(l_res).op(OP_RETURN);
			cb.end();
			cb.end();

			cb.i64_const(VAL_UNDEF);
			check_fn!(fn_iter_step, t, cb);
		}

		// 8. __to_iter_array_ext(val: i64) -> i64
		// Drains generators and custom [Symbol.iterator] objects into a JS Array;
		// delegates built-in iterables (Array, String, Map, Set, HEAP_TAG_ITER) to stdlib.
		{
			let t = self.add_type(&[T_I64], &[T_I64]);
			let mut cb = CodeBuilder::new(1);
			let l_htag = cb.add_local(T_I32);
			let l_iter = cb.add_local(T_I64);
			let l_out = cb.add_local(T_I64);
			let l_res = cb.add_local(T_I64);
			let l_guard = cb.add_local(T_I32);

			cb.local_get(0)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.op(OP_I32_WRAP_I64)
				.i32_load(0)
				.local_tee(l_htag);
			cb.i32_const(HEAP_TAG_OBJ).op(OP_I32_EQ).if_(T_VOID);
			cb.local_get(0)
				.call(self.async_gen.fn_get_iterator)
				.local_set(l_iter);
			cb.i32_const(4).call(self.fn_new_arr).local_set(l_out);
			cb.i32_const(0).local_set(l_guard);
			cb.block(T_VOID).loop_(T_VOID);
			cb.local_get(l_guard)
				.i32_const(1_000_000)
				.op(OP_I32_GE_S)
				.br_if(1);
			cb.local_get(l_guard)
				.i32_const(1)
				.op(OP_I32_ADD)
				.local_set(l_guard);
			cb.local_get(l_iter)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.call(self.async_gen.fn_iter_step)
				.local_set(l_res);
			cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).br_if(1);
			cb.local_get(l_res)
				.extract_tag_hi()
				.i32_const(TAG_HI_OBJ)
				.op(OP_I32_NE)
				.br_if(1);
			cb.local_get(l_res)
				.i32_const(self.stdlib.str_done as i32)
				.call(self.fn_obj_get)
				.call(self.fn_is_truthy)
				.br_if(1);
			cb.local_get(l_out)
				.local_get(l_res)
				.i32_const(self.stdlib.str_value as i32)
				.call(self.fn_obj_get)
				.call(self.fn_arr_push)
				.op(OP_DROP);
			cb.br(0);
			cb.end().end();
			cb.local_get(l_out).op(OP_RETURN);
			cb.end();
			cb.end();

			cb.local_get(0).call(self.stdlib.fn_to_iter_array);
			check_fn!(fn_to_iter_array_ext, t, cb);
		}
	}

	pub(crate) fn emit_async_gen_table_wrappers(&mut self) -> Vec<u32> {
		let mut out = Vec::with_capacity(ASYNC_GEN_WRAP_COUNT as usize);
		let closure_t = self.fn_closure_sig_type_idx;

		// Helper to call step_table_idx via call_indirect(frame_ptr, 0, UNDEF..).
		let emit_call_step = |cb: &mut CodeBuilder, closure_t: u32| {
			cb.local_get(0) // frame_ptr as env
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.local_get(0)
				.i32_load(OFF_STEP_TABLE_IDX)
				.call_indirect(closure_t);
		};

		// 0: ASYNC_GEN_WRAP_ASYNC_FULFILL(frame_ptr, argc, val, ...)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(0).local_get(2).i64_store(OFF_SENT_VAL);
			cb.local_get(0)
				.i32_const(RESUME_MODE_NORMAL)
				.i32_store(OFF_RESUME_MODE);
			emit_call_step(&mut cb, closure_t);
			cb.op(OP_DROP).i64_const(VAL_UNDEF);
			out.push(self.add_func(closure_t, cb.encode_body()));
		}

		// 1: ASYNC_GEN_WRAP_ASYNC_REJECT(frame_ptr, argc, err, ...)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(0).local_get(2).i64_store(OFF_SENT_VAL);
			cb.local_get(0)
				.i32_const(RESUME_MODE_THROW)
				.i32_store(OFF_RESUME_MODE);
			emit_call_step(&mut cb, closure_t);
			cb.op(OP_DROP).i64_const(VAL_UNDEF);
			out.push(self.add_func(closure_t, cb.encode_body()));
		}

		// 2: ASYNC_GEN_WRAP_GEN_NEXT(frame_ptr, argc, sent, ...)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_status = cb.add_local(T_I32);
			cb.local_get(0).i32_load(OFF_STATUS).local_tee(l_status);
			cb.i32_const(CORO_STATUS_COMPLETED)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i64_const(VAL_UNDEF)
				.i32_const(1)
				.call(self.async_gen.fn_make_iter_result)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_status)
				.i32_const(CORO_STATUS_SUSPENDED_START)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0).i64_const(VAL_UNDEF).i64_store(OFF_SENT_VAL);
			cb.else_();
			cb.local_get(0).local_get(2).i64_store(OFF_SENT_VAL);
			cb.end();
			cb.local_get(0)
				.i32_const(RESUME_MODE_NORMAL)
				.i32_store(OFF_RESUME_MODE);
			cb.local_get(0)
				.i32_const(CORO_STATUS_EXECUTING)
				.i32_store(OFF_STATUS);
			emit_call_step(&mut cb, closure_t);
			out.push(self.add_func(closure_t, cb.encode_body()));
		}

		// 3: ASYNC_GEN_WRAP_GEN_RETURN(frame_ptr, argc, val, ...)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_status = cb.add_local(T_I32);
			cb.local_get(0).i32_load(OFF_STATUS).local_tee(l_status);
			cb.i32_const(CORO_STATUS_COMPLETED)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(2)
				.i32_const(1)
				.call(self.async_gen.fn_make_iter_result)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(l_status)
				.i32_const(CORO_STATUS_SUSPENDED_START)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(CORO_STATUS_COMPLETED)
				.i32_store(OFF_STATUS);
			cb.local_get(0).i32_const(-1).i32_store(OFF_STATE_ID);
			cb.local_get(2)
				.i32_const(1)
				.call(self.async_gen.fn_make_iter_result)
				.op(OP_RETURN);
			cb.end();
			cb.local_get(0).local_get(2).i64_store(OFF_SENT_VAL);
			cb.local_get(0)
				.i32_const(RESUME_MODE_RETURN)
				.i32_store(OFF_RESUME_MODE);
			cb.local_get(0)
				.i32_const(CORO_STATUS_EXECUTING)
				.i32_store(OFF_STATUS);
			emit_call_step(&mut cb, closure_t);
			out.push(self.add_func(closure_t, cb.encode_body()));
		}

		// 4: ASYNC_GEN_WRAP_GEN_THROW(frame_ptr, argc, err, ...)
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_status = cb.add_local(T_I32);
			cb.local_get(0).i32_load(OFF_STATUS).local_tee(l_status);
			cb.i32_const(CORO_STATUS_COMPLETED)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL).local_get(2).i64_store(0);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(l_status)
				.i32_const(CORO_STATUS_SUSPENDED_START)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			cb.local_get(0)
				.i32_const(CORO_STATUS_COMPLETED)
				.i32_store(OFF_STATUS);
			cb.local_get(0).i32_const(-1).i32_store(OFF_STATE_ID);
			cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
			cb.i32_const(HDR_EXC_VAL).local_get(2).i64_store(0);
			cb.i64_const(VAL_UNDEF).op(OP_RETURN);
			cb.end();
			cb.local_get(0).local_get(2).i64_store(OFF_SENT_VAL);
			cb.local_get(0)
				.i32_const(RESUME_MODE_THROW)
				.i32_store(OFF_RESUME_MODE);
			cb.local_get(0)
				.i32_const(CORO_STATUS_EXECUTING)
				.i32_store(OFF_STATUS);
			emit_call_step(&mut cb, closure_t);
			out.push(self.add_func(closure_t, cb.encode_body()));
		}

		// 5: ASYNC_GEN_WRAP_GEN_ITER(frame_ptr, ...) -> frame.gen_obj
		{
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			cb.local_get(0).i64_load(OFF_GEN_OBJ);
			out.push(self.add_func(closure_t, cb.encode_body()));
		}

		// 6..8: ASYNC_GEN_WRAP_AGEN_{NEXT, RETURN, THROW}
		for mode in [RESUME_MODE_NORMAL, RESUME_MODE_RETURN, RESUME_MODE_THROW] {
			let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
			let l_prom = cb.add_local(T_I64);
			let l_status = cb.add_local(T_I32);
			cb.call(self.stdlib.fn_promise_alloc)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_set(l_prom);
			cb.local_get(0).i32_load(OFF_STATUS).local_tee(l_status);
			cb.i32_const(CORO_STATUS_COMPLETED)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			if mode == RESUME_MODE_THROW {
				cb.local_get(l_prom)
					.local_get(2)
					.call(self.stdlib.fn_promise_settle_reject)
					.op(OP_RETURN);
			} else {
				let v_local = if mode == RESUME_MODE_RETURN {
					Some(2u32)
				} else {
					None
				};
				cb.local_get(l_prom);
				if let Some(vl) = v_local {
					cb.local_get(vl);
				} else {
					cb.i64_const(VAL_UNDEF);
				}
				cb.i32_const(1)
					.call(self.async_gen.fn_make_iter_result)
					.call(self.stdlib.fn_promise_settle_resolve)
					.op(OP_RETURN);
			}
			cb.end();
			cb.local_get(0).local_get(l_prom).i64_store(OFF_STEP_PROMISE);
			cb.local_get(0).local_get(2).i64_store(OFF_SENT_VAL);
			cb.local_get(0).i32_const(mode).i32_store(OFF_RESUME_MODE);
			cb.local_get(0)
				.i32_const(CORO_STATUS_EXECUTING)
				.i32_store(OFF_STATUS);
			emit_call_step(&mut cb, closure_t);
			cb.op(OP_DROP);
			cb.local_get(l_prom);
			out.push(self.add_func(closure_t, cb.encode_body()));
		}

		debug_assert_eq!(out.len(), ASYNC_GEN_WRAP_COUNT as usize);
		out
	}

	// -----------------------------------------------------------------------
	// Compiling an Async or Generator FunctionPlan -> (entry_body, step_body)
	// -----------------------------------------------------------------------

	pub(crate) fn compile_async_or_gen_plan(
		&mut self,
		plan_idx: usize,
		step_table_idx: u32,
	) -> Result<(Vec<u8>, Vec<u8>), String> {
		let is_async = self.plans[plan_idx].is_async;
		let is_generator = self.plans[plan_idx].is_generator;
		let body_ref = self.fn_bodies_ast[plan_idx];

		// 1. Build flat CFG of BasicBlocks
		let coro_loop_renames: HashMap<(u32, u32), Vec<(String, String)>> = self
			.coro_loop_renames
			.iter()
			.filter(|(k, _)| self.coro_rename_owner.get(*k).is_none_or(|o| *o == plan_idx))
			.map(|(k, v)| (*k, v.clone()))
			.collect();
		let mut cfg = CfgBuilder::new(is_async, is_generator, &coro_loop_renames);
		match body_ref {
			FnBodyRef::Expr(expr) => {
				let v = cfg.lower_expr_to_temp(expr);
				cfg.set_term(Terminator::Return(Some(v)));
			}
			FnBodyRef::Stmts(stmts) => {
				cfg.lower_stmts(stmts);
				// Implicit `return undefined` at end of body
				cfg.set_term(Terminator::Return(None));
			}
		}

		// 2. Emit entry function body (at plan.table_idx)
		let entry_body = self.emit_coro_entry_fn(
			plan_idx,
			step_table_idx,
			is_async,
			is_generator,
			cfg.temp_count,
		)?;

		// 3. Emit step function body (at step_table_idx)
		let step_body = self.emit_coro_step_fn(plan_idx, &cfg)?;

		Ok((entry_body, step_body))
	}

	fn emit_coro_entry_fn(
		&mut self,
		plan_idx: usize,
		step_table_idx: u32,
		is_async: bool,
		is_generator: bool,
		temp_count: u32,
	) -> Result<Vec<u8>, String> {
		let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
		let l_env = cb.add_local(T_I32);
		let l_this = cb.add_local(T_I64);
		let l_frame = cb.add_local(T_I32);
		let l_prom = cb.add_local(T_I64);
		let l_tmp = cb.add_local(T_I64);

		// Capture incoming `this` from HDR_THIS_VAL and reset it
		cb.i32_const(HDR_THIS_VAL).i64_load(0).local_set(l_this);
		cb.i32_const(HDR_THIS_VAL)
			.i64_const(VAL_UNDEF)
			.i64_store(0);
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

		// Capture overflow args pointer if this function has > MAX_CLOSURE_ARGS params or rest
		let needs_ovf = self.plans[plan_idx].params.len() > MAX_CLOSURE_ARGS
			|| self.plans[plan_idx].rest_param.is_some()
			|| self.plans[plan_idx].has_complex_params;
		let l_ovf_ptr: Option<u32> = if needs_ovf {
			let l_ovf = cb.add_local(T_I32);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_load(0).local_set(l_ovf);
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			Some(l_ovf)
		} else {
			cb.i32_const(HDR_OVERFLOW_ARGS).i32_const(0).i32_store(0);
			None
		};

		let slot_count = self.plans[plan_idx].slots.len() as i32;
		let is_top_level = self.plans[plan_idx].is_top_level;

		// Always allocate heap ENV (never arena) so locals survive suspension
		cb.local_get(0)
			.i32_const(slot_count)
			.call(self.fn_new_env)
			.local_set(l_env);

		// Lexical `this`: match compile_function_plan so async arrows capture enclosing `this`.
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

		// Bind incoming parameters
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
				cb.local_get(l_ovf).i32_const(0).op(OP_I32_NE).if_(T_VOID);
				let l_olen = cb.add_local(T_I32);
				let l_oi = cb.add_local(T_I32);
				cb.local_get(l_ovf).i32_load(4).local_set(l_olen);
				let ovf_start = start.saturating_sub(MAX_CLOSURE_ARGS) as i32;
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
				cb.br(0).end().end();
				cb.end();
			}
			cb.local_get(l_env)
				.local_get(l_rest)
				.i64_store(16 + rest_slot * 8);
		}

		// Bind default and destructured parameters (mirrors compile_function_plan)
		if self.plans[plan_idx].has_complex_params
			&& let Some(params) = self.fn_params_ast[plan_idx]
		{
			let l_tmp_i32 = cb.add_local(T_I32);
			let l_tmp_i64_a = cb.add_local(T_I64);
			let l_tmp_i64_b = cb.add_local(T_I64);
			let l_tmp_f64 = cb.add_local(T_F64);
			let mut ctx = EmitCtx {
				cb,
				plan_idx,
				l_env,
				l_this,
				l_arena_mark: None,
				cur_lex_scope: None,
				cur_priv_scope: self.plans[plan_idx].private_scope,
				with_slots: self.plans[plan_idx].with_slots.clone(),
				l_tmp_i32,
				l_tmp_i64_a,
				l_tmp_i64_b,
				l_tmp_f64,
				promoted_locals: HashMap::new(),
				str_builder_caps: HashMap::new(),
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
			cb = ctx.cb;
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
			cb.i32_const(fn_table_idx as i32)
				.local_get(l_env)
				.call(self.fn_new_closure)
				.local_set(l_tmp);
			cb.local_get(l_env)
				.local_get(l_tmp)
				.i64_store(16 + slot * 8);
			if is_top_level {
				let str_ptr = self.intern_string(&fn_name);
				let byte_len = fn_name.len() as i32;
				cb.i32_const((str_ptr + 8) as i32)
					.i32_const(byte_len)
					.local_get(l_tmp)
					.call(IMP_GLOBAL_SET);
			}
		}

		// Allocate CoroFrame
		let frame_bytes = CORO_FRAME_HEADER_BYTES + temp_count * 8;
		let flags = (if is_async { CORO_FLAG_ASYNC } else { 0 })
			| (if is_generator { CORO_FLAG_GEN } else { 0 });
		cb.i32_const(frame_bytes as i32)
			.call(self.fn_alloc)
			.local_tee(l_frame);
		cb.i32_const(HEAP_TAG_CORO).i32_store(OFF_TAG);
		cb.local_get(l_frame).i32_const(flags).i32_store(OFF_FLAGS);
		cb.local_get(l_frame).i32_const(0).i32_store(OFF_STATE_ID);
		cb.local_get(l_frame)
			.i32_const(CORO_STATUS_SUSPENDED_START)
			.i32_store(OFF_STATUS);
		cb.local_get(l_frame)
			.i32_const(step_table_idx as i32)
			.i32_store(OFF_STEP_TABLE_IDX);
		cb.local_get(l_frame)
			.local_get(l_env)
			.i32_store(OFF_ENV_PTR);
		cb.local_get(l_frame)
			.local_get(l_this)
			.i64_store(OFF_THIS_VAL);
		cb.local_get(l_frame)
			.i64_const(VAL_UNDEF)
			.i64_store(OFF_RESULT_PROMISE);
		cb.local_get(l_frame)
			.i64_const(VAL_UNDEF)
			.i64_store(OFF_SENT_VAL);
		cb.local_get(l_frame)
			.i32_const(RESUME_MODE_NORMAL)
			.i32_store(OFF_RESUME_MODE);
		cb.local_get(l_frame)
			.i32_const(PENDING_NONE)
			.i32_store(OFF_PENDING_MODE);
		cb.local_get(l_frame)
			.i64_const(VAL_UNDEF)
			.i64_store(OFF_PENDING_VAL);
		cb.local_get(l_frame)
			.i64_const(VAL_UNDEF)
			.i64_store(OFF_EXC_VAL);
		cb.local_get(l_frame)
			.i64_const(VAL_UNDEF)
			.i64_store(OFF_GEN_OBJ);
		cb.local_get(l_frame)
			.i32_const(temp_count as i32)
			.i32_store(OFF_TEMP_COUNT);
		cb.local_get(l_frame)
			.i64_const(VAL_UNDEF)
			.i64_store(OFF_STEP_PROMISE);

		for ti in 0..temp_count {
			cb.local_get(l_frame)
				.i64_const(VAL_UNDEF)
				.i64_store(CORO_FRAME_HEADER_BYTES + ti * 8);
		}

		if is_async && !is_generator {
			// Allocate result Promise, run first synchronous segment, return Promise
			cb.call(self.stdlib.fn_promise_alloc)
				.box_tag_from_payload(TAG_HI_OBJ)
				.local_tee(l_prom);
			cb.op(OP_DROP);
			cb.local_get(l_frame)
				.local_get(l_prom)
				.i64_store(OFF_RESULT_PROMISE);
			cb.local_get(l_frame)
				.i32_const(CORO_STATUS_EXECUTING)
				.i32_store(OFF_STATUS);
			cb.local_get(l_frame)
				.i32_const(0)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i64_const(VAL_UNDEF)
				.i32_const(step_table_idx as i32)
				.call_indirect(self.fn_closure_sig_type_idx)
				.op(OP_DROP);
			cb.local_get(l_prom);
		} else if is_generator && !is_async {
			cb.local_get(l_frame).call(self.async_gen.fn_gen_make_obj);
		} else {
			// async function*
			cb.local_get(l_frame)
				.call(self.async_gen.fn_async_gen_make_obj);
		}

		Ok(cb.encode_body())
	}

	fn emit_coro_step_fn(
		&mut self,
		plan_idx: usize,
		cfg: &CfgBuilder<'a, '_>,
	) -> Result<Vec<u8>, String> {
		let mut cb = CodeBuilder::new((2 + MAX_CLOSURE_ARGS) as u32);
		let l_frame: u32 = 0; // param 0 is frame_ptr
		let l_env = cb.add_local(T_I32);
		let l_this = cb.add_local(T_I64);
		let l_tmp_i32 = cb.add_local(T_I32);
		let l_tmp_i64_a = cb.add_local(T_I64);
		let l_tmp_i64_b = cb.add_local(T_I64);
		let l_tmp_f64 = cb.add_local(T_F64);
		let l_state = cb.add_local(T_I32);
		let l_ret_val = cb.add_local(T_I64);

		let table_idx = self.plans[plan_idx].table_idx;
		let entry_loc_idx = self.plans[plan_idx].entry_loc_idx;

		// Load env_ptr and this_val from CoroFrame
		cb.local_get(l_frame).i32_load(OFF_ENV_PTR).local_set(l_env);
		cb.local_get(l_frame)
			.i64_load(OFF_THIS_VAL)
			.local_set(l_this);

		// Push shadow stack frame so stack traces include this async/gen function
		cb.i32_const(table_idx as i32)
			.i32_const(entry_loc_idx as i32)
			.call(self.fn_push_frame);

		// Increment HDR_EXC_DEPTH so any thrown exception unwinds back here
		// (for async functions to reject the promise; for generators to run catch/finally)
		cb.i32_const(HDR_EXC_DEPTH)
			.i32_const(HDR_EXC_DEPTH)
			.i32_load(0)
			.i32_const(1)
			.op(OP_I32_ADD)
			.i32_store(0);

		let mut ctx = EmitCtx {
			cb,
			plan_idx,
			l_env,
			l_this,
			l_arena_mark: None,
			cur_lex_scope: None,
			cur_priv_scope: self.plans[plan_idx].private_scope,
			with_slots: self.plans[plan_idx].with_slots.clone(),
			l_tmp_i32,
			l_tmp_i64_a,
			l_tmp_i64_b,
			l_tmp_f64,
			promoted_locals: HashMap::new(),
			str_builder_caps: HashMap::new(),
			inline_params: HashMap::new(),
			block_depth: 0,
			loops: Vec::new(),
			pending_labels: Vec::new(),
			try_stack: Vec::new(),
			opt_short_target: None,
			l_coro_frame: Some(l_frame),
			coro_exit: None,
			temp_overrides: HashMap::new(),
			coro_renames: Vec::new(),
		};

		// Outer dispatch loop:
		//   block $exit_step      (depth 0)
		//     loop $dispatch      (depth 1)
		//       load state_id; if < 0 -> br $exit_step
		//       if state_id == 0 { ... }
		//       ...
		//       br $exit_step
		//     end
		//   end
		ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
		let exit_depth = ctx.block_depth;
		let dispatch_depth = ctx.block_depth + 1;
		ctx.cb.block(T_VOID).loop_(T_VOID);
		ctx.block_depth += 2;

		ctx.cb
			.local_get(l_frame)
			.i32_load(OFF_STATE_ID)
			.local_tee(l_state);
		ctx.cb
			.i32_const(0)
			.op(OP_I32_LT_S)
			.br_if(ctx.block_depth - exit_depth - 1);

		for (bb_idx, bb) in cfg.blocks.iter().enumerate() {
			ctx.cb
				.local_get(l_state)
				.i32_const(bb_idx as i32)
				.op(OP_I32_EQ)
				.if_(T_VOID);
			ctx.block_depth += 1;
			ctx.coro_renames = bb.coro_renames.clone();
			// Cover EvalExpr, pattern bindings, and BranchExpr so synchronous
			// throws inside coroutine basic blocks dispatch to catch/finally
			// instead of returning directly out of emit_coro_step_fn.
			let prev_coro_exit = ctx.coro_exit;
			ctx.coro_exit = Some(CoroSyncExit {
				is_async: cfg.is_async,
				is_generator: cfg.is_generator,
				l_frame,
				l_ret_val,
				catch_target: bb.catch_target,
				finally_target: bb.finally_target,
				dispatch_depth,
				exit_depth,
			});

			for op in &bb.ops {
				self.emit_state_op(
					op,
					bb.catch_target,
					bb.finally_target,
					cfg.is_async,
					cfg.is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					&mut ctx,
				)?;
			}

			self.emit_terminator(
				&bb.term,
				bb.catch_target,
				bb.finally_target,
				cfg.is_async,
				cfg.is_generator,
				l_frame,
				l_ret_val,
				dispatch_depth,
				exit_depth,
				&mut ctx,
			)?;

			ctx.coro_exit = prev_coro_exit;
			ctx.block_depth -= 1;
			ctx.cb.end();
		}

		// Fallthrough if state_id out of bounds: exit
		ctx.cb.br(ctx.block_depth - exit_depth - 1);
		ctx.block_depth -= 2;
		ctx.cb.end().end();

		// Decrement HDR_EXC_DEPTH and pop shadow frame
		ctx.cb
			.i32_const(HDR_EXC_DEPTH)
			.i32_const(HDR_EXC_DEPTH)
			.i32_load(0)
			.i32_const(1)
			.op(OP_I32_SUB)
			.i32_store(0);
		ctx.cb.call(self.fn_pop_frame);

		// For sync generators: if an uncaught exception is active, unwind to caller
		if cfg.is_generator && !cfg.is_async {
			ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
			ctx.block_depth += 1;
			self.emit_exc_unwind(&mut ctx);
			ctx.block_depth -= 1;
			ctx.cb.end();
		}

		ctx.cb.local_get(l_ret_val);
		Ok(ctx.cb.encode_body())
	}

	#[allow(clippy::too_many_arguments)]
	pub(super) fn emit_exc_dispatch(
		&mut self,
		catch_target: Option<StateId>,
		finally_target: Option<StateId>,
		is_async: bool,
		is_generator: bool,
		l_frame: u32,
		l_exc_val: u32,
		l_ret_val: u32,
		dispatch_depth: u32,
		exit_depth: u32,
		ctx: &mut EmitCtx,
	) {
		if let Some(c_bb) = catch_target {
			ctx.cb
				.local_get(l_frame)
				.local_get(l_exc_val)
				.i64_store(OFF_EXC_VAL);
			ctx.cb
				.local_get(l_frame)
				.i32_const(c_bb as i32)
				.i32_store(OFF_STATE_ID);
			ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
		} else if let Some(f_bb) = finally_target {
			ctx.cb
				.local_get(l_frame)
				.i32_const(PENDING_THROW)
				.i32_store(OFF_PENDING_MODE);
			ctx.cb
				.local_get(l_frame)
				.local_get(l_exc_val)
				.i64_store(OFF_PENDING_VAL);
			ctx.cb
				.local_get(l_frame)
				.i32_const(f_bb as i32)
				.i32_store(OFF_STATE_ID);
			ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
		} else {
			// Uncaught exception escaping the function
			ctx.cb.local_get(l_frame).i32_const(-1).i32_store(OFF_STATE_ID);
			ctx.cb
				.local_get(l_frame)
				.i32_const(CORO_STATUS_COMPLETED)
				.i32_store(OFF_STATUS);
			if is_async && !is_generator {
				ctx.cb
					.local_get(l_frame)
					.i64_load(OFF_RESULT_PROMISE)
					.local_get(l_exc_val)
					.call(self.stdlib.fn_promise_settle_reject)
					.op(OP_DROP);
				ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
			} else if is_async && is_generator {
				ctx.cb
					.local_get(l_frame)
					.i64_load(OFF_STEP_PROMISE)
					.local_get(l_exc_val)
					.call(self.stdlib.fn_promise_settle_reject)
					.op(OP_DROP);
				ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
			} else {
				// Sync generator: re-arm HDR_EXC_ACTIVE so post-loop unwinds to caller
				ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(1).i32_store(0);
				ctx.cb.i32_const(HDR_EXC_VAL).local_get(l_exc_val).i64_store(0);
				ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
			}
			ctx.cb.br(ctx.block_depth - exit_depth - 1);
		}
	}

	#[allow(clippy::too_many_arguments)]
	fn emit_check_active_exc(
		&mut self,
		catch_target: Option<StateId>,
		finally_target: Option<StateId>,
		is_async: bool,
		is_generator: bool,
		l_frame: u32,
		l_ret_val: u32,
		dispatch_depth: u32,
		exit_depth: u32,
		ctx: &mut EmitCtx,
	) {
		let l_exc = ctx.cb.add_local(T_I64);
		ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_load(0).if_(T_VOID);
		ctx.block_depth += 1;
		ctx.cb.i32_const(HDR_EXC_ACTIVE).i32_const(0).i32_store(0);
		ctx.cb.i32_const(HDR_EXC_VAL).i64_load(0).local_set(l_exc);
		self.emit_exc_dispatch(
			catch_target,
			finally_target,
			is_async,
			is_generator,
			l_frame,
			l_exc,
			l_ret_val,
			dispatch_depth,
			exit_depth,
			ctx,
		);
		ctx.block_depth -= 1;
		ctx.cb.end();
	}

	#[allow(clippy::too_many_arguments)]
	fn emit_complete_return(
		&mut self,
		is_async: bool,
		is_generator: bool,
		l_frame: u32,
		val_local: Option<u32>,
		l_ret_val: u32,
		exit_depth: u32,
		ctx: &mut EmitCtx,
	) {
		ctx.cb.local_get(l_frame).i32_const(-1).i32_store(OFF_STATE_ID);
		ctx.cb
			.local_get(l_frame)
			.i32_const(CORO_STATUS_COMPLETED)
			.i32_store(OFF_STATUS);
		if is_async && !is_generator {
			ctx.cb.local_get(l_frame).i64_load(OFF_RESULT_PROMISE);
			if let Some(vl) = val_local {
				ctx.cb.local_get(vl);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
		} else if is_async && is_generator {
			ctx.cb.local_get(l_frame).i64_load(OFF_STEP_PROMISE);
			if let Some(vl) = val_local {
				ctx.cb.local_get(vl);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb
				.i32_const(1)
				.call(self.async_gen.fn_make_iter_result)
				.call(self.stdlib.fn_promise_settle_resolve)
				.op(OP_DROP);
			ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
		} else {
			if let Some(vl) = val_local {
				ctx.cb.local_get(vl);
			} else {
				ctx.cb.i64_const(VAL_UNDEF);
			}
			ctx.cb
				.i32_const(1)
				.call(self.async_gen.fn_make_iter_result)
				.local_set(l_ret_val);
		}
		ctx.cb.br(ctx.block_depth - exit_depth - 1);
	}

	pub(super) fn emit_coro_sync_return(
		&mut self,
		ce: CoroSyncExit,
		l_ret: u32,
		ctx: &mut EmitCtx,
	) {
		if let Some(f_bb) = ce.finally_target {
			ctx.cb
				.local_get(ce.l_frame)
				.i32_const(PENDING_RETURN)
				.i32_store(OFF_PENDING_MODE);
			ctx.cb
				.local_get(ce.l_frame)
				.local_get(l_ret)
				.i64_store(OFF_PENDING_VAL);
			ctx.cb
				.local_get(ce.l_frame)
				.i32_const(f_bb as i32)
				.i32_store(OFF_STATE_ID);
			ctx.cb.br(ctx.block_depth - ce.dispatch_depth - 1);
		} else {
			self.emit_complete_return(
				ce.is_async,
				ce.is_generator,
				ce.l_frame,
				Some(l_ret),
				ce.l_ret_val,
				ce.exit_depth,
				ctx,
			);
		}
	}

	#[allow(clippy::too_many_arguments)]
	fn emit_state_op(
		&mut self,
		op: &StateOp<'a>,
		catch_target: Option<StateId>,
		finally_target: Option<StateId>,
		is_async: bool,
		is_generator: bool,
		l_frame: u32,
		l_ret_val: u32,
		dispatch_depth: u32,
		exit_depth: u32,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match op {
			StateOp::SyncStmt(stmt) => {
				let prev_ce = ctx.coro_exit;
				ctx.coro_exit = Some(CoroSyncExit {
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					catch_target,
					finally_target,
					dispatch_depth,
					exit_depth,
				});
				let res = self.emit_stmt(stmt, ctx);
				ctx.coro_exit = prev_ce;
				res?;
				self.emit_check_active_exc(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
			}
			StateOp::EvalExpr {
				expr,
				overrides,
				dst_temp,
			} => {
				let prev = std::mem::take(&mut ctx.temp_overrides);
				for &(sp, slot) in overrides {
					ctx.temp_overrides.insert(sp, slot);
				}
				self.emit_expr(expr, ctx)?;
				ctx.temp_overrides = prev;
				if let Some(dst) = dst_temp {
					ctx.cb.local_set(ctx.l_tmp_i64_a);
					ctx.cb
						.local_get(l_frame)
						.local_get(ctx.l_tmp_i64_a)
						.i64_store(CORO_FRAME_HEADER_BYTES + dst * 8);
				} else {
					ctx.cb.op(OP_DROP);
				}
				self.emit_check_active_exc(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
			}
			StateOp::BindTempToPattern { pat, src_temp } => {
				let l_val = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + src_temp * 8)
					.local_set(l_val);
				self.emit_binding_pattern_from_local(pat, l_val, ctx)?;
				self.emit_check_active_exc(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
			}
			StateOp::AssignTempToTarget { target, val_temp } => {
				let l_val = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + val_temp * 8)
					.local_set(l_val);
				match target {
					AssignmentTarget::AssignmentTargetIdentifier(id) => {
						self.emit_store_var(id.name.as_str(), l_val, ctx);
					}
					AssignmentTarget::StaticMemberExpression(me) => {
						let key_ptr = self.intern_string(me.property.name.as_str());
						self.emit_expr(&me.object, ctx)?;
						ctx.cb
							.i32_const(key_ptr as i32)
							.local_get(l_val)
							.call(self.fn_obj_set)
							.op(OP_DROP);
					}
					AssignmentTarget::ComputedMemberExpression(me) => {
						self.emit_expr(&me.object, ctx)?;
						self.emit_expr(&me.expression, ctx)?;
						ctx.cb
							.local_get(l_val)
							.call(self.fn_arr_set)
							.op(OP_DROP);
					}
					_ => {}
				}
				self.emit_check_active_exc(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
			}
			StateOp::CopyTemp { src, dst } => {
				ctx.cb
					.local_get(l_frame)
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + src * 8)
					.i64_store(CORO_FRAME_HEADER_BYTES + dst * 8);
			}
			StateOp::SetTempUndef(dst) => {
				ctx.cb
					.local_get(l_frame)
					.i64_const(VAL_UNDEF)
					.i64_store(CORO_FRAME_HEADER_BYTES + dst * 8);
			}
			StateOp::CheckResumeMode => {
				let l_mode = ctx.cb.add_local(T_I32);
				let l_sent = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_frame)
					.i32_load(OFF_RESUME_MODE)
					.local_set(l_mode);
				ctx.cb
					.local_get(l_frame)
					.i32_const(RESUME_MODE_NORMAL)
					.i32_store(OFF_RESUME_MODE);
				// RESUME_MODE_THROW
				ctx.cb
					.local_get(l_mode)
					.i32_const(RESUME_MODE_THROW)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.block_depth += 1;
				ctx.cb
					.local_get(l_frame)
					.i64_load(OFF_SENT_VAL)
					.local_set(l_sent);
				self.emit_exc_dispatch(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_sent,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
				ctx.block_depth -= 1;
				ctx.cb.end();
				// RESUME_MODE_RETURN (generators)
				ctx.cb
					.local_get(l_mode)
					.i32_const(RESUME_MODE_RETURN)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.block_depth += 1;
				ctx.cb
					.local_get(l_frame)
					.i64_load(OFF_SENT_VAL)
					.local_set(l_sent);
				if let Some(f_bb) = finally_target {
					ctx.cb
						.local_get(l_frame)
						.i32_const(PENDING_RETURN)
						.i32_store(OFF_PENDING_MODE);
					ctx.cb
						.local_get(l_frame)
						.local_get(l_sent)
						.i64_store(OFF_PENDING_VAL);
					ctx.cb
						.local_get(l_frame)
						.i32_const(f_bb as i32)
						.i32_store(OFF_STATE_ID);
					ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
				} else {
					self.emit_complete_return(
						is_async,
						is_generator,
						l_frame,
						Some(l_sent),
						l_ret_val,
						exit_depth,
						ctx,
					);
				}
				ctx.block_depth -= 1;
				ctx.cb.end();
			}
			StateOp::TakeSentToTemp(dst) => {
				ctx.cb
					.local_get(l_frame)
					.local_get(l_frame)
					.i64_load(OFF_SENT_VAL)
					.i64_store(CORO_FRAME_HEADER_BYTES + dst * 8);
			}
			StateOp::BindCatchParam(pat) => {
				if let Some(p) = pat {
					let l_err = ctx.cb.add_local(T_I64);
					ctx.cb
						.local_get(l_frame)
						.i64_load(OFF_EXC_VAL)
						.local_set(l_err);
					self.emit_binding_pattern_from_local(p, l_err, ctx)?;
				}
			}
			StateOp::ExecSyncCatch(handler) => {
				let l_err = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_frame)
					.i64_load(OFF_EXC_VAL)
					.local_set(l_err);
				let catch_lex = self
					.loop_span_to_lex
					.get(&(handler.span.start, handler.span.end))
					.copied();
				let prev_lex = ctx.cur_lex_scope;
				let prev_env = ctx.l_env;
				if let Some(s_id) = catch_lex {
					let slot_count = self.lex_scopes[s_id].slots.len() as i32;
					let l_catch_env = ctx.cb.add_local(T_I32);
					ctx.cb
						.local_get(prev_env)
						.i32_const(slot_count)
						.call(self.fn_new_env)
						.local_set(l_catch_env);
					ctx.cur_lex_scope = Some(s_id);
					ctx.l_env = l_catch_env;
				}
				if let Some(p) = &handler.param {
					self.emit_binding_pattern_from_local(&p.pattern, l_err, ctx)?;
				}
				let prev_ce = ctx.coro_exit;
				ctx.coro_exit = Some(CoroSyncExit {
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					catch_target,
					finally_target,
					dispatch_depth,
					exit_depth,
				});
				for s in &handler.body.body {
					if let Err(e) = self.emit_stmt(s, ctx) {
						ctx.coro_exit = prev_ce;
						ctx.cur_lex_scope = prev_lex;
						ctx.l_env = prev_env;
						return Err(e);
					}
					self.emit_check_active_exc(
						catch_target,
						finally_target,
						is_async,
						is_generator,
						l_frame,
						l_ret_val,
						dispatch_depth,
						exit_depth,
						ctx,
					);
				}
				ctx.coro_exit = prev_ce;
				ctx.cur_lex_scope = prev_lex;
				ctx.l_env = prev_env;
			}
			StateOp::SetPending { mode, val_temp } => {
				ctx.cb
					.local_get(l_frame)
					.i32_const(*mode)
					.i32_store(OFF_PENDING_MODE);
				ctx.cb.local_get(l_frame);
				if let Some(vt) = val_temp {
					ctx.cb
						.local_get(l_frame)
						.i64_load(CORO_FRAME_HEADER_BYTES + vt * 8);
				} else {
					ctx.cb.i64_const(VAL_UNDEF);
				}
				ctx.cb.i64_store(OFF_PENDING_VAL);
			}
			StateOp::GetIterator { src_temp, dst_temp } => {
				ctx.cb
					.local_get(l_frame)
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + src_temp * 8)
					.call(self.async_gen.fn_get_iterator)
					.i64_store(CORO_FRAME_HEADER_BYTES + dst_temp * 8);
				self.emit_check_active_exc(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
			}
			StateOp::GetAsyncIterator { src_temp, dst_temp } => {
				ctx.cb
					.local_get(l_frame)
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + src_temp * 8)
					.call(self.async_gen.fn_get_async_iterator)
					.i64_store(CORO_FRAME_HEADER_BYTES + dst_temp * 8);
				self.emit_check_active_exc(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
			}
			StateOp::IterNext {
				iter_temp,
				res_temp,
			} => {
				ctx.cb
					.local_get(l_frame)
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + iter_temp * 8)
					.i32_const(0)
					.i64_const(VAL_UNDEF)
					.call(self.async_gen.fn_iter_step)
					.i64_store(CORO_FRAME_HEADER_BYTES + res_temp * 8);
				self.emit_check_active_exc(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
			}
			StateOp::GetPropValue { obj_temp, dst_temp } => {
				ctx.cb
					.local_get(l_frame)
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + obj_temp * 8)
					.i32_const(self.stdlib.str_value as i32)
					.call(self.fn_obj_get)
					.i64_store(CORO_FRAME_HEADER_BYTES + dst_temp * 8);
			}
			StateOp::BindForOfLeft { left, elem_temp } => {
				let l_elem = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + elem_temp * 8)
					.local_set(l_elem);
				if let ForStatementLeft::VariableDeclaration(decl) = left
					&& let Some(d) = decl.declarations.first()
				{
					self.emit_binding_pattern_from_local(&d.id, l_elem, ctx)?;
				} else if let Some(target) = left.as_assignment_target() {
					self.emit_assign_target_from_local(target, l_elem, ctx)?;
				}
			}
			StateOp::StrictEqTempExpr {
				disc_temp,
				expr,
				overrides,
				dst_temp,
			} => {
				let prev = std::mem::take(&mut ctx.temp_overrides);
				for &(sp, slot) in overrides {
					ctx.temp_overrides.insert(sp, slot);
				}
				ctx.cb
					.local_get(l_frame)
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + disc_temp * 8);
				self.emit_expr(expr, ctx)?;
				ctx.temp_overrides = prev;
				ctx.cb
					.call(self.fn_strict_eq)
					.box_tag_from_payload(TAG_HI_BOOL)
					.i64_store(CORO_FRAME_HEADER_BYTES + dst_temp * 8);
			}
		}
		Ok(())
	}

	#[allow(clippy::too_many_arguments)]
	fn emit_terminator(
		&mut self,
		term: &Terminator<'a>,
		catch_target: Option<StateId>,
		finally_target: Option<StateId>,
		is_async: bool,
		is_generator: bool,
		l_frame: u32,
		l_ret_val: u32,
		dispatch_depth: u32,
		exit_depth: u32,
		ctx: &mut EmitCtx,
	) -> Result<(), String> {
		match term {
			Terminator::Jump(target) => {
				ctx.cb
					.local_get(l_frame)
					.i32_const(*target as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
			}
			Terminator::BranchExpr {
				cond,
				overrides,
				then_bb,
				else_bb,
			} => {
				let prev = std::mem::take(&mut ctx.temp_overrides);
				for &(sp, slot) in overrides {
					ctx.temp_overrides.insert(sp, slot);
				}
				self.emit_expr_bool(cond, ctx)?;
				ctx.temp_overrides = prev;
				ctx.cb.if_(T_VOID);
				ctx.block_depth += 1;
				ctx.cb
					.local_get(l_frame)
					.i32_const(*then_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.else_();
				ctx.cb
					.local_get(l_frame)
					.i32_const(*else_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.block_depth -= 1;
				ctx.cb.end();
				ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
			}
			Terminator::BranchTemp {
				temp_slot,
				then_bb,
				else_bb,
			} => {
				ctx.cb
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + temp_slot * 8)
					.call(self.fn_is_truthy)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_frame)
					.i32_const(*then_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.else_();
				ctx.cb
					.local_get(l_frame)
					.i32_const(*else_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.end();
				ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
			}
			Terminator::BranchIterDone {
				res_temp,
				done_bb,
				more_bb,
			} => {
				ctx.cb
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + res_temp * 8)
					.i32_const(self.stdlib.str_done as i32)
					.call(self.fn_obj_get)
					.call(self.fn_is_truthy)
					.if_(T_VOID);
				ctx.cb
					.local_get(l_frame)
					.i32_const(*done_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.else_();
				ctx.cb
					.local_get(l_frame)
					.i32_const(*more_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.end();
				ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
			}
			Terminator::Await {
				val_temp,
				resume_bb,
			} => {
				ctx.cb
					.local_get(l_frame)
					.i32_const(*resume_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb
					.local_get(l_frame)
					.i32_const(CORO_STATUS_SUSPENDED_YIELD)
					.i32_store(OFF_STATUS);
				ctx.cb
					.local_get(l_frame)
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + val_temp * 8)
					.call(self.async_gen.fn_async_await_suspend);
				ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
				ctx.cb.br(ctx.block_depth - exit_depth - 1);
			}
			Terminator::Yield {
				val_temp,
				resume_bb,
			} => {
				ctx.cb
					.local_get(l_frame)
					.i32_const(*resume_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb
					.local_get(l_frame)
					.i32_const(CORO_STATUS_SUSPENDED_YIELD)
					.i32_store(OFF_STATUS);
				if is_async && is_generator {
					ctx.cb
						.local_get(l_frame)
						.i64_load(OFF_STEP_PROMISE)
						.local_get(l_frame)
						.i64_load(CORO_FRAME_HEADER_BYTES + val_temp * 8)
						.i32_const(0)
						.call(self.async_gen.fn_make_iter_result)
						.call(self.stdlib.fn_promise_settle_resolve)
						.op(OP_DROP);
					ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
				} else {
					ctx.cb
						.local_get(l_frame)
						.i64_load(CORO_FRAME_HEADER_BYTES + val_temp * 8)
						.i32_const(0)
						.call(self.async_gen.fn_make_iter_result)
						.local_set(l_ret_val);
				}
				ctx.cb.br(ctx.block_depth - exit_depth - 1);
			}
			Terminator::YieldDelegate {
				iter_temp,
				dst_temp,
				self_bb,
				done_bb,
			} => {
				let l_mode = ctx.cb.add_local(T_I32);
				let l_sent = ctx.cb.add_local(T_I64);
				let l_res = ctx.cb.add_local(T_I64);
				let l_val = ctx.cb.add_local(T_I64);

				ctx.cb
					.local_get(l_frame)
					.i32_load(OFF_RESUME_MODE)
					.local_set(l_mode);
				ctx.cb
					.local_get(l_frame)
					.i64_load(OFF_SENT_VAL)
					.local_set(l_sent);
				ctx.cb
					.local_get(l_frame)
					.i32_const(RESUME_MODE_NORMAL)
					.i32_store(OFF_RESUME_MODE);

				ctx.cb
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + iter_temp * 8)
					.local_get(l_mode)
					.local_get(l_sent)
					.call(self.async_gen.fn_iter_step)
					.local_set(l_res);

				// Check if inner iterator threw an exception
				self.emit_check_active_exc(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);

				// If method was absent (l_res == VAL_UNDEF) for RETURN or THROW:
				ctx.cb
					.local_get(l_res)
					.extract_tag_hi()
					.i32_const(TAG_HI_OBJ)
					.op(OP_I32_NE)
					.if_(T_VOID);
				ctx.block_depth += 1;
				ctx.cb
					.local_get(l_mode)
					.i32_const(RESUME_MODE_RETURN)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.block_depth += 1;
				if let Some(f_bb) = finally_target {
					ctx.cb
						.local_get(l_frame)
						.i32_const(PENDING_RETURN)
						.i32_store(OFF_PENDING_MODE);
					ctx.cb
						.local_get(l_frame)
						.local_get(l_sent)
						.i64_store(OFF_PENDING_VAL);
					ctx.cb
						.local_get(l_frame)
						.i32_const(f_bb as i32)
						.i32_store(OFF_STATE_ID);
					ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
				} else {
					self.emit_complete_return(
						is_async,
						is_generator,
						l_frame,
						Some(l_sent),
						l_ret_val,
						exit_depth,
						ctx,
					);
				}
				ctx.block_depth -= 1;
				ctx.cb.end();
				ctx.cb
					.local_get(l_mode)
					.i32_const(RESUME_MODE_THROW)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.block_depth += 1;
				self.emit_exc_dispatch(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_sent,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
				ctx.block_depth -= 1;
				ctx.cb.end();
				// Otherwise treat as done with undefined
				if let Some(dst) = dst_temp {
					ctx.cb
						.local_get(l_frame)
						.i64_const(VAL_UNDEF)
						.i64_store(CORO_FRAME_HEADER_BYTES + dst * 8);
				}
				ctx.cb
					.local_get(l_frame)
					.i32_const(*done_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
				ctx.block_depth -= 1;
				ctx.cb.end();

				// Extract value and done from l_res
				ctx.cb
					.local_get(l_res)
					.i32_const(self.stdlib.str_value as i32)
					.call(self.fn_obj_get)
					.local_set(l_val);
				ctx.cb
					.local_get(l_res)
					.i32_const(self.stdlib.str_done as i32)
					.call(self.fn_obj_get)
					.call(self.fn_is_truthy)
					.if_(T_VOID);
				ctx.block_depth += 1;
				// If mode was RETURN and inner returned done=true, propagate return!
				ctx.cb
					.local_get(l_mode)
					.i32_const(RESUME_MODE_RETURN)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.block_depth += 1;
				if let Some(f_bb) = finally_target {
					ctx.cb
						.local_get(l_frame)
						.i32_const(PENDING_RETURN)
						.i32_store(OFF_PENDING_MODE);
					ctx.cb
						.local_get(l_frame)
						.local_get(l_val)
						.i64_store(OFF_PENDING_VAL);
					ctx.cb
						.local_get(l_frame)
						.i32_const(f_bb as i32)
						.i32_store(OFF_STATE_ID);
					ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
				} else {
					self.emit_complete_return(
						is_async,
						is_generator,
						l_frame,
						Some(l_val),
						l_ret_val,
						exit_depth,
						ctx,
					);
				}
				ctx.block_depth -= 1;
				ctx.cb.end();
				// Inner finished normally: yield* evaluates to l_val
				if let Some(dst) = dst_temp {
					ctx.cb
						.local_get(l_frame)
						.local_get(l_val)
						.i64_store(CORO_FRAME_HEADER_BYTES + dst * 8);
				}
				ctx.cb
					.local_get(l_frame)
					.i32_const(*done_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
				ctx.block_depth -= 1;
				ctx.cb.else_();
				ctx.block_depth += 1;
				// Not done: yield l_val and stay at self_bb
				ctx.cb
					.local_get(l_frame)
					.i32_const(*self_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb
					.local_get(l_frame)
					.i32_const(CORO_STATUS_SUSPENDED_YIELD)
					.i32_store(OFF_STATUS);
				if is_async && is_generator {
					ctx.cb
						.local_get(l_frame)
						.i64_load(OFF_STEP_PROMISE)
						.local_get(l_val)
						.i32_const(0)
						.call(self.async_gen.fn_make_iter_result)
						.call(self.stdlib.fn_promise_settle_resolve)
						.op(OP_DROP);
					ctx.cb.i64_const(VAL_UNDEF).local_set(l_ret_val);
				} else {
					ctx.cb
						.local_get(l_val)
						.i32_const(0)
						.call(self.async_gen.fn_make_iter_result)
						.local_set(l_ret_val);
				}
				ctx.cb.br(ctx.block_depth - exit_depth - 1);
				ctx.block_depth -= 1;
				ctx.cb.end();
			}
			Terminator::Return(val_temp) => {
				let vl = val_temp.map(|vt| {
					let l = ctx.cb.add_local(T_I64);
					ctx.cb
						.local_get(l_frame)
						.i64_load(CORO_FRAME_HEADER_BYTES + vt * 8)
						.local_set(l);
					l
				});
				self.emit_complete_return(
					is_async,
					is_generator,
					l_frame,
					vl,
					l_ret_val,
					exit_depth,
					ctx,
				);
			}
			Terminator::Throw(val_temp) => {
				let l_exc = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_frame)
					.i64_load(CORO_FRAME_HEADER_BYTES + val_temp * 8)
					.local_set(l_exc);
				self.emit_exc_dispatch(
					catch_target,
					finally_target,
					is_async,
					is_generator,
					l_frame,
					l_exc,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
			}
			Terminator::FinallyExit {
				normal_bb,
				outer_catch,
				outer_finally,
			} => {
				let l_pmode = ctx.cb.add_local(T_I32);
				let l_pval = ctx.cb.add_local(T_I64);
				ctx.cb
					.local_get(l_frame)
					.i32_load(OFF_PENDING_MODE)
					.local_set(l_pmode);
				ctx.cb
					.local_get(l_frame)
					.i64_load(OFF_PENDING_VAL)
					.local_set(l_pval);
				ctx.cb
					.local_get(l_frame)
					.i32_const(PENDING_NONE)
					.i32_store(OFF_PENDING_MODE);

				// PENDING_THROW
				ctx.cb
					.local_get(l_pmode)
					.i32_const(PENDING_THROW)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.block_depth += 1;
				self.emit_exc_dispatch(
					*outer_catch,
					*outer_finally,
					is_async,
					is_generator,
					l_frame,
					l_pval,
					l_ret_val,
					dispatch_depth,
					exit_depth,
					ctx,
				);
				ctx.block_depth -= 1;
				ctx.cb.end();

				// PENDING_RETURN
				ctx.cb
					.local_get(l_pmode)
					.i32_const(PENDING_RETURN)
					.op(OP_I32_EQ)
					.if_(T_VOID);
				ctx.block_depth += 1;
				if let Some(of_bb) = outer_finally {
					ctx.cb
						.local_get(l_frame)
						.i32_const(PENDING_RETURN)
						.i32_store(OFF_PENDING_MODE);
					ctx.cb
						.local_get(l_frame)
						.local_get(l_pval)
						.i64_store(OFF_PENDING_VAL);
					ctx.cb
						.local_get(l_frame)
						.i32_const(*of_bb as i32)
						.i32_store(OFF_STATE_ID);
					ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
				} else {
					self.emit_complete_return(
						is_async,
						is_generator,
						l_frame,
						Some(l_pval),
						l_ret_val,
						exit_depth,
						ctx,
					);
				}
				ctx.block_depth -= 1;
				ctx.cb.end();

				// Normal completion of finally
				ctx.cb
					.local_get(l_frame)
					.i32_const(*normal_bb as i32)
					.i32_store(OFF_STATE_ID);
				ctx.cb.br(ctx.block_depth - dispatch_depth - 1);
			}
		}
		Ok(())
	}
}
