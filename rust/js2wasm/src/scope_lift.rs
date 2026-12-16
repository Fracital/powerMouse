//! OXC-powered AST scope-lifting transform (`lift_scopes_for_suspend`).
//!
//! Lifts lexical variables in scopes that contain nested functions into
//! explicit heap `ScopeFrame` objects (`{ __stomp_scope__: 1, $parent, ... }`)
//! and lowers every function/arrow expression into a deterministic registered
//! factory (`__stomp_register_fn__`) + closure wrapper (`__stomp_make_closure__`).

use std::collections::{HashMap, HashSet};

use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::ast_visit::{Visit, walk};
use oxc::parser::{ParseOptions, Parser};
use oxc::span::{GetSpan, SourceType, Span};

use crate::json::{json_string, push_json_str};

const STOMP_REGISTER_FN_KEY: &str = "__stomp_register_fn__";
const STOMP_MAKE_CLOSURE_KEY: &str = "__stomp_make_closure__";
const STOMP_SCOPE_TAG_KEY: &str = "__stomp_scope__";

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

#[derive(Debug, Clone)]
struct ScopeInfo {
	var_name: String,
	parent: Option<usize>,
	bindings: HashSet<String>,
	has_nested_function: bool,
	is_function_scope: bool,
	is_program: bool,
	lifted: bool,
}

#[derive(Debug, Clone)]
struct Patch {
	start: usize,
	end: usize,
	text: String,
}

