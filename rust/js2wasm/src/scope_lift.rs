//! OXC-powered AST scope-lifting transform (`lift_scopes_for_suspend`).
//!
//! Lifts lexical variables in scopes that contain nested functions into
//! explicit heap `ScopeFrame` objects (`{ __vdom_scope__: 1, $parent, ... }`)
//! and lowers every function/arrow expression into a deterministic registered
//! factory (`__vdom_register_fn__`) + closure wrapper (`__vdom_make_closure__`).

use std::collections::{HashMap, HashSet};

use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::ast_visit::{Visit, walk};
use oxc::parser::{ParseOptions, Parser};
use oxc::span::{GetSpan, SourceType, Span};

use crate::json::push_json_str;

const STOMP_REGISTER_FN_KEY: &str = "__vdom_register_fn__";
const STOMP_MAKE_CLOSURE_KEY: &str = "__vdom_make_closure__";
const STOMP_SCOPE_TAG_KEY: &str = "__vdom_scope__";

fn push_usize_dec(out: &mut String, mut v: usize) {
	if v == 0 {
		out.push('0');
		return;
	}
	let mut buf = [0u8; 20];
	let mut i = 20usize;
	while v > 0 {
		i -= 1;
		buf[i] = b'0' + (v % 10) as u8;
		v /= 10;
	}
	// SAFETY: buf[i..20] contains only ASCII digits.
	out.push_str(unsafe { std::str::from_utf8_unchecked(&buf[i..20]) });
}

#[derive(Debug, Clone)]
pub struct LiftResult {
	pub code: String,
	pub lifted: bool,
	pub fn_ids: Vec<String>,
	pub reason: Option<String>,
}

impl LiftResult {
	pub fn meta_json(&self) -> String {
		let mut out = String::with_capacity(64 + self.fn_ids.len() * 16);
		out.push_str("{\"lifted\":");
		out.push_str(if self.lifted { "true" } else { "false" });
		out.push_str(",\"fnIds\":[");
		for (i, id) in self.fn_ids.iter().enumerate() {
			if i > 0 {
				out.push(',');
			}
			push_json_str(&mut out, id);
		}
		out.push(']');
		if let Some(ref reason) = self.reason {
			out.push_str(",\"reason\":");
			push_json_str(&mut out, reason);
		}
		out.push('}');
		out
	}
}

fn hash_source_hex8(source: &str) -> String {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	let mut h: u32 = 0x811c_9dc5;
	for &b in source.as_bytes() {
		h ^= b as u32;
		h = h.wrapping_mul(0x0100_0193);
	}
	let mut buf = [0u8; 8];
	for i in 0..8 {
		let shift = (7 - i) * 4;
		buf[i] = HEX[((h >> shift) & 0x0f) as usize];
	}
	// SAFETY: buf contains only ASCII lowercase hex digits.
	unsafe { String::from_utf8_unchecked(buf.to_vec()) }
}

#[derive(Debug, Clone)]
struct ScopeInfo {
	var_name: String,
	parent: Option<usize>,
	bindings: HashSet<String>,
	ordered_bindings: Vec<String>,
	has_nested_function: bool,
	is_function_scope: bool,
	is_program: bool,
	lifted: bool,
}

impl ScopeInfo {
	fn add_binding(&mut self, name: &str) {
		if !self.bindings.contains(name) {
			let owned = name.to_owned();
			self.bindings.insert(owned.clone());
			self.ordered_bindings.push(owned);
		}
	}
}

#[derive(Debug, Clone)]
struct Patch {
	start: usize,
	end: usize,
	text: String,
}

const MAX_LIFT_DEPTH: u32 = 256;

fn collect_binding_pattern_names(pattern: &BindingPattern<'_>, out: &mut Vec<String>) {
	collect_binding_pattern_names_depth(pattern, out, 0);
}

fn collect_binding_pattern_names_depth(
	pattern: &BindingPattern<'_>,
	out: &mut Vec<String>,
	depth: u32,
) {
	if depth >= MAX_LIFT_DEPTH {
		return;
	}
	match pattern {
		BindingPattern::BindingIdentifier(id) => {
			out.push(id.name.as_str().to_owned());
		}
		BindingPattern::AssignmentPattern(ap) => {
			collect_binding_pattern_names_depth(&ap.left, out, depth + 1);
		}
		BindingPattern::ArrayPattern(arr) => {
			for el in &arr.elements {
				if let Some(p) = el {
					collect_binding_pattern_names_depth(p, out, depth + 1);
				}
			}
			if let Some(rest) = &arr.rest {
				collect_binding_pattern_names_depth(&rest.argument, out, depth + 1);
			}
		}
		BindingPattern::ObjectPattern(obj) => {
			for prop in &obj.properties {
				collect_binding_pattern_names_depth(&prop.value, out, depth + 1);
			}
			if let Some(rest) = &obj.rest {
				collect_binding_pattern_names_depth(&rest.argument, out, depth + 1);
			}
		}
	}
}

fn collect_formal_params_names(params: &FormalParameters<'_>, out: &mut Vec<String>) {
	for p in &params.items {
		collect_binding_pattern_names(&p.pattern, out);
	}
	if let Some(rest) = &params.rest {
		collect_binding_pattern_names(&rest.rest.argument, out);
	}
}

fn apply_patches(source: &str, base_start: usize, base_end: usize, patches: &[Patch]) -> String {
	let mut sorted: Vec<&Patch> = patches
		.iter()
		.filter(|p| p.start >= base_start && p.end <= base_end)
		.collect();
	sorted.sort_by(|a, b| b.start.cmp(&a.start).then_with(|| b.end.cmp(&a.end)));

	// Filter out overlapping inner patches already subsumed by an outer replacement,
	// then apply in forward order into a single allocated String.
	let mut kept: Vec<&Patch> = Vec::with_capacity(sorted.len());
	let mut last_start = base_end.saturating_add(1);
	for p in sorted {
		if p.end > last_start {
			continue;
		}
		kept.push(p);
		last_start = p.start;
	}
	kept.reverse();

	let mut out = String::with_capacity(base_end.saturating_sub(base_start) + 64);
	let mut cursor = base_start;
	for p in kept {
		if p.start > cursor {
			out.push_str(&source[cursor..p.start]);
		}
		out.push_str(&p.text);
		cursor = p.end;
	}
	if cursor < base_end {
		out.push_str(&source[cursor..base_end]);
	}
	out
}

struct ScopeAnalyzer {
	scopes: Vec<ScopeInfo>,
	node_scopes: HashMap<(u32, u32), usize>,
	current_scope: usize,
	depth: u32,
	hit_max_depth: bool,
}

impl ScopeAnalyzer {
	fn new(root_var_name: String) -> Self {
		let root = ScopeInfo {
			var_name: root_var_name,
			parent: None,
			bindings: HashSet::new(),
			ordered_bindings: Vec::new(),
			has_nested_function: false,
			is_function_scope: false,
			is_program: true,
			lifted: false,
		};
		Self {
			scopes: vec![root],
			node_scopes: HashMap::new(),
			current_scope: 0,
			depth: 0,
			hit_max_depth: false,
		}
	}

	#[inline]
	fn enter_depth(&mut self) -> bool {
		if self.hit_max_depth {
			return false;
		}
		if self.depth >= MAX_LIFT_DEPTH {
			self.hit_max_depth = true;
			return false;
		}
		self.depth += 1;
		true
	}

	#[inline]
	fn exit_depth(&mut self) {
		self.depth -= 1;
	}

	fn make_scope(&mut self, parent: usize, is_function_scope: bool) -> usize {
		let id = self.scopes.len();
		let mut var_name = String::with_capacity(22);
		var_name.push_str("$s");
		push_usize_dec(&mut var_name, id);
		self.scopes.push(ScopeInfo {
			var_name,
			parent: Some(parent),
			bindings: HashSet::new(),
			ordered_bindings: Vec::new(),
			has_nested_function: false,
			is_function_scope,
			is_program: false,
			lifted: false,
		});
		id
	}

	fn mark_ancestors_have_nested_fn(&mut self, scope_id: usize) {
		let mut cur = Some(scope_id);
		while let Some(idx) = cur {
			self.scopes[idx].has_nested_function = true;
			cur = self.scopes[idx].parent;
		}
	}

	fn find_var_scope(&self, scope_id: usize) -> usize {
		let mut cur = Some(scope_id);
		while let Some(idx) = cur {
			if self.scopes[idx].is_function_scope || self.scopes[idx].is_program {
				return idx;
			}
			cur = self.scopes[idx].parent;
		}
		0
	}

