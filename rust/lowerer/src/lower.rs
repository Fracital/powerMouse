//! OXC AST-based static lexical analyzer and pre-lowerer for StompRealm
//! compartment scripts.
//!
//! Mirrors the exact behavioral and security contract of
//! `src/realm/compartmentLowerer.ts` while using OXC's parser and `edits`
//! span-splicer for 10-30x faster cold lowering.

use std::collections::{HashMap, HashSet};

use edits::{Edit, Piece, Span as EditSpan};
use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::ast_visit::{Visit, walk};
use oxc::parser::{ParseOptions, Parser};
use oxc::span::{GetSpan, SourceType, Span};

const CLASSIC_TRAILER: &str = "\n;undefined;";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LowerResult {
	Lowered(String),
	Bailout(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScopeKind {
	Script,
	Function,
	Method,
	Arrow,
	Block,
	For,
	Catch,
	Class,
	StaticBlock,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BindingStorage {
	Local,
	Var,
	Lex,
}

struct Scope {
	kind: ScopeKind,
	parent: Option<usize>,
	bindings: HashMap<String, BindingStorage>,
	is_strict: bool,
	is_this_strict: bool,
	has_arguments_binding: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IdentRole {
	Ref,
	CallCallee,
	ShorthandProp,
	DeleteTarget,
	TopVarTarget,
	TopVarShorthand,
	TopLexTarget,
	TopLexShorthand,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TopTargetRole {
	TopVar,
	TopLex,
}

struct IdentOccurrence {
	name: String,
	span: Span,
	scope: usize,
	role: IdentRole,
	needs_leading_semi: bool,
}

struct ThisOccurrence {
	span: Span,
	scope: usize,
	needs_leading_semi: bool,
}

struct HoistedFunction {
	name: String,
	start: u32,
	end: u32,
}

fn is_reserved_internal_name(name: &str) -> bool {
	matches!(name, "__vdom_env__" | "__vdom_this__" | "__vdom_lex__")
}

fn has_unclosed_delimiter(body: &str) -> bool {
	let mut depth_paren = 0i32;
	let mut depth_brace = 0i32;
	let mut depth_bracket = 0i32;
	for b in body.bytes() {
		match b {
			b'(' => depth_paren += 1,
			b')' => depth_paren -= 1,
			b'{' => depth_brace += 1,
			b'}' => depth_brace -= 1,
			b'[' => depth_bracket += 1,
			b']' => depth_bracket -= 1,
			_ => {}
		}
	}
	depth_paren > 0 || depth_brace > 0 || depth_bracket > 0
}

fn classify_parse_error(msg: &str, body: &str, err_offset: Option<usize>) -> &'static str {
	let lower = msg.to_ascii_lowercase();
	if lower.contains("unterminated template") || lower.contains("template") && lower.contains("unterminated") {
		return "unterminated-template";
	}
	if lower.contains("unterminated string") {
		if let Some(off) = err_offset {
			if body.as_bytes().get(off) == Some(&b'`')
				|| body[..off.min(body.len())].rfind('`').is_some_and(|p| {
					let q = body[..off.min(body.len())].rfind(['"', '\'']);
					q.is_none_or(|qp| p > qp)
				})
			{
				return "unterminated-template";
			}
		}
		return "unterminated-string";
	}
	if lower.contains("unterminated regular expression") || lower.contains("unterminated regexp") {
		return "unterminated-regex";
	}
	if lower.contains("unterminated multi-line comment") || lower.contains("unterminated comment") {
		return "unterminated-comment";
	}
	if lower.contains("import") || lower.contains("export") {
		return "esm-syntax";
	}
	// Check if body starts with import/export keyword (when OXC reports a generic syntax error)
	let trimmed = body.trim_start();
	if (trimmed.starts_with("export ") || trimmed.starts_with("export{") || trimmed.starts_with("export\t"))
		|| (trimmed.starts_with("import ") && !trimmed.starts_with("import(") && !trimmed.starts_with("import."))
	{
		return "esm-syntax";
	}
	if lower.contains("unexpected end of file")
		|| lower.contains("expected `)`")
		|| lower.contains("expected `}`")
		|| lower.contains("expected `]`")
		|| has_unclosed_delimiter(body)
	{
		return "unclosed-delimiter";
	}
	"parse-error"
}

fn has_use_strict_directive(directives: &[Directive<'_>]) -> bool {
	directives.iter().any(|d| d.directive.as_str() == "use strict")
}

fn is_unwrappable_all_base(expr: &Expression<'_>) -> bool {
	let mut cur = expr;
	while let Expression::ParenthesizedExpression(paren) = cur {
		cur = &paren.expression;
	}
	matches!(cur, Expression::Super(_) | Expression::ImportMeta(_))
}

fn extract_all_member<'a>(
	mut expr: &'a Expression<'a>,
) -> Option<(&'a Expression<'a>, bool, bool)> {
	loop {
		match expr {
			Expression::ParenthesizedExpression(paren) => {
				expr = &paren.expression;
			}
			Expression::ChainExpression(chain) => {
				match &chain.expression {
					ChainElement::StaticMemberExpression(me)
						if me.property.name.as_str() == "all" =>
					{
						if is_unwrappable_all_base(&me.object) {
							return None;
						}
						return Some((&me.object, me.optional, true));
					}
					ChainElement::ComputedMemberExpression(cme)
						if matches!(
							&cme.expression,
							Expression::StringLiteral(sl) if sl.value.as_str() == Some("all")
						) =>
					{
						if is_unwrappable_all_base(&cme.object) {
							return None;
						}
						return Some((&cme.object, cme.optional, true));
					}
					_ => return None,
				}
			}
			Expression::StaticMemberExpression(me) if me.property.name.as_str() == "all" => {
				if is_unwrappable_all_base(&me.object) {
					return None;
				}
				return Some((&me.object, me.optional, false));
			}
			Expression::ComputedMemberExpression(cme)
				if matches!(
					&cme.expression,
					Expression::StringLiteral(sl) if sl.value.as_str() == Some("all")
				) =>
			{
				if is_unwrappable_all_base(&cme.object) {
					return None;
				}
				return Some((&cme.object, cme.optional, false));
			}
			_ => return None,
		}
	}
}

fn is_direct_eval_callee(expr: &Expression<'_>) -> bool {
	matches!(unwrap_parens(expr), Expression::Identifier(id) if id.name.as_str() == "eval")
}

fn unwrap_parens<'a>(mut expr: &'a Expression<'a>) -> &'a Expression<'a> {
	while let Expression::ParenthesizedExpression(paren) = expr {
		expr = &paren.expression;
	}
	expr
}

fn prev_stmt_can_attach_asi(prev: &Statement<'_>, body: &[u8]) -> bool {
	if matches!(
		prev,
		Statement::EmptyStatement(_)
			| Statement::BlockStatement(_)
			| Statement::FunctionDeclaration(_)
			| Statement::ClassDeclaration(_)
			| Statement::TryStatement(_)
			| Statement::SwitchStatement(_)
	) {
		return false;
	}
	let end = prev.span().end as usize;
	if end > 0 && end <= body.len() && body[end - 1] == b';' {
		return false;
	}
	true
}

fn is_next_non_ws_semicolon(body: &[u8], offset: u32) -> bool {
	let mut i = offset as usize;
	while i < body.len() {
		match body[i] {
			b' ' | b'\t' | b'\r' | b'\n' => i += 1,
			b';' => return true,
			_ => return false,
		}
	}
	false
}

struct Analyzer<'s> {
	body: &'s str,
	scopes: Vec<Scope>,
	current_scope: usize,
	ident_occurrences: Vec<IdentOccurrence>,
	this_occurrences: Vec<ThisOccurrence>,
	hoisted_functions: Vec<HoistedFunction>,
	top_var_names: Vec<String>,
	seen_top_var_names: HashSet<String>,
	structural_edits: Vec<Edit>,
	asi_guard_starts: HashSet<u32>,
	bailout_reason: Option<&'static str>,
	has_reserved_internal_decl: bool,
	is_top_level_stmt: bool,
}

impl<'s> Analyzer<'s> {
	fn new(body: &'s str, allow_sloppy: bool, has_top_use_strict: bool) -> Self {
		let is_strict = !allow_sloppy || has_top_use_strict;
		let script_scope = Scope {
			kind: ScopeKind::Script,
			parent: None,
			bindings: HashMap::new(),
			is_strict,
			is_this_strict: is_strict,
			has_arguments_binding: false,
		};
		Self {
			body,
			scopes: vec![script_scope],
			current_scope: 0,
			ident_occurrences: Vec::new(),
			this_occurrences: Vec::new(),
			hoisted_functions: Vec::new(),
			top_var_names: Vec::new(),
			seen_top_var_names: HashSet::new(),
			structural_edits: Vec::new(),
			asi_guard_starts: HashSet::new(),
			bailout_reason: None,
			has_reserved_internal_decl: false,
			is_top_level_stmt: false,
		}
	}

	fn bail(&mut self, reason: &'static str) {
		if self.bailout_reason.is_none() {
			self.bailout_reason = Some(reason);
		}
	}

	fn push_scope(&mut self, kind: ScopeKind, strict_override: Option<bool>) -> usize {
		let parent_idx = self.current_scope;
		let parent = &self.scopes[parent_idx];
		let is_strict = match strict_override {
			Some(s) => parent.is_strict || s,
			None => {
				if kind == ScopeKind::Class {
					true
				} else {
					parent.is_strict
				}
			}
		};
		let is_this_strict = match kind {
			ScopeKind::Arrow | ScopeKind::Block | ScopeKind::For | ScopeKind::Catch => {
				parent.is_this_strict
			}
			_ => is_strict,
		};
		let scope = Scope {
			kind,
			parent: Some(parent_idx),
			bindings: HashMap::new(),
			is_strict,
			is_this_strict,
			has_arguments_binding: matches!(kind, ScopeKind::Function | ScopeKind::Method),
		};
		let id = self.scopes.len();
		self.scopes.push(scope);
		self.current_scope = id;
		id
	}

	fn pop_scope(&mut self) {
		if let Some(parent) = self.scopes[self.current_scope].parent {
			self.current_scope = parent;
		}
	}

	fn nearest_var_scope(&self, scope_id: usize) -> usize {
		let mut cur = Some(scope_id);
		while let Some(id) = cur {
			if matches!(
				self.scopes[id].kind,
				ScopeKind::Script
					| ScopeKind::Function
					| ScopeKind::Method
					| ScopeKind::Arrow
					| ScopeKind::StaticBlock
			) {
				return id;
			}
			cur = self.scopes[id].parent;
		}
		0
	}

	fn bind_name(&mut self, scope_id: usize, name: &str, storage: BindingStorage) {
		if is_reserved_internal_name(name) {
			self.has_reserved_internal_decl = true;
		}
		self.scopes[scope_id]
			.bindings
			.entry(name.to_owned())
			.or_insert(storage);
		if storage == BindingStorage::Var && self.seen_top_var_names.insert(name.to_owned()) {
			self.top_var_names.push(name.to_owned());
		}
	}

	fn record_ident(&mut self, name: &str, span: Span, scope: usize, role: IdentRole, needs_leading_semi: bool) {
		self.ident_occurrences.push(IdentOccurrence {
			name: name.to_owned(),
			span,
			scope,
			role,
			needs_leading_semi,
		});
	}

	fn mark_statement_list_asi(&mut self, stmts: &[Statement<'_>]) {
		let bytes = self.body.as_bytes();
		for i in 1..stmts.len() {
			if prev_stmt_can_attach_asi(&stmts[i - 1], bytes) {
				self.asi_guard_starts.insert(stmts[i].span().start);
			}
		}
	}

	fn walk_statement_list(&mut self, stmts: &[Statement<'_>], top_level: bool) {
		self.mark_statement_list_asi(stmts);
		for stmt in stmts {
			if self.bailout_reason.is_some() {
				return;
			}
			let prev_top = self.is_top_level_stmt;
			self.is_top_level_stmt = top_level;
			self.visit_statement(stmt);
			self.is_top_level_stmt = prev_top;
		}
	}

	fn walk_binding_pattern(
		&mut self,
		pattern: &BindingPattern<'_>,
		target_scope: usize,
		storage: BindingStorage,
		top_target_role: Option<TopTargetRole>,
	) {
		if self.bailout_reason.is_some() {
			return;
		}
		match pattern {
			BindingPattern::BindingIdentifier(id) => {
				let name = id.name.as_str();
				self.bind_name(target_scope, name, storage);
				if let Some(role) = top_target_role {
					let ident_role = match role {
						TopTargetRole::TopVar => IdentRole::TopVarTarget,
						TopTargetRole::TopLex => IdentRole::TopLexTarget,
					};
					self.record_ident(name, id.span, target_scope, ident_role, false);
				}
			}
			BindingPattern::AssignmentPattern(ap) => {
				self.walk_binding_pattern(&ap.left, target_scope, storage, top_target_role);
				let prev_top = self.is_top_level_stmt;
				self.is_top_level_stmt = false;
				self.visit_expression(&ap.right);
				self.is_top_level_stmt = prev_top;
			}
			BindingPattern::ArrayPattern(arr) => {
				for elem in &arr.elements {
					if let Some(p) = elem {
						self.walk_binding_pattern(p, target_scope, storage, top_target_role);
					}
				}
				if let Some(rest) = &arr.rest {
					self.walk_binding_pattern(&rest.argument, target_scope, storage, top_target_role);
				}
			}
			BindingPattern::ObjectPattern(obj) => {
				for prop in &obj.properties {
					if prop.computed {
						let prev_top = self.is_top_level_stmt;
						self.is_top_level_stmt = false;
						self.visit_property_key(&prop.key);
						self.is_top_level_stmt = prev_top;
					}
					if prop.shorthand {
						match &prop.value {
							BindingPattern::BindingIdentifier(id) => {
								let name = id.name.as_str();
								self.bind_name(target_scope, name, storage);
								if let Some(role) = top_target_role {
									let ident_role = match role {
										TopTargetRole::TopVar => IdentRole::TopVarShorthand,
										TopTargetRole::TopLex => IdentRole::TopLexShorthand,
									};
									self.record_ident(name, id.span, target_scope, ident_role, false);
								}
							}
							BindingPattern::AssignmentPattern(ap) => {
								if let BindingPattern::BindingIdentifier(id) = &ap.left {
									let name = id.name.as_str();
									self.bind_name(target_scope, name, storage);
									if let Some(role) = top_target_role {
										let ident_role = match role {
											TopTargetRole::TopVar => IdentRole::TopVarShorthand,
											TopTargetRole::TopLex => IdentRole::TopLexShorthand,
										};
										self.record_ident(name, id.span, target_scope, ident_role, false);
									}
									let prev_top = self.is_top_level_stmt;
									self.is_top_level_stmt = false;
									self.visit_expression(&ap.right);
									self.is_top_level_stmt = prev_top;
								} else {
									self.walk_binding_pattern(&prop.value, target_scope, storage, top_target_role);
								}
							}
							_ => {
								self.walk_binding_pattern(&prop.value, target_scope, storage, top_target_role);
							}
						}
					} else {
						self.walk_binding_pattern(&prop.value, target_scope, storage, top_target_role);
					}
				}
				if let Some(rest) = &obj.rest {
					self.walk_binding_pattern(&rest.argument, target_scope, storage, top_target_role);
				}
			}
		}
	}

	fn walk_formal_parameters(&mut self, params: &FormalParameters<'_>, fn_scope: usize) {
		for item in &params.items {
			self.walk_binding_pattern(&item.pattern, fn_scope, BindingStorage::Local, None);
			if let Some(init) = &item.initializer {
				let prev_top = self.is_top_level_stmt;
				self.is_top_level_stmt = false;
				self.visit_expression(init);
				self.is_top_level_stmt = prev_top;
			}
		}
		if let Some(rest) = &params.rest {
			self.walk_binding_pattern(&rest.rest.argument, fn_scope, BindingStorage::Local, None);
		}
	}

	fn walk_var_decl(
		&mut self,
		decl: &VariableDeclaration<'_>,
		is_top_level: bool,
		in_for_header: bool,
		is_for_in_of: bool,
	) {
		let is_var = decl.kind == VariableDeclarationKind::Var;
		let target_scope = if is_var {
			self.nearest_var_scope(self.current_scope)
		} else {
			self.current_scope
		};
		let storage = if is_var {
			if target_scope == 0 {
				BindingStorage::Var
			} else {
				BindingStorage::Local
			}
		} else if is_top_level && target_scope == 0 {
			BindingStorage::Lex
		} else {
			BindingStorage::Local
		};

		let top_target_role = match storage {
			BindingStorage::Var => Some(TopTargetRole::TopVar),
			BindingStorage::Lex => Some(TopTargetRole::TopLex),
			BindingStorage::Local => None,
		};

		let has_any_init = decl.declarations.iter().any(|d| d.init.is_some());
		let drop_whole_var_stmt =
			top_target_role == Some(TopTargetRole::TopVar) && !has_any_init && !in_for_header;

		let mut needs_outer_parens = false;
		for d in &decl.declarations {
			let has_init = d.init.is_some();
			let starts_with_brace = matches!(d.id, BindingPattern::ObjectPattern(_));
			let replace_uninit_var =
				!drop_whole_var_stmt && top_target_role == Some(TopTargetRole::TopVar) && !has_init && !is_for_in_of;

			// When a declarator is replaced wholesale with `""` or `"void 0"`, still bind its names
			// but do NOT emit identifier edits inside the replaced span.
			let emit_role = if drop_whole_var_stmt || replace_uninit_var {
				None
			} else {
				top_target_role
			};
			self.walk_binding_pattern(&d.id, target_scope, storage, emit_role);

			if let Some(init) = &d.init {
				let prev_top = self.is_top_level_stmt;
				self.is_top_level_stmt = false;
				self.visit_expression(init);
				self.is_top_level_stmt = prev_top;
			}

			if let Some(role) = top_target_role {
				if !has_init && !is_for_in_of {
					if role == TopTargetRole::TopVar {
						if !drop_whole_var_stmt {
							let s = d.id.span();
							self.structural_edits.push(Edit::replace(
								EditSpan::new(s.start, s.end),
								vec![Piece::from("void 0")],
							));
						}
					} else {
						// Uninitialized top-level `let x;`
						let end = d.id.span().end;
						self.structural_edits
							.push(Edit::insert(end, vec![Piece::from("=void 0")], 1));
					}
				} else if has_init && starts_with_brace && !in_for_header {
					needs_outer_parens = true;
				}
			}
		}

		if let Some(role) = top_target_role {
			let Some(first_decl) = decl.declarations.first() else {
				return;
			};
			let Some(last_decl) = decl.declarations.last() else {
				return;
			};
			let first_start = first_decl.span.start;
			let last_end = last_decl.span.end;
			let bytes = self.body.as_bytes();
			let has_semi = !in_for_header
				&& decl.span.end > 0
				&& (decl.span.end as usize) <= bytes.len()
				&& bytes[decl.span.end as usize - 1] == b';';

			if drop_whole_var_stmt {
				let repl = if !in_for_header && !has_semi { ";" } else { "" };
				self.structural_edits.push(Edit::replace(
					EditSpan::new(decl.span.start, last_end),
					vec![Piece::from(repl)],
				));
			} else {
				let needs_asi_guard = !in_for_header && self.asi_guard_starts.contains(&decl.span.start);
				let count = decl.declarations.len();
				if !in_for_header && (count > 1 || needs_outer_parens) {
					self.structural_edits.push(Edit::replace(
						EditSpan::new(decl.span.start, first_start),
						vec![Piece::from("")],
					));
					self.structural_edits.push(Edit::insert(
						first_start,
						vec![Piece::from(if needs_asi_guard { ";(" } else { "(" })],
						-2,
					));
					self.structural_edits
						.push(Edit::insert(last_end, vec![Piece::from(")")], 2));
				} else {
					let starts_with_bracket = matches!(first_decl.id, BindingPattern::ArrayPattern(_));
					let kw_repl = if needs_asi_guard && starts_with_bracket {
						";"
					} else {
						""
					};
					self.structural_edits.push(Edit::replace(
						EditSpan::new(decl.span.start, first_start),
						vec![Piece::from(kw_repl)],
					));
				}
			}

			if is_top_level && !in_for_header && !has_semi && !drop_whole_var_stmt {
				let _ = role;
				self.structural_edits
					.push(Edit::insert(last_end, vec![Piece::from(";")], 3));
			}
		}
	}

	fn walk_function_node(&mut self, func: &Function<'_>, is_decl: bool, is_top_level: bool) {
		if is_decl {
			if let Some(id) = &func.id {
				if is_top_level {
					self.bind_name(0, id.name.as_str(), BindingStorage::Var);
				} else {
					self.bind_name(self.current_scope, id.name.as_str(), BindingStorage::Local);
				}
			}
		}

		let fn_scope = self.push_scope(ScopeKind::Function, None);
		if !is_decl {
			if let Some(id) = &func.id {
				self.bind_name(fn_scope, id.name.as_str(), BindingStorage::Local);
			}
		}

		self.walk_formal_parameters(&func.params, fn_scope);

		if let Some(body) = &func.body {
			if has_use_strict_directive(&body.directives) {
				self.scopes[fn_scope].is_strict = true;
				self.scopes[fn_scope].is_this_strict = true;
			}
			self.walk_statement_list(&body.statements, false);
		}
		self.pop_scope();

		if is_decl && is_top_level {
			if let Some(id) = &func.id {
				self.hoisted_functions.push(HoistedFunction {
					name: id.name.as_str().to_owned(),
					start: func.span.start,
					end: func.span.end,
				});
			}
		}
	}

	fn walk_class_node(&mut self, cls: &Class<'_>, is_decl: bool, is_top_level: bool) {
		if is_decl {
			if let Some(id) = &cls.id {
				let storage = if is_top_level {
					BindingStorage::Lex
				} else {
					BindingStorage::Local
				};
				self.bind_name(self.current_scope, id.name.as_str(), storage);
			}
		}

		// `extends` heritage expression is evaluated in the outer scope.
		if let Some(heritage) = &cls.heritage {
			let prev_top = self.is_top_level_stmt;
			self.is_top_level_stmt = false;
			self.visit_expression(&heritage.expression);
			self.is_top_level_stmt = prev_top;
		}

		let class_scope = self.push_scope(ScopeKind::Class, Some(true));
		if let Some(id) = &cls.id {
			self.bind_name(class_scope, id.name.as_str(), BindingStorage::Local);
		}

		for elem in &cls.body.body {
			if self.bailout_reason.is_some() {
				break;
			}
			match elem {
				ClassElement::StaticBlock(sb) => {
					self.push_scope(ScopeKind::StaticBlock, Some(true));
					self.walk_statement_list(&sb.body, false);
					self.pop_scope();
				}
				ClassElement::MethodDefinition(m) => {
					if m.computed {
						let prev_top = self.is_top_level_stmt;
						self.is_top_level_stmt = false;
						self.visit_property_key(&m.key);
						self.is_top_level_stmt = prev_top;
					}
					let method_scope = self.push_scope(ScopeKind::Method, None);
					self.walk_formal_parameters(&m.value.params, method_scope);
					if let Some(body) = &m.value.body {
						if has_use_strict_directive(&body.directives) {
							self.scopes[method_scope].is_strict = true;
							self.scopes[method_scope].is_this_strict = true;
						}
						self.walk_statement_list(&body.statements, false);
					}
					self.pop_scope();
				}
				ClassElement::PropertyDefinition(p) => {
					if p.computed {
						let prev_top = self.is_top_level_stmt;
						self.is_top_level_stmt = false;
						self.visit_property_key(&p.key);
						self.is_top_level_stmt = prev_top;
					}
					if let Some(val) = &p.value {
						let prev_top = self.is_top_level_stmt;
						self.is_top_level_stmt = false;
						self.visit_expression(val);
						self.is_top_level_stmt = prev_top;
					}
				}
				ClassElement::AccessorProperty(p) => {
					if p.computed {
						let prev_top = self.is_top_level_stmt;
						self.is_top_level_stmt = false;
						self.visit_property_key(&p.key);
						self.is_top_level_stmt = prev_top;
					}
					if let Some(val) = &p.value {
						let prev_top = self.is_top_level_stmt;
						self.is_top_level_stmt = false;
						self.visit_expression(val);
						self.is_top_level_stmt = prev_top;
					}
				}
				ClassElement::TSIndexSignature(_) => {}
			}
		}

		self.pop_scope();

		if is_decl && is_top_level {
			if let Some(id) = &cls.id {
				self.structural_edits.push(Edit::insert(
					cls.span.start,
					vec![Piece::from(format!("__vdom_lex__.{}=", id.name.as_str()))],
					-1,
				));
				if !is_next_non_ws_semicolon(self.body.as_bytes(), cls.span.end) {
					self.structural_edits
						.push(Edit::insert(cls.span.end, vec![Piece::from(";")], -5));
				}
			}
		}
	}

	fn walk_assignment_target(&mut self, target: &AssignmentTarget<'_>) {
		if self.bailout_reason.is_some() {
			return;
		}
		match target {
			AssignmentTarget::AssignmentTargetIdentifier(id) => {
				let needs_semi = self.asi_guard_starts.contains(&id.span.start);
				self.record_ident(id.name.as_str(), id.span, self.current_scope, IdentRole::Ref, needs_semi);
			}
			AssignmentTarget::ComputedMemberExpression(m) => {
				self.visit_expression(&m.object);
				self.visit_expression(&m.expression);
			}
			AssignmentTarget::StaticMemberExpression(m) => {
				self.visit_expression(&m.object);
			}
			AssignmentTarget::PrivateFieldExpression(m) => {
				self.visit_expression(&m.object);
			}
			AssignmentTarget::ArrayAssignmentTarget(arr) => {
				for elem in &arr.elements {
					if let Some(el) = elem {
						self.walk_assignment_target_maybe_default(el);
					}
				}
				if let Some(rest) = &arr.rest {
					self.walk_assignment_target(&rest.target);
				}
			}
			AssignmentTarget::ObjectAssignmentTarget(obj) => {
				for prop in &obj.properties {
					match prop {
						AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(p) => {
							self.record_ident(
								p.binding.name.as_str(),
								p.binding.span,
								self.current_scope,
								IdentRole::ShorthandProp,
								false,
							);
							if let Some(init) = &p.init {
								self.visit_expression(init);
							}
						}
						AssignmentTargetProperty::AssignmentTargetPropertyProperty(p) => {
							if p.computed {
								self.visit_property_key(&p.name);
							}
							self.walk_assignment_target_maybe_default(&p.binding);
						}
					}
				}
				if let Some(rest) = &obj.rest {
					self.walk_assignment_target(&rest.target);
				}
			}
			_ => {}
		}
	}

	fn walk_assignment_target_maybe_default(&mut self, target: &AssignmentTargetMaybeDefault<'_>) {
		match target {
			AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(d) => {
				self.walk_assignment_target(&d.binding);
				self.visit_expression(&d.init);
			}
			_ => {
				if let Some(at) = target.as_assignment_target() {
					self.walk_assignment_target(at);
				}
			}
		}
	}

	fn walk_simple_assignment_target(&mut self, target: &SimpleAssignmentTarget<'_>) {
		match target {
			SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
				let needs_semi = self.asi_guard_starts.contains(&id.span.start);
				self.record_ident(id.name.as_str(), id.span, self.current_scope, IdentRole::Ref, needs_semi);
			}
			SimpleAssignmentTarget::ComputedMemberExpression(m) => {
				self.visit_expression(&m.object);
				self.visit_expression(&m.expression);
			}
			SimpleAssignmentTarget::StaticMemberExpression(m) => {
				self.visit_expression(&m.object);
			}
			SimpleAssignmentTarget::PrivateFieldExpression(m) => {
				self.visit_expression(&m.object);
			}
			_ => {}
		}
	}
	fn handle_call_expression<'a>(&mut self, call: &CallExpression<'a>) {
		if !call.optional && is_direct_eval_callee(&call.callee) {
			self.bail("direct-eval");
			return;
		}
		if let Expression::Identifier(id) = unwrap_parens(&call.callee) {
			let needs_semi = self.asi_guard_starts.contains(&id.span.start);
			self.record_ident(
				id.name.as_str(),
				id.span,
				self.current_scope,
				IdentRole::CallCallee,
				needs_semi,
			);
		} else {
			self.visit_expression(&call.callee);
		}
		for arg in &call.arguments {
			self.visit_argument(arg);
		}
	}
}

impl<'a> Visit<'a> for Analyzer<'_> {
	fn visit_chain_element(&mut self, elem: &ChainElement<'a>) {
		if self.bailout_reason.is_some() {
			return;
		}
		match elem {
			ChainElement::CallExpression(call) => {
				self.handle_call_expression(call);
			}
			_ => {
				walk::walk_chain_element(self, elem);
			}
		}
	}
	fn visit_statement(&mut self, stmt: &Statement<'a>) {
		if self.bailout_reason.is_some() {
			return;
		}
		let is_top = self.is_top_level_stmt;
		match stmt {
			Statement::WithStatement(_) => {
				self.bail("with-statement");
			}
			Statement::ImportDeclaration(_)
			| Statement::ExportAllDeclaration(_)
			| Statement::ExportDefaultDeclaration(_)
			| Statement::ExportNamedDeclaration(_) => {
				self.bail("esm-syntax");
			}
			Statement::BlockStatement(block) => {
				self.push_scope(ScopeKind::Block, None);
				self.walk_statement_list(&block.body, false);
				self.pop_scope();
			}
			Statement::FunctionDeclaration(func) => {
				self.walk_function_node(func, true, is_top);
			}
			Statement::ClassDeclaration(cls) => {
				self.walk_class_node(cls, true, is_top);
			}
			Statement::VariableDeclaration(decl) => {
				self.walk_var_decl(decl, is_top, false, false);
			}
			Statement::ForStatement(f) => {
				self.push_scope(ScopeKind::For, None);
				if let Some(init) = &f.init {
					match init {
						ForStatementInit::VariableDeclaration(decl) => {
							self.walk_var_decl(decl, false, true, false);
						}
						_ => {
							if let Some(expr) = init.as_expression() {
								self.is_top_level_stmt = false;
								self.visit_expression(expr);
							}
						}
					}
				}
				self.is_top_level_stmt = false;
				if let Some(test) = &f.test {
					self.visit_expression(test);
				}
				if let Some(update) = &f.update {
					self.visit_expression(update);
				}
				self.visit_statement(&f.body);
				self.pop_scope();
			}
			Statement::ForInStatement(f) => {
				self.push_scope(ScopeKind::For, None);
				match &f.left {
					ForStatementLeft::VariableDeclaration(decl) => {
						self.walk_var_decl(decl, false, true, true);
					}
					_ => {
						if let Some(at) = f.left.as_assignment_target() {
							self.walk_assignment_target(at);
						}
					}
				}
				self.is_top_level_stmt = false;
				self.visit_expression(&f.right);
				self.visit_statement(&f.body);
				self.pop_scope();
			}
			Statement::ForOfStatement(f) => {
				self.push_scope(ScopeKind::For, None);
				match &f.left {
					ForStatementLeft::VariableDeclaration(decl) => {
						self.walk_var_decl(decl, false, true, true);
					}
					_ => {
						if let Some(at) = f.left.as_assignment_target() {
							self.walk_assignment_target(at);
						}
					}
				}
				self.is_top_level_stmt = false;
				self.visit_expression(&f.right);
				self.visit_statement(&f.body);
				self.pop_scope();
			}
			Statement::SwitchStatement(sw) => {
				self.is_top_level_stmt = false;
				self.visit_expression(&sw.discriminant);
				self.push_scope(ScopeKind::Block, None);
				for case in &sw.cases {
					if let Some(test) = &case.test {
						self.visit_expression(test);
					}
					self.walk_statement_list(&case.consequent, false);
				}
				self.pop_scope();
			}
			Statement::TryStatement(t) => {
				self.push_scope(ScopeKind::Block, None);
				self.walk_statement_list(&t.block.body, false);
				self.pop_scope();
				if let Some(handler) = &t.handler {
					let catch_scope = self.push_scope(ScopeKind::Catch, None);
					if let Some(param) = &handler.param {
						self.walk_binding_pattern(&param.pattern, catch_scope, BindingStorage::Local, None);
					}
					self.walk_statement_list(&handler.body.body, false);
					self.pop_scope();
				}
				if let Some(fin) = &t.finalizer {
					self.push_scope(ScopeKind::Block, None);
					self.walk_statement_list(&fin.body, false);
					self.pop_scope();
				}
			}
			Statement::LabeledStatement(l) => {
				self.is_top_level_stmt = false;
				self.visit_statement(&l.body);
			}
			Statement::BreakStatement(_) | Statement::ContinueStatement(_) | Statement::EmptyStatement(_) | Statement::DebuggerStatement(_) => {}
			_ => {
				self.is_top_level_stmt = false;
				walk::walk_statement(self, stmt);
			}
		}
	}

	fn visit_expression(&mut self, expr: &Expression<'a>) {
		if self.bailout_reason.is_some() {
			return;
		}
		match expr {
			Expression::Identifier(id) => {
				let needs_semi = self.asi_guard_starts.contains(&id.span.start);
				self.record_ident(id.name.as_str(), id.span, self.current_scope, IdentRole::Ref, needs_semi);
			}
			Expression::ThisExpression(te) => {
				let needs_semi = self.asi_guard_starts.contains(&te.span.start);
				self.this_occurrences.push(ThisOccurrence {
					span: te.span,
					scope: self.current_scope,
					needs_leading_semi: needs_semi,
				});
			}
			Expression::FunctionExpression(func) => {
				self.walk_function_node(func, false, false);
			}
			Expression::ClassExpression(cls) => {
				self.walk_class_node(cls, false, false);
			}
			Expression::ArrowFunctionExpression(arrow) => {
				let arrow_scope = self.push_scope(ScopeKind::Arrow, None);
				self.walk_formal_parameters(&arrow.params, arrow_scope);
				match &arrow.body {
					ArrowFunctionBody::FunctionBody(body) => {
						if has_use_strict_directive(&body.directives) {
							self.scopes[arrow_scope].is_strict = true;
							// Note: arrow preserves parent's `is_this_strict`!
						}
						self.walk_statement_list(&body.statements, false);
					}
					_ => {
						if let Some(expr) = arrow.body.as_expression() {
							self.visit_expression(expr);
						}
					}
				}
				self.pop_scope();
			}
			Expression::CallExpression(call) => {
				self.handle_call_expression(call);
			}
			Expression::TaggedTemplateExpression(tt) => {
				if let Expression::Identifier(id) = unwrap_parens(&tt.tag) {
					let needs_semi = self.asi_guard_starts.contains(&id.span.start);
					self.record_ident(
						id.name.as_str(),
						id.span,
						self.current_scope,
						IdentRole::CallCallee,
						needs_semi,
					);
				} else {
					self.visit_expression(&tt.tag);
				}
				self.visit_template_literal(&tt.quasi);
			}
			Expression::NewExpression(ne) => {
				self.visit_expression(&ne.callee);
				for arg in &ne.arguments {
					self.visit_argument(arg);
				}
			}
			Expression::UnaryExpression(ue) => {
				if ue.operator == UnaryOperator::Delete {
					if let Expression::Identifier(id) = unwrap_parens(&ue.argument) {
						self.record_ident(
							id.name.as_str(),
							id.span,
							self.current_scope,
							IdentRole::DeleteTarget,
							false,
						);
						return;
					}
				}
				if ue.operator == UnaryOperator::Typeof {
					if let Some((obj, optional, is_chain)) = extract_all_member(&ue.argument) {
						let obj_span = obj.span();
						let typeof_end = ue.span.start + 6;
						if obj_span.start >= typeof_end && ue.span.end >= obj_span.end {
							let prefix = if is_chain || optional {
								"((__a=>__a==null||__a===__vdom_env__.document?void 0:__a.all)("
							} else {
								"((__a=>__a===__vdom_env__.document?void 0:__a.all)("
							};
							self.structural_edits.push(Edit::replace(
								EditSpan::new(typeof_end, obj_span.start),
								vec![Piece::from(prefix)],
							));
							self.structural_edits.push(Edit::replace(
								EditSpan::new(obj_span.end, ue.span.end),
								vec![Piece::from("))")],
							));
							self.visit_expression(obj);
							return;
						}
					}
				}
				self.visit_expression(&ue.argument);
			}
			Expression::ObjectExpression(obj) => {
				for prop in &obj.properties {
					match prop {
						ObjectPropertyKind::SpreadProperty(sp) => {
							self.visit_expression(&sp.argument);
						}
						ObjectPropertyKind::ObjectProperty(p) => {
							if p.shorthand {
								if let Expression::Identifier(id) = &p.value {
									self.record_ident(
										id.name.as_str(),
										id.span,
										self.current_scope,
										IdentRole::ShorthandProp,
										false,
									);
								}
							} else {
								if p.computed {
									self.visit_property_key(&p.key);
								}
								self.visit_expression(&p.value);
							}
						}
					}
				}
			}
			Expression::AssignmentExpression(assign) => {
				self.walk_assignment_target(&assign.left);
				self.visit_expression(&assign.right);
			}
			Expression::UpdateExpression(upd) => {
				self.walk_simple_assignment_target(&upd.argument);
			}
			Expression::StaticMemberExpression(m) => {
				self.visit_expression(&m.object);
			}
			Expression::ComputedMemberExpression(m) => {
				self.visit_expression(&m.object);
				self.visit_expression(&m.expression);
			}
			Expression::PrivateFieldExpression(m) => {
				self.visit_expression(&m.object);
			}
			Expression::ImportMeta(_) => {
				self.bail("esm-syntax");
			}
			Expression::NewTarget(_) | Expression::Super(_) => {}
			_ => {
				walk::walk_expression(self, expr);
			}
		}
	}
}

fn find_return_tail(body: &str, stmts: &[Statement<'_>]) -> Result<Option<Span>, &'static str> {
	let mut last_idx: Option<usize> = None;
	for (idx, stmt) in stmts.iter().enumerate().rev() {
		match stmt {
			Statement::EmptyStatement(_)
			| Statement::DebuggerStatement(_)
			| Statement::VariableDeclaration(_)
			| Statement::FunctionDeclaration(_)
			| Statement::ClassDeclaration(_) => continue,
			Statement::BlockStatement(b) => {
				if body[b.span.start as usize..b.span.end as usize].trim() == "{}" {
					continue;
				}
				last_idx = Some(idx);
				break;
			}
			_ => {
				last_idx = Some(idx);
				break;
			}
		}
	}

	let Some(idx) = last_idx else {
		return Ok(None);
	};

	match &stmts[idx] {
		Statement::ExpressionStatement(expr_stmt) => {
			for later in &stmts[idx + 1..] {
				match later {
					Statement::ClassDeclaration(_) => {
						return Err("post-expr-declaration");
					}
					Statement::VariableDeclaration(decl) => {
						let is_hoisted_uninit_var = decl.kind == VariableDeclarationKind::Var
							&& decl.declarations.iter().all(|d| d.init.is_none());
						if !is_hoisted_uninit_var {
							return Err("post-expr-declaration");
						}
					}
					_ => {}
				}
			}
			Ok(Some(expr_stmt.expression.span()))
		}
		_ => Err("complex-completion-tail"),
	}
}

fn resolve_name_target(
	scopes: &[Scope],
	free_cache: &mut HashMap<String, String>,
	name: &str,
	scope_id: usize,
) -> Option<String> {
	let mut cur = Some(scope_id);
	while let Some(id) = cur {
		let s = &scopes[id];
		if name == "arguments" && s.has_arguments_binding {
			return None;
		}
		if let Some(binding) = s.bindings.get(name) {
			return match binding {
				BindingStorage::Local => None,
				BindingStorage::Var => Some(format!("__vdom_env__.{name}")),
				BindingStorage::Lex => Some(format!("__vdom_lex__.{name}")),
			};
		}
		cur = s.parent;
	}
	if let Some(cached) = free_cache.get(name) {
		return Some(cached.clone());
	}
	let target = if matches!(name, "globalThis" | "self" | "window") {
		format!("__vdom_env__.{name}")
	} else {
		format!("('{name}' in __vdom_lex__?__vdom_lex__:__vdom_env__).{name}")
	};
	free_cache.insert(name.to_owned(), target.clone());
	Some(target)
}

pub fn lower_compartment_script(code: &str, allow_sloppy: bool) -> LowerResult {
	let has_trailer = code.ends_with(CLASSIC_TRAILER);
	let body = if has_trailer {
		&code[..code.len() - CLASSIC_TRAILER.len()]
	} else {
		code
	};

	let allocator = Allocator::default();
	let parse_opts = ParseOptions {
		preserve_parens: true,
		..ParseOptions::default()
	};

	let ret = Parser::new(&allocator, body, SourceType::script())
		.with_options(parse_opts)
		.parse();

	// `import.meta` is invalid inside `new Function(...)`; bail out cleanly as esm-syntax.
	if !ret.diagnostics.is_empty()
		&& ret
			.diagnostics
			.iter()
			.all(|e| e.to_string().contains("import.meta"))
	{
		return LowerResult::Bailout("esm-syntax");
	}

	if !ret.diagnostics.is_empty() {
		// Check if any parsed statement is an ESM import/export declaration first.
		for stmt in &ret.program.body {
			if matches!(
				stmt,
				Statement::ImportDeclaration(_)
					| Statement::ExportAllDeclaration(_)
					| Statement::ExportDefaultDeclaration(_)
					| Statement::ExportNamedDeclaration(_)
			) {
				return LowerResult::Bailout("esm-syntax");
			}
		}
		let diag = &ret.diagnostics[0];
		let err_offset = diag.labels.first().map(|l| l.offset() as usize);
		let msg = diag.to_string();
		return LowerResult::Bailout(classify_parse_error(&msg, body, err_offset));
	}

	let program = &ret.program;
	let has_top_use_strict = has_use_strict_directive(&program.directives);
	let directive_end_offset = program
		.directives
		.last()
		.map(|d| d.span.end)
		.unwrap_or(0);

	let mut analyzer = Analyzer::new(body, allow_sloppy, has_top_use_strict);
	analyzer.walk_statement_list(&program.body, true);

	if let Some(reason) = analyzer.bailout_reason {
		return LowerResult::Bailout(reason);
	}
	if analyzer.has_reserved_internal_decl {
		return LowerResult::Bailout("reserved-internal-name");
	}

	let return_tail = if has_trailer {
		None
	} else {
		match find_return_tail(body, &program.body) {
			Ok(tail) => tail,
			Err(reason) => return LowerResult::Bailout(reason),
		}
	};

	let mut all_edits = analyzer.structural_edits;
	let mut free_cache: HashMap<String, String> = HashMap::new();

	for occ in &analyzer.ident_occurrences {
		let span = EditSpan::new(occ.span.start, occ.span.end);
		match occ.role {
			IdentRole::TopVarTarget => {
				all_edits.push(Edit::replace(span, vec![Piece::from(format!("__vdom_env__.{}", occ.name))]));
				continue;
			}
			IdentRole::TopVarShorthand => {
				all_edits.push(Edit::replace(
					span,
					vec![Piece::from(format!("{}:__vdom_env__.{}", occ.name, occ.name))],
				));
				continue;
			}
			IdentRole::TopLexTarget => {
				all_edits.push(Edit::replace(span, vec![Piece::from(format!("__vdom_lex__.{}", occ.name))]));
				continue;
			}
			IdentRole::TopLexShorthand => {
				all_edits.push(Edit::replace(
					span,
					vec![Piece::from(format!("{}:__vdom_lex__.{}", occ.name, occ.name))],
				));
				continue;
			}
			_ => {}
		}

		let Some(target) = resolve_name_target(&analyzer.scopes, &mut free_cache, &occ.name, occ.scope) else {
			continue;
		};

		if occ.role == IdentRole::DeleteTarget && (!allow_sloppy || analyzer.scopes[occ.scope].is_strict) {
			return LowerResult::Bailout("delete-unqualified");
		}

		let is_return_tail_start = return_tail.is_some_and(|rt| occ.span.start == rt.start);
		match occ.role {
			IdentRole::ShorthandProp => {
				all_edits.push(Edit::replace(
					span,
					vec![Piece::from(format!("{}:{target}", occ.name))],
				));
			}
			IdentRole::CallCallee => {
				let emit_semi = occ.needs_leading_semi && !is_return_tail_start;
				let prefix = if emit_semi { ";(0," } else { "(0," };
				all_edits.push(Edit::replace(
					span,
					vec![Piece::from(format!("{prefix}{target})"))],
				));
			}
			IdentRole::Ref | IdentRole::DeleteTarget => {
				let emit_semi = occ.needs_leading_semi && target.starts_with('(') && !is_return_tail_start;
				let text = if emit_semi {
					format!(";{target}")
				} else {
					target
				};
				all_edits.push(Edit::replace(span, vec![Piece::from(text)]));
			}
			IdentRole::TopVarTarget
			| IdentRole::TopVarShorthand
			| IdentRole::TopLexTarget
			| IdentRole::TopLexShorthand => unreachable!(),
		}
	}

	for th in &analyzer.this_occurrences {
		if analyzer.scopes[th.scope].is_this_strict {
			continue;
		}
		let is_return_tail_start = return_tail.is_some_and(|rt| th.span.start == rt.start);
		let emit_semi = th.needs_leading_semi && !is_return_tail_start;
		let text = if emit_semi {
			";(__vdom_this__(this))"
		} else {
			"(__vdom_this__(this))"
		};
		all_edits.push(Edit::replace(
			EditSpan::new(th.span.start, th.span.end),
			vec![Piece::from(text)],
		));
	}

	if let Some(rt) = return_tail {
		all_edits.push(Edit::insert(rt.start, vec![Piece::from("return (")], -10));
		all_edits.push(Edit::insert(rt.end, vec![Piece::from(")")], 10));
	}

	// Partition edits into:
	// - edits inside each top-level hoisted function (disjoint, sorted by start)
	// - edits in the outer body (outside hoisted functions)
	let hoisted = analyzer.hoisted_functions;
	let mut hoisted_edits: Vec<Vec<Edit>> = vec![Vec::new(); hoisted.len()];
	let mut body_edits: Vec<Edit> = Vec::with_capacity(all_edits.len() + hoisted.len());

	for edit in all_edits {
		let es = edit.span();
		// Binary search for a hoisted function containing `es`
		let idx = hoisted.partition_point(|hf| hf.end <= es.start);
		if idx < hoisted.len() && es.start >= hoisted[idx].start && es.end <= hoisted[idx].end {
			hoisted_edits[idx].push(edit);
		} else {
			body_edits.push(edit);
		}
	}

	for hf in &hoisted {
		body_edits.push(Edit::replace(
			EditSpan::new(hf.start, hf.end),
			vec![Piece::from(";")],
		));
	}

	let mut hoist_prefix = String::new();
	for (hf, edits_for_fn) in hoisted.iter().zip(hoisted_edits.into_iter()) {
		let Ok(rendered_fn) = edits::apply_range(body, EditSpan::new(hf.start, hf.end), edits_for_fn) else {
			return LowerResult::Bailout("edit-conflict");
		};
		hoist_prefix.push_str("__vdom_env__.");
		hoist_prefix.push_str(&hf.name);
		hoist_prefix.push('=');
		hoist_prefix.push_str(&rendered_fn);
		hoist_prefix.push(';');
	}
	for var_name in &analyzer.top_var_names {
		hoist_prefix.push_str("(\"");
		hoist_prefix.push_str(var_name);
		hoist_prefix.push_str("\" in __vdom_env__||(__vdom_env__.");
		hoist_prefix.push_str(var_name);
		hoist_prefix.push_str("=void 0));");
	}
	if !hoist_prefix.is_empty() {
		hoist_prefix.push('\n');
	}

	let rendered_body = match edits::apply_range(
		body,
		EditSpan::new(directive_end_offset, body.len() as u32),
		body_edits,
	) {
		Ok(s) => s,
		Err(_) => return LowerResult::Bailout("edit-conflict"),
	};

	let directive_prefix = &body[..directive_end_offset as usize];
	let strict_inject = if !allow_sloppy && !has_top_use_strict {
		"'use strict';\n"
	} else {
		""
	};

	let mut final_code = String::with_capacity(
		strict_inject.len() + directive_prefix.len() + hoist_prefix.len() + rendered_body.len(),
	);
	final_code.push_str(strict_inject);
	final_code.push_str(directive_prefix);
	final_code.push_str(&hoist_prefix);
	final_code.push_str(&rendered_body);

	LowerResult::Lowered(final_code)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn rewrites_free_globals_calls_shorthand_new() {
		let src = r#"
			counter += 5;
			var obj = { counter, fixed: 1, [missingKey]: 2 };
			var t = typeof neverDeclaredGlobal;
			var b = new Box(counter);
			var tagged = tag`a-${counter}-b`;
			JSON.stringify({ objCounter: obj.counter, t, box: b.v, tagged, sameGlobal: globalThis === window });
		"#;
		let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
			panic!("expected lowered");
		};
		assert!(out.starts_with("'use strict';\n"));
		assert!(out.contains("('counter' in __vdom_lex__?__vdom_lex__:__vdom_env__).counter += 5;"));
		assert!(out.contains("counter:('counter' in __vdom_lex__?__vdom_lex__:__vdom_env__).counter"));
		assert!(out.contains("new ('Box' in __vdom_lex__?__vdom_lex__:__vdom_env__).Box("));
		assert!(out.contains("(0,('tag' in __vdom_lex__?__vdom_lex__:__vdom_env__).tag)`a-"));
		assert!(out.contains("__vdom_env__.globalThis === __vdom_env__.window"));
		assert!(out.contains("return ("));
	}

	#[test]
	fn hoists_top_level_functions_and_vars() {
		let src = "'use strict';\nvar a = greet();\nvar uninit;\nfunction greet() { return ext(); }\nlet lx = 1;\nclass C {}\n";
		let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
			panic!("expected lowered");
		};
		assert!(out.starts_with("'use strict';__vdom_env__.greet=function greet() { return (0,('ext' in __vdom_lex__?__vdom_lex__:__vdom_env__).ext)(); };"));
		assert!(out.contains("(\"a\" in __vdom_env__||(__vdom_env__.a=void 0));"));
		assert!(out.contains("(\"uninit\" in __vdom_env__||(__vdom_env__.uninit=void 0));"));
		assert!(out.contains("__vdom_lex__.lx = 1;"));
		assert!(out.contains("__vdom_lex__.C=class C {};"));
	}

	#[test]
	fn bails_out_with_expected_reasons() {
		let cases = [
			("eval(\"1 + 1\")", "direct-eval"),
			("(eval)(\"1 + 1\")", "direct-eval"),
			("with (obj) { a + b; }", "with-statement"),
			("import x from \"mod\";", "esm-syntax"),
			("export const a = 1;", "esm-syntax"),
			("export default 42;", "esm-syntax"),
			("const __vdom_env__ = 1;", "reserved-internal-name"),
			("function f(__vdom_lex__) { return __vdom_lex__; }", "reserved-internal-name"),
			("const s = \"unterminated", "unterminated-string"),
			("const t = `unterminated", "unterminated-template"),
			("const r = /unterminated", "unterminated-regex"),
			("function (", "unclosed-delimiter"),
		];
		for (src, expected) in cases {
			let res = lower_compartment_script(src, false);
			assert_eq!(res, LowerResult::Bailout(expected), "failed for: {src}");
		}
	}

	#[test]
	fn allows_indirect_eval_and_dynamic_import_and_bails_import_meta() {
		for src in [
			"(0, eval)(\"1 + 1\")",
			"obj.eval(\"1\")",
			"eval?.(\"1\")",
			"const m = import(\"./mod.js\");",
			"const o = { eval: 1, with: 2, export: 3, import: 4 };",
			"obj.with + obj.export + obj.import",
		] {
			let res = lower_compartment_script(src, false);
			assert!(matches!(res, LowerResult::Lowered(_)), "unexpected bailout for {src}: {res:?}");
		}
		assert_eq!(
			lower_compartment_script("const u = import.meta.url;", false),
			LowerResult::Bailout("esm-syntax")
		);
		assert_eq!(
			lower_compartment_script("typeof import.meta.all\n;undefined;", false),
			LowerResult::Bailout("esm-syntax")
		);
	}

	#[test]
	fn preserves_asi_before_parenthesized_free_globals() {
		let src = "GoogleListener.fireEvent = function(e) { return e; }\nGoogleListener.events = [1, 2];\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, true) else {
			panic!("expected lowered");
		};
		assert!(
			out.contains(";('GoogleListener' in __vdom_lex__?__vdom_lex__:__vdom_env__).GoogleListener.events"),
			"got: {out}"
		);
	}

	#[test]
	fn normalizes_sloppy_this_and_preserves_strict() {
		let src = "function s() { return this; } function st() { 'use strict'; return this; } new this(); new this.Foo(); new this['Bar'](); this?.x;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, true) else {
			panic!("expected lowered");
		};
		assert!(out.contains("return (__vdom_this__(this));"), "got: {out}");
		assert!(out.contains("'use strict'; return this;"), "got: {out}");
		assert!(out.contains("new (__vdom_this__(this))()"), "got: {out}");
		assert!(out.contains("new (__vdom_this__(this)).Foo()"), "got: {out}");
		assert!(out.contains("new (__vdom_this__(this))['Bar']()"), "got: {out}");
		assert!(out.contains("(__vdom_this__(this))?.x"), "got: {out}");
	}

	#[test]
	fn rewrites_free_globals_in_default_formal_parameters() {
		let src = "function f(w = window, d = document) { return [w, d]; } const g = (a = window, { b = document } = window) => [a, b];\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, true) else {
			panic!("expected lowered");
		};
		assert!(out.contains("function f(w = __vdom_env__.window, d = ('document' in __vdom_lex__?__vdom_lex__:__vdom_env__).document)"), "got: {out}");
		assert!(out.contains("(a = __vdom_env__.window, { b = ('document' in __vdom_lex__?__vdom_lex__:__vdom_env__).document } = __vdom_env__.window)"), "got: {out}");
	}

	#[test]
	fn preserves_asi_before_parenthesized_sloppy_this() {
		let src = "foo()\nthis.x = 1;\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, true) else {
			panic!("expected lowered");
		};
		assert!(out.contains(";(__vdom_this__(this)).x = 1;"), "got: {out}");
	}

	#[test]
	fn handles_adjacent_class_declarations() {
		let src = "class A {}class B {}\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
			panic!("expected lowered");
		};
		assert!(
			out.contains("__vdom_lex__.A=class A {};__vdom_lex__.B=class B {};"),
			"got: {out}"
		);
	}

	#[test]
	fn lowers_typeof_document_all_preserving_other_objects_and_return_tail() {
		let src = "var a = typeof document.all, b = typeof window.document['all'], c = typeof obj?.all, d = typeof a?.b.all;\ntypeof document.all\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, true) else {
			panic!("expected lowered");
		};
		assert!(
			out.contains("typeof((__a=>__a===__vdom_env__.document?void 0:__a.all)(('document' in __vdom_lex__?__vdom_lex__:__vdom_env__).document))"),
			"got: {out}"
		);
		assert!(
			out.contains("typeof((__a=>__a===__vdom_env__.document?void 0:__a.all)(__vdom_env__.window.document))"),
			"got: {out}"
		);
		assert!(
			out.contains("typeof((__a=>__a==null||__a===__vdom_env__.document?void 0:__a.all)(('obj' in __vdom_lex__?__vdom_lex__:__vdom_env__).obj))"),
			"got: {out}"
		);
		// Also test return_tail around typeof document.all without ;undefined; trailer!
		let LowerResult::Lowered(tail_out) = lower_compartment_script("typeof document.all", true) else {
			panic!("expected return tail lowered");
		};
		assert!(
			tail_out.starts_with("return (typeof((__a=>__a===__vdom_env__.document?void 0:__a.all)("),
			"got: {tail_out}"
		);
	}

	#[test]
	fn skips_typeof_all_rewrite_for_super() {
		let src = "class A extends B { m() { return typeof super.all; } }\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
			panic!("expected lowered");
		};
		assert!(out.contains("typeof super.all"), "got: {out}");
		assert!(!out.contains("(super)"), "must not pass super as arg: {out}");
	}

	#[test]
	fn crit5_unwraps_parens_and_handles_optional_call_chain() {
		let src = "(foo)(); ((bar))(); (tag)`hello`; foo?.(); (baz)?.(1); obj.m?.();\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
			panic!("expected lowered");
		};
		assert!(
			out.contains("((0,('foo' in __vdom_lex__?__vdom_lex__:__vdom_env__).foo))();"),
			"paren call failed: {out}"
		);
		assert!(
			out.contains("(((0,('bar' in __vdom_lex__?__vdom_lex__:__vdom_env__).bar)))();"),
			"nested paren call failed: {out}"
		);
		assert!(
			out.contains("((0,('tag' in __vdom_lex__?__vdom_lex__:__vdom_env__).tag))`hello`;"),
			"paren tagged template failed: {out}"
		);
		assert!(
			out.contains("(0,('foo' in __vdom_lex__?__vdom_lex__:__vdom_env__).foo)?.();"),
			"optional call failed: {out}"
		);
		assert!(
			out.contains("((0,('baz' in __vdom_lex__?__vdom_lex__:__vdom_env__).baz))?.(1);"),
			"paren optional call failed: {out}"
		);
		assert!(
			out.contains("('obj' in __vdom_lex__?__vdom_lex__:__vdom_env__).obj.m?.();"),
			"member optional call should preserve receiver: {out}"
		);

		assert_eq!(
			lower_compartment_script("delete (foo);", false),
			LowerResult::Bailout("delete-unqualified")
		);
		let LowerResult::Lowered(del_sloppy) = lower_compartment_script("delete (foo);\n;undefined;", true) else {
			panic!("expected sloppy delete lowered");
		};
		assert!(
			del_sloppy.contains("delete (('foo' in __vdom_lex__?__vdom_lex__:__vdom_env__).foo);"),
			"sloppy paren delete failed: {del_sloppy}"
		);
		let LowerResult::Lowered(local_opt) = lower_compartment_script("function f(g) { return g?.(); }\n;undefined;", false) else {
			panic!("expected local optional call lowered");
		};
		assert!(
			local_opt.contains("return g?.();"),
			"local optional call should not be rewritten: {local_opt}"
		);
	}

	#[test]
	fn single_statement_uninit_var_without_semi_emits_empty_stmt() {
		let LowerResult::Lowered(if_out) = lower_compartment_script("if (cond) var x\nfoo()\n;undefined;", false) else {
			panic!("expected lowered");
		};
		assert!(
			if_out.contains("if (('cond' in __vdom_lex__?__vdom_lex__:__vdom_env__).cond) ;\n")
				&& if_out.contains("(0,('foo' in __vdom_lex__?__vdom_lex__:__vdom_env__).foo)()"),
			"if uninit var failed: {if_out}"
		);

		let LowerResult::Lowered(else_out) = lower_compartment_script("if (cond) var x\nelse bar()\n;undefined;", false) else {
			panic!("expected lowered");
		};
		assert!(
			else_out.contains(") ;\nelse (0,"),
			"if-else uninit var failed: {else_out}"
		);

		let LowerResult::Lowered(while_out) = lower_compartment_script("while (c) var x\nfoo()\n;undefined;", false) else {
			panic!("expected lowered");
		};
		assert!(
			while_out.contains("while (('c' in __vdom_lex__?__vdom_lex__:__vdom_env__).c) ;\n")
				&& while_out.contains("(0,('foo' in __vdom_lex__?__vdom_lex__:__vdom_env__).foo)()"),
			"while uninit var failed: {while_out}"
		);

		let LowerResult::Lowered(top_no_semi) = lower_compartment_script("var x\n;undefined;", false) else {
			panic!("expected lowered");
		};
		assert!(top_no_semi.contains("(\"x\" in __vdom_env__||(__vdom_env__.x=void 0));"), "got: {top_no_semi}");
		assert!(top_no_semi.ends_with("\n;"), "expected single empty stmt, got: {top_no_semi}");
	}

	#[test]
	fn class_self_ref_and_static_block_var_stay_local() {
		let src = "class C { static x = C; static { var s = 1; C.init(s); } }\n;undefined;";
		let LowerResult::Lowered(out) = lower_compartment_script(src, false) else {
			panic!("expected lowered");
		};
		assert!(out.contains("__vdom_lex__.C=class C {"), "got: {out}");
		assert!(out.contains("static x = C;"), "class self-ref should stay local: {out}");
		assert!(out.contains("static { var s = 1; C.init(s); }"), "static block var and self-ref should stay local: {out}");
		assert!(!out.contains("__vdom_env__.s"), "static block var must not hoist to __vdom_env__: {out}");
	}
}