fn collect_binding_pattern_names(pattern: &BindingPattern<'_>, out: &mut Vec<String>) {
	match pattern {
		BindingPattern::BindingIdentifier(id) => {
			out.push(id.name.as_str().to_owned());
		}
		BindingPattern::AssignmentPattern(ap) => {
			collect_binding_pattern_names(&ap.left, out);
		}
		BindingPattern::ArrayPattern(arr) => {
			for el in &arr.elements {
				if let Some(p) = el {
					collect_binding_pattern_names(p, out);
				}
			}
			if let Some(rest) = &arr.rest {
				collect_binding_pattern_names(&rest.argument, out);
			}
		}
		BindingPattern::ObjectPattern(obj) => {
			for prop in &obj.properties {
				collect_binding_pattern_names(&prop.value, out);
			}
			if let Some(rest) = &obj.rest {
				collect_binding_pattern_names(&rest.argument, out);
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
	let mut last_start = base_end + 1;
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
}

impl ScopeAnalyzer {
	fn new() -> Self {
		let root = ScopeInfo {
			var_name: "$s0".to_owned(),
			parent: None,
			bindings: HashSet::new(),
			has_nested_function: false,
			is_function_scope: false,
			is_program: true,
			lifted: false,
		};
		Self {
			scopes: vec![root],
			node_scopes: HashMap::new(),
			current_scope: 0,
		}
	}

	fn make_scope(&mut self, parent: usize, is_function_scope: bool) -> usize {
		let id = self.scopes.len();
		self.scopes.push(ScopeInfo {
			var_name: format!("$s{id}"),
			parent: Some(parent),
			bindings: HashSet::new(),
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
		if is_decl && let Some(id) = &func.id {
			self.scopes[cur].bindings.insert(id.name.as_str().to_owned());
		}
		self.mark_ancestors_have_nested_fn(cur);
		let fn_scope = self.make_scope(cur, true);
		self.node_scopes.insert((span.start, span.end), fn_scope);
		if !is_decl && let Some(id) = &func.id {
			self.scopes[fn_scope]
				.bindings
				.insert(id.name.as_str().to_owned());
		}
		let mut names = Vec::new();
		collect_formal_params_names(&func.params, &mut names);
		for n in names {
			self.scopes[fn_scope].bindings.insert(n);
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
		for n in names {
			self.scopes[fn_scope].bindings.insert(n);
		}
		let saved = self.current_scope;
		self.current_scope = fn_scope;
		walk::walk_formal_parameters(self, &arrow.params);
		walk::walk_arrow_function_body(self, &arrow.body);
		self.current_scope = saved;
	}
}

impl<'a> Visit<'a> for ScopeAnalyzer {
	fn visit_variable_declaration(&mut self, decl: &VariableDeclaration<'a>) {
		let target_scope = if decl.kind == VariableDeclarationKind::Var {
			self.find_var_scope(self.current_scope)
		} else {
			self.current_scope
		};
		for d in &decl.declarations {
			let mut names = Vec::new();
			collect_binding_pattern_names(&d.id, &mut names);
			for n in names {
				self.scopes[target_scope].bindings.insert(n);
			}
			if let Some(init) = &d.init {
				self.visit_expression(init);
			}
		}
	}

	fn visit_statement(&mut self, stmt: &Statement<'a>) {
		match stmt {
			Statement::FunctionDeclaration(func) => {
				self.analyze_fn(func, func.span, true);
			}
			Statement::ClassDeclaration(cls) => {
				if let Some(id) = &cls.id {
					self.scopes[self.current_scope]
						.bindings
						.insert(id.name.as_str().to_owned());
				}
				walk::walk_class(self, cls);
			}
			_ => walk::walk_statement(self, stmt),
		}
	}

	fn visit_expression(&mut self, expr: &Expression<'a>) {
		match expr {
			Expression::FunctionExpression(func) => {
				self.analyze_fn(func, func.span, false);
			}
			Expression::ArrowFunctionExpression(arrow) => {
				self.analyze_arrow(arrow);
			}
			_ => walk::walk_expression(self, expr),
		}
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
					return Some(format!("{}.{name}", self.scopes[owner_idx].var_name));
				};
				let mut cur = Some(active_idx);
				let mut chain = self.scopes[active_idx].var_name.clone();
				while let Some(c_idx) = cur {
					if c_idx == owner_idx {
						return Some(format!("{chain}.{name}"));
					}
					let mut next_parent = self.scopes[c_idx].parent;
					while let Some(np) = next_parent {
						if self.scopes[np].lifted {
							break;
						}
						next_parent = self.scopes[np].parent;
					}
					cur = next_parent;
					chain.push_str(".$parent");
				}
				return Some(format!("{}.{name}", self.scopes[owner_idx].var_name));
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
				format!("{left} = {right}")
			}
			BindingPattern::ArrayPattern(arr) => {
				let mut els: Vec<String> = Vec::with_capacity(arr.elements.len() + 1);
				for el in &arr.elements {
					if let Some(p) = el {
						els.push(self.emit_lifted_pattern(p, lexical_scope, active_lifted));
					} else {
						els.push(String::new());
					}
				}
				if let Some(rest) = &arr.rest {
					let arg =
						self.emit_lifted_pattern(&rest.argument, lexical_scope, active_lifted);
					els.push(format!("...{arg}"));
				}
				format!("[{}]", els.join(", "))
			}
			BindingPattern::ObjectPattern(obj) => {
				let mut props: Vec<String> = Vec::with_capacity(obj.properties.len() + 1);
				for prop in &obj.properties {
					let key_text = if prop.computed {
						if let Some(expr) = prop.key.as_expression() {
							format!(
								"[{}]",
								self.rewrite_expr_slice(expr, lexical_scope, active_lifted)
							)
						} else {
							let s = prop.key.span();
							format!("[{}]", &self.source[s.start as usize..s.end as usize])
						}
					} else {
						let s = prop.key.span();
						self.source[s.start as usize..s.end as usize].to_owned()
					};
					let val_text =
						self.emit_lifted_pattern(&prop.value, lexical_scope, active_lifted);
					props.push(format!("{key_text}: {val_text}"));
				}
				if let Some(rest) = &obj.rest {
					let arg =
						self.emit_lifted_pattern(&rest.argument, lexical_scope, active_lifted);
					props.push(format!("...{arg}"));
				}
				format!("{{ {} }}", props.join(", "))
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
		parent_active_lifted: Option<usize>,
	) -> (String, String) {
		let fn_id = format!("{}#fn{}", self.script_id, self.fn_seq);
		self.fn_seq += 1;
		self.fn_ids.push(fn_id.clone());

		let fn_scope = self.node_scopes[&(span.start, span.end)];
		let outer_param_scope = self.nearest_lifted_scope(Some(parent_lexical_scope));
		let outer_param_name = outer_param_scope
			.map(|idx| self.scopes[idx].var_name.clone())
			.unwrap_or_else(|| "$sP".to_owned());

		let mut param_texts: Vec<String> = Vec::with_capacity(params.items.len() + 2);
		param_texts.push(outer_param_name.clone());
		let mut param_names: Vec<String> = Vec::new();
		for p in &params.items {
			collect_binding_pattern_names(&p.pattern, &mut param_names);
			param_texts.push(self.rewrite_param_slice(
				p,
				parent_lexical_scope,
				parent_active_lifted,
			));
		}
		if let Some(rest) = &params.rest {
			collect_binding_pattern_names(&rest.rest.argument, &mut param_names);
			param_texts.push(self.rewrite_rest_param_slice(
				rest,
				parent_lexical_scope,
				parent_active_lifted,
			));
		}

		let fn_scope_lifted = self.scopes[fn_scope].lifted;
		let fn_scope_var = self.scopes[fn_scope].var_name.clone();
		let body_active_lifted = if fn_scope_lifted {
			Some(fn_scope)
		} else {
			outer_param_scope
		};

		let body_code = if let Some(expr) = body_expr {
			let expr_text = self.rewrite_expr_slice(expr, fn_scope, body_active_lifted);
			if fn_scope_lifted {
				let parent_expr = if outer_param_scope.is_some() {
					outer_param_name.as_str()
				} else {
					"null"
				};
				let extra = if param_names.is_empty() {
					String::new()
				} else {
					format!(", {}", param_names.join(", "))
				};
				format!(
					"{{ const {fn_scope_var} = {{ {STOMP_SCOPE_TAG_KEY}: 1, $parent: {parent_expr}{extra} }}; return ({expr_text}); }}"
				)
			} else {
				format!("{{ return ({expr_text}); }}")
			}
		} else if let Some(body) = body_block {
			let mut body_patches = Vec::new();
			let mut hoisted_decls = Vec::new();
			for stmt in &body.statements {
				if let Statement::FunctionDeclaration(func) = stmt
					&& let Some(id) = &func.id
				{
					let decl_name = id.name.as_str();
					let (_, closure_expr) = self.lift_function_node(
						func,
						fn_scope,
						body_active_lifted,
					);
					let target_ref = self
						.resolve_lifted_ref(decl_name, fn_scope, body_active_lifted)
						.unwrap_or_else(|| decl_name.to_owned());
					let lhs = if target_ref == decl_name {
						format!("var {decl_name}")
					} else {
						target_ref
					};
					hoisted_decls.push(format!("{lhs} = {closure_expr};"));
					body_patches.push(Patch {
						start: func.span.start as usize,
						end: func.span.end as usize,
						text: String::new(),
					});
				} else {
					let mut rw = NodeRewriter {
						ctx: self,
						lexical_scope: fn_scope,
						active_lifted: body_active_lifted,
						patches: &mut body_patches,
					};
					rw.visit_statement(stmt);
				}
			}
			let inner_start = (body.span.start as usize).saturating_add(1);
			let inner_end = (body.span.end as usize).saturating_sub(1);
			let inner_text = if inner_end >= inner_start {
				apply_patches(self.source, inner_start, inner_end, &body_patches)
			} else {
				String::new()
			};
			let scope_init = if fn_scope_lifted {
				let parent_expr = if outer_param_scope.is_some() {
					outer_param_name.as_str()
				} else {
					"null"
				};
				let extra = if param_names.is_empty() {
					String::new()
				} else {
					format!(", {}", param_names.join(", "))
				};
				format!(
					"const {fn_scope_var} = {{ {STOMP_SCOPE_TAG_KEY}: 1, $parent: {parent_expr}{extra} }};\n"
				)
			} else {
				String::new()
			};
			let hoist_text = if hoisted_decls.is_empty() {
				String::new()
			} else {
				format!("{}\n", hoisted_decls.join("\n"))
			};
			format!("{{\n{scope_init}{hoist_text}{inner_text}\n}}")
		} else {
			"{}".to_owned()
		};

		let factory_code = format!(
			"{}function{}({}) {}",
			if is_async { "async " } else { "" },
			if is_generator { "*" } else { "" },
			param_texts.join(", "),
			body_code
		);
		self.registered_factories.push(format!(
			"{STOMP_REGISTER_FN_KEY}({}, {}, {});",
			json_string(&fn_id),
			factory_code,
			json_string(&factory_code)
		));

		let scope_arg = outer_param_scope
			.map(|idx| self.scopes[idx].var_name.as_str())
			.unwrap_or("null");
		let this_arg = if is_arrow { "this" } else { "undefined" };
		let closure_expr = format!(
			"{STOMP_MAKE_CLOSURE_KEY}({}, {scope_arg}, {this_arg}, {})",
			json_string(&fn_id),
			json_string(fn_name)
		);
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
		if !self.scopes[target_scope].lifted {
			let mut rw = NodeRewriter {
				ctx: self,
				lexical_scope,
				active_lifted,
				patches,
			};
			for d in &decl.declarations {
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
		let mut exprs: Vec<String> = Vec::with_capacity(decl.declarations.len());
		for d in &decl.declarations {
			let lhs = self.emit_lifted_pattern(&d.id, lexical_scope, active_lifted);
			if let Some(init) = &d.init {
				let rhs = self.rewrite_expr_slice(init, lexical_scope, active_lifted);
				exprs.push(format!("({lhs} = {rhs})"));
			} else if matches!(d.id, BindingPattern::BindingIdentifier(_)) {
				exprs.push(format!("({lhs} = void 0)"));
			}
		}
		let joined = if exprs.is_empty() {
			"void 0".to_owned()
		} else {
			exprs.join(", ")
		};
		let end = decl.span.end as usize;
		let ends_with_semi = end > 0 && self.source.as_bytes().get(end - 1) == Some(&b';');
		let text = if is_for_init {
			joined
		} else if ends_with_semi {
			format!("{joined};")
		} else {
			joined
		};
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
						Some(r) => format!("{r} = {closure_expr};"),
						None => format!("var {decl_name} = {closure_expr};"),
					};
					self.patches.push(Patch {
						start: func.span.start as usize,
						end: func.span.end as usize,
						text,
					});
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

	fn visit_object_property(&mut self, prop: &ObjectProperty<'ast>) {
		if prop.shorthand {
			if let Expression::Identifier(id) = &prop.value {
				let name = id.name.as_str();
				if let Some(ref_expr) =
					self.ctx
						.resolve_lifted_ref(name, self.lexical_scope, self.active_lifted)
				{
					self.patches.push(Patch {
						start: prop.span.start as usize,
						end: prop.span.end as usize,
						text: format!("{name}: {ref_expr}"),
					});
				}
			}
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
				self.patches.push(Patch {
					start: prop.span.start as usize,
					end: prop.span.end as usize,
					text: format!("{name}: {ref_expr} = {init_text}"),
				});
			} else {
				self.patches.push(Patch {
					start: prop.span.start as usize,
					end: prop.span.end as usize,
					text: format!("{name}: {ref_expr}"),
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
	let mut analyzer = ScopeAnalyzer::new();
	for stmt in &program.body {
		analyzer.visit_statement(stmt);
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
		if scope.has_nested_function && (!scope.bindings.is_empty() || scope.is_program) {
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
			let lhs = ref_expr.unwrap_or_else(|| format!("var {decl_name}"));
			root_hoisted_decls.push(format!("{lhs} = {closure_expr};"));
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
	let mut header_parts: Vec<String> = Vec::new();
	if !ctx.registered_factories.is_empty() {
		header_parts.push(ctx.registered_factories.join("\n"));
	}
	if root_lifted {
		header_parts.push(format!(
			"const {root_var} = {{ {STOMP_SCOPE_TAG_KEY}: 1, $parent: null }};"
		));
	}
	if !root_hoisted_decls.is_empty() {
		header_parts.push(root_hoisted_decls.join("\n"));
	}

	let final_code = format!("{}\n{}", header_parts.join("\n"), transformed_body);
	LiftResult {
		code: final_code,
		lifted: true,
		fn_ids: ctx.fn_ids,
		reason: None,
	}
}