	fn analyze_fn<'a>(&mut self, func: &Function<'a>, span: Span, is_decl: bool) {
		let cur = self.current_scope;
		// Top-level FunctionDeclarations (cur == 0) stay bound onto globalThis
		// so cross-script globals and suspendHeap global scanning see them.
		if is_decl && cur != 0 && let Some(id) = &func.id {
			self.scopes[cur].add_binding(id.name.as_str());
		}
		self.mark_ancestors_have_nested_fn(cur);
		let fn_scope = self.make_scope(cur, true);
		self.node_scopes.insert((span.start, span.end), fn_scope);
		if !is_decl && let Some(id) = &func.id {
			self.scopes[fn_scope].add_binding(id.name.as_str());
		}
		let mut names = Vec::new();
		collect_formal_params_names(&func.params, &mut names);
		for n in &names {
			self.scopes[fn_scope].add_binding(n);
		}
		let saved = self.current_scope;
		self.current_scope = fn_scope;
		walk::walk_formal_parameters(self, &func.params);
		if let Some(body) = &func.body {
			walk::walk_function_body(self, body);
		}
		self.current_scope = saved;
	}

	fn analyze_arrow<'a>(&mut self, arrow: &ArrowFunctionExpression<'a>) {
		let cur = self.current_scope;
		self.mark_ancestors_have_nested_fn(cur);
		let fn_scope = self.make_scope(cur, true);
		self.node_scopes
			.insert((arrow.span.start, arrow.span.end), fn_scope);
		let mut names = Vec::new();
		collect_formal_params_names(&arrow.params, &mut names);
		for n in &names {
			self.scopes[fn_scope].add_binding(n);
		}
		let saved = self.current_scope;
		self.current_scope = fn_scope;
		walk::walk_formal_parameters(self, &arrow.params);
		walk::walk_arrow_function_body(self, &arrow.body);
		self.current_scope = saved;
	}

	fn analyze_block<'a>(&mut self, block: &BlockStatement<'a>) {
		let cur = self.current_scope;
		let block_scope = self.make_scope(cur, false);
		self.node_scopes
			.insert((block.span.start, block.span.end), block_scope);
		self.current_scope = block_scope;
		for stmt in &block.body {
			self.visit_statement(stmt);
		}
		self.current_scope = cur;
	}

	fn analyze_catch<'a>(&mut self, catch: &CatchClause<'a>) {
		let cur = self.current_scope;
		let catch_scope = self.make_scope(cur, false);
		self.node_scopes
			.insert((catch.span.start, catch.span.end), catch_scope);
		if let Some(param) = &catch.param {
			let mut names = Vec::new();
			collect_binding_pattern_names(&param.pattern, &mut names);
			for n in &names {
				self.scopes[catch_scope].add_binding(n);
			}
		}
		self.current_scope = catch_scope;
		if let Some(param) = &catch.param {
			walk::walk_binding_pattern(self, &param.pattern);
		}
		for stmt in &catch.body.body {
			self.visit_statement(stmt);
		}
		self.current_scope = cur;
	}
}

impl<'a> Visit<'a> for ScopeAnalyzer {
	fn visit_variable_declaration(&mut self, decl: &VariableDeclaration<'a>) {
		if !self.enter_depth() {
			return;
		}
		let target_scope = if decl.kind == VariableDeclarationKind::Var {
			self.find_var_scope(self.current_scope)
		} else {
			self.current_scope
		};
		// Keep program-level `var` declarations on globalThis rather than $s0_<hash>.
		let is_top_var = decl.kind == VariableDeclarationKind::Var && target_scope == 0;
		for d in &decl.declarations {
			if !is_top_var {
				let mut names = Vec::new();
				collect_binding_pattern_names(&d.id, &mut names);
				for n in &names {
					self.scopes[target_scope].add_binding(n);
				}
			}
			walk::walk_binding_pattern(self, &d.id);
			if let Some(init) = &d.init {
				self.visit_expression(init);
			}
		}
		self.exit_depth();
	}

	fn visit_statement(&mut self, stmt: &Statement<'a>) {
		if !self.enter_depth() {
			return;
		}
		match stmt {
			Statement::FunctionDeclaration(func) => {
				self.analyze_fn(func, func.span, true);
			}
			Statement::ClassDeclaration(cls) => {
				if let Some(id) = &cls.id {
					self.scopes[self.current_scope].add_binding(id.name.as_str());
				}
				walk::walk_class(self, cls);
			}
			Statement::BlockStatement(block) => {
				self.analyze_block(block);
			}
			Statement::TryStatement(try_stmt) => {
				self.analyze_block(&try_stmt.block);
				if let Some(handler) = &try_stmt.handler {
					self.analyze_catch(handler);
				}
				if let Some(finalizer) = &try_stmt.finalizer {
					self.analyze_block(finalizer);
				}
			}
			Statement::ForStatement(for_stmt) => {
				let has_lexical_init = matches!(
					&for_stmt.init,
					Some(ForStatementInit::VariableDeclaration(decl))
						if decl.kind != VariableDeclarationKind::Var
				);
				if has_lexical_init {
					let cur = self.current_scope;
					let for_scope = self.make_scope(cur, false);
					self.node_scopes
						.insert((for_stmt.span.start, for_stmt.span.end), for_scope);
					self.current_scope = for_scope;
					if let Some(init) = &for_stmt.init {
						walk::walk_for_statement_init(self, init);
					}
					if let Some(test) = &for_stmt.test {
						self.visit_expression(test);
					}
					if let Some(update) = &for_stmt.update {
						self.visit_expression(update);
					}
					self.visit_statement(&for_stmt.body);
					self.current_scope = cur;
				} else {
					walk::walk_statement(self, stmt);
				}
			}
			Statement::ForInStatement(for_in) => {
				let has_lexical_left = matches!(
					&for_in.left,
					ForStatementLeft::VariableDeclaration(decl)
						if decl.kind != VariableDeclarationKind::Var
				);
				if has_lexical_left {
					let cur = self.current_scope;
					let for_scope = self.make_scope(cur, false);
					self.node_scopes
						.insert((for_in.span.start, for_in.span.end), for_scope);
					self.current_scope = for_scope;
					walk::walk_for_statement_left(self, &for_in.left);
					self.visit_expression(&for_in.right);
					self.visit_statement(&for_in.body);
					self.current_scope = cur;
				} else {
					walk::walk_statement(self, stmt);
				}
			}
			Statement::ForOfStatement(for_of) => {
				let has_lexical_left = matches!(
					&for_of.left,
					ForStatementLeft::VariableDeclaration(decl)
						if decl.kind != VariableDeclarationKind::Var
				);
				if has_lexical_left {
					let cur = self.current_scope;
					let for_scope = self.make_scope(cur, false);
					self.node_scopes
						.insert((for_of.span.start, for_of.span.end), for_scope);
					self.current_scope = for_scope;
					walk::walk_for_statement_left(self, &for_of.left);
					self.visit_expression(&for_of.right);
					self.visit_statement(&for_of.body);
					self.current_scope = cur;
				} else {
					walk::walk_statement(self, stmt);
				}
			}
			_ => walk::walk_statement(self, stmt),
		}
		self.exit_depth();
	}

	fn visit_function(&mut self, func: &Function<'a>, _flags: oxc::syntax::scope::ScopeFlags) {
		if !self.enter_depth() {
			return;
		}
		self.analyze_fn(func, func.span, false);
		self.exit_depth();
	}

	fn visit_expression(&mut self, expr: &Expression<'a>) {
		if !self.enter_depth() {
			return;
		}
		match expr {
			Expression::FunctionExpression(func) => {
				self.analyze_fn(func, func.span, false);
			}
			Expression::ArrowFunctionExpression(arrow) => {
				self.analyze_arrow(arrow);
			}
			_ => walk::walk_expression(self, expr),
		}
		self.exit_depth();
	}
}

struct LiftCtx<'s> {
	source: &'s str,
	script_id: &'s str,
	scopes: Vec<ScopeInfo>,
	node_scopes: HashMap<(u32, u32), usize>,
	registered_factories: Vec<String>,
	fn_ids: Vec<String>,
	fn_seq: usize,
}

impl<'s> LiftCtx<'s> {
	fn find_var_scope(&self, scope_id: usize) -> usize {
		let mut cur = Some(scope_id);
		while let Some(idx) = cur {
			if self.scopes[idx].is_function_scope || self.scopes[idx].is_program {
				return idx;
			}
			cur = self.scopes[idx].parent;
		}
		0
	}

	fn nearest_lifted_scope(&self, scope_id: Option<usize>) -> Option<usize> {
		let mut cur = scope_id;
		while let Some(idx) = cur {
			if self.scopes[idx].lifted {
				return Some(idx);
			}
			cur = self.scopes[idx].parent;
		}
		None
	}

	fn resolve_lifted_ref(
		&self,
		name: &str,
		lexical_scope: usize,
		active_scope_param: Option<usize>,
	) -> Option<String> {
		let mut owner = Some(lexical_scope);
		while let Some(owner_idx) = owner {
			if self.scopes[owner_idx].bindings.contains(name) {
				if !self.scopes[owner_idx].lifted {
					return None;
				}
				let Some(active_idx) = active_scope_param else {
					let vn = &self.scopes[owner_idx].var_name;
					let mut out = String::with_capacity(vn.len() + 1 + name.len());
					out.push_str(vn);
					out.push('.');
					out.push_str(name);
					return Some(out);
				};
				let mut cur = Some(active_idx);
				let mut hops = 0usize;
				let mut found = false;
				while let Some(c_idx) = cur {
					if c_idx == owner_idx {
						found = true;
						break;
					}
					let mut next_parent = self.scopes[c_idx].parent;
					while let Some(np) = next_parent {
						if self.scopes[np].lifted {
							break;
						}
						next_parent = self.scopes[np].parent;
					}
					cur = next_parent;
					hops += 1;
				}
				let base = if found {
					&self.scopes[active_idx].var_name
				} else {
					hops = 0;
					&self.scopes[owner_idx].var_name
				};
				let mut out = String::with_capacity(base.len() + hops * 8 + 1 + name.len());
				out.push_str(base);
				for _ in 0..hops {
					out.push_str(".$parent");
				}
				out.push('.');
				out.push_str(name);
				return Some(out);
			}
			owner = self.scopes[owner_idx].parent;
		}
		None
	}

	fn rewrite_expr_slice(
		&mut self,
		expr: &Expression<'_>,
		lexical_scope: usize,
		active_lifted: Option<usize>,
	) -> String {
		let span = expr.span();
		let mut local_patches = Vec::new();
		{
			let mut rw = NodeRewriter {
				ctx: self,
				lexical_scope,
				active_lifted,
				patches: &mut local_patches,
			};
			rw.visit_expression(expr);
		}
		apply_patches(
			self.source,
			span.start as usize,
			span.end as usize,
			&local_patches,
		)
	}

	fn rewrite_param_slice(
		&mut self,
		param: &FormalParameter<'_>,
		lexical_scope: usize,
		active_lifted: Option<usize>,
	) -> String {
		let span = param.span;
		let mut local_patches = Vec::new();
		{
			let mut rw = NodeRewriter {
				ctx: self,
				lexical_scope,
				active_lifted,
				patches: &mut local_patches,
			};
			rw.visit_formal_parameter(param);
		}
		apply_patches(
			self.source,
			span.start as usize,
			span.end as usize,
			&local_patches,
		)
	}

	fn rewrite_class_slice(
		&mut self,
		cls: &Class<'_>,
		lexical_scope: usize,
		active_lifted: Option<usize>,
	) -> String {
		let span = cls.span;
		let mut local_patches = Vec::new();
		{
			let mut rw = NodeRewriter {
				ctx: self,
				lexical_scope,
				active_lifted,
				patches: &mut local_patches,
			};
			walk::walk_class(&mut rw, cls);
		}
		apply_patches(
			self.source,
			span.start as usize,
			span.end as usize,
			&local_patches,
		)
	}

	fn rewrite_stmt_slice(
		&mut self,
		stmt: &Statement<'_>,
		lexical_scope: usize,
		active_lifted: Option<usize>,
	) -> String {
		let span = stmt.span();
		let mut local_patches = Vec::new();
		{
			let mut rw = NodeRewriter {
				ctx: self,
				lexical_scope,
				active_lifted,
				patches: &mut local_patches,
			};
			rw.visit_statement(stmt);
		}
		apply_patches(
			self.source,
			span.start as usize,
			span.end as usize,
			&local_patches,
		)
	}

	fn rewrite_block_inner(
		&mut self,
		stmts: &[Statement<'_>],
		start: usize,
		end: usize,
		lexical_scope: usize,
		active_lifted: Option<usize>,
	) -> (Vec<String>, String) {
		let mut body_patches = Vec::new();
		let mut hoisted_decls = Vec::new();
		for stmt in stmts {
			if let Statement::FunctionDeclaration(func) = stmt
				&& let Some(id) = &func.id
			{
				let decl_name = id.name.as_str();
				let (_, closure_expr) =
					self.lift_function_node(func, lexical_scope, active_lifted);
				let decl = match self.resolve_lifted_ref(decl_name, lexical_scope, active_lifted) {
					Some(target_ref) if target_ref != decl_name => {
						let mut s = String::with_capacity(target_ref.len() + closure_expr.len() + 4);
						s.push_str(&target_ref);
						s.push_str(" = ");
						s.push_str(&closure_expr);
						s.push(';');
						s
					}
					_ => {
						let mut s = String::with_capacity(4 + decl_name.len() + closure_expr.len() + 4);
						s.push_str("var ");
						s.push_str(decl_name);
						s.push_str(" = ");
						s.push_str(&closure_expr);
						s.push(';');
						s
					}
				};
				hoisted_decls.push(decl);
				body_patches.push(Patch {
					start: func.span.start as usize,
					end: func.span.end as usize,
					text: String::new(),
				});
			} else {
				let mut rw = NodeRewriter {
					ctx: self,
					lexical_scope,
					active_lifted,
					patches: &mut body_patches,
				};
				rw.visit_statement(stmt);
			}
		}
		let inner_text = if end >= start {
			apply_patches(self.source, start, end, &body_patches)
		} else {
			String::new()
		};
		(hoisted_decls, inner_text)
	}
	fn rewrite_rest_param_slice(
		&mut self,
		rest: &FormalParameterRest<'_>,
		lexical_scope: usize,
		active_lifted: Option<usize>,
	) -> String {
		let span = rest.span;
		let mut local_patches = Vec::new();
		{
			let mut rw = NodeRewriter {
				ctx: self,
				lexical_scope,
				active_lifted,
				patches: &mut local_patches,
			};
			rw.visit_formal_parameter_rest(rest);
		}
		apply_patches(
			self.source,
			span.start as usize,
			span.end as usize,
			&local_patches,
		)
	}

	fn emit_lifted_pattern(
		&mut self,
		pattern: &BindingPattern<'_>,
		lexical_scope: usize,
		active_lifted: Option<usize>,
	) -> String {
		match pattern {
			BindingPattern::BindingIdentifier(id) => {
				let name = id.name.as_str();
				self.resolve_lifted_ref(name, lexical_scope, active_lifted)
					.unwrap_or_else(|| name.to_owned())
			}
			BindingPattern::AssignmentPattern(ap) => {
				let left = self.emit_lifted_pattern(&ap.left, lexical_scope, active_lifted);
				let right = self.rewrite_expr_slice(&ap.right, lexical_scope, active_lifted);
				let mut s = String::with_capacity(left.len() + right.len() + 3);
				s.push_str(&left);
				s.push_str(" = ");
				s.push_str(&right);
				s
			}
			BindingPattern::ArrayPattern(arr) => {
				let mut out = String::with_capacity(arr.elements.len() * 8 + 2);
				out.push('[');
				let mut first = true;
				for el in &arr.elements {
					if !first {
						out.push_str(", ");
					}
					first = false;
					if let Some(p) = el {
						out.push_str(&self.emit_lifted_pattern(p, lexical_scope, active_lifted));
					}
				}
				if let Some(rest) = &arr.rest {
					if !first {
						out.push_str(", ");
					}
					out.push_str("...");
					out.push_str(&self.emit_lifted_pattern(
						&rest.argument,
						lexical_scope,
						active_lifted,
					));
				}
				out.push(']');
				out
			}
			BindingPattern::ObjectPattern(obj) => {
				let mut out = String::with_capacity(obj.properties.len() * 12 + 4);
				out.push_str("{ ");
				let mut first = true;
				for prop in &obj.properties {
					if !first {
						out.push_str(", ");
					}
					first = false;
					if prop.computed {
						out.push('[');
						if let Some(expr) = prop.key.as_expression() {
							out.push_str(&self.rewrite_expr_slice(
								expr,
								lexical_scope,
								active_lifted,
							));
						} else {
							let s = prop.key.span();
							out.push_str(&self.source[s.start as usize..s.end as usize]);
						}
						out.push(']');
					} else {
						let s = prop.key.span();
						out.push_str(&self.source[s.start as usize..s.end as usize]);
					}
					out.push_str(": ");
					out.push_str(&self.emit_lifted_pattern(
						&prop.value,
						lexical_scope,
						active_lifted,
					));
				}
				if let Some(rest) = &obj.rest {
					if !first {
						out.push_str(", ");
					}
					out.push_str("...");
					out.push_str(&self.emit_lifted_pattern(
						&rest.argument,
						lexical_scope,
						active_lifted,
					));
				}
				out.push_str(" }");
				out
			}
		}
	}

	fn lift_function_common(
		&mut self,
		span: Span,
		is_arrow: bool,
		is_async: bool,
		is_generator: bool,
		fn_name: &str,
		params: &FormalParameters<'_>,
		body_block: Option<&FunctionBody<'_>>,
		body_expr: Option<&Expression<'_>>,
		parent_lexical_scope: usize,
		_parent_active_lifted: Option<usize>,
	) -> (String, String) {
		let mut fn_id = String::with_capacity(self.script_id.len() + 14);
		fn_id.push_str(&self.script_id);
		fn_id.push_str("#fn");
		{
			let mut buf = [0u8; 20];
			let mut pos = 20usize;
			let mut n = self.fn_seq;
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
			// SAFETY: buf[pos..20] contains only ASCII digits.
			fn_id.push_str(unsafe { std::str::from_utf8_unchecked(&buf[pos..20]) });
		}
		self.fn_seq += 1;
		self.fn_ids.push(fn_id.clone());

		let fn_scope = self.node_scopes[&(span.start, span.end)];
		let outer_param_scope = self.nearest_lifted_scope(Some(parent_lexical_scope));
		let outer_param_name = outer_param_scope
			.map(|idx| self.scopes[idx].var_name.as_str())
			.unwrap_or("$sP");

		let fn_scope_lifted = self.scopes[fn_scope].lifted;
		let fn_scope_var = self.scopes[fn_scope].var_name.clone();
		let body_active_lifted = if fn_scope_lifted {
			Some(fn_scope)
		} else {
			outer_param_scope
		};

		let mut param_texts: Vec<String> = Vec::with_capacity(params.items.len() + 2);
		param_texts.push(outer_param_name.to_owned());
		let mut param_names: Vec<String> = Vec::new();
		let mut param_init_stmts: Vec<String> = Vec::new();

		if fn_scope_lifted {
			for (idx, p) in params.items.iter().enumerate() {
				if let BindingPattern::BindingIdentifier(id) = &p.pattern
					&& p.initializer.is_none()
				{
					let name = id.name.as_str().to_owned();
					param_names.push(name.clone());
					param_texts.push(name);
				} else {
					let mut synth = String::with_capacity(23);
					synth.push_str("__p");
					push_usize_dec(&mut synth, idx);
					param_texts.push(synth.clone());
					if let Some(init_expr) = &p.initializer {
						let rhs = self.rewrite_expr_slice(
							init_expr,
							fn_scope,
							body_active_lifted,
						);
						if let BindingPattern::BindingIdentifier(id) = &p.pattern {
							let lhs = self
								.resolve_lifted_ref(
									id.name.as_str(),
									fn_scope,
									body_active_lifted,
								)
								.unwrap_or_else(|| id.name.as_str().to_owned());
							let mut stmt = String::with_capacity(
								lhs.len() + synth.len() * 2 + rhs.len() + 20,
							);
							stmt.push_str(&lhs);
							stmt.push_str(" = ");
							stmt.push_str(&synth);
							stmt.push_str(" === void 0 ? (");
							stmt.push_str(&rhs);
							stmt.push_str(") : ");
							stmt.push_str(&synth);
							stmt.push(';');
							param_init_stmts.push(stmt);
						} else {
							let lhs = self.emit_lifted_pattern(
								&p.pattern,
								fn_scope,
								body_active_lifted,
							);
							let mut stmt = String::with_capacity(
								lhs.len() + synth.len() * 2 + rhs.len() + 22,
							);
							stmt.push('(');
							stmt.push_str(&lhs);
							stmt.push_str(" = ");
							stmt.push_str(&synth);
							stmt.push_str(" === void 0 ? (");
							stmt.push_str(&rhs);
							stmt.push_str(") : ");
							stmt.push_str(&synth);
							stmt.push_str(");");
							param_init_stmts.push(stmt);
						}
					} else if let BindingPattern::AssignmentPattern(ap) = &p.pattern {
						let rhs = self.rewrite_expr_slice(
							&ap.right,
							fn_scope,
							body_active_lifted,
						);
						if let BindingPattern::BindingIdentifier(id) = &ap.left {
							let lhs = self
								.resolve_lifted_ref(
									id.name.as_str(),
									fn_scope,
									body_active_lifted,
								)
								.unwrap_or_else(|| id.name.as_str().to_owned());
							let mut stmt = String::with_capacity(
								lhs.len() + synth.len() * 2 + rhs.len() + 20,
							);
							stmt.push_str(&lhs);
							stmt.push_str(" = ");
							stmt.push_str(&synth);
							stmt.push_str(" === void 0 ? (");
							stmt.push_str(&rhs);
							stmt.push_str(") : ");
							stmt.push_str(&synth);
							stmt.push(';');
							param_init_stmts.push(stmt);
						} else {
							let lhs = self.emit_lifted_pattern(
								&ap.left,
								fn_scope,
								body_active_lifted,
							);
							let mut stmt = String::with_capacity(
								lhs.len() + synth.len() * 2 + rhs.len() + 22,
							);
							stmt.push('(');
							stmt.push_str(&lhs);
							stmt.push_str(" = ");
							stmt.push_str(&synth);
							stmt.push_str(" === void 0 ? (");
							stmt.push_str(&rhs);
							stmt.push_str(") : ");
							stmt.push_str(&synth);
							stmt.push_str(");");
							param_init_stmts.push(stmt);
						}
					} else {
						let lhs = self.emit_lifted_pattern(
							&p.pattern,
							fn_scope,
							body_active_lifted,
						);
						let mut stmt = String::with_capacity(lhs.len() + synth.len() + 6);
						stmt.push('(');
						stmt.push_str(&lhs);
						stmt.push_str(" = ");
						stmt.push_str(&synth);
						stmt.push_str(");");
						param_init_stmts.push(stmt);
					}
				}
			}
			if let Some(rest) = &params.rest {
				if let BindingPattern::BindingIdentifier(id) = &rest.rest.argument {
					let name = id.name.as_str().to_owned();
					param_names.push(name.clone());
					let mut pt = String::with_capacity(3 + name.len());
					pt.push_str("...");
					pt.push_str(&name);
					param_texts.push(pt);
				} else {
					let mut synth = String::with_capacity(23);
					synth.push_str("__p");
					push_usize_dec(&mut synth, params.items.len());
					let mut pt = String::with_capacity(3 + synth.len());
					pt.push_str("...");
					pt.push_str(&synth);
					param_texts.push(pt);
					let lhs = self.emit_lifted_pattern(
						&rest.rest.argument,
						fn_scope,
						body_active_lifted,
					);
					let mut stmt = String::with_capacity(lhs.len() + synth.len() + 6);
					stmt.push('(');
					stmt.push_str(&lhs);
					stmt.push_str(" = ");
					stmt.push_str(&synth);
					stmt.push_str(");");
					param_init_stmts.push(stmt);
				}
			}
		} else {
			for p in &params.items {
				collect_binding_pattern_names(&p.pattern, &mut param_names);
				param_texts.push(self.rewrite_param_slice(
					p,
					fn_scope,
					body_active_lifted,
				));
			}
			if let Some(rest) = &params.rest {
				collect_binding_pattern_names(&rest.rest.argument, &mut param_names);
				param_texts.push(self.rewrite_rest_param_slice(
					rest,
					fn_scope,
					body_active_lifted,
				));
			}
		}

		let body_code = if let Some(expr) = body_expr {
			let expr_text = self.rewrite_expr_slice(expr, fn_scope, body_active_lifted);
			if fn_scope_lifted {
				let parent_expr = if outer_param_scope.is_some() {
					outer_param_scope
						.map(|idx| self.scopes[idx].var_name.as_str())
						.unwrap_or("$sP")
				} else {
					"null"
				};
				let mut out = String::with_capacity(expr_text.len() + 64);
				out.push_str("{ const ");
				out.push_str(&fn_scope_var);
				out.push_str(" = { ");
				out.push_str(STOMP_SCOPE_TAG_KEY);
				out.push_str(": 1, $parent: ");
				out.push_str(parent_expr);
				for name in &param_names {
					out.push_str(", ");
					out.push_str(name);
				}
				out.push_str(" };\n");
				for stmt in &param_init_stmts {
					out.push_str(stmt);
					out.push('\n');
				}
				out.push_str("return (");
				out.push_str(&expr_text);
				out.push_str("); }");
				out
			} else {
				let mut out = String::with_capacity(expr_text.len() + 14);
				out.push_str("{ return (");
				out.push_str(&expr_text);
				out.push_str("); }");
				out
			}
		} else if let Some(body) = body_block {
			let inner_start = (body.span.start as usize).saturating_add(1);
			let inner_end = (body.span.end as usize).saturating_sub(1);
			let (hoisted_decls, inner_text) = self.rewrite_block_inner(
				&body.statements,
				inner_start,
				inner_end,
				fn_scope,
				body_active_lifted,
			);
			let mut out = String::with_capacity(inner_text.len() + 96);
			out.push_str("{\n");
			if fn_scope_lifted {
				let parent_expr = if outer_param_scope.is_some() {
					outer_param_scope
						.map(|idx| self.scopes[idx].var_name.as_str())
						.unwrap_or("$sP")
				} else {
					"null"
				};
				out.push_str("const ");
				out.push_str(&fn_scope_var);
				out.push_str(" = { ");
				out.push_str(STOMP_SCOPE_TAG_KEY);
				out.push_str(": 1, $parent: ");
				out.push_str(parent_expr);
				for name in &param_names {
					out.push_str(", ");
					out.push_str(name);
				}
				out.push_str(" };\n");
			}
			for stmt in &param_init_stmts {
				out.push_str(stmt);
				out.push('\n');
			}
			for decl in &hoisted_decls {
				out.push_str(decl);
				out.push('\n');
			}
			out.push_str(&inner_text);
			out.push_str("\n}");
			out
		} else {
			"{}".to_owned()
		};

		let mut factory_code = String::with_capacity(body_code.len() + param_texts.len() * 8 + 20);
		if is_async {
			factory_code.push_str("async ");
		}
		factory_code.push_str("function");
		if is_generator {
			factory_code.push('*');
		}
		factory_code.push('(');
		for (i, p) in param_texts.iter().enumerate() {
			if i > 0 {
				factory_code.push_str(", ");
			}
			factory_code.push_str(p);
		}
		factory_code.push_str(") ");
		factory_code.push_str(&body_code);
		let mut reg = String::with_capacity(
			STOMP_REGISTER_FN_KEY.len() + fn_id.len() + factory_code.len() * 2 + 16,
		);
		reg.push_str(STOMP_REGISTER_FN_KEY);
		reg.push('(');
		push_json_str(&mut reg, &fn_id);
		reg.push_str(", ");
		reg.push_str(&factory_code);
		reg.push_str(", ");
		push_json_str(&mut reg, &factory_code);
		reg.push_str(");");
		self.registered_factories.push(reg);

		let scope_arg = outer_param_scope
			.map(|idx| self.scopes[idx].var_name.as_str())
			.unwrap_or("null");
		let this_arg = if is_arrow { "this" } else { "undefined" };
		let mut closure_expr = String::with_capacity(
			STOMP_MAKE_CLOSURE_KEY.len()
				+ fn_id.len()
				+ scope_arg.len()
				+ this_arg.len()
				+ fn_name.len()
				+ 16,
		);
		closure_expr.push_str(STOMP_MAKE_CLOSURE_KEY);
		closure_expr.push('(');
		push_json_str(&mut closure_expr, &fn_id);
		closure_expr.push_str(", ");
		closure_expr.push_str(scope_arg);
		closure_expr.push_str(", ");
		closure_expr.push_str(this_arg);
		closure_expr.push_str(", ");
		push_json_str(&mut closure_expr, fn_name);
		closure_expr.push(')');
		(fn_id, closure_expr)
	}

	fn lift_function_node(
		&mut self,
		func: &Function<'_>,
		parent_lexical_scope: usize,
		parent_active_lifted: Option<usize>,
	) -> (String, String) {
		let fn_name = func
			.id
			.as_ref()
			.map(|id| id.name.as_str())
			.unwrap_or("");
		self.lift_function_common(
			func.span,
			false,
			func.r#async,
			func.generator,
			fn_name,
			&func.params,
			func.body.as_deref(),
			None,
			parent_lexical_scope,
			parent_active_lifted,
		)
	}

	fn lift_arrow_node(
		&mut self,
		arrow: &ArrowFunctionExpression<'_>,
		parent_lexical_scope: usize,
		parent_active_lifted: Option<usize>,
	) -> (String, String) {
		let (body_block, body_expr) = match &arrow.body {
			ArrowFunctionBody::FunctionBody(b) => (Some(b.as_ref()), None),
			other => (None, Some(other.to_expression())),
		};
		self.lift_function_common(
			arrow.span,
			true,
			arrow.r#async,
			false,
			"",
			&arrow.params,
			body_block,
			body_expr,
			parent_lexical_scope,
			parent_active_lifted,
		)
	}

	fn rewrite_var_decl(
		&mut self,
		decl: &VariableDeclaration<'_>,
		lexical_scope: usize,
		active_lifted: Option<usize>,
		patches: &mut Vec<Patch>,
		is_for_init: bool,
		is_for_in_or_of: bool,
	) {
		let target_scope = if decl.kind == VariableDeclarationKind::Var {
			self.find_var_scope(lexical_scope)
		} else {
			lexical_scope
		};
		let is_top_var = decl.kind == VariableDeclarationKind::Var && target_scope == 0;
		if is_top_var || !self.scopes[target_scope].lifted {
			let mut rw = NodeRewriter {
				ctx: self,
				lexical_scope,
				active_lifted,
				patches,
			};
			for d in &decl.declarations {
				walk::walk_binding_pattern(&mut rw, &d.id);
				if let Some(init) = &d.init {
					rw.visit_expression(init);
				}
			}
			return;
		}
		if is_for_in_or_of && decl.declarations.len() == 1 {
			let lhs = self.emit_lifted_pattern(
				&decl.declarations[0].id,
				lexical_scope,
				active_lifted,
			);
			patches.push(Patch {
				start: decl.span.start as usize,
				end: decl.span.end as usize,
				text: lhs,
			});
			return;
		}
		let mut text = String::with_capacity(decl.declarations.len() * 16 + 8);
		let mut count = 0usize;
		for d in &decl.declarations {
			let lhs = self.emit_lifted_pattern(&d.id, lexical_scope, active_lifted);
			if let Some(init) = &d.init {
				if count > 0 {
					text.push_str(", ");
				}
				count += 1;
				let rhs = self.rewrite_expr_slice(init, lexical_scope, active_lifted);
				text.push('(');
				text.push_str(&lhs);
				text.push_str(" = ");
				text.push_str(&rhs);
				text.push(')');
			} else if matches!(d.id, BindingPattern::BindingIdentifier(_)) {
				if count > 0 {
					text.push_str(", ");
				}
				count += 1;
				text.push('(');
				text.push_str(&lhs);
				text.push_str(" = void 0)");
			}
		}
		if count == 0 {
			text.push_str("void 0");
		}
		let end = decl.span.end as usize;
		let ends_with_semi = end > 0 && self.source.as_bytes().get(end - 1) == Some(&b';');
		if !is_for_init && ends_with_semi {
			text.push(';');
		}
		patches.push(Patch {
			start: decl.span.start as usize,
			end,
			text,
		});
	}
}

struct NodeRewriter<'a, 's> {
	ctx: &'a mut LiftCtx<'s>,
	lexical_scope: usize,
	active_lifted: Option<usize>,
	patches: &'a mut Vec<Patch>,
}

impl<'a, 's, 'ast> Visit<'ast> for NodeRewriter<'a, 's> {
	fn visit_expression(&mut self, expr: &Expression<'ast>) {
		match expr {
			Expression::FunctionExpression(func) => {
				let (_, closure_expr) =
					self.ctx
						.lift_function_node(func, self.lexical_scope, self.active_lifted);
				self.patches.push(Patch {
					start: func.span.start as usize,
					end: func.span.end as usize,
					text: closure_expr,
				});
			}
			Expression::ArrowFunctionExpression(arrow) => {
				let (_, closure_expr) =
					self.ctx
						.lift_arrow_node(arrow, self.lexical_scope, self.active_lifted);
				self.patches.push(Patch {
					start: arrow.span.start as usize,
					end: arrow.span.end as usize,
					text: closure_expr,
				});
			}
			_ => walk::walk_expression(self, expr),
		}
	}

	fn visit_statement(&mut self, stmt: &Statement<'ast>) {
		match stmt {
			Statement::FunctionDeclaration(func) => {
				let decl_name = func
					.id
					.as_ref()
					.map(|id| id.name.as_str())
					.unwrap_or("");
				let (_, closure_expr) =
					self.ctx
						.lift_function_node(func, self.lexical_scope, self.active_lifted);
				if !decl_name.is_empty() {
					let ref_expr = self.ctx.resolve_lifted_ref(
						decl_name,
						self.lexical_scope,
						self.active_lifted,
					);
					let text = match ref_expr {
						Some(r) => {
							let mut s = String::with_capacity(r.len() + closure_expr.len() + 4);
							s.push_str(&r);
							s.push_str(" = ");
							s.push_str(&closure_expr);
							s.push(';');
							s
						}
						None => {
							if self.lexical_scope == 0 {
								let mut s = String::with_capacity(
									decl_name.len() * 2 + closure_expr.len() + 24,
								);
								s.push_str("var ");
								s.push_str(decl_name);
								s.push_str(" = (globalThis.");
								s.push_str(decl_name);
								s.push_str(" = ");
								s.push_str(&closure_expr);
								s.push_str(");");
								s
							} else {
								let mut s =
									String::with_capacity(decl_name.len() + closure_expr.len() + 8);
								s.push_str("var ");
								s.push_str(decl_name);
								s.push_str(" = ");
								s.push_str(&closure_expr);
								s.push(';');
								s
							}
						}
					};
					self.patches.push(Patch {
						start: func.span.start as usize,
						end: func.span.end as usize,
						text,
					});
				}
			}
			Statement::ClassDeclaration(cls) => {
				if let Some(id) = &cls.id
					&& let Some(ref_expr) = self.ctx.resolve_lifted_ref(
						id.name.as_str(),
						self.lexical_scope,
						self.active_lifted,
					)
				{
					let cls_text =
						self.ctx
							.rewrite_class_slice(cls, self.lexical_scope, self.active_lifted);
					let mut text = String::with_capacity(ref_expr.len() + cls_text.len() + 6);
					text.push_str(&ref_expr);
					text.push_str(" = (");
					text.push_str(&cls_text);
					text.push_str(");");
					self.patches.push(Patch {
						start: cls.span.start as usize,
						end: cls.span.end as usize,
						text,
					});
					return;
				}
				walk::walk_class(self, cls);
			}
			Statement::BlockStatement(block) => {
				self.visit_block_statement(block);
			}
			Statement::TryStatement(try_stmt) => {
				self.visit_block_statement(&try_stmt.block);
				if let Some(handler) = &try_stmt.handler {
					self.visit_catch_clause(handler);
				}
				if let Some(finalizer) = &try_stmt.finalizer {
					self.visit_block_statement(finalizer);
				}
			}
			Statement::VariableDeclaration(decl) => {
				self.ctx.rewrite_var_decl(
					decl,
					self.lexical_scope,
					self.active_lifted,
					self.patches,
					false,
					false,
				);
			}
			Statement::ForStatement(for_stmt) => {
				if let Some(f_scope) = self
					.ctx
					.node_scopes
					.get(&(for_stmt.span.start, for_stmt.span.end))
					.copied()
				{
					if self.ctx.scopes[f_scope].lifted {
						let init_text = if let Some(ForStatementInit::VariableDeclaration(decl)) =
							&for_stmt.init
						{
							let mut exprs: Vec<String> =
								Vec::with_capacity(decl.declarations.len());
							for d in &decl.declarations {
								let lhs = self.ctx.emit_lifted_pattern(
									&d.id,
									f_scope,
									Some(f_scope),
								);
								if let Some(init) = &d.init {
									let rhs = self.ctx.rewrite_expr_slice(
										init,
										f_scope,
										Some(f_scope),
									);
									let mut e = String::with_capacity(lhs.len() + rhs.len() + 5);
									e.push('(');
									e.push_str(&lhs);
									e.push_str(" = ");
									e.push_str(&rhs);
									e.push(')');
									exprs.push(e);
								} else if matches!(d.id, BindingPattern::BindingIdentifier(_)) {
									let mut e = String::with_capacity(lhs.len() + 11);
									e.push('(');
									e.push_str(&lhs);
									e.push_str(" = void 0)");
									exprs.push(e);
								}
							}
							let f_var = self.ctx.scopes[f_scope].var_name.as_str();
							let parent_expr = self
								.active_lifted
								.map(|i| self.ctx.scopes[i].var_name.as_str())
								.unwrap_or("null");
							if exprs.is_empty() {
								let mut s = String::with_capacity(
									24 + f_var.len() + STOMP_SCOPE_TAG_KEY.len() + parent_expr.len(),
								);
								s.push_str("let ");
								s.push_str(f_var);
								s.push_str(" = { ");
								s.push_str(STOMP_SCOPE_TAG_KEY);
								s.push_str(": 1, $parent: ");
								s.push_str(parent_expr);
								s.push_str(" }");
								s
							} else {
								let extra: usize =
									exprs.iter().map(|e| e.len() + 2).sum();
								let mut s = String::with_capacity(
									48 + f_var.len() + parent_expr.len() + extra,
								);
								s.push_str("let ");
								s.push_str(f_var);
								s.push_str(" = { ");
								s.push_str(STOMP_SCOPE_TAG_KEY);
								s.push_str(": 1, $parent: ");
								s.push_str(parent_expr);
								s.push_str(" }, __for_init_");
								push_usize_dec(&mut s, f_scope);
								s.push_str(" = (");
								for (i, e) in exprs.iter().enumerate() {
									if i > 0 {
										s.push_str(", ");
									}
									s.push_str(e);
								}
								s.push(')');
								s
							}
						} else {
							let f_var = self.ctx.scopes[f_scope].var_name.as_str();
							let parent_expr = self
								.active_lifted
								.map(|i| self.ctx.scopes[i].var_name.as_str())
								.unwrap_or("null");
							let mut s = String::with_capacity(
								24 + f_var.len() + STOMP_SCOPE_TAG_KEY.len() + parent_expr.len(),
							);
							s.push_str("let ");
							s.push_str(f_var);
							s.push_str(" = { ");
							s.push_str(STOMP_SCOPE_TAG_KEY);
							s.push_str(": 1, $parent: ");
							s.push_str(parent_expr);
							s.push_str(" }");
							s
						};
						let test_text = for_stmt
							.test
							.as_ref()
							.map(|t| {
								self.ctx
									.rewrite_expr_slice(t, f_scope, Some(f_scope))
							})
							.unwrap_or_default();
						let f_var = self.ctx.scopes[f_scope].var_name.as_str();
						let parent_expr = self
							.active_lifted
							.map(|i| self.ctx.scopes[i].var_name.as_str())
							.unwrap_or("null");
						let bindings = &self.ctx.scopes[f_scope].ordered_bindings;
						let clone_expr = if bindings.is_empty() {
							let mut s = String::with_capacity(
								22 + f_var.len() + STOMP_SCOPE_TAG_KEY.len() + parent_expr.len(),
							);
							s.push('(');
							s.push_str(f_var);
							s.push_str(" = { ");
							s.push_str(STOMP_SCOPE_TAG_KEY);
							s.push_str(": 1, $parent: ");
							s.push_str(parent_expr);
							s.push_str(" })");
							s
						} else {
							let extra: usize =
								bindings.iter().map(|b| b.len() * 2 + f_var.len() + 5).sum();
							let mut s = String::with_capacity(
								36 + f_var.len() + parent_expr.len() + extra,
							);
							s.push('(');
							s.push_str(f_var);
							s.push_str(" = { ");
							s.push_str(STOMP_SCOPE_TAG_KEY);
							s.push_str(": 1, $parent: ");
							s.push_str(parent_expr);
							for b in bindings {
								s.push_str(", ");
								s.push_str(b);
								s.push_str(": ");
								s.push_str(f_var);
								s.push('.');
								s.push_str(b);
							}
							s.push_str(" })");
							s
						};
						let update_text = if let Some(upd) = &for_stmt.update {
							let upd_text = self.ctx.rewrite_expr_slice(
								upd,
								f_scope,
								Some(f_scope),
							);
							let mut s =
								String::with_capacity(clone_expr.len() + upd_text.len() + 4);
							s.push_str(&clone_expr);
							s.push_str(", (");
							s.push_str(&upd_text);
							s.push(')');
							s
						} else {
							clone_expr
						};
						let body_text = self.ctx.rewrite_stmt_slice(
							&for_stmt.body,
							f_scope,
							Some(f_scope),
						);
						let mut text = String::with_capacity(
							init_text.len() + test_text.len() + update_text.len() + body_text.len() + 12,
						);
						text.push_str("for (");
						text.push_str(&init_text);
						text.push_str("; ");
						text.push_str(&test_text);
						text.push_str("; ");
						text.push_str(&update_text);
						text.push_str(") ");
						text.push_str(&body_text);
						self.patches.push(Patch {
							start: for_stmt.span.start as usize,
							end: for_stmt.span.end as usize,
							text,
						});
						return;
					}
					let saved = self.lexical_scope;
					self.lexical_scope = f_scope;
					if let Some(init) = &for_stmt.init {
						walk::walk_for_statement_init(self, init);
					}
					if let Some(test) = &for_stmt.test {
						self.visit_expression(test);
					}
					if let Some(update) = &for_stmt.update {
						self.visit_expression(update);
					}
					self.visit_statement(&for_stmt.body);
					self.lexical_scope = saved;
					return;
				}
				if let Some(init) = &for_stmt.init {
					match init {
						ForStatementInit::VariableDeclaration(decl) => {
							self.ctx.rewrite_var_decl(
								decl,
								self.lexical_scope,
								self.active_lifted,
								self.patches,
								true,
								false,
							);
						}
						_ => walk::walk_for_statement_init(self, init),
					}
				}
				if let Some(test) = &for_stmt.test {
					self.visit_expression(test);
				}
				if let Some(update) = &for_stmt.update {
					self.visit_expression(update);
				}
				self.visit_statement(&for_stmt.body);
			}
			Statement::ForInStatement(for_in) => {
				if let Some(f_scope) = self
					.ctx
					.node_scopes
					.get(&(for_in.span.start, for_in.span.end))
					.copied()
				{
					if self.ctx.scopes[f_scope].lifted
						&& let ForStatementLeft::VariableDeclaration(decl) = &for_in.left
						&& let Some(d0) = decl.declarations.first()
					{
						let right_text = self.ctx.rewrite_expr_slice(
							&for_in.right,
							self.lexical_scope,
							self.active_lifted,
						);
						let body_text = self.ctx.rewrite_stmt_slice(
							&for_in.body,
							f_scope,
							Some(f_scope),
						);
						let lhs = if let BindingPattern::BindingIdentifier(_) = &d0.id {
							None
						} else {
							Some(self.ctx.emit_lifted_pattern(
								&d0.id,
								f_scope,
								Some(f_scope),
							))
						};
						let f_var = self.ctx.scopes[f_scope].var_name.as_str();
						let parent_expr = self
							.active_lifted
							.map(|i| self.ctx.scopes[i].var_name.as_str())
							.unwrap_or("null");
						let mut text = String::with_capacity(
							96 + f_var.len() + parent_expr.len() + right_text.len() + body_text.len(),
						);
						text.push_str("for (const __it_");
						push_usize_dec(&mut text, f_scope);
						text.push_str(" in ");
						text.push_str(&right_text);
						text.push_str(") {\nconst ");
						text.push_str(f_var);
						text.push_str(" = { ");
						text.push_str(STOMP_SCOPE_TAG_KEY);
						text.push_str(": 1, $parent: ");
						text.push_str(parent_expr);
						if let BindingPattern::BindingIdentifier(id) = &d0.id {
							text.push_str(", ");
							text.push_str(id.name.as_str());
							text.push_str(": __it_");
							push_usize_dec(&mut text, f_scope);
							text.push_str(" };\n");
						} else if let Some(lhs) = lhs {
							text.push_str(" };\n(");
							text.push_str(&lhs);
							text.push_str(" = __it_");
							push_usize_dec(&mut text, f_scope);
							text.push_str(");\n");
						}
						text.push_str(&body_text);
						text.push_str("\n}");
						self.patches.push(Patch {
							start: for_in.span.start as usize,
							end: for_in.span.end as usize,
							text,
						});
						return;
					}
					let saved = self.lexical_scope;
					self.lexical_scope = f_scope;
					walk::walk_for_statement_left(self, &for_in.left);
					self.visit_expression(&for_in.right);
					self.visit_statement(&for_in.body);
					self.lexical_scope = saved;
					return;
				}
				match &for_in.left {
					ForStatementLeft::VariableDeclaration(decl) => {
						self.ctx.rewrite_var_decl(
							decl,
							self.lexical_scope,
							self.active_lifted,
							self.patches,
							false,
							true,
						);
					}
					_ => walk::walk_for_statement_left(self, &for_in.left),
				}
				self.visit_expression(&for_in.right);
				self.visit_statement(&for_in.body);
			}
			Statement::ForOfStatement(for_of) => {
				if let Some(f_scope) = self
					.ctx
					.node_scopes
					.get(&(for_of.span.start, for_of.span.end))
					.copied()
				{
					if self.ctx.scopes[f_scope].lifted
						&& let ForStatementLeft::VariableDeclaration(decl) = &for_of.left
						&& let Some(d0) = decl.declarations.first()
					{
						let right_text = self.ctx.rewrite_expr_slice(
							&for_of.right,
							self.lexical_scope,
							self.active_lifted,
						);
						let body_text = self.ctx.rewrite_stmt_slice(
							&for_of.body,
							f_scope,
							Some(f_scope),
						);
						let lhs = if let BindingPattern::BindingIdentifier(_) = &d0.id {
							None
						} else {
							Some(self.ctx.emit_lifted_pattern(
								&d0.id,
								f_scope,
								Some(f_scope),
							))
						};
						let f_var = self.ctx.scopes[f_scope].var_name.as_str();
						let parent_expr = self
							.active_lifted
							.map(|i| self.ctx.scopes[i].var_name.as_str())
							.unwrap_or("null");
						let mut text = String::with_capacity(
							104 + f_var.len() + parent_expr.len() + right_text.len() + body_text.len(),
						);
						text.push_str("for ");
						if for_of.r#await {
							text.push_str("await ");
						}
						text.push_str("(const __it_");
						push_usize_dec(&mut text, f_scope);
						text.push_str(" of ");
						text.push_str(&right_text);
						text.push_str(") {\nconst ");
						text.push_str(f_var);
						text.push_str(" = { ");
						text.push_str(STOMP_SCOPE_TAG_KEY);
						text.push_str(": 1, $parent: ");
						text.push_str(parent_expr);
						if let BindingPattern::BindingIdentifier(id) = &d0.id {
							text.push_str(", ");
							text.push_str(id.name.as_str());
							text.push_str(": __it_");
							push_usize_dec(&mut text, f_scope);
							text.push_str(" };\n");
						} else if let Some(lhs) = lhs {
							text.push_str(" };\n(");
							text.push_str(&lhs);
							text.push_str(" = __it_");
							push_usize_dec(&mut text, f_scope);
							text.push_str(");\n");
						}
						text.push_str(&body_text);
						text.push_str("\n}");
						self.patches.push(Patch {
							start: for_of.span.start as usize,
							end: for_of.span.end as usize,
							text,
						});
						return;
					}
					let saved = self.lexical_scope;
					self.lexical_scope = f_scope;
					walk::walk_for_statement_left(self, &for_of.left);
					self.visit_expression(&for_of.right);
					self.visit_statement(&for_of.body);
					self.lexical_scope = saved;
					return;
				}
				match &for_of.left {
					ForStatementLeft::VariableDeclaration(decl) => {
						self.ctx.rewrite_var_decl(
							decl,
							self.lexical_scope,
							self.active_lifted,
							self.patches,
							false,
							true,
						);
					}
					_ => walk::walk_for_statement_left(self, &for_of.left),
				}
				self.visit_expression(&for_of.right);
				self.visit_statement(&for_of.body);
			}
			_ => walk::walk_statement(self, stmt),
		}
	}

	fn visit_block_statement(&mut self, block: &BlockStatement<'ast>) {
		if let Some(b_scope) = self
			.ctx
			.node_scopes
			.get(&(block.span.start, block.span.end))
			.copied()
		{
			if self.ctx.scopes[b_scope].lifted {
				let inner_start = (block.span.start as usize).saturating_add(1);
				let inner_end = (block.span.end as usize).saturating_sub(1);
				let (hoisted_decls, inner_text) = self.ctx.rewrite_block_inner(
					&block.body,
					inner_start,
					inner_end,
					b_scope,
					Some(b_scope),
				);
				let b_var = self.ctx.scopes[b_scope].var_name.as_str();
				let parent_expr = self
					.active_lifted
					.map(|i| self.ctx.scopes[i].var_name.as_str())
					.unwrap_or("null");
				let mut text = String::with_capacity(inner_text.len() + 64);
				text.push_str("{\nconst ");
				text.push_str(b_var);
				text.push_str(" = { ");
				text.push_str(STOMP_SCOPE_TAG_KEY);
				text.push_str(": 1, $parent: ");
				text.push_str(parent_expr);
				text.push_str(" };\n");
				for decl in &hoisted_decls {
					text.push_str(decl);
					text.push('\n');
				}
				text.push_str(&inner_text);
				text.push_str("\n}");
				self.patches.push(Patch {
					start: block.span.start as usize,
					end: block.span.end as usize,
					text,
				});
				return;
			}
			let saved = self.lexical_scope;
			self.lexical_scope = b_scope;
			for stmt in &block.body {
				self.visit_statement(stmt);
			}
			self.lexical_scope = saved;
			return;
		}
		walk::walk_block_statement(self, block);
	}

	fn visit_catch_clause(&mut self, catch: &CatchClause<'ast>) {
		if let Some(c_scope) = self
			.ctx
			.node_scopes
			.get(&(catch.span.start, catch.span.end))
			.copied()
		{
			if self.ctx.scopes[c_scope].lifted {
				let inner_start = (catch.body.span.start as usize).saturating_add(1);
				let inner_end = (catch.body.span.end as usize).saturating_sub(1);
				let (hoisted_decls, inner_text) = self.ctx.rewrite_block_inner(
					&catch.body.body,
					inner_start,
					inner_end,
					c_scope,
					Some(c_scope),
				);
				let lhs = match &catch.param {
					Some(param) if !matches!(&param.pattern, BindingPattern::BindingIdentifier(_)) => {
						Some(self.ctx.emit_lifted_pattern(&param.pattern, c_scope, Some(c_scope)))
					}
					_ => None,
				};
				let c_var = self.ctx.scopes[c_scope].var_name.as_str();
				let parent_expr = self
					.active_lifted
					.map(|i| self.ctx.scopes[i].var_name.as_str())
					.unwrap_or("null");
				let mut text = String::with_capacity(inner_text.len() + 96 + c_var.len() + parent_expr.len());
				if let Some(param) = &catch.param {
					let mut num = [0u8; 20];
					let scope_str = {
						let mut n = c_scope;
						let mut i = num.len();
						if n == 0 {
							i -= 1;
							num[i] = b'0';
						} else {
							while n > 0 {
								i -= 1;
								num[i] = b'0' + (n % 10) as u8;
								n /= 10;
							}
						}
						std::str::from_utf8(&num[i..]).unwrap()
					};
					text.push_str("catch (__err_");
					text.push_str(scope_str);
					text.push_str(") {\nconst ");
					text.push_str(c_var);
					text.push_str(" = { ");
					text.push_str(STOMP_SCOPE_TAG_KEY);
					text.push_str(": 1, $parent: ");
					text.push_str(parent_expr);
					if let BindingPattern::BindingIdentifier(id) = &param.pattern {
						text.push_str(", ");
						text.push_str(id.name.as_str());
						text.push_str(": __err_");
						text.push_str(scope_str);
						text.push_str(" };\n");
					} else if let Some(lhs) = &lhs {
						text.push_str(" };\n(");
						text.push_str(lhs);
						text.push_str(" = __err_");
						text.push_str(scope_str);
						text.push_str(");\n");
					}
				} else {
					text.push_str("catch {\nconst ");
					text.push_str(c_var);
					text.push_str(" = { ");
					text.push_str(STOMP_SCOPE_TAG_KEY);
					text.push_str(": 1, $parent: ");
					text.push_str(parent_expr);
					text.push_str(" };\n");
				}
				for decl in &hoisted_decls {
					text.push_str(decl);
					text.push('\n');
				}
				text.push_str(&inner_text);
				text.push_str("\n}");
				self.patches.push(Patch {
					start: catch.span.start as usize,
					end: catch.span.end as usize,
					text,
				});
				return;
			}
			let saved = self.lexical_scope;
			self.lexical_scope = c_scope;
			for stmt in &catch.body.body {
				self.visit_statement(stmt);
			}
			self.lexical_scope = saved;
			return;
		}
		walk::walk_catch_clause(self, catch);
	}

	fn visit_function(&mut self, func: &Function<'ast>, _flags: oxc::syntax::scope::ScopeFlags) {
		if let Some(f_scope) = self
			.ctx
			.node_scopes
			.get(&(func.span.start, func.span.end))
			.copied()
		{
			let lifted = self.ctx.scopes[f_scope].lifted;
			let active = if lifted {
				Some(f_scope)
			} else {
				self.active_lifted
			};
			let saved_lex = self.lexical_scope;
			let saved_act = self.active_lifted;
			self.lexical_scope = f_scope;
			self.active_lifted = active;
			if lifted {
				if let Some(body) = &func.body {
					let mut param_names = Vec::new();
					collect_formal_params_names(&func.params, &mut param_names);
					let inner_start = (body.span.start as usize).saturating_add(1);
					let inner_end = (body.span.end as usize).saturating_sub(1);
					let (hoisted_decls, inner_text) = self.ctx.rewrite_block_inner(
						&body.statements,
						inner_start,
						inner_end,
						f_scope,
						Some(f_scope),
					);
					let f_var = self.ctx.scopes[f_scope].var_name.as_str();
					let parent_expr = saved_act
						.map(|i| self.ctx.scopes[i].var_name.as_str())
						.unwrap_or("null");
					let mut text = String::with_capacity(inner_text.len() + param_names.len() * 8 + 64);
					text.push_str("{\nconst ");
					text.push_str(f_var);
					text.push_str(" = { ");
					text.push_str(STOMP_SCOPE_TAG_KEY);
					text.push_str(": 1, $parent: ");
					text.push_str(parent_expr);
					for name in &param_names {
						text.push_str(", ");
						text.push_str(name);
					}
					text.push_str(" };\n");
					for decl in &hoisted_decls {
						text.push_str(decl);
						text.push('\n');
					}
					text.push_str(&inner_text);
					text.push_str("\n}");
					self.patches.push(Patch {
						start: body.span.start as usize,
						end: body.span.end as usize,
						text,
					});
				}
			} else {
				walk::walk_formal_parameters(self, &func.params);
				if let Some(body) = &func.body {
					walk::walk_function_body(self, body);
				}
			}
			self.lexical_scope = saved_lex;
			self.active_lifted = saved_act;
			return;
		}
		walk::walk_function(self, func, _flags);
	}

	fn visit_object_property(&mut self, prop: &ObjectProperty<'ast>) {
		if prop.shorthand {
			if let Expression::Identifier(id) = &prop.value {
				let name = id.name.as_str();
				if let Some(ref_expr) =
					self.ctx
						.resolve_lifted_ref(name, self.lexical_scope, self.active_lifted)
				{
					let mut text = String::with_capacity(name.len() + 2 + ref_expr.len());
					text.push_str(name);
					text.push_str(": ");
					text.push_str(&ref_expr);
					self.patches.push(Patch {
						start: prop.span.start as usize,
						end: prop.span.end as usize,
						text,
					});
				}
			}
			return;
		}
		if prop.method
			&& let Expression::FunctionExpression(func) = &prop.value
		{
			let (_, closure_expr) =
				self.ctx
					.lift_function_node(func, self.lexical_scope, self.active_lifted);
			let mut text = if prop.computed {
				let inner = if let Some(expr) = prop.key.as_expression() {
					self.ctx
						.rewrite_expr_slice(expr, self.lexical_scope, self.active_lifted)
				} else {
					let s = prop.key.span();
					self.ctx.source[s.start as usize..s.end as usize].to_owned()
				};
				let mut s = String::with_capacity(inner.len() + 4 + closure_expr.len());
				s.push('[');
				s.push_str(&inner);
				s.push_str("]: ");
				s
			} else {
				let s = prop.key.span();
				let key_src = &self.ctx.source[s.start as usize..s.end as usize];
				let mut buf = String::with_capacity(key_src.len() + 2 + closure_expr.len());
				buf.push_str(key_src);
				buf.push_str(": ");
				buf
			};
			text.push_str(&closure_expr);
			self.patches.push(Patch {
				start: prop.span.start as usize,
				end: prop.span.end as usize,
				text,
			});
			return;
		}
		walk::walk_object_property(self, prop);
	}

	fn visit_assignment_target_property_identifier(
		&mut self,
		prop: &AssignmentTargetPropertyIdentifier<'ast>,
	) {
		let name = prop.binding.name.as_str();
		if let Some(ref_expr) =
			self.ctx
				.resolve_lifted_ref(name, self.lexical_scope, self.active_lifted)
		{
			if let Some(init) = &prop.init {
				let init_text =
					self.ctx
						.rewrite_expr_slice(init, self.lexical_scope, self.active_lifted);
				let mut text =
					String::with_capacity(name.len() + ref_expr.len() + init_text.len() + 5);
				text.push_str(name);
				text.push_str(": ");
				text.push_str(&ref_expr);
				text.push_str(" = ");
				text.push_str(&init_text);
				self.patches.push(Patch {
					start: prop.span.start as usize,
					end: prop.span.end as usize,
					text,
				});
			} else {
				let mut text = String::with_capacity(name.len() + 2 + ref_expr.len());
				text.push_str(name);
				text.push_str(": ");
				text.push_str(&ref_expr);
				self.patches.push(Patch {
					start: prop.span.start as usize,
					end: prop.span.end as usize,
					text,
				});
			}
			return;
		}
		walk::walk_assignment_target_property_identifier(self, prop);
	}

	fn visit_identifier_reference(&mut self, id: &IdentifierReference<'ast>) {
		let name = id.name.as_str();
		if let Some(ref_expr) =
			self.ctx
				.resolve_lifted_ref(name, self.lexical_scope, self.active_lifted)
		{
			self.patches.push(Patch {
				start: id.span.start as usize,
				end: id.span.end as usize,
				text: ref_expr,
			});
		}
	}
}

pub fn lift_scopes_for_suspend(source: &str, script_id: &str) -> LiftResult {
	if source.trim().is_empty() {
		return LiftResult {
			code: source.to_owned(),
			lifted: false,
			fn_ids: Vec::new(),
			reason: None,
		};
	}

	let allocator = Allocator::default();
	let ret = Parser::new(&allocator, source, SourceType::script())
		.with_options(ParseOptions {
			allow_return_outside_function: true,
			..ParseOptions::default()
		})
		.parse();

	if !ret.diagnostics.is_empty() {
		return LiftResult {
			code: source.to_owned(),
			lifted: false,
			fn_ids: Vec::new(),
			reason: Some(ret.diagnostics[0].to_string()),
		};
	}

	let program = &ret.program;

	// Pass 1: Scope analysis
	let hex8 = hash_source_hex8(source);
	let mut root_var_name = String::with_capacity(12);
	root_var_name.push_str("$s0_");
	root_var_name.push_str(&hex8);
	let mut analyzer = ScopeAnalyzer::new(root_var_name);
	for stmt in &program.body {
		analyzer.visit_statement(stmt);
		if analyzer.hit_max_depth {
			return LiftResult {
				code: source.to_owned(),
				lifted: false,
				fn_ids: Vec::new(),
				reason: Some("max-depth".to_owned()),
			};
		}
	}

	if !analyzer.scopes[0].has_nested_function {
		return LiftResult {
			code: source.to_owned(),
			lifted: false,
			fn_ids: Vec::new(),
			reason: None,
		};
	}

	for scope in &mut analyzer.scopes {
		if scope.has_nested_function && !scope.bindings.is_empty() {
			scope.lifted = true;
		}
	}

	let root_lifted = analyzer.scopes[0].lifted;
	let root_var = analyzer.scopes[0].var_name.clone();
	let root_active = if root_lifted { Some(0) } else { None };

	let mut ctx = LiftCtx {
		source,
		script_id,
		scopes: analyzer.scopes,
		node_scopes: analyzer.node_scopes,
		registered_factories: Vec::new(),
		fn_ids: Vec::new(),
		fn_seq: 0,
	};

	// Pass 2: Rewrite Program statements
	let mut root_patches = Vec::new();
	let mut root_hoisted_decls = Vec::new();

	for stmt in &program.body {
		if let Statement::FunctionDeclaration(func) = stmt
			&& let Some(id) = &func.id
		{
			let decl_name = id.name.as_str();
			let (_, closure_expr) = ctx.lift_function_node(func, 0, root_active);
			let ref_expr = ctx.resolve_lifted_ref(decl_name, 0, root_active);
			let stmt_text = match ref_expr {
				Some(lhs) => {
					let mut s = String::with_capacity(lhs.len() + closure_expr.len() + 4);
					s.push_str(&lhs);
					s.push_str(" = ");
					s.push_str(&closure_expr);
					s.push(';');
					s
				}
				None => {
					let mut s =
						String::with_capacity(decl_name.len() * 2 + closure_expr.len() + 24);
					s.push_str("var ");
					s.push_str(decl_name);
					s.push_str(" = (globalThis.");
					s.push_str(decl_name);
					s.push_str(" = ");
					s.push_str(&closure_expr);
					s.push_str(");");
					s
				}
			};
			root_hoisted_decls.push(stmt_text);
			root_patches.push(Patch {
				start: func.span.start as usize,
				end: func.span.end as usize,
				text: String::new(),
			});
		} else {
			let mut rw = NodeRewriter {
				ctx: &mut ctx,
				lexical_scope: 0,
				active_lifted: root_active,
				patches: &mut root_patches,
			};
			rw.visit_statement(stmt);
		}
	}

	let transformed_body = apply_patches(source, 0, source.len(), &root_patches);
	let factories_len: usize = ctx.registered_factories.iter().map(|s| s.len() + 1).sum();
	let hoisted_len: usize = root_hoisted_decls.iter().map(|s| s.len() + 1).sum();
	let root_len = if root_lifted {
		32 + root_var.len() + STOMP_SCOPE_TAG_KEY.len()
	} else {
		0
	};
	let mut final_code = String::with_capacity(
		factories_len + root_len + hoisted_len + 1 + transformed_body.len(),
	);
	let mut wrote_header = false;
	for f in &ctx.registered_factories {
		if wrote_header {
			final_code.push('\n');
		}
		final_code.push_str(f);
		wrote_header = true;
	}
	if root_lifted {
		if wrote_header {
			final_code.push('\n');
		}
		final_code.push_str("const ");
		final_code.push_str(&root_var);
		final_code.push_str(" = { ");
		final_code.push_str(STOMP_SCOPE_TAG_KEY);
		final_code.push_str(": 1, $parent: null };");
		wrote_header = true;
	}
	for d in &root_hoisted_decls {
		if wrote_header {
			final_code.push('\n');
		}
		final_code.push_str(d);
		wrote_header = true;
	}
	final_code.push('\n');
	final_code.push_str(&transformed_body);
	LiftResult {
		code: final_code,
		lifted: true,
		fn_ids: ctx.fn_ids,
		reason: None,
	}
}
